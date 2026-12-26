import '@fontsource/rakkas/latin.css';
import '@fontsource/rakkas/latin-ext.css';
import '@fontsource-variable/hanken-grotesk';
import './styles.css';
import { lazy, Suspense, useEffect, useState } from 'react';
import { api, type Me, type Site } from './api.ts';
import { otherLang, setLang, t } from './i18n.ts';
import { Door, Missing } from './pages/auth.tsx';
import { EnterPage, RequestPage, WaitingPage } from './pages/access.tsx';
import { HomePage } from './pages/home.tsx';
import { Link, navigate, Session, usePath, useSession } from './ui.tsx';

const WatchPage = lazy(() => import('./pages/watch.tsx'));
const StudioList = lazy(() => import('./pages/studio-list.tsx'));
const StudioShow = lazy(() => import('./pages/studio-show.tsx'));
const NAMES = { fr: 'Français', en: 'English' };

function Header({ slim, onLang }: { slim: boolean; onLang: () => void }) {
  const { me, setMe } = useSession();
  const signOut = async () => { await api('POST', '/api/logout', {}).catch(() => {}); setMe(null); navigate('/'); };
  const next = otherLang();
  return (
    <header className={`top ${slim ? 'slim' : ''} ${me ? 'signed-in' : ''}`}>
      <Link href="/" className="brand">Lion Story</Link>
      <nav>
        {me && <Link href="/studio">Studio</Link>}
        {me && <button type="button" className="text-btn" onClick={signOut}>{t('Déconnexion')}</button>}
        <button type="button" className="text-btn" lang={next} onClick={onLang}><span className="long">{NAMES[next]}</span><span className="brief" aria-label={NAMES[next]}>{next.toUpperCase()}</span></button>
      </nav>
    </header>
  );
}

export function App() {
  const path = usePath();
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [site, setSite] = useState<Site>({ tickets: 'sinc', shopUrl: null, payCode: null, localPhoneOnly: false, video: 'local' });
  // Changing the language draws everything again but restarts nothing, so a running broadcast goes on.
  const [, redraw] = useState(0);
  useEffect(() => { api<{ user: Me | null; site: Site }>('GET', '/api/me').then((r) => { setSite(r.site); setMe(r.user); }).catch(() => setMe(null)); }, []);
  const [, page, id] = path.split('/');
  const view = () => {
    if (path === '/') return <HomePage />;
    if (page === 'billet' && id) return <RequestPage key={id} id={id} />;
    if (page === 'attente' && id) return <WaitingPage key={id} code={id} />;
    if (page === 'acces' && id) return <EnterPage key={id} code={id} />;
    if (page === 'live' && id) return <WatchPage key={id} id={id} />;
    // Without an organizer session the Studio looks like any page that does not exist.
    if (page === 'studio') return me === undefined ? <main className="narrow"><p>{t('Chargement…')}</p></main> : !me ? <Missing /> : id ? <StudioShow key={id} id={id} /> : <StudioList />;
return page && !id && /^[\w-]{6,80}$/.test(page) ? <Door key={page} slug={page} /> : <Missing />;
  };
  return (
    <Session.Provider value={{ me, setMe, site }}>
      <Header slim={page === 'live' || page === 'studio'} onLang={() => { setLang(otherLang()); redraw((n) => n + 1); }} />
      <Suspense fallback={<main className="narrow"><p>{t('Chargement…')}</p></main>}>{view()}</Suspense>
    </Session.Provider>
  );
}
