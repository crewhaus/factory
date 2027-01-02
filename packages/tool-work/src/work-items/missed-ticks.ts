/**
 * Scheduled work that did not run, and why: a pure fold over a harness's declared
 * schedules, the runs its schedule lanes started, the operator's pause windows and the
 * times the computer woke from sleep. It reads nothing and writes nothing; the caller
 * gathers each input.
 *
 * Every cron tick a schedule expected over the last {@link MISSED_TICKS_WINDOW_MS} is
 * matched to one run of its lane started within {@link ON_TIME_MS} plus the declared jitter
 * of it. An interval lane is judged from the end of one run to the start of the next, as the
 * daemon waits out the period from there: a wait longer than the period and that slack leaves
 * out the ticks in it. One that ran on time is not listed. One that ran later is `late`. One
 * with no run is `paused` when an operator pause covered it, else `busy` when the previous
 * run was still going (a cron lane), else `asleep` when the computer was asleep then (a
 * resume gap), else `not-running`. A run that caught up on missed ticks is
 * listed apart (`caughtUp`), with how many it covered, and the ticks it covered (the ones
 * just before it) are not listed again. At most {@link MISSED_TICKS_MAX}
 * rows are kept, newest first, and `truncated` says when more were found.
 */
import { nextCronMatch } from "@crewhaus/durable-execution";

export const MISSED_TICKS_WINDOW_MS = 7 * 86_400_000;
export const MISSED_TICKS_MAX = 50;
/** A run started this long after its tick still counts as on time. */
export const ON_TIME_MS = 60_000;
/** The most ticks one schedule is expanded to over the window. */
const TICKS_PER_SCHEDULE_MAX = 2_000;
/** A run started this soon after another of its lane ended is the next one of the same wake. */
const NEXT_RUN_MS = 5_000;

export type MissedTickSchedule =
  | {
      readonly lane: string;
      readonly kind: "cron";
      readonly cron: string;
      readonly timezone?: string;
      /** The declared jitter: a run this far either side of its tick is on time. */
      readonly jitterMs?: number;
    }
  | {
      readonly lane: string;
      readonly kind: "interval";
      readonly everyMs: number;
      readonly jitterMs?: number;
    };

/** A run a schedule lane started: when, until when, and how many ticks it caught up on. */
export type LaneRun = {
  readonly lane: string;
  readonly at: number;
  /**
   * When the wake that started it was done with it: the run had ended, or had parked to
   * wait for someone. Absent while it is still going, or when that time is not on record.
   * An end later than the fold's `now` counts as not on record: nothing has ended then.
   */
  readonly endedAt?: number;
  readonly catchUp?: { readonly missed: number };
};

/** An operator pause, from `from` until `to` (still paused when absent). */
export type PauseWindow = { readonly from: number; readonly to?: number };

/** The computer woke at `at` after `gapMs` asleep. */
export type ResumeEvent = { readonly at: number; readonly gapMs: number };

export type MissedTickLabel = "not-running" | "asleep" | "paused" | "busy" | "late";

export type MissedTick = {
  readonly lane: string;
  /** The tick the schedule expected, ISO. */
  readonly at: string;
  readonly label: MissedTickLabel;
};

export type CaughtUp = { readonly lane: string; readonly at: string; readonly missed: number };

export type MissedTickFold = {
  readonly items: readonly MissedTick[];
  readonly caughtUp: readonly CaughtUp[];
  readonly truncated: boolean;
  /** The caller read only the runs since `from` (ISO): no earlier tick was judged. */
  readonly readCapped?: { readonly from: string };
};

export type MissedTickInput = {
  readonly schedules: readonly MissedTickSchedule[];
  readonly runs: readonly LaneRun[];
  readonly pauses?: readonly PauseWindow[];
  readonly resumes?: readonly ResumeEvent[];
  readonly now: number;
  /** When the schedules were declared or the harness was first seen: no tick before it counts. */
  readonly since?: number;
};

/**
 * The cron ticks `schedule` expected after `from` and up to `to`, oldest first. When there
 * are more than {@link TICKS_PER_SCHEDULE_MAX}, the newest of them are kept and `capped` says
 * so.
 */
function cronTicks(
  schedule: Extract<MissedTickSchedule, { kind: "cron" }>,
  from: number,
  to: number,
): { ticks: number[]; capped: boolean } {
  const expand = (start: number): number[] => {
    const out: number[] = [];
    let cursor = start;
    while (out.length < TICKS_PER_SCHEDULE_MAX) {
      let next: number;
      try {
        next = nextCronMatch(schedule.cron, new Date(cursor), schedule.timezone).getTime();
      } catch {
        // No next match (or a time zone this host cannot read): nothing more to expect.
        break;
      }
      if (next > to) break;
      out.push(next);
      cursor = next;
    }
    return out;
  };
  const first = expand(from);
  if (first.length < TICKS_PER_SCHEDULE_MAX) return { ticks: first, capped: false };
  // Too many to check: check the newest stretch of the same length, ending now.
  const span = (first[first.length - 1] as number) - (first[0] as number);
  return { ticks: expand(Math.max(from, to - span)), capped: true };
}

const within = (at: number, from: number, to: number | undefined): boolean =>
  at >= from && (to === undefined || at <= to);

type Found = { lane: string; at: number; label: MissedTickLabel };

/** When a run was over, as far as is known: its end, or its start when no end is on record. */
const doneAt = (run: LaneRun): number => Math.max(run.at, run.endedAt ?? run.at);

/**
 * The run with its end left out when that is later than `now`: a clock that was ahead wrote
 * it, and no lane was busy, or waiting its period out, until a time still to come.
 */
function endKnownBy(run: LaneRun, now: number): LaneRun {
  if (run.endedAt === undefined || run.endedAt <= now) return run;
  const { endedAt: _ahead, ...open } = run;
  return open;
}

/** Why a tick with no run did not run; `busy` says an earlier run of its lane was still going. */
function missedLabel(input: MissedTickInput, tick: number, busy = false): MissedTickLabel {
  if ((input.pauses ?? []).some((p) => within(tick, p.from, p.to))) return "paused";
  if (busy) return "busy";
  if ((input.resumes ?? []).some((r) => within(tick, r.at - r.gapMs, r.at))) return "asleep";
  return "not-running";
}

/**
 * The runs of a lane that a wake already under way started: one wake may start several, one
 * after the other (a run per tenant), so each but the first starts as the one before it
 * ends. `runs` are the lane's, oldest first.
 */
function laterRunsOfAWake(runs: readonly LaneRun[]): ReadonlySet<LaneRun> {
  const later = new Set<LaneRun>();
  let ended = Number.NEGATIVE_INFINITY;
  for (const run of runs) {
    if (run.at >= ended && run.at - ended <= NEXT_RUN_MS) later.add(run);
    if (run.endedAt !== undefined) ended = Math.max(ended, run.endedAt);
  }
  return later;
}

/**
 * A cron lane: each tick is matched to at most one run started within its slack of it
 * ({@link ON_TIME_MS} plus the schedule's jitter) either side, or later but before the
 * next tick's earliest on-time run (`late`). The daemon looks for the next tick once a wake
 * is done, and starts that wake no earlier than the jitter allows. So a tick that falls
 * after the start of an earlier run in `all` (the lane's every run, oldest first) and not
 * after its end is `busy`, whatever run starts after it; and a run in `later` (the next one
 * of a wake under way) that started before the tick's own could have is not the tick's.
 */
function cronFound(
  input: MissedTickInput,
  schedule: Extract<MissedTickSchedule, { kind: "cron" }>,
  ticks: readonly number[],
  runs: readonly LaneRun[],
  covered: ReadonlySet<number>,
  all: readonly LaneRun[],
  later: ReadonlySet<LaneRun>,
): Found[] {
  const jitter = schedule.jitterMs ?? 0;
  const slack = ON_TIME_MS + jitter;
  const used = new Set<number>();
  const out: Found[] = [];
  // The latest end of the runs started before the tick looked at; both only move forward.
  let started = 0;
  let busyUntil = Number.NEGATIVE_INFINITY;
  ticks.forEach((tick, i) => {
    for (; started < all.length && (all[started] as LaneRun).at < tick; started++) {
      const run = all[started] as LaneRun;
      if (run.endedAt !== undefined) busyUntil = Math.max(busyUntil, run.endedAt);
    }
    const next = ticks[i + 1];
    const until = next !== undefined ? Math.max(next - slack, tick + slack + 1) : input.now + 1;
    const index = runs.findIndex(
      (run, j) =>
        !used.has(j) &&
        run.at >= tick - slack &&
        run.at < until &&
        !(run.at < tick - jitter && later.has(run)),
    );
    const match = index >= 0 ? (runs[index] as LaneRun).at : undefined;
    const busy = tick <= busyUntil && !(match !== undefined && match <= tick);
    const ran = busy ? undefined : match;
    if (ran !== undefined) used.add(index);
    if (covered.has(tick)) return;
    if (ran !== undefined) {
      if (ran - tick > slack) out.push({ lane: schedule.lane, at: tick, label: "late" });
      return;
    }
    // A tick inside its slack of now may still be starting.
    if (tick > input.now - slack) return;
    out.push({
      lane: schedule.lane,
      at: tick,
      label: missedLabel(input, tick, busy),
    });
  });
  return out;
}

/**
 * An interval lane: its phase is where its runs fall, never a grid of the window's own. The
 * daemon waits out the period from the end of each wake, so a gap runs from the latest end
 * of the runs before it ({@link doneAt}; one wake may start several) to the next start, from
 * the window's start to the first run when none ran before it, and from the last run to now.
 * One longer than the period plus its slack leaves out the ticks the period would have
 * started in it; the last of them is `late` when the run that ended the gap came before
 * the tick after it. `runs` are the lane's, oldest first.
 */
function intervalFound(
  input: MissedTickInput,
  schedule: Extract<MissedTickSchedule, { kind: "interval" }>,
  windowStart: number,
  runs: readonly LaneRun[],
): { found: Found[]; capped: boolean } {
  const every = schedule.everyMs;
  const out: Found[] = [];
  if (!(every > 0)) return { found: out, capped: false };
  const slack = ON_TIME_MS + (schedule.jitterMs ?? 0);
  // Each gap: from when the period runs, and the run that ended it (none for the last).
  const gaps: { from: number; end?: number }[] = [];
  let done = Number.NEGATIVE_INFINITY;
  for (const run of runs) {
    if (run.at > input.now) break;
    // With no run before the window, the window's start stands for the last run's end.
    if (run.at > windowStart) {
      gaps.push({ from: done === Number.NEGATIVE_INFINITY ? windowStart : done, end: run.at });
    }
    done = Math.max(done, doneAt(run));
  }
  gaps.push({ from: done === Number.NEGATIVE_INFINITY ? windowStart : done });
  let capped = false;
  // From the newest tick back, so that none past the cap is visited.
  back: for (let i = gaps.length - 1; i >= 0; i--) {
    const { from, end } = gaps[i] as { from: number; end?: number };
    const limit = end !== undefined ? end - slack : input.now - slack;
    for (let n = Math.ceil((limit - from) / every) - 1; n > 0; n--) {
      const tick = from + n * every;
      if (tick < windowStart) break;
      if (out.length >= TICKS_PER_SCHEDULE_MAX) {
        capped = true;
        break back;
      }
      const late = end !== undefined && end < tick + every;
      out.push({
        lane: schedule.lane,
        at: tick,
        label: late ? "late" : missedLabel(input, tick),
      });
    }
  }
  return { found: out.reverse(), capped };
}

/** Fold the inputs into the missed ticks over the last week. Pure. */
export function foldMissedTicks(input: MissedTickInput): MissedTickFold {
  const windowStart = Math.max(input.now - MISSED_TICKS_WINDOW_MS, input.since ?? 0);
  const found: Found[] = [];
  const caughtUp: CaughtUp[] = [];
  let capped = false;
  for (const run of input.runs) {
    if (run.catchUp !== undefined && run.at >= windowStart && run.at <= input.now) {
      caughtUp.push({
        lane: run.lane,
        at: new Date(run.at).toISOString(),
        missed: run.catchUp.missed,
      });
    }
  }
  for (const schedule of input.schedules) {
    const laneRuns = input.runs
      .filter((run) => run.lane === schedule.lane)
      .map((run) => endKnownBy(run, input.now))
      .sort((a, b) => a.at - b.at);
    let lane: Found[];
    if (schedule.kind === "interval") {
      // A wake that caught up is a run too: the daemon was up then.
      const got = intervalFound(input, schedule, windowStart, laneRuns);
      capped ||= got.capped;
      lane = got.found;
    } else {
      const expanded = cronTicks(schedule, windowStart, input.now);
      capped ||= expanded.capped;
      // A wake that caught up stands for the ticks it covered: the ones just before it.
      const covered = new Set<number>();
      const later = laterRunsOfAWake(laneRuns);
      for (const [i, run] of laneRuns.entries()) {
        if (run.catchUp === undefined) continue;
        // The wake's first run stands for it: a tick that came after that one was not caught up on.
        if (later.has(run) && laneRuns[i - 1]?.catchUp !== undefined) continue;
        const prior = expanded.ticks.filter((tick) => tick < run.at);
        for (const tick of prior.slice(Math.max(0, prior.length - run.catchUp.missed))) {
          covered.add(tick);
        }
      }
      const runs = laneRuns.filter((run) => run.catchUp === undefined);
      lane = cronFound(input, schedule, expanded.ticks, runs, covered, laneRuns, later);
    }
    if (schedule.kind === "interval") {
      // The ticks a catch-up wake covered are the missed ones just before it, back to the
      // run before it: an earlier gap stays, however many ticks the wake counted.
      let before = Number.NEGATIVE_INFINITY;
      for (const run of laneRuns) {
        if (run.catchUp !== undefined) {
          const after = before;
          const prior = lane.filter((tick) => tick.at > after && tick.at < run.at);
          const drop = new Set(prior.slice(Math.max(0, prior.length - run.catchUp.missed)));
          lane = lane.filter((tick) => !drop.has(tick));
        }
        before = run.at;
      }
    }
    found.push(...lane);
  }
  found.sort((a, b) => b.at - a.at || (a.lane < b.lane ? -1 : a.lane > b.lane ? 1 : 0));
  caughtUp.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return {
    items: found.slice(0, MISSED_TICKS_MAX).map((tick) => ({
      lane: tick.lane,
      at: new Date(tick.at).toISOString(),
      label: tick.label,
    })),
    caughtUp: caughtUp.slice(0, MISSED_TICKS_MAX),
    truncated: capped || found.length > MISSED_TICKS_MAX || caughtUp.length > MISSED_TICKS_MAX,
  };
}

const DURATION_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** One declared schedule, read loosely; `undefined` for anything the spec would refuse. */
function scheduleOf(raw: unknown, lane: string): MissedTickSchedule | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const jitterMs = typeof r["jitter"] === "string" ? durationMs(r["jitter"]) : undefined;
  const jitter = jitterMs !== undefined && jitterMs > 0 ? { jitterMs } : {};
  if (r["kind"] === "cron" && typeof r["cron"] === "string") {
    return {
      lane,
      kind: "cron",
      cron: r["cron"],
      ...(typeof r["timezone"] === "string" ? { timezone: r["timezone"] } : {}),
      ...jitter,
    };
  }
  if (r["kind"] === "interval" && typeof r["every"] === "string") {
    const everyMs = durationMs(r["every"]);
    if (everyMs === undefined) return undefined;
    return { lane, kind: "interval", everyMs, ...jitter };
  }
  return undefined;
}

/** A duration like `30s`, `5m` or `500ms` in ms; `undefined` for anything else. */
function durationMs(text: string): number | undefined {
  const m = text.match(/^(\d+)(ms|s|m|h|d)$/);
  const unit = m?.[2] !== undefined ? DURATION_MS[m[2]] : undefined;
  if (m === null || unit === undefined) return undefined;
  return Number.parseInt(m[1] ?? "0", 10) * unit;
}

/**
 * The schedules a spec declares, from its parsed YAML read loosely: the object form as
 * lane `schedule`, each list entry as `schedule:<name>`. Anything malformed is left out.
 */
export function declaredSchedules(spec: unknown): MissedTickSchedule[] {
  if (typeof spec !== "object" || spec === null) return [];
  const block = (spec as Record<string, unknown>)["schedule"];
  if (Array.isArray(block)) {
    return block.flatMap((entry) => {
      const name = (entry as Record<string, unknown> | null)?.["name"];
      const one = typeof name === "string" ? scheduleOf(entry, `schedule:${name}`) : undefined;
      return one !== undefined ? [one] : [];
    });
  }
  const one = scheduleOf(block, "schedule");
  return one !== undefined ? [one] : [];
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

/** A tick as a short weekday and UTC time: `Tue 14:00 UTC`. */
export function tickWords(iso: string): string {
  const d = new Date(iso);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${WEEKDAYS[d.getUTCDay()]} ${hh}:${mm} UTC`;
}

const REASON_WORDS: Readonly<Record<Exclude<MissedTickLabel, "late">, string>> = {
  "not-running": "the harness wasn't running.",
  asleep: "this computer was asleep.",
  paused: "it was paused.",
  busy: "the previous run was still going.",
};

/** One feed row per lane and reason: what did not run, why, and the verb that runs it now. */
export type MissedTickRow = {
  readonly lane: string;
  readonly label: MissedTickLabel | "caught-up";
  readonly text: string;
  readonly ticks: readonly string[];
  readonly verb: string;
};

/** The command that wakes a lane now: for the harness named, when one is. */
function wakeVerb(lane: string, harness: string | undefined): string {
  return harness !== undefined
    ? `crewhaus daemon wake ${harness} --lane ${lane}`
    : `crewhaus daemon wake --lane ${lane}`;
}

/** The fold as feed rows, newest first: missed ticks grouped by lane and reason, then catch-ups. */
export function missedTickRows(fold: MissedTickFold, harness?: string): MissedTickRow[] {
  const groups = new Map<string, { lane: string; label: MissedTickLabel; ticks: string[] }>();
  for (const tick of fold.items) {
    const key = `${tick.lane}\u0000${tick.label}`;
    const group = groups.get(key) ?? { lane: tick.lane, label: tick.label, ticks: [] };
    group.ticks.push(tick.at);
    groups.set(key, group);
  }
  const join = (ticks: readonly string[]): string => {
    const words = [...ticks].reverse().map(tickWords);
    return words.length <= 1
      ? (words[0] ?? "")
      : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
  };
  const rows: MissedTickRow[] = [...groups.values()].map((group) => ({
    lane: group.lane,
    label: group.label,
    text:
      group.label === "late"
        ? `Ran late after ${join(group.ticks)}.`
        : `Didn't run ${join(group.ticks)}: ${REASON_WORDS[group.label]}`,
    ticks: group.ticks,
    verb: wakeVerb(group.lane, harness),
  }));
  for (const caught of fold.caughtUp) {
    rows.push({
      lane: caught.lane,
      label: "caught-up",
      text: "Missed while this computer slept; ran once when it woke.",
      ticks: [caught.at],
      verb: wakeVerb(caught.lane, harness),
    });
  }
  return rows;
}
