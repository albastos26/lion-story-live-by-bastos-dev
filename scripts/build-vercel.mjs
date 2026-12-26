// Builds the site in the form Vercel takes as it is (.vercel/output): the pages for its fast network, and one function for the rest.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'rolldown';

const root = path.resolve(import.meta.dirname, '..'), out = path.join(root, '.vercel', 'output'), fn = path.join(out, 'functions', 'site.func');
fs.rmSync(out, { recursive: true, force: true });
const r = spawnSync(process.execPath, [path.join(root, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--logLevel', 'warn'], { cwd: root, stdio: 'inherit' });
if (r.status !== 0) process.exit(1);
fs.cpSync(path.join(root, 'dist'), path.join(out, 'static'), { recursive: true });
await build({ input: path.join(root, 'server', 'vercel.ts'), platform: 'node', external: ['pg-native', 'node:sqlite'], logLevel: 'warn', output: { file: path.join(fn, 'index.mjs'), format: 'esm', codeSplitting: false, minify: false } });
fs.writeFileSync(path.join(fn, 'package.json'), '{"type":"module"}');
fs.writeFileSync(path.join(fn, '.vc-config.json'), JSON.stringify({ runtime: 'nodejs24.x', handler: 'index.mjs', launcherType: 'Nodejs', shouldAddHelpers: false, supportsResponseStreaming: true, maxDuration: 300, regions: ["fra1"] }, null, 2));
const secure = {
  'content-security-policy': "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; media-src 'self' blob:; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; frame-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'permissions-policy': 'camera=(self), microphone=(self), screen-wake-lock=(self), fullscreen=(self)', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'strict-origin', 'cross-origin-opener-policy': 'same-origin', 'strict-transport-security': 'max-age=31536000',
};
fs.writeFileSync(path.join(out, 'config.json'), JSON.stringify({ version: 3, routes: [
  { src: '/assets/(.*)', headers: { 'cache-control': 'public, max-age=31536000, immutable' }, continue: true },
  { src: '/(api|media|ws|uploads|paypack)(/.*)?', dest: '/site' },
  { src: '/(.*)', headers: secure, continue: true },
  { handle: 'filesystem' },
  { src: '/assets/.*', status: 404 },
  { src: '/(.*)', headers: { 'cache-control': 'no-store' }, dest: '/index.html' },
] }, null, 2));
console.log('Prêt pour Vercel : .vercel/output');
