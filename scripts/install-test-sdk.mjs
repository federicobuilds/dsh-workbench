import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const version = process.argv[2];
if (!['0.2.2-rc.3', '0.2.2-rc.5'].includes(version)) throw Error('Choose a tested DSH SDK version.');
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const packages = Object.keys(manifest.devDependencies).filter(name => name.startsWith('@deepseek-ai/'));
execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--ignore-scripts', '--no-save', '--package-lock=false', ...packages.map(name => `${name}@${version}`)], { stdio: 'inherit' });
