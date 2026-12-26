export class HttpError extends Error {
  status: number; code: string; extra?: object;
  constructor(status: number, code: string, message: string, extra?: object) { super(message); this.status = status; this.code = code; this.extra = extra; }
}
export const fail = (status: number, code: string, message: string, extra?: object): never => { throw new HttpError(status, code, message, extra); };
export const slow = (ms: number, message: string, vars?: Record<string, string | number>) => { if (ms > 0) fail(429, 'too_many', message, { retryAfterMs: Math.ceil(ms), vars }); };
