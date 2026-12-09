/**
 * The steps a person drives: answering, reflecting, agreeing. Each step's result is written
 * before it is answered.
 */
import type { CreationOutcome } from "@crewhaus/control-contract";
import type { Preset } from "@crewhaus/permission-engine/authority";
import { type Answers, outcomeOf } from "../catalog";
import type { Claim } from "../claims";
import {
  type Classify,
  type CompletePort,
  type ReflectionRecord,
  fromRecord,
  questionnaireResult,
  reflect,
} from "../reflect";
import {
  SessionError,
  type SessionHead,
  latestReflection,
  readDraft,
  readExcerpts,
  readSession,
  readSources,
  transition,
  updateHead,
  writeDraft,
  writeReflection,
} from "./store";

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
  /** Rows a person set, by row id. */
  readonly rows?: Readonly<Record<string, unknown>>;
};

export function readAgreement(
  root: string,
  crs: string,
): { readonly rev: number; readonly value: AgreementDraft } {
  return readDraft<AgreementDraft>(root, crs, "agreement", {});
}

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
  const { head } = readSession(root, crs);
  if (head.outcome === null)
    throw new SessionError("invalid", "Pick what you want help with first.");
  if (!QUESTION_ID_RE.test(question)) throw new SessionError("invalid", "That is not a question.");
  const q = outcomeOf(head.outcome).questionnaire.find((x) => x.id === question);
  if (q === undefined) throw new SessionError("not_found", "This session does not ask that.");
  let value: string;
  if (answer.unknown === true) value = "unknown";
  else if (answer.choice !== undefined) {
    if (q.kind === "confirm") {
      if (answer.choice !== "yes" && answer.choice !== "no") {
        throw new SessionError("invalid", "Answer yes or no.");
      }
    } else if (!(q.choices ?? []).some((c) => c.id === answer.choice)) {
      throw new SessionError("invalid", "That is not one of the choices.");
    }
    value = answer.choice;
  } else if (typeof answer.text === "string") {
    if (q.kind !== "text") throw new SessionError("invalid", "Pick one of the choices.");
    value = answer.text.slice(0, 2_000);
  } else {
    throw new SessionError("invalid", "Give a choice, a text, or say you do not know.");
  }
  const current = readAnswers(root, crs);
  return writeDraft(root, crs, "answers", { ...current.value, [question]: value }, opts);
}

/** Set what a person agreed to. */
export function editAgreement(
  root: string,
  crs: string,
  draft: AgreementDraft,
  opts: { readonly expectedRev?: number } = {},
): { readonly rev: number; readonly value: AgreementDraft } {
  return writeDraft(root, crs, "agreement", draft, opts);
}

/** The session's intent draft: the person's own words for what the harness is for. */
export type IntentDraft = {
  readonly purpose?: string;
  readonly serves?: string;
  readonly excludes?: readonly string[];
};

export function editIntent(
  root: string,
  crs: string,
  intent: IntentDraft,
  opts: { readonly expectedRev?: number } = {},
): { readonly rev: number; readonly value: IntentDraft } {
  return writeDraft(root, crs, "intent", intent, opts);
}

/** The refs a person left out, and every stored excerpt. */
function reflectInputs(root: string, crs: string, outcome: CreationOutcome, answers: Answers) {
  const sources = readSources(root, crs);
  return {
    outcome,
    answers,
    excerpts: readExcerpts(root, crs),
    excluded: sources.filter((s) => !s.included).map((s) => s.ref),
  };
}

export type ReflectStepAnswer = {
  readonly head: SessionHead;
  readonly kind: "questionnaire" | "reflected" | "needs-user-action" | "refused";
  readonly claims: readonly Claim[];
  readonly questions: readonly { readonly id: string; readonly text: string }[];
  readonly reason?: string;
  readonly field?: string;
};

/**
 * Run reflection once, as a step. Off (this release), it answers the fixed questionnaire
 * and makes no model call. Its verdict is persisted, and the session's cost updated, before
 * it is answered.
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
  transition(root, crs, "reflect", "working", move);
  const result = await reflect(inputs, {
    ...(opts.complete !== undefined ? { complete: opts.complete } : {}),
    ...(opts.released !== undefined ? { released: opts.released } : {}),
    ...(opts.classify !== undefined ? { classify: opts.classify } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
    budget: {
      capUsdMicros: head.cost.capUsdMicros,
      spentUsdMicros: head.cost.usdMicros ?? 0,
    },
  });
  switch (result.kind) {
    case "questionnaire": {
      const next = transition(root, crs, "reflect", "succeeded", move);
      return {
        head: next,
        kind: result.kind,
        claims: result.claims,
        questions: result.questions,
        reason: result.reason,
      };
    }
    case "reflected": {
      writeReflection(root, crs, result.record);
      const cost = result.record.costUsdMicros;
      updateHead(root, crs, {
        cost: {
          capUsdMicros: head.cost.capUsdMicros,
          usdMicros:
            cost === null || head.cost.usdMicros === null ? null : head.cost.usdMicros + cost,
        },
      });
      const next = transition(root, crs, "reflect", "succeeded", move);
      return { head: next, kind: result.kind, claims: result.claims, questions: result.questions };
    }
    case "needs-user-action": {
      const next = transition(root, crs, "reflect", "needs-user-action", {
        ...move,
        remedy: result.remedy,
      });
      return { head: next, kind: result.kind, claims: [], questions: [], reason: result.reason };
    }
    case "refused": {
      const next = transition(root, crs, "reflect", "needs-user-action", {
        ...move,
        remedy: "answer-question",
      });
      return {
        head: next,
        kind: result.kind,
        claims: [],
        questions: [],
        reason: result.reason,
        field: result.field,
      };
    }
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
  const record = latestReflection<ReflectionRecord>(root, crs);
  if (record !== undefined) return { ...fromRecord(inputs, record), record };
  const { claims, questions } = questionnaireResult(inputs, "");
  return { claims, questions };
}
