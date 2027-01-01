/**
 * Revoking access settles what it left: the sweep, its preview, and the catch-up.
 *
 * When access is taken away, every harness the change covers is read and what the access was
 * carrying is settled:
 *
 * | What | Settled as |
 * |---|---|
 * | a queued run whose creator no longer holds `h.run.submit` there (through the token and the sign-in session it names, when it names them) | cancelled through the run's own claim, `reason: "authority-revoked"`; a run already claimed is reported `already-started`, or, when asked to, stopped |
 * | an accepted command nobody is carrying out, whose re-check now refuses it | `accepted → rejected`, `forbidden`, "the access it was submitted with was removed" |
 * | an approval the principal granted and nobody used, which they may no longer decide | superseded `decider-revoked`, and asked again |
 * | a merge or a rollout the principal granted and nothing carried out yet, which they may no longer decide | superseded `decider-revoked`, and asked again at the same revision |
 * | a run the principal asked for or last resumed that is running, and that they may no longer run there (the same check, over the token and session they did it through) | listed `still-running`, or, when asked to, stopped; one that was to be stopped and was not is `not-stopped`, saying why |
 * | a standing rule the principal made | listed for review, never removed |
 *
 * A running run is judged by the row it entered with, which alone names who asked for it, and
 * by the newest resume that went ahead, whose receipt names who resumed it: a run started and
 * resumed only through tokens and devices that still stand goes on, and is not listed. One
 * whose check cannot be decided is taken for revoked when it names a token or a session.
 *
 * Every queued run is read, however old. An accepted command is read when it was accepted
 * within the last seven days and no live executor is carrying it out. A queued job's is read
 * while the process that queued it lives, too: the job starts only once its own move of that
 * receipt, `accepted → running`, is written, so of that move and the sweep's exactly one
 * lands, and a job whose receipt the sweep settled never runs. A command being carried out
 * keeps its own settlement, and a kind whose operation authorizes through a qualifier (a
 * person acting on their own token, say) is never judged against its base permission alone.
 *
 * Each item is one effect on the revoking command's receipt, ids only. A harness whose
 * records cannot be read, or with a queued run whose check cannot be decided, is one
 * `unknown` effect, and an approval that could not be asked again a `failed` one: the catch-up
 * comes back to both. Claims and compare-and-set moves make a repeat change nothing.
 *
 * The preview selects the same way against the records the revocation would leave, and
 * writes nothing. The catch-up keeps `<hangarRoot>/control/swept.json` at the access
 * revision it last finished at, and sweeps again whenever the revision is past it, a device's
 * included: changes another process made (the CLI with Home stopped), and a sweep that could
 * not settle everything or that Home stopped before. A pass that left a harness, a
 * run, a command or an approval unsettled does not move that revision, and the next pass sweeps
 * everything, whatever changed since. A list of harnesses that cannot be read is not an
 * empty one: the pass throws, and holds its place the same way.
 *
 * The catch-up's full pass leaves the queued runs, the commands and the granted merges and
 * rollouts of somebody this Home's records never held: another Home over the same harness let them in, and settles its own.
 *
 * A harness whose folder is not there is named as one that could not be looked at, and holds
 * nothing back: it may be gone for good. What waits there is asked about again once it is
 * back, by the pass Home makes over every queued run once a minute (`expireQueuedRuns`, with
 * {@link Revocations.mayStart}), whether or not any access changed.
 */
import { existsSync } from "node:fs";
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
  type DecisionClass,
  OPERATIONS,
  type Qualifier,
  type ReceiptEffect,
  isId,
  memberMayDecide,
  parseId,
  parseRef,
} from "@crewhaus/control-contract";
import {
  type ActionDecisionRow,
  type ApproverRead,
  type Ledger,
  actionDecisionState,
  foldStanding,
  foldStates,
  readActionDecisions,
  runsLedger,
} from "@crewhaus/control-records";
import { readHarnessEnvFiles, removeApiRunInput } from "@crewhaus/harness-supervisor";
import {
  type PendingApproval,
  allowSingleOwner,
  closedSessionRoot,
  containedSessionRoot,
  createPendingApprovalStore,
  foldReadOnly,
} from "@crewhaus/session-store";
import { ensureDirContained, openForReadSync, writeFileSafe } from "@crewhaus/tool-safety/fs";
import { decisionClassOf } from "./agreement";
import { type CommandsInternals, receiptOf, settledRow } from "./commands";
import { reask } from "./delegations";
import { commandsLedgerOf, workspaceCommandsLedger } from "./ledgers";
import { homeAuthorizeActor } from "./queued-authority";
import { isJobReceipt } from "./recover";
import { AUTHORITY_REVOKED } from "./refusal";
import type { Rules } from "./rules";
import {
  type RunCreator,
  type RunHome,
  type RunRow,
  START_PERMISSION,
  cancelQueuedRun,
  creatorOf,
  runAdapterFor,
  runCreatorsOf,
  runEnded,
  runRefOf,
  runResumersOf,
} from "./runs";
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
  /** Its folder is not there now, so nothing in it can be looked at. */
  readonly away?: true;
};

/** A row of the list of harnesses, as far as a sweep reads it. */
export type RegisteredRow = {
  readonly id: string;
  readonly dir: string;
  readonly groups: readonly string[];
  readonly target: string;
  readonly missingSince: string | null;
  readonly kind?: string;
  readonly archived?: unknown;
};

/**
 * What a sweep visits, from the rows of the list of harnesses: every one whose folder is
 * there, and, marked `away`, every one whose folder is not, unless it is retired or on
 * another machine.
 *
 * First consumers: Home's and the command line's `registeredHarnesses`.
 */
export function harnessesToSweep(rows: readonly RegisteredRow[]): RevocationHarness[] {
  return rows.flatMap((row) => {
    const there = row.missingSince === null && existsSync(row.dir);
    if (!there && (row.archived !== undefined || row.kind === "remote")) return [];
    const { id, dir, groups, target } = row;
    return [{ id, dir, groups, target, ...(there ? {} : { away: true as const }) }];
  });
}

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
  /**
   * Whether `asker` may still start a run on this harness (an `hrn_…`), through exactly the
   * token and the sign-in session they came through. `undefined` when that cannot be decided,
   * also while it rests on a group and the list of harnesses cannot be read, and for whoever
   * this Home's access records do not know.
   */
  mayStart(harness: string, asker: RunCreator): boolean | undefined;
};

export type RevocationsDeps = {
  readonly hangarRoot: string;
  readonly now: () => number;
  readonly warn: (message: string) => void;
  /** Throws when the list of harnesses cannot be read. */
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

/** The run that was to be stopped had no command receipt to be stopped under. */
export const NOT_STOPPED_NO_RECEIPT = "no-receipt";
/** This head reaches nothing that holds the run. */
export const NOT_STOPPED_OFFLINE = "executor-offline";
/** What holds the run was asked to stop it, and did not. */
export const NOT_STOPPED_FAILED = "failed";

/** Why a run that was to be stopped was not. */
export type NotStoppedReason =
  | typeof NOT_STOPPED_NO_RECEIPT
  | typeof NOT_STOPPED_OFFLINE
  | typeof NOT_STOPPED_FAILED;

/** A run a revocation was asked to stop and did not. */
export type NotStoppedRun = {
  readonly harness: string;
  readonly run: string;
  readonly why: NotStoppedReason;
};

/** The note of a run that was to be stopped and was not. */
const NOT_STOPPED = "not-stopped";

/**
 * The runs a sweep was asked to stop and did not, from its effects, in their order. Pure.
 *
 * First consumer: `crewhaus access revoke --stop-running`.
 */
export function runsNotStopped(effects: readonly ReceiptEffect[]): NotStoppedRun[] {
  const out: NotStoppedRun[] = [];
  for (const effect of effects) {
    if (effect.kind !== "run" || effect.note !== NOT_STOPPED || effect.ref === undefined) continue;
    const ref = parseRef(effect.ref);
    if ("error" in ref || ref.kind !== "run") continue;
    const why =
      effect.observed === NOT_STOPPED_NO_RECEIPT || effect.observed === NOT_STOPPED_OFFLINE
        ? effect.observed
        : NOT_STOPPED_FAILED;
    out.push({ harness: ref.scope, run: ref.id, why });
  }
  return out;
}

/** The note of a harness where a run may be going that the sweep could not read or judge. */
const RUNS_UNREAD = "running-runs";

/**
 * The harnesses where a sweep could not tell which running runs to stop or list, from its
 * effects. Home's catch-up settles what waits there, and stops no running run. Pure.
 *
 * First consumer: `crewhaus access revoke --stop-running`.
 */
export function runsNotChecked(effects: readonly ReceiptEffect[]): string[] {
  return effects.flatMap((effect) =>
    effect.kind === "harness" && effect.note === RUNS_UNREAD && effect.ref !== undefined
      ? [effect.ref]
      : [],
  );
}

/** The note of a harness whose folder was not there to look at. */
const FOLDER_AWAY = "folder-away";

const isAway = (effect: ReceiptEffect): boolean =>
  effect.kind === "harness" && effect.note === FOLDER_AWAY;

/**
 * The harnesses a sweep could not look at because their folder is not there, from its
 * effects. Pure.
 *
 * First consumer: `crewhaus access revoke`.
 */
export function harnessesAway(effects: readonly ReceiptEffect[]): string[] {
  return effects.flatMap((effect) =>
    isAway(effect) && effect.ref !== undefined ? [effect.ref] : [],
  );
}

/**
 * What a revocation's receipt says when its sweep threw: the access is gone, and nothing is
 * known of what it left, on any harness. Home's catch-up settles what waits; it stops no
 * running run.
 *
 * First consumers: Home's revocations and `crewhaus access revoke`.
 */
export const SWEEP_NOT_MADE: readonly ReceiptEffect[] = Object.freeze([
  Object.freeze({ kind: "harness", status: "unknown" as const, note: RUNS_UNREAD }),
]);

/** Whether these effects are of a revocation whose sweep was made. Pure. */
export function sweepWasMade(effects: readonly ReceiptEffect[]): boolean {
  return !effects.some((effect) => effect.kind === "harness" && effect.ref === undefined);
}

/** Every effect a revocation's receipt carries, counted the way every surface words them. Pure. */
export function settledCounts(effects: readonly ReceiptEffect[]): RevocationSettledCounts {
  const count = (test: (effect: ReceiptEffect) => boolean): number => effects.filter(test).length;
  return {
    queuedRuns: count((e) => e.kind === "run" && e.status === "done" && e.observed === "cancelled"),
    acceptedCommands: count((e) => e.kind === "command" && e.status === "done"),
    unusedGrants: count((e) => e.kind === "decision" && e.status === "done"),
    runningRuns: count(
      (e) => e.kind === "run" && (e.note === "still-running" || e.note === NOT_STOPPED),
    ),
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
  const fold = foldStanding(ledger);
  if (!fold.ok) return fold.code === "not-found" ? [] : { reason: fold.reason };
  return [...fold.objects.values()].map((object) => receiptOf(object.record));
}

/** The granted approvals of a harness nobody used yet, or why they cannot be read. */
function unusedGrantsOf(dir: string): PendingApproval[] | { readonly reason: string } {
  let root: string | undefined;
  try {
    const { vars } = readHarnessEnvFiles(dir);
    const closed = closedSessionRoot(dir, vars);
    if (closed !== undefined) return { reason: closed };
    root = containedSessionRoot(dir, vars);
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

/** Whether a decider may still decide at a class, by a harness's approvers as read. */
function mayStillDecide(
  read: ApproverRead | undefined,
  decider: string | undefined,
  needed: DecisionClass,
  now: number,
): boolean {
  if (read === undefined || read.state === "absent") return true;
  if (read.state !== "present") return true;
  if (decider === undefined || !isId("prn", decider)) return true;
  return memberMayDecide(read.projection, decider, needed, now);
}

/** Whether a merge or a rollout is granted, within its time, and not carried out. */
const isUnusedGrant = (row: ActionDecisionRow, now: number): boolean =>
  row.consumedAt === undefined && actionDecisionState(row, now) === "granted";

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
  /** Why an approval could not be asked again, as it was last said. */
  const saidOpen = new Map<string, string>();
  const ownerOf = (read: AccessSnapshotRead) => () =>
    read.state === "present" ? read.snapshot.owner : undefined;
  const verdictDeps = (
    authorizeActor: ControlDeps["authorizeActor"] | undefined,
    read: () => AccessSnapshotRead,
  ): VerdictDeps => ({
    // Nothing here starts anything: what rests on a group nobody can name now is left as it is.
    unknownGroups: "undecided",
    ...(authorizeActor !== undefined ? { authorizeActor } : {}),
    ...(deps.permissionOf !== undefined ? { permissionOf: deps.permissionOf } : {}),
    ownerOf: () => ownerOf(read())(),
  });

  /**
   * Whether these records never held this principal: somebody another Home over the same
   * harness let in, whose work that Home settles by its own records.
   */
  const isElsewhere = (read: AccessSnapshotRead, id: string): boolean =>
    read.state === "present" && !read.snapshot.principals.some((principal) => principal.id === id);

  /** Everything a selection would settle, by harness; `act` carries each item out. */
  const select = async (
    all: readonly RevocationHarness[],
    reach: Reach,
    authorizeActor: ControlDeps["authorizeActor"] | undefined,
    read: () => AccessSnapshotRead,
    approversOf: (harness: RevocationHarness) => ApproverRead | undefined,
    act: {
      readonly queued: (harness: RevocationHarness, row: RunRow) => Promise<void>;
      readonly command: (ledger: Ledger, receipt: CommandReceipt) => Promise<void>;
      readonly grant: (harness: RevocationHarness, record: PendingApproval) => Promise<void>;
      readonly decision: (harness: RevocationHarness, row: ActionDecisionRow) => Promise<void>;
      readonly running: (harness: RevocationHarness, runId: string) => Promise<void>;
      readonly rule: (harness: RevocationHarness, rule: string) => void;
      /** `runs`: which of its running runs the change reaches could not be told. */
      readonly unknown: (harness: RevocationHarness, runs: boolean) => void;
      /** Its folder is not there, so nothing in it was looked at. */
      readonly away: (harness: RevocationHarness) => void;
    },
  ): Promise<void> => {
    const now = deps.now();
    const verdicts = verdictDeps(authorizeActor, read);
    const records = read();
    /** Whose work on a harness this selection leaves to another Home; a change names its own. */
    const leaves = (actor: string): boolean =>
      reach.principals === undefined && isElsewhere(records, actor);
    const commandsOf = async (ledger: Ledger, shared: boolean): Promise<boolean> => {
      const receipts = receiptsOf(ledger);
      if (!Array.isArray(receipts)) return false;
      for (const receipt of receipts) {
        if (receipt.state !== "accepted" || !within(receipt.acceptedAt, now)) continue;
        if (!reaches(reach, receipt.actor) || (shared && leaves(receipt.actor))) continue;
        // Being carried out: its effect may already be under way, and it settles itself.
        // A queued job starts only once it has moved this receipt to `running`: exactly one
        // of that move and this one lands.
        if (!isJobReceipt(receipt) && deps.executorLive(receipt.executor)) continue;
        if (QUALIFIED_KINDS.has(receipt.kind)) continue;
        if (receiptVerdict(receipt, undefined, verdicts) === "refused") {
          await act.command(ledger, receipt);
        }
      }
      return true;
    };
    /** Whether whoever asked for a run may still run it; `undefined` when that cannot be decided. */
    const mayRun = (harness: RevocationHarness, creator: RunCreator): boolean | undefined => {
      if (creator.unreadable === true) return undefined;
      try {
        return authorizeActor?.(
          creator.by,
          START_PERMISSION,
          `home/harness/${harness.id}`,
          creator.byCredential,
          creator.bySession,
          { unknownGroups: "undecided" },
        );
      } catch {
        return undefined;
      }
    };
    const namesAccess = (creator: RunCreator): boolean =>
      creator.byCredential !== undefined ||
      creator.bySession !== undefined ||
      creator.unreadable === true;
    /** Settle or list what the change reaches on one harness; what could not be told there. */
    const visit = async (
      harness: RevocationHarness,
    ): Promise<{ readonly unknown: boolean; readonly runs: boolean }> => {
      let left = false;
      let runs = false;
      const answer = () => ({ unknown: left || runs, runs });
      const ledger = commandsLedgerOf(harness.dir);
      const rows = runRowsOf(harness.dir);
      if (!Array.isArray(rows)) return { unknown: true, runs: reach.listed.size > 0 };
      for (const row of rows) {
        if (row["state"] !== "queued" || authorizeActor === undefined) continue;
        const creator = creatorOf(row);
        if (creator === undefined || !reaches(reach, creator.by) || leaves(creator.by)) continue;
        const may = mayRun(harness, creator);
        if (may === false) await act.queued(harness, row);
        else if (may === undefined && namesAccess(creator)) left = true;
      }
      const going =
        reach.listed.size === 0
          ? []
          : rows.filter((row) => row["state"] === "running" || row["state"] === "preparing");
      if (going.length > 0) {
        const ids = new Set(going.map((row) => row.id));
        const read = runCreatorsOf(harness.dir, ids);
        // Who resumed a run is on the receipts alone, read after the rows: a resume's receipt
        // is there before its run goes on.
        const receipts = receiptsOf(ledger);
        if (!read.whole || !Array.isArray(receipts)) runs = true;
        const resumers = runResumersOf(harness.id, ids, Array.isArray(receipts) ? receipts : []);
        for (const { id } of going) {
          const starters = [read.creators.get(id), resumers.get(id)].filter(
            (who): who is RunCreator => who !== undefined && reach.listed.has(who.by),
          );
          const answers = starters.map((who) => ({ may: mayRun(harness, who), who }));
          // With no check to ask, nothing shows that the run may go on.
          const ends = answers.some(
            ({ may, who }) =>
              may === false ||
              (may === undefined && (authorizeActor === undefined || namesAccess(who))),
          );
          if (ends) await act.running(harness, id);
          else if (answers.some(({ may }) => may === undefined)) runs = true;
        }
      }
      if (!(await commandsOf(ledger, true))) {
        left = true;
        return answer();
      }
      const grants = unusedGrantsOf(harness.dir);
      if (!Array.isArray(grants)) {
        left = true;
        return answer();
      }
      const approvers = approversOf(harness);
      for (const record of grants) {
        if (!reaches(reach, record.decidedByPrincipal)) continue;
        const needed = record.requiredClass ?? "operator";
        if (!mayStillDecide(approvers, record.decidedByPrincipal, needed, now)) {
          await act.grant(harness, record);
        }
      }
      const decisions = readActionDecisions(harness.dir);
      if (decisions.state === "unreadable") left = true;
      for (const row of decisions.state === "present" ? decisions.rows : []) {
        const decider = row.decidedByPrincipal;
        if (decider === undefined || !reaches(reach, decider) || leaves(decider)) continue;
        if (!isUnusedGrant(row, now)) continue;
        if (!mayStillDecide(approvers, decider, decisionClassOf(harness.dir, row), now)) {
          await act.decision(harness, row);
        }
      }
      if (reach.listed.size > 0) {
        const listing = deps.rules.list(harness.dir);
        for (const rule of listing.rules) {
          if (rule.state === "active" && reach.listed.has(rule.createdBy))
            act.rule(harness, rule.id);
        }
      }
      return answer();
    };
    for (const harness of all) {
      if (!covers(reach, harness)) continue;
      if (harness.away === true) {
        act.away(harness);
        continue;
      }
      const could = await visit(harness);
      // Said once per harness, whatever could not be read or decided there.
      if (could.unknown) act.unknown(harness, could.runs);
    }
    await commandsOf(workspaceCommandsLedger(deps.hangarRoot), false);
  };

  const sweep = async (selection: SweepSelection, options: SweepOptions): Promise<SweepAnswer> => {
    const all = deps.harnesses();
    const reach = reachOf(selection, all);
    const effects: ReceiptEffect[] = [];
    const read = () => loadAccessSnapshot(deps.hangarRoot);
    /** Stop a run that is going, or say why it was not stopped. */
    const stop = async (harness: RevocationHarness, runId: string): Promise<void> => {
      const ref = runRefOf(harness.id, runId);
      const left = (why: NotStoppedReason): void => {
        effects.push(
          runEnded(harness.dir, runId)
            ? { kind: "run", ref, status: "skipped", note: "ended" }
            : { kind: "run", ref, status: "failed", note: NOT_STOPPED, observed: why },
        );
      };
      if (options.receipt === undefined) return left(NOT_STOPPED_NO_RECEIPT);
      if (options.runHomeOf === undefined || harness.target === undefined) {
        return left(NOT_STOPPED_OFFLINE);
      }
      let stopped = false;
      try {
        const plan = await runAdapterFor(harness.target).cancelRun({
          harnessDir: harness.dir,
          harness: harness.id,
          target: harness.target,
          runId,
          home: await options.runHomeOf(harness),
        });
        if (!plan.ok) return left(NOT_STOPPED_OFFLINE);
        // Stopping starts nothing, so nobody is asked again.
        const answer = await plan.effect(options.receipt, () => true);
        stopped = answer.settle.state === "succeeded";
      } catch {
        // Said below.
      }
      if (!stopped) return left(NOT_STOPPED_FAILED);
      effects.push({ kind: "run", ref, status: "done", observed: "stopped" });
    };
    await select(all, reach, deps.authorizeActor, read, (harness) => deps.approvers(harness.dir), {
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
        } else if (answer.kind === "already-started" && options.stopRunning === true) {
          await stop(harness, row.id);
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
        // One another writer settled first is that writer's.
        if (moved === next) {
          effects.push({ kind: "command", ref: receipt.id, status: "done", observed: "rejected" });
        } else if (moved === undefined) {
          effects.push({ kind: "command", ref: receipt.id, status: "failed" });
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
          const why = err instanceof Error ? err.message : String(err);
          // The catch-up comes back every few seconds: said again only for another reason.
          if (saidOpen.get(record.id) !== why) {
            saidOpen.set(record.id, why);
            deps.warn(`control-service: an approval could not be asked again: ${why}`);
          }
          effects.push({ kind: "decision", ref: record.id, status: "failed" });
        }
      },
      decision: async (harness, row) => {
        const { id: ref } = row;
        const now = deps.now();
        const asked = await reask(harness.dir, row, "decider-revoked", row.subject.revision, now);
        if (asked !== undefined) {
          effects.push({ kind: "decision", ref, status: "done", observed: "asked again" });
          return;
        }
        // Another writer moved it, or nothing could be written: one that still stands is come
        // back to.
        const after = readActionDecisions(harness.dir);
        const rows = after.state === "present" ? after.rows : [];
        if (after.state === "unreadable" || rows.some((r) => r.id === ref && isUnusedGrant(r, now)))
          effects.push({ kind: "decision", ref, status: "failed" });
      },
      running: async (harness, runId) => {
        if (options.stopRunning === true) return stop(harness, runId);
        const ref = runRefOf(harness.id, runId);
        effects.push({ kind: "run", ref, status: "skipped", note: "still-running" });
      },
      rule: (harness, rule) => {
        effects.push({
          kind: "rule",
          ref: `${harness.id}/rule/${rule}`,
          status: "skipped",
          note: "review",
        });
      },
      unknown: (harness, runs) => {
        effects.push({
          kind: "harness",
          ref: harness.id,
          status: "unknown",
          ...(runs ? { note: RUNS_UNREAD } : {}),
        });
      },
      away: (harness) => {
        effects.push({ kind: "harness", ref: harness.id, status: "unknown", note: FOLDER_AWAY });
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
    let all: readonly RevocationHarness[];
    try {
      all = deps.harnesses();
    } catch {
      return {
        refused: "Home's list of harnesses cannot be read, so what this would settle is not known.",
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
    const reach = reachOf({ changes: diffAccess(read.snapshot, after) }, all);
    const counts = { queuedRuns: 0, acceptedCommands: 0, unusedGrants: 0 };
    const runningRuns: { harness: string; run: string }[] = [];
    const standingRules: { harness: string; rule: string }[] = [];
    const unknown: string[] = [];
    const authorizeAfter = homeAuthorizeActor({
      hangarRoot: deps.hangarRoot,
      groupsOf: (hrn) => all.find((harness) => harness.id === hrn)?.groups ?? [],
      now: deps.now,
      ...(deps.domains !== undefined ? { domains: deps.domains } : {}),
      read: () => afterRead,
    });
    // The acts below only count: nothing is written.
    await select(
      all,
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
        decision: async () => {
          counts.unusedGrants += 1;
        },
        running: async (harness, runId) => {
          runningRuns.push({ harness: harness.id, run: runId });
        },
        rule: (harness, rule) => {
          standingRules.push({ harness: harness.id, rule });
        },
        unknown: (harness) => {
          unknown.push(harness.id);
        },
        away: (harness) => {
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
  /** The last pass left something unsettled: the next sweeps everything, whatever changed since. */
  let unfinished = false;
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
    // A change delivered with the revision still at the mark is one whose revision was not
    // moved, or not yet: it is swept now, never dropped.
    if (mark !== undefined && accessRev <= mark && pending.length === 0 && !unfinished) {
      return { swept: false };
    }
    const changes = pending;
    pending = [];
    const selection: SweepSelection =
      first || unfinished || mark === undefined || changes.length === 0
        ? { all: true }
        : { changes };
    // Until this pass has written its watermark, whatever stops it.
    unfinished = true;
    const answer = await sweep(selection, { actor: RECONCILE_ACTOR });
    // A harness that could not be read, a run or a command that could not be settled, and an
    // approval that could not be asked again are swept again on the next pass. One whose
    // folder is not there may be gone for good.
    const left = answer.effects.some(
      (effect) =>
        (effect.status === "unknown" && !isAway(effect)) ||
        (effect.status === "failed" &&
          (effect.kind === "run" || effect.kind === "command" || effect.kind === "decision")),
    );
    if (!left) {
      unfinished = !writeWatermark(deps.hangarRoot, accessRev, iso(deps.now()));
      if (unfinished) {
        deps.warn("control-service: the revocation watermark could not be written");
      }
    }
    return { swept: true, accessRev, effects: answer.effects };
  };

  const mayStart = (harness: string, asker: RunCreator): boolean | undefined => {
    if (deps.authorizeActor === undefined || asker.unreadable === true) return undefined;
    const read = loadAccessSnapshot(deps.hangarRoot);
    if (read.state !== "present" || isElsewhere(read, asker.by)) return undefined;
    const verdict = receiptVerdict(
      {
        actor: asker.by,
        kind: "runs.create",
        target: `home/harness/${harness}`,
        ...(asker.byCredential !== undefined ? { credentialRef: asker.byCredential } : {}),
        ...(asker.bySession !== undefined ? { sessionRef: asker.bySession } : {}),
      } as CommandReceipt,
      START_PERMISSION,
      verdictDeps(deps.authorizeActor, () => read),
    );
    return verdict === "undecided" ? undefined : verdict === "allowed";
  };

  return { sweep, preview, catchUp, mayStart };
}
