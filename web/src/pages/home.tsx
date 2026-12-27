import { useEffect, useState } from 'react';
import { api, clock, money, when, type Concert } from '../api.ts';
import { t, tn } from '../i18n.ts';
import { Cover, Mane } from '../mane.tsx';
import { Link, LiveTag, Notice, useNow, useSession, useTitle } from '../ui.tsx';

export function Countdown({ to, now }: { to: number; now: number }) {
  const s = Math.max(0, Math.floor((to - now) / 1000));
  const parts: [number, string][] = [
    [Math.floor(s / 86400), tn(Math.floor(s / 86400), 'jour', 'jours')], [Math.floor(s / 3600) % 24, tn(Math.floor(s / 3600) % 24, 'heure', 'heures')],
    [Math.floor(s / 60) % 60, tn(Math.floor(s / 60) % 60, 'minute', 'minutes')], [s % 60, tn(s % 60, 'seconde', 'secondes')]];
  return <div className="countdown" role="timer" aria-label={t('Début dans {d} j, {h} h et {m} min', { d: parts[0][0], h: parts[1][0], m: parts[2][0] })}>{parts.map(([n, unit], i) => <div key={i} aria-hidden="true"><b>{String(n).padStart(2, '0')}</b><span>{unit}</span></div>)}</div>;
}

/** The buttons depend on how far this visitor already is. */
function Actions({ c }: { c: Concert }) {
  const { site } = useSession();
  const own = <Link className="btn quiet" href={`/billet/${c.id}`}>{t('J’ai déjà mon billet')}</Link>;
  if (c.canWatch) return <Link className="btn ticket" href={`/live/${c.id}`}><span>{c.status === 'ended' ? t('Revoir le concert') : t('Entrer dans la salle')}</span></Link>;
  if (c.request) return <Link className="btn ticket" href={`/attente/${c.request}`}><span>{t('Suivre ma demande')}</span></Link>;
  if (c.status !== 'live' && c.status !== 'scheduled') return null;
  return <>
    {c.access === 'blocked' && <Notice kind="bad">{t('L’organisateur a bloqué cet accès. Contactez-le si c’est une erreur.')}</Notice>}
    {c.access === 'replaced' && <Notice>{t('Votre accès a été déplacé vers un nouveau lien. Ouvrez le dernier lien reçu.')}</Notice>}
    {site.tickets === 'sinc' && site.shopUrl ? <><a className="btn ticket" href={site.shopUrl} target="_blank" rel="noopener"><span>{t('Acheter mon billet')}</span><b>Sinc</b></a>{own}{site.payCode && <p className="hint">{t('Sans internet : composez')} <a className="code" href={`tel:${encodeURIComponent(site.payCode)}`}>{site.payCode}</a></p>}</>
      : <Link className="btn ticket" href={`/billet/${c.id}`}><span>{t('Obtenir mon accès')}</span><b>{money(c.priceCents, c.currency)}</b></Link>}
  </>;
}

export function HomePage() {
  useTitle('');
  const { site, me } = useSession();
  const [data, setData] = useState<{ concerts: Concert[]; offset: number } | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const load = () => api<{ now: number; concerts: Concert[] }>('GET', '/api/concerts').then((r) => { setData({ concerts: r.concerts, offset: r.now - Date.now() }); setError(''); }).catch((e) => setError(e.message));
    void load();
    const timer = setInterval(load, 20_000);
    return () => clearInterval(timer);
  }, []);
  const now = useNow(data?.offset);
  const list = data?.concerts ?? [];
  const next = list.find((c) => c.status === 'live') ?? list.find((c) => c.status === 'scheduled');
  const more = list.filter((c) => c !== next && (c.status === 'scheduled' || c.status === 'cancelled'));
  const past = list.filter((c) => c.status === 'ended').reverse();
  const live = next?.status === 'live';

  // Nothing is drawn until the concert and the way to buy are known. A stand-in picture here would flash and look like another site.
  if ((!data && !error) || me === undefined) return <main className="home" aria-busy="true"><section className="hero with-poster hero-wait"><p className="sr">{t('Chargement…')}</p></section></main>;

  return (
    <main className="home">
      <section className={`hero ${next?.cover ? 'with-poster' : ''}`}>
        {next?.cover ? <img className="poster" src={next.cover} alt={t('Affiche : {title}', { title: next.title })} /> : <Mane className="hero-art" look="ember" moving />}
        <div className="hero-copy">
          <p className="wordmark" aria-hidden={!!next}>Lion Story</p>
          {next ? <>
            {live && <LiveTag>{t('En direct maintenant')}</LiveTag>}
            <h1>{next.title}</h1>
            <p className="hero-when">{live ? t('Sur scène depuis {time}', { time: clock((now - (next.liveStartedAt ?? now)) / 1000) }) : <><span>{when(next.startsAt).day}</span> <span>{when(next.startsAt).time}</span></>}{next.venue && <><br />{next.venue}</>}</p>
            <div className="hero-buy"><Actions c={next} /></div>
          </> : data && <><h1>{t('Le prochain concert n’est pas encore annoncé')}</h1><p>{t('Revenez bientôt.')}</p></>}
          {error && <Notice kind="bad">{error}</Notice>}
        </div>
        <a className="maker" href="https://albastos.vercel.app" target="_blank" rel="noopener" aria-label={`${t('Site réalisé par Bastos')}, albastos.vercel.app`}><i aria-hidden="true" /><span>albastos.vercel.app</span></a>
      </section>

      {next && !live && <section className="count-band"><p>{next.startsAt > now ? t('Le direct commence dans') : t('Le direct va commencer. Entrez dans la salle et restez là.')}</p>{next.startsAt > now && <Countdown to={next.startsAt} now={now} />}</section>}

      {next && <section className="about">
        <div><h2>{t('Le concert')}</h2>{(next.description || t('Plus d’informations bientôt.')).split(/\n+/).map((p, i) => <p key={i}>{p}</p>)}</div>
        <div><h2>{t('Comment ça marche')}</h2><ol className="steps">
          {site.tickets === 'sinc' ? <>
            <li><b>{t('Achetez votre billet sur Sinc.')}</b> {t('Gardez sa référence.')}</li>
            <li><b>{t('Envoyez votre demande ici')}</b> {t('avec votre nom, votre téléphone et cette référence.')}</li>
          </> : <>
            <li><b>{t('Entrez votre nom et votre téléphone.')}</b></li>
            <li><b>{t('Payez.')}</b> {t('MTN MoMo ou Airtel Money, confirmé sur votre téléphone.')}</li>
          </>}
          <li><b>{t('Ouvrez votre lien personnel.')}</b> {t('Il marche sur un seul appareil, sans application.')}</li>
        </ol></div>
      </section>}

      {more.length > 0 && <section className="shows"><h2>{t('Autres dates')}</h2><ul className="show-list">{more.map((c) => (
        <li key={c.id}><Cover concert={c} /><div><h3>{c.title}</h3><p>{when(c.startsAt).day}, {when(c.startsAt).time}</p></div>{c.status === 'cancelled' ? <p>{t('Annulé')}</p> : <Link className="btn quiet" href={c.canWatch ? `/live/${c.id}` : `/billet/${c.id}`}>{c.canWatch ? t('Entrer dans la salle') : t('Demander mon accès')}</Link>}</li>
      ))}</ul></section>}

      {past.length > 0 && <section className="shows past"><h2>{t('Concerts passés')}</h2>
        <ul className="archive">{past.map((c) => (
          <li key={c.id}><Cover concert={c} /><h3>{c.title}</h3><p>{when(c.liveStartedAt ?? c.startsAt).short}</p>
            {c.canWatch && c.replay === 'ready' && <Link href={`/live/${c.id}`} className="btn quiet">{t('Revoir le concert')}</Link>}</li>
        ))}</ul></section>}
<footer><p className="wordmark">Lion Story</p><p>{t('Le direct officiel des concerts de Lion Story.')}</p></footer>
    </main>
  );
}
