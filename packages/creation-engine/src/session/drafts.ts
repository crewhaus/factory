/**
 * What a person has said so far, as the session keeps it: their answers, what the harness is
 * for, and what they agreed to. The readers only. `./steps` writes them, and `../plan` turns
 * them into a spec.
 */
import type { Preset } from "@crewhaus/permission-engine/authority";
import type { Answers, IntentDraft } from "../catalog";
import { readDraft } from "./store";

export type { IntentDraft };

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

/** What a person agreed to, as the agreement draft holds it. */
export type AgreementDraft = {
  readonly preset?: Preset;
  /** The recommended project agreement: whether checks may run on this computer. */
  readonly checksOnThisComputer?: boolean;
  /** Checks the person confirmed, each an argv list. */
  readonly checks?: readonly (readonly string[])[];
  /** Commands the person confirmed before and has since left out, so each can be picked again. */
  readonly named?: readonly (readonly string[])[];
  /** Rows a person set, by row id: each in the form the agreement view shows it in. */
  readonly rows?: Readonly<Partial<Record<EditableRow, unknown>>>;
  /** What was agreed about a repository the person took back, until another one is named. */
  readonly unplaced?: Unplaced;
};

/** The rows about a repository as they were agreed, and the repository they were agreed for. */
export type Unplaced = {
  readonly repo?: string;
  readonly checks?: unknown;
  readonly publish?: unknown;
};

/** One kept draft and its revision. */
export type Kept<T> = { readonly rev: number; readonly value: T };

/** The answers so far. */
export function readAnswers(root: string, crs: string): Kept<Answers> {
  return readDraft<Answers>(root, crs, "answers", {});
}

export function readAgreement(root: string, crs: string): Kept<AgreementDraft> {
  return readDraft<AgreementDraft>(root, crs, "agreement", {});
}

export function readIntent(root: string, crs: string): Kept<IntentDraft> {
  return readDraft<IntentDraft>(root, crs, "intent", {});
}

/** Everything a plan is made from. */
export type Drafts = {
  readonly answers: Answers;
  readonly agreement: AgreementDraft;
  readonly intent: IntentDraft;
};

/** The drafts as they are kept now. */
export function readDrafts(root: string, crs: string): Drafts {
  return {
    answers: readAnswers(root, crs).value,
    agreement: readAgreement(root, crs).value,
    intent: readIntent(root, crs).value,
  };
}
