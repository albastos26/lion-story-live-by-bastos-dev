import fs from 'node:fs';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { loadConfig, type Config } from '../../server/config.ts';
import { PASSWORD, Person, testConfig } from '../helpers.ts';

/** Every test file gets its own ports, so files can run at the same time. */
export function mediaConfig(slot: number, over: Partial<Config> = {}): Config {
  const cfg = loadConfig(), base = 21000 + slot * 20;
  if (!fs.existsSync(cfg.distDir)) throw new Error('Run "npm run build" first.');
  return testConfig({ mtx: { ...cfg.mtx!, api: base, webrtc: base + 1, hls: base + 2, playback: base + 3, auth: base + 4 }, rtmpPort: base + 5, webrtcPort: base + 6, ...over });
}

export async function openBrowser(extra: string[] = []): Promise<Browser> {
  const own = process.env.E2E_CHROMIUM || (fs.existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined);
  return chromium.launch({
    ...(own ? { executablePath: own } : { channel: process.platform === 'win32' ? 'msedge' : 'chrome' }),
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', ...extra],
  });
}
const watchErrors = (page: Page, who: string) => page.on('pageerror', (e) => console.error(`[page error, ${who}]`, e.message));
/** Contexts are French unless a test says otherwise. */
export const french = { locale: 'fr-FR', timezoneId: 'Africa/Kigali' };
export async function signIn(ctx: BrowserContext, base: string, email: string): Promise<Page> {
  const page = await ctx.newPage();
  watchErrors(page, email);
  await page.goto(`${base}/${Person.door}`);
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(PASSWORD);
  await page.locator('form button[type=submit]').click();
  await page.waitForURL((u) => u.pathname === '/studio');
  return page;
}
/** Opens a personal link and presses the button, like a fan does. */
export async function enterLive(ctx: BrowserContext, base: string, link: string): Promise<Page> {
  const page = await ctx.newPage();
  watchErrors(page, 'fan');
  await page.goto(base + link);
  await page.getByRole('button', { name: /Entrer dans le live|Enter the live show/ }).click();
  await page.waitForURL(/\/live\//);
  return page;
}
export const playing = (page: Page, via?: string, ms = 20_000) => page.locator(`.player[data-state="playing"]${via ? `[data-via="${via}"]` : ''}`).waitFor({ timeout: ms });

/** Proof that real, changing pictures arrive: compares pixels taken at different moments. */
export async function motion(page: Page, selector = '.player video') {
  return page.evaluate(async (sel) => {
    const v = document.querySelector<HTMLVideoElement>(sel)!;
    const c = document.createElement('canvas');
    c.width = 160; c.height = 90;
    const g = c.getContext('2d', { willReadFrequently: true })!;
    const shot = () => { g.drawImage(v, 0, 0, 160, 90); return g.getImageData(0, 0, 160, 90).data; };
    const t0 = v.currentTime, a = shot();
    let changed = 0, lit = 0;
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 150));
      const b = shot();
      let n = 0; lit = 0;
      for (let p = 0; p < b.length; p += 4) { if (Math.abs(b[p] - a[p]) + Math.abs(b[p + 1] - a[p + 1]) + Math.abs(b[p + 2] - a[p + 2]) > 60) n++; if (b[p] + b[p + 1] + b[p + 2] > 90) lit++; }
      changed = Math.max(changed, n);
    }
    return { changed, lit, advanced: v.currentTime - t0, width: v.videoWidth, height: v.videoHeight };
  }, selector);
}
/** Loudness of what the viewer's browser really decodes. */
export const loudness = (page: Page) => page.evaluate(async () => {
  const v = document.querySelector<HTMLVideoElement>('.player video')!;
  const s = (v.srcObject as MediaStream | null) ?? (v as any).captureStream();
  const ctx = new AudioContext(), an = ctx.createAnalyser();
  ctx.createMediaStreamSource(new MediaStream(s.getAudioTracks())).connect(an);
  const buf = new Float32Array(an.fftSize);
  let peak = 0;
  for (let i = 0; i < 40; i++) { await new Promise((r) => setTimeout(r, 60)); an.getFloatTimeDomainData(buf); for (const x of buf) peak = Math.max(peak, Math.abs(x)); }
  await ctx.close();
  return peak;
});
