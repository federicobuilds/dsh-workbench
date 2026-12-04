#!/usr/bin/env node
import { callTool } from './tools.mjs';
import { discoverProject } from './state.mjs';
import { closeEngines } from './engines.mjs';

try {
  const [action, project, argument] = process.argv.slice(2), root = await discoverProject(project);
  let result;
  if (action === 'status') result = await callTool(root, 'workbench_progress', { project: root, session: argument, action: 'status' });
  else if (action === 'call') {
    let input = ''; for await (const chunk of process.stdin) { input += chunk; if (input.length > 64000) throw new Error('Input exceeds limit.'); }
    result = await callTool(root, argument, { ...JSON.parse(input), project: root });
  } else throw new Error('Usage: cli.mjs status PROJECT SESSION | cli.mjs call PROJECT TOOL < args.json');
  console.log(JSON.stringify(result, null, 2));
} catch (e) { console.error(e.message); process.exitCode = 1; }
finally { await closeEngines(); }
