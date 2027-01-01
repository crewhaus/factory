import { actionDecisionState, readActionDecisions } from "@crewhaus/control-records";
/**
 * A person's merge and revert of a pull request a harness opened (#517, #516, module brief
 * 333): `work.merge` resolves the item's merge decision as the caller, through the decision
 * service, then submits the merge as the caller; the executor checks and spends that grant
 * once and merges at exactly the head the decision is about, so a person and a rule never
 * both merge it (two receipts, one winner). `work.revert` opens and merges the revert of a
 * merged pull request this harness opened. Both act on the code host through the publish
 * engine's own credential; neither is an agent tool.
 */
import { mergeItemOf, mergesUntilOf } from "@crewhaus/control-service";
import { namedFromInside } from "@crewhaus/harness-supervisor";
import { noActiveBindings } from "@crewhaus/tool-work/workspace";
import type { V1Handler } from "./context";
import { actorOf } from "./decisions";
import { V1Error } from "./errors";
import { liveDirOr409 } from "./resolve";
import { acceptedAnswer, replayedCommand, submitCommand } from "./submit";
import { humanOnly, locate } from "./work-shared";

/** The merge effect a receipt observed: the pull request and its merge commit. */
function mergedOf(effects: readonly { kind: string; status: string; observed?: string }[] = []) {
  const done = effects.find((e) => e.kind === "work.merge" && e.status === "done");
  return done?.observed !== undefined ? { mergeSha: done.observed } : {};
}

/** Until when Home merges it by itself, while the merge waits for the code host and its approval is kept. */
function waitsOf(dir: string, decision: string, now: number) {
  const mergesUntil = mergesUntilOf(dir, decision, now);
  return mergesUntil !== undefined ? { mergesUntil } : {};
}

/** Why an item has no pull request to act on: Home's bindings are another build's, or it has none. */
function noPullRequest(dir: string, message: string): V1Error {
  const why = noActiveBindings(dir);
  return why?.state === "not-active"
    ? new V1Error({
        status: 503,
        code: "unavailable",
        reason: "no_bindings",
        message: why.message,
      })
    : new V1Error({ status: 409, code: "conflict", reason: "no_pull_request", message });
}

const merge: V1Handler = async (ctx) => {
  const found = locate(ctx);
  liveDirOr409(found.entry);
  humanOnly(ctx, "Merging a pull request");
  const ref = `${found.entry.id}/work/${found.wi}`;
  const item = mergeItemOf(found.dir, ref);
  if (item === undefined) {
    throw noPullRequest(
      found.dir,
      "This item has no pull request a harness opened. Publish it first.",
    );
  }
  const read = readActionDecisions(found.dir);
  const now = ctx.deps.now();
  const rows = read.state === "present" ? read.rows.filter((r) => r.subject.ref === ref) : [];
  const merges = rows.filter((r) => r.kind === "merge");
  const open =
    merges.filter((r) => actionDecisionState(r, now) === "pending").at(-1) ??
    merges.filter((r) => actionDecisionState(r, now) === "granted").at(-1);
  // A retry names the decision its first request merged under, spent or not.
  const row = open ?? merges.at(-1);
  if (row !== undefined) {
    const replay = await replayedCommand(ctx, {
      target: `${found.entry.id}/decision/${row.id}`,
      ledger: { harness: found.dir },
    });
    if (replay !== undefined) {
      return acceptedAnswer(
        replay,
        {
          pr: item.pr,
          ...mergedOf(replay.receipt.effects as never),
          ...waitsOf(found.dir, row.id, now),
        },
        found.dir,
      );
    }
  }
  if (row === undefined || open === undefined) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "not_ready",
      message:
        "This pull request is not ready to merge from Home yet: its merge decision is raised once its checks and acceptance pass.",
    });
  }
  const command = {
    target: `${found.entry.id}/decision/${row.id}`,
    ledger: { harness: found.dir },
  } as const;
  if (actionDecisionState(row, now) === "pending") {
    const decided = await ctx.deps.control.decisions.resolve({
      harnessDir: found.dir,
      ref: row.id,
      choice: "grant",
      actor: actorOf(ctx),
      via: ctx.via,
    } as never);
    if (decided.outcome === "unavailable") {
      throw new V1Error({
        status: 503,
        code: "unavailable",
        reason: "not_written",
        message: namedFromInside(found.dir, decided.reason ?? "This could not be written now."),
      });
    }
    if (decided.outcome !== "decided" && decided.outcome !== "already-decided") {
      throw new V1Error({
        status: decided.outcome === "forbidden" ? 403 : 409,
        code: decided.outcome === "forbidden" ? "forbidden" : "conflict",
        reason: decided.outcome,
        message:
          decided.reason ?? "This pull request's merge decision could not be decided by you now.",
      });
    }
  }
  const submitted = await submitCommand(ctx, command);
  return acceptedAnswer(
    submitted,
    {
      pr: item.pr,
      ...mergedOf(submitted.receipt.effects as never),
      ...waitsOf(found.dir, row.id, ctx.deps.now()),
    },
    found.dir,
  );
};

const revert: V1Handler = async (ctx) => {
  const found = locate(ctx);
  liveDirOr409(found.entry);
  humanOnly(ctx, "Reverting a pull request");
  const ref = `${found.entry.id}/work/${found.wi}`;
  if (mergeItemOf(found.dir, ref) === undefined) {
    throw noPullRequest(found.dir, "This item has no pull request a harness opened.");
  }
  const command = { target: ref, ledger: { harness: found.dir } } as const;
  const replay = await replayedCommand(ctx, command);
  if (replay !== undefined) return acceptedAnswer(replay, {}, found.dir);
  const submitted = await submitCommand(ctx, command);
  const opened = submitted.receipt.effects?.find((e) => e.kind === "work.revert");
  const pr = opened?.observed !== undefined ? Number(opened.observed) : undefined;
  return acceptedAnswer(
    submitted,
    {
      ...(pr !== undefined && Number.isSafeInteger(pr) ? { pr } : {}),
      merged: opened?.status === "done",
    },
    found.dir,
  );
};

export const MERGE_HANDLERS: Readonly<Record<string, V1Handler>> = {
  "work.merge": merge,
  "work.revert": revert,
};
