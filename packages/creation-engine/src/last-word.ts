/**
 * A question and the agreement can set the same thing: the project's checks, the spending
 * limit, when it runs, what it is for. The last one a person said counts, whichever it was.
 *
 * Saving an agreement already wins over the answers. These take a setting back out of what
 * was agreed when a question about it gets another answer. Pure.
 */
import { type AgreementRow, requiredChecks, uniqueCommands, withChecks } from "./agreement";
import { type IntentDraft, UNKNOWN, argvOf } from "./catalog";
import type { AgreementDraft, Drafts, EditableRow } from "./session/drafts";

/** The agreement row each question sets too; `null` for a question no row is about. */
const ROW_OF: Readonly<Record<string, EditableRow | null>> = Object.freeze({
  name: null,
  where: null,
  purpose: "intent",
  topic: "intent",
  task: "intent",
  repo: "checks",
  checks: "checks",
  "local-checks": "local-checks",
  budget: "budget",
  cadence: "schedule",
});

/** The agreement row a question sets too, or `null`. */
export const rowOfQuestion = (question: string): EditableRow | null => ROW_OF[question] ?? null;

type Overlap = Pick<Drafts, "agreement" | "intent">;

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** An agreement with these rows put in, each one set to `undefined` taken out. */
function withRows(
  draft: AgreementDraft,
  changes: Readonly<Partial<Record<EditableRow, unknown>>>,
): AgreementDraft {
  const { rows, ...rest } = draft;
  const next = Object.fromEntries(
    Object.entries({ ...rows, ...changes }).filter(([, value]) => value !== undefined),
  );
  return Object.keys(next).length > 0 ? { ...rest, rows: next } : rest;
}

/**
 * What a person said it is for, in one place: the lines of the agreement's own row go to the
 * intent, where the row wins, and the row is taken out.
 */
export function intentInOnePlace({ agreement, intent }: Overlap): Overlap {
  const row = agreement.rows?.intent;
  if (row === undefined) return { agreement, intent };
  return {
    agreement: withRows(agreement, { intent: undefined }),
    intent: isObject(row) ? { ...intent, ...(row as IntentDraft) } : intent,
  };
}

/** The agreement and the intent with what this answer to `question` decides taken out of them. */
export function afterAnswer(question: string, answer: string, drafts: Overlap): Overlap {
  const { agreement, intent } = drafts;
  const { checks, checksOnThisComputer, ...rest } = agreement;
  switch (question) {
    case "checks": {
      const named = uniqueCommands([...(agreement.named ?? []), ...(checks ?? [])]);
      const argv = argvOf(answer === UNKNOWN ? "" : answer);
      const held = agreement.rows?.checks;
      return {
        agreement: withRows(
          {
            ...rest,
            ...(checksOnThisComputer !== undefined ? { checksOnThisComputer } : {}),
            // A command that was agreed to can be picked again.
            ...(named.length > 0 ? { named } : {}),
          },
          { checks: isObject(held) ? withChecks(held, [argv]) : undefined },
        ),
        intent,
      };
    }
    case "repo": {
      // The checks that were agreed to are the project's still; where it publishes is not.
      const held = agreement.rows?.checks;
      const required = checks ?? (isObject(held) ? requiredChecks(held) : undefined);
      return {
        agreement: withRows(
          { ...agreement, ...(required !== undefined ? { checks: required } : {}) },
          { checks: undefined, publish: undefined },
        ),
        intent,
      };
    }
    case "local-checks":
      return {
        agreement: withRows(
          { ...rest, ...(checks !== undefined ? { checks } : {}) },
          { "local-checks": undefined },
        ),
        intent,
      };
    case "purpose":
    case "topic":
    case "task": {
      const one = intentInOnePlace(drafts);
      const { purpose: _, ...lines } = one.intent;
      return { agreement: one.agreement, intent: lines };
    }
    default: {
      const row = rowOfQuestion(question);
      return {
        agreement: row === null ? agreement : withRows(agreement, { [row]: undefined }),
        intent,
      };
    }
  }
}

/**
 * What was agreed to in place of the answer to `question`, in the agreement's own words, or
 * `undefined` when the answer is what counts: `agreed` are the rows as they are, `answered`
 * the ones the answers alone make.
 */
export function agreedInstead(
  question: string,
  agreed: readonly AgreementRow[],
  answered: readonly AgreementRow[],
): string | undefined {
  const row = rowOfQuestion(question);
  const words = (rows: readonly AgreementRow[]) => rows.find((r) => r.id === row)?.consequence;
  const said = words(agreed);
  return said === undefined || said === words(answered) ? undefined : said;
}
