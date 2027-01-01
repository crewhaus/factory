/**
 * The job adapter: a command carried out by a queued job (an eval, a compile, a doctor run)
 * moves with its job. `wrapStore` returns a store that forwards every append and moves the
 * receipt the job names; `wrapRun` returns the runner that starts such a job only while its
 * command may still run:
 *
 * | Job | Receipt |
 * |---|---|
 * | `running` | `accepted → running`, stamped with this process, while the submitter may still do it (every permission, and the class the job carries), and the job starts once that is written; otherwise `rejected` (`forbidden`) and the job ends `cancelled` without running |
 * | `done` | `succeeded` |
 * | `failed` | `failed` |
 * | `cancelled` while its receipt is still `accepted` | `cancelled` |
 * | `cancelled` once its receipt is `running`, whether or not the runner was called by then | `failed`, outcome `cancelled` (a running command is never cancelled) |
 * | `interrupted` | `unknown`, needs a decision; a read-only job's is `failed`, outcome `interrupted` |
 *
 * Only a job's first, `pending` row carries `commandId`: every later append is a patch of
 * `{jobId, state, …}`, so the command, the harness and the job's previous state are read
 * from the store's fold, before the patch is forwarded. Moves are asynchronous and chained
 * per command; `idle()` resolves when every move has landed.
 *
 * A job that carries a command starts only once its receipt is `running` under this process:
 * it waits for that move, reads the receipt again, and runs when the receipt says so and
 * nobody cancelled the job meanwhile. A revocation's sweep, a submit that settled its own
 * receipt and this start all move the same `accepted` receipt, so exactly one of them wins;
 * a receipt another one settled, or a move that could not be written, ends the job
 * `cancelled` without running.
 *
 * Before that move the receipt is checked again (`actorVerdict`), whatever state it is in:
 * for its kind's permission and for every permission the command's submit needed (the
 * job's `needs`), and, when a member confirmed it for Home's assistant, for the owner's rule
 * its receipt names, which has to stand still. A job that carries a class (`decider`: the
 * `maintainer` or `owner` class its submit required of the person who asked) starts only while
 * the receipt's actor still holds that class, decided by {@link mayDecideAtClass} over Home's
 * approver reader as it answers now. A receipt that names a credential or a session starts its job only when
 * every check answers yes. Whoever wraps the store and the runner of one queue gets that
 * check when a job is submitted and when the queue's restore puts it back after a restart.
 * A refused job never reaches the inner runner, even when its receipt's move does not
 * land; its receipt's `forbidden` outcome names the permission the actor no longer holds,
 * when it is the kind's own or a `needs` entry, or the class the actor does not hold at
 * the start. A job that names a command neither ledger holds does not run either: it ends
 * `cancelled`, with one warning naming it. A job that carries a class but names no command
 * ends `cancelled`, with no warning.
 */
import { loadAccessSnapshot } from "@crewhaus/access-control";
import { COMMAND_KINDS, type CommandReceipt, type ReceiptEffect } from "@crewhaus/control-contract";
import type { Ledger } from "@crewhaus/control-records";
import {
  type JobRecord,
  type JobRunContext,
  type JobRunner,
  type JobStore,
  isReadOnlyJob,
} from "@crewhaus/harness-supervisor";
import { type CommandsInternals, settledRow } from "./commands";
import type { ControlCore } from "./context";
import { homeRootOf, isChangeDecideClass, mayDecideAtClass } from "./decide-class";
import { principalOfActor } from "./decisions";
import { type Settlement, sameExecutor } from "./executor";
import { commandsLedgerOf, workspaceCommandsLedger } from "./ledgers";
import { CANCELLED, JOB_INTERRUPTED, NEEDS_DECISION, outcomeOf } from "./refusal";
import { type ActorVerdict, isCredentialed } from "./verdict";

export type JobAdapter = {
  wrapStore(store: JobStore): JobStore;
  /**
   * The runner a queue starts its jobs through: a job that carries a command runs only
   * while its receipt's submitter may still do it, and only once its receipt is `running`
   * under this process. A refused job never calls `run`, its receipt moves
   * `accepted → rejected` (`forbidden`), and the queue records it `cancelled`; so does one
   * whose receipt did not become `running` here.
   */
  wrapRun(run: JobRunner): JobRunner;
  /** Resolves when every receipt move a job append started has landed. */
  idle(): Promise<void>;
  /** The command ids the wrapped store's job rows carry; undefined before a store is wrapped. */
  commandIds(): ReadonlySet<string> | undefined;
};

type Patch = Partial<JobRecord> & { readonly jobId: string };

/** Why a job's command was refused at its start: the permission lost, when it can be named. */
type Refused = { readonly needs?: string };

const TERMINAL: ReadonlySet<string> = new Set(["done", "failed", "cancelled", "interrupted"]);

export function createJobAdapter(core: ControlCore, commands: CommandsInternals): JobAdapter {
  const chains = new Map<string, Promise<void>>();
  const stores: JobStore[] = [];
  /**
   * Each starting job's answer, by job id: `null` when its command may run, else the refusal
   * (naming the `needs` entry the actor lost, when that is why).
   */
  const verdicts = new Map<string, Refused | null>();
  let runners = 0;
  const iso = (ms: number): string => new Date(ms).toISOString();

  /** The receipt a job's command names, in its harness's ledger or Home's own. */
  const receiptFor = (
    job: JobRecord,
    commandId: string,
  ): { readonly ledger: Ledger; readonly receipt: CommandReceipt } | undefined => {
    for (const ledger of [
      // A job that names no harness works in Home's own records: only its ledger holds it.
      ...(job.harnessDir !== undefined ? [commandsLedgerOf(job.harnessDir)] : []),
      workspaceCommandsLedger(core.hangarRoot),
    ]) {
      const receipt = commands.get(ledger, commandId);
      if (receipt !== undefined) return { ledger, receipt };
    }
    return undefined;
  };

  /** A refused job's receipt: `rejected` before it started, else a failed start. */
  const refusedRow = (
    receipt: CommandReceipt,
    jobId: string,
    at: string,
    refused: Refused,
  ): CommandReceipt =>
    settledRow(
      receipt,
      {
        state: receipt.state === "accepted" ? "rejected" : "failed",
        effects: [{ kind: "job", ref: jobId, status: "skipped" }],
        outcome: {
          ...outcomeOf("forbidden"),
          ...(refused.needs !== undefined ? { needs: refused.needs } : {}),
        },
      },
      at,
    );

  /**
   * Whether the receipt's actor still holds the class the job carries, decided now by the
   * rule Home's quality operations decided it by at submit.
   */
  const holdsClass = (job: JobRecord, receipt: CommandReceipt): boolean => {
    const requiredClass = job.decider;
    // A class is held over a harness: a job that names none never carries one.
    if (!isChangeDecideClass(requiredClass) || job.harnessDir === undefined) return false;
    return mayDecideAtClass({
      read: core.approvers(job.harnessDir),
      who: principalOfActor({ kind: "principal", principal: receipt.actor }, core.hangarRoot),
      requiredClass,
      now: core.now(),
      homeRoot: homeRootOf(core.hangarRoot),
      homeOwner: () => {
        const read = loadAccessSnapshot(core.hangarRoot);
        return read.state === "present" ? read.snapshot.owner : undefined;
      },
    });
  };

  /**
   * Why a job's command is refused, or `null` while it may run: the rule for Home's
   * assistant it runs under, when it names one, its kind's permission, every permission its
   * submit needed (the job's `needs`, named when lost), and the class it carries (`decider`,
   * named when lost) must still hold.
   */
  const refusedNow = (job: JobRecord, receipt: CommandReceipt): Refused | null => {
    // No permission is what is missing, so none is named.
    if (!core.ruleAllows(receipt)) return {};
    const credentialed = isCredentialed(receipt);
    const refused = (verdict: ActorVerdict): boolean =>
      verdict === "refused" || (verdict === "undecided" && credentialed);
    if (refused(core.actorVerdict(receipt))) {
      const own = (COMMAND_KINDS as Readonly<Record<string, { permission?: string }>>)[receipt.kind]
        ?.permission;
      return own !== undefined ? { needs: own } : {};
    }
    const lost = (job.needs ?? []).find((need) => refused(core.actorVerdict(receipt, need)));
    if (lost !== undefined) return { needs: lost };
    if (job.decider !== undefined && !holdsClass(job, receipt)) {
      return isChangeDecideClass(job.decider) ? { needs: job.decider } : {};
    }
    return null;
  };

  /** Jobs already warned about for naming a command no ledger holds. */
  const warnedMissing = new Set<string>();
  const warnMissing = (job: JobRecord, commandId: string): void => {
    if (warnedMissing.has(job.jobId)) return;
    warnedMissing.add(job.jobId);
    core.warn(
      `control-service: job ${job.jobId} names command ${commandId}, which no ledger holds; it does not run`,
    );
  };

  /**
   * Whether a starting job's command is refused: asked once per job, by whichever of the
   * store's `running` append and the runner reaches it first, so both act on one answer.
   */
  const verdictFor = (job: JobRecord, receipt: CommandReceipt): Refused | null => {
    const known = verdicts.get(job.jobId);
    if (known !== undefined) return known;
    const refused = refusedNow(job, receipt);
    verdicts.set(job.jobId, refused);
    return refused;
  };

  /** A receipt this adapter settled as refused: a later job of the same command does not run either. */
  const settledForbidden = (receipt: CommandReceipt): boolean =>
    (receipt.state === "rejected" || receipt.state === "failed") &&
    receipt.outcome?.code === "forbidden";

  /** Move a refused job's receipt; a move that does not land is said once, and the job still does not run. */
  const moveRefused = async (
    ledger: Ledger,
    receipt: CommandReceipt,
    jobId: string,
    refused: Refused,
  ): Promise<void> => {
    const next = refusedRow(receipt, jobId, iso(core.now()), refused);
    const moved = await commands.move(ledger, receipt.state, next);
    // An unwritten move is said by `move` itself.
    if (moved !== undefined && moved.state !== next.state) {
      core.warn(
        `control-service: ${receipt.id} was refused, and its receipt is ${moved.state}; its job does not run`,
      );
    }
  };

  /**
   * Chain one more move of a command's receipt behind those already asked for: `idle()`
   * waits for it, and what goes wrong in it is said, never thrown.
   */
  const enqueue = (commandId: string, move: () => Promise<unknown>): Promise<void> => {
    const prior = chains.get(commandId) ?? Promise.resolve();
    const chained = prior.then(move).then(
      () => undefined,
      (err: unknown) => {
        core.warn(
          `control-service: a job's receipt did not move: ${err instanceof Error ? err.message : String(err)}`,
        );
      },
    );
    chains.set(commandId, chained);
    void chained.then(() => {
      if (chains.get(commandId) === chained) chains.delete(commandId);
    });
    return chained;
  };

  const nextFor = (
    receipt: CommandReceipt,
    job: JobRecord,
    patch: Patch,
    previous: JobRecord["state"],
  ): CommandReceipt | undefined => {
    const effect = (status: ReceiptEffect["status"]): ReceiptEffect[] => [
      { kind: "job", ref: job.jobId, status },
    ];
    const at = patch.endedAt ?? iso(core.now());
    const settle = (s: Settlement): CommandReceipt => settledRow(receipt, s, at);
    switch (patch.state) {
      case "running":
        return receipt.state !== "accepted"
          ? undefined
          : {
              ...receipt,
              state: "running",
              startedAt: patch.startedAt ?? iso(core.now()),
              executor: core.selfExecutor(),
              effects: effect("unknown"),
            };
      case "done":
        return settle({ state: "succeeded", effects: effect("done") });
      case "failed":
        return settle({ state: "failed", effects: effect("failed") });
      case "cancelled": {
        // A wrapped runner starts a job on a `running` receipt only: with one still
        // `accepted`, the job never ran, however far the queue took it.
        const neverRan = receipt.state === "accepted" && (previous !== "running" || runners > 0);
        return neverRan
          ? settle({ state: "cancelled", effects: effect("skipped"), outcome: CANCELLED })
          : settle({ state: "failed", effects: effect("failed"), outcome: CANCELLED });
      }
      case "interrupted":
        return isReadOnlyJob(job.kind)
          ? settle({ state: "failed", effects: effect("unknown"), outcome: JOB_INTERRUPTED })
          : settle({ state: "unknown", effects: effect("unknown"), outcome: NEEDS_DECISION });
      default:
        return undefined;
    }
  };

  const moveFor = async (job: JobRecord, patch: Patch, previous: JobRecord["state"]) => {
    const commandId = job.commandId;
    if (commandId === undefined) return;
    const refusedBefore = verdicts.get(job.jobId) ?? null;
    if (patch.state !== undefined && TERMINAL.has(patch.state)) verdicts.delete(job.jobId);
    const found = receiptFor(job, commandId);
    if (found === undefined) {
      // Nothing to move. A job about to start through a wrapped runner is refused there.
      if (patch.state === "running" && runners > 0) {
        warnMissing(job, commandId);
        verdicts.set(job.jobId, {});
      }
      return;
    }
    const { ledger, receipt } = found;
    if (receipt.state !== "accepted" && receipt.state !== "running") return;
    // A job about to start through a wrapped runner: its command is checked first.
    const refusedAtStart =
      patch.state === "running" && runners > 0 ? verdictFor(job, receipt) : null;
    if (refusedAtStart !== null) {
      await moveRefused(ledger, receipt, job.jobId, refusedAtStart);
      return;
    }
    // The refused job's end: its receipt settles as refused when it has not yet.
    if (patch.state === "cancelled" && refusedBefore !== null) {
      await moveRefused(ledger, receipt, job.jobId, refusedBefore);
      return;
    }
    const next = nextFor(receipt, job, patch, previous);
    if (next === undefined) return;
    // What else was done is asked about a harness: a job that names none has only itself.
    const more =
      next.state === "succeeded" && job.harnessDir !== undefined
        ? await core.jobEffects?.(receipt, job.harnessDir).catch(() => undefined)
        : undefined;
    await commands.move(
      ledger,
      receipt.state,
      more === undefined ? next : { ...next, effects: [...next.effects, ...more] },
    );
  };

  return {
    wrapStore(store) {
      stores.push(store);
      return {
        append(record) {
          // The previous state and the command come from the fold, as the queue left it.
          const before =
            record.state === undefined || record.state === "pending"
              ? undefined
              : store.read().find((job) => job.jobId === record.jobId);
          store.append(record);
          if (before === undefined || before.commandId === undefined) return;
          const job: JobRecord = { ...before, ...record } as JobRecord;
          void enqueue(before.commandId, () => moveFor(job, record, before.state));
        },
        read: () => store.read(),
      };
    },
    wrapRun(run) {
      runners += 1;
      /** Run the job once its receipt, read again after `moved`, is `running` under this process. */
      const startOnce = async (
        job: JobRecord,
        ctx: JobRunContext,
        commandId: string,
        moved: Promise<void> | undefined,
      ): ReturnType<JobRunner> => {
        await moved;
        const receipt = receiptFor(job, commandId)?.receipt;
        const mine =
          receipt?.state === "running" && sameExecutor(receipt.executor, core.selfExecutor());
        return mine && !ctx.isCancelled() ? run(job, ctx) : { cancelled: true };
      };
      return (job, ctx) => {
        const commandId = job.commandId;
        const cancelled = { cancelled: true } as const;
        if (commandId === undefined) {
          // A class is decided for the person a command names: with no command, nobody holds it.
          return job.decider !== undefined ? Promise.resolve(cancelled) : run(job, ctx);
        }
        const known = verdicts.get(job.jobId);
        if (known !== undefined) {
          return known !== null
            ? Promise.resolve(cancelled)
            : startOnce(job, ctx, commandId, chains.get(commandId));
        }
        const found = receiptFor(job, commandId);
        if (found === undefined) {
          // A job whose command no ledger holds is checked against nothing: it does not run.
          warnMissing(job, commandId);
          verdicts.set(job.jobId, {});
          return Promise.resolve(cancelled);
        }
        const { ledger, receipt } = found;
        if (settledForbidden(receipt)) return Promise.resolve(cancelled);
        // A store this adapter wrapped chained the receipt's move when the queue appended the
        // job's `running` row; it moves a refused receipt itself. Otherwise the move is here.
        const moving = chains.get(commandId);
        if (moving !== undefined) {
          return verdictFor(job, receipt) !== null
            ? Promise.resolve(cancelled)
            : startOnce(job, ctx, commandId, moving);
        }
        const refused = refusedNow(job, receipt);
        if (refused === null) {
          const start: Patch = {
            jobId: job.jobId,
            state: "running",
            ...(job.startedAt !== undefined ? { startedAt: job.startedAt } : {}),
          };
          const next = nextFor(receipt, job, start, "pending");
          return startOnce(
            job,
            ctx,
            commandId,
            next === undefined
              ? undefined
              : enqueue(commandId, () => commands.move(ledger, receipt.state, next)),
          );
        }
        // Whatever state its receipt is in, a refused job does not run; only a receipt that
        // has not settled moves.
        if (receipt.state !== "accepted" && receipt.state !== "running") {
          return Promise.resolve(cancelled);
        }
        return moveRefused(ledger, receipt, job.jobId, refused).then(() => cancelled);
      };
    },
    idle: async () => {
      while (chains.size > 0) await Promise.all([...chains.values()]);
    },
    commandIds() {
      if (stores.length === 0) return undefined;
      const ids = new Set<string>();
      for (const store of stores) {
        for (const job of store.read()) if (job.commandId !== undefined) ids.add(job.commandId);
      }
      return ids;
    },
  };
}
