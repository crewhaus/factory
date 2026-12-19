/**
 * The steps a person drives: adding sources, answering, reflecting, agreeing, cancelling.
 * Each one changes the session under its lease, so a second command is answered `busy`, and
 * each step's result is written before it is answered. After the harness is generated a
 * session takes no more changes.
 */
import type { CreationOutcome, CreationStep } from "@crewhaus/control-contract";
import type { Preset } from "@crewhaus/permission-engine/authority";
import { type Answers, type IntentDraft, outcomeOf } from "../catalog";
import type { Claim } from "../claims";
import {
  type Classify,
  type CompletePort,
  type ReflectInputs,
  type ReflectionRecord,
  fromRecord,
  questionnaireResult,
  reflect,
} from "../reflect";
import { type SourceAdd, addSource, excludeSource } from "./sources";
import {
  SessionError,
  type SessionHead,
  type SourceRow,
  addUpload,
  moveSession,
  readDraft,
  readExcerpts,
  readReflections,
  readSession,
  readSources,
  transition,
  underLease,
  updateHead,
  writeDraft,
  writeReflection,
} from "./store";

/** Who asked for a step, for the session's rows: the receipt it ran under. */
export type StepMove = { readonly cmd?: string; readonly now?: () => Date };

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

/** Add a repository, a folder or a link to the session. */
export function addToTray(
  root: string,
  crs: string,
  add: SourceAdd,
  opts: StepMove = {},
): SourceRow {
  return underLease(root, crs, { what: "adding a source" }, () => {
    const row = addSource(root, crs, add, opts.now);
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
  return underLease(root, crs, { what: "adding a file" }, () => {
    const row = addUpload(root, crs, upload, opts.now);
    finishStep(root, crs, "context", opts);
    if (row.read?.state !== "read") reopenDiscovery(root, crs, opts);
    return row;
  });
}

/** Leave a source out, by its id, with everything that was read from it. */
export function leaveOut(root: string, crs: string, id: string): SourceRow {
  return underLease(root, crs, { what: "leaving a source out" }, () =>
    excludeSource(root, crs, id),
  );
}

/** Cancel a session: it takes no more changes, and what it made waits for a cleanup. */
export function cancelSession(root: string, crs: string, opts: StepMove = {}): SessionHead {
  return underLease(root, crs, { what: "cancelling", state: "live" }, () =>
    moveSession(root, crs, "cancelled", moveOf(opts)),
  );
}

/** The answers so far. */
export function readAnswers(
  root: string,
  crs: string,
): { readonly rev: number; readonly value: Answers } {
  return readDraft<Answers>(root, crs, "answers", {});
}

/** What a person agreed to, as the agreement draft holds it. */
export type AgreementDraft = {
  readonly preset?: Preset;
  /** The recommended project agreement: whether checks may run on this computer. */
  readonly checksOnThisComputer?: boolean;
  /** Checks the person confirmed, each an argv list. */
  readonly checks?: readonly (readonly string[])[];
  /** Rows a person set, by row id: each in the form the agreement view shows it in. */
  readonly rows?: Readonly<Partial<Record<EditableRow, unknown>>>;
};

/**
 * The agreement rows a person sets one by one. The preset has its own field, merging and
 * deploying always ask, and a setting shown as written is changed in the spec itself.
 */
export const EDITABLE_ROWS = [
  "publish",
  "checks",
  "local-checks",
  "budget",
  "schedule",
  "tools",
  "intent",
] as const;
export type EditableRow = (typeof EDITABLE_ROWS)[number];

export function readAgreement(
  root: string,
  crs: string,
): { readonly rev: number; readonly value: AgreementDraft } {
  return readDraft<AgreementDraft>(root, crs, "agreement", {});
}

/** The longest answer a person may give. */
export const MAX_ANSWER_CHARS = 2_000;

const QUESTION_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * Answer one question: a choice, a text, or `"unknown"` (the question's default is used).
 * A choice must be one the question offers.
 */
export function answerQuestion(
  root: string,
  crs: string,
  question: string,
  answer: { readonly choice?: string; readonly text?: string; readonly unknown?: boolean },
  opts: { readonly expectedRev?: number } = {},
): { readonly rev: number; readonly value: Answers } {
  return underLease(root, crs, { what: "saving an answer" }, () => {
    const value = checkedAnswer(readSession(root, crs).head, question, answer);
    const current = readAnswers(root, crs);
    return writeDraft(root, crs, "answers", { ...current.value, [question]: value }, opts);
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

function checkedAnswer(
  head: SessionHead,
  question: string,
  answer: { readonly choice?: string; readonly text?: string; readonly unknown?: boolean },
): string {
  if (head.outcome === null)
    throw new SessionError("invalid", "Pick what you want help with first.");
  if (!QUESTION_ID_RE.test(question)) throw new SessionError("invalid", "That is not a question.");
  const q = outcomeOf(head.outcome).questionnaire.find((x) => x.id === question);
  if (q === undefined) throw new SessionError("not_found", "This session does not ask that.");
  if (answer.unknown === true) return "unknown";
  if (answer.choice !== undefined) {
    if (q.kind === "confirm") {
      if (answer.choice !== "yes" && answer.choice !== "no") {
        throw new SessionError("invalid", "Answer yes or no.");
      }
    } else if (!(q.choices ?? []).some((c) => c.id === answer.choice)) {
      throw new SessionError("invalid", "That is not one of the choices.");
    }
    return answer.choice;
  }
  if (typeof answer.text !== "string") {
    throw new SessionError("invalid", "Give a choice, a text, or say you do not know.");
  }
  if (q.kind !== "text") throw new SessionError("invalid", "Pick one of the choices.");
  if (answer.text.length > MAX_ANSWER_CHARS) {
    throw new SessionError("invalid", `An answer may be at most ${MAX_ANSWER_CHARS} characters.`);
  }
  return answer.text;
}

/** Set what a person agreed to. Merging and deploying are never among the rows. */
export function editAgreement(
  root: string,
  crs: string,
  draft: AgreementDraft,
  opts: StepMove & { readonly expectedRev?: number } = {},
): { readonly rev: number; readonly value: AgreementDraft } {
  const other = Object.keys(draft.rows ?? {}).find(
    (id) => !(EDITABLE_ROWS as readonly string[]).includes(id),
  );
  if (other !== undefined) {
    throw new SessionError("invalid", "That row is not one you set here.");
  }
  return underLease(root, crs, { what: "saving the agreement" }, () => {
    // What the edit does not name keeps its value; a row set to `null` is unset.
    const kept = readAgreement(root, crs).value;
    const rows = { ...kept.rows, ...draft.rows };
    const merged: AgreementDraft = {
      ...kept,
      ...draft,
      ...(Object.keys(rows).length > 0 ? { rows } : {}),
    };
    const wrote = writeDraft(
      root,
      crs,
      "agreement",
      merged,
      opts.expectedRev !== undefined ? { expectedRev: opts.expectedRev } : {},
    );
    finishStep(root, crs, "agreement", opts);
    return wrote;
  });
}

export type { IntentDraft };

const INTENT_LINES = ["serves", "outcomes", "excludes"] as const;

/** Why an intent edit cannot be kept, or `undefined`: the spec's own limits on each line. */
function intentProblem(intent: IntentDraft): string | undefined {
  if (
    intent.purpose !== undefined &&
    (intent.purpose.trim() === "" || intent.purpose.length > 500)
  ) {
    return "The purpose is one to 500 characters.";
  }
  for (const field of INTENT_LINES) {
    const lines = intent[field] ?? [];
    if (lines.length > 8) return "Give at most 8 lines for each part.";
    if (lines.some((l) => l.trim() === "" || l.length > 200)) {
      return "Each line is one to 200 characters.";
    }
  }
  return undefined;
}

export function readIntent(
  root: string,
  crs: string,
): { readonly rev: number; readonly value: IntentDraft } {
  return readDraft<IntentDraft>(root, crs, "intent", {});
}

/** Change what the harness is for. A field left out keeps what it was. */
export function editIntent(
  root: string,
  crs: string,
  edits: IntentDraft,
  opts: { readonly expectedRev?: number } = {},
): { readonly rev: number; readonly value: IntentDraft } {
  const problem = intentProblem(edits);
  if (problem !== undefined) throw new SessionError("invalid", problem);
  return underLease(root, crs, { what: "saving what it is for" }, () =>
    writeDraft(root, crs, "intent", { ...readIntent(root, crs).value, ...edits }, opts),
  );
}

/** The person's words, the stored excerpts and the sources they left out. */
function reflectInputs(
  root: string,
  crs: string,
  outcome: CreationOutcome,
  answers: Answers,
): ReflectInputs {
  return {
    outcome,
    answers,
    intent: readIntent(root, crs).value as Readonly<Record<string, string | readonly string[]>>,
    excerpts: readExcerpts(root, crs),
    excluded: readSources(root, crs)
      .filter((s) => !s.included)
      .map((s) => s.ref),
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
