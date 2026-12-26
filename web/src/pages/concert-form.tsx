import { useState, type FormEvent } from 'react';
import { api, ApiError, fromKigaliInput, toKigaliInput, type StudioConcert } from '../api.ts';
import { t } from '../i18n.ts';
import { Cover } from '../mane.tsx';
import { Button, errorText, Field, Notice, Switch, useSession } from '../ui.tsx';

const soon = () => fromKigaliInput(`${toKigaliInput(Date.now() + 7 * 24 * 3600_000).slice(0, 10)}T18:00`);

export function ConcertForm({ concert: c, onSaved, onCancel, onDeleted }: { concert?: StudioConcert; onSaved: (c: StudioConcert) => void; onCancel?: () => void; onDeleted?: () => void }) {
  const { site } = useSession();
  const [f, set] = useState({
    title: c?.title ?? '', description: c?.description ?? '', venue: c?.venue ?? '', startsAt: toKigaliInput(c?.startsAt ?? soon()),
    price: String((c?.priceCents ?? 50_000) / 100), currency: c?.currency ?? 'RWF', status: c?.status ?? 'scheduled',
    autoStart: c?.autoStart ?? false, recordEnabled: c?.recordEnabled ?? true, replayEnabled: c?.replayEnabled ?? false,
  });
  const [error, setError] = useState<ApiError | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const fixed = c?.status === 'live' || c?.status === 'ended';
  const at = (name: string) => error?.field === name && error.message;
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const priceCents = Math.round(Number(f.price.replace(',', '.')) * 100), startsAt = fromKigaliInput(f.startsAt);
    if (!Number.isFinite(priceCents) || priceCents < 0) return setError(new ApiError(400, { field: 'priceCents', message: t('Entrez un prix, par exemple 500.') }));
    if (!Number.isFinite(startsAt)) return setError(new ApiError(400, { field: 'startsAt', message: t('Choisissez une date et une heure.') }));
    setBusy(true); setError(null); setNote('');
    const { price: _p, ...rest } = f;
    try {
      const r = await api('POST PUT'.split(' ')[c ? 1 : 0], `/api/studio/concerts${c ? `/${c.id}` : ''}`, { ...rest, priceCents, startsAt });
      setNote(t('Enregistré.')); onSaved(r.concert);
    } catch (err) { setError(err as ApiError); }
    setBusy(false);
  };
  const cover = async (file: File | null) => {
    setError(null);
    try { onSaved((await api(file ? 'PUT' : 'DELETE', `/api/studio/concerts/${c!.id}/cover`, file ?? undefined)).concert); } catch (e) { setError(new ApiError(400, { message: errorText(e) })); }
  };
  return (
    <form onSubmit={save} className="stack concert-form" noValidate>
      <Field label={t('Titre')} error={at('title')}><input value={f.title} maxLength={90} onChange={(e) => set({ ...f, title: e.target.value })} required /></Field>
      <Field label={t('Description')} error={at('description')}><textarea rows={4} maxLength={3000} value={f.description} onChange={(e) => set({ ...f, description: e.target.value })} /></Field>
      <div className="two"><Field label={t('Date et heure')} hint={t('Heure de Kigali')} error={at('startsAt')}><input type="datetime-local" value={f.startsAt} onChange={(e) => set({ ...f, startsAt: e.target.value })} required /></Field>
        <Field label={t('Lieu')} hint={t('Facultatif')} error={at('venue')}><input value={f.venue} maxLength={120} onChange={(e) => set({ ...f, venue: e.target.value })} /></Field></div>
      <div className="two"><Field label={t('Prix')} hint={site.tickets === 'sinc' ? t('Non affiché : le prix est sur Sinc.') : t('100 RWF au moins avec Paypack.')} error={at('priceCents')}><input value={f.price} inputMode="decimal" onChange={(e) => set({ ...f, price: e.target.value })} /></Field>
        <Field label={t('Monnaie')}><select value={f.currency} onChange={(e) => set({ ...f, currency: e.target.value })}>{['RWF', 'BIF', 'USD', 'EUR'].map((x) => <option key={x}>{x}</option>)}</select></Field></div>
      <Field label={t('État')} hint={fixed ? t('Change avec les boutons du direct.') : f.status === 'draft' ? t('Vous seul voyez un brouillon.') : f.status === 'scheduled' ? t('Visible par tous, les demandes d’accès sont ouvertes.') : t('Affiché comme annulé, les demandes sont fermées.')}>
        <select value={f.status} disabled={fixed} onChange={(e) => set({ ...f, status: e.target.value as typeof f.status })}>{fixed ? <option value={f.status}>{f.status === 'live' ? t('En direct') : t('Terminé')}</option> : <><option value="draft">{t('Brouillon')}</option><option value="scheduled">{t('Annoncé')}</option><option value="cancelled">{t('Annulé')}</option></>}</select></Field>
      {site.video === 'local' && <Switch label={t('Enregistrer le concert')} hint={t('Gardé sur cet ordinateur, environ 1,2 Go par heure en HD.')} checked={f.recordEnabled} onChange={(v) => set({ ...f, recordEnabled: v })} />}
      {site.video === 'local' && <Switch label={t('Offrir la rediffusion aux spectateurs')} hint={t('Désactivé : après la fin, la vidéo est fermée pour tous.')} checked={f.replayEnabled} onChange={(v) => set({ ...f, replayEnabled: v })} />}
      {(site.video === 'local' || site.video === 'realtime') && <Switch label={t('Démarrer tout seul quand la caméra arrive')} hint={t('Pour OBS et les caméras professionnelles. Sinon, vous appuyez sur « Passer en direct ».')} checked={f.autoStart} onChange={(v) => set({ ...f, autoStart: v })} />}
      {c && <div className="cover-row"><Cover concert={c} /><div><p className="label">{t('Affiche')}</p><p className="hint">{c.cover ? t('Votre image est utilisée.') : t('Un lion dessiné est utilisé sans affiche.')} {t('JPG, PNG ou WebP, 4 Mo au plus.')}</p>
        <div className="row"><label className="btn quiet file">{t('Choisir une image')}<input type="file" accept="image/jpeg,image/png,image/webp" onChange={(e) => { const x = e.target.files?.[0]; if (x) void cover(x); e.target.value = ''; }} /></label>{c.cover && <Button onClick={() => cover(null)}>{t('Retirer')}</Button>}</div></div></div>}
      {error && !error.field && <Notice kind="bad">{error.message}</Notice>}
      {note && <Notice kind="good">{note}</Notice>}
      <div className="row"><Button type="submit" kind="main" busy={busy}>{c ? t('Enregistrer') : t('Créer le concert')}</Button>{onCancel && <Button onClick={onCancel}>{t('Annuler')}</Button>}
        {c?.status === 'draft' && onDeleted && <Button kind="danger" onClick={async () => { try { await api('DELETE', `/api/studio/concerts/${c.id}`); onDeleted(); } catch (e) { setError(new ApiError(400, { message: errorText(e) })); } }}>{t('Supprimer le brouillon')}</Button>}</div>
    </form>
  );
}
