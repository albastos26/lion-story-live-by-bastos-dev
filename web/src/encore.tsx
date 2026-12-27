import { useEffect, useRef, useState } from 'react';
import { when, type Concert } from './api.ts';
import { t } from './i18n.ts';
import { Cover, LionFace } from './mane.tsx';
import { Link, Maker } from './ui.tsx';

const BARS = 132, SAND = ['#6f200f', '#c14a1a', '#f0a32f'], RIBBON = ['#2f6b2f', '#ffd35c', '#b3261e'];
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const mix = (a: number, b: number, k: number) => a + (b - a) * k;

/** The mane is a ring of sound bars. It keeps a slow one-drop beat, leans toward the pointer, and carries a green, gold and red wave from every touch. */
class ManeEngine {
  pos: number; goal: number; drag = 0;
  #wave: { a: number; at: number }[] = [];
  #pointer = { x: 0, y: 0, on: 0, want: 0 };
  #look = { x: 0, y: 0 };
  #frame = 0; #last = 0; #seen = true;
  #stage: HTMLElement; #canvas: HTMLCanvasElement;
  #resize: ResizeObserver; #sight: IntersectionObserver;
  constructor(stage: HTMLElement, canvas: HTMLCanvasElement, at: number) {
    this.#stage = stage; this.#canvas = canvas; this.pos = this.goal = at;
    this.#resize = new ResizeObserver(() => { const r = Math.min(devicePixelRatio || 1, 2); canvas.width = canvas.clientWidth * r; canvas.height = canvas.clientHeight * r; this.#draw(performance.now()); });
    this.#resize.observe(canvas);
    this.#sight = new IntersectionObserver(([e]) => { this.#seen = e.isIntersecting; this.wake(); });
    this.#sight.observe(stage);
    this.wake();
  }
  stop() { cancelAnimationFrame(this.#frame); this.#frame = -1; this.#resize.disconnect(); this.#sight.disconnect(); }
  wake() { if (!this.#frame && this.#seen) { this.#last = 0; this.#frame = requestAnimationFrame(this.#tick); } }
  /** Position from the middle of the stage, in pixels. */
  point(x: number, y: number, on: boolean) { Object.assign(this.#pointer, { x, y, want: on ? 1 : 0 }); this.wake(); }
  touch(x: number, y: number) { this.#wave = [...this.#wave.slice(-3), { a: Math.atan2(y, x), at: performance.now() }]; this.wake(); }
  go(i: number) { this.goal = i; if (calm()) this.pos = i; this.wake(); }

  #tick = (now: number) => {
    this.#frame = 0;
    const dt = Math.min(50, this.#last ? now - this.#last : 16); this.#last = now;
    const to = this.goal - this.drag;
    this.pos = calm() ? to : mix(this.pos, to, 1 - Math.exp(-dt / (this.drag ? 40 : 170)));
    const p = this.#pointer; p.on = mix(p.on, p.want, 1 - Math.exp(-dt / 160));
    this.#look.x = mix(this.#look.x, p.want ? Math.max(-1, Math.min(1, p.x / 260)) : calm() ? 0 : Math.sin(now / 2300) * .7, 1 - Math.exp(-dt / 190));
    this.#look.y = mix(this.#look.y, p.want ? Math.max(-1, Math.min(1, p.y / 260)) : 0, 1 - Math.exp(-dt / 190));
    this.#draw(now);
    const moving = Math.abs(this.pos - to) > .002 || p.on > .01 || this.#wave.some((w) => now - w.at < 1500);
    if (this.#seen && (!calm() || moving)) this.#frame = requestAnimationFrame(this.#tick);
  };

  #draw(now: number) {
    const { width: W, height: H } = this.#canvas, g = this.#canvas.getContext('2d'); if (!g || !W) return;
    const k = W / this.#canvas.clientWidth, w = this.#stage.clientWidth, size = Math.min(w * 1.08, this.#stage.clientHeight) * k, still = calm();
    // One-drop: a light tap on every beat, the weight on the third.
    const beat = still ? 0 : (now / 1000) * (74 / 60), tap = Math.exp(-(beat % 1) * 5), drop = Math.exp(-((beat + 2) % 4) * 2.2);
    const open = 1 - Math.min(1, Math.abs(this.pos - Math.round(this.pos)) * 2);
    this.#wave = this.#wave.filter((w) => now - w.at < 1500);
    const p = this.#pointer, pa = Math.atan2(p.y, p.x);
    g.clearRect(0, 0, W, H); g.save(); g.translate(W / 2, H / 2); g.lineCap = 'round';
    for (let layer = 0; layer < 3; layer++) {
      const from = size * [.2, .18, .13][layer], reach = size * [.295, .225, .17][layer];
      g.lineWidth = size * [.0125, .0095, .0062][layer];
      for (let i = layer % 2; i < BARS; i += 1) {
        if (i % 3 === (layer + 2) % 3 && layer < 2) continue;
        const a = ((i + layer * .33) / BARS) * Math.PI * 2 - Math.PI / 2, down = (1 - Math.cos(a + Math.PI / 2)) / 2;
        const grain = .72 + .28 * Math.sin(i * 12.9898 + layer * 4.1), breath = still ? 0 : Math.sin(now / 900 + i * .37 + layer) * .05 + Math.sin(now / 370 + i * 1.7) * .035;
        let far = Math.abs(((a - pa + Math.PI * 3) % (Math.PI * 2)) - Math.PI);
        let len = reach * (1 - .3 * down) * (grain + breath + drop * .13 + tap * .035 + p.on * .3 * Math.exp(-far * far * 7) + (1 - open) * .14 * Math.sin(i * .9 + now / 90));
        let colour = SAND[layer];
        for (const v of this.#wave) {
          far = Math.abs(((a - v.a + Math.PI * 3) % (Math.PI * 2)) - Math.PI);
          const t = (now - v.at) / 1500, front = t * (Math.PI + .9), hit = Math.exp(-((far - front) ** 2) * 9) * (1 - t * .55);
          len += reach * hit * .42; if (hit > .3) colour = RIBBON[layer];
        }
        g.strokeStyle = colour; g.beginPath(); g.moveTo(Math.cos(a) * from, Math.sin(a) * from); g.lineTo(Math.cos(a) * (from + len), Math.sin(a) * (from + len)); g.stroke();
      }
    }
    g.restore();
    // Posters: the one in front, the ones already seen leaning on the left, the later ones waiting on the right.
    const s = size / k;
    for (const card of this.#stage.querySelectorAll<HTMLElement>('.sheet')) {
      const d = this.pos - Number(card.dataset.i), m = Math.min(Math.abs(d), 1), side = d > 0 ? -1 : 1, deep = Math.max(0, Math.abs(d) - 1);
      const lift = Math.sin(m * Math.PI) * -s * .07, x = side * m * Math.min(w * .5 - s * .06, s * .52) + side * deep * 14;
      card.style.transform = `translate(-50%, -50%) translate3d(${x.toFixed(1)}px, ${(lift + m * s * .27).toFixed(1)}px, 0) rotate(${(-1.5 + side * m * 9.5 + side * deep * 3 + (this.#look.x * .8) * (1 - m)).toFixed(2)}deg) scale(${(1 - m * .64).toFixed(3)})`;
      card.style.opacity = String(Math.max(0, 1 - deep * .5)); card.style.zIndex = String(20 - Math.round(Math.abs(d) * 4));
    }
    const face = this.#stage.querySelector<HTMLElement>('.lion-face'), eyes = this.#stage.querySelector<SVGGElement>('.pupils');
    if (face) face.style.transform = `translate(-50%, -50%) translate(${(this.#look.x * s * .011).toFixed(1)}px, ${(this.#look.y * s * .009 + drop * s * .008).toFixed(1)}px) rotate(${(this.#look.x * 1.6).toFixed(2)}deg)`;
    eyes?.setAttribute('transform', `translate(${(this.#look.x * 7).toFixed(1)} ${(this.#look.y * 4).toFixed(1)})`);
  }
}

/** The start page between two concerts. `past` comes newest first. */
export function Encore({ past }: { past: Concert[] }) {
  const shows = [...past].reverse(), last = shows.length;
  const [at, setAt] = useState(Math.max(0, last - 1)), [playing, setPlaying] = useState(() => !calm());
  const stage = useRef<HTMLDivElement>(null), canvas = useRef<HTMLCanvasElement>(null), engine = useRef<ManeEngine | null>(null);
  const line = useRef<HTMLOListElement>(null);
  const press = useRef<{ x: number; y: number; moved: boolean; card: number | null } | null>(null);
  useEffect(() => { const e = engine.current = new ManeEngine(stage.current!, canvas.current!, Math.max(0, last - 1)); return () => e.stop(); }, []);
  useEffect(() => { engine.current?.go(at); const li = line.current?.children[at] as HTMLElement | undefined; if (li) line.current!.scrollTo({ left: li.offsetLeft - 60, behavior: calm() ? 'auto' : 'smooth' }); }, [at, last]);
  const pick = (i: number) => { setPlaying(false); setAt(Math.max(0, Math.min(last, i))); };
  const middle = (e: React.PointerEvent) => { const r = stage.current!.getBoundingClientRect(); return [e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2] as const; };

  const copy = [...shows.map((c) => ({ key: c.id, title: c.title, lines: [`${when(c.liveStartedAt ?? c.startsAt).short}${c.venue ? `, ${c.venue}` : ''}`, t('Le concert est terminé. Merci d’avoir été là.')], c })),
    { key: 'next', title: t('La suite se prépare'), lines: [t('La date et le lieu seront annoncés ici.'), t('Touchez la crinière en attendant.')], c: null }];
  return (
    <section className="encore" aria-label={t('Les concerts de Lion Story')}>
      <div className="encore-stage" ref={stage}
        onPointerMove={(e) => {
          const [x, y] = middle(e), p = press.current; engine.current?.point(x, y, true);
          if (!p || !last) return;
          const dx = e.clientX - p.x;
          if (!p.moved && Math.abs(dx) > 8) { p.moved = true; setPlaying(false); stage.current!.setPointerCapture(e.pointerId); }
          if (p.moved) { const wide = stage.current!.clientWidth * .55; engine.current!.drag = Math.max(-1, Math.min(1, dx / wide)); engine.current!.wake(); }
        }}
        onPointerDown={(e) => { if (e.button) return; const card = (e.target as HTMLElement).closest<HTMLElement>('.sheet'); press.current = { x: e.clientX, y: e.clientY, moved: false, card: card ? Number(card.dataset.i) : null }; const [x, y] = middle(e); engine.current?.point(x, y, true); engine.current?.touch(x, y); }}
        onPointerUp={(e) => {
          const p = press.current, m = engine.current; press.current = null; if (!p || !m) return;
          const drag = m.drag; m.drag = 0; m.pos = Math.max(-.4, Math.min(last + .4, m.pos));
          if (p.moved) pick(at - (Math.abs(drag) > .16 ? Math.sign(drag) : 0)); else if (p.card !== null && p.card !== at) pick(p.card);
          if (e.pointerType !== 'mouse') m.point(0, 0, false); m.wake();
        }}
        onPointerCancel={() => { press.current = null; if (engine.current) { engine.current.drag = 0; engine.current.point(0, 0, false); } }}
        onPointerLeave={() => { if (!press.current) engine.current?.point(0, 0, false); }}>
        <canvas ref={canvas} aria-hidden="true" />
        <LionFace />
        {shows.map((c, i) => <div className={`sheet ${i === at ? 'front' : ''}`} data-i={i} key={c.id}><Cover concert={c} /></div>)}
      </div>

      <div className="encore-copy">
        <div className="encore-lines">{copy.map((s, i) => (
          <div key={s.key} className={i === at ? 'on' : ''} inert={i !== at}>
            <h1>{s.title}</h1>
            {s.lines.map((l) => <p key={l}>{l}</p>)}
            <div className="encore-do">{s.c ? <>
              {s.c.canWatch && s.c.replay === 'ready' && <Link className="btn main" href={`/live/${s.c.id}`}>{t('Revoir le concert')}</Link>}
              <button type="button" className="btn ink" onClick={() => pick(i + 1)}>{t('Voir la suite')}</button>
            </> : last > 0 && <button type="button" className="btn ink" onClick={() => pick(last - 1)}>{t('Revoir l’affiche')}</button>}</div>
          </div>
        ))}</div>
        {last > 0 && <div className="encore-time">
          <ol ref={line}>{copy.map((s, i) => (
            <li key={s.key}><button type="button" aria-current={i === at ? 'step' : undefined} aria-label={s.c ? `${s.title}, ${s.lines[0]}` : t('À venir')} onClick={() => pick(i)}>
              <i className={i === at && playing ? 'run' : ''} onAnimationEnd={() => setAt((at + 1) % (last + 1))} /><span>{s.c ? when(s.c.liveStartedAt ?? s.c.startsAt).short : t('À venir')}</span>
            </button></li>
          ))}</ol>
          <button type="button" className="encore-play" onClick={() => setPlaying(!playing)} aria-label={playing ? t('Arrêter le défilement') : t('Relancer le défilement')}><svg viewBox="0 0 20 20" aria-hidden="true">{playing ? <path d="M5 4h3.500v12H5zM11.500 4H15v12h-3.500z" /> : <path d="M6 3.500 16 10 6 16.500z" />}</svg></button>
        </div>}
      </div>
      <Maker key={at} />
    </section>
  );
}
