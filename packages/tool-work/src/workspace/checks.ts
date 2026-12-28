/**
 * Running a repository's declared checks. A check runs the project's own code over changes a
 * model wrote, so it runs inside the configured sandbox (`CREWHAUS_SANDBOX`, docker when
 * unset) with the worktree mounted and nothing else: no network, none of the harness's
 * environment, the files it writes owned by the user who runs the harness. Without a sandbox
 * backend it runs on this computer only when the owner confirmed the agreement line "Runs
 * your project's checks on this computer" ({@link localCheckRunner}: in the worktree, with
 * none of the harness's secrets); otherwise nothing runs and the answer is `not-run`, which
 * never passes a gate.
 *
 * A check is an argv, handed to the container (or to the process) as separate arguments.
 * No shell reads it.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";
import { createSandbox, resolveSandboxBackend, sandboxAvailableFromEnv } from "@crewhaus/sandbox";
import { agentChildEnv } from "@crewhaus/tool-safety/env";
import type { RepositoryBinding } from "./bindings";

/** Why checks cannot run here, with what to do about it. */
export const NO_SANDBOX_REMEDY =
  "The checks run your project's code, so they need a sandbox and none is available. Start Docker or Podman and set CREWHAUS_SANDBOX=docker (or podman), or have the owner confirm the agreement line \"Runs your project's checks on this computer\".";

/** Where a worktree is mounted in the container. */
const MOUNT = "/workspace";
/** Docker's status for a container it could not create. */
const CREATE_FAILED = 125;
/** Bytes of each stream kept per check. */
const OUTPUT_MAX_BYTES = 128 * 1024;

/** The images the sandbox allows out of the box, by the program a check starts with. */
const IMAGES: Readonly<Record<string, string>> = {
  node: "node:22-alpine",
  npm: "node:22-alpine",
  npx: "node:22-alpine",
  corepack: "node:22-alpine",
  yarn: "node:22-alpine",
  python: "python:3.13-slim",
  python3: "python:3.13-slim",
  pip: "python:3.13-slim",
};
const DEFAULT_IMAGE = "alpine:3.19";

/** The image one check runs in: the binding's own, else one that has the check's program. */
export function checkImageFor(binding: RepositoryBinding, argv: readonly string[]): string {
  return binding.checkImage ?? IMAGES[argv[0] ?? ""] ?? DEFAULT_IMAGE;
}

export type CheckInput = {
  readonly argv: readonly string[];
  readonly image: string;
  /** The worktree, absolute, its links followed. */
  readonly worktree: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
};

export type CheckAnswer =
  | {
      readonly ran: true;
      readonly exit: number;
      readonly timedOut: boolean;
      readonly output: string;
    }
  /** The sandbox could not start it: nothing ran. */
  | { readonly ran: false; readonly reason: string };

/** What runs a check. Tests pass their own; the default is the configured sandbox. */
export type CheckRunner = (input: CheckInput) => Promise<CheckAnswer>;

/**
 * The configured sandbox as a check runner, or `undefined` when there is none: `noop`, and a
 * value that names no backend, are both no sandbox.
 */
export function sandboxCheckRunner(
  env: Readonly<Record<string, string | undefined>> = process.env,
): CheckRunner | undefined {
  if (!sandboxAvailableFromEnv(env)) return undefined;
  const backend = resolveSandboxBackend(env);
  if (!backend.ok || backend.backend === "noop") return undefined;
  const { backend: name } = backend;
  return async (input) => {
    const worktree = realpathSync(input.worktree);
    const sandbox = createSandbox({
      backend: name,
      allowedImages: [input.image],
      mountWhitelist: [worktree],
      memory: "2g",
      cpus: "2.0",
      maxOutputBytes: OUTPUT_MAX_BYTES,
    });
    try {
      const user =
        typeof process.getuid === "function" && typeof process.getgid === "function"
          ? `${process.getuid()}:${process.getgid()}`
          : undefined;
      const result = await sandbox.exec({
        image: input.image,
        argv: [...input.argv],
        env: { HOME: "/tmp", CI: "1" },
        mounts: [{ src: worktree, dst: MOUNT, readonly: false }],
        workdir: MOUNT,
        ...(user !== undefined ? { user } : {}),
        timeoutMs: input.timeoutMs,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      if (result.aborted === true) return { ran: false, reason: "it was stopped" };
      const output = [result.stdout, result.stderr].filter((t) => t !== "").join("\n");
      if (result.timedOut) return { ran: true, exit: 124, timedOut: true, output };
      if (result.exitCode === CREATE_FAILED && result.stdoutBytes === 0) {
        return { ran: false, reason: firstLine(result.stderr) };
      }
      if (result.exitCode < 0) return { ran: false, reason: "the container did not start" };
      return { ran: true, exit: result.exitCode, timedOut: false, output };
    } catch (err) {
      return { ran: false, reason: firstLine((err as Error).message) };
    } finally {
      await sandbox.close();
    }
  };
}

/** The variables a check run on this computer keeps: enough to find its programs, no secret. */
const LOCAL_ENV_KEYS = ["PATH", "LANG", "LC_ALL", "TZ", "TMPDIR"] as const;
/** How long a check stopped at its timeout gets after SIGTERM before SIGKILL. */
const LOCAL_KILL_GRACE_MS = 2000;

/**
 * Stop every process of a check: on POSIX its whole process group (the check is its group's
 * leader), on Windows its process tree. Quiet when nothing is left.
 */
function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      }).on("error", () => {});
    } catch {
      // Nothing to stop.
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is gone.
  }
}

/**
 * This computer as a check runner, for a harness whose owner confirmed that the checks may
 * run here: the argv is spawned with no shell in the worktree, in a process group of its
 * own, with a minimal environment (`PATH`, the locale and the temporary directory, `CI=1`,
 * and a fresh `HOME` removed afterwards) and none of the harness's variables, under the
 * same timeout and output cap as the sandbox. At the timeout, or on abort, the whole group
 * gets SIGTERM and, `graceMs` later, SIGKILL, and the answer returns then whatever still
 * holds its output open. When the check exits, whatever it left running in its group is
 * killed, as the sandbox's container is torn down. A check an agent's tool asked for
 * (`agentTool`) also carries the tool's name in `CREWHAUS_AGENT_TOOL` and an empty
 * `CREWHAUS_SERVER`: a marker, not a boundary. Whoever makes a runner says which it is,
 * `undefined` for a check no agent's tool asked for.
 */
export function localCheckRunner(
  env: Readonly<Record<string, string | undefined>>,
  options: { readonly agentTool: string | undefined; readonly graceMs?: number },
): CheckRunner {
  const graceMs = options.graceMs ?? LOCAL_KILL_GRACE_MS;
  return async (input) => {
    const worktree = realpathSync(input.worktree);
    const home = mkdtempSync(join(env["TMPDIR"] ?? tmpdir(), "crewhaus-check-home-"));
    const kept: Record<string, string> = { CI: "1" };
    for (const key of LOCAL_ENV_KEYS) {
      const value = env[key];
      if (value !== undefined) kept[key] = value;
    }
    kept["HOME"] = home;
    const childEnv =
      options.agentTool === undefined ? kept : agentChildEnv(kept, options.agentTool);
    try {
      return await runHere(input, worktree, childEnv, graceMs);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  };
}

function runHere(
  input: CheckInput,
  worktree: string,
  env: Readonly<Record<string, string>>,
  graceMs: number,
): Promise<CheckAnswer> {
  const [program, ...args] = input.argv;
  if (program === undefined) return Promise.resolve({ ran: false, reason: "the check is empty" });
  if (input.signal?.aborted === true) {
    return Promise.resolve({ ran: false, reason: "it was stopped" });
  }
  return new Promise<CheckAnswer>((answer) => {
    let child: ChildProcess;
    try {
      child = spawn(program, args, {
        cwd: worktree,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
        // Its own process group, so the whole check can be stopped at once.
        detached: process.platform !== "win32",
      });
    } catch (err) {
      answer({ ran: false, reason: firstLine((err as Error).message) });
      return;
    }
    const pid = child.pid;
    const chunks: { out: Buffer[]; err: Buffer[] } = { out: [], err: [] };
    const bytes = { out: 0, err: 0 };
    const keep = (which: "out" | "err") => (data: Buffer) => {
      if (bytes[which] >= OUTPUT_MAX_BYTES) return;
      const take = data.subarray(0, OUTPUT_MAX_BYTES - bytes[which]);
      chunks[which].push(take);
      bytes[which] += take.byteLength;
    };
    child.stdout?.on("data", keep("out"));
    child.stderr?.on("data", keep("err"));
    let timedOut = false;
    let stopped = false;
    let exit: number | undefined;
    let done = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const output = (): string =>
      [Buffer.concat(chunks.out).toString("utf8"), Buffer.concat(chunks.err).toString("utf8")]
        .filter((t) => t !== "")
        .join("\n");
    const finish = (value: CheckAnswer): void => {
      if (done) return;
      done = true;
      for (const t of timers) clearTimeout(t);
      input.signal?.removeEventListener("abort", onAbort);
      killGroup(pid, "SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
      answer(value);
    };
    let spawnError: string | undefined;
    const settle = (): void => {
      if (pid === undefined)
        finish({ ran: false, reason: spawnError ?? "it could not be started" });
      else if (stopped) finish({ ran: false, reason: "it was stopped" });
      else if (timedOut) finish({ ran: true, exit: 124, timedOut: true, output: output() });
      else finish({ ran: true, exit: exit ?? 1, timedOut: false, output: output() });
    };
    // Stopped: SIGTERM to the group, SIGKILL after the grace, and the answer then.
    const stop = (): void => {
      killGroup(pid, "SIGTERM");
      timers.push(setTimeout(settle, graceMs));
    };
    const onAbort = (): void => {
      if (done || stopped) return;
      stopped = true;
      stop();
    };
    child.on("error", (err) => {
      spawnError = firstLine(err.message);
      if (pid === undefined) settle();
    });
    child.on("exit", (code, signal) => {
      exit = code ?? (signal !== null ? 128 + (osConstants.signals[signal] ?? 0) : 1);
      // What the check left running in its group goes with it.
      killGroup(pid, "SIGKILL");
      timers.push(setTimeout(settle, graceMs));
    });
    child.on("close", settle);
    if (pid === undefined) return;
    timers.push(
      setTimeout(() => {
        if (done || stopped) return;
        timedOut = true;
        stop();
      }, input.timeoutMs),
    );
    input.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Where a harness's checks run: in the configured sandbox when there is one; else on this
 * computer, only when the owner confirmed it (`localChecks`); else nowhere, and the checks
 * are refused with {@link NO_SANDBOX_REMEDY}.
 */
export function checkPlaceFor(
  env: Readonly<Record<string, string | undefined>>,
  localChecks: boolean,
): "sandbox" | "this-computer" | undefined {
  if (sandboxCheckRunner(env) !== undefined) return "sandbox";
  return localChecks ? "this-computer" : undefined;
}

/**
 * The runner for {@link checkPlaceFor}'s answer, or `undefined` for nowhere. `agentTool` is
 * the agent's tool that asked, named to a check that runs on this computer; `undefined` when
 * none did.
 */
export function checkRunnerFor(
  env: Readonly<Record<string, string | undefined>>,
  localChecks: boolean,
  agentTool: string | undefined,
): CheckRunner | undefined {
  const place = checkPlaceFor(env, localChecks);
  if (place === "sandbox") return sandboxCheckRunner(env);
  if (place !== "this-computer") return undefined;
  return localCheckRunner(env, { agentTool });
}

function firstLine(text: string): string {
  const line = text.split("\n", 1)[0]?.trim() ?? "";
  return line === "" ? "the sandbox could not start it" : line.slice(0, 200);
}

/** A check's name as a person reads it and a criterion spells it. */
export function checkName(argv: readonly string[]): string {
  return argv.join(" ");
}

export type CheckResult = {
  readonly k: number;
  readonly name: string;
  readonly exit: number;
  readonly timedOut: boolean;
  readonly output: string;
};

export type ChecksAnswer =
  | { readonly ran: true; readonly results: readonly CheckResult[]; readonly passed: boolean }
  /** At least one check could not be started: nothing is concluded from the others. */
  | { readonly ran: false; readonly reason: string };

/**
 * Run every declared check of a binding in a worktree, in order. A check that fails does not
 * stop the ones after it, so the agent sees them all. A worktree is whichever checkout the
 * caller names: an item's own, or a merge result.
 */
export async function runDeclaredChecks(input: {
  readonly binding: RepositoryBinding;
  readonly worktree: string;
  readonly runner: CheckRunner | undefined;
  readonly signal?: AbortSignal;
}): Promise<ChecksAnswer> {
  const { runner } = input;
  if (runner === undefined) return { ran: false, reason: NO_SANDBOX_REMEDY };
  const results: CheckResult[] = [];
  for (const [k, argv] of input.binding.checks.entries()) {
    const answer = await runner({
      argv,
      image: checkImageFor(input.binding, argv),
      worktree: input.worktree,
      timeoutMs: input.binding.checkTimeoutMs,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    if (!answer.ran) {
      return {
        ran: false,
        reason: `The check "${checkName(argv)}" could not be started in the sandbox (${answer.reason}).`,
      };
    }
    results.push({
      k,
      name: checkName(argv),
      exit: answer.exit,
      timedOut: answer.timedOut,
      output: answer.output,
    });
  }
  return { ran: true, results, passed: results.every((r) => r.exit === 0) };
}
