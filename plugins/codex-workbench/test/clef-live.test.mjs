import { tmpdir as portableTmpdir } from 'node:os';
import { realpathSync as resolveTestTmpdir } from 'node:fs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { originalHost, closeOriginalHosts } from '../src/original-host.mjs';
import { hostEvent } from '../src/native-events.mjs';
after(closeOriginalHosts);
async function fixture(t) {
 const root=await mkdtemp(resolveTestTmpdir(portableTmpdir()) + '/clef-live-');t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(root+'/.kilocode/memory',{recursive:true});await writeFile(root+'/.kilocode/memory/INDEX.md','# Fixture\n');await writeFile(root+'/.kilocode/memory/changelog.md','# Changes\n');
 await mkdir(root+'/.codex-workbench');await writeFile(root+'/.codex-workbench/config.json','{"semantic":false,"judge":true,"judgeRoute":"simple"}');
 const host=await originalHost(root);return {root,host};
}
test('local Clef keeps a contextual follow-up in the current task', { skip:process.env.DSH_TEST_OLLAMA!=='1',timeout:30000 }, async t=>{
 const {host}=await fixture(t),session=await host.loadSession('live-task');
 await host.fold(session,'goal/change',{goal:{id:'g',objective:'Repair Codex shared project memory and its local Judge',phase:'active'}});
 await host.fold(session,'user/message',{id:'u',source:{kind:'user'},content:[{type:'text',text:'What is Clef doing here?'}]});
 await host.fold(session,'assistant/message',{message:{content:[{type:'text',text:'We are checking the context and question format sent to the local Clef Judge for memory and task separation.'}]}});
 const advice=await host.organize('live-task','Does it need different typed questions, then?');
 assert.equal(advice.judge,'clef-flash');assert.equal(advice.action,'stay');assert.ok(advice.probabilities.related>advice.probabilities.independent);
});
test('local Clef highlights an unverified restore before code and delivers it to the lead', { skip:process.env.DSH_TEST_OLLAMA!=='1',timeout:30000 },async t=>{
 const {root,host}=await fixture(t),event={cwd:root,session_id:'live-memory',turn_id:'restore-status'};
 await hostEvent(root,{...event,hook_event_name:'UserPromptSubmit',prompt:'Explain the observed migration result and its remaining limits.'});
 const stop=await hostEvent(root,{...event,hook_event_name:'Stop',last_assistant_message:'Switch-save recovery remains unverified. Keep the source drive until a verified restore succeeds.\n```sh\n'+'# archive command\n'.repeat(250)+'```'});
 const {reminders}=await host.invoke('memory_reminders',{action:'list'},'live-memory');
 assert.equal(reminders.length,1);assert.equal(reminders[0].category,'review');assert.equal(reminders[0].advice.judge,'clef-flash');
 assert.ok(reminders[0].advice.items.some(x=>x.excerpt.includes('Switch-save recovery remains unverified')));
 assert.match(stop.reason,/Clef source-linked[\s\S]*Switch-save recovery remains unverified/);
});
