import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, realpath, copyFile, mkdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createEmbeddingRuntime, EmbeddingScheduler, VectorCache } from '../src/embedding-runtime.mjs';
import { apply } from '../vendor/semantic/index.mjs';

const response = texts => ({ ok: true, json: async () => ({ data: texts.map((_, index) => ({ index, embedding: [1, 0, 0] })) }) });
async function dir(t, prefix) {
  const p = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(p, { recursive: true, force: true })); return p;
}
const options = { baseURL: 'http://127.0.0.1:11434/v1', model: 'fixture', dimensions: 3 };

test('content-addressed vectors survive a new runtime and separate model/endpoint identity', async t => {
  const cacheDir = await dir(t, 'vector-cache-'), batches = [];
  const fetchImpl = async (_url, init) => { const texts = JSON.parse(init.body).input; batches.push(texts); return response(texts); };
  let runtime = createEmbeddingRuntime({ ...options, cacheDir, fetchImpl });
  await runtime.embed(['alpha', 'alpha']); runtime.close();
  runtime = createEmbeddingRuntime({ ...options, cacheDir, fetchImpl });
  await runtime.embed(['alpha', 'beta']); runtime.close();
  assert.deepEqual(batches, [['alpha'], ['beta']]);
  for (const change of [{ model: 'different' }, { baseURL: 'http://localhost:11434/v1' }]) {
    const r = createEmbeddingRuntime({ ...options, ...change, cacheDir, fetchImpl });
    await r.embed(['alpha']); r.close();
  }
  assert.equal(batches.length, 4);
  const raw = await readFile(join(cacheDir, 'vectors.sqlite'));
  assert.equal(raw.includes(Buffer.from('alpha')), false, 'cache does not store source text');
});

test('a separate process reuses committed vectors without contacting its embedding transport', async t => {
  const cacheDir = await dir(t, 'vector-process-');
  const r = createEmbeddingRuntime({ ...options, cacheDir, fetchImpl: async (_u, init) => response(JSON.parse(init.body).input) });
  await r.embed(['persisted']); r.close();
  const module = new URL('../src/embedding-runtime.mjs', import.meta.url).href;
  const program = `import {createEmbeddingRuntime} from ${JSON.stringify(module)};
    const r=createEmbeddingRuntime({...${JSON.stringify(options)},cacheDir:process.argv[1],fetchImpl:async()=>{throw new Error('unexpected inference')}});
    const v=await r.embed(['persisted']);r.close();if(v[0][0]!==1)process.exit(2);`;
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', program, cacheDir], { timeout: 5000 });
});

test('corrupt vectors are recomputed and bounded cache evicts without breaking results', async t => {
  const cacheDir = await dir(t, 'vector-corruption-'); let calls = 0;
  const fetchImpl = async (_url, init) => { calls++; return response(JSON.parse(init.body).input); };
  let r = createEmbeddingRuntime({ ...options, cacheDir, fetchImpl });
  await r.embed(['first']); r.close();
  const db = new DatabaseSync(join(cacheDir, 'vectors.sqlite'));
  db.prepare('UPDATE vectors SET vector=?').run(Buffer.alloc(12)); db.close();
  r = createEmbeddingRuntime({ ...options, cacheDir, fetchImpl, maxCacheBytes: 1024 });
  assert.deepEqual(await r.embed(['first']), [[1, 0, 0]]);
  await r.embed(Array.from({ length: 40 }, (_, i) => 'new-' + i)); r.close();
  assert.equal(calls, 3);
  const check = new DatabaseSync(join(cacheDir, 'vectors.sqlite'));
  assert.ok(check.prepare('SELECT bytes FROM cache_size').get().bytes <= 1024); check.close();
});

test('scheduler serializes roots and prioritizes interactive search ahead of queued background work', async () => {
  const s = new EmbeddingScheduler({ dutyCycle: 1 });
  let release, started, active = 0, max = 0; const order = [];
  const gate = new Promise(r => { release = r; }); const entry = new Promise(r => { started = r; });
  const work = name => async () => { active++; max = Math.max(max, active); order.push(name); if (name === 'first') { started(); await gate; } active--; };
  const first = s.schedule(work('first'), { background: true }); await entry;
  const background = s.schedule(work('second'), { background: true });
  const query = s.schedule(work('search')); release(); await Promise.all([first, background, query]);
  assert.deepEqual(order, ['first', 'search', 'second']); assert.equal(max, 1);
});

test('battery pacing is stronger, queued cancellation does not execute, and idle scheduling stops', async () => {
  const waits = [];
  for (const battery of [false, true]) {
    let now = 0; const s = new EmbeddingScheduler({ power: async () => battery, now: () => now });
    await s.schedule(async () => { now += 100; }, { background: true });
    waits.push(s.backgroundReadyAt - now);
    let ran = false; const c = new AbortController();
    const queued = s.schedule(async () => { ran = true; }, { background: true, signal: c.signal });
    c.abort(); await assert.rejects(queued);
    await new Promise(r => setImmediate(r));
    assert.equal(ran, false); assert.equal(s.running, false); assert.equal(s.queue.length, 0);
  }
  assert.ok(waits[1] > waits[0] * 4);
});

async function indexFixture(t, root, indexRoot, fetch, settings = {}) {
  const tools = new Map();
  const close = apply({ get: key => key === 'tools' ? { register(tool) { tools.set(tool.name, tool); return () => {}; } } : undefined },
    { indexRoot, vectorCacheDir: join(indexRoot, 'vectors'), fetch, dimensions: 3, autoBuild: false, autoWatch: false, ...settings });
  t.after(close);
  return { close, build: signal => tools.get('dsh_index_workspace').execute({ root, action: 'build', watch: Boolean(settings.autoWatch) }, { signal }),
    status: () => tools.get('dsh_index_status').execute({ root }, {}),
    search: query => tools.get('dsh_search_workspace').execute({ root, query, topK: 20 }, {}) };
}

test('interrupted indexing keeps completed batches; duplicate files keep distinct references without inference', async t => {
  const root = await dir(t, 'index-resume-'), indexRoot = await dir(t, 'index-resume-store-');
  for (let i = 0; i < 30; i++) await writeFile(join(root, `file-${String(i).padStart(2, '0')}.py`), `def item_${i}():\n    return ${i}\n`);
  const controller = new AbortController(); let batches = 0;
  const initial = await indexFixture(t, root, indexRoot, async (_url, init) => {
    batches++;
    if (batches === 2) { controller.abort(); init.signal.throwIfAborted(); }
    return response(JSON.parse(init.body).input);
  });
  await assert.rejects(initial.build(controller.signal));
  assert.equal((await initial.status()).indexed, false); initial.close();
  const resumedInputs = [];
  const resumed = await indexFixture(t, root, indexRoot, async (_url, init) => { const texts = JSON.parse(init.body).input; resumedInputs.push(...texts); return response(texts); });
  const built = await resumed.build(); assert.equal(built.files, 30); assert.equal(resumedInputs.length, 6);
  await copyFile(join(root, 'file-00.py'), join(root, 'aaa-copy.py'));
  const duplicate = await resumed.build(); assert.equal(duplicate.files, 31); assert.equal(resumedInputs.length, 6);
  const result = await resumed.search('item_0');
  assert.ok(result.results.some(r => r.path === 'aaa-copy.py'));
  assert.ok(result.results.some(r => r.path === 'file-00.py'));
});

test('status reuses validated metadata; content-preserving touches, changes and corruption stay honest', async t => {
  const root = await dir(t, 'cheap-status-'), indexRoot = await dir(t, 'cheap-status-store-');
  const source = join(root, 'a.py'); await writeFile(source, 'def a():\n    return 1\n');
  const f = await indexFixture(t, root, indexRoot, async (_url, init) => response(JSON.parse(init.body).input));
  const built = await f.build();
  const [a, b, c] = await Promise.all([f.status(), f.status(), f.status()]);
  assert.equal(c.efficiency.statusValidations, 1); assert.equal(c.efficiency.driftScans, 1);
  assert.equal(a.stale, false); assert.equal(b.stale, false);
  assert.ok(c.efficiency.metadataReuses >= 1);
  await writeFile(source, 'def a():\n    return 2\n');
  assert.equal((await f.status()).stale, true);
  assert.equal((await f.search('a')).stale, true);
  await f.build(); assert.equal((await f.status()).stale, false);
  await writeFile(built.indexPath, '{broken}\n');
  assert.equal((await f.status()).reason, 'corrupt-index');
});

test('hidden memory and runtime writes do not schedule visible workspace rebuilds', async t => {
  const root = await dir(t, 'index-hidden-'), indexRoot = await dir(t, 'index-hidden-store-');
  await writeFile(join(root, 'a.py'), 'def a():\n    return 1\n');
  const f = await indexFixture(t, root, indexRoot, async (_url, init) => response(JSON.parse(init.body).input), { autoBuild: true, autoWatch: true });
  await f.build(); const before = await f.status();
  await mkdir(join(root, '.kilocode/memory'), { recursive: true });
  await writeFile(join(root, '.kilocode/memory/topic.md'), '# A new durable decision\n');
  await new Promise(r => setTimeout(r, 1800));
  const after = await f.status(); assert.equal(after.efficiency.builds, before.efficiency.builds);
  assert.equal(after.stale, false); assert.equal(after.watching, true);
});
