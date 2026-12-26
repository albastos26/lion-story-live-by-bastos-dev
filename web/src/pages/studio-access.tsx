import { useCallback, useEffect, useState } from 'react';
import { api, clock, when, type StudioConcert } from '../api.ts';
import { t, tn } from '../i18n.ts';
import { Button, Dialog, errorText, Field, Icon, Notice, useSession } from '../ui.tsx';

interface Access {
  id: number; uid: number; name: string; phone: string; ticket: string; status: 'waiting' | 'paid' | 'failed' | 'blocked'; mode: string; createdAt: number; reference: string | null;
  sameTicket: number; link: string | null; version: number; device: boolean; here: boolean; watchSeconds: number; messages: number; chatBlocked: boolean;
}
type Filter = 'waiting' | 'paid' | 'other' | 'all';
const LOCAL = ['localhost', '127.0.0.1'];

/** Requests to compare with the Sinc list, personal links, and who is in the room. */
export function AccessList({ c, changedAt }: { c: StudioConcert; changedAt: number }) {
  const { site } = useSession();
  const [list, setList] = useState<Access[] | null>(null);
  const [host, setHost] = useState<{ base: string; local: boolean } | null>(null);
  const [filter, setFilter] = useState<Filter | null>(null);
  const [q, setQ] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(0);
  const [adding, setAdding] = useState(false);
  const [copied, setCopied] = useState(0);
  const [ask, setAsk] = useState<{ a: Access; what: 'link' | 'block' } | null>(null);
  const base = `/api/studio/concerts/${c.id}`;
  const load = useCallback(() => api('GET', `${base}/accesses`).then((r) => { setList(r.accesses); setError(''); }).catch((e) => setError(errorText(e))), [base]);
  useEffect(() => { void load(); }, [load, changedAt]);
  useEffect(() => { const timer = setInterval(load, 15_000); return () => clearInterval(timer); }, [load]);
  useEffect(() => {
    api('GET', '/api/studio/info').then((i) => {
      // A link with "localhost" is useless on somebody else's phone, so take the address other devices can reach.
      if (i.publicUrl) setHost({ base: i.publicUrl, local: false });
      else if (!LOCAL.includes(location.hostname)) setHost({ base: location.origin, local: i.lan.includes(location.hostname) });
      else setHost(i.lan[0] && i.httpsPort ? { base: `https://${i.lan[0]}:${i.httpsPort}`, local: true } : { base: location.origin, local: true });
    }).catch((e) => setError(errorText(e)));
  }, []);
  const act = async (a: Access, url: string, body: object = {}) => { setBusy(a.id); setAsk(null); setError(''); try { await api('POST', url, body); await load(); } catch (e) { setError(errorText(e)); } setBusy(0); };
  const status = (a: Access, s: string) => act(a, `${base}/accesses/${a.id}/status`, { status: s });
  if (!list) return error ? <Notice kind="bad">{error}</Notice> : <p>{t('Chargement…')}</p>;

  const n = { waiting: list.filter((a) => a.status === 'waiting').length, paid: list.filter((a) => a.status === 'paid').length, other: list.filter((a) => a.status === 'failed' || a.status === 'blocked').length, all: list.length };
  const now: Filter = filter ?? (n.waiting ? 'waiting' : 'all'), words = q.trim().toLowerCase();
  const shown = list.filter((a) => (now === 'all' || (now === 'other' ? a.status === 'failed' || a.status === 'blocked' : a.status === now)) && `${a.name} ${a.phone} ${a.ticket} ${a.id}`.toLowerCase().includes(words));
  const full = (a: Access) => (host?.base ?? location.origin) + a.link;
  const copy = async (a: Access) => { try { await navigator.clipboard.writeText(full(a)); setCopied(a.id); setTimeout(() => setCopied(0), 1800); } catch { setError(t('Le navigateur n’a pas pu copier le lien.')); } };
  const message = (a: Access) => t('Bonjour {name}, voici votre accès personnel pour {title} : {link}\nIl marche sur un seul appareil. Ouvrez-le sur l’appareil que vous utiliserez pour regarder.', { name: a.name.split(' ')[0], title: c.title, link: full(a) });
  const whatsapp = (a: Access) => `https://wa.me/${a.phone.startsWith('0') ? `250${a.phone.slice(1)}` : a.phone.slice(1)}?text=${encodeURIComponent(message(a))}`;
  const states = { waiting: t('En attente'), paid: t('Validé'), failed: t('Refusé'), blocked: t('Bloqué') };
  const tabs: [Filter, string][] = [['waiting', t('En attente')], ['paid', t('Validés')], ['other', t('Refusés ou bloqués')], ['all', t('Tous')]];

  return (
    <div className="stack">
      <div className="panel audience">
        <div className="head"><h2>{tn(n.paid, '{n} accès validé', '{n} accès validés')}</h2><input type="search" placeholder={t('Nom, téléphone, billet')} aria-label={t('Chercher un accès')} value={q} onChange={(e) => setQ(e.target.value)} /><Button onClick={() => setAdding(true)}>{t('Ajouter une liste')}</Button><a className="btn quiet" href={`${base}/accesses.csv`} download>{t('Télécharger en CSV')}</a></div>
        {site.tickets === 'sinc' && site.shopUrl && <p className="hint">{t('Comparez chaque demande avec votre liste Sinc avant de valider.')} <a href={site.shopUrl} target="_blank" rel="noopener">{t('Ouvrir l’événement sur Sinc')}</a></p>}
        {site.tickets === 'paypack' && <p className="hint">{t('Paypack valide les paiements tout seul. Validez à la main seulement si vous avez vérifié vous-même.')}</p>}
        {host?.local && <Notice>{t('Les liens ouvrent {url} : ils marchent seulement sur le même Wi-Fi. Pour envoyer des liens partout, réglez PUBLIC_URL (voir README).', { url: host.base })}</Notice>}
        <div className="filters" role="group" aria-label={t('Filtrer')}>{tabs.map(([k, label]) => <button type="button" key={k} aria-pressed={now === k} onClick={() => setFilter(k)}>{label} ({n[k]})</button>)}</div>
        {error && <Notice kind="bad">{error}</Notice>}
      </div>
      {!shown.length && <p className="empty">{now === 'waiting' ? t('Aucune demande en attente.') : t('Aucun accès ici.')}</p>}
      <ul className="requests">{shown.map((a) => (
        <li key={a.id} className="request" data-status={a.status}>
          <div>
            <h3>{a.name}<small>N° {String(a.id).padStart(4, '0')}</small></h3>
            <p><b>{a.phone}</b>{a.ticket && <> {t('billet')} <b>{a.ticket}</b></>}{a.reference && <> {t('paiement')} <b>{a.reference}</b></>}</p>
            {a.sameTicket > 0 && <p className="warn">{tn(a.sameTicket, 'Attention : ce billet est présenté par {n} autre personne.', 'Attention : ce billet est présenté par {n} autres personnes.')}</p>}
            <p><span className="state" data-s={a.status}>{states[a.status]}</span>{' '}{a.status === 'paid' ? (a.here ? t('Dans la salle maintenant.') : a.device ? t('Appareil enregistré.') : t('Lien pas encore ouvert.')) : when(a.createdAt).short}{a.watchSeconds > 0 && ` ${t('Regardé {time}.', { time: clock(a.watchSeconds) })}`}{a.version > 1 && ` ${t('Lien n° {n}.', { n: a.version })}`}</p>
          </div>
          <div className="row">
            {a.status === 'waiting' && <><Button kind="main" busy={busy === a.id} onClick={() => status(a, 'paid')}>{t('Valider')}</Button><Button busy={busy === a.id} onClick={() => status(a, 'failed')}>{t('Refuser')}</Button></>}
            {a.status === 'failed' && <Button busy={busy === a.id} onClick={() => status(a, 'paid')}>{t('Valider quand même')}</Button>}
            {a.status === 'blocked' && <Button busy={busy === a.id} onClick={() => status(a, 'paid')}>{t('Rétablir')}</Button>}
            {a.status === 'paid' && <>
              <a className="btn main" href={whatsapp(a)} target="_blank" rel="noopener"><Icon name="whatsapp" />WhatsApp</a>
              <Button onClick={() => copy(a)}>{copied === a.id ? t('Copié') : t('Copier le lien')}</Button>
              <Button busy={busy === a.id} onClick={() => setAsk({ a, what: 'link' })}>{t('Nouveau lien')}</Button>
              {a.messages > 0 || a.chatBlocked ? <Button busy={busy === a.id} onClick={() => act(a, `${base}/ban`, { userId: a.uid, banned: !a.chatBlocked })}>{a.chatBlocked ? t('Rendre le chat') : t('Couper son chat')}</Button> : null}
              <Button busy={busy === a.id} onClick={() => setAsk({ a, what: 'block' })}>{t('Bloquer')}</Button>
            </>}
          </div>
        </li>
      ))}</ul>
      {adding && <AddList c={c} onClose={() => setAdding(false)} onDone={load} />}
      {ask && <Dialog title={ask.what === 'link' ? t('Créer un nouveau lien ?') : t('Bloquer cet accès ?')} onClose={() => setAsk(null)}>
        <p>{ask.what === 'link' ? t('L’ancien lien et l’ancien appareil de {name} ne marcheront plus. Envoyez ensuite le nouveau lien.', { name: ask.a.name }) : t('{name} sort de la salle dans les secondes qui suivent. Vous pourrez rétablir l’accès.', { name: ask.a.name })}</p>
        <div className="row"><Button kind="danger" onClick={() => (ask.what === 'link' ? act(ask.a, `${base}/accesses/${ask.a.id}/new-link`) : status(ask.a, 'blocked'))}>{ask.what === 'link' ? t('Créer le lien') : t('Bloquer')}</Button><Button onClick={() => setAsk(null)}>{t('Annuler')}</Button></div></Dialog>}
    </div>
  );
}

function AddList({ c, onClose, onDone }: { c: StudioConcert; onClose: () => void; onDone: () => void }) {
  const [lines, setLines] = useState('');
  const [r, setR] = useState<{ created: number; errors: { line: number; text: string; message: string }[] } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const send = async () => { setBusy(true); setError(''); try { const x = await api('POST', `/api/studio/concerts/${c.id}/accesses`, { lines }); setR(x); setLines(x.errors.map((e: { text: string }) => e.text).join('\n')); onDone(); } catch (e) { setError(errorText(e)); } setBusy(false); };
  return (
    <Dialog title={t('Ajouter une liste d’accès')} onClose={onClose}>
      <div className="stack">
        <Field label={t('Une personne par ligne : nom, téléphone, billet')} hint={t('500 lignes au plus. Ces accès sont validés tout de suite.')}><textarea rows={8} value={lines} placeholder={'Aline Uwase, 0781234567, ABC-123'} onChange={(e) => setLines(e.target.value)} /></Field>
        {r && <Notice kind={r.errors.length ? 'info' : 'good'}>{tn(r.created, '{n} accès créé.', '{n} accès créés.')}{r.errors.length > 0 && ` ${tn(r.errors.length, '{n} ligne à corriger, laissée ci-dessus.', '{n} lignes à corriger, laissées ci-dessus.')}`}</Notice>}
        {r && r.errors.length > 0 && <ul>{r.errors.slice(0, 20).map((e) => <li key={e.line} className="error">{t('Ligne {n}', { n: e.line })} : {e.message}</li>)}</ul>}
        {error && <Notice kind="bad">{error}</Notice>}
        <div className="row"><Button kind="main" busy={busy} disabled={!lines.trim()} onClick={send}>{t('Créer les accès')}</Button><Button onClick={onClose}>{t('Fermer')}</Button></div>
      </div>
    </Dialog>
  );
}
