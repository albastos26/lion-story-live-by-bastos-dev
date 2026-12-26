/** Entry on Vercel: one web server object, started once per instance and shared by many visitors. */
import http from 'node:http';
import { loadConfig } from './config.ts';
import { firstSetup } from './seed.ts';
import { createSite } from './server.ts';

const start = async () => {
  const cfg = loadConfig();
  if (!cfg.databaseUrl) throw new Error('DATABASE_URL manque dans les réglages.');
  const site = await createSite(cfg);
  if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) await firstSetup(site.db, process.env.ADMIN_EMAIL.trim(), process.env.ADMIN_PASSWORD);
  return site;
};
let running: ReturnType<typeof start> | null = null;
/** A failed start is tried again with the next visitor instead of staying broken. */
const ready = () => (running ??= start().catch((e) => { console.error('[démarrage]', e); running = null; throw e; }));
void ready().catch(() => {});

const server = http.createServer(async (req, res) => {
  try { (await ready()).app(req, res); } catch { res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '5' }).end(JSON.stringify({ error: { code: 'starting', message: 'Le site démarre. Réessayez dans un instant.' } })); }
});
server.on('upgrade', async (req, socket, head) => {
  socket.on('error', () => socket.destroy());
  try { await (await ready()).hub.handleUpgrade(req, socket, head); } catch { socket.destroy(); }
});
export default server;
