/**
 * `crewhaus create build | rehearse | gates | activate <session>`: the last steps of a setup, on
 * the harness it made. Each is the command a person would type in that harness's folder, run as
 * the session's own step: the session is held while it works, and then says how it went, from
 * the harness's own records. The receipt is in the harness's history.
 *
 * `build` always builds beside what runs. `rehearse` takes the newest build. `activate` takes the
 * build it is given by name, or in a terminal the one it has just printed, and only while that is
 * still the newest.
 */
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type CommandReceipt,
  EXAMPLE_CASE_RE,
  EXIT_FOR_ERROR,
  type ErrorCode,
  isId,
} from "@crewhaus/control-contract";
import { ensureHarnessIdentity } from "@crewhaus/control-service";
import {
  type HarnessMade,
  type MadeStep,
  type StepEnd,
  currentBuild,
  holdMade,
  madeHarness,
  markActivated,
  runMadeStep,
} from "@crewhaus/creation-engine/session";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { homeCrewhausArgv } from "@crewhaus/harness-supervisor";
import { HOME_JOB_COMMAND_ENV } from "@crewhaus/harness-supervisor/job-kinds";
import {
  type Context,
  CreateCmdError,
  type CreateOutput,
  type Ended,
  nextLine,
  receipted,
  sessionArg,
} from "./create-cmd";
import {
  activateAs,
  activationAsk,
  deployGates,
  localOwner,
  serverHostLines,
} from "./deploy-activate-cmd";
import { fromHere } from "./from-here";

/** Runs one `crewhaus` command in a folder, and answers its exit and what it printed. */
export type RunSelf = (
  argv: readonly string[],
  opts: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    /** A folder of the setup's own, for what starting a program needs. */
    readonly work: string;
  },
) => Promise<{ readonly exitCode: number; readonly lines: readonly string[] }>;

/** This `crewhaus`, in the harness's folder. What it says while it works goes to the terminal. */
export const runSelf: RunSelf = async (argv, { cwd, env, work }) => {
  mkdirSync(work, { recursive: true, mode: 0o700 });
  const emptyConfig = join(work, "empty.toml");
  closeSync(openSync(emptyConfig, "a", 0o600));
  const self = homeCrewhausArgv({ execPath: process.execPath, main: Bun.main, emptyConfig });
  if (self === undefined) {
    throw new CreateCmdError("crewhaus cannot start itself here", "unavailable");
  }
  const child = Bun.spawn([...self, ...argv], {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  const said = await new Response(child.stdout).text();
  return { exitCode: await child.exited, lines: said.trimEnd().split("\n").filter(Boolean) };
};

/** The harness's id on Home's list, or the one its own folder says. */
function idOf(cx: Context, { id, dir }: HarnessMade): string {
  const listed = openHangarRegistry({ env: cx.env }).get(dir)?.id ?? id ?? undefined;
  if (listed !== undefined) return listed;
  const own = ensureHarnessIdentity(dir);
  if (!own.ok) throw new CreateCmdError(own.reason, "unavailable");
  return own.id;
}

/** Begins a step as a command and answers how it ended: the session is held for it, or was. */
type RunStep = (
  cmd: string,
  work: (harness: HarnessMade) => Promise<StepEnd | undefined>,
) => Promise<StepEnd>;

/** Run one step as a command in the harness's own ledger, and say what is next. */
function onHarness(
  cx: Context,
  step: MadeStep,
  body: Readonly<Record<string, unknown>>,
  work: (
    harness: HarnessMade,
    receipt: CommandReceipt,
    say: (lines: readonly string[]) => void,
  ) => Promise<StepEnd | undefined>,
  run?: RunStep,
): Promise<CreateOutput> {
  const crs = sessionArg(cx);
  const now = () => new Date(cx.now());
  const runStep: RunStep =
    run ?? ((cmd, made) => runMadeStep(cx.root, crs, step, { cmd, now }, made));
  const harness = madeHarness(cx.root, crs);
  const id = idOf(cx, harness);
  const command = {
    kind: `creation.${step}`,
    target: `home/harness/${id}`,
    ledger: { harness: harness.dir },
    body,
  };
  return receipted(cx, command, async (receipt): Promise<Ended> => {
    const said: string[] = [];
    const end = await runStep(receipt.id, (made) =>
      work(made, receipt, (lines) => said.push(...lines)),
    );
    const lines = [...said, nextLine(cx, crs)];
    if (end.state === "succeeded") return { lines, extra: { session: crs, harness: id } };
    const refused: ErrorCode = step === "activate" ? "conflict" : "precondition_failed";
    // What ran and did not end well is a failure; what a check refused changed nothing.
    return { refused, lines, ...(step === "activate" ? {} : { failed: true as const }) };
  });
}

const flag = (cx: Context, name: string): string | undefined => cx.args.values.get(name)?.[0];

/** What a harness's own command says to run next: the setup says its own instead. */
const OWN_NEXT = / \(next: .*\)$/;

/** Run the harness's own command for a step, told which receipt it carries out. */
async function self(
  cx: Context,
  harness: HarnessMade,
  receipt: CommandReceipt,
  argv: readonly string[],
): Promise<readonly string[]> {
  const env = Object.fromEntries(
    Object.entries({ ...cx.env, [HOME_JOB_COMMAND_ENV]: receipt.id }).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  const work = join(cx.root, sessionArg(cx), "work");
  const { lines } = await cx.runSelf(argv, { cwd: harness.dir, env, work });
  return lines.map((line) => line.replace(OWN_NEXT, ""));
}

export function buildVerb(cx: Context): Promise<CreateOutput> {
  const check = cx.args.booleans.has("check");
  return onHarness(cx, "build", { check }, async (harness, receipt, say) => {
    const argv = ["compile", "crewhaus.yaml", "--stage", ...(check ? ["--check"] : [])];
    say(await self(cx, harness, receipt, argv));
    if (!check) say(["  Not checked: --check also starts it once, which runs its code here."]);
    return undefined;
  });
}

/** The newest build, or how to make one. */
function newest(cx: Context, dir: string): string {
  const build = currentBuild(dir);
  if (build !== undefined) return String(build["id"]);
  throw new CreateCmdError(
    "nothing is built yet",
    "conflict",
    `crewhaus create build ${sessionArg(cx)}`,
  );
}

export function rehearseVerb(cx: Context): Promise<CreateOutput> {
  const { dir } = madeHarness(cx.root, sessionArg(cx));
  const [example, file] = [flag(cx, "case"), flag(cx, "input-file")];
  if (example !== undefined && file !== undefined) {
    throw new CreateCmdError("give --case or --input-file, not both");
  }
  if (example !== undefined && !EXAMPLE_CASE_RE.test(example)) {
    throw new CreateCmdError("--case is the id of one of the harness's examples");
  }
  const [code, jobs] = [flag(cx, "allow-code"), flag(cx, "jobs-per-week")];
  const argv = [
    "rehearse",
    "run",
    "--deployment",
    newest(cx, dir),
    ...(example !== undefined ? ["--case", example] : []),
    ...(file !== undefined ? ["--input-file", resolve(cx.cwd, file)] : []),
    ...(code !== undefined ? ["--allow-code", code] : []),
    ...(jobs !== undefined ? ["--jobs-per-week", jobs] : []),
  ];
  const asked = { ...(example !== undefined ? { case: example } : {}), code: code ?? "none" };
  return onHarness(cx, "rehearse", asked, async (harness, receipt, say) => {
    say(await self(cx, harness, receipt, argv));
    return undefined;
  });
}

/** What an activation still needs. Reads only. */
export async function gatesVerb(cx: Context): Promise<CreateOutput> {
  const { dir } = madeHarness(cx.root, sessionArg(cx));
  return deployGates([newest(cx, dir), "--harness", dir, ...(cx.json ? ["--json"] : [])], {
    env: cx.env,
    cwd: cx.cwd,
    now: cx.now,
  });
}

/** Another build is there than the one that was named: nothing is done, and its checks are said. */
async function buildChanged(
  cx: Context,
  crs: string,
  dir: string,
  build: { readonly shown: string; readonly now: string },
): Promise<CreateOutput> {
  const options = { env: cx.env, cwd: cx.cwd, now: cx.now };
  const message = `A newer build is there now, ${build.now}. You named ${build.shown}, so nothing was activated.`;
  const asked = await deployGates(
    [build.now, "--harness", dir, ...(cx.json ? ["--json"] : [])],
    options,
  );
  const exitCode = EXIT_FOR_ERROR.conflict;
  if (cx.json) {
    const { gates = [] } = JSON.parse(asked.lines.join("\n")) as { readonly gates?: unknown };
    const body = { ok: false, code: "conflict", reason: "build_changed", message };
    return { lines: [JSON.stringify({ ...body, deployment: build.now, gates })], exitCode };
  }
  return {
    lines: [`create activate: ${message}`, ...asked.lines, nextLine(cx, crs)],
    exitCode,
  };
}

export async function activateVerb(cx: Context): Promise<CreateOutput> {
  const crs = sessionArg(cx);
  const host = flag(cx, "host") ?? "here";
  const server = serverHostLines(host);
  if (server !== undefined) return server;
  const ask = activationAsk(host, cx.args.values.get("ack") ?? []);
  const named = flag(cx, "deployment");
  if (named !== undefined && !isId("dep", named)) {
    throw new CreateCmdError("--deployment is a build's id, dep_…");
  }
  const { dir } = madeHarness(cx.root, crs);
  const dep = named ?? newest(cx, dir);
  const again = `crewhaus create activate ${crs} --deployment ${dep}`;
  if (named === undefined) {
    // Nobody is there to read which build it is: the command has to name it.
    if (cx.json || cx.tell === undefined) {
      throw new CreateCmdError("say which build to activate", "invalid", again);
    }
    cx.tell(`activating ${dep}`);
  }
  const options = { env: cx.env, cwd: cx.cwd, now: cx.now };
  if ((ask.acknowledge ?? []).length > 0 && !localOwner(dir, options)) {
    throw new CreateCmdError("only the harness's owner can confirm this", "forbidden");
  }
  const now = () => new Date(cx.now());
  return holdMade(cx.root, crs, "activate", { now }, async (begin) => {
    // Held, and with nothing written yet: the build that was named has to be the newest still.
    const current = newest(cx, dir);
    if (current !== dep) return buildChanged(cx, crs, dir, { shown: dep, now: current });
    const isActive = currentBuild(dir)?.["state"] === "active";
    return onHarness(
      cx,
      "activate",
      { dep, ...ask },
      async (harness, receipt, say) => {
        // One that was activated somewhere else is what this setup came to.
        if (!isActive) {
          const here = fromHere(harness.dir, harness.dir, cx.cwd);
          const done = await activateAs(harness.dir, dep, receipt, ask, here, options, { again });
          say(done.value.lines);
          if (done.settle.state !== "succeeded") return { state: "pending" };
        }
        markActivated(cx.root, crs, { cmd: receipt.id, now });
        return { state: "succeeded" };
      },
      begin,
    );
  });
}
