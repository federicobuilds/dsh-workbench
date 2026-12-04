import { tmpdir as portableTmpdir } from 'node:os';
import { realpathSync as resolveTestTmpdir } from 'node:fs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { originalHost, closeOriginalHosts } from '../src/original-host.mjs';
import { hostEvent } from '../src/native-events.mjs';
after(closeOriginalHosts);
async function fixture(t, judge) {
 const root=await mkdtemp(resolveTestTmpdir(portableTmpdir()) + '/clef-context-');t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(root+'/.kilocode/memory',{recursive:true});await writeFile(root+'/.kilocode/memory/INDEX.md','# Fixture\n');await writeFile(root+'/.kilocode/memory/changelog.md','# Changes\n');
 await mkdir(root+'/.codex-workbench');await writeFile(root+'/.codex-workbench/config.json','{"semantic":false,"judge":true}');
 const host=await originalHost(root,{judge});return {root,host,event:{cwd:root,session_id:'context',turn_id:'first'}};
}
test('organization receives role-labelled assistant context, current goal and source references',async t=>{
 let received;const {root,host,event}=await fixture(t,async input=>{received=input;return {decision:'stay'};});
 const session=await host.loadSession('context');await host.fold(session,'goal/change',{goal:{id:'g',objective:'Repair Codex memory and Judge',phase:'active'}});
 await host.fold(session,'user/message',{id:'u',source:{kind:'user'},content:[{type:'text',text:'What is Clef doing here?'}]});
 await host.fold(session,'assistant/message',{message:{content:[{type:'text',text:'We need to inspect the context sent to the local Clef Judge.'}]}});
 await host.organize('context','Perhaps it is not receiving the right format.');
 assert.ok(received.state.conversation.some(x=>x.role==='assistant' && x.text.includes('context sent')));
 assert.ok(received.state.conversation.every(x=>Number.isInteger(x.seq)));
 assert.match(received.state.objective,/Codex memory/);
 await closeOriginalHosts();const restarted=await originalHost(root,{judge:async input=>{received=input;return {decision:'stay'};}});await restarted.organize('context','What does its documentation require?');assert.ok(received.state.conversation.some(x=>x.role==='assistant'));
});
test('memory sees leading uncertainty before long code and enriches the rule review with grounded advice',async t=>{
 let received;const {root,host,event}=await fixture(t,async input=>{
  if(input.operation!=='memory-reminder')return {decision:'stay'};
  received=input;return {decision:'finding',judge:'clef-flash',schemaVersion:2,items:[{index:0,probability:0.92}]};
 });
 await hostEvent(root,{...event,hook_event_name:'UserPromptSubmit',prompt:'Review the restore evidence and explain the limit.'});
 const stop=await hostEvent(root,{...event,hook_event_name:'Stop',last_assistant_message:'Restore of save files remains unverified. Keep the original drive.\n```sh\n'+'# long command tail\n'.repeat(350)+'```'});
 assert.match(received.state.items[0].text,/remains unverified/);
 const { reminders: rows }=await host.invoke('memory_reminders',{action:'list'},'context');
 assert.equal(rows[0].category,'review');assert.equal(rows[0].status,'open');
 assert.match(rows[0].advice.items[0].excerpt,/remains unverified/);
 assert.match(stop.reason,/Clef.*unverified/s);
 assert.ok(rows[0].advice.items[0].source.includes('event:'));
});
test('Judge none or invalid item references cannot waive review or fabricate advice',async t=>{
 const {root,host,event}=await fixture(t,async()=>({decision:'finding',items:[{index:999,probability:0.99}]}));
 await hostEvent(root,{...event,hook_event_name:'UserPromptSubmit',prompt:'Explain the current restore verification limits.'});
 await hostEvent(root,{...event,hook_event_name:'Stop',last_assistant_message:'Restore remains unverified.'});
 const { reminders: rows }=await host.invoke('memory_reminders',{action:'list'},'context');assert.equal(rows.length,1);assert.equal(rows[0].status,'open');assert.equal(rows[0].advice,undefined);
});

test('bounded model context redacts credentials and retains a finding before code', async () => {
 const { memoryContext, taskContext } = await import('../vendor/judge/context.mjs');
 const events=Array.from({length:24},(_,i)=>({seq:i+1,type:i%2?'assistant/message':'user/message',data:i%2?{message:{content:[{type:'text',text:'Restore remains untested. '+ 'evidence '.repeat(2500)}]}}:{content:[{type:'text',text:'Authorization: Bearer secret-token-for-context-test'}]}}));
 const session={state:{goalObjective:'Restore project data'},snapshotEvents:()=>events};
 const state=memoryContext(session,{seq:1},{docs:[]},[]);
 assert.ok(JSON.stringify(state).length<32768);assert.ok(state.truncated);assert.ok(state.items.some(x=>x.text.includes('remains untested')));
 assert.ok(!JSON.stringify(state).includes('secret-token-for-context-test'));
 assert.ok(JSON.stringify(taskContext(session,'Restore project data','Check its status',[])).length<32768);
});

test('hook fallback uses the same grounded memory suggestions without a live host', async t => {
 const {root,event}=await fixture(t,async()=>({decision:'none'}));
 const {ingest}=await import('../src/hook.mjs');
 const deps={judge:async input=>input.operation==='memory-reminder'?{decision:'finding',schemaVersion:2,judge:'clef-flash',items:[{index:0,probability:.9}]}:{decision:'stay'}};
 await ingest({...event,hook_event_name:'UserPromptSubmit',prompt:'Explain the remaining restore limits.'},deps);
 const result=await ingest({...event,hook_event_name:'Stop',last_assistant_message:'Save recovery remains unverified; retain the source disk.'},deps);
 assert.match(result.reason,/Clef source-linked[\s\S]*recovery remains unverified/);
});

test('decision packets have hard practical caps without reducing candidate coverage', async () => {
 const {taskContext,memoryContext}=await import('../vendor/judge/context.mjs');
 const events=Array.from({length:40},(_,i)=>({seq:i+1,type:i%2?'assistant/message':'user/message',data:i%2?{message:{content:[{type:'text',text:'Restore remains unverified. '+ 'Project evidence and background. '.repeat(150)}]}}:{content:[{type:'text',text:'Explain the current project evidence. '.repeat(100)}]}}));
 const session={state:{goalObjective:'Project objective '.repeat(100)},snapshotEvents:()=>events};
 const task=taskContext(session,session.state.goalObjective,'Review this work and its limits. '.repeat(180),Array(8).fill('Candidate title '.repeat(25)));
 assert.ok(JSON.stringify(task).length<=5500,'task packet must remain compact');
 assert.ok(task.conversation.length<=4);
 const memory=memoryContext(session,{seq:1},{docs:Array.from({length:6},(_,i)=>({kind:'markdown',rel:'topic-'+i+'.md',raw:'Restore and project evidence. '.repeat(300)}))},[]);
 assert.ok(JSON.stringify(memory).length<=8000,'memory packet must remain compact');
 assert.equal(memory.items.length,16,'compaction must not reduce candidate coverage');
 assert.ok(memory.items.filter(x=>x.role==='assistant').every(x=>x.source && x.text.includes('Restore remains unverified')));
 assert.ok(memory.conversation.length<=2);
});

test('packet projection is idempotent and bounds JSON-escaped evidence', async () => {
 const {compactTaskState,compactMemoryState}=await import('../vendor/judge/context.mjs');
 const text='\\\"'.repeat(3000);
 const task=compactTaskState({objective:text,draft:text,conversation:Array.from({length:8},()=>({role:'assistant',text})),candidates:Array(8).fill(text)});
 const memory=compactMemoryState({objective:text,items:Array.from({length:16},(_,i)=>({source:'event:'+i,role:'assistant',text})),conversation:Array(6).fill({role:'assistant',text}),knownMemory:Array(3).fill({path:text,text})});
 assert.ok(JSON.stringify(task).length<=5500);assert.ok(JSON.stringify(memory).length<=8000);
 assert.deepEqual(compactTaskState(task),task);assert.deepEqual(compactMemoryState(memory),memory);
 assert.equal(memory.items.length,16);
});

test('explicit JSON-string advisory calls receive the same compact projection', async () => {
 const {projectDecisionState}=await import('../src/judge.mjs');
 const state={objective:'Check current work',draft:'Explain the decision',conversation:Array.from({length:12},()=>({role:'assistant',text:'Evidence. '.repeat(1000)}))};
 assert.deepEqual(projectDecisionState('task-organization',JSON.stringify(state)),projectDecisionState('task-organization',state));
 assert.ok(JSON.stringify(projectDecisionState('task-organization',state)).length<=5500);
 assert.throws(()=>projectDecisionState('memory-reminder','free-form whole transcript'),/structured JSON object/);
 assert.equal(projectDecisionState('risk','existing non-advisory input'),'existing non-advisory input');
});

test('memory decisions are focused per finding and global source indices survive aggregation', async () => {
 const {runPreparedDecision}=await import('../src/judge.mjs');const calls=[];
 const state={items:[{source:'event:3',role:'assistant',text:'Routine progress.'},{source:'event:4',role:'assistant',text:'Restore remains unverified.'}],conversation:[{role:'assistant',text:'Long previous answer'},{role:'user',text:'Check the evidence.'}]};
 const result=await runPreparedDecision({operation:'memory-reminder',state},async input=>{
  calls.push(input.state);const yes=input.state.items[0].text.includes('unverified');
  return {decision:yes?'finding':'none',schemaVersion:2,judge:'clef-flash',items:yes?[{index:0,probability:.9}]:[],p:{retain_0:yes?.9:.1}};
 });
 assert.equal(calls.length,2);assert.ok(calls.every(x=>JSON.stringify(x).length<=4000));assert.ok(calls.every(x=>x.items.length===1 && x.conversation.every(m=>m.role==='user')));assert.equal(result.items[0].index,1);
});
test('shared budget exhaustion preserves useful advice and reports unscored findings', async () => {
 const {runPreparedDecision}=await import('../src/judge.mjs');const controller=new AbortController();
 const state={items:[{text:'First finding'},{text:'Second finding'}]};
 const result=await runPreparedDecision({operation:'memory-reminder',state},async()=>{controller.abort();return {decision:'finding',schemaVersion:2,items:[{index:0,probability:.9}],p:{retain_0:.9}};},{signal:controller.signal});
 assert.equal(result.items.length,1);assert.equal(result.partial,true);assert.deepEqual(result.pendingIndices,[1]);
});
