import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../vendor/semantic/index.mjs';

const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};

async function fixture(t, fetch) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'embedding-load-')));
  const indexRoot = await realpath(await mkdtemp(join(tmpdir(), 'embedding-store-')));
  const tools = new Map(), events = new Map();
  const ctx = {
    get: key => key === 'tools' ? { register(tool) { tools.set(tool.name, tool); return () => {}; } } : undefined,
    on(name, handler) { events.set(name, handler); return () => events.delete(name); },
  };
  const close = apply(ctx, { indexRoot, dimensions: 3, fetch, autoBuild: true, autoWatch: false });
  t.after(async () => { close(); await rm(root, { recursive: true, force: true }); await rm(indexRoot, { recursive: true, force: true }); });
  await writeFile(join(root, 'sample.py'), 'def sample():\n    return 1\n');
  return { root, tools, close, step: signal => events.get('agent/pre-step')?.({ agent: { session: { header: { cwd: root } } }, signal }, async () => ({})) };
}

test('automatic indexing survives expiry of its initiating chat request and does not re-embed on the next step', async t => {
  const entered = deferred(), release = deferred();
  let calls = 0;
  const f = await fixture(t, async (_url, init) => {
    calls++; entered.resolve(); await release.promise; init.signal?.throwIfAborted();
    return { ok: true, json: async () => ({ data: JSON.parse(init.body).input.map((_, index) => ({ index, embedding: [1, 0, 0] })) }) };
  });
  const foreground = new AbortController();
  await f.step(foreground.signal); await entered.promise;
  foreground.abort(); release.resolve();
  const result = await f.tools.get('dsh_index_workspace').execute({ action: 'build', root: f.root, watch: false }, {});
  assert.equal(result.status, 'ok', 'a chat timeout must not discard background indexing');
  const before = await readFile(result.indexPath, 'utf8');
  await f.step(new AbortController().signal);
  const unchanged = await f.tools.get('dsh_index_workspace').execute({ action: 'build', root: f.root, watch: false }, {});
  assert.equal(unchanged.embeddedChunks, 0);
  assert.equal(calls, 1, 'the same completed source must not be embedded again');
  assert.equal(await readFile(result.indexPath, 'utf8'), before);
});

for (const action of ['unwatch', 'dispose']) {
  test(`${action} cancels initial background work and later chat steps cannot restart it`, async t => {
    const entered = deferred(), release = deferred();
    let signal, calls = 0;
    const f = await fixture(t, async (_url, init) => {
      calls++; signal = init.signal; entered.resolve(); await release.promise;
      init.signal?.throwIfAborted();
      return { ok: true, json: async () => ({ data: [{ index: 0, embedding: [1, 0, 0] }] }) };
    });
    await f.step(new AbortController().signal); await entered.promise;
    if (action === 'dispose') f.close();
    else await f.tools.get('dsh_index_workspace').execute({ action: 'unwatch', root: f.root }, {});
    assert.equal(signal.aborted, true);
    release.resolve();
    await new Promise(resolve => setTimeout(resolve, 30));
    await f.step(new AbortController().signal);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(calls, 1);
    const status = await f.tools.get('dsh_index_status').execute({ root: f.root }, {});
    assert.equal(status.indexed, false, 'cancellation must not publish an incomplete index');
    if (action === 'unwatch') {
      const explicit = await f.tools.get('dsh_index_workspace').execute({ action: 'build', root: f.root, watch: false }, {});
      assert.equal(explicit.status, 'ok');
      assert.equal(calls, 2, 'explicit indexing remains available after automatic work is paused');
    }
  });
}
