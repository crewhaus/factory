/**
 * What the assistant may suggest. The model proposes an operation; this decides whether a
 * member is shown it. A suggestion is dropped, with its reason counted and never shown, when
 *
 * 1. the operation is not one Home has, or writes nothing (`unknown-operation`);
 * 2. its permission is one the assistant never proposes (`never-propose`): the closed set
 *    {@link NEVER_PROPOSE}, a row with no permission of its own, or anything about people;
 * 3. Home has no words of its own for it (`no-words`);
 * 4. it would act on another harness than the conversation's, or on another object than the
 *    one asked about (`out-of-scope`);
 * 5. it sets a field its words don't have, or a value they can't say, or its path or its body
 *    is not what the operation takes (`invalid-params`).
 *
 * What is kept is built here: its target from the conversation, and each value from the words
 * the member is shown (`details`), so nothing is sent that is not said. The model's words
 * appear only as the reason. Nothing here runs anything: the member does, with the ordinary
 * button.
 */
import {
  type AssistantSuggestion,
  type AssistantSuggestionDetail,
  type OperationRow,
  PERMISSION_DECLS,
  isPermission,
} from "@crewhaus/control-contract";
import { SUGGESTION_WORDS, type SuggestionWords } from "./words";

/**
 * The permissions no suggestion ever asks for: who may do what (standing rules, delegations,
 * access, Home's settings), what a harness is and how it is judged (its spec, its intent, its
 * checks), its secrets and raw files, its budget, and what cannot be taken back. Keyed on the
 * permission, so an operation added under one of them is covered the day it is declared.
 */
export const NEVER_PROPOSE: readonly string[] = Object.freeze([
  "h.spec.edit.security",
  "h.standing-rule.manage",
  "h.delegation.propose",
  "h.delegation.suspend",
  "home.access.manage",
  "home.settings.manage",
  "h.secrets.write",
  "h.files.raw",
  "h.retire",
  "h.deploy",
  "h.registry.admin",
  "h.retention.manage",
  "h.spec.edit",
  "h.quality.edit",
  "h.budget.extend",
]);

const NEVER: ReadonlySet<string> = new Set(NEVER_PROPOSE);

/** The most suggestions one answer shows. */
export const SUGGESTIONS_MAX = 3;

/** The longest reason shown, in characters. */
export const REASON_MAX = 300;

export type DropReason =
  | "unknown-operation"
  | "never-propose"
  | "out-of-scope"
  | "invalid-params"
  | "no-words"
  | "too-many";

/** What the filter asks of Home: its tables, and what the caller may do. */
export type SuggestDeps = {
  /** The harness the conversation is about. */
  readonly harness: { readonly id: string; readonly name: string };
  /** The object the conversation is about, and its kind. */
  readonly about: { readonly ref: string; readonly kind: string };
  readonly now: number;
  readonly operations: ReadonlyMap<string, OperationRow>;
  readonly words?: Readonly<Record<string, SuggestionWords>>;
  /** The harness an operation would act on: `null` for none, `undefined` when its path does not fit. */
  readonly actsOn: (
    op: OperationRow,
    params: Readonly<Record<string, string>>,
  ) => string | null | undefined;
  /** The id of the harness an id or a name stands for. */
  readonly harnessNamed: (name: string) => string | undefined;
  /** Whether a body is what the operation's request schema takes. */
  readonly bodyFits: (op: OperationRow, body: Readonly<Record<string, unknown>>) => boolean;
  /** Whether the caller holds a permission on the harness, or on Home for one of Home's. */
  readonly mayRun: (permission: string) => boolean;
  /** The operation's command line, with these params. */
  readonly twin: (op: OperationRow, params: Readonly<Record<string, string>>) => string | null;
};

export type Suggested =
  | { readonly ok: true; readonly suggestion: AssistantSuggestion }
  | { readonly ok: false; readonly reason: DropReason };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What an action says it acts on, by the kind of object. */
const TARGET_LABELS = { run: "Run", decision: "Decision", attention: "Inbox item" } as const;

/** The path's values Home fills in, for a row that acts on this conversation's object or harness. */
function targetFor(
  op: OperationRow,
  words: SuggestionWords,
  { harness, about }: SuggestDeps,
):
  | {
      readonly params: Readonly<Record<string, string>>;
      readonly details: readonly AssistantSuggestionDetail[];
    }
  | undefined {
  const params: Record<string, string> = op.path.includes("{h}") ? { h: harness.id } : {};
  const where = { label: "Harness", text: harness.name };
  if (words.on === "harness") return { params, details: [where] };
  if (about.kind !== words.on) return undefined;
  const id = about.ref.slice(about.ref.lastIndexOf("/") + 1);
  if (words.on === "run") params["run"] = id;
  else params["ref"] = about.ref;
  return { params, details: [{ label: TARGET_LABELS[words.on], text: id }, where] };
}

/** One proposal, checked in the order this module's head lists. Pure over its deps. */
export function filterSuggestion(proposed: unknown, deps: SuggestDeps): Suggested {
  const drop = (reason: DropReason): Suggested => ({ ok: false, reason });
  const given = isRecord(proposed) ? proposed : {};
  const op =
    typeof given["operation"] === "string" ? deps.operations.get(given["operation"]) : undefined;
  if (op === undefined || op.receipt === "none") return drop("unknown-operation");
  if (
    NEVER.has(op.permission) ||
    op.permission === "public" ||
    op.permission === "authenticated" ||
    op.permission.startsWith("people.")
  ) {
    return drop("never-propose");
  }
  const table = deps.words ?? SUGGESTION_WORDS;
  const words = Object.hasOwn(table, op.id) ? table[op.id] : undefined;
  if (words === undefined) return drop("no-words");
  const target = targetFor(op, words, deps);
  if (target === undefined) return drop("out-of-scope");
  const named = given["params"] ?? {};
  const set = given["body"] ?? {};
  if (!isRecord(named) || !isRecord(set)) return drop("invalid-params");
  const params: Record<string, string> = { ...target.params };
  const body: Record<string, unknown> =
    words.harnessInBody === true ? { harness: deps.harness.id } : {};
  const details = [...target.details];
  /** Take one value the model gave: the target's own, or a field the words can say. */
  const take = (name: string, value: unknown, into: Record<string, unknown>) => {
    const own = Object.hasOwn(into, name) ? into[name] : undefined;
    if (own !== undefined) {
      if (typeof value !== "string") return "invalid-params";
      // The harness by its name or its id, a run by its id or its ref.
      const same =
        value === own ||
        (own === deps.harness.id && deps.harnessNamed(value) === own) ||
        (name === "run" && value === deps.about.ref);
      return same ? undefined : "out-of-scope";
    }
    const say =
      words.fields !== undefined && Object.hasOwn(words.fields, name)
        ? words.fields[name]
        : undefined;
    const worded = say?.(value, deps.now);
    if (worded === undefined) return "invalid-params";
    into[name] = worded.value;
    details.push(worded.detail);
    return undefined;
  };
  for (const [name, value] of Object.entries(named)) {
    const why = take(name, value, params);
    if (why !== undefined) return drop(why);
  }
  // A decision is chosen on its own card: a choice the model named goes no further.
  for (const [name, value] of words.decision === true ? [] : Object.entries(set)) {
    const why = take(name, value, body);
    if (why !== undefined) return drop(why);
  }
  const acts = deps.actsOn(op, params);
  if (acts === undefined) return drop("invalid-params");
  // An inbox item is Home's own, and was asked about as one of this harness's.
  if (acts !== deps.harness.id && !(acts === null && words.on === "attention")) {
    return drop("out-of-scope");
  }
  if (words.decision !== true && !deps.bodyFits(op, body)) return drop("invalid-params");
  const mayRun = deps.mayRun(op.permission);
  const reason = typeof given["reason"] === "string" ? given["reason"].trim() : "";
  const floor = isPermission(op.permission) ? PERMISSION_DECLS[op.permission].floor : "none";
  return {
    ok: true,
    suggestion: {
      operation: op.id,
      params,
      body,
      title: words.title,
      consequence: words.consequence(deps.harness.name),
      details,
      rung: words.rung,
      // A command that does the same: with a body to send, the path alone does not say it all.
      twin: words.decision === true || Object.keys(body).length > 0 ? null : deps.twin(op, params),
      mayRun,
      ...(mayRun ? {} : { needs: floor }),
      reason: [...reason].slice(0, REASON_MAX).join(""),
    },
  };
}

/** The suggestions of one answer: those kept, at most {@link SUGGESTIONS_MAX}, and what was dropped. */
export function createSuggestions(deps: () => SuggestDeps) {
  const kept: AssistantSuggestion[] = [];
  const dropped: DropReason[] = [];
  return {
    kept: kept as readonly AssistantSuggestion[],
    dropped: dropped as readonly DropReason[],
    propose(proposed: unknown): void {
      const answer = filterSuggestion(proposed, deps());
      if (!answer.ok) dropped.push(answer.reason);
      else if (kept.length >= SUGGESTIONS_MAX) dropped.push("too-many");
      else if (!kept.some((one) => sameAction(one, answer.suggestion)))
        kept.push(answer.suggestion);
    },
  };
}

function sameAction(a: AssistantSuggestion, b: AssistantSuggestion): boolean {
  return (
    a.operation === b.operation &&
    JSON.stringify([a.params, a.body]) === JSON.stringify([b.params, b.body])
  );
}
