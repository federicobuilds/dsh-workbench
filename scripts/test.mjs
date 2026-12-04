import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { packages } from './packages.mjs';

const withoutSuites = new Set(['dsh-task-organization', 'dsh-appshots', 'dsh-maps', 'dsh-side-chats', 'dsh-shared-memory', 'dsh-memory-reminders', 'dsh-artifact-library']);
for (const { dir, path } of packages) {
  const files = readdirSync(path).filter(file => /\.test\.(?:mjs|js)$/.test(file)).sort();
  if (files.length === 0) {
    if (!withoutSuites.has(dir)) throw new Error(`Missing expected test suite for ${dir}`);
    console.log(`No package test suite for ${dir}; covered only by source verification and installation smoke checks`); continue;
  }
  console.log(`\nTesting ${dir}`);
  const result = spawnSync(process.execPath, ['--test', ...files], { cwd: path, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
