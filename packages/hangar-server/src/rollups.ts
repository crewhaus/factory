/**
 * The manager caching contract: fleet rollups must not walk every session JSONL
 * of a hundred harnesses on every paint.
 *
 * One JSON per harness under `<hangarRoot>/cache/<hrnId>.json` holds the
 * expensive figures (lastEval, sessionCount, feedbackCount, spend7d, cost
 * breakdown) keyed by a DIGEST of the source files consulted — names,
 * mtimes, and sizes only, so a digest check stats directories but never
 * reads a transcript. Digest mismatch → recompute lazily; matching digest →
 * serve cached with its honest `cachedAt`. The cache is rebuildable and
 * never authoritative: deleting the cache dir is always safe, which a test
 * asserts.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { extractFeedbackRecords, mergeFeedback } from "@crewhaus/feedback-distill";
import { type LastEval, lastEvalFor } from "@crewhaus/harness-inventory";
import { SESSION_JSONL_RE, SESSION_JSON_RE } from "./constants";
import { type HarnessCosts, foldHarnessCosts } from "./costs";
import { readRunEntries } from "./eval-files";
import { readJsonlCapped } from "./jsonl";
import { resolveContained } from "./safety";
import { reachableSessionRoot } from "./sessions";
import { isoInstantOf, nameOf } from "./v1/quality-fields";

export type HarnessRollup = {
  readonly digest: string;
  readonly cachedAt: string;
  readonly lastEval: LastEval | null;
  /** Null when the sessions folder is unreachable: the count is unknown, not zero. */
  readonly sessionCount: number | null;
  readonly feedbackCount: number;
  /** USD micros accrued in the trailing 7 days; null when unknown (the sessions folder is unreachable). */
  readonly spend7d: number | null;
  /**
   * The calls `spend7d` adds up, and how many of them had no price (their cost is
   * unknown, so `spend7d` is then a floor, or nothing at all when none had one).
   * Each is null exactly when `spend7d` is.
   */
  readonly calls7d: number | null;
  readonly unpricedCalls7d: number | null;
  readonly costBreakdown: HarnessCosts;
};

const HRN_FILE_RE = /^hrn_[0-9a-f]{16}\.json$/;

function statLine(path: string): string {
  try {
    const s = statSync(path);
    return `${path}:${s.mtimeMs}:${s.size}`;
  } catch {
    return `${path}:absent`;
  }
}

function dirLines(dir: string, filter?: (name: string) => boolean): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [`${dir}:absent`];
  }
  return names
    .filter((n) => (filter ? filter(n) : true))
    .sort()
    .map((n) => {
      // Stat only what stays inside the directory we were asked about — a
      // planted symlink must not leak a foreign file's size/mtime into the
      // digest (and, via invalidation timing, its change history).
      const path = resolveContained(dir, n);
      return path === undefined ? `${n}:escaped` : statLine(path);
    });
}

/**
 * Digest of every source the rollup consults: session metadata + logs (at
 * the RESOLVED session root, so `.env` relocations invalidate correctly),
 * the durable sessions index, feedback files, and the eval run index.
 * Stats only — no content reads.
 */
export function computeRollupDigest(harnessDir: string): string {
  const reach = reachableSessionRoot(harnessDir);
  const lines: string[] = [reach.reachable ? `root:${reach.root}` : "root:unreachable"];
  if (reach.reachable) {
    lines.push(...dirLines(reach.root, (n) => SESSION_JSON_RE.test(n) || SESSION_JSONL_RE.test(n)));
  }
  // From the harness dir, not dirname(root): an overridden session root can
  // sit anywhere, and its parent is not part of this harness.
  lines.push(
    ...dirLines(join(harnessDir, ".crewhaus", "sessions-index"), (n) => SESSION_JSON_RE.test(n)),
  );
  lines.push(...dirLines(join(harnessDir, ".crewhaus", "feedback")));
  lines.push(statLine(join(harnessDir, ".crewhaus", "evals", "index.jsonl")));
  lines.push(statLine(join(harnessDir, ".env")));
  lines.push(statLine(join(harnessDir, ".env.local")));
  return createHash("sha256").update(lines.join("|")).digest("hex");
}

function countSessionFiles(sessionRoot: string): number {
  try {
    return readdirSync(sessionRoot).filter((n) => SESSION_JSON_RE.test(n)).length;
  } catch {
    return 0;
  }
}

/** Distinct rated turns, the way `crewhaus distill` folds them: feedback
 *  events in the RESOLVED session root's logs plus bare records under
 *  `.crewhaus/feedback/*.jsonl`, merged per (sessionId, turnNumber). */
function countFeedbackRecords(harnessDir: string, sessionRoot: string | undefined): number {
  const objects: unknown[] = [];
  const dirs = [join(harnessDir, ".crewhaus", "feedback")];
  if (sessionRoot !== undefined) dirs.unshift(sessionRoot);
  for (const dir of dirs) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const path = resolveContained(dir, name);
      if (path === undefined) continue;
      objects.push(...readJsonlCapped(path).objects);
    }
  }
  return mergeFeedback(extractFeedbackRecords(objects)).length;
}

/** Compute the expensive rollup from scratch (the cache-miss path). */
export function computeRollup(harnessDir: string, nowMs: number): HarnessRollup {
  const digest = computeRollupDigest(harnessDir);
  const reach = reachableSessionRoot(harnessDir);
  const root = reach.reachable ? reach.root : undefined;
  const costs = foldHarnessCosts(harnessDir, nowMs);
  let lastEval: LastEval | null = null;
  try {
    lastEval = lastEvalFor(readRunEntries(join(harnessDir, ".crewhaus", "evals"))) ?? null;
  } catch {
    lastEval = null; // unreadable index — absence, not error
  }
  return {
    digest,
    cachedAt: new Date(nowMs).toISOString(),
    lastEval,
    sessionCount: root === undefined ? null : countSessionFiles(root),
    feedbackCount: countFeedbackRecords(harnessDir, root),
    spend7d: costs.unknown === null ? costs.spend7dUsdMicros : null,
    calls7d: costs.unknown === null ? costs.calls7d : null,
    unpricedCalls7d: costs.unknown === null ? costs.unpricedCalls7d : null,
    costBreakdown: costs,
  };
}

export type RollupCache = {
  /** Cached-if-fresh: digest match → the stored rollup; mismatch/absent →
   *  null (plus the stale `cachedAt` when one exists, for honest latency). */
  peek(hrnId: string, harnessDir: string): { rollup: HarnessRollup | null; staleCachedAt?: string };
  /** Compute (or reuse fresh), then persist. The hydrate path. */
  get(hrnId: string, harnessDir: string, nowMs: number): HarnessRollup;
};

/**
 * Whether a cached rollup answers for these sources: its digest is theirs, and it
 * carries the 7-day call counts. The digest covers the sources only, so a file
 * without the counts is recomputed rather than read as "every call had a price".
 */
const isFresh = (cached: HarnessRollup, digest: string): boolean =>
  cached.digest === digest && cached.calls7d !== undefined && cached.unpricedCalls7d !== undefined;

/** Whether a kept last eval is one Home would make now: a name, an instant and a figure. */
const isLastEval = (kept: LastEval | null | undefined): boolean =>
  kept === null ||
  (kept !== undefined &&
    nameOf(kept.datasetName) !== undefined &&
    isoInstantOf(kept.ts) !== undefined &&
    (kept.passRate === null || Number.isFinite(kept.passRate)) &&
    (kept.armId === undefined || nameOf(kept.armId) !== undefined));

/** Open the rollup cache under `<hangarRoot>/cache/`. */
export function openRollupCache(hangarRoot: string): RollupCache {
  const cacheDir = join(hangarRoot, "cache");

  const readCached = (hrnId: string): HarnessRollup | undefined => {
    if (!HRN_FILE_RE.test(`${hrnId}.json`)) return undefined;
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(cacheDir, `${hrnId}.json`), "utf8"));
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const r = parsed as HarnessRollup;
        if (typeof r.digest === "string" && typeof r.cachedAt === "string") {
          // One that holds another last eval is folded again, and replaced.
          return isLastEval(r.lastEval) ? r : undefined;
        }
      }
    } catch {
      // torn/absent cache file — a cache is rebuildable, never an error
    }
    return undefined;
  };

  const write = (hrnId: string, rollup: HarnessRollup): void => {
    try {
      mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      const path = join(cacheDir, `${hrnId}.json`);
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(rollup, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, path);
    } catch {
      // best-effort — a cache write failure must never fail the request
    }
  };

  return {
    peek(hrnId, harnessDir) {
      const cached = readCached(hrnId);
      if (cached === undefined) return { rollup: null };
      if (!existsSync(harnessDir)) return { rollup: null, staleCachedAt: cached.cachedAt };
      if (isFresh(cached, computeRollupDigest(harnessDir))) return { rollup: cached };
      return { rollup: null, staleCachedAt: cached.cachedAt };
    },
    get(hrnId, harnessDir, nowMs) {
      const cached = readCached(hrnId);
      if (cached !== undefined && isFresh(cached, computeRollupDigest(harnessDir))) {
        return cached;
      }
      const fresh = computeRollup(harnessDir, nowMs);
      write(hrnId, fresh);
      return fresh;
    },
  };
}
