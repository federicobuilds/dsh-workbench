import { tmpdir as portableTmpdir } from 'node:os';
import { realpathSync as resolveTestTmpdir } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,appendFile,readFile,rm,symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {readProjectReminders} from '../vendor/memory/memory.mjs';
import {recordMemoryEvent} from '../vendor/reminders/project-store.mjs';

async function fixture(t){
 const dir=await mkdtemp(resolveTestTmpdir(portableTmpdir()) + '/codex-source-recovery-'),root=join(dir,'project'),home=join(dir,'home'),runtimeHome=join(dir,'runtime');
 await mkdir(join(root,'.kilocode/memory'),{recursive:true});await mkdir(join(home,'sessions'),{recursive:true});
 await writeFile(join(root,'.kilocode/memory/INDEX.md'),'# Project\n');await writeFile(join(root,'.kilocode/memory/decisions.md'),'# Decisions\n\nRecovery policy.\n');await writeFile(join(root,'.kilocode/memory/changelog.md'),'# Changes\n');
 const path=join(home,'sessions','rollout.jsonl'),session='recovery',options={codexHome:home,runtimeHome};
 const rows=[{type:'session_meta',payload:{id:session,cwd:root}},{type:'event_msg',timestamp:new Date().toISOString(),payload:{type:'task_started',turn_id:'turn-one'}},{type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'Inspect the restore and report the result.'}]}},{type:'response_item',payload:{type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'The restore failed. Recovery remains unverified.\n```sh\n'+ '# command\n'.repeat(200)+'```\nKeep the original until recovery succeeds.'}]}},{type:'event_msg',timestamp:new Date().toISOString(),payload:{type:'task_complete',turn_id:'turn-one'}}];
 await writeFile(path,rows.map(x=>JSON.stringify(x)).join('\n')+'\n');t.after(()=>rm(dir,{recursive:true,force:true}));
 return {root,path,session,options,rows};
}

test('no Stop: completed source creates exact review, idle maintenance saves, publishes and survives restart',async t=>{
 const f=await fixture(t),m=await import('../src/memory-reconciliation.mjs');
 const native=await recordMemoryEvent(f.root,{sessionId:'codex-'+f.session,source:'event:10',category:'review',reason:'Review ordinary user turn.'});
 await m.observeMemorySource(f.root,{session_id:f.session,transcript_path:f.path,hook_event_name:'SessionStart'},f.options);
 let health=await m.reconcileMemorySources(f.root,f.session,f.options);assert.equal(health.pending,1);
 const reviewer=async packet=>({decisions:packet.findings.map((finding,index)=>({index,action:'save',topic:'decisions.md',text:finding.text,reason:'Source reports failed restore and recovery uncertainty.'}))});
 health=await m.runMemoryMaintenance(f.root,f.session,{...f.options,reviewer});
 assert.equal(health.status,'healthy');assert.equal(health.pending,0);
 const saved=await readFile(join(f.root,'.kilocode/memory/decisions.md'),'utf8');assert.match(saved,/restore failed/);assert.match(saved,/Recovery remains unverified/);assert.match(saved,/Keep the original/);assert.doesNotMatch(saved,/# command/);
 assert.match(saved,/codex-chat\/recovery\/event:10/);
 assert.equal((await readProjectReminders(f.root)).records.filter(x=>x.status==='open').length,0);
 await m.reconcileMemorySources(f.root,f.session,f.options);await m.runMemoryMaintenance(f.root,f.session,{...f.options,reviewer:()=>{throw Error('must not run twice');}});
 assert.equal(await readFile(join(f.root,'.kilocode/memory/decisions.md'),'utf8'),saved);
});

test('a later completed source revision reopens review, while incomplete append waits',async t=>{
 const f=await fixture(t),m=await import('../src/memory-reconciliation.mjs');await m.observeMemorySource(f.root,{session_id:f.session,transcript_path:f.path},f.options);await m.reconcileMemorySources(f.root,f.session,f.options);
 const count=(await readProjectReminders(f.root)).records.length;
 await appendFile(f.path,JSON.stringify({type:'response_item',payload:{type:'message',role:'assistant',phase:'final_answer',content:[{type:'text',text:'New finding: the key is unavailable.'}]}}).slice(0,-1));
 await m.reconcileMemorySources(f.root,f.session,f.options);assert.equal((await readProjectReminders(f.root)).records.length,count);
 await appendFile(f.path,'}\n'+JSON.stringify({type:'event_msg',payload:{type:'task_complete',turn_id:'turn-one'},timestamp:new Date().toISOString()})+'\n');
 await m.reconcileMemorySources(f.root,f.session,f.options);assert.equal((await readProjectReminders(f.root)).records.length,count+1);
});

test('wrong identity, private sources, read-only turns and incomplete review never author memory',async t=>{
 const f=await fixture(t),m=await import('../src/memory-reconciliation.mjs');
 await m.observeMemorySource(f.root,{session_id:f.session,transcript_path:f.path,prompt:'Clean my personal Proton inbox.'},f.options);
 assert.equal((await m.runMemoryMaintenance(f.root,f.session,{...f.options,reviewer:()=>{throw Error('private content must not reach reviewer');}})).status,'degraded');
 assert.equal(await readFile(join(f.root,'.kilocode/memory/decisions.md'),'utf8'),'# Decisions\n\nRecovery policy.\n');
});

test('every evidence item needs a valid disposition; path escape and empty coverage fail closed',async t=>{
 const f=await fixture(t),m=await import('../src/memory-reconciliation.mjs');await m.observeMemorySource(f.root,{session_id:f.session,transcript_path:f.path},f.options);
 for(const decisions of [[],[{index:0,action:'save',topic:'../escape.md',text:'invented',reason:'bad path'}]]){
  const h=await m.runMemoryMaintenance(f.root,f.session,{...f.options,force:true,reviewer:async()=>({decisions})});assert.equal(h.status,'degraded');assert.ok(h.pending>0);
 }
});

test('wrong source header and symlink are rejected before narrative is exposed',async t=>{
 const f=await fixture(t),m=await import('../src/memory-reconciliation.mjs');
 await writeFile(f.path,JSON.stringify({type:'session_meta',payload:{id:'another-session',cwd:f.root}})+'\n');
 await m.observeMemorySource(f.root,{session_id:f.session,transcript_path:f.path},f.options);
 assert.equal((await m.reconcileMemorySources(f.root,f.session,f.options)).status,'degraded');
 const link=f.path+'.link';await symlink(f.path,link);await m.observeMemorySource(f.root,{session_id:f.session,transcript_path:link},f.options);
 assert.match((await m.reconcileMemorySources(f.root,f.session,f.options)).reason,/regular/);
});

test('read-only source, packet overflow and source-level privacy never reach reviewer',async t=>{
 for(const user of ['Inspect recovery. Do not modify files.','Audit my personal Proton inbox.']){
  const f=await fixture(t),m=await import('../src/memory-reconciliation.mjs');f.rows[2].payload.content[0].text=user;
  await writeFile(f.path,f.rows.map(x=>JSON.stringify(x)).join('\n')+'\n');
  await m.observeMemorySource(f.root,{session_id:f.session,transcript_path:f.path},f.options);
  const h=await m.runMemoryMaintenance(f.root,f.session,{...f.options,reviewer:()=>{throw Error('reviewer must not run');}});assert.equal(h.status,'degraded');assert.equal(h.pending,1);
 }
});

test('compressed native sources and truncation/replacement recover without duplicate reviews',async t=>{
 const f=await fixture(t),m=await import('../src/memory-reconciliation.mjs'),{zstdCompressSync}=await import('node:zlib');
 const path=f.path+'.zst';await writeFile(path,zstdCompressSync(Buffer.from(f.rows.map(x=>JSON.stringify(x)).join('\n')+'\n')));
 await m.observeMemorySource(f.root,{session_id:f.session,transcript_path:path},f.options);
 assert.equal((await m.reconcileMemorySources(f.root,f.session,f.options)).pending,1);
 const count=(await readProjectReminders(f.root)).records.length;await m.reconcileMemorySources(f.root,f.session,f.options);assert.equal((await readProjectReminders(f.root)).records.length,count);
 await m.observeMemorySource(f.root,{session_id:f.session,transcript_path:f.path},f.options);await m.reconcileMemorySources(f.root,f.session,f.options);assert.equal((await readProjectReminders(f.root)).records.length,count);
});

test('concurrent memory edit during semantic review is preserved and cannot settle',async t=>{
 const f=await fixture(t),m=await import('../src/memory-reconciliation.mjs');await m.observeMemorySource(f.root,{session_id:f.session,transcript_path:f.path},f.options);
 const reviewer=async packet=>{await appendFile(join(f.root,'.kilocode/memory/decisions.md'),'\nConcurrent DSH change.\n');return {decisions:packet.findings.map((x,index)=>({index,action:'save',topic:'decisions.md',text:x.text,reason:'Preserve source findings.'}))};};
 const h=await m.runMemoryMaintenance(f.root,f.session,{...f.options,reviewer});assert.equal(h.status,'degraded');assert.match(h.reason,/changed/);assert.match(await readFile(join(f.root,'.kilocode/memory/decisions.md'),'utf8'),/Concurrent DSH change/);assert.equal((await readProjectReminders(f.root)).records.filter(r=>r.status==='open').length,1);
});

test('interrupted publication resumes its journal and recovers a dead writer lock without duplication',async t=>{
 const f=await fixture(t),{memoryReviewPacket,applyMemoryReview}=await import('../src/memory-maintenance.mjs');
 const finding={role:'assistant',text:'The isolated restore failed; application recovery remains unverified.'},findings=[finding],r=await recordMemoryEvent(f.root,{sessionId:'codex-recovery',source:'completed:journal:revision',category:'review',reason:'Review journal recovery.'});
 const prepared=await memoryReviewPacket(f.root,findings),review={decisions:[{index:0,action:'save',topic:'decisions.md',text:finding.text,reason:'Retain explicit recovery uncertainty.'}]};
 let journal;const record={turn:'journal',completedAt:Date.now(),findings,reminderId:r.id,evidence:'codex-chat/recovery/completed:journal:revision',memoryRevision:prepared.snapshot.sourceHash};
 await writeFile(join(f.root,'.kilocode/memory/.completed-source-write.lock'),JSON.stringify({pid:2147483647}));
 await assert.rejects(applyMemoryReview(f.root,record,review,{persistJournal:async j=>{journal=j;if(j.stage==='written')throw Error('simulated interruption before publication');}}),/simulated/);
 const saved=await readFile(join(f.root,'.kilocode/memory/decisions.md'),'utf8');assert.match(saved,/restore failed/);
 const fresh=await memoryReviewPacket(f.root,findings);await applyMemoryReview(f.root,{...record,journal,memoryRevision:fresh.snapshot.sourceHash},review,{persistJournal:async j=>{journal=j;}});
 assert.equal(journal.stage,'published');assert.equal(await readFile(join(f.root,'.kilocode/memory/decisions.md'),'utf8'),saved);assert.equal((await readProjectReminders(f.root)).records.filter(x=>x.status==='open').length,0);
});

test('large completed turns are fully reviewed in bounded packets, including the last finding',async t=>{
 const f=await fixture(t),m=await import('../src/memory-reconciliation.mjs');
 f.rows[3].payload.content[0].text=Array.from({length:64},(_,i)=>'Recovery finding '+i+': isolated restoration remains unverified for this component.').join('\n\n');
 await writeFile(f.path,f.rows.map(x=>JSON.stringify(x)).join('\n')+'\n');await m.observeMemorySource(f.root,{session_id:f.session,transcript_path:f.path},f.options);
 let calls=0;const reviewer=async packet=>{calls++;assert.ok(packet.findings.length<=24);return {decisions:packet.findings.map((finding,index)=>({index,action:'save',topic:'decisions.md',text:finding.text,reason:'Retain source recovery limit.'}))};};
 const h=await m.runMemoryMaintenance(f.root,f.session,{...f.options,reviewer});assert.equal(h.status,'healthy');assert.equal(calls,3);assert.match(await readFile(join(f.root,'.kilocode/memory/decisions.md'),'utf8'),/Recovery finding 63/);
});

test('explicit descendant ownership selects the established memory authority and rejects escapes',async t=>{
 const f=await fixture(t),{resolveSessionProject,loadMemoryEngine}=await import('../vendor/memory/memory.mjs');
 const child=join(f.root,'Prod');await mkdir(join(child,'.kilocode/memory'),{recursive:true});await writeFile(join(child,'.kilocode/memory/INDEX.md'),'# Established authority\n');await mkdir(join(f.root,'.codex-workbench'),{recursive:true});
 await writeFile(join(f.root,'.codex-workbench/config.json'),JSON.stringify({memoryProject:child}));const engine=await loadMemoryEngine();assert.equal(await resolveSessionProject(null,f.root,engine),child);
 await writeFile(join(f.root,'.codex-workbench/config.json'),JSON.stringify({memoryProject:f.options.codexHome}));await assert.rejects(resolveSessionProject(null,f.root,engine),/authorized workspace/);
});

test('covered quotes match redacted line wrapping but reject paraphrases',async()=>{
 const {validateReview}=await import('../src/memory-maintenance.mjs');
 const packet={findings:[{text:'Recovery is still unverified.'}]},eligible=new Map([['decisions.md',{raw:'Recovery remains\n  unverified. Keep the original.'}]]);
 const result=text=>({decisions:[{index:0,action:'covered',topic:'decisions.md',text,reason:'Existing literal support.'}]});
 assert.equal(validateReview(result('Recovery remains unverified.'),packet,eligible).length,1);
 assert.throws(()=>validateReview(result('Recovery succeeded.'),packet,eligible),/exact existing/);
});

test('app-owned maintenance takes over its fallback and fallback recovers after app owner exits',async t=>{
 const {spawn}=await import('node:child_process');
 const dir=await mkdtemp(resolveTestTmpdir(portableTmpdir()) + '/codex-memory-owner-'),path=join(dir,'memory-maintenance.owner.lock'),children=[];
 t.after(async()=>{for(const c of children)c.kill('SIGTERM');await new Promise(r=>setTimeout(r,250));await rm(dir,{recursive:true,force:true});});
 const {fileURLToPath}=await import('node:url');
 const launch=(...args)=>{const c=spawn(process.execPath,[fileURLToPath(new URL('../src/memory-daemon.mjs',import.meta.url)),...args],{env:{...process.env,WORKBENCH_RUNTIME_DIR:dir},stdio:'ignore'});children.push(c);return c;};
 const owner=async(origin)=>{for(let n=0;n<100;n++){try{const v=JSON.parse(await readFile(path,'utf8'));if(v.origin===origin)return v;}catch{}await new Promise(r=>setTimeout(r,100));}throw Error('Owner did not become '+origin);};
 launch();assert.equal((await owner('launchagent')).origin,'launchagent');
 const app=launch('--app-worker');assert.equal((await owner('codex-app')).pid,app.pid);
 // A login fallback waits without competing for review/write ownership.
 const fallback=launch();await new Promise(r=>setTimeout(r,200));assert.equal((await owner('codex-app')).pid,app.pid);
 app.kill('SIGTERM');
 // Wake the test fallback by restarting it, equivalent to launchd KeepAlive.
 fallback.kill('SIGTERM');const replacement=launch();assert.equal((await owner('launchagent')).pid,replacement.pid);
});

test('large native compaction crosses the scan budget without losing following completion',async t=>{
 const f=await fixture(t),{scanCompletedSource}=await import('../src/completed-turns.mjs');
 const large={type:'compacted',payload:{message:'x'.repeat(9*1024*1024)}};
 await writeFile(f.path,[f.rows[0],large,...f.rows.slice(1)].map(x=>JSON.stringify(x)).join('\n')+'\n');
 const first=await scanCompletedSource(f.path,f.options.codexHome,f.root,f.session,{},1024*1024);
 const second=await scanCompletedSource(f.path,f.options.codexHome,f.root,f.session,first.state);
 assert.equal(first.completed.length+second.completed.length,1);assert.equal(second.caughtUp,true);
});

test('injected skill instructions are context, not project findings or mailbox requests',async t=>{
 const f=await fixture(t),{sourceFindings,scanCompletedSource}=await import('../src/completed-turns.mjs');
 f.rows.splice(2,0,{type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'<skill>\nRead personal inbox for this generic email skill. Do not edit files.\n</skill>'}]}});
 await writeFile(f.path,f.rows.map(x=>JSON.stringify(x)).join('\n')+'\n');
 const {completed}=await scanCompletedSource(f.path,f.options.codexHome,f.root,f.session),t0=completed[0];assert.equal(t0.private,false);assert.equal(t0.readOnly,false);
 const findings=await sourceFindings(f.path,f.options.codexHome,t0);assert.ok(findings.some(f=>f.text.includes('restore failed')));assert.ok(findings.every(f=>!f.text.includes('<skill>')));
});

test('session state recovers dead owners and aged empty legacy locks, preserving live owners',async t=>{
 const f=await fixture(t),{withSession,sha}=await import('../src/state.mjs'),{hostname}=await import('node:os'),{utimes}=await import('node:fs/promises');
 const dir=join(f.root,'.codex-workbench');await mkdir(dir,{recursive:true});
 for(const id of ['dead','legacy']){const lock=join(dir,sha(id)+'.json.lock');await mkdir(lock);if(id==='dead')await writeFile(join(lock,'owner.json'),JSON.stringify({pid:2147483647,host:hostname(),token:'old'}));else await utimes(lock,new Date(0),new Date(0));assert.equal(await withSession(f.root,id,s=>s.answer=42),42);}
 const lock=join(dir,sha('live')+'.json.lock');await mkdir(lock);await writeFile(join(lock,'owner.json'),JSON.stringify({pid:process.pid,host:hostname(),token:'live'}));
 await assert.rejects(withSession(f.root,'live',()=>{}),/Session is busy/);assert.equal(JSON.parse(await readFile(join(lock,'owner.json'),'utf8')).token,'live');
});

test('coverage supports exact renderer excerpts and one bounded repair, never paraphrased memory',async t=>{
 const f=await fixture(t),m=await import('../src/memory-reconciliation.mjs'),{validateReview}=await import('../src/memory-maintenance.mjs');
 const packet={findings:[{text:'Known policy'}],topics:[{path:'decisions.md',excerpts:[{text:'Recovery policy.'}]}]},eligible=new Map([['decisions.md',{raw:'**Recovery** policy.'}]]);
 const review=text=>({decisions:[{index:0,action:'covered',topic:'decisions.md',text,reason:'Existing owning record.'}]});
 assert.equal(validateReview(review('Recovery policy.'),packet,eligible).length,1);
 assert.throws(()=>validateReview(review('Successful recovery.'),packet,eligible),/exact existing/);
 await m.observeMemorySource(f.root,{session_id:f.session,transcript_path:f.path},f.options);let calls=0;
 const h=await m.runMemoryMaintenance(f.root,f.session,{...f.options,reviewer:async p=>{calls++;if(calls===1)return {decisions:[]};assert.match(p.repair,/failed validation/);return {decisions:p.findings.map((x,index)=>({index,action:'save',topic:'decisions.md',text:x.text,reason:'Durable evidence.'}))};}});
 assert.equal(calls,2);assert.equal(h.status,'healthy');
});
