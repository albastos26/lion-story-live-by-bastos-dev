import { shownStatus } from '../../../shared/over.ts';
import { useEffect, useState } from 'react';
import { api, when, type Status, type StudioConcert } from '../api.ts';
import { t, tn } from '../i18n.ts';
import { Cover } from '../mane.tsx';
import { Button, Dialog, Link, LiveTag, navigate, Notice, useSession, useTitle } from '../ui.tsx';
import { ConcertForm } from './concert-form.tsx';

export const statusName = (s: Status) => ({ draft: t('Brouillon'), scheduled: t('Annoncé'), live: t('En direct'), ended: t('Terminé'), cancelled: t('Annulé') })[s];

export function OrganizerOnly({ children }: { children: React.ReactNode }) {
  const { me } = useSession();
  return me ? children : <main className="narrow"><p>{t('Chargement…')}</p></main>;
}

export default function StudioList() {
  return <OrganizerOnly><List /></OrganizerOnly>;
}
function List() {
  useTitle('Studio');
  const [list, setList] = useState<StudioConcert[] | null>(null);
  const [error, setError] = useState('');
  const [adding, setAdding] = useState(false);
  useEffect(() => { api('GET', '/api/studio/concerts').then((r) => setList(r.concerts)).catch((e) => setError(e.message)); }, []);
  const order: Status[] = ['live', 'scheduled', 'draft', 'ended', 'cancelled'];
  const sorted = [...(list ?? [])].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || (a.status === 'scheduled' ? a.startsAt - b.startsAt : b.startsAt - a.startsAt));
  return (
    <main className="wide studio-list">
      <div className="head"><h1>Studio</h1><Button kind="main" onClick={() => setAdding(true)}>{t('Nouveau concert')}</Button></div>
      {error && <Notice kind="bad">{error}</Notice>}
      {list && !list.length && <p>{t('Aucun concert. Créez le premier pour passer en direct.')}</p>}
      <ul className="desk-list">{sorted.map((c) => (
        <li key={c.id} data-status={c.status}>
          <Cover concert={c} />
          <div className="desk-main"><h2><Link href={`/studio/${c.id}`}>{c.title}</Link></h2><p>{when(c.startsAt).day}, {when(c.startsAt).time}</p></div>
          <p className="desk-num">{tn(c.valid, '{n} accès validé', '{n} accès validés')}{c.waiting > 0 && <><br /><b>{t('{n} en attente', { n: c.waiting })}</b></>}</p>
          <p className="desk-status">{c.status === 'live' ? <LiveTag /> : shownStatus(c.status, c.startsAt) !== c.status ? t('Date passée') : statusName(c.status)}</p>
          <Link className={`btn ${c.status === 'scheduled' || c.status === 'live' ? 'main' : 'quiet'}`} href={`/studio/${c.id}`}>{c.status === 'scheduled' ? t('Préparer le direct') : c.status === 'live' ? t('Ouvrir la régie') : t('Ouvrir')}</Link>
        </li>
      ))}</ul>
      {adding && <Dialog title={t('Nouveau concert')} onClose={() => setAdding(false)}><ConcertForm onSaved={(c) => navigate(`/studio/${c.id}`)} onCancel={() => setAdding(false)} /></Dialog>}
    </main>
  );
}
