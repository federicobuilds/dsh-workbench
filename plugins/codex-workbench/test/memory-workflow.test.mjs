import { tmpdir as portableTmpdir } from 'node:os';
import { realpathSync as resolveTestTmpdir } from 'node:fs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { originalHost, closeOriginalHosts } from '../src/original-host.mjs';
import { hostEvent } from '../src/native-events.mjs';
import { memory, reminders } from '../src/engines.mjs';
import { loadMemoryEngine } from '../vendor/memory/memory.mjs';
import { memoryCheckpoint, memoryStop, MEMORY_CONTINUATION } from '../src/memory-workflow.mjs';
import { ingest } from '../src/hook.mjs';
import { createServer } from 'node:http';
import { closeBridge } from '../src/host-bridge.mjs';
import { withSession, sha } from '../src/state.mjs';
after(closeOriginalHosts);

async function fixture(t) {
  const root = await mkdtemp(resolveTestTmpdir(portableTmpdir()) + '/codex-memory-workflow-');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(root + '/.codex-workbench');
  await writeFile(root + '/.codex-workbench/config.json', '{"semantic":false,"verification":false}');
  await mkdir(root + '/.kilocode/memory', { recursive: true });
  await writeFile(root + '/.kilocode/memory/INDEX.md', '# Project\n');
  await writeFile(root + '/.kilocode/memory/changelog.md', '# Changes\n');
  const host = await originalHost(root, { judge: async () => ({ decision: 'decision', judge: 'clef-flash' }) });
  return { root, host };
}

test('a durable outcome without a memory request prevents silent Stop and instructs the save cycle', async t => {
  const { root, host } = await fixture(t);
  await hostEvent(root, { cwd: root, session_id: 'acceptance', hook_event_name: 'UserPromptSubmit', turn_id: 'choose', prompt: 'Use exponential retry with a maximum of three attempts.' });
  const result = await hostEvent(root, { cwd: root, session_id: 'acceptance', hook_event_name: 'Stop', turn_id: 'choose', last_assistant_message: 'Implemented exponential retry capped at three attempts, verified with the existing checks.' });
  assert.equal((await host.invoke('memory_reminders', { action: 'list' }, 'acceptance')).openCount, 1);
  assert.equal(result.decision, 'block');
  assert.match(result.reason, /publish|validat/i);
  assert.match(result.reason, /Use exponential retry/);
  assert.match(result.reason, /answer the original user task fully/);
});

async function publishFixture(root) {
  const snapshot = await (await loadMemoryEngine()).buildMemorySnapshot(root);
  await writeFile(root + '/.kilocode/memory/memory.readable.json', JSON.stringify({ version: 1, project: snapshot.projectId,
    docs: snapshot.docs.map(doc => ({ rel: doc.rel, sha256: doc.sha256, explanation: 'The synthetic retry decision and its test evidence.',
      sections: snapshot.model.sections.filter(s => s.docId === doc.id).map(s => ({ id: s.id, explanation: 'Synthetic shared project memory section.' })),
      facts: snapshot.model.facts.filter(s => s.docId === doc.id).map(s => ({ id: s.id, fact: 'Synthetic test fact.' })),
      records: snapshot.model.timeline.filter(s => s.docId === doc.id).map(s => ({ line: s.line, text: 'Synthetic test event.' })),
    })) }));
  return memory(root, { action: 'publish' });
}

test('publish settles only exact linked changed records after fresh publication validation', async t => {
  const { root } = await fixture(t);
  const linked = await reminders(root, { action: 'add', session: 'acceptance', source: 'turn:retry', reason: 'Keep retry limit.' });
  await reminders(root, { action: 'add', session: 'acceptance', source: 'turn:unrelated', reason: 'Another unresolved decision.' });
  await writeFile(root + '/.kilocode/memory/INDEX.md', '# Project\n\nRetry is capped at three attempts.\n<!-- memory-evidence: ' + linked.evidence + ' -->\n');
  // A changed marker alone is not proof, and neither is a successful renderer
  // without complete explanations.
  assert.equal((await memoryCheckpoint(root, { session: 'acceptance', settle: true })).sessionOpenCount, 2);
  assert.equal((await memory(root, { action: 'publish' })).verified, false);
  assert.equal((await reminders(root, { action: 'list' })).openCount, 2);
  const result = await publishFixture(root);
  assert.equal(result.verified, true);
  assert.deepEqual(result.workflow.settled, [linked.id]);
  assert.equal((await reminders(root, { action: 'list' })).openCount, 1);
});

test('pending save survives host restart and gets actionable resume guidance', async t => {
  const { root } = await fixture(t);
  const row = await reminders(root, { action: 'add', session: 'acceptance', source: 'turn:restart', reason: 'Retain the tested retry limit.' });
  await closeOriginalHosts();
  const result = await hostEvent(root, { cwd: root, session_id: 'acceptance', hook_event_name: 'SessionStart' }, { judge: async () => ({ decision: 'none' }) });
  assert.match(result.hookSpecificOutput.additionalContext, /Save without waiting/);
  assert.ok(result.hookSpecificOutput.additionalContext.includes(row.evidence));
});

test('continuation failure stays pending and cannot create an endless Stop loop', async t => {
  const { root } = await fixture(t);
  await reminders(root, { action: 'add', session: 'acceptance', source: 'turn:failure', reason: 'Synthetic failed publication.' });
  const event = { session_id: 'acceptance' };
  assert.equal((await memoryStop(root, event)).decision, 'block');
  const retry = await memoryStop(root, { ...event, stop_hook_active: true });
  assert.equal(retry.decision, undefined);
  assert.match(retry.systemMessage, /still pending/);
  assert.equal((await reminders(root, { action: 'list' })).openCount, 1);
});

test('a concurrent DSH edit invalidates explanations and keeps the save pending', async t => {
  const { root } = await fixture(t);
  await publishFixture(root);
  const row = await reminders(root, { action: 'add', session: 'acceptance', source: 'turn:concurrent', reason: 'Record a durable correction.' });
  await writeFile(root + '/.kilocode/memory/INDEX.md', '# Project\n\nDSH concurrent edit preserved.\n<!-- memory-evidence: ' + row.evidence + ' -->\n');
  const result = await memoryCheckpoint(root, { session: 'acceptance', settle: true });
  assert.equal(result.verified, false);
  assert.equal(result.sessionOpenCount, 1);
});

test('a completed save allows Stop and maintenance continuation does not generate new reminders', async t => {
  const { root, host } = await fixture(t);
  const row = await reminders(root, { action: 'add', session: 'acceptance', source: 'turn:complete', reason: 'Record retry policy.' });
  await writeFile(root + '/.kilocode/memory/INDEX.md', '# Project\n\nRetry policy recorded.\n<!-- memory-evidence: ' + row.evidence + ' -->\n');
  await publishFixture(root);
  await hostEvent(root, { cwd: root, session_id: 'acceptance', hook_event_name: 'UserPromptSubmit', turn_id: 'save', prompt: MEMORY_CONTINUATION + ' finish pending work' });
  const stop = await hostEvent(root, { cwd: root, session_id: 'acceptance', hook_event_name: 'Stop', turn_id: 'save', stop_hook_active: true, last_assistant_message: 'Recorded and validated the retry decision.' });
  assert.equal(stop.decision, undefined);
  assert.equal((await host.invoke('memory_reminders', { action: 'list' }, 'acceptance')).openCount, 0);
});

test('ordinary chats without project memory are not trapped by the save gate', async t => {
  const { root } = await fixture(t);
  await rm(root + '/.kilocode', { recursive: true });
  assert.deepEqual(await memoryStop(root, { session_id: 'acceptance' }), {});
});

test('fresh hook enforces save even when the persistent bridge still returns old advisory-only output', async t => {
  const { root } = await fixture(t);
  await reminders(root, { action: 'add', session: 'acceptance', source: 'turn:old-host', reason: 'Save the durable retry decision.' });
  const server = createServer((req, res) => { req.resume(); req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end('{}'); }); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await closeBridge(); await new Promise(resolve => server.close(resolve)); });
  await writeFile(root + '/.codex-workbench/host-bridge.json', JSON.stringify({ application: 'codex', port: server.address().port, token: 'a'.repeat(64) }));
  const result = await ingest({ cwd: root, session_id: 'acceptance', hook_event_name: 'Stop', turn_id: 'old-host', last_assistant_message: 'The retry implementation is finished.' });
  assert.equal(result.decision, 'block');
  assert.match(result.reason, /memory completion/);
});

test('duplicate Stop callbacks do not duplicate reminders and resumed callbacks do not loop', async t => {
  const { root, host } = await fixture(t);
  const prompt = { cwd: root, session_id: 'acceptance', hook_event_name: 'UserPromptSubmit', turn_id: 'duplicate', prompt: 'Use the documented retry policy for network errors.' };
  await hostEvent(root, prompt);
  const event = { ...prompt, hook_event_name: 'Stop', last_assistant_message: 'Implemented the retry policy with the documented maximum attempts.' };
  assert.equal((await hostEvent(root, event)).decision, 'block');
  assert.deepEqual(await hostEvent(root, event), {});
  const resumed = await hostEvent(root, { ...event, stop_hook_active: true });
  assert.equal(resumed.decision, undefined);
  assert.equal((await host.invoke('memory_reminders', { action: 'list' }, 'acceptance')).openCount, 1);
});

test('an explicitly read-only question cannot be continued into a memory write task', async t => {
  const { root } = await fixture(t);
  await reminders(root, { action: 'add', session: 'acceptance', source: 'turn:read-only', reason: 'Review a possible duplicate.' });
  await withSession(root, 'acceptance', state => { state.lastPrompt = 'Read the existing retry policy. Do not modify files.'; });
  assert.deepEqual(await memoryStop(root, { session_id: 'acceptance' }), {});
  assert.equal((await reminders(root, { action: 'list' })).openCount, 1);
});

test('public checkpoint is read-only even when a session is provided', async t => {
  const { root } = await fixture(t);
  const row = await reminders(root, { action: 'add', session: 'read-only-view', source: 'turn:pending', reason: 'Keep pending until a write is authorized.' });
  const result = await memory(root, { action: 'checkpoint', session: 'read-only-view' });
  assert.equal(result.sessionOpenCount, 1);
  assert.deepEqual(result.settled, []);
  await assert.rejects(readFile(root + '/.codex-workbench/' + sha('read-only-view') + '.json'), { code: 'ENOENT' });
  assert.equal((await reminders(root, { action: 'list' })).reminders[0].id, row.id);
});
