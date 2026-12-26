import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, type Me } from '../api.ts';
import { t } from '../i18n.ts';
import { Button, Field, Link, navigate, Notice, useSession, useTitle } from '../ui.tsx';

export const Missing = () => <main className="narrow"><h1>{t('Cette page n’existe pas')}</h1><p>{t('Le lien est peut-être ancien.')} <Link href="/">{t('Aller à l’accueil')}</Link></p></main>;

/** Any unknown address is checked by the server. Only the hidden one shows the organizer's sign-in. */
export function Door({ slug }: { slug: string }) {
  const [open, setOpen] = useState<boolean | null>(null);
  useEffect(() => { api('GET', `/api/door/${encodeURIComponent(slug)}`).then(() => setOpen(true)).catch(() => setOpen(false)); }, [slug]);
  return open === null ? <main className="narrow"><p>{t('Chargement…')}</p></main> : open ? <SignIn door={slug} /> : <Missing />;
}

function SignIn({ door }: { door: string }) {
  useTitle(t('Connexion'));
  const { me, setMe } = useSession();
  const [f, set] = useState({ email: '', password: '' });
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (me) navigate('/studio', true); }, [me]);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try { setMe((await api<{ user: Me }>('POST', '/api/login', { ...f, door })).user); } catch (err) { setError(err as ApiError); setBusy(false); }
  };
  return (
    <main className="split">
      <img className="split-art poster" src="/affiche.webp" alt="" />
      <div className="split-body">
        <h1>{t('Espace organisateur')}</h1>
        <form onSubmit={submit} className="stack" noValidate>
          <Field label={t('E-mail')}><input id="email" type="email" value={f.email} onChange={(e) => set({ ...f, email: e.target.value })} autoComplete="username" inputMode="email" autoCapitalize="none" required /></Field>
          <Field label={t('Mot de passe')}><input id="password" type="password" value={f.password} onChange={(e) => set({ ...f, password: e.target.value })} autoComplete="current-password" required /></Field>
          {error && <Notice kind="bad">{error.message}</Notice>}
          <Button type="submit" kind="main" busy={busy}>{busy ? t('Un instant…') : t('Se connecter')}</Button>
        </form>
      </div>
    </main>
  );
}
