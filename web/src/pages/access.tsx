import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { address } from '../address.ts';
import { api, ApiError, money, when, type Concert } from '../api.ts';
import { t } from '../i18n.ts';
import { Cover } from '../mane.tsx';
import { Button, CopyRow, errorText, Field, Link, navigate, Notice, useSession, useTitle } from '../ui.tsx';

type Brief = Pick<Concert, 'id' | 'title' | 'startsAt' | 'venue' | 'cover' | 'status'>;
const Frame = ({ c, title, children }: { c: Brief; title: string; children: React.ReactNode }) => (
  <main className="split"><Cover concert={c} className="split-art" /><div className="split-body"><h1>{title}</h1><p className="lead">{c.title}<br />{when(c.startsAt).day}, {when(c.startsAt).time}</p>{children}</div></main>
);
const Loading = ({ error }: { error?: string }) => <main className="narrow">{error ? <><Notice kind="bad">{error}</Notice><Link href="/">{t('Aller à l’accueil')}</Link></> : <p>{t('Chargement…')}</p>}</main>;

/** Name, phone and ticket reference. */
export function RequestPage({ id }: { id: string }) {
  useTitle(t('Demander mon accès'));
  const { site } = useSession();
  const [c, setC] = useState<Concert | null>(null);
  const [f, set] = useState({ name: '', phone: '', ticket: '' });
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { api('GET', `/api/concerts/${id}`).then((r) => setC(r.concert)).catch(setError); }, [id]);
  if (!c) return <Loading error={error?.message} />;
  const sinc = site.tickets === 'sinc';
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try { navigate(`/attente/${(await api('POST', `/api/concerts/${id}/requests`, f)).code}`); } catch (err) { setError(err as ApiError); setBusy(false); }
  };
  const at = (name: string) => error?.field === name && error.message;
  if (c.canWatch) return <Frame c={c} title={t('Vous avez déjà votre accès')}><Link className="btn main" href={`/live/${id}`}>{t('Entrer dans la salle')}</Link></Frame>;
  if (c.status !== 'scheduled' && c.status !== 'live') return <Frame c={c} title={t('Les accès sont fermés')}><Link href="/">{t('Aller à l’accueil')}</Link></Frame>;
  return (
    <Frame c={c} title={sinc ? t('J’ai mon billet') : t('Obtenir mon accès')}>
      <form onSubmit={submit} className="stack" noValidate>
        <Field label={t('Nom complet')} hint={t('Le même que sur le billet.')} error={at('name')}><input id="name" value={f.name} maxLength={100} onChange={(e) => set({ ...f, name: e.target.value })} autoComplete="name" required /></Field>
        <Field label={t('Téléphone')} hint={site.localPhoneOnly ? t('Le numéro MTN ou Airtel qui va payer.') : t('Par exemple 0781234567, ou +257… depuis un autre pays.')} error={at('phone')}><input id="phone" type="tel" value={f.phone} maxLength={40} onChange={(e) => set({ ...f, phone: e.target.value })} autoComplete="tel" required /></Field>
        {sinc && <Field label={t('Référence du billet Sinc')} hint={t('Elle est écrite sur le billet reçu après l’achat.')} error={at('ticket')}><input id="ticket" value={f.ticket} maxLength={60} onChange={(e) => set({ ...f, ticket: e.target.value })} autoComplete="off" autoCapitalize="characters" required /></Field>}
        {!sinc && <p className="total"><span>{t('Total')}</span><b>{money(c.priceCents, c.currency)}</b></p>}
        {error && !error.field && <Notice kind="bad">{error.message}</Notice>}
        <Button type="submit" kind="main" busy={busy}>{busy ? t('Un instant…') : sinc ? t('Envoyer ma demande') : t('Payer avec mon téléphone')}</Button>
      </form>
      {sinc && site.shopUrl && <p>{t('Pas encore de billet ?')} <a href={site.shopUrl} target="_blank" rel="noopener">{t('Acheter sur Sinc')}</a>{site.payCode && <> {t('ou composez')} <a className="code" href={`tel:${encodeURIComponent(site.payCode)}`}>{site.payCode}</a></>}</p>}
      <p className="hint">{t('Votre numéro sert à vous envoyer votre accès. Il apparaît masqué sur la vidéo, pour décourager la copie.')}</p>
    </Frame>
  );
}

interface Request { status: 'waiting' | 'paid' | 'failed' | 'blocked'; number: number; name: string; phone: string; ticket: string; mode: 'sinc' | 'paypack'; amountCents: number; currency: string; link: string | null; used: boolean; mine: boolean; concert: Concert }
/** Asks every 5 seconds, and every 15 after three minutes. */
export function WaitingPage({ code }: { code: string }) {
  useTitle(t('Ma demande'));
  const [r, setR] = useState<Request | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => api<Request>('GET', `/api/requests/${code}`).then((x) => { setR(x); setError(''); }), [code]);
  const waiting = !r || r.status === 'waiting';
  useEffect(() => {
    const since = Date.now();
    let timer = 0, off = false;
    const ask = async () => {
      let stop = false;
      try { await load(); } catch (e) { setError(errorText(e)); stop = e instanceof ApiError && e.status === 403; }
      if (!off && waiting && !stop) timer = window.setTimeout(ask, Date.now() - since > 180_000 ? 15_000 : 5000);
    };
    void ask();
    return () => { off = true; clearTimeout(timer); };
  }, [load, waiting]);
  if (!r) return <Loading error={error} />;
  const c = r.concert, again = <Link className="btn quiet" href={`/billet/${c.id}`}>{t('Refaire une demande')}</Link>;
  const details = <dl className="summary"><div><dt>{t('Demande')}</dt><dd>N° {String(r.number).padStart(4, '0')}</dd></div><div><dt>{t('Nom')}</dt><dd>{r.name}</dd></div><div><dt>{t('Téléphone')}</dt><dd>{r.phone}</dd></div>{r.ticket && <div><dt>{t('Billet')}</dt><dd>{r.ticket}</dd></div>}</dl>;

  if (r.status === 'waiting') return (
    <Frame c={c} title={r.mode === 'paypack' ? t('Confirmez sur votre téléphone') : t('Demande envoyée')}>
      <div className="waiting" role="status"><i aria-hidden="true" /><p>{r.mode === 'paypack' ? t('Entrez votre code sur le téléphone pour payer {price}. Cette page avance toute seule.', { price: money(r.amountCents, r.currency) }) : t('L’équipe compare votre billet avec la liste Sinc. Gardez cette page ouverte : votre accès apparaît ici.')}</p></div>
      {details}
      {error && <Notice kind="bad">{error}</Notice>}
    </Frame>
  );
  if (r.status === 'paid') return (
    <Frame c={c} title={r.mine ? t('Vous êtes dedans') : t('Votre accès est prêt')}>
      {r.mine ? <Link className="btn main" href={`/live/${c.id}`}>{t('Entrer dans la salle')}</Link>
        : r.used || !r.link ? <Notice>{t('Cet accès est déjà ouvert sur un autre appareil. Si vous voulez changer d’appareil, demandez un nouveau lien à l’organisateur.')}</Notice>
          : <>
            <Notice kind="good">{t('Ouvrez-le sur l’appareil que vous utiliserez pour regarder. Il ne marche que sur un seul.')}</Notice>
            <Link className="btn main" href={r.link}>{t('Ouvrir mon accès ici')}</Link>
            <CopyRow label={t('Ou copiez votre lien personnel pour un autre appareil')} value={location.origin + r.link} />
          </>}
      {details}
    </Frame>
  );
  return <Frame c={c} title={r.status === 'blocked' ? t('Accès bloqué') : t('Demande refusée')}><Notice kind="bad">{r.status === 'blocked' ? t('L’organisateur a bloqué cet accès. Contactez-le si c’est une erreur.') : r.mode === 'sinc' ? t('Nous n’avons pas retrouvé ce billet. Vérifiez la référence et recommencez.') : t('Le paiement n’a pas abouti. Vous pouvez réessayer.')}</Notice>{r.status === 'failed' && again}{details}</Frame>;
}

interface Door { state: 'ready' | 'used' | 'mine' | 'waiting' | 'blocked'; name: string; organizer: boolean; concert: Concert }
/** The personal link. Opening it shows this page; only the button ties the access to this device. */
export function EnterPage({ code }: { code: string }) {
  useTitle(t('Mon accès'));
  const [key] = useState(() => new URLSearchParams(address.search()).get('k') ?? '');
  const [d, setD] = useState<Door | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<Door>('GET', `/api/access/${code}?k=${encodeURIComponent(key)}`).then(setD).catch((e) => setError(errorText(e))); }, [code, key]);
  if (!d) return <Loading error={error} />;
  const enter = async () => {
    setBusy(true); setError('');
    try { navigate(`/live/${(await api('POST', `/api/access/${code}/enter`, { k: key })).concertId}`, true); } catch (e) { setError(errorText(e)); setBusy(false); }
  };
  return (
    <Frame c={d.concert} title={d.state === 'blocked' ? t('Accès bloqué') : d.state === 'used' ? t('Accès déjà utilisé') : t('Bienvenue, {name}', { name: d.name.split(' ')[0] })}>
      {d.state === 'mine' ? <Link className="btn main" href={`/live/${d.concert.id}`}>{t('Entrer dans la salle')}</Link>
        : d.state === 'blocked' ? <Notice kind="bad">{t('L’organisateur a bloqué cet accès. Contactez-le si c’est une erreur.')}</Notice>
          : d.state === 'used' ? <Notice kind="bad">{t('Cet accès est déjà ouvert sur un autre appareil ou un autre navigateur. Pour changer, demandez un nouveau lien à l’organisateur.')}</Notice>
            : d.state === 'waiting' ? <Notice>{t('Cet accès n’est pas encore validé.')}</Notice>
              : d.organizer ? <Notice>{t('Vous êtes connecté comme organisateur. Pour essayer ce lien, ouvrez-le dans une fenêtre privée : il se fixe au premier navigateur qui entre.')}</Notice>
                : <><p>{t('Votre accès va se fixer à ce navigateur. Entrez seulement depuis l’appareil que vous utiliserez pour regarder.')}</p><Button kind="main" className="go" busy={busy} onClick={enter}>{t('Entrer dans le live')}</Button></>}
      {error && <Notice kind="bad">{error}</Notice>}
    </Frame>
  );
}
