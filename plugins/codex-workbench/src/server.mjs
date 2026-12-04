#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { toolDefinitions, callTool } from './tools.mjs';
import { discoverProject } from './state.mjs';
import { closeEngines } from './engines.mjs';
import { ensureBridge } from './host-bridge.mjs';

// Plugin MCP processes start in the installed plugin directory, not the chat cwd.
// Each call therefore names its project. An optional configured root restricts calls.
process.env.WORKBENCH_RUNTIME_DIR ??= join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'workbench-runtime');
const root = process.env.WORKBENCH_PROJECT_ROOT ? await discoverProject(process.env.WORKBENCH_PROJECT_ROOT) : null;
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
async function request(message) {
  if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    send({ jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC request.' } }); return;
  }
  if (!Object.hasOwn(message, 'id')) return;
  try {
    let result;
    if (message.method === 'initialize') await ensureBridge();
    if (message.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'codex-workbench', version: '0.2.0' }, instructions: `Workbench ${root ? 'is restricted to ' + root : 'requires the current task project explicitly on each call'}. Codex owns progress, timing, native check and job evidence. Project memory is intentionally shared with DSH/Kilo. Open workbench_progress previewURL for the original human controls; the model receives original budgets and pace guidance. Progress is reported task completion and experimental timing; verification covers only declared inputs.` };
    else if (message.method === 'ping') result = {};
    else if (message.method === 'tools/list') result = { tools: toolDefinitions };
    else if (message.method === 'tools/call') {
      try {
        const value = await callTool(root, message.params?.name, message.params?.arguments ?? {});
        result = { content: [{ type: 'text', text: JSON.stringify(value) }] };
      } catch (e) { result = { isError: true, content: [{ type: 'text', text: e.message }] }; }
    } else { send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found.' } }); return; }
    send({ jsonrpc: '2.0', id: message.id, result });
  } catch { send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Workbench request failed.' } }); }
}
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const active = new Set();
lines.on('line', line => {
  if (Buffer.byteLength(line) > 2 * 1024 * 1024) { send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request exceeds limit.' } }); return; }
  let message;
  try { message = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON.' } }); return; }
  const pending = request(message); active.add(pending); pending.finally(() => active.delete(pending));
});
lines.on('close', async () => { await Promise.allSettled([...active]); await closeEngines(); });
process.on('SIGTERM', async () => { await closeEngines(); process.exit(0); });
