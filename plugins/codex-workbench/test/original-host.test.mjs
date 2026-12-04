import { tmpdir as portableTmpdir } from 'node:os';
import { realpathSync as resolveTestTmpdir } from 'node:fs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { originalHost, closeOriginalHosts } from '../src/original-host.mjs';
import { hostEvent } from '../src/native-events.mjs';

after(closeOriginalHosts);
async function fixture(t, judge = async () => ({ decision: 'UNSURE' })) {
  const root = await mkdtemp(resolveTestTmpdir(portableTmpdir()) + '/workbench-original-contract-');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(root + '/.kilocode/memory', { recursive: true });
  await writeFile(root + '/.kilocode/memory/INDEX.md', '# Fixture\n');
  await writeFile(root + '/.kilocode/memory/changelog.md', '# Changes\n');
  await mkdir(root + '/.codex-workbench');
  await writeFile(root + '/.codex-workbench/config.json', '{"semantic":false}');
  await writeFile(root + '/input.js', 'export const input = 1;\n');
  const host = await originalHost(root, { judge, verification: { registries: { [root]: {
    unit: { command: 'npm test', files: ['input.js'], coverage: 'unit' },
  } } } });
  const session = await host.loadSession('contract');
  await host.fold(session, 'goal/change', { kind: 'goal/change', operation: 'set', goal: { id: 'goal', objective: 'Verify the unchanged input with the unit check', phase: 'active' } });
  return { root, host, session };
}

test('original check admission correlates native exit, reuses proof and invalidates edits', async t => {
  const { root, host } = await fixture(t, async () => ({ decision: 'use-stored' }));
  const event = { cwd: root, session_id: 'contract', tool_name: 'exec_command', tool_use_id: 'native-1', tool_input: { cmd: 'npm test', workdir: root } };
  const denied = await hostEvent(root, { ...event, hook_event_name: 'PreToolUse' });
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
  const decision = await host.invoke('check', { target: 'unit', purpose: 'Verify the input' }, 'contract'); assert.equal(decision.status, 'run');
  const allowed = await hostEvent(root, { ...event, hook_event_name: 'PreToolUse' }); assert.equal(allowed.hookSpecificOutput?.permissionDecision, undefined);
  await hostEvent(root, { ...event, hook_event_name: 'PostToolUse', tool_response: { exit_code: 0, output: 'Tests passed' } });
  const reused = await host.invoke('check', { target: 'unit', purpose: 'Same unchanged input' }, 'contract');
  assert.equal(reused.status, 'use-stored'); assert.equal(reused.proof.status, 'pass');
  await writeFile(root + '/input.js', 'export const input = 2;\n');
  await hostEvent(root, { cwd: root, session_id: 'contract', tool_name: 'apply_patch', tool_use_id: 'edit-1', hook_event_name: 'PostToolUse', tool_input: {}, tool_response: { output: 'Success' } });
  const changed = await host.invoke('check', { target: 'unit', purpose: 'Changed input' }, 'contract'); assert.equal(changed.status, 'run');
});

test('unknown native outcomes never become passing verification evidence', async t => {
  const { root, host } = await fixture(t, async () => ({ decision: 'use-stored' }));
  await host.invoke('check', { target: 'unit', purpose: 'Check unknown output' }, 'contract');
  const event = { cwd: root, session_id: 'contract', tool_name: 'exec_command', tool_use_id: 'unknown', tool_input: { cmd: 'npm test', workdir: root } };
  await hostEvent(root, { ...event, hook_event_name: 'PreToolUse' });
  await hostEvent(root, { ...event, hook_event_name: 'PostToolUse', tool_response: 'The command probably succeeded' });
  assert.equal((await host.invoke('check', { target: 'unit', purpose: 'No established native exit' }, 'contract')).status, 'run');
});

test('original model guidance includes task budget and deduplicated pace warning', async t => {
  const { root, host, session } = await fixture(t);
  await host.fold(session, 'todo/write', { todos: [{ content: 'Bounded task [S]', status: 'in_progress' }] });
  for (let index = 0; index < 12; index++) { await host.fold(session, 'step/start', {}, index * 12000); await host.fold(session, 'step/end', {}, index * 12000 + 10000); }
  const first = await host.guide('contract'), second = await host.guide('contract');
  assert.ok(first.includes('Active task budget:')); assert.ok(first.includes('Progress Guide'));
  assert.ok(!second.includes('Progress Guide')); assert.ok(second.includes('Active task budget:'));
});

test('original host persists completion acknowledgments and calibration', async t => {
  const { host, session } = await fixture(t);
  await host.fold(session, 'todo/write', { todos: [{ content: 'Calibration task [S]', status: 'in_progress' }] });
  await host.fold(session, 'step/start', {}, 1000); await host.fold(session, 'step/end', {}, 11000);
  await host.fold(session, 'todo/write', { todos: [{ content: 'Calibration task [S]', status: 'completed' }] }, 12000);
  await host.snapshot('contract'); await new Promise(resolve => setTimeout(resolve, 20)); await host.snapshot('contract');
  const table = host.services.storageDomain.get('dsh_task_progress_calibration').table('workspaces');
  const profiles = [...table.entries()]; assert.equal(profiles.length, 1);
  assert.equal(profiles[0][1].completedTasks.length, 1); assert.equal(profiles[0][1].completedTaskSources.length, 1);
  assert.ok(profiles[0][1].forecastErrorsMs.length);
});

test('child and owned background producer events reach the original progress/verification host', async t => {
  const { root, host } = await fixture(t);
  await hostEvent(root, { cwd: root, session_id: 'contract', hook_event_name: 'SubagentStart', agent_id: 'child' });
  assert.equal((await host.snapshot('contract')).executionState, 'background');
  await hostEvent(root, { cwd: root, session_id: 'contract', hook_event_name: 'SubagentStop', agent_id: 'child' });
  assert.notEqual((await host.snapshot('contract')).executionState, 'background');
});

test('owned native background settlement records proof without consuming a polling cursor', async t => {
  const { root, host } = await fixture(t, async () => ({ decision: 'use-stored' }));
  await host.invoke('check', { target: 'unit', purpose: 'Verify a promoted native check' }, 'contract');
  const event = { cwd: root, session_id: 'contract', tool_name: 'exec_command', tool_use_id: 'background', tool_input: { cmd: 'npm test', workdir: root } };
  await hostEvent(root, { ...event, hook_event_name: 'PreToolUse' });
  await hostEvent(root, { ...event, hook_event_name: 'PostToolUse', tool_response: { session_id: 12345, output: 'Started check\n' } });
  const pending = [...host.services.storageDomain.get('dsh_verification').table('latest').entries()][0][1];
  assert.equal(pending.status, 'unverified'); assert.equal(pending.pending, true);
  await hostEvent(root, { cwd: root, session_id: 'contract', hook_event_name: 'PostToolUse', tool_name: 'write_stdin', tool_use_id: 'poll', tool_input: { session_id: 12345 }, tool_response: { exit_code: 0, output: 'Passed\n' } });
  await new Promise(resolve => setTimeout(resolve, 30));
  const result = await host.invoke('check', { target: 'unit', purpose: 'Reuse settled native proof' }, 'contract');
  assert.equal(result.status, 'use-stored'); assert.equal(result.proof.nativeKind, 'background-job');
  assert.ok(result.proof.output.includes('Started check')); assert.ok(result.proof.output.includes('Passed'));
});

test('original resource grants correlate native creation and retain ownership/class', async t => {
  const { root, host } = await fixture(t);
  const target = root + '/scratch';
  const decision = await host.invoke('resource', { op: 'scratch_dir', target, purpose: 'Temporary fixture processing', class: 'scratch', owner_task: 'contract', override_reason: 'An empty isolated test directory uses less than 1 KiB; no environment, model or download is created. Production disk-floor behavior is separately tested.' }, 'contract');
  assert.equal(decision.status, 'create'); assert.equal(decision.permissionGranted, false);
  const event = { cwd: root, session_id: 'contract', hook_event_name: 'PreToolUse', tool_name: 'exec_command', tool_use_id: 'resource', tool_input: { cmd: decision.command, workdir: root } };
  const admitted = await hostEvent(root, event); assert.notEqual(admitted.hookSpecificOutput?.permissionDecision, 'deny');
  await mkdir(target);
  await hostEvent(root, { ...event, hook_event_name: 'PostToolUse', tool_response: { exit_code: 0, output: '' } });
  const [entry] = host.services.resource.ledger(); assert.equal(entry.status, 'created');
  assert.equal(entry.class, 'scratch'); assert.equal(entry.owner_session, 'codex-contract');
});

test('passing native verification creates an original deterministic memory reminder at turn end', async t => {
  const { root, host } = await fixture(t, async () => ({ decision: 'use-stored' }));
  await host.invoke('check', { target: 'unit', purpose: 'Verify a durable milestone' }, 'contract');
  const event = { cwd: root, session_id: 'contract', tool_name: 'exec_command', tool_use_id: 'milestone', tool_input: { cmd: 'npm test', workdir: root } };
  await hostEvent(root, { ...event, hook_event_name: 'PreToolUse' });
  await hostEvent(root, { ...event, hook_event_name: 'PostToolUse', tool_response: { exit_code: 0, output: 'Passed' } });
  await hostEvent(root, { cwd: root, session_id: 'contract', hook_event_name: 'Stop', turn_id: 'done', last_assistant_message: 'The unit check passed.' });
  const open = await host.invoke('memory_reminders', { action: 'list' }, 'contract');
  const verified = open.reminders.filter(row => row.source.startsWith('verification:'));
  assert.equal(verified.length, 1); assert.ok(verified[0].evidence.startsWith('codex-chat/contract/'));
});
