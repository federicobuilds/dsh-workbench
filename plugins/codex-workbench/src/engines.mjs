import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sharedMemory, loadMemoryEngine, publishMemory, updateHtmlMemory } from '../vendor/memory/memory.mjs';
import { recordMemoryEvent, resolveReminder, projectReminders } from '../vendor/reminders/project-store.mjs';
import { presentReminder } from '../vendor/reminders/reminders.mjs';
import { redactText } from '../vendor/redaction.mjs';
import { runtimeDir, semanticIndexDir, validSession, settingsFor } from './state.mjs';
import { originalHost, closeOriginalHosts } from './original-host.mjs';
import { closeBridge, bridgeCall } from './host-bridge.mjs';
import { recordRuntimeAudit, readRuntimeAudit } from './runtime-audit.mjs';
import { decideOriginal } from './judge.mjs';
import { memoryCheckpoint } from './memory-workflow.mjs';
import {resolveMemoryOwner} from './memory-routing.mjs';
import {memoryCaptureStatus} from './memory-reconciliation.mjs';

export async function memoryProject(root, session) {
  const engine = await loadMemoryEngine();
  const owner = await resolveMemoryOwner(root, session, engine, AbortSignal.timeout(3000));
  if (!owner) throw new Error('No existing shared memory was found for this project. Follow the project memory convention before initializing anything.');
  return owner;
}
export async function memory(root, args) {
  const capture = args.session ? await memoryCaptureStatus(root,args.session) : null;
  root = await memoryProject(root, args.session);
  if (args.action === 'publish') {
    const publication = await publishMemory(root);
    return { ...publication, workflow: await memoryCheckpoint(root, { session: args.session, settle: true }),capture };
  }
  if (args.action === 'checkpoint') return {...await memoryCheckpoint(root, { session: args.session }),capture};
  if (args.action === 'update') {
    if (typeof args.request !== 'string' || args.request.length > 500000) throw new Error('Provide a JSON update request of up to 500,000 characters.');
    return updateHtmlMemory(root, JSON.parse(args.request));
  }
  if (!['index', 'resume', 'read', 'search', 'verify'].includes(args.action ?? 'resume')) throw new Error('Unsupported memory action.');
  const result = await sharedMemory(root, args);
  return capture ? {...result,capture} : result;
}
export async function reminders(root, args) {
  root = await memoryProject(root, args.session);
  const engine = await loadMemoryEngine();
  if (['suggest','milestone','handoff'].includes(args.action)) {
    validSession(args.session);
    return bridgeCall(root, args.session, 'invoke', { name: 'memory_reminders', args: { action: args.action, id: args.id, reason: args.reason, selector: args.selector } });
  }
  if (args.action === 'add') {
    validSession(args.session);
    return recordMemoryEvent(root, { sessionId: 'codex-' + args.session, source: args.source, reason: args.reason }, [], engine);
  }
  if (args.action === 'resolve' || args.action === 'dismiss') return resolveReminder(root,
    { id: args.id, reason: args.reason, selector: args.selector, dismiss: args.action === 'dismiss' });
  if (args.action && args.action !== 'list') throw new Error('Unsupported reminder action.');
  const snapshot = await engine.buildMemorySnapshot(root);
  const rows = await projectReminders(root, 'list', snapshot.projectId);
  return { openCount: rows.length, reminders: rows.map(presentReminder) };
}

const indexes = new Map();
export async function semantic(root, args, overrides = {}) {
  if (!Object.keys(overrides).length && !indexes.has(root)) {
    if (!['status','build','search','watch','unwatch'].includes(args.action)) throw new Error('Use semantic build, search, status, watch or unwatch.');
    const name = args.action === 'search' ? 'dsh_search_workspace' : args.action === 'status' ? 'dsh_index_status' : 'dsh_index_workspace';
    return bridgeCall(root, args.session ?? 'workspace-index-service', 'invoke', { name, args: { ...args, root } });
  }
  let entry = indexes.get(root);
  if (!entry) {
    const { apply } = await import('../vendor/semantic/index.mjs');
    const tools = new Map();
    const ctx = { get: key => key === 'tools' ? { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name); } } : undefined };
    const cleanup = apply(ctx, { indexRoot: await semanticIndexDir(root), autoBuild: false, autoWatch: false,
      baseURL: 'http://127.0.0.1:11434', model: 'embeddinggemma:300m', dimensions: 768,
      fetch: (url, options = {}) => {
        if (new URL(url).hostname !== '127.0.0.1') throw new Error('Only the local embedding service is allowed.');
        return fetch(url, { ...options, signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000) });
      }, ...overrides });
    entry = { tools, cleanup }; indexes.set(root, entry);
  }
  if (!['status', 'build', 'search'].includes(args.action)) throw new Error('Use semantic status, build or search.');
  const name = args.action === 'search' ? 'dsh_search_workspace' : args.action === 'status' ? 'dsh_index_status' : 'dsh_index_workspace';
  return entry.tools.get(name).execute({ ...args, root, watch: false }, { signal: AbortSignal.timeout(120000),
    agent: { session: { id: 'codex-workbench', header: { cwd: root } } } });
}
export async function closeEngines() { for (const entry of indexes.values()) entry.cleanup(); indexes.clear(); await closeBridge(); await closeOriginalHosts(); }

export async function judge(args, timeoutMs = args.operation === 'memory-reminder' ? 70000 : 45000) {
  if (args.operation === 'status') {
    const records = (await readRuntimeAudit(args.project, args.session)).filter(record => record.kind === 'judge');
    return { application: 'codex', records, latest: records.at(-1) ?? null, note: 'Decision metadata only; no prompts or tool bodies are recorded.' };
  }
  if (!['memory-reminder', 'task-organization'].includes(args.operation)) throw new Error('Unsupported Judge operation.');
  const serialized = JSON.stringify(args.state);
  if (!serialized || serialized.length > 12000) throw new Error('Judge input must be bounded structured evidence.');
  const started = Date.now(); let result;
  try {
    const settings = args.project ? await settingsFor(args.project) : {};
    result = await decideOriginal({ operation: args.operation, family: settings.judgeRoute ?? 'simple', state: JSON.parse(redactText(serialized).text) }, { timeoutMs });
  } catch { result = { decision: 'UNSURE', unavailable: true, why: 'The local Judge runner is unavailable.', permissionGranted: false }; }
  if (args.project) await recordRuntimeAudit(args.project, { kind:'judge', source:'explicit-tool', session:args.session ?? null, operation:args.operation, decision:result.decision, judge:result.judge ?? null, model:result.model ?? null, unavailable:Boolean(result.unavailable), elapsedMs:Date.now()-started }).catch(()=>{});
  return result;
}
