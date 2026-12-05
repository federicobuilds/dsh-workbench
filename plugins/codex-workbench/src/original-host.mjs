import { readFile, writeFile, rename, mkdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { apply as applyProgress } from '../vendor/task-progress/index.js';
import { apply as applyMemory } from '../vendor/memory/host.mjs';
import { apply as applyReminders } from '../vendor/reminders/host.mjs';
import { createVerification, VERIFICATION_DOMAIN_SPEC } from '../vendor/verification-ledger/verification.mjs';
import { createResource, RESOURCE_DOMAIN_SPEC } from '../vendor/verification-ledger/resource.mjs';
import { createEfficiency } from '../vendor/verification-ledger/efficiency.mjs';
import { EVENTS_DOMAIN_SPEC } from '../vendor/verification-ledger/event-store.mjs';
import { TRACK_DOMAIN_SPEC } from '../vendor/verification-ledger/tracks.mjs';
import { apply as applyIndex } from '../vendor/semantic/index.mjs';
import { decideOriginal } from './judge.mjs';
import { nativeFilesystem } from './native-fs.mjs';
import { runtimeDir, semanticIndexDir, withSession, validSession, settingsFor } from './state.mjs';
import { recordRuntimeAudit, safeDiagnostic } from './runtime-audit.mjs';
import {resolveMemoryOwner} from './memory-routing.mjs';
import { TaskOrganizationService } from '../vendor/task-organization/host.mjs';

const hosts = new Map();
const stores = new Map();
export async function originalHost(root, options = {}) {
  if (!hosts.has(root)) hosts.set(root, createHost(root, options).catch(e => { hosts.delete(root); throw e; }));
  return hosts.get(root);
}
export async function closeOriginalHosts() {
  for (const pending of hosts.values()) await (await pending).close();
  hosts.clear();
}

async function createHost(root, options) {
  const settings = await settingsFor(root), features = settings;
  const dir = await runtimeDir(root);
  // Separate Codex-owned calibration/ledger domains even when a host supplies PLUGIN_DATA.
  const storageDir = join(options.storageDir ?? process.env.WORKBENCH_RUNTIME_DIR ?? process.env.PLUGIN_DATA ?? dir, 'codex');
  await mkdir(storageDir, { recursive: true, mode: 0o700 });
  const storagePath = join(storageDir, 'original-host.json');
  if (!stores.has(storagePath)) {
    let data = { application: 'codex', schemaVersion: 1, domains: {} };
    try { if ((await lstat(storagePath)).isSymbolicLink()) throw new Error('Host storage cannot be a symlink.'); data = JSON.parse(await readFile(storagePath, 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (data.application !== 'codex') throw new Error('Refusing non-Codex host storage.');
    stores.set(storagePath, { data, writes: Promise.resolve() });
  }
  const store = stores.get(storagePath), data = store.data;
  function persist() {
    const next = store.writes.catch(() => {}).then(async () => {
      const temp = storagePath + '.' + randomUUID();
      await writeFile(temp, JSON.stringify(data), { mode: 0o600, flag: 'wx' }); await rename(temp, storagePath);
    }); store.writes = next; return next;
  }
  const domains = new Map(), sessions = new Map(), agents = new Map(), goals = new Map(), jobs = new Map();
  const events = new Map(), guards = [], definitions = new Map(), effects = [], promptSections = [], promptContexts = [];
  let registeringFeature = 'verification';
  const jobSubscribers = new Set();
  const guideCache = new Map();
  function domain(spec) {
    if (domains.has(spec.name)) return domains.get(spec.name);
    data.domains[spec.name] ??= {};
    const value = { table(name) {
      data.domains[spec.name][name] ??= {};
      const rows = data.domains[spec.name][name];
      return { get: key => rows[key], entries: () => Object.entries(rows)[Symbol.iterator](),
        async put(key, record) { rows[key] = spec.tables?.[name]?.valueSchema?.parse(record) ?? structuredClone(record); await persist(); },
        async delete(key) { delete rows[key]; await persist(); } };
    }, close: () => store.writes };
    domains.set(spec.name, value); return value;
  }
  let projection;
  const services = {
    fs: nativeFilesystem(root),
    storageDomain: { get: name => domains.get(name), open: async spec => domain(spec) },
    tools: { register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
      guard(fn) { guards.push(fn); return () => guards.splice(guards.indexOf(fn), 1); } },
    workingDirectory: { ensure: async () => root, get: () => root },
    memoryAuthority: { resolve: (session, currentDirectory, engine, signal) => resolveMemoryOwner(session?.header?.cwd ?? currentDirectory ?? root, session?.nativeId ?? session?.id?.replace(/^codex-/, ''), engine, signal) },
    sessions: { get: id => sessions.get(id) },
    agents: { get: id => agents.get(id), list: () => [...agents.values()], isOwnedBy: (id, parent) => agents.get(id)?.parentId === parent.id },
    goals: { get: agent => goals.get(agent.session.id) },
    typert: { register: () => () => {} },
    jobs: { list: owner => [...jobs.values()].filter(j => j.owner === owner), get(id, owner) { const value = jobs.get(id); if (!value || value.owner !== owner) throw new Error('Unknown owned job'); return value; },
      readAt(id, offset, owner) { const value = this.get(id, owner); return { chunks: [{ channel: 'stdout', text: value.output?.slice(offset) ?? '' }], lossy: Boolean(value.truncated) }; },
      events: { subscribe(_scope, fn) { jobSubscribers.add(fn); return () => jobSubscribers.delete(fn); } } },
    systemPrompt: { section(definition) { promptSections.push({ ...definition, feature: registeringFeature }); return () => {}; }, context(definition) { promptContexts.push({ ...definition, feature: registeringFeature }); return () => {}; } },
    dshJudge: { routingEnabled: features.judge, async decide(input, config = {}) {
      const started = Date.now(); let result;
      try { result = features.judge ? await (options.judge ?? decideOriginal)({ ...input, family: settings.judgeRoute ?? input.family }, config) : { decision: 'UNSURE', unavailable: true, why: 'Judge disabled', permissionGranted: false }; }
      catch (error) { result = { decision: 'UNSURE', unavailable: true, why: safeDiagnostic(error), permissionGranted: false }; }
      await recordRuntimeAudit(root, { kind: 'judge', operation: input.operation, session: config.sessionId ?? null,
        source: config.source ?? (input.operation === 'task-organization' ? 'automatic-prompt' : input.operation === 'memory-reminder' ? 'automatic-turn' : 'ledger'),
        decision: result.decision, judge: result.judge ?? null, model: result.model ?? null, unavailable: Boolean(result.unavailable),
        ...(result.unavailable ? { reason: safeDiagnostic(result.why) } : {}), elapsedMs: Date.now() - started }).catch(() => {});
      return result;
    } },
  };
  const ctx = { get: key => services[key], caller: { kind: 'owner' }, invocation: { kind: 'owner' },
    on(name, fn) { const feature = registeringFeature;
      const callback = (...args) => features[feature] === false ? typeof args.at(-1) === 'function' ? args.at(-1)() : undefined : fn(...args);
      const list = events.get(name) ?? []; list.push(callback); events.set(name, list); return () => list.splice(list.indexOf(callback), 1); },
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') effects.push(cleanup); return cleanup; },
    provide(key, value) { services[key] = value; },
    sessionProjections: { async register(definition) { projection = definition; return { stateOf: session => session.state, dispose() {} }; } },
  };
  domain(EVENTS_DOMAIN_SPEC); domain(TRACK_DOMAIN_SPEC);
  services.verification = createVerification(ctx, domain(VERIFICATION_DOMAIN_SPEC), { registries: { [root]: settings.checks ?? {} }, ...options.verification });
  services.efficiency = createEfficiency(ctx, { verification: services.verification });
  services.resource = createResource(ctx, domain(RESOURCE_DOMAIN_SPEC));
  services.tools.register({ name: 'check', parameters: { type: 'object', required: ['target','purpose'], properties: { target: { type: 'string' }, purpose: { type: 'string' }, override_reason: { type: 'string' } } }, execute: (args, exec) => services.verification.decide(args, exec) });
  services.tools.register(services.resource.toolDefinition()); services.tools.register(services.efficiency.toolDefinition());
  registeringFeature = 'memory'; applyMemory(ctx); await applyReminders(ctx);
  registeringFeature = 'progress'; await applyProgress(ctx);
  registeringFeature = 'semantic';
  const closeIndex = applyIndex(ctx, { autoBuild: features.semantic, autoWatch: features.semantic,
    ...(settings.semanticSettings ?? {}), ...options.index, indexRoot: await semanticIndexDir(root) });
  const organization = new TaskOrganizationService(ctx);

  async function loadSession(id) {
    validSession(id); const nativeId = id.startsWith('codex-') ? id : 'codex-' + id;
    if (!sessions.has(nativeId)) {
      const saved = await withSession(root, id, state => structuredClone(state));
      const session = { id: nativeId, header: { id: nativeId, cwd: root, origin: 'user' }, messages: [],
        seq: saved.seq ?? 0, events: saved.nativeEvents ?? [], deriveMessages() { return this.messages; }, snapshotEvents() { return this.events; } };
      session.nativeId = id; session.state = saved.progress; session.state.sessionId = nativeId;
      session.messages = session.events.filter(event => event.type === 'user/message').slice(-8).map(event => ({ id: event.data.id, role: 'user', source: { kind: 'user' }, content: event.data.content }));
      if (!session.messages.length && saved.lastPrompt) session.messages.push({ id: 'resume', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: saved.lastPrompt }] });
      session.seen = new Set(saved.seen ?? []);
      sessions.set(nativeId, session);
      agents.set(nativeId, { id: nativeId, session, // A persisted active turn is not evidence that Codex is still running after restart.
        status: 'idle',
        notes: [], inject(message) { this.notes.push(message.content.map(b => b.text ?? '').join('\n')); } });
      if (session.state.goalObjective) goals.set(nativeId, { id: session.state.goalId, objective: session.state.goalObjective, phase: session.state.goalPhase });
    }
    return sessions.get(nativeId);
  }
  async function emit(name, ...args) { for (const fn of [...(events.get(name) ?? [])]) await fn(...args); }
  async function fold(session, type, detail = {}, time = Date.now()) {
    const event = { type, time, seq: ++session.seq || (session.seq = 1), data: detail };
    session.state = projection.apply(session.state, event);
    if (['user/message','assistant/message','turn/start','turn/end'].includes(type)) session.events = [...session.events, event].slice(-80);
    if (type === 'user/message') session.messages = [...session.messages, { id: detail.id, role: 'user', source: { kind: 'user' }, content: detail.content }].slice(-8);
    if (type === 'goal/change' && detail.goal) goals.set(session.id, detail.goal);
    await emit('session/event', session, event);
    await withSession(root, session.nativeId, state => { state.progress = session.state; state.seq = session.seq; state.nativeEvents = session.events; state.lastPrompt = session.messages.at(-1)?.content?.map(block => block.text ?? '').join('\n') ?? state.lastPrompt; state.updatedAt = Date.now(); });
  }
  async function execFor(id, extra = {}) {
    const session = await loadSession(id);
    return { agent: agents.get(session.id), signal: AbortSignal.timeout(120000), callId: randomUUID(), ...extra };
  }
  async function invoke(name, args, id) {
    const definition = definitions.get(name); if (!definition) throw new Error('Unknown original tool: ' + name);
    return definition.execute(args, await execFor(id));
  }
  async function guide(id, { delta = false, force = false } = {}) {
    const exec = await execFor(id); const agent = exec.agent;
    for (const fn of events.get('agent/pre-step') ?? []) await fn({ agent, messages: agent.session.messages, signal: exec.signal }, async () => ({ kind: 'enter' }));
    const sections = [];
    const cached = guideCache.get(id) ?? new Map(); guideCache.set(id, cached);
    for (const definition of [...promptSections, ...promptContexts]) {
      if (features[definition.feature] === false) continue;
      const text = await definition.text({ agent });
      if (text && (!delta || force || cached.get(definition.name) !== text)) sections.push(text);
      if (delta) cached.set(definition.name, text);
    }
    return ['Workbench runtime: Codex. Progress, timing, verification and job evidence belong to this Codex chat. Project memory is shared with DSH and Kilo.', ...agent.notes.splice(0), ...sections].join('\n').replaceAll('`todo_write`', '`workbench_progress`').replaceAll('`dsh_search_workspace`', '`workbench_semantic`').replaceAll('memory_reminders', 'workbench_reminders');
  }
  return { root, features, definitions, services, loadSession, execFor, emit, fold, guide, invoke,
    async organize(id, draft) {
      const session = await loadSession(id), agent = agents.get(session.id);
      const candidates = [...sessions.values()].filter(other => other.id !== session.id && other.header.origin !== 'subagent')
        .map(other => goals.get(other.id)?.objective ?? other.messages.find(m => m.role === 'user')?.content?.[0]?.text ?? '').filter(Boolean).slice(0,8);
      return organization.suggest(agent, draft, candidates, AbortSignal.timeout(45000));
    },
    async child(parentId, childId, status) {
      validSession(childId);
      const parent = 'codex-' + parentId, id = 'codex-' + childId;
      const session = { id, header: { id, cwd: root, origin: 'subagent', parentSession: parent } };
      agents.set(id, { id, session, parentId: parent, status });
      if (status !== 'running') await services.resource.markDone(id);
    },
    children(parentId) { const parent = 'codex-' + parentId; return [...agents.values()].filter(agent => agent.parentId === parent).map(({id,parentId,status}) => ({id,parentId,status})); },
    async snapshot(id) { const session = await loadSession(id); return projection.wire.view(session.state); },
    async before(exec) { if (!features.verification) return null; for (const guard of [...guards]) { const reason = await guard(exec); if (reason) return String(reason); }
      for (const fn of events.get('tools/pre-execute') ?? []) { const result = await fn(exec, async () => ({ kind: 'enter' })); if (result?.kind === 'deny') return result.reason; } return null; },
    after: (exec, result) => emit('tools/result', exec, result),
    async job(record, cause) { jobs.set(record.id, record); if (!['running','stopping'].includes(record.status)) for (const fn of jobSubscribers) fn({ type: 'settled', job: record, cause }); },
    async close() { closeIndex?.(); services.verification.dispose(); services.resource.dispose(); services.efficiency.dispose(); for (const fn of effects.reverse()) await fn(); await store.writes; },
  };
}
