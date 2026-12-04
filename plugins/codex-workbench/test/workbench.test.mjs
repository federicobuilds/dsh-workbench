import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withSession } from '../src/state.mjs';
import { ingest } from '../src/hook.mjs';
import { progress } from '../src/progress.mjs';
import { runVerification, verificationStatus } from '../src/verification.mjs';
import { semantic, closeEngines, memory, reminders } from '../src/engines.mjs';
import { callTool } from '../src/tools.mjs';
import { loadMemoryEngine } from '../vendor/memory/memory.mjs';
after(closeEngines);

const fixture = async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-workbench-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.codex-workbench'));
  await writeFile(join(root, '.codex-workbench/config.json'), JSON.stringify({ judge: false, semantic: false }));
  return root;
};

test('progress persists weighted tasks through user turns and escapes HTML', async t => {
  const root = await fixture(t);
  const value = await progress(root, { session: 'one', action: 'set', objective: '<script>task</script>', tasks: [
    { content: 'Small [S]', status: 'completed' }, { content: 'Large [L]', status: 'in_progress' },
  ] });
  assert.equal(value.completedCount, 1); assert.ok(value.donePercent < 50); assert.equal(value.eta, null);
  await ingest({ cwd: root, session_id: 'one', hook_event_name: 'UserPromptSubmit', turn_id: 'turn-1', prompt: 'continue' });
  const after = await progress(root, { session: 'one', action: 'status' });
  assert.equal(after.totalCount, 2); assert.equal(after.completedCount, 1);
  const html = await readFile(after.cardPath, 'utf8'); assert.ok(html.includes('&lt;script&gt;')); assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('Large'));
});

test('concurrent writers retain all events and duplicate tool hooks are idempotent', async t => {
  const root = await fixture(t);
  await Promise.all(Array.from({ length: 20 }, () => withSession(root, 'counter', s => { s.counter = (s.counter ?? 0) + 1; })));
  assert.equal(await withSession(root, 'counter', s => s.counter), 20);
  const event = { cwd: root, session_id: 'counter', hook_event_name: 'PreToolUse', tool_name: 'read', tool_use_id: 'call-1' };
  await ingest(event); const seq = await withSession(root, 'counter', s => s.seq);
  await ingest(event); assert.equal(await withSession(root, 'counter', s => s.seq), seq);
});

test('subagents cannot contaminate parent progress; unsupported hooks do nothing', async t => {
  const root = await fixture(t);
  assert.deepEqual(await ingest({ cwd: root, session_id: 'one', agent_id: 'worker', hook_event_name: 'PreModelRequest' }), {});
  assert.deepEqual(await ingest({ cwd: root, session_id: 'one', hook_event_name: 'Unknown' }), {});
});

test('a subdirectory chat resumes the owning project memory and progress', async t => {
  const root = await fixture(t); await mkdir(join(root, '.kilocode/memory'), { recursive: true }); await mkdir(join(root, 'src'));
  await writeFile(join(root, '.kilocode/memory/INDEX.md'), '# Project\n');
  await writeFile(join(root, '.kilocode/memory/changelog.md'), '# Changes\n');
  await progress(root, { session: 'subdir', action: 'set', objective: 'Owning project', tasks: [{ content: 'One', status: 'in_progress' }] });
  const response = await ingest({ cwd: join(root, 'src'), session_id: 'subdir', hook_event_name: 'SessionStart' });
  assert.ok(response.hookSpecificOutput.additionalContext.includes('Project: ' + root + '.'));
  assert.ok(response.hookSpecificOutput.additionalContext.includes('Shared project memory:'));
  await assert.rejects(() => readFile(join(root, 'src/.codex-workbench/config.json')), /ENOENT/);
  assert.equal((await progress(root, { session: 'subdir', action: 'status' })).totalCount, 1);
});

test('verification receipts invalidate after external edits and fail on input mutation', async t => {
  const root = await fixture(t), path = join(root, 'input.txt'); await writeFile(path, 'v1');
  const passed = await runVerification(root, 'check', { command: [process.execPath, '-e', 'process.exit(0)'], paths: ['input.txt'] });
  assert.equal(passed.passed, true); assert.equal((await verificationStatus(root, 'check'))[0].fresh, true);
  await writeFile(path, 'v2'); assert.equal((await verificationStatus(root, 'check'))[0].fresh, false);
  const changed = await runVerification(root, 'check', { command: [process.execPath, '-e', "require('fs').writeFileSync('input.txt','v3')"], paths: ['input.txt'] });
  assert.equal(changed.exitCode, 0); assert.equal(changed.passed, false);
});

test('failed, missing and timed-out commands cannot produce passing receipts', async t => {
  const root = await fixture(t); await writeFile(join(root, 'input'), 'data');
  for (const command of [[process.execPath, '-e', 'process.exit(7)'], ['missing-workbench-command-12345'], [process.execPath, '-e', 'setTimeout(()=>{},10000)']]) {
    const result = await runVerification(root, 'check', { command, paths: ['input'], timeoutMs: 100 });
    assert.equal(result.passed, false);
  }
});

test('coverage containment and symlinks fail closed before execution', async t => {
  const root = await fixture(t); await symlink('/etc/hosts', join(root, 'outside'));
  await assert.rejects(() => runVerification(root, 'check', { command: ['true'], paths: ['outside'] }), /symlink/);
  await assert.rejects(() => runVerification(root, 'check', { command: ['true'], paths: ['../'] }), /outside/);
});

test('verification timeout reaps grandchildren with inherited output pipes', async t => {
  const root = await fixture(t); await writeFile(join(root, 'input'), 'data');
  const command = [process.execPath, '-e', `require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});setInterval(()=>{},1000)`];
  const start = Date.now();
  const result = await runVerification(root, 'grandchild', { command, paths: ['input'], timeoutMs: 100 });
  assert.equal(result.passed, false); assert.equal(result.timedOut, true);
  assert.ok(Date.now() - start < 2500, 'timeout must remain bounded when a child owns output pipes');
});

test('semantic build/search keeps ignore, secret and freshness semantics', async t => {
  const root = await fixture(t); t.after(closeEngines);
  await writeFile(join(root, 'app.py'), 'def greeting():\n    return "hello world"\n');
  await writeFile(join(root, '.env'), 'PASSWORD=private');
  await writeFile(join(root, '.gitignore'), 'ignored.py\n'); await writeFile(join(root, 'ignored.py'), 'private ignored file');
  const seen = [];
  const fakeFetch = async (_url, options) => {
    const body = JSON.parse(options.body), inputs = Array.isArray(body.input) ? body.input : [body.input]; seen.push(...inputs);
    return { ok: true, json: async () => ({ data: inputs.map((_, index) => ({ index, embedding: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0) })) }) };
  };
  const built = await semantic(root, { action: 'build', maxFiles: 100 }, { fetch: fakeFetch });
  assert.equal(built.status, 'ok', JSON.stringify(built));
  assert.ok(!seen.join('').includes('PASSWORD')); assert.ok(!seen.join('').includes('private ignored file'));
  const result = await semantic(root, { action: 'search', query: 'greeting', topK: 3 });
  assert.equal(result.status, 'ok', JSON.stringify(result)); assert.ok(JSON.stringify(result).includes('app.py'));
  await writeFile(join(root, 'app.py'), 'def goodbye():\n    return "bye"\n');
  const status = await semantic(root, { action: 'status' }); assert.equal(status.stale, true, JSON.stringify(status));
});

test('shared reminders deduplicate and resolution requires changed published evidence', async t => {
  const root = await fixture(t); await mkdir(join(root, '.kilocode/memory'), { recursive: true });
  await writeFile(join(root, '.kilocode/memory/INDEX.md'), '# Fixture\n\nExisting shared memory.\n');
  await writeFile(join(root, '.kilocode/memory/changelog.md'), '# Changes\n');
  const first = await reminders(root, { action: 'add', session: 'session-1', source: 'turn:one', reason: 'A durable decision.' });
  const repeat = await reminders(root, { action: 'add', session: 'session-1', source: 'turn:one', reason: 'A durable decision.' });
  assert.equal(first.id, repeat.id); assert.equal(first.evidence, 'codex-chat/session-1/turn:one');
  assert.equal((await reminders(root, { action: 'list' })).openCount, 1);
  await assert.rejects(() => reminders(root, { action: 'resolve', id: first.id, selector: 'INDEX.md', reason: 'done' }));
  assert.equal((await memory(root, { action: 'verify' })).verified, false);
  // Both harnesses read the same reminder storage through the existing memory engine.
  const snapshot = await (await loadMemoryEngine()).buildMemorySnapshot(root); assert.ok(snapshot.projectId);
  await reminders(root, { action: 'dismiss', id: first.id, reason: 'Fixture no longer needed.' });
  assert.equal((await reminders(root, { action: 'list' })).openCount, 0);
});

test('a changed, published memory record resolves its Codex evidence reminder', async t => {
  const root = await fixture(t), dir = join(root, '.kilocode/memory'); await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'INDEX.md'), '# Fixture\n\nExisting shared memory.\n');
  await writeFile(join(dir, 'changelog.md'), '# Changes\n');
  const reminder = await reminders(root, { action: 'add', session: 'resolution', source: 'turn:decision', reason: 'Record the fixture decision.' });
  await writeFile(join(dir, 'INDEX.md'), `# Fixture\n\nThe fixture decision is now recorded.\n<!-- memory-evidence: ${reminder.evidence} -->\n`);
  const snapshot = await (await loadMemoryEngine()).buildMemorySnapshot(root);
  assert.equal(snapshot.model.facts.length, 0); assert.equal(snapshot.model.timeline.length, 0);
  await writeFile(join(dir, 'memory.readable.json'), JSON.stringify({ version: 1, project: snapshot.projectId,
    docs: snapshot.docs.filter(d => d.kind === 'markdown').map(doc => ({ rel: doc.rel, sha256: doc.sha256,
      explanation: doc.rel === 'INDEX.md' ? 'The fixture decision and its source evidence are recorded here.' : 'This is the fixture change log.',
      sections: snapshot.model.sections.filter(s => s.docId === doc.id).map(s => ({ id: s.id, explanation: 'This section belongs to the temporary shared-memory verification fixture.' })),
    })) }), { mode: 0o600 });
  const published = await memory(root, { action: 'publish' }); assert.equal(published.verified, true, JSON.stringify(published));
  const resolved = await reminders(root, { action: 'resolve', id: reminder.id, selector: 'INDEX.md', reason: 'Recorded the decision with its Codex evidence marker and published the view.' });
  assert.equal(resolved.status, 'verified'); assert.equal((await reminders(root, { action: 'list' })).openCount, 0);
});

test('linked worktree memory uses the main checkout owner', async t => {
  const root = await fixture(t), dir = join(root, '.kilocode/memory'); await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'INDEX.md'), '# Main checkout memory\n'); await writeFile(join(dir, 'changelog.md'), '# Changes\n');
  execFileSync('git', ['init', '--initial-branch=main', root], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'Fixture'], { stdio: 'ignore' });
  const worktree = join(root, 'linked');
  execFileSync('git', ['-C', root, 'worktree', 'add', '-b', 'fixture-linked', worktree], { stdio: 'ignore' });
  const result = await memory(worktree, { action: 'index' }); assert.equal(result.project, root);
  const response = await ingest({ cwd: worktree, session_id: 'linked', hook_event_name: 'SessionStart' });
  assert.ok(response.hookSpecificOutput.additionalContext.includes('Shared project memory:'));
  const reminder = await reminders(worktree, { action: 'add', session: 'linked', source: 'turn:one', reason: 'Shared owning project decision.' });
  assert.equal((await reminders(root, { action: 'list' })).reminders[0].id, reminder.id);
});

test('completed goals create one reminder and a new turn follows original completed-plan reset', async t => {
  const root = await fixture(t), dir = join(root, '.kilocode/memory'); await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'INDEX.md'), '# Fixture\n'); await writeFile(join(dir, 'changelog.md'), '# Changes\n');
  const args = { project: root, session: 'goal', action: 'set', objective: 'Verified fixture milestone', goalStatus: 'complete', tasks: [{ content: 'Check fixture [S]', status: 'completed' }] };
  const first = await callTool(root, 'workbench_progress', args);
  const repeat = await callTool(root, 'workbench_progress', args);
  assert.equal(first.memoryReminder.id, repeat.memoryReminder.id);
  assert.equal((await reminders(root, { action: 'list' })).openCount, 1);
  await ingest({ cwd: root, session_id: 'goal', hook_event_name: 'UserPromptSubmit', turn_id: 'followup', prompt: 'Check the result again' });
  const after = await progress(root, { session: 'goal', action: 'status' });
  assert.equal(after.completedCount, 0); assert.equal(after.goalStatus, 'complete');
});

test('tool boundary rejects outside roots, unknown fields and disabled capabilities', async t => {
  const root = await fixture(t);
  await assert.rejects(() => callTool(root, 'workbench_progress', { project: tmpdir(), action: 'status', session: 'one' }), /outside/);
  await assert.rejects(() => callTool(root, 'workbench_progress', { project: root, action: 'status', session: 'one', injected: true }), /Unknown/);
  await writeFile(join(root, '.codex-workbench/config.json'), '{"progress":false}');
  await assert.rejects(() => callTool(root, 'workbench_progress', { project: root, action: 'status', session: 'one' }), /disabled/);
});

test('MCP exposes the selected tools including original check/resource/efficiency interfaces', async t => {
  const root = await fixture(t), server = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
  const child = spawn(process.execPath, [server], { cwd: root, env: { ...process.env, WORKBENCH_RUNTIME_DIR: join(root, '.codex-workbench', 'test-runtime') }, stdio: ['pipe','pipe','pipe'] });
  let stdout = '', stderr = ''; child.stdout.on('data', b => stdout += b); child.stderr.on('data', b => stderr += b);
  child.stdin.end([{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'workbench_progress', arguments: { project: root, session: 'wire', action: 'status' } } }].map(x => JSON.stringify(x)).join('\n') + '\n');
  const code = await new Promise(resolveResult => child.on('close', resolveResult)); assert.equal(code, 0, stderr);
  const values = stdout.trim().split('\n').map(JSON.parse);
  assert.equal(values.find(x => x.id === 1).result.serverInfo.name, 'codex-workbench');
  assert.equal(values.find(x => x.id === 2).result.tools.length, 9);
  assert.equal(values.find(x => x.id === 3).result.isError, undefined);
});
