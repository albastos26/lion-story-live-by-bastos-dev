import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, clock, money } from '../api.ts';
import { locale, num, t } from '../i18n.ts';
import type { Counts } from '../room.ts';
import { Notice } from '../ui.tsx';

interface Stats { viewers: number; peak: number; series: { at: number; viewers: number }[]; reactions: Counts; messages: number; requests: number; valid: number; revenueCents: number | null; currency: string; watched: number; avgWatchSeconds: number }

export function Statistics({ id, live }: { id: string; live: boolean }) {
  const [s, setS] = useState<Stats | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const load = () => api<Stats>('GET', `/api/studio/concerts/${id}/stats`).then((r) => { setS(r); setError(''); }).catch((e) => setError(e.message));
    void load();
    const timer = setInterval(load, live ? 5000 : 30_000);
    return () => clearInterval(timer);
  }, [id, live]);
  if (!s) return error ? <Notice kind="bad">{error}</Notice> : <p>{t('Chargement…')}</p>;
  return (
    <div className="stats">
      {error && <Notice kind="bad">{error}</Notice>}
      <section className="panel chart-panel">
        <div className="chart-head"><h2>{t('Spectateurs pendant le concert')}</h2><p>{live && <><b>{num(s.viewers)}</b> {t('en ce moment')}, </>}<b>{num(s.peak)}</b> {t('au maximum')}</p></div>
        {s.series.length > 1 ? <ViewerChart series={s.series} /> : <p className="empty">{t('La courbe commence avec le direct.')}</p>}
      </section>
      <dl className="figures">
        <div><dt>{t('Accès validés')}</dt><dd>{num(s.valid)}</dd><small>{t('sur {n} demandes', { n: num(s.requests) })}</small></div>
        {s.revenueCents !== null && <div><dt>{t('Recettes')}</dt><dd>{money(s.revenueCents, s.currency).replace(t('Gratuit'), '0')}</dd></div>}
        <div><dt>{t('Personnes venues')}</dt><dd>{num(s.watched)}</dd>{s.valid > 0 && <small>{t('{n} % des accès', { n: Math.round((Math.min(s.watched, s.valid) / s.valid) * 100) })}</small>}</div>
        <div><dt>{t('Temps moyen regardé')}</dt><dd>{clock(s.avgWatchSeconds)}</dd><small>{s.avgWatchSeconds >= 3600 ? t('heures, minutes, secondes') : t('minutes, secondes')}</small></div>
        <div><dt>{t('Cœurs')}</dt><dd>{num(s.reactions.hearts)}</dd></div>
        <div><dt>{t('Bravos')}</dt><dd>{num(s.reactions.claps)}</dd></div>
        <div><dt>{t('Feux')}</dt><dd>{num(s.reactions.flames)}</dd></div>
        <div><dt>{t('Messages')}</dt><dd>{num(s.messages)}</dd></div>
      </dl>
    </div>
  );
}

function ViewerChart({ series }: { series: { at: number; viewers: number }[] }) {
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(600);
  const [hover, setHover] = useState<number | null>(null);
  useLayoutEffect(() => { const ro = new ResizeObserver(([e]) => setW(e.contentRect.width)); ro.observe(box.current!); return () => ro.disconnect(); }, []);
  const h = 220, left = 34, right = 14, top = 14, bottom = 28;
  const t0 = series[0].at, t1 = series[series.length - 1].at;
  const step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000].find((x) => x * 4 >= Math.max(...series.map((s) => s.viewers))) ?? 10_000;
  const max = Math.max(step, Math.ceil(Math.max(...series.map((s) => s.viewers)) / step) * step);
  const x = (ms: number) => left + ((ms - t0) / Math.max(1, t1 - t0)) * (w - left - right);
  const y = (v: number) => top + (1 - v / max) * (h - top - bottom);
  const line = series.map((s, i) => `${i ? 'L' : 'M'}${x(s.at).toFixed(1)} ${y(s.viewers).toFixed(1)}`).join('');
  const time = (ms: number) => new Date(ms).toLocaleTimeString(locale(), { timeZone: 'Africa/Kigali', hour: '2-digit', minute: '2-digit', ...(t1 - t0 < 600_000 ? { second: '2-digit' } : {}) });
  const at = hover === null ? null : series[hover];
  const ticks = Array.from({ length: Math.round(max / step) + 1 }, (_, i) => i * step);
  return (
    <div ref={box} className="chart" onPointerLeave={() => setHover(null)} onPointerMove={(e) => {
      const px = e.clientX - box.current!.getBoundingClientRect().left;
      let best = 0; series.forEach((s, i) => { if (Math.abs(x(s.at) - px) < Math.abs(x(series[best].at) - px)) best = i; });
      setHover(best);
    }}>
      <svg width={w} height={h} role="img" aria-label={t('Spectateurs de {a} à {b}, maximum {n}', { a: time(t0), b: time(t1), n: Math.max(...series.map((p) => p.viewers)) })}>
        {ticks.map((v) => <g key={v}><line x1={left} x2={w - right} y1={y(v)} y2={y(v)} className="grid" /><text x={left - 8} y={y(v) + 4} textAnchor="end">{v}</text></g>)}
        <text x={left} y={h - 6}>{time(t0)}</text><text x={w - right} y={h - 6} textAnchor="end">{time(t1)}</text>
        <path d={`${line}L${x(t1)} ${y(0)}L${x(t0)} ${y(0)}Z`} className="area" /><path d={line} className="line" />
        {at && <><line x1={x(at.at)} x2={x(at.at)} y1={top} y2={y(0)} className="cross" /><circle cx={x(at.at)} cy={y(at.viewers)} r="4.5" /></>}
      </svg>
      {at && <div className="tip" style={{ left: Math.min(Math.max(x(at.at), 60), w - 60) }}><b>{at.viewers}</b> {t('à {h}', { h: time(at.at) })}</div>}
    </div>
  );
}

