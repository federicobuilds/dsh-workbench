import { tmpdir as portableTmpdir } from 'node:os';
import { realpathSync as resolveTestTmpdir } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, realpath, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { registerHooks, mergeHooks } from '../src/install-hooks.mjs';
import { discoverHooks } from '../src/hook-discovery.mjs';

const template = JSON.parse(await readFile(new URL('../hooks/template.json', import.meta.url), 'utf8'));
test('Codex discovers eleven lifecycle hooks including child activity without granting trust', async t => {
  const home = await realpath(await mkdtemp(resolveTestTmpdir(portableTmpdir()) + '/workbench-hook-registration-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const unrelated = { type: 'command', command: 'echo existing-user-hook' };
  await writeFile(join(home, 'hooks.json'), JSON.stringify({ description: 'Existing user configuration', hooks: { Stop: [{ matcher: '*', hooks: [unrelated] }] } }));
  const installed = join(home, 'plugins/cache/local/codex-workbench/0.1.1');
  const first = await registerHooks(home, installed, template);
  assert.ok(first.backup); assert.equal(JSON.parse(await readFile(first.backup, 'utf8')).description, 'Existing user configuration');
  const again = await registerHooks(home, installed, template); assert.equal(again.changed, false);
  const rows = await discoverHooks(home, home), hooks = rows.flatMap(row => row.hooks);
  const workbench = hooks.filter(h => h.command?.includes('codex-workbench'));
  assert.equal(workbench.length, 11); assert.ok(workbench.every(h => h.trustStatus === 'untrusted'));
  const registry = JSON.parse(await readFile(new URL('../vendor/judge/judges.json', import.meta.url), 'utf8'));
  const stopBudget = template.hooks.Stop[0].hooks[0].timeout;
  assert.ok(stopBudget > registry.judges['clef-flash'].processTimeoutMs / 1000, 'Stop must leave time after bounded Judge process cleanup');
  assert.ok(stopBudget < 120, 'Stop must fit inside the forwarding RPC deadline');
  assert.equal(rows.flatMap(row => row.errors).length, 0);
  assert.ok(hooks.some(h => h.command === unrelated.command));
});

test('upgrades replace only prior Workbench registrations and quote paths safely', () => {
  const old = mergeHooks({}, template, '/tmp/plugins/codex-workbench/0.1.0');
  const next = mergeHooks(old, template, "/tmp/a '$x`/codex-workbench/0.1.1");
  assert.equal(Object.values(next.hooks).flatMap(groups => groups.flatMap(g => g.hooks)).length, 11);
  assert.ok(next.hooks.Stop[0].hooks[0].command.includes("'\\''"));
  assert.ok(!JSON.stringify(next).includes('0.1.0'));
});

test('registration refuses symlinked user configuration', async t => {
  const home = await realpath(await mkdtemp(resolveTestTmpdir(portableTmpdir()) + '/workbench-hook-symlink-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, 'other.json'), '{}'); await symlink(join(home, 'other.json'), join(home, 'hooks.json'));
  await assert.rejects(() => registerHooks(home, '/tmp/plugins/codex-workbench/0.1.1', template), /symlinked/);
  assert.equal(await readFile(join(home, 'other.json'), 'utf8'), '{}');
});
