/**
 * Decisions through the API: the fold Home's approvals view uses, for the harnesses the
 * caller may read, and the three ways a person settles one, each a receipted command run
 * through the one decision service the CLI and the console use. A harness's decisions are
 * its tool approvals (`appr_`) and the merges and rollouts an owner's delegation rule may
 * decide (`dec_`): both kinds are read only in harnesses the caller may read, before
 * anything is counted. Every decided row says who decided in the server's words
 * (`decidedByText`): a delegated one names its rule and revision, a person's names the
 * person. The tool input is shown only to a caller who may read the harness's content. A
 * request of a conversation that used private profile notes, or of a run marked as having
 * read a person's records, is found and decided like any other, with its input left out for
 * a caller it is not released to (`requestShownOf`).
 * `?state=pending` keeps only what waits, before the page is cut. On a harness Home
 * governs, who may decide comes from Home's own access records, and a decision is made only
 * while the harness's own list of who may decide is in place. A stored actor id is served
 * only to a caller who may look people up. Resolving with `expect` checks the request's
 * state, or a prefix of its binding digest, first.
 */
import {
  type CommandReceipt,
  type ErrorCode,
  RECEIPT_VIA,
  effectiveDecisionState,
  isId,
  parseRef,
} from "@crewhaus/control-contract";
import {
  type ActionDecisionRow,
  type AgreementApprovalRow,
  type DeployQuorumRow,
  actionDecisionState,
  agreementApprovalState,
  deployQuorumState,
  readActionDecisions,
  readAgreementApprovals,
  readDeployQuorums,
} from "@crewhaus/control-records";
import { type DecisionActor, type ResolveAnswer, outcomeOf } from "@crewhaus/control-service";
import { approvalSettings } from "@crewhaus/creation-engine";
import type { HangarHarnessEntry } from "@crewhaus/harness-registry";
import { namedFromInside, readHarnessEnvFiles } from "@crewhaus/harness-supervisor";
import {
  type PendingApproval,
  containedSessionRoot,
  parseDeferUntil,
} from "@crewhaus/session-store";
import { permissionMessage } from "../access";
import { type InputShown, PEOPLE_HIDDEN, foldApprovals, inputShown } from "../approvals";
import { APPROVERS_UNSYNCED, homeListInPlace } from "../home-approvers";
import { maskDeep } from "../mask";
import { requestShownOf } from "../people-marks";
import type { V1Context, V1Handler } from "./context";
import { creationRootOf } from "./creation-sessions";
import { type DecidedByReader, decidedByReader } from "./decided-by";
import { V1Error } from "./errors";
import { fleetSnapshot } from "./lists";
import { entryOf, liveDirOf, visibleHarnesses } from "./resolve";
import { acceptedAnswer, notWritten, refusedRepeat, submitCommand } from "./submit";

const MAX_TTL = Number.MAX_SAFE_INTEGER;

/** The permission `decisions.resolve` asks for, on the harness the decision lives in. */
const RESOLVE_PERMISSION = "h.decision.resolve";

/** The door a decision came through, as a closed word: `unknown` for any other value. */
function viaOf(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  return {
    decidedVia: (RECEIPT_VIA as readonly unknown[]).includes(value) ? String(value) : "unknown",
  };
}

/**
 * A stored actor field as a reader may see it: a principal id, to a caller who may look
 * people up (`ids`); a local, system or any other actor, and every other caller, get none.
 */
function actorField(
  fields: Readonly<Record<string, unknown>>,
  name: string,
  ids: boolean,
): Record<string, string> {
  const value = fields[name];
  return ids && typeof value === "string" && isId("prn", value) ? { [name]: value } : {};
}

/** Whether this caller may see the principal ids a decision names: those who may look people up. */
export function idsShownTo(ctx: V1Context): boolean {
  return ctx.access.authorize("home.access.manage").allow;
}

/**
 * One tool approval as the API serves it. Who decided is `decidedByText`; a stored actor id
 * is served only to a caller who may look people up (`ids`), and only when it is a principal.
 * The input's own digest is served only beside the input. The record's own mark is never
 * served: a list's exit withholds the row that carries it.
 */
export function decisionView(
  record: PendingApproval,
  harness: string,
  shown: InputShown,
  now: number,
  ids: boolean,
  decidedByText?: string,
): Record<string, unknown> {
  const effective = effectiveDecisionState(record as never, null, now);
  const fields = record as unknown as Readonly<Record<string, unknown>>;
  const pick = (name: string) => (fields[name] === undefined ? {} : { [name]: fields[name] });
  const actor = (name: string) => actorField(fields, name, ids);
  return {
    id: record.id,
    createdAt: record.createdAt,
    ...pick("toolName"),
    ...(shown === "shown" ? { ...pick("inputHash"), input: maskDeep(record.input ?? null) } : {}),
    ...(shown === "no-content" ? { inputWithheld: true } : {}),
    ...(shown === "people" ? PEOPLE_HIDDEN : {}),
    ...pick("runId"),
    ...pick("sessionId"),
    ...pick("surface"),
    ...pick("decision"),
    ...pick("decidedAt"),
    ...pick("consumedAt"),
    ...pick("always"),
    ...actor("decidedByPrincipal"),
    ...viaOf(fields["decidedVia"]),
    ...pick("resolvedBy"),
    ...pick("delegation"),
    ...actor("appliedBy"),
    ...pick("supersededBy"),
    ...pick("expiresAt"),
    ...pick("deferredUntil"),
    ...pick("bindingDigest"),
    state: effective.state,
    ...(effective.overdue ? { overdue: true } : {}),
    ...(decidedByText !== undefined ? { decidedByText } : {}),
    harness,
    ref: `${harness}/decision/${record.id}`,
  };
}

/**
 * One merge or rollout decision as the API serves it: ids, classes, states and times only.
 * Stored actor ids follow `decisionView`'s rule.
 */
export function actionDecisionView(
  row: ActionDecisionRow,
  harness: string,
  now: number,
  ids: boolean,
  decidedByText?: string,
): Record<string, unknown> {
  const fields = row as unknown as Readonly<Record<string, unknown>>;
  const pick = (name: string) => (fields[name] === undefined ? {} : { [name]: fields[name] });
  const actor = (name: string) => actorField(fields, name, ids);
  return {
    id: row.id,
    kind: row.kind,
    createdAt: row.createdAt,
    actionClass: row.actionClass,
    requiredClass: row.requiredClass,
    subject: { ref: row.subject.ref, revision: row.subject.revision },
    expiresAt: row.expiresAt,
    ...actor("proposedBy"),
    ...pick("decision"),
    ...pick("decidedAt"),
    ...actor("decidedByPrincipal"),
    ...pick("resolvedBy"),
    ...pick("delegation"),
    ...actor("appliedBy"),
    ...pick("consumedAt"),
    ...pick("supersededBy"),
    ...pick("supersededReason"),
    state: actionDecisionState(row, now),
    ...(decidedByText !== undefined ? { decidedByText } : {}),
    harness,
    ref: `${harness}/decision/${row.id}`,
  };
}

/** The most action decisions one harness lists. */
export const ACTION_DECISIONS_CAP = 500;

/**
 * A protected environment's quorum as a decision: its id, its time, who may vote
 * (maintainer at least) and its state. The version it is about stays on its own item.
 */
export function quorumDecisionView(
  row: DeployQuorumRow,
  harness: string,
  now: number,
): Record<string, unknown> {
  return {
    id: row.id,
    kind: row.kind,
    createdAt: row.createdAt,
    requiredClass: "maintainer",
    expiresAt: row.expiresAt,
    ...(row.decision !== undefined ? { decision: row.decision } : {}),
    ...(row.decidedAt !== undefined ? { decidedAt: row.decidedAt } : {}),
    state: deployQuorumState(row, now),
    harness,
    ref: `${harness}/decision/${row.id}`,
  };
}

/**
 * What an agreement approval asks for, to a caller who may decide it and to nobody else:
 * each setting as it would be and as it is now, or why granting it would write nothing. The
 * stored row holds ids and digests only, so the words are read from the frozen settings.
 */
function settingsAsked(
  ctx: V1Context,
  entry: HangarHarnessEntry,
  dir: string,
  row: AgreementApprovalRow,
  now: number,
): Record<string, unknown> {
  const state = agreementApprovalState(row, now);
  if (state !== "pending" && state !== "granted") return {};
  if (
    !ctx.access.authorize(RESOLVE_PERMISSION, { harness: entry.id }).allow ||
    !ctx.deps.control.decisions.mayDecideAgreement(dir, actorOf(ctx))
  ) {
    return {};
  }
  // A new harness gets its list a moment after it is made: its owner is told, never left to
  // read the card as someone who may not decide, and is offered no choice that is refused.
  if (!homeListInPlace(ctx.deps, entry, dir)) {
    return {
      settingsUnavailable: `${APPROVERS_UNSYNCED.message} ${APPROVERS_UNSYNCED.remedy}`,
      undecidable: true,
    };
  }
  const read = approvalSettings(creationRootOf(ctx.deps.hangarRoot), row.subject, dir);
  if (read.state === "ready") return { settings: maskDeep(read.settings) };
  return read.state === "stale" ? { outOfDate: read.reason } : { settingsUnavailable: read.reason };
}

/**
 * A creator's settings that wait for the harness's owner: the session, which settings, and
 * the state. `asked` is what they say, given only for a caller who may decide the request
 * ({@link settingsAsked}); everyone else sees the ids.
 */
export function agreementDecisionView(
  row: AgreementApprovalRow,
  harness: string,
  now: number,
  ids: boolean,
  decidedByText?: string,
  asked: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  const fields = row as unknown as Readonly<Record<string, unknown>>;
  return {
    id: row.id,
    kind: row.kind,
    createdAt: row.createdAt,
    requiredClass: row.requiredClass,
    subject: { crs: row.subject.crs, rows: [...row.subject.rows], ...asked },
    bindingDigest: row.bindingDigest,
    expiresAt: row.expiresAt,
    ...actorField(fields, "proposedBy", ids),
    ...(row.decision !== undefined ? { decision: row.decision } : {}),
    ...(row.decidedAt !== undefined ? { decidedAt: row.decidedAt } : {}),
    ...actorField(fields, "decidedByPrincipal", ids),
    ...(row.consumedAt !== undefined ? { consumedAt: row.consumedAt } : {}),
    ...(row.supersededReason !== undefined ? { supersededReason: row.supersededReason } : {}),
    state: agreementApprovalState(row, now),
    ...(decidedByText !== undefined ? { decidedByText } : {}),
    harness,
    ref: `${harness}/decision/${row.id}`,
  };
}

/** One located decision: exactly one of its kinds is set. */
type Located = {
  readonly entry: HangarHarnessEntry;
  readonly dir: string;
} & (
  | {
      readonly record: PendingApproval;
      readonly action?: undefined;
      readonly agreement?: undefined;
    }
  | {
      readonly record?: undefined;
      readonly action: ActionDecisionRow;
      readonly agreement?: undefined;
    }
  | {
      readonly record?: undefined;
      readonly action?: undefined;
      readonly agreement: AgreementApprovalRow;
    }
);

/** A protected environment's quorum, found by id: served read-only, voted on in the inbox. */
type QuorumLocated = {
  readonly entry: HangarHarnessEntry;
  readonly dir: string;
  readonly quorum: DeployQuorumRow;
};

/** The decision's id, whichever kind it is. */
const idOf = (located: Located): string => {
  if (located.record !== undefined) return located.record.id;
  return located.action !== undefined ? located.action.id : located.agreement.id;
};

/** A harness's agreement approvals, newest first; empty when none or unreadable. */
function agreementsIn(dir: string): readonly AgreementApprovalRow[] {
  const read = readAgreementApprovals(dir);
  return read.state === "present" ? read.rows : [];
}

/**
 * A harness's decision that is no tool approval, by id, in the words and the revision
 * `refs.resolve` answers: a link opens every decision `decisions.get` serves.
 */
export function decisionRefIn(
  dir: string,
  id: string,
  now: number,
): { readonly rev: string; readonly summary: string } | undefined {
  const found = isId("dec", id) ? findIn(dir, id) : undefined;
  if (found === undefined || "record" in found) return undefined;
  if ("action" in found) {
    const { kind, subject } = found.action;
    const state = actionDecisionState(found.action, now);
    return { rev: `${state}:${subject.revision}`, summary: `A ${state} ${kind} decision` };
  }
  if ("agreement" in found) {
    const state = agreementApprovalState(found.agreement, now);
    return {
      rev: `${state}:${found.agreement.bindingDigest.slice(0, 19)}`,
      summary: `A ${state} request for a new harness's settings`,
    };
  }
  const state = deployQuorumState(found.quorum, now);
  return { rev: state, summary: `A ${state} vote on a deployment` };
}

/** A tool approval, a merge or rollout decision, or a quorum of one harness, by id. */
function findIn(
  dir: string,
  id: string,
):
  | { record: PendingApproval }
  | { action: ActionDecisionRow }
  | { agreement: AgreementApprovalRow }
  | { quorum: DeployQuorumRow }
  | undefined {
  if (isId("dec", id)) {
    const read = readActionDecisions(dir);
    const action = read.state === "present" ? read.rows.find((r) => r.id === id) : undefined;
    if (action !== undefined) return { action };
    const agreement = agreementsIn(dir).find((r) => r.id === id);
    if (agreement !== undefined) return { agreement };
    const quorums = readDeployQuorums(dir);
    const quorum = quorums.state === "present" ? quorums.rows.find((r) => r.id === id) : undefined;
    return quorum === undefined ? undefined : { quorum };
  }
  const record = foldApprovals(dir).approvals.find((a) => a.id === id);
  return record === undefined ? undefined : { record };
}

/** Whether each request's input is served to this caller, from one people check per harness. */
function inputShownTo(
  ctx: V1Context,
): (entry: Pick<HangarHarnessEntry, "id">, dir: string, record: PendingApproval) => InputShown {
  const shown = requestShownOf(ctx.deps, ctx.access);
  return ({ id }, dir, record) =>
    inputShown(record, ctx.access.canReadContent(id), () => shown({ id, dir }, record));
}

/** The answer for a decision this Home does not have, or the caller may not find. */
const MISSING = () =>
  new V1Error({
    status: 404,
    code: "not_found",
    reason: "decision_unknown",
    message: "No decision has that ref here.",
  });

/** What deciding a quorum here answers: its vote is cast on its item in the inbox. */
const VOTE_IN_INBOX = (located: QuorumLocated) =>
  new V1Error({
    status: 409,
    code: "conflict",
    reason: "vote_in_inbox",
    message:
      "This is a vote on a deployment to a protected environment. Vote on it in the inbox, where its version and environment are shown.",
    remedy: `Open ${inboxHrefOf(located.entry.id)} and vote there, or run \`crewhaus inbox\`.`,
  });

/** The inbox, filtered to one harness's deployment votes. */
export function inboxHrefOf(harness: string): string {
  return `/#/home/needs-you?harness=${encodeURIComponent(harness)}&kind=deploy-approval`;
}

/**
 * The decision `{ref}` names, to act on: a quorum answers 409 `vote_in_inbox`, since its
 * vote is cast on its item in the inbox.
 */
function locate(ctx: V1Context): Located {
  const found = locateAny(ctx);
  if ("quorum" in found) throw VOTE_IN_INBOX(found);
  return found;
}

/**
 * The decision `{ref}` names, in a harness the caller may read. A bare id is looked up
 * only in the harness `?harness=` names; without one it is 422 `harness_needed` with the
 * candidates the caller may read, never a guess, so every decision is acted on in the
 * harness the request named. Whom a request is about changes what is served of it, never
 * whether it is found.
 */
function locateAny(ctx: V1Context): Located | QuorumLocated {
  const raw = ctx.params["ref"] ?? "";
  const parsed = parseRef(raw);
  const lookIn = (
    entry: HangarHarnessEntry | undefined,
    id: string,
  ): Located | QuorumLocated | undefined => {
    const dir = entry === undefined ? undefined : liveDirOf(entry);
    if (entry === undefined || dir === undefined || !ctx.access.canRead(entry.id)) return undefined;
    const found = findIn(dir, id);
    if (found === undefined) return undefined;
    if ("record" in found) return { entry, dir, record: found.record };
    if ("quorum" in found) return { entry, dir, quorum: found.quorum };
    if ("agreement" in found) return { entry, dir, agreement: found.agreement };
    return { entry, dir, action: found.action };
  };
  if (!("error" in parsed)) {
    if (parsed.kind !== "decision") throw MISSING();
    const found = lookIn(entryOf(ctx.deps, parsed.scope), parsed.id);
    if (found === undefined) throw MISSING();
    return found;
  }
  const hint = ctx.query["harness"];
  if (hint !== undefined) {
    const found = lookIn(entryOf(ctx.deps, hint), raw);
    if (found === undefined) throw MISSING();
    return found;
  }
  const found = visibleHarnesses(ctx.deps)
    .map((entry) => lookIn(entry, raw))
    .filter((f): f is Located | QuorumLocated => f !== undefined);
  throw new V1Error({
    status: 422,
    code: "invalid",
    reason: "harness_needed",
    message: "Say which harness with ?harness=, or name the decision as <harness>/decision/<id>.",
    details: {
      candidates: found.map((f) => ({
        kind: "decision",
        ref: `${f.entry.id}/decision/${raw}`,
        href: `/#/i/${f.entry.id}/decision/${raw}`,
      })),
    },
  });
}

/**
 * The located decision as the API serves it, with who decided it. Whether its input may be
 * read is asked here, so an answer to a command is checked after the command ran.
 */
function viewOf(
  ctx: V1Context,
  located: Located,
  who: DecidedByReader,
  record?: PendingApproval | ActionDecisionRow | AgreementApprovalRow,
): Record<string, unknown> {
  const now = ctx.deps.now();
  const { entry, dir } = located;
  const ids = idsShownTo(ctx);
  if (located.agreement !== undefined) {
    const row = (record as AgreementApprovalRow | undefined) ?? located.agreement;
    const asked = settingsAsked(ctx, entry, dir, row, now);
    return agreementDecisionView(row, entry.id, now, ids, who.textOf(entry, dir, row), asked);
  }
  if (located.action !== undefined) {
    const row = (record as ActionDecisionRow | undefined) ?? located.action;
    return actionDecisionView(row, entry.id, now, ids, who.textOf(entry, dir, row));
  }
  const row = (record as PendingApproval | undefined) ?? located.record;
  return decisionView(
    row,
    entry.id,
    inputShownTo(ctx)(entry, dir, row),
    now,
    ids,
    who.textOf(entry, dir, row as never),
  );
}

/** The caller as the decision service judges them. */
export function actorOf(ctx: V1Context): DecisionActor {
  const caller = ctx.access.caller;
  return {
    kind: "principal",
    principal: caller.principal,
    ...(caller.via === "service" ? { service: true as const } : {}),
    display: caller.principal,
  };
}

/** The harness's session root when it lies inside the harness, else `undefined`. */
function sessionRootOf(dir: string): string | undefined {
  return containedSessionRoot(dir, readHarnessEnvFiles(dir).vars);
}

/** A decision in a sessions folder outside its harness: nothing is decided, and it answers 404. */
const UNREACHABLE: Settled = { outcome: "not-found", record: null };

/**
 * One row of the list before the page is cut. A request's view is made only when the row is
 * served: whether its input may be read can take its conversation's whole transcript.
 */
type Listed = {
  readonly state: unknown;
  readonly createdAt: string;
  readonly view: () => Record<string, unknown>;
};

const list: V1Handler = async (ctx) => {
  const limit = ctx.query["limit"] === undefined ? 50 : Number(ctx.query["limit"]);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500 || ctx.query["cursor"] !== undefined) {
    throw new V1Error({
      status: 400,
      code: "invalid",
      reason: ctx.query["cursor"] !== undefined ? "cursor" : "limit",
      message: "limit is 1 to 500; this list is one page and takes no cursor.",
    });
  }
  const wanted = ctx.query["state"];
  if (wanted !== undefined && wanted !== "pending") {
    throw new V1Error({
      status: 400,
      code: "invalid",
      reason: "state",
      message: "state is pending, or left out for every state.",
    });
  }
  const now = ctx.deps.now();
  const who = decidedByReader(ctx);
  const ids = idsShownTo(ctx);
  // One harness when the query names one the caller may read; a harness the caller may not
  // read answers as one with nothing pending, never a refusal that says it exists.
  const hint = ctx.query["harness"];
  const named = hint === undefined ? undefined : entryOf(ctx.deps, hint);
  const harnesses = visibleHarnesses(ctx.deps).filter(
    (entry) => hint === undefined || entry.id === named?.id,
  );
  const rows: Listed[] = [];
  const built = (view: Record<string, unknown>): Listed => ({
    state: view["state"],
    createdAt: String(view["createdAt"]),
    view: () => view,
  });
  const cut: string[] = [];
  const unreachable: string[] = [];
  /** Harnesses whose decisions or quorums record cannot be read: a different cause and fix. */
  const unreadable: string[] = [];
  const shownTo = inputShownTo(ctx);
  for (const entry of harnesses) {
    const dir = liveDirOf(entry);
    if (dir === undefined) continue;
    const folded = foldApprovals(dir);
    if (folded.truncated) cut.push(entry.id);
    if (folded.unreachable === true) unreachable.push(entry.id);
    for (const record of folded.approvals) {
      rows.push({
        state: effectiveDecisionState(record as never, null, now).state,
        createdAt: String(record.createdAt),
        view: () => {
          const shown = shownTo(entry, dir, record);
          const text = who.textOf(entry, dir, record as never);
          return decisionView(record, entry.id, shown, now, ids, text);
        },
      });
    }
    const actions = readActionDecisions(dir);
    // A ledger that cannot be read is named, so a short list never reads as complete.
    if (actions.state === "unreadable") unreadable.push(entry.id);
    if (actions.state === "present") {
      // Newest first, at most a cap per harness; a capped harness is named.
      const newest = [...actions.rows].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      if (newest.length > ACTION_DECISIONS_CAP) cut.push(entry.id);
      for (const row of newest.slice(0, ACTION_DECISIONS_CAP)) {
        rows.push(built(actionDecisionView(row, entry.id, now, ids, who.textOf(entry, dir, row))));
      }
    }
    // So is a request to the owner for settings a creator chose.
    const agreements = readAgreementApprovals(dir);
    if (agreements.state === "unreadable" && !unreadable.includes(entry.id)) {
      unreadable.push(entry.id);
    }
    for (const row of agreementsIn(dir)) {
      const asked = settingsAsked(ctx, entry, dir, row, now);
      const text = who.textOf(entry, dir, row);
      rows.push(built(agreementDecisionView(row, entry.id, now, ids, text, asked)));
    }
    // A protected environment's quorum that waits for a vote is a decision that waits too.
    const quorums = readDeployQuorums(dir);
    if (quorums.state === "unreadable" && !unreadable.includes(entry.id)) {
      unreadable.push(entry.id);
    }
    if (quorums.state === "present") {
      for (const row of quorums.rows) {
        rows.push(built(quorumDecisionView(row, entry.id, now)));
      }
    }
  }
  // Only what waits, when asked, before the page is cut: an older request is never lost
  // behind newer settled ones.
  const kept = wanted === undefined ? rows : rows.filter((row) => row.state === wanted);
  kept.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  const items = kept.slice(0, limit).map((row) => row.view());
  const read = ctx.deps.home.signIn.snapshot();
  return {
    status: 200,
    body: {
      items,
      snapshotAt: fleetSnapshot(read.state === "present" ? read.snapshot.epoch : 0),
      ...(kept.length > limit || cut.length > 0
        ? {
            truncated: {
              reason: kept.length > limit ? "page_limit" : "harness_capped",
              verb: "crewhaus approvals list",
            },
          }
        : {}),
      // The harnesses whose approvals were capped, by id, so a short list names them.
      ...(cut.length > 0 ? { truncatedHarnesses: cut } : {}),
      // Named whether or not anything is listed, so a short list never reads as complete.
      ...(unreachable.length > 0 ? { unreachable } : {}),
      // A harness whose decisions record is damaged: named apart, with its own fix.
      ...(unreadable.length > 0 ? { unreadable } : {}),
      ...(items.length === 0
        ? {
            empty:
              unreachable.length > 0
                ? {
                    reason: "unreachable",
                    remedy:
                      "A harness keeps its sessions folder outside its own folder, so Home shows no decisions from it. Keep the sessions folder inside the harness folder.",
                  }
                : unreadable.length > 0
                  ? {
                      reason: "unreachable",
                      remedy:
                        "A harness's decisions record cannot be read, so Home shows no decisions from it. Run `crewhaus doctor` in that harness.",
                    }
                  : { reason: "no-data", remedy: "Nothing is waiting for a decision." },
          }
        : {}),
    },
  };
};

const get: V1Handler = async (ctx) => {
  const located = locateAny(ctx);
  // A quorum is served as the list shows it, read-only, with where its vote is cast.
  if ("quorum" in located) {
    return {
      status: 200,
      body: {
        ...quorumDecisionView(located.quorum, located.entry.id, ctx.deps.now()),
        voteAt: inboxHrefOf(located.entry.id),
      },
      scrubDir: located.dir,
    };
  }
  return {
    status: 200,
    body: viewOf(ctx, located, decidedByReader(ctx)),
    scrubDir: located.dir,
  };
};

/** How a decision ends, as its receipt records it. */
function settleOf(outcome: Settled["outcome"]) {
  const rejected = (code: ErrorCode) => ({ state: "rejected" as const, outcome: outcomeOf(code) });
  switch (outcome) {
    case "decided":
    case "superseded":
    case "deferred":
      return { state: "succeeded" as const };
    case "forbidden":
      return rejected("forbidden");
    case "not-found":
      return rejected("not_found");
    case "invalid":
      return rejected("invalid");
    case "expired":
      return rejected("precondition_failed");
    case "stale":
    case "unsynced":
      return rejected("conflict");
    case "unavailable":
      return { state: "failed" as const, outcome: outcomeOf("unavailable") };
    case "already-decided":
      return rejected("already_decided");
  }
}

/** A refused decision, in the API's words; the receipt that recorded it rides along. */
function refusalOf(
  outcome: Settled["outcome"],
  located: Located,
  answer: Settled,
  receipt: CommandReceipt,
  who: DecidedByReader,
): V1Error {
  const details = { receipt };
  switch (outcome) {
    case "forbidden":
      return new V1Error({
        status: 403,
        code: "forbidden",
        reason: "decider",
        message: answer.reason ?? "You may not decide this request.",
        details,
      });
    case "not-found":
      return new V1Error({
        status: 404,
        code: "not_found",
        reason: "decision_unknown",
        message: "No such decision.",
        details,
      });
    case "unsynced":
      return new V1Error({
        status: 409,
        code: "conflict",
        reason: APPROVERS_UNSYNCED.reason,
        message: APPROVERS_UNSYNCED.message,
        remedy: APPROVERS_UNSYNCED.remedy,
        details,
      });
    case "invalid":
      return new V1Error({
        status: 400,
        code: "invalid",
        reason: "invalid",
        message: answer.reason ?? "Not valid.",
        details,
      });
    case "unavailable":
      return notWritten(
        namedFromInside(located.dir, answer.reason ?? "This could not be written now."),
        receipt,
      );
    case "stale":
      return new V1Error({
        status: 409,
        code: "conflict",
        reason: "out_of_date",
        message: answer.reason ?? "This changed meanwhile. Read it again.",
        details,
      });
    case "expired":
      return new V1Error({
        status: 412,
        code: "precondition_failed",
        reason: "expired",
        message: "This request has expired.",
        current: { state: "expired" },
        details,
      });
    case "decided":
    case "superseded":
    case "deferred":
    case "already-decided": {
      const winner: PendingApproval | ActionDecisionRow | AgreementApprovalRow | undefined =
        located.agreement !== undefined
          ? (answer.agreement ?? located.agreement)
          : located.action !== undefined
            ? (answer.actionDecision ?? located.action)
            : (answer.winner ?? answer.record ?? located.record);
      const fields = winner as unknown as Readonly<Record<string, unknown>>;
      const text = who.textOf(located.entry, located.dir, winner as never);
      return new V1Error({
        status: 409,
        code: "already_decided",
        reason: "already_decided",
        message: "This request was already settled.",
        current: {
          state:
            located.agreement !== undefined
              ? agreementApprovalState(winner as AgreementApprovalRow, Date.now())
              : located.action !== undefined
                ? actionDecisionState(winner as ActionDecisionRow, Date.now())
                : effectiveDecisionState(winner as never, null, Date.now()).state,
          ...(fields["decision"] !== undefined ? { decision: fields["decision"] } : {}),
          ...(fields["decidedAt"] !== undefined ? { decidedAt: fields["decidedAt"] } : {}),
          ...(fields["decidedVia"] !== undefined
            ? { surface: viaOf(fields["decidedVia"])["decidedVia"] }
            : {}),
          ...(fields["supersededBy"] !== undefined ? { supersededBy: fields["supersededBy"] } : {}),
          ...(text !== undefined ? { decidedByText: text } : {}),
        },
        details,
      });
    }
  }
}

/** A decision on a governed harness whose list of who may decide is not in place. */
const UNSYNCED: Settled = { outcome: "unsynced", record: null };

type Settled = {
  readonly outcome: ResolveAnswer["outcome"] | "superseded" | "deferred" | "unsynced";
  readonly record: PendingApproval | null;
  readonly reason?: string;
  readonly winner?: PendingApproval;
  /** The merge or rollout decision as it now stands. */
  readonly actionDecision?: ActionDecisionRow;
  /** The agreement approval as it now stands. */
  readonly agreement?: AgreementApprovalRow;
};

function decisionCommand(
  run: (ctx: V1Context, located: Located) => Promise<Settled>,
  check?: (ctx: V1Context, located: Located) => void,
): V1Handler {
  return async (ctx) => {
    const located = locate(ctx);
    // The row's permission, on the harness the decision lives in, before anything is written.
    const verdict = ctx.access.authorize(ctx.op.permission, { harness: located.entry.id });
    if (!verdict.allow) {
      throw new V1Error({
        status: 403,
        code: "forbidden",
        reason: "permission",
        message: permissionMessage(ctx.op.permission, "harness"),
        needs: ctx.op.permission,
        role: verdict.role,
      });
    }
    check?.(ctx, located);
    const submitted = await submitCommand<Settled>(ctx, {
      target: `${located.entry.id}/decision/${idOf(located)}`,
      ledger: { harness: located.dir },
      effect: async () => {
        const answer = homeListInPlace(ctx.deps, located.entry, located.dir)
          ? await run(ctx, located)
          : UNSYNCED;
        return { settle: settleOf(answer.outcome), value: answer };
      },
    });
    const repeat = submitted.replayed ? refusedRepeat(submitted.receipt) : undefined;
    if (repeat !== undefined) throw repeat;
    const answer = submitted.value;
    const who = decidedByReader(ctx);
    if (answer !== undefined && settleOf(answer.outcome).state !== "succeeded") {
      throw refusalOf(answer.outcome, located, answer, submitted.receipt, who);
    }
    const now =
      located.agreement !== undefined
        ? (answer?.agreement ?? located.agreement)
        : located.action !== undefined
          ? (answer?.actionDecision ?? located.action)
          : (answer?.record ?? located.record);
    return acceptedAnswer(
      submitted,
      {
        decision: viewOf(ctx, located, who, now),
        ...(answer !== undefined && "fresh" in answer && answer.fresh !== undefined
          ? {
              fresh: decisionView(
                answer.fresh as PendingApproval,
                located.entry.id,
                inputShownTo(ctx)(located.entry, located.dir, answer.fresh as PendingApproval),
                ctx.deps.now(),
                idsShownTo(ctx),
              ),
            }
          : {}),
      },
      located.dir,
    );
  };
}

/** `expect`: the request's state now, or a prefix of its binding digest. */
function checkExpect(ctx: V1Context, located: Located): void {
  const expect = ctx.body["expect"];
  if (typeof expect !== "string") return;
  const state =
    located.agreement !== undefined
      ? agreementApprovalState(located.agreement, ctx.deps.now())
      : located.action !== undefined
        ? actionDecisionState(located.action, ctx.deps.now())
        : effectiveDecisionState(located.record as never, null, ctx.deps.now()).state;
  const digest = located.agreement?.bindingDigest ?? located.record?.bindingDigest;
  const holds = expect === state || (typeof digest === "string" && digest.startsWith(expect));
  if (!holds) {
    throw new V1Error({
      status: 412,
      code: "precondition_failed",
      reason: "expect",
      message: "This request has changed since you read it. Read it again, then decide.",
      current: {
        state,
        ...(typeof digest === "string" ? { bindingDigest: digest } : {}),
      },
    });
  }
}

const resolve = decisionCommand(async (ctx, located) => {
  // Only a tool approval is kept beside the harness's sessions.
  const rootDir =
    sessionRootOf(located.dir) ?? (located.record === undefined ? located.dir : undefined);
  if (rootDir === undefined) return UNREACHABLE;
  return ctx.deps.control.decisions.resolve({
    harnessDir: located.dir,
    rootDir,
    ref: idOf(located),
    choice: ctx.body["choice"] === "grant" ? "grant" : "deny",
    actor: actorOf(ctx),
    via: ctx.via,
    ttlDays: MAX_TTL,
  });
}, checkExpect);

/** Only a tool approval is deferred or superseded: refused before a receipt is written. */
function grantOrDenyOnly(_ctx: V1Context, located: Located): void {
  if (located.record !== undefined) return;
  throw new V1Error({
    status: 422,
    code: "invalid",
    reason: "grant_or_deny",
    message:
      located.agreement !== undefined
        ? "This request is granted or denied; it is not deferred or superseded."
        : "A merge or rollout decision is granted or denied; it is not deferred or superseded.",
  });
}

const supersede = decisionCommand(async (ctx, located) => {
  const rootDir = sessionRootOf(located.dir);
  if (rootDir === undefined) return UNREACHABLE;
  return ctx.deps.control.decisions.supersede({
    harnessDir: located.dir,
    rootDir,
    ref: idOf(located),
    reason: String(ctx.body["reason"]),
    actor: actorOf(ctx),
    via: ctx.via,
  });
}, grantOrDenyOnly);

const defer = decisionCommand(
  async (ctx, located) => {
    const rootDir = sessionRootOf(located.dir);
    if (rootDir === undefined) return UNREACHABLE;
    return ctx.deps.control.decisions.defer({
      harnessDir: located.dir,
      rootDir,
      ref: idOf(located),
      until: String(ctx.body["until"]),
      reason: String(ctx.body["reason"]),
      actor: actorOf(ctx),
      via: ctx.via,
    });
  },
  (ctx, located) => {
    grantOrDenyOnly(ctx, located);
    const when = parseDeferUntil(String(ctx.body["until"]), ctx.deps.now());
    if (typeof when === "string") {
      throw new V1Error({ status: 400, code: "invalid", reason: "until", message: when });
    }
  },
);

export const DECISION_HANDLERS: Readonly<Record<string, V1Handler>> = {
  "decisions.list": list,
  "decisions.get": get,
  "decisions.resolve": resolve,
  "decisions.supersede": supersede,
  "decisions.defer": defer,
};
