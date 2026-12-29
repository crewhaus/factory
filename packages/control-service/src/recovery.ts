/**
 * Interrupted and queued work, swept by a head on its tick: which runs Home retries once
 * on its own, and the queued runs that end there: those that waited past their queue limit,
 * those whose asker may no longer start them, and those an owner's rule for Home's assistant
 * no longer lets start.
 *
 * Both read the run ledger's newest lines (`newestRunRows`) and one run's rows there; a
 * queued run is also found by the input that waits for it, however old. The resume of a paused
 * graph run has no input, and is found among the newest lines only. Ending one writes only
 * through the claim a start races for. Reads (`runs.get`, `runs.list`, the CLI)
 * never call either. For whom Home may retry a run on its own is {@link retryActorOf}'s answer.
 */
import { lstatSync, readdirSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { type LocalIdentity, localActorOf } from "@crewhaus/access-control";
import { STORED_LOCAL_ACTOR_RE, canTransition, isId } from "@crewhaus/control-contract";
import {
  type LedgerRecord,
  append,
  controlPaths,
  foldStates,
  newestRunRows,
  publishClaim,
  readClaim,
  readDigestKey,
  runsLedger,
  storedLocalActor,
} from "@crewhaus/control-records";
import { removeApiRunInput } from "@crewhaus/harness-supervisor";
import { localLinkOn } from "./actor";
import type { RuledOutReason } from "./assistant-rules";
import { newestRunLines, newestRunState, runRowsOf } from "./rerun";
import { type RunCreator, type RunHome, creatorOf, runRowOf } from "./runs";

/** A run Home retries once on its own: who queued it, and what they came through when they did. */
export type RetryOnceCandidate = {
  readonly runId: string;
  readonly by: string;
  readonly credential?: string;
  /** The sign-in session it was queued from. */
  readonly session?: string;
};

/**
 * The runs of this harness whose newest row is `interrupted`, whose `queued` row asked for
 * `onInterrupt: "retry-once"` and is not itself an attempt, and whose one retry is not
 * claimed yet. A retry's own `queued` row never carries `onInterrupt`, so each run gets at
 * most one automatic attempt. One whose row does not say readably what its creator came
 * through is not retried: whether that still holds cannot be asked.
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
    const creator = creatorOf(queued);
    if (creator === undefined || creator.unreadable === true) continue;
    if (readClaim(ledger, `retry/${id}`).ok) continue;
    out.push({
      runId: id,
      by: creator.by,
      ...(creator.byCredential !== undefined ? { credential: creator.byCredential } : {}),
      ...(creator.bySession !== undefined ? { session: creator.bySession } : {}),
    });
  }
  return out;
}

/** For whom Home may retry a run on its own. */
export type RetryActor = "person" | "local" | "other" | "unknown";

/**
 * Whom an automatic retry of `run` would run for:
 *
 * | Who queued the run | Answer |
 * |---|---|
 * | a principal (`prn_`) | `person`: the caller checks that they may start runs there |
 * | this computer's own user (`home.identity`), linked to no member, with no credential and no session | `local` |
 * | a local user, while Home cannot tell whether it is this one or whether a member is linked to them | `unknown`: ask again later |
 * | anyone else: a system actor, another local user, a local user while this one is linked to a member | `other` |
 *
 * Only `person` and `local` may be retried. A read: no digest key is made.
 *
 * First consumer: Home's automatic retry (`onInterrupt: "retry-once"`).
 */
export async function retryActorOf(
  run: Pick<RetryOnceCandidate, "by" | "credential" | "session">,
  home: {
    readonly hangarRoot: string;
    readonly harnessDir: string;
    readonly identity: LocalIdentity;
  },
): Promise<RetryActor> {
  if (isId("prn", run.by)) return "person";
  // Only a principal acts with a credential, or from a sign-in session.
  if (run.credential !== undefined || run.session !== undefined) return "other";
  if (!STORED_LOCAL_ACTOR_RE.test(run.by)) return "other";
  const link = localLinkOn(home.hangarRoot, home.harnessDir, home.identity);
  if (link.state !== "none") return link.state === "linked" ? "other" : "unknown";
  const key = await readDigestKey(home.harnessDir);
  if (key.state !== "present") return "unknown";
  const own = await storedLocalActor(key.hmac, localActorOf(home.identity));
  return own === run.by ? "local" : "other";
}

/** An input as a start keeps it: `<run>.json`, or `<run>.txt` for a shape that reads stdin. */
const INPUT_NAME = /^(.+)\.(?:json|txt)$/;

/** The runs whose input is in the harness, and its file: a run no start took yet has one. */
function waitingInputs(harnessDir: string): Map<string, string> {
  const found = new Map<string, string>();
  try {
    const dir = join(harnessDir, controlPaths(harnessDir).inputsDir);
    for (const name of readdirSync(dir)) {
      const id = INPUT_NAME.exec(name)?.[1];
      if (id !== undefined) found.set(id, join(dir, name));
    }
  } catch {
    // No inputs, or none that can be listed: what the newest lines hold is still seen.
  }
  return found;
}

/** An input is written right before its run's row: one this old with no row never gets one. */
const ROWLESS_INPUT_MS = 10 * 60_000;

function writtenBefore(file: string, ms: number): boolean {
  try {
    return lstatSync(file).mtimeMs < ms;
  } catch {
    return false;
  }
}

/**
 * By harness, the runs whose input is still there though they wait for nothing: a parked or a
 * running one keeps its input. The whole ledger is not read again for these alone.
 */
const SETTLED = new Map<string, Set<string>>();

/** What a head lends {@link expireQueuedRuns}. */
export type QueuePassHome = Pick<RunHome, "stopRunJob"> & {
  /**
   * Whether whoever asked for a run may still start it on this harness, through what they
   * came through; `undefined` when that cannot be decided. Absent: nobody is asked about.
   */
  readonly mayStart?: (asker: RunCreator) => boolean | undefined;
  /**
   * Which of these commands, each of which queued a run that waits here, the owner's rule for
   * Home's assistant they are under no longer lets start it, and why. Asked once in a pass,
   * about each command, whoever asked for the runs. Absent: no rule is asked about.
   */
  readonly ruledOut?: (cmds: readonly string[]) => ReadonlyMap<string, RuledOutReason>;
};

/**
 * End each queued run of this harness that may not start any more, the way a queued run is
 * withdrawn: win its `run/<id>` claim (the claim the follower and a job start race for; one
 * already taken means it started, so it is left alone), check its newest row is still
 * `queued`, then append `cancelled` by `sys:reconcile`, keeping its trigger and tenant. A
 * start the head holds for it gives up its place, and its input file goes.
 *
 * | The run | `reason` |
 * |---|---|
 * | its `queuedUntil` has passed | `queue_expired` |
 * | a command queued it (its row carries `cmd`) for a principal who may no longer start it, by `home.mayStart` | `authority-revoked` |
 * | the command that queued it is under a rule for Home's assistant that no longer lets it start, by `home.ruledOut` | `rule-ended`; `rule-unreadable` where its receipt can't be read |
 *
 * One whose asker cannot be decided is left as it is, for the next pass. Each asker, with
 * the token and the session they came through, is asked about once in a pass. A run no
 * command queued (one from the terminal, a trigger or a channel) is asked about never.
 *
 * Answers the runs it cancelled. Throws, once it has been through the runs it could read,
 * when the ledger holds waiting runs that could not be.
 */
export async function expireQueuedRuns(
  harnessDir: string,
  now: number,
  home: QueuePassHome = {},
): Promise<string[]> {
  const ledger = runsLedger(harnessDir);
  const rows = new Map<string, LedgerRecord>(newestRunRows(ledger));
  // An older queued run is found by its input, and the whole ledger read only when one may be.
  const inputs = waitingInputs(harnessDir);
  const settled = new Set([...(SETTLED.get(harnessDir) ?? [])].filter((id) => inputs.has(id)));
  const older = [...inputs.keys()].filter((id) => !rows.has(id) && !settled.has(id));
  let unread: string | undefined;
  if (older.length > 0) {
    const fold = foldStates(ledger);
    if (!fold.ok) unread = fold.code === "not-found" ? undefined : fold.reason;
    else {
      for (const id of older) {
        const object = fold.objects.get(id);
        if (object !== undefined) rows.set(id, object.record);
        const over =
          object === undefined
            ? writtenBefore(inputs.get(id) ?? "", now - ROWLESS_INPUT_MS)
            : object.state !== undefined &&
              object.state !== "queued" &&
              !canTransition("run", object.state, "queued");
        if (over) settled.add(id);
      }
    }
  }
  if (settled.size > 0) SETTLED.set(harnessDir, settled);
  else SETTLED.delete(harnessDir);
  const answers = new Map<string, boolean | undefined>();
  const refused = (row: LedgerRecord): boolean => {
    const asker = creatorOf(row);
    if (home.mayStart === undefined || asker === undefined) return false;
    if (!isId("cmd", row["cmd"]) || !isId("prn", asker.by)) return false;
    const key = JSON.stringify(asker);
    if (!answers.has(key)) answers.set(key, home.mayStart(asker));
    return answers.get(key) === false;
  };
  const waiting = [...rows].filter(([, newest]) => newest["state"] === "queued");
  const cmds = waiting.flatMap(([, { cmd }]) => (isId("cmd", cmd) ? [String(cmd)] : []));
  const ruledOut = cmds.length === 0 ? undefined : home.ruledOut?.(cmds);
  const ended: string[] = [];
  for (const [id, newest] of waiting) {
    const until = Date.parse(String(newest["queuedUntil"]));
    const reason =
      Number.isFinite(until) && now > until
        ? "queue_expired"
        : refused(newest)
          ? "authority-revoked"
          : ruledOut?.get(String(newest["cmd"]));
    if (reason === undefined) continue;
    const claimed = publishClaim(ledger, `run/${id}`, { pid: process.pid, host: hostname() });
    if (!claimed.ok) continue;
    const state = runRowOf(harnessDir, id)?.["state"] ?? newestRunState(runRowsOf(harnessDir, id));
    if (state !== "queued") continue;
    const written = append(ledger, {
      id,
      state: "cancelled",
      at: new Date(now).toISOString(),
      trigger: newest["trigger"] ?? { kind: "api" },
      ...(typeof newest["tenant"] === "string" ? { tenant: newest["tenant"] } : {}),
      by: "sys:reconcile",
      reason,
    });
    if (!written.ok) continue;
    try {
      await home.stopRunJob?.(harnessDir, id);
    } catch {
      // The cancelled row stands; the start refuses it at its turn.
    }
    removeApiRunInput(harnessDir, id);
    ended.push(id);
  }
  if (unread !== undefined) throw new Error(`its waiting runs could not all be read: ${unread}`);
  return ended;
}
