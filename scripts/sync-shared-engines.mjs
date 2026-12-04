import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const vendor = 'plugins/codex-workbench/vendor';
const manifestPath = 'config/shared-engines.json';
const provenancePath = `${vendor}/PROVENANCE.json`;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const hashPattern = /^[a-f0-9]{64}$/;

// Reject symlinks even when they currently resolve inside the repository. This
// command writes code, so a later retarget must not change what it can overwrite.
function safePath(root, relative, missing = false) {
  if (typeof relative !== 'string' || !relative || relative.includes('\\') || relative.split('/').some(p => !p || p === '.' || p === '..') || relative.startsWith('/')) {
    throw new Error(`Unsafe repository path: ${relative}`);
  }
  let current = root;
  for (const part of relative.split('/')) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) throw new Error(`Symlink rejected: ${relative}`);
    } catch (error) {
      if (missing && error.code === 'ENOENT') continue;
      throw error;
    }
  }
  return current;
}

export function syncSharedEngines({ root, mode = 'check', acceptAdapter, reviewNote } = {}) {
  root = resolve(root ?? fileURLToPath(new URL('..', import.meta.url)));
  if (!['check', 'write'].includes(mode)) throw new Error('Expected check or write mode');
  const requestedAdapters = new Set(Array.isArray(acceptAdapter) ? acceptAdapter : acceptAdapter ? [acceptAdapter] : []);
  if (requestedAdapters.size && (mode !== 'write' || typeof reviewNote !== 'string' || reviewNote.trim().length < 12)) {
    throw new Error('Adapter acceptance requires --write and --review-note describing the reviewed differences (at least 12 characters)');
  }
  const configFile = safePath(root, manifestPath);
  const provenanceFile = safePath(root, provenancePath);
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  const provenance = JSON.parse(readFileSync(provenanceFile, 'utf8'));
  if (config.version !== 1 || !Array.isArray(config.entries) || !Array.isArray(provenance.files)) throw new Error('Invalid shared-engine manifest or provenance');
  const records = new Map();
  for (const record of provenance.files) {
    if (records.has(record.file)) throw new Error(`Duplicate provenance entry: ${record.file}`);
    records.set(record.file, record);
  }
  const covered = new Set();
  const errors = [];
  const writes = [];
  let accepted = false;
  for (const entry of config.entries) {
    const record = records.get(entry.file);
    if (covered.has(entry.file)) throw new Error(`Duplicate manifest entry: ${entry.file}`);
    covered.add(entry.file);
    if (!record || record.source !== entry.source) throw new Error(`Unmatched provenance mapping: ${entry.file}`);
    const destination = safePath(root, `${vendor}/${entry.file}`, entry.mode === 'mirror' && mode === 'write');
    if (entry.mode === 'external') {
      if (!entry.source.startsWith('npm:') || !entry.reason?.trim()) throw new Error(`Invalid external dependency exclusion: ${entry.file}`);
      if (sha256(readFileSync(destination)) !== record.sha256) errors.push(`External dependency hash changed: ${entry.file}`);
      continue;
    }
    if (!/^packages\/dsh-[^/]+\/.+/.test(entry.source)) throw new Error(`Invalid DSH source: ${entry.source}`);
    const source = safePath(root, entry.source);
    const bytes = readFileSync(source);
    const sourceHash = sha256(bytes);
    let destinationHash;
    try { destinationHash = sha256(readFileSync(destination)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (entry.mode === 'mirror') {
      if (destinationHash !== sourceHash || record.sourceSha256 !== sourceHash || record.sha256 !== sourceHash || record.modified !== false) {
        if (mode === 'check') errors.push(`Mirror drift: ${entry.file}`);
        else {
          writes.push([destination, bytes]);
          Object.assign(record, { sourceSha256: sourceHash, sha256: sourceHash, modified: false });
        }
      }
    } else if (entry.mode === 'adapter') {
      if (!hashPattern.test(entry.sourceSha256) || !hashPattern.test(entry.portedSha256) || !entry.reviewNote?.trim()) throw new Error(`Missing reviewed adapter baseline: ${entry.file}`);
      if (requestedAdapters.has(entry.file)) {
        Object.assign(entry, { sourceSha256: sourceHash, portedSha256: destinationHash, reviewNote: reviewNote.trim() });
        Object.assign(record, { sourceSha256: sourceHash, sha256: destinationHash, modified: true });
        accepted = true;
      } else if (entry.sourceSha256 !== sourceHash || entry.portedSha256 !== destinationHash || record.sourceSha256 !== sourceHash || record.sha256 !== destinationHash || record.modified !== true) {
        errors.push(`Adapter requires review: ${entry.file} (compare upstream and ported code; use --write --accept-adapter ${entry.file} --review-note <reason>)`);
      }
    } else throw new Error(`Unknown sync mode: ${entry.mode}`);
  }
  for (const file of records.keys()) if (!covered.has(file)) errors.push(`Uncovered provenance entry: ${file}`);
  for (const file of requestedAdapters) {
    if (!config.entries.some(entry => entry.file === file && entry.mode === 'adapter')) errors.push(`Unknown adapter: ${file}`);
  }
  // Validate the entire plan before any writes. An adapter drift must never be
  // hidden by refreshing unrelated mirrors or their provenance first.
  if (errors.length) throw new Error(errors.join('\n'));
  if (mode === 'write') {
    for (const [destination, bytes] of writes) {
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, bytes);
    }
    if (writes.length || accepted) writeFileSync(provenanceFile, `${JSON.stringify(provenance, null, 2)}\n`);
    if (accepted) writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`);
  }
  return { covered: covered.size, mirrorsWritten: writes.length, adapterAccepted: accepted };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    const options = {};
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--check' || arg === '--write') {
        if (options.mode) throw new Error('Choose exactly one of --check or --write');
        options.mode = arg.slice(2);
      } else if (arg === '--accept-adapter' || arg === '--review-note') {
        if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`Missing value for ${arg}`);
        if (arg === '--accept-adapter') (options.acceptAdapter ??= []).push(args[++i]);
        else options.reviewNote = args[++i];
      } else throw new Error(`Unknown argument: ${arg}`);
    }
    console.log(`Shared engines: ${JSON.stringify(syncSharedEngines(options))}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
