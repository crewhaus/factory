/**
 * The seam between "decide to start" and "spawn": an opt-in recompile of a
 * stale bundle, and the operator's own hooks around it.
 *
 * ```
 * plan → claim the slot → [compile if stale] → [postCompile hook]
 *      → preflight → [preSpawn hook] → spawn
 * ```
 *
 * Both steps exist because a supervised fleet lost something the standalone
 * `run.sh` wrappers it replaced already had:
 *
 *   - **Nothing recompiles for you** (HANGAR.md is explicit about it), and a
 *     stale bundle was only ever REPORTED. Forget one recompile after a spec
 *     edit and the daemon restarts on the OLD bundle with no error — silent
 *     staleness, the worst failure mode there is. `--compile` /
 *     `manager.autoCompile` closes it without changing the default: the
 *     manager still never mutates a bundle unless asked.
 *   - **There was no hook point.** Operators sometimes need a deterministic
 *     step between compile and spawn — patching the emitted bundle,
 *     pre-warming an asset, generating a config artifact. `daemon start`
 *     spawned the existing bundle directly, a console compile job silently
 *     discarded whatever the operator had patched in, and `restart` rebuilt
 *     the spawn plan but never re-ran operator prep. That left convention
 *     ("always run prep.sh from the terminal first") where a contract
 *     belongs — and one forgotten prep after a spec edit quietly broke every
 *     write until the next manual pass.
 *
 * **Refusals are refusals.** A hook that exits non-zero refuses the start
 * exactly like a blocking preflight finding, carrying its own captured
 * output rather than a generic "hook failed" — a prep step that cannot run
 * must not be waved past into a spawn that will misbehave in a way nobody
 * connects back to it.
 *
 * **Hooks run operator-authored code with the harness's own environment** —
 * the merged spawn env, exactly what `run.sh` gets. The settings file that
 * declares them, and the files a hook names directly (a command word written
 * as a path, or the script a shell or an interpreter it starts is given, as
 * runtime-core's `hookTargetFiles` reads them: not a word built when the hook
 * runs, a package script or a module, or what that script runs in turn), are
 * on the runtime-state floor of a run in the harness directory, so an agent's
 * file-writing tools are refused there; `Bash` and `RunCommand` stay outside
 * what the floor sees. (This is a different contract from
 * `@crewhaus/hooks-engine`, whose RUNTIME hooks fire on model-driven moments
 * and therefore get a deliberately restricted env.) Nothing extra is needed for the console's
 * `--read-only` posture: that mode refuses every mutating request, so no
 * start and no compile job reaches this module at all.
 */
import { existsSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { specRevision } from "@crewhaus/ir/policy";
import { RECORD_MAX_BYTES, readRegularText, replaceFile } from "@crewhaus/tool-safety/regular-file";
import { activeDeployment, artifactOf, verifyActiveBuild } from "./active-build";
import {
  beginInstall,
  installOwed,
  installSettled,
  keepLockfile,
  materializeBuild,
  needsInstall,
  restorable,
} from "./artifacts";
import { bundleDirOf } from "./build-inputs";
import { type BundleFreshness, bundleFreshness } from "./bundle-freshness";
import { readSpecText } from "./env-read";
import {
  type ManagerHook,
  type ManagerHookName,
  type ManagerSettings,
  readManagerSettings,
} from "./manager-settings";
import type { ProcessOps } from "./process-ops";
import { runDir } from "./runfiles";
import { type Scrubber, createEnvScrubber } from "./scrub";
import { findSpecPath, resolveBundle } from "./spawn-contracts";
import { type Clock, systemClock } from "./types";

// ---------------------------------------------------------------------------
// Outcomes
// ---------------------------------------------------------------------------

/** Which step refused. Named, because each has its own remedy. */
export type PrepareStage = "compile" | "restore" | ManagerHookName;

export type PrepareRefusal = {
  readonly stage: PrepareStage;
  /** One line an operator can act on. */
  readonly message: string;
  readonly exitCode?: number;
  /** The step's own last words — its stderr/stdout tail, ALREADY SCRUBBED.
   *  A prep step runs with the merged spawn env, so `set -x` or a chatty
   *  installer can echo a credential; scrubbing happens once here, at the
   *  capture, exactly like the run-log pump, so no caller can forget.
   *  Empty when it produced none. */
  readonly output: readonly string[];
};

export type PrepareOutcome =
  | {
      readonly ok: true;
      /** True when the bundle changed under the plan, so the caller must
       *  rebuild it before spawning. */
      readonly replan: boolean;
      /** What happened, for the operator ("recompiled", "postCompile ok"). */
      readonly notes: readonly string[];
      /** `manager.autoCompile` governed this build against an active deployment, so the
       *  start runs only the active deployment's build. */
      readonly activeOnly?: boolean;
      /** The caller's `proceed` answered false after the compile, so the postCompile
       *  hook did not run and the caller refuses the start. */
      readonly halted?: true;
    }
  | { readonly ok: false; readonly refusal: PrepareRefusal };

const NOTHING_HAPPENED: PrepareOutcome = { ok: true, replan: false, notes: [] };

/** How much of a step's output is kept for the refusal. Bounded: a hook that
 *  prints a megabyte must not be the reason a manager runs out of memory. */
export const HOOK_OUTPUT_LINES = 40;
const HOOK_OUTPUT_MAX_BYTES = 64 * 1024;

// ---------------------------------------------------------------------------
// Running one command
// ---------------------------------------------------------------------------

export type CommandOutcome = {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly output: readonly string[];
  /** True when the timeout fired and the child was killed. */
  readonly timedOut: boolean;
};

export type RunCommandInput = {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly ops: ProcessOps;
  readonly clock?: Clock;
  readonly timeoutMs: number;
  /** Applied to every captured line. Defaults to a scrubber over `env` —
   *  the same construction the run-log pump uses. */
  readonly scrub?: Scrubber;
};

/**
 * Run one command to completion, capturing a bounded tail of its combined
 * output.
 *
 * PIPED, not redirected to the run log: this runs BEFORE the run exists (a
 * hook that refuses means there is no run to attach the output to), and the
 * output has to come back as data so a refusal can quote it.
 */
export async function runPrepareCommand(input: RunCommandInput): Promise<CommandOutcome> {
  const clock = input.clock ?? systemClock;
  const scrub = input.scrub ?? createEnvScrubber(input.env);
  const child = input.ops.spawn({
    argv: input.argv,
    cwd: input.cwd,
    env: input.env,
    stdio: { mode: "pipe" },
    // Its own process group: a prep step is a TREE (a `bun run` that spawns
    // a compiler), and killing a wedged one has to reach the whole group.
    detached: true,
  });

  let bytes = 0;
  const lines: string[] = [];
  let partial = "";
  const absorb = (chunk: string): void => {
    if (bytes >= HOOK_OUTPUT_MAX_BYTES) return;
    bytes += chunk.length;
    const parts = (partial + chunk).split("\n");
    partial = parts.pop() ?? "";
    for (const line of parts) {
      // Scrubbed per line, like the run-log pump: the scrubber is the
      // read-side gate and a credential never spans a newline.
      lines.push(scrub(line).trimEnd());
      // A ring buffer, so a chatty step costs a bounded amount of memory
      // however long it runs.
      if (lines.length > HOOK_OUTPUT_LINES) lines.shift();
    }
  };
  const pump = async (stream: AsyncIterable<Uint8Array> | undefined): Promise<void> => {
    if (stream === undefined) return;
    const decoder = new TextDecoder("utf-8");
    try {
      for await (const chunk of stream) absorb(decoder.decode(chunk, { stream: true }));
    } catch {
      // A stream that dies with the child is not a failure of the step; the
      // exit code is the verdict.
    }
  };
  const drained = Promise.all([pump(child.stdout), pump(child.stderr)]);

  let timedOut = false;
  const timer = clock.setTimeout(() => {
    timedOut = true;
    if (child.pid !== undefined) {
      try {
        input.ops.forceKill(child.pid);
      } catch {
        // Already gone.
      }
    }
  }, input.timeoutMs);
  const { code, signal } = await child.exited;
  clock.clearTimeout(timer);
  await drained;
  if (partial.trim() !== "") {
    lines.push(scrub(partial).trimEnd());
    if (lines.length > HOOK_OUTPUT_LINES) lines.shift();
  }
  return { exitCode: code, signal, output: lines, timedOut };
}

/** Resolve a hook's command against the harness root when it is written as a
 *  path (`./prep.sh`, `../tools/prep.sh`, or absolute); a bare name is left
 *  alone so the OS resolves it on PATH, like any other command. */
export function resolveHookCommand(harnessRoot: string, command: string): string {
  if (isAbsolute(command)) return command;
  if (command.startsWith("./") || command.startsWith("../")) return resolve(harnessRoot, command);
  return command;
}

// ---------------------------------------------------------------------------
// The last-run record
// ---------------------------------------------------------------------------

/** What `harness show` / `daemon status` report about a hook's last run. */
export type HookRunRecord = {
  readonly at: string;
  readonly ok: boolean;
  readonly exitCode?: number;
  /** The declaration that ran, so a record from a since-edited hook is not
   *  mistaken for the current one. */
  readonly declaredAs: string;
};

export type HookRunLog = Partial<Record<ManagerHookName, HookRunRecord>>;

/** `<harness>/.crewhaus/run/hooks.json` — harness-local like every other
 *  supervision record, so it travels with a backup and a relocation. */
export function hookLogPath(harnessDir: string): string {
  return join(runDir(harnessDir), "hooks.json");
}

/** The last run of each hook, or `{}`. Tolerant: an unreadable record is a
 *  missing record, never an error on the start path. */
export function readHookRunLog(harnessDir: string): HookRunLog {
  try {
    const parsed: unknown = JSON.parse(readRegularText(hookLogPath(harnessDir), RECORD_MAX_BYTES));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return parsed as HookRunLog;
  } catch {
    return {};
  }
}

/** Record a hook run. Atomic (tmp + rename) so a manager killed mid-write
 *  leaves the previous record, never a truncated one. */
export function recordHookRun(
  harnessDir: string,
  name: ManagerHookName,
  record: HookRunRecord,
): void {
  const path = hookLogPath(harnessDir);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const next: HookRunLog = { ...readHookRunLog(harnessDir), [name]: record };
    replaceFile(path, `${JSON.stringify(next, null, 2)}\n`);
  } catch {
    // Bookkeeping. A record we cannot write is not a reason to refuse a
    // start whose hook has already succeeded.
  }
}

// ---------------------------------------------------------------------------
// The steps
// ---------------------------------------------------------------------------

export type PrepareDeps = {
  readonly harnessDir: string;
  readonly target: string;
  readonly ops: ProcessOps;
  /** The MERGED spawn env — what `run.sh` gets today. */
  readonly env: Record<string, string>;
  /** Resolved `crewhaus` CLI; undefined means no compile is possible. */
  readonly crewhausBin: string | undefined;
  readonly clock?: Clock;
  /** `bun`, for `bun install --cwd <bundle>`. */
  readonly bunBin?: string;
  /** Pre-read settings; read from disk when omitted. */
  readonly settings?: ManagerSettings;
};

/** Run one declared hook. Absent hook ⇒ nothing happened. */
export async function runManagerHook(
  name: ManagerHookName,
  hook: ManagerHook | undefined,
  deps: PrepareDeps,
  timeoutMs: number,
): Promise<PrepareOutcome> {
  if (hook === undefined) return NOTHING_HAPPENED;
  const clock = deps.clock ?? systemClock;
  const argv = [resolveHookCommand(deps.harnessDir, hook.argv[0] as string), ...hook.argv.slice(1)];
  let result: CommandOutcome;
  try {
    result = await runPrepareCommand({
      argv,
      cwd: deps.harnessDir,
      env: deps.env,
      ops: deps.ops,
      ...(deps.clock !== undefined ? { clock: deps.clock } : {}),
      timeoutMs,
    });
  } catch (err) {
    // The command could not be launched at all (ENOENT on a mistyped path,
    // EACCES on a file without the exec bit). That is the operator's most
    // likely mistake, so it gets its own sentence rather than a stack trace.
    const message = err instanceof Error ? err.message : String(err);
    const at = new Date(clock.now()).toISOString();
    recordHookRun(deps.harnessDir, name, { at, ok: false, declaredAs: hook.declaredAs });
    return {
      ok: false,
      refusal: {
        stage: name,
        message: `${name} hook could not run: ${message}`,
        output: [],
      },
    };
  }
  const at = new Date(clock.now()).toISOString();
  const ok = result.exitCode === 0 && !result.timedOut;
  recordHookRun(deps.harnessDir, name, {
    at,
    ok,
    ...(result.exitCode !== null ? { exitCode: result.exitCode } : {}),
    declaredAs: hook.declaredAs,
  });
  if (ok) return { ok: true, replan: false, notes: [`${name} hook ok (${hook.declaredAs})`] };
  const how = result.timedOut
    ? `timed out after ${timeoutMs} ms and was killed`
    : result.signal !== null
      ? `was killed by ${result.signal}`
      : `exited ${result.exitCode ?? "unknown"}`;
  return {
    ok: false,
    refusal: {
      stage: name,
      message: `${name} hook \`${hook.declaredAs}\` ${how} — the start was refused`,
      ...(result.exitCode !== null ? { exitCode: result.exitCode } : {}),
      output: result.output,
    },
  };
}

/** The bundle dir a recompile should write to, relative to the harness root:
 *  wherever the CURRENT bundle lives, so a harness that compiles to `build/`
 *  is not silently given a second bundle in `dist/`. */
export function compileOutDir(harnessRoot: string, target: string): string {
  const bundle = resolveBundle(harnessRoot, target);
  if (bundle === undefined) return "dist";
  const rel = relative(harnessRoot, bundle.bundleDir);
  return rel === "" ? "." : rel;
}

/** Is the compiled bundle stale against `crewhaus.yaml`? */
export function bundleStaleness(harnessRoot: string, target: string): BundleFreshness {
  const specPath = findSpecPath(harnessRoot);
  const bundle = resolveBundle(harnessRoot, target);
  if (specPath === undefined || bundle === undefined) {
    return { state: "unknown", exact: false, label: "no compiled bundle found" };
  }
  const specYaml = readSpecText(specPath);
  if (specYaml === undefined) {
    return { state: "unknown", exact: false, label: "crewhaus.yaml is unreadable" };
  }
  return bundleFreshness({
    specYaml,
    specPath,
    outDir: bundle.bundleDir,
    entryPath: bundle.entryPath,
  });
}

/** Freshness verdicts that mean "recompile before spawning". `unstamped` and
 *  `unknown` deliberately do NOT: recompiling on an inexact verdict would
 *  make every start of an older bundle a compile, which is the nagging the
 *  stamp exists to avoid. */
const STALE_STATES: ReadonlySet<BundleFreshness["state"]> = new Set(["stale", "approximate-stale"]);

/**
 * Recompile when the spec is newer than the bundle. Opt-in — the caller
 * decides whether to ask — and a no-op when the bundle is already current,
 * so `--compile` is safe to leave on in a wrapper script.
 */
export async function compileIfStale(deps: PrepareDeps): Promise<PrepareOutcome> {
  const freshness = bundleStaleness(deps.harnessDir, deps.target);
  if (!STALE_STATES.has(freshness.state)) {
    const notes = [`bundle: ${freshness.label}`];
    if (installOwed(deps.harnessDir, "")?.begun !== true) return { ok: true, replan: false, notes };
    // The bundle is fresh, and an install in it never succeeded.
    const installed = await installCompiled(deps, compileOutDir(deps.harnessDir, deps.target));
    return "refusal" in installed
      ? { ok: false, refusal: installed.refusal }
      : { ok: true, replan: false, notes: [...notes, ...installed.notes] };
  }
  return compileBundle(deps, freshness.label);
}

/** Shown when `manager.autoCompile` leaves a saved revision that is not the active one. */
export const SAVED_NOT_ACTIVE_NOTE =
  "the saved revision isn't active — activate it to run it (crewhaus deploy activate)";

/** Shown when `manager.autoCompile` can't tell the saved revision, so it compiles nothing. */
export const SPEC_UNREAD_NOTE =
  "crewhaus.yaml can't be read whole (a regular file of at most 16 MiB), so nothing was compiled";

/**
 * `manager.autoCompile`'s compile: it runs only the active revision. With an active
 * deployment whose build is not in place, its kept copy is put back. When none is kept, a
 * saved spec whose revision is not the active one, or can't be told because the file can't be
 * read, compiles nothing (the build check then refuses), and the active revision recompiles.
 * An active build whose files hold a link compiles nothing, and the build check refuses it,
 * naming the link. With no deployment record it compiles a stale bundle, and the start's
 * admission decides.
 */
export async function compileActiveRevision(deps: PrepareDeps): Promise<PrepareOutcome> {
  const decision = activeRevisionDecision(deps);
  switch (decision.kind) {
    case "no-active":
      return compileIfStale(deps);
    case "saved-not-active":
      return (await putActiveBack(deps, SAVED_NOT_ACTIVE_NOTE)).outcome;
    case "spec-unread":
      return (await putActiveBack(deps, SPEC_UNREAD_NOTE)).outcome;
    case "active-build":
      return (await putActiveBack(deps, "bundle: the active build")).outcome;
    case "link":
      return {
        ok: true,
        replan: false,
        notes: ["bundle: the active build holds a link"],
        activeOnly: true,
      };
    case "rebuild": {
      // The build a person activated is put back, and compiled again only when no copy of it
      // is kept.
      const restored = await putActiveBack(deps);
      if (!restored.missing) return restored.outcome;
      const compiled = await compileBundle(deps, decision.was);
      return compiled.ok ? { ...compiled, activeOnly: true } : compiled;
    }
  }
}

/** A start that runs only the active build, its kept copy put back when another is in place. */
async function putActiveBack(
  deps: PrepareDeps,
  note?: string,
): Promise<{ readonly missing: boolean; readonly outcome: PrepareOutcome }> {
  const restored = await restoreActiveBuild(deps);
  if (restored.state === "refused") {
    return { missing: false, outcome: { ok: false, refusal: restored.refusal } };
  }
  const did = restored.state === "restored" ? restored.notes : [];
  const notes = [...(note !== undefined ? [note] : []), ...did];
  const replan = restored.state === "restored";
  return {
    missing: restored.state === "no-copy",
    outcome: { ok: true, replan, notes, activeOnly: true },
  };
}

/** What a start found of the active build, and did about it. */
export type RestoreOutcome =
  /** The bundle directory holds it, or no build is active. */
  | { readonly state: "as-is" }
  | { readonly state: "restored"; readonly notes: readonly string[] }
  /** The bundle directory holds another build, and no copy of the active one is kept. */
  | { readonly state: "no-copy" }
  | { readonly state: "refused"; readonly refusal: PrepareRefusal };

/**
 * Put the active deployment's kept build back when the bundle directory holds another.
 *
 * | Found | Answer |
 * |---|---|
 * | no active deployment, or its build in place | `as-is`; nothing is looked at further |
 * | its build in place, put back by a start or an activation that did not see its packages there, or with an install that never succeeded | they are installed now |
 * | no kept copy | `no-copy`; the build check then decides |
 * | a kept copy | `restored`, with its packages installed when they are not the ones it names |
 * | a kept copy that cannot be used, or an install that failed | `refused`, with the reason |
 *
 * Runs inside the start slot. A start that puts nothing back, and finds no such install owed,
 * installs nothing.
 *
 * First consumers: the supervisor's automatic starts and `manager.autoCompile`.
 */
export async function restoreActiveBuild(deps: PrepareDeps): Promise<RestoreOutcome> {
  const active = activeDeployment(deps.harnessDir);
  if (active === undefined) return { state: "as-is" };
  if (verifyActiveBuild(deps.harnessDir).ok) return finishInstall(deps, active);
  const answer = await materializeBuild(deps.harnessDir, active.digest);
  switch (answer.state) {
    case "as-is":
      return finishInstall(deps, active);
    case "not-kept":
      return { state: "no-copy" };
    case "refused":
      return {
        state: "refused",
        refusal: { stage: "restore", message: answer.message, output: [] },
      };
    case "restored": {
      const notes = ["put the active build back"];
      return installFor(deps, active.digest, answer.bundleDir, notes);
    }
  }
}

/** The active build is in place: install its packages when that is still owed, else nothing. */
async function finishInstall(
  deps: PrepareDeps,
  active: NonNullable<ReturnType<typeof activeDeployment>>,
): Promise<RestoreOutcome> {
  const entry = artifactOf(active.record)?.entry;
  if (installOwed(deps.harnessDir, active.digest) === undefined || entry === undefined) {
    return { state: "as-is" };
  }
  const bundleDir = join(deps.harnessDir, bundleDirOf(entry));
  const done = await installFor(deps, active.digest, bundleDir, []);
  return done.state === "restored" && done.notes.length === 0 ? { state: "as-is" } : done;
}

/** Install a build's packages where that is needed, and note that they are there. */
async function installFor(
  deps: PrepareDeps,
  digest: string,
  bundleDir: string,
  notes: readonly string[],
): Promise<Extract<RestoreOutcome, { readonly state: "restored" | "refused" }>> {
  if (!needsInstall(deps.harnessDir, digest, bundleDir)) {
    // One that was begun stays noted: this build names no package, and the next one may.
    if (installOwed(deps.harnessDir, digest)?.begun === false) {
      await installSettled(deps.harnessDir, digest);
    }
    return { state: "restored", notes };
  }
  const ran = await installPackages(deps, bundleDir, digest);
  if (!ran.ok) return { state: "refused", refusal: { ...ran.refusal, stage: "restore" } };
  if (!ran.frozen) await keepLockfile(deps.harnessDir, digest);
  const how = ran.frozen
    ? "installed its packages"
    : "installed its packages; it was kept with no lockfile, so theirs may be newer than before";
  return { state: "restored", notes: [...notes, how] };
}

/** What `manager.autoCompile`'s compile decides, read without compiling. */
type ActiveRevisionDecision =
  | { readonly kind: "no-active" }
  | { readonly kind: "saved-not-active" }
  | { readonly kind: "spec-unread" }
  | { readonly kind: "active-build" }
  | { readonly kind: "link" }
  | { readonly kind: "rebuild"; readonly was: string };

function activeRevisionDecision(deps: PrepareDeps): ActiveRevisionDecision {
  const active = activeDeployment(deps.harnessDir);
  if (active === undefined) return { kind: "no-active" };
  const specPath = findSpecPath(deps.harnessDir);
  if (specPath !== undefined && active.specHash !== undefined) {
    const text = readSpecText(specPath);
    // A revision that can't be told is not the active one: only a match goes on to a rebuild.
    if (text === undefined) return { kind: "spec-unread" };
    if (specRevision(text) !== active.specHash) return { kind: "saved-not-active" };
  }
  const check = verifyActiveBuild(deps.harnessDir, deps.target);
  if (check.ok) return { kind: "active-build" };
  return check.reason === "link" ? { kind: "link" } : { kind: "rebuild", was: check.message };
}

/** What a start's compile step will do, decided without compiling. */
export type CompileForecast = {
  /** True when the step may run a compile: what it builds is decided only after it. */
  readonly compileMayRun: boolean;
  /** True when the start runs only the active deployment's build. */
  readonly activeOnly: boolean;
  /** The active build is not in place: whether the start puts its kept copy back, or why not. */
  readonly restore?: { readonly ok: true } | { readonly ok: false; readonly message: string };
};

/**
 * The decision {@link compileActiveRevision} (mode `auto`) or {@link compileIfStale} (mode
 * `explicit`) makes, read without compiling and without writing. Pure apart from reads.
 *
 * First consumer: a restart's decision before it stops the running daemon.
 */
export function forecastCompile(deps: PrepareDeps, mode: CompileMode): CompileForecast {
  if (mode === false) return { compileMayRun: false, activeOnly: false };
  const stale = (): boolean =>
    STALE_STATES.has(bundleStaleness(deps.harnessDir, deps.target).state);
  if (mode === "explicit") return { compileMayRun: stale(), activeOnly: false };
  const decision = activeRevisionDecision(deps);
  if (decision.kind === "no-active") return { compileMayRun: stale(), activeOnly: false };
  if (decision.kind === "active-build" || decision.kind === "link") {
    return { compileMayRun: false, activeOnly: true };
  }
  const active = activeDeployment(deps.harnessDir);
  if (active === undefined || verifyActiveBuild(deps.harnessDir).ok) {
    return { compileMayRun: decision.kind === "rebuild", activeOnly: true };
  }
  const kept = restorable(deps.harnessDir, active.digest);
  switch (kept.state) {
    case "not-kept":
      return { compileMayRun: decision.kind === "rebuild", activeOnly: true };
    case "refused":
      return {
        compileMayRun: false,
        activeOnly: true,
        restore: { ok: false, message: kept.message },
      };
    default:
      return { compileMayRun: false, activeOnly: true, restore: { ok: true } };
  }
}

/**
 * Install what a bundle's `package.json` names, beside it; the refusal when that fails. A
 * kept build that has a lockfile gets exactly what it says, or nothing. `digest` is the build
 * the install is for, `""` for one just compiled. It is noted before it starts, and only one
 * that succeeds takes the note away, so one that failed or was stopped is run again.
 *
 * First consumers: a compile a start ran, and a start that put a build back.
 */
export async function installPackages(
  deps: PrepareDeps,
  bundleDir: string,
  digest: string,
): Promise<
  | { readonly ok: true; readonly frozen: boolean }
  | { readonly ok: false; readonly refusal: PrepareRefusal }
> {
  const begun = await beginInstall(deps.harnessDir, digest);
  if ("why" in begun) {
    const message = `its packages can't be installed: ${begun.why}`;
    return { ok: false, refusal: { stage: "compile", message, output: [] } };
  }
  const frozen = begun.frozen ? ["--frozen-lockfile"] : [];
  const install = await runPrepareCommand({
    argv: [deps.bunBin ?? "bun", "install", ...frozen, "--cwd", bundleDir],
    cwd: deps.harnessDir,
    env: deps.env,
    ops: deps.ops,
    ...(deps.clock !== undefined ? { clock: deps.clock } : {}),
    timeoutMs: deps.settings?.hooks.timeoutMs ?? 120_000,
  });
  if (install.exitCode === 0) {
    await installSettled(deps.harnessDir, digest);
    return { ok: true, frozen: begun.frozen };
  }
  const named = relative(deps.harnessDir, bundleDir) || ".";
  return {
    ok: false,
    refusal: {
      stage: "compile",
      message: `bun install ${[...frozen, "--cwd", named].join(" ")} failed — the fresh bundle cannot resolve its @crewhaus/* imports`,
      ...(install.exitCode !== null ? { exitCode: install.exitCode } : {}),
      output: install.output,
    },
  };
}

/** Install what a compiled bundle names, when compile gave it a manifest: the refusal, or a note. */
async function installCompiled(
  deps: PrepareDeps,
  outDir: string,
): Promise<{ readonly refusal: PrepareRefusal } | { readonly notes: readonly string[] }> {
  const bundleDir = outDir === "." ? deps.harnessDir : join(deps.harnessDir, outDir);
  if (!existsSync(join(bundleDir, "package.json"))) return { notes: [] };
  const ran = await installPackages(deps, bundleDir, "");
  return ran.ok ? { notes: [`installed ${outDir}/ dependencies`] } : { refusal: ran.refusal };
}

/** Compile the bundle and install its dependencies. */
async function compileBundle(deps: PrepareDeps, was: string): Promise<PrepareOutcome> {
  if (deps.crewhausBin === undefined) {
    return {
      ok: false,
      refusal: {
        stage: "compile",
        message:
          "the bundle is stale and --compile was asked for, but no `crewhaus` CLI resolves (harness node_modules/.bin, then PATH)",
        output: [],
      },
    };
  }
  const specPath = findSpecPath(deps.harnessDir);
  if (specPath === undefined) {
    return {
      ok: false,
      refusal: { stage: "compile", message: "no crewhaus.yaml at the harness root", output: [] },
    };
  }
  const outDir = compileOutDir(deps.harnessDir, deps.target);
  const compile = await runPrepareCommand({
    argv: [deps.crewhausBin, "compile", specPath, "-o", outDir],
    cwd: deps.harnessDir,
    env: deps.env,
    ops: deps.ops,
    ...(deps.clock !== undefined ? { clock: deps.clock } : {}),
    timeoutMs: deps.settings?.hooks.timeoutMs ?? 120_000,
  });
  if (compile.exitCode !== 0) {
    return {
      ok: false,
      refusal: {
        stage: "compile",
        message: `crewhaus compile failed — the bundle is still the stale one (${was})`,
        ...(compile.exitCode !== null ? { exitCode: compile.exitCode } : {}),
        output: compile.output,
      },
    };
  }
  const notes = [`recompiled ${outDir}/ (was: ${was})`];

  // A local bundle carries bare `@crewhaus/*` imports and a synthesized
  // manifest that declares them; without the install the entry dies on its
  // first import. Skipped when the compile emitted no manifest (a bundle
  // that sits in an already-installed tree).
  const installed = await installCompiled(deps, outDir);
  if ("refusal" in installed) return { ok: false, refusal: installed.refusal };
  notes.push(...installed.notes);
  // The bundle moved under the plan's feet — whoever asked for this has to
  // rebuild the plan before spawning, or it launches the entry it resolved
  // BEFORE the compile.
  return { ok: true, replan: true, notes };
}

// ---------------------------------------------------------------------------
// The composed runner
// ---------------------------------------------------------------------------

export type PrepareRunnerOptions = PrepareDeps & {
  /** Recompile a stale bundle first. Defaults to `manager.autoCompile`; the
   *  CLI's `--compile` flag forces it on for one start. */
  readonly compile?: boolean;
};

/** Who asked for a compile: a person (`--compile`), `manager.autoCompile`, or nobody. */
export type CompileMode = "explicit" | "auto" | false;

export type PrepareRunner = {
  /** compile-if-stale, then the postCompile hook. Runs after the start slot
   *  is claimed and BEFORE preflight, so preflight sees the fresh bundle.
   *  `proceed`, when given, is asked after the compile and before the hook: false
   *  runs no hook and answers `halted`. */
  prepare(proceed?: () => boolean): Promise<PrepareOutcome>;
  /** The preSpawn hook. Runs after preflight and immediately before the
   *  spawn — the last chance to refuse. */
  preSpawn(): Promise<PrepareOutcome>;
  /** What `prepare()`'s compile step would decide, without compiling or writing. */
  forecast(): CompileForecast;
  /** Put the active build back when the bundle directory holds another: an automatic start's
   *  first step ({@link restoreActiveBuild}). */
  restore(): Promise<RestoreOutcome>;
  /** Whether either step would do anything, so a caller can skip the wiring
   *  (and a UI can say "no prep configured") without running it. */
  readonly configured: {
    readonly compile: boolean;
    readonly compileMode: CompileMode;
    readonly hooks: readonly ManagerHookName[];
  };
};

/**
 * Compose the two seams the supervisor calls. ONE construction, used by both
 * heads: the console's Restart button and `crewhaus daemon restart` run the
 * same steps in the same order, which is the whole point — a contract, not a
 * convention that only the terminal happens to follow.
 */
export function createPrepareRunner(options: PrepareRunnerOptions): PrepareRunner {
  const settings = options.settings ?? readManagerSettings(options.harnessDir);
  const deps: PrepareDeps = { ...options, settings };
  const compileMode: CompileMode =
    options.compile === true
      ? "explicit"
      : options.compile === false
        ? false
        : settings.autoCompile
          ? "auto"
          : false;
  const wantsCompile = compileMode !== false;
  const hooks = settings.hooks;

  return {
    configured: {
      compile: wantsCompile,
      compileMode,
      hooks: [
        ...(hooks.postCompile !== undefined ? (["postCompile"] as const) : []),
        ...(hooks.preSpawn !== undefined ? (["preSpawn"] as const) : []),
      ],
    },
    prepare: async (proceed) => {
      const notes: string[] = [];
      let replan = false;
      let activeOnly = false;
      if (compileMode !== false) {
        const compiled =
          compileMode === "auto" ? await compileActiveRevision(deps) : await compileIfStale(deps);
        if (!compiled.ok) return compiled;
        notes.push(...compiled.notes);
        replan = compiled.replan;
        activeOnly = compiled.activeOnly === true;
      }
      // The postCompile hook fires on every prepared start, not only the
      // ones that recompiled: its job is to make the bundle on disk correct,
      // and a bundle a console compile job replaced behind the operator's
      // back needs the patch just as much as one this start produced.
      if (proceed !== undefined && !proceed()) {
        return {
          ok: true,
          replan,
          notes,
          halted: true,
          ...(activeOnly ? { activeOnly: true } : {}),
        };
      }
      const hooked = await runManagerHook("postCompile", hooks.postCompile, deps, hooks.timeoutMs);
      if (!hooked.ok) return hooked;
      notes.push(...hooked.notes);
      return { ok: true, replan, notes, ...(activeOnly ? { activeOnly: true } : {}) };
    },
    preSpawn: () => runManagerHook("preSpawn", hooks.preSpawn, deps, hooks.timeoutMs),
    forecast: () => forecastCompile(deps, compileMode),
    restore: () => restoreActiveBuild(deps),
  };
}

/** Operator-facing lines for a refusal — the same shape `formatGateRefusal`
 *  produces, so a manager renders both the same way. */
export function formatPrepareRefusal(refusal: PrepareRefusal): string[] {
  const lines = [`${refusal.stage} refused the start:`, `  ✗ ${refusal.message}`];
  if (refusal.output.length > 0) {
    lines.push(`  last ${refusal.output.length} line(s) of its output:`);
    for (const line of refusal.output) lines.push(`    │ ${line}`);
  }
  return lines;
}
