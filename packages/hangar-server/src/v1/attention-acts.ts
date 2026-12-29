/**
 * Acting on an inbox item through the API (#517, #513): each operation names the harness in
 * its path, so the router checks its permission there, and the item it acts on must be one
 * about that harness that the caller may see. An act is planned by reading only
 * (`@crewhaus/attention/act`); one that is refused writes nothing, and one that runs runs
 * under its own receipt, through the source's own writer.
 *
 * Home lends the act layer what only it has: the claimed review path its own screen uses,
 * and jobs (an Advisor finding's own closed job, a graph run's resume, an approved version's
 * move), each from a closed vocabulary, carrying the command's receipt and re-checked for
 * the permissions it needed when it starts.
 */
import { CONFLICT_WRITE_PERMISSION, idOfItem, readAdvisorSnapshot } from "@crewhaus/attention";
import {
  type ActAnswer,
  type ActDeps,
  type ActPlan,
  type ActRefusal,
  type ActRequest,
  type StartAnswer,
  listMessages,
  planAcknowledge,
  planAssign,
  planDefer,
  planDismiss,
  planMessage,
  planReopen,
  planResolve,
  planSnooze,
  planUnassign,
  planUndefer,
} from "@crewhaus/attention/act";
import {
  ATTENTION_ID_RE,
  type AttentionActionEvent,
  type AttentionItem,
  type DeferReason,
  type DeployQuorumSubject,
  type DismissReason,
  ERROR_CODES,
  attentionRef,
  isId,
} from "@crewhaus/control-contract";
import { intakeRefusal, outcomeOf, runBundleRefusal } from "@crewhaus/control-service";
import type { HangarHarnessEntry } from "@crewhaus/harness-registry";
import { namedFromInside } from "@crewhaus/harness-supervisor";
import { RUNS_RESUME_JOB_KIND, runsResumeArgv } from "@crewhaus/harness-supervisor/job-kinds";
import { permissionMessage } from "../access";
import { ADVISOR_JOB_PERMISSIONS, advisorJobArgv } from "../advisor";
import { APPROVERS_UNSYNCED, homeListInPlace } from "../home-approvers";
import { preferSide } from "../knowledge-conflicts";
import { adjudicateReview } from "../review";
import type { V1Context, V1Handler } from "./context";
import { type NamedOn, scopedNamer } from "./decided-by";
import { actorOf } from "./decisions";
import { V1Error } from "./errors";
import { indexEffectOf } from "./knowledge-writes";
import { entryOf, harnessOf, liveDirOr409 } from "./resolve";
import { acceptedAnswer, replayedCommand, submitCommand } from "./submit";

/** The item a request names, as the caller may see it; 404 when there is none. */
export type ItemFinder = (ctx: V1Context, raw: string) => Promise<{ readonly item: AttentionItem }>;

type Found = {
  readonly entry: HangarHarnessEntry;
  readonly dir: string;
  readonly item: AttentionItem;
};

const MISSING = (): V1Error =>
  new V1Error({
    status: 404,
    code: "not_found",
    reason: "attention_unknown",
    message: "No item has that ref here.",
  });

/** An act refused in the harness at `dir` as the API's error, its files named from inside it. */
function errorOf(dir: string, refusal: ActRefusal, receipt?: unknown): V1Error {
  return new V1Error({
    status: ERROR_CODES[refusal.code].statuses[0] as number,
    code: refusal.code,
    reason: refusal.reason,
    message: namedFromInside(dir, refusal.message),
    ...(refusal.current !== undefined ? { current: refusal.current } : {}),
    ...(refusal.verb !== undefined ? { verb: refusal.verb } : {}),
    ...(refusal.needs !== undefined ? { needs: refusal.needs } : {}),
    ...(receipt !== undefined ? { details: { receipt } } : {}),
  });
}

/** The caller, checked for a permission a choice needs beyond the operation's own. */
function requireOn(ctx: V1Context, permission: string, harness: string): void {
  const verdict = ctx.access.authorize(permission, { harness });
  if (verdict.allow) return;
  throw new V1Error({
    status: 403,
    code: "forbidden",
    reason: "permission",
    message: permissionMessage(permission, "harness"),
    needs: permission,
    role: verdict.role,
  });
}

/** The Advisor finding an item is, as Home last gathered it, with its closed job. */
function advisorJobOf(ctx: V1Context, entry: HangarHarnessEntry, itemId: string) {
  const finding = readAdvisorSnapshot(ctx.deps.hangarRoot, entry.id)?.items.find(
    (f) => f.id === itemId && f.status === "open",
  );
  const kind = finding?.action?.kind === "job" ? finding.action.jobKind : null;
  const argv = kind === null ? undefined : advisorJobArgv(entry.dir, kind);
  if (kind === null || argv === undefined) return undefined;
  return { kind, argv, permission: ADVISOR_JOB_PERMISSIONS[kind] ?? "h.job.run" };
}

/**
 * The permission a choice needs beyond deciding, when it does something more: promoting
 * deploys, acting on a finding runs its job, approving or rejecting a paused run resumes it
 * (as `graphs.resume` does), and keeping one of two things a harness knows sets the other
 * aside in its store.
 */
function extraPermission(ctx: V1Context, found: Found, choice: string): string | undefined {
  if (choice === "promote") return "h.deploy";
  if (found.item.kind === "source-conflict" && (choice === "prefer-a" || choice === "prefer-b")) {
    return CONFLICT_WRITE_PERMISSION;
  }
  if (found.item.source.kind === "checkpoint" && (choice === "approve" || choice === "reject")) {
    return "h.run.submit";
  }
  if (choice === "act" && found.item.source.kind === "advisor") {
    return advisorJobOf(ctx, found.entry, found.item.source.id)?.permission;
  }
  return undefined;
}

/** The closed command an approved version's move is, run in the harness's folder. */
function moveArgv(subject: DeployQuorumSubject): { kind: string; argv: string[] } {
  return isId("dep", subject.version)
    ? {
        kind: "deploy-activate",
        argv: ["deploy", "activate", subject.version, "--environment", subject.environment],
      }
    : {
        kind: "spec-pin",
        argv: ["spec", "pin", subject.spec, subject.environment, subject.version],
      };
}

/** Queue one closed job for an act, carrying the command's receipt. */
function queue(
  ctx: V1Context,
  entry: HangarHarnessEntry,
  job: {
    readonly kind: string;
    readonly argv: readonly string[];
    readonly needs: readonly string[];
  },
  cmd: string | undefined,
): StartAnswer {
  const submit = ctx.deps.submitItemJob;
  // Who the job acts for is who the command's receipt names.
  const by =
    cmd === undefined
      ? undefined
      : ctx.deps.control.commands.get({ harness: entry.dir }, cmd)?.actor;
  if (submit === undefined || cmd === undefined || by === undefined) {
    return {
      ok: false,
      code: "unavailable",
      reason: "no_jobs",
      message: "This Home starts no jobs, so nothing was started.",
    };
  }
  try {
    const record = submit(entry, job, { commandId: cmd, by });
    return { ok: true, job: record.jobId, detail: "It is queued." };
  } catch (err) {
    return {
      ok: false,
      code: "conflict",
      reason: "job_refused",
      message: `The job could not be queued: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** One id an answer mentions, with every harness it is mentioned on. */
export type Mention = {
  readonly id: string | undefined;
  readonly on: readonly NamedOn[];
};

/**
 * The names of the members an answer mentions by id: only those the answer already names,
 * only members (a local actor has no name here), and only a member whom a live grant
 * covering every harness the id is mentioned on names (`scopedNamer`). An id named on one
 * harness but not on another the same answer mentions it on gets no name at all.
 */
export function peopleOf(
  ctx: V1Context,
  mentions: Iterable<Mention>,
): Array<{ id: string; name: string }> {
  const nameOn = scopedNamer(ctx.deps.home.signIn.snapshot(), ctx.deps.now());
  const on = new Map<string, NamedOn[]>();
  for (const mention of mentions) {
    const { id } = mention;
    if (typeof id !== "string" || !isId("prn", id)) continue;
    const list = on.get(id) ?? [];
    list.push(...mention.on);
    on.set(id, list);
  }
  return [...on.keys()].sort().flatMap((id) => {
    const harnesses = on.get(id) ?? [];
    if (harnesses.length === 0) return [];
    const names = harnesses.map((harness) => nameOn(id, harness));
    const name = names[0];
    return name !== undefined && names.every((n) => n === name) ? [{ id, name }] : [];
  });
}

/** The name the approvals file shows for the caller: a member's own, else their id. */
function displayOf(ctx: V1Context): string {
  const read = ctx.deps.home.signIn.snapshot();
  const principal = ctx.access.caller.principal;
  const named =
    read.state === "present"
      ? read.snapshot.subjects.principals[principal]?.displayName
      : undefined;
  return named ?? principal;
}

function depsOf(ctx: V1Context, entry: HangarHarnessEntry): ActDeps {
  return {
    decisions: ctx.deps.control.decisions,
    now: ctx.deps.now,
    approvers: ctx.deps.control.approvers,
    displayOf: () => displayOf(ctx),
    members: {
      hangarRoot: ctx.deps.hangarRoot,
      harness: { id: entry.id, dir: entry.dir, groups: entry.groups },
    },
    reviewWriter: async (request) => {
      const answer = await adjudicateReview({
        harnessDir: request.dir,
        itemId: request.id,
        verdict: request.verdict,
        ...(request.note !== undefined ? { note: request.note } : {}),
        by: ctx.access.caller.principal,
        actor: { by: request.by, via: request.via },
        nowIso: request.nowIso,
      });
      return answer.outcome === "rejected"
        ? { outcome: "rejected", reason: answer.reason }
        : { outcome: answer.outcome };
    },
    advisorAct: async ({ itemId, cmd }) => {
      const job = advisorJobOf(ctx, entry, itemId);
      if (job === undefined) {
        return {
          ok: false,
          code: "conflict",
          reason: "finding_cleared",
          message: "This finding has no job any more. Reload the list.",
        };
      }
      return queue(ctx, entry, { kind: job.kind, argv: job.argv, needs: [job.permission] }, cmd);
    },
    resumeGraph: async ({ dir, grun, ckpt, decision, cmd }) => {
      const refused = intakeRefusal(dir) ?? runBundleRefusal(dir, "graph");
      if (refused !== undefined) {
        return {
          ok: false,
          code: refused.code,
          reason: refused.reason,
          message: refused.message,
          ...(refused.verb !== undefined ? { verb: refused.verb } : {}),
        };
      }
      const argv = runsResumeArgv(grun, ckpt, decision);
      // The job is checked again when it starts: deciding and resuming are both still
      // the caller's.
      return queue(
        ctx,
        entry,
        { kind: RUNS_RESUME_JOB_KIND, argv, needs: ["h.decision.resolve", "h.run.submit"] },
        cmd,
      );
    },
    promote: async ({ subject, cmd }) => {
      const move = moveArgv(subject);
      return queue(ctx, entry, { ...move, needs: ["h.deploy", "h.decision.resolve"] }, cmd);
    },
    preferSource: async (request) => {
      const done = await preferSide(request, {
        harness: { id: entry.id, dir: request.dir },
        now: ctx.deps.now,
      });
      const changed = done.ok && done.effects?.some((each) => each.status === "done");
      if (!done.ok || changed !== true) return done;
      const index = await indexEffectOf(ctx, { entry, dir: request.dir });
      return { ...done, effects: [...(done.effects ?? []), index] };
    },
  };
}

/** How an act ends, as its receipt records it. A job it queued moves the receipt itself. */
function settlementOf(answer: ActAnswer) {
  if (!answer.ok) {
    return {
      settle: { state: "rejected" as const, outcome: outcomeOf(answer.code) },
      value: answer,
    };
  }
  if (answer.job !== undefined) return { value: answer };
  const effects = answer.effects;
  return {
    settle: { state: "succeeded" as const, ...(effects !== undefined ? { effects } : {}) },
    value: answer,
  };
}

/** Whether this act settles a decision: a verdict on a request or a decision, or putting a request off. */
function decides(event: AttentionActionEvent, item: AttentionItem): boolean {
  const kind = item.source.kind;
  if (event === "resolved") return kind === "approval" || kind === "decision";
  return event === "deferred" && kind === "approval";
}

/** The act's refusal while a governed harness's own list of who may decide is not in place. */
const UNSYNCED_ACT: ActRefusal = {
  ok: false,
  code: "conflict",
  reason: APPROVERS_UNSYNCED.reason,
  message: APPROVERS_UNSYNCED.message,
  verb: APPROVERS_UNSYNCED.verb,
};

/** Plan, submit and answer one act, replays first. */
async function carriedOut(
  ctx: V1Context,
  entry: HangarHarnessEntry,
  event: AttentionActionEvent,
  find: ItemFinder,
  plan: (found: Found, request: ActRequest, deps: ActDeps) => ActPlan,
) {
  const dir = liveDirOr409(entry);
  const raw = ctx.params["ref"] ?? "";
  const command = { target: `home/harness/${entry.id}`, ledger: { harness: dir } } as const;
  const answerOf = (ref: string, state: AttentionItem["state"], extra: object = {}) => ({
    ref,
    harness: entry.id,
    event,
    state,
    ...extra,
  });
  const replay = await replayedCommand(ctx, command);
  if (replay !== undefined) {
    const id = raw.slice(raw.lastIndexOf("/") + 1);
    // What it did is on its receipt; the item is shown as it stands now.
    let state: AttentionItem["state"] = "resolved";
    try {
      state = (await find(ctx, raw)).item.state;
    } catch (err) {
      if (!(err instanceof V1Error) || !ATTENTION_ID_RE.test(id)) throw err;
    }
    return acceptedAnswer(replay, answerOf(attentionRef(id), state), dir);
  }
  const { item } = await find(ctx, raw);
  // An item is acted on in a harness it is about; anywhere else it is an item nobody has.
  if (item.harness !== entry.id && !(item.harnesses ?? []).includes(entry.id)) throw MISSING();
  const found: Found = { entry, dir, item };
  const expect = ctx.body["expect"];
  const planned = plan(
    found,
    {
      dir,
      item,
      actor: actorOf(ctx),
      via: ctx.via,
      ...(typeof expect === "string" ? { expect } : {}),
    },
    depsOf(ctx, entry),
  );
  if (!planned.ok) throw errorOf(dir, planned);
  const held = decides(event, item);
  const submitted = await submitCommand<ActAnswer>(ctx, {
    ...command,
    effect: async (receipt) =>
      settlementOf(
        held && !homeListInPlace(ctx.deps, entry, dir)
          ? UNSYNCED_ACT
          : await planned.run(receipt.id),
      ),
  });
  const answer = submitted.value;
  if (answer !== undefined && !answer.ok) throw errorOf(dir, answer, submitted.receipt);
  return acceptedAnswer(
    submitted,
    answerOf(item.ref, answer?.state ?? item.state, {
      ...(answer?.detail !== undefined ? { detail: answer.detail } : {}),
      ...(answer?.job !== undefined ? { job: answer.job } : {}),
    }),
    dir,
  );
}

const text = (ctx: V1Context, name: string): string | undefined => {
  const value = ctx.body[name];
  return typeof value === "string" ? value : undefined;
};

/** The handlers of everything a person does about an item. */
export function attentionActHandlers(find: ItemFinder): Readonly<Record<string, V1Handler>> {
  const on =
    (
      event: AttentionActionEvent,
      plan: (ctx: V1Context, found: Found, request: ActRequest, deps: ActDeps) => ActPlan,
    ): V1Handler =>
    async (ctx) =>
      carriedOut(ctx, harnessOf(ctx), event, find, (found, request, deps) =>
        plan(ctx, found, request, deps),
      );
  const noteOf = (ctx: V1Context) => {
    const note = text(ctx, "note");
    return note !== undefined ? { note } : {};
  };
  return {
    "attention.resolve": on("resolved", (ctx, found, request, deps) => {
      const choice = text(ctx, "choice") ?? "";
      const planned = planResolve({ ...request, choice, ...noteOf(ctx) }, deps);
      const permission = planned.ok ? extraPermission(ctx, found, choice) : undefined;
      if (permission !== undefined) requireOn(ctx, permission, found.entry.id);
      // A person resumes a paused run, as a person approves a deployment.
      if (
        planned.ok &&
        found.item.source.kind === "checkpoint" &&
        deps.decisions.principalOf(request.actor, request.dir).service === true
      ) {
        throw new V1Error({
          status: 403,
          code: "forbidden",
          reason: "service",
          message: "A person approves or rejects a paused run.",
        });
      }
      return planned;
    }),
    "attention.assign": on("assigned", (ctx, _found, request, deps) =>
      planAssign({ ...request, to: text(ctx, "to") ?? "" }, deps),
    ),
    "attention.unassign": on("unassigned", (_ctx, _found, request, deps) =>
      planUnassign(request, deps),
    ),
    "attention.defer": on("deferred", (ctx, _found, request, deps) =>
      planDefer(
        { ...request, until: text(ctx, "until") ?? "", reason: text(ctx, "reason") as DeferReason },
        deps,
      ),
    ),
    "attention.undefer": on("undeferred", (_ctx, _found, request, deps) =>
      planUndefer(request, deps),
    ),
    "attention.snooze": async (ctx) => {
      const entry = entryOf(ctx.deps, text(ctx, "harness"));
      // The row's permission is the caller's own preferences: the harness is checked here.
      if (entry === undefined || !ctx.access.canRead(entry.id)) throw MISSING();
      return carriedOut(ctx, entry, "snoozed", find, (_found, request, deps) =>
        planSnooze({ ...request, until: text(ctx, "until") ?? "" }, deps),
      );
    },
    "attention.dismiss": on("dismissed", (ctx, _found, request, deps) =>
      planDismiss(
        { ...request, reasonCode: text(ctx, "reasonCode") as DismissReason, ...noteOf(ctx) },
        deps,
      ),
    ),
    "attention.reopen": on("reopened", (ctx, _found, request, deps) =>
      planReopen({ ...request, ...noteOf(ctx) }, deps),
    ),
    "attention.acknowledge": on("acknowledged", (ctx, _found, request, deps) =>
      planAcknowledge({ ...request, ...noteOf(ctx) }, deps),
    ),
    "attention.messages.add": on("message", (ctx, _found, request, deps) =>
      planMessage({ ...request, text: text(ctx, "text") ?? "" }, deps),
    ),
    "attention.messages.list": async (ctx) => {
      const entry = harnessOf(ctx);
      const dir = liveDirOr409(entry);
      const { item } = await find(ctx, ctx.params["ref"] ?? "");
      if (item.harness !== entry.id && !(item.harnesses ?? []).includes(entry.id)) throw MISSING();
      const thread = listMessages(dir, idOfItem(item));
      const on = [{ id: entry.id, groups: entry.groups }];
      const people = peopleOf(
        ctx,
        thread.messages.map((m) => ({ id: m.by, on })),
      );
      return {
        status: 200,
        body: {
          ref: item.ref,
          items: thread.messages,
          ...(people.length > 0 ? { people } : {}),
          ...(thread.truncated
            ? {
                truncated: {
                  reason: "older_left_out",
                  verb: `crewhaus inbox show ${idOfItem(item)} --messages`,
                },
              }
            : {}),
          ...(thread.messages.length === 0
            ? { empty: { reason: "no-data", remedy: "No one has said anything here yet." } }
            : {}),
        },
        scrubDir: dir,
      };
    },
  };
}
