/**
 * `commands.recover(scope)`: what to do with commands whose process died. It looks only at
 * `accepted` and `running` receipts whose executor is provably dead (a receipt already
 * `unknown` is the reconcile sweep's), and for each the first matching rule acts:
 *
 * | Found | Action |
 * |---|---|
 * | a job's receipt | the job queue moves it; Home alone settles one no job row names |
 * | one a member confirmed for Home's assistant to carry out | `unknown`: interrupted, needs a decision; never run again |
 * | a control a later control of the same family on the same harness overtook | `unknown`: superseded, never run |
 * | a disable or enable in a harness's ledger after which another command recorded a disable in the operator record | `unknown`: superseded, never run |
 * | a daemon start accepted before the machine booted | `unknown`: not started, the machine restarted; the installed service (`resident`) takes the accepted rows below instead |
 * | `accepted`, safe to repeat | run again |
 * | `accepted`, not safe to repeat | reconcile: done → `succeeded`, not done → run again |
 * | `running`, safe to repeat | the first recoverer to claim it runs it again, or settles it `failed` (forbidden) when its submitter may no longer do it |
 * | `running`, not safe to repeat | reconcile: done → `succeeded`, not done → `failed` |
 * | no executor | `unknown`: interrupted, needs a decision |
 *
 * A receipt in Home's workspace ledger whose target is no harness is run only by a kind
 * its area declares `workspace`, whose executor is handed Home's root as its directory.
 *
 * A head that cannot check a receipt's credential or session (one wired with no
 * `authorizeActor`) leaves a receipt that names one as it is, for a head that can, and so
 * does a head whose check of it cannot be decided now. A `running` one whose check cannot be
 * decided once this recovery has claimed it is left too, and the claim given up, so a later
 * recovery that can decide runs it again or settles it. A recovery that finds the claim
 * taken settles a receipt `unknown` only once it has read who took it and that one is gone.
 * A command is run again only while the credential or session that submitted it, or for a
 * receipt with neither its actor, may still do it: an `accepted` one that may not settles
 * `rejected` (forbidden), a `running` one `failed` (forbidden).
 *
 * An inline effect never writes `running`, so an `accepted` receipt does not prove its
 * effect never started: that is why a kind that is not safe to repeat is reconciled first.
 * A control is run again only while it is the latest of its family on the harness: once
 * an operator has started, stopped or drained the daemon since, re-running an older daemon
 * command would undo theirs, and the same holds for a pause or resume, and for a disable
 * or enable. The families are independent: a pause after a stop leaves the stop to run.
 * The harness's operator record counts too: a disable another command recorded in its
 * deployment block at or after a disable or enable was accepted is a later control of that
 * family, wherever its receipt lives. A retire stamps it (`retireSteps`' `stopAndDisable`
 * and `keepDisabled` write `cmd: <the controls.retire receipt's id>`), so a retire's disable
 * outranks every earlier disable or enable on that harness that never finished. A recorded
 * enable overtakes nothing here: the family rule alone decides what it outranks.
 *
 * | Family | Kinds |
 * |---|---|
 * | daemon | `controls.start`, `controls.stop`, `controls.restart`, `controls.drain` |
 * | intake | `controls.pause`, `controls.resume` |
 * | deployment | `controls.disable`, `controls.enable` |
 *
 * `controls.retire` is in none: it has no executor, so it is never run again.
 * After the commands, each run sweep the composition registers runs once per harness the
 * recovery visits (`AreaRuntime.runSweeps`), and `runsInterrupted` counts the runs they
 * closed, present only when one did.
 *
 * Recovery writes; it runs at Home's boot (in a window or as the installed service) and
 * before the CLI's first change to a harness, never on a read. Only the installed service
 * starts a daemon whose start was asked for before the machine booted.
 */
import type { CommandReceipt } from "@crewhaus/control-contract";
import {
  type FoldedObject,
  type Ledger,
  expireClaimHeldBy,
  foldStanding,
  publishClaim,
  readClaim,
  readOperatorRecord,
  writeOwedMoves,
} from "@crewhaus/control-records";
import {
  type CommandsInternals,
  confirmedThen,
  harnessDirOfTarget,
  kindIsIdempotent,
  receiptOf,
  settledRow,
} from "./commands";
import type { ControlCore } from "./context";
import { type RunSweep, executorDead } from "./executor";
import { commandsLedgerOf, workspaceCommandsLedger } from "./ledgers";
import { NEEDS_DECISION, NOT_STARTED_REBOOT, type Outcome, SUPERSEDED, outcomeOf } from "./refusal";
import { isCredentialed } from "./verdict";

export type RecoverScope = { readonly harness: string } | "all";

export type RecoverCounts = {
  /** Run again by this process. */
  readonly redispatched: number;
  /** Settled by a reconciler's observation. */
  readonly reconciled: number;
  /** Left for a person: interrupted, needs a decision. */
  readonly unknown: number;
  /** Runs the composition's run sweeps closed; present only when one did. */
  readonly runsInterrupted?: number;
};

/** What the job queue holds, for Home's recovery to tell a job that was never queued. */
export type JobRowsView = () => ReadonlySet<string> | undefined;

const DAEMON_STARTS = new Set(["controls.start", "controls.restart"]);

export function isJobReceipt(receipt: CommandReceipt): boolean {
  return receipt.effects.some((effect) => effect.kind === "job");
}

/** The family each control belongs to; a kind not named here is in none. */
const CONTROL_FAMILIES: Readonly<Record<string, string>> = {
  "controls.start": "daemon",
  "controls.stop": "daemon",
  "controls.restart": "daemon",
  "controls.drain": "daemon",
  "controls.pause": "intake",
  "controls.resume": "intake",
  "controls.disable": "deployment",
  "controls.enable": "deployment",
};

/**
 * The controls in one ledger that a later control of the same family on the same harness
 * overtook: every one but the latest per harness and family, by acceptance time, then by
 * place in the ledger. In a harness's own ledger every control is that harness's; in
 * Home's they are told apart by target. A later command counts whatever state it reached:
 * the operator asked for it after.
 */
export function supersededControls(
  objects: Iterable<FoldedObject>,
  ownHarness: boolean,
): ReadonlySet<string> {
  const latest = new Map<string, { readonly id: string; readonly at: number }>();
  const all: string[] = [];
  for (const object of objects) {
    const kind = object.record["kind"];
    const family =
      typeof kind === "string" && Object.hasOwn(CONTROL_FAMILIES, kind)
        ? CONTROL_FAMILIES[kind]
        : undefined;
    if (family === undefined) continue;
    const subject = `${family}\0${ownHarness ? "" : String(object.record["target"])}`;
    const parsed = Date.parse(String(object.record["acceptedAt"]));
    const at = Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
    all.push(object.id);
    const seen = latest.get(subject);
    // Fold order is ledger order, so a tie goes to the one written later.
    if (seen === undefined || at >= seen.at) latest.set(subject, { id: object.id, at });
  }
  const keep = new Set([...latest.values()].map((entry) => entry.id));
  return new Set(all.filter((id) => !keep.has(id)));
}

/**
 * Whether a disable or enable from a harness's own ledger was overtaken by a disable the
 * harness's operator record holds: its deployment block is a disable, names another command
 * and was recorded at or after the receipt was accepted. Only `applyOperatorControl` and
 * retire's `stopAndDisable` / `keepDisabled` write that block, so such a block is a disable
 * an operator or a retire recorded once the receipt was already accepted, and running the
 * receipt now could only undo it or repeat it. A block that records an enable, an absent or
 * unreadable record, a block without `cmd` or `since`, or the receipt's own block leaves the
 * receipt to the other rules.
 */
function deploymentOvertaken(receipt: CommandReceipt, dir: string | undefined): boolean {
  if (dir === undefined || CONTROL_FAMILIES[receipt.kind] !== "deployment") return false;
  const read = readOperatorRecord.refresh(dir);
  if (read.state !== "present") return false;
  const deployment = read.record.deployment;
  if (deployment === null || deployment.disabled !== true) return false;
  if (typeof deployment.cmd !== "string" || deployment.cmd === receipt.id) return false;
  if (typeof deployment.since !== "string") return false;
  const since = Date.parse(deployment.since);
  const accepted = Date.parse(receipt.acceptedAt);
  return Number.isFinite(since) && Number.isFinite(accepted) && since >= accepted;
}

export function createRecover(
  core: ControlCore,
  commands: CommandsInternals,
  jobs: { readonly idle: () => Promise<void>; readonly commandIds: JobRowsView },
  sweeps: readonly RunSweep[] = [],
): (scope: RecoverScope) => Promise<RecoverCounts> {
  const iso = (ms: number): string => new Date(ms).toISOString();

  return async (scope) => {
    const counts = { redispatched: 0, reconciled: 0, unknown: 0 };
    const targets: Array<{ readonly ledger: Ledger; readonly dir: string | undefined }> = [];
    if (scope === "all") {
      // The job restore's moves land first, so a receipt it settled is not judged again.
      await jobs.idle();
      for (const dir of core.harnessDirs()) targets.push({ ledger: commandsLedgerOf(dir), dir });
      targets.push({ ledger: workspaceCommandsLedger(core.hangarRoot), dir: undefined });
    } else {
      targets.push({ ledger: commandsLedgerOf(scope.harness), dir: scope.harness });
    }
    // Home, in a window or as the installed service, owns the job queue.
    const queued = scope === "all" && core.mode !== "direct" ? jobs.commandIds() : undefined;
    const hostBootedAt = core.hostBootedAt();

    const settle = async (
      ledger: Ledger,
      receipt: CommandReceipt,
      state: "succeeded" | "failed" | "unknown",
      outcome?: Outcome,
    ): Promise<void> => {
      await commands.move(
        ledger,
        receipt.state,
        settledRow(
          receipt,
          {
            state,
            ...(state === "succeeded"
              ? { effects: [...receipt.effects, { kind: "reconcile", status: "done" as const }] }
              : {}),
            ...(outcome !== undefined ? { outcome } : {}),
          },
          iso(core.now()),
        ),
      );
    };

    /** Give up the claim this recovery won on a receipt it leaves as it is. */
    const giveUp = async (ledger: Ledger, claim: string, id: string): Promise<void> => {
      let problem: string | undefined;
      try {
        const given = await expireClaimHeldBy(ledger, claim, id);
        if (!given.ok) problem = given.reason;
      } catch (err) {
        problem = err instanceof Error ? err.message : String(err);
      }
      if (problem !== undefined) {
        core.warn(`control-service: recovery could not give up its claim on ${id}: ${problem}`);
      }
    };

    for (const { ledger, dir } of targets) {
      const fold = foldStanding(ledger);
      if (!fold.ok) {
        if (fold.code !== "not-found")
          core.warn(`control-service: recovery skipped a ledger: ${fold.reason}`);
        continue;
      }
      // An end that is claimed is an end: what is left to do for it is its line.
      if (fold.owed.length > 0) await writeOwedMoves(ledger);
      const superseded = supersededControls(fold.objects.values(), dir !== undefined);
      for (const object of fold.objects.values()) {
        if (object.state !== "accepted" && object.state !== "running") continue;
        const receipt = receiptOf(object.record);
        if (!executorDead(receipt.executor, core.probe, core.host, hostBootedAt)) continue;
        const harnessDir =
          dir ??
          harnessDirOfTarget(core, receipt.target) ??
          (core.workspaceKinds.has(receipt.kind) ? core.hangarRoot : undefined);

        if (isJobReceipt(receipt)) {
          // The job queue's restore is authoritative. Home settles only a command whose
          // job never reached the queue: it died between acceptance and the submit.
          if (queued !== undefined && !queued.has(receipt.id)) {
            await settle(ledger, receipt, "unknown", NEEDS_DECISION);
            counts.unknown += 1;
          }
          continue;
        }

        if (confirmedThen(receipt)) {
          // It was to be done when it was confirmed, whatever its rule says by now.
          await settle(ledger, receipt, "unknown", NEEDS_DECISION);
          counts.unknown += 1;
          continue;
        }

        if (isCredentialed(receipt) && !core.checksActors) {
          // Only a head that can check the credential or session it names may run it again
          // or settle it.
          continue;
        }

        if (isCredentialed(receipt) && core.actorVerdict(receipt) === "undecided") {
          // Whether its credential or session still holds cannot be decided now: it is left
          // exactly as it is, for a later recovery that can decide.
          continue;
        }

        if (superseded.has(receipt.id) || deploymentOvertaken(receipt, dir)) {
          // Running it now would undo what the operator asked for since.
          await settle(ledger, receipt, "unknown", SUPERSEDED);
          counts.unknown += 1;
          continue;
        }

        if (
          core.mode !== "resident" &&
          receipt.state === "accepted" &&
          DAEMON_STARTS.has(receipt.kind) &&
          Date.parse(receipt.acceptedAt) < hostBootedAt
        ) {
          await settle(ledger, receipt, "unknown", NOT_STARTED_REBOOT);
          counts.unknown += 1;
          continue;
        }

        const executor = core.executors.get(receipt.kind);
        if (executor === undefined || harnessDir === undefined) {
          await settle(ledger, receipt, "unknown", NEEDS_DECISION);
          counts.unknown += 1;
          continue;
        }

        const idempotent = kindIsIdempotent(receipt.kind);
        const reconciler = core.reconcilers.get(receipt.kind);
        const observe = async () =>
          reconciler === undefined
            ? "unknown"
            : await reconciler(receipt, {
                harnessDir,
                probe: core.probe,
                now: core.now,
                hangarRoot: core.hangarRoot,
                ...(core.observeExternal !== undefined
                  ? { observeExternal: core.observeExternal }
                  : {}),
              });

        if (receipt.state === "accepted") {
          if (idempotent) {
            await commands.dispatch(ledger, receipt, harnessDir, { at: "recovery" });
            counts.redispatched += 1;
            continue;
          }
          const seen = await observe();
          if (seen === "done") {
            await settle(ledger, receipt, "succeeded");
            counts.reconciled += 1;
          } else if (seen === "not-done") {
            await commands.dispatch(ledger, receipt, harnessDir, { at: "recovery" });
            counts.redispatched += 1;
          } else {
            await settle(ledger, receipt, "unknown", NEEDS_DECISION);
            counts.unknown += 1;
          }
          continue;
        }

        // running
        if (idempotent) {
          const claim = `recover/${receipt.id}`;
          const won = publishClaim(ledger, claim, {
            id: receipt.id,
            executor: core.selfExecutor(),
          });
          if (won.ok) {
            // Run again only while its submitter may still do it.
            const verdict = core.actorVerdict(receipt);
            if (verdict === "refused") {
              await settle(ledger, receipt, "failed", outcomeOf("forbidden"));
              counts.redispatched += 1;
              continue;
            }
            if (verdict === "undecided" && isCredentialed(receipt)) {
              await giveUp(ledger, claim, receipt.id);
              continue;
            }
            await commands.dispatch(ledger, receipt, harnessDir, { at: "recovery" });
            counts.redispatched += 1;
            continue;
          }
          if (won.code !== "exists") {
            core.warn(`control-service: recovery could not claim ${receipt.id}: ${won.reason}`);
            continue;
          }
          const holder = readClaim(ledger, claim);
          if (!holder.ok) {
            // Given up meanwhile by a recoverer that could not decide, or not readable now:
            // nothing shows that whoever took it is gone, so the next recovery looks again.
            if (holder.code !== "not-found") {
              core.warn(
                `control-service: recovery could not read the claim on ${receipt.id}: ${holder.reason}`,
              );
            }
            continue;
          }
          const recorded = holder.content.record["executor"];
          if (executorDead(recorded, core.probe, core.host, hostBootedAt)) {
            // A recoverer that died too: a second crash must not strand the receipt.
            await settle(ledger, receipt, "unknown", NEEDS_DECISION);
            counts.unknown += 1;
          }
          continue;
        }
        const seen = await observe();
        if (seen === "done") {
          await settle(ledger, receipt, "succeeded");
          counts.reconciled += 1;
        } else if (seen === "not-done") {
          await settle(ledger, receipt, "failed");
          counts.reconciled += 1;
        } else {
          await settle(ledger, receipt, "unknown", NEEDS_DECISION);
          counts.unknown += 1;
        }
      }
    }
    // The run sweeps, once per harness this recovery visits.
    let runsInterrupted = 0;
    const harnesses = scope === "all" ? core.harnessDirs() : [scope.harness];
    for (const harnessDir of harnesses) {
      for (const sweep of sweeps) {
        try {
          runsInterrupted += await sweep(harnessDir, {
            probe: core.probe,
            host: core.host,
            hostBootedAt,
            now: core.now(),
          });
        } catch (err) {
          core.warn(`control-service: a run sweep failed: ${(err as Error).message}`);
        }
      }
    }
    return runsInterrupted > 0 ? { ...counts, runsInterrupted } : counts;
  };
}
