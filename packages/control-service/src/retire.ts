/**
 * Retire's own steps: what ends everything a harness could still do, and what records
 * that it was retired. `crewhaus retire` runs them around the backup and the archive
 * (harness-lifecycle's `runRetirement`):
 *
 *   1. stop the daemon (only with `--stop`, through the head's own stop, which adopts it
 *      first and records `desired: "stopped"`), then disable the harness;
 *   2. cancel every queued run, taking the run's claim first, as the managed follower
 *      does, so a run a follower already claimed is never cancelled under it;
 *   3. expire every pending tool approval and unspent grant with reason `retired`; a
 *      pending `dec_` decision with no expire writer is listed for a person;
 *   4. revoke every active standing rule;
 *   5. run each area's retire revoker;
 *   6. (the archive, which moves the operator record away with the rest of the state)
 *      then disable the harness again in its live directory, so nothing starts it there;
 *   7. append `harness.retired` to Home's lifecycle record (`<hangarRoot>/control/
 *      lifecycle.jsonl`);
 *   8. mark the registry row of the harness's own directory archived.
 *
 * Step 6 is the archive itself and the disable that follows it. Each step answers an outcome for the retirement log and
 * one receipt effect for the `controls.retire` receipt, which lives in Home's ledger: the
 * harness's own ledger moves into the archive with its state.
 */
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CommandReceipt, ReceiptEffect } from "@crewhaus/control-contract";
import {
  type LeaseProbe,
  type Ledger,
  OPERATOR_WORDS,
  type TroubleWords,
  append,
  foldStates,
  proposalState,
  publishClaim,
  readProposals,
  readStandingRules,
  readTail,
  runsLedger,
  troubleOf,
  withLedgerLock,
  writeOperatorRecord,
} from "@crewhaus/control-records";
import { readHarnessEnvFiles } from "@crewhaus/harness-supervisor";
import { containedSessionRoot, expireOpenApprovals } from "@crewhaus/session-store";
import { type AccessRecords, folderNames } from "./areas/access-on-record";
import { type GithubAccessPorts, unfinishedLines } from "./areas/lease-effects";
import type { Reconciler, RetireItem, RetireRevoker, RetireRevokerContext } from "./executor";
import { applyOperatorControl } from "./operator-controls";
import { notStopped, revokeStandingRule } from "./rules";

/** Home's lifecycle record, relative to its root. */
export const LIFECYCLE_FILE = join("control", "lifecycle.jsonl");

/** Home's lifecycle record: one line per harness lifecycle event, under Home's control lock. */
export function lifecycleLedger(hangarRoot: string): Ledger {
  return {
    root: hangarRoot,
    records: { file: LIFECYCLE_FILE },
    lock: join("control", "lock"),
    claims: join("control", "claims"),
  };
}

/** One step's outcome, as harness-lifecycle's retirement log records it. */
export type RetireStepOutcome = {
  readonly step: string;
  readonly ok: boolean;
  readonly detail: string;
  /** Lines for the person who retires it alone, which no log and no receipt keeps. */
  readonly told?: readonly string[];
};

/** The registry reads and writes retire needs: harness-registry's `list` and `archive`. */
export type RetireRegistry = {
  /** Every row, archived and missing included. */
  list(): readonly { readonly id: string; readonly dir: string }[];
  archive(
    dirOrId: string,
    stamp: { readonly at: string; readonly by: string; readonly cmd: string },
  ): unknown;
  /** Every Home root whose records count for the list (`HangarRegistry.homes`). */
  homes?(): readonly string[];
  /** The list's file while it cannot be read whole (`HangarRegistry.unreadable`). */
  unreadable?(): string | undefined;
};

export type RetireStepsOptions = {
  readonly harnessDir: string;
  /** The harness's `hrn_` id, when it has one. */
  readonly harnessId?: string;
  readonly hangarRoot: string;
  /** The `controls.retire` receipt: its stored actor and id go on every record written. */
  readonly receipt: CommandReceipt;
  /** `--stop`: stop the daemon first, through `stopDaemon`. */
  readonly stop: boolean;
  /** The head's stop: adopt, then stop, recording `desired: "stopped"`. */
  readonly stopDaemon?: () => Promise<{ readonly ok: boolean; readonly detail: string }>;
  readonly now: () => number;
  readonly probe?: LeaseProbe;
  /** Every area's revokers, in composition order (`retireRevokers(AREA_RUNTIMES)`). */
  readonly revokers?: readonly RetireRevoker[];
  /** GitHub and Home's secret store, for the tokens Home issued to the harness. */
  readonly github?: GithubAccessPorts;
  /**
   * Where the harness's tool approvals are parked. Omitted, it is the harness's own
   * session root when that lies inside the harness; `null` says it lies outside the
   * harness, and then no approval is expired there.
   */
  readonly sessionRoot?: string | null;
  readonly registry?: RetireRegistry;
  /** What the caller may be told of: this harness, and folders of Home's computer. */
  readonly sees?: AccessRecords["sees"];
  readonly paths?: AccessRecords["paths"];
  /** Home's own log: the raw text of what failed, which no answer holds. */
  readonly onWarn?: (message: string) => void;
  /** Say what failed in its raw text: for a person at Home's own computer alone. */
  readonly raw?: boolean;
  /** The holder a run claim records: this process. */
  readonly holder?: Readonly<Record<string, unknown>>;
};

export type RetireSteps = {
  stopAndDisable(): Promise<RetireStepOutcome>;
  cancelQueuedRuns(): Promise<RetireStepOutcome>;
  expireDecisions(): Promise<RetireStepOutcome>;
  revokeStandingRules(): Promise<RetireStepOutcome>;
  revokeConnections(): Promise<RetireStepOutcome>;
  keepDisabled(): Promise<RetireStepOutcome>;
  recordLifecycle(): Promise<RetireStepOutcome>;
  archiveRegistryRow(): Promise<RetireStepOutcome>;
  /** One receipt effect per step that ran, in the order they ran. */
  effects(): readonly ReceiptEffect[];
};

/** What a step may fail at, and the words for it that any answer may hold. */
const WORDS = {
  daemon: {
    held: "The daemon is in use. Try again.",
    folder: "The daemon's records cannot be written",
    other: "The daemon could not be stopped.",
  },
  runs: {
    held: "The run ledger is in use. Try again.",
    folder: "The run ledger cannot be written",
    other: "The run ledger could not be read or changed.",
  },
  approvals: {
    held: "The approvals are in use. Try again.",
    folder: "The approvals cannot be written",
    other: "The approvals could not be changed.",
  },
  rules: {
    held: "The standing rules are in use. Try again.",
    folder: "The standing rules cannot be written",
    other: "The standing rules could not be read or changed.",
  },
  access: {
    held: "Its record is in use. Try again.",
    folder: "Its record cannot be written",
    other: "It could not be ended.",
  },
  operator: OPERATOR_WORDS,
  lifecycle: {
    held: "Home's lifecycle record is in use. Try again.",
    folder: "Home's lifecycle record cannot be written",
    other: "Home's lifecycle record could not be changed.",
  },
  list: {
    held: "Home's list of harnesses is in use. Try again.",
    folder: "Home's list of harnesses cannot be written",
    other: "Home's list of harnesses could not be changed.",
  },
} as const satisfies Readonly<Record<string, TroubleWords>>;

/** A path's real location, or its resolved spelling when it can't be followed (a gone dir). */
const realOf = (path: string): string => {
  try {
    return realpathSync(resolve(path));
  } catch {
    return resolve(path);
  }
};

/** Whether two paths name the same directory: the same resolved spelling, or the same
 *  real location. */
const sameDir = (a: string, b: string): boolean =>
  resolve(a) === resolve(b) || realOf(a) === realOf(b);

/** The row of this directory, matched by its spelling first, then by where it really is. */
const rowOf = <R extends { readonly dir: string }>(rows: readonly R[], dir: string) =>
  rows.find((r) => resolve(r.dir) === resolve(dir)) ?? rows.find((r) => sameDir(r.dir, dir));

type RevokersOf = Pick<
  RetireStepsOptions,
  "harnessDir" | "harnessId" | "hangarRoot" | "registry" | "sees" | "paths" | "now"
>;

/**
 * What every revoker is shown, planned or run: whose access ends is what Home's list says of
 * this folder, never what its files say.
 */
function revokerContext(options: RevokersOf, actor: string): RetireRevokerContext {
  const { harnessDir, registry } = options;
  const harnessId =
    registry !== undefined ? rowOf(registry.list(), harnessDir)?.id : options.harnessId;
  return {
    harnessDir,
    hangarRoot: options.hangarRoot,
    ...(harnessId !== undefined ? { harnessId } : {}),
    ...(registry !== undefined
      ? {
          list: {
            registeredDirs: () => registry.list(),
            homes: () => registry.homes?.() ?? [],
            listUnreadable: () => registry.unreadable?.(),
            now: options.now,
            ...(options.sees !== undefined ? { sees: options.sees } : {}),
            ...(options.paths !== undefined ? { paths: options.paths } : {}),
          },
        }
      : {}),
    folderNames: folderNames(harnessDir),
    actor,
    now: options.now(),
  };
}

/**
 * What a retire's revokers will end, and what they leave standing, in the words the retire
 * itself says it in. Reads only, and nothing of it is kept.
 *
 * First consumers: the dry runs of `crewhaus retire` and of Home's `controls.retire`.
 */
export async function retireItems(
  options: RevokersOf & { readonly revokers: readonly RetireRevoker[] },
): Promise<{
  readonly items: readonly RetireItem[];
  /** Whether a revoker ends a channel or service connection. */
  readonly connections: boolean;
}> {
  const ctx = revokerContext(options, "");
  const items: RetireItem[] = [];
  let connections = false;
  for (const revoker of options.revokers) {
    const planned = await revoker.plan(ctx);
    if (revoker.connections === true && planned.some((i) => i.status === "planned")) {
      connections = true;
    }
    items.push(...planned);
  }
  return { items, connections };
}

/**
 * The steps retire runs itself, for a harness and one `controls.retire` receipt.
 *
 * First consumer: `crewhaus retire`.
 */
export function retireSteps(options: RetireStepsOptions): RetireSteps {
  const { harnessDir, receipt } = options;
  const iso = (): string => new Date(options.now()).toISOString();
  const effects: ReceiptEffect[] = [];
  const effect = (e: ReceiptEffect): void => {
    effects.push(e);
  };
  /** Why something failed, as this head may say it; its raw text goes to Home's log. */
  const why = (err: unknown, words: TroubleWords, worded?: string): string => {
    const { reason, detail } = troubleOf(err, words);
    if (options.raw === true) return detail;
    options.onWarn?.(`retire: ${worded ?? reason} ${detail}`);
    return worded ?? reason;
  };
  const outcome = (step: string, ok: boolean, detail: string): RetireStepOutcome => ({
    step,
    ok,
    detail,
  });

  return {
    async stopAndDisable() {
      if (options.stop) {
        if (options.stopDaemon === undefined) {
          effect({ kind: "retire.stop", status: "failed" });
          return outcome("stopAndDisable", false, "no way to stop the daemon was given");
        }
        let stopped: { readonly ok: boolean; readonly detail: string };
        try {
          stopped = await options.stopDaemon();
        } catch (err) {
          stopped = { ok: false, detail: why(err, WORDS.daemon) };
        }
        effect({ kind: "retire.stop", status: stopped.ok ? "done" : "failed" });
        if (!stopped.ok) return outcome("stopAndDisable", false, stopped.detail);
      }
      const disabled = await applyOperatorControl(
        {
          receipt,
          harnessDir,
          now: options.now,
          ...(options.probe !== undefined ? { probe: options.probe } : {}),
        },
        { kind: "controls.disable" },
      );
      const rev = disabled.record?.rev;
      effect({
        kind: "retire.disable",
        status: disabled.settle.state === "succeeded" ? "done" : "failed",
        ...(rev !== undefined ? { observed: `rev ${rev}` } : {}),
      });
      return disabled.settle.state === "succeeded"
        ? outcome("stopAndDisable", true, `${options.stop ? "stopped and " : ""}disabled`)
        : outcome(
            "stopAndDisable",
            false,
            options.raw === true || disabled.worded === undefined
              ? disabled.line
              : `Not changed: ${why(disabled.line, WORDS.operator, disabled.worded)}`,
          );
    },

    async cancelQueuedRuns() {
      const ledger = runsLedger(harnessDir);
      const fold = foldStates(ledger);
      if (!fold.ok) {
        if (fold.code === "not-found") {
          effect({ kind: "retire.runs", status: "done", observed: "0 cancelled" });
          return outcome("cancelQueuedRuns", true, "no queued runs");
        }
        effect({ kind: "retire.runs", status: "failed" });
        return outcome(
          "cancelQueuedRuns",
          false,
          `the run ledger can't be read: ${why(fold, WORDS.runs)}`,
        );
      }
      const holder = options.holder ?? { pid: process.pid };
      let cancelled = 0;
      const running: string[] = [];
      const failed: string[] = [];
      for (const object of fold.objects.values()) {
        if (object.state !== "queued") continue;
        // The managed follower's claim: whoever publishes it first owns the run.
        const claimed = publishClaim(ledger, `run/${object.id}`, holder);
        if (!claimed.ok) {
          if (claimed.code === "exists") running.push(object.id);
          else failed.push(`${object.id}: ${why(claimed, WORDS.runs)}`);
          continue;
        }
        const written = append(ledger, {
          id: object.id,
          state: "cancelled",
          at: iso(),
          by: receipt.actor,
          cmd: receipt.id,
          ...(typeof object.record["trigger"] === "string"
            ? { trigger: object.record["trigger"] }
            : {}),
          ...(typeof object.record["tenant"] === "string"
            ? { tenant: object.record["tenant"] }
            : {}),
        });
        if (written.ok) cancelled += 1;
        else failed.push(`${object.id}: ${why(written, WORDS.runs)}`);
      }
      const ok = running.length === 0 && failed.length === 0;
      effect({
        kind: "retire.runs",
        status: ok ? "done" : "failed",
        observed: `${cancelled} cancelled`,
        ...(running.length > 0 ? { note: "already running" } : {}),
      });
      if (ok) return outcome("cancelQueuedRuns", true, `${cancelled} queued run(s) cancelled`);
      return outcome(
        "cancelQueuedRuns",
        false,
        [...(running.length > 0 ? [`already running: ${running.join(", ")}`] : []), ...failed].join(
          "; ",
        ),
      );
    },

    async expireDecisions() {
      const root =
        options.sessionRoot === undefined
          ? containedSessionRoot(harnessDir, readHarnessEnvFiles(harnessDir).vars)
          : (options.sessionRoot ?? undefined);
      let expired: readonly string[] = [];
      if (root === undefined) {
        effect({
          kind: "retire.approvals",
          status: "skipped",
          observed: "sessions folder outside the harness",
        });
      } else {
        try {
          ({ expired } = await expireOpenApprovals(root, {
            reason: "retired",
            now: () => new Date(options.now()),
          }));
        } catch (err) {
          effect({ kind: "retire.approvals", status: "failed" });
          return outcome("expireDecisions", false, why(err, WORDS.approvals));
        }
        effect({ kind: "retire.approvals", status: "done", observed: `${expired.length} expired` });
      }
      const proposals = readProposals(harnessDir);
      const waiting =
        proposals.state === "present"
          ? proposals.rows.filter((row) => proposalState(row, options.now()) === "pending").length
          : 0;
      if (waiting > 0) {
        effect({
          kind: "retire.decisions",
          status: "skipped",
          observed: `${waiting} pending`,
          note: "manual",
        });
      }
      const unreadable =
        proposals.state === "unreadable" ? "; the decision records can't be read" : "";
      const approvals =
        root === undefined
          ? "no approval expired: the sessions folder is outside the harness"
          : `${expired.length} approval(s) expired`;
      return outcome(
        "expireDecisions",
        true,
        `${approvals}${
          waiting > 0 ? `; ${waiting} pending decision(s) to close by hand` : ""
        }${unreadable}`,
      );
    },

    async revokeStandingRules() {
      const read = readStandingRules(harnessDir);
      if (read.state === "unreadable") {
        effect({ kind: "retire.rules", status: "failed" });
        return outcome("revokeStandingRules", false, why(read, WORDS.rules));
      }
      const active = read.state === "present" ? read.rows.filter((r) => r.state === "active") : [];
      let revoked = 0;
      const failed: string[] = [];
      for (const [id, why] of (read.state === "present" ? read.unread : undefined) ?? []) {
        failed.push(`${id}: ${notStopped(why)}`);
      }
      for (const rule of active) {
        try {
          const answer = await revokeStandingRule({
            harnessDir,
            id: rule.id,
            revokedBy: receipt.actor,
            now: options.now(),
          });
          if (answer.outcome === "revoked" || answer.outcome === "ended") revoked += 1;
          else if (answer.outcome === "unavailable") {
            failed.push(`${rule.id}: ${why(answer, WORDS.rules)}`);
          }
        } catch (err) {
          failed.push(`${rule.id}: ${why(err, WORDS.rules)}`);
        }
      }
      effect({
        kind: "retire.rules",
        status: failed.length === 0 ? "done" : "failed",
        observed: `${revoked} revoked`,
      });
      return failed.length === 0
        ? outcome("revokeStandingRules", true, `${revoked} standing rule(s) revoked`)
        : outcome("revokeStandingRules", false, failed.join("; "));
    },

    async revokeConnections() {
      const revokers = options.revokers ?? [];
      // What a revoker left alone and says so, for anyone; and what it says only to the person
      // who retires it, which is in no effect and no log.
      const left: string[] = [];
      const told: string[] = [];
      const answer = (ok: boolean, text: string): RetireStepOutcome => ({
        ...outcome(
          "revokeConnections",
          ok,
          left.length > 0
            ? [text, ...left].map((line) => line.replace(/\.$/, "")).join(". ")
            : text,
        ),
        ...(told.length > 0 ? { told } : {}),
      });
      const noConnections = (): RetireStepOutcome => {
        effect({ kind: "retire.connections", status: "skipped", note: "none registered" });
        return answer(
          true,
          "none are registered here; revoke this harness's channel and service credentials where they were issued",
        );
      };
      if (revokers.length === 0) return noConnections();
      const ctx: RetireRevokerContext = {
        ...revokerContext(options, receipt.actor),
        cmd: receipt.id,
        ...(options.github !== undefined ? { github: options.github } : {}),
        tell: (line) => {
          told.push(line);
        },
      };
      const failed: string[] = [];
      // Revokers that ended something, and whether one of them ended a connection.
      let acted = 0;
      let connections = false;
      for (const revoker of revokers) {
        try {
          const done = await revoker.revoke(ctx);
          for (const e of done) {
            effect(e);
            if (e.status === "skipped" && e.note !== undefined) left.push(e.note);
          }
          if (done.some((e) => e.status !== "skipped")) {
            acted += 1;
            if (revoker.connections === true) connections = true;
          }
          if (done.some((e) => e.status === "failed")) {
            failed.push([revoker.name, ...unfinishedLines(done)].join(": "));
          }
        } catch (err) {
          effect({ kind: `retire.${revoker.name}`, status: "failed" });
          failed.push(`${revoker.name}: ${why(err, WORDS.access)}`);
        }
      }
      if (failed.length > 0) {
        return answer(false, `failed: ${failed.join("; ")}`);
      }
      // Nothing to end here: the same answer as a Home with no revoker at all.
      if (acted === 0) return noConnections();
      if (!connections) {
        effect({ kind: "retire.connections", status: "skipped", note: "none registered" });
        return answer(
          true,
          `${acted} revoker(s) ran; no connections are registered here: revoke this harness's channel and service credentials where they were issued`,
        );
      }
      return answer(true, `${acted} revoker(s) ran`);
    },

    async keepDisabled() {
      // The archive moved the operator record with the rest of `.crewhaus`; the spec and
      // the bundle stay where they were, so the harness is disabled there again, under
      // the retire's own receipt.
      let written: { readonly ok: boolean; readonly rev?: number; readonly reason?: string };
      try {
        const answer = await writeOperatorRecord(harnessDir, {
          deployment: { disabled: true, since: iso(), by: receipt.actor, cmd: receipt.id },
          desired: "stopped",
        });
        written = answer.ok
          ? { ok: true, rev: answer.record.rev }
          : {
              ok: false,
              reason: why(answer, WORDS.operator, "worded" in answer ? answer.worded : undefined),
            };
      } catch (err) {
        written = { ok: false, reason: why(err, WORDS.operator) };
      }
      effect({
        kind: "retire.keep-disabled",
        status: written.ok ? "done" : "failed",
        ...(written.rev !== undefined ? { observed: `rev ${written.rev}` } : {}),
      });
      return written.ok
        ? outcome("keepDisabled", true, "disabled where it lives, so nothing starts it")
        : outcome(
            "keepDisabled",
            false,
            `${written.reason ?? "not written"}; run \`crewhaus daemon disable\` in its directory`,
          );
    },

    async recordLifecycle() {
      const line = {
        type: "harness.retired",
        harness: options.harnessId ?? null,
        at: iso(),
        by: receipt.actor,
        cmd: receipt.id,
      };
      let written: { readonly ok: boolean; readonly reason?: string };
      try {
        const answer = await withLedgerLock(lifecycleLedger(options.hangarRoot), (locked) =>
          locked(line),
        );
        written = answer.ok ? { ok: true } : { ok: false, reason: why(answer, WORDS.lifecycle) };
      } catch (err) {
        written = { ok: false, reason: why(err, WORDS.lifecycle) };
      }
      effect({ kind: "retire.lifecycle", status: written.ok ? "done" : "failed" });
      return written.ok
        ? outcome("recordLifecycle", true, "harness.retired recorded in Home's lifecycle record")
        : outcome("recordLifecycle", false, written.reason ?? "not written");
    },

    async archiveRegistryRow() {
      const stamp = { at: iso(), by: receipt.actor, cmd: receipt.id };
      let row: unknown;
      try {
        const registry = options.registry;
        // Only the row of this directory. A row carrying another id than the harness's own
        // is not this one.
        const own = rowOf(registry?.list() ?? [], harnessDir);
        const mine =
          own !== undefined && (options.harnessId === undefined || own.id === options.harnessId);
        row = mine ? registry?.archive(own.dir, stamp) : undefined;
      } catch (err) {
        effect({ kind: "retire.registry", status: "failed" });
        return outcome("archiveRegistryRow", false, why(err, WORDS.list));
      }
      if (row === undefined) {
        effect({ kind: "retire.registry", status: "skipped", note: "not registered" });
        return outcome("archiveRegistryRow", true, "not registered in Home");
      }
      effect({ kind: "retire.registry", status: "done" });
      return outcome("archiveRegistryRow", true, "registry row archived");
    },

    effects: () => [...effects],
  };
}

/**
 * Did a retire happen? A `harness.retired` line naming the receipt in Home's lifecycle
 * record: `done`. Otherwise `unknown`: a retire that stopped part way is a person's to
 * judge, never one to run again.
 */
export const reconcileRetire: Reconciler = (receipt, ctx) => {
  if (ctx.hangarRoot === undefined) return "unknown";
  const read = readTail(ctx.hangarRoot, LIFECYCLE_FILE, {
    maxLines: 100_000,
    maxBytes: 32 * 1024 * 1024,
  });
  if (read.state !== "read") return "unknown";
  return read.records.some(
    (line) => line["type"] === "harness.retired" && line["cmd"] === receipt.id,
  )
    ? "done"
    : "unknown";
};
