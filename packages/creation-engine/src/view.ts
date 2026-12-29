/**
 * A creation session as a person reads it: the one view Home's API and `crewhaus create`
 * both answer, and who may see it.
 *
 * - A session is seen by the person who started it and by whoever manages Home's settings.
 *   A token sees only what was started with that same token.
 * - A folder on Home's computer is named only to a caller who may manage Home's harnesses.
 *   Everyone else is told that it is hidden, and nothing else about it.
 *
 * Pure reads over the session's records: nothing here writes, and no model is asked.
 */
import { isDeepStrictEqual } from "node:util";
import type {
  CreationAgreementView,
  CreationClaimView,
  CreationOutcomeView,
  CreationQuestionView,
  CreationReflectionView,
  CreationResourceView,
  CreationSessionView,
  CreationShapeView,
  CreationSourceView,
  CreationSuggestedCheckView,
  CreationSummary,
} from "@crewhaus/control-contract";
import { agreementApprovalState, readAgreementApprovals } from "@crewhaus/control-records";
import {
  AGREEMENT_FOOTER,
  type AgreementRow,
  aboutProject,
  projectAgreement,
  requiredChecks,
  uniqueCommands,
  withValues,
} from "@crewhaus/control-service/agreement-view";
import { parseSpec } from "@crewhaus/spec";
import { parseApproval } from "./approval";
import {
  type Answers,
  type Question,
  REPO_NAME_RE,
  UNKNOWN,
  catalog,
  normalAnswer,
  outcomeOf,
  shapeTemplate,
} from "./catalog";
import { type Claim, PROVENANCE_LABELS } from "./claims";
import { afterAnswer, agreedInstead, rowOfQuestion } from "./last-word";
import {
  type GenerationPlan,
  type PlanProblem,
  planOrProblem,
  repositoryOf,
  unanswered,
} from "./plan";
import { COST_UNKNOWN } from "./reflect";
import { REFLECTION_RELEASED } from "./release";
import { type Drafts, readAgreement, readAnswers, readIntent } from "./session/drafts";
import { startedFolder } from "./session/harness-folder";
import { builtView, seenStep } from "./session/making";
import {
  type CleanupItem,
  type ResumePlan,
  cleanupKept,
  cleanupPlan,
  harnessRemoved,
  leftBehind,
  nextStep,
} from "./session/resume";
import { understanding } from "./session/steps";
import {
  SessionError,
  type SessionHead,
  type SourceRow,
  digestOf,
  readApprovalSnapshot,
  readExcerpts,
  readSession,
  readSources,
  sessionHolder,
} from "./session/store";
import { isFolder, sourceOf } from "./source-of";

/** Who is asking, as the head that answers decided it. */
export type SessionViewer = {
  /** The caller as a stored actor; absent for the person at Home's own computer. */
  readonly actor?: string;
  /** The credential a token came with: it sees only the sessions started with it. */
  readonly credential?: string;
  /** Whether the caller manages Home's settings, and so every session. */
  readonly managesHome: boolean;
  /** Whether the caller may see folders on Home's computer. */
  readonly managesRegistry: boolean;
  /** Whether the caller is a Home owner, who needs no approval for an owner's rows. */
  readonly owner: boolean;
};

/** Whether the caller started this session. */
export function startedBy(head: SessionHead, viewer: SessionViewer): boolean {
  if (viewer.credential !== undefined) {
    return head.credential === viewer.credential && head.createdBy === viewer.actor;
  }
  if (viewer.actor !== undefined) return head.createdBy === viewer.actor;
  // The person at Home's own computer has no account: their sessions carry a local actor,
  // and `crewhaus init` records one with none.
  return head.createdBy === null || head.createdBy.startsWith("local:");
}

/** Whether the caller may see and change this session at all. */
export function maySeeSession(head: SessionHead, viewer: SessionViewer): boolean {
  if (viewer.credential !== undefined) return startedBy(head, viewer);
  return viewer.managesHome || (viewer.actor !== undefined && startedBy(head, viewer));
}

/**
 * What tells one setup from another: the name the person gave it, else the hosted repository
 * it works on. A folder's path is never a name here.
 */
function setupName(root: string, crs: string): string | null {
  let answers: Answers;
  try {
    answers = readAnswers(root, crs).value;
  } catch (err) {
    // One setup whose answers cannot be read has no name; the list still shows every other.
    if (!(err instanceof SessionError)) throw err;
    return null;
  }
  const { name } = answers;
  if (name !== undefined && name !== UNKNOWN) return name;
  const repo = repositoryOf(root, crs, answers);
  return repo !== undefined && REPO_NAME_RE.test(repo) ? repo : null;
}

/** What a setup started from, as a list says it: its shape's title, else what it helps with. */
export function startedFrom({
  template,
  outcome,
  from,
}: Pick<CreationSummary, "template" | "outcome" | "from">): string {
  if (template !== null) return shapeTemplate(template)?.title ?? template;
  if (outcome !== null) return outcomeOf(outcome).title;
  return from === "demo" ? "(an example harness)" : "(from init)";
}

/** The step a session is at: one this engine runs, never one that only a record can name. */
type NextStep = { readonly next: ResumePlan["retry"] };

/** One session, as a list shows it. */
export function sessionSummary(
  root: string,
  head: SessionHead,
  viewer: SessionViewer,
): CreationSummary & NextStep {
  return {
    id: head.crs,
    name: setupName(root, head.crs),
    state: head.state,
    outcome: head.outcome,
    template: head.template ?? null,
    from: head.from,
    createdAt: head.createdAt,
    mine: startedBy(head, viewer),
    next: nextStep(root, head.crs, head),
    harness: harnessRemoved(root, head.crs) ? null : (head.harness?.id ?? null),
  };
}

/** What a question shows: the answer given, the one "I don't know" uses, and what was agreed over it. */
export function questionView(
  question: Question,
  answers: Answers = {},
  agreed?: string,
): CreationQuestionView {
  const answer = answers[question.id];
  return {
    id: question.id,
    text: question.text,
    kind: question.kind,
    class: question.class,
    ...(question.choices !== undefined ? { choices: question.choices } : {}),
    ...(question.hint !== undefined ? { hint: question.hint } : {}),
    ...(question.default !== undefined ? { default: question.default } : {}),
    ...(answer !== undefined ? { answer } : {}),
    ...(agreed !== undefined ? { agreed } : {}),
  };
}

/**
 * What was agreed to in place of each answer, by question: only where the two differ. `rows`
 * are the planned ones.
 */
function agreedOverAnswers(
  root: string,
  head: SessionHead,
  drafts: Drafts,
  rows: readonly AgreementRow[],
): (question: string) => string | undefined {
  const { answers, agreement, intent } = drafts;
  const repo = repositoryOf(root, head.crs, answers);
  const given = (question: string, kept: Pick<Drafts, "agreement" | "intent">) =>
    afterAnswer(question, answers[question] as string, kept, { from: repo, to: repo });
  const set = Object.keys(answers).filter((question) => {
    if (rowOfQuestion(question) === null) return false;
    return !isDeepStrictEqual(given(question, drafts), { agreement, intent });
  });
  if (set.length === 0) return () => undefined;
  const answered = set.reduce((kept, question) => given(question, kept), { agreement, intent });
  const alone = planOrProblem(root, head.crs, { owner: true, drafts: { answers, ...answered } });
  if ("problem" in alone) return () => undefined;
  return (question) =>
    set.includes(question) ? agreedInstead(question, rows, alone.plan.chosen) : undefined;
}

/** The outcomes and shapes a new harness can start from. */
export function catalogView(): {
  readonly outcomes: readonly CreationOutcomeView[];
  readonly shapes: readonly CreationShapeView[];
  readonly model: string;
} {
  const { outcomes, shapes, model } = catalog();
  return {
    outcomes: outcomes.map((o) => ({
      id: o.id,
      title: o.title,
      describe: o.describe,
      runsContinuously: o.runsContinuously,
      questions: o.questionnaire.map((q) => questionView(q)),
    })),
    shapes: shapes.map((s) => ({
      id: s.id,
      title: s.title,
      target: s.target,
      summary: s.summary,
      scaffolds: s.scaffolds,
      answers: Object.keys(s.answers),
    })),
    model,
  };
}

/** Said while reading with a model is not part of the release. */
export const REFLECTION_NOT_RELEASED =
  "This version asks fixed questions instead of reading your sources with a model.";
/** Said when the owner has set no model connection. */
export const REFLECTION_NO_MODEL =
  "Home has no model connection yet: crewhaus create model set <provider>/<model>";

/** Whether a session may ask a model, and which one. */
export function reflectionView(
  model: string | null,
  released: boolean = REFLECTION_RELEASED,
): CreationReflectionView {
  const reason = !released ? REFLECTION_NOT_RELEASED : model === null ? REFLECTION_NO_MODEL : null;
  return { available: reason === null, model, reason };
}

/** A source's name as its kind is shown: a folder only to who may see folders. */
function targetOf(row: SourceRow, viewer: SessionViewer): string | null {
  if (row.kind === "upload") return row.name ?? "file";
  return isFolder(row) && !viewer.managesRegistry ? null : row.target;
}

function sourceViews(root: string, crs: string, viewer: SessionViewer): CreationSourceView[] {
  const sources = readSources(root, crs);
  const kept = readExcerpts(root, crs)
    .filter((e) => e.state === "included")
    .map((e) => sourceOf(e, sources)?.id);
  return sources.map((row) => ({
    id: row.id,
    kind: row.kind,
    target: targetOf(row, viewer),
    included: row.included,
    ...(row.read !== undefined
      ? { read: row.read.state === "read" ? ("read" as const) : ("omitted" as const) }
      : {}),
    ...(row.read?.reason !== undefined ? { reason: row.read.reason } : {}),
    excerpts: kept.filter((id) => id === row.id).length,
  }));
}

/** A claim names its source by path or link; a reader gets the source's own id instead. */
function sourceIdOf(claim: Claim, sources: readonly SourceRow[]): string | undefined {
  const { source } = claim;
  return source === undefined ? undefined : sourceOf({ ref: source }, sources)?.id;
}

function claimViews(claims: readonly Claim[], sources: readonly SourceRow[]): CreationClaimView[] {
  return claims.map((claim) => {
    const from = sourceIdOf(claim, sources);
    return {
      id: claim.id,
      kind: claim.kind,
      label: PROVENANCE_LABELS[claim.kind],
      text: claim.text,
      ...(claim.quote !== undefined ? { quote: claim.quote } : {}),
      ...(from !== undefined ? { source: from } : {}),
    };
  });
}

/** What generating now would make, or why it would make nothing. */
export function plannedGeneration(
  root: string,
  head: SessionHead,
  owner: boolean,
): { readonly plan: GenerationPlan } | { readonly problem: PlanProblem } {
  try {
    return planOrProblem(root, head.crs, { owner });
  } catch (err) {
    // Settings nobody can be asked about stop a generate; a read says so and shows the rest.
    if (!(err instanceof SessionError) || err.code !== "unavailable") throw err;
    return { problem: { question: null, message: err.message } };
  }
}

/**
 * The checks known but not required now: the person's own commands first, then the ones read
 * from the project, each once and with where it came from.
 */
function suggestedChecks(
  { required, named }: GenerationPlan["checks"],
  claims: readonly Claim[],
  sources: readonly SourceRow[],
): CreationSuggestedCheckView[] {
  const left = (known: readonly (readonly string[])[], argv: readonly string[]) =>
    !known.some((k) => JSON.stringify(k) === JSON.stringify(argv));
  const yours = uniqueCommands(named).filter((argv) => left(required, argv));
  const found = new Map<string, CreationSuggestedCheckView>();
  for (const claim of claims) {
    const { argv } = claim;
    // Only a command that can be picked: a script's shell line is not one.
    if (argv === undefined || "problem" in normalAnswer("checks", argv.join(" "))) continue;
    if (!left([...required, ...yours], argv)) continue;
    const key = JSON.stringify(argv);
    const source = sourceIdOf(claim, sources);
    if (found.has(key)) continue;
    found.set(key, { argv, from: "project", ...(source !== undefined ? { source } : {}) });
  }
  return [...yours.map((argv) => ({ argv, from: "you" as const })), ...found.values()];
}

/**
 * What became of what this session asked the owner for. Only `granted` is in the harness:
 * one that `waits` is not yet, and one that `ended` any other way never was.
 */
type AskedOwner = {
  readonly now: "waits" | "granted" | "ended";
  readonly rows: readonly string[];
  /** The values as they were frozen when they were sent. */
  readonly values: Readonly<Record<string, unknown>>;
};

/** What this session asked the owner for, or `undefined` when nothing was asked. */
function askedOwner(root: string, { crs, approval, harness }: SessionHead): AskedOwner | undefined {
  if (approval === undefined || harness === undefined) return undefined;
  const read = readAgreementApprovals(harness.dir);
  const row = read.state === "present" ? read.rows.find((r) => r.id === approval) : undefined;
  const frozen = readApprovalSnapshot(root, crs);
  const text =
    frozen.state === "present" &&
    (row === undefined || `sha256:${digestOf(frozen.text)}` === row.subject.rowsDigest)
      ? frozen.text
      : undefined;
  const sent = text !== undefined ? (parseApproval(text)?.rows ?? []) : [];
  const values = Object.fromEntries(sent.map((r) => [r.id, r.value]));
  if (row === undefined) {
    // A request that cannot be found is not known to be granted, so nothing says it was.
    const rows = sent.map((r) => r.id);
    return rows.length > 0 ? { now: "waits", rows, values } : undefined;
  }
  const { rows } = row.subject;
  const state = agreementApprovalState(row, Date.now());
  if (state === "consumed") return { now: "granted", rows, values };
  // One that was granted and not written yet waits too: the harness does not have it.
  const waits = state === "pending" || state === "granted";
  return { now: waits ? "waits" : "ended", rows, values };
}

/** The rows a harness has while nothing waits for its owner: the ones its creator may set alone. */
function rowsWithoutOwner(root: string, head: SessionHead, plan: GenerationPlan): AgreementRow[] {
  const safe = plannedGeneration(root, head, false);
  return projectAgreement("plan" in safe ? safe.plan.yaml : plan.yaml);
}

/** The rows about a project's checks: shown for a harness that works on one. */
const CHECK_ROWS: readonly string[] = ["checks", "local-checks"];

function agreementView(
  root: string,
  head: SessionHead,
  plan: GenerationPlan,
  claims: readonly Claim[],
  sources: readonly SourceRow[],
): CreationAgreementView {
  const asked = askedOwner(root, head);
  const ended = asked?.now === "ended";
  const rows = ended
    ? rowsWithoutOwner(root, head, plan)
    : asked === undefined
      ? plan.chosen
      : withValues(plan.chosen, asked.values);
  const value = (id: string) => rows.find((r) => r.id === id)?.value ?? null;
  // With no repository and no tool that uses one, there is nothing here to check.
  const shown = aboutProject(rows) ? rows : rows.filter((r) => !CHECK_ROWS.includes(r.id));
  return {
    rev: readAgreement(root, head.crs).rev,
    rows: shown.map((r) => ({
      id: r.id,
      label: r.label,
      control: r.control,
      value: r.value,
      consequence: r.consequence,
      details: r.details,
      paths: r.paths,
      owner: r.owner,
    })),
    pending: asked === undefined ? plan.pending : asked.now === "waits" ? asked.rows : [],
    ...(ended ? { notApproved: asked.rows } : {}),
    footer: AGREEMENT_FOOTER,
    checks: ended ? requiredChecks(value("checks")) : plan.checks.required,
    checksOnThisComputer: ended
      ? value("local-checks") === "this-computer"
      : plan.checks.onThisComputer,
    suggestedChecks: suggestedChecks(plan.checks, claims, sources),
  };
}

/** A cost a person reads; a call with no known price is never shown as free. */
export function costLabel(usdMicros: number | null): string {
  return usdMicros === null ? COST_UNKNOWN : `$${(usdMicros / 1_000_000).toFixed(2)}`;
}

/** The folder the harness is in, or the one it was started in; `null` once it is gone or let go. */
function folderOf(root: string, head: SessionHead, removed: boolean): string | null {
  return startedFolder(root, head.crs) ?? (removed ? null : (head.harness?.dir ?? null));
}

/** One session, whole, as its owner reads it. The caller checked {@link maySeeSession}. */
export function sessionView(
  root: string,
  crs: string,
  viewer: SessionViewer,
  opts: {
    readonly model: string | null;
    readonly released?: boolean;
    /** Why folders are hidden from this caller, and the permission that shows them. */
    readonly hidden?: { readonly note: string; readonly needs: string };
    /** Whether a harness's code can run in a sandbox here, as the head that asks knows it. */
    readonly sandboxFor?: (harnessDir: string) => boolean;
  },
): CreationSessionView & NextStep {
  let { head } = readSession(root, crs);
  let busy = sessionHolder(root, crs)?.what ?? null;
  if (busy === null && Object.values(head.steps).includes("working")) {
    // The command ended between the two reads, or it stopped: what is there now says which.
    head = readSession(root, crs).head;
    busy = sessionHolder(root, crs)?.what ?? null;
  }
  const sources = readSources(root, crs);
  const answers = readAnswers(root, crs);
  const intent = readIntent(root, crs);
  const { claims } = understanding(root, crs);
  // A form's session, and one `crewhaus init` recorded, picked nothing to plan from here.
  const planned =
    head.outcome === null && head.template === undefined
      ? undefined
      : plannedGeneration(root, head, viewer.owner);
  const plan = planned !== undefined && "plan" in planned ? planned.plan : undefined;
  const drafts = {
    answers: answers.value,
    agreement: readAgreement(root, crs).value,
    intent: intent.value,
  };
  const agreed =
    plan !== undefined && head.state === "open"
      ? agreedOverAnswers(root, head, drafts, plan.chosen)
      : () => undefined;
  // Once the harness is made there is nothing left here to put right.
  const problem =
    planned !== undefined && "problem" in planned && head.state === "open" ? planned.problem : null;
  const removed = harnessRemoved(root, crs);
  // What was activated is retired, never cleaned up.
  const made = head.state === "activated" ? 0 : cleanupPlan(root, crs).length;
  const built = builtView(root, head, {
    ...(plan !== undefined ? { shape: plan.shape } : {}),
    sandbox: head.harness !== undefined && opts.sandboxFor?.(head.harness.dir) === true,
  });
  const over = removed || (head.state === "cancelled" && made === 0);
  return {
    ...sessionSummary(root, head, viewer),
    rev: head.rev,
    steps: Object.entries(head.steps).map(([step, state]) => {
      const remedy = head.remedies?.[step];
      // Left `working` by a command that stopped. The next change records that; a read says it.
      const stopped = state === "working" && busy === null;
      // What it did on the harness is on the harness's record all the same.
      const seen = stopped || state === "unknown" ? seenStep(root, head, step) : undefined;
      if (seen !== undefined) return { step, ...seen };
      return {
        step,
        state: stopped ? "unknown" : state,
        ...(remedy !== undefined ? { remedy } : {}),
      };
    }),
    busy,
    sources: sourceViews(root, crs, viewer),
    intent: { rev: intent.rev, value: intent.value },
    answersRev: answers.rev,
    questions:
      head.outcome === null
        ? []
        : outcomeOf(head.outcome).questionnaire.map((q) =>
            questionView(q, answers.value, agreed(q.id)),
          ),
    missing: unanswered(root, head, answers.value).map((q) => q.id),
    problem,
    claims: claimViews(claims, sources),
    agreement: plan === undefined ? null : agreementView(root, head, plan, claims, sources),
    deployment: plan?.deployment ?? null,
    built,
    reflection: reflectionView(opts.model, opts.released),
    cost: {
      usdMicros: head.cost.usdMicros,
      capUsdMicros: head.cost.capUsdMicros,
      label: costLabel(head.cost.usdMicros),
    },
    folder: viewer.managesRegistry ? folderOf(root, head, removed) : null,
    made,
    removed,
    // With nothing left to remove no cleanup is offered, so what stays is said here.
    kept: (over ? cleanupKept(root, crs) : leftBehind(root, crs)).map(({ item, why }) =>
      resourceView(item, viewer, why),
    ),
    approval: head.approval ?? null,
    note: viewer.managesRegistry ? null : (opts.hidden?.note ?? null),
    ...(!viewer.managesRegistry && opts.hidden !== undefined ? { needs: opts.hidden.needs } : {}),
  };
}

/** One made thing's id in an answer or a request: its kind and a digest, never its path. */
export function resourceId(item: CleanupItem): string {
  return `${item.kind}.${digestOf(item.path ?? item.id ?? "").slice(0, 16)}`;
}

/** One made thing, as a cleanup shows it. Its path goes only to who may see folders. */
export function resourceView(
  item: CleanupItem,
  viewer: SessionViewer,
  kept?: string,
): CreationResourceView {
  const label = item.path ?? item.id ?? null;
  return {
    id: resourceId(item),
    kind: item.kind,
    label: item.path !== undefined && !viewer.managesRegistry ? null : label,
    ...(item.confirmName !== undefined && viewer.managesRegistry
      ? { confirmName: item.confirmName }
      : {}),
    ...(kept !== undefined ? { kept } : {}),
  };
}

/** The name a generated spec carries: what its folder is called when the caller names none. */
export function plannedName(plan: GenerationPlan): string {
  return (parseSpec(plan.yaml) as unknown as { name: string }).name;
}
