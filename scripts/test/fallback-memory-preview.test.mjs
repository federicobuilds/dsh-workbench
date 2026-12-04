import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// Let the child exit naturally: a leaked watcher/interval keeps it alive and
// times out, even though startMemoryPreview correctly rejects the bind itself.
test('fallback preview bind failure leaves no watcher or timer handles', t => {
  const root = mkdtempSync(join(tmpdir(), 'preview-bind-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.kilocode/memory'), { recursive: true });
  writeFileSync(join(root, '.kilocode/memory/INDEX.md'), '# Preview fixture\n');
  const moduleURL = new URL('../../plugins/codex-workbench/vendor/fallback-memory/memory/index.mjs', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import { createRequire, syncBuiltinESMExports } from 'node:module';
    import { EventEmitter } from 'node:events';
    const http = createRequire(import.meta.url)('node:http');
    http.createServer = () => {
      const server = new EventEmitter();
      server.listen = () => {
        queueMicrotask(() => server.emit('error', Object.assign(new Error('synthetic occupied port'), { code: 'EADDRINUSE' })));
        return server;
      };
      return server;
    };
    syncBuiltinESMExports();
    const { startMemoryPreview } = await import(${JSON.stringify(moduleURL)});
    await assert.rejects(startMemoryPreview(${JSON.stringify(root)}, { port: 12345, intervalMs: 30 }), { code: 'EADDRINUSE' });
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
});
