#!/usr/bin/env node
import {readFile,writeFile,mkdir,copyFile,lstat} from 'node:fs/promises';
import {spawn,execFileSync} from 'node:child_process';
import {join,dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {homedir} from 'node:os';
import {createHash} from 'node:crypto';
const root=dirname(dirname(fileURLToPath(import.meta.url))),source=join(root,'plugins/codex-workbench'),home=process.env.CODEX_HOME??join(homedir(),'.codex');
const installed=join(home,'plugins/cache/federico-workbench/codex-workbench/0.2.0'),marketplace=join(root,'plugin-marketplace/plugins/codex-workbench');
const files=['src/state.mjs','src/completed-turns.mjs','src/memory-maintenance.mjs','src/memory-reconciliation.mjs','src/memory-workflow.mjs','src/memory-daemon.mjs','src/memory-service.mjs','src/hook.mjs','src/native-events.mjs','src/host-bridge.mjs','src/engines.mjs','src/ui-entry.jsx','assets/original-progress.js','vendor/memory/memory.mjs','test/memory-reconciliation.test.mjs','README.md','skills/shared-workbench/SKILL.md'];
const stamp=new Date().toISOString().replaceAll(':','-'),backup=join(root,'reports/memory-reliability-2026-12-01/install-backups',stamp),receipt=[];
await mkdir(backup,{recursive:true});
for(const destination of [marketplace,installed]){
 if((await lstat(destination)).isSymbolicLink())throw Error('Refusing symlinked plugin destination');
 for(const rel of files){
  const from=join(source,rel),target=join(destination,rel),bytes=await readFile(from);let old=null;try{if((await lstat(target)).isSymbolicLink())throw Error('Refusing symlinked plugin file');old=await readFile(target);}catch(e){if(e.code!=='ENOENT')throw e;}
  if(old&&!old.equals(bytes)){const b=join(backup,destination===installed?'installed':'marketplace',rel);await mkdir(dirname(b),{recursive:true});await writeFile(b,old);}
  await mkdir(dirname(target),{recursive:true});await writeFile(target,bytes);if(!(await readFile(target)).equals(bytes))throw Error('Installed byte mismatch');
  receipt.push({path:target,sha256:createHash('sha256').update(bytes).digest('hex')});
 }
}
const runtime=join(home,'workbench-runtime'),label='com.federico.codex-memory-reconciliation',plist=join(homedir(),'Library/LaunchAgents',label+'.plist'),logs=join(runtime,'memory-service');
await mkdir(logs,{recursive:true,mode:0o700});await mkdir(dirname(plist),{recursive:true});
const xml=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const text=`<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(join(installed,'src/memory-daemon.mjs'))}</string></array><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>30</integer><key>EnvironmentVariables</key><dict><key>CODEX_HOME</key><string>${xml(home)}</string><key>WORKBENCH_RUNTIME_DIR</key><string>${xml(runtime)}</string><key>PATH</key><string>${xml(process.env.PATH??'/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin')}</string></dict><key>StandardOutPath</key><string>${xml(join(logs,'stdout.log'))}</string><key>StandardErrorPath</key><string>${xml(join(logs,'stderr.log'))}</string></dict></plist>\n`;
let before=null;try{if((await lstat(plist)).isSymbolicLink())throw Error('Refusing symlinked service plist');before=await readFile(plist,'utf8');}catch(e){if(e.code!=='ENOENT')throw e;}
if(before&&before!==text)await writeFile(join(backup,'previous-service.plist'),before);
await writeFile(plist,text,{mode:0o600});execFileSync('/usr/bin/plutil',['-lint',plist],{stdio:'pipe'});
const domain='gui/'+process.getuid();try{execFileSync('/bin/launchctl',['bootout',domain+'/'+label],{stdio:'pipe'});}catch{}
// Refresh the app-owned worker too; copying modules does not reload its imports.
try{const owner=JSON.parse(await readFile(join(runtime,'memory-maintenance.owner.lock'),'utf8'));if(owner.origin==='codex-app'&&owner.script===join(installed,'src/memory-daemon.mjs')){process.kill(owner.pid,'SIGTERM');for(let n=0;n<40;n++){try{process.kill(owner.pid,0);}catch{break;}await new Promise(r=>setTimeout(r,100));}}}catch{}
// Bootstrap an app-owned worker before the login fallback.
const log=await import('node:fs').then(fs=>fs.openSync(join(logs,'app-worker.log'),'a',0o600));
const worker=spawn(process.execPath,[join(installed,'src/memory-daemon.mjs'),'--app-worker'],{detached:true,env:{...process.env,WORKBENCH_RUNTIME_DIR:runtime},stdio:['ignore',log,log]});worker.unref();(await import('node:fs')).closeSync(log);
await new Promise(r=>setTimeout(r,500));
for(let attempt=0;attempt<8;attempt++)try{execFileSync('/bin/launchctl',['bootstrap',domain,plist],{stdio:'pipe'});break;}catch(error){if(attempt===7)throw error;await new Promise(r=>setTimeout(r,500));}
const status=execFileSync('/bin/launchctl',['print',domain+'/'+label],{encoding:'utf8'});
const loaded=/gui\/\d+\//.test(status)&&/program = /.test(status);
await writeFile(join(root,'reports/memory-reliability-2026-12-01/installation.json'),JSON.stringify({at:new Date().toISOString(),files:receipt,service:{label,plist,loaded},backup},null,2)+'\n');
console.log(JSON.stringify({installedFiles:receipt.length,service:label,loaded,backup}));
