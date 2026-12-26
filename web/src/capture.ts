import { t } from './i18n.ts';
import { PRESETS, type Preset } from './publisher.ts';

export interface Devices { cameras: MediaDeviceInfo[]; mics: MediaDeviceInfo[] }
export async function listDevices(): Promise<Devices> {
  const all = await navigator.mediaDevices.enumerateDevices();
  return { cameras: all.filter((d) => d.kind === 'videoinput'), mics: all.filter((d) => d.kind === 'audioinput') };
}
export const videoWish = (preset: Preset, cam: { id?: string; facing?: 'user' | 'environment' }): MediaTrackConstraints => ({
  ...(cam.id ? { deviceId: { exact: cam.id } } : { facingMode: cam.facing ?? 'environment' }),
  width: { ideal: PRESETS[preset].width }, height: { ideal: PRESETS[preset].height }, frameRate: { ideal: 30, max: 30 },
});
/** Phone call processing destroys music, so it is off unless the organizer chooses speech. */
export const audioWish = (id: string | undefined, music: boolean): MediaTrackConstraints => ({
  ...(id ? { deviceId: { exact: id } } : {}), echoCancellation: !music, noiseSuppression: !music, autoGainControl: !music, channelCount: { ideal: music ? 2 : 1 }, sampleRate: { ideal: 48_000 },
});
export function cameraProblem(e: unknown): string {
  if (!window.isSecureContext) return t('La caméra ne marche que sur une adresse sécurisée. Sur un téléphone, ouvrez l’adresse qui commence par https://.');
  switch ((e as DOMException)?.name) {
    case 'NotAllowedError': return t('Le navigateur n’a pas le droit d’utiliser la caméra ou le micro. Autorisez les deux dans les réglages du navigateur, puis réessayez.');
    case 'NotFoundError': return t('Aucune caméra ou aucun micro trouvé. Branchez-en un et réessayez.');
    case 'NotReadableError': return t('Une autre application utilise la caméra. Fermez-la (Zoom, Teams ou OBS par exemple) et réessayez.');
    case 'OverconstrainedError': return t('Cette caméra n’accepte pas ce réglage. Choisissez une autre caméra ou une autre qualité.');
    default: return `${t('La caméra n’a pas pu démarrer.')} ${(e as Error)?.message ?? ''}`;
  }
}

/** Measures loudness and calls back about 20 times a second with peak and average in dBFS. */
export function meter(stream: MediaStream, on: (peak: number, rms: number) => void): () => void {
  if (!stream.getAudioTracks().length) return () => {};
  const ctx = new AudioContext();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 2048;
  const src = ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
  src.connect(analyser);
  const buf = new Float32Array(analyser.fftSize);
  const db = (x: number) => (x > 0.00001 ? 20 * Math.log10(x) : -100);
  const t = setInterval(() => {
    if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
    analyser.getFloatTimeDomainData(buf);
    let peak = 0, sum = 0;
    for (const v of buf) { peak = Math.max(peak, Math.abs(v)); sum += v * v; }
    on(db(peak), db(Math.sqrt(sum / buf.length)));
  }, 50);
  return () => { clearInterval(t); src.disconnect(); void ctx.close(); };
}
