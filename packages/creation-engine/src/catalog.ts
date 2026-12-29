import { gateBy } from "@crewhaus/control-service/agreement-view";
import { placesIn, valueAt } from "@crewhaus/control-service/spec-places";
/**
 * What a person can create: the outcomes Home and `crewhaus create` offer, the
 * shapes the console's wizard seeds from, and the rule that turns an outcome
 * and its answers into a spec.
 *
 * Everything here is deterministic and credential-free: the questionnaire,
 * the answers' edits and the spec they make need no model and no environment.
 * A spec is a literal seed per shape with every answer applied through
 * `applySpecEdits`, the writer that re-validates the whole document, so no
 * YAML is ever templated from what a person typed.
 *
 * The shape rule: an outcome that can run continuously makes a shape that
 * takes `schedule:` (channel, managed or batch) whenever the person picks a
 * cadence. "Research a topic" with a cadence is a managed harness with the
 * research tools and a weekly report lane; without one it stays `research`.
 */
import { SPEC_NAME_RE, isCheckCommand } from "@crewhaus/spec";
import { type SpecEdit, applySpecEdits } from "@crewhaus/spec-patch";
import { parse as parseYaml } from "yaml";
import { DEFAULT_NEW_HARNESS_MODEL, DEFAULT_TENANT_BUDGET } from "./model";

const SPEC_FILE = "crewhaus.yaml";

/** What a person can ask for help with. */
export const OUTCOME_IDS = [
  "maintain-project",
  "research-topic",
  "help-customers",
  "recurring-work",
  "something-else",
] as const;
export type OutcomeId = (typeof OUTCOME_IDS)[number];

export function isOutcomeId(value: unknown): value is OutcomeId {
  return typeof value === "string" && (OUTCOME_IDS as readonly string[]).includes(value);
}

/** How a question ranks: what it decides about authority first, then budget, scope, style. */
export const QUESTION_CLASSES = ["authority", "budget", "scope", "style"] as const;
export type QuestionClass = (typeof QUESTION_CLASSES)[number];

/** One question of an outcome's fixed questionnaire. */
export type Question = {
  readonly id: string;
  readonly text: string;
  readonly kind: "text" | "choice" | "confirm";
  readonly choices?: readonly { readonly id: string; readonly label: string }[];
  readonly class: QuestionClass;
  /** The spec settings this answer writes. A question that writes none is never asked. */
  readonly fields: readonly string[];
  /** The answer used when the person answers "I don't know", or does not answer. */
  readonly default?: string;
  /** A short hint shown under the question. */
  readonly hint?: string;
};

export type Outcome = {
  readonly id: OutcomeId;
  readonly title: string;
  readonly describe: string;
  /** The shapes this outcome can make. */
  readonly shapes: readonly string[];
  /** Whether it offers to run on its own on a schedule. */
  readonly runsContinuously: boolean;
  readonly questionnaire: readonly Question[];
};

/**
 * A person's answers, by question id. {@link UNKNOWN} takes the question's default; where it
 * has none, nothing is written for that question.
 */
export type Answers = Readonly<Record<string, string>>;

/** The answer that says "I don't know yet". */
export const UNKNOWN = "unknown";

/** What the harness is for, in the person's own words: the spec's `intent:` fields. */
export type IntentDraft = {
  readonly purpose?: string;
  readonly serves?: readonly string[];
  readonly outcomes?: readonly string[];
  readonly excludes?: readonly string[];
};

const NAME_RULE = "Use letters, digits, spaces, dots, dashes or underscores, like my-helper.";

const NAME_Q: Question = {
  id: "name",
  text: "What should this harness be called?",
  kind: "text",
  class: "style",
  fields: ["name"],
  default: "my-harness",
  hint: NAME_RULE,
};

const BUDGET_Q: Question = {
  id: "budget",
  text: "How much may it spend in model costs before it stops, in dollars?",
  kind: "text",
  class: "budget",
  fields: ["budget.usd"],
  default: "20",
};

const purposeQ = (text: string): Question => ({
  id: "purpose",
  text,
  kind: "text",
  class: "scope",
  fields: ["intent.purpose", "agent.instructions"],
});

/** The cadence choices that run on a schedule, with their cron lines. */
export const CADENCES = Object.freeze({
  hourly: { label: "Every hour", cron: "0 * * * *" },
  daily: { label: "Every day", cron: "0 8 * * *" },
  weekly: { label: "Every week", cron: "0 8 * * 1" },
} as const);
export type Cadence = keyof typeof CADENCES;

/** The weekly report lane every continuous project and research harness gets. */
const WEEKLY_REPORT_CRON = "0 9 * * 1";

export const OUTCOMES: readonly Outcome[] = deepFreeze([
  {
    id: "maintain-project",
    title: "Maintain a project",
    describe:
      "Reads your repository, proposes changes as pull requests after your checks pass, and reports each week.",
    shapes: ["managed"],
    runsContinuously: true,
    questionnaire: [
      NAME_Q,
      purposeQ("In one sentence, what should it do for this project?"),
      {
        id: "repo",
        text: "Which repository should it work on? (owner/name)",
        kind: "text",
        class: "scope",
        fields: ["repositories", "permissions.authority.classes.publish.destinations"],
      },
      {
        id: "checks",
        text: "Which command runs the project's tests? Leave it empty if there is none.",
        kind: "text",
        class: "authority",
        fields: ["repositories.*.checks", "repositories.*.pull_requests.require"],
        default: "",
      },
      {
        id: "local-checks",
        text: "May it run those checks on this computer instead of in a sandbox?",
        kind: "confirm",
        class: "authority",
        fields: ["permissions.authority.classes.draft.checks_on"],
        default: "no",
      },
      BUDGET_Q,
    ],
  },
  {
    id: "research-topic",
    title: "Research a topic",
    describe:
      "Searches the web and reads sources, then writes a report with citations. It can keep researching on a schedule.",
    shapes: ["research", "managed"],
    runsContinuously: true,
    questionnaire: [
      NAME_Q,
      {
        id: "topic",
        text: "What should it research?",
        kind: "text",
        class: "scope",
        fields: ["goal", "agent.instructions", "intent.purpose"],
      },
      {
        id: "cadence",
        text: "Should it keep researching on a schedule?",
        kind: "choice",
        class: "scope",
        choices: [
          { id: "once", label: "No, once" },
          { id: "daily", label: CADENCES.daily.label },
          { id: "weekly", label: CADENCES.weekly.label },
        ],
        fields: ["target", "schedule"],
        default: "once",
      },
      BUDGET_Q,
    ],
  },
  {
    id: "help-customers",
    title: "Help customers",
    describe: "Answers questions where your customers ask them, and sends a weekly digest.",
    shapes: ["channel", "managed"],
    runsContinuously: true,
    questionnaire: [
      NAME_Q,
      purposeQ("In one sentence, what should it help customers with?"),
      {
        id: "where",
        text: "Where do your customers ask?",
        kind: "choice",
        class: "scope",
        choices: [
          { id: "slack", label: "Slack" },
          { id: "api", label: "Through an API" },
        ],
        fields: ["target", "channels"],
        default: "api",
      },
      BUDGET_Q,
    ],
  },
  {
    id: "recurring-work",
    title: "Do recurring work",
    describe: "Does the same piece of work on a schedule you pick.",
    shapes: ["managed"],
    runsContinuously: true,
    questionnaire: [
      NAME_Q,
      {
        id: "task",
        text: "What work should it do each time?",
        kind: "text",
        class: "scope",
        fields: ["agent.instructions", "schedule", "intent.purpose"],
      },
      {
        id: "cadence",
        text: "How often?",
        kind: "choice",
        class: "scope",
        choices: [
          { id: "hourly", label: CADENCES.hourly.label },
          { id: "daily", label: CADENCES.daily.label },
          { id: "weekly", label: CADENCES.weekly.label },
        ],
        fields: ["schedule"],
        default: "daily",
      },
      BUDGET_Q,
    ],
  },
  {
    id: "something-else",
    title: "Something else",
    describe: "One agent with instructions you write, run from a terminal.",
    shapes: ["cli"],
    runsContinuously: false,
    questionnaire: [NAME_Q, purposeQ("In one sentence, what should it do?"), BUDGET_Q],
  },
] satisfies Outcome[]);

export function outcomeOf(id: OutcomeId): Outcome {
  return OUTCOMES.find((o) => o.id === id) as Outcome;
}

// ---------------------------------------------------------------------------
// The shape templates (the console's wizard seeds)
// ---------------------------------------------------------------------------

/**
 * One shape template: a minimal, valid seed spec, plus the closed map from an
 * answer key to the spec path that answer writes. Anything else is refused.
 */
export type ShapeTemplate = {
  readonly id: string;
  readonly title: string;
  readonly target: string;
  readonly summary: string;
  readonly scaffolds: readonly string[];
  readonly seed: string;
  readonly answers: Readonly<Record<string, readonly string[]>>;
};

const AGENT_ANSWERS = {
  name: ["name"],
  model: ["agent", "model"],
  instructions: ["agent", "instructions"],
} as const;

/** What a harness made from any shape gets on disk: its spec, and a first set of checks. */
const SCAFFOLDS = [SPEC_FILE, "eval/dataset.jsonl", "eval/graders.yaml"];

const MODEL_LINE = `  model: ${DEFAULT_NEW_HARNESS_MODEL}`;

export const SHAPE_TEMPLATES: readonly ShapeTemplate[] = deepFreeze([
  {
    id: "cli",
    title: "Single agent (CLI)",
    target: "cli",
    summary: "One agent with instructions and tools, run from a terminal or compiled to a bundle.",
    scaffolds: SCAFFOLDS,
    seed: [
      "name: my-agent",
      "target: cli",
      "agent:",
      MODEL_LINE,
      "  instructions: |",
      "    You are a helpful assistant. Answer briefly.",
      "",
    ].join("\n"),
    answers: AGENT_ANSWERS,
  },
  {
    id: "channel",
    title: "Chat bot (channel)",
    target: "channel",
    summary: "A long-running daemon that answers in a chat channel, keyed by thread.",
    scaffolds: SCAFFOLDS,
    seed: [
      "name: my-bot",
      "target: channel",
      "agent:",
      MODEL_LINE,
      "  instructions: |",
      "    You answer questions in chat. Be brief.",
      "channels:",
      "  slack:",
      "    botToken: $SLACK_BOT_TOKEN",
      "    signingSecret: $SLACK_SIGNING_SECRET",
      "routing:",
      "  sessionKey: thread",
      "",
    ].join("\n"),
    answers: AGENT_ANSWERS,
  },
  {
    id: "workflow",
    title: "Sequential workflow",
    target: "workflow",
    summary: "Named steps that run in order, each with its own instructions.",
    scaffolds: SCAFFOLDS,
    seed: [
      "name: my-workflow",
      "target: workflow",
      `model: ${DEFAULT_NEW_HARNESS_MODEL}`,
      "steps:",
      "  - name: draft",
      "    instructions: |",
      "      Draft an answer to the request.",
      "",
    ].join("\n"),
    answers: { name: ["name"], model: ["model"] },
  },
  {
    id: "graph",
    title: "Branching graph",
    target: "graph",
    summary: "Nodes and edges with an entry node — the shape for conditional routing.",
    scaffolds: SCAFFOLDS,
    seed: [
      "name: my-graph",
      "target: graph",
      `model: ${DEFAULT_NEW_HARNESS_MODEL}`,
      "entry: start",
      "nodes:",
      "  start:",
      "    instructions: |",
      "      Answer the request.",
      "",
    ].join("\n"),
    answers: { name: ["name"], model: ["model"] },
  },
  {
    id: "crew",
    title: "Multi-role crew",
    target: "crew",
    summary: "Several named roles sharing one loop, entered through a lead role.",
    scaffolds: SCAFFOLDS,
    seed: [
      "name: my-crew",
      "target: crew",
      `model: ${DEFAULT_NEW_HARNESS_MODEL}`,
      "entry: researcher",
      "roles:",
      "  researcher:",
      "    instructions: |",
      "      Research the question and report back.",
      "",
    ].join("\n"),
    answers: { name: ["name"], model: ["model"] },
  },
] satisfies ShapeTemplate[]);

/** What the catalog read answers. `starters` and `registry` come from the host, gated. */
export type Catalog = {
  readonly outcomes: readonly Outcome[];
  readonly shapes: readonly ShapeTemplate[];
  readonly model: string;
};

/** The outcomes and shapes, frozen. Pure. */
export function catalog(): Catalog {
  return CATALOG;
}

const CATALOG: Catalog = Object.freeze({
  outcomes: OUTCOMES,
  shapes: SHAPE_TEMPLATES,
  model: DEFAULT_NEW_HARNESS_MODEL,
});

// ---------------------------------------------------------------------------
// The questionnaire and its edits
// ---------------------------------------------------------------------------

/** The longest answer a person may give to any question. */
export const MAX_ANSWER_CHARS = 2_000;
/** The longest name a person may give a harness. */
export const MAX_NAME_CHARS = 80;
/** The longest purpose, topic or task: what a spec's `intent.purpose` holds. */
export const MAX_PURPOSE_CHARS = 500;

/** An answer in the form it is kept and planned in, or why it is not one, in plain words. */
export type NormalAnswer = { readonly value: string } | { readonly problem: string };

const REPO_PROBLEM = "Give the repository as owner/name, like acme/budget-app.";
/** What an amount that is not one is refused with. */
export const BUDGET_PROBLEM = "Give an amount in dollars, like 20.";
/** What a check that is not one plain command is refused with. */
export const CHECK_PROBLEM =
  "Give one plain command, like npm test. Put anything longer in a script and name the script.";

/** `github.com/owner/name` with whatever a browser's address bar or a clone link adds. */
const GITHUB_URL_RE =
  /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/?#\s]+\/[^/?#\s]+)(?:[/?#]\S*)?$/i;
const GITHUB_SSH_RE = /^git@github\.com:([^/\s]+\/[^/\s]+)$/i;

/** What a shell reads as more than words. A check is run as a program, with no shell. */
const SHELL_TEXT_RE = /["'`\\\r\n&|;<>$()]/;

function repositoryNamed(text: string): string | undefined {
  const named = (GITHUB_URL_RE.exec(text) ?? GITHUB_SSH_RE.exec(text))?.[1] ?? text;
  const repo = named.replace(/\.git$/i, "");
  return REPO_NAME_RE.test(repo) ? repo : undefined;
}

/**
 * What a person typed for a question, as the spec takes it. A text that does not answer the
 * question is a problem with the sentence that says what would, never a guess and never a
 * silent cut. Pure.
 */
export function normalAnswer(questionId: string, text: string): NormalAnswer {
  const given = text.trim();
  switch (questionId) {
    case "name":
      return given.length <= MAX_NAME_CHARS && SPEC_NAME_RE.test(given) && /[A-Za-z0-9]/.test(given)
        ? { value: given }
        : { problem: NAME_RULE };
    case "repo": {
      const repo = repositoryNamed(given);
      return repo === undefined ? { problem: REPO_PROBLEM } : { value: repo };
    }
    case "budget": {
      const usd = Number(/^\$?\s*(\d{1,9}(?:\.\d{1,2})?)$/.exec(given)?.[1] ?? "0");
      return usd > 0 ? { value: String(usd) } : { problem: BUDGET_PROBLEM };
    }
    case "purpose":
    case "topic":
    case "task":
      if (given === "") return { problem: "Write a few words, or choose I don't know yet." };
      return given.length > MAX_PURPOSE_CHARS
        ? { problem: `Keep it to ${MAX_PURPOSE_CHARS} characters.` }
        : { value: given };
    case "checks":
      // Nothing at all is an answer here: the project has no command to run.
      return given === "" ||
        (given.length <= MAX_ANSWER_CHARS &&
          !SHELL_TEXT_RE.test(given) &&
          isCheckCommand(argvOf(given)))
        ? { value: given }
        : { problem: CHECK_PROBLEM };
    default:
      return given.length > MAX_ANSWER_CHARS
        ? { problem: `Keep it to ${MAX_ANSWER_CHARS} characters.` }
        : { value: given };
  }
}

/** A person's words read by the kind of question they answer: a choice, yes or no, or text. */
export function readAnswer(question: Question, words: string): NormalAnswer {
  const given = words.trim();
  if (given === UNKNOWN) return { value: UNKNOWN };
  switch (question.kind) {
    case "choice":
      return (question.choices ?? []).some((c) => c.id === given)
        ? { value: given }
        : { problem: "That is not one of the choices." };
    case "confirm":
      return given === "yes" || given === "no"
        ? { value: given }
        : { problem: "Answer yes or no." };
    case "text":
      return normalAnswer(question.id, words);
  }
}

/** An answer no spec can be made from, with the question it was given to. */
export class AnswerError extends Error {
  override readonly name = "AnswerError";
  constructor(
    readonly question: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The answers an outcome's spec is made from, each in the form {@link readAnswer} gives it.
 * Throws {@link AnswerError} at the first that is not an answer to its question.
 */
export function usableAnswers(outcome: OutcomeId, answers: Answers): Answers {
  const usable: Record<string, string> = { ...answers };
  for (const question of outcomeOf(outcome).questionnaire) {
    const given = answers[question.id];
    if (given === undefined) continue;
    const read = readAnswer(question, given);
    if ("problem" in read) throw new AnswerError(question.id, read.problem);
    usable[question.id] = read.value;
  }
  return usable;
}

/** The answer a question takes: the person's, or its default for "unknown" and no answer. */
export function answerOf(question: Question, answers: Answers): string | undefined {
  const given = answers[question.id];
  if (given === undefined || given === UNKNOWN) return question.default;
  return given;
}

/**
 * The questions still open for `outcome` given `answers`, in the order asked: each one
 * that writes a setting and has no answer yet. Deterministic; needs no model.
 */
export function questionnaire(outcome: OutcomeId, answers: Answers): readonly Question[] {
  return outcomeOf(outcome).questionnaire.filter(
    (q) => q.fields.length > 0 && answers[q.id] === undefined,
  );
}

/**
 * The questions a harness is not made without: those with no default that have no answer at
 * all. "I don't know yet" is an answer. `found` names the questions something else answered,
 * such as the repository in a session's tray.
 */
export function missingAnswers(
  outcome: OutcomeId,
  answers: Answers,
  found: readonly string[] = [],
): readonly Question[] {
  return outcomeOf(outcome).questionnaire.filter(
    (q) => q.default === undefined && answers[q.id] === undefined && !found.includes(q.id),
  );
}

/** The shape an outcome and its answers make (the shape rule). */
export function shapeFor(outcome: OutcomeId, answers: Answers): string {
  switch (outcome) {
    case "maintain-project":
    case "recurring-work":
      return "managed";
    case "research-topic":
      return cadenceOf(answers, "once") === "once" ? "research" : "managed";
    case "help-customers":
      return answers["where"] === "slack" ? "channel" : "managed";
    case "something-else":
      return "cli";
  }
}

function cadenceOf(answers: Answers, fallback: string): string {
  const raw = answers["cadence"];
  return raw === undefined || raw === UNKNOWN ? fallback : raw;
}

function cadenceCron(cadence: string): string {
  return (CADENCES as Record<string, { cron: string }>)[cadence]?.cron ?? CADENCES.daily.cron;
}

/** The seed a shape starts from: a literal, valid document. */
export function seedFor(shape: string): string {
  const agent = (instructions: string): string[] => [
    "agent:",
    MODEL_LINE,
    "  instructions: |",
    `    ${instructions}`,
  ];
  switch (shape) {
    case "research":
      return [
        "name: my-harness",
        "target: research",
        ...agent("Research the question and cite every source you use."),
        "goal: Answer the question.",
        "",
      ].join("\n");
    case "managed":
      return [
        "name: my-harness",
        "target: managed",
        ...agent("You are a helpful assistant."),
        "tenants:",
        "  - id: default",
        "    budget:",
        `      maxInputTokens: ${DEFAULT_TENANT_BUDGET.maxInputTokens}`,
        `      maxOutputTokens: ${DEFAULT_TENANT_BUDGET.maxOutputTokens}`,
        "",
      ].join("\n");
    case "channel":
      return (SHAPE_TEMPLATES.find((t) => t.id === "channel") as ShapeTemplate).seed;
    default:
      return ["name: my-harness", "target: cli", ...agent("You are a helpful assistant."), ""].join(
        "\n",
      );
  }
}

/** The research tools a continuous research harness carries, by their spec keys. */
export const RESEARCH_TOOLS = Object.freeze(["webSearch", "webFetch", "read", "write"] as const);

/**
 * The tools a project harness carries: suggest work, open a copy of the project for a piece
 * that was accepted, change it, run its checks, and publish it as a pull request. Publishing
 * is what holds the checks and the acceptance check: no other tool here opens one.
 */
export const PROJECT_TOOLS = Object.freeze([
  "read",
  "write",
  "edit",
  "bash",
  "workList",
  "workGet",
  "workPropose",
  "workspaceOpen",
  "workspaceCheck",
  "workspacePublish",
] as const);

/** The binding name a generated project harness gives its repository. */
export const PROJECT_BINDING = "project";

/** `owner/name`. A name of dots alone is a folder's way to say "here" or "up", never a repository. */
export const REPO_NAME_RE =
  /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._][A-Za-z0-9._-]{0,99}$/;

/** A command line as an argv list: words split on spaces, nothing else interpreted. */
export function argvOf(command: string): string[] {
  return command
    .trim()
    .split(/\s+/)
    .filter((w) => w !== "");
}

/** What the person said it is for: their own edit first, then the answer that asked. */
export function purposeOf(answers: Answers, intent: IntentDraft = {}): string {
  const given = intent.purpose ?? answers["purpose"] ?? answers["topic"] ?? answers["task"] ?? "";
  return given === UNKNOWN ? "" : given.trim();
}

/** The `intent:` block those words make, or `undefined` when there are none. */
function intentBlock(
  outcome: OutcomeId,
  answers: Answers,
  intent: IntentDraft,
): Record<string, unknown> | undefined {
  const lists = Object.fromEntries(
    (["serves", "outcomes", "excludes"] as const).flatMap((k) =>
      (intent[k] ?? []).length > 0 ? [[k, [...(intent[k] as readonly string[])]]] : [],
    ),
  );
  const purpose = purposeOf(answers, intent);
  if (purpose === "" && Object.keys(lists).length === 0) return undefined;
  return {
    purpose: purpose === "" ? outcomeOf(outcome).title : purpose,
    ...lists,
  };
}

/**
 * The instructions a generated harness carries: fixed lines for its outcome, then the
 * person's own words. Nothing a source said reaches them: reflection writes claims, and a
 * claim reaches the spec only as the person's answer.
 */
export function instructionsFor(
  outcome: OutcomeId,
  answers: Answers,
  intent: IntentDraft = {},
): string {
  const lines: string[] = [];
  switch (outcome) {
    case "maintain-project":
      lines.push(
        "You maintain one software project.",
        "Suggest each piece of work as a work item. Once a person accepts it, open a workspace for it, make the change there, run the project's checks, then publish it as a pull request.",
      );
      break;
    case "research-topic":
      lines.push("You research one topic.", "Cite every source you use.");
      break;
    case "help-customers":
      lines.push("You help customers.", "Answer briefly, and say so when you do not know.");
      break;
    case "recurring-work":
      lines.push("You do one piece of recurring work.");
      break;
    case "something-else":
      lines.push("You are a helpful assistant.");
      break;
  }
  return `${[...lines, ...personLines(answers, intent)].join("\n")}\n`;
}

/** What the person said the harness is for, as lines for its instructions. */
function personLines(answers: Answers, intent: IntentDraft): string[] {
  const purpose = purposeOf(answers, intent);
  const lines: string[] = [];
  if (purpose !== "") lines.push(`The person you work for asked for this: ${purpose}`);
  const listed = (items: readonly string[] | undefined) => (items ?? []).map((l) => l.trim());
  const serves = listed(intent.serves);
  const outcomes = listed(intent.outcomes);
  const excludes = listed(intent.excludes);
  if (serves.length > 0) lines.push(`It is for: ${serves.join("; ")}`);
  if (outcomes.length > 0) lines.push(`A good result: ${outcomes.join("; ")}`);
  if (excludes.length > 0) lines.push(`Do not do this: ${excludes.join("; ")}`);
  return lines;
}

function laneInstructions(lane: string, outcome: OutcomeId): string {
  switch (lane) {
    case "discover":
      return "Read what changed in the project since the last run and note what needs doing.\n";
    case "report":
      return outcome === "maintain-project"
        ? "Write this week's report: what changed, what was proposed, and what waits for a person.\n"
        : "Write this week's report from what you found, with every source cited.\n";
    case "research":
      return "Continue the research: look for what is new since the last run.\n";
    case "digest":
      return "Write a short digest of this week's questions and answers.\n";
    default:
      return "Do the work you were set up for.\n";
  }
}

function lane(name: string, cron: string, outcome: OutcomeId) {
  return { name, kind: "cron", cron, instructions: laneInstructions(name, outcome) };
}

/** The `schedule:` lanes an outcome and its answers make; `undefined` for none. */
export function lanesFor(
  outcome: OutcomeId,
  answers: Answers,
): readonly ReturnType<typeof lane>[] | undefined {
  switch (outcome) {
    case "maintain-project":
      return [
        lane("discover", CADENCES.daily.cron, outcome),
        lane("report", WEEKLY_REPORT_CRON, outcome),
      ];
    case "research-topic": {
      const cadence = cadenceOf(answers, "once");
      if (cadence === "once") return undefined;
      return [
        lane("research", cadenceCron(cadence), outcome),
        lane("report", WEEKLY_REPORT_CRON, outcome),
      ];
    }
    case "help-customers":
      return [lane("digest", WEEKLY_REPORT_CRON, outcome)];
    case "recurring-work": {
      const cadence = cadenceOf(answers, "daily");
      const name = Object.hasOwn(CADENCES, cadence) ? cadence : "daily";
      return [lane(name, cadenceCron(cadence), outcome)];
    }
    case "something-else":
      return undefined;
  }
}

/**
 * The edits an outcome's answers make to its shape's seed. Deterministic and
 * credential-free. Throws {@link AnswerError} for an answer that is not one: no answer a
 * person gave is left out of the spec without a word.
 */
export function answersToEdits(
  outcome: OutcomeId,
  given: Answers,
  intent: IntentDraft = {},
): SpecEdit[] {
  const answers = usableAnswers(outcome, given);
  const shape = shapeFor(outcome, answers);
  const def = outcomeOf(outcome);
  /** The answer, its default, or nothing at all for a question left open. */
  const at = (id: string) => {
    const q = def.questionnaire.find((x) => x.id === id);
    return q === undefined ? undefined : answerOf(q, answers);
  };
  const edits: SpecEdit[] = [];
  const name = at("name");
  if (name !== undefined) edits.push({ path: ["name"], value: name });
  const instructions = instructionsFor(outcome, answers, intent);
  edits.push({ path: ["agent", "instructions"], value: instructions });
  const block = intentBlock(outcome, answers, intent);
  if (block !== undefined) edits.push({ path: ["intent"], value: block });
  if (shape === "research") {
    const topic = at("topic");
    if (topic !== undefined) edits.push({ path: ["goal"], value: topic });
  }
  if (outcome === "research-topic" && shape === "managed") {
    edits.push({ path: ["agent", "tools"], value: [...RESEARCH_TOOLS] });
  }
  if (outcome === "maintain-project") {
    edits.push({ path: ["agent", "tools"], value: [...PROJECT_TOOLS] });
    const repo = at("repo");
    if (repo !== undefined) {
      const checks = argvOf(at("checks") ?? "");
      edits.push({
        path: ["repositories"],
        value: {
          [PROJECT_BINDING]: {
            host: "github",
            repo,
            ...gateBy(checks.length > 0 ? [checks] : []),
          },
        },
      });
    }
  }
  const lanes = lanesFor(outcome, answers);
  if (lanes !== undefined) edits.push({ path: ["schedule"], value: lanes });
  const usd = at("budget");
  if (usd !== undefined) edits.push({ path: ["budget"], value: { usd: Number(usd) } });
  return edits;
}

/**
 * The spec an outcome and its answers make: the shape's seed with every answer's edit
 * applied and the whole document re-validated. Throws {@link AnswerError} for an answer that
 * is not one, and `SpecPatchError` when the settings do not make a valid spec.
 */
export function specFromAnswers(
  outcome: OutcomeId,
  answers: Answers,
  extra: readonly SpecEdit[] = [],
  intent: IntentDraft = {},
): { readonly yaml: string; readonly shape: string } {
  const shape = shapeFor(outcome, answers);
  const result = applySpecEdits(seedFor(shape), [
    ...answersToEdits(outcome, answers, intent),
    ...extra,
  ]);
  return { yaml: result.yaml, shape };
}

/** The shape template with this id, or `undefined`. */
export function shapeTemplate(id: string): ShapeTemplate | undefined {
  return SHAPE_TEMPLATES.find((t) => t.id === id);
}

/** Why a session cannot start from this pair, or `undefined` when it can. */
export function startProblem(
  outcome: OutcomeId | null,
  template: string | undefined,
): string | undefined {
  if (template === undefined) {
    return outcome === null ? "Pick what you want help with first." : undefined;
  }
  if (shapeTemplate(template) === undefined) return "There is no shape with that name.";
  return outcome === null || outcome === "something-else"
    ? undefined
    : "A shape is picked only for something else; the other choices pick their own.";
}

/**
 * The outcome a start is kept with. A shape picked on its own is "something else", so its
 * name, its purpose and its spending limit are asked.
 *
 * First consumers: Home's `creation.start` and `crewhaus create start`.
 */
export function startedOutcome(
  outcome: OutcomeId | undefined,
  template: string | undefined,
): OutcomeId | null {
  return outcome ?? (template === undefined ? null : "something-else");
}

/**
 * The spec a picked shape and its answers make: the shape's own seed, with the name, model
 * and instructions its form asks for, and for "something else" the purpose and the spending
 * limit too. A shape of steps, nodes or roles gets the purpose in the first one's
 * instructions, after its own.
 */
export function specFromTemplate(
  template: ShapeTemplate,
  outcome: OutcomeId | null,
  answers: Answers,
  intent: IntentDraft = {},
): { readonly yaml: string; readonly shape: string } {
  const edits: SpecEdit[] = [];
  if (outcome === null) {
    for (const [key, path] of Object.entries(template.answers)) {
      const value = answers[key];
      if (value !== undefined && value !== "") edits.push({ path, value });
    }
  } else {
    const seed = parseYaml(template.seed) as Record<string, unknown>;
    const first = placesIn(seed)?.instructions[0] ?? ["agent", "instructions"];
    for (const edit of answersToEdits(outcome, answers, intent)) {
      if (edit.path[0] !== "agent" || first[0] === "agent") edits.push(edit);
    }
    const said = personLines(answers, intent);
    if (first[0] !== "agent" && said.length > 0) {
      const own = String(valueAt(seed, first) ?? "").trimEnd();
      edits.push({ path: first, value: `${[own, ...said].join("\n")}\n` });
    }
    const model = answers["model"];
    const path = template.answers["model"];
    if (model !== undefined && model !== "" && path !== undefined) {
      edits.push({ path, value: model });
    }
  }
  return { yaml: applySpecEdits(template.seed, edits).yaml, shape: template.target };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}
