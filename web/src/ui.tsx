import { createContext, useCallback, useContext, useEffect, useRef, useState, type AnchorHTMLAttributes, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { address } from './address.ts';
import type { Me, Site } from './api.ts';
import { t } from './i18n.ts';

// ---------- small router ----------
export const navigate = (to: string, replace = false) => {
  address.go(to, replace);
  dispatchEvent(new Event('app:navigate'));
};
export function usePath() {
  const [path, set] = useState(() => address.path());
  useEffect(() => {
    const on = () => set(address.path());
    addEventListener('popstate', on); addEventListener('app:navigate', on);
    return () => { removeEventListener('popstate', on); removeEventListener('app:navigate', on); };
  }, []);
  return path;
}
export function Link({ href = '/', onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement>) {
  return <a href={href} {...rest} onClick={(e) => {
    onClick?.(e);
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
    e.preventDefault(); navigate(href); scrollTo(0, 0);
  }} />;
}

// ---------- session ----------
export const Session = createContext<{ me: Me | null | undefined; setMe: (m: Me | null) => void; site: Site }>({ me: undefined, setMe: () => {}, site: { tickets: 'sinc', shopUrl: null, payCode: null, localPhoneOnly: false, video: 'local' } });
export const useSession = () => useContext(Session);

// ---------- icons (own drawings) ----------
const PATHS = {
  heart: 'M12 20.5C5 15.6 2.5 12 2.5 8.4A5 5 0 0 1 12 6.2a5 5 0 0 1 9.5 2.2c0 3.600-2.5 7.200-9.5 12.100Z',
  flame: 'M12.500 2c.6 3.600-1.300 5.200-3 7.200C7.800 11.200 6 13 6 15.600A6.200 6.200 0 0 0 12.200 22 6 6 0 0 0 18.500 15.800c0-3-1.700-4.800-2.700-6.800-.7 1.300-1.300 2-2.300 2.500C14.300 8 14.300 4.600 12.500 2Z',
  clap: 'M7.600 12.900 4.900 8.200a1.300 1.300 0 0 1 2.300-1.300l2.200 3.800L6.700 6a1.300 1.300 0 0 1 2.300-1.300l3.100 5.400-1.700-3a1.300 1.300 0 0 1 2.300-1.300l4 7 .3-2.300a1.400 1.400 0 0 1 2.800.4l-.6 5.600A6.300 6.300 0 0 1 8 18.500ZM15 2.500l-.6 2M18.500 4l-1.500 1.600M20.500 7.500l-2 .5',
  sound: 'M4 9.500v5h3.500L12 18.500v-13L7.500 9.500ZM15.500 8.500a5 5 0 0 1 0 7M18 6a8.500 8.500 0 0 1 0 12',
  silent: 'M4 9.500v5h3.500L12 18.500v-13L7.500 9.500ZM16 9.500l5 5M21 9.500l-5 5',
  full: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  people: 'M9 11.500a3.500 3.500 0 1 0 0-7 3.500 3.500 0 0 0 0 7ZM2.500 19.500c.3-3.600 3-5.500 6.500-5.500s6.200 1.900 6.500 5.500ZM16 11a3 3 0 1 0-1-5.800M17.500 14.200c2.400.4 3.900 2.100 4 5.300H18',
  gear: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 9.500a2.500 2.500 0 1 0 0-5 2.500 2.500 0 0 0 0 5ZM9 19.500a2.500 2.500 0 1 0 0-5 2.500 2.500 0 0 0 0 5Z',
  send: 'M3.500 11.500 20.500 4l-5 16.500-4-7Z',
  flip: 'M4 10a8 8 0 0 1 14-3.500L20 9M20 4v5h-5M20 14a8 8 0 0 1-14 3.500L4 15M4 20v-5h5',
  mic: 'M12 14.500a3 3 0 0 0 3-3v-6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3ZM5.500 11.500a6.500 6.500 0 0 0 13 0M12 18v3',
  micoff: 'M12 14.500a3 3 0 0 0 3-3v-6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3ZM5.500 11.500a6.500 6.500 0 0 0 13 0M12 18v3M4 3l16 18',
  pin: 'M9 3.500h6l-1 6 3.500 3.500h-11L10 9.500ZM12 13v7.500',
  copy: 'M9 9h10v11H9ZM5 15V4h10',
  whatsapp: 'M12 3a9 9 0 0 0-7.800 13.500L3 21l4.700-1.200A9 9 0 1 0 12 3Zm-3 4.600c.3 0 .600 0 .800.500l.700 1.600c.1.300 0 .500-.200.700l-.600.700c.700 1.300 1.700 2.200 3 2.800l.800-.900c.200-.200.400-.300.700-.200l1.600.800c.400.200.400.400.400.700-.100 1-1 1.700-1.900 1.700-3 0-6.800-3.400-6.900-6.700 0-1 .700-1.700 1.600-1.700Z',
  dots: 'M5 12h.01M12 12h.01M19 12h.01',
} as const;
export type IconName = keyof typeof PATHS;
const FILLED = new Set<IconName>(['heart', 'flame', 'send', 'pin', 'whatsapp']);
export const Icon = ({ name }: { name: IconName }) => (
  <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" fill={FILLED.has(name) ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={name === 'dots' ? 3 : 1.8} strokeLinecap="round" strokeLinejoin="round"><path d={PATHS[name]} /></svg>
);

// ---------- controls ----------
type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { kind?: 'main' | 'quiet' | 'danger' | 'ticket'; busy?: boolean };
export const Button = ({ kind = 'quiet', busy, className = '', children, disabled, ...rest }: BtnProps) => (
  <button type="button" {...rest} className={`btn ${kind} ${className}`} disabled={disabled || busy} aria-busy={busy || undefined}>{children}</button>
);
export const Field = ({ label, hint, error, children }: { label: string; hint?: ReactNode; error?: string | false | null; children: ReactNode }) => (
  <label className="field"><span className="label">{label}</span>{children}{error ? <span className="error" role="alert">{error}</span> : hint ? <span className="hint">{hint}</span> : null}</label>
);
export const Switch = ({ label, hint, checked, onChange, disabled }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) => (
  <label className="switch"><input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} /><span className="track" aria-hidden="true" /><span><b>{label}</b>{hint && <small>{hint}</small>}</span></label>
);
export const Notice = ({ kind = 'info', children }: { kind?: 'info' | 'bad' | 'good'; children: ReactNode }) => <div className={`notice ${kind}`} role={kind === 'bad' ? 'alert' : 'status'}>{children}</div>;
export const LiveTag = ({ children }: { children?: ReactNode }) => <span className="live-tag"><i />{children ?? t('En direct')}</span>;

export function Dialog({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} onClose={onClose} onClick={(e) => e.target === ref.current && onClose()}><div className="dialog-body"><h2>{title}</h2>{children}</div></dialog>;
}

export function CopyRow({ label, value, secret }: { label: string; value: string; secret?: boolean }) {
  const [shown, setShown] = useState(!secret);
  const [done, setDone] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const copy = async () => {
    try { await navigator.clipboard.writeText(value); } catch { setShown(true); setTimeout(() => { input.current?.select(); document.execCommand('copy'); }); }
    setDone(true); setTimeout(() => setDone(false), 1800);
  };
  return (
    <div className="copy-row"><span className="label">{label}</span>
      <div><input ref={input} readOnly aria-label={label} type={shown ? 'text' : 'password'} value={value} onFocus={(e) => e.target.select()} autoComplete="off" />
        {secret && <Button onClick={() => setShown(!shown)}>{shown ? t('Masquer') : t('Montrer')}</Button>}<Button onClick={copy}>{done ? t('Copié') : t('Copier')}</Button></div>
    </div>
  );
}

/** Countdown that follows the server clock, so a wrong clock on the phone does not matter. */
/** Who built the site. Dark on every background, so it is seen without shouting. */
export const Maker = () => (
  <a className="maker" href="https://albastos.vercel.app" target="_blank" rel="noopener" aria-label={`${t('Site réalisé par Bastos')}, albastos.vercel.app`}>
    <small>{t('Site réalisé par')}</small><i aria-hidden="true" /><span>albastos.vercel.app</span>
  </a>
);

export function useNow(offset = 0) {
  const [now, set] = useState(() => Date.now() + offset);
  useEffect(() => { const t = setInterval(() => set(Date.now() + offset), 1000); return () => clearInterval(t); }, [offset]);
  return now;
}

/** Hearts and reactions that float up over the picture. */
export function useFloaters() {
  const host = useRef<HTMLDivElement>(null);
  const add = useCallback((kind: string, n = 1) => {
    const el = host.current;
    if (!el || document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    for (let i = 0; i < Math.min(n, 6) && el.childElementCount < 60; i++) {
      const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      s.setAttribute('viewBox', '0 0 24 24');
      s.setAttribute('class', `floater f-${kind}`);
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', PATHS[kind as IconName] ?? PATHS.heart);
      s.append(p);
      s.style.cssText = `--x:${Math.round(Math.random() * 70)}px;--sway:${Math.round(Math.random() * 50 - 25)}px;--size:${26 + Math.round(Math.random() * 16)}px;--time:${2.2 + Math.random() * 1.2}s;animation-delay:${i * 90}ms`;
      s.addEventListener('animationend', () => s.remove());
      el.append(s);
    }
  }, []);
  return { host, add };
}

export const useTitle = (t: string) => useEffect(() => { document.title = t ? `${t} | Lion Story Live` : 'Lion Story Live'; }, [t]);
export const errorText = (e: unknown) => (e instanceof Error ? e.message : t('Un problème est survenu. Réessayez.'));
