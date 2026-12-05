import test from 'node:test';
import assert from 'node:assert/strict';
import {createReminders} from '../vendor/reminders/reminders.mjs';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {projectReminders,resolveReminder,compactProjectReminders} from '../vendor/reminders/project-store.mjs';
import {readProjectReminders} from '../vendor/memory/memory.mjs';

test('closing a reviewed reminder drops baseline hash maps but retains exact deduplication evidence',async()=>{
 const map=new Map();const reminders=createReminders({get:id=>map.get(id),entries:()=>map.entries(),put:async(id,row)=>map.set(id,row)});
 const projectId='a'.repeat(64),revision='b'.repeat(64),documentHashes=Object.fromEntries(Array.from({length:400},(_,i)=>['doc-'+i,'c'.repeat(64)]));
 const row=await reminders.add({projectId,revision,sessionId:'codex-fixture',source:'event:1',reason:'Review finding',createdAt:1,documentHashes});
 assert.equal(Object.keys(row.documentHashes).length,400);
 const closed=await reminders.close({projectId,id:row.id,decision:'dismissed',reason:'Reviewed duplicate; existing topic retains the finding.'});
 assert.deepEqual(closed.documentHashes,{});assert.equal(closed.id,row.id);assert.equal(closed.source,'event:1');assert.equal(closed.baselineRevision,revision);
 assert.equal((await reminders.add({projectId,revision,sessionId:'codex-fixture',source:'event:1',reason:'Replay',createdAt:2,documentHashes})).status,'dismissed');
});

test('reviewed duplicate dismissal changes metadata without reading the full memory snapshot',async t=>{
 const root=await mkdtemp(join(tmpdir(),'memory-dismiss-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(join(root,'.kilocode/memory'),{recursive:true});await writeFile(join(root,'.kilocode/memory/INDEX.md'),'# Memory\n');
 const projectId='a'.repeat(64),revision='b'.repeat(64);
 const row=await projectReminders(root,'add',{projectId,revision,sessionId:'codex-fixture',source:'event:2',reason:'Review',createdAt:1,documentHashes:{}});
 const engine={memoryRootOf:async()=>({project:root}),projectIdOf:()=>projectId,buildMemorySnapshot:async()=>{throw Error('Full snapshot must not run for metadata-only dismissal');}};
 const result=await resolveReminder(root,{id:row.id,dismiss:true,reason:'Reviewed source; duplicate of existing note.'},[],engine);
 assert.equal(result.status,'dismissed');
 await assert.rejects(()=>resolveReminder(root,{id:row.id,dismiss:true,reason:'Wrong owner'},[],{...engine,projectIdOf:()=> 'c'.repeat(64)}),/this project/);
});

test('compaction preserves pending baselines and exact closed evidence while remaining idempotent',async t=>{
 const root=await mkdtemp(join(tmpdir(),'memory-compact-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(join(root,'.kilocode/memory'),{recursive:true});await writeFile(join(root,'.kilocode/memory/INDEX.md'),'# Memory\n');
 const projectId='a'.repeat(64),revision='b'.repeat(64),hashes={original:'c'.repeat(64)};
 const pending=await projectReminders(root,'add',{projectId,revision,sessionId:'fixture',source:'event:1',reason:'Pending evidence',createdAt:1,documentHashes:hashes});
 const closed={...pending,id:'d'.repeat(64),source:'event:2',status:'dismissed',resolution:'Reviewed duplicate',closedAt:2};
 const {writeProjectReminders}=await import('../vendor/memory/memory.mjs');const initial=await readProjectReminders(root);
 await writeProjectReminders(root,initial.revision,[pending,closed]);
 const compacted=await compactProjectReminders(root);assert.equal(compacted.compacted,1);assert.ok(compacted.bytesAfter<compacted.bytesBefore);
 const rows=(await readProjectReminders(root)).records;assert.deepEqual(rows.find(r=>r.id===pending.id),pending);assert.deepEqual(rows.find(r=>r.id===closed.id),{...closed,documentHashes:{}});
 assert.equal((await compactProjectReminders(root)).compacted,0);
});
