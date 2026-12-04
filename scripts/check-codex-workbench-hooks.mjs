#!/usr/bin/env node
import { discoverHooks } from '../plugins/codex-workbench/src/hook-discovery.mjs';
const args = process.argv.slice(2);
const option = key => args.includes(key) ? args[args.indexOf(key) + 1] : undefined;
try {
  const rows = await discoverHooks(option('--cwd') ?? process.cwd(), option('--codex-home'));
  const hooks = rows.flatMap(row => row.hooks).filter(h => h.command?.includes('codex-workbench') && h.command?.includes('src/hook.mjs'));
  const errors = rows.flatMap(row => row.errors);
  console.log(JSON.stringify({ discovered: hooks.length, events: hooks.map(h => h.eventName),
    trust: [...new Set(hooks.map(h => h.trustStatus))], errors }));
  if (hooks.length !== 11 || errors.length) throw new Error('Expected eleven Workbench hooks, including child lifecycle events, with no discovery errors.');
} catch (error) { console.error(error.message); process.exitCode = 1; }
