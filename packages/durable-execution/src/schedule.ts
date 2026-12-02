/**
 * Loop contract 0.4 (Batch F, temporal contract / G84 schedule half) — the
 * runtime the daemon-able bundles (channel / batch) arm their `schedule:`
 * wake loop with. The compiler lowers `schedule:` into an `IrSchedule`
 * (cron OR interval, durations already normalized to ms); the emitters embed
 * the numeric-literal {@link WakeSchedule} and hand `armSchedule` the wake
 * callback, so all of the cron arithmetic lives HERE — one tested place —
 * instead of duplicated across two emitted daemon templates.
 *
 * `WakeSchedule` is the IR's `IrSchedule` MINUS `instructions` (the synthetic
 * wake prompt is the emitter's concern, threaded into `onWake`): the schedule
 * runtime only decides *when* to fire, never *what* to run. That keeps this
 * package free of any `@crewhaus/ir` dependency.
 *
 * The cron parser is a pragmatic 5-/6-field matcher: `*`, `?`, numeric,
 * lists (`a,b`), ranges (`a-b`), and steps (`* /n`, `a/n`, `a-b/n`), plus
 * month/weekday names, evaluated in an IANA timezone (default UTC). The
 * Quartz-style extensions (`L`, `W`, `#`) are not interpreted — a field
 * containing one is treated as a wildcard so the daemon never crashes on a
 * cron it cannot fully model. The spec is the gate before this runtime: its
 * `schedule.cron` regex checks the syntax, and it refuses a `timezone` the
 * runtime does not know and a cron whose days its months never have.
 */

/** IR's `IrSchedule` without `instructions` — the "when", never the "what". */
export type WakeSchedule =
  | {
      readonly kind: "cron";
      /** A 5- or 6-field cron expression (6-field is second-first, Quartz). */
      readonly cron: string;
      /** IANA tz the cron evaluates in; absent → UTC. */
      readonly timezone?: string;
      /** Random +/- delay per wake, in ms. Absent → fire exactly on time. */
      readonly jitterMs?: number;
      /** Ticks missed while nothing was armed: see {@link armSchedule}. Absent → none. */
      readonly catchUp?: "once" | "skip";
    }
  | {
      readonly kind: "interval";
      readonly everyMs: number;
      readonly jitterMs?: number;
      readonly catchUp?: "once" | "skip";
    };

/** What one wake is told: set only for the wake that catches up on missed ticks. */
export type WakeTick = { readonly catchUp?: { readonly missed: number } };

/** A `skip` schedule's timer that fires later than this after its recorded time does not wake. */
export const CATCH_UP_LATE_MS = 60_000;

/** The most missed ticks one catch-up counts. */
export const CATCH_UP_MAX_COUNT = 1000;

const MONTH_NAMES: Readonly<Record<string, number>> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};
const DOW_NAMES: Readonly<Record<string, number>> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

/** A parsed cron field: `"*"` matches anything, otherwise a value set. */
type FieldMatch = "*" | ReadonlySet<number>;

function fieldMatches(field: FieldMatch, n: number): boolean {
  return field === "*" || field.has(n);
}

/**
 * Parse one cron field into a {@link FieldMatch}. Unrecognised tokens (the
 * `L`/`W`/`#` Quartz extensions) collapse the whole field to `"*"` — a
 * fail-open the daemon can survive rather than a throw that would kill the
 * scheduler.
 */
function parseField(
  field: string,
  min: number,
  max: number,
  names?: Readonly<Record<string, number>>,
): FieldMatch {
  const trimmed = field.trim();
  if (trimmed === "*" || trimmed === "?") return "*";
  if (/[LW#]/i.test(trimmed)) return "*";

  const out = new Set<number>();
  const tok = (t: string): number => {
    const named = names?.[t.toLowerCase()];
    return named !== undefined ? named : Number.parseInt(t, 10);
  };

  for (const part of trimmed.split(",")) {
    const slash = part.indexOf("/");
    const rangeText = slash >= 0 ? part.slice(0, slash) : part;
    const step = slash >= 0 ? Math.max(1, Number.parseInt(part.slice(slash + 1), 10) || 1) : 1;

    let lo: number;
    let hi: number;
    if (rangeText === "*" || rangeText === "?" || rangeText === "") {
      lo = min;
      hi = max;
    } else if (rangeText.includes("-")) {
      const [a, b] = rangeText.split("-");
      lo = tok(a ?? "");
      hi = tok(b ?? "");
    } else {
      lo = tok(rangeText);
      // `a/n` (a bare start with a step) means "a, a+n, a+2n, … up to max".
      hi = slash >= 0 ? max : lo;
    }
    if (Number.isNaN(lo) || Number.isNaN(hi)) return "*";
    // Walk only the values inside [min, max]: the first in-range value of
    // `lo, lo+step, …`, up to the smaller of `hi` and `max`.
    let v = lo;
    if (v < min) {
      v = Number.isFinite(step) ? v + Math.ceil((min - v) / step) * step : Number.POSITIVE_INFINITY;
    }
    for (const end = Math.min(hi, max); v <= end; v += step) out.add(v);
  }
  return out.size === 0 ? "*" : out;
}

type WallClock = {
  readonly minute: number;
  readonly hour: number;
  readonly dom: number;
  readonly month: number;
  readonly dow: number;
};

const WEEKDAY_INDEX: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/** The most time zones {@link wallClock} keeps a formatter for. */
const FORMATTER_CACHE_MAX = 16;
const formatters = new Map<string, Intl.DateTimeFormat>();

/**
 * One `Intl.DateTimeFormat` per time zone, built on first use and reused
 * after. It holds at most {@link FORMATTER_CACHE_MAX} zones, dropping the
 * oldest first. A zone `Intl` rejects throws its `RangeError` and is never
 * kept.
 */
function formatterFor(timezone: string): Intl.DateTimeFormat {
  const cached = formatters.get(timezone);
  if (cached !== undefined) return cached;
  const made = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour12: false,
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    weekday: "short",
  });
  if (formatters.size >= FORMATTER_CACHE_MAX) {
    const oldest = formatters.keys().next().value;
    if (oldest !== undefined) formatters.delete(oldest);
  }
  formatters.set(timezone, made);
  return made;
}

/** Wall-clock fields of `date` in `timezone` (UTC when absent). */
function wallClock(date: Date, timezone?: string): WallClock {
  if (timezone === undefined) {
    return {
      minute: date.getUTCMinutes(),
      hour: date.getUTCHours(),
      dom: date.getUTCDate(),
      month: date.getUTCMonth() + 1,
      dow: date.getUTCDay(),
    };
  }
  const parts = formatterFor(timezone).formatToParts(date);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? "";
  const hour24 = Number.parseInt(get("hour"), 10);
  return {
    minute: Number.parseInt(get("minute"), 10),
    // Intl with hour12:false yields "24" for midnight in some ICU builds.
    hour: hour24 === 24 ? 0 : hour24,
    dom: Number.parseInt(get("day"), 10),
    month: Number.parseInt(get("month"), 10),
    dow: WEEKDAY_INDEX[get("weekday")] ?? 0,
  };
}

const MINUTE_MS = 60_000;
const CRON_SEARCH_MINUTES = 366 * 24 * 60; // give up after a year without a match

/** How far ahead one {@link nextCronMatch} search looks, in ms. */
export const CRON_SEARCH_HORIZON_MS = CRON_SEARCH_MINUTES * MINUTE_MS;

/**
 * A cron has no match within {@link CRON_SEARCH_HORIZON_MS} of where the search began:
 * every time it names falls in an hour its time zone skips, say. {@link armSchedule}
 * leaves such a schedule with no next wake and searches again later; it never throws it.
 */
export class NoWakeError extends Error {
  override readonly name = "NoWakeError";
}

/**
 * The next `Date` strictly after `from` at which `cron` fires, evaluated in
 * `timezone` (UTC when absent); a {@link NoWakeError} when none falls within a year.
 * Minute-granularity search; a 6-field cron's
 * leading seconds field picks the smallest matching second inside the
 * matched minute. Standard day-of-month / day-of-week rule: when BOTH are
 * restricted the match is their UNION; when one is `*` the other decides.
 */
export function nextCronMatch(cron: string, from: Date, timezone?: string): Date {
  const fields = cron.trim().split(/\s+/);
  const [secR, minR, hourR, domR, monR, dowR] = fields.length >= 6 ? fields : ["0", ...fields];

  const secSet = parseField(secR ?? "0", 0, 59);
  const minSet = parseField(minR ?? "*", 0, 59);
  const hourSet = parseField(hourR ?? "*", 0, 23);
  const domSet = parseField(domR ?? "*", 1, 31);
  const monSet = parseField(monR ?? "*", 1, 12, MONTH_NAMES);
  const dowRaw = parseField(dowR ?? "*", 0, 7, DOW_NAMES);
  // Normalize Sunday: cron accepts both 0 and 7.
  const dowSet: FieldMatch =
    dowRaw === "*" ? "*" : new Set([...dowRaw].map((d) => (d === 7 ? 0 : d)));

  const domRestricted = domSet !== "*";
  const dowRestricted = dowSet !== "*";

  // Search minute-by-minute from the CURRENT minute (so a 6-field cron whose
  // matching second is still ahead inside `from`'s own minute is found), and
  // accept only a whole timestamp STRICTLY after `from`.
  const fromMs = from.getTime();
  let t = new Date(Math.floor(fromMs / MINUTE_MS) * MINUTE_MS);
  for (let i = 0; i <= CRON_SEARCH_MINUTES; i++) {
    const wc = wallClock(t, timezone);
    const domOk = fieldMatches(domSet, wc.dom);
    const dowOk = fieldMatches(dowSet, wc.dow);
    const dayOk = domRestricted && dowRestricted ? domOk || dowOk : domRestricted ? domOk : dowOk;
    if (
      dayOk &&
      fieldMatches(minSet, wc.minute) &&
      fieldMatches(hourSet, wc.hour) &&
      fieldMatches(monSet, wc.month)
    ) {
      for (let s = 0; s <= 59; s++) {
        if (!fieldMatches(secSet, s)) continue;
        const candidate = t.getTime() + s * 1000;
        if (candidate > fromMs) return new Date(candidate);
      }
    }
    t = new Date(t.getTime() + MINUTE_MS);
  }
  throw new NoWakeError(`no next wake: cron "${cron}" matches no time within a year`);
}

/**
 * Milliseconds to wait from `fromMs` before the next wake. Jitter (when
 * declared) adds a uniform `+/- jitterMs` offset drawn from `rand`
 * (`Math.random` by default); the result never goes negative.
 */
export function nextWakeDelayMs(
  schedule: WakeSchedule,
  fromMs: number,
  rand: () => number = Math.random,
): number {
  const base =
    schedule.kind === "interval"
      ? schedule.everyMs
      : nextCronMatch(schedule.cron, new Date(fromMs), schedule.timezone).getTime() - fromMs;
  const jitter =
    schedule.jitterMs !== undefined && schedule.jitterMs > 0
      ? (rand() * 2 - 1) * schedule.jitterMs
      : 0;
  return Math.max(0, Math.round(base + jitter));
}

/**
 * How many times `schedule` was due after `lastMs` and up to `nowMs`, at most
 * {@link CATCH_UP_MAX_COUNT}: interval ticks by `everyMs`, cron ticks by
 * {@link nextCronMatch} in the schedule's time zone (jitter aside). A cron with no
 * further match counts what it found.
 */
export function missedTicks(schedule: WakeSchedule, lastMs: number, nowMs: number): number {
  if (!(nowMs > lastMs)) return 0;
  if (schedule.kind === "interval") {
    return schedule.everyMs > 0
      ? Math.min(CATCH_UP_MAX_COUNT, Math.floor((nowMs - lastMs) / schedule.everyMs))
      : 0;
  }
  let count = 0;
  let cursor = lastMs;
  while (count < CATCH_UP_MAX_COUNT) {
    let next: number;
    try {
      next = nextCronMatch(schedule.cron, new Date(cursor), schedule.timezone).getTime();
    } catch (err) {
      if (err instanceof NoWakeError) break;
      throw err;
    }
    if (next > nowMs) break;
    count += 1;
    cursor = next;
  }
  return count;
}

export interface ArmScheduleHandlers {
  /**
   * Runs on every wake; awaited so overlapping ticks can't stack. The wake that
   * catches up on missed ticks is told how many (`tick.catchUp.missed`).
   */
  readonly onWake: (tick?: WakeTick) => void | Promise<void>;
  /**
   * When this schedule last woke, in epoch ms, or `undefined` when that is not known:
   * read once, at arm, by a `catchUp: "once"` schedule.
   */
  readonly lastWakeAt?: () => number | undefined;
  /** A thrown `onWake` lands here instead of crashing the scheduler. */
  readonly onError?: (err: unknown) => void;
  readonly now?: () => number;
  readonly rand?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

export interface ArmedSchedule {
  /** Stop the loop and clear any pending timer. Idempotent. */
  cancel(): void;
  /**
   * The recorded fire time of the next wake, in epoch ms, jitter included.
   * `undefined` while no wake is pending: during a wake (until it re-arms)
   * and after `cancel()`.
   */
  nextAt(): number | undefined;
}

/**
 * The longest single timer {@link armSchedule} sets, in ms: the largest delay
 * a JS timer holds. A later wake waits through several timers of at most this
 * length and wakes once, at its recorded fire time.
 */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Arm a self-rescheduling wake loop for `schedule`. Each tick computes its
 * OWN next delay (so cron drift and per-wake jitter stay correct across a
 * long-lived daemon) and re-arms only AFTER `onWake` resolves, so a slow tick
 * can never overlap itself. All timing seams (`now`/`rand`/`setTimer`) are
 * injectable for deterministic tests. Returns a handle: `cancel()` is what the
 * daemon's shutdown path calls, and `nextAt()` is the next wake's recorded
 * fire time, so reading it does no schedule arithmetic. No single timer is
 * set for longer than {@link MAX_TIMER_MS}.
 *
 * A cron with no wake within a year ({@link NoWakeError}), at arm or at any
 * re-arm, leaves the loop armed with no next wake: `nextAt()` is `undefined`,
 * `onError` hears the reason once, and the loop waits out
 * {@link CRON_SEARCH_HORIZON_MS} (in timer-sized parts) and searches again. No
 * re-arm ever rejects. A time zone the runtime does not know still throws at arm.
 *
 * `catchUp` decides what ticks missed while nothing was armed come to:
 *
 * | `catchUp` | At arm | A timer that fires late |
 * |---|---|---|
 * | absent | the next due time, nothing for ticks missed | it wakes once |
 * | `once` | when `lastWakeAt()` is known and at least one tick fell after it, one wake at once, told `catchUp.missed` ({@link missedTicks}); then the next due time | it wakes once |
 * | `skip` | the next due time | more than {@link CATCH_UP_LATE_MS} after its recorded time, it re-arms without waking |
 */
export function armSchedule(schedule: WakeSchedule, handlers: ArmScheduleHandlers): ArmedSchedule {
  const now = handlers.now ?? Date.now;
  const rand = handlers.rand ?? Math.random;
  const setTimer = handlers.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer =
    handlers.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));

  let cancelled = false;
  let handle: unknown;
  let nextAtMs: number | undefined;
  /** Whether `onError` has heard that no wake can be computed, since the last wake was. */
  let noWakeSaid = false;

  // Wait until `at`, in timer-sized parts, then search for the next wake again.
  const searchAgainAt = (at: number): void => {
    const remaining = at - now();
    const part = Math.min(Math.max(remaining, 0), MAX_TIMER_MS);
    handle = setTimer(() => {
      if (cancelled) return;
      if (at - now() > 0) {
        searchAgainAt(at);
        return;
      }
      rearm();
    }, part);
  };

  // Re-arm from inside a timer or a finished wake: a failure here reaches `onError`,
  // never an unhandled rejection.
  const rearm = (): void => {
    try {
      scheduleNext();
    } catch (err) {
      handlers.onError?.(err);
    }
  };

  // One wake, then the next due time.
  const fire = (tick?: WakeTick): void => {
    nextAtMs = undefined;
    void (async () => {
      try {
        await (tick !== undefined ? handlers.onWake(tick) : handlers.onWake());
      } catch (err) {
        handlers.onError?.(err);
      }
      rearm();
    })();
  };

  // Wait `ms` toward the recorded `nextAtMs`. A wait longer than one timer
  // holds is set in parts: when a part ends before `nextAtMs`, the next part
  // is set for what remains and `onWake` does not run.
  const waitFor = (ms: number): void => {
    const part = Math.min(ms, MAX_TIMER_MS);
    handle = setTimer(() => {
      if (cancelled) return;
      if (part < ms && nextAtMs !== undefined) {
        const remaining = nextAtMs - now();
        if (remaining > 0) {
          waitFor(remaining);
          return;
        }
      }
      if (
        schedule.catchUp === "skip" &&
        nextAtMs !== undefined &&
        now() - nextAtMs > CATCH_UP_LATE_MS
      ) {
        nextAtMs = undefined;
        rearm();
        return;
      }
      fire();
    }, part);
  };

  const scheduleNext = (): void => {
    if (cancelled) return;
    const from = now();
    let delay: number;
    try {
      delay = nextWakeDelayMs(schedule, from, rand);
    } catch (err) {
      if (!(err instanceof NoWakeError)) throw err;
      nextAtMs = undefined;
      if (!noWakeSaid) {
        noWakeSaid = true;
        handlers.onError?.(err);
      }
      searchAgainAt(from + CRON_SEARCH_HORIZON_MS);
      return;
    }
    noWakeSaid = false;
    nextAtMs = from + delay;
    waitFor(delay);
  };

  const last = schedule.catchUp === "once" ? handlers.lastWakeAt?.() : undefined;
  const missed =
    last !== undefined && Number.isFinite(last) ? missedTicks(schedule, last, now()) : 0;
  if (missed > 0) {
    nextAtMs = now();
    handle = setTimer(() => {
      if (cancelled) return;
      fire({ catchUp: { missed } });
    }, 0);
  } else {
    scheduleNext();
  }
  return {
    cancel(): void {
      cancelled = true;
      nextAtMs = undefined;
      if (handle !== undefined) clearTimer(handle);
    },
    nextAt(): number | undefined {
      return nextAtMs;
    },
  };
}

/** One named lane of {@link armScheduleLanes}: a wake schedule plus its name. */
export type WakeScheduleLane = WakeSchedule & { readonly name: string };

export interface ArmScheduleLanesHandlers {
  /** Runs on every wake of lane `name`; awaited so that lane's ticks can't stack. */
  readonly onWake: (name: string, tick?: WakeTick) => void | Promise<void>;
  /** When lane `name` last woke ({@link ArmScheduleHandlers.lastWakeAt}). */
  readonly lastWakeAt?: (name: string) => number | undefined;
  /** A thrown `onWake` lands here, with the lane's name, instead of crashing the scheduler. */
  readonly onError?: (err: unknown, name: string) => void;
  readonly now?: () => number;
  readonly rand?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

/** The handle {@link armScheduleLanes} returns. */
export interface ArmedScheduleLanes {
  /** Stop every lane and clear its pending timer. Idempotent. */
  cancel(): void;
  /**
   * Lane `name`'s {@link ArmedSchedule.nextAt}: its next wake's recorded
   * fire time. `undefined` for an unknown name, while that lane is in a wake,
   * and for every name after `cancel()`.
   */
  nextAt(name: string): number | undefined;
}

/** The most lanes one daemon arms; the spec's list form takes no more. */
const MAX_SCHEDULE_LANES = 8;

/**
 * Arm several named wake loops (#514): one {@link armSchedule} per lane, so
 * each lane computes its own next delay and re-arms only after its OWN wake
 * resolves. A slow tick in one lane never delays or overlaps another, and a
 * failed wake reaches `onError` with the lane's name and that lane re-arms.
 *
 * Throws a `TypeError`, before arming anything, for zero lanes, more than
 * eight, an empty name or a repeated one: the name is how a wake is
 * dispatched, so two lanes may not share one. The lane-name grammar itself is
 * the spec's and the control contract's. Lanes arm in order; when arming one
 * throws (a time zone it does not know), every lane already armed is
 * cancelled and the same error is rethrown, so nothing stays armed and no
 * later lane is armed. A lane whose cron has no wake within a year is not a
 * throw: it stays armed with no next wake ({@link armSchedule}), its
 * `onError` hears why once, and every other lane arms as usual. `cancel()` cancels every lane and is idempotent;
 * `nextAt(name)` is that lane's recorded next fire time.
 */
export function armScheduleLanes(
  lanes: ReadonlyArray<WakeScheduleLane>,
  handlers: ArmScheduleLanesHandlers,
): ArmedScheduleLanes {
  if (lanes.length === 0) throw new TypeError("armScheduleLanes: at least one lane is required");
  if (lanes.length > MAX_SCHEDULE_LANES) {
    throw new TypeError(
      `armScheduleLanes: at most ${MAX_SCHEDULE_LANES} lanes, got ${lanes.length}`,
    );
  }
  const names = new Set<string>();
  for (const lane of lanes) {
    if (typeof lane.name !== "string" || lane.name === "") {
      throw new TypeError("armScheduleLanes: every lane needs a non-empty name");
    }
    if (names.has(lane.name)) {
      throw new TypeError(`armScheduleLanes: lane name "${lane.name}" is used twice`);
    }
    names.add(lane.name);
  }

  const armed = new Map<string, ArmedSchedule>();
  for (const lane of lanes) {
    const { name } = lane;
    try {
      armed.set(
        name,
        armSchedule(lane, {
          onWake: (tick) =>
            tick !== undefined ? handlers.onWake(name, tick) : handlers.onWake(name),
          ...(handlers.lastWakeAt !== undefined
            ? { lastWakeAt: () => handlers.lastWakeAt?.(name) }
            : {}),
          onError: (err) => handlers.onError?.(err, name),
          ...(handlers.now !== undefined ? { now: handlers.now } : {}),
          ...(handlers.rand !== undefined ? { rand: handlers.rand } : {}),
          ...(handlers.setTimer !== undefined ? { setTimer: handlers.setTimer } : {}),
          ...(handlers.clearTimer !== undefined ? { clearTimer: handlers.clearTimer } : {}),
        }),
      );
    } catch (err) {
      for (const one of armed.values()) one.cancel();
      throw err;
    }
  }
  let cancelled = false;
  return {
    cancel(): void {
      if (cancelled) return;
      cancelled = true;
      for (const one of armed.values()) one.cancel();
    },
    nextAt(name: string): number | undefined {
      if (cancelled) return undefined;
      return armed.get(name)?.nextAt();
    },
  };
}
