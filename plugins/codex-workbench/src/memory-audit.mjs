#!/usr/bin/env node
// One replaceable metadata checkpoint; project Markdown and native sources stay read-only.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const script = fileURLToPath(import.meta.url);
const MAX_STATE = 512 * 1024;
const limit = (value, maximum = 240) => typeof value === 'string' ? value.slice(0, maximum) : undefined;
const number = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const errorCode = error => /^[A-Za-z0-9_-]{1,60}$/.test(error?.code ?? '') ? error.code : 'AUDIT_ERROR';

function rootsOf(projects) {
  if (!Array.isArray(projects) || !projects.length || projects.length > 256) throw Error('Supply 1–256 explicit workspace roots.');
  return [...new Set(projects.map(value => {
    const root = typeof value === 'string' ? value : value?.root;
    if (typeof root !== 'string' || !isAbsolute(root) || root.length > 4096) throw Error('Workspace roots must be absolute paths.');
    return resolve(root);
  }))];
}

async function regular(path, missing = false) {
  try { const st = await lstat(path); if (st.isSymbolicLink() || !st.isFile()) throw Error('Audit checkpoint must be a regular file.'); return st; }
  catch (error) { if (missing && error.code === 'ENOENT') return null; throw error; }
}
async function checkpoint(path, state) {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if ((await lstat(directory)).isSymbolicLink()) throw Error('Audit checkpoint directory cannot be a symlink.');
  await regular(path, true);
  const body = JSON.stringify(state) + '\n';
  if (Buffer.byteLength(body) > MAX_STATE) throw Error('Audit metadata exceeds its bounded checkpoint capacity.');
  const temporary = path + '.' + randomUUID() + '.tmp';
  try { await writeFile(temporary, body, { mode: 0o600, flag: 'wx' }); await rename(temporary, path); await chmod(path, 0o600); }
  finally { await rm(temporary, { force: true }); }
}

function summary(value) {
  if (!value || typeof value.complete !== 'boolean') throw Error('Worker returned invalid audit metadata.');
  return {
    status: value.complete ? 'complete' : 'incomplete', complete: value.complete,
    revision: typeof value.revision === 'string' && /^[a-f0-9]{64}$/.test(value.revision) ? value.revision : undefined,
    counts: Object.fromEntries(['docs', 'sections', 'facts', 'records'].map(key => [key, number(value.counts?.[key])])),
    pendingReviews: number(value.pendingReviews), missingCount: number(value.missingCount),
    missing: (Array.isArray(value.missing) ? value.missing : []).slice(0, 20).map(item => ({
      kind: limit(item?.kind, 40), reason: limit(item?.reason, 60), rel: limit(item?.rel, 256),
      id: typeof item?.id === 'number' ? item.id : limit(item?.id, 100),
    })),
  };
}

async function runProject(root, timeoutMs, workerScript) {
  return new Promise(resolveResult => {
    const child = spawn(process.execPath, [workerScript, '--worker', root], {
      detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, WORKBENCH_MEMORY_MAINTENANCE: '1' },
    });
    let output = '', stopped, failure, forceTimer, closed = false, terminationFinished = false, closeCode;
    const finish = () => {
      if (!closed || (stopped && !terminationFinished)) return;
      const checkedAt = new Date().toISOString();
      if (stopped === 'timeout') return resolveResult({ status: 'timeout', checkedAt, reason: 'Workspace audit exceeded its deadline; validation remains unverified.' });
      if (stopped || failure || closeCode !== 0) return resolveResult({ status: 'error', checkedAt, reason: stopped ?? failure ?? 'Worker did not complete successfully.' });
      try { resolveResult({ ...summary(JSON.parse(output)), checkedAt }); }
      catch { resolveResult({ status: 'error', checkedAt, reason: 'Worker returned invalid audit metadata.' }); }
    };
    const signal = name => { try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, name); } catch (error) { if (error.code !== 'ESRCH') failure ??= errorCode(error); } };
    const stop = reason => {
      if (closed || stopped) return; stopped = reason; signal('SIGTERM');
      forceTimer = setTimeout(() => { signal('SIGKILL'); terminationFinished = true; finish(); }, 200);
    };
    const timer = setTimeout(() => stop('timeout'), timeoutMs);
    child.stdout.on('data', bytes => { if (Buffer.byteLength(output) + bytes.length > 64 * 1024) stop('output-limit'); else output += bytes.toString('utf8'); });
    // Never retain stderr: parser errors may include a fragment of private source text.
    child.stderr.on('data', () => {});
    child.on('error', error => { failure = errorCode(error); });
    child.on('close', code => { closed = true; closeCode = code; clearTimeout(timer); if (!stopped) clearTimeout(forceTimer); finish(); });
  });
}

export async function runMemoryAudit({ projects, statePath, projectTimeoutMs = 10000, resume = false, retryFailed = false, workerScript = script } = {}) {
  const roots = rootsOf(projects);
  if (!Number.isSafeInteger(projectTimeoutMs) || projectTimeoutMs < 20 || projectTimeoutMs > 300000) throw Error('Use a workspace deadline between 20 and 300000 milliseconds.');
  statePath = resolve(statePath ?? join(process.env.WORKBENCH_RUNTIME_DIR ?? join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'workbench-runtime'), 'memory-audit', 'current.json'));
  let state;
  if (resume) {
    const st = await regular(statePath);
    if (st.size > MAX_STATE) throw Error('Audit checkpoint exceeds its bounded capacity.');
    state = JSON.parse(await readFile(statePath, 'utf8'));
    if (state.version !== 1 || !Array.isArray(state.projects) || JSON.stringify(state.projects.map(p => p.root)) !== JSON.stringify(roots)) throw Error('Resume requires the same explicit workspace list.');
    const allowedState = new Set(['version', 'auditId', 'startedAt', 'updatedAt', 'projects', 'scope']);
    const allowedRow = new Set(['root', 'status', 'checkedAt', 'complete', 'revision', 'counts', 'pendingReviews', 'missingCount', 'missing', 'reason', 'timeoutMs']);
    if (Object.keys(state).some(key => !allowedState.has(key)) || typeof state.auditId !== 'string' || state.auditId.length > 64 || !Number.isFinite(Date.parse(state.startedAt))) throw Error('Invalid audit checkpoint metadata.');
    for (const row of state.projects) {
      if (Object.keys(row).some(key => !allowedRow.has(key)) || !['pending', 'complete', 'incomplete', 'error', 'timeout'].includes(row.status) || (row.status !== 'pending' && !Number.isFinite(Date.parse(row.checkedAt)))) throw Error('Invalid workspace checkpoint metadata.');
      if (['complete', 'incomplete'].includes(row.status)) {
        const validated = summary(row);
        if (validated.status !== row.status) throw Error('Inconsistent workspace validation status.');
        Object.assign(row, validated);
      }
    }
    if (retryFailed) for (const row of state.projects) if (row.status !== 'complete') Object.assign(row, { status: 'pending', checkedAt: null });
  } else state = { version: 1, auditId: randomUUID(), startedAt: new Date().toISOString(), projects: roots.map(root => ({ root, status: 'pending' })) };
  state.scope = 'Read-only publication and reminder audit. Resume retains prior checkedAt observations; it is not fresh revalidation or proof of source coverage.';
  await checkpoint(statePath, state);
  for (const row of state.projects) {
    if (row.status !== 'pending') continue;
    const result = await runProject(row.root, projectTimeoutMs, workerScript);
    // Replace the row, including stale metadata left by a failed prior attempt.
    state.projects[state.projects.indexOf(row)] = { root: row.root, timeoutMs: projectTimeoutMs, ...result };
    state.updatedAt = new Date().toISOString();
    await checkpoint(statePath, state);
  }
  return state;
}

async function auditProject(root) {
  const { loadMemoryEngine, readProjectReminders } = await import('../vendor/memory/memory.mjs');
  const engine = await loadMemoryEngine(), snapshot = await engine.buildMemorySnapshot(root), validation = engine.validateSnapshot(snapshot);
  const reminders = await readProjectReminders(root);
  return { complete: validation.complete, revision: snapshot.sourceHash, counts: validation.counts, missingCount: validation.missingCount, missing: validation.missing, pendingReviews: reminders.records.filter(row => row.status === 'open').length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    if (args[0] === '--worker' && args.length === 2) console.log(JSON.stringify(await auditProject(args[1])));
    else {
      const options = {}; let projectsFile;
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--resume') options.resume = true;
        else if (arg === '--retry-failed') options.retryFailed = true;
        else if (['--projects', '--state', '--timeout-ms'].includes(arg) && args[i + 1] && !args[i + 1].startsWith('--')) {
          const value = args[++i]; if (arg === '--projects') projectsFile = value; else if (arg === '--state') options.statePath = value; else options.projectTimeoutMs = Number(value);
        } else throw Error('Usage: memory-audit.mjs --projects JSONFILE [--state FILE] [--timeout-ms N] [--resume] [--retry-failed]');
      }
      if (!projectsFile) throw Error('Supply an explicit workspace list with --projects.');
      if ((await lstat(projectsFile)).size > 1024 * 1024) throw Error('Workspace list exceeds its bounded capacity.');
      options.projects = JSON.parse(await readFile(projectsFile, 'utf8'));
      console.log(JSON.stringify(await runMemoryAudit(options)));
    }
  } catch (error) { console.error('Memory audit failed: ' + errorCode(error)); process.exitCode = 1; }
}
