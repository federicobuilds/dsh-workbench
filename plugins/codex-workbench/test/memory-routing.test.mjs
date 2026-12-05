import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,realpath,stat,appendFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {observeMemorySource,reconcileMemorySources} from '../src/memory-reconciliation.mjs';
import {readProjectReminders} from '../vendor/memory/memory.mjs';

async function fixture(t){
 const dir=await realpath(await mkdtemp(join(tmpdir(),'codex-routing-'))),root=join(dir,'project'),home=join(dir,'home'),runtimeHome=join(dir,'runtime'),session='route-recovery';
 await mkdir(join(root,'.kilocode/memory'),{recursive:true});await writeFile(join(root,'.kilocode/memory/INDEX.md'),'# Project\n');await mkdir(join(home,'sessions'),{recursive:true});
 const path=join(home,'sessions','rollout.jsonl'),rows=[{type:'session_meta',payload:{id:session,cwd:root}}];
 t.after(()=>rm(dir,{recursive:true,force:true}));
 return {dir,root,home,path,session,rows,options:{codexHome:home,runtimeHome}};
}
function turn(id,cwd){return [{type:'turn_context',payload:{turn_id:id,cwd}},{type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'text',text:'Durable finding '+id}]}},{type:'event_msg',timestamp:new Date().toISOString(),payload:{type:'task_complete',turn_id:id}}];}

test('an unmapped historical turn cannot block later owned work or rewind the source cursor',async t=>{
 const f=await fixture(t);f.rows.push(...turn('old-temp',join(f.dir,'deleted-temp')),...turn('owned',f.root));
 await writeFile(f.path,f.rows.map(JSON.stringify).join('\n')+'\n');await observeMemorySource(f.root,{session_id:f.session,transcript_path:f.path},f.options);
 let status=await reconcileMemorySources(f.root,f.session,f.options);assert.equal(status.pending,1);assert.equal(status.blocked,1);assert.equal(status.status,'degraded');
 const before=(await readProjectReminders(f.root)).records;assert.equal(before.length,1);
 status=await reconcileMemorySources(f.root,f.session,f.options);assert.equal(status.pending,1);assert.equal(status.blocked,1);assert.equal((await readProjectReminders(f.root)).records.length,1);
});

test('exact owner-side session grants re-admit blocked locators without duplicate reminders',async t=>{
 const f=await fixture(t),old=join(f.dir,'deleted-temp');f.rows.push(...turn('old',old));await writeFile(f.path,f.rows.map(JSON.stringify).join('\n')+'\n');await observeMemorySource(f.root,{session_id:f.session,transcript_path:f.path},f.options);
 let status=await reconcileMemorySources(f.root,f.session,f.options);assert.equal(status.pending,0);assert.equal(status.blocked,1);
 await mkdir(join(f.root,'.codex-workbench'),{recursive:true});await writeFile(join(f.root,'.codex-workbench/config.json'),JSON.stringify({memorySources:[{session:'another-session',cwd:old}]}));
 status=await reconcileMemorySources(f.root,f.session,f.options);assert.equal(status.blocked,1);
 await writeFile(join(f.root,'.codex-workbench/config.json'),JSON.stringify({memorySources:[{session:f.session,cwd:old}]}));
 status=await reconcileMemorySources(f.root,f.session,f.options);assert.equal(status.pending,1);assert.equal(status.blocked,0);
 await reconcileMemorySources(f.root,f.session,f.options);assert.equal((await readProjectReminders(f.root)).records.length,1);
});

test('nested roots reuse nearest existing memory and external mappings require reciprocal exact-session proof',async t=>{
 const f=await fixture(t),{loadMemoryEngine,resolveSessionProject}=await import('../vendor/memory/memory.mjs'),{resolveMemoryOwner,resolveMemoryRoute}=await import('../src/memory-routing.mjs'),engine=await loadMemoryEngine();
 const nested=join(f.root,'nested','checkout');await mkdir(nested,{recursive:true});assert.equal(await resolveSessionProject(null,nested,engine),f.root);assert.equal(await resolveSessionProject(null,join(nested,'deleted-leaf'),engine),f.root);
 const nearer=join(f.root,'nested');await mkdir(join(nearer,'.kilocode/memory'),{recursive:true});await writeFile(join(nearer,'.kilocode/memory/INDEX.md'),'# Nested\n');assert.equal(await resolveSessionProject(null,nested,engine),nearer);
 const temporary=join(f.dir,'temporary');await mkdir(join(temporary,'.codex-workbench'),{recursive:true});await writeFile(join(temporary,'.codex-workbench/config.json'),JSON.stringify({memoryProject:f.root}));
 await assert.rejects(resolveSessionProject(null,temporary,engine),/authorized workspace/);await assert.rejects(resolveMemoryOwner(temporary,f.session,engine),/owner-side source grant/);
 await mkdir(join(f.root,'.codex-workbench'),{recursive:true});await writeFile(join(f.root,'.codex-workbench/config.json'),JSON.stringify({memorySources:[{session:f.session,cwd:temporary}]}));
 assert.equal(await resolveMemoryOwner(temporary,f.session,engine),f.root);assert.equal((await resolveMemoryRoute(f.root,f.root,f.session,temporary,engine)).owner,f.root);
 assert.equal((await resolveMemoryRoute(f.root,f.root,'different-session',temporary,engine)).owner,undefined);
});

test('an exact archived source replaces a vanished pending locator without duplicating evidence',async t=>{
 const f=await fixture(t);f.rows.push(...turn('owned',f.root));await writeFile(f.path,f.rows.map(JSON.stringify).join('\n')+'\n');await observeMemorySource(f.root,{session_id:f.session,transcript_path:f.path},f.options);assert.equal((await reconcileMemorySources(f.root,f.session,f.options)).pending,1);
 const {rename}=await import('node:fs/promises'),{sha}=await import('../src/state.mjs');await mkdir(join(f.home,'archived_sessions'));const archived=join(f.home,'archived_sessions',f.session+'.jsonl');await rename(f.path,archived);
 const status=await reconcileMemorySources(f.root,f.session,f.options);assert.equal(status.pending,1);const state=JSON.parse(await readFile(join(f.options.runtimeHome,'memory-capture',sha(f.root),'.codex-workbench',sha(f.session)+'.json'),'utf8')).memoryReconciliation;
 assert.equal(Object.values(state.turns)[0].sourcePath,archived);assert.equal((await readProjectReminders(f.root)).records.length,1);
});

test('session-specific project routes do not reroute unrelated chats and reject duplicates or missing owner proof',async t=>{
 const f=await fixture(t),{loadMemoryEngine}=await import('../vendor/memory/memory.mjs'),{resolveMemoryOwner}=await import('../src/memory-routing.mjs'),engine=await loadMemoryEngine(),owner=join(f.dir,'other-project');
 await mkdir(join(owner,'.kilocode/memory'),{recursive:true});await writeFile(join(owner,'.kilocode/memory/INDEX.md'),'# Other Project\n');await mkdir(join(f.root,'.codex-workbench'),{recursive:true});
 const config=join(f.root,'.codex-workbench/config.json'),route={session:f.session,project:owner};await writeFile(config,JSON.stringify({memoryProjects:[route]}));await assert.rejects(resolveMemoryOwner(f.root,f.session,engine),/owner-side source grant/);
 assert.equal(await resolveMemoryOwner(f.root,'unrelated-session',engine),f.root);
 await mkdir(join(owner,'.codex-workbench'),{recursive:true});await writeFile(join(owner,'.codex-workbench/config.json'),JSON.stringify({memorySources:[{session:f.session,cwd:f.root}]}));assert.equal(await resolveMemoryOwner(f.root,f.session,engine),owner);assert.equal(await resolveMemoryOwner(f.root,'unrelated-session',engine),f.root);
 await writeFile(config,JSON.stringify({memoryProjects:[route,route]}));await assert.rejects(resolveMemoryOwner(f.root,f.session,engine),/Duplicate/);
});

test('unchanged capture health refreshes locally without cloud file or lock-directory churn',async t=>{
 const f=await fixture(t),{sha}=await import('../src/state.mjs');f.rows.push(...turn('one',f.root));await writeFile(f.path,f.rows.map(JSON.stringify).join('\n')+'\n');await observeMemorySource(f.root,{session_id:f.session,transcript_path:f.path},f.options);const first=await reconcileMemorySources(f.root,f.session,f.options);
 const mirror=join(f.root,'.codex-workbench',sha(f.session)+'.json'),directory=join(f.root,'.codex-workbench'),local=join(f.options.runtimeHome,'memory-capture',sha(f.root),'.codex-workbench',sha(f.session)+'.json');const before=await stat(mirror),beforeDirectory=await stat(directory);
 await new Promise(r=>setTimeout(r,20));const second=await reconcileMemorySources(f.root,f.session,f.options);assert.ok(second.checkedAt>first.checkedAt);assert.equal((await stat(mirror)).mtimeMs,before.mtimeMs);assert.equal((await stat(directory)).mtimeMs,beforeDirectory.mtimeMs);assert.equal(JSON.parse(await readFile(local,'utf8')).memoryReconciliation.health.checkedAt,second.checkedAt);
 await appendFile(f.path,turn('two',f.root).map(JSON.stringify).join('\n')+'\n');await new Promise(r=>setTimeout(r,20));const changed=await reconcileMemorySources(f.root,f.session,f.options);assert.equal(changed.pending,2);assert.ok((await stat(mirror)).mtimeMs>before.mtimeMs);assert.equal(JSON.parse(await readFile(mirror,'utf8')).memoryWorkflow.capture.pending,2);
});

test('failed cloud mirrors remain retryable and unchanged health receives a bounded heartbeat',async t=>{
 const f=await fixture(t),{sha}=await import('../src/state.mjs'),{rename,symlink}=await import('node:fs/promises');f.rows.push(...turn('one',f.root));await writeFile(f.path,f.rows.map(JSON.stringify).join('\n')+'\n');await observeMemorySource(f.root,{session_id:f.session,transcript_path:f.path},f.options);await reconcileMemorySources(f.root,f.session,f.options);
 const mirror=join(f.root,'.codex-workbench',sha(f.session)+'.json'),backup=mirror+'.backup',local=join(f.options.runtimeHome,'memory-capture',sha(f.root),'.codex-workbench',sha(f.session)+'.json');await rename(mirror,backup);await symlink(backup,mirror);await appendFile(f.path,turn('two',f.root).map(JSON.stringify).join('\n')+'\n');await assert.rejects(reconcileMemorySources(f.root,f.session,f.options),/symlink/);await rm(mirror);await rename(backup,mirror);
 assert.equal((await reconcileMemorySources(f.root,f.session,f.options)).pending,2);assert.equal(JSON.parse(await readFile(mirror,'utf8')).memoryWorkflow.capture.pending,2);
 const value=JSON.parse(await readFile(local,'utf8'));value.memoryReconciliation.healthMirror.at=0;await writeFile(local,JSON.stringify(value));const before=await stat(mirror);await new Promise(r=>setTimeout(r,20));await reconcileMemorySources(f.root,f.session,f.options);assert.ok((await stat(mirror)).mtimeMs>before.mtimeMs);
});

test('memory tools, ordinary turn review and Stop share the exact-session owner without changing unrelated chats',async t=>{
 const f=await fixture(t),owner=join(f.dir,'owner'),{memory,reminders}=await import('../src/engines.mjs'),{requireTurnReview,memoryCheckpoint,memoryStop}=await import('../src/memory-workflow.mjs'),{sha}=await import('../src/state.mjs');
 await mkdir(join(owner,'.kilocode/memory'),{recursive:true});await writeFile(join(owner,'.kilocode/memory/INDEX.md'),'# Owning Project\n');await mkdir(join(owner,'.codex-workbench'));await writeFile(join(owner,'.codex-workbench/config.json'),JSON.stringify({memorySources:[{session:f.session,cwd:f.root}]}));await mkdir(join(f.root,'.codex-workbench'));await writeFile(join(f.root,'.codex-workbench/config.json'),JSON.stringify({memoryProjects:[{session:f.session,project:owner}]}));
 assert.equal((await memory(f.root,{action:'index',session:f.session})).project,owner);assert.equal((await memory(f.root,{action:'index',session:'unrelated'})).project,f.root);assert.equal((await memory(f.root,{action:'index'})).project,f.root);
 const added=await reminders(f.root,{action:'add',session:f.session,source:'event:1',reason:'Owner-specific memory requirement.'});await requireTurnReview(f.root,{session_id:f.session,turn_id:'mapped-turn'});await requireTurnReview(f.root,{session_id:'unrelated',turn_id:'unrelated-turn'});
 assert.equal((await readProjectReminders(owner)).records.length,2);assert.equal((await readProjectReminders(f.root)).records.length,1);
 const checkpoint=await memoryCheckpoint(f.root,{session:f.session});assert.equal(checkpoint.project,owner);assert.equal(checkpoint.sessionOpenCount,2);assert.equal((await memoryCheckpoint(f.root,{session:'unrelated'})).project,f.root);
 const stop=await memoryStop(f.root,{session_id:f.session,turn_id:'mapped-turn'});assert.equal(stop.decision,'block');assert.ok(stop.reason.includes(added.id));assert.match(stop.reason,/Owner-specific memory requirement/);
 const native=JSON.parse(await readFile(join(f.root,'.codex-workbench',sha(f.session)+'.json'),'utf8'));assert.equal(native.memoryWorkflow.sessionOpenCount,2);
});

test('original shared-memory and reminder hosts use the injected session owner while unrelated sessions retain their project',async t=>{
 const f=await fixture(t),owner=join(f.dir,'owner'),{originalHost,closeOriginalHosts}=await import('../src/original-host.mjs');t.after(closeOriginalHosts);
 await mkdir(join(owner,'.kilocode/memory'),{recursive:true});await writeFile(join(owner,'.kilocode/memory/INDEX.md'),'# Owning Project\n');await mkdir(join(owner,'.codex-workbench'));await writeFile(join(owner,'.codex-workbench/config.json'),JSON.stringify({memorySources:[{session:f.session,cwd:f.root}]}));await mkdir(join(f.root,'.codex-workbench'));await writeFile(join(f.root,'.codex-workbench/config.json'),JSON.stringify({memoryProjects:[{session:f.session,project:owner}],semantic:false,judge:false}));
 const host=await originalHost(f.root,{storageDir:join(f.dir,'host-storage')});assert.equal((await host.invoke('shared_memory',{action:'index'},f.session)).project,owner);assert.equal((await host.invoke('shared_memory',{action:'index'},'unrelated')).project,f.root);
 await host.invoke('memory_reminders',{action:'suggest',reason:'Mapped original-host reminder.'},f.session);assert.equal((await readProjectReminders(owner)).records.length,1);assert.equal((await readProjectReminders(f.root)).records.length,0);
 await host.invoke('memory_reminders',{action:'suggest',reason:'Unrelated original-host reminder.'},'unrelated');assert.equal((await readProjectReminders(f.root)).records.length,1);
});

test('legacy pending rows recover exact archived locators after the registered source changes',async t=>{
 const f=await fixture(t),{sha}=await import('../src/state.mjs'),{rename}=await import('node:fs/promises'),{sourceFindings}=await import('../src/completed-turns.mjs');f.rows.push(...turn('old',f.root));await writeFile(f.path,f.rows.map(JSON.stringify).join('\n')+'\n');await observeMemorySource(f.root,{session_id:f.session,transcript_path:f.path},f.options);assert.equal((await reconcileMemorySources(f.root,f.session,f.options)).pending,1);
 const capture=join(f.options.runtimeHome,'memory-capture',sha(f.root),'.codex-workbench',sha(f.session)+'.json');const data=JSON.parse(await readFile(capture,'utf8')),old=Object.values(data.memoryReconciliation.turns)[0];for(const key of ['sourcePath','sourceInode','sourceIdentity','sourceSession'])delete old[key];await writeFile(capture,JSON.stringify(data));
 await mkdir(join(f.home,'archived_sessions'));const archived=join(f.home,'archived_sessions',f.session+'.jsonl');await rename(f.path,archived);const latest=join(f.home,'sessions','latest.jsonl');await writeFile(latest,[{type:'session_meta',payload:{id:f.session,cwd:f.root,offsetPadding:'new-source-'.repeat(30)}},...turn('new',f.root)].map(JSON.stringify).join('\n')+'\n');await observeMemorySource(f.root,{session_id:f.session,transcript_path:latest},f.options);assert.equal((await reconcileMemorySources(f.root,f.session,f.options)).pending,2);
 const state=JSON.parse(await readFile(capture,'utf8')).memoryReconciliation,row=Object.values(state.turns).find(v=>v.id==='old');assert.equal(row.sourcePath,archived);assert.ok((await sourceFindings(latest,f.home,row)).some(v=>v.text.includes('old')));assert.equal((await readProjectReminders(f.root)).records.length,2);
});

test('externally completed reviews discard partial packets and retry metadata while preserving receipt identity',async t=>{
 const f=await fixture(t),{sha}=await import('../src/state.mjs'),{resolveReminder}=await import('../vendor/reminders/project-store.mjs');f.rows.push(...turn('done',f.root));await writeFile(f.path,f.rows.map(JSON.stringify).join('\n')+'\n');await observeMemorySource(f.root,{session_id:f.session,transcript_path:f.path},f.options);await reconcileMemorySources(f.root,f.session,f.options);
 const capture=join(f.options.runtimeHome,'memory-capture',sha(f.root),'.codex-workbench',sha(f.session)+'.json'),data=JSON.parse(await readFile(capture,'utf8')),row=Object.values(data.memoryReconciliation.turns)[0];row.partialReview={decisions:[{index:0,action:'transient',reason:'Synthetic result reviewed externally.'}]};row.error='Old failed attempt';row.retryAt=Date.now()+60000;await writeFile(capture,JSON.stringify(data));
 await resolveReminder(f.root,{id:row.reminderId,dismiss:true,reason:'Synthetic fixture source was reviewed externally and has no durable change.'});await reconcileMemorySources(f.root,f.session,f.options);const saved=Object.values(JSON.parse(await readFile(capture,'utf8')).memoryReconciliation.turns)[0];assert.equal(saved.status,'reviewed');assert.equal(saved.key,row.key);for(const field of ['partialReview','error','retryAt'])assert.equal(saved[field],undefined);
});

test('caught-up legacy source cursors receive one bounded locator rescan per exact pending row',async t=>{
 const f=await fixture(t),{sha}=await import('../src/state.mjs');f.rows.push(...turn('legacy',f.root));await writeFile(f.path,f.rows.map(JSON.stringify).join('\n')+'\n');await observeMemorySource(f.root,{session_id:f.session,transcript_path:f.path},f.options);await reconcileMemorySources(f.root,f.session,f.options);
 const capture=join(f.options.runtimeHome,'memory-capture',sha(f.root),'.codex-workbench',sha(f.session)+'.json'),data=JSON.parse(await readFile(capture,'utf8')),row=Object.values(data.memoryReconciliation.turns)[0];assert.equal(data.memoryReconciliation.sources[f.path].caughtUp,true);assert.ok(data.memoryReconciliation.sources[f.path].offset>0);for(const field of ['sourcePath','sourceInode','sourceIdentity','sourceSession'])delete row[field];await writeFile(capture,JSON.stringify(data));
 await reconcileMemorySources(f.root,f.session,f.options);let saved=JSON.parse(await readFile(capture,'utf8')).memoryReconciliation;assert.equal(saved.turns[row.key].sourcePath,f.path);assert.equal(saved.turns[row.key].locatorRescan,true);assert.equal((await readProjectReminders(f.root)).records.length,1);
 // A still-unresolved legacy key must not trigger repeated full-source resets.
 delete saved.turns[row.key].sourcePath;await writeFile(capture,JSON.stringify({...JSON.parse(await readFile(capture,'utf8')),memoryReconciliation:saved}));await reconcileMemorySources(f.root,f.session,f.options);saved=JSON.parse(await readFile(capture,'utf8')).memoryReconciliation;assert.equal(saved.turns[row.key].sourcePath,undefined);assert.equal(saved.sources[f.path].caughtUp,true);assert.equal((await readProjectReminders(f.root)).records.length,1);
});
