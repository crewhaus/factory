/**
 * Cost folds over durable session logs. A `cost_accrual` line arrives in one
 * of two encodings — the event-log envelope (`{ts, kind, payload: {…}}`) or
 * a flat trace-bus event (fields at the top level) — and this fold accepts
 * both.
 *
 * ---------------------------------------------------------------------------
 * `summary: true` — a roll-up, and why a DIRECTORY-wide fold skips it
 * ---------------------------------------------------------------------------
 * A `summary: true` accrual is never a call: it is a total over calls priced
 * somewhere else. Two publishers emit one. A ROLE-LESS line is the optimizer
 * orchestrator's run total, a sum over per-call accruals in this very file.
 * A ROLE-BEARING one is a NESTED run's roll-up re-published on the parent bus
 * (`@crewhaus/sub-agent-spawner` publishes `cost_accrual{role: "subagent",
 * summary: true}` inside the sub-agent bracket).
 *
 * This fold globs EVERY `sess_*.jsonl` under the harness's session root, and
 * a sub-agent child runs with the parent's `sessionRootDir` — so the child's
 * own session log is a sibling file in the very directory being folded, and
 * runtime-core's cost mirror has already written the child's per-call
 * `cost_accrual{role: "subagent"}` lines into it. Folding the parent's
 * roll-up ON TOP of those lines would count that spend twice. So both kinds
 * of roll-up are skipped here; nothing is lost, because the child's per-call
 * lines carry the same `role` and `profile` the roll-up does and land in the
 * same per-role / per-profile split.
 *
 * The single-file scope is the one that must fold a role-bearing roll-up:
 * `crewhaus cost-summary --session <id>` reads the parent log ALONE and never
 * sees the child's file, and `@crewhaus/cost-tracker` folds it on the live
 * parent bus, where the child's per-call events were published on a different
 * bus. Same flag, opposite answer, because the scope differs.
 *
 * `rollups` reports how many role-bearing roll-ups were SKIPPED, so a reader
 * can see that a nested run happened and that its spend is counted from the
 * child's own log rather than from the parent's summary line. (A child log
 * evicted by the session TTL takes its spend with it — the honest cost of
 * refusing to double-count.)
 *
 * The last-7-days window prefers the line's own `ts`; a ts-less line falls
 * back to its file's mtime (honest approximation, flagged nowhere because it
 * only widens the window, never narrows it).
 */
import { readdirSync, statSync } from "node:fs";
import { SESSION_JSONL_RE } from "./constants";
import { readJsonlCapped } from "./jsonl";
import { resolveContained } from "./safety";
import { reachableSessionRoot } from "./sessions";

export type ModelCostRow = {
  readonly provider: string;
  readonly modelId: string;
  readonly calls: number;
  readonly usdMicros: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /**
   * How many of this model's `calls` had no price. Present only when at least
   * one did: their cost is unknown, so `usdMicros` is what the priced calls
   * cost (a floor), and when `unpricedCalls === calls` nothing is known.
   */
  readonly unpricedCalls?: number;
};

/**
 * 0.6.0 §8.3 — spend grouped by the attribution the 0.6.0 events carry.
 * `role` is `model_response.role` ridden onto the accrual verbatim
 * (`primary` when a priced call carried none — that IS the main turn);
 * `profile` is the `models:` profile of the serving candidate, and a call
 * that resolved no profile is grouped under `"(none)"` rather than dropped,
 * because a per-profile table whose rows do not sum to the total is worse
 * than one that says where the remainder went.
 */
export type RoleCostRow = {
  readonly role: string;
  readonly calls: number;
  readonly usdMicros: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** How many of these `calls` had no price; present only when at least one did, as on a model's row. */
  readonly unpricedCalls?: number;
};

export type ProfileCostRow = {
  readonly profile: string;
  readonly calls: number;
  readonly usdMicros: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** How many of these `calls` had no price; present only when at least one did, as on a model's row. */
  readonly unpricedCalls?: number;
};

/** The role an accrual carrying none belongs to: the main turn. */
export const DEFAULT_COST_ROLE = "primary";

/** The profile bucket for a call that resolved no `models:` profile. */
export const NO_PROFILE = "(none)";

/** One calendar day (UTC) of the trailing-7-day bar series. */
export type DailyCostRow = {
  /** `YYYY-MM-DD` (UTC). */
  readonly day: string;
  readonly usdMicros: number;
  readonly calls: number;
  /** Calls that day nothing could price; present only when > 0, so the day is never a $0 bar. */
  readonly unpricedCalls?: number;
};

export type HarnessCosts = {
  readonly totalUsdMicros: number;
  readonly calls: number;
  /**
   * Per-call accruals nothing could price (`unpriced: true`). Their cost is
   * unknown, so a total beside a non-zero count reads "+ unknown", never as
   * if it were the whole spend. A skipped roll-up's own count is not added:
   * its child's per-call lines are folded on their own (module docblock).
   */
  readonly unpricedCalls: number;
  readonly spend7dUsdMicros: number;
  /**
   * The calls `spend7dUsdMicros` adds up, and how many of them had no price:
   * the same rolling window, so the three are always about the same calls.
   */
  readonly calls7d: number;
  readonly unpricedCalls7d: number;
  readonly byModel: readonly ModelCostRow[];
  /** 0.6.0 — spend by `role`, biggest first (ties broken by name). */
  readonly byRole: readonly RoleCostRow[];
  /** 0.6.0 — spend by `models:` profile, biggest first. */
  readonly byProfile: readonly ProfileCostRow[];
  /**
   * How many role-bearing `summary: true` roll-ups this fold SKIPPED. A
   * nested run's per-call lines are in scope here (its session log is a
   * sibling file), so the roll-up would double-count; the count is reported
   * so a reader can see the nested run happened. See the module docblock.
   */
  readonly rollups: number;
  /**
   * The last 7 UTC calendar days (oldest first, today last), zero-filled so
   * a no-spend day is visibly present. Per-day buckets are calendar-dated,
   * while `spend7dUsdMicros` is a rolling window — the two may differ at the
   * oldest edge by design.
   */
  readonly days: readonly DailyCostRow[];
  /** Session files whose read hit a cap (the totals are floors, not lies). */
  readonly truncatedFiles: number;
  /**
   * Why the cost is unknown, when it is: the sessions folder is unreachable, so no
   * log was read and every total here stands for nothing, never for $0. Null when
   * the logs were read.
   */
  readonly unknown: string | null;
};

type AccrualFields = {
  summary?: boolean;
  role?: string;
  profile?: string;
  provider?: string;
  modelId?: string;
  costUsdMicros?: number;
  unpriced?: boolean;
  inputTokens?: number;
  outputTokens?: number;
  ts?: string;
};

/** One `{calls, usdMicros, inputTokens, outputTokens, unpricedCalls?}` accumulator. */
type Bucket = {
  calls: number;
  usdMicros: number;
  inputTokens: number;
  outputTokens: number;
  unpricedCalls?: number;
};

function fold(
  into: Map<string, Bucket>,
  key: string,
  micros: number,
  inputTokens: number,
  outputTokens: number,
  unpriced: boolean,
): void {
  const b = into.get(key) ?? { calls: 0, usdMicros: 0, inputTokens: 0, outputTokens: 0 };
  b.calls += 1;
  b.usdMicros += micros;
  b.inputTokens += inputTokens;
  b.outputTokens += outputTokens;
  if (unpriced) b.unpricedCalls = (b.unpricedCalls ?? 0) + 1;
  into.set(key, b);
}

/** Biggest spend first; equal spend sorts by key so the order is stable. */
function rankBuckets(buckets: Map<string, Bucket>): Array<{ key: string } & Bucket> {
  return [...buckets.entries()]
    .map(([key, b]) => ({ key, ...b }))
    .sort((a, b) => b.usdMicros - a.usdMicros || a.key.localeCompare(b.key));
}

const WEEK_MS = 7 * 86_400_000;
const DAY_MS = 86_400_000;

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Fold every `sess_*.jsonl` under the harness's resolved session root. */
export function foldHarnessCosts(harnessDir: string, nowMs: number): HarnessCosts {
  const reach = reachableSessionRoot(harnessDir);
  const root = reach.reachable ? reach.root : "";
  let files: string[];
  try {
    files = reach.reachable ? readdirSync(root).filter((f) => SESSION_JSONL_RE.test(f)) : [];
  } catch {
    files = [];
  }
  let totalUsdMicros = 0;
  let calls = 0;
  let spend7d = 0;
  let calls7d = 0;
  let unpricedCalls7d = 0;
  let truncatedFiles = 0;
  let rollups = 0;
  let unpricedCalls = 0;
  const byModel = new Map<string, ModelCostRow>();
  const byRole = new Map<string, Bucket>();
  const byProfile = new Map<string, Bucket>();
  // Zero-filled trailing-7-day buckets, oldest first — the UI bar chart
  // renders absence as a baseline sliver, never as missing data.
  const byDay = new Map<string, { usdMicros: number; calls: number; unpricedCalls: number }>();
  for (let i = 6; i >= 0; i -= 1) {
    byDay.set(utcDay(nowMs - i * DAY_MS), { usdMicros: 0, calls: 0, unpricedCalls: 0 });
  }

  for (const file of files.sort()) {
    // Containment per file: a symlink in the session root must not pull an
    // arbitrary log into the cost fold.
    const path = resolveContained(root, file);
    if (path === undefined) continue;
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      // vanished mid-scan
    }
    const read = readJsonlCapped(path);
    if (read.truncated) truncatedFiles += 1;
    for (const obj of read.objects) {
      if (typeof obj !== "object" || obj === null) continue;
      const top = obj as { kind?: unknown; payload?: unknown; ts?: unknown };
      if (top.kind !== "cost_accrual") continue;
      // Prefer the nested payload (session-log envelope); fall back flat.
      const fields = (
        typeof top.payload === "object" && top.payload !== null ? top.payload : obj
      ) as AccrualFields;
      // See the module docblock: a `summary: true` line is a TOTAL, never a
      // call. Role-less, it sums per-call lines in this very file; role-
      // bearing, it sums a nested run whose own session log is a sibling in
      // this same directory and is folded on its own turn. Either way,
      // folding it here double-counts — so it is skipped, and a role-bearing
      // one is counted into `rollups` so the reader sees it existed.
      const role = typeof fields.role === "string" && fields.role !== "" ? fields.role : undefined;
      if (fields.summary === true) {
        if (role !== undefined) rollups += 1;
        continue;
      }
      const micros = typeof fields.costUsdMicros === "number" ? fields.costUsdMicros : 0;
      const provider = typeof fields.provider === "string" ? fields.provider : "unknown";
      const modelId = typeof fields.modelId === "string" ? fields.modelId : "unknown";
      const inputTokens = typeof fields.inputTokens === "number" ? fields.inputTokens : 0;
      const outputTokens = typeof fields.outputTokens === "number" ? fields.outputTokens : 0;
      const profile =
        typeof fields.profile === "string" && fields.profile !== "" ? fields.profile : NO_PROFILE;
      const unpriced = fields.unpriced === true;
      totalUsdMicros += micros;
      calls += 1;
      if (unpriced) unpricedCalls += 1;
      fold(byRole, role ?? DEFAULT_COST_ROLE, micros, inputTokens, outputTokens, unpriced);
      fold(byProfile, profile, micros, inputTokens, outputTokens, unpriced);
      const tsRaw =
        typeof fields.ts === "string" ? fields.ts : typeof top.ts === "string" ? top.ts : undefined;
      const tsMs =
        tsRaw !== undefined && !Number.isNaN(Date.parse(tsRaw)) ? Date.parse(tsRaw) : mtimeMs;
      if (nowMs - tsMs <= WEEK_MS) {
        spend7d += micros;
        calls7d += 1;
        if (unpriced) unpricedCalls7d += 1;
      }
      const bucket = byDay.get(utcDay(tsMs));
      if (bucket !== undefined) {
        bucket.usdMicros += micros;
        bucket.calls += 1;
        if (unpriced) bucket.unpricedCalls += 1;
      }
      const key = `${provider}/${modelId}`;
      const row = byModel.get(key) ?? {
        provider,
        modelId,
        calls: 0,
        usdMicros: 0,
        inputTokens: 0,
        outputTokens: 0,
      };
      const modelUnpriced = (row.unpricedCalls ?? 0) + (unpriced ? 1 : 0);
      byModel.set(key, {
        provider: row.provider,
        modelId: row.modelId,
        calls: row.calls + 1,
        usdMicros: row.usdMicros + micros,
        inputTokens: row.inputTokens + inputTokens,
        outputTokens: row.outputTokens + outputTokens,
        ...(modelUnpriced > 0 ? { unpricedCalls: modelUnpriced } : {}),
      });
    }
  }

  return {
    totalUsdMicros,
    calls,
    unpricedCalls,
    spend7dUsdMicros: spend7d,
    calls7d,
    unpricedCalls7d,
    byModel: [...byModel.values()].sort((a, b) =>
      `${a.provider}/${a.modelId}`.localeCompare(`${b.provider}/${b.modelId}`),
    ),
    byRole: rankBuckets(byRole).map(({ key, ...b }) => ({ role: key, ...b })),
    byProfile: rankBuckets(byProfile).map(({ key, ...b }) => ({ profile: key, ...b })),
    rollups,
    days: [...byDay.entries()].map(([day, b]) => ({
      day,
      usdMicros: b.usdMicros,
      calls: b.calls,
      ...(b.unpricedCalls > 0 ? { unpricedCalls: b.unpricedCalls } : {}),
    })),
    truncatedFiles,
    unknown: reach.reachable ? null : reach.note,
  };
}
