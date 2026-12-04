import { createHash } from 'node:crypto';
import { mkdir, lstat, chmod, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { embedTexts, isValidVector, computeModelFingerprint, CHUNKER_VERSION } from '../vendor/semantic/embedding.mjs';

const run = promisify(execFile);
let powerSample;
async function batteryPower() {
  if (process.platform !== 'darwin') return false;
  if (!powerSample || Date.now() - powerSample.at > 60000) {
    powerSample = { at: Date.now(), value: run('/usr/bin/pmset', ['-g', 'batt'], { timeout: 1000, maxBuffer: 8192 })
      .then(r => /Battery Power/.test(r.stdout), () => true) };
  }
  return powerSample.value;
}

// No idle timer or polling loop. A cooldown delays background work only; an
// interactive request can run as soon as the current bounded batch finishes.
export class EmbeddingScheduler {
  constructor({ power = batteryPower, dutyCycle, now = Date.now } = {}) {
    this.power = power; this.dutyCycle = dutyCycle; this.now = now;
    this.queue = []; this.running = false; this.backgroundReadyAt = 0;
    this.stats = { requests: 0, background: 0, interactive: 0, canceled: 0, inferenceMs: 0 };
  }
  schedule(work, { background = false, signal } = {}) {
    signal?.throwIfAborted();
    return new Promise((resolveResult, reject) => {
      const item = { work, background, signal, resolve: resolveResult, reject };
      item.abort = () => {
        const i = this.queue.indexOf(item);
        if (i < 0) return;
        this.queue.splice(i, 1); signal.removeEventListener('abort', item.abort);
        this.stats.canceled++; reject(signal.reason); this.wake?.();
      };
      signal?.addEventListener('abort', item.abort, { once: true });
      this.queue.push(item); this.wake?.(); void this.drain();
    });
  }
  async drain() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length) {
        const foreground = this.queue.findIndex(x => !x.background);
        if (foreground < 0 && this.backgroundReadyAt > this.now()) {
          await new Promise(resolveWait => {
            const timer = setTimeout(done, this.backgroundReadyAt - this.now());
            const self = this;
            function done() { clearTimeout(timer); self.wake = null; resolveWait(); }
            this.wake = done;
          });
          continue;
        }
        const item = this.queue.splice(foreground < 0 ? 0 : foreground, 1)[0];
        item.signal?.removeEventListener('abort', item.abort);
        try {
          item.signal?.throwIfAborted();
          const duty = item.background ? this.dutyCycle ?? (await this.power() ? 0.15 : 0.5) : 1;
          const started = this.now();
          this.stats.requests++; this.stats[item.background ? 'background' : 'interactive']++;
          try { item.resolve(await item.work()); }
          finally {
            const elapsed = Math.max(1, this.now() - started);
            this.stats.inferenceMs += elapsed;
            if (item.background) this.backgroundReadyAt = this.now() + Math.min(30000, elapsed * (1 / Math.max(0.02, Math.min(1, duty)) - 1));
          }
        } catch (error) { item.reject(error); }
      }
    } finally { this.running = false; }
  }
}

const schedulers = new Map(), transportIds = new WeakMap();
let nextTransport = 0;
function schedulerFor(endpoint, transport) {
  if (transport !== globalThis.fetch && !transportIds.has(transport)) transportIds.set(transport, ++nextTransport);
  const key = `${endpoint}|${transportIds.get(transport) ?? 'native'}`;
  if (!schedulers.has(key)) schedulers.set(key, new EmbeddingScheduler(transport === globalThis.fetch ? {} : { dutyCycle: 1 }));
  return schedulers.get(key);
}

// Only content hashes and float32 vectors are persisted, never source text,
// prompts or paths. WAL commits each successful batch before index publication.
export class VectorCache {
  constructor(dir, { maxBytes = 128 * 1024 * 1024 } = {}) {
    this.dir = dir; this.maxBytes = Math.max(1024, maxBytes); this.db = null;
  }
  async open() {
    if (this.db) return;
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    if ((await lstat(this.dir)).isSymbolicLink() || await realpath(this.dir) !== resolve(this.dir)) throw new Error('Unsafe vector cache directory');
    const path = join(this.dir, 'vectors.sqlite');
    try { if ((await lstat(path)).isSymbolicLink()) throw new Error('Unsafe vector cache file'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const { DatabaseSync } = await import('node:sqlite');
    this.db = new DatabaseSync(path);
    await chmod(path, 0o600);
    this.db.exec(`PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      PRAGMA journal_size_limit=1048576; PRAGMA wal_autocheckpoint=256;
      CREATE TABLE IF NOT EXISTS vectors (key TEXT PRIMARY KEY, vector BLOB NOT NULL, used INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS vectors_used ON vectors(used);
      CREATE TABLE IF NOT EXISTS cache_size (id INTEGER PRIMARY KEY CHECK(id=1), bytes INTEGER NOT NULL);
      INSERT OR IGNORE INTO cache_size SELECT 1, coalesce(sum(length(vector)+96),0) FROM vectors;
      CREATE TRIGGER IF NOT EXISTS vector_added AFTER INSERT ON vectors BEGIN UPDATE cache_size SET bytes=bytes+length(new.vector)+96 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS vector_removed AFTER DELETE ON vectors BEGIN UPDATE cache_size SET bytes=bytes-length(old.vector)-96 WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS vector_changed AFTER UPDATE ON vectors BEGIN UPDATE cache_size SET bytes=bytes+length(new.vector)-length(old.vector) WHERE id=1; END;`);
    this.getRow = this.db.prepare('SELECT vector FROM vectors WHERE key=?');
    this.putRow = this.db.prepare('INSERT INTO vectors VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET vector=excluded.vector, used=excluded.used');
    this.deleteRow = this.db.prepare('DELETE FROM vectors WHERE key=?');
  }
  get(key, dimensions) {
    const row = this.getRow.get(key);
    if (!row) return null;
    const b = row.vector;
    if (b.byteLength !== dimensions * 4) { this.deleteRow.run(key); return null; }
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const v = Array.from({ length: dimensions }, (_, i) => view.getFloat32(i * 4, true));
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    if (!isValidVector(v, dimensions) || Math.abs(norm - 1) > 0.0001) { this.deleteRow.run(key); return null; }
    return v;
  }
  put(rows) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const now = Date.now();
      for (const [key, v] of rows) {
        const b = Buffer.allocUnsafe(v.length * 4);
        v.forEach((x, i) => b.writeFloatLE(x, i * 4)); this.putRow.run(key, b, now);
      }
      const row = this.db.prepare('SELECT bytes FROM cache_size WHERE id=1').get();
      if (row.bytes > this.maxBytes) {
        const excess = Math.ceil(row.bytes - this.maxBytes * 0.8);
        this.db.prepare(`DELETE FROM vectors WHERE key IN (
          SELECT key FROM (SELECT key, length(vector)+96 AS size,
            sum(length(vector)+96) OVER (ORDER BY used,key) AS running FROM vectors)
          WHERE running-size < ?)` ).run(excess);
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  close() { this.db?.close(); this.db = null; }
}

export function createEmbeddingRuntime({ cacheDir, maxCacheBytes, scheduler, ...options }) {
  const transport = options.fetchImpl ?? globalThis.fetch;
  const queue = scheduler ?? schedulerFor(options.baseURL, transport);
  const cache = cacheDir ? new VectorCache(cacheDir, { maxBytes: maxCacheBytes }) : null;
  let ready, disabled = false, closed = false;
  const stats = { hits: 0, misses: 0, deduplicated: 0, requests: 0, cacheError: null };
  const namespace = JSON.stringify([options.baseURL, computeModelFingerprint(options), CHUNKER_VERSION]);
  const keyFor = text => createHash('sha256').update(namespace).update('\0').update(text).digest('hex');
  async function openCache() {
    if (!cache || disabled) return null;
    try { ready ??= cache.open(); await ready; if (closed) { cache.close(); return null; } return cache; }
    catch (e) { stats.cacheError = e.code ?? e.message; disabled = true; cache.close(); return null; }
  }
  return {
    stats,
    scheduler: queue,
    async embed(texts, { background = false, signal } = {}) {
      if (closed) throw new Error('Embedding runtime is closed');
      signal?.throwIfAborted();
      const persistent = await openCache();
      signal?.throwIfAborted();
      if (persistent) {
        const quick = texts.map(text => { try { return persistent.get(keyFor(text), options.dimensions); } catch { return null; } });
        if (quick.every(Boolean)) { stats.hits += quick.length; return quick; }
      }
      return queue.schedule(async () => {
        if (closed) throw new Error('Embedding runtime is closed');
        signal?.throwIfAborted();
        const store = await openCache(), found = new Map(), missing = new Map();
        for (const text of texts) {
          const key = keyFor(text);
          if (found.has(key) || missing.has(key)) { stats.deduplicated++; continue; }
          let v;
          try { v = store?.get(key, options.dimensions); } catch (e) { stats.cacheError = e.code ?? e.message; }
          if (v) { found.set(key, v); stats.hits++; }
          else { missing.set(key, text); stats.misses++; }
        }
        if (missing.size) {
          stats.requests++;
          const boundedSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000);
          const vectors = await embedTexts([...missing.values()], { ...options, fetchImpl: transport, signal: boundedSignal });
          const rows = [...missing.keys()].map((key, i) => [key, vectors[i]]);
          // Save complete response batches even if the caller is canceled just
          // after delivery. This cache never certifies a partial workspace index.
          try { store?.put(rows); } catch (e) { stats.cacheError = e.code ?? e.message; }
          for (const [key, v] of rows) found.set(key, v);
        }
        return texts.map(text => found.get(keyFor(text)));
      }, { background, signal });
    },
    close() { closed = true; cache?.close(); ready?.then(() => cache?.close(), () => {}); },
  };
}
