/**
 * The CLI's entry points honour the harness's operator record
 * (`.crewhaus/run/control/operator.json`): a verb that runs work with no one at the
 * keyboard refuses while new work is paused (exit 39, unless `--ignore-pause`) or the
 * harness is disabled (exit 38), and a verb that starts a server refuses while it is
 * disabled. The harness is the working directory, as every one of these verbs resolves
 * `.crewhaus` there, and also each other directory holding a spec the verb runs: the spec
 * it is given as its first argument (or the one it runs by default), or for `eval suite` its `--spec`, else each selected
 * entry's spec, resolved as the verb resolves it, and, for a spec reached through a link,
 * the directory it resolves to (for `runs resume`, its `--spec`, else the `crewhaus.yaml`
 * it resumes with by default). Every one of those operator records is
 * checked and the stricter verdict decides (a disable over a pause; the working
 * directory's when they refuse alike).
 *
 * | Verb | Mode |
 * |---|---|
 * | `run --prompt` (or `--input-file`), `runs resume --prompt` | run |
 * | `run` otherwise and `runs resume` without `--prompt`: the REPL, whose person at the keyboard is the operator | interactive |
 * | `eval` on its run path, and `eval suite` | run |
 * | `flywheel run`, `optimize`, `dream run` (and a bare `dream <spec>`) | run |
 * | `serve`, `dev` | start |
 *
 * `runs resume` is gated exactly as `run`: only the REPL (no `--prompt`) is interactive.
 * A flag a later change adds that resumes without a person at the keyboard must take the
 * run mode, and be added to this gate's tests.
 *
 * `daemon submit` checks inside its own verb, and `daemon start|restart` are refused by
 * the supervisor itself. Not gated: `loadtest`, the other `runs` sub-verbs, a `--help`
 * call, and the read-only `eval` branches (`coverage`, `plan`, `leaderboard`, and the
 * report aliases), which this mirrors from the dispatch exactly, its is-it-a-spec-file
 * guard included.
 *
 * The flags that decide (`--help`, `--prompt`, `--ignore-pause`) are read the way the
 * dispatch reads them: the verb's own schema parses the same argv slice the dispatch
 * hands it, so a token that is another flag's value, or comes after `--`, counts for
 * nothing here either. An argv the schema refuses is checked anyway, in the verb's
 * strictest mode: the dispatch dies on the same parse error.
 *
 * A pause is a person's, and so is lifting it for one run: `--ignore-pause` counts only when
 * a person started the command, or a job whose owner's part Home decided
 * ({@link mayIgnorePause}).
 *
 * Side-effect-free on import: `index.ts` calls {@link gateEntryPoint} once, before its
 * dispatch switch.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { EXIT_FOR_ERROR } from "@crewhaus/control-contract";
import {
  type RunnableMode,
  type RunnableVerdict,
  assertRunnable,
  readOperatorRecord,
} from "@crewhaus/control-records";
import { renewalDay } from "@crewhaus/control-records/budget";
import { readSpecHeader } from "@crewhaus/harness-inventory";
import { type ParseArgsSchema, type ParsedArgs, parseArgs } from "@crewhaus/infra-utils";
import {
  DEV_SCHEMA,
  DREAM_CLI_SCHEMA,
  EVAL_SCHEMA,
  EVAL_SUITE_SCHEMA,
  FLYWHEEL_SCHEMA,
  OPTIMIZE_SCHEMA,
  RUNS_SCHEMA,
  RUN_SCHEMA,
  SERVE_SCHEMA,
} from "./arg-schemas";
import {
  type SuiteEntry,
  type SuiteManifest,
  parseSuiteManifest,
  parseTierFlag,
  selectTier,
  specForEntry,
} from "./eval-suite";
import { notAPerson } from "./owner-check";

/** What a run that `--ignore-pause` let through prints on stderr. */
export const IGNORE_PAUSE_NOTICE = "Running although new work is paused (--ignore-pause).";

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Whether `--ignore-pause` counts in a command started with `env`. First consumers:
 * {@link gateEntryPoint} and `crewhaus daemon submit`.
 */
export const mayIgnorePause = (env: Env): boolean => notAPerson(env) === undefined;

/** The `eval` read verbs the dispatch sends to `eval-report`. */
const EVAL_REPORT_ALIASES = new Set(["history", "baseline", "baselines", "diff"]);

function isSpecFile(cwd: string, p: string): boolean {
  try {
    return statSync(resolve(cwd, p)).isFile();
  } catch {
    return false;
  }
}

/** A gated verb's argv as its dispatch branch parses it: the schema and the slice. */
type Gated = {
  readonly schema: ParseArgsSchema;
  readonly argv: readonly string[];
  /** The mode, from the parsed flags; `undefined` when the parse failed. */
  readonly mode: (parsed: ParsedArgs | undefined) => RunnableMode;
};

const fixed = (mode: RunnableMode) => (): RunnableMode => mode;

/** The dispatch branch a verb takes, or `undefined` when that branch is not gated. */
function gatedBranch(subcommand: string, rest: readonly string[], cwd: string): Gated | undefined {
  switch (subcommand) {
    case "run":
      return {
        schema: RUN_SCHEMA,
        argv: rest,
        // A prompt (or an input file) is a run with no one at the keyboard; without
        // either it is the REPL. An argv that does not parse takes the stricter mode.
        mode: (parsed) =>
          parsed === undefined ||
          typeof parsed.flags["prompt"] === "string" ||
          typeof parsed.flags["input-file"] === "string"
            ? "run"
            : "interactive",
      };
    case "runs":
      // `runs resume` follows `run`: a prompt is a turn with no one at the keyboard; without
      // one it is the REPL. An argv that does not parse (an `--input-file`, say) takes the
      // stricter mode. A flag a later change adds that resumes without a person at the
      // keyboard must take the run mode here, and be added to this gate's tests.
      return rest[0] === "resume"
        ? {
            schema: RUNS_SCHEMA,
            argv: rest.slice(1),
            mode: (parsed) =>
              parsed === undefined || typeof parsed.flags["prompt"] === "string"
                ? "run"
                : "interactive",
          }
        : undefined;
    case "eval": {
      const first = rest[0] ?? "";
      if (first === "coverage") return undefined;
      if (first === "suite" && !isSpecFile(cwd, first)) {
        return { schema: EVAL_SUITE_SCHEMA, argv: rest.slice(1), mode: fixed("run") };
      }
      if (first === "plan" && !isSpecFile(cwd, first)) return undefined;
      if (first === "leaderboard" && !isSpecFile(cwd, first)) return undefined;
      if (EVAL_REPORT_ALIASES.has(first) && !isSpecFile(cwd, first)) return undefined;
      return { schema: EVAL_SCHEMA, argv: rest, mode: fixed("run") };
    }
    case "flywheel":
      return rest[0] === "run"
        ? { schema: FLYWHEEL_SCHEMA, argv: rest.slice(1), mode: fixed("run") }
        : undefined;
    case "optimize":
      return { schema: OPTIMIZE_SCHEMA, argv: rest, mode: fixed("run") };
    case "dream": {
      const first = rest[0];
      const action = first === "run" || first === "status" || first === "init" ? first : "run";
      if (action !== "run") return undefined;
      return {
        schema: DREAM_CLI_SCHEMA,
        argv: first === action ? rest.slice(1) : rest,
        mode: fixed("run"),
      };
    }
    case "serve":
      return { schema: SERVE_SCHEMA, argv: rest, mode: fixed("start") };
    case "dev":
      return { schema: DEV_SCHEMA, argv: rest, mode: fixed("start") };
    default:
      return undefined;
  }
}

/** The verb's argv parsed by its own schema, or `undefined` when the schema refuses it. */
function parsedFor(branch: Gated): ParsedArgs | undefined {
  try {
    return parseArgs(branch.argv, branch.schema);
  } catch {
    return undefined;
  }
}

/** What the gate decides for one invocation: its mode, and whether it asks to lift a pause. */
function decide(
  subcommand: string,
  rest: readonly string[],
  cwd: string,
): { readonly mode: RunnableMode; readonly ignorePause: boolean } | undefined {
  const branch = gatedBranch(subcommand, rest, cwd);
  if (branch === undefined) return undefined;
  const parsed = parsedFor(branch);
  if (parsed?.flags["help"] === true) return undefined;
  return { mode: branch.mode(parsed), ignorePause: parsed?.flags["ignore-pause"] === true };
}

/**
 * The mode a verb's entry point is checked in, or `undefined` when it is not gated.
 *
 * First consumer: {@link gateEntryPoint}.
 */
export function entryPointMode(
  subcommand: string,
  rest: readonly string[],
  options: { readonly cwd: string },
): RunnableMode | undefined {
  return decide(subcommand, rest, options.cwd)?.mode;
}

/** The harness's name for a refusal: its spec's `name`, else its directory's. */
function harnessName(harnessDir: string): string {
  try {
    const name = readSpecHeader(readFileSync(join(harnessDir, "crewhaus.yaml"), "utf8")).name;
    if (typeof name === "string" && name !== "") return name;
  } catch {
    // No spec here, or one that does not parse: the directory names it.
  }
  return basename(resolve(harnessDir));
}

/**
 * The one line a refused entry point prints. A used-up budget names the day
 * its period renews (`renewsAt`, read in the period's `timezone`) and the verb
 * that raises it. A pause names `--ignore-pause` only where it counts
 * (`mayIgnore`, {@link mayIgnorePause}).
 *
 * First consumers: {@link gateEntryPoint} and `crewhaus daemon submit`.
 */
export function entryRefusalLine(
  name: string,
  reason: Extract<RunnableVerdict, { ok: false }>["reason"],
  harnessDir: string,
  mayIgnore: boolean,
  renewsAt?: string,
  timezone?: string,
): string {
  switch (reason) {
    case "budget": {
      const when = renewalDay(renewsAt, timezone);
      return `${name} has used its budget for this period, so this doesn't run${
        when !== undefined ? ` until it renews on ${when}` : ""
      }. \`crewhaus budget extend --usd <amount> --reason <code>\` raises the limit.`;
    }
    case "disabled":
      return `${name} is disabled by its operator, so this doesn't run. \`crewhaus daemon enable\` allows it again.`;
    case "paused":
      return mayIgnore
        ? `New work is paused on ${name}. \`crewhaus daemon resume\` reopens it, or pass --ignore-pause to run this once.`
        : `New work is paused on ${name}. A person reopens it with \`crewhaus daemon resume\`.`;
    case "unreadable": {
      const read = readOperatorRecord(harnessDir);
      const why = read.state === "unreadable" ? read.reason : "it is not a record";
      return `The operator record can't be read (${why}), so nothing runs here.`;
    }
  }
}

/**
 * The specs an `eval suite` runs, as the verb resolves them: `--spec` when it is given,
 * else the spec of each entry in the selected tier (the entry's, else the manifest's).
 * A manifest the verb cannot read or select from names none: the verb refuses it before
 * any entry runs.
 */
function suiteSpecs(parsed: ParsedArgs, cwd: string): readonly string[] {
  const override = parsed.flags["spec"];
  if (typeof override === "string") return override === "" ? [] : [override];
  const manifestPath = parsed.positional[0];
  if (typeof manifestPath !== "string" || manifestPath === "") return [];
  let entries: ReadonlyArray<SuiteEntry>;
  let manifest: SuiteManifest;
  try {
    manifest = parseSuiteManifest(readFileSync(resolve(cwd, manifestPath), "utf8"));
    const tier = parsed.flags["tier"];
    entries = selectTier(manifest, parseTierFlag(typeof tier === "string" ? tier : undefined));
  } catch {
    return [];
  }
  const specs: string[] = [];
  for (const entry of entries) {
    try {
      specs.push(specForEntry(manifest, entry));
    } catch {
      // An entry with no spec: the verb's preflight refuses the suite before any run.
    }
  }
  return specs;
}

/**
 * The specs a gated verb runs, as it names them: its first positional (for `flywheel run`,
 * the default `crewhaus.yaml` when it names none), for `runs resume` its `--spec` (else
 * the `crewhaus.yaml` it resumes with; its positional is the session or run, never a
 * spec), or for `eval suite` the specs {@link suiteSpecs} names.
 */
function specsOf(branch: Gated, parsed: ParsedArgs, cwd: string): readonly (string | undefined)[] {
  if (branch.schema === EVAL_SUITE_SCHEMA) return suiteSpecs(parsed, cwd);
  if (branch.schema === RUNS_SCHEMA) {
    const spec = parsed.flags["spec"];
    return [typeof spec === "string" && spec !== "" ? spec : "crewhaus.yaml"];
  }
  // `flywheel run` runs the working directory's `crewhaus.yaml` when it names none.
  return [
    parsed.positional[0] ?? (branch.schema === FLYWHEEL_SCHEMA ? "crewhaus.yaml" : undefined),
  ];
}

/**
 * The directories, other than `cwd`, of the specs a gated verb runs ({@link specsOf}), each
 * where it is named and, when it can be followed, where it really is. Empty when the
 * verb's own schema refuses its argv.
 */
function specDirsOf(subcommand: string, rest: readonly string[], cwd: string): readonly string[] {
  const branch = gatedBranch(subcommand, rest, cwd);
  if (branch === undefined) return [];
  const parsed = parsedFor(branch);
  if (parsed === undefined) return [];
  const specs = specsOf(branch, parsed, cwd);
  const here = resolve(cwd);
  const dirs: string[] = [];
  for (const spec of specs) {
    if (typeof spec !== "string" || spec === "") continue;
    const named = resolve(cwd, spec);
    const found = [dirname(named)];
    try {
      found.push(dirname(realpathSync(named)));
    } catch {
      // A dangling link or a missing file: only the directory it is named in.
    }
    for (const dir of found) if (dir !== here && !dirs.includes(dir)) dirs.push(dir);
  }
  return dirs;
}

/** Which refusal decides between directories: the higher rank. */
const RANK: Readonly<Record<Extract<RunnableVerdict, { ok: false }>["exitName"], number>> = {
  paused: 0,
  budget_exceeded: 1,
  disabled: 2,
};

/**
 * Refuse this invocation when the harness's operator record says so: print the line and
 * exit 38 (disabled), 33 (its budget period is used up) or 39 (paused). The working directory's record and the record of
 * each other directory holding a spec the verb runs are all checked; the stricter verdict
 * decides. A run `--ignore-pause` let through prints a notice and goes
 * on. Returns when it may run, saying whether `--ignore-pause` let it past a
 * paused intake (the caller records that on the run's `run_stamp`).
 *
 * First consumer: the dispatch in `index.ts`.
 */
export function gateEntryPoint(
  subcommand: string,
  rest: readonly string[],
  io: {
    readonly cwd: string;
    /** The environment the command was started with. */
    readonly env: Env;
    readonly write: (line: string) => void;
    readonly exit: (code: number) => void;
  },
): { readonly pauseIgnored: boolean } {
  const decided = decide(subcommand, rest, io.cwd);
  if (decided === undefined) return { pauseIgnored: false };
  const mayIgnore = mayIgnorePause(io.env);
  const dirs = [io.cwd, ...specDirsOf(subcommand, rest, io.cwd)];
  let refused:
    | { readonly dir: string; readonly verdict: RunnableVerdict & { ok: false } }
    | undefined;
  let pauseIgnored = false;
  for (const dir of dirs) {
    const verdict = assertRunnable(dir, {
      mode: decided.mode,
      ignorePause: decided.ignorePause && mayIgnore,
    });
    if (verdict.ok) {
      if (verdict.pauseIgnored === true) pauseIgnored = true;
      continue;
    }
    // A disable outranks a used-up budget, which outranks a pause; between equals the
    // first (the working directory) stands.
    if (refused === undefined || RANK[verdict.exitName] > RANK[refused.verdict.exitName]) {
      refused = { dir, verdict };
    }
  }
  if (refused === undefined) {
    if (pauseIgnored) io.write(`${IGNORE_PAUSE_NOTICE}\n`);
    return { pauseIgnored };
  }
  io.write(
    `${entryRefusalLine(harnessName(refused.dir), refused.verdict.reason, refused.dir, mayIgnore, refused.verdict.renewsAt, refused.verdict.timezone)}\n`,
  );
  io.exit(EXIT_FOR_ERROR[refused.verdict.exitName]);
  return { pauseIgnored: false };
}
