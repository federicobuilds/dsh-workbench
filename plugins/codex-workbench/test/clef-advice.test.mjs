import test from 'node:test';
import assert from 'node:assert/strict';
import { TaskOrganizationService } from '../vendor/task-organization/host.mjs';

function fixture(result) {
  const calls = [];
  const ctx = { caller: { kind: 'owner' }, get(name) {
    if (name === 'sessions') return new Map([['fixture', agent.session]]);
    if (name === 'goals') return { get: () => ({ objective: 'Repair Codex shared memory capture and its local Judge' }) };
    if (name === 'dshJudge') return { decide: async input => { calls.push(input); return result; } };
  } };
  const agent = { session: { id: 'fixture', header: {origin: 'user', agentPreset: 'dsh-coordinator-simple'}, deriveMessages: () => [], snapshotEvents: () => [] } };
  return { service: new TaskOrganizationService(ctx), agent, calls };
}

for (const decision of ['UNSURE', 'unknown', 'existing_7', '']) {
  test(`does not turn ${JSON.stringify(decision)} into a split recommendation`, async () => {
    const { service, agent } = fixture({ decision, judge: 'clef-flash' });
    const result = await service.suggest(agent, 'Is Clef getting the right context?', []);
    assert.equal(result.action, 'unavailable');
  });
}

for (const decision of ['stay', 'new', 'split']) {
  test(`preserves an explicit ${decision} decision`, async () => {
    const { service, agent, calls } = fixture({ decision, judge: 'clef-flash' });
    assert.equal((await service.suggest(agent, 'Is Clef getting the right context?', [])).action, decision);
    assert.equal(calls[0].state.objective, 'Repair Codex shared memory capture and its local Judge');
  });
}
