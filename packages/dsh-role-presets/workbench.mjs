import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

export function resolveCreatorSkills() {
  const manifest = '@deepseek-ai/dsh-agent-preset/package.json';
  const host = process.resourcesPath
    ? join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'package.json')
    : import.meta.url;
  return join(dirname(createRequire(host).resolve(manifest)), 'skills');
}

const entry = (id, config) => ({ id, name: `@deepseek-ai/dsh-${id}`, ...(config ? { config } : {}) });

export function composeWorkbenchPreset(preset, creatorSkills) {
  const worker = preset.id.startsWith('dsh-worker-');
  const owner = preset.id === 'dsh-coordinator-simple';
  if (!owner && !worker) return preset;

  const plugins = [...preset.plugins];
  const ids = new Set(plugins.map(plugin => plugin.id));
  const add = plugin => {
    if (ids.has(plugin.id)) return;
    ids.add(plugin.id);
    plugins.push(plugin);
  };
  add(entry('tool-executor-ptc'));
  if (!owner) return { ...preset, plugins };

  for (const id of ['tool-schedule', 'command-goal', 'tool-goal', 'tool-cordis']) add(entry(id));
  add({
    id: 'planning',
    name: 'cordis:group',
    group: true,
    isolate: { planMode: true },
    config: [entry('plan-mode', {
      section: 'While in plan mode, inspect and plan without mutating files, settings, or apps. Use exit_plan_mode to submit the plan for approval before acting.',
    })],
  });
  add(entry('tool-web', { fetch: true, searchTimeoutMs: 60000 }));
  add({ id: 'present', name: '@deepseek-ai/dsh-tool-present' });
  add({ id: 'tool-plugin-manager', name: '@deepseek-ai/dsh-plugin-manager/tools' });
  add({ id: 'tool-plugin-market', name: '@deepseek-ai/dsh-plugin-market/tools' });
  return {
    ...preset,
    name: 'Workbench',
    description: 'Shared chat capabilities with role switching, Computer Use, and DSH authoring.',
    plugins: plugins.map(plugin => plugin.id !== 'skill-filesystem' ? plugin : {
      ...plugin,
      config: {
        ...plugin.config,
        customSkillDirs: [...new Set([...(plugin.config?.customSkillDirs ?? []), creatorSkills])],
      },
    }),
  };
}
