import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { generate } from 'selfsigned';

const DAY = 24 * 3600_000;
const chain = (...pems: string[]) => pems.map((p) => `${p.trim()}\n`).join('');

/**
 * Phones only allow camera access on HTTPS. This makes a small private certificate authority for
 * this computer (once) and a certificate for its current Wi-Fi addresses (again when they change).
 */
export async function localCertificate(dataDir: string, ips: string[]): Promise<{ key: string; cert: string }> {
  const dir = path.join(dataDir, 'tls');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const f = (n: string) => path.join(dir, n);
  const read = (n: string) => (fs.existsSync(f(n)) ? fs.readFileSync(f(n), 'utf8') : null);
  const valid = (pem: string | null, days: number) => !!pem && Date.parse(new crypto.X509Certificate(pem).validTo) > Date.now() + days * DAY;

  let caKey = read('ca.key'), caCert = read('ca.crt');
  if (!caKey || !valid(caCert, 30)) {
    const ca = await generate([{ name: 'commonName', value: 'Lion Story Live local test CA' }], {
      keySize: 2048, algorithm: 'sha256', notAfterDate: new Date(Date.now() + 730 * DAY),
      extensions: [{ name: 'basicConstraints', cA: true, critical: true }, { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true }],
    });
    caKey = ca.private; caCert = ca.cert;
    fs.writeFileSync(f('ca.key'), caKey, { mode: 0o600 });
    fs.writeFileSync(f('ca.crt'), caCert);
    fs.rmSync(f('hosts.json'), { force: true });
  }
  const wanted = JSON.stringify(['127.0.0.1', ...ips]);
  const key = read('server.key'), cert = read('server.crt');
  if (key && valid(cert, 7) && read('hosts.json') === wanted) return { key, cert: chain(cert!, caCert!) };

  const leaf = await generate([{ name: 'commonName', value: 'Lion Story Live' }], {
    keySize: 2048, algorithm: 'sha256', notAfterDate: new Date(Date.now() + 365 * DAY), ca: { key: caKey, cert: caCert! },
    extensions: [
      { name: 'basicConstraints', cA: false, critical: true },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }, ...['127.0.0.1', ...ips].map((ip) => ({ type: 7 as const, ip }))] },
    ],
  });
  fs.writeFileSync(f('server.key'), leaf.private, { mode: 0o600 });
  fs.writeFileSync(f('server.crt'), leaf.cert);
  fs.writeFileSync(f('hosts.json'), wanted);
  return { key: leaf.private, cert: chain(leaf.cert, caCert!) };
}
