import { useMemo } from 'react';
import { t } from './i18n.ts';

/**
 * Original artwork: a lion whose mane is the light rig. Every beam is a stage light.
 * The same seed always gives the same picture, so each concert gets its own mane until a real cover is uploaded.
 */
const LOOKS = {
  ember: { bg: '#2a0611', deep: '#8c1226', mid: '#e8412f', hot: '#ffcf8f', dark: '#1d040c', fur: '#b5321f', light: '#ee7a3f' },
  copper: { bg: '#2e1006', deep: '#8f3a12', mid: '#ee7d2c', hot: '#ffe6b3', dark: '#1c0803', fur: '#a94a17', light: '#f09a45' },
  dusk: { bg: '#0d1630', deep: '#23428f', mid: '#6b98ee', hot: '#ffe0b0', dark: '#070c1c', fur: '#2f55a8', light: '#7fa8f0' },
} as const;
export type Look = keyof typeof LOOKS;

function rng(seed: string) {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => { h = Math.imul(h ^ (h >>> 15), 2246822519); h = Math.imul(h ^ (h >>> 13), 3266489917); return ((h ^= h >>> 16) >>> 0) / 4294967296; };
}
const lookFor = (seed: string): Look => (['ember', 'copper', 'dusk'] as const)[Math.floor(rng(seed)() * 3)];

function beams(rand: () => number, count: number, near: number, far: [number, number], width: [number, number]) {
  return Array.from({ length: count }, (_, i) => {
    const a = (i / count) * 360 + (rand() - 0.5) * (360 / count) * 0.7;
    const down = Math.abs(((a + 180) % 360) - 180) / 180; // 0 at the top, 1 below the chin
    const len = (far[0] + rand() * (far[1] - far[0])) * (1 - 0.32 * down);
    const w = width[0] + rand() * (width[1] - width[0]);
    return { d: `M${-w * 0.22} ${-near}L${-w} ${-len}L${w} ${-len}L${w * 0.22} ${-near}Z`, a: Math.round(a * 10) / 10, o: Math.round((0.45 + rand() * 0.55) * 100) / 100 };
  });
}

/** Half of the face. The other half is its mirror. */
function HalfFace({ L, pupil = true }: { L: Record<'fur' | 'dark' | 'light' | 'hot' | 'mid', string>; pupil?: boolean }) {
  return <>
      <path d="M46-78C52-112 92-108 90-74C89-56 78-44 66-42Z" fill={L.fur} /><path d="M56-74C62-92 80-88 78-70C77-60 70-54 64-54Z" fill={L.dark} />
      <path d="M0-100C42-100 72-78 79-44C85-14 72 8 62 28C54 46 52 64 38 78C26 90 12 94 0 94Z" fill={L.fur} />
      <path d="M79-44C85-14 72 8 62 28C54 46 52 64 38 78C30 86 20 91 12 93C34 66 40 40 46 14C52-8 66-28 79-44Z" fill={L.dark} opacity=".5" />
      <path d="M0-92C16-90 24-66 22-36L30 18H0Z" fill={L.light} />
      <path d="M0-94L9-68L0-40Z" fill={L.dark} />
      <path d="M30-62C46-66 60-58 68-44L62-38C52-48 40-52 28-50Z" fill={L.dark} />
      <path d="M20-14C30-34 52-36 68-24C60-8 38-2 20-14Z" fill={L.dark} /><path d="M29-16C37-28 51-28 60-22C53-12 41-10 29-16Z" fill={L.hot} />{pupil && <circle cx="45" cy="-19.500" r="5.200" fill={L.dark} />}
      <path d="M0 20C22 16 46 30 44 54C42 74 16 78 0 68Z" fill={L.hot} />
      <path d="M0 12H25C23 27 9 37 0 40Z" fill={L.dark} />
      <path d="M0 38V56C6 66 20 67 29 60" fill="none" stroke={L.dark} strokeWidth="4" strokeLinecap="round" />
      <g fill={L.dark}><circle cx="22" cy="46" r="1.800" /><circle cx="30" cy="42" r="1.800" /><circle cx="31" cy="51" r="1.800" /></g>
      <path d="M0 76L24 78L0 124Z" fill={L.mid} />
  </>;
}

const POSTER = { fur: '#a5391a', dark: '#2a0f05', light: '#e07f2f', hot: '#ffe4ab', mid: '#cf3420' };
/** The lion alone, in the colours of the poster. Its eyes are moved from outside: `.pupils`. */
export function LionFace({ className = '' }: { className?: string }) {
  return (
    <svg className={`lion-face ${className}`} viewBox="-105 -118 210 250" role="img" aria-label={t('Lion fait de lumières de scène')}>
      <defs><g id="lion-half"><HalfFace L={POSTER} pupil={false} /></g></defs>
      <use href="#lion-half" /><use href="#lion-half" transform="scale(-1 1)" />
      <g className="pupils" fill={POSTER.dark}><circle cx="45" cy="-19" r="5.6" /><circle cx="-45" cy="-19" r="5.6" /></g>
      <g className="lids" fill={POSTER.fur}><path d="M20-14C30-34 52-36 68-24C60-8 38-2 20-14Z" /><path d="M-20-14C-30-34-52-36-68-24C-60-8-38-2-20-14Z" /></g>
    </svg>
  );
}

export function Mane({ seed = 'lion-story', look, className = '', moving = false }: { seed?: string; look?: Look; className?: string; moving?: boolean }) {
  const L = LOOKS[look ?? lookFor(seed)];
  const id = useMemo(() => `m${Math.abs([...seed + (look ?? '')].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7))}`, [seed, look]);
  const layers = useMemo(() => {
    const r = rng(seed);
    return [beams(r, 34, 60, [330, 470], [13, 30]), beams(r, 46, 66, [200, 330], [5, 13]), beams(r, 52, 72, [140, 270], [3, 7])];
  }, [seed]);
  return (
    <svg className={`mane ${moving ? 'moving' : ''} ${className}`} viewBox="-400 -400 800 800" preserveAspectRatio="xMidYMid slice" role="img" aria-label={t('Lion fait de lumières de scène')}>
      <defs>
        {([['a', L.deep, L.deep, 460], ['b', L.mid, L.deep, 350], ['c', L.hot, L.mid, 280]] as const).map(([k, from, to, r]) => (
          <radialGradient key={k} id={id + k} gradientUnits="userSpaceOnUse" cx="0" cy="0" r={r}>
            <stop offset="0.3" stopColor={from} /><stop offset="0.62" stopColor={to} stopOpacity=".8" /><stop offset="1" stopColor={to} stopOpacity="0" />
          </radialGradient>
        ))}
      </defs>
      <rect x="-400" y="-400" width="800" height="800" fill={L.bg} />
      {layers.map((layer, i) => (
        <g key={i} className={`beams b${i}`} fill={`url(#${id}${'abc'[i]})`}>
          {layer.map((b, j) => <path key={j} d={b.d} transform={`rotate(${b.a})`} opacity={b.o} />)}
        </g>
      ))}
      {/* the face: flat planes, lit from above. Half is drawn, the other half is its mirror. */}
      <defs>
        <g id={`${id}half`}>
          <HalfFace L={L} />
        </g>
      </defs>
      <use href={`#${id}half`} /><use href={`#${id}half`} transform="scale(-1 1)" />
    </svg>
  );
}

export function Cover({ concert, className = '' }: { concert: { id: string; cover: string | null; title: string }; className?: string }) {
  return concert.cover ? <img className={`cover ${className}`} src={concert.cover} alt={t('Affiche : {title}', { title: concert.title })} /> : <Mane seed={concert.id} className={`cover ${className}`} />;
}
