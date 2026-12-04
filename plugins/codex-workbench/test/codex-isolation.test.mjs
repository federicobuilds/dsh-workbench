import { tmpdir as portableTmpdir } from 'node:os';
import { realpathSync as resolveTestTmpdir } from 'node:fs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { originalHost, closeOriginalHosts } from '../src/original-host.mjs';
import { withSession, sha } from '../src/state.mjs';
import { loadJudgeConfig } from '../vendor/judge/judge-config.mjs';
import { bridgeCall, closeBridge } from '../src/host-bridge.mjs';
after(async () => { await closeBridge(); await closeOriginalHosts(); });
async function fixture(t) {
  const root = await mkdtemp(resolveTestTmpdir(portableTmpdir()) + '/codex-source-isolation-');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.codex-workbench'));
  await writeFile(join(root, '.codex-workbench/config.json'), JSON.stringify({ semantic: false, judge: false, memory: false }));
  return root;
}
test('Codex storage excludes foreign calibration', async t => {
  const root = await fixture(t), storageDir = join(root, 'storage');
  await mkdir(storageDir);
  const foreign = JSON.stringify({ application: 'dsh', domains: { dsh_task_progress_calibration: { workspaces: { sentinel: { completedTasks: ['DSH-only-history'] } } } } });
  await writeFile(join(storageDir, 'original-host.json'), foreign);
  const host = await originalHost(root, { storageDir });
  const session = await host.loadSession('native-chat');
  assert.equal(session.id, 'codex-native-chat');
  const rows = [...host.services.storageDomain.get('dsh_task_progress_calibration').table('workspaces').entries()];
  assert.equal(rows.length, 0);
  const table = host.services.storageDomain.get('isolation-test') ?? await host.services.storageDomain.open({ name: 'isolation-test' });
  await table.table('records').put('codex', { source: 'codex' });
  assert.equal(JSON.parse(await readFile(join(storageDir, 'codex/original-host.json'), 'utf8')).application, 'codex');
  assert.equal(await readFile(join(storageDir, 'original-host.json'), 'utf8'), foreign);
});
test('foreign host data in Codex namespace is rejected', async t => {
  const root = await fixture(t), storageDir = join(root, 'storage');
  await mkdir(join(storageDir, 'codex'), { recursive: true });
  await writeFile(join(storageDir, 'codex/original-host.json'), '{"application":"dsh","domains":{}}');
  await assert.rejects(originalHost(root, { storageDir }), /non-Codex/);
});
test('chat state rejects foreign application, different chat and different project', async t => {
  const root = await fixture(t);
  for (const override of [{ application: 'dsh' }, { sessionId: 'another-chat' }, { project: '/another-project' }]) {
    await writeFile(join(root, '.codex-workbench', sha('native-chat') + '.json'), JSON.stringify({ application: 'codex', sessionId: 'native-chat', project: root, ...override }));
    await assert.rejects(withSession(root, 'native-chat', state => state), /does not belong/);
  }
});
test('panel snapshot and model guidance identify actual Codex chat and project', async t => {
  const root = await fixture(t), session = 'native-codex-chat';
  const value = await bridgeCall(root, session, 'snapshot');
  assert.equal(value.application, 'codex'); assert.equal(value.session, session); assert.equal(value.project, root);
  assert.equal(value.evidenceScope, 'codex-only'); assert.equal(value.memoryScope, 'shared-project');
  assert.ok((await (await fetch(value.previewURL)).text()).includes('Codex task and goal progress'));
  assert.ok((await (await originalHost(root)).guide(session)).includes('belong to this Codex chat'));
});

test('Codex Judge does not inherit DSH or Kilo registry overrides', () => {
  assert.ok(loadJudgeConfig({ DSH_JUDGE_CONFIG: '/nonexistent-dsh.json', KILO_JUDGE_CONFIG: '/nonexistent-kilo.json' }).routes.simple);
  assert.throws(() => loadJudgeConfig({ CODEX_WORKBENCH_JUDGE_CONFIG: '/nonexistent-codex.json' }), /missing or unreadable/);
});

test('persisted active turn does not pretend Codex is running after a host restart', async t => {
  const root = await fixture(t);
  await withSession(root, 'interrupted-native-chat', state => { state.progress.activeTurnStartAt = 1; });
  const host = await originalHost(root);
  const snapshot = await host.snapshot('interrupted-native-chat');
  assert.equal(snapshot.executionState, 'idle');
});
