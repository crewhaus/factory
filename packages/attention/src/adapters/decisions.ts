/**
 * `dec_` decisions: requests to the owner for a standing rule or a delegation, change
 * adoptions, the decisions a delegation rule may settle (a merge, a rollout), and a
 * protected environment's quorum (which, once met, waits for the move it allows), and the
 * owner's approval of what a creator chose. The
 * ledger is folded line by line into each decision's newest row; an item's state is the
 * decision's own (`effectiveDecisionState`). A kind no row of the attention vocabulary
 * claims yet is a `decision` item with its decision kind as a param.
 */
import {
  AGREEMENT_APPROVAL_KIND,
  type AttentionChoice,
  type AttentionKind,
  type AttentionText,
  DELEGABLE_DECISION_KINDS,
  DELEGATION_ACTIONS,
  DEPLOY_QUORUM_KIND,
  type DecisionClass,
  type DecisionRecordView,
  type DelegationLogLine,
  type DeployQuorumSubject,
  ENVIRONMENT_NAME_RE,
  IF_UNANSWERED,
  MACHINES,
  SPEC_NAME_RE,
  SPEC_REVISION_RE,
  SPEC_VERSION_RE,
  type WorkNotMerged,
  isId,
} from "@crewhaus/control-contract";
import {
  type ActionDecisionRow,
  decisionsLedger,
  movedSince,
  readActionDecisions,
  readDelegationLog,
  readDeployments,
  refusingGateOf,
} from "@crewhaus/control-records";
import { attIdOf } from "../ids";
import { classOf, decideChoice, draftItem, msOf, timeOf, twinOf, viaOf } from "../items";
import { effectiveAttentionState } from "../lifecycle";
import type {
  AttentionModel,
  DecisionFact,
  Drafted,
  HarnessFacts,
  ItemContext,
  MetricDecision,
} from "../types";

/** A settled decision stays listable (with `state=all`) this long. */
const SETTLED_KEPT_MS = 30 * 86_400_000;

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const obj = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;

/** What a decision's kind may be: a lowercase word, so no message or path fits. */
const DECISION_KIND_RE = /^[a-z][a-z0-9-]{0,63}$/;

/**
 * The kinds the decision ledger's writers mint. A row of any other kind is a decision of
 * kind `other`: it is listed, and its own word reaches no item and no metric.
 */
export const MINTED_DECISION_KINDS: readonly string[] = Object.freeze([
  "standing-rule-proposal",
  "change-adoption",
  ...DELEGABLE_DECISION_KINDS,
  DEPLOY_QUORUM_KIND,
  AGREEMENT_APPROVAL_KIND,
]);

/** A ledger row's kind as the inbox keeps it. */
export function mintedKindOf(kind: string): string {
  return MINTED_DECISION_KINDS.includes(kind) ? kind : "other";
}

const oneOf = (list: readonly string[], value: unknown): string | undefined =>
  typeof value === "string" && list.includes(value) ? value : undefined;

/**
 * A decisions-ledger row as the inbox keeps it, or `undefined` when it is not one (its
 * creation time included). A kind no writer mints reads `other`; a rule kind, a delegation
 * action or a fallback outside its closed list, and a time that is not one, is left out;
 * a door outside the closed list reads `unknown`.
 */
export function decisionFactOf(
  record: Readonly<Record<string, unknown>>,
): DecisionFact | undefined {
  const id = record["id"];
  const kind = str(record["kind"]);
  const state = str(record["state"]);
  const createdAt = timeOf(record["createdAt"]);
  if (
    !isId("dec", id) ||
    kind === undefined ||
    !DECISION_KIND_RE.test(kind) ||
    state === undefined ||
    createdAt === undefined
  ) {
    return undefined;
  }
  const terms = obj(record["terms"]);
  const subject = obj(record["subject"]);
  const time = (name: string) =>
    timeOf(record[name]) === undefined ? {} : { [name]: record[name] };
  const via = viaOf(record["decidedVia"]);
  const ruleKind = oneOf(["allow", "delegate"], terms?.["ruleKind"]);
  const action = oneOf(DELEGATION_ACTIONS, terms?.["action"]);
  const ifUnanswered = oneOf(IF_UNANSWERED, record["ifUnanswered"]);
  const chg = str(subject?.["chg"]);
  const work = str(subject?.["ref"]);
  const quorum = kind === DEPLOY_QUORUM_KIND ? quorumOf(subject) : undefined;
  return {
    id: id as string,
    ...(Number.isSafeInteger(record["gen"]) ? { gen: record["gen"] } : {}),
    // A quorum that names no version that fits a command is a decision of no known kind.
    kind: kind === DEPLOY_QUORUM_KIND && quorum === undefined ? "other" : mintedKindOf(kind),
    state,
    createdAt,
    ...time("expiresAt"),
    ...(record["requiredClass"] !== undefined
      ? { requiredClass: classOf(record["requiredClass"]) }
      : {}),
    ...(record["decision"] === "grant" || record["decision"] === "deny"
      ? { decision: record["decision"] }
      : {}),
    ...time("decidedAt"),
    ...(via !== undefined ? { decidedVia: via } : {}),
    ...(record["resolvedBy"] === "policy" || record["resolvedBy"] === "delegation"
      ? { resolvedBy: record["resolvedBy"] }
      : {}),
    ...time("consumedAt"),
    ...time("supersededAt"),
    ...time("expiredAt"),
    ...time("deferredUntil"),
    ...(ifUnanswered !== undefined ? { ifUnanswered } : {}),
    ...(ruleKind !== undefined ? { ruleKind } : {}),
    ...(ruleKind === "delegate" && action !== undefined ? { delegationAction: action } : {}),
    ...(chg !== undefined && isId("chg", chg) ? { chg } : {}),
    ...(quorum !== undefined ? { quorum } : {}),
    ...(kind === "merge" && work !== undefined && WORK_SUBJECT_RE.test(work)
      ? { subject: work }
      : {}),
  } as DecisionFact;
}

/** A merge's subject: a work item ref, and nothing else. */
const WORK_SUBJECT_RE = /^hrn_[0-9a-z]{16}\/work\/wi_[0-9a-z]{26}$/i;

/** A quorum's subject when every part of it fits its grammar. */
function quorumOf(
  subject: Readonly<Record<string, unknown>> | undefined,
): DeployQuorumSubject | undefined {
  const fits = (name: string, re: RegExp): string | undefined => {
    const value = subject?.[name];
    return typeof value === "string" && re.test(value) ? value : undefined;
  };
  const spec = fits("spec", SPEC_NAME_RE);
  const environment = fits("environment", ENVIRONMENT_NAME_RE);
  const version = fits("version", SPEC_VERSION_RE);
  const specHash = fits("specHash", SPEC_REVISION_RE);
  return spec !== undefined &&
    environment !== undefined &&
    version !== undefined &&
    specHash !== undefined
    ? { spec, environment, version, specHash }
    : undefined;
}

/** A kept fact held to the grammars a fresh read holds it to, or `undefined`. */
export function closedDecisionFact(fact: DecisionFact): DecisionFact | undefined {
  if (!isId("dec", fact.id) || timeOf(fact.createdAt) === undefined) return undefined;
  const { decidedVia, resolvedBy, ...rest } = fact;
  const out: Record<string, unknown> = { ...rest, kind: mintedKindOf(fact.kind) };
  for (const name of [
    "expiresAt",
    "decidedAt",
    "consumedAt",
    "supersededAt",
    "expiredAt",
    "deferredUntil",
  ]) {
    if (out[name] !== undefined && timeOf(out[name]) === undefined) {
      Reflect.deleteProperty(out, name);
    }
  }
  const via = viaOf(decidedVia);
  return {
    ...out,
    ...(via !== undefined ? { decidedVia: via } : {}),
    ...(resolvedBy === "policy" || resolvedBy === "delegation" ? { resolvedBy } : {}),
  } as DecisionFact;
}

/** Fold one ledger line into the model: the newest row of each decision wins. */
export function foldDecisionLine(
  state: AttentionModel,
  record: Readonly<Record<string, unknown>>,
): AttentionModel {
  const fact = decisionFactOf(record);
  if (fact === undefined) return state;
  state.decisions[fact.id] = fact;
  return state;
}

/**
 * The model with each decision as its newest move leaves it, also while that move has no line yet:
 * the lines the model is folded from are all a saved one holds. Answers `model` itself when none
 * has moved since.
 */
export function withStandingDecisions(model: AttentionModel, dir: string): AttentionModel {
  const mayMove = Object.values(model.decisions).filter((fact) => !SETTLED_STATES.has(fact.state));
  const moved = movedSince(
    decisionsLedger(dir),
    mayMove.map((fact) => [fact.id, fact.gen ?? 0]),
  );
  if (moved.size === 0) return model;
  const decisions = { ...model.decisions };
  for (const [id, record] of moved) {
    const fact = decisionFactOf(record);
    if (fact !== undefined) decisions[id] = fact;
  }
  return { ...model, decisions };
}

/** The states no decision moves on from. */
const SETTLED_STATES: ReadonlySet<string> = new Set(MACHINES.decision.terminal);

/** The item kind a decision is. */
export function decisionKindOf(fact: Pick<DecisionFact, "kind">): AttentionKind {
  if (fact.kind === "standing-rule-proposal") return "standing-rule-proposal";
  if (fact.kind === "change-adoption") return "quality-adoption";
  if (fact.kind === DEPLOY_QUORUM_KIND) return "deploy-approval";
  if (fact.kind === "merge") return "merge-ready";
  return "decision";
}

function viewOf(fact: DecisionFact): DecisionRecordView {
  return {
    id: fact.id,
    createdAt: fact.createdAt,
    ...(fact.decision !== undefined ? { decision: fact.decision } : {}),
    ...(fact.decidedAt !== undefined ? { decidedAt: fact.decidedAt } : {}),
    ...(fact.decidedVia !== undefined ? { decidedVia: fact.decidedVia } : {}),
    ...(fact.consumedAt !== undefined || fact.state === "consumed"
      ? { consumedAt: fact.consumedAt ?? fact.decidedAt ?? fact.createdAt }
      : {}),
    ...(fact.supersededAt !== undefined || fact.state === "superseded"
      ? { supersededBy: "superseded" }
      : {}),
    ...(fact.expiredAt !== undefined || fact.state === "expired"
      ? { expiredAt: fact.expiredAt ?? fact.createdAt }
      : {}),
    ...(fact.expiresAt !== undefined ? { expiresAt: fact.expiresAt } : {}),
    ...(fact.deferredUntil !== undefined ? { deferredUntil: fact.deferredUntil } : {}),
    ...(fact.ifUnanswered !== undefined ? { ifUnanswered: fact.ifUnanswered as never } : {}),
    ...(fact.resolvedBy === "policy" || fact.resolvedBy === "delegation"
      ? { resolvedBy: fact.resolvedBy }
      : {}),
  };
}

function choicesOf(fact: DecisionFact, harness: string, needs: DecisionClass): AttentionChoice[] {
  const att = attIdOf(harness, decisionKindOf(fact), `dec:${fact.id}`);
  const decides = (ids: readonly string[]) => ids.map((id) => decideChoice(att, id, needs));
  if (fact.kind === "standing-rule-proposal" && fact.ruleKind === "delegate") {
    const cliTwin =
      fact.delegationAction === undefined
        ? undefined
        : twinOf(DELEGATIONS_PREVIEW, { delegationAction: fact.delegationAction, hrn: harness });
    // A rule is turned on from its consequences page; refusing the request is decided here.
    return [
      cliTwin !== undefined
        ? { id: "review", needs, cliTwin }
        : {
            id: "review",
            needs,
            cliTwin: null,
            nullReason: "This request names no action a rule may cover, so nothing can preview it.",
          },
      ...decides(["deny"]),
    ];
  }
  if (fact.kind === "standing-rule-proposal") return decides(["grant", "deny"]);
  if (fact.kind === AGREEMENT_APPROVAL_KIND) {
    // A grant is made where the settings are shown; refusing them is decided here. One that
    // was granted and not written yet can only be granted again.
    return [
      {
        id: "review",
        needs,
        cliTwin: null,
        nullReason: `Run \`crewhaus approvals show ${fact.id}\` in the harness's folder.`,
      },
      ...decides(fact.state === "granted" ? [] : ["deny"]),
    ];
  }
  if (fact.kind === "change-adoption") {
    return [
      ...decides(["grant", "deny"]),
      {
        id: "adopt",
        needs,
        cliTwin: null,
        nullReason:
          fact.chg !== undefined
            ? `Review the change first: \`crewhaus changes show ${fact.chg}\`.`
            : "Review the change in Home.",
      },
    ];
  }
  if (fact.kind === DEPLOY_QUORUM_KIND) {
    if (fact.state === "granted") return [promoteChoice(fact, needs)];
    return decides(["approve", "deny"]);
  }
  // A pull request ready to merge: merged now, or not yet.
  if (fact.kind === "merge") return decides(["merge", "not-yet"]);
  // A kind no writer mints is settled by no one here.
  return fact.kind === "other" ? [] : decides(["grant", "deny"]);
}

/**
 * The move an approved version waits for: its own pin, or its own activation. Both pass
 * the environment's gate again, which now finds its approvals.
 */
function promoteChoice(fact: DecisionFact, needs: DecisionClass): AttentionChoice {
  const quorum = fact.quorum;
  const cliTwin =
    quorum === undefined
      ? undefined
      : isId("dep", quorum.version)
        ? twinOf(ACTIVATE, { dep: quorum.version, env: quorum.environment })
        : twinOf(PIN, { specName: quorum.spec, env: quorum.environment, version: quorum.version });
  return {
    id: "promote",
    needs,
    permission: "h.deploy",
    ...(cliTwin !== undefined ? { cliTwin } : { cliTwin: null, nullReason: "Promote it in Home." }),
  };
}

/** The command that pins a version into an environment, run in the harness's folder. */
const PIN = { argv: ["spec", "pin", "{specName}", "{env}", "{version}"] } as const;

/** The command that activates a build into an environment, run in the harness's folder. */
const ACTIVATE = { argv: ["deploy", "activate", "{dep}", "--environment", "{env}"] } as const;

/** An approved version that no move has used yet, and that has not run out. */
function readyToPromote(fact: DecisionFact, now: number): boolean {
  if (fact.kind !== DEPLOY_QUORUM_KIND || fact.state !== "granted") return false;
  const ends = msOf(fact.expiresAt);
  return ends === undefined || now < ends;
}

/** The command that shows what a delegation rule would allow: the delegation area's own. */
const DELEGATIONS_PREVIEW = {
  argv: ["delegations", "preview", "{delegationAction}", "--harness", "{hrn}"],
} as const;

type MergeItemFacts = ReturnType<NonNullable<HarnessFacts["mergeItem"]>>;

/** The pull request a merge decision is about, from the harness's records. */
function mergeItemFacts(
  dir: string,
  fact: DecisionFact,
  facts: Pick<HarnessFacts, "mergeItem"> | undefined,
): MergeItemFacts {
  if (fact.kind !== "merge" || fact.subject === undefined) return undefined;
  try {
    return facts?.mergeItem?.(dir, fact.subject);
  } catch {
    return undefined;
  }
}

/** The pull request and the repository a merge decision is about, as its title prints them. */
const mergeParams = (item: MergeItemFacts): Readonly<Record<string, string | number>> =>
  item === undefined || !Number.isSafeInteger(item.pr) || !BINDING_RE.test(item.binding)
    ? {}
    : { pr: item.pr, binding: item.binding };

const BINDING_RE = /^[a-z][a-z0-9-]{0,39}$/;

/** The decision classes, lowest first. */
const CLASS_ORDER: readonly DecisionClass[] = ["operator", "maintainer", "owner"];

/** The higher of two decision classes. */
function higherClass(a: DecisionClass, b: DecisionClass): DecisionClass {
  return CLASS_ORDER[Math.max(CLASS_ORDER.indexOf(a), CLASS_ORDER.indexOf(b))] ?? "owner";
}

/**
 * The class a ship decision is raised to by the ACTIVE deployment's agreement (`owner` when
 * its ship row says so), `maintainer` otherwise: read from the deployment record alone.
 */
function shipDecisionClass(dir: string): DecisionClass {
  try {
    const read = readDeployments(dir);
    if (read.state !== "present" || read.active === undefined) return "maintainer";
    const policy = obj((read.active as Record<string, unknown>)["decisionPolicy"]);
    return obj(policy?.["raises"])?.["ship"] === "owner" ? "owner" : "maintainer";
  } catch {
    return "maintainer";
  }
}

/** What a harness's records say of its merges: the application log, and its decisions' rows. */
type MergeRecords = {
  readonly lines: readonly DelegationLogLine[];
  readonly rows: readonly ActionDecisionRow[];
};

/** Why a rule did not merge it yet, as the Work card says it too; `undefined` when nothing did. */
function notMergedWhy(
  decision: string,
  head: string | undefined,
  { lines, rows }: MergeRecords,
): AttentionText | undefined {
  const row = rows.find((r) => r.id === decision);
  const said = row === undefined ? undefined : refusingGateOf(lines, row, head);
  return said === undefined ? undefined : mergeWhyText(said);
}

/** Why a rule did not merge a pull request, as a closed text. */
export function mergeWhyText(said: WorkNotMerged): AttentionText {
  const { also } = said;
  return {
    template: "why.merge-not-applied",
    params: {
      gate: said.gate,
      ...(said.reason !== undefined ? { reason: said.reason } : {}),
      ...(said.earlierBase === true ? { base: "earlier" } : {}),
      ...(also !== undefined ? { alsoGate: also.gate } : {}),
      ...(also?.reason !== undefined ? { alsoReason: also.reason } : {}),
      ...(also?.earlierBase === true ? { alsoBase: "earlier" } : {}),
    },
  };
}

/** The items of one harness's `dec_` decisions, open and (settled) from the last 30 days. */
export function decisionItems(
  model: AttentionModel,
  ctx: ItemContext,
  facts?: Pick<HarnessFacts, "mergeItem">,
): { readonly items: Drafted[]; readonly decisions: MetricDecision[] } {
  const items: Drafted[] = [];
  const decisions: MetricDecision[] = [];
  // The merges' records, read once and only when a merge decision asks why it waits.
  let records: MergeRecords | undefined;
  const merges = (): MergeRecords => {
    if (records !== undefined) return records;
    const log = readDelegationLog(ctx.dir, { maxLines: 2000 });
    const rows = readActionDecisions(ctx.dir);
    records = {
      lines: log.state === "present" ? log.lines : [],
      rows: rows.state === "present" ? rows.rows : [],
    };
    return records;
  };
  // So is the class the agreement asks for a merge.
  let ship: DecisionClass | undefined;
  for (const fact of Object.values(model.decisions)) {
    const kind = decisionKindOf(fact);
    decisions.push({
      kind,
      createdAt: fact.createdAt,
      ...(fact.decidedAt !== undefined ? { decidedAt: fact.decidedAt } : {}),
      ...(fact.decidedVia !== undefined ? { decidedVia: fact.decidedVia } : {}),
      ...(fact.resolvedBy !== undefined ? { resolvedBy: fact.resolvedBy } : {}),
    });
    const effective = effectiveAttentionState(
      { source: "decision", record: viewOf(fact) },
      ctx.now,
    );
    // An approved version waits for the move it was approved for.
    const ready = readyToPromote(fact, ctx.now);
    // So does an owner's grant that is not written to the harness yet.
    const waits = ready || (fact.kind === AGREEMENT_APPROVAL_KIND && fact.state === "granted");
    const open = effective.state === "open" || waits;
    const settledAt = msOf(effective.resolution?.at ?? fact.decidedAt ?? fact.createdAt) ?? 0;
    if (!open && ctx.now - settledAt > SETTLED_KEPT_MS) continue;
    const own = classOf(
      fact.requiredClass ??
        (fact.kind === "standing-rule-proposal" || fact.kind === AGREEMENT_APPROVAL_KIND
          ? "owner"
          : fact.kind === DEPLOY_QUORUM_KIND
            ? "maintainer"
            : "operator"),
    );
    // Home decides a merge at the class it holds for the action (the agreement's ship
    // class, maintainer at least), and a quorum vote at maintainer at least, whatever a row
    // says: a row's own class never lowers either.
    if (fact.kind === "merge") ship ??= shipDecisionClass(ctx.dir);
    const needs: DecisionClass =
      fact.kind === "merge"
        ? higherClass(own, ship ?? "owner")
        : fact.kind === DEPLOY_QUORUM_KIND
          ? higherClass(own, "maintainer")
          : fact.kind === AGREEMENT_APPROVAL_KIND
            ? "owner"
            : own;
    const delegation = fact.kind === "standing-rule-proposal" && fact.ruleKind === "delegate";
    const quorum = fact.quorum;
    const mergeItem = mergeItemFacts(ctx.dir, fact, facts);
    const title: AttentionText =
      quorum !== undefined
        ? {
            template: ready ? "deploy-approval.ready" : "deploy-approval.pending",
            params: {
              spec: quorum.spec,
              environment: quorum.environment,
              version: quorum.version,
            },
          }
        : fact.kind === "standing-rule-proposal"
          ? delegation
            ? {
                template: "delegation-proposal.pending",
                params:
                  fact.delegationAction !== undefined
                    ? { delegationAction: fact.delegationAction }
                    : {},
              }
            : {
                template: "standing-rule-proposal.pending",
                params: { ruleKind: fact.ruleKind ?? "allow" },
              }
          : fact.kind === "change-adoption"
            ? {
                template: "quality-adoption.pending",
                params: fact.chg !== undefined ? { change: fact.chg } : {},
              }
            : fact.kind === "merge"
              ? { template: "merge-ready.pending", params: mergeParams(mergeItem) }
              : { template: "decision.pending", params: { decisionKind: fact.kind } };
    items.push(
      draftItem({
        scope: ctx.harness,
        kind,
        key: `dec:${fact.id}`,
        harness: ctx.harness,
        source: { kind: "decision", id: fact.id },
        title,
        whyNow:
          quorum !== undefined
            ? { template: ready ? "why.deploy-approved" : "why.deploy-blocked", params: {} }
            : ((fact.kind === "merge"
                ? notMergedWhy(fact.id, mergeItem?.head, merges())
                : undefined) ?? {
                template: "why.decision-open",
                params: { decisionKind: fact.kind },
              }),
        runs: [],
        count: 0,
        evidence: [
          { kind: "decision", ref: `${ctx.harness}/decision/${fact.id}`, label: fact.kind },
        ],
        revision: [{ id: fact.id, state: fact.state }],
        choices: open ? choicesOf(fact, ctx.harness, needs) : [],
        ...(fact.expiresAt !== undefined && open
          ? { deadline: { at: fact.expiresAt, source: "ttl" as const } }
          : {}),
        ...(fact.ifUnanswered !== undefined
          ? { ifUnanswered: { template: `if-unanswered.${fact.ifUnanswered}` } }
          : {}),
        requiredClass: needs,
        state: waits ? "open" : effective.state,
        ...(!waits && effective.resolution !== undefined
          ? { resolution: effective.resolution }
          : {}),
        since: fact.createdAt,
        latestAt: msOf(fact.decidedAt ?? fact.createdAt) ?? 0,
        freshness: ctx.freshness,
      }),
    );
  }
  return { items, decisions };
}
