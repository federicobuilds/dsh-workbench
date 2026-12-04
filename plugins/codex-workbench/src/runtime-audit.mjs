import { readFile, writeFile, rename, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runtimeDir } from './state.mjs';
import { redactText } from '../vendor/redaction.mjs';
const queues = new Map();
export async function recordRuntimeAudit(root, record) {
  const pending = (queues.get(root) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const path = join(await runtimeDir(root), 'runtime-audit.json');
    let state = { application: 'codex', version: 1, records: [] };
    try { if ((await lstat(path)).isSymbolicLink()) throw new Error('Audit file cannot be a symlink.'); state = JSON.parse(await readFile(path,'utf8')); if (state.application !== 'codex') throw new Error('Foreign audit data.'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    // Only caller-selected metadata is persisted. Never record prompt/tool bodies.
    state.records = [...state.records, { time: Date.now(), ...record }].slice(-500);
    const temporary = path + '.' + randomUUID();
    await writeFile(temporary,JSON.stringify(state),{mode:0o600,flag:'wx'});await rename(temporary,path);
  });
  queues.set(root,pending);try { await pending; } finally { if (queues.get(root)===pending) queues.delete(root); }
}
export async function readRuntimeAudit(root, session) {
  try { const value = JSON.parse(await readFile(join(await runtimeDir(root),'runtime-audit.json'),'utf8')); if(value.application!=='codex')throw new Error('Foreign audit data.'); return value.records.filter(record=>!session || record.session===session || record.session==='codex-'+session); }
  catch(error) {if(error.code==='ENOENT')return [];throw error;}
}
export function safeDiagnostic(error) { return redactText(String(error?.message ?? error)).text.slice(0,300); }
