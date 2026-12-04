import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile, mkdir, lstat, rename, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { readRuntimeAudit } from './runtime-audit.mjs';
import { originalHost, closeOriginalHosts } from './original-host.mjs';
import { hostEvent } from './native-events.mjs';
import { projectRoot, runtimeDir, validSession } from './state.mjs';
import {startMemoryReconciler,memoryCaptureStatus} from './memory-reconciliation.mjs';

let connection;
const assets = fileURLToPath(new URL('../assets/', import.meta.url));
const keyEqual = (a, b) => typeof a === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
async function readDescriptor(path) {
  if ((await lstat(path)).isSymbolicLink()) throw new Error('Runtime descriptor cannot be a symlink.');
  const value = JSON.parse(await readFile(path, 'utf8'));
  if (value.application !== 'codex') throw new Error('Runtime endpoint does not belong to Codex.');
  if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65535 || !/^[a-f0-9]{64}$/.test(value.token)) throw new Error('Invalid runtime descriptor.');
  return value;
}
async function request(endpoint, body) {
  const response = await fetch(`http://127.0.0.1:${endpoint.port}/rpc`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + endpoint.token },
    body: JSON.stringify(body), signal: AbortSignal.timeout(body.operation === 'ping' ? 1000 : 120000) });
  const result = await response.json(); if (!response.ok || result.error) throw new Error(result.error ?? 'Host request failed.'); return result;
}
export async function forwardNativeEvent(root, event) {
  let endpoint;
  try { endpoint = await readDescriptor(join(root, '.codex-workbench/host-bridge.json')); }
  catch (e) {
    if (e.code !== 'ENOENT') throw e;
    const globalDir = process.env.WORKBENCH_RUNTIME_DIR;
    if (!globalDir) return null;
    try { endpoint = await readDescriptor(join(globalDir, 'host-bridge.json')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  try { return await request(endpoint, { operation: 'event', project: root, session: event.session_id, event }); }
  catch (e) { if (e.cause?.code === 'ECONNREFUSED') return null; throw e; }
}
export async function bridgeCall(root, session, operation, args = {}) {
  const endpoint = await ensureBridge();
  return request(endpoint, { project: root, session, operation, ...args });
}
export async function ensureBridge() {
  if (!connection) connection = startBridge().catch(e => { connection = null; throw e; });
  return connection;
}
async function startBridge() {
  // PLUGIN_DATA is shared by Codex's plugin connections. One live MCP owner holds
  // original grant Maps and watchers; additional connections forward to that owner.
  const runtimeHome = process.env.WORKBENCH_RUNTIME_DIR ?? (process.env.PLUGIN_DATA ? join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'workbench-runtime') : null);
  const descriptorPath = runtimeHome ? join(runtimeHome, 'host-bridge.json') : null;
  let previous;
  if (descriptorPath) {
    try { previous = await readDescriptor(descriptorPath); await request(previous, { operation: 'ping' }); return previous; } catch {}
  }
  let ownerLock;
  if (runtimeHome) {
    await mkdir(runtimeHome, { recursive: true, mode: 0o700 });
    if ((await lstat(runtimeHome)).isSymbolicLink()) throw new Error('Runtime home cannot be a symlink.');
    ownerLock = join(runtimeHome, 'owner.lock');
    let owns = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      try { await mkdir(ownerLock, { mode: 0o700 }); await writeFile(join(ownerLock,'pid'), String(process.pid), { mode: 0o600 }); owns = true; break; }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        try { const ready = await readDescriptor(descriptorPath); await request(ready, { operation: 'ping' }); return ready; } catch {}
        let pid; try { pid = Number(await readFile(join(ownerLock,'pid'),'utf8')); } catch {}
        if (Number.isSafeInteger(pid) && pid > 0) {
          try { process.kill(pid,0); } catch (e) { if (e.code === 'ESRCH') { await rm(ownerLock, { recursive: true, force: true }); continue; } }
        }
        await new Promise(resolve => setTimeout(resolve,20));
      }
    }
    if (!owns) throw new Error('Another Workbench host owns the runtime but is not responding. Reconnect the plugin before issuing new grants.');
  }
  const token = previous?.token ?? randomBytes(32).toString('hex'), registered = new Set(Array.isArray(previous?.projects) ? previous.projects.filter(p => typeof p === 'string') : []);
  // A separately installed service survives MCP and app shutdown. Avoid a second
  // semantic writer when that single owner is present.
  let maintenanceOwner=false;
  if(runtimeHome)try{const owner=JSON.parse(await readFile(join(runtimeHome,'memory-maintenance.owner.lock'),'utf8'));process.kill(owner.pid,0);maintenanceOwner=true;}catch{}
  const reconciler = runtimeHome && !maintenanceOwner && !process.env.NODE_TEST_CONTEXT ? startMemoryReconciler({runtimeHome}) : null;
  let endpoint;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const presented = req.headers.authorization?.replace(/^Bearer /, '') ?? url.searchParams.get('token');
    if (!keyEqual(presented, token)) { res.writeHead(403); res.end('Forbidden'); return; }
    const respond = (status, value) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)); };
    try {
      if (req.method === 'GET' && url.pathname === '/assets/original-progress.js') {
        res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' }); res.end(await readFile(join(assets, 'original-progress.js'))); return;
      }
      if (req.method === 'GET' && ['/panel','/snapshot'].includes(url.pathname)) {
        const root = url.searchParams.get('project'), session = url.searchParams.get('session');
        if (!registered.has(root)) throw new Error('Project has not been registered by a Workbench tool.'); validSession(session);
        if (url.pathname === '/snapshot') { respond(200, await snapshot(root, session)); return; }
        const config = JSON.stringify({ project: root, session, token }).replaceAll('<', '\\u003c');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'self'" });
        res.end(`<!doctype html><html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Codex Workbench task progress</title><style>:root{font:14px system-ui;color-scheme:light dark;--dsh-composer-side-clearance:0px;--dsh-composer-card-max-width:1100px;--dsw-alias-bg-layer-1:#fff;--dsw-alias-bg-layer-2:#e8e9eb;--dsw-alias-border-l1:#d1d5da;--dsw-alias-brand-primary:#317e72;--dsw-alias-label-primary:#21252b;--dsw-alias-label-secondary:#606770;--dsw-alias-state-error-primary:#c53c36;--dsw-alias-state-success-primary:#26865a;--dsw-alias-state-warn-primary:#b07810}@media(prefers-color-scheme:dark){:root{--dsw-alias-bg-layer-1:#202329;--dsw-alias-bg-layer-2:#343941;--dsw-alias-border-l1:#414750;--dsw-alias-label-primary:#eef0f3;--dsw-alias-label-secondary:#b0b8c3;--dsw-alias-brand-primary:#69b9aa;--dsw-alias-state-success-primary:#7dc59b;--dsw-alias-state-warn-primary:#e3b65e;--dsw-alias-state-error-primary:#ef8d87}}body{margin:0;padding:24px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}#original{position:fixed;bottom:24px;left:20px;right:20px;max-width:1100px;margin:auto}.message{opacity:.65;padding:20px}h1{font-size:18px;font-weight:500}#context{padding-bottom:180px;max-width:1100px;margin:auto}#context h2{font-size:16px;line-height:1.5}#context li{padding:9px 0;line-height:1.5}#context li[data-status=completed]{opacity:.6}#context small,.context-state{color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}.task-status{font-size:11px;font-weight:600}#context li[data-status=in_progress] .task-status{color:var(--dsw-alias-brand-primary)}</style><h1>Codex task and goal progress</h1><div id="context"></div><div id="original"></div><div id="status" class="message">Connecting to the original progress host…</div><script>window.WORKBENCH_PANEL=${config}</script><script type="module" src="/assets/original-progress.js?token=${token}"></script></html>`); return;
      }
      if (req.method !== 'POST' || !['/rpc','/ui'].includes(url.pathname)) { respond(404, { error: 'Not found' }); return; }
      let text = ''; for await (const part of req) { text += part; if (text.length > 2 * 1024 * 1024) throw new Error('Host input exceeds limit.'); }
      const input = JSON.parse(text); if (input.operation === 'ping') { respond(200, { ready: true }); return; }
      const root = await projectRoot(input.project); validSession(input.session);
      const host = await originalHost(root);
      registered.add(root); endpoint.projects = [...registered];
      if (descriptorPath) {
        const temp = descriptorPath + '.' + randomBytes(8).toString('hex');
        await writeFile(temp, JSON.stringify(endpoint), { mode: 0o600 }); await rename(temp, descriptorPath);
      }
      const descriptor = join(await runtimeDir(root), 'host-bridge.json'), descriptorTemp = descriptor + '.' + randomBytes(8).toString('hex');
      await writeFile(descriptorTemp, JSON.stringify(endpoint), { mode: 0o600 }); await rename(descriptorTemp, descriptor);
      let result;
      if (url.pathname === '/ui') {
        if (!host.features.semantic) throw new Error('Workspace indexing is disabled in this project.');
        if (!['getStatus','rebuild'].includes(input.action)) throw new Error('Unknown index UI action.');
        const exec = await host.execFor(input.session);
        result = { ok: true, value: await host.services.workspaceIndexUi[input.action](exec.agent, exec.signal) };
      }
      else if (input.operation === 'event') result = await hostEvent(root, input.event);
      else if (input.operation === 'invoke') result = await host.invoke(input.name, input.args, input.session);
      else if (input.operation === 'snapshot') result = await snapshot(root, input.session);
      else if (input.operation === 'progress') {
        const session = await host.loadSession(input.session);
        if (input.args.action === 'set') {
          if ((input.args.objective !== undefined || input.args.goalStatus !== undefined) &&
            ((input.args.objective !== undefined && input.args.objective !== session.state.goalObjective) || (input.args.goalStatus ?? 'active') !== session.state.goalPhase)) await host.fold(session, 'goal/change', { kind: 'goal/change', operation: input.args.goalStatus === 'complete' ? 'complete' : input.args.goalStatus === 'blocked' ? 'block' : 'set',
            goal: { id: 'codex-plan', objective: input.args.objective ?? session.state.goalObjective ?? '', phase: input.args.goalStatus ?? 'active', revision: session.seq + 1 } });
          await host.fold(session, 'todo/write', { todos: input.args.tasks });
        }
        result = await snapshot(root, input.session);
      } else throw new Error('Unknown host operation.');
      respond(200, result ?? {});
    } catch (e) { respond(400, { error: e.message }); }
  });
  async function snapshot(root, sessionId) {
    const host = await originalHost(root), session = await host.loadSession(sessionId);
    const audit = await readRuntimeAudit(root, sessionId);
    const judge = audit.filter(record => record.kind === 'judge').at(-1) ?? null;
    const nativeShell = audit.filter(record => record.kind === 'hook' && record.event === 'PostToolUse' && ['Bash','bash','exec_command','functions.exec_command'].includes(record.tool)).at(-1);
    const nativeExitStatusObserved = nativeShell ? Boolean(nativeShell.authoritativeExit) : null;
    const savedMemory = await (await import('./state.mjs')).withSession(root, sessionId, state => state.memoryWorkflow ?? null);
    return { ...await host.snapshot(sessionId), objective: session.state.goalObjective, goalStatus: session.state.goalPhase, children: host.children(sessionId),
      judge, memoryWorkflow: savedMemory, memoryCapture: await memoryCaptureStatus(root,sessionId), nativeExitStatusObserved, application: 'codex', project: root, memoryScope: 'shared-project', evidenceScope: 'codex-only', session: sessionId, updatedAt: Date.now(),
      previewURL: `http://127.0.0.1:${endpoint.port}/panel?token=${token}&project=${encodeURIComponent(root)}&session=${encodeURIComponent(sessionId)}` };
  }
  try { await new Promise((resolve, reject) => { server.once('error', reject); server.listen(previous?.port ?? 0, '127.0.0.1', resolve); }); }
  catch (error) { if (ownerLock) await rm(ownerLock,{recursive:true,force:true}); throw error; }
  server.unref();
  endpoint = { application: 'codex', port: server.address().port, token, pid: process.pid, projects: [...registered] };
  if (descriptorPath) { await mkdir(dirname(descriptorPath), { recursive: true, mode: 0o700 }); await writeFile(descriptorPath, JSON.stringify(endpoint), { mode: 0o600 }); }
  return { ...endpoint, close: async () => { reconciler?.close();await closeOriginalHosts(); await new Promise(resolve => server.close(resolve)); if (ownerLock) await rm(ownerLock,{recursive:true,force:true}); } };
}
export async function closeBridge() {
  if (connection) { const endpoint = await connection; if (endpoint.close) await endpoint.close(); connection = null; }
}
