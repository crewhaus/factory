/**
 * What a suggested action is called, what it acts on, what it may send and what it does, for
 * every operation the assistant may suggest: fixed sentences over the harness's name. The
 * model's own words are never part of them, and an operation with no row here is never
 * suggested.
 *
 * A row's `fields` are all a suggestion of it may set, each with the words a member reads
 * before confirming. A field that isn't here, or a value with no words, drops the suggestion:
 * what an operation can spend, and what it is checked against, is in no row.
 *
 * A row marked `decision` is answered on the decision's own card: the ref is all it is made
 * of, never a choice the model proposed.
 */
import { DEFER_MAX_MS } from "@crewhaus/attention";
import type { AssistantSuggestionDetail } from "@crewhaus/control-contract";

/** A value as it is sent, and how it is shown. */
export type WordedValue = {
  readonly value: string;
  readonly detail: AssistantSuggestionDetail;
};

/** Puts a value into words, or `undefined` for one a suggestion can't set. */
export type SuggestedField = (value: unknown, now: number) => WordedValue | undefined;

export type SuggestionWords = {
  readonly title: string;
  readonly consequence: (harness: string) => string;
  /** How the member confirms it. */
  readonly rung: "confirm" | "typed";
  /**
   * What it acts on: the conversation's harness, or the object asked about, which has to be
   * of this kind. Home fills it in; a suggestion that names another one is dropped.
   */
  readonly on: "harness" | "run" | "decision" | "attention";
  /** The harness is named in the body, not in the path. */
  readonly harnessInBody?: true;
  /** All a suggestion may set, by its name in the path or the body. */
  readonly fields?: Readonly<Record<string, SuggestedField>>;
  /** The panel draws the decision's own card, and the member chooses there. */
  readonly decision?: true;
};

const MONTHS =
  "January February March April May June July August September October November December".split(
    " ",
  );

/** A moment in words, in UTC: "4 January 2027, 09:00 UTC". */
function momentWords(ms: number): string {
  const at = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]} ${at.getUTCFullYear()}, ${two(at.getUTCHours())}:${two(at.getUTCMinutes())} UTC`;
}

/** A time to come, no further ahead than Home puts an item off. */
const until: SuggestedField = (value, now) => {
  const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!(ms > now && ms - now <= DEFER_MAX_MS)) return undefined;
  const at = new Date(ms).toISOString();
  return { value: at, detail: { label: "Until", text: momentWords(ms), at } };
};

export const SUGGESTION_WORDS: Readonly<Record<string, SuggestionWords>> = {
  "controls.pause": {
    on: "harness",
    title: "Pause new work",
    consequence: (name) =>
      `${name} starts nothing new until someone resumes it. Work already running finishes.`,
    rung: "confirm",
  },
  "controls.resume": {
    on: "harness",
    title: "Resume new work",
    consequence: (name) => `${name} takes new work again.`,
    rung: "confirm",
  },
  "controls.drain": {
    on: "harness",
    title: "Finish current work, then stop",
    consequence: (name) => `${name} finishes what it is doing, then stops.`,
    rung: "confirm",
  },
  "controls.stop": {
    on: "harness",
    title: "Stop",
    consequence: (name) => `${name} stops now. Work in progress is interrupted.`,
    rung: "confirm",
  },
  "controls.start": {
    on: "harness",
    title: "Start",
    consequence: (name) => `${name} starts, and works as it is set up to.`,
    rung: "confirm",
  },
  "controls.restart": {
    on: "harness",
    title: "Restart",
    consequence: (name) => `${name} stops and starts again. Work in progress is interrupted.`,
    rung: "confirm",
  },
  "runs.cancel": {
    on: "run",
    title: "Cancel this run",
    consequence: (name) => `The run on ${name} ends without finishing.`,
    rung: "confirm",
  },
  "runs.retry": {
    on: "run",
    title: "Retry this run",
    consequence: (name) => `${name} runs the same request again, as a new run.`,
    rung: "confirm",
  },
  "runs.resume": {
    on: "run",
    title: "Resume this run",
    consequence: (name) => `The run on ${name} goes on from where it waits.`,
    rung: "confirm",
  },
  "quality.evals.run": {
    on: "harness",
    title: "Run the checks",
    consequence: (name) => `${name}'s checks run now. They call its model, which costs money.`,
    rung: "confirm",
  },
  "attention.snooze": {
    on: "attention",
    title: "Snooze this for you",
    consequence: () => "It leaves your list until that time. Others still see it.",
    rung: "confirm",
    harnessInBody: true,
    fields: { until },
  },
  "knowledge.reindex": {
    on: "harness",
    title: "Update search",
    consequence: (name) => `Home reads what ${name} knows again, so search finds it.`,
    rung: "confirm",
  },
  "decisions.resolve": {
    on: "decision",
    title: "Decide this",
    consequence: (name) => `${name} is waiting for a decision. You choose on the card.`,
    rung: "confirm",
    decision: true,
  },
  "attention.resolve": {
    on: "attention",
    title: "Decide this",
    consequence: (name) => `${name} is waiting for a decision. You choose on the card.`,
    rung: "confirm",
    decision: true,
  },
};
