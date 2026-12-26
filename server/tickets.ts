/**
 * How a request becomes a valid access. Exactly one way is active (TICKETS in .env).
 *
 * sinc        tickets are sold on Sinc; the organizer compares and validates by hand
 * paypack     MTN MoMo and Airtel Money through Paypack; validated automatically
 */
export type TicketMode = 'sinc' | 'paypack';
export type Verdict = 'paid' | 'failed' | 'waiting';
export const MIN_PAYPACK_CENTS = 100 * 100;

export interface TicketProvider {
  readonly id: TicketMode;
  /** Where tickets are sold, when that is not this site. */
  readonly shopUrl: string | null;
  /** Dial code for buying without internet. */
  readonly payCode: string | null;
  /** Only the real mobile money way needs a Rwandan number. */
  readonly localPhoneOnly: boolean;
  /** Starts the payment and returns the provider's reference, if it has one. */
  begin(o: { phone: string; amountCents: number }): Promise<string | null>;
  /** Asks the provider itself. The browser and the webhook are never believed. */
  check(o: { reference: string | null; amountCents: number }): Promise<Verdict>;
}

export const sinc = (shopUrl = 'https://sinc.events/example', payCode: string | null = null): TicketProvider => ({ id: 'sinc', shopUrl, payCode, localPhoneOnly: false, begin: async () => null, check: async () => 'waiting' });

export class Paypack implements TicketProvider {
  readonly id = 'paypack' as const;
  readonly shopUrl = null;
  readonly payCode = null;
  readonly localPhoneOnly = true;
  #base: string; #auth: { client_id: string; client_secret: string };
  #token = '';
  constructor(clientId: string, clientSecret: string, base = 'https://payments.paypack.rw/api/') {
    this.#auth = { client_id: clientId, client_secret: clientSecret }; this.#base = base;
  }
  async #call(method: string, path: string, body?: object, retry = true): Promise<any> {
    if (!this.#token) {
      const r = await fetch(`${this.#base}auth/agents/authorize`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(this.#auth), signal: AbortSignal.timeout(15_000) });
      if (!r.ok) throw new Error(`Paypack a refusé la connexion (${r.status})`);
      this.#token = String(((await r.json()) as { access?: string }).access ?? '');
      if (!this.#token) throw new Error('Paypack n’a pas donné de jeton');
    }
    const r = await fetch(this.#base + path, { method, headers: { authorization: `Bearer ${this.#token}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    if (r.status === 401 && retry) { this.#token = ''; return this.#call(method, path, body, false); }
    if (!r.ok) throw new Error(`Paypack ${path.split('?')[0]}: ${r.status}`);
    return r.json();
  }
  async begin(o: { phone: string; amountCents: number }) {
    const r = await this.#call('POST', 'transactions/cashin', { number: o.phone, amount: o.amountCents / 100 });
    if (typeof r?.ref !== 'string' || !r.ref) throw new Error('Paypack n’a pas donné de référence');
    return r.ref;
  }
  async check(o: { reference: string | null; amountCents: number }): Promise<Verdict> {
    if (!o.reference) return 'waiting';
    const r = await this.#call('GET', `events/transactions?ref=${encodeURIComponent(o.reference)}`);
    const events = ((r?.transactions ?? []) as any[]).map((e) => e?.data ?? e).filter((d) => d?.ref === o.reference && String(d.kind).toUpperCase() === 'CASHIN');
    if (events.some((d) => d.status === 'successful' && Number(d.amount) * 100 >= o.amountCents)) return 'paid';
    return events.some((d) => d.status === 'failed') ? 'failed' : 'waiting';
  }
}

export function loadTickets(): TicketProvider {
  const mode = process.env.TICKETS?.trim() || 'sinc';
  if (mode === 'sinc') {
    const url = process.env.SINC_URL?.trim() || 'https://sinc.events/lion-story-2215-edition-3';
    if (!/^https:\/\//.test(url)) throw new Error('SINC_URL doit commencer par https://');
    return sinc(url, process.env.SINC_CODE?.trim() ?? '*669*2215#');
  }
  if (mode === 'paypack') {
    const [id, secret] = [process.env.PAYPACK_CLIENT_ID?.trim(), process.env.PAYPACK_CLIENT_SECRET?.trim()];
    if (!id || !secret) throw new Error('PAYPACK_CLIENT_ID et PAYPACK_CLIENT_SECRET manquent dans le fichier .env.');
    return new Paypack(id, secret);
  }
  throw new Error(`TICKETS=${mode} n’existe pas. Choix possibles : sinc, paypack.`);
}
