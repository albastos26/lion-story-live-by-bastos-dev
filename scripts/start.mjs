// One command to run everything: gets the video engine, builds the pages when needed, starts the server.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setupMedia } from './setup.mjs';

const root = path.resolve(import.meta.dirname, '..');
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 18)) {
  console.error(`\nNode.js ${process.versions.node} est trop ancien. Installez la version LTS depuis https://nodejs.org\n`);
  process.exit(1);
}
const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
const newest = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).reduce((m, f) => Math.max(m, fs.statSync(path.join(f.parentPath, f.name)).mtimeMs), 0);

try {
  // The built-in video engine is only needed when the picture comes to this computer.
  if ((process.env.VIDEO || 'local') === 'local') await setupMedia();
  const built = path.join(root, 'dist', 'index.html');
  if (!fs.existsSync(built) || Math.max(newest(path.join(root, 'web')), newest(path.join(root, 'shared'))) > fs.statSync(built).mtimeMs) {
    console.log('Préparation des pages...');
    const r = spawnSync(process.execPath, [path.join(root, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--logLevel', 'warn'], { cwd: root, stdio: 'inherit' });
    if (r.status !== 0) throw new Error('Les pages n’ont pas pu être préparées.');
  }
} catch (e) {
  console.error(`\n${e.message}\n`);
  process.exit(1);
}
const args = ['--disable-warning=ExperimentalWarning', ...(process.argv.includes('--dev') ? ['--watch'] : []), path.join(root, 'server', 'index.ts')];
const child = spawn(process.execPath, args, { cwd: root, stdio: 'inherit' });
// Ctrl+C reaches the server directly; this process only waits for it to finish cleanly.
process.on('SIGINT', () => {});
process.on('SIGTERM', () => child.kill('SIGTERM'));
child.on('exit', (code) => process.exit(code ?? 0));
