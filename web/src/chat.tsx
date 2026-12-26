import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError, type Message } from './api.ts';
import { t } from './i18n.ts';
import type { RoomState } from './room.ts';
import { Button, Icon, useNow } from './ui.tsx';

export function Chat({ concertId, room, studio = false, online, open }: { concertId: string; room: RoomState; studio?: boolean; online: boolean; open: boolean }) {
  const { chat, you } = room;
  const list = useRef<HTMLOListElement>(null);
  const [stick, setStick] = useState(true);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [waitUntil, setWaitUntil] = useState(0);
  const [menu, setMenu] = useState<number | null>(null);
  const now = useNow();

  useLayoutEffect(() => { if (stick && list.current) list.current.scrollTop = list.current.scrollHeight; }, [chat.messages, stick, open]);
  useEffect(() => {
    if (menu === null) return;
    const close = (e: PointerEvent) => { if (!(e.target as Element).closest('.msg-menu, .msg-more')) setMenu(null); };
    addEventListener('pointerdown', close);
    return () => removeEventListener('pointerdown', close);
  }, [menu]);

  const muted = you.mutedUntil && you.mutedUntil > now ? you.mutedUntil : 0;
  const over = room.stream?.status === 'ended' || room.stream?.status === 'cancelled';
  const closedBecause = studio || you.organizer ? '' : over ? t('Le concert est terminé, le chat est fermé.') : you.banned ? t('L’organisateur a coupé votre chat.') : muted ? t('Votre chat est coupé encore {n} min.', { n: Math.ceil((muted - now) / 60_000) }) : !chat.enabled ? t('Le chat est coupé pour le moment.') : '';
  const wait = Math.max(0, Math.ceil((waitUntil - now) / 1000));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body = text.trim();
    if (!body || wait) return;
    setText(''); setError(''); setStick(true);
    try {
      await api('POST', `/api/concerts/${concertId}/chat`, { body });
      if (!you.organizer) setWaitUntil(Date.now() + Math.max(2, chat.slow) * 1000);
    } catch (err) {
      setText(body);
      if (err instanceof ApiError && err.retryAfterMs) setWaitUntil(Date.now() + err.retryAfterMs);
      setError((err as Error).message);
    }
  };
  const act = async (fn: () => Promise<unknown>) => { setMenu(null); setError(''); try { await fn(); } catch (e) { setError((e as Error).message); } };
  const base = `/api/studio/concerts/${concertId}`;
  const actions = (m: Message) => [
    [t('Épingler'), () => api('PUT', `${base}/pin`, { messageId: m.id })],
    [t('Supprimer'), () => api('DELETE', `${base}/messages/${m.id}`)],
    ...(m.organizer ? [] : [
      [t('Couper son chat 10 minutes'), () => api('POST', `${base}/mute`, { userId: m.uid, minutes: 10 })],
      [t('Couper son chat'), () => api('POST', `${base}/ban`, { userId: m.uid, banned: true })],
    ]),
  ] as [string, () => Promise<unknown>][];

  return (
    <section className="chat" aria-label={t('Chat en direct')}>
      {chat.pinned && <div className="pinned"><Icon name="pin" /><p><b>{chat.pinned.name}</b> {chat.pinned.body}</p>{studio && <button type="button" className="text-btn" onClick={() => act(() => api('PUT', `${base}/pin`, { messageId: null }))}>{t('Décrocher')}</button>}</div>}
      <ol ref={list} onScroll={(e) => { const el = e.currentTarget; setStick(el.scrollHeight - el.scrollTop - el.clientHeight < 60); }} tabIndex={0} aria-live="polite">
        {!chat.messages.length && <li className="empty">{t('Pas encore de message.')} {studio ? t('Dites bonjour aux premiers spectateurs.') : t('Dites bonjour au groupe.')}</li>}
        {chat.messages.map((m) => (
          <li key={m.id} className={m.organizer ? 'from-band' : ''}>
            <p><b>{m.name}</b> {m.body}</p>
            {studio && <><button type="button" className="msg-more" aria-label={t('Actions pour le message de {name}', { name: m.name })} aria-expanded={menu === m.id} onClick={() => setMenu(menu === m.id ? null : m.id)}><Icon name="dots" /></button>
              {menu === m.id && <div className="msg-menu">{actions(m).map(([label, fn]) => <button type="button" key={label} onClick={() => act(fn)}>{label}</button>)}</div>}</>}
          </li>
        ))}
      </ol>
      {!stick && <button type="button" className="to-latest" onClick={() => setStick(true)}>{t('Derniers messages')}</button>}
      <form onSubmit={submit}>
        {error && <p className="error" role="alert">{error}</p>}
        {!online && <p className="hint">{t('La connexion revient…')}</p>}
        {closedBecause ? <p className="chat-closed">{closedBecause}</p> : (
          <div className="chat-input">
            <input value={text} maxLength={300} onChange={(e) => setText(e.target.value)} placeholder={wait && wait > 2 ? t('Attendez {n} s', { n: wait }) : chat.slow && !you.organizer ? t('Message (un toutes les {n} s)', { n: chat.slow }) : t('Écrire un message')} aria-label={t('Écrire un message')} enterKeyHint="send" autoComplete="off" />
            <Button type="submit" kind="main" aria-label={t('Envoyer')} disabled={!text.trim() || wait > 0}><Icon name="send" /></Button>
          </div>
        )}
      </form>
    </section>
  );
}
