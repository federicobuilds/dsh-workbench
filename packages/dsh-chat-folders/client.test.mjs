import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

function load(open) {
  class JournalStream { async open(request) { return open.call(this, request); } dispose() { this.disposed = true; } }
  class SessionEventStream extends JournalStream {}
  const timers = new Map();
  const cleanups = [];
  const slots = [];
  let definition;
  const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8');
  const context = { window: { __ModuleLoader__: { load: value => { definition = value; } } },
    document: { createElement: () => ({ remove() {} }), head: { appendChild() {} } },
    setTimeout: fn => { const id = Symbol(); timers.set(id, fn); return id; },
    clearTimeout: id => timers.delete(id),
  };
  vm.runInNewContext(source, context);
  assert.equal(definition.id, '@dsh-workbench/dsh-chat-folders');
  const plugin = definition.factory(name => name === 'react' ? {} : { SessionEventStream });
  plugin.apply({ effect: callback => cleanups.push(callback()),
    slots: { inject: (_name, callback) => callback(), register: item => slots.push(item) } });
  return { SessionEventStream, timers, slots, dispose: () => cleanups.reverse().forEach(fn => fn?.()) };
}

test('registers folders and history, restores inherited stream on unload', async () => {
  let received;
  const app = load(request => { received = request; });
  assert.ok(app.slots.some(slot => slot.id === 'chat-folders-read-history'));
  assert.ok(app.slots.some(slot => slot.id === 'workbench-chat-folders'));
  const stream = new app.SessionEventStream();
  await stream.open({ sessionId: 'fixture' });
  assert.deepEqual(received, { sessionId: 'fixture' });
  assert.equal(app.timers.size, 0);
  app.dispose();
  assert.equal(Object.hasOwn(app.SessionEventStream.prototype, 'open'), false);
});

test('an unresponsive first history page rejects and cancels its transport', async () => {
  const app = load(() => new Promise(() => {}));
  const stream = new app.SessionEventStream();
  const pending = stream.open({ sessionId: 'fixture' });
  for (const expire of [...app.timers.values()]) expire();
  await assert.rejects(pending, error => error.isDSHRemoteError && error.code === 'gateway/internal' && /too long/.test(error.message));
  assert.equal(stream.disposed, true);
  assert.equal(app.timers.size, 0);
  app.dispose();
});
