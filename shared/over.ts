/** A concert that was announced but whose date is long gone is over for the public, even if nobody pressed a button. Going live or moving the date brings it back. */
export const OVER_AFTER_MS = 12 * 3600_000;
export const shownStatus = <S extends string>(status: S, startsAt: number, now = Date.now()): S | 'ended' => (status === 'scheduled' && startsAt + OVER_AFTER_MS < now ? 'ended' : status);
