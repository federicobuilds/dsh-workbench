import { tmpdir as portableTmpdir } from 'node:os';
import { realpathSync as resolveTestTmpdir } from 'node:fs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, stat, rm } from 'node:fs/promises';
import { originalHost, closeOriginalHosts } from '../src/original-host.mjs';
import { hostEvent } from '../src/native-events.mjs';
import { reminders, memory } from '../src/engines.mjs';
import { noteCaptureActivity, requireTurnReview, nonUserControlPrompt } from '../src/memory-workflow.mjs';
import { withSession, sha } from '../src/state.mjs';
after(closeOriginalHosts);

async function fixture(t, decision = 'none') {
  const root = await mkdtemp(resolveTestTmpdir(portableTmpdir()) + '/codex-capture-regression-');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(root + '/.codex-workbench');
  await writeFile(root + '/.codex-workbench/config.json', '{"semantic":false,"verification":false}');
  await mkdir(root + '/.kilocode/memory', { recursive: true });
  await writeFile(root + '/.kilocode/memory/INDEX.md', '# Capture fixture\n');
  await writeFile(root + '/.kilocode/memory/changelog.md', '# Changes\n');
  const host = await originalHost(root, { judge: async () => ({ decision, judge: 'clef-flash', unavailable: decision === 'UNSURE' }) });
  return { root, host };
}

test('the app composer control envelope does not create a project review, ordinary quoted discussion still does', async t => {
  const { root } = await fixture(t);
  const prompt = "This is an app-generated request for a suggested next user message. The user did not write this message.\n\nYour suggestion will appear in the user's empty message composer. They can accept it or ignore it.";
  await requireTurnReview(root, { session_id: 'capture', turn_id: 'app-control', prompt });
  assert.equal((await reminders(root, { action: 'list' })).openCount, 0);
  assert.equal(nonUserControlPrompt('Review this quoted application message: ' + prompt), false);
  await requireTurnReview(root, { session_id: 'capture', turn_id: 'actual-user', prompt: 'Review this quoted application message: ' + prompt });
  assert.equal((await reminders(root, { action: 'list' })).openCount, 1);
});

test('capture metadata reads do not replace unchanged session files in cloud storage', async t => {
  const { root } = await fixture(t);
  await withSession(root, 'capture', s => { s.example = 'before'; });
  const path = root + '/.codex-workbench/' + sha('capture') + '.json';
  const before = await stat(path);
  await withSession(root, 'capture', s => s.example);
  const read = await stat(path);
  assert.equal(read.ino, before.ino); assert.equal(read.mtimeMs, before.mtimeMs);
  await withSession(root, 'capture', s => { s.example = 'after'; });
  assert.notEqual((await stat(path)).ino, before.ino);
});

test('a reviewed transient result stays closed unless later investigation adds evidence', async t => {
  const { root, host } = await fixture(t);
  const event = { cwd: root, session_id: 'capture', hook_event_name: 'UserPromptSubmit', turn_id: 'transient', prompt: 'Check the current copy progress and report it.' };
  await hostEvent(root, event);
  let rows = await reminders(root, { action: 'list' });
  assert.equal(rows.openCount, 1);
  await reminders(root, { action: 'dismiss', id: rows.reminders[0].id, reason: 'Only an intermediate byte counter; no new durable decision or constraint.' });
  const clean = await hostEvent(root, { ...event, hook_event_name: 'Stop', last_assistant_message: 'The copy is advancing; verification has not run yet.' });
  assert.equal(clean.decision, undefined);
  // A later tool finding is not covered by that earlier dismissal.
  await new Promise(resolve => setTimeout(resolve, 3));
  await noteCaptureActivity(root, { ...event, hook_event_name: 'PostToolUse', tool_use_id: 'new-scan', tool_name: 'read_file', tool_input: { path: root + '/capacity.log' } });
  const { memoryStop } = await import('../src/memory-workflow.mjs');
  const late = await memoryStop(root, { ...event, hook_event_name: 'Stop', last_assistant_message: 'The route cannot finish before the nightly deadline.' });
  rows = await reminders(root, { action: 'list' });
  assert.equal(rows.openCount, 1);
  assert.match(rows.reminders[0].source, /:after:/);
  assert.equal(late.decision, 'block');
});

test('turn review is idempotent, survives restart and preserves explicitly read-only work', async t => {
  const { root } = await fixture(t, 'UNSURE');
  const event = { cwd: root, session_id: 'capture', hook_event_name: 'UserPromptSubmit', turn_id: 'read-only', prompt: 'Inspect the recovery status. Do not modify files.' };
  await hostEvent(root, event); await hostEvent(root, event);
  assert.equal((await reminders(root, { action: 'list' })).openCount, 1);
  await closeOriginalHosts();
  await hostEvent(root, { ...event, hook_event_name: 'SessionStart' }, { judge: async () => ({ decision: 'none' }) });
  const stop = await hostEvent(root, { ...event, hook_event_name: 'Stop', last_assistant_message: 'Restore testing is not complete.' });
  assert.equal(stop.decision, undefined);
  assert.equal((await reminders(root, { action: 'list' })).openCount, 1);
});

for (const [label, decision, answer] of [
  ['uncertainty with a negative Judge', 'none', 'The archive contains game data, but save-file recovery remains unverified. Do not clear the original drive until a restore succeeds.'],
  ['an operational constraint with an unavailable Judge', 'UNSURE', 'The relay is too slow to finish within the nightly backup window. Keep scheduled replication inactive until the route is measured and a verified restore passes.'],
  ['a correction before a long command', 'none', 'Non-streaming SSH calls consumed the rest of the pasted script. Use ssh -n there, while the archive receiver must retain stdin.\n```sh\n' + '# archive command\n'.repeat(250) + '```'],
]) {
  test('capture review survives ' + label, async t => {
    const { root, host } = await fixture(t, decision);
    await hostEvent(root, { cwd: root, session_id: 'capture', hook_event_name: 'UserPromptSubmit', turn_id: 'finding', prompt: 'Inspect the supplied evidence and explain the remaining limitation.' });
    const stop = await hostEvent(root, { cwd: root, session_id: 'capture', hook_event_name: 'Stop', turn_id: 'finding', last_assistant_message: answer });
    const rows = await host.invoke('memory_reminders', { action: 'list' }, 'capture');
    assert.equal(rows.openCount, 1, 'a missed or unavailable classifier cannot silently clear capture');
    assert.equal(stop.decision, 'block');
    assert.match(stop.reason, /uncertaint|limitation|constraint/i);
  });
}
