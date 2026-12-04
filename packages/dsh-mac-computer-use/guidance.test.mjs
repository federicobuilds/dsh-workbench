import assert from 'node:assert/strict';
import test from 'node:test';
import { apply } from './index.mjs';

test('guidance is scoped to sessions with the native computer use tool', () => {
  let section;
  const scope = {};
  let available = false;
  apply({
    systemPrompt: {
      getSectionOrder: () => 20,
      section: value => { section = value; },
    },
    provide() {},
    tools: { guard() {}, get(name, activeScope) {
      assert.equal(name, 'cua');
      assert.equal(activeScope, scope);
      return available;
    } },
  });
  assert.equal(section.order, 21);
  assert.equal(section.text({ scope }), '');
  available = true;
  assert.match(section.text({ scope }), /screenshot/i);
});

test('computer-use policy requires a patched provider and owned writable worker', async () => {
  const { createComputerUsePolicy } = await import('./policy.mjs');
  const owner = { id: 'owner', session: { header: { origin: 'user' } } };
  const worker = { id: 'worker', session: { header: { origin: 'subagent' } } };
  const agents = { roots: () => [owner], get: id => ({ owner, worker })[id], isOwnedBy: (id, candidate) => id === worker.id && candidate === owner };
  let mode = 'workspace-write';
  const policy = createComputerUsePolicy(agents, { resolve: () => ({ mode }) });
  assert.equal(policy.refuse({ name: 'cua', agent: owner }), undefined);
  assert.match(policy.refuse({ name: 'cua', agent: worker }), /owner chat/);
  const detach = policy.attachProvider();
  assert.equal(policy.refuse({ name: 'cua', agent: worker }), undefined);
  assert.match(policy.refuse({ name: 'plugin_manager', agent: worker }), /owner chat/);
  mode = 'read-only';
  assert.match(policy.refuse({ name: 'cua', agent: worker }), /owner chat/);
  mode = 'workspace-write';
  detach();
  assert.match(policy.refuse({ name: 'cua', agent: worker }), /owner chat/);
  assert.equal(policy.refuse({ name: 'read', agent: worker }), undefined);
});
