/**
 * Revoking access settles what it left: the sweep, its preview, and the catch-up.
 *
 * When access is taken away, every harness the change covers is read and what the access was
 * carrying is settled:
 *
 * | What | Settled as |
 * |---|---|
 * | a queued run whose creator no longer holds `h.run.submit` there (through the token it named, when it named one) | cancelled through the run's own claim, `reason: "authority-revoked"`; a run the follower already claimed is reported `already-started` |
 * | an accepted command nobody is carrying out, whose re-check now refuses it | `accepted → rejected`, `forbidden`, "the access it was submitted with was removed" |
 * | an approval the principal granted and nobody used, which they may no longer decide | superseded `decider-revoked`, and asked again |
 * | a run the principal started that is running | listed `still-running`, or, when asked to, stopped |
 * | a standing rule the principal made | listed for review, never removed |
 *
 * Every queued run is read, however old. An accepted command is read when it was accepted
 * within the last seven days and no live executor is carrying it out (a queued job's
 * receipt always is: its start needs the move); a command being carried out keeps its own
 * settlement, and a kind whose operation authorizes through a qualifier (a person acting on
 * their own token, say) is never judged against its base permission alone.
 *
 * Each item is one effect on the revoking command's receipt, ids only. A harness whose
 * records cannot be read is one `unknown` effect, and the catch-up comes back to it. Claims
 * and compare-and-set moves make a repeat change nothing.
 *
 * The preview selects the same way against the records the revocation would leave, and
 * writes nothing. The catch-up keeps `<hangarRoot>/control/swept.json` at the access
 * revision it last finished at, and sweeps again whenever the revision is past it: changes
 * another process made (the CLI with Home stopped) included.
 */
import { join } from "node:path";
import {
  type AccessChange,
  type AccessSnapshot,
  type AccessSnapshotRead,
  type DomainChecker,
  type RevocationTarget,
  approverReadFromRecords,
  diffAccess,
  loadAccessSnapshot,
  openAccessWatch,
  openDeviceRequests,
  planRevocation,
} from "@crewhaus/access-control";
import {
  type CommandReceipt,
  OPERATIONS,
  type Qualifier,
  type ReceiptEffect,
  isId,
  memberMayDecide,
  parseId,
} from "@crewhaus/control-contract";
import { type ApproverRead, type Ledger, foldStates, runsLedger } from "@crewhaus/control-records";
import { readHarnessEnvFiles, removeApiRunInput } from "@crewhaus/harness-supervisor";
import {
  type PendingApproval,
  allowSingleOwner,
  containedSessionRoot,
  createPendingApprovalStore,
  foldReadOnly,
} from "@crewhaus/session-store";
import { ensureDirContained, openForReadSync, writeFileSafe } from "@crewhaus/tool-safety/fs";
import { type CommandsInternals, receiptOf, settledRow } from "./commands";
import { commandsLedgerOf, workspaceCommandsLedger } from "./ledgers";
import { homeAuthorizeActor } from "./queued-authority";
import { isJobReceipt } from "./recover";
import { AUTHORITY_REVOKED } from "./refusal";
import type { Rules } from "./rules";
import { type RunHome, type RunRow, cancelQueuedRun, runAdapterFor, runRefOf } from "./runs";
import { type VerdictDeps, receiptVerdict } from "./verdict";
import type { ControlDeps } from "./wire";

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * How far back a sweep reads accepted commands. Queued runs are read whatever their age; a
 * command older than this is left to the re-check its dispatch, recovery or job start runs.
 */
export const SWEEP_WINDOW_MS = 7 * DAY_MS;

/** Qualifiers that only narrow who passes an operation's permission, or shape its body. */
const NARROWING_QUALIFIERS: ReadonlySet<Qualifier> = new Set<Qualifier>([
  "filtered",
  "content-fields",
  "human-only",
  "maintainer-or-above",
]);

/**
 * The command kinds whose operation lets someone through on more than its base permission
 * (`self`, `creating-service`, …): the sweep cannot re-judge those from the receipt alone.
 */
const QUALIFIED_KINDS: ReadonlySet<string> = new Set(
  OPERATIONS.filter((row) =>
    row.qualifiers.some((qualifier) => !NARROWING_QUALIFIERS.has(qualifier)),
  ).map((row) => row.id),
);

/** The watermark, relative to the Hangar root: written only here. */
export const SWEPT_FILE = join("control", "swept.json");

/** The actor the catch-up writes as. */
const RECONCILE_ACTOR = "sys:reconcile";

/** A registered harness, as a sweep visits it. */
export type RevocationHarness = {
  readonly id: string;
  readonly dir: string;
  readonly groups: readonly string[];
  /** The harness's compiler shape, for stopping a running run. */
  readonly target?: string;
};

/** What a sweep covers: the changes one revocation made, or everything (the catch-up). */
export type SweepSelection = { readonly changes: readonly AccessChange[] } | { readonly all: true };

export type SweepOptions = {
  /** The stored actor every row the sweep writes names. */
  readonly actor: string;
  /** The revoking command's receipt: the run rows the sweep writes name it. */
  readonly receipt?: CommandReceipt;
  /** Stop the runs the principal started that are running, too. */
  readonly stopRunning?: boolean;
  /** How the head reaches a harness's runs, to stop one; without it, a running run is listed. */
  readonly runHomeOf?: (harness: RevocationHarness) => RunHome | Promise<RunHome>;
};

export type SweepAnswer = {
  /** One per item settled or listed, ids only, in the order the sweep met them. */
  readonly effects: readonly ReceiptEffect[];
};

export type RevocationPreview = {
  readonly queuedRuns: number;
  readonly acceptedCommands: number;
  readonly unusedGrants: number;
  readonly deviceRequests: number;
  readonly runningRuns: readonly { readonly harness: string; readonly run: string }[];
  readonly standingRules: readonly { readonly harness: string; readonly rule: string }[];
  readonly unknown: readonly string[];
};

export type RevocationSettledCounts = {
  readonly queuedRuns: number;
  readonly acceptedCommands: number;
  readonly unusedGrants: number;
  readonly runningRuns: number;
  readonly stoppedRuns: number;
  readonly standingRules: number;
  readonly unknown: number;
};

export type CatchUpAnswer =
  | { readonly swept: false }
  | {
      readonly swept: true;
      readonly accessRev: number;
      readonly effects: readonly ReceiptEffect[];
    };

export type Revocations = {
  sweep(selection: SweepSelection, options: SweepOptions): Promise<SweepAnswer>;
  /** What revoking `target` would settle, against the records it would leave. Writes nothing. */
  preview(target: string, actor: string): Promise<RevocationPreview | { readonly refused: string }>;
  /** Sweep again whenever the access revision is past the watermark; then move it. */
  catchUp(): Promise<CatchUpAnswer>;
};

export type RevocationsDeps = {
  readonly hangarRoot: string;
  readonly now: () => number;
  readonly warn: (message: string) => void;
  readonly harnesses: () => readonly RevocationHarness[];
  readonly authorizeActor?: ControlDeps["authorizeActor"];
  readonly permissionOf?: (kind: string) => string | undefined;
  readonly approvers: (harnessDir: string) => ApproverRead;
  readonly commands: Pick<CommandsInternals, "move">;
  /**
   * Whether the executor a receipt names is alive, so the command may be being carried out
   * right now. Answering `true` when unsure is the safe side: the sweep leaves it.
   */
  readonly executorLive: (executor: unknown) => boolean;
  readonly rules: Pick<Rules, "list">;
  readonly domains?: ReadonlyMap<string, DomainChecker>;
};

/** Every effect a revocation's receipt carries, counted the way every surface words them. Pure. */
export function settledCounts(effects: readonly ReceiptEffect[]): RevocationSettledCounts {
  const count = (test: (effect: ReceiptEffect) => boolean): number => effects.filter(test).length;
  return {
    queuedRuns: count((e) => e.kind === "run" && e.status === "done" && e.observed === "cancelled"),
    acceptedCommands: count((e) => e.kind === "command" && e.status === "done"),
    unusedGrants: count((e) => e.kind === "decision" && e.status === "done"),
    runningRuns: count((e) => e.kind === "run" && e.note === "still-running"),
    stoppedRuns: count((e) => e.kind === "run" && e.status === "done" && e.observed === "stopped"),
    standingRules: count((e) => e.kind === "rule"),
    unknown: count((e) => e.status === "unknown"),
  };
}

/** Who and what a selection reaches. */
type Reach = {
  /** Principals whose work is re-checked; `undefined` is everyone. */
  readonly principals: ReadonlySet<string> | undefined;
  /** Principals whose running runs and rules are listed (never for the catch-up). */
  readonly listed: ReadonlySet<string>;
  /** Harness ids covered; `undefined` is every harness. */
  readonly harnesses: ReadonlySet<string> | undefined;
};

function reachOf(selection: SweepSelection, all: readonly RevocationHarness[]): Reach {
  if ("all" in selection) return { principals: undefined, listed: new Set(), harnesses: undefined };
  const principals = new Set<string>();
  const harnesses = new Set<string>();
  let everywhere = false;
  for (const change of selection.changes) {
    if (change.kind === "service.epoch") continue;
    principals.add(change.principal);
    if (change.kind === "grant.revoked" || change.kind === "grant.lowered") {
      const scope = change.scope;
      if (scope === "home") everywhere = true;
      else if (scope.startsWith("harness:")) harnesses.add(scope.slice("harness:".length));
      else if (scope.startsWith("group:")) {
        const group = scope.slice("group:".length);
        for (const harness of all) if (harness.groups.includes(group)) harnesses.add(harness.id);
      }
    } else {
      everywhere = true;
    }
  }
  return { principals, listed: principals, harnesses: everywhere ? undefined : harnesses };
}

const covers = (reach: Reach, harness: RevocationHarness): boolean =>
  reach.harnesses === undefined || reach.harnesses.has(harness.id);

const reaches = (reach: Reach, actor: unknown): boolean =>
  typeof actor === "string" &&
  isId("prn", actor) &&
  (reach.principals === undefined || reach.principals.has(actor));

function within(at: unknown, now: number): boolean {
  const ms = typeof at === "string" ? Date.parse(at) : Number.NaN;
  return Number.isFinite(ms) && ms >= now - SWEEP_WINDOW_MS;
}

/** The run rows of a harness at their current state, or why they cannot be read. */
function runRowsOf(dir: string): RunRow[] | { readonly reason: string } {
  const fold = foldStates(runsLedger(dir));
  if (!fold.ok) return fold.code === "not-found" ? [] : { reason: fold.reason };
  return [...fold.objects.values()].map((object) => ({
    ...(object.record as Record<string, unknown>),
    id: object.id,
  })) as RunRow[];
}

/** The receipts of a ledger at their current state, or why they cannot be read. */
function receiptsOf(ledger: Ledger): CommandReceipt[] | { readonly reason: string } {
  const fold = foldStates(ledger);
  if (!fold.ok) return fold.code === "not-found" ? [] : { reason: fold.reason };
  return [...fold.objects.values()].map((object) => receiptOf(object.record));
}

/** The granted approvals of a harness nobody used yet, or why they cannot be read. */
function unusedGrantsOf(dir: string): PendingApproval[] | { readonly reason: string } {
  let root: string | undefined;
  try {
    root = containedSessionRoot(dir, readHarnessEnvFiles(dir).vars);
  } catch (err) {
    return { reason: err instanceof Error ? err.message : String(err) };
  }
  if (root === undefined) return [];
  const read = foldReadOnly(root);
  if (read.state === "unreadable") return { reason: read.reason ?? "unreadable" };
  return read.records.filter(
    (record) =>
      record.decision === "grant" &&
      record.consumedAt === undefined &&
      record.supersededBy === undefined &&
      record.resolvedBy === undefined,
  );
}

/** Whether a decider may still decide a record by a harness's approvers, as read. */
function mayStillDecide(
  read: ApproverRead | undefined,
  record: PendingApproval,
  now: number,
): boolean {
  if (read === undefined || read.state === "absent") return true;
  if (read.state !== "present") return true;
  const decider = record.decidedByPrincipal;
  if (decider === undefined || !isId("prn", decider)) return true;
  return memberMayDecide(read.projection, decider, record.requiredClass ?? "operator", now);
}

function readWatermark(hangarRoot: string): number | undefined {
  const read = openForReadSync(hangarRoot, SWEPT_FILE, { maxBytes: 4096 });
  if (!read.ok) return undefined;
  try {
    const value = JSON.parse(read.text) as { v?: unknown; accessRev?: unknown };
    return value.v === 1 && Number.isSafeInteger(value.accessRev)
      ? (value.accessRev as number)
      : undefined;
  } catch {
    return undefined;
  }
}

function writeWatermark(hangarRoot: string, accessRev: number, at: string): boolean {
  const dir = ensureDirContained(hangarRoot, "control", { mode: 0o700 });
  if (!dir.ok) return false;
  const written = writeFileSafe(
    hangarRoot,
    SWEPT_FILE,
    `${JSON.stringify({ v: 1, accessRev, at })}\n`,
    { overwrite: true, mode: 0o600 },
  );
  return written.ok;
}

function targetOf(raw: string): RevocationTarget | undefined {
  const prefix = parseId(raw)?.prefix;
  if (prefix === "grt" || prefix === "inv" || prefix === "crd") return { id: raw };
  if (prefix === "prn") return { member: raw };
  return undefined;
}

/**
 * The sweep, the preview and the catch-up over one Home.
 *
 * First consumer: `wireControl`, as the service's `revocations`.
 */
export function createRevocations(deps: RevocationsDeps): Revocations {
  const iso = (ms: number): string => new Date(ms).toISOString();
  const groupsOf = (hrn: string): readonly string[] =>
    deps.harnesses().find((harness) => harness.id === hrn)?.groups ?? [];
  const ownerOf = (read: AccessSnapshotRead) => () =>
    read.state === "present" ? read.snapshot.owner : undefined;
  const verdictDeps = (
    authorizeActor: ControlDeps["authorizeActor"] | undefined,
    read: () => AccessSnapshotRead,
  ): VerdictDeps => ({
    ...(authorizeActor !== undefined ? { authorizeActor } : {}),
    ...(deps.permissionOf !== undefined ? { permissionOf: deps.permissionOf } : {}),
    ownerOf: () => ownerOf(read())(),
  });

  /** Everything a selection would settle, by harness; `act` carries each item out. */
  const select = async (
    reach: Reach,
    authorizeActor: ControlDeps["authorizeActor"] | undefined,
    read: () => AccessSnapshotRead,
    approversOf: (harness: RevocationHarness) => ApproverRead | undefined,
    act: {
      readonly queued: (harness: RevocationHarness, row: RunRow) => Promise<void>;
      readonly command: (ledger: Ledger, receipt: CommandReceipt) => Promise<void>;
      readonly grant: (harness: RevocationHarness, record: PendingApproval) => Promise<void>;
      readonly running: (harness: RevocationHarness, row: RunRow) => Promise<void>;
      readonly rule: (harness: RevocationHarness, rule: string) => void;
      readonly unknown: (harness: RevocationHarness) => void;
    },
  ): Promise<void> => {
    const now = deps.now();
    const verdicts = verdictDeps(authorizeActor, read);
    const commandsOf = async (ledger: Ledger): Promise<boolean> => {
      const receipts = receiptsOf(ledger);
      if (!Array.isArray(receipts)) return false;
      for (const receipt of receipts) {
        if (receipt.state !== "accepted" || !within(receipt.acceptedAt, now)) continue;
        if (!reaches(reach, receipt.actor)) continue;
        // Being carried out: its effect may already be under way, and it settles itself.
        // A queued job's receipt waits for its start, which needs this same move.
        if (!isJobReceipt(receipt) && deps.executorLive(receipt.executor)) continue;
        if (QUALIFIED_KINDS.has(receipt.kind)) continue;
        if (receiptVerdict(receipt, undefined, verdicts) === "refused") {
          await act.command(ledger, receipt);
        }
      }
      return true;
    };
    for (const harness of deps.harnesses()) {
      if (!covers(reach, harness)) continue;
      const rows = runRowsOf(harness.dir);
      if (!Array.isArray(rows)) {
        act.unknown(harness);
        continue;
      }
      const harnessRef = `home/harness/${harness.id}`;
      for (const row of rows) {
        if (!reaches(reach, row["by"])) continue;
        const state = String(row["state"]);
        if (state === "queued" && authorizeActor !== undefined) {
          const credential =
            typeof row["byCredential"] === "string" ? row["byCredential"] : undefined;
          let holds: boolean | undefined;
          try {
            holds = authorizeActor(row["by"] as string, "h.run.submit", harnessRef, credential);
          } catch {
            holds = undefined;
          }
          if (holds === false) await act.queued(harness, row);
        } else if (
          (state === "running" || state === "preparing") &&
          reach.listed.has(row["by"] as string)
        ) {
          await act.running(harness, row);
        }
      }
      if (!(await commandsOf(commandsLedgerOf(harness.dir)))) {
        act.unknown(harness);
        continue;
      }
      const grants = unusedGrantsOf(harness.dir);
      if (!Array.isArray(grants)) {
        act.unknown(harness);
        continue;
      }
      const approvers = approversOf(harness);
      for (const record of grants) {
        if (!reaches(reach, record.decidedByPrincipal)) continue;
        if (!mayStillDecide(approvers, record, now)) await act.grant(harness, record);
      }
      if (reach.listed.size > 0) {
        const listing = deps.rules.list(harness.dir);
        for (const rule of listing.rules) {
          if (rule.state === "active" && reach.listed.has(rule.createdBy))
            act.rule(harness, rule.id);
        }
      }
    }
    await commandsOf(workspaceCommandsLedger(deps.hangarRoot));
  };

  const sweep = async (selection: SweepSelection, options: SweepOptions): Promise<SweepAnswer> => {
    const all = deps.harnesses();
    const reach = reachOf(selection, all);
    const effects: ReceiptEffect[] = [];
    const read = () => loadAccessSnapshot(deps.hangarRoot);
    await select(reach, deps.authorizeActor, read, (harness) => deps.approvers(harness.dir), {
      queued: async (harness, row) => {
        const answer = cancelQueuedRun(
          harness.dir,
          row,
          {
            by: options.actor,
            ...(options.receipt !== undefined ? { cmd: options.receipt.id } : {}),
            reason: "authority-revoked",
          },
          iso(deps.now()),
        );
        const ref = runRefOf(harness.id, row.id);
        if (answer.kind === "cancelled") {
          removeApiRunInput(harness.dir, row.id);
          if (options.runHomeOf !== undefined) {
            try {
              await (await options.runHomeOf(harness)).stopRunJob?.(harness.dir, row.id);
            } catch {
              // The cancelled row stands; a start refuses it at its turn.
            }
          }
          effects.push({ kind: "run", ref, status: "done", observed: "cancelled" });
        } else if (answer.kind === "already-started") {
          effects.push({ kind: "run", ref, status: "skipped", note: "already-started" });
        } else {
          effects.push({ kind: "run", ref, status: "failed" });
        }
      },
      command: async (ledger, receipt) => {
        if (receipt.id === options.receipt?.id) return;
        const next = settledRow(
          receipt,
          { state: "rejected", outcome: AUTHORITY_REVOKED },
          iso(deps.now()),
        );
        const moved = await deps.commands.move(ledger, "accepted", next);
        if (moved === next) {
          effects.push({ kind: "command", ref: receipt.id, status: "done", observed: "rejected" });
        }
      },
      grant: async (harness, record) => {
        const root = containedSessionRoot(harness.dir, readHarnessEnvFiles(harness.dir).vars);
        if (root === undefined) return;
        try {
          const store = createPendingApprovalStore({
            rootDir: root,
            now: () => new Date(deps.now()),
          });
          const answer = await store.supersede(
            record.id,
            { actor: {}, via: "system", reason: "decider-revoked" },
            { authorize: allowSingleOwner },
          );
          if (answer.outcome === "superseded") {
            effects.push({
              kind: "decision",
              ref: record.id,
              status: "done",
              observed: "asked again",
            });
          }
        } catch (err) {
          deps.warn(
            `control-service: an approval could not be asked again: ${err instanceof Error ? err.message : String(err)}`,
          );
          effects.push({ kind: "decision", ref: record.id, status: "failed" });
        }
      },
      running: async (harness, row) => {
        const ref = runRefOf(harness.id, row.id);
        if (
          options.stopRunning !== true ||
          options.runHomeOf === undefined ||
          harness.target === undefined
        ) {
          effects.push({ kind: "run", ref, status: "skipped", note: "still-running" });
          return;
        }
        try {
          const home = await options.runHomeOf(harness);
          const plan = await runAdapterFor(harness.target).cancelRun({
            harnessDir: harness.dir,
            harness: harness.id,
            target: harness.target,
            runId: row.id,
            home,
          });
          if (!plan.ok || options.receipt === undefined) {
            effects.push({ kind: "run", ref, status: "skipped", note: "still-running" });
            return;
          }
          const answer = await plan.effect(options.receipt);
          effects.push(
            answer.settle.state === "succeeded"
              ? { kind: "run", ref, status: "done", observed: "stopped" }
              : { kind: "run", ref, status: "failed" },
          );
        } catch {
          effects.push({ kind: "run", ref, status: "failed" });
        }
      },
      rule: (harness, rule) => {
        effects.push({
          kind: "rule",
          ref: `${harness.id}/rule/${rule}`,
          status: "skipped",
          note: "review",
        });
      },
      unknown: (harness) => {
        effects.push({ kind: "harness", ref: harness.id, status: "unknown" });
      },
    });
    return { effects };
  };

  const preview = async (
    raw: string,
    actor: string,
  ): Promise<RevocationPreview | { readonly refused: string }> => {
    const target = targetOf(raw);
    if (target === undefined)
      return { refused: "That is not a grant, invite, token or member id." };
    const read = loadAccessSnapshot(deps.hangarRoot);
    if (read.state !== "present") {
      return {
        refused:
          read.state === "absent"
            ? "Nobody else has access to this Home yet."
            : "Home's access records cannot be read.",
      };
    }
    const now = deps.now();
    const planned = planRevocation(
      read.snapshot,
      target,
      { snapshot: read.snapshot, now, at: iso(now), by: actor },
      { ...(deps.domains !== undefined ? { domains: deps.domains } : {}) },
    );
    if ("ok" in planned) return { refused: planned.reason };
    const after: AccessSnapshot = planned.after;
    const afterRead: AccessSnapshotRead = { state: "present", snapshot: after };
    const reach = reachOf({ changes: diffAccess(read.snapshot, after) }, deps.harnesses());
    const counts = { queuedRuns: 0, acceptedCommands: 0, unusedGrants: 0 };
    const runningRuns: { harness: string; run: string }[] = [];
    const standingRules: { harness: string; rule: string }[] = [];
    const unknown: string[] = [];
    const authorizeAfter = homeAuthorizeActor({
      hangarRoot: deps.hangarRoot,
      groupsOf,
      now: deps.now,
      ...(deps.domains !== undefined ? { domains: deps.domains } : {}),
      read: () => afterRead,
    });
    // The acts below only count: nothing is written.
    await select(
      reach,
      authorizeAfter,
      () => afterRead,
      (harness) =>
        approverReadFromRecords({
          root: deps.hangarRoot,
          snapshot: afterRead,
          harness,
          now,
        }) ?? deps.approvers(harness.dir),
      {
        queued: async () => {
          counts.queuedRuns += 1;
        },
        command: async () => {
          counts.acceptedCommands += 1;
        },
        grant: async () => {
          counts.unusedGrants += 1;
        },
        running: async (harness, row) => {
          runningRuns.push({ harness: harness.id, run: row.id });
        },
        rule: (harness, rule) => {
          standingRules.push({ harness: harness.id, rule });
        },
        unknown: (harness) => {
          unknown.push(harness.id);
        },
      },
    );
    const isLive = (snapshot: AccessSnapshot, principal: string): boolean =>
      snapshot.principals.some(
        (p) => p.id === principal && p.state === "active" && p.kind === "member",
      ) &&
      snapshot.grants.some(
        (g) =>
          g.principal === principal &&
          g.state === "active" &&
          (g.expiresAt === undefined || Date.parse(g.expiresAt) > now),
      );
    let deviceRequests = 0;
    try {
      for (const row of openDeviceRequests(deps.hangarRoot, { now: deps.now }).read()) {
        const by = row.decidedBy;
        if (row.state !== "allowed" || by === undefined) continue;
        if (isLive(read.snapshot, by) && !isLive(after, by)) deviceRequests += 1;
      }
    } catch {
      // Pending sign-ins that cannot be read are not counted.
    }
    return { ...counts, deviceRequests, runningRuns, standingRules, unknown };
  };

  const watch = openAccessWatch(deps.hangarRoot, { now: deps.now });
  let pending: AccessChange[] = [];
  let watching = false;
  watch.onChange((changes) => {
    pending.push(...changes);
  });

  const catchUp = async (): Promise<CatchUpAnswer> => {
    const read = loadAccessSnapshot(deps.hangarRoot);
    if (read.state !== "present") return { swept: false };
    const accessRev = read.snapshot.epoch;
    // The first look only learns where the records stand.
    const first = !watching;
    watching = true;
    watch.check();
    const mark = readWatermark(deps.hangarRoot);
    if (mark !== undefined && accessRev <= mark) {
      pending = [];
      return { swept: false };
    }
    const changes = pending;
    pending = [];
    const selection: SweepSelection =
      first || mark === undefined || changes.length === 0 ? { all: true } : { changes };
    const answer = await sweep(selection, { actor: RECONCILE_ACTOR });
    // A harness that could not be read is swept again on the next pass.
    if (!answer.effects.some((effect) => effect.status === "unknown")) {
      if (!writeWatermark(deps.hangarRoot, accessRev, iso(deps.now()))) {
        deps.warn("control-service: the revocation watermark could not be written");
      }
    }
    return { swept: true, accessRev, effects: answer.effects };
  };

  return { sweep, preview, catchUp };
}
