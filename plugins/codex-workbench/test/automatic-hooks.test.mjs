import { tmpdir as portableTmpdir } from 'node:os';
import { realpathSync as resolveTestTmpdir } from 'node:fs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ingest } from '../src/hook.mjs';
import { progress } from '../src/progress.mjs';
import { reminders, closeEngines } from '../src/engines.mjs';
after(closeEngines);

async function fixture(t) {
  const root = await realpath(await mkdtemp(resolveTestTmpdir(portableTmpdir()) + '/workbench-auto-review-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.kilocode/memory'), { recursive: true });
  await writeFile(join(root, '.kilocode/memory/INDEX.md'), '# Fixture\n');
  await writeFile(join(root, '.kilocode/memory/changelog.md'), '# Changes\n');
  await mkdir(join(root, '.codex-workbench'));
  await writeFile(join(root, '.codex-workbench/config.json'), '{"judge":false,"semantic":false}');
  return root;
}

test('first substantive prompt establishes task context and later sidetracks receive advice', async t => {
  const root = await fixture(t), calls = [];
  await writeFile(join(root, '.codex-workbench/config.json'), '{"judge":true,"semantic":false}');
  const deps = { judge: async args => { calls.push(args); return { decision: 'new', judge: 'fixture', permissionGranted: false }; } };
  const event = { cwd: root, session_id: 'automatic', hook_event_name: 'UserPromptSubmit' };
  await ingest({ ...event, turn_id: 'first', prompt: 'Implement the offline inventory import workflow for this project' }, deps);
  const state = await progress(root, { session: 'automatic', action: 'status' });
  assert.ok(state.objective?.includes('offline inventory import'));
  const response = await ingest({ ...event, turn_id: 'second', prompt: 'Plan a holiday in Kyoto and recommend hotels nearby' }, deps);
  assert.equal(calls.length, 1); assert.equal(calls[0].operation, 'task-organization');
  assert.ok(response.hookSpecificOutput.additionalContext.includes('new'));
});

test('a pending-question answer stays in the task and does not classify its quoted privacy question as mailbox work',async t=>{
 const root=await fixture(t),calls=[];await writeFile(join(root,'.codex-workbench/config.json'),'{"judge":true,"semantic":false}');
 const deps={judge:async args=>{calls.push(args);return {decision:'new',judge:'fixture'};}};
 await ingest({cwd:root,session_id:'answer',hook_event_name:'UserPromptSubmit',turn_id:'task',prompt:'Implement reliable proactive shared project memory recovery'},deps);
 const prompt='<send_user_message_question_reply>\n[{"question":"May Codex review redacted task outcomes for personal email?","answer":"Allow redacted outcome review"}]\n</send_user_message_question_reply>';
 await ingest({cwd:root,session_id:'answer',hook_event_name:'UserPromptSubmit',turn_id:'reply',prompt},deps);assert.equal(calls.length,0);
 const {privateSource}=await import('../src/completed-turns.mjs');assert.equal(privateSource(prompt),false);assert.equal(privateSource('Clean my personal Proton inbox.'),true);
});

test('native plan updates establish task context without an explicit progress tool', async t => {
  const root = await fixture(t);
  await ingest({ cwd: root, session_id: 'native-plan', hook_event_name: 'PostToolUse', tool_name: 'update_plan', tool_use_id: 'plan',
    tool_input: { plan: [{ step: 'Verify source inputs', status: 'in_progress' }, { step: 'Implement import parser', status: 'pending' }] }, tool_response: {} });
  const state = await progress(root, { session: 'native-plan', action: 'status' });
  assert.equal(state.totalCount, 2); assert.ok(state.objective);
});

test('session context explains task reporting and empty cards do not imply zero work', async t => {
  const root = await fixture(t);
  const response = await ingest({ cwd: root, session_id: 'start', hook_event_name: 'SessionStart' });
  assert.ok(response.hookSpecificOutput.additionalContext.includes('workbench_progress'));
  const state = await progress(root, { session: 'start', action: 'status' });
  const { readFile } = await import('node:fs/promises');
  const html = await readFile(state.cardPath, 'utf8');
  assert.ok(html.includes('No task plan recorded')); assert.ok(!html.includes('0/0 tasks'));
});
