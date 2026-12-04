import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../../plugins/codex-workbench/vendor/semantic/index.mjs';

async function fixture(t, options = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'semantic-lifecycle-')));
  const indexRoot = await mkdtemp(join(tmpdir(), 'semantic-lifecycle-store-'));
  await writeFile(join(root, 'sample.py'), 'def sample():\n    return 1\n');
  const tools = new Map(); let preStep;
  const ctx = {
    tools: { register: tool => { tools.set(tool.name, tool); return () => tools.delete(tool.name); } },
    workingDirectory: { get: () => root },
    on: (event, handler) => { assert.equal(event, 'agent/pre-step'); preStep = handler; return () => {}; },
  };
  const dispose = apply(ctx, { indexRoot, dimensions: 3, autoBuild: true, ...options });
  t.after(async () => { dispose(); await rm(root, { recursive: true, force: true }); await rm(indexRoot, { recursive: true, force: true }); });
  return { root, tools, preStep };
}
const embeddings = init => ({ ok: true, json: async () => ({ data: JSON.parse(init.body).input.map((_, index) => ({ index, embedding: [1, 2, 3] })) }) });

test('automatic build survives request abort and honors autoWatch false', async t => {
  let started, release;
  const startedPromise = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const f = await fixture(t, { autoWatch: false, fetch: async (_url, init) => { started(); await gate; return embeddings(init); } });
  const request = new AbortController();
  await f.preStep({ agent: { session: { header: { cwd: f.root } } }, signal: request.signal }, async () => 'continue');
  await startedPromise;
  request.abort(); release();
  for (let i = 0; i < 100; i++) {
    const status = await f.tools.get('dsh_index_status').execute({ root: f.root }, {});
    if (status.indexed && !status.building) {
      assert.equal(status.watching, false);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Automatic build did not publish after request abort');
});

test('unwatch before first pre-step prevents automatic build and watcher restart', async t => {
  let calls = 0;
  const f = await fixture(t, { autoWatch: true, fetch: async (_url, init) => { calls++; return embeddings(init); } });
  await f.tools.get('dsh_index_workspace').execute({ action: 'unwatch', root: f.root }, {});
  await f.preStep({ agent: { session: { header: { cwd: f.root } } } }, async () => 'continue');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(calls, 0);
  const status = await f.tools.get('dsh_index_status').execute({ root: f.root }, {});
  assert.equal(status.watching, false);
});
