import { useCallback, useEffect, useRef, useState } from 'react';
import { address } from '../address.ts';
import { api, clock, when, type Health, type StudioConcert } from '../api.ts';
import { audioWish, cameraProblem, listDevices, meter, videoWish, type Devices } from '../capture.ts';
import { Chat } from '../chat.tsx';
import { num, t } from '../i18n.ts';
import { LivePlayer, type PlayerInfo } from '../player.ts';
import { PRESETS, Publisher, type Preset, type PublishState, type SendStats } from '../publisher.ts';
import { useRoom } from '../room.ts';
import { Button, CopyRow, Dialog, errorText, Field, Icon, Link, LiveTag, navigate, Notice, Switch, useNow, useSession, useTitle } from '../ui.tsx';
import { ConcertForm } from './concert-form.tsx';
import { AccessList } from './studio-access.tsx';
import { OrganizerOnly, statusName } from './studio-list.tsx';
import { Statistics } from './studio-stats.tsx';

const TABS = ['direct', 'acces', 'statistiques', 'reglages'] as const;
type Tab = (typeof TABS)[number];

export default function StudioShow({ id }: { id: string }) {
  return <OrganizerOnly><Show id={id} /></OrganizerOnly>;
}

function Show({ id }: { id: string }) {
  const [c, setC] = useState<StudioConcert | null>(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<Tab>(() => (TABS.find((x) => x === address.tab()) ?? 'direct'));
  const go = (x: Tab) => { setTab(x); address.setTab(x); };
  const { site } = useSession();
  const names: Record<Tab, string> = { direct: t('Direct'), acces: t('Accès'), statistiques: t('Statistiques'), reglages: t('Réglages') };
  useTitle(c ? `Studio : ${c.title}` : 'Studio');
  const load = useCallback(() => api('GET', `/api/studio/concerts/${id}`).then((r) => setC(r.concert)).catch((e) => setError(e.message)), [id]);
  useEffect(() => { void load(); }, [load]);
  const { state: room, online } = useRoom(id, true);
  const status = room.stream?.status;
  useEffect(() => { if (status) void load(); }, [status, room.stream?.replay, load]);
  const now = useNow();
  if (!c) return <main className="narrow">{error ? <Notice kind="bad">{error}</Notice> : <p>{t('Chargement…')}</p>}</main>;
  const live = c.status === 'live';
  return (
    <main className="studio">
      <div className="studio-head">
        <Link href="/studio" className="back">{t('Tous les concerts')}</Link>
        <h1>{c.title}</h1>
        <p className="studio-state">{live ? <><LiveTag /> <span>{clock((now - (c.liveStartedAt ?? now)) / 1000)}</span><span><Icon name="people" /> {room.viewers}</span></> : statusName(c.status)}</p>
      </div>
      <div className="tabs" role="tablist">{TABS.map((x) => <button type="button" role="tab" key={x} aria-selected={tab === x} onClick={() => go(x)}>{names[x]}{x === 'acces' && room.waiting > 0 && <span className="badge">{num(room.waiting)}</span>}</button>)}</div>
      {/* The desk stays mounted while other tabs are open, so the broadcast never stops. */}
      <div hidden={tab !== 'direct'}>{site.video === 'local' || site.video === 'realtime' ? <Desk c={c} setC={setC} room={room} online={online} visible={tab === 'direct'} /> : <OutsideDesk c={c} setC={setC} room={room} online={online} visible={tab === 'direct'} />}</div>
      {tab === 'statistiques' && <Statistics id={id} live={live} />}
      {tab === 'acces' && <AccessList c={c} changedAt={room.accessesAt} />}
      {tab === 'reglages' && <div className="panel form-panel"><ConcertForm key={c.status} concert={c} onSaved={setC} onDeleted={() => navigate('/studio')} /></div>}
    </main>
  );
}

type RoomView = ReturnType<typeof useRoom>['state'];

function Desk({ c, setC, room, online, visible }: { c: StudioConcert; setC: (c: StudioConcert) => void; room: RoomView; online: boolean; visible: boolean }) {
  const [source, setSource] = useState<'camera' | 'obs'>('camera');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [ending, setEnding] = useState(false);
  const [obsFps, setObsFps] = useState<number | null>(null);
  const live = c.status === 'live';
  const health = room.health;
  const { site } = useSession(), outside = site.video === 'realtime';

  // ----- camera on this device -----
  const preview = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [devices, setDevices] = useState<Devices>({ cameras: [], mics: [] });
  const [pick, setPick] = useState({ camera: '', mic: '', facing: 'environment' as 'environment' | 'user' });
  const [preset, setPreset] = useState<Preset>('720');
  const [music, setMusic] = useState(true);
  const [dataSaver, setDataSaver] = useState(true);
  const [muted, setMuted] = useState(false);
  const [pub, setPub] = useState<{ state: PublishState; reason: string }>({ state: 'idle', reason: '' });
  const [sent, setSent] = useState<SendStats | null>(null);
  const publisher = useRef<Publisher | null>(null);
  useEffect(() => {
    const p = new Publisher(c.id, (state, reason) => setPub({ state, reason }), setSent);
    p.online = outside;
    publisher.current = p;
    return () => { p.stop(); boardRef.current.forEach((b) => b.track.stop()); streamRef.current?.getTracks().forEach((t) => t.stop()); streamRef.current = null; };
  }, [c.id, outside]);
  const sending = pub.state === 'connecting' || pub.state === 'live' || pub.state === 'reconnecting';
  useEffect(() => { if (health) publisher.current?.serverSees(health.online, health.sourceId); }, [health]);
  useEffect(() => { if (preview.current && preview.current.srcObject !== stream) preview.current.srcObject = stream; }, [stream, source]);
  useEffect(() => { if (health?.online && health.source === 'rtmp' && !stream) setSource('obs'); }, [health?.online, health?.source, stream]);
  // The show ended (here or in another window): stop sending.
  useEffect(() => { if (c.status === 'ended') publisher.current?.stop(); }, [c.status]);
  useEffect(() => {
    if (!sending) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [sending]);
  // Phones switch the screen off after a while, which would stop the camera.
  useEffect(() => {
    if (!stream || !('wakeLock' in navigator)) return;
    let lock: WakeLockSentinel | null = null, off = false;
    const get = () => { if (!document.hidden) navigator.wakeLock.request('screen').then((l) => { if (off) void l.release(); else lock = l; }).catch(() => {}); };
    get(); document.addEventListener('visibilitychange', get);
    return () => { off = true; document.removeEventListener('visibilitychange', get); void lock?.release(); };
  }, [stream]);

  const adopt = (s: MediaStream) => {
    streamRef.current = s; setStream(s);
    for (const track of s.getTracks()) { const { kind } = track; track.onended = () => setError(kind === 'video' ? t('La caméra a été débranchée. Choisissez-en une autre, le concert reste ouvert.') : t('Le micro a été débranché. Choisissez-en un autre, le concert reste ouvert.')); }
  };
  const openCamera = async () => {
    setError(''); setBusy(true);
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: videoWish(preset, { id: pick.camera || undefined, facing: pick.facing }), audio: audioWish(pick.mic || undefined, music) });
      adopt(s);
      setDevices(await listDevices());
      setPick((p) => ({ ...p, camera: s.getVideoTracks()[0]?.getSettings().deviceId ?? '', mic: s.getAudioTracks()[0]?.getSettings().deviceId ?? '' }));
    } catch (e) { setError(cameraProblem(e)); }
    setBusy(false);
  };
  /** Swaps one track in the preview and in the running show. */
  const swap = async (kind: 'video' | 'audio', wish: MediaTrackConstraints) => {
    const old = streamRef.current;
    if (!old) return;
    setError('');
    const before = kind === 'video' ? old.getVideoTracks() : old.getAudioTracks();
    // Many phones can only open one camera at a time, so the old one has to close first.
    before.forEach((t) => { t.onended = null; t.stop(); });
    try {
      const got = await navigator.mediaDevices.getUserMedia({ [kind]: wish });
      const track = got.getTracks()[0];
      if (kind === 'audio') track.enabled = !muted;
      adopt(new MediaStream([track, ...old.getTracks().filter((t) => t.kind !== kind)]));
      await publisher.current?.replaceTrack(track);
      return track;
    } catch (e) { setError(cameraProblem(e)); }
  };
  const flip = async () => {
    const list = devices.cameras;
    const facing = pick.facing === 'environment' ? 'user' as const : 'environment' as const;
    const phone = streamRef.current?.getVideoTracks()[0]?.getSettings().facingMode;
    const next = list[(list.findIndex((d) => d.deviceId === pick.camera) + 1) % Math.max(1, list.length)];
    const t = await swap('video', videoWish(preset, phone ? { facing } : { id: next?.deviceId }));
    if (t) setPick({ ...pick, facing, camera: t.getSettings().deviceId ?? '' });
  };
  const mute = () => { streamRef.current?.getAudioTracks().forEach((t) => (t.enabled = muted)); setMuted(!muted); };
  // ----- several cameras on this computer: all stay open, one of them is on air -----
  const [board, setBoard] = useState<BoardCamera[]>([]);
  const boardRef = useRef<BoardCamera[]>([]);
  boardRef.current = board;
  const openBoard = async () => {
    setBusy(true); setError('');
    const current = streamRef.current?.getVideoTracks()[0], found: BoardCamera[] = [], failed: string[] = [];
    const list = (await listDevices()).cameras.slice(0, 4);
    for (const d of list) {
      if (current && d.deviceId === current.getSettings().deviceId) { found.push({ id: d.deviceId, label: d.label, track: current }); continue; }
      try { found.push({ id: d.deviceId, label: d.label, track: (await navigator.mediaDevices.getUserMedia({ video: videoWish(preset, { id: d.deviceId }) })).getVideoTracks()[0] }); } catch { failed.push(d.label || d.deviceId); }
    }
    setBoard(found);
    if (failed.length) setError(t('Ces caméras ne s’ouvrent pas : {list}. Branchez chaque carte sur sa propre prise USB, et fermez les autres logiciels.', { list: failed.join(', ') }));
    setBusy(false);
  };
  /** A clean cut: the new camera is already running, so viewers see no gap. */
  const cut = async (b: BoardCamera) => {
    const now = streamRef.current;
    if (!now || b.track.readyState !== 'live') return;
    const last = boardRef.current.find((x) => x.track === now.getVideoTracks()[0]), sentBefore = await publisher.current?.frames();
    const show = async (x: BoardCamera) => { adopt(new MediaStream([x.track, ...now.getAudioTracks()])); setPick((p) => ({ ...p, camera: x.id })); await publisher.current?.replaceTrack(x.track); };
    setError('');
    await show(b);
    if (sentBefore == null || !last || last === b) return;
    // Some capture cards show a preview but deliver nothing to send. Then go back before viewers are lost.
    await new Promise((ok) => setTimeout(ok, 1200));
    const after = await publisher.current?.frames();
    if (after != null && after - sentBefore < 3 && streamRef.current?.getVideoTracks()[0] === b.track) { await show(last); setError(t('La caméra « {name} » n’envoie pas d’image. Retour à la précédente.', { name: b.label })); }
  };
  const closeBoard = () => { const on = streamRef.current?.getVideoTracks()[0]; board.forEach((b) => { if (b.track !== on) b.track.stop(); }); setBoard([]); };
  useEffect(() => {
    if (board.length < 2) return;
    const key = (e: KeyboardEvent) => { if (!(e.target as Element).closest?.('input, textarea, select') && board[+e.key - 1]) void cut(board[+e.key - 1]); };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  });
  const closeCamera = () => { boardRef.current.forEach((b) => b.track.stop()); setBoard([]); streamRef.current?.getTracks().forEach((t) => { t.onended = null; t.stop(); }); streamRef.current = null; setStream(null); };

  const goLive = async () => {
    setError(''); setBusy(true);
    // A finished show has to be opened again before the server accepts a camera for it.
    const open = async () => setC((await api('POST', `/api/studio/concerts/${c.id}/start`, {})).concert);
    try {
      if (c.status === 'ended') await open();
      if ((source === 'camera' || outside) && !publisher.current!.active) await publisher.current!.start(streamRef.current!, { bitrate: PRESETS[preset].bitrate, dataSaver });
      if (c.status === 'scheduled') await open();
    } catch (e) { setError(errorText(e)); if (c.status === 'scheduled') publisher.current?.stop(); }
    setBusy(false);
  };
  const end = async () => {
    setBusy(true); setEnding(false);
    try { setC((await api('POST', `/api/studio/concerts/${c.id}/end`, {})).concert); publisher.current?.stop(); } catch (e) { setError(errorText(e)); }
    setBusy(false);
  };
  const canStart = c.status === 'scheduled' || c.status === 'ended';
  const obsReady = source === 'obs' && !!health?.online;
  const elsewhere = live && !sending && !!health?.online;
  const mustSend = (source === 'camera' || outside) && !!stream && !sending;

  return (
    <div className="desk">
      <div className="monitor-col">
        <div className={`monitor ${live ? 'on-air' : ''}`}>
          {source === 'camera' || outside ? <>
            <video ref={preview} autoPlay playsInline muted className={pick.facing === 'user' && stream?.getVideoTracks()[0]?.getSettings().facingMode === 'user' ? 'mirror' : ''} aria-label={t('Aperçu de la caméra')} />
            {!stream && <div className="monitor-empty"><h2>{elsewhere ? t('Une autre caméra envoie l’image') : live ? t('Le direct est ouvert sans caméra') : t('Utilisez la caméra de ce téléphone ou de cet ordinateur')}</h2><p>{elsewhere ? t('Les spectateurs la voient en ce moment. Vous pouvez prendre le relais avec cet appareil.') : live ? t('Allumez la caméra pour continuer. En attendant, les spectateurs voient « Un instant ».') : t('Vous voyez d’abord un aperçu. Rien n’est envoyé avant « Passer en direct ».')}</p><Button kind="main" busy={busy} onClick={openCamera}>{elsewhere ? t('Utiliser cette caméra') : t('Allumer la caméra')}</Button></div>}
          </> : <ObsMonitor concertId={c.id} health={health} room={room} visible={visible} onFps={setObsFps} />}
          {live && <LiveTag>{pub.state === 'reconnecting' || (health && !health.online) ? t('En direct, sans image') : t('En direct')}</LiveTag>}
        </div>
        {(source === 'camera' || outside) && stream && <div className="monitor-tools">
          <Meter stream={stream} muted={muted} />
          <Button onClick={mute} aria-pressed={muted}><Icon name={muted ? 'micoff' : 'mic'} />{muted ? t('Rétablir le son') : t('Couper le son')}</Button>
          {!board.length && <Button onClick={flip} disabled={devices.cameras.length < 2}><Icon name="flip" />{t('Changer de caméra')}</Button>}
          {devices.cameras.length > 1 && <Button busy={busy} aria-pressed={board.length > 0} onClick={() => (board.length ? closeBoard() : void openBoard())}>{board.length ? t('Fermer la régie') : t('Régie multi-caméras')}</Button>}
          {!sending && <Button onClick={closeCamera}>{t('Éteindre')}</Button>}
        </div>}

        {board.length > 0 && <div className="board" role="group" aria-label={t('Régie multi-caméras')}>{board.map((b, i) => <Tile key={b.id} b={b} n={i + 1} on={stream?.getVideoTracks()[0] === b.track} onClick={() => cut(b)} />)}</div>}

        {error && <Notice kind="bad">{error}</Notice>}
        {pub.state === 'reconnecting' && <Notice kind="bad">{t('La connexion est coupée. Elle revient toute seule, gardez cette page ouverte.')}</Notice>}
        {pub.state === 'taken_over' && <Notice>{t('Une autre caméra a pris le relais, celle-ci n’envoie plus. Appuyez sur « Envoyer cette caméra » pour reprendre.')}</Notice>}
        {pub.state === 'refused' && <Notice kind="bad">{t('Le serveur a arrêté cette caméra.')} {pub.reason}</Notice>}
        <StateNotices c={c} />

        <div className="go-row">
          {!live && canStart && <Button kind="main" className="go" busy={busy} disabled={c.replay === 'processing' || (source === 'camera' || outside ? !stream : !obsReady && c.status !== 'ended')} onClick={goLive}>{busy && stream ? t('Connexion…') : c.status === 'ended' ? t('Reprendre le direct') : t('Passer en direct')}</Button>}
          {live && mustSend && <Button kind="main" className="go" busy={busy} onClick={goLive}>{t('Envoyer cette caméra')}</Button>}
          {live && <Button kind="danger" className="go" busy={busy} onClick={() => setEnding(true)}>{t('Terminer le direct')}</Button>}
          {!live && canStart && <p className="hint">{source === 'camera' || outside ? (stream ? t('Les spectateurs vous voient dès que vous appuyez.') : t('Allumez d’abord la caméra.')) : obsReady ? t('L’image arrive. Appuyez pour ouvrir le direct aux spectateurs.') : t('Lancez d’abord la diffusion dans OBS. Le bouton s’active quand l’image arrive.')}</p>}
        </div>

        <TimeRow c={c} setC={setC} />
        <HealthPanel health={health} sent={sent} live={live} fps={obsFps} />

        <div className="panel">
          <div className="seg" role="group" aria-label={t('D’où vient l’image')}>
            <button type="button" aria-pressed={source === 'camera'} onClick={() => setSource('camera')}>{t('Cet appareil')}</button>
            <button type="button" aria-pressed={source === 'obs'} disabled={sending && !outside} onClick={() => { if (!outside) closeCamera(); setSource('obs'); }}>{outside ? t('Brancher une Canon ou OBS') : t('OBS ou caméra pro')}</button>
          </div>
          {source === 'camera' ? <div className="stack">
            <div className="two">
              <Field label={t('Caméra')}><select value={pick.camera} disabled={!stream || board.length > 0} onChange={async (e) => { const camera = e.target.value; if (await swap('video', videoWish(preset, { id: camera }))) setPick({ ...pick, camera }); }}>{devices.cameras.length ? devices.cameras.map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || `${t('Caméra')} ${i + 1}`}</option>) : <option value="">{t('Allumez la caméra pour choisir')}</option>}</select></Field>
              <Field label={t('Micro')}><select value={pick.mic} disabled={!stream} onChange={async (e) => { const mic = e.target.value; if (await swap('audio', audioWish(mic, music))) setPick({ ...pick, mic }); }}>{devices.mics.length ? devices.mics.map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || `${t('Micro')} ${i + 1}`}</option>) : <option value="">{t('Allumez la caméra pour choisir')}</option>}</select></Field>
            </div>
            <Field label={t('Qualité de l’image')} hint={sending ? t('Se change quand la caméra n’envoie pas.') : undefined}><select value={preset} disabled={sending || board.length > 0} onChange={async (e) => { const p = e.target.value as Preset; setPreset(p); if (streamRef.current) await swap('video', videoWish(p, { id: pick.camera || undefined, facing: pick.facing })); }}>{Object.entries(PRESETS).map(([k, p]) => <option key={k} value={k}>{t(p.label)}</option>)}</select></Field>
            <Switch label={t('Son de concert')} hint={t('Garde tout le son du groupe. À couper pour parler dans une salle bruyante.')} checked={music} onChange={(v) => { setMusic(v); void swap('audio', audioWish(pick.mic || undefined, v)); }} />
            {!outside && <Switch label={t('Envoyer aussi une petite image')} hint={t('Pour les spectateurs qui ont peu de données. Ajoute environ 0,5 Mbit/s en envoi.')} checked={dataSaver} disabled={sending} onChange={setDataSaver} />}
          </div> : outside ? <CableHelp /> : <ObsHelp c={c} setC={setC} />}
        </div>
      </div>

      <div className="chat-col">
        <ChatControls c={c} room={room} />
        <Chat concertId={c.id} room={room} online={online} studio open={visible} />
      </div>
      {ending && <EndDialog c={c} onEnd={end} onClose={() => setEnding(false)} />}
    </div>
  );
}

interface BoardCamera { id: string; label: string; track: MediaStreamTrack }
function Tile({ b, n, on, onClick }: { b: BoardCamera; n: number; on: boolean; onClick: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => { video.current!.srcObject = new MediaStream([b.track]); }, [b.track]);
  return <button type="button" className="tile" aria-pressed={on} onClick={onClick}><video ref={video} autoPlay playsInline muted /><span><b>{n}</b> {b.label || `${t('Caméra')} ${n}`}</span></button>;
}

/** How a camcorder reaches the Studio: over HDMI and a small USB adapter it becomes an ordinary camera for the browser. */
function CableHelp() {
  return (
    <div className="stack">
      <h3>{t('Canon VIXIA HF G50 vers ce PC')}</h3>
      <ol className="plain">
        <li>{t('Branchez la caméra sur le secteur. Sur batterie, elle s’éteint après 5 minutes.')}</li>
        <li>{t('Sortie HDMI OUT de la caméra (prise mini-HDMI), câble mini-HDMI vers HDMI, carte de capture USB, PC. Le câble USB de la caméra seul ne suffit pas.')}</li>
        <li>{t('Dans le menu de la caméra, Display Setup : mettez « Output Onscreen Displays » sur Off, pour cacher les textes.')}</li>
        <li>{t('Allumez la caméra en mode prise de vue, puis « Allumer la caméra » ici, et choisissez la carte de capture dans la liste Caméra (souvent « USB Video »).')}</li>
        <li>{t('Pour le son : choisissez la carte de capture dans Micro, ou mieux, la sortie de la table de mixage.')}</li>
      </ol>
      <p>{t('Deux ou trois caméras : une carte de capture par caméra, puis « Régie multi-caméras ». Un clic, ou les touches 1 à 4, change l’image à l’antenne sans coupure.')}</p>
      <details><summary>{t('Avec OBS (titres, logos, scènes)')}</summary><p>{t('Dans OBS, cliquez sur « Démarrer la caméra virtuelle ». Ici, choisissez « OBS Virtual Camera » dans la liste Caméra.')}</p></details>
    </div>
  );
}

function EndDialog({ c, onEnd, onClose }: { c: StudioConcert; onEnd: () => void; onClose: () => void }) {
  return <Dialog title={t('Terminer le direct pour tous ?')} onClose={onClose}><p>{t('La vidéo, le chat et les demandes d’accès se ferment.')}{c.replayEnabled ? ` ${t('La rediffusion se prépare ensuite.')}` : ''} {t('Si c’est une erreur, vous pourrez reprendre.')}</p><div className="row"><Button kind="danger" onClick={onEnd}>{t('Terminer le direct')}</Button><Button onClick={onClose}>{t('Continuer le concert')}</Button></div></Dialog>;
}

function StateNotices({ c }: { c: StudioConcert }) {
  const watch = <Link href={`/live/${c.id}`}>{t('La regarder')}</Link>;
  if (c.status === 'draft') return <Notice>{t('Ce concert est un brouillon. Mettez-le sur « Annoncé » dans les réglages avant le direct.')}</Notice>;
  if (c.status === 'cancelled') return <Notice>{t('Ce concert est annulé. Mettez-le sur « Annoncé » dans les réglages pour le reprendre.')}</Notice>;
  if (c.status !== 'ended') return null;
  return <Notice kind="good">{t('Le concert est terminé.')} {c.replay === 'processing' ? t('L’enregistrement se prépare.') : c.replay === 'ready' ? <>{c.replayEnabled ? t('L’enregistrement est prêt et visible par les spectateurs.') : t('L’enregistrement est prêt, mais caché aux spectateurs.')} {watch}</> : c.replay === 'failed' ? t('L’enregistrement n’a pas pu être préparé, mais le fichier brut reste dans le dossier des données.') : t('Il n’y a pas d’enregistrement.')}</Notice>;
}

/** Start time, 15 minutes later, and back to the countdown. */
function TimeRow({ c, setC }: { c: StudioConcert; setC: (c: StudioConcert) => void }) {
  const [error, setError] = useState('');
  const [ask, setAsk] = useState(false);
  const post = async (what: string) => { setAsk(false); try { setC((await api('POST', `/api/studio/concerts/${c.id}/${what}`, {})).concert); setError(''); } catch (e) { setError(errorText(e)); } };
  const over = c.status === 'live' || c.status === 'ended';
  if (c.status === 'cancelled') return null;
  return (
    <div className="panel time-row">
      <p>{over ? t('Pour revenir au compte à rebours et couper l’image chez les spectateurs :') : <><b>{when(c.startsAt).day}</b>, {when(c.startsAt).time}</>}</p>
      {over ? <Button disabled={c.replay === 'processing'} onClick={() => setAsk(true)}>{t('Remettre sur « Avant »')}</Button> : <Button onClick={() => post('postpone')}>{t('Repousser de 15 minutes')}</Button>}
      {error && <Notice kind="bad">{error}</Notice>}
      {ask && <Dialog title={t('Revenir avant le direct ?')} onClose={() => setAsk(false)}><p>{t('Les spectateurs restent dans la salle, mais l’image s’arrête jusqu’au prochain départ.')}</p><div className="row"><Button kind="danger" onClick={() => post('back')}>{t('Revenir avant le direct')}</Button><Button onClick={() => setAsk(false)}>{t('Annuler')}</Button></div></Dialog>}
    </div>
  );
}

/** The desk when Cloudflare, Upstream or another service carries the picture: OBS sends there, this page opens and closes the show. */
function OutsideDesk({ c, setC, room, online, visible }: { c: StudioConcert; setC: (c: StudioConcert) => void; room: RoomView; online: boolean; visible: boolean }) {
  const { site } = useSession();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [ending, setEnding] = useState(false);
  const [signal, setSignal] = useState<{ ok: boolean; message: string } | null>(null);
  const live = c.status === 'live', frame = room.stream?.external?.frame ? room.stream.external.url : null;
  const run = async (what: 'start' | 'end') => { setBusy(true); setEnding(false); setError(''); try { setC((await api('POST', `/api/studio/concerts/${c.id}/${what}`, {})).concert); } catch (e) { setError(errorText(e)); } setBusy(false); };
  const test = async () => { setBusy(true); setSignal(null); try { setSignal(await api('GET', `/api/studio/concerts/${c.id}/signal`)); setError(''); } catch (e) { setError(errorText(e)); } setBusy(false); };
  const name = { cloudflare: 'Cloudflare Stream', upstream: 'Upstream', hls: t('l’adresse .m3u8'), local: '', realtime: '' }[site.video];
  return (
    <div className="desk">
      <div className="monitor-col">
        <div className={`monitor ${live ? 'on-air' : ''}`}>
          {frame ? <iframe className="monitor-frame" src={frame} title={t('Image du direct')} allow="autoplay; encrypted-media" referrerPolicy="strict-origin" />
            : live ? <ObsMonitor concertId={c.id} health={null} room={room} visible={visible} onFps={noop} />
              : <div className="monitor-empty"><h2>{t('L’image vient de {name}', { name })}</h2><p>{t('Lancez OBS vers ce service, puis testez le signal. L’image apparaît ici pendant le direct.')}</p></div>}
          {live && <LiveTag />}
        </div>
        {error && <Notice kind="bad">{error}</Notice>}
        {signal && <Notice kind={signal.ok ? 'good' : 'bad'}>{signal.message}</Notice>}
        <StateNotices c={c} />
        <div className="go-row">
          {live ? <Button kind="danger" className="go" busy={busy} onClick={() => setEnding(true)}>{t('Terminer le direct')}</Button>
            : (c.status === 'scheduled' || c.status === 'ended') && <Button kind="main" className="go" busy={busy} onClick={() => run('start')}>{c.status === 'ended' ? t('Reprendre le direct') : t('Passer en direct')}</Button>}
          <Button busy={busy} onClick={test}>{t('Tester le signal vidéo')}</Button>
        </div>
        <TimeRow c={c} setC={setC} />
        <div className="panel stack"><h2>{t('Réglages d’OBS')}</h2><p>{t('Débit constant (CBR), image clé toutes les 2 secondes, et RTMPS si le service le propose. L’adresse et la clé se trouvent chez {name}.', { name })}</p>
          <p className="hint">{t('Ne diffusez pas en même temps sur YouTube : le concert y serait gratuit.')}</p>
          {site.video === 'cloudflare' && <p className="hint">{t('Une adresse vidéo déjà donnée reste utilisable jusqu’à 6 heures, même après un blocage.')}</p>}
          {site.video === 'hls' && <p className="hint">{t('Protection faible : cette adresse peut être partagée.')}</p>}
        </div>
      </div>
      <div className="chat-col"><ChatControls c={c} room={room} /><Chat concertId={c.id} room={room} online={online} studio open={visible} /></div>
      {ending && <EndDialog c={c} onEnd={() => run('end')} onClose={() => setEnding(false)} />}
    </div>
  );
}
const noop = () => {};

function Meter({ stream, muted }: { stream: MediaStream; muted: boolean }) {
  const bar = useRef<HTMLDivElement>(null);
  const [word, setWord] = useState('');
  useEffect(() => {
    let hold = -100, loud = 0, last = 0;
    return meter(stream, (peak, rms) => {
      hold = Math.max(peak, hold - 1.2);
      const pct = (d: number) => Math.max(0, Math.min(100, ((d + 60) / 60) * 100));
      bar.current?.style.setProperty('--level', `${pct(rms)}%`);
      bar.current?.style.setProperty('--peak', `${pct(hold)}%`);
      if (peak > -1) loud = Date.now();
      if (Date.now() - last > 500) { last = Date.now(); setWord(Date.now() - loud < 2000 ? 'loud' : hold < -50 ? 'none' : hold < -30 ? 'quiet' : 'good'); }
    });
  }, [stream]);
  const label = muted ? t('Son coupé') : { loud: t('Trop fort'), none: t('Pas de son'), quiet: t('Faible'), good: t('Bien') }[word] ?? '';
  return <div className="meter" data-word={muted ? 'muted' : word}><div ref={bar} className="meter-bar" role="img" aria-label={`${t('Niveau du son')} : ${label}`} /><span>{label}</span></div>;
}

function HealthPanel({ health: h, sent, live, fps }: { fps: number | null; health: Health | null; sent: SendStats | null; live: boolean }) {
  const lossPct = sent?.lossPct ?? (h?.packetsLost != null && h.packetsReceived ? Math.round((h.packetsLost / (h.packetsLost + h.packetsReceived)) * 1000) / 10 : null);
  const kbps = h?.online ? h.bitrateKbps : 0;
  const verdict = !h ? [t('Connexion au serveur…'), 'idle'] : !h.engine ? [t('Le système vidéo redémarre'), 'bad'] : !h.online ? (live ? [t('Aucune image n’arrive au serveur'), 'bad'] : [t('Prêt. Rien n’est envoyé pour le moment'), 'idle'])
    : lossPct !== null && lossPct > 5 ? [t('Connexion faible, une partie de l’image se perd'), 'bad'] : sent?.limitedBy === 'bandwidth' && sent.age < 15 ? [t('Bonne connexion, l’image devient plus nette'), 'good'] : sent?.limitedBy === 'bandwidth' ? [t('Internet est lent, l’image a été réduite'), 'warn'] : sent?.limitedBy === 'cpu' ? [t('Cet appareil est très occupé, l’image a été réduite'), 'warn'] : [t('Bonne connexion'), 'good'];
  const item = (label: string, value: string | null) => <div><dt>{label}</dt><dd>{value ?? t('Non disponible')}</dd></div>;
  return (
    <section className="health" data-level={verdict[1]} aria-label={t('État de la diffusion')}>
      <p className="verdict">{verdict[0]}</p>
      {h?.online && <dl>
        {item(t('Débit'), `${num(Math.round(kbps / 100) / 10)} Mbit/s`)}
        {item(t('Image'), sent?.width ? `${sent.width} × ${sent.height}` : h.width ? `${h.width} × ${h.height}` : null)}
        {item(t('Images'), sent ? t('{n} par seconde', { n: sent.fps }) : fps ? t('environ {n} par seconde', { n: fps }) : null)}
        {item(t('Paquets perdus'), lossPct === null ? null : `${h.packetsLost ?? sent?.lost ?? 0} (${num(lossPct)} %)`)}
        {item(t('Délai vers le serveur'), sent?.rttMs == null ? null : `${sent.rttMs} ms`)}
        {item(t('Source'), h.source === 'rtmp' ? t('OBS ou RTMP') : h.low ? t('WebRTC, deux tailles') : 'WebRTC')}
      </dl>}
    </section>
  );
}

function ObsMonitor({ concertId, health, room, visible, onFps }: { onFps: (fps: number | null) => void; concertId: string; health: Health | null; room: RoomView; visible: boolean }) {
  const video = useRef<HTMLVideoElement>(null);
  const [info, setInfo] = useState<PlayerInfo | null>(null);
  const player = useRef<LivePlayer | null>(null);
  useEffect(() => { video.current!.muted = true; const p = new LivePlayer(video.current!, concertId, setInfo); player.current = p; return () => p.destroy(); }, [concertId]);
  useEffect(() => { if (room.stream) player.current?.update(room.stream); }, [room.stream, visible]);
  const fps = info?.state === 'playing' ? info.fps : null;
  useEffect(() => { onFps(fps); return () => onFps(null); }, [fps, onFps]);
  const [heard, setHeard] = useState(false);
  return <>
    <video ref={video} playsInline muted aria-label={t('Image du direct')} />
    {info?.state !== 'playing' && <div className="monitor-empty"><h2>{health?.online || !health ? t('L’image arrive…') : t('En attente d’OBS ou de la caméra')}</h2><p>{health?.online || !health ? t('Un instant.') : t('Copiez l’adresse et la clé ci-dessous dans OBS, puis lancez la diffusion.')}</p></div>}
    {info?.state === 'playing' && <Button className="listen" onClick={() => { video.current!.muted = heard; setHeard(!heard); }}>{heard ? t('Couper l’écoute') : t('Écouter')}</Button>}
  </>;
}

function ObsHelp({ c, setC }: { c: StudioConcert; setC: (c: StudioConcert) => void }) {
  const [info, setInfo] = useState<{ lan: string[]; httpPort: number; rtmpPort: number } | null>(null);
  const [ask, setAsk] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { api('GET', '/api/studio/info').then(setInfo).catch((e) => setError(e.message)); }, []);
  const host = ['localhost', '127.0.0.1'].includes(location.hostname) ? 'localhost' : info?.lan.includes(location.hostname) ? location.hostname : info?.lan[0] ?? 'localhost';
  const renew = async () => { setAsk(false); try { setC((await api('POST', `/api/studio/concerts/${c.id}/key`, {})).concert); } catch (e) { setError(errorText(e)); } };
  if (!info) return <p>{error || t('Chargement…')}</p>;
  return (
    <div className="stack">
      <p>{t('Dans OBS, ouvrez Paramètres, Flux. Choisissez le service « Personnalisé » et collez ces deux lignes. Puis lancez la diffusion dans OBS.')}</p>
      <CopyRow label={t('Serveur')} value={`rtmp://${host}:${info.rtmpPort}/live`} />
      <CopyRow label={t('Clé de diffusion')} value={`${c.id}?key=${c.streamKey}`} secret />
      {host === 'localhost' && info.lan[0] && <p className="hint">{t('Si OBS est sur un autre ordinateur du même réseau, utilisez {url} comme serveur.', { url: `rtmp://${info.lan[0]}:${info.rtmpPort}/live` })}</p>}
      <p className="hint">{t('Dans OBS, Sortie : débit constant (CBR) et image clé toutes les 1 ou 2 secondes. L’image d’OBS arrive quelques secondes plus tard que celle d’un téléphone.')}</p>
      <details><summary>{t('Moins de délai avec WHIP (OBS sur cet ordinateur)')}</summary><div className="stack"><p>{t('Choisissez plutôt le service « WHIP ».')}</p><CopyRow label={t('Serveur WHIP')} value={`http://localhost:${info.httpPort}/whip/${c.id}`} /><CopyRow label={t('Jeton (Bearer)')} value={c.streamKey} secret /></div></details>
      <div className="row"><Button onClick={() => setAsk(true)}>{t('Créer une nouvelle clé')}</Button></div>
      {error && <Notice kind="bad">{error}</Notice>}
      {ask && <Dialog title={t('Créer une nouvelle clé de diffusion ?')} onClose={() => setAsk(false)}><p>{t('L’ancienne clé s’arrête tout de suite. Si OBS envoie en ce moment, il est coupé jusqu’à ce que vous colliez la nouvelle.')}</p><div className="row"><Button kind="danger" onClick={renew}>{t('Créer la clé')}</Button><Button onClick={() => setAsk(false)}>{t('Garder l’ancienne')}</Button></div></Dialog>}
    </div>
  );
}

function ChatControls({ c, room }: { c: StudioConcert; room: RoomView }) {
  const [error, setError] = useState('');
  const save = (enabled: boolean, slow: number) => api('PUT', `/api/studio/concerts/${c.id}/chat`, { enabled, slow }).then(() => setError('')).catch((e) => setError(e.message));
  return (
    <div className="chat-controls"><h2>{t('Chat')}</h2>
      <Switch label={t('Ouvert')} checked={room.chat.enabled} onChange={(v) => save(v, room.chat.slow)} />
      <label className="slow"><span>{t('Mode lent')}</span><select value={room.chat.slow} onChange={(e) => save(room.chat.enabled, +e.target.value)}>{[0, 5, 10, 30, 60].map((s) => <option key={s} value={s}>{s ? `${s} s` : t('Non')}</option>)}</select></label>
      {error && <Notice kind="bad">{error}</Notice>}
    </div>
  );
}
