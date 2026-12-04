#!/usr/bin/env node
// Persistent completion service. Hooks only register/observe sources; this owner
// finishes bounded maintenance when the originating chat is idle or the MCP closes.
import {open,readFile,rm,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {startMemoryReconciler} from './memory-reconciliation.mjs';
import {cancelMemoryReviewers} from './memory-maintenance.mjs';
import {fileURLToPath} from 'node:url';
const runtimeHome=process.env.WORKBENCH_RUNTIME_DIR??join(process.env.CODEX_HOME??join(homedir(),'.codex'),'workbench-runtime');
await mkdir(runtimeHome,{recursive:true,mode:0o700});
const path=join(runtimeHome,'memory-maintenance.owner.lock'),script=fileURLToPath(import.meta.url),origin=process.argv.includes('--app-worker')?'codex-app':'launchagent';let lock;
while(!lock){
 try{lock=await open(path,'wx',0o600);await lock.writeFile(JSON.stringify({pid:process.pid,startedAt:Date.now(),origin,script}));}
 catch(e){if(e.code!=='EEXIST')throw e;let previous;try{previous=JSON.parse(await readFile(path,'utf8'));process.kill(previous.pid,0);}catch(probe){if(probe.code==='ESRCH'){await rm(path,{force:true});continue;}}
  if(origin==='codex-app'){
   if(previous?.origin!=='launchagent'||previous.script!==script)process.exit(0);
   // Only replace our own known fallback, never an arbitrary PID or active app owner.
   process.kill(previous.pid,'SIGTERM');await new Promise(r=>setTimeout(r,250));
  }else await new Promise(r=>setTimeout(r,15000));
 }
}
if(!lock)throw Error('Could not recover memory maintenance owner lock');
const service=startMemoryReconciler({runtimeHome}),keepAlive=setInterval(()=>{},3600000);
let stopping=false;
const stop=async()=>{if(stopping)return;stopping=true;service.close();cancelMemoryReviewers();clearInterval(keepAlive);await lock.close();await rm(path,{force:true});process.exit(0);};
process.on('SIGTERM',stop);process.on('SIGINT',stop);
