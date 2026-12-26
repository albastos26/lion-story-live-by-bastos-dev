// Downloads the video engine (MediaMTX, MIT licence) for this computer and checks that the file is the official one.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const VERSION = 'v1.23.0';
// From checksums.sha256 of the official v1.23.0 release.
const SHA256 = {
  'darwin_amd64.tar.gz': 'f40ff91d5ca13bc8e121e34b9f4c9bb77a813fbed42d00df801e195c7b5eb10d',
  'darwin_arm64.tar.gz': 'b1de2d7b13fa7c902c1bbd484f8ac90ff2b53cade58b1b893192aa734914b80a',
  'linux_amd64.tar.gz': 'cd82c51ba450f2a495a54e3a2780c63cfe06fc2686ef453171b71759f1c30bbc',
  'linux_arm64.tar.gz': '012019f4a4b63f3b6a0fded157ec849b0731e16a650e074ce0111f6769dbb8ef',
  'windows_amd64.zip': '4bd2a2d5347c9644faa1479aacfb6bd7d376870f4b27a60de829ac8d3c5a1534',
};

export async function setupMedia() {
  const dir = path.resolve(import.meta.dirname, '..', 'vendor', 'mediamtx');
  const bin = path.join(dir, process.platform === 'win32' ? 'mediamtx.exe' : 'mediamtx');
  const marker = path.join(dir, 'VERSION');
  if (fs.existsSync(bin) && fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() === VERSION) return;

  const os = { win32: 'windows', darwin: 'darwin', linux: 'linux' }[process.platform];
  // Windows on ARM runs the normal Windows version.
  const arch = process.platform === 'win32' ? 'amd64' : { x64: 'amd64', arm64: 'arm64' }[process.arch];
  const asset = `${os}_${arch}.${os === 'windows' ? 'zip' : 'tar.gz'}`;
  if (!SHA256[asset]) throw new Error(`There is no video engine download for ${process.platform}/${process.arch}.`);

  const url = `https://github.com/bluenviron/mediamtx/releases/download/${VERSION}/mediamtx_${VERSION}_${asset}`;
  console.log(`Téléchargement du système vidéo (environ 30 Mo) depuis\n  ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed (${res.status}). Check the internet connection and try again.`);
  const data = Buffer.from(await res.arrayBuffer());
  const sum = createHash('sha256').update(data).digest('hex');
  if (sum !== SHA256[asset]) throw new Error('The downloaded file is not the expected official file. Nothing was installed.');

  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const archive = path.join(dir, asset);
  fs.writeFileSync(archive, data);
  // Windows 10 and 11 include a tar program that also opens zip files.
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  execFileSync(tar, ['-xf', asset], { cwd: dir, stdio: 'inherit' });
  fs.rmSync(archive);
  if (!fs.existsSync(bin)) throw new Error('The video engine could not be unpacked.');
  fs.writeFileSync(marker, VERSION);
  console.log('Système vidéo prêt.\n');
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  setupMedia().catch((e) => { console.error(`\n${e.message}\n`); process.exit(1); });
}
