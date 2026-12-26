import fs from 'node:fs';
import path from 'node:path';
import { loadTickets } from './tickets.ts';
import { lanAddresses, loadConfig } from './config.ts';
import { setupHere } from './seed.ts';
import { startServer } from './server.ts';

const envFile = path.resolve(import.meta.dirname, '..', '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
const WAYS = { sinc: 'Billets : Sinc, validation à la main', paypack: 'Billets : Paypack (MTN MoMo et Airtel Money)' };
const VIDEOS = { local: 'Vidéo : ce serveur (téléphone, ordinateur ou OBS)', realtime: 'Vidéo : Cloudflare Realtime (gratuit jusqu’à 1000 Go par mois)', cloudflare: 'Vidéo : Cloudflare Stream', upstream: 'Vidéo : lecteur Upstream', hls: 'Vidéo : adresse .m3u8' };
try {
  const cfg = loadConfig(), tickets = loadTickets();
  let created = false;
  const app = await startServer(cfg, { tickets, beforeListen: async (db, door) => { created = await setupHere(db, door, cfg); } });
  const ip = lanAddresses()[0];
  console.log([
    '', '  LION STORY LIVE est en marche', '',
    `  Sur cet ordinateur :        http://localhost:${app.httpPort}`,
    ...(app.httpsPort && ip ? [`  Téléphone, même Wi-Fi :     https://${ip}:${app.httpsPort}   (acceptez l’avertissement une fois)`] : []),
    `  Porte de l’organisateur :   http://localhost:${app.httpPort}/${app.door}`,
    ...(cfg.publicUrl ? [`  Adresse publique :          ${cfg.publicUrl}`] : []), '',
    `  ${WAYS[tickets.id]}`, `  ${VIDEOS[cfg.video.mode]}`, '',
    `  Connexion :                 ${path.join(cfg.dataDir, 'connexion-organisateur.txt')}${created ? '   (créée à l’instant)' : ''}`,
    '', '  Gardez cette fenêtre ouverte pendant le concert. Ctrl+C pour arrêter.', '',
  ].join('\n'));
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    console.log('Arrêt...');
    await app.close();
    process.exit(0);
  };
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(s, stop);
} catch (e) {
  const err = e as NodeJS.ErrnoException & { port?: number };
  console.error(err.code === 'EADDRINUSE'
    ? `\nLe port ${err.port} est déjà utilisé. Fermez l’autre fenêtre Lion Story, ou lisez « Ports » dans README.md.\n`
    : `\nDémarrage impossible : ${err.message}\n`);
  process.exit(1);
}
