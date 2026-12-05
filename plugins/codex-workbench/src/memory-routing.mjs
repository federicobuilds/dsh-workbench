import {lstat,readFile,realpath} from 'node:fs/promises';
import {isAbsolute,join,resolve} from 'node:path';
import {contained,validSession} from './state.mjs';
import {resolveSessionProject} from '../vendor/memory/memory.mjs';

async function config(root){
 const path=join(root,'.codex-workbench/config.json');
 try{const st=await lstat(path);if(!st.isFile()||st.isSymbolicLink()||st.size>32768)throw Error('Unsafe memory routing configuration');const value=JSON.parse(await readFile(path,'utf8'));if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Invalid memory routing configuration');return value;}
 catch(e){if(e.code==='ENOENT'||e.code==='ENOTDIR')return {};throw e;}
}
async function canonical(path){
 if(typeof path!=='string'||!isAbsolute(path))throw Error('Source workspace must be absolute');
 try{if((await lstat(path)).isSymbolicLink())throw Error('Source workspace cannot be a symlink');return await realpath(path);}
 catch(e){if(e.code==='ENOENT'||e.code==='ENOTDIR')return resolve(path);throw e;}
}
async function granted(owner,session,cwd){
 validSession(session);const entries=(await config(owner)).memorySources;
 if(entries===undefined)return false;
 if(!Array.isArray(entries)||entries.length>128)throw Error('memorySources must be a bounded list of session-bound source grants');
 const source=await canonical(cwd);
 for(const entry of entries){
  if(!entry||typeof entry!=='object'||typeof entry.session!=='string'||typeof entry.cwd!=='string'||!isAbsolute(entry.cwd))throw Error('Invalid memory source grant');
  validSession(entry.session);
  if(entry.session===session&&await canonical(entry.cwd)===source)return true;
 }
 return false;
}

// Existing descendant mappings stay strict. An external source mapping needs an
// exact reciprocal grant in the existing owner's local configuration.
export async function resolveMemoryOwner(root,session,engine,signal){
 if(session===undefined||session===null)return resolveSessionProject(null,root,engine,signal);
 validSession(session);
 const settings=await config(root);let target=settings.memoryProject,sessionTarget=false;
 if(settings.memoryProjects!==undefined){
  if(!Array.isArray(settings.memoryProjects)||settings.memoryProjects.length>128)throw Error('memoryProjects must be a bounded list of exact-session routes');
  const seen=new Set();
  for(const entry of settings.memoryProjects){
   if(!entry||typeof entry!=='object'||typeof entry.session!=='string'||typeof entry.project!=='string'||!isAbsolute(entry.project))throw Error('Invalid exact-session memory project route');
   validSession(entry.session);if(seen.has(entry.session))throw Error('Duplicate exact-session memory project route');seen.add(entry.session);
   if(entry.session===session){target=entry.project;sessionTarget=true;}
  }
 }
 if(typeof target==='string'&&isAbsolute(target)){
  const source=await canonical(root),destination=await realpath(target);
  if(!contained(source,destination)){
   const owner=(await engine.memoryRootOf(destination)).project;
   if(!await granted(owner,session,source))throw Error('External memoryProject requires an exact owner-side source grant');
   return owner;
  }
  if(sessionTarget)return (await engine.memoryRootOf(destination)).project;
 }
 return resolveSessionProject(null,root,engine,signal);
}

export async function resolveMemoryRoute(root,owner,session,cwd,engine,signal){
 try{
  const source=await canonical(cwd);
  if(contained(root,source)){
   const nearest=await resolveMemoryOwner(source,session,engine,signal);
   if(!nearest||nearest===owner)return {owner,reason:'workspace'};
   return {reason:'Source workspace has a different memory authority'};
  }
  if(await granted(owner,session,source))return {owner,reason:'explicit-session-grant'};
  // A different cwd inside the same verified authority (including a native git
  // worktree) is not a cross-project grant. Missing/deleted aliases need proof.
  try{if(await resolveMemoryOwner(source,session,engine,signal)===owner)return {owner,reason:'same-authority'};}catch(e){if(!['ENOENT','ENOTDIR'].includes(e.code))throw e;}
  return {reason:'Completed turn belongs to another workspace; explicit session routing grant required'};
 }catch(e){return {reason:String(e.message).slice(0,240)};}
}
