/**
 * `crewhaus runs list|show|create|cancel|resume|inspect`: a harness's runs, read from its
 * run ledger, and the run commands the control API serves, carried out here through the
 * same control service (each writes its receipt before it acts). `resume` re-drives a
 * parked cli session or run, as it always has, and settles a paused graph run when it names
 * one (`./graph-resume`). `inspect` explains a run from its records
 * (`./runs-inspect`).
 *
 * `create` starts a run a person asked for, so it refuses when the command was started by
 * an agent's tool (`CREWHAUS_AGENT_TOOL` set), before it reads a flag.
 */
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  CANONICAL_RUN_ID_RE,
  type CursorPosition,
  EXIT_FOR_ERROR,
  type ErrorCode,
  GRAPH_RUN_ID_RE,
  QUEUE_FOR_DEFAULT,
  QUEUE_FOR_MAX_MS,
  mintRunId,
  queueForMs,
} from "@crewhaus/control-contract";
import { readPage, runsLedger } from "@crewhaus/control-records";
import {
  API_RUN_NOT_ALLOWED_MESSAGE,
  type ControlService,
  type CreateRunRequest,
  type RunHome,
  type RunPlan,
  ensureHarnessIdentity,
  planRerun,
  planRetry,
  runAdapterFor,
  runRefOf,
} from "@crewhaus/control-service";
import { createControlClient } from "@crewhaus/gateway-protocol/control-client";
import { readHarnessEnvFiles } from "@crewhaus/harness-supervisor";
import { AGENT_TOOL_ENV } from "./approvals-cmd";
import {
  type DaemonCommandOptions,
  controlTargetFor,
  directControl,
  harnessIdOf,
  resolveHarness,
  supervisorFor,
} from "./daemon-cmd";
import { parseFamilyArgs as parseArgs } from "./family-args";
import { runGraphResume } from "./graph-resume";
import { escapeControls, exitLines, jsonOut } from "./printable";
import { RunsError } from "./runs";
import { runRunsInspect } from "./runs-inspect";
import type { CliFamily } from "./verbs";

export const CLI_FAMILY = {
  verb: "runs",
  since: "0.8.0",
  sub: {
    list: { flags: { harness: "value", limit: "value", json: "boolean" } },

    show: { flags: { harness: "value", json: "boolean" } },

    create: {
      flags: {
        "input-file": "value",
        from: "value",
        admission: "value",
        "on-interrupt": "value",
        "queue-for": "value",
        json: "boolean",
      },
    },

    cancel: { flags: { harness: "value", json: "boolean" } },

    resume: {
      flags: {
        spec: "value",
        model: "value",
        "permission-mode": "value",
        "ask-mode": "value",
        prompt: "value",
        "justification-judge": "value",
        "no-justification-audit": "boolean",
        "egress-matcher": "value",
        "egress-embedder": "value",
        "budget-usd": "value",
        streaming: "boolean",
        trace: "value",
        user: "value",
        "no-mcp-quarantine": "boolean",
        "ignore-pause": "boolean",
        // A paused graph run's: the pause it settles, the decision, and the harness it is in.
        checkpoint: "value",
        decision: "value",
        harness: "value",
        help: "boolean",
      },
    },

    inspect: {
      flags: {
        harness: "value",
        run: "value",
        timeline: "value",
        why: "value",
        context: "value",
        limit: "value",
        before: "value",
        json: "boolean",
      },
    },

    retry: { flags: { harness: "value", json: "boolean" } },
  },
} as const satisfies CliFamily;

export type RunsDeps = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  /** The control service; the CLI's direct one by default, opened only when needed. */
  readonly control?: () => ControlService;
  /** What the run commands lend: the job starter and the daemon client. */
  readonly home?: (harnessDir: string) => RunHome;
  /** `runs resume`: index.ts's resumed run, parsed with `RUNS_SCHEMA`. */
  readonly resume?: (argv: readonly string[]) => Promise<void>;
  readonly now?: () => number;
};

export type RunsOutput = { readonly lines: readonly string[]; readonly exitCode: number };

const USAGE = [
  "usage: crewhaus runs list [--harness <h>] [--limit n] [--json]",
  "       crewhaus runs show <run> [--harness <h>] [--json]",
  "       crewhaus runs create <harness> --input-file <path> | --from <run> [--admission reject|queue]",
  "                            [--on-interrupt ask|retry-once] [--queue-for <30m|6h|2d>] [--json]",
  "       crewhaus runs cancel <run> [--harness <h>] [--json]",
  "       crewhaus runs retry <run> [--harness <h>] [--json]",
  "       crewhaus runs resume <session|run> [--spec <path>] [--prompt <text>] [--ignore-pause] …",
  "       crewhaus runs resume <grun_…> --decision approve|reject|<words> [--checkpoint <ckpt_…>] [--harness <h>]",
  "       crewhaus runs inspect <run|session> [--run <run>] [--timeline key|full | --why <step> |",
  "                             --context <n>|all] [--limit n] [--before <entry>] [--harness <h>] [--json]",
  "  A harness's runs, newest first, and the run commands. <h> is a harness id or its",
  "  directory; without it, the current directory. `create` reads the input from a plain",
  "  text file, or with --from starts a run again with that run's recorded request.",
  "  `cancel` of a run parked on a decision withdraws what it waits on. `retry` starts an",
  "  interrupted or failed run again with its recorded request, once.",
  "  --on-interrupt retry-once lets Home retry the run once if it is interrupted;",
  "  --queue-for sets how long a queued run may wait (24h by default, at most 7d).",
  "  `resume <grun_…>` settles a graph run paused for a decision: it runs on once.",
  "  `inspect` explains a run from its records and writes nothing.",
];

/** The most bytes `runs create` reads from its input file: the API's body cap. */
export const RUNS_INPUT_MAX_BYTES = 256 * 1024;

const NOFOLLOW: number = fsConstants.O_NOFOLLOW ?? 0;

type Sub = Exclude<keyof typeof CLI_FAMILY.sub, "resume">;

function flagsOf(sub: Sub, argv: readonly string[]) {
  const label = `runs ${sub}`;
  const args = parseArgs(label, argv, CLI_FAMILY.sub[sub].flags);
  const values: Record<string, string> = {};
  for (const [name, list] of args.values) values[name] = list[0] as string;
  return { positional: args.positional, values, json: args.booleans.has("json") };
}

function optionsOf(deps: RunsDeps): DaemonCommandOptions {
  return {
    ...(deps.env !== undefined ? { env: deps.env } : {}),
    ...(deps.cwd !== undefined ? { cwd: deps.cwd } : {}),
  };
}

/**
 * What the CLI lends a run command: its own supervisor for one job, and the daemon client.
 * A start here waits for no turn: whether whoever asked for the run may still start it is
 * asked before it begins, and by the supervisor again once its preparation is done.
 */
export function cliRunHome(
  opts: DaemonCommandOptions,
  now?: () => number,
): (dir: string) => RunHome {
  return (dir) => {
    const harness = resolveHarness(dir, opts);
    return {
      startRunJob: async (_harnessDir, apiRun, mayStart) =>
        mayStart()
          ? supervisorFor(harness, opts, { enabled: true }, {}, { apiRun, mayStart }).start()
          : {
              ok: false,
              reason: "plan-failed",
              stage: "spawn",
              error: new Error(API_RUN_NOT_ALLOWED_MESSAGE),
            },
      controlClient: createControlClient(),
      controlTarget: () => controlTargetFor(harness),
      ...(now !== undefined ? { now } : {}),
    };
  };
}

/** The harness a run command names, or the current directory. */
function harnessOf(deps: RunsDeps, raw: string | undefined) {
  return resolveHarness(raw, optionsOf(deps));
}

/** Every run's newest row, newest first, read from the whole ledger. */
function newestRuns(harnessDir: string): Array<Readonly<Record<string, unknown>>> {
  const ledger = runsLedger(harnessDir);
  const seen = new Set<string>();
  const out: Array<Readonly<Record<string, unknown>>> = [];
  let before: CursorPosition | undefined;
  for (;;) {
    const page = readPage(ledger, { limit: 1000, ...(before !== undefined ? { before } : {}) });
    for (const item of page.items) {
      const id = item.record["id"];
      // A stateless row (a run's sensitivity mark) moves no run.
      if (typeof id !== "string" || seen.has(id) || typeof item.record["state"] !== "string") {
        continue;
      }
      seen.add(id);
      out.push(item.record);
    }
    if (page.next === undefined) return out;
    before = page.next;
  }
}

/** Every row of one run, oldest first. */
function rowsOfRun(harnessDir: string, runId: string): Array<Readonly<Record<string, unknown>>> {
  const ledger = runsLedger(harnessDir);
  const rows: Array<Readonly<Record<string, unknown>>> = [];
  let before: CursorPosition | undefined;
  for (;;) {
    const page = readPage(ledger, { limit: 1000, ...(before !== undefined ? { before } : {}) });
    for (const item of page.items) if (item.record["id"] === runId) rows.push(item.record);
    if (page.next === undefined) return rows.reverse();
    before = page.next;
  }
}

/** A run as these verbs show it: ids, states, what started it and when. Content-free. */
function viewOf(rows: ReadonlyArray<Readonly<Record<string, unknown>>>): Record<string, unknown> {
  const first = rows[0] ?? {};
  // The newest row with a state: a stateless mark row moves no run.
  const last = rows.findLast((row) => typeof row["state"] === "string") ?? rows.at(-1) ?? {};
  const session = rows.map((row) => row["session"]).find((value) => typeof value === "string");
  const parent = rows
    .map((row) => row["parent"])
    .find((value) => typeof value === "string" && CANONICAL_RUN_ID_RE.test(value));
  const trigger = (last["trigger"] ?? first["trigger"]) as { kind?: unknown } | undefined;
  return {
    id: last["id"],
    state: last["state"],
    ...(typeof trigger?.kind === "string" ? { trigger: trigger.kind } : {}),
    ...(typeof first["at"] === "string" ? { firstAt: first["at"] } : {}),
    ...(typeof last["at"] === "string" ? { lastAt: last["at"] } : {}),
    ...(typeof session === "string" ? { session } : {}),
    ...(typeof parent === "string" ? { parent } : {}),
    ...(typeof last["failureClass"] === "string" ? { failureClass: last["failureClass"] } : {}),
  };
}

/** One field of a view as a line shows it, its display controls escaped. */
function shown(value: unknown): string {
  return escapeControls(String(value));
}

/** A run's one line. Each field is escaped before it is padded, so columns count what shows. */
function lineOf(view: Record<string, unknown>): string {
  return [
    shown(view["id"]),
    shown(view["state"]).padEnd(20),
    shown(view["trigger"] ?? "-").padEnd(8),
    shown(view["lastAt"] ?? ""),
  ].join("  ");
}

const refusalExit = (code: ErrorCode): number => EXIT_FOR_ERROR[code] ?? 1;

/** Whether a start ended refused because whoever asked for it may not start it. */
function startForbidden(receipt: { readonly state: string; readonly outcome?: unknown }): boolean {
  const outcome = receipt.outcome as { readonly code?: unknown } | undefined;
  return receipt.state === "rejected" && outcome?.code === "forbidden";
}

/** Run a planned command through the control service; its receipt, or the refusal. */
async function carryOut<T>(
  control: ControlService,
  kind: "runs.create" | "runs.cancel" | "runs.retry",
  harnessDir: string,
  target: string,
  plan: RunPlan<T>,
  body: Readonly<Record<string, unknown>> = {},
): Promise<
  | {
      readonly ok: true;
      readonly receipt: { id: string; state: string; outcome?: unknown };
      readonly value?: T;
    }
  | {
      readonly ok: false;
      readonly code: ErrorCode;
      readonly message: string;
      readonly verb?: string;
      readonly remedy?: string;
    }
> {
  if (!plan.ok) {
    return {
      ok: false,
      code: plan.refusal.code,
      message: plan.refusal.message,
      ...(plan.refusal.verb !== undefined ? { verb: plan.refusal.verb } : {}),
      ...(plan.refusal.remedy !== undefined ? { remedy: plan.refusal.remedy } : {}),
    };
  }
  const answer = await control.commands.submit<T>(
    { kind, target, ledger: { harness: harnessDir }, via: "cli", body },
    plan.effect,
  );
  if (!answer.ok) return { ok: false, code: answer.refusal.code, message: answer.refusal.message };
  return {
    ok: true,
    receipt: answer.receipt,
    ...(!answer.replayed && answer.value !== undefined ? { value: answer.value } : {}),
  };
}

/** Read a `runs create` input file whole: a regular file, no link, at most the API's cap. */
function readCreateInput(path: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | NOFOLLOW);
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw new RunsError(`${path} is not a file`);
    if (stats.size > RUNS_INPUT_MAX_BYTES) {
      throw new RunsError(`${path} is larger than ${RUNS_INPUT_MAX_BYTES} bytes`);
    }
    const text = readFileSync(fd, "utf8");
    if (text.trim() === "") throw new RunsError(`${path} is empty`);
    return text;
  } catch (err) {
    if (err instanceof RunsError) throw err;
    throw new RunsError(`could not read ${path}: ${(err as Error).message}`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The flags `runs resume <grun_…>` takes; the rest are a session's. */
const GRAPH_RESUME_FLAGS: ReadonlySet<string> = new Set(["checkpoint", "decision", "harness"]);

/** Whether `runs resume` names a graph run: the first word that is no flag, nor a flag's value. */
function namesGraphRun(argv: readonly string[]): boolean {
  const flags: Readonly<Record<string, string>> = CLI_FAMILY.sub.resume.flags;
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i] as string;
    if (!word.startsWith("--")) return GRAPH_RUN_ID_RE.test(word);
    if (!word.includes("=") && flags[word.slice(2)] === "value") i++;
  }
  return false;
}

function graphResumeCommand(argv: readonly string[], deps: RunsDeps): Promise<RunsOutput> {
  if (argv.includes("--help") || argv.includes("-h")) {
    return Promise.resolve({ lines: USAGE, exitCode: 0 });
  }
  const args = parseArgs("runs resume", argv, CLI_FAMILY.sub.resume.flags);
  const foreign = [...args.values.keys(), ...args.booleans].find(
    (name) => !GRAPH_RESUME_FLAGS.has(name),
  );
  if (foreign !== undefined) {
    throw new Error(
      `runs resume: a graph run takes --decision, --checkpoint and --harness, not --${foreign}; its build sets the rest`,
    );
  }
  const extra = args.positional[1];
  if (extra !== undefined) throw new Error(`runs resume: unexpected "${extra}"`);
  const opts = optionsOf(deps);
  return runGraphResume(
    {
      grun: args.positional[0] as string,
      decision: args.values.get("decision")?.[0],
      checkpoint: args.values.get("checkpoint")?.[0],
      harness: args.values.get("harness")?.[0],
    },
    {
      env: deps.env ?? process.env,
      resolve: (raw) => harnessOf(deps, raw),
      control: () => deps.control?.() ?? directControl(opts),
      home: deps.home ?? cliRunHome(opts, deps.now),
      harnessId: (dir) => harnessIdOf(dir, opts) ?? ensureIdentity(dir),
      now: deps.now ?? Date.now,
    },
  );
}

export async function runRunsCommand(
  argv: readonly string[],
  deps: RunsDeps = {},
): Promise<RunsOutput> {
  const sub = argv[0];
  if (sub === "resume" && namesGraphRun(argv.slice(1))) {
    return graphResumeCommand(argv.slice(1), deps);
  }
  if (sub === "resume") {
    if (deps.resume === undefined) {
      if (argv.includes("--help") || argv.includes("-h")) return { lines: USAGE, exitCode: 0 };
      throw new Error("runs resume: not available here");
    }
    await deps.resume(argv.slice(1));
    return { lines: [], exitCode: 0 };
  }
  if (sub === undefined || sub === "--help" || sub === "-h") return { lines: USAGE, exitCode: 0 };
  if (!Object.hasOwn(CLI_FAMILY.sub, sub)) {
    throw new Error(
      `unknown runs verb "${sub}" (expected: ${Object.keys(CLI_FAMILY.sub).join(" | ")})`,
    );
  }
  if (argv.includes("--help") || argv.includes("-h")) return { lines: USAGE, exitCode: 0 };
  const verb = sub as Sub;
  if (verb === "create") {
    const agentTool = (deps.env ?? process.env)[AGENT_TOOL_ENV];
    if (agentTool !== undefined && agentTool !== "") {
      return {
        lines: ["runs create: this command was started by an agent's tool; a person starts a run"],
        exitCode: EXIT_FOR_ERROR.forbidden,
      };
    }
  }
  const args = flagsOf(verb, argv.slice(1));
  if (verb === "inspect") return runRunsInspect(args, deps);
  const output = await ledgerCommand(verb, args, deps);
  return { lines: exitLines(output.lines, args.json), exitCode: output.exitCode };
}

/**
 * `runs list|show|create|cancel`. Its lines pass {@link exitLines} in
 * {@link runRunsCommand}, so what a ledger row holds prints with its controls escaped.
 */
async function ledgerCommand(
  verb: Exclude<Sub, "inspect">,
  args: ReturnType<typeof flagsOf>,
  deps: RunsDeps,
): Promise<RunsOutput> {
  const opts = optionsOf(deps);
  const control = (): ControlService => deps.control?.() ?? directControl(opts);
  const home = deps.home ?? cliRunHome(opts, deps.now);

  if (verb === "list") {
    const harness = harnessOf(deps, args.values["harness"]);
    const limit = args.values["limit"] === undefined ? 50 : Number(args.values["limit"]);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      return {
        lines: ["runs list: --limit is a whole number from 1 to 500"],
        exitCode: EXIT_FOR_ERROR.invalid,
      };
    }
    const newest = newestRuns(harness.dir);
    const views = newest
      .slice(0, limit)
      .map((row) => viewOf(rowsOfRun(harness.dir, String(row["id"]))));
    if (args.json) return { lines: [jsonOut(views)], exitCode: 0 };
    if (views.length === 0)
      return { lines: ["No runs are recorded for this harness yet."], exitCode: 0 };
    return {
      lines: [
        ...views.map(lineOf),
        ...(newest.length > limit ? [`(the newest ${limit}; pass --limit for more)`] : []),
      ],
      exitCode: 0,
    };
  }

  if (verb === "show") {
    const runId = args.positional[0];
    if (runId === undefined || !CANONICAL_RUN_ID_RE.test(runId)) {
      return {
        lines: ["runs show: name a run, run_ and 26 characters"],
        exitCode: EXIT_FOR_ERROR.invalid,
      };
    }
    const harness = harnessOf(deps, args.values["harness"]);
    const rows = rowsOfRun(harness.dir, runId);
    if (rows.length === 0) {
      return {
        lines: [`runs show: no run ${runId} in ${harness.dir}`],
        exitCode: EXIT_FOR_ERROR.not_found,
      };
    }
    const view = viewOf(rows);
    if (args.json) return { lines: [jsonOut(view)], exitCode: 0 };
    return {
      lines: [
        lineOf(view),
        ...(view["firstAt"] !== undefined ? [`  first recorded ${shown(view["firstAt"])}`] : []),
        ...(view["session"] !== undefined ? [`  session ${shown(view["session"])}`] : []),
        ...(view["parent"] !== undefined ? [`  parent ${shown(view["parent"])}`] : []),
        ...(view["failureClass"] !== undefined ? [`  failed: ${shown(view["failureClass"])}`] : []),
      ],
      exitCode: 0,
    };
  }

  if (verb === "create") {
    const file = args.values["input-file"];
    const from = args.values["from"];
    if (file !== undefined && from !== undefined) {
      return {
        lines: ["runs create: pass --input-file or --from, not both"],
        exitCode: EXIT_FOR_ERROR.invalid,
      };
    }
    if (file === undefined && from === undefined) {
      return {
        lines: [
          "runs create: name the input with --input-file <path>, or a run to start again with --from <run>",
        ],
        exitCode: EXIT_FOR_ERROR.invalid,
      };
    }
    if (from !== undefined && !CANONICAL_RUN_ID_RE.test(from)) {
      return {
        lines: ["runs create: --from names a run, run_ and 26 characters"],
        exitCode: EXIT_FOR_ERROR.invalid,
      };
    }
    const admission = args.values["admission"] ?? "reject";
    if (admission !== "reject" && admission !== "queue") {
      return {
        lines: ["runs create: --admission is reject or queue"],
        exitCode: EXIT_FOR_ERROR.invalid,
      };
    }
    const onInterrupt = args.values["on-interrupt"];
    if (onInterrupt !== undefined && onInterrupt !== "ask" && onInterrupt !== "retry-once") {
      return {
        lines: ["runs create: --on-interrupt is ask or retry-once"],
        exitCode: EXIT_FOR_ERROR.invalid,
      };
    }
    const queueFor = args.values["queue-for"];
    if (queueFor !== undefined) {
      const ms = queueForMs(queueFor);
      if (!Number.isFinite(ms) || ms > QUEUE_FOR_MAX_MS) {
        return {
          lines: ["runs create: --queue-for is a duration like 30m, 6h or 2d, at most 7d"],
          exitCode: EXIT_FOR_ERROR.invalid,
        };
      }
      if (admission !== "queue") {
        return {
          lines: ["runs create: --queue-for applies only with --admission queue"],
          exitCode: EXIT_FOR_ERROR.invalid,
        };
      }
    }
    const nowMs = deps.now?.() ?? Date.now();
    const queuedUntil =
      admission === "queue"
        ? new Date(nowMs + queueForMs(queueFor ?? QUEUE_FOR_DEFAULT)).toISOString()
        : undefined;
    const harness = harnessOf(deps, args.positional[0]);
    let input: string;
    let marks: CreateRunRequest["marks"];
    let id: string;
    if (from !== undefined) {
      id = harnessIdOf(harness.dir, opts) ?? ensureIdentity(harness.dir);
      // The recorded request, read whole: never a masked view. The same path Home takes.
      const rerun = planRerun(harness.dir, from, {
        mode: "create-from",
        harness: id,
        envVars: readHarnessEnvFiles(harness.dir).vars,
        now: nowMs,
      });
      if (!rerun.ok) {
        return {
          lines: [
            rerun.refusal.code === "not_found"
              ? `runs create: no run ${from} in ${harness.dir}`
              : `runs create: ${rerun.refusal.message}`,
          ],
          exitCode: refusalExit(rerun.refusal.code),
        };
      }
      input = rerun.input;
      marks = rerun.marks;
    } else {
      const path = file as string;
      input = readCreateInput(isAbsolute(path) ? path : resolve(deps.cwd ?? process.cwd(), path));
      id = harnessIdOf(harness.dir, opts) ?? ensureIdentity(harness.dir);
    }
    const runId = mintRunId();
    const plan = await runAdapterFor(harness.target).createRun({
      harnessDir: harness.dir,
      harness: id,
      target: harness.target,
      runId,
      input,
      admission,
      ...(from !== undefined ? { attemptOf: from } : {}),
      ...(marks !== undefined ? { marks } : {}),
      ...(onInterrupt === "retry-once" ? { onInterrupt } : {}),
      ...(queuedUntil !== undefined ? { queuedUntil } : {}),
      home: home(harness.dir),
    });
    const extra = {
      ...(onInterrupt !== undefined ? { onInterrupt } : {}),
      ...(queueFor !== undefined ? { queueFor } : {}),
    };
    const done = await carryOut(
      control(),
      "runs.create",
      harness.dir,
      runRefOf(id, runId),
      plan,
      from !== undefined ? { from, admission, ...extra } : { input, admission, ...extra },
    );
    if (!done.ok) {
      return {
        lines: [
          `runs create: ${done.message}`,
          ...(done.verb !== undefined ? [`  try: ${done.verb}`] : []),
        ],
        exitCode: refusalExit(done.code),
      };
    }
    const value = done.value;
    const forbidden = startForbidden(done.receipt);
    if (args.json) {
      return {
        lines: [jsonOut({ run: value?.run ?? { id: runId }, receipt: done.receipt })],
        exitCode: forbidden ? EXIT_FOR_ERROR.forbidden : 0,
      };
    }
    if (done.receipt.state !== "succeeded") {
      return {
        lines: [
          `runs create: run ${runId} was not started${value?.problem !== undefined ? `: ${value.problem}` : ""}`,
          `  receipt ${done.receipt.id}`,
        ],
        exitCode: forbidden ? EXIT_FOR_ERROR.forbidden : EXIT_FOR_ERROR.unavailable,
      };
    }
    return {
      lines: [
        `run ${runId} started`,
        ...(value?.warnings ?? []).map((w) => `  note: ${w}`),
        `  receipt ${done.receipt.id}`,
      ],
      exitCode: 0,
    };
  }

  if (verb === "retry") return runsRetry(args, deps, opts, control, home);

  // cancel
  const runId = args.positional[0];
  if (runId === undefined || !CANONICAL_RUN_ID_RE.test(runId)) {
    return {
      lines: ["runs cancel: name a run, run_ and 26 characters"],
      exitCode: EXIT_FOR_ERROR.invalid,
    };
  }
  const harness = harnessOf(deps, args.values["harness"]);
  const id = harnessIdOf(harness.dir, opts) ?? ensureIdentity(harness.dir);
  const plan = await runAdapterFor(harness.target).cancelRun({
    harnessDir: harness.dir,
    harness: id,
    target: harness.target,
    runId,
    home: home(harness.dir),
  });
  const done = await carryOut(control(), "runs.cancel", harness.dir, runRefOf(id, runId), plan);
  if (!done.ok) {
    return {
      lines: [
        `runs cancel: ${done.message}`,
        ...((done.verb ?? done.remedy) !== undefined ? [`  try: ${done.verb ?? done.remedy}`] : []),
      ],
      exitCode: refusalExit(done.code),
    };
  }
  if (args.json) return { lines: [jsonOut({ receipt: done.receipt })], exitCode: 0 };
  if (done.receipt.state !== "succeeded") {
    return {
      lines: [
        `runs cancel: run ${runId} was not cancelled${done.value?.problem !== undefined ? `: ${done.value.problem}` : ""}`,
        `  receipt ${done.receipt.id}`,
      ],
      exitCode:
        done.receipt.state === "rejected" ? EXIT_FOR_ERROR.conflict : EXIT_FOR_ERROR.unavailable,
    };
  }
  const problem = done.value?.problem;
  return {
    lines: [
      `run ${runId} cancelled`,
      ...(problem !== undefined ? [`  note: ${problem}`] : []),
      `  receipt ${done.receipt.id}`,
    ],
    exitCode: 0,
  };
}

/**
 * `runs retry <run>`: start an interrupted or failed run again with its recorded request,
 * once, through the same planner Home uses. Exits 53 when the run cannot be retried or was
 * already retried (naming the attempt), 51 when whoever asks may not start it, 56 when there
 * is no such run.
 */
async function runsRetry(
  args: ReturnType<typeof flagsOf>,
  deps: RunsDeps,
  opts: ReturnType<typeof optionsOf>,
  control: () => ControlService,
  home: (harnessDir: string) => RunHome,
): Promise<RunsOutput> {
  const runId = args.positional[0];
  if (runId === undefined || !CANONICAL_RUN_ID_RE.test(runId)) {
    return {
      lines: ["runs retry: name a run, run_ and 26 characters"],
      exitCode: EXIT_FOR_ERROR.invalid,
    };
  }
  const harness = harnessOf(deps, args.values["harness"]);
  const id = harnessIdOf(harness.dir, opts) ?? ensureIdentity(harness.dir);
  const newRunId = mintRunId();
  const plan = await planRetry({
    harnessDir: harness.dir,
    harness: id,
    target: harness.target,
    runId,
    newRunId,
    envVars: readHarnessEnvFiles(harness.dir).vars,
    now: deps.now?.() ?? Date.now(),
    home: home(harness.dir),
  });
  if (!plan.ok && plan.refusal.code === "not_found") {
    return {
      lines: [`runs retry: no run ${runId} in ${harness.dir}`],
      exitCode: EXIT_FOR_ERROR.not_found,
    };
  }
  const done = await carryOut(control(), "runs.retry", harness.dir, runRefOf(id, runId), plan);
  if (!done.ok) {
    return {
      lines: [
        `runs retry: ${done.message}`,
        ...(done.verb !== undefined ? [`  try: ${done.verb}`] : []),
      ],
      exitCode: refusalExit(done.code),
    };
  }
  const value = done.value;
  const forbidden = startForbidden(done.receipt);
  if (!forbidden && (value?.attempt !== undefined || done.receipt.state === "rejected")) {
    return {
      lines: [
        `runs retry: ${runId} was already retried${value?.attempt !== undefined ? ` as ${value.attempt}` : ""}`,
        `  receipt ${done.receipt.id}`,
      ],
      exitCode: EXIT_FOR_ERROR.conflict,
    };
  }
  if (args.json) {
    return {
      lines: [
        JSON.stringify({ run: value?.run ?? { id: newRunId }, receipt: done.receipt }, null, 2),
      ],
      exitCode: forbidden ? EXIT_FOR_ERROR.forbidden : 0,
    };
  }
  if (done.receipt.state !== "succeeded") {
    return {
      lines: [
        `runs retry: run ${newRunId} was not started${value?.problem !== undefined ? `: ${value.problem}` : ""}`,
        `  receipt ${done.receipt.id}`,
      ],
      exitCode: forbidden ? EXIT_FOR_ERROR.forbidden : EXIT_FOR_ERROR.unavailable,
    };
  }
  return {
    lines: [
      `run ${newRunId} started, retrying ${runId}`,
      ...(value?.warnings ?? []).map((w) => `  note: ${w}`),
      `  receipt ${done.receipt.id}`,
    ],
    exitCode: 0,
  };
}

function ensureIdentity(harnessDir: string): string {
  const made = ensureHarnessIdentity(harnessDir);
  if (!made.ok)
    throw new RunsError(`this harness has no id, and one could not be written: ${made.reason}`);
  return made.id;
}
