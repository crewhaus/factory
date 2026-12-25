/**
 * Interrupted and queued work, swept by a head on its tick: which runs Home retries once
 * on its own, and the queued runs that waited past their queue limit.
 *
 * Both are reads of the run ledger's newest lines (`newestRunRows`) and of one run's rows
 * there; expiry writes only through the claim a start races for. Reads (`runs.get`,
 * `runs.list`, the CLI) never call either.
 */
import { hostname } from "node:os";
import {
  type LedgerRecord,
  append,
  newestRunRows,
  publishClaim,
  readClaim,
  runsLedger,
} from "@crewhaus/control-records";
import { removeApiRunInput } from "@crewhaus/harness-supervisor";
import { newestRunLines, runRowsOf } from "./rerun";
import type { RunHome } from "./runs";

/** A run Home retries once on its own: who queued it, and the credential they used. */
export type RetryOnceCandidate = {
  readonly runId: string;
  readonly by: string;
  readonly credential?: string;
};

/**
 * The runs of this harness whose newest row is `interrupted`, whose `queued` row asked for
 * `onInterrupt: "retry-once"` and is not itself an attempt, and whose one retry is not
 * claimed yet. A retry's own `queued` row never carries `onInterrupt`, so each run gets at
 * most one automatic attempt.
 */
export function retryOnceCandidates(harnessDir: string): RetryOnceCandidate[] {
  const ledger = runsLedger(harnessDir);
  const out: RetryOnceCandidate[] = [];
  const interrupted = [...newestRunRows(ledger)].filter(
    ([, newest]) => newest["state"] === "interrupted",
  );
  if (interrupted.length === 0) return out;
  // Read once for all of them: each run's newest `queued` row.
  const queuedRows = new Map<unknown, LedgerRecord>();
  for (const row of newestRunLines(harnessDir)) {
    if (row["state"] === "queued" && !queuedRows.has(row["id"])) queuedRows.set(row["id"], row);
  }
  for (const [id] of interrupted) {
    const queued = queuedRows.get(id);
    if (queued === undefined) continue;
    if (queued["onInterrupt"] !== "retry-once" || queued["attemptOf"] !== undefined) continue;
    if (typeof queued["by"] !== "string") continue;
    if (readClaim(ledger, `retry/${id}`).ok) continue;
    out.push({
      runId: id,
      by: queued["by"],
      ...(typeof queued["byCredential"] === "string" ? { credential: queued["byCredential"] } : {}),
    });
  }
  return out;
}

/**
 * Cancel each queued run of this harness whose `queuedUntil` has passed, the way a queued
 * run is withdrawn: win its `run/<id>` claim (the claim the follower and a job start race
 * for; one already taken means it started, so it is left alone), check its newest row is
 * still `queued`, then append `cancelled` with `reason: "queue_expired"` and
 * `by: "sys:reconcile"`, keeping its trigger and tenant. A start the head holds for it
 * gives up its place, and its input file goes. Answers the runs it cancelled.
 */
export async function expireQueuedRuns(
  harnessDir: string,
  now: number,
  home: Pick<RunHome, "stopRunJob"> = {},
): Promise<string[]> {
  const ledger = runsLedger(harnessDir);
  const expired: string[] = [];
  for (const [id, newest] of newestRunRows(ledger)) {
    if (newest["state"] !== "queued") continue;
    const until = Date.parse(String(newest["queuedUntil"]));
    if (!Number.isFinite(until) || now <= until) continue;
    const claimed = publishClaim(ledger, `run/${id}`, { pid: process.pid, host: hostname() });
    if (!claimed.ok) continue;
    if (runRowsOf(harnessDir, id)[0]?.["state"] !== "queued") continue;
    const written = append(ledger, {
      id,
      state: "cancelled",
      at: new Date(now).toISOString(),
      trigger: newest["trigger"] ?? { kind: "api" },
      ...(typeof newest["tenant"] === "string" ? { tenant: newest["tenant"] } : {}),
      by: "sys:reconcile",
      reason: "queue_expired",
    });
    if (!written.ok) continue;
    try {
      await home.stopRunJob?.(harnessDir, id);
    } catch {
      // The cancelled row stands; the start refuses it at its turn.
    }
    removeApiRunInput(harnessDir, id);
    expired.push(id);
  }
  return expired;
}
