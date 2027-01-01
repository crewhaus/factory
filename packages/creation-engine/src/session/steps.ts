/**
 * The steps a person drives: adding sources, answering, reflecting, agreeing, cancelling.
 * Each one changes the session under its lease, so a second command is answered `busy`, and
 * each step's result is written before it is answered. After the harness is generated a
 * session takes no more changes.
 */
import { isDeepStrictEqual } from "node:util";
import type { CreationOutcome, CreationStep } from "@crewhaus/control-contract";
import { uniqueCommands } from "@crewhaus/control-service/agreement-view";
import { type Answers, type IntentDraft, UNKNOWN, outcomeOf, readAnswer } from "../catalog";
import type { Claim } from "../claims";
import { afterAnswer, inAnotherRepository, intentInOnePlace, withRequired } from "../last-word";
import { checkEdit, intentProblem, repositoryOf } from "../plan";
import {
  type Classify,
  type CompletePort,
  type ReflectInputs,
  type ReflectionRecord,
  fromRecord,
  questionnaireResult,
  reflect,
} from "../reflect";
import {
  type AgreementDraft,
  type Drafts,
  EDITABLE_ROWS,
  type EditableRow,
  readAgreement,
  readAnswers,
  readDrafts,
  readIntent,
} from "./drafts";
import { type SourceAdd, addSource, excludeSource } from "./sources";
import {
  SessionError,
  type SessionHead,
  type SourceRow,
  addUpload,
  busyForCancel,
  moveSession,
  readExcerpts,
  readReflections,
  readSession,
  readSources,
  sessionExists,
  transition,
  underLease,
  updateHead,
  writeDraft,
  writeReflection,
} from "./store";

/** Who asked for a step, for the session's rows: the receipt it ran under. */
export type StepMove = { readonly cmd?: string; readonly now?: () => Date };

/** A change to a draft: the receipt it ran under, and the revision it was made from. */
export type DraftEdit = Pick<StepMove, "cmd"> & { readonly expectedRev?: number };

/** The drafts a change to one of them also changes, as they were and as they become. */
type Beside = Pick<Drafts, "agreement" | "intent">;

/**
 * Write the drafts that `next` changes, once the change itself is written. The agreement is
 * last: until then what was agreed still counts, so a stop part way leaves the plan as it was.
 */
function writeBeside(root: string, crs: string, before: Beside, next: Beside): void {
  for (const name of ["intent", "agreement"] as const) {
    if (!isDeepStrictEqual(before[name], next[name])) writeDraft(root, crs, name, next[name]);
  }
}

/** Refuse a change made from a draft that has changed since, before anything is written. */
function checkRev(name: "answers" | "intent", rev: number, { expectedRev }: DraftEdit): void {
  if (expectedRev !== undefined && expectedRev !== rev) {
    throw new SessionError("conflict", `The ${name} changed (it is at revision ${rev}).`);
  }
}

const guardOf = ({ expectedRev }: DraftEdit): { readonly expectedRev?: number } =>
  expectedRev !== undefined ? { expectedRev } : {};

const moveOf = (opts: StepMove): StepMove => ({
  ...(opts.cmd !== undefined ? { cmd: opts.cmd } : {}),
  ...(opts.now !== undefined ? { now: opts.now } : {}),
});

/** Mark a step a person finished by doing it, once. */
function finishStep(root: string, crs: string, step: CreationStep, opts: StepMove): void {
  if (readSession(root, crs).head.steps[step] === "succeeded") return;
  transition(root, crs, step, "working", moveOf(opts));
  transition(root, crs, step, "succeeded", moveOf(opts));
}

/** Discovery has something to read again: a step that finished goes back to the start. */
function reopenDiscovery(root: string, crs: string, opts: StepMove): void {
  if (readSession(root, crs).head.steps["discover"] !== "succeeded") return;
  transition(root, crs, "discover", "working", moveOf(opts));
  transition(root, crs, "discover", "pending", moveOf(opts));
}

/**
 * Change what the session was given to read. While no answer names the project's repository,
 * its one hosted source does, so what was agreed about the old one moves to the new one, as
 * it does when the question is answered: the tray is written first, the agreement last.
 */
function changeTray<T>(root: string, crs: string, change: () => T): T {
  if (readSession(root, crs).head.outcome !== "maintain-project") return change();
  const { answers, ...before } = readDrafts(root, crs);
  const from = repositoryOf(root, crs, answers);
  const changed = change();
  const to = repositoryOf(root, crs, answers);
  if (from !== to) {
    const agreement = inAnotherRepository(before.agreement, { from, to });
    writeBeside(root, crs, before, { ...before, agreement });
  }
  return changed;
}

/** Add a repository, a folder or a link to the session. */
export function addToTray(
  root: string,
  crs: string,
  add: SourceAdd,
  opts: StepMove = {},
): SourceRow {
  const command = { kind: "creation.sources.add", cmd: opts.cmd } as const;
  return underLease(root, crs, { what: "adding a source", command }, () => {
    const row = changeTray(root, crs, () => addSource(root, crs, add, opts.now));
    finishStep(root, crs, "context", opts);
    if (row.read?.state !== "read") reopenDiscovery(root, crs, opts);
    return row;
  });
}

/** Add an uploaded file to the session. */
export function uploadToTray(
  root: string,
  crs: string,
  upload: { readonly name: string; readonly bytes: Uint8Array },
  opts: StepMove = {},
): SourceRow {
  const command = { kind: "creation.uploads.add", cmd: opts.cmd } as const;
  return underLease(root, crs, { what: "adding a file", command }, () => {
    const row = addUpload(root, crs, upload, opts.now);
    finishStep(root, crs, "context", opts);
    if (row.read?.state !== "read") reopenDiscovery(root, crs, opts);
    return row;
  });
}

/** Leave a source out, by its id, with everything that was read from it. */
export function leaveOut(
  root: string,
  crs: string,
  id: string,
  opts: Pick<StepMove, "cmd"> = {},
): SourceRow {
  const command = { kind: "creation.sources.exclude", cmd: opts.cmd } as const;
  return underLease(root, crs, { what: "leaving a source out", command }, () =>
    changeTray(root, crs, () => excludeSource(root, crs, id)),
  );
}

/**
 * Refuse to cancel a setup whose build a person activated: what is left is a harness of its own.
 * Asked before the session is taken, which what still runs on the harness may hold.
 */
function refuseActivated(root: string, crs: string): void {
  const { state, harness } = readSession(root, crs).head;
  if (state !== "activated") return;
  const named = typeof harness?.id === "string" ? ` ${harness.id}` : "";
  throw new SessionError(
    "illegal",
    `This harness is activated, so its setup can't be cancelled any more. Stop the harness instead: crewhaus daemon stop${named}`,
  );
}

/** Cancel a session: it takes no more changes, and what it made waits for a cleanup. */
export function cancelSession(root: string, crs: string, opts: StepMove = {}): SessionHead {
  if (sessionExists(root, crs)) refuseActivated(root, crs);
  const command = { kind: "creation.cancel", cmd: opts.cmd } as const;
  return underLease(
    root,
    crs,
    { what: "cancelling", state: "live", refuse: busyForCancel, command },
    () => moveSession(root, crs, "cancelled", moveOf(opts)),
  );
}

const QUESTION_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;

/** An answer as a head sends it. A choice, a text or `unknown`; or `answer`, the person's own words. */
export type GivenAnswer = {
  readonly choice?: string;
  readonly text?: string;
  readonly unknown?: boolean;
  /** Read by the question's kind: a choice's id, yes or no, or the text itself. */
  readonly answer?: string;
};

/**
 * Answer one question: a choice, a text, or `"unknown"` (the question's default is used).
 * A choice must be one the question offers, and a text is kept in the form the spec takes.
 * It counts over whatever was agreed about the same setting, also when it is the answer that
 * was saved before: a head that shows an answer sends it only when the person gives it.
 * Refused, with nothing saved, when the answer cannot be used.
 */
export function answerQuestion(
  root: string,
  crs: string,
  question: string,
  answer: GivenAnswer,
  opts: DraftEdit = {},
): { readonly rev: number; readonly value: Answers } {
  const command = { kind: "creation.answer", cmd: opts.cmd } as const;
  return underLease(root, crs, { what: "saving an answer", command }, () => {
    const value = checkedAnswer(readSession(root, crs).head, question, answer);
    const { answers: saved, ...before } = readDrafts(root, crs);
    checkRev("answers", readAnswers(root, crs).rev, opts);
    const answers = { ...saved, [question]: value };
    const next = afterAnswer(question, value, before, {
      from: repositoryOf(root, crs, saved),
      to: repositoryOf(root, crs, answers),
    });
    checkEdit(root, crs, { answers, ...next });
    const wrote = writeDraft(root, crs, "answers", answers, guardOf(opts));
    writeBeside(root, crs, before, next);
    return wrote;
  });
}

/** Save every answer at once, for a form that asked them all. The caller checked each one. */
export function saveAnswers(
  root: string,
  crs: string,
  answers: Answers,
): { readonly rev: number; readonly value: Answers } {
  return underLease(root, crs, { what: "saving answers" }, () =>
    writeDraft(root, crs, "answers", answers),
  );
}

function checkedAnswer(head: SessionHead, question: string, answer: GivenAnswer): string {
  if (head.outcome === null)
    throw new SessionError("invalid", "Pick what you want help with first.");
  if (!QUESTION_ID_RE.test(question)) throw new SessionError("invalid", "That is not a question.");
  const q = outcomeOf(head.outcome).questionnaire.find((x) => x.id === question);
  if (q === undefined) throw new SessionError("not_found", "This session does not ask that.");
  if (answer.unknown === true) return UNKNOWN;
  if (answer.choice !== undefined && q.kind === "text") {
    throw new SessionError("invalid", "That is not one of the choices.");
  }
  if (answer.text !== undefined && q.kind !== "text") {
    throw new SessionError("invalid", "Pick one of the choices.");
  }
  const words = answer.answer ?? answer.choice ?? answer.text;
  if (typeof words !== "string") {
    throw new SessionError("invalid", "Give a choice, a text, or say you do not know.");
  }
  const read = readAnswer(q, words);
  if ("problem" in read) throw new SessionError("invalid", read.problem);
  return read.value;
}

/** How many commands a session remembers, beside the ones it requires now. */
const MAX_NAMED_CHECKS = 20;

/**
 * The agreement kept from before, with each setting this edit names by its own field taken
 * from its row: the checks and where they run each have a row and a field, and the last one
 * said counts. A row this edit sets counts over the one kept for the next repository.
 */
function lastWord(
  kept: AgreementDraft,
  { checks, checksOnThisComputer, rows }: AgreementDraft,
  repo: string | undefined,
): AgreementDraft & { readonly rows: NonNullable<AgreementDraft["rows"]> } {
  const {
    rows: before,
    unplaced,
    ...rest
  } = checks !== undefined ? withRequired(kept, checks, repo) : kept;
  const next: Partial<Record<EditableRow, unknown>> = { ...before };
  if (checksOnThisComputer !== undefined) Reflect.deleteProperty(next, "local-checks");
  const waits = Object.fromEntries(
    Object.entries(unplaced ?? {}).filter(([id]) => rows?.[id as EditableRow] === undefined),
  );
  const still = Object.keys(waits).some((id) => id !== "repo");
  return { ...rest, ...(still ? { unplaced: waits } : {}), rows: { ...next, ...rows } };
}

/** Set what a person agreed to. Merging and deploying are never among the rows. */
export function editAgreement(
  root: string,
  crs: string,
  draft: AgreementDraft,
  opts: StepMove & DraftEdit = {},
): { readonly rev: number; readonly value: AgreementDraft } {
  const other = Object.keys(draft.rows ?? {}).find(
    (id) => !(EDITABLE_ROWS as readonly string[]).includes(id),
  );
  if (other !== undefined) {
    throw new SessionError("invalid", "That row is not one you set here.");
  }
  const command = { kind: "creation.agreement.edit", cmd: opts.cmd } as const;
  return underLease(root, crs, { what: "saving the agreement", command }, () => {
    // What the edit does not name keeps its value; a row set to `null` is unset.
    const { rows, ...kept } = lastWord(
      readAgreement(root, crs).value,
      draft,
      repositoryOf(root, crs, readAnswers(root, crs).value),
    );
    const named = uniqueCommands([...(kept.named ?? []), ...(kept.checks ?? [])]);
    const merged: AgreementDraft = {
      ...kept,
      ...draft,
      ...(named.length > 0 ? { named: named.slice(-MAX_NAMED_CHECKS) } : {}),
      ...(Object.keys(rows).length > 0 ? { rows } : {}),
    };
    checkEdit(root, crs, { agreement: merged });
    const wrote = writeDraft(root, crs, "agreement", merged, guardOf(opts));
    finishStep(root, crs, "agreement", opts);
    return wrote;
  });
}

/** Change what the harness is for. A field left out keeps what it was. */
export function editIntent(
  root: string,
  crs: string,
  edits: IntentDraft,
  opts: DraftEdit = {},
): { readonly rev: number; readonly value: IntentDraft } {
  const problem = intentProblem(edits);
  if (problem !== undefined) throw new SessionError("invalid", problem);
  const command = { kind: "creation.intent.edit", cmd: opts.cmd } as const;
  return underLease(root, crs, { what: "saving what it is for", command }, () => {
    checkRev("intent", readIntent(root, crs).rev, opts);
    const { agreement: agreed, intent: said } = readDrafts(root, crs);
    const { agreement, intent } = intentInOnePlace({ agreement: agreed, intent: said });
    const next = { agreement, intent: { ...intent, ...edits } };
    checkEdit(root, crs, next);
    const wrote = writeDraft(root, crs, "intent", next.intent, guardOf(opts));
    writeBeside(root, crs, { agreement: agreed, intent: next.intent }, next);
    return wrote;
  });
}

/** The person's words (answers, purpose and agreement rows), the stored excerpts and the sources they came from. */
function reflectInputs(
  root: string,
  crs: string,
  outcome: CreationOutcome,
  answers: Answers,
): ReflectInputs {
  const { checks, named, rows } = readAgreement(root, crs).value;
  return {
    outcome,
    answers,
    rows: { ...rows, checks: [rows?.checks, checks, named] },
    intent: readIntent(root, crs).value as Readonly<Record<string, string | readonly string[]>>,
    excerpts: readExcerpts(root, crs),
    sources: readSources(root, crs),
  };
}

/** What reflection has cost this session: the sum of the known prices, and the calls with none. */
export function reflectionSpend(
  root: string,
  crs: string,
): { readonly usdMicros: number; readonly unpricedCalls: number } {
  let usdMicros = 0;
  let unpricedCalls = 0;
  for (const record of readReflections<ReflectionRecord>(root, crs)) {
    if (record.costUsdMicros === null) unpricedCalls += 1;
    else usdMicros += record.costUsdMicros;
  }
  return { usdMicros, unpricedCalls };
}

export type ReflectStepAnswer = {
  readonly head: SessionHead;
  readonly kind: "questionnaire" | "reflected" | "needs-user-action" | "refused" | "failed";
  readonly claims: readonly Claim[];
  readonly questions: readonly { readonly id: string; readonly text: string }[];
  readonly reason?: string;
  readonly field?: string;
};

/**
 * Run reflection once, as a step. Off (this release), it answers the fixed questionnaire
 * and makes no model call. Every call that returned is persisted with its cost before
 * anything is answered, so the session's cap counts an answer that could not be used too.
 * The caller holds the session's lease.
 */
export async function reflectStep(
  root: string,
  crs: string,
  opts: {
    readonly complete?: CompletePort;
    readonly released?: boolean;
    readonly classify?: Classify;
    readonly cmd?: string;
    readonly job?: string;
    readonly now?: () => Date;
  } = {},
): Promise<ReflectStepAnswer> {
  const { head } = readSession(root, crs);
  if (head.outcome === null)
    throw new SessionError("invalid", "Pick what you want help with first.");
  const answers = readAnswers(root, crs).value;
  const inputs = reflectInputs(root, crs, head.outcome, answers);
  const move = {
    ...(opts.cmd !== undefined ? { cmd: opts.cmd } : {}),
    ...(opts.job !== undefined ? { job: opts.job } : {}),
  };
  const spend = reflectionSpend(root, crs);
  transition(root, crs, "reflect", "working", move);
  let result: Awaited<ReturnType<typeof reflect>>;
  try {
    result = await reflect(inputs, {
      ...(opts.complete !== undefined ? { complete: opts.complete } : {}),
      ...(opts.released !== undefined ? { released: opts.released } : {}),
      ...(opts.classify !== undefined ? { classify: opts.classify } : {}),
      ...(opts.now !== undefined ? { now: opts.now } : {}),
      budget: {
        capUsdMicros: head.cost.capUsdMicros,
        spentUsdMicros: spend.usdMicros,
        unpricedCalls: spend.unpricedCalls,
      },
    });
  } catch {
    // Nothing came back: there is no answer to keep, and the step can be tried again.
    return {
      head: transition(root, crs, "reflect", "failed", move),
      kind: "failed",
      claims: [],
      questions: [],
      reason: "The model could not be reached. Try again, or answer the questions instead.",
    };
  }
  if ("record" in result && result.record !== undefined) {
    writeReflection(root, crs, result.record);
    const now = reflectionSpend(root, crs);
    updateHead(root, crs, {
      cost: {
        capUsdMicros: head.cost.capUsdMicros,
        usdMicros: now.unpricedCalls > 0 ? null : now.usdMicros,
        ...(now.unpricedCalls > 0 ? { unpricedCalls: now.unpricedCalls } : {}),
      },
    });
  }
  switch (result.kind) {
    case "questionnaire":
    case "reflected":
      return {
        head: transition(root, crs, "reflect", "succeeded", move),
        kind: result.kind,
        claims: result.claims,
        questions: result.questions,
        ...(result.kind === "questionnaire" ? { reason: result.reason } : {}),
      };
    case "needs-user-action":
      return {
        head: transition(root, crs, "reflect", "needs-user-action", {
          ...move,
          remedy: result.remedy,
        }),
        kind: result.kind,
        claims: [],
        questions: [],
        reason: result.reason,
      };
    case "refused":
      return {
        head: transition(root, crs, "reflect", "needs-user-action", {
          ...move,
          remedy: "answer-question",
        }),
        kind: result.kind,
        claims: [],
        questions: [],
        reason: result.reason,
        field: result.field,
      };
  }
}

/** What a session understood, as a person reads it: from the persisted verdict, or the questionnaire. */
export function understanding(
  root: string,
  crs: string,
): {
  readonly claims: readonly Claim[];
  readonly questions: readonly { readonly id: string; readonly text: string }[];
  readonly record?: ReflectionRecord;
} {
  const { head } = readSession(root, crs);
  if (head.outcome === null) return { claims: [], questions: [] };
  const answers = readAnswers(root, crs).value;
  const inputs = reflectInputs(root, crs, head.outcome, answers);
  const record = readReflections<ReflectionRecord>(root, crs).find((r) => r.response !== null);
  if (record !== undefined) return { ...fromRecord(inputs, record), record };
  const { claims, questions } = questionnaireResult(inputs, "");
  return { claims, questions };
}
