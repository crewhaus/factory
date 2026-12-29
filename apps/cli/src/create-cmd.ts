/**
 * `crewhaus create <verb>`: set a harness up step by step, stop anywhere, and pick it up
 * later (#515, module brief 337). It works on the same sessions Home shows, through the same
 * engine and the same one-change-at-a-time hold, so a running Home and a terminal never
 * interleave. Each change writes its receipt before it acts.
 *
 * | Verb | What |
 * |---|---|
 * | `catalog` · `list` · `show <session>` | what you can start from; your sessions; one of them |
 * | `start --outcome <id>` or `--template <shape>` | a new session |
 * | `add <session> <source>` · `exclude <session> <source-id>` | a repository, folder, link or file to read, or to leave out |
 * | `discover` · `reflect` | read the sources; read them with Home's model, when that is released |
 * | `answer <session> <question> <answer>` · `agree` | the questions, and what the harness may do |
 * | `generate` · `resume` · `cancel` · `cleanup` | make it; go on after a stop; close it; remove what it made |
 * | `build` · `rehearse` · `gates` · `activate` | build it, run one job on that build, see what activating it needs, activate it (`./create-made`) |
 * | `model` | the model Home itself may ask; only Home's owner sets it |
 *
 * Every name and text a source, a person or a file supplies is printed escaped.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import {
  type LocalIdentity,
  MODEL_CONNECTION_PROVIDERS,
  type ModelConnection,
  modelConnectionOf,
  readModelConnection,
  writeOwnerBlock,
} from "@crewhaus/access-control";
import {
  AGREEMENT_PRESETS,
  type CommandReceipt,
  type CreationAgreementView,
  type CreationBuiltView,
  type CreationSessionView,
  EXIT_FOR_ERROR,
  type ErrorCode,
  REPO_SLUG_RE,
  type ReceiptEffect,
  isId,
  mintId,
} from "@crewhaus/control-contract";
import { agreementApprovalState, readAgreementApprovals } from "@crewhaus/control-records";
import {
  type ControlService,
  MODEL_SETTINGS_REF,
  MODEL_SET_KIND,
  currentLocalIdentity,
  fileAgreementApproval,
  modelSetBody,
  outcomeOf,
  recordGeneratedOnHarness,
  withdrawAgreementApprovals,
} from "@crewhaus/control-service";
import {
  type OutcomeId,
  REFLECTION_RELEASED,
  type SessionViewer,
  argvOf,
  catalogView,
  generateHarness,
  harnessFolderFor,
  normalAnswer,
  plannedGeneration,
  plannedName,
  reflectionView,
  resourceId,
  sessionSummary,
  sessionView,
  shapeTemplate,
  startedFrom,
  startedOutcome,
} from "@crewhaus/creation-engine";
import {
  type AgreementDraft,
  type ResumePlan,
  SESSION_FILES_REFUSED,
  SessionError,
  type SessionHolder,
  type SourceAdd,
  UPLOAD_CAPS,
  addToTray,
  answerQuestion,
  busyForCancel,
  cancelSession,
  cleanup,
  connectionSource,
  connectionTo,
  editAgreement,
  isFileError,
  leaveOut,
  listSessions,
  madeItems,
  openSession,
  pathReconcilers,
  readSession,
  registryReconciler,
  resume,
  runCreationJob,
  sessionBusy,
  sessionExists,
  sessionHolder,
  startedFolder,
  uploadToTray,
} from "@crewhaus/creation-engine/session";
import { demoAvailability } from "@crewhaus/hangar-server/onboarding";
import { placeholderIssues } from "@crewhaus/hangar-server/spec-commit";
import { openHangarRegistry, resolveHangarRoot } from "@crewhaus/harness-registry";
import { mergedSpawnEnv } from "@crewhaus/harness-supervisor";
import { RESERVED_ENV_NAMES } from "@crewhaus/harness-supervisor/job-kinds";
import { terminalSafe } from "@crewhaus/run-inspect";
import { sandboxAvailableFromEnv } from "@crewhaus/sandbox";
import { approvalsCommand } from "./approvals-cmd";
import { creationDeps, jobLine } from "./create-job";
import type { RunSelf } from "./create-made";
import { directControl } from "./daemon-cmd";
import { type FamilyArgs, parseFamilyArgs as parseArgs } from "./family-args";
import { type TemplateOffer, signedTemplates } from "./marketplace-cli";
import { homeOwnerCheck, specOwnerCheck } from "./owner-check";
import { jsonOut } from "./printable";
import { daemonIsLive } from "./retire-cmd";
import { shellQuote } from "./schedule-generate";
import type { CliFamily } from "./verbs";

const COMMON = { json: "boolean" } as const;

export const CLI_FAMILY = {
  verb: "create",
  since: "0.9.0",
  sub: {
    catalog: { flags: COMMON },
    list: { flags: COMMON },
    show: { flags: COMMON },
    start: { flags: { ...COMMON, outcome: "value", template: "value" } },
    add: { flags: { ...COMMON, name: "value" } },
    exclude: { flags: COMMON },
    discover: { flags: COMMON },
    reflect: { flags: COMMON },
    answer: { flags: { ...COMMON, unknown: "boolean" } },
    agree: {
      flags: { ...COMMON, preset: "value", check: "values", "checks-on-this-computer": "boolean" },
    },
    generate: { flags: { ...COMMON, dir: "value" } },
    build: { flags: { ...COMMON, check: "boolean" } },
    rehearse: {
      flags: {
        ...COMMON,
        case: "value",
        "input-file": "value",
        "allow-code": "value",
        "jobs-per-week": "value",
      },
    },
    gates: { flags: COMMON },
    activate: { flags: { ...COMMON, deployment: "value", host: "value", ack: "values" } },
    resume: { flags: COMMON },
    cancel: { flags: COMMON },
    cleanup: {
      flags: { ...COMMON, yes: "boolean", only: "values", "confirm-name": "value" },
    },
    model: { flags: { ...COMMON, "key-variable": "value", clear: "boolean" } },
  },
} as const satisfies CliFamily;

type Sub = keyof typeof CLI_FAMILY.sub;

export type CreateDeps = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly control?: () => ControlService;
  readonly identity?: LocalIdentity;
  readonly now?: () => number;
  /** The signed templates the catalog offers. Absent: the registry the environment names. */
  readonly templates?: () => Promise<TemplateOffer>;
  /** Runs `crewhaus` in a harness's folder. Absent: this program, in a process of its own. */
  readonly runSelf?: RunSelf;
  /** Prints a line before a command goes on, for the person at a terminal. Absent: nobody is there. */
  readonly tell?: (line: string) => void;
};

/** Says a line at this terminal at once; nobody is told when the output goes somewhere else. */
const atTerminal = (): ((line: string) => void) | undefined =>
  process.stdout.isTTY === true
    ? (line) => {
        process.stdout.write(`${terminalSafe(line)}\n`);
      }
    : undefined;

export type CreateOutput = { readonly lines: readonly string[]; readonly exitCode: number };

const USAGE = [
  "usage: crewhaus create catalog | list | show <session>",
  "       crewhaus create start --outcome <id> | --template <shape>",
  "       crewhaus create add <session> <owner/name | con_id | folder | link | file>",
  "       crewhaus create exclude <session> <source-id>",
  "       crewhaus create discover | reflect <session>",
  "       crewhaus create answer <session> <question> <answer>   (or --unknown)",
  "       crewhaus create agree <session> [--preset observe|prepare|operate]",
  "                             [--check '<command>']... [--checks-on-this-computer]",
  "       crewhaus create generate <session> [--dir <folder>]",
  "       crewhaus create build <session> [--check]",
  "       crewhaus create rehearse <session> [--case <id> | --input-file <file>]",
  "                             [--allow-code sandbox|host] [--jobs-per-week <n>]",
  "       crewhaus create gates <session>",
  "       crewhaus create activate <session> --deployment <dep> [--host here|service]",
  "                             [--ack <name>]...   (in a terminal, the newest build)",
  "       crewhaus create resume | cancel <session>",
  "       crewhaus create cleanup <session> [--yes] [--only <id>]... [--confirm-name <folder>]",
  "       crewhaus create model [set <provider>/<model> [--key-variable NAME]] [--clear]",
  "  Set a harness up step by step. Each step is saved, so you can stop and pick it up later,",
  "  here or in Home. Nothing runs until you start the harness. --json prints the record.",
];

export class CreateCmdError extends Error {
  constructor(
    message: string,
    readonly code: ErrorCode = "invalid",
    readonly hint?: string,
  ) {
    super(message);
  }
}

const SESSION_CODES: Readonly<Record<SessionError["code"], ErrorCode>> = {
  not_found: "not_found",
  invalid: "invalid",
  too_large: "invalid",
  forbidden: "forbidden",
  conflict: "conflict",
  illegal: "conflict",
  busy: "conflict",
  unavailable: "unavailable",
};

const exitFor = (code: ErrorCode): number => EXIT_FOR_ERROR[code] ?? 1;

export async function runCreateCommand(
  argv: readonly string[],
  deps: CreateDeps = {},
): Promise<CreateOutput> {
  const out = await commandLines(argv, deps);
  return { ...out, lines: out.lines.map(terminalSafe) };
}

async function commandLines(argv: readonly string[], deps: CreateDeps): Promise<CreateOutput> {
  const sub = argv[0];
  if (sub === undefined || argv.includes("--help") || argv.includes("-h")) {
    return { lines: USAGE, exitCode: 0 };
  }
  if (!Object.hasOwn(CLI_FAMILY.sub, sub)) {
    throw new Error(
      `unknown create verb "${sub}" (expected: ${Object.keys(CLI_FAMILY.sub).join(" | ")})`,
    );
  }
  const verb = sub as Sub;
  const label = `create ${verb}`;
  const rest = argv.slice(1);
  const args = parseArgs(label, rest, CLI_FAMILY.sub[verb].flags);
  const env = deps.env ?? process.env;
  try {
    return await runVerb(verb, args, env, deps);
  } catch (err) {
    if (err instanceof CreateCmdError) {
      return {
        lines: [
          `create ${verb}: ${err.message}`,
          ...(err.hint !== undefined ? [`  try: ${err.hint}`] : []),
        ],
        exitCode: exitFor(err.code),
      };
    }
    if (err instanceof SessionError) {
      return {
        lines: [`create ${verb}: ${err.message}`],
        exitCode: exitFor(SESSION_CODES[err.code]),
      };
    }
    throw err;
  }
}

export type Context = {
  readonly verb: Sub;
  readonly args: FamilyArgs;
  readonly json: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly hangarRoot: string;
  /** Where the sessions are. */
  readonly root: string;
  readonly viewer: SessionViewer;
  readonly identity: LocalIdentity;
  readonly control: () => ControlService;
  readonly now: () => number;
  readonly templates: () => Promise<TemplateOffer>;
  /** Runs this `crewhaus` in a harness's folder: a build and a rehearsal are its own commands. */
  readonly runSelf: RunSelf;
  /** Says a line to the person at a terminal before the command goes on; absent with nobody there. */
  readonly tell?: (line: string) => void;
};

function contextOf(
  verb: Sub,
  args: FamilyArgs,
  env: Readonly<Record<string, string | undefined>>,
  deps: CreateDeps,
): Context {
  const hangarRoot = resolveHangarRoot(env);
  const identity = deps.identity ?? currentLocalIdentity();
  const owner = homeOwnerCheck(env, { identity });
  const tell = deps.tell ?? atTerminal();
  return {
    ...(tell !== undefined ? { tell } : {}),
    verb,
    args,
    json: args.booleans.has("json"),
    env,
    cwd: deps.cwd ?? process.cwd(),
    hangarRoot,
    root: join(hangarRoot, "creation"),
    // Whoever can run this reads Home's own files: they see every session and every folder.
    viewer: {
      ...(owner.principal !== undefined ? { actor: owner.principal } : {}),
      managesHome: true,
      managesRegistry: true,
      owner: owner.ok,
    },
    identity,
    control: () => deps.control?.() ?? directControl({ env, identity }),
    now: deps.now ?? Date.now,
    templates: deps.templates ?? signedTemplates(env),
    runSelf:
      deps.runSelf ?? (async (argv, opts) => (await import("./create-made")).runSelf(argv, opts)),
  };
}

/** The session the first argument names. */
export function sessionArg(cx: Context): string {
  const crs = cx.args.positional[0];
  if (crs === undefined) {
    throw new CreateCmdError("name a session, crs_…", "invalid", "crewhaus create list");
  }
  if (!isId("crs", crs) || !sessionExists(cx.root, crs)) {
    throw new CreateCmdError("no session has that id here", "not_found", "crewhaus create list");
  }
  return crs;
}

const modelOf = (hangarRoot: string): string | null => {
  const read = readModelConnection(hangarRoot);
  return read.state === "set" ? `${read.connection.provider}/${read.connection.model}` : null;
};

type Made = {
  /** What the record shows under --json, beside the receipt. */
  readonly extra?: Readonly<Record<string, unknown>>;
  readonly lines: readonly string[];
  /** What its receipt says it did. */
  readonly effects?: readonly ReceiptEffect[];
};
type Refused = {
  readonly refused: ErrorCode;
  readonly lines: readonly string[];
  /** It started and could not be finished, so its receipt says failed. */
  readonly failed?: true;
};
export type Ended = Made | Refused;

/**
 * One change to a session as a receipted command in Home's ledger. A session another command
 * is changing refuses it before there is a receipt.
 */
async function act(
  cx: Context,
  kind: string,
  crs: string | undefined,
  body: Readonly<Record<string, unknown>>,
  run: (receipt: CommandReceipt) => Ended | Promise<Ended>,
  busy: (holder: SessionHolder) => SessionError = sessionBusy,
): Promise<CreateOutput> {
  const holder = crs !== undefined ? sessionHolder(cx.root, crs) : undefined;
  if (holder !== undefined) throw busy(holder);
  const target = crs !== undefined ? `home/creation/${crs}` : undefined;
  return receipted(cx, { kind, body, ...(target !== undefined ? { target } : {}) }, async (r) => {
    try {
      return await run(r);
    } catch (err) {
      if (!isFileError(err)) throw err;
      const lines = [`create ${cx.verb}: ${SESSION_FILES_REFUSED}`];
      return { refused: "unavailable", failed: true, lines };
    }
  });
}

/** Run one change under a receipt, in Home's ledger unless it names a harness's own. */
export async function receipted(
  cx: Context,
  command: {
    readonly kind: string;
    readonly target?: string;
    readonly ledger?: { readonly harness: string };
    readonly body: Readonly<Record<string, unknown>>;
  },
  run: (receipt: CommandReceipt) => Ended | Promise<Ended>,
): Promise<CreateOutput> {
  const answer = await cx
    .control()
    .commands.submit<Ended>({ ledger: "workspace", ...command, via: "cli" }, async (receipt) => {
      let value: Ended;
      try {
        value = await run(receipt);
      } catch (err) {
        if (!(err instanceof SessionError)) throw err;
        value = { refused: SESSION_CODES[err.code], lines: [`create ${cx.verb}: ${err.message}`] };
      }
      return {
        settle:
          "refused" in value
            ? {
                state: value.failed === true ? ("failed" as const) : ("rejected" as const),
                outcome: outcomeOf(value.refused),
              }
            : {
                state: "succeeded" as const,
                ...(value.effects !== undefined ? { effects: value.effects } : {}),
              },
        value,
      };
    });
  if (!answer.ok) {
    return {
      lines: [`create ${cx.verb}: ${answer.refusal.message}`],
      exitCode: exitFor(answer.refusal.code),
    };
  }
  const value = answer.replayed ? undefined : answer.value;
  if (value === undefined) return { lines: [`  receipt ${answer.receipt.id}`], exitCode: 0 };
  if ("refused" in value) return { lines: value.lines, exitCode: exitFor(value.refused) };
  return cx.json
    ? { lines: [jsonOut({ receipt: answer.receipt, ...(value.extra ?? {}) })], exitCode: 0 }
    : { lines: [...value.lines, `  receipt ${answer.receipt.id}`], exitCode: 0 };
}

async function runVerb(
  verb: Sub,
  args: FamilyArgs,
  env: Readonly<Record<string, string | undefined>>,
  deps: CreateDeps,
): Promise<CreateOutput> {
  const cx = contextOf(verb, args, env, deps);
  switch (verb) {
    case "catalog":
      return catalogLines(cx);
    case "list":
      return listLines(cx);
    case "show":
      return showLines(cx);
    case "start":
      return start(cx);
    case "add":
      return add(cx);
    case "exclude": {
      const crs = sessionArg(cx);
      const csrc = cx.args.positional[1];
      if (csrc === undefined) throw new CreateCmdError("name the source to leave out, csrc_…");
      return act(cx, "creation.sources.exclude", crs, { source: csrc }, (receipt) => {
        const { id } = leaveOut(cx.root, crs, csrc, { cmd: receipt.id });
        return {
          lines: [`Left out ${id}: it is not read or sent anywhere.`],
          extra: { source: id },
        };
      });
    }
    case "discover":
    case "reflect":
      return readSourcesNow(cx, verb);
    case "answer":
      return answer(cx);
    case "agree":
      return agree(cx);
    case "generate":
      return generate(cx);
    case "build":
      return (await import("./create-made")).buildVerb(cx);
    case "rehearse":
      return (await import("./create-made")).rehearseVerb(cx);
    case "gates":
      return (await import("./create-made")).gatesVerb(cx);
    case "activate":
      return (await import("./create-made")).activateVerb(cx);
    case "resume": {
      const crs = sessionArg(cx);
      return act(cx, "creation.resume", crs, {}, async (receipt) => {
        const registry = openHangarRegistry({ env: cx.env });
        const looks = [...pathReconcilers(), registryReconciler(registry)];
        const { head, retry } = await resume(cx.root, crs, looks, { cmd: receipt.id });
        return {
          lines: [
            `${crs} is ${head.state}.`,
            ...(retry === null ? ["  Nothing is left to run."] : []),
            nextLine(cx, crs),
          ],
          extra: { session: crs, retry },
        };
      });
    }
    case "cancel": {
      const crs = sessionArg(cx);
      const close = (receipt: CommandReceipt): Made => {
        cancelSession(cx.root, crs, { cmd: receipt.id });
        return {
          lines: [
            madeItems(cx.root, crs).length > 0
              ? `Closed ${crs}. What it made is kept: crewhaus create cleanup ${crs}`
              : `Closed ${crs}.`,
          ],
          extra: { session: crs },
        };
      };
      // Only Home can stop a job it runs.
      const busy = (holder: SessionHolder) =>
        holder.homeJob === true
          ? new SessionError(
              "busy",
              `Home is reading this setup's sources. Cancel it there, or run: crewhaus api creation.cancel --param crs=${crs}`,
            )
          : busyForCancel(holder);
      return act(cx, "creation.cancel", crs, {}, close, busy);
    }
    case "cleanup":
      return cleanUp(cx);
    case "model":
      return model(cx);
  }
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

async function catalogLines(cx: Context): Promise<CreateOutput> {
  const view = catalogView();
  const demo = demoAvailability(cx.env);
  const { templates: registry, reason: registryReason } = await cx.templates();
  const reflection = reflectionView(modelOf(cx.hangarRoot));
  if (cx.json) {
    return {
      lines: [jsonOut({ ...view, reflection, demo, registry, registryReason })],
      exitCode: 0,
    };
  }
  return {
    lines: [
      "What would you like help with?",
      ...view.outcomes.map(
        (o) =>
          `  ${o.id.padEnd(20)} ${o.title}${o.runsContinuously ? " (can run on a schedule)" : ""}`,
      ),
      "",
      "Or start from a shape:",
      ...view.shapes.map((s) => `  ${s.id.padEnd(20)} ${s.title}: ${s.summary}`),
      "",
      ...(registry.length > 0 || registryReason !== null
        ? [
            "Templates from your registry:",
            ...registry.flatMap((t) => [
              `  ${t.name.padEnd(20)} v${t.version}: ${t.description}`,
              `${" ".repeat(23)}crewhaus templates use ${t.name}`,
            ]),
            ...(registryReason !== null ? [`  ${registryReason}`] : []),
            "",
          ]
        : []),
      "Example harnesses:",
      ...(demo.source !== null && demo.available
        ? [
            ...demo.starters.map((name) => `  ${name}`),
            "  Copy one here and add it to Home with:",
            `  cp -R ${shellQuote(join(demo.source, "starters"))}/<name> <folder> && crewhaus harness add <folder>`,
          ]
        : [
            `  ${demo.reason ?? "There are none here."}`,
            ...(demo.remedy !== null ? [`  ${demo.remedy}`] : []),
          ]),
      "",
      ...(reflection.reason !== null ? [reflection.reason, ""] : []),
      "Start one with: crewhaus create start --outcome <id>, or --template <shape>",
    ],
    exitCode: 0,
  };
}

function listLines(cx: Context): CreateOutput {
  const items = listSessions(cx.root).map((head) => sessionSummary(cx.root, head, cx.viewer));
  if (cx.json) return { lines: [jsonOut({ items })], exitCode: 0 };
  if (items.length === 0) {
    return {
      lines: ["Nothing is being set up. Start one with: crewhaus create catalog"],
      exitCode: 0,
    };
  }
  return {
    lines: items.map((s) =>
      [
        s.id,
        s.state.padEnd(10),
        (s.name ?? "(no name yet)").padEnd(20),
        startedFrom(s).padEnd(26),
        `${s.createdAt.slice(0, 16).replace("T", " ")} UTC`,
        nextLine(cx, s.id).trim(),
      ].join("  "),
    ),
    exitCode: 0,
  };
}

/** What {@link nextCommand} reads of a session. */
export type NextOf = Pick<
  CreationSessionView,
  | "id"
  | "outcome"
  | "template"
  | "state"
  | "questions"
  | "missing"
  | "problem"
  | "folder"
  | "removed"
  | "harness"
  | "built"
>;

/** The next command of a setup with no step left: run what it made, or start again. */
function afterLast(view: NextOf): string {
  if (view.state === "activated" && !view.removed && view.folder !== null) {
    return view.built?.runsContinuously === true && view.harness !== null
      ? `crewhaus daemon start ${view.harness}`
      : `crewhaus run ${shellQuote(join(view.folder, "crewhaus.yaml"))}`;
  }
  if (view.template !== null) return `crewhaus create start --template ${view.template}`;
  if (view.outcome !== null) return `crewhaus create start --outcome ${view.outcome}`;
  return "crewhaus create catalog";
}

/**
 * The one command that moves a setup on from `step`, ready to type. A question that stops the
 * rest is answered first, and the questions are all asked before the agreement.
 */
export function nextCommand(view: NextOf, step: ResumePlan["retry"]): string {
  const answer = (question: string) =>
    `crewhaus create answer ${view.id} ${question} "<your answer>"`;
  if (step === null) return afterLast(view);
  const stopped = view.problem?.question ?? null;
  if (stopped !== null) return answer(stopped);
  switch (step) {
    case "context":
    case "agreement": {
      // One with no default that is not missing has its answer from a source.
      const open = view.questions.find(
        (q) => q.answer === undefined && (q.default !== undefined || view.missing.includes(q.id)),
      );
      return open !== undefined
        ? answer(open.id)
        : `crewhaus create agree ${view.id} --preset prepare`;
    }
    case "discover":
    case "reflect":
    case "build":
    case "rehearse":
      return `crewhaus create ${step} ${view.id}`;
    case "activate": {
      // It names the build it is said of: a newer one is then refused, never taken instead.
      const build = view.built?.build?.deployment;
      return `crewhaus create activate ${view.id}${build !== undefined ? ` --deployment ${build}` : ""}`;
    }
    case "generate": {
      const [missing] = view.missing;
      return missing !== undefined ? answer(missing) : `crewhaus create generate ${view.id}`;
    }
  }
}

/** The line that names the next command of a session as it is now. */
export function nextLine(cx: Context, crs: string): string {
  const say = (command: string) => `  next: ${command}`;
  try {
    const view = sessionView(cx.root, crs, cx.viewer, { model: null });
    return say(nextCommand(view, view.next));
  } catch (err) {
    // One whose records cannot be read whole says why when it is opened.
    if (!(err instanceof SessionError)) throw err;
    return say(`crewhaus create show ${crs}`);
  }
}

/** Whether a request still waits for its first answer: one that was granted is not refused. */
function isPending(cx: Context, decision: string, harnessDir: string): boolean {
  const asked = readAgreementApprovals(harnessDir);
  const row = asked.state === "present" ? asked.rows.find(({ id }) => id === decision) : undefined;
  return row !== undefined && agreementApprovalState(row, cx.now()) === "pending";
}

/** How the owner answers what a setup asked for; anyone else reads that an owner has to. */
function approvalLines(cx: Context, decision: string, harnessDir: string): readonly string[] {
  const { decisions } = cx.control();
  if (!decisions.mayDecideAgreement(harnessDir, { kind: "local", identity: cx.identity })) {
    return ["An owner has to approve some of these settings."];
  }
  return [
    "Some settings wait for an owner's approval. Approve them with:",
    `  ${approvalsCommand("grant", decision, harnessDir)}`,
    ...(isPending(cx, decision, harnessDir)
      ? ["Refuse them with:", `  ${approvalsCommand("deny", decision, harnessDir)}`]
      : []),
  ];
}

/**
 * The agreement in words, one line a setting, and what the owner was asked for and did not
 * approve. The settings themselves are under `--json`.
 */
function agreementLines(agreement: CreationAgreementView): string[] {
  const refused = (agreement.notApproved ?? []).map(
    (id) => agreement.rows.find((row) => row.id === id)?.label ?? id,
  );
  return [
    ...agreement.rows.map((row) => {
      const waits = agreement.pending.includes(row.id) ? " (an owner approves this)" : "";
      return `  ${row.label}: ${row.consequence}${waits}`;
    }),
    ...(refused.length > 0 ? [`  The owner did not approve: ${refused.join("; ")}`] : []),
  ];
}

/** The build a setup has, and how rehearsing it went. */
function builtLines({ build, rehearsal, rehearsable }: CreationBuiltView): string[] {
  if (build === null) return ["Not built yet."];
  const check =
    build.startCheck === undefined
      ? "not checked"
      : build.startCheck === "passed"
        ? "starts cleanly"
        : "does not start cleanly";
  return [
    `Build ${build.deployment}: ${build.state}, ${check}`,
    ...(build.stale ? ["  crewhaus.yaml changed since: build it again."] : []),
    !rehearsable
      ? "  A harness of this shape can't be rehearsed."
      : rehearsal === null
        ? "  Not rehearsed yet."
        : `  Rehearsal ${rehearsal.id}: ${rehearsal.state}`,
  ];
}

function showLines(cx: Context): CreateOutput {
  const crs = sessionArg(cx);
  const view = sessionView(cx.root, crs, cx.viewer, {
    model: modelOf(cx.hangarRoot),
    sandboxFor: (dir) => sandboxAvailableFromEnv(mergedSpawnEnv(cx.env, dir).env),
  });
  if (cx.json) return { lines: [jsonOut({ session: view })], exitCode: 0 };
  const lines = [
    `${view.id}  ${view.state}  ${view.name !== null ? `${view.name}: ` : ""}${startedFrom(view)}`,
    ...(view.busy !== null ? [`  working now: ${view.busy}`] : []),
    ...(view.folder !== null ? [`  Folder: ${view.folder}`] : []),
    ...(view.removed ? ["  This harness was removed."] : []),
    ...view.kept.map((item) => `  ${item.label ?? item.id}  kept: ${item.kept}`),
  ];
  if (view.sources.length > 0) {
    lines.push("", "Sources");
    for (const s of view.sources) {
      const state = !s.included ? "left out" : (s.read ?? "not read yet");
      lines.push(
        `  ${s.id}  ${s.kind.padEnd(6)} ${state.padEnd(12)} ${s.target ?? "(hidden)"}${s.reason !== undefined ? ` (${s.reason})` : ""}`,
      );
    }
  }
  if (view.questions.length > 0) {
    lines.push("", "Questions");
    for (const q of view.questions) {
      lines.push(`  ${q.id.padEnd(12)} ${q.text}`);
      const choices = q.kind === "confirm" ? "yes | no" : q.choices?.map((c) => c.id).join(" | ");
      if (choices !== undefined) lines.push(`${" ".repeat(15)}${choices}`);
      lines.push(
        `${" ".repeat(15)}${q.answer !== undefined ? `answer: ${q.answer}` : "no answer yet"}`,
      );
      if (q.agreed !== undefined) {
        lines.push(`${" ".repeat(15)}now set in the agreement: ${q.agreed}`);
      }
    }
  }
  if (view.claims.length > 0) {
    lines.push("", "What is known so far");
    for (const c of view.claims) lines.push(`  ${c.label}: ${c.text}`);
  }
  if (view.agreement !== null && !view.removed) {
    lines.push("", "What it may do", ...agreementLines(view.agreement));
    if (view.state === "open") lines.push(`  ${view.agreement.footer}`);
  }
  if (view.built !== null) lines.push("", ...builtLines(view.built));
  if (view.missing.length > 0) lines.push("", `Still needed: ${view.missing.join(", ")}`);
  if (view.problem !== null) {
    const { question, message } = view.problem;
    lines.push("", `Change this first: ${question !== null ? `${question}: ` : ""}${message}`);
  }
  // A request that was settled waits for nobody, and its rows are no longer pending.
  if (view.approval !== null && view.folder !== null && view.agreement?.pending.length !== 0) {
    lines.push("", ...approvalLines(cx, view.approval, view.folder));
  }
  lines.push("", `next: ${nextCommand(view, view.next)}`);
  return { lines, exitCode: 0 };
}

// ---------------------------------------------------------------------------
// Changes
// ---------------------------------------------------------------------------

function start(cx: Context): Promise<CreateOutput> {
  const outcome = cx.args.values.get("outcome")?.[0];
  const template = cx.args.values.get("template")?.[0];
  if ((outcome === undefined) === (template === undefined) || cx.args.positional.length > 0) {
    throw new CreateCmdError(
      "say what you want help with, --outcome <id>, or a shape, --template <shape>",
      "invalid",
      "crewhaus create catalog",
    );
  }
  const known = catalogView().outcomes.find((o) => o.id === outcome);
  if (
    (outcome !== undefined && known === undefined) ||
    (template !== undefined && shapeTemplate(template) === undefined)
  ) {
    throw new CreateCmdError(
      "there is nothing by that name to start from",
      "invalid",
      "crewhaus create catalog",
    );
  }
  return act(
    cx,
    "creation.start",
    undefined,
    { ...(outcome !== undefined ? { outcome } : { template }), from: "cli" },
    (receipt) => {
      const { crs } = openSession({
        root: cx.root,
        crs: mintId("crs", { now: cx.now() }),
        cmd: receipt.id,
        outcome: startedOutcome(known?.id as OutcomeId | undefined, template),
        createdBy: receipt.actor,
        from: "cli",
        ...(template !== undefined ? { template } : {}),
        now: () => new Date(cx.now()),
      });
      return {
        lines: [
          `Started ${crs}.`,
          `  See its questions: crewhaus create show ${crs}`,
          `  Give it something to read: crewhaus create add ${crs} <owner/name | folder | link | file>`,
          nextLine(cx, crs),
        ],
        extra: { session: crs },
      };
    },
  );
}

/** What one word names: a connection, a connected repository, a link, a folder or a file. */
function sourceOf(cx: Context, word: string): SourceAdd | { readonly file: string } {
  const name = cx.args.values.get("name")?.[0];
  if (isId("con", word)) return connectionSource(cx.hangarRoot, word, name);
  if (/^https?:\/\//i.test(word)) return { kind: "url", url: word };
  const path = resolve(cx.cwd, word);
  const here = existsSync(path) ? statSync(path) : undefined;
  if (here?.isDirectory()) return { kind: "path", path };
  if (here?.isFile()) return { file: path };
  if (REPO_SLUG_RE.test(word)) {
    const connection = connectionTo(cx.hangarRoot, word);
    if (connection !== undefined) return connectionSource(cx.hangarRoot, connection, name);
    throw new CreateCmdError(
      "Home is not connected to that repository",
      "not_found",
      `crewhaus repo add ${word}`,
    );
  }
  throw new CreateCmdError(
    "that is not a repository, a folder, a link or a file here",
    "not_found",
  );
}

/** What a file holds, or that it cannot be read. */
function bytesOf(file: string): Uint8Array {
  try {
    return new Uint8Array(readFileSync(file));
  } catch (err) {
    if (isFileError(err)) throw new CreateCmdError("that file cannot be read");
    throw err;
  }
}

async function add(cx: Context): Promise<CreateOutput> {
  const crs = sessionArg(cx);
  const word = cx.args.positional[1];
  if (word === undefined || cx.args.positional.length > 2) {
    throw new CreateCmdError("name one source: owner/name, a folder, a link or a file");
  }
  const source = sourceOf(cx, word);
  const added = (id: string): Made => ({
    lines: [`Added ${id}. Read it with: crewhaus create discover ${crs}`],
    extra: { session: crs, source: id },
  });
  if ("file" in source) {
    if (statSync(source.file).size > UPLOAD_CAPS.fileBytes) {
      throw new CreateCmdError(`a file may be at most ${UPLOAD_CAPS.fileBytes / (1024 * 1024)} MB`);
    }
    const name = basename(source.file);
    // Read before the command starts: the person's own file is not one of the setup's.
    const bytes = bytesOf(source.file);
    return act(cx, "creation.uploads.add", crs, { name }, (receipt) =>
      added(uploadToTray(cx.root, crs, { name, bytes }, { cmd: receipt.id }).id),
    );
  }
  return act(cx, "creation.sources.add", crs, { kind: source.kind }, (receipt) =>
    added(addToTray(cx.root, crs, source, { cmd: receipt.id }).id),
  );
}

function readSourcesNow(cx: Context, verb: "discover" | "reflect"): Promise<CreateOutput> {
  const crs = sessionArg(cx);
  return act(cx, `creation.${verb}`, crs, {}, async (receipt) => {
    const complete =
      verb === "reflect" && REFLECTION_RELEASED
        ? await (await import("./create-model")).homeModelPort(cx.hangarRoot, cx.env)
        : undefined;
    const done = await runCreationJob(cx.root, crs, verb, {
      ...creationDeps(cx.hangarRoot, crs, cx.env),
      ...(complete !== undefined ? { complete } : {}),
      cmd: receipt.id,
    });
    const line = jobLine(done);
    return done.state === "failed"
      ? { refused: "unavailable", lines: [`create ${verb}: ${line}`] }
      : {
          lines: [line, `  See what it found: crewhaus create show ${crs}`],
          extra: { session: crs, ...done },
        };
  });
}

function answer(cx: Context): Promise<CreateOutput> {
  const crs = sessionArg(cx);
  const [, question, ...words] = cx.args.positional;
  const unknown = cx.args.booleans.has("unknown");
  if (question === undefined || unknown === words.length > 0) {
    throw new CreateCmdError("name the question and your answer, or --unknown");
  }
  return act(cx, "creation.answer", crs, { question }, (receipt) => {
    const given = unknown ? { unknown: true } : { answer: words.join(" ") };
    const { rev } = answerQuestion(cx.root, crs, question, given, { cmd: receipt.id });
    const { missing } = sessionView(cx.root, crs, cx.viewer, { model: null });
    return {
      lines: [
        "Saved.",
        ...(missing.length > 0 ? [`  Still needed: ${missing.join(", ")}`] : []),
        nextLine(cx, crs),
      ],
      extra: { session: crs, rev, missing },
    };
  });
}

function agree(cx: Context): Promise<CreateOutput> {
  const crs = sessionArg(cx);
  const preset = cx.args.values.get("preset")?.[0];
  if (preset !== undefined && !(AGREEMENT_PRESETS as readonly string[]).includes(preset)) {
    throw new CreateCmdError(`--preset is ${AGREEMENT_PRESETS.join(", ")}`);
  }
  const checks = cx.args.values.get("check")?.flatMap((line) => {
    const check = normalAnswer("checks", line);
    if ("problem" in check) throw new CreateCmdError(`--check: ${check.problem}`);
    return check.value === "" ? [] : [argvOf(check.value)];
  });
  const draft: AgreementDraft = {
    ...(preset !== undefined ? { preset: preset as AgreementDraft["preset"] } : {}),
    ...(checks !== undefined ? { checks } : {}),
    ...(cx.args.booleans.has("checks-on-this-computer") ? { checksOnThisComputer: true } : {}),
  } as AgreementDraft;
  return act(cx, "creation.agreement.edit", crs, { preset: preset ?? null }, (receipt) => {
    const { rev } = editAgreement(cx.root, crs, draft, { cmd: receipt.id });
    const { agreement } = sessionView(cx.root, crs, cx.viewer, { model: null });
    return {
      lines: [
        ...(agreement !== null ? [...agreementLines(agreement), agreement.footer] : ["Saved."]),
        nextLine(cx, crs),
      ],
      extra: { session: crs, rev },
    };
  });
}

async function generate(cx: Context): Promise<CreateOutput> {
  const crs = sessionArg(cx);
  const { head } = readSession(cx.root, crs);
  const asked = cx.args.values.get("dir")?.[0];
  const planned = plannedGeneration(cx.root, head, cx.viewer.owner);
  // A session that already started in a folder keeps it, wherever this is run from.
  const started = startedFolder(cx.root, crs) !== undefined;
  const dir =
    asked !== undefined
      ? resolve(cx.cwd, asked)
      : !started && "plan" in planned
        ? harnessFolderFor(cx.cwd, plannedName(planned.plan))
        : undefined;
  const elsewhere = `  crewhaus create generate ${crs} --dir <an empty folder>`;
  return act(cx, "creation.generate", crs, {}, async (receipt) => {
    const made = await generateHarness(cx.root, crs, {
      ...(dir !== undefined ? { dir } : {}),
      owner: cx.viewer.owner,
      seesFolders: true,
      writer: "cli.create",
      registry: openHangarRegistry({ env: cx.env }),
      check: (yaml) => placeholderIssues(undefined, yaml),
      fileApproval: ({ harnessDir, bindingDigest, applied, ...subject }) =>
        fileAgreementApproval(harnessDir, {
          subject,
          applied,
          bindingDigest,
          proposedBy: receipt.actor,
          now: cx.now(),
        }),
      withdrawApproval: ({ crs, harnessDir }) =>
        withdrawAgreementApprovals(harnessDir, { crs, now: cx.now() }),
      cmd: receipt.id,
    }).catch((err: unknown) => {
      // A folder no harness goes in is named by the refusal; a setup that started in one keeps it.
      const picksAnother = err instanceof SessionError && err.field === "dir" && !started;
      if (!picksAnother) throw err;
      return { refused: SESSION_CODES[err.code], message: err.message };
    });
    if ("refused" in made) {
      return {
        refused: made.refused,
        lines: [`create generate: ${made.message}`, elsewhere],
      };
    }
    if (!made.ok) {
      return {
        refused: made.code === "exists" ? "conflict" : "invalid",
        lines:
          made.code === "exists"
            ? [
                ...made.issues.map((i) => `create generate: ${i.message}`),
                ...(made.field === "dir" ? [elsewhere] : []),
              ]
            : [
                "create generate: these answers do not make a valid harness yet",
                ...made.issues.map(
                  (i) => `  ${i.path.length > 0 ? `${i.path.join(".")}: ` : ""}${i.message}`,
                ),
              ],
      };
    }
    await recordGeneratedOnHarness(
      cx.control().commands,
      { crs, harness: made.harness, receipt, via: "cli" },
      (reason) => process.stderr.write(`[create] ${terminalSafe(reason)}\n`),
    );
    return {
      lines: [
        `Made ${made.harness.dir}`,
        ...(made.decision !== undefined
          ? [
              "  It starts with the safer settings.",
              ...approvalLines(cx, made.decision, made.harness.dir).map((line) => `  ${line}`),
            ]
          : []),
        "  Nothing runs yet.",
        nextLine(cx, crs),
      ],
      extra: {
        session: crs,
        harness: made.harness.id,
        ...(made.decision !== undefined ? { decision: made.decision } : {}),
      },
    };
  });
}

function cleanUp(cx: Context): Promise<CreateOutput> {
  const crs = sessionArg(cx);
  const only = cx.args.values.get("only");
  const name = cx.args.values.get("confirm-name")?.[0];
  // Only an open setup with a harness begun can go on in another folder.
  const { state } = readSession(cx.root, crs).head;
  const goesOn = state === "open" && startedFolder(cx.root, crs) !== undefined;
  const plan = madeItems(cx.root, crs).filter(
    (item) => only === undefined || only.includes(resourceId(item)),
  );
  return act(cx, "creation.cleanup", crs, {}, async (receipt) => {
    const registry = openHangarRegistry({ env: cx.env });
    const done = await cleanup(cx.root, crs, plan, {
      cmd: receipt.id,
      confirm: cx.args.booleans.has("yes"),
      ...(name !== undefined ? { confirmName: name } : {}),
      harness: {
        registered: (dir) => registry.get(dir) !== undefined,
        mayRemove: ({ dir }) =>
          specOwnerCheck(dir, { env: cx.env, identity: cx.identity, control: cx.control() }).ok,
        running: (dir) => daemonIsLive(dir, { env: cx.env }),
        // Whoever runs this is at the computer, so another Home's folder is named too.
        held: (dir) => registry.heldBy(dir),
      },
      unregister: (named) => {
        const entry = registry.get(named);
        if (entry !== undefined) registry.remove(entry.id);
      },
    });
    const row = (item: (typeof plan)[number]) =>
      `  ${resourceId(item)}  ${item.path ?? item.id ?? ""}`;
    const kept = done.kept.map(({ item, why }) => `${row(item)}  kept: ${why}`);
    const typed = done.removed.find((item) => item.confirmName !== undefined)?.confirmName;
    const picked = (only ?? []).map((id) => ` --only ${id}`).join("");
    return {
      lines: !done.dryRun
        ? [`Removed ${done.removed.length}.`, ...done.removed.map(row), ...kept]
        : done.removed.length === 0
          ? [
              done.blocked === true
                ? "Nothing can be removed now. This would stay:"
                : "This session has nothing to remove.",
              ...kept,
              ...(done.blocked !== true && kept.length > 0 && only === undefined && goesOn
                ? [
                    `Leave that where it is, and use another folder, with: crewhaus create cleanup ${crs} --yes`,
                  ]
                : []),
            ]
          : [
              "This would remove:",
              ...done.removed.map(row),
              ...(kept.length > 0 ? ["This would stay:", ...kept] : []),
              `Remove them with: crewhaus create cleanup ${crs} --yes${picked}${typed !== undefined ? ` --confirm-name ${shellQuote(typed)}` : ""}`,
            ],
      extra: {
        session: crs,
        dryRun: done.dryRun,
        ...(done.blocked === true ? { blocked: true } : {}),
        removed: done.removed.map(resourceId),
        kept: done.kept.map(({ item, why }) => ({ id: resourceId(item), kept: why })),
      },
    };
  });
}

// ---------------------------------------------------------------------------
// Home's own model
// ---------------------------------------------------------------------------

/** What a `create model` line asks for, or why it is not one. */
type ModelAsked =
  | { readonly does: "read" | "clear" }
  | { readonly does: "set"; readonly connection: ModelConnection }
  | { readonly problem: string };

function modelAsked({ positional, values, booleans }: FamilyArgs): ModelAsked {
  const [action, name, ...extra] = positional;
  if (booleans.has("clear")) {
    return action === undefined ? { does: "clear" } : { problem: "--clear takes nothing else" };
  }
  if (action === undefined) return { does: "read" };
  const slash = name?.indexOf("/") ?? -1;
  if (action !== "set" || name === undefined || slash < 1 || extra.length > 0) {
    return { problem: "name the model as <provider>/<model>: create model set …" };
  }
  const provider = name.slice(0, slash);
  const keyVariable =
    values.get("key-variable")?.[0] ??
    (Object.hasOwn(MODEL_CONNECTION_PROVIDERS, provider)
      ? MODEL_CONNECTION_PROVIDERS[provider as keyof typeof MODEL_CONNECTION_PROVIDERS]
      : undefined);
  const block = {
    provider,
    model: name.slice(slash + 1),
    ...(keyVariable !== undefined ? { keyVariable } : {}),
  };
  const checked = modelConnectionOf(block);
  if (checked.state !== "set") {
    const why = checked.state === "invalid" ? checked.reason : undefined;
    return { problem: why ?? "that is not a model Home can ask" };
  }
  const { keyVariable: held } = checked.connection;
  return RESERVED_ENV_NAMES.has(held) || held.startsWith("CREWHAUS_")
    ? { problem: "that name is one CrewHaus sets itself; name your key's own variable" }
    : { does: "set", connection: checked.connection };
}

/** Whether `create model` takes this line, asked before one is said to run on Home's computer. */
export const isModelLine = (args: FamilyArgs): boolean => !("problem" in modelAsked(args));

/** A verb's own usage, as `crewhaus create --help` prints it. */
export function createUsage(verb: string): readonly string[] {
  const at = USAGE.findIndex((line) => line.includes(`crewhaus create ${verb} `));
  if (at < 0) return [];
  const next = USAGE.slice(at + 1).findIndex((line) => !/^ {20,}\S/.test(line));
  return USAGE.slice(at, at + 1 + next).map((line) => line.replace(/^usage: | {7}/, ""));
}

/** Set or clear Home's model connection. Its receipt names the provider, the model and the variable. */
function saveModel(
  cx: Context,
  connection: ModelConnection | undefined,
  lines: readonly string[],
): Promise<CreateOutput> {
  const body = modelSetBody(connection);
  return receipted(cx, { kind: MODEL_SET_KIND, target: MODEL_SETTINGS_REF, body }, () => {
    writeOwnerBlock(cx.hangarRoot, "model", connection);
    const observed =
      connection === undefined
        ? "cleared"
        : `${connection.provider}/${connection.model}, key from ${connection.keyVariable}`;
    return {
      lines,
      effects: [{ kind: "settings", ref: MODEL_SETTINGS_REF, status: "done", observed }],
    };
  });
}

function model(cx: Context): CreateOutput | Promise<CreateOutput> {
  const asked = modelAsked(cx.args);
  if (!("problem" in asked) && asked.does === "read") {
    const read = readModelConnection(cx.hangarRoot);
    if (cx.json) return { lines: [jsonOut({ model: read })], exitCode: 0 };
    return {
      lines:
        read.state === "set"
          ? [
              `Home asks ${read.connection.provider}/${read.connection.model}.`,
              `  Its key is read from ${read.connection.keyVariable} in Home's own environment.`,
            ]
          : read.state === "invalid"
            ? [`Home's model connection cannot be used: ${read.reason}`]
            : [
                "Home has no model connection. Set one with: crewhaus create model set <provider>/<model>",
              ],
      exitCode: 0,
    };
  }
  const owner = homeOwnerCheck(cx.env, { identity: cx.identity });
  if (!owner.ok) throw new CreateCmdError(owner.reason, "forbidden");
  if ("problem" in asked) throw new CreateCmdError(asked.problem);
  if (asked.does !== "set") {
    return saveModel(cx, undefined, ["Home has no model connection now."]);
  }
  const { provider, model: name, keyVariable } = asked.connection;
  return saveModel(cx, asked.connection, [
    `Home asks ${provider}/${name}.`,
    `  Its key is read from ${keyVariable} in Home's own environment, each time.`,
  ]);
}
