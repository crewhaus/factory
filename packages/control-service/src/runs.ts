/**
 * Runs through the control API (#507, #513): start one, cancel one, resume one, carried
 * out by the run adapter for the harness's shape. One table says which adapter a shape
 * has, and both a harness's `runs.create` capability and its admission read it, so the
 * two cannot disagree.
 *
 * - **managed**: the run is queued for the daemon's follower (`queueManagedRun`, under the
 *   one tenant `home`), and the daemon is woken to claim it. A daemon that is not running
 *   claims it when it starts, when the caller asked to queue.
 * - **job** (cli, crew, workflow, graph): the input goes to a `0600` file inside the
 *   harness, the run is `queued` on the run ledger, and the head's supervisor starts one
 *   job for it, whose environment names the run and the origin of its input (`api`). A
 *   parked job resumes under the same run, continuing the run that parked.
 * - **daemon** (every other shape): a run is not started this way; the answer names the
 *   shape's own intake.
 *
 * Each operation is planned first: every refusal (the operator record, an old build, an
 * executor that is not there, a run that ended) is decided before the command is
 * accepted, so a refusal writes nothing. The plan's effect runs once the receipt is
 * written, and settles it.
 *
 * A start asks again whether the person who asked for it may still start it (`h.run.submit`,
 * through exactly the credential and the sign-in session they came through), after the run's
 * row is written and before anything starts. A job is asked about again when its turn comes
 * and once its preparation is done, right before it is spawned. A run refused there is
 * cancelled (`authority-revoked`) and its command settles `rejected` (`forbidden`); one
 * whose check cannot be decided is refused too when its command names a credential or a
 * session. A managed run starts in its daemon, which reads none of Home's access records:
 * Home asks once and admits it (`admitManagedRun`), and the daemon's follower starts no run
 * of Home's that Home did not admit. While it waits, a revocation's sweep cancels it, and
 * its queue limit is never later than the end of the access it was queued with.
 *
 * Cancelling a run withdraws what it waits on. A parked job run that nothing holds (its
 * process ends when it parks) is cancelled here, with no daemon and no Home running: under
 * the run ledger's lock, while it is still parked, every request bound to it, to the
 * top-level runs it started or to a run any of them continues is withdrawn
 * (`run-cancelled`, naming the run), and then it and each of its parked runs are
 * `cancelled`. A grant decided after that finds nothing to decide, and no resume starts
 * any of them again.
 *
 * A resumed job is started again under the same run; runtime-core's loops under that
 * root continue its parked top-level run, so a grant decided for the park is spent by the
 * resumed job. Only a run the API started (trigger `api`, its input file still there) is
 * resumed this way.
 */
import {
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import {
  CANONICAL_RUN_ID_RE,
  type CapabilityDescriptor,
  type CommandReceipt,
  type CursorPosition,
  type ErrorCode,
  type ReceiptEffect,
  type RunControlShape,
  SHAPE_RUN_CONTROLS,
  type WorkCreateSpec,
  canTransition,
  isId,
  parseRef,
} from "@crewhaus/control-contract";
import {
  type LedgerRecord,
  type RunSensitivityMarks,
  append,
  casAppendLocked,
  controlPaths,
  foldStates,
  intakeVerdict,
  ledgerAppendRefusal,
  publishClaim,
  readPage,
  runMarkFieldsOf,
  runsLedger,
  withLedgerLock,
} from "@crewhaus/control-records";
import type { ControlClient, ControlTarget } from "@crewhaus/gateway-protocol/control-client";
import {
  HOME_RUN_TENANT,
  admitManagedRun,
  queueManagedRun,
} from "@crewhaus/gateway-server/managed-runs";
import {
  type ApiRunInput,
  type StartResult,
  readBundleStamp,
  readHarnessEnvFiles,
  removeApiRunInput,
  resolveBundle,
} from "@crewhaus/harness-supervisor";
import {
  DEFAULT_TTL_DAYS,
  RequestsNotEndedError,
  closedSessionRoot,
  containedSessionRoot,
  createPendingApprovalStore,
  openApprovalsOf,
  resolveHarnessSessionRoot,
} from "@crewhaus/session-store";
import { type WorkActor, openWorkStore } from "@crewhaus/tool-work/work-items";
import type { SubmitterCheck } from "./commands";
import type { ReconcileContext, Reconciler, Reconciliation, Settlement } from "./executor";
import { type Outcome, outcomeOf } from "./refusal";

/** The tenant every run Home starts on a managed daemon serves. */
export { HOME_RUN_TENANT };

/** The oldest build that checks a run's input where the run starts. */
export const RUNS_MIN_BUNDLE = "0.9.0";

export type RunAdapterShape = "managed" | "job" | "daemon";

/** Which adapter carries out a shape's runs: the one table capabilities and admission read. */
export const RUN_ADAPTER_SHAPES: Readonly<Record<RunControlShape, RunAdapterShape>> = {
  cli: "job",
  workflow: "job",
  channel: "daemon",
  graph: "job",
  managed: "managed",
  pipeline: "daemon",
  crew: "job",
  research: "daemon",
  batch: "daemon",
  voice: "daemon",
  browser: "daemon",
};

/** Job shapes that read their input on stdin, which carries no subject. */
const STDIN_SHAPES: ReadonlySet<string> = new Set(["crew", "workflow", "graph"]);

/** A refusal before acceptance: nothing was written. */
export type RunRefusal = {
  readonly code: ErrorCode;
  readonly reason: string;
  readonly message: string;
  /** A real CLI command that does it, when there is one. */
  readonly verb?: string;
  /** What to do instead. */
  readonly remedy?: string;
  /** When to ask again, for a refusal that passes once capacity frees. */
  readonly retryAfterMs?: number;
  /** The object's present state, on a conflict. */
  readonly current?: string;
};

/**
 * Whether a head has room for one more API run on a harness: room, or the cap that is
 * full (one harness's, or the whole head's) and when to ask again.
 */
export type ApiRunCapacity =
  | { readonly ok: true }
  | { readonly ok: false; readonly scope: "harness" | "home"; readonly retryAfterMs: number };

/** What an API run past a full cap is answered, by the cap that is full. */
export const API_RUN_BUSY_MESSAGES: Readonly<Record<"harness" | "home", string>> = {
  harness:
    "This harness is already running as many API runs as Home allows at once. Try again shortly.",
  home: "Home is already running as many API runs as it allows at once. Try again shortly.",
};

/** What a planned effect returns: how the command ended, and what the caller is answered. */
export type RunEffectAnswer<T> = { readonly settle: Settlement; readonly value: T };

/**
 * A planned run operation: refused, or an effect to run once its receipt is written. The
 * effect takes the check of who submitted it: one that starts a run asks it where it starts.
 */
export type RunPlan<T> =
  | { readonly ok: false; readonly refusal: RunRefusal }
  | {
      readonly ok: true;
      readonly effect: (
        receipt: CommandReceipt,
        check: SubmitterCheck,
      ) => Promise<RunEffectAnswer<T>>;
    };

/** What a start is answered when whoever asked for the run may not start it, or that cannot be told. */
export const API_RUN_NOT_ALLOWED_MESSAGE =
  "Whoever asked for this run may not start it now, or that could not be checked.";

/** What every run is started under, whichever command asked for it. */
export const START_PERMISSION = "h.run.submit";

/** What the head lends a run operation. Every part is optional; one that is missing refuses. */
export type RunHome = {
  /**
   * Start one job for an API run through the head's supervisor (its plan passes `apiRun`).
   * `mayStart` says whether whoever asked for the run may still start it: a head asks it
   * when the start's turn comes, before it prepares or spawns anything, hands it to its
   * supervisor, which asks again once the preparation is done, and refuses the start on
   * `false`.
   */
  readonly startRunJob?: (
    harnessDir: string,
    apiRun: ApiRunInput,
    mayStart: () => boolean,
  ) => Promise<StartResult>;
  /** Stop the job process that holds a run, when this head holds it. `false`: it does not. */
  readonly stopRunJob?: (harnessDir: string, runId: string) => Promise<boolean>;
  /** The client the head reaches a daemon's control plane with. */
  readonly controlClient?: ControlClient;
  /** Where a harness's daemon's control plane is. */
  readonly controlTarget?: (harnessDir: string) => ControlTarget;
  /**
   * Whether the head has room for one more API job run on a harness, asked before anything
   * is written, on every head that lends it.
   */
  readonly apiRunCapacity?: (harnessDir: string) => ApiRunCapacity;
  readonly now?: () => number;
};

/** A run as the ledger last recorded it. */
export type RunRow = Readonly<Record<string, unknown>> & { readonly id: string };

export type RunCreateValue = {
  /** The run's queued row, when it was recorded. */
  readonly run?: RunRow;
  /** Why it was not started, when it was not. */
  readonly problem?: string;
  /** Something worth saying that did not stop it (a daemon that could not be woken). */
  readonly warnings: readonly string[];
};

export type RunActionValue = {
  readonly run: string;
  /** The run's state once the command ended. */
  readonly state?: string;
  readonly problem?: string;
};

export type RunAdapter = {
  readonly shape: RunAdapterShape;
  createRun(request: CreateRunRequest): Promise<RunPlan<RunCreateValue>>;
  cancelRun(request: RunTargetRequest): Promise<RunPlan<RunActionValue>>;
  resumeRun(request: RunTargetRequest): Promise<RunPlan<RunActionValue>>;
};

export type CreateRunRequest = {
  readonly harnessDir: string;
  /** The harness id (`hrn_…`), for the run's ref. */
  readonly harness: string;
  /** The harness's compiler shape. */
  readonly target: string;
  /** The run's canonical id; minted by the head. */
  readonly runId: string;
  readonly input: string;
  /** Who the run serves, as a verified source named them. Kept in the input file only. */
  readonly subject?: string;
  readonly admission: "reject" | "queue";
  /**
   * The work item the run serves: an accepted item of this harness (`wi_…` or
   * `<hrn>/work/<wi>`), or one to create, opened at origin `api` in the run's own effect.
   * The run's rows name it, and the run resumes as `work:<wi>`.
   */
  readonly work?: string | WorkCreateSpec;
  /** The run this one starts again (`runs.create` with `from`): on its `queued` row. */
  readonly attemptOf?: string;
  /** A retry Home started on its own: the run's trigger kind is `retry`. Absent, `api`. */
  readonly triggerKind?: "retry";
  /** What to do when the run is interrupted (`retry-once`), on its `queued` row. */
  readonly onInterrupt?: "ask" | "retry-once";
  /**
   * When a run still queued then is cancelled instead of started (ISO), on its `queued` row.
   * A managed run's is brought forward to the end of the access it is queued with.
   */
  readonly queuedUntil?: string;
  /**
   * What the run is marked with from its first row on: on its `queued` row, so no reader
   * ever sees it unmarked. A re-run carries its source run's marks here.
   */
  readonly marks?: RunSensitivityMarks;
  readonly home: RunHome;
};

export type RunTargetRequest = {
  readonly harnessDir: string;
  readonly harness: string;
  readonly target: string;
  readonly runId: string;
  readonly home: RunHome;
};

// ---------------------------------------------------------------------------
// Shared reads and writes
// ---------------------------------------------------------------------------

const API_TRIGGER = Object.freeze({ kind: "api" });
const TERMINAL: ReadonlySet<string> = new Set(["interrupted", "succeeded", "failed", "cancelled"]);
const NOFOLLOW: number = fsConstants.O_NOFOLLOW ?? 0;

function refused<T>(
  code: ErrorCode,
  reason: string,
  message: string,
  more: {
    readonly verb?: string;
    readonly remedy?: string;
    readonly retryAfterMs?: number;
    readonly current?: string;
  } = {},
): RunPlan<T> {
  return { ok: false, refusal: { code, reason, message, ...more } };
}

// ---------------------------------------------------------------------------
// A run for a work item
// ---------------------------------------------------------------------------

/** What a run's `work` resolved to: an accepted item, or one to create in the effect. */
type RunWork = { readonly wi: string } | { readonly spec: WorkCreateSpec } | undefined;

/** Who a receipt says wrote, as the work store takes it. */
export function workActorOf(receipt: CommandReceipt): WorkActor {
  const via = receipt.via;
  const role =
    via === "sdk" ? "service" : via === "system" || via === "resident" ? "system" : "person";
  return {
    by: receipt.actor,
    via: via === "github" || via === "resident" ? "system" : via,
    role,
    cmd: receipt.id,
  };
}

/** The work item a ref names, when it is this harness's: `wi_…` or `<hrn>/work/<wi>`. */
export function workIdOfRef(harness: string, raw: string): string | undefined {
  if (isId("wi", raw)) return raw;
  const parsed = parseRef(raw);
  if ("error" in parsed || parsed.kind !== "work") return undefined;
  return parsed.scope === harness || parsed.scope === "home" ? parsed.id : undefined;
}

/** Check a run's `work` before anything is written: an open item of this harness, or a spec. */
function planRunWork(
  req: CreateRunRequest,
): { readonly work: RunWork } | { readonly refusal: RunRefusal } {
  const work = req.work;
  if (work === undefined) return { work: undefined };
  if (typeof work !== "string") return { work: { spec: work } };
  const wi = workIdOfRef(req.harness, work);
  if (wi === undefined) {
    return {
      refusal: {
        code: "invalid",
        reason: "work_other_harness",
        message: "work names a work item of this harness: wi_… or <harness>/work/wi_….",
      },
    };
  }
  const read = openWorkStore(req.harnessDir).get(wi);
  if ("ok" in read) {
    return {
      refusal: {
        code: read.code === "not_found" ? "not_found" : "unavailable",
        reason: read.code === "not_found" ? "work_unknown" : read.reason,
        message: read.message,
      },
    };
  }
  if (read.item.state !== "open") {
    return {
      refusal: {
        code: "conflict",
        reason: "not_accepted",
        message:
          read.item.state === "proposed"
            ? "This work item has not been accepted, so no run starts on it."
            : "This work item is closed. Reopen it to start a run on it.",
        current: read.item.state,
      },
    };
  }
  return { work: { wi } };
}

/**
 * The mark fields a new run's `queued` row carries, checked before anything is written:
 * none when the request has no mark, a refusal when its marks are not refs.
 */
function queuedMarksOf(
  req: CreateRunRequest,
):
  | { readonly fields: Readonly<Record<string, readonly string[]>> }
  | { readonly refusal: RunRefusal } {
  if (req.marks === undefined) return { fields: {} };
  const checked = runMarkFieldsOf(req.marks);
  if (checked.ok) return { fields: checked.fields };
  if (checked.refused === "empty") return { fields: {} };
  return { refusal: { code: "invalid", reason: "marks_invalid", message: checked.reason } };
}

/** The item a run serves, created now when the request carried one to create. */
async function workItemFor(
  req: CreateRunRequest,
  work: RunWork,
  receipt: CommandReceipt,
): Promise<{ readonly wi?: string } | { readonly problem: string }> {
  if (work === undefined) return {};
  if ("wi" in work) return { wi: work.wi };
  const created = await openWorkStore(req.harnessDir, {
    ...(req.home.now !== undefined ? { now: req.home.now } : {}),
  }).create(
    {
      title: work.spec.title,
      kind: work.spec.kind,
      ...(work.spec.goal !== undefined ? { goal: work.spec.goal } : {}),
      ...(work.spec.acceptance !== undefined ? { acceptance: work.spec.acceptance } : {}),
    },
    workActorOf(receipt),
  );
  return created.ok ? { wi: created.item.id } : { problem: created.message };
}

/** Record that the run serves the item: a `linked` line under the run's own receipt. */
async function linkWork(
  req: CreateRunRequest,
  wi: string | undefined,
  receipt: CommandReceipt,
): Promise<readonly string[]> {
  if (wi === undefined) return [];
  const linked = await openWorkStore(req.harnessDir, {
    ...(req.home.now !== undefined ? { now: req.home.now } : {}),
  }).link(wi, req.runId, workActorOf(receipt));
  return linked.ok ? [] : [`the run was not linked to its work item (${linked.reason})`];
}

/** The run's newest row, folded from the whole ledger (it decides a write). */
export function runRowOf(harnessDir: string, runId: string): RunRow | undefined {
  const fold = foldStates(runsLedger(harnessDir));
  if (!fold.ok) return undefined;
  const found = fold.objects.get(runId);
  return found === undefined ? undefined : ({ ...found.record, id: runId } as RunRow);
}

/** Whether a run has ended, read now; a run whose rows cannot be read has not. */
export function runEnded(harnessDir: string, runId: string): boolean {
  return TERMINAL.has(String(runRowOf(harnessDir, runId)?.["state"]));
}

/** Who asked for a run, and the credential and sign-in session they came through. */
export type RunCreator = {
  readonly by: string;
  readonly byCredential?: string;
  readonly bySession?: string;
  /**
   * The row names a credential or a session by something that is no id of one: what they came
   * through is not known, so whether it still holds cannot be decided.
   */
  readonly unreadable?: true;
};

/** The creator a row names, when it names one. The one reader of `by` and what is beside it. */
export function creatorOf(row: Readonly<Record<string, unknown>>): RunCreator | undefined {
  const { by, byCredential, bySession } = row;
  if (typeof by !== "string") return undefined;
  const isRef = (value: unknown): value is string =>
    typeof value === "string" && isId("crd", value);
  const damaged = [byCredential, bySession].some((ref) => ref !== undefined && !isRef(ref));
  return {
    by,
    ...(isRef(byCredential) ? { byCredential } : {}),
    ...(isRef(bySession) ? { bySession } : {}),
    ...(damaged ? { unreadable: true as const } : {}),
  };
}

/** How a resume that started nothing ended. */
const NOT_RESUMED: ReadonlySet<string> = new Set(["rejected", "failed", "cancelled"]);

/**
 * Who last resumed each of these runs of one harness, from its command receipts: the newest
 * `runs.resume` that was not refused. A run's own rows name only who asked for it.
 *
 * First consumer: the revocation sweep.
 */
export function runResumersOf(
  harness: string,
  runIds: ReadonlySet<string>,
  receipts: readonly CommandReceipt[],
): ReadonlyMap<string, RunCreator> {
  const newest = new Map<string, CommandReceipt>();
  for (const receipt of receipts) {
    if (receipt.kind !== "runs.resume" || NOT_RESUMED.has(receipt.state)) continue;
    const ref = parseRef(receipt.target);
    if ("error" in ref || ref.kind !== "run" || ref.scope !== harness || !runIds.has(ref.id)) {
      continue;
    }
    const known = newest.get(ref.id);
    if (known === undefined || Date.parse(known.acceptedAt) <= Date.parse(receipt.acceptedAt)) {
      newest.set(ref.id, receipt);
    }
  }
  return new Map(
    [...newest].map(([id, receipt]) => [
      id,
      {
        by: receipt.actor,
        ...(receipt.credentialRef !== undefined ? { byCredential: receipt.credentialRef } : {}),
        ...(receipt.sessionRef !== undefined ? { bySession: receipt.sessionRef } : {}),
      },
    ]),
  );
}

/**
 * Who asked for each of these runs, from the row each entered with: its oldest `queued` or
 * `running` one. The rows a run writes as it goes on name nobody, so its newest row does not
 * say. Read to the start of the ledger; `whole` is `false` when part of it could not be
 * read, and a run whose first row is there may then be missing.
 *
 * First consumer: the revocation sweep.
 */
export function runCreatorsOf(
  harnessDir: string,
  runIds: ReadonlySet<string>,
): { readonly creators: ReadonlyMap<string, RunCreator>; readonly whole: boolean } {
  const ledger = runsLedger(harnessDir);
  const entered = new Map<string, LedgerRecord>();
  let whole = true;
  let before: CursorPosition | undefined;
  for (;;) {
    let page: ReturnType<typeof readPage>;
    try {
      page = readPage(ledger, { limit: 1000, ...(before !== undefined ? { before } : {}) });
    } catch {
      whole = false;
      break;
    }
    if (page.gaps.length > 0) whole = false;
    for (const { record } of page.items) {
      const id = record["id"];
      if (typeof id !== "string" || !runIds.has(id)) continue;
      // Newest first: the last one kept is the oldest.
      if (record["state"] === "queued" || record["state"] === "running") entered.set(id, record);
    }
    if (page.next === undefined) break;
    before = page.next;
  }
  const creators = new Map<string, RunCreator>();
  for (const [id, record] of entered) {
    const creator = creatorOf(record);
    if (creator !== undefined) creators.set(id, creator);
  }
  return { creators, whole };
}

/** The run's ref, `<hrn>/run/<id>`. */
export function runRefOf(harness: string, runId: string): string {
  return `${harness}/run/${runId}`;
}

function runEffect(harness: string, runId: string, observed?: string): ReceiptEffect {
  return {
    kind: "run",
    ref: runRefOf(harness, runId),
    status: "done",
    ...(observed !== undefined ? { observed } : {}),
  };
}

/** Whether `dir`, found on disk, lies inside `root`, found on disk. */
function landsInside(root: string, dir: string): boolean {
  const rel = relative(realpathSync(root), realpathSync(dir));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Write a run's input file exclusively, `0600`, inside the harness; its path, or why not. */
function writeInputFile(
  harnessDir: string,
  name: string,
  text: string,
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly reason: string } {
  const dir = join(harnessDir, controlPaths(harnessDir).inputsDir);
  const file = join(dir, name);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!landsInside(harnessDir, dir)) {
      return { ok: false, reason: "the inputs directory does not lie inside the harness" };
    }
    const fd = openSync(
      file,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW,
      0o600,
    );
    try {
      writeSync(fd, text);
    } finally {
      closeSync(fd);
    }
    return { ok: true, path: file };
  } catch (err) {
    return { ok: false, reason: `the run's input could not be saved: ${(err as Error).message}` };
  }
}

/** Whether a version is at least `min`, by its numeric major, minor and patch. */
export function versionAtLeast(version: string, min: string): boolean {
  const parse = (v: string): number[] | undefined => {
    const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
    return m === null ? undefined : [Number(m[1]), Number(m[2]), Number(m[3])];
  };
  const a = parse(version);
  const b = parse(min);
  if (a === undefined || b === undefined) return false;
  for (let i = 0; i < 3; i++) {
    if ((a[i] as number) !== (b[i] as number)) return (a[i] as number) > (b[i] as number);
  }
  return true;
}

/** The operator record's refusal of new work, when it refuses. */
function operatorRefusal<T>(
  harnessDir: string,
  queue: boolean,
): { readonly plan?: RunPlan<T>; readonly paused: boolean } {
  const intake = intakeVerdict(harnessDir);
  if (intake.state === "open") return { paused: false };
  if (intake.code === "disabled") {
    return {
      plan: refused("disabled", "disabled", "This harness is disabled, so it starts nothing.", {
        verb: "crewhaus daemon enable",
      }),
      paused: false,
    };
  }
  if (queue) return { paused: true };
  // The budget alone: its own code and words, never the pause's.
  if (intake.code === "budget_exceeded") {
    return {
      plan: refused(
        "budget_exceeded",
        "budget",
        "This harness has used its budget for this period, so it starts nothing new until the period renews.",
        {
          verb: "crewhaus budget extend",
          ...(intake.retryAfter !== undefined ? { retryAfterMs: intake.retryAfter * 1000 } : {}),
        },
      ),
      paused: false,
    };
  }
  return {
    plan: refused("paused", "paused", "This harness is paused, so it starts nothing new.", {
      verb: "crewhaus daemon resume",
    }),
    paused: true,
  };
}

/**
 * Why a harness takes no new work now (its operator paused or disabled it, or its budget
 * is used), as a run's refusal; `undefined` when it takes work. Reads only.
 *
 * First consumers: `crewhaus runs resume <grun_…>` and Home's act on a paused graph run.
 */
export function intakeRefusal(harnessDir: string): RunRefusal | undefined {
  const { plan } = operatorRefusal<never>(harnessDir, false);
  return plan !== undefined && !plan.ok ? plan.refusal : undefined;
}

/** The shape's own words for how it takes work, from the run-control table. */
function intakeOf(target: string): { readonly message: string; readonly verb?: string } {
  const cell = (
    SHAPE_RUN_CONTROLS as Readonly<Record<string, Record<string, CapabilityDescriptor>>>
  )[target]?.["runs.create"];
  if (cell !== undefined && cell.supported === false) {
    return { message: cell.reason, ...(cell.verb !== null ? { verb: cell.verb } : {}) };
  }
  return { message: `A ${target} harness does not start runs through the control API.` };
}

/** Withdraw a queued run nothing started: win its claim, and close it `cancelled`. */
export function withdrawQueued(harnessDir: string, runId: string, receipt: CommandReceipt): void {
  const ledger = runsLedger(harnessDir);
  const claimed = publishClaim(ledger, `run/${runId}`, { pid: process.pid, host: hostname() });
  if (claimed.ok && runRowOf(harnessDir, runId)?.["state"] === "queued") {
    append(ledger, {
      id: runId,
      state: "cancelled",
      at: new Date().toISOString(),
      trigger: API_TRIGGER,
      by: receipt.actor,
      cmd: receipt.id,
      reason: "not-started",
    });
  }
  removeApiRunInput(harnessDir, runId);
}

/** What cancelling a queued run came to. */
export type QueuedCancel =
  | { readonly kind: "cancelled" }
  | { readonly kind: "already-started" }
  | { readonly kind: "failed"; readonly reason: string };

/**
 * Cancel a queued run nobody started: publish its `run/<id>` claim first (the follower's
 * claim and a job start's: whoever publishes it first owns the run), then append its
 * `cancelled` row naming who cancelled it, the command that did (when there is one) and
 * why (when given). A claim already taken answers `already-started`, and nothing is
 * written. The caller removes the run's input file and stops a start it holds.
 *
 * First consumers: a run's cancel, and the revocation sweep.
 */
export function cancelQueuedRun(
  harnessDir: string,
  row: RunRow,
  fields: { readonly by: string; readonly cmd?: string; readonly reason?: string },
  at: string,
): QueuedCancel {
  const ledger = runsLedger(harnessDir);
  const claimed = publishClaim(ledger, `run/${row.id}`, { pid: process.pid, host: hostname() });
  if (!claimed.ok) {
    return claimed.code === "exists"
      ? { kind: "already-started" }
      : { kind: "failed", reason: claimed.reason };
  }
  const tenant = typeof row["tenant"] === "string" ? row["tenant"] : undefined;
  const written = append(ledger, {
    id: row.id,
    state: "cancelled",
    at,
    trigger: row["trigger"] ?? API_TRIGGER,
    by: fields.by,
    ...(fields.cmd !== undefined ? { cmd: fields.cmd } : {}),
    ...(fields.reason !== undefined ? { reason: fields.reason } : {}),
    ...(tenant !== undefined ? { tenant } : {}),
  });
  return written.ok ? { kind: "cancelled" } : { kind: "failed", reason: written.reason };
}

/**
 * The outcome a cancel answers when the run had already started: `running`, naming the
 * run. Not an error code, so it is written as the receipt's open outcome shape.
 */
function runningOutcome(runId: string): Outcome {
  const outcome = { code: "running", message: "refused: the run had already started", run: runId };
  return outcome as unknown as Outcome;
}

/**
 * Refuse the start of a run this command just queued, because whoever asked for it may not
 * start it, or that could not be decided for a command that names a credential or a
 * session. The run is cancelled through its own claim (`authority-revoked`), so nothing
 * starts it later, and its input goes. A run somebody holds by then is stopped the way a
 * cancel stops it; one that could not be stopped is said on the receipt (`not-stopped`), and
 * so is one whose claim or `cancelled` row could not be written (`failed`): it was not
 * started, and stays queued until it is cancelled or its queue limit passes.
 * The command settles `rejected`, `forbidden`, as a dispatched one does.
 */
async function refuseStart(
  req: CreateRunRequest,
  shape: "job" | "managed",
  receipt: CommandReceipt,
): Promise<RunEffectAnswer<RunCreateValue>> {
  const row = runRowOf(req.harnessDir, req.runId) ?? {
    id: req.runId,
    ...(shape === "managed" ? { tenant: HOME_RUN_TENANT } : {}),
  };
  const cancelled = cancelQueuedRun(
    req.harnessDir,
    row,
    { by: "sys:reconcile", cmd: receipt.id, reason: "authority-revoked" },
    new Date((req.home.now ?? Date.now)()).toISOString(),
  );
  const ended = (): boolean => runEnded(req.harnessDir, req.runId);
  const ref = runRefOf(req.harness, req.runId);
  let left = false;
  if (cancelled.kind === "already-started" && !ended()) {
    left = true;
    try {
      const plan = await cancelPlan(req, shape);
      const stopped = plan.ok ? await plan.effect(receipt, () => true) : undefined;
      left = stopped?.settle.state !== "succeeded" && !ended();
    } catch {
      // Said below: the run may still be going.
    }
  }
  removeApiRunInput(req.harnessDir, req.runId);
  return {
    settle: {
      state: "rejected",
      outcome: outcomeOf("forbidden"),
      ...(cancelled.kind === "failed"
        ? { effects: [{ kind: "run", ref, status: "failed" as const }] }
        : {}),
      ...(left
        ? { effects: [{ kind: "run", ref, status: "failed" as const, note: "not-stopped" }] }
        : {}),
    },
    value: { problem: API_RUN_NOT_ALLOWED_MESSAGE, warnings: [] },
  };
}

// ---------------------------------------------------------------------------
// The job adapter: cli, crew, workflow, graph
// ---------------------------------------------------------------------------

/**
 * Why a harness's compiled build cannot start an API run, when it cannot: no build, or
 * one stamped older than {@link RUNS_MIN_BUNDLE} (a managed build that old has no
 * queued-run follower; a job build that old does not check its input where it starts).
 * A cli run is the interpreter's, `crewhaus run`, never a bundle.
 */
export function runBundleRefusal(harnessDir: string, target: string): RunRefusal | undefined {
  if (target === "cli") return undefined;
  const bundle = resolveBundle(harnessDir, target);
  const stamp = bundle === undefined ? undefined : readBundleStamp(bundle.bundleDir);
  const compiledWith = stamp?.compiledWith;
  if (compiledWith !== undefined && versionAtLeast(compiledWith, RUNS_MIN_BUNDLE)) return undefined;
  return {
    code: "unsupported",
    reason: "bundle_too_old",
    message:
      bundle === undefined
        ? "This harness has no compiled build to start a run with."
        : `This harness's build is older than ${RUNS_MIN_BUNDLE}, which starts runs through the control API. Compile it again.`,
    verb: "crewhaus compile",
  };
}

function bundleRefusal<T>(harnessDir: string, target: string): RunPlan<T> | undefined {
  const refusal = runBundleRefusal(harnessDir, target);
  return refusal === undefined ? undefined : { ok: false, refusal };
}

/** A full cap as a refusal, before anything is written; `undefined` when there is room. */
function capacityRefusal<T>(home: RunHome, harnessDir: string): RunPlan<T> | undefined {
  const capacity = home.apiRunCapacity?.(harnessDir);
  if (capacity === undefined || capacity.ok) return undefined;
  return refused("unavailable", "busy", API_RUN_BUSY_MESSAGES[capacity.scope], {
    retryAfterMs: capacity.retryAfterMs,
  });
}

const jobRunAdapter: RunAdapter = {
  shape: "job",

  async createRun(req) {
    const operator = operatorRefusal<RunCreateValue>(req.harnessDir, false);
    if (operator.plan !== undefined) {
      const plan = operator.plan;
      if (!plan.ok && req.admission === "queue" && plan.refusal.code === "paused") {
        return refused(
          "paused",
          "paused",
          "This harness is paused, and Home keeps no queue for one-shot jobs, so nothing was started.",
          { verb: "crewhaus daemon resume" },
        );
      }
      return plan;
    }
    const old = bundleRefusal<RunCreateValue>(req.harnessDir, req.target);
    if (old !== undefined) return old;
    if (req.home.startRunJob === undefined) {
      return refused("unavailable", "executor_offline", "This head cannot start jobs.");
    }
    const planned = planRunWork(req);
    if ("refusal" in planned) return { ok: false, refusal: planned.refusal };
    const marks = queuedMarksOf(req);
    if ("refusal" in marks) return { ok: false, refusal: marks.refusal };
    if (req.subject !== undefined && STDIN_SHAPES.has(req.target)) {
      return refused(
        "unsupported",
        "subject_unsupported_by_shape",
        `A ${req.target} harness reads its input on stdin, which carries no subject.`,
      );
    }
    const busy = capacityRefusal<RunCreateValue>(req.home, req.harnessDir);
    if (busy !== undefined) return busy;
    const startRunJob = req.home.startRunJob;
    return {
      ok: true,
      async effect(receipt, check) {
        const cli = req.target === "cli";
        const mayStart = (): boolean => check(START_PERMISSION);
        const item = await workItemFor(req, planned.work, receipt);
        if ("problem" in item) {
          return {
            settle: { state: "failed", outcome: outcomeOf("unavailable") },
            value: { problem: item.problem, warnings: [] },
          };
        }
        const written = writeInputFile(
          req.harnessDir,
          cli ? `${req.runId}.json` : `${req.runId}.txt`,
          cli
            ? `${JSON.stringify({
                v: 1,
                run: req.runId,
                input: req.input,
                ...(req.subject !== undefined ? { subject: req.subject } : {}),
              })}\n`
            : req.input,
        );
        if (!written.ok) {
          return {
            settle: { state: "failed", outcome: outcomeOf("unavailable") },
            value: { problem: written.reason, warnings: [] },
          };
        }
        const now = req.home.now ?? Date.now;
        const row = {
          id: req.runId,
          state: "queued",
          at: new Date(now()).toISOString(),
          // The door it came through: a work item's grant is spent by a run a person
          // started, never by one a service queued.
          trigger: {
            kind: req.triggerKind ?? ("api" as const),
            ...(item.wi !== undefined ? { workItem: item.wi } : {}),
            via: receipt.via,
          },
          ...(item.wi !== undefined ? { workItem: item.wi } : {}),
          by: receipt.actor,
          ...(receipt.credentialRef !== undefined ? { byCredential: receipt.credentialRef } : {}),
          ...(receipt.sessionRef !== undefined ? { bySession: receipt.sessionRef } : {}),
          cmd: receipt.id,
          ...(req.attemptOf !== undefined ? { attemptOf: req.attemptOf } : {}),
          ...(req.onInterrupt !== undefined ? { onInterrupt: req.onInterrupt } : {}),
          ...(req.queuedUntil !== undefined ? { queuedUntil: req.queuedUntil } : {}),
          ...marks.fields,
        };
        const queued = append(runsLedger(req.harnessDir), row);
        if (!queued.ok) {
          removeApiRunInput(req.harnessDir, req.runId);
          return {
            settle: { state: "failed", outcome: outcomeOf("unavailable") },
            value: { problem: `the queued row could not be written: ${queued.code}`, warnings: [] },
          };
        }
        // Asked once the row is on the ledger: a revocation's sweep either finds the row, or
        // changed the access records before this looks at them.
        if (!mayStart()) return refuseStart(req, "job", receipt);
        let started: StartResult;
        try {
          started = await startRunJob(
            req.harnessDir,
            {
              runId: req.runId,
              ...(cli ? { inputFile: written.path } : { stdinFile: written.path }),
            },
            mayStart,
          );
        } catch (err) {
          started = { ok: false, reason: "plan-failed", stage: "spawn", error: err as Error };
        }
        if (!started.ok && !mayStart()) return refuseStart(req, "job", receipt);
        if (!started.ok) {
          withdrawQueued(req.harnessDir, req.runId, receipt);
          return {
            settle: {
              state: "failed",
              outcome: outcomeOf(started.reason === "disabled" ? "disabled" : "unavailable"),
            },
            value: {
              problem: "error" in started ? started.error.message : started.reason,
              warnings: [],
            },
          };
        }
        const warnings = await linkWork(req, item.wi, receipt);
        return {
          settle: { state: "succeeded", effects: [runEffect(req.harness, req.runId)] },
          value: { run: row, warnings },
        };
      },
    };
  },

  async cancelRun(req) {
    return cancelPlan(req, "job");
  },

  async resumeRun(req) {
    const row = runRowOf(req.harnessDir, req.runId);
    if (row === undefined)
      return refused("not_found", "run_unknown", "This harness has no such run.");
    if (row["state"] !== "waiting-for-approval") {
      return refused(
        "conflict",
        TERMINAL.has(String(row["state"])) ? "run_ended" : "run_not_parked",
        `This run is ${String(row["state"])}, so there is nothing to resume.`,
      );
    }
    if (typeof row["tenant"] === "string") {
      return refused(
        "unsupported",
        "unsupported_by_shape",
        "A managed run is resumed by its daemon.",
        { remedy: "Continue its session with crewhaus.v1 `runs.continue`." },
      );
    }
    if (!startedByApi(req.harnessDir, row, req.target === "cli")) {
      return refused(
        "unsupported",
        "not_started_by_api",
        "This run was not started through the control API, so it is not resumed here.",
        { verb: `crewhaus runs resume ${req.runId}` },
      );
    }
    const family = runFamilyOf(req.harnessDir, req.runId);
    if (family === undefined) {
      return refused(
        "unavailable",
        "records_unreadable",
        "The run records could not be read whole, so nothing was resumed.",
      );
    }
    const pending = await pendingFor(req.harnessDir, familyOf(req.runId, family));
    if (pending === undefined) {
      return refused(
        "conflict",
        "decisions_unreachable",
        "This run's sessions folder is outside the harness, so its decisions cannot be checked here. Keep the sessions folder inside the harness folder.",
      );
    }
    if (pending.length > 0) {
      return refused(
        "conflict",
        "decision_pending",
        "This run still waits on a decision. Decide it first.",
        { verb: `crewhaus approvals show ${pending[0]} --dir ${req.harnessDir}` },
      );
    }
    if (req.home.startRunJob === undefined) {
      return refused("unavailable", "executor_offline", "This head cannot start jobs.");
    }
    const old = bundleRefusal<RunActionValue>(req.harnessDir, req.target);
    if (old !== undefined) return old;
    const busy = capacityRefusal<RunActionValue>(req.home, req.harnessDir);
    if (busy !== undefined) return busy;
    const startRunJob = req.home.startRunJob;
    const inputs = join(req.harnessDir, controlPaths(req.harnessDir).inputsDir);
    const cli = req.target === "cli";
    const file = join(inputs, cli ? `${req.runId}.json` : `${req.runId}.txt`);
    // Refused, the run stays parked as it is: what it waited on, and its input, are kept.
    const notAllowed = (): RunEffectAnswer<RunActionValue> => ({
      settle: { state: "rejected", outcome: outcomeOf("forbidden") },
      value: { run: req.runId, problem: API_RUN_NOT_ALLOWED_MESSAGE },
    });
    return {
      ok: true,
      async effect(_receipt, check) {
        const mayStart = (): boolean => check(START_PERMISSION);
        if (!mayStart()) return notAllowed();
        let started: StartResult;
        try {
          started = await startRunJob(
            req.harnessDir,
            { runId: req.runId, ...(cli ? { inputFile: file } : { stdinFile: file }) },
            mayStart,
          );
        } catch (err) {
          started = { ok: false, reason: "plan-failed", stage: "spawn", error: err as Error };
        }
        if (!started.ok && !mayStart()) return notAllowed();
        if (!started.ok) {
          return {
            settle: { state: "failed", outcome: outcomeOf("unavailable") },
            value: {
              run: req.runId,
              problem: "error" in started ? started.error.message : started.reason,
            },
          };
        }
        return {
          settle: { state: "succeeded", effects: [runEffect(req.harness, req.runId, "resumed")] },
          value: { run: req.runId, state: "preparing" },
        };
      },
    };
  },
};

/** The run a run continues, when its row names one. */
function continuesOf(row: RunRow): string | undefined {
  const continues = row["continues"];
  return typeof continues === "string" && continues !== "" ? continues : undefined;
}

/**
 * Whether a run is one the control API started and can start again: its trigger is
 * `api`, and its input file (`inputs/<run>.json` for cli, `.txt` otherwise) is a regular
 * file, not a link, in an inputs directory that lies inside the harness.
 */
function startedByApi(harnessDir: string, row: RunRow, cli: boolean): boolean {
  const trigger = row["trigger"] as { readonly kind?: unknown } | undefined;
  if (trigger?.kind !== "api") return false;
  const dir = join(harnessDir, controlPaths(harnessDir).inputsDir);
  try {
    if (!landsInside(harnessDir, dir)) return false;
    return lstatSync(join(dir, cli ? `${row.id}.json` : `${row.id}.txt`)).isFile();
  } catch {
    return false;
  }
}

/** A top-level run a root started: its id, and the run it continues when it names one. */
type ChildRun = { readonly id: string; readonly continues?: string };

/** What a root run's rows say of the runs it belongs with. */
type RunFamily = { readonly continues?: string; readonly children: ChildRun[] };

/**
 * The top-level runs `rootId` started: each run whose `running` row names it as
 * `parent`, newest first, with the run each continues. A job's loops run under their own
 * ids and name the API run only as their parent, so what a park waits on is bound to one
 * of these. Read whole, following every page; `undefined` when a page has a gap (this
 * read decides a withdrawal, so a gap is never skipped).
 */
export function childRunsOf(harnessDir: string, rootId: string): ChildRun[] | undefined {
  return runFamilyOf(harnessDir, rootId)?.children;
}

/** {@link childRunsOf}, and the run `rootId` continues, as any of its rows names it. */
function runFamilyOf(harnessDir: string, rootId: string): RunFamily | undefined {
  const ledger = runsLedger(harnessDir);
  const out: ChildRun[] = [];
  let parked: string | undefined;
  const seen = new Set<string>();
  let before: CursorPosition | undefined;
  for (;;) {
    let page: ReturnType<typeof readPage>;
    try {
      page = readPage(ledger, { limit: 1000, ...(before !== undefined ? { before } : {}) });
    } catch {
      return undefined;
    }
    if (page.gaps.length > 0) return undefined;
    for (const { record } of page.items) {
      const id = record["id"];
      if (id === rootId) parked ??= continuesOf(record as RunRow);
      if (record["state"] !== "running" || record["parent"] !== rootId) continue;
      if (typeof id !== "string" || id === rootId || seen.has(id)) continue;
      seen.add(id);
      const continues = record["continues"];
      out.push({
        id,
        ...(typeof continues === "string" && continues !== "" ? { continues } : {}),
      });
    }
    if (page.next === undefined) {
      return { ...(parked !== undefined ? { continues: parked } : {}), children: out };
    }
    before = page.next;
  }
}

/**
 * Every run a request a parked API run waits on can be bound to: the run, the run it
 * continues, each top-level run it started and the run each of those continues. The run
 * comes first, so a withdrawal names it.
 */
function familyOf(runId: string, { continues, children }: RunFamily): string[] {
  const ids = [
    runId,
    continues,
    ...children.flatMap((child) => [child.id, child.continues]),
  ].filter((id): id is string => id !== undefined);
  return [...new Set(ids)];
}

/**
 * The harness's approval store, at its session root; `undefined` when that root lies
 * outside the harness, so nothing is read or written there.
 */
function approvalStoreOf(harnessDir: string) {
  const root = containedSessionRoot(harnessDir, readHarnessEnvFiles(harnessDir).vars);
  return root === undefined ? undefined : createPendingApprovalStore({ rootDir: root });
}

/**
 * The pending requests bound to any of `runs`, by id; `undefined` when the harness's
 * sessions folder lies outside it, so they cannot be read. A read: it rewrites nothing.
 */
async function pendingFor(
  harnessDir: string,
  runs: readonly (string | undefined)[],
): Promise<string[] | undefined> {
  const named = new Set(runs.filter((id): id is string => id !== undefined));
  const store = approvalStoreOf(harnessDir);
  if (store === undefined) return undefined;
  const live = await store.list();
  return live
    .filter((record) => {
      const binding = record.binding as { readonly runId?: unknown } | undefined;
      const bound = typeof binding?.runId === "string" ? binding.runId : record.runId;
      return named.has(bound) && record.decision === undefined;
    })
    .map((record) => record.id);
}

// ---------------------------------------------------------------------------
// Cancel, by the run's folded state
// ---------------------------------------------------------------------------

async function cancelPlan(
  req: RunTargetRequest,
  shape: "job" | "managed",
): Promise<RunPlan<RunActionValue>> {
  const row = runRowOf(req.harnessDir, req.runId);
  if (row === undefined)
    return refused("not_found", "run_unknown", "This harness has no such run.");
  const state = String(row["state"]);
  const at = (): string => new Date((req.home.now ?? Date.now)()).toISOString();
  const tenant = typeof row["tenant"] === "string" ? row["tenant"] : undefined;
  // A cancel is made again until nothing of the run is left open.
  if (state === "cancelled" && shape === "job" && tenant === undefined) {
    // What could not be looked at is not taken for nothing: the cancel then says why.
    if (leftOpen(req.harnessDir, req.runId) !== false) {
      return { ok: true, effect: (receipt) => cancelParked(req, receipt, at, "cancelled") };
    }
  }
  if (TERMINAL.has(state)) {
    return refused("conflict", "run_ended", `This run is ${state}; there is nothing to cancel.`);
  }
  const ledger = runsLedger(req.harnessDir);

  if (state === "queued") {
    return {
      ok: true,
      async effect(receipt) {
        const cancelled = cancelQueuedRun(
          req.harnessDir,
          row,
          { by: receipt.actor, cmd: receipt.id },
          at(),
        );
        if (cancelled.kind === "already-started") {
          return {
            settle: { state: "rejected", outcome: runningOutcome(req.runId) },
            value: { run: req.runId, problem: "the run had already started" },
          };
        }
        if (cancelled.kind === "failed") {
          return {
            settle: { state: "failed", outcome: outcomeOf("unavailable") },
            value: { run: req.runId, problem: cancelled.reason },
          };
        }
        // A start the head holds for this run, still waiting for its turn, gives up its
        // place now; whatever it answers, the run is cancelled.
        try {
          await req.home.stopRunJob?.(req.harnessDir, req.runId);
        } catch {
          // The cancelled row stands; the start refuses it at its turn.
        }
        removeApiRunInput(req.harnessDir, req.runId);
        return {
          settle: {
            state: "succeeded",
            effects: [runEffect(req.harness, req.runId, "cancelled")],
          },
          value: { run: req.runId, state: "cancelled" },
        };
      },
    };
  }

  if (state === "waiting-for-approval") {
    if (tenant !== undefined || shape === "managed") {
      return refused(
        "unsupported",
        "unsupported_by_shape",
        "A parked managed run is not cancelled here: its requests are kept with its tenant.",
        {
          remedy:
            "In the harness's folder, deny what it waits on with `CREWHAUS_SESSION_DIR=<CREWHAUS_TENANTS_ROOT>/<tenant>/sessions crewhaus approvals deny <appr>`.",
        },
      );
    }
    return { ok: true, effect: (receipt) => cancelParked(req, receipt, at, state) };
  }

  // Preparing or running: whoever holds the run stops it.
  if (shape === "managed" || tenant !== undefined) {
    const client = req.home.controlClient;
    const target = req.home.controlTarget?.(req.harnessDir);
    if (client === undefined || target === undefined) {
      return refused("unavailable", "executor_offline", "This head cannot reach the daemon.");
    }
    return {
      ok: true,
      async effect() {
        const answer = await client.cancelRun(target, req.runId);
        return answer.ok
          ? {
              settle: {
                state: "succeeded",
                effects: [runEffect(req.harness, req.runId, "cancel signalled")],
              },
              value: { run: req.runId, state },
            }
          : {
              settle: { state: "failed", outcome: outcomeOf("unavailable") },
              value: { run: req.runId, problem: answer.reason },
            };
      },
    };
  }
  const stop = req.home.stopRunJob;
  if (stop === undefined) {
    // Home holds the job, and cancels it from its own API: the remote twin reaches it.
    return refused(
      "unavailable",
      "executor_offline",
      "This run's process is held by another head; cancel it where it was started.",
      { remedy: `crewhaus runs cancel ${req.runId} --harness ${req.harness} --server <home>` },
    );
  }
  return {
    ok: true,
    async effect() {
      const stopped = await stop(req.harnessDir, req.runId);
      return stopped
        ? {
            settle: {
              state: "succeeded",
              effects: [runEffect(req.harness, req.runId, "stopped")],
            },
            value: { run: req.runId, state: "cancelled" },
          }
        : {
            settle: { state: "failed", outcome: outcomeOf("unavailable") },
            value: { run: req.runId, problem: "no process this head holds runs it" },
          };
    },
  };
}

type Withdrawal = {
  /** How many requests were withdrawn. */
  readonly count: number;
  /** Those that could not be, and why. */
  readonly open: readonly string[];
  readonly why?: string;
  /** Requests may be kept where this head can't look: outside the harness. */
  readonly unseen: boolean;
};

/** Whether the harness's own files keep its sessions, and so its approvals, outside it. */
function sessionsOutside(harnessDir: string): boolean {
  const at = resolveHarnessSessionRoot(harnessDir, readHarnessEnvFiles(harnessDir).vars);
  return !at.contained || at.overrideIgnored;
}

/**
 * Withdraw what these runs wait on. Approvals that can't be read or locked at all are an error:
 * nothing is known to be withdrawn.
 */
async function withdrawnWith(harnessDir: string, runs: readonly string[]): Promise<Withdrawal> {
  const closed = closedSessionRoot(harnessDir, readHarnessEnvFiles(harnessDir).vars);
  if (closed !== undefined) throw new Error(closed);
  const unseen = sessionsOutside(harnessDir);
  try {
    const store = approvalStoreOf(harnessDir);
    const done = await store?.supersedeRun?.(runs, { reason: "run-cancelled", via: "system" });
    return { count: done?.superseded.length ?? 0, open: [], unseen };
  } catch (err) {
    if (!(err instanceof RequestsNotEndedError)) throw err;
    return { count: err.superseded.length, open: err.open, why: err.message, unseen };
  }
}

/**
 * Whether a cancelled run left something open: a request of its family, or a run it started that
 * is still parked. `undefined` when that can't be read or looked at.
 */
function leftOpen(harnessDir: string, runId: string): boolean | undefined {
  const family = runFamilyOf(harnessDir, runId);
  const fold = foldStates(runsLedger(harnessDir));
  if (family === undefined || !fold.ok) return undefined;
  const parked = (run: ChildRun) => fold.objects.get(run.id)?.state === "waiting-for-approval";
  if (family.children.some(parked)) return true;
  if (sessionsOutside(harnessDir)) return undefined;
  const root = containedSessionRoot(harnessDir, readHarnessEnvFiles(harnessDir).vars);
  if (root === undefined) return undefined;
  try {
    const ids = familyOf(runId, family);
    return openApprovalsOf(root, ids, Date.now(), DEFAULT_TTL_DAYS).length > 0;
  } catch {
    return undefined;
  }
}

/**
 * Cancel a parked job run that nothing holds. Under the run ledger's lock, with the run
 * folded again there, and only while it is still parked: withdraw every request bound
 * to it, to the run it continues, to each top-level run it started (a job's loops run
 * under their own ids and name it as their parent) and to the runs those continue
 * (`supersedeRun`, the run first so it names the run); then append `cancelled` to it by
 * compare-and-set, and to each of its top-level runs still parked, so neither it nor any
 * of them, nor their sessions, is resumed; then remove its input file. A run that moved
 * meanwhile (a resume holds it) is left as it is, and nothing is withdrawn, as while the
 * run ledger can take no line or the approvals can't be read or locked. One request that
 * can't be withdrawn doesn't keep the run from being cancelled: the answer names it. Nor do
 * approvals kept outside the harness: the answer says that they could not be looked at.
 *
 * `from` is the state it is cancelled from. A run that is `cancelled` and left something open
 * is taken through the same steps, but for its own row.
 */
async function cancelParked(
  req: RunTargetRequest,
  receipt: CommandReceipt,
  at: () => string,
  from: "waiting-for-approval" | "cancelled",
): Promise<RunEffectAnswer<RunActionValue>> {
  const ledger = runsLedger(req.harnessDir);
  const again = from === "cancelled";
  const answer = await withLedgerLock(ledger, async () => {
    const fold = foldStates(ledger);
    if (!fold.ok) return { kind: "failed" as const, reason: fold.reason };
    const current = fold.objects.get(req.runId);
    if (current?.state !== from) {
      return { kind: "moved" as const, state: current?.state ?? "absent" };
    }
    const family = runFamilyOf(req.harnessDir, req.runId);
    if (family === undefined) {
      return {
        kind: "failed" as const,
        reason: "the run records could not be read whole; nothing was withdrawn",
      };
    }
    if (!again && !canTransition("run", from, "cancelled")) {
      return { kind: "failed" as const, reason: "the run machine refuses the move" };
    }
    // What a run waits on is withdrawn only with the run.
    const closed = again ? undefined : ledgerAppendRefusal(ledger);
    if (closed !== undefined) return { kind: "failed" as const, reason: closed.reason };
    let requests: Withdrawal;
    try {
      requests = await withdrawnWith(req.harnessDir, familyOf(req.runId, family));
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      return { kind: "failed" as const, reason: `what it waits on can't be withdrawn: ${why}` };
    }
    const cancelledRow = (id: string, trigger: unknown): LedgerRecord =>
      ({
        id,
        state: "cancelled",
        at: at(),
        trigger: trigger ?? API_TRIGGER,
        by: receipt.actor,
        cmd: receipt.id,
      }) as LedgerRecord;
    if (!again) {
      const moved = await casAppendLocked(
        ledger,
        req.runId,
        from,
        cancelledRow(req.runId, current.record["trigger"]),
      );
      if (!moved.ok) return { kind: "failed" as const, reason: moved.reason };
      if (!moved.applied) return { kind: "moved" as const, state: "changed" };
    }
    const problems: string[] = [];
    if (requests.why !== undefined) {
      const named = requests.open.join(", ");
      problems.push(`${named} could not be withdrawn (cancel the run again): ${requests.why}`);
    }
    if (requests.unseen) {
      problems.push(
        "this harness keeps its sessions outside its folder, so what the run waits on could not be looked at",
      );
    }
    for (const child of family.children) {
      const folded = fold.objects.get(child.id);
      if (folded?.state !== "waiting-for-approval") continue;
      const ended = await casAppendLocked(
        ledger,
        child.id,
        "waiting-for-approval",
        cancelledRow(child.id, folded.record["trigger"]),
      );
      if (!ended.ok) problems.push(`the run ${child.id} could not be closed: ${ended.reason}`);
    }
    removeApiRunInput(req.harnessDir, req.runId);
    return {
      kind: "cancelled" as const,
      withdrawn: requests.count,
      open: requests.open.length,
      unseen: requests.unseen,
      problems,
    };
  });
  if ("ok" in answer || answer.kind === "failed") {
    return {
      settle: { state: "failed", outcome: outcomeOf("unavailable") },
      value: { run: req.runId, problem: answer.reason },
    };
  }
  if (answer.kind === "moved") {
    return {
      settle: { state: "rejected", outcome: outcomeOf("conflict") },
      value: { run: req.runId, problem: `the run is ${answer.state} now`, state: answer.state },
    };
  }
  return {
    settle: {
      state: "succeeded",
      effects: [
        runEffect(req.harness, req.runId, "cancelled"),
        ...(answer.withdrawn > 0 || !answer.unseen
          ? [
              {
                kind: "decisions",
                status: "done",
                observed: `${answer.withdrawn} withdrawn`,
              } as const,
            ]
          : []),
        ...(answer.unseen
          ? [
              {
                kind: "decisions",
                status: "unknown",
                observed: "the requests could not be looked at",
              } as const,
            ]
          : []),
        ...(answer.open > 0
          ? [
              {
                kind: "decisions",
                status: "failed",
                observed: `${answer.open} still open`,
              } as const,
            ]
          : []),
      ],
    },
    value: {
      run: req.runId,
      state: "cancelled",
      ...(answer.problems.length > 0 ? { problem: answer.problems.join("; ") } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// The managed adapter
// ---------------------------------------------------------------------------

/**
 * Until when a managed run may wait: the limit asked for, and never past the last moment the
 * access it is queued with, and the rule for Home's assistant it is queued under, hold by their
 * own dates. The daemon that starts it can ask nothing, and both the daemon and Home cancel a
 * run that waited past this.
 */
function managedQueueLimit(asked: string | undefined, check: SubmitterCheck): string | undefined {
  const ends = check.until?.(START_PERMISSION);
  if (ends === undefined) return asked;
  const last = ends - 1;
  const limit = asked === undefined ? Number.NaN : Date.parse(asked);
  return limit <= last ? asked : new Date(last).toISOString();
}

const managedRunAdapter: RunAdapter = {
  shape: "managed",

  async createRun(req) {
    const operator = operatorRefusal<RunCreateValue>(req.harnessDir, req.admission === "queue");
    if (operator.plan !== undefined) return operator.plan;
    // A build without the queued-run follower would never claim what is queued for it.
    const old = bundleRefusal<RunCreateValue>(req.harnessDir, "managed");
    if (old !== undefined) return old;
    const client = req.home.controlClient;
    const target = req.home.controlTarget?.(req.harnessDir);
    const status =
      client !== undefined && target !== undefined ? await client.status(target) : undefined;
    let wake = false;
    if (status?.ok === true) {
      const caps = status.body.capabilities;
      if (!Array.isArray(caps) || !caps.includes("runs.create")) {
        return refused(
          "unsupported",
          "bundle_too_old",
          "This daemon's build does not start queued runs. Compile it again and restart it.",
          { verb: "crewhaus compile" },
        );
      }
      wake = !operator.paused;
    } else if (req.admission === "reject") {
      return refused(
        "unavailable",
        "executor_offline",
        "The daemon is not running, so the run cannot start now. Ask to queue it, or start the daemon.",
        { verb: "crewhaus daemon start" },
      );
    }
    const planned = planRunWork(req);
    if ("refusal" in planned) return { ok: false, refusal: planned.refusal };
    const marks = queuedMarksOf(req);
    if ("refusal" in marks) return { ok: false, refusal: marks.refusal };
    return {
      ok: true,
      async effect(receipt, check) {
        const item = await workItemFor(req, planned.work, receipt);
        if ("problem" in item) {
          return {
            settle: { state: "failed", outcome: outcomeOf("unavailable") },
            value: { problem: item.problem, warnings: [] },
          };
        }
        const queuedUntil = managedQueueLimit(req.queuedUntil, check);
        const queued = queueManagedRun({
          harnessDir: req.harnessDir,
          runId: req.runId,
          tenant: HOME_RUN_TENANT,
          input: req.input,
          by: receipt.actor,
          ...(receipt.credentialRef !== undefined ? { byCredential: receipt.credentialRef } : {}),
          ...(receipt.sessionRef !== undefined ? { bySession: receipt.sessionRef } : {}),
          cmd: receipt.id,
          via: receipt.via,
          ...(req.subject !== undefined ? { subject: req.subject } : {}),
          ...(item.wi !== undefined ? { workItem: item.wi } : {}),
          ...(req.attemptOf !== undefined ? { attemptOf: req.attemptOf } : {}),
          ...(req.triggerKind !== undefined ? { triggerKind: req.triggerKind } : {}),
          ...(req.onInterrupt !== undefined ? { onInterrupt: req.onInterrupt } : {}),
          ...(queuedUntil !== undefined ? { queuedUntil } : {}),
          ...(Object.keys(marks.fields).length > 0 ? { marks: marks.fields } : {}),
          ...(req.home.now !== undefined ? { now: req.home.now } : {}),
        });
        if (!queued.ok) {
          return {
            settle: { state: "failed", outcome: outcomeOf("unavailable") },
            value: { problem: queued.reason, warnings: [] },
          };
        }
        // Asked once the row is on the ledger, as for a job. The daemon cannot ask, so it
        // starts the run only once this admits it.
        if (!check(START_PERMISSION)) return refuseStart(req, "managed", receipt);
        const admitted = admitManagedRun({
          harnessDir: req.harnessDir,
          runId: req.runId,
          cmd: receipt.id,
        });
        if (!admitted.ok) {
          withdrawQueued(req.harnessDir, req.runId, receipt);
          return {
            settle: { state: "failed", outcome: outcomeOf("unavailable") },
            value: { problem: `the run could not be admitted: ${admitted.reason}`, warnings: [] },
          };
        }
        const warnings: string[] = [...(await linkWork(req, item.wi, receipt))];
        // A nudge only: the follower's own poll claims it when the wake is lost.
        if (wake && client !== undefined && target !== undefined) {
          const nudged = await client.claimRuns(target);
          if (!nudged.ok) warnings.push(`the daemon was not woken (${nudged.reason})`);
        }
        return {
          settle: { state: "succeeded", effects: [runEffect(req.harness, req.runId)] },
          value: { run: runRowOf(req.harnessDir, req.runId) ?? { id: req.runId }, warnings },
        };
      },
    };
  },

  async cancelRun(req) {
    return cancelPlan(req, "managed");
  },

  async resumeRun() {
    return refused(
      "unsupported",
      "unsupported_by_shape",
      "A managed run is resumed by its daemon.",
      { remedy: "Continue its session with crewhaus.v1 `runs.continue`." },
    );
  },
};

// ---------------------------------------------------------------------------
// The daemon adapter: every shape that takes its work through its own intake
// ---------------------------------------------------------------------------

function daemonAdapterFor(target: string): RunAdapter {
  const intake = intakeOf(target);
  const notHere = <T>(): RunPlan<T> =>
    refused("unsupported", "unsupported_by_shape", intake.message, {
      ...(intake.verb !== undefined ? { verb: intake.verb } : {}),
    });
  return {
    shape: "daemon",
    createRun: async () => notHere(),
    cancelRun: async () => notHere(),
    resumeRun: async () =>
      refused(
        "unsupported",
        "unsupported_by_shape",
        "This harness resumes a parked run itself, once what it waits on is decided.",
      ),
  };
}

/** The adapter that carries out a harness's runs, by its compiler shape. */
export function runAdapterFor(target: string): RunAdapter {
  const shape = (RUN_ADAPTER_SHAPES as Readonly<Record<string, RunAdapterShape>>)[target];
  if (shape === "managed") return managedRunAdapter;
  if (shape === "job") return jobRunAdapter;
  return daemonAdapterFor(target);
}

/** Whether `runId` is a run id a head may name a new run with. */
export function isRunId(runId: string): boolean {
  return CANONICAL_RUN_ID_RE.test(runId);
}

// ---------------------------------------------------------------------------
// Reconcilers: what recovery finds for a run command it could not settle
// ---------------------------------------------------------------------------

/** The run a receipt's target names (`<hrn>/run/<id>`), when it names one. */
function runOfReceipt(receipt: CommandReceipt): string | undefined {
  const parsed = parseRef(receipt.target);
  return !("error" in parsed) && parsed.kind === "run" ? parsed.id : undefined;
}

/** Whether any row of the run ledger names the receipt, read whole; `undefined` when it cannot be read. */
function ledgerNamesReceipt(harnessDir: string, cmd: string): boolean | undefined {
  const ledger = runsLedger(harnessDir);
  let before: CursorPosition | undefined;
  for (;;) {
    let page: ReturnType<typeof readPage>;
    try {
      page = readPage(ledger, { limit: 1000, ...(before !== undefined ? { before } : {}) });
    } catch {
      return undefined;
    }
    if (page.gaps.length > 0) return undefined;
    if (page.items.some((item) => item.record["cmd"] === cmd)) return true;
    if (page.next === undefined) return false;
    before = page.next;
  }
}

/**
 * `runs.create`: a run row that names the receipt is the run it recorded (`done`); none
 * means nothing was queued, so nothing ran (`not-done`).
 */
export function reconcileRunCreate(receipt: CommandReceipt, ctx: ReconcileContext): Reconciliation {
  if (ctx.harnessDir === undefined) return "unknown";
  const named = ledgerNamesReceipt(ctx.harnessDir, receipt.id);
  return named === undefined ? "unknown" : named ? "done" : "not-done";
}

/**
 * `runs.cancel`: done when the run's newest row says it ended cancelled and nothing of it is left
 * open. With something left, the cancel whose row that is did a part (`unknown`), and one made
 * after it did not finish what it was made for (`not-done`). The row of a run that was stopped is
 * written by its own process and names no cancel, so whose it is can't be told (`unknown`).
 */
export function reconcileRunCancel(receipt: CommandReceipt, ctx: ReconcileContext): Reconciliation {
  const runId = runOfReceipt(receipt);
  if (ctx.harnessDir === undefined || runId === undefined) return "unknown";
  const row = runRowOf(ctx.harnessDir, runId);
  const state = row?.["state"];
  if (state === "cancelled") {
    // A tenant's requests are its own, and no cancel here withdraws them.
    const left = row?.["tenant"] !== undefined ? false : leftOpen(ctx.harnessDir, runId);
    if (left === false) return "done";
    const cmd = row?.["cmd"];
    return left === undefined || cmd === undefined || cmd === receipt.id ? "unknown" : "not-done";
  }
  if (state === "queued" || state === "waiting-for-approval" || TERMINAL.has(String(state))) {
    return "not-done";
  }
  return "unknown";
}

/** `runs.resume`: a run still parked was not resumed; one that moved on was. */
export function reconcileRunResume(receipt: CommandReceipt, ctx: ReconcileContext): Reconciliation {
  const runId = runOfReceipt(receipt);
  if (ctx.harnessDir === undefined || runId === undefined) return "unknown";
  const state = runRowOf(ctx.harnessDir, runId)?.["state"];
  if (state === "waiting-for-approval") return "not-done";
  if (state === "preparing" || state === "running" || state === "succeeded" || state === "failed") {
    return "done";
  }
  return "unknown";
}

/** The run commands' reconcilers. Each runs inline, so none has an executor. */
export const RUN_RECONCILERS: Readonly<Record<string, Reconciler>> = {
  "runs.create": reconcileRunCreate,
  "runs.cancel": reconcileRunCancel,
  "runs.resume": reconcileRunResume,
};

/** The recovery commands' reconcilers: a retry records its run as a create does. */
export const RECOVERY_RECONCILERS: Readonly<Record<string, Reconciler>> = {
  "runs.retry": reconcileRunCreate,
};
