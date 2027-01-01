/**
 * The home area: what Home itself lets a person take away from a harness, and what Home
 * says about itself (#524, #507, #513). Static data, like every area module.
 *
 * Home's own reads: its status line (`home.status`: which host it runs on and how it is
 * reached, and its harnesses counted by what they are doing, only those the caller may
 * read), this period's spend of every harness the caller may read (`home.spend`), and who
 * may work on one harness (`home.harnessAccess`). A count or an amount Home cannot know is
 * left out with a note, never shown as zero.
 *
 * Exports: the spec as the masked YAML Home shows, one evaluation run's results as CSV or
 * JSONL, and the whole harness as an archive Home writes on its own computer, under its
 * own folder, through `crewhaus state backup`. The spec and results answers are JSON
 * envelopes the browser saves, so every one passes the same masker as any other answer;
 * the archive is never sent to a browser.
 *
 * The assistant (#523; `crewhaus/docs` `module-briefs/301-hangar-server.md`): a member asks about
 * the object they are viewing, and Home answers from what that member may read there. It
 * reads and suggests; a suggestion is an ordinary operation the member then takes with its
 * own button. Under an owner's rule it may also propose a plan: a short list of operations
 * Home keeps and shows, run as the member once they confirm it (`assistant.act`). A
 * conversation is kept in memory only, under a `cnv_` id.
 *
 * The core declares the `harness`, `evalrun` and `session` ref kinds and every permission
 * used here but one: `home.assistant.use`, who may ask, is this module's own.
 */
import type { CommandReceipt } from "../commands.js";
import { READ, TWINS, WORKSPACE_COMMAND } from "../operations/shared.js";
import { deepFreeze } from "../util.js";
import type { AreaModule } from "./types.js";

/** What an evaluation results export can be. */
export const EXPORT_FORMATS = deepFreeze(["csv", "jsonl"] as const);

export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** `exports.spec`: the masked spec, ready to save. */
export type SpecExport = {
  readonly filename: string;
  readonly contentType: "application/yaml";
  /** The masked YAML, its first line saying so. */
  readonly text: string;
  /** Where the real file is on Home's computer, for a caller who sees host paths. */
  readonly note: string | null;
};

/** `exports.evalResults`: one run's rows, as CSV or JSONL, masked. */
export type EvalResultsExport = {
  readonly filename: string;
  readonly contentType: "text/csv" | "application/x-ndjson";
  readonly format: ExportFormat;
  readonly runId: string;
  readonly text: string;
  readonly rows: number;
  readonly masked: true;
};

/** What `exports.harness` answers beside its receipt: where the archive goes, and how. */
export type HarnessExportStarted = {
  /** The archive's path on Home's computer. */
  readonly path: string;
  /** The command the job runs, as it would be typed in the harness folder. */
  readonly command: string;
  /** The job that writes it; `null` on a repeated request, which starts nothing new. */
  readonly job: { readonly jobId: string; readonly state: string } | null;
};

/** One archive in a harness's exports folder. */
export type HarnessExportRow = {
  readonly name: string;
  readonly bytes: number;
  readonly at: string;
};

/** `exports.list`: the archives Home wrote for a harness, newest first. */
export type HarnessExportList = {
  readonly exports: readonly HarnessExportRow[];
  readonly note: string;
};

/** How a browser reached Home: on its own computer, over the local network, or through a proxy. */
export const HOME_REACHED_BY = deepFreeze(["loopback", "lan", "proxy"] as const);

export type HomeReachedBy = (typeof HOME_REACHED_BY)[number];

/** The status line's counts; a count Home cannot know is absent, with a note. */
export type HomeStatusCounts = {
  readonly harnesses?: number;
  readonly needsYou?: number;
  readonly working?: number;
  readonly paused?: number;
  readonly notResponding?: number;
  readonly waitingForBudget?: number;
};

/** `home.status`: Home's host, its version, its service, and its harnesses by state. */
export type HomeStatus = {
  readonly host: {
    /** For a caller who manages Home's settings. */
    readonly name?: string;
    readonly loopback: boolean;
    readonly reachedBy: HomeReachedBy;
  };
  readonly version: string;
  readonly service: {
    /** Whether Home runs as a service on its computer; `unknown` when it cannot tell. */
    readonly installed: boolean | "unknown";
    readonly autostart?: boolean;
  };
  readonly counts: HomeStatusCounts;
  /** Why a count is left out, one line per count. */
  readonly notes?: readonly { readonly count: string; readonly note: string }[];
  readonly asOf: string;
};

/** One harness's spend this period, from its budget fold. Unknown is never `$0`. */
export type SpendRow = {
  readonly harness: string;
  readonly name: string;
  /** Whether the harness has a period to report: `false` names why in `why` and `note`. */
  readonly present: boolean;
  readonly why?: "no_period" | "spec_unreadable";
  readonly note: string;
  readonly verb: string;
  readonly periodId?: string;
  readonly every?: "day" | "week" | "month";
  readonly renewsAt?: string;
  readonly timezone?: string;
  readonly capUsdMicros?: number;
  readonly extensionsUsdMicros?: number;
  readonly spentUsdMicros?: number;
  readonly reservedUsdMicros?: number;
  /** Settled calls nothing could price: their cost is unknown. */
  readonly unknownCalls?: number;
  readonly exhausted?: boolean;
  /** Lines past the read caps were left out, so the amounts are lower bounds. */
  readonly truncated?: boolean;
};

/** `home.spend`: this period's spend of every harness the caller may read, and its total. */
export type HomeSpend = {
  readonly rows: readonly SpendRow[];
  readonly totals: {
    /** Harnesses with a period, counted in the totals. */
    readonly harnesses: number;
    readonly capUsdMicros: number;
    readonly spentUsdMicros: number;
    readonly reservedUsdMicros: number;
    readonly unknownCalls: number;
    /** Some cost is unknown or was not read, so the totals are at least these. */
    readonly lowerBound?: true;
  };
  readonly asOf: string;
};

/** One of a member's grants that covers a harness, in plain terms. */
export type HarnessAccessGrant = {
  /** On a grant for this harness alone, and only for a caller who manages access. */
  readonly id?: string;
  readonly role: string;
  /** Where the grant applies: the whole Home, a group, or this harness. */
  readonly scope: "home" | "group" | "harness";
  readonly expiresAt?: string;
};

/** Someone who may work on a harness: no secret, no linked-account id. */
export type HarnessAccessMember = {
  readonly principal: string;
  readonly name?: string;
  readonly kind: "member" | "service";
  readonly grants: readonly HarnessAccessGrant[];
};

/** `home.harnessAccess`: who may work on one harness. */
export type HarnessAccess = {
  readonly harness: string;
  readonly members: readonly HarnessAccessMember[];
  readonly note: string;
};

/** What Home's assistant can do now. Anything but `on` answers no question. */
export const ASSISTANT_STATES = deepFreeze([
  "on",
  "off",
  "no-model",
  "no-credential",
  "provider-changed",
  "unavailable",
] as const);

export type AssistantState = (typeof ASSISTANT_STATES)[number];

/** The longest question the assistant takes, in characters. */
export const ASSISTANT_QUESTION_MAX = 4_000;

/** The most one member may use the assistant in a day (UTC). */
export type AssistantCaps = {
  /** Over answers whose cost is known. */
  readonly dailyCapUsd: number;
  /** Over answers whose cost is unknown. */
  readonly dailyCapAnswers: number;
};

/** What the caller used today: priced answers by cost, the others counted. */
export type AssistantUsedToday = {
  readonly costUsdMicros: number;
  readonly unpricedAnswers: number;
};

/** `assistant.status`: whether the assistant answers, and for whom. */
export type AssistantStatus = {
  readonly state: AssistantState;
  /** The provider and the model that answer: for someone who may ask or set this up. */
  readonly provider?: string;
  readonly model?: string;
  readonly caps?: AssistantCaps;
  /** The caller's own use. */
  readonly usedToday?: AssistantUsedToday;
  /** Whether the caller may ask about at least one harness they can see. */
  readonly mayAsk: boolean;
  /** Whether this release lets an owner turn on a rule for what the assistant may carry out. */
  readonly actsReleased: boolean;
  readonly note: string;
};

/** `assistant.ask`: one question about one object, in a conversation or starting one. */
export type AssistantAskRequest = {
  readonly question: string;
  /** The object asked about, as a ref. */
  readonly about: string;
  readonly conversation?: string;
};

/** Why something the assistant looked at was not shown to the model. */
export const ASSISTANT_WITHHELD_REASONS = deepFreeze([
  "instructions",
  "people",
  "too-large",
] as const);

export type AssistantWithheldReason = (typeof ASSISTANT_WITHHELD_REASONS)[number];

/** Something the answer was made from: where it is, and what it is. */
export type AssistantUsed = {
  readonly ref: string;
  readonly operation: string;
  readonly label: string;
};

export type AssistantWithheld = {
  readonly ref?: string;
  readonly operation: string;
  readonly reason: AssistantWithheldReason;
};

/** One value a suggested action would send, in Home's words. */
export type AssistantSuggestionDetail = {
  readonly label: string;
  readonly text: string;
  /** The moment a date in `text` names, for a page that shows it in its reader's time. */
  readonly at?: string;
};

/** An action the member may take: an ordinary operation, never one already done. */
export type AssistantSuggestion = {
  readonly operation: string;
  readonly params: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, unknown>>;
  readonly title: string;
  readonly consequence: string;
  /** All it would act on and send, what it acts on first. A member confirms these. */
  readonly details: readonly AssistantSuggestionDetail[];
  /** How the member confirms it: a dialog, or by typing the harness's name. */
  readonly rung: "confirm" | "typed";
  /** The command that does exactly the same, when there is one. */
  readonly twin: string | null;
  /** Whether the caller holds the permission it needs. */
  readonly mayRun: boolean;
  /** The role that holds it, when the caller does not. */
  readonly needs?: string;
  /** The model's own words for why. They may be wrong. */
  readonly reason: string;
};

/** One operation of a plan, in Home's words: all a member confirms. */
export type AssistantPlanOperation = {
  readonly operation: string;
  readonly title: string;
  readonly consequence: string;
  /** All it would act on and send, what it acts on first. */
  readonly details: readonly AssistantSuggestionDetail[];
  /** The command that does exactly the same, when there is one. */
  readonly twin: string | null;
};

/**
 * What the assistant proposes to carry out, and Home holds until the member confirms it. It
 * runs nothing by itself.
 */
export type AssistantPlan = {
  /** Which question of the conversation it answers. */
  readonly plan: number;
  /** Over everything the plan holds: a confirmation names exactly this plan. */
  readonly planDigest: string;
  /** The owner's rule that allows it. */
  readonly rule: string;
  readonly revision: number;
  /** In the order they would run. None: nothing is held, and there is nothing to confirm. */
  readonly operations: readonly AssistantPlanOperation[];
  /** What was left out because the member may not do it, and the role that may. */
  readonly cannot: readonly { readonly title: string; readonly needs: string }[];
};

/** `assistant.ask`: the answer, what it was made from, and what it cost. */
export type AssistantAnswer = {
  readonly conversation: string;
  /** Which question of the conversation this answers, from 1. */
  readonly turn: number;
  readonly kind: "answer" | "suggestion";
  readonly text: string;
  readonly used: readonly AssistantUsed[];
  readonly withheld: readonly AssistantWithheld[];
  /** Records that read suspiciously, and were shown to the model all the same. */
  readonly warned: number;
  readonly suggestions: readonly AssistantSuggestion[];
  /** Suggestions the model made that Home does not offer. */
  readonly dropped: number;
  readonly plan?: AssistantPlan;
  /** Something that was read looked like instructions, so no plan can be proposed here. */
  readonly actWithheld?: true;
  readonly usage: {
    readonly in: number;
    readonly out: number;
    /** `null` when the model has no known price: unknown, never zero. */
    readonly costUsdMicros: number | null;
    readonly model: string;
    readonly provider: string;
  };
  readonly usedToday: AssistantUsedToday;
};

/** `assistant.act`: the plan a member confirms, by its number and its digest. */
export type AssistantActRequest = {
  readonly plan: number;
  readonly planDigest: string;
};

/**
 * How one operation of a confirmed plan ended. `recorded`: it is on record, and the harness's
 * build does not enforce it. `started`: it goes on after the answer. `not-run`: one before it
 * ended the plan.
 */
export const ASSISTANT_ACT_STATES = deepFreeze([
  "done",
  "recorded",
  "started",
  "refused",
  "failed",
  "unknown",
  "not-run",
] as const);

export type AssistantActState = (typeof ASSISTANT_ACT_STATES)[number];

/** `assistant.act`: the plan's own receipt, and how each of its operations ended. */
export type AssistantActed = {
  readonly receipt: CommandReceipt;
  readonly operations: readonly {
    readonly operation: string;
    readonly title: string;
    readonly state: AssistantActState;
    /** The operation's own receipt, by its id. */
    readonly cmd?: string;
  }[];
};

/** `assistant.settings.set`: the owner's switch, who it sends questions to, and the caps. */
export type AssistantSettingsRequest = {
  readonly enabled?: boolean;
  /** Turning it on names the provider the owner was shown. */
  readonly provider?: string;
  readonly dailyCapUsd?: number;
  readonly dailyCapAnswers?: number;
};

const SAVED_HERE =
  "Home writes the archive on its own computer and names the path; copy it from there. `crewhaus state backup --out <path>` makes one in the harness folder.";

export const HOME_MODULE = {
  area: "home",
  operations: [
    {
      id: "exports.spec",
      method: "GET",
      path: "/api/v1/harnesses/{h}/spec/export",
      permission: "h.read",
      receipt: "none",
      idempotency: "none",
      request: "noBody",
      response: "specExport",
      cliTwin: null,
      noTwinReason:
        "The spec is the harness folder's `crewhaus.yaml`; this export is the masked copy Home shows.",
      qualifiers: [],
    },
    {
      id: "exports.evalResults",
      method: "GET",
      path: "/api/v1/harnesses/{h}/evalruns/{run}/export",
      permission: "h.read.content",
      receipt: "none",
      idempotency: "none",
      request: "exportFormatQuery",
      response: "evalResultsExport",
      cliTwin: null,
      noTwinReason:
        "`crewhaus eval-report export --runs <run-dir> --format csv` writes the same rows, unmasked, in the harness folder.",
      qualifiers: [],
    },
    {
      id: "exports.harness",
      method: "POST",
      path: "/api/v1/harnesses/{h}/exports",
      permission: "h.files.raw",
      receipt: "harness",
      idempotency: "accepted",
      request: "emptyRequest",
      response: "harnessExportAccepted",
      cliTwin: null,
      noTwinReason: SAVED_HERE,
      qualifiers: [],
    },
    {
      id: "exports.list",
      method: "GET",
      path: "/api/v1/harnesses/{h}/exports",
      permission: "h.files.raw",
      receipt: "none",
      idempotency: "none",
      request: "noBody",
      response: "harnessExportList",
      cliTwin: null,
      noTwinReason: "The archives are files in Home's own folder; no command lists them.",
      qualifiers: [],
    },
    {
      id: "home.status",
      method: "GET",
      path: "/api/v1/home/status",
      permission: "home.read",
      receipt: "none",
      idempotency: "none",
      request: "noBody",
      response: "homeStatus",
      cliTwin: TWINS.hangarStatus,
      qualifiers: ["filtered"],
    },
    {
      id: "home.spend",
      method: "GET",
      path: "/api/v1/spend",
      permission: "home.read",
      receipt: "none",
      idempotency: "none",
      request: "noBody",
      response: "homeSpend",
      cliTwin: null,
      noTwinReason:
        "Home lists every harness here; `crewhaus budget show --harness <id>` shows one.",
      qualifiers: ["filtered"],
    },
    {
      id: "home.harnessAccess",
      method: "GET",
      path: "/api/v1/harnesses/{h}/access",
      permission: "h.access.view",
      receipt: "none",
      idempotency: "none",
      request: "noBody",
      response: "harnessAccess",
      cliTwin: null,
      noTwinReason:
        "`crewhaus access members` lists everyone with access to this Home; no command narrows it to one harness.",
      qualifiers: [],
    },
    {
      ...READ,
      id: "assistant.status",
      method: "GET",
      path: "/api/v1/assistant",
      permission: "home.read",
      request: "noBody",
      response: "assistantStatus",
      cliTwin: null,
      noTwinReason: "`crewhaus api assistant.status` sends the same request.",
      qualifiers: [],
    },
    {
      ...READ,
      id: "assistant.ask",
      method: "POST",
      path: "/api/v1/assistant/turns",
      permission: "home.assistant.use",
      noReceiptReason: "it reads records and changes none; the answer is not kept",
      request: "assistantAskRequest",
      response: "assistantAnswer",
      cliTwin: null,
      noTwinReason: "`crewhaus api assistant.ask --body-file <file>` sends the same request.",
      qualifiers: [],
      modelBound: { question: { origin: "api", at: "write" } },
    },
    {
      ...WORKSPACE_COMMAND,
      id: "assistant.act",
      method: "POST",
      path: "/api/v1/assistant/turns/{cnv}/act",
      permission: "home.assistant.use",
      request: "assistantActRequest",
      response: "assistantActed",
      cliTwin: null,
      noTwinReason: "`crewhaus api assistant.act --body-file <file>` sends the same request.",
      qualifiers: ["human-only"],
    },
    {
      ...WORKSPACE_COMMAND,
      id: "assistant.settings.set",
      method: "PUT",
      path: "/api/v1/assistant/settings",
      permission: "home.settings.manage",
      request: "assistantSettingsRequest",
      response: "commandAccepted",
      cliTwin: null,
      noTwinReason:
        "`crewhaus api assistant.settings.set --body-file <file>` sends the same request.",
      qualifiers: ["human-only"],
    },
  ],
  grammars: [
    // A conversation with the assistant.
    { prefix: "cnv", grammar: "ulid" },
  ],
  refKinds: [],
  eventFamilies: [],
  machines: {},
  commandKinds: [
    {
      id: "exports.harness",
      permission: "h.files.raw",
      idempotent: true,
      effect: "local",
      cliTwin: null,
    },
    {
      id: "assistant.settings.set",
      permission: "home.settings.manage",
      idempotent: true,
      effect: "local",
      cliTwin: null,
    },
    {
      id: "assistant.act",
      permission: "home.assistant.use",
      idempotent: false,
      effect: "local",
      cliTwin: null,
    },
  ],
  permissions: [
    // Who may ask the assistant, decided on the harness they ask about. Its scope is the
    // harness although its name is Home's: a home-scoped permission above viewer is held
    // only through a grant over the whole Home, and an operator invited to one harness
    // asks about that harness.
    { id: "home.assistant.use", scope: "harness", floor: "operator", service: "never" },
  ],
} as const satisfies AreaModule;
