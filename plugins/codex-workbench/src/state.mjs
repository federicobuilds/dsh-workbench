import { mkdir, readFile, writeFile, rename, rm, lstat, realpath, copyFile, link, chmod } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { homedir, hostname } from 'node:os';
import { isAbsolute, join, relative, sep, dirname } from 'node:path';
import { initSessionProjectionState } from '../vendor/progress.js';

export const sha = value => createHash('sha256').update(value).digest('hex');
export async function projectRoot(root) {
  if (typeof root !== 'string' || !isAbsolute(root)) throw new Error('An absolute project root is required.');
  const st = await lstat(root);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('Project must be a real directory.');
  const canonical = await realpath(root);
  if (canonical === '/' || canonical === await realpath(homedir())) throw new Error('Choose a specific project, not home or the filesystem root.');
  return canonical;
}
export async function discoverProject(cwd) {
  const start = await projectRoot(cwd);
  if (process.env.WORKBENCH_PROJECT_ROOT) {
    const configured = await projectRoot(process.env.WORKBENCH_PROJECT_ROOT);
    if (!contained(configured, start)) throw new Error('Working directory is outside WORKBENCH_PROJECT_ROOT.');
    return configured;
  }
  let candidate = start;
  while (true) {
    for (const marker of ['.kilocode/memory/INDEX.md', '.git']) {
      try { await lstat(join(candidate, marker)); return candidate; }
      catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e; }
    }
    const parent = dirname(candidate);
    if (parent === candidate) return start;
    candidate = parent;
  }
}
export function contained(root, target) {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
}
export async function runtimeDir(root) {
  const path = join(root, '.codex-workbench');
  await mkdir(path, { recursive: true, mode: 0o700 });
  if ((await lstat(path)).isSymbolicLink() || !contained(root, await realpath(path))) throw new Error('Unsafe runtime directory.');
  return path;
}
export async function semanticIndexDir(root) {
  // Derived, frequently rewritten indexes belong to this Mac, not cloud sync.
  const path = join(await realpath(homedir()), '.codex', 'workbench-cache', 'semantic');
  await mkdir(path, { recursive: true, mode: 0o700 });
  if ((await lstat(path)).isSymbolicLink() || await realpath(path) !== path) throw new Error('Unsafe semantic cache directory.');
  const name = sha(root).slice(0, 32) + '.jsonl';
  const target = join(path, name);
  try { await lstat(target); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const previous = join(root, '.codex-workbench', 'semantic', name);
    let st;
    try { st = await lstat(previous); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (st?.isFile() && !st.isSymbolicLink()) {
      const temp = target + '.' + randomUUID() + '.tmp';
      try {
        await copyFile(previous, temp); await chmod(temp, 0o600);
        try { await link(temp, target); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      } finally { await rm(temp, { force: true }); }
    }
  }
  return path;
}
export async function configFor(root) {
  const defaults = { memory: true, progress: true, verification: true, semantic: true, judge: true };
  try {
    const path = join(root, '.codex-workbench', 'config.json');
    if ((await lstat(path)).isSymbolicLink()) throw new Error('Config cannot be a symlink.');
    const value = JSON.parse(await readFile(path, 'utf8'));
    for (const key of Object.keys(defaults)) if (typeof value[key] === 'boolean') defaults[key] = value[key];
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return defaults;
}
export async function settingsFor(root) {
  const features = await configFor(root);
  try {
    const raw = JSON.parse(await readFile(join(root, '.codex-workbench/config.json'), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Workbench settings must be an object.');
    return { ...raw, ...features };
  } catch (e) { if (e.code === 'ENOENT') return features; throw e; }
}
export function validSession(id) {
  if (typeof id !== 'string' || !/^[\w.-]{1,160}$/.test(id)) throw new Error('A valid Codex session ID is required.');
  return id;
}
export async function withSession(root, id, update) {
  validSession(id);
  const dir = await runtimeDir(root), path = join(dir, sha(id) + '.json'), lock = path + '.lock';
  let locked = false;const token=randomUUID();
  for (let i = 0; i < 100; i++) {
    try { await mkdir(lock, { mode: 0o700 }); await writeFile(join(lock,'owner.json'),JSON.stringify({pid:process.pid,host:hostname(),token}),{mode:0o600,flag:'wx'});locked = true; break; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const st=await lstat(lock).catch(()=>null);if(!st)continue;if(st.isSymbolicLink()||!st.isDirectory())throw Error('Unsafe session lock');
      let abandoned=false;
      try{const owner=JSON.parse(await readFile(join(lock,'owner.json'),'utf8'));if(owner.host===hostname()&&Number.isSafeInteger(owner.pid)&&owner.pid>0)try{process.kill(owner.pid,0);}catch(probe){abandoned=probe.code==='ESRCH';}}
      catch(probe){if(probe.code==='ENOENT'&&Date.now()-st.mtimeMs>86400000){const {readdir}=await import('node:fs/promises');abandoned=(await readdir(lock)).length===0;}}
      if(abandoned){const current=await lstat(lock).catch(()=>null);if(current?.ino===st.ino){const retired=lock+'.retired-'+token;try{await rename(lock,retired);await rm(retired,{recursive:true,force:true});continue;}catch(probe){if(probe.code!=='ENOENT')throw probe;}}}
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  if (!locked) throw new Error('Session is busy; retry. A crashed process may have left ' + lock);
  let temp;
  try {
    let state, previous;
    try {
      if ((await lstat(path)).isSymbolicLink()) throw new Error('Session state cannot be a symlink.');
      previous = await readFile(path, 'utf8');
      state = JSON.parse(previous);
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (state && (state.sessionId !== id || state.project !== root || (state.application && state.application !== 'codex'))) throw new Error('Session data does not belong to this Codex chat and project.');
    state ??= { application: 'codex', version: 1, sessionId: id, project: root, seq: 0, seen: [], receipts: [],
      progress: initSessionProjectionState({ id, cwd: root }), completedTasks: [] };
    state.application = 'codex';
    const result = await update(state);
    const serialized = JSON.stringify(state);
    if (serialized === previous) return result;
    temp = path + '.' + randomUUID() + '.tmp';
    await writeFile(temp, serialized, { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
    return result;
  } finally { if (temp) await rm(temp, { force: true });const owner=JSON.parse(await readFile(join(lock,'owner.json'),'utf8').catch(()=>'{}'));if(owner.token===token)await rm(lock, { recursive: true }); }
}
