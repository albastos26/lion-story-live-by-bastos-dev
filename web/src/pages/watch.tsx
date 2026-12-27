import { shownStatus } from '../../../shared/over.ts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, clock, when, type Concert } from '../api.ts';
import { Chat } from '../chat.tsx';
import { num, t, tn } from '../i18n.ts';
import { Cover } from '../mane.tsx';
import { LivePlayer, type Mode, type PlayerInfo } from '../player.ts';
import { KINDS, useRoom, type Counts, type Kind } from '../room.ts';
import { Button, Icon, Link, LiveTag, Notice, useFloaters, useNow, useTitle, type IconName } from '../ui.tsx';
import { Countdown } from './home.tsx';

const ICONS: Record<Kind, IconName> = { hearts: 'heart', claps: 'clap', flames: 'flame' };
const LABELS: Record<Kind, () => string> = { hearts: () => t('Envoyer un cœur'), claps: () => t('Envoyer un bravo'), flames: () => t('Envoyer un feu') };
const modes = (): [Mode, string, string][] => [
  ['auto', t('Automatique'), t('La meilleure image pour votre connexion')],
  ['high', t('Haute'), t('Image complète')],
  ['low', t('Économie de données'), t('Petite image, environ 0,2 Go par heure')],
  ['steady', t('Stable'), t('Quelques secondes plus tard, si internet est instable')],
];

export default function WatchPage({ id }: { id: string }) {
  const [concert, setConcert] = useState<{ c: Concert; offset: number } | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  useTitle(concert?.c.title ?? t('Le direct'));
  const load = useCallback(() => api('GET', `/api/concerts/${id}`).then((r) => setConcert({ c: r.concert, offset: r.now - Date.now() })).catch(setError), [id]);
  useEffect(() => { void load(); }, [load]);
  // A blocked access may be restored: then the room opens again without reloading the page.
  const blocked = concert?.c.access === 'blocked';
  useEffect(() => { if (!blocked) return; const timer = setInterval(load, 5000); return () => clearInterval(timer); }, [blocked, load]);
  if (error) return <main className="narrow"><Notice kind="bad">{error.message}</Notice><Link href="/">{t('Aller à l’accueil')}</Link></main>;
  if (!concert) return <main className="narrow"><p>{t('Chargement…')}</p></main>;
  const { c } = concert;
  if (!c.canWatch) return (
    <main className="split"><Cover concert={c} className="split-art" /><div className="split-body">
      <h1>{c.access === 'blocked' ? t('Accès bloqué') : c.access === 'replaced' ? t('Votre lien a été remplacé') : t('Il faut un accès validé')}</h1>
      <p className="lead">{c.title}<br />{when(c.startsAt).day}, {when(c.startsAt).time}</p>
      <p>{c.access === 'blocked' ? t('L’organisateur a bloqué cet accès. Contactez-le si c’est une erreur.') : c.access === 'replaced' ? t('Votre accès a été déplacé vers un nouveau lien. Ouvrez le dernier lien reçu.') : t('Ouvrez votre lien personnel dans ce navigateur, ou demandez votre accès.')}</p>
      {c.access === 'none' && (c.status === 'scheduled' || c.status === 'live') && <Link className="btn main" href={c.request ? `/attente/${c.request}` : `/billet/${id}`}>{c.request ? t('Suivre ma demande') : t('Demander mon accès')}</Link>}
    </div></main>
  );
  return <Room concert={c} offset={concert.offset} reload={load} />;
}

function Room({ concert: c, offset, reload }: { concert: Concert; offset: number; reload: () => void }) {
  const { host, add } = useFloaters();
  // Own taps are drawn at once, so the echo from the server is reduced by them.
  const mine = useRef<Counts>({ hearts: 0, claps: 0, flames: 0 });
  const { state: room, online, refused, send, react, setPlaying } = useRoom(c.id, false, (kind, n) => {
    const own = Math.min(mine.current[kind], n);
    mine.current[kind] -= own;
    if (n > own) add(ICONS[kind], n - own);
  });
  const [extra, setExtra] = useState<Counts>({ hearts: 0, claps: 0, flames: 0 });
  useEffect(() => setExtra({ ...mine.current }), [room.reactions]);
  const status = shownStatus(room.stream?.status ?? c.status, room.stream?.startsAt ?? c.startsAt, Date.now() + offset), live = status === 'live', ended = status === 'ended';
  useEffect(() => { if (status !== c.status) reload(); }, [status, c.status, reload]);
  // Blocked or replaced: load the page state again, which closes the room.
  useEffect(() => { if (refused) { reload(); const again = setInterval(reload, 3000); return () => clearInterval(again); } }, [refused, reload]);
  const tap = (k: Kind) => { if (!react(k)) return; mine.current[k]++; setExtra({ ...mine.current }); add(ICONS[k]); };
  const starts = when(room.stream?.startsAt ?? c.startsAt);
  return (
    <main className="watch">
      <div className="stage">
        {ended || refused ? <Replay concert={c} replay={refused ? 'none' : room.stream?.replay ?? c.replay} mark={room.you.mark} /> : <LiveStage concert={c} offset={offset} room={room} setPlaying={setPlaying} floaters={host} askAgain={() => send({ t: 'state' })} />}
      </div>
      <div className="under">
        <div className="under-title"><h1>{c.title}</h1><p>{live ? tn(room.viewers, '{n} personne regarde', '{n} personnes regardent') : ended ? t('Joué le {date}', { date: when(c.liveStartedAt ?? c.startsAt).short }) : `${starts.day}, ${starts.time}`}</p></div>
        {!ended && <div className="reactions">
          {KINDS.map((k) => <button type="button" key={k} className={`${k === 'hearts' ? 'heart-btn' : 'react-btn'} f-${ICONS[k]}`} onClick={() => tap(k)} disabled={!live || !online} aria-label={LABELS[k]()} title={LABELS[k]()}><Icon name={ICONS[k]} /><b>{num(room.reactions[k] + extra[k])}</b></button>)}
        </div>}
      </div>
      <Chat concertId={c.id} room={room} online={online} open />
    </main>
  );
}

/** Masked phone and order number over the picture. It moves, so it cannot simply be cropped away. */
function Mark({ text }: { text: string | null }) {
  const [at, setAt] = useState(0);
  useEffect(() => { const timer = setInterval(() => setAt((n) => n + 1), 12_000); return () => clearInterval(timer); }, []);
  const spots = [[8, 34], [54, 30], [22, 62], [58, 68], [36, 46], [10, 70], [48, 20]];
  const [left, top] = spots[at % spots.length];
  return text ? <span className="mark" aria-hidden="true" style={{ left: `${left}%`, top: `${top}%` }}>{text}</span> : null;
}

/** Full screen of the whole player, so the mark stays on the picture. iPhones only offer that for the bare video, so there the player fills the page instead. */
function useFull(box: React.RefObject<HTMLDivElement | null>) {
  const [filled, setFilled] = useState(false);
  useEffect(() => { document.documentElement.classList.toggle('no-scroll', filled); return () => document.documentElement.classList.remove('no-scroll'); }, [filled]);
  const toggle = () => {
    const el = box.current!;
    if (document.fullscreenElement) void document.exitFullscreen();
    else if (filled) setFilled(false);
    else if (el.requestFullscreen) void el.requestFullscreen().then(() => (screen.orientation as any)?.lock?.('landscape').catch(() => {})).catch(() => setFilled(true));
    else setFilled(true);
  };
  return { filled, toggle };
}

function LiveStage({ concert: c, offset, room, setPlaying, floaters, askAgain }: { askAgain: () => void; concert: Concert; offset: number; room: ReturnType<typeof useRoom>['state']; setPlaying: (on: boolean) => void; floaters: React.RefObject<HTMLDivElement | null> }) {
  const video = useRef<HTMLVideoElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const player = useRef<LivePlayer | null>(null);
  const [info, setInfo] = useState<PlayerInfo>({ state: 'waiting', needsTap: false, via: null, low: false, width: 0, height: 0, fps: 0 });
  const [mode, setMode] = useState<Mode>('auto');
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [menu, setMenu] = useState(false);
  const [idle, setIdle] = useState(false);
  const [paused, setPaused] = useState(false);
  const { filled, toggle: full } = useFull(box);
  const ask = useRef(askAgain);
  ask.current = askAgain;
  const now = useNow(offset);
  const stream = room.stream;
  const status = stream?.status ?? c.status;

  useEffect(() => {
    const p = new LivePlayer(video.current!, c.id, setInfo, () => ask.current());
    player.current = p;
    return () => { player.current = null; p.destroy(); };
  }, [c.id]);
  useEffect(() => { if (stream) player.current?.update(stream.status === 'live' ? stream : { ...stream, signal: false }); }, [stream]);
  const frame = status === 'live' && stream?.external?.frame ? stream.external.url : null;
  const playing = !!frame || info.state === 'playing';
  const startsAt = stream?.startsAt ?? c.startsAt;
  useEffect(() => { setPlaying(playing); return () => setPlaying(false); }, [playing, setPlaying]);
  // Keep the phone screen on during the show.
  useEffect(() => {
    if (!playing || !('wakeLock' in navigator)) return;
    let lock: WakeLockSentinel | null = null, off = false;
    const get = () => { if (!document.hidden) navigator.wakeLock.request('screen').then((l) => { if (off) void l.release(); else lock = l; }).catch(() => {}); };
    get(); document.addEventListener('visibilitychange', get);
    return () => { off = true; document.removeEventListener('visibilitychange', get); void lock?.release(); };
  }, [playing]);
  useEffect(() => {
    let t = 0;
    const wake = () => { setIdle(false); clearTimeout(t); t = window.setTimeout(() => setIdle(true), 3000); };
    const el = box.current!;
    wake();
    for (const e of ['pointermove', 'pointerdown', 'keydown']) el.addEventListener(e, wake);
    return () => { clearTimeout(t); for (const e of ['pointermove', 'pointerdown', 'keydown']) el.removeEventListener(e, wake); };
  }, []);
  const sound = () => { const v = video.current!; if (info.needsTap) return void player.current?.tap(); v.muted = !v.muted; };
  const live = status === 'live';
  const silent = muted || volume === 0 || info.needsTap;
  return (
    <div ref={box} className={`player ${idle && playing && !menu ? 'idle' : ''} ${filled ? 'filled' : ''}`} data-state={frame ? 'playing' : live ? info.state : status} data-via={frame ? 'frame' : info.via ?? ''}>
      <video ref={video} playsInline autoPlay onVolumeChange={(e) => { setMuted(e.currentTarget.muted); setVolume(e.currentTarget.volume); }} onPause={() => setPaused(true)} onPlay={() => setPaused(false)} disablePictureInPicture disableRemotePlayback onContextMenu={(e) => e.preventDefault()} aria-label={t('Vidéo en direct : {title}', { title: c.title })} />
      {frame && <iframe src={frame} title={t('Vidéo en direct : {title}', { title: c.title })} allow="autoplay; encrypted-media" referrerPolicy="strict-origin" />}
      {!playing && <div className="curtain">
        <Cover concert={c} />
        <div className="curtain-text">
          {!stream ? <p>{t('Ouverture des portes…')}</p>
            : status === 'cancelled' ? <h2>{t('Ce concert est annulé')}</h2>
              : !live ? <><h2>{startsAt > now ? t('Le direct commence dans') : t('Le groupe se prépare')}</h2>{startsAt > now ? <Countdown to={startsAt} now={now} /> : <p>{t('Restez sur cette page. L’image arrive toute seule.')}</p>}</>
                : info.state === 'reconnecting' ? <><h2>{t('Un instant')}</h2><p>{t('L’image est coupée. Nous nous reconnectons, vous n’avez rien à faire.')}</p></>
                  : <h2>{t('Lever de rideau…')}</h2>}
        </div>
      </div>}
      <Mark text={playing ? room.you.mark : null} />
      <div ref={floaters} className="floaters" aria-hidden="true" />
      {playing && !frame && info.needsTap && <button type="button" className="btn main tap-sound" onClick={() => player.current?.tap()}><Icon name="silent" /> {t('Activer le son')}</button>}
      {playing && !frame && paused && !info.needsTap && <button type="button" className="btn main tap-sound" onClick={() => video.current?.play()}>{t('Continuer')}</button>}
      {live && <div className="player-top"><LiveTag /><span className="count"><Icon name="people" />{room.viewers}</span></div>}
      {live && <div className="player-bar">
        {!frame && <><button type="button" onClick={sound} aria-label={silent ? t('Activer le son') : t('Couper le son')}><Icon name={silent ? 'silent' : 'sound'} /></button>
        <input type="range" min="0" max="1" step="0.05" value={silent ? 0 : volume} aria-label={t('Volume')} onChange={(e) => { const v = video.current!; v.volume = +e.target.value; v.muted = +e.target.value === 0; if (info.needsTap) void player.current?.tap(); }} /></>}
        <span className="time">{stream?.startedAt ? clock((now - stream.startedAt) / 1000) : ''}</span>
        {!stream?.external && <button type="button" onClick={() => setMenu(!menu)} aria-label={t('Qualité de l’image')} aria-expanded={menu}><Icon name="gear" /></button>}
        <button type="button" onClick={full} aria-label={t('Plein écran')}><Icon name="full" /></button>
      </div>}
      {menu && <div className="quality" role="group" aria-label={t('Qualité de l’image')}>
        {modes().filter(([m]) => (m !== 'low' || stream?.low) && (m !== 'steady' || stream?.hls)).map(([m, label, hint]) => <button type="button" key={m} aria-pressed={mode === m} onClick={() => { setMode(m); player.current?.setMode(m); setMenu(false); }}><b>{label}</b><small>{hint}</small></button>)}
        {playing && <p>{t('En ce moment : {w} × {h}', { w: info.width, h: info.height })}, {info.via === 'webrtc' ? t('presque sans délai') : t('quelques secondes de délai')}</p>}
      </div>}
    </div>
  );
}

function Replay({ concert: c, replay, mark }: { concert: Concert; replay: string; mark: string | null }) {
  const box = useRef<HTMLDivElement>(null);
  const { filled, toggle } = useFull(box);
  const [parts, setParts] = useState<{ part: number; seconds: number; url: string }[]>([]);
  const [at, setAt] = useState(0);
  const [auto, setAuto] = useState(false);
  useEffect(() => { if (replay === 'ready') api('GET', `/api/concerts/${c.id}/replay`).then((r) => setParts(r.parts)).catch(() => {}); }, [c.id, replay]);
  if (!parts.length || replay !== 'ready') return <div className="player" data-state="ended"><div className="curtain"><Cover concert={c} /><div className="curtain-text"><h2>{t('Le concert est terminé')}</h2><p>{replay === 'processing' ? t('La vidéo se prépare. Elle apparaît ici toute seule.') : t('Merci d’avoir été avec nous.')}</p></div></div></div>;
  return (
    <div ref={box} className={`player replay ${filled ? 'filled' : ''}`} data-state="replay">
      <video key={at} src={parts[at].url} controls playsInline autoPlay={auto} preload="metadata" controlsList="nodownload nofullscreen noremoteplayback" disablePictureInPicture onContextMenu={(e) => e.preventDefault()} onEnded={() => { if (at + 1 < parts.length) { setAuto(true); setAt(at + 1); } }} aria-label={t('Revoir : {title}', { title: c.title })} />
      <Mark text={mark} />
      <button type="button" className="replay-full" onClick={toggle} aria-label={t('Plein écran')}><Icon name="full" /></button>
      {parts.length > 1 && <div className="parts">{parts.map((p, i) => <Button key={p.part} aria-pressed={i === at} onClick={() => { setAuto(true); setAt(i); }}>{t('Partie {n}', { n: p.part })}, {clock(p.seconds)}</Button>)}</div>}
    </div>
  );
}
