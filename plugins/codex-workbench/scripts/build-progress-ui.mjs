import { mkdir, copyFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
await build({ entryPoints: [fileURLToPath(new URL('../src/ui-entry.jsx', import.meta.url))],
  outfile: fileURLToPath(new URL('../assets/original-progress.js', import.meta.url)),
  bundle: true, format: 'esm', platform: 'browser', minify: true,
  define: { 'process.env.NODE_ENV': '"production"' }, legalComments: 'linked' });

// The original memory renderer consumes the dependency-free UMD distribution.
const mdRoot = new URL('../vendor/markdown-it/', import.meta.url);
await mkdir(new URL('dist/', mdRoot), { recursive: true });
for (const name of ['package.json','LICENSE','dist/markdown-it.js']) await copyFile(new URL('../node_modules/markdown-it/' + name, import.meta.url), new URL(name, mdRoot));
