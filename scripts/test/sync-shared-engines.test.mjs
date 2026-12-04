import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { syncSharedEngines } from '../sync-shared-engines.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const vendor = 'plugins/codex-workbench/vendor/';
function fixture(t, adapter = false) {
  const root = mkdtempSync(join(tmpdir(), 'shared-engine-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  const entry = { file: 'engine.mjs', source: 'packages/dsh-engine/engine.mjs', mode: adapter ? 'adapter' : 'mirror' };
  if (adapter) Object.assign(entry, { sourceSha256: hash('original'), portedSha256: hash('ported'), reviewNote: 'Reviewed runtime transport differences.' });
  const config = { version: 1, entries: [entry] };
  const provenance = { files: [{ file: entry.file, source: entry.source, sourceSha256: hash('original'), sha256: hash(adapter ? 'ported' : 'original'), modified: adapter }] };
  put(entry.source, 'original'); put(`${vendor}engine.mjs`, adapter ? 'ported' : 'original');
  const saveConfig = () => put('config/shared-engines.json', JSON.stringify(config));
  const saveProvenance = () => put(`${vendor}PROVENANCE.json`, JSON.stringify(provenance));
  saveConfig(); saveProvenance();
  return { root, put, entry, config, provenance, saveConfig, saveProvenance };
}

test('changed source fails check; write regenerates mirror and provenance', t => {
  const f = fixture(t);
  assert.equal(syncSharedEngines({ root: f.root }).covered, 1);
  f.put(f.entry.source, 'new behavior');
  assert.throws(() => syncSharedEngines({ root: f.root }), /Mirror drift/);
  assert.equal(syncSharedEngines({ root: f.root, mode: 'write' }).mirrorsWritten, 1);
  assert.equal(readFileSync(join(f.root, vendor, f.entry.file), 'utf8'), 'new behavior');
  assert.doesNotThrow(() => syncSharedEngines({ root: f.root }));
});

test('adapter upstream and ported changes require explicit reviewed acceptance', t => {
  const f = fixture(t, true);
  f.put(f.entry.source, 'new upstream');
  assert.throws(() => syncSharedEngines({ root: f.root, mode: 'write' }), /Adapter requires review/);
  assert.equal(readFileSync(join(f.root, vendor, f.entry.file), 'utf8'), 'ported');
  assert.throws(() => syncSharedEngines({ root: f.root, mode: 'write', acceptAdapter: f.entry.file }), /review-note/);
  const accept = () => syncSharedEngines({ root: f.root, mode: 'write', acceptAdapter: f.entry.file, reviewNote: 'Reviewed new upstream behavior and retained Codex transport.' });
  accept();
  assert.doesNotThrow(() => syncSharedEngines({ root: f.root }));
  f.put(`${vendor}${f.entry.file}`, 'new port');
  assert.throws(() => syncSharedEngines({ root: f.root }), /Adapter requires review/);
  accept();
  assert.doesNotThrow(() => syncSharedEngines({ root: f.root }));
});

test('all provenance mappings must be covered exactly', t => {
  const f = fixture(t);
  f.provenance.files.push({ ...f.provenance.files[0], file: 'extra.mjs' }); f.saveProvenance();
  assert.throws(() => syncSharedEngines({ root: f.root }), /Uncovered provenance entry/);
  f.config.entries.push(f.entry); f.saveConfig();
  assert.throws(() => syncSharedEngines({ root: f.root }), /Duplicate manifest/);
});

test('source remapping cannot silently bypass provenance', t => {
  const f = fixture(t);
  f.entry.source = 'packages/dsh-other/engine.mjs'; f.saveConfig();
  assert.throws(() => syncSharedEngines({ root: f.root }), /Unmatched provenance/);
});

for (const path of ['../escape', '/tmp/escape', 'packages/dsh-engine/../escape', 'packages\\dsh-engine\\escape']) {
  test(`rejects escaped source path ${path}`, t => {
    const f = fixture(t); f.entry.source = path; f.provenance.files[0].source = path; f.saveConfig(); f.saveProvenance();
    assert.throws(() => syncSharedEngines({ root: f.root, mode: 'write' }), /Invalid DSH source|Unsafe repository path/);
  });
}

for (const location of ['packages/dsh-engine/engine.mjs', 'packages/dsh-engine', `${vendor}engine.mjs`, `${vendor.slice(0,-1)}`]) {
  test(`rejects symlink at ${location}`, t => {
    const f = fixture(t); const target = join(f.root, location);
    rmSync(target, { recursive: true, force: true }); symlinkSync(f.root, target);
    assert.throws(() => syncSharedEngines({ root: f.root, mode: 'write' }), /Symlink rejected/);
  });
}

test('invalid adapter prevents all mirror writes', t => {
  const f = fixture(t, true);
  f.config.entries.push({ file: 'mirror.mjs', source: 'packages/dsh-engine/mirror.mjs', mode: 'mirror' });
  f.provenance.files.push({ file: 'mirror.mjs', source: 'packages/dsh-engine/mirror.mjs', sourceSha256: hash('old'), sha256: hash('old'), modified: false });
  f.put('packages/dsh-engine/mirror.mjs', 'new'); f.put(`${vendor}mirror.mjs`, 'old');
  f.put(f.entry.source, 'changed adapter'); f.saveConfig(); f.saveProvenance();
  assert.throws(() => syncSharedEngines({ root: f.root, mode: 'write' }), /Adapter requires review/);
  assert.equal(readFileSync(join(f.root, vendor, 'mirror.mjs'), 'utf8'), 'old');
});

test('simultaneous adapter drift can be explicitly accepted as a reviewed batch', t => {
  const f = fixture(t, true);
  const second = { ...f.entry, file: 'second.mjs', source: 'packages/dsh-engine/second.mjs' };
  f.config.entries.push(second);
  f.provenance.files.push({ ...f.provenance.files[0], file: second.file, source: second.source });
  f.put(f.entry.source, 'new upstream'); f.put(second.source, 'new upstream'); f.put(`${vendor}${second.file}`, 'ported');
  f.saveConfig(); f.saveProvenance();
  assert.throws(() => syncSharedEngines({ root: f.root, mode: 'write', acceptAdapter: f.entry.file, reviewNote: 'Reviewed both upstream behavior changes.' }), /Adapter requires review/);
  assert.doesNotThrow(() => syncSharedEngines({ root: f.root, mode: 'write', acceptAdapter: [f.entry.file, second.file], reviewNote: 'Reviewed both upstream behavior changes.' }));
  assert.doesNotThrow(() => syncSharedEngines({ root: f.root }));
});
