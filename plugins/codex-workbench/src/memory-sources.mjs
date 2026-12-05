// Exact-session transcript locators only. No narrative or decompressed copies are
// stored here; the caller keeps this small directory cursor with capture state.
import {lstat,realpath,readdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {contained,validSession} from './state.mjs';
import {validateSourceHeader} from './completed-turns.mjs';

export async function resolveMemorySources(session,home,{registeredPath,knownPaths=[],discovery,candidateLimit=128,deadlineMs=2000}={}){
 validSession(session);home=resolve(home);const roots=[join(home,'sessions'),join(home,'archived_sessions')];
 const allowed=path=>roots.some(root=>contained(root,resolve(path)));
 const sources=new Map(),rejected=[];let rejectedCount=0,missingRegistered=false,registeredRejected=false;
 const reject=(path,error)=>{rejectedCount++;if(rejected.length<16)rejected.push({path,reason:String(error.message).slice(0,240)});};
 const admit=async path=>{
  if(typeof path!=='string'||!allowed(path)){reject(String(path),Error('Transcript locator is outside Codex source roots'));return;}
  try{const value=await validateSourceHeader(path,home,session);sources.set(value.path,{path:value.path,identity:String(value.stat.ino)+':'+value.stat.size+':'+value.stat.mtimeMs});}
  catch(error){if(path===registeredPath){registeredRejected=true;missingRegistered=['ENOENT','ENOTDIR'].includes(error.code);}reject(path,error);}
 };
 // A registered path still needs the exact header check. Older rows may retain
 // valid archive candidates when the original pathname has gone away.
 for(const path of new Set([registeredPath,...knownPaths].filter(Boolean)))await admit(path);
 const rootIdentities=await Promise.all(roots.map(async path=>{try{const s=await lstat(path);return String(s.ino)+':'+s.mtimeMs;}catch{return 'missing';}}));
 const old=discovery?.version===1?discovery:null;
 const refresh=old&&(!old.queue?.length&&Date.now()-(old.finishedAt??0)>60000||JSON.stringify(old.rootIdentities)!==JSON.stringify(rootIdentities));
 const previous=refresh?null:old;
 const queue=previous?.queue?.map(x=>({...x}))??roots.map(path=>({path,index:0}));
 const max=Math.max(1,Math.min(10000,Number(candidateLimit)||128));const until=Date.now()+Math.max(1,Math.min(10000,Number(deadlineMs)||2000));let visited=0;
 while(queue.length&&visited<max&&Date.now()<until){
  const item=queue[0];
  if(typeof item.path!=='string'||!allowed(item.path)){queue.shift();reject(String(item.path),Error('Unsafe discovery directory'));continue;}
  let names,st;
  try{st=await lstat(item.path);if(st.isSymbolicLink()||!st.isDirectory()||!allowed(await realpath(item.path)))throw Error('Symlink or unsafe discovery directory');names=(await readdir(item.path)).sort();}
  catch(error){queue.shift();if(error.code!=='ENOENT')reject(item.path,error);continue;}
  const identity=String(st.ino)+':'+st.mtimeMs;
  if(item.identity&&item.identity!==identity)item.index=0;
  item.identity=identity;
  let descend=false;
  while(item.index<names.length&&visited<max&&Date.now()<until){
   const path=join(item.path,names[item.index]),entry=await lstat(path).catch(()=>null);
   if(entry?.isDirectory()&&!entry.isSymbolicLink()){
    if(Math.min(...roots.filter(root=>contained(root,path)).map(root=>path.slice(root.length).split('/').length))>64)throw Error('Discovery directory depth exceeds supported limit');
    if(!queue.some(x=>x.path===path)){queue.unshift({path,index:0});descend=true;}
   }else if(names[item.index].includes(session)&&/\.jsonl(?:\.zst)?$/.test(path))await admit(path);
   item.index++;visited++;if(descend)break;
  }
  if(descend)continue;
  if(item.index>=names.length)queue.shift();else break;
 }
 return {sources:[...sources.values()],discovery:{version:1,queue,rootIdentities,...(queue.length?{}:{finishedAt:previous&&!previous.queue?.length&&previous.finishedAt?previous.finishedAt:Date.now()})},caughtUp:queue.length===0,missingRegistered,registeredRejected,rejected,rejectedCount,visited};
}
