import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMemoryAudit } from '../src/memory-audit.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'memory-audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, statePath: join(dir, 'state.json'), workerScript: join(dir, 'worker.mjs') };
}
const healthy = `console.log(JSON.stringify({complete:true,revision:'a'.repeat(64),counts:{docs:2},pendingReviews:3,missingCount:0,rawTranscript:'PRIVATE_TEXT_MUST_NOT_PERSIST'}));`;

test('a timed out workspace is killed, checkpointed and cannot starve healthy peers', async t => {
  const f = await fixture(t), marker = join(f.dir, 'orphan-marker');
  await writeFile(f.workerScript, `import {spawn} from 'node:child_process'; import {basename} from 'node:path'; import {readFileSync} from 'node:fs';
    if(basename(process.argv[3])==='hang') {
      spawn(process.execPath,['-e',${JSON.stringify(`process.on('SIGTERM',()=>{});setTimeout(()=>require('fs').writeFileSync(${JSON.stringify(marker)},'orphan survived'),1000);`)}],{stdio:'ignore'});
      process.on('SIGTERM',()=>{});setInterval(()=>{},1000);
    } else { const prior=JSON.parse(readFileSync(${JSON.stringify(f.statePath)},'utf8'));if(prior.projects[0].status!=='timeout')process.exit(7);${healthy} }
  `);
  const started = Date.now();
  const result = await runMemoryAudit({ ...f, projects: [join(f.dir, 'hang'), join(f.dir, 'healthy')], projectTimeoutMs: 250 });
  assert.ok(Date.now() - started < 3000, 'the timeout must bound real native work');
  assert.deepEqual(result.projects.map(row => row.status), ['timeout', 'complete']);
  await new Promise(resolve => setTimeout(resolve, 1050));
  await assert.rejects(stat(marker), { code: 'ENOENT' }, 'the owned worker process group must not leave orphan work');
  assert.equal((await stat(f.statePath)).mode & 0o777, 0o600);
  const saved = await readFile(f.statePath, 'utf8');
  assert.doesNotMatch(saved, /PRIVATE_TEXT|rawTranscript/);
  assert.ok(Buffer.byteLength(saved) < 4096);
});

test('resume keeps explicit prior observation times, retry-failed retries only failed slots, and fresh audit rechecks', async t => {
  const f = await fixture(t), calls = join(f.dir, 'calls');
  await writeFile(f.workerScript, `import {appendFileSync} from 'node:fs';appendFileSync(${JSON.stringify(calls)},process.argv[3]+'\\n');${healthy}`);
  const projects = [join(f.dir, 'one'), join(f.dir, 'two')];
  const first = await runMemoryAudit({ ...f, projects, projectTimeoutMs: 1000 });
  const second = await runMemoryAudit({ ...f, projects, projectTimeoutMs: 1000, resume: true });
  assert.equal(second.auditId, first.auditId);
  assert.deepEqual(second.projects.map(p => p.checkedAt), first.projects.map(p => p.checkedAt));
  assert.match(second.scope, /not fresh revalidation/);
  assert.equal((await readFile(calls, 'utf8')).trim().split('\n').length, 2);
  const modified = JSON.parse(await readFile(f.statePath, 'utf8'));
  modified.projects[1] = { root: projects[1], status: 'timeout', checkedAt: '2026-01-01T00:00:00Z' };
  await writeFile(f.statePath, JSON.stringify(modified));
  const third = await runMemoryAudit({ ...f, projects, resume: true, retryFailed: true, projectTimeoutMs: 1000 });
  assert.equal(third.projects[0].checkedAt, first.projects[0].checkedAt);
  assert.equal(third.projects[1].status, 'complete');
  assert.equal((await readFile(calls, 'utf8')).trim().split('\n').length, 3);
  const fresh = await runMemoryAudit({ ...f, projects, projectTimeoutMs: 1000 });
  assert.notEqual(fresh.auditId, first.auditId);
  assert.equal((await readFile(calls, 'utf8')).trim().split('\n').length, 5);
  await assert.rejects(runMemoryAudit({ ...f, projects: projects.slice(0, 1), resume: true }), /same explicit workspace list/);
  assert.equal((await readFile(f.statePath, 'utf8')).endsWith('\n'), true);
  const unexpected = JSON.parse(await readFile(f.statePath, 'utf8')); unexpected.rawTranscript = 'not audit metadata';
  await writeFile(f.statePath, JSON.stringify(unexpected));
  await assert.rejects(runMemoryAudit({ ...f, projects, resume: true }), /Invalid audit checkpoint metadata/);
});

test('real engine distinguishes inaccessible roots and incomplete publications without writing memory', async t => {
  const f = await fixture(t), root = join(f.dir, 'project');
  await mkdir(join(root, '.kilocode/memory'), { recursive: true });
  await writeFile(join(root, '.kilocode/memory/INDEX.md'), '# Audit fixture\n');
  await writeFile(join(root, '.kilocode/memory/changelog.md'), '# Changes\n');
  const result = await runMemoryAudit({ projects: [join(f.dir, 'absent'), root], statePath: f.statePath, projectTimeoutMs: 10000 });
  assert.deepEqual(result.projects.map(row => row.status), ['error', 'incomplete']);
  assert.equal(result.projects[1].counts.docs, 2);
  assert.ok(result.projects[1].missingCount > 0);
  await assert.rejects(stat(join(root, '.kilocode/memory/memory.html')), { code: 'ENOENT' });
  assert.equal(await readFile(join(root, '.kilocode/memory/INDEX.md'), 'utf8'), '# Audit fixture\n');
});

test('worker output is bounded and checkpoints reject symlink replacement', async t => {
  const f = await fixture(t);
  await writeFile(f.workerScript, `console.log('x'.repeat(100000));setInterval(()=>{},1000);`);
  const result = await runMemoryAudit({ ...f, projects: [f.dir], projectTimeoutMs: 1000 });
  assert.equal(result.projects[0].status, 'error');
  assert.equal(result.projects[0].reason, 'output-limit');
  await rm(f.statePath);
  const target = join(f.dir, 'target'); await writeFile(target, 'unchanged'); await symlink(target, f.statePath);
  await assert.rejects(runMemoryAudit({ ...f, projects: [f.dir] }), /regular file/);
  assert.equal(await readFile(target, 'utf8'), 'unchanged');
});
