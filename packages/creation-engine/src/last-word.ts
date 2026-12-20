/**
 * A question and the agreement can set the same thing: the project's checks, the spending
 * limit, when it runs, what it is for. The last one a person said counts, whichever it was.
 *
 * Saving an agreement already wins over the answers. These take a setting back out of what
 * was agreed when a question about it gets another answer. Pure.
 */
import { type AgreementRow, requiredChecks, uniqueCommands, withChecks } from "./agreement";
import { type IntentDraft, PROJECT_BINDING, UNKNOWN, argvOf } from "./catalog";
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

/** The repository a session works on before an answer, and after it. */
export type RepositoryMove = {
  readonly from?: string | undefined;
  readonly to?: string | undefined;
};

const GITHUB = "github:";

/**
 * Where it publishes, once the project is in another repository: a place that was the old one
 * is the new one. Nothing else of the row changes, so one that asks first still does.
 */
function movedPublish(publish: unknown, from: ReadonlySet<unknown>, to?: string): unknown {
  const places = isObject(publish) ? publish["destinations"] : undefined;
  if (!isObject(publish) || !Array.isArray(places)) return publish;
  const wasThere = (place: unknown) =>
    typeof place === "string" && place.startsWith(GITHUB) && from.has(place.slice(GITHUB.length));
  if (!places.some(wasThere)) return publish;
  const moved = to === undefined ? [] : [`${GITHUB}${to}`];
  const next = [...new Set(places.flatMap((place) => (wasThere(place) ? moved : [place])))];
  if (next.length > 0) return { ...publish, destinations: next };
  // No place is left to name. Only one that published on its own there starts over.
  if (publish["policy"] === "auto") return undefined;
  return publish["policy"] === undefined ? null : { policy: publish["policy"] };
}

/**
 * What was agreed about the project once it is in another repository: the checks, the limits
 * on a pull request and whether it asks first stay, and only the place moves. What belongs to
 * the old repository alone, its branch and its server, goes.
 */
function inAnotherRepository(
  agreement: AgreementDraft,
  { from, to }: RepositoryMove,
): AgreementDraft {
  const held = agreement.rows?.checks;
  const bindings = isObject(held) ? Object.entries(held) : [];
  const [name, binding] = bindings.find(([n]) => n === PROJECT_BINDING) ?? bindings[0] ?? [];
  const bound = isObject(binding) ? binding["repo"] : undefined;
  const publish = movedPublish(agreement.rows?.publish, new Set([from, bound]), to);
  if (to === undefined || name === undefined || !isObject(binding)) {
    // The checks that were agreed to are the project's still.
    const required = agreement.checks ?? (isObject(held) ? requiredChecks(held) : undefined);
    return withRows(
      { ...agreement, ...(required !== undefined ? { checks: required } : {}) },
      { checks: undefined, publish },
    );
  }
  if (bound === to) return withRows(agreement, { publish });
  const { base: _, server: __, allow_private_target: ___, ...kept } = binding;
  return withRows(agreement, {
    checks: { ...(held as object), [name]: { ...kept, repo: to } },
    publish,
  });
}

/**
 * The agreement and the intent with what this answer to `question` decides taken out of them.
 * Nothing else that was agreed changes with it. `move` is what an answer about the repository
 * changes; no other question needs it.
 */
export function afterAnswer(
  question: string,
  answer: string,
  drafts: Overlap,
  move: RepositoryMove = {},
): Overlap {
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
    case "repo":
      return { agreement: inAnotherRepository(agreement, move), intent };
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
