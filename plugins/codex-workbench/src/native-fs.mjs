import { constants } from 'node:fs';
import { lstat, readdir, realpath, open } from 'node:fs/promises';
import { resolve, relative, isAbsolute, sep } from 'node:path';
import { contained } from './state.mjs';

// DSH filesystem-provider contract backed by actual filesystem metadata and bytes.
// Kernel metadata is used for version observations; declared inputs are content-hashed
// by the original verification policy, not represented by invented version numbers.
export function nativeFilesystem(root) {
  async function target(path, cwd = root) {
    const full = resolve(cwd, path);
    if (!contained(root, full)) throw new Error('FS_SANDBOX_DENIED');
    let cursor = root;
    for (const part of relative(root, full).split(sep).filter(Boolean)) {
      cursor = resolve(cursor, part);
      if ((await lstat(cursor)).isSymbolicLink()) throw new Error('FS_SANDBOX_DENIED');
    }
    if (!contained(root, await realpath(full))) throw new Error('FS_SANDBOX_DENIED');
    return full;
  }
  return {
    resolve: (path, options = {}) => target(path, options.cwd ?? root),
    contains: (parent, child) => contained(parent, child),
    async listDir(path, signal) {
      signal?.throwIfAborted(); const dir = await target(path);
      const rows = (await readdir(dir)).filter(name => name !== '.codex-workbench');
      return rows.sort().map(name => ({ name, target: resolve(dir, name) }));
    },
    async lstat(path, options = {}, signal) {
      signal?.throwIfAborted();
      const full = resolve(options.cwd ?? root, path);
      if (!contained(root, full)) throw new Error('FS_SANDBOX_DENIED');
      const st = await lstat(full, { bigint: true });
      return { type: st.isSymbolicLink() ? 'symlink' : st.isDirectory() ? 'directory' : st.isFile() ? 'file' : 'other',
        size: Number(st.size), version: `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` };
    },
    async readBytes(path, signal, limit = 2 * 1024 * 1024) {
      signal?.throwIfAborted(); const full = await target(path);
      const file = await open(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const st = await file.stat(); if (!st.isFile() || st.size > limit) throw new Error('FS_TOO_LARGE');
        const bytes = Buffer.alloc(Math.min(limit + 1, st.size + 1));
        const result = await file.read(bytes, 0, bytes.length, 0);
        if (result.bytesRead > limit) throw new Error('FS_TOO_LARGE');
        return bytes.subarray(0, result.bytesRead);
      } finally { await file.close(); }
    },
  };
}
