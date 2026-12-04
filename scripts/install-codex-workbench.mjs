#!/usr/bin/env node
import { cp, mkdir, writeFile, readFile, rename, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { registerHooks } from '../plugins/codex-workbench/src/install-hooks.mjs';

const project = dirname(dirname(fileURLToPath(import.meta.url)));
const source = join(project, 'plugins/codex-workbench');
const options = process.argv.slice(2);
const valueAfter = key => { const i = options.indexOf(key); return i >= 0 ? options[i + 1] : undefined; };
const marketplace = resolve(valueAfter('--marketplace-dir') ?? join(project, 'plugin-marketplace'));
const codexHome = valueAfter('--codex-home');
const run = args => new Promise((resolveResult, reject) => {
  const child = spawn('codex', args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...(codexHome ? { CODEX_HOME: resolve(codexHome) } : {}) } });
  let out = '', err = '';
  child.stdout.on('data', b => out += b); child.stderr.on('data', b => err += b);
  child.on('error', reject); child.on('close', code => code === 0 ? resolveResult(out.trim()) : reject(new Error(err.trim() || out.trim())));
});
try {
  if (process.platform === 'win32' && !options.includes('--prepare-only')) throw new Error('The current hook installer supports macOS and Linux POSIX shells. Windows hook installation is not supported.');
  if (codexHome) await mkdir(resolve(codexHome), { recursive: true, mode: 0o700 });
  const manifest = JSON.parse(await readFile(join(source, '.codex-plugin/plugin.json'), 'utf8'));
  const staging = join(marketplace, 'plugins', '.staging-' + randomUUID()), destination = join(marketplace, 'plugins/codex-workbench');
  await mkdir(dirname(staging), { recursive: true });
  await cp(source, staging, { recursive: true, filter: path => !path.split('/').includes('node_modules') });
  const old = destination + '.previous-' + randomUUID();
  let hadOld = false;
  try { await rename(destination, old); hadOld = true; } catch (e) { if (e.code !== 'ENOENT') throw e; }
  try { await rename(staging, destination); } catch (e) { if (hadOld) await rename(old, destination); throw e; }
  if (hadOld) await rm(old, { recursive: true });
  const registry = join(marketplace, '.agents/plugins'); await mkdir(registry, { recursive: true });
  await writeFile(join(registry, 'marketplace.json'), JSON.stringify({ name: 'federico-workbench', interface: { displayName: 'Federico Workbench' }, plugins: [{
    name: manifest.name, source: { source: 'local', path: './plugins/codex-workbench' },
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity',
  }] }, null, 2) + '\n');
  if (!options.includes('--prepare-only')) {
    console.log(await run(['plugin', 'marketplace', 'add', marketplace, '--json']));
    const installed = JSON.parse(await run(['plugin', 'add', 'codex-workbench@federico-workbench', '--json']));
    console.log(JSON.stringify(installed));
    const template = JSON.parse(await readFile(join(source, 'hooks/template.json'), 'utf8'));
    console.log(JSON.stringify({ hooks: await registerHooks(resolve(codexHome ?? process.env.CODEX_HOME ?? join(homedir(), '.codex')), installed.installedPath, template) }));
  }
  console.log(JSON.stringify({ prepared: true, installed: !options.includes('--prepare-only'), marketplace, version: manifest.version,
    remaining: 'Review and trust the registered Workbench user hooks in Codex Settings > Hooks, then verify a new chat loads Workbench.' }));
} catch (e) { console.error(e.message); process.exitCode = 1; }
