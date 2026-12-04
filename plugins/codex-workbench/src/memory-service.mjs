// Start from a native Codex hook to retain the app's macOS folder authority.
// The LaunchAgent remains a fallback; it cannot inherit app privacy grants.
import {spawn} from 'node:child_process';
import {readFile,mkdir,open} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
export async function ensureAppMemoryService({runtimeHome=process.env.WORKBENCH_RUNTIME_DIR??join(process.env.CODEX_HOME??join(homedir(),'.codex'),'workbench-runtime')}={}){
 const script=fileURLToPath(new URL('./memory-daemon.mjs',import.meta.url));
 try{const owner=JSON.parse(await readFile(join(runtimeHome,'memory-maintenance.owner.lock'),'utf8'));process.kill(owner.pid,0);if(owner.origin==='codex-app')return;}catch{}
 await mkdir(join(runtimeHome,'memory-service'),{recursive:true,mode:0o700});
 const log=await open(join(runtimeHome,'memory-service/app-worker.log'),'a',0o600);
 try{const child=spawn(process.execPath,[script,'--app-worker'],{detached:true,env:{...process.env,WORKBENCH_RUNTIME_DIR:runtimeHome},stdio:['ignore',log.fd,log.fd]});child.on('error',()=>{});child.unref();}finally{await log.close();}
}
