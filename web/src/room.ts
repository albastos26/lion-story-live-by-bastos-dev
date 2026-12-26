import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { api, ApiError, type Health, type Message, type Stream } from './api.ts';

export const KINDS = ['hearts', 'claps', 'flames'] as const;
export type Kind = (typeof KINDS)[number];
export type Counts = Record<Kind, number>;
const none = (): Counts => ({ hearts: 0, claps: 0, flames: 0 });
/** The server closes with this code when the access was blocked or replaced. */
const REFUSED = 4403;

export interface RoomState {
  ready: boolean; stream: Stream | null; viewers: number; reactions: Counts; health: Health | null; waiting: number; accessesAt: number;
  chat: { enabled: boolean; slow: number; messages: Message[]; pinned: Message | null };
  you: { name: string; mark: string | null; organizer: boolean; mutedUntil: number | null; banned: boolean };
}
const empty: RoomState = {
  ready: false, stream: null, viewers: 0, reactions: none(), health: null, waiting: 0, accessesAt: 0,
  chat: { enabled: true, slow: 0, messages: [], pinned: null }, you: { name: '', mark: null, organizer: false, mutedUntil: null, banned: false },
};

function reduce(s: RoomState, m: any): RoomState {
  switch (m.t) {
    case 'hello': return { ...s, ready: true, stream: m.stream, viewers: m.viewers, reactions: m.reactions, chat: m.chat, you: m.you, health: m.health ?? s.health, waiting: m.waiting ?? s.waiting };
    case 'state': { const { t: _t, ...stream } = m; return { ...s, stream }; }
    case 'viewers': return { ...s, viewers: m.n };
    case 'reactions': return { ...s, reactions: m.totals };
    case 'accesses': return { ...s, waiting: m.waiting, accessesAt: m.at };
    case 'health': { const { t: _t, ...health } = m; return { ...s, health }; }
    case 'chat': return !m.m || s.chat.messages.some((x) => x.id === m.m.id) ? s : { ...s, chat: { ...s.chat, messages: [...s.chat.messages, m.m].slice(-200) } };
    case 'chat_deleted': return { ...s, chat: { ...s.chat, messages: s.chat.messages.filter((x) => !m.ids.includes(x.id)) } };
    case 'pin': return { ...s, chat: { ...s.chat, pinned: m.m } };
    case 'chat_settings': return { ...s, chat: { ...s.chat, enabled: m.enabled, slow: m.slow } };
    case 'you': return { ...s, you: { ...s.you, ...('banned' in m ? { banned: m.banned } : {}), ...('mutedUntil' in m ? { mutedUntil: m.mutedUntil } : {}) } };
    default: return s;
  }
}

/** Live connection to one concert. Reconnects by itself and falls back to asking every few seconds. */
export function useRoom(concertId: string, studio: boolean, onFlash?: (kind: Kind, n: number) => void) {
  const [state, dispatch] = useReducer(reduce, empty);
  const [online, setOnline] = useState(false);
  const [refused, setRefused] = useState(false);
  const ws = useRef<WebSocket | null>(null);
  const flash = useRef(onFlash);
  flash.current = onFlash;
  /** Repeated after a reconnect so that watch time continues. */
  const playing = useRef(false);

  useEffect(() => {
    let closed = false, tries = 0, timer = 0, poll = 0;
    const open = () => {
      if (closed) return;
      const s = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?concert=${concertId}${studio ? '&studio=1' : ''}`);
      ws.current = s;
      s.onmessage = (e) => {
        const m = JSON.parse(e.data);
        if (m.t === 'hello') { tries = 0; setOnline(true); clearInterval(poll); poll = 0; if (playing.current) s.send('{"t":"playing","on":true}'); }
        if (m.t === 'reactions') for (const k of KINDS) if (m.add[k]) flash.current?.(k, m.add[k]);
        dispatch(m);
      };
      s.onclose = (e) => {
        if (closed) return;
        setOnline(false);
        if (e?.code === REFUSED) return setRefused(true);
        if (++tries >= 3 && !poll) poll = window.setInterval(() => api('GET', `/api/concerts/${concertId}/room${studio ? '?studio=1' : ''}`).then((m) => !closed && dispatch({ t: 'hello', ...m })).catch((e) => { if (e instanceof ApiError && e.status === 403) setRefused(true); }), 4000);
        timer = window.setTimeout(open, Math.min(500 * 2 ** tries, 10_000) * (0.7 + Math.random() * 0.6));
      };
    };
    open();
    return () => { closed = true; clearTimeout(timer); clearInterval(poll); ws.current?.close(); };
  }, [concertId, studio]);

  const send = useCallback((m: object) => { if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(JSON.stringify(m)); }, []);
  const setPlaying = useCallback((on: boolean) => { if (playing.current !== on) { playing.current = on; send({ t: 'playing', on }); } }, [send]);
  /** Taps are shown at once and sent together every two seconds. */
  const taps = useRef(none());
  useEffect(() => {
    const timer = setInterval(() => {
      const b = taps.current;
      if (!KINDS.some((k) => b[k]) || ws.current?.readyState !== WebSocket.OPEN) return;
      send({ t: 'react', ...Object.fromEntries(KINDS.map((k) => [k, Math.min(15, b[k])])) });
      taps.current = none();
    }, 2000);
    return () => clearInterval(timer);
  }, [send]);
  const react = useCallback((k: Kind) => { if (taps.current[k] >= 15) return false; taps.current[k]++; return true; }, []);
  return { state, online, refused, send, react, setPlaying };
}
