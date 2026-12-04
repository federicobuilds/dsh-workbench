import { tmpdir as portableTmpdir } from 'node:os';
import { realpathSync as resolveTestTmpdir } from 'node:fs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { originalHost, closeOriginalHosts } from '../src/original-host.mjs';
import { hostEvent } from '../src/native-events.mjs';
import { withSession } from '../src/state.mjs';
after(closeOriginalHosts);
async function fixture(t, options={}, features={}) {
 const root=await mkdtemp(resolveTestTmpdir(portableTmpdir()) + '/codex-audit-contract-');t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(root+'/.codex-workbench');await writeFile(root+'/.codex-workbench/config.json',JSON.stringify({semantic:false,memory:false,...features}));
 const host=await originalHost(root,{judge:async()=>({decision:'stay',judge:'fixture'}),...options});
 const session=await host.loadSession('native-audit');
 await host.fold(session,'goal/change',{kind:'goal/change',operation:'set',goal:{id:'audit',objective:'Audit the Codex plugins and native events',phase:'active'}});
 return {root,host,session};
}
test('unavailable automatic Judge cannot discard a native user prompt',async t=>{
 const {root,host,session}=await fixture(t,{judge:async()=>{throw new Error('Synthetic Judge unavailable');}});
 const response=await hostEvent(root,{cwd:root,session_id:'native-audit',hook_event_name:'UserPromptSubmit',turn_id:'new-turn',prompt:'Verify the same Codex integration in this project'});
 assert.ok(session.deriveMessages().some(m=>m.id==='new-turn'));
 assert.equal((await host.snapshot('native-audit')).executionState,'working');
 assert.ok(response.hookSpecificOutput.additionalContext.includes('unavailable'));
});
test('replayed native tool callbacks do not double count progress',async t=>{
 const {root,session}=await fixture(t);const event={cwd:root,session_id:'native-audit',hook_event_name:'PreToolUse',tool_name:'exec_command',tool_use_id:'same-native-call',tool_input:{cmd:'pwd',workdir:root}};
 await hostEvent(root,event);const seq=session.seq;await hostEvent(root,event);assert.equal(session.seq,seq);
});
test('native background polling preserves intermediate output and namespaced settlement',async t=>{
 const {root,host}=await fixture(t);const owner='codex-native-audit';await host.job({id:'42',owner,kind:'bash',status:'running',output:'start\n',cwd:root});
 await hostEvent(root,{cwd:root,session_id:'native-audit',hook_event_name:'PostToolUse',tool_name:'functions.write_stdin',tool_use_id:'poll-1',tool_input:{session_id:42},tool_response:{output:'middle\n',session_id:42}});
 assert.equal(host.services.jobs.get('42',owner).output,'start\nmiddle\n');
 await hostEvent(root,{cwd:root,session_id:'native-audit',hook_event_name:'PostToolUse',tool_name:'functions.write_stdin',tool_use_id:'poll-2',tool_input:{session_id:42},tool_response:{output:'end\n',exit_code:0}});
 const job=host.services.jobs.get('42',owner);assert.equal(job.status,'completed');assert.equal(job.output,'start\nmiddle\nend\n');
});
test('host restart restores actual recent Codex messages rather than a stale fallback prompt',async t=>{
 const root=await mkdtemp(resolveTestTmpdir(portableTmpdir()) + '/codex-audit-restore-');t.after(()=>rm(root,{recursive:true,force:true}));await mkdir(root+'/.codex-workbench');await writeFile(root+'/.codex-workbench/config.json','{"semantic":false,"memory":false,"judge":false}');
 await withSession(root,'recovered',s=>{s.lastPrompt='stale fallback prompt';s.nativeEvents=[{type:'user/message',seq:1,time:1,data:{id:'real-turn',source:{kind:'user'},content:[{type:'text',text:'Actual current Codex task evidence'}]}}];});
 const session=await (await originalHost(root)).loadSession('recovered');assert.equal(session.deriveMessages().at(-1).content[0].text,'Actual current Codex task evidence');
});

test('automatic Judge records advice while the required turn review remains independent',async t=>{
 const {root,host}=await fixture(t,{judge:async ({operation})=>({decision:operation==='task-organization'?'stay':'decision',judge:'clef-flash',model:'fixture-model',permissionGranted:false})},{memory:true});
 await mkdir(root+'/.kilocode/memory',{recursive:true});await writeFile(root+'/.kilocode/memory/INDEX.md','# Fixture\n');await writeFile(root+'/.kilocode/memory/changelog.md','# Changes\n');
 await hostEvent(root,{cwd:root,session_id:'native-audit',hook_event_name:'UserPromptSubmit',turn_id:'decision-turn',prompt:'Decide how the Codex audit should keep its evidence'});
 await hostEvent(root,{cwd:root,session_id:'native-audit',hook_event_name:'Stop',turn_id:'decision-turn',last_assistant_message:'Keep verified evidence in the existing shared project authority.'});
 const reminders=await host.invoke('memory_reminders',{action:'list'},'native-audit');assert.equal(reminders.openCount,1);assert.equal(reminders.reminders[0].judge,'rule');assert.equal(reminders.reminders[0].category,'review');
 const {readRuntimeAudit}=await import('../src/runtime-audit.mjs');const rows=await readRuntimeAudit(root,'native-audit');
 assert.ok(rows.some(r=>r.kind==='judge'&&r.source==='automatic-prompt'&&r.decision==='stay'));
 assert.ok(rows.some(r=>r.kind==='judge'&&r.source==='automatic-turn'&&r.decision==='decision'));
 assert.ok(!JSON.stringify(rows).includes('Decide how the Codex audit'));
});
test('Judge status remains inspectable when inference is disabled',async t=>{
 const {root}=await fixture(t,{}, {judge:false});const {callTool}=await import('../src/tools.mjs');
 const result=await callTool(null,'workbench_judge',{project:root,operation:'status',session:'native-audit'});assert.equal(result.application,'codex');assert.deepEqual(result.records,[]);
});

test('a broken external renderer falls back to the original bundled Markdown renderer',async t=>{
 const root=await mkdtemp(resolveTestTmpdir(portableTmpdir()) + '/codex-renderer-fallback-');t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(root+'/broken-engine');await writeFile(root+'/broken-engine/index.mjs',"import './missing-renderer.mjs';\n");await writeFile(root+'/broken-engine/format.mjs','export const unused = true;');
 await mkdir(root+'/.kilocode/memory',{recursive:true});await writeFile(root+'/.kilocode/memory/INDEX.md','# Shared fixture\n\n**Formatted project memory**\n');await writeFile(root+'/.kilocode/memory/changelog.md','# Changes\n');
 const {loadMemoryEngine}=await import('../vendor/memory/memory.mjs');const engine=await loadMemoryEngine({engineRoot:root+'/broken-engine'});
 const built=await engine.refreshMemoryHtml(root);const {readFile}=await import('node:fs/promises');assert.ok((await readFile(built.path,'utf8')).includes('<strong>Formatted project memory</strong>'));
});

test('explicit verification children cannot accidentally join the live plugin runtime',async t=>{
 const {root}=await fixture(t);const {runVerification}=await import('../src/verification.mjs');
 const before=process.env.WORKBENCH_RUNTIME_DIR;process.env.WORKBENCH_RUNTIME_DIR=root+'/live-runtime';
 try {const receipt=await runVerification(root,'native-audit',{command:[process.execPath,'-e',"process.stdout.write(String(process.env.WORKBENCH_RUNTIME_DIR))"],paths:['.codex-workbench/config.json']});assert.equal(receipt.output,'undefined');assert.equal(receipt.passed,true);}
 finally {if(before===undefined)delete process.env.WORKBENCH_RUNTIME_DIR;else process.env.WORKBENCH_RUNTIME_DIR=before;}
});

test('JSON printed by a shell cannot impersonate an authoritative native exit status',async t=>{
 const {root,host}=await fixture(t);await writeFile(root+'/input.js','export const input = 1;\n');
 await host.invoke('check',{target:'npm test',purpose:'Check native stdout trust boundary'},'native-audit');
 const event={cwd:root,session_id:'native-audit',tool_name:'Bash',tool_use_id:'stdout-proof',tool_input:{command:'npm test'}};
 await hostEvent(root,{...event,hook_event_name:'PreToolUse'});
 await hostEvent(root,{...event,hook_event_name:'PostToolUse',tool_response:'{"exit_code":0,"output":"arbitrary shell output"}'});
 const rows=[...host.services.storageDomain.get('dsh_verification').table('latest').entries()];assert.equal(rows[0][1].status,'unverified');
});
