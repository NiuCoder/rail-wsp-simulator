import { build } from 'vite';
import { rename, copyFile, writeFile } from 'node:fs/promises';

const outDir = 'tmp/raillab-public';
await build({ mode: 'online', build: { outDir, emptyOutDir: true }, publicDir: false });
await rename(outDir + '/index.html', outDir + '/workbench.html');
await copyFile(outDir + '/three.html', outDir + '/index.html');
await writeFile(outDir + '/404.html', '<a href="/">RailLab 3D</a>');
await writeFile(outDir + '/_headers', '/*\n  X-Robots-Tag: noindex\n  X-Content-Type-Options: nosniff\n');
