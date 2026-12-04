import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { contained, sha, withSession } from './state.mjs';
import { redactText } from '../vendor/redaction.mjs';

const excluded = new Set(['.git', '.codex-workbench', 'node_modules', '.venv', '__pycache__']);
export async function fingerprint(root, paths) {
  if (!Array.isArray(paths) || !paths.length || paths.length > 100 || paths.some(p => typeof p !== 'string')) {
    throw new Error('Declare 1–100 input file or directory paths; no globs.');
  }
  const entries = new Map(); let bytes = 0;
  async function visit(path) {
    if (!contained(root, path)) throw new Error('Verification input is outside this project.');
    const st = await lstat(path);
    if (st.isSymbolicLink()) throw new Error('Verification cannot establish coverage through symlinks.');
    if (!contained(root, await realpath(path))) throw new Error('Verification input escaped the project.');
    const rel = relative(root, path) || '.';
    if (st.isDirectory()) {
      const names = (await readdir(path)).filter(name => !excluded.has(name)).sort();
      entries.set(rel + '/', sha(JSON.stringify(names)));
      for (const name of names) await visit(join(path, name));
    } else if (st.isFile()) {
      if (st.size > 16 * 1024 * 1024 || (bytes += st.size) > 64 * 1024 * 1024) throw new Error('Verification inputs exceed snapshot limits.');
      const data = await readFile(path);
      if (data.length !== st.size) throw new Error('Input changed while being fingerprinted. Retry.');
      entries.set(rel, sha(data));
    } else throw new Error('Unsupported verification input: ' + rel);
    if (entries.size > 5000) throw new Error('Verification input count exceeds 5000. Narrow the declared coverage.');
  }
  for (const path of paths) await visit(isAbsolute(path) ? path : resolve(root, path));
  return { hash: sha(JSON.stringify([...entries].sort(([a], [b]) => a.localeCompare(b)))), files: entries.size };
}

export async function runVerification(root, session, args) {
  const { command, paths } = args;
  if (!Array.isArray(command) || !command.length || command.length > 100 || command.some(x => typeof x !== 'string' || x.includes('\0'))) {
    throw new Error('command must be an executable and argv array. Shell strings are not accepted.');
  }
  const timeout = args.timeoutMs ?? 120000;
  if (!Number.isInteger(timeout) || timeout < 100 || timeout > 300000) throw new Error('timeoutMs must be 100–300000.');
  const before = await fingerprint(root, paths), startedAt = Date.now();
  const execution = await new Promise(resolveResult => {
    // A tracked process group lets cancellation reach grandchildren that inherited pipes.
    // It is always awaited; no process is unref'ed or launched as an unmanaged background job.
    const env = { ...process.env };
    // A check's child processes must not join or mutate the plugin's live runtime.
    for (const key of ['WORKBENCH_RUNTIME_DIR','WORKBENCH_PROJECT_ROOT','PLUGIN_DATA','PLUGIN_ROOT']) delete env[key];
    const child = spawn(command[0], command.slice(1), { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    let output = '', timedOut = false, error, killTimer, fallbackTimer, finished = false;
    const kill = signal => {
      try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal); else child.kill(signal); } catch {}
    };
    const finish = (exitCode, signal, terminationObserved) => {
      if (finished) return; finished = true;
      if (timedOut) kill('SIGKILL');
      clearTimeout(timer); clearTimeout(killTimer); clearTimeout(fallbackTimer);
      child.stdout.destroy(); child.stderr.destroy();
      resolveResult({ exitCode, signal, timedOut, terminationObserved, ...(error ? { error } : {}), output: redactText(output).text.slice(-12000) });
    };
    const timer = setTimeout(() => {
      timedOut = true; kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), 1000);
      fallbackTimer = setTimeout(() => finish(null, 'SIGKILL', false), 1500);
    }, timeout);
    const collect = data => { output = (output + data.toString()).slice(-32000); };
    child.stdout.on('data', collect); child.stderr.on('data', collect);
    child.on('error', e => { error = e.code ?? 'spawn-failed'; });
    child.on('close', (exitCode, signal) => finish(exitCode, signal, true));
  });
  let after, snapshotError;
  try { after = await fingerprint(root, paths); } catch (e) { snapshotError = e.message; }
  const receipt = { id: randomUUID(), session, command, paths, purpose: String(args.purpose ?? '').slice(0, 500),
    startedAt, finishedAt: Date.now(), before, after, snapshotError, ...execution,
    passed: execution.exitCode === 0 && !execution.timedOut && !execution.error && before.hash === after?.hash,
    coverage: 'Declared inputs only. A passing exit code does not establish test adequacy.' };
  await withSession(root, session, state => { state.receipts = [...state.receipts, receipt].slice(-40); });
  return receipt;
}

export async function verificationStatus(root, session) {
  const receipts = await withSession(root, session, s => structuredClone(s.receipts));
  return Promise.all(receipts.map(async receipt => {
    try {
      const current = await fingerprint(root, receipt.paths);
      return { ...receipt, fresh: receipt.passed && current.hash === receipt.after?.hash };
    } catch (e) { return { ...receipt, fresh: false, freshnessError: e.message }; }
  }));
}
