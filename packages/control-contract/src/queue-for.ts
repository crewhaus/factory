/**
 * How long a queued run may wait before it is cancelled (`runs.create`'s `queueFor`): a
 * whole number of seconds, minutes, hours or days, at most seven days, 24 hours when the
 * request names none.
 */
export const QUEUE_FOR_RE = /^[1-9][0-9]*(s|m|h|d)$/;
export const QUEUE_FOR_MAX_MS = 7 * 86_400_000;
export const QUEUE_FOR_DEFAULT = "24h";

const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** A `queueFor` value in ms; `NaN` when it does not fit the grammar. */
export function queueForMs(value: string): number {
  const m = QUEUE_FOR_RE.exec(value);
  if (m === null) return Number.NaN;
  return Number.parseInt(value, 10) * UNIT_MS[m[1] as keyof typeof UNIT_MS];
}
