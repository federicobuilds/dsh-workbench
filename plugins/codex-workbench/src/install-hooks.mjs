import { lstat, mkdir, readFile, writeFile, rename, copyFile } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';

export function isWorkbenchHook(hook) {
  return hook?.type === 'command' && typeof hook.command === 'string' &&
    /[/\\]codex-workbench[/\\].*[/\\]src[/\\]hook\.mjs/.test(hook.command);
}
export function mergeHooks(existing, template, installedPath) {
  if (!isAbsolute(installedPath)) throw new Error('Installed plugin path must be absolute.');
  const result = structuredClone(existing);
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Existing hooks file must be an object.');
  result.hooks ??= {};
  if (!result.hooks || typeof result.hooks !== 'object' || Array.isArray(result.hooks)) throw new Error('Existing hooks map is invalid.');
  for (const [event, groups] of Object.entries(result.hooks)) {
    if (!Array.isArray(groups)) throw new Error('Invalid existing hook event: ' + event);
    result.hooks[event] = groups.map(group => {
      if (!Array.isArray(group.hooks)) throw new Error('Invalid hook group in ' + event);
      if (!group.hooks.some(isWorkbenchHook)) return group;
      const hooks = group.hooks.filter(h => !isWorkbenchHook(h));
      return hooks.length ? { ...group, hooks } : null;
    }).filter(group => group !== null);
  }
  // POSIX shell quoting protects paths with spaces, quotes, $ or backticks.
  const quote = text => "'" + text.replaceAll("'", "'\\''") + "'";
  for (const [event, groups] of Object.entries(template.hooks)) {
    result.hooks[event] ??= [];
    result.hooks[event].push(...groups.map(group => ({ ...group, hooks: group.hooks.map(hook => ({
      ...hook, command: 'node ' + quote(join(installedPath, 'src/hook.mjs')),
    })) })));
  }
  return result;
}
export async function registerHooks(codexHome, installedPath, template) {
  await mkdir(codexHome, { recursive: true, mode: 0o700 });
  const target = join(codexHome, 'hooks.json');
  let before = null;
  try {
    if ((await lstat(target)).isSymbolicLink()) throw new Error('Refusing a symlinked user hooks file.');
    before = await readFile(target, 'utf8');
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const merged = mergeHooks(before === null ? {} : JSON.parse(before), template, installedPath);
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  for (const groups of Object.values(merged.hooks)) for (const group of groups) for (const hook of group.hooks) {
    if (isWorkbenchHook(hook)) hook.command = 'WORKBENCH_RUNTIME_DIR=' + quote(join(codexHome, 'workbench-runtime')) + ' ' + hook.command;
  }
  const output = JSON.stringify(merged, null, 2) + '\n';
  if (before === output) return { path: target, changed: false, registered: Object.keys(template.hooks).length };
  // Refuse to overwrite a concurrent edit; retain the old bytes before replacement.
  let current = null; try { current = await readFile(target, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (current !== before) throw new Error('User hooks changed during installation; retry.');
  const backup = before === null ? null : target + '.before-workbench-' + randomUUID();
  if (backup) await copyFile(target, backup);
  const temp = target + '.workbench-' + randomUUID();
  await writeFile(temp, output, { mode: 0o600, flag: 'wx' });
  await rename(temp, target);
  return { path: target, changed: true, registered: Object.keys(template.hooks).length, backup };
}
