/**
 * `crewhaus runs`: a harness's runs read from its ledger, `runs cancel` of a run parked
 * on a decision with no daemon and no Home running (what it waits on is withdrawn, and
 * nothing resumes it after), `runs create` through a stub job starter, and the input
 * record `crewhaus run --input-file` reads.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ensureAccessSetUp } from "@crewhaus/access-control";
import { EXIT_FOR_ERROR, mintId, mintRunId } from "@crewhaus/control-contract";
import {
  acquireMutatingLease,
  append,
  controlPaths,
  readPage,
  runsLedger,
} from "@crewhaus/control-records";
import { READ_CAPS, recordRunSensitivity, runRefOf } from "@crewhaus/control-service";
import { type ApiRunInput, createProcessOps } from "@crewhaus/harness-supervisor";
import { RESERVED_ENV_NAMES } from "@crewhaus/harness-supervisor/job-kinds";
import {
  createPendingApprovalStore,
  foldReadOnly,
  generateApprovalId,
  hashApprovalInput,
} from "@crewhaus/session-store";
import { PLANTED, noneRaw, rawMarks } from "./__fixtures__/display-controls";
import { atDispatch } from "./__test__/at-dispatch";
import { RUNS_SCHEMA } from "./arg-schemas";
import { directControl, harnessIdOf } from "./daemon-cmd";
import { readRunInputRecord, resolveRunsResumeTarget } from "./runs";
import { CLI_FAMILY, cliRunHome, runRunsCommand } from "./runs-cmd";

const EXIT_INVALID = EXIT_FOR_ERROR.invalid;

let base: string;
let dir: string;
let env: Record<string, string>;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-runs-cmd-")));
  dir = join(base, "alpha");
  mkdirSync(dir);
  writeFileSync(join(dir, "crewhaus.yaml"), "name: alpha\ntarget: workflow\n");
  env = {
    CREWHAUS_HANGAR_ROOT: join(base, "hangar"),
    CREWHAUS_REGISTRY_ROOT: join(base, "registry"),
    CREWHAUS_NO_REGISTRY: "1",
  };
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function plant(row: Record<string, unknown>): void {
  const written = append(runsLedger(dir), {
    at: new Date().toISOString(),
    trigger: { kind: "api" },
    ...row,
  });
  if (!written.ok) throw new Error(written.reason);
}

/** Every row of the harness's run ledger, oldest first. */
function ledgerRows(): Record<string, unknown>[] {
  const runs = join(dir, ".crewhaus", "run", "control", "runs");
  const rows: Record<string, unknown>[] = [];
  for (const file of readdirSync(runs)
    .filter((f) => f.endsWith(".jsonl"))
    .sort()) {
    for (const line of readFileSync(join(runs, file), "utf8").split("\n")) {
      if (line !== "") rows.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  return rows;
}

const statesOf = (runId: string) =>
  ledgerRows()
    .filter((row) => row["id"] === runId)
    .map((row) => row["state"]);

const sessionRoot = () => join(dir, ".crewhaus", "sessions");

const PARKED_SESSION = "sess_00000000000000aa";

/**
 * An API run parked as the runtime leaves one: the root's rows, its top-level loop's
 * own run (`parent` the root) that parked, and the request bound to that loop run.
 */
async function parked(): Promise<{ runId: string; child: string; approval: string }> {
  const runId = mintRunId();
  const child = mintRunId();
  const execution = "run_00000000000000aa";
  plant({ id: runId, state: "queued", by: "sys:reconcile", cmd: mintId("cmd") });
  plant({ id: runId, state: "preparing", execution });
  plant({ id: runId, state: "running", execution });
  plant({
    id: child,
    state: "running",
    parent: runId,
    session: PARKED_SESSION,
    resumeScope: `run:${runId}`,
    execution,
  });
  plant({ id: child, state: "waiting-for-approval" });
  plant({ id: runId, state: "waiting-for-approval" });
  const inputs = join(dir, controlPaths(dir).inputsDir);
  mkdirSync(inputs, { recursive: true });
  writeFileSync(join(inputs, `${runId}.txt`), "Summarise.", { mode: 0o600 });
  const approval = generateApprovalId();
  await createPendingApprovalStore({ rootDir: sessionRoot() }).persist({
    id: approval,
    toolName: "Bash",
    inputHash: hashApprovalInput("Bash", { command: "ls" }),
    input: { command: "ls" },
    runId: child,
    sessionId: PARKED_SESSION,
    surface: "single-turn",
    createdAt: new Date().toISOString(),
    binding: { runId: child, resumeScope: `run:${runId}` },
  } as Parameters<ReturnType<typeof createPendingApprovalStore>["persist"]>[0]);
  return { runId, child, approval };
}

describe("crewhaus runs cancel, of a parked run with no daemon", () => {
  test("withdraws what it waits on, ends it cancelled, removes its input, and a later grant re-drives nothing", async () => {
    const { runId, child, approval } = await parked();
    const control = directControl({ env, cwd: dir });
    const starts: ApiRunInput[] = [];
    const out = await runRunsCommand(["cancel", runId, "--harness", dir], {
      env,
      cwd: dir,
      control: () => control,
      home: () => ({
        startRunJob: async (_d, apiRun) => {
          starts.push(apiRun);
          return { ok: true, runId: "run_0000000000000001", pid: 1 };
        },
      }),
    });
    expect(out.exitCode).toBe(0);
    expect(out.lines[0]).toBe(`run ${runId} cancelled`);
    const record = foldReadOnly(sessionRoot()).records.find((r) => r.id === approval);
    expect(record?.supersededBy).toBe(runId);
    expect(record?.supersededReason).toBe("run-cancelled");
    expect(statesOf(runId).at(-1)).toBe("cancelled");
    expect(existsSync(join(dir, controlPaths(dir).inputsDir, `${runId}.txt`))).toBe(false);
    // The grant decided afterwards finds nothing to decide.
    expect(
      await createPendingApprovalStore({ rootDir: sessionRoot() }).resolve(
        approval,
        "grant",
        "sam",
      ),
    ).toBeNull();
    // `runs resume <run>` refuses it before any spec is read or model is called.
    expect(() => resolveRunsResumeTarget(runId, dir)).toThrow(
      `run ${runId} was cancelled; nothing was resumed`,
    );
    // Nor the loop run that parked, nor its session.
    expect(statesOf(child).at(-1)).toBe("cancelled");
    expect(() => resolveRunsResumeTarget(child, dir)).toThrow(
      `run ${child} was cancelled; nothing was resumed`,
    );
    expect(() => resolveRunsResumeTarget(PARKED_SESSION, dir)).toThrow(
      `session ${PARKED_SESSION}'s run ${child} was cancelled; nothing was resumed`,
    );
    expect(starts).toHaveLength(0);
    // A second cancel is refused: the run ended.
    const again = await runRunsCommand(["cancel", runId, "--harness", dir], {
      env,
      cwd: dir,
      control: () => control,
    });
    expect(again.exitCode).toBe(53);
  });
});

describe("crewhaus runs cancel, when a request can't be withdrawn", () => {
  test("says which one is still open, and a second cancel withdraws it", async () => {
    const { runId, approval } = await parked();
    const control = directControl({ env, cwd: dir });
    const cancel = () =>
      runRunsCommand(["cancel", runId, "--harness", dir], {
        env,
        cwd: dir,
        control: () => control,
      });
    const blocked = join(sessionRoot(), "approvals.d", "claims", "supersede", `${approval}.json`);
    mkdirSync(blocked, { recursive: true });
    const first = await cancel();
    expect(first.exitCode).toBe(0);
    expect(first.lines[0]).toBe(`run ${runId} cancelled`);
    expect(first.lines[1]).toStartWith(`  note: ${approval} could not be withdrawn`);
    rmSync(blocked, { recursive: true });
    const second = await cancel();
    expect(second.lines).toHaveLength(2);
    const record = foldReadOnly(sessionRoot()).records.find((r) => r.id === approval);
    expect(record?.supersededBy).toBe(runId);
    expect((await cancel()).exitCode).toBe(53);
  });
});

describe("crewhaus runs cancel, of a running job with no Home here", () => {
  test("is refused unavailable, and names the twin that cancels it through Home", async () => {
    const runId = mintRunId();
    plant({ id: runId, state: "queued", by: "sys:reconcile", cmd: mintId("cmd") });
    plant({ id: runId, state: "preparing", execution: "run_00000000000000ab" });
    plant({ id: runId, state: "running", execution: "run_00000000000000ab" });
    const control = directControl({ env, cwd: dir });
    const out = await runRunsCommand(["cancel", runId, "--harness", dir], {
      env,
      cwd: dir,
      control: () => control,
      home: () => ({}),
    });
    expect(out.exitCode).toBe(EXIT_FOR_ERROR.unavailable);
    const harness = /--harness (hrn_[0-9a-f]{16}) --server <home>$/.exec(out.lines.at(-1) ?? "");
    expect(out.lines.at(-1)).toBe(
      `  try: crewhaus runs cancel ${runId} --harness ${harness?.[1]} --server <home>`,
    );
    expect(harness).not.toBeNull();
    expect(statesOf(runId).at(-1)).toBe("running");
  });
});

describe("crewhaus runs list, show and create", () => {
  test("list and show read the ledger, content-free; create starts one job through the head", async () => {
    const starts: ApiRunInput[] = [];
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", "agent.ts"), "// bundle\n");
    writeFileSync(
      join(dir, "dist", "package.json"),
      JSON.stringify({
        name: "crewhaus-compiled-bundle",
        crewhaus: { specHash: "x", compiledWith: "0.9.0" },
      }),
    );
    const file = join(base, "input.txt");
    writeFileSync(file, "Summarise the quarterly report.");
    const control = directControl({ env, cwd: dir });
    const created = await runRunsCommand(["create", dir, "--input-file", file, "--json"], {
      env,
      cwd: dir,
      control: () => control,
      home: () => ({
        startRunJob: async (_d, apiRun) => {
          starts.push(apiRun);
          return { ok: true, runId: "run_0000000000000001", pid: 1 };
        },
      }),
    });
    expect(created.exitCode).toBe(0);
    const body = JSON.parse(created.lines.join("\n")) as {
      run: { id: string };
      receipt: { state: string };
    };
    expect(body.receipt.state).toBe("succeeded");
    expect(starts).toEqual([
      {
        runId: body.run.id,
        stdinFile: join(dir, controlPaths(dir).inputsDir, `${body.run.id}.txt`),
      },
    ]);
    const listed = await runRunsCommand(["list", "--harness", dir], { env, cwd: dir });
    expect(listed.lines[0]?.startsWith(body.run.id)).toBe(true);
    const shown = await runRunsCommand(["show", body.run.id, "--harness", dir, "--json"], {
      env,
      cwd: dir,
    });
    const view = JSON.parse(shown.lines.join("\n")) as Record<string, unknown>;
    expect(view).toMatchObject({ id: body.run.id, state: "queued", trigger: "api" });
    expect(shown.lines.join("\n")).not.toContain("quarterly");
  });

  test("create --from starts a run again with the recorded input and names the run it repeats", async () => {
    const starts: ApiRunInput[] = [];
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", "agent.ts"), "// bundle\n");
    writeFileSync(
      join(dir, "dist", "package.json"),
      JSON.stringify({
        name: "crewhaus-compiled-bundle",
        crewhaus: { specHash: "x", compiledWith: "0.9.0" },
      }),
    );
    const source = mintRunId();
    plant({ id: source, state: "queued", cmd: mintId("cmd") });
    const inputs = join(dir, controlPaths(dir).inputsDir);
    mkdirSync(inputs, { recursive: true });
    writeFileSync(join(inputs, `${source}.txt`), "Summarise the quarterly report.", {
      mode: 0o600,
    });
    const control = directControl({ env, cwd: dir });
    const deps = {
      env,
      cwd: dir,
      control: () => control,
      home: () => ({
        startRunJob: async (_d: string, apiRun: ApiRunInput) => {
          starts.push(apiRun);
          return { ok: true as const, runId: "run_0000000000000001", pid: 1 };
        },
      }),
    };
    const created = await runRunsCommand(["create", dir, "--from", source, "--json"], deps);
    expect(created.exitCode).toBe(0);
    const body = JSON.parse(created.lines.join("\n")) as { run: { id: string } };
    const queued = ledgerRows().find((row) => row["id"] === body.run.id);
    expect(queued).toMatchObject({ state: "queued", attemptOf: source });
    expect(readFileSync(join(inputs, `${body.run.id}.txt`), "utf8")).toBe(
      "Summarise the quarterly report.",
    );
    expect(starts).toHaveLength(1);
    // Both sources of input are refused together, naming both.
    const file = join(base, "input.txt");
    writeFileSync(file, "x");
    const both = await runRunsCommand(
      ["create", dir, "--from", source, "--input-file", file],
      deps,
    );
    expect(both.exitCode).toBe(EXIT_INVALID);
    expect(both.lines.join("\n")).toContain("--input-file or --from");
    const unknown = await runRunsCommand(["create", dir, "--from", mintRunId()], deps);
    expect(unknown.exitCode).toBe(56);
  });

  test("retry starts an interrupted run again once; a finished run exits 53, an unknown one 56", async () => {
    const starts: ApiRunInput[] = [];
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", "agent.ts"), "// bundle\n");
    writeFileSync(
      join(dir, "dist", "package.json"),
      JSON.stringify({
        name: "crewhaus-compiled-bundle",
        crewhaus: { specHash: "x", compiledWith: "0.9.0" },
      }),
    );
    const inputs = join(dir, controlPaths(dir).inputsDir);
    mkdirSync(inputs, { recursive: true });
    const ended = (state: string): string => {
      const id = mintRunId();
      plant({ id, state: "queued", cmd: mintId("cmd") });
      plant({ id, state });
      writeFileSync(join(inputs, `${id}.txt`), "Summarise the quarterly report.", { mode: 0o600 });
      return id;
    };
    const control = directControl({ env, cwd: dir });
    const deps = {
      env,
      cwd: dir,
      control: () => control,
      home: () => ({
        startRunJob: async (_d: string, apiRun: ApiRunInput) => {
          starts.push(apiRun);
          return { ok: true as const, runId: "run_0000000000000001", pid: 1 };
        },
      }),
    };
    const lost = ended("interrupted");
    const retried = await runRunsCommand(["retry", lost, "--harness", dir, "--json"], deps);
    expect(retried.exitCode).toBe(0);
    const body = JSON.parse(retried.lines.join("\n")) as { run: { id: string } };
    expect(ledgerRows().find((row) => row["id"] === body.run.id)).toMatchObject({
      state: "queued",
      attemptOf: lost,
    });
    expect(starts).toHaveLength(1);
    const again = await runRunsCommand(["retry", lost, "--harness", dir], deps);
    expect(again.exitCode).toBe(53);
    expect(again.lines[0]).toBe(`runs retry: ${lost} was already retried as ${body.run.id}`);
    const done = ended("succeeded");
    const finished = await runRunsCommand(["retry", done, "--harness", dir], deps);
    expect(finished.exitCode).toBe(53);
    expect(finished.lines.join("\n")).toContain("crewhaus runs create");
    const unknown = await runRunsCommand(["retry", mintRunId(), "--harness", dir], deps);
    expect(unknown.exitCode).toBe(56);
    expect(starts).toHaveLength(1);
  });

  test("create --from and retry carry the source's people mark to the new run, and nothing for an unmarked one", async () => {
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", "agent.ts"), "// bundle\n");
    writeFileSync(
      join(dir, "dist", "package.json"),
      JSON.stringify({
        name: "crewhaus-compiled-bundle",
        crewhaus: { specHash: "x", compiledWith: "0.9.0" },
      }),
    );
    const inputs = join(dir, controlPaths(dir).inputsDir);
    mkdirSync(inputs, { recursive: true });
    const failed = (): string => {
      const id = mintRunId();
      plant({ id, state: "queued", cmd: mintId("cmd") });
      plant({ id, state: "failed" });
      writeFileSync(join(inputs, `${id}.txt`), "Summarise.", { mode: 0o600 });
      return id;
    };
    const control = directControl({ env, cwd: dir });
    const deps = {
      env,
      cwd: dir,
      control: () => control,
      home: () => ({
        startRunJob: async () => ({ ok: true as const, runId: "run_0000000000000001", pid: 1 }),
      }),
    };
    /** The people mark on the queued row of what each verb starts from `source`. */
    const carried = async (source: string) => {
      const out: unknown[] = [];
      for (const argv of [
        ["create", dir, "--from", source, "--json"],
        ["retry", source, "--harness", dir, "--json"],
      ]) {
        const done = await runRunsCommand(argv, deps);
        expect([argv[0], done.exitCode]).toEqual([argv[0] as string, 0]);
        const { run } = JSON.parse(done.lines.join("\n")) as { run: { id: string } };
        const page = readPage(runsLedger(dir), { limit: Number.MAX_SAFE_INTEGER });
        const queued = page.items.map((item) => item.record).findLast((r) => r["id"] === run.id);
        expect(queued?.["attemptOf"]).toBe(source);
        out.push(queued?.["peopleProjection"]);
      }
      return out;
    };
    const person = `home/person/${mintId("psn")}`;
    const marked = failed();
    expect(await recordRunSensitivity(dir, marked, { peopleProjection: [person] })).toEqual({
      ok: true,
    });
    expect(await carried(marked)).toEqual([[person], [person]]);
    // The harness holds a marked run, and more lines than one read of a model folds.
    const plain = failed();
    const lines = Array.from({ length: READ_CAPS.maxLines + 1 }, () =>
      JSON.stringify({ id: mintRunId(), state: "succeeded", at: new Date().toISOString() }),
    ).join("\n");
    const ledger = join(dir, controlPaths(dir).runsDir, "000001.jsonl");
    appendFileSync(ledger, `${lines}\n`);
    plant({ id: plain, state: "failed" });
    expect(await carried(plain)).toEqual([undefined, undefined]);
    // A line that cannot be read may have been about any run minted before the next row.
    const unvouched = failed();
    mkdirSync(join(dir, dirname(controlPaths(dir).peopleTouchedFile)), { recursive: true });
    writeFileSync(ledger, `${readFileSync(ledger, "utf8")}{"id":"run_\n`);
    const own = runRefOf(harnessIdOf(dir, { env, cwd: dir }) as string, unvouched);
    expect(await carried(unvouched)).toEqual([[own], [own]]);
  }, 30_000); // ten thousand ledger lines read by six starts

  test("create --queue-for needs --admission queue and at most 7d; --on-interrupt is ask or retry-once", async () => {
    const file = join(base, "input.txt");
    writeFileSync(file, "x");
    const deps = { env, cwd: dir, home: () => ({}) };
    for (const argv of [
      ["create", dir, "--input-file", file, "--queue-for", "2h"],
      ["create", dir, "--input-file", file, "--admission", "queue", "--queue-for", "8d"],
      ["create", dir, "--input-file", file, "--on-interrupt", "always"],
    ]) {
      const out = await runRunsCommand(argv, deps);
      expect([argv.join(" "), out.exitCode]).toEqual([argv.join(" "), EXIT_INVALID]);
    }
  });

  test("create refuses under an agent's tool before it reads a flag, and starts nothing", async () => {
    const starts: ApiRunInput[] = [];
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", "agent.ts"), "// bundle\n");
    writeFileSync(
      join(dir, "dist", "package.json"),
      JSON.stringify({
        name: "crewhaus-compiled-bundle",
        crewhaus: { specHash: "x", compiledWith: "0.9.0" },
      }),
    );
    const file = join(base, "input.txt");
    writeFileSync(file, "Summarise the quarterly report.");
    const control = directControl({ env, cwd: dir });
    const deps = {
      env: { ...env, CREWHAUS_AGENT_TOOL: "Bash" },
      cwd: dir,
      control: () => control,
      home: () => ({
        startRunJob: async (_d: string, apiRun: ApiRunInput) => {
          starts.push(apiRun);
          return { ok: true as const, runId: "run_0000000000000001", pid: 1 };
        },
      }),
    };
    plant({ id: mintRunId(), state: "queued", cmd: mintId("cmd") });
    const rowsBefore = ledgerRows().length;
    for (const argv of [
      ["create", dir, "--input-file", file],
      ["create", dir, "--from", mintRunId()],
      ["create", "--no-such-flag"],
    ]) {
      const out = await atDispatch(["runs", ...argv], deps.env, () => runRunsCommand(argv, deps));
      expect(`${argv.join(" ")} ${out.exitCode}`).toBe(
        `${argv.join(" ")} ${EXIT_FOR_ERROR.forbidden}`,
      );
      expect(out.lines[0]).toContain("started by an agent's tool");
    }
    expect(starts).toEqual([]);
    expect(ledgerRows()).toHaveLength(rowsBefore);
    // A read still answers.
    const list = ["list", "--harness", dir];
    const read = await atDispatch(["runs", ...list], deps.env, () => runRunsCommand(list, deps));
    expect(read.exitCode).toBe(0);
  });

  test("refusals exit by their code", async () => {
    const file = join(base, "input.txt");
    writeFileSync(file, "x");
    const control = directControl({ env, cwd: dir });
    // A workflow build older than 0.9.0 (here, none) is refused unsupported.
    const old = await runRunsCommand(["create", dir, "--input-file", file], {
      env,
      cwd: dir,
      control: () => control,
      home: () => ({}),
    });
    expect(old.exitCode).toBe(54);
    expect(old.lines.join("\n")).toContain("crewhaus compile");
    const unknown = await runRunsCommand(["show", mintRunId(), "--harness", dir], {
      env,
      cwd: dir,
    });
    expect(unknown.exitCode).toBe(56);
  });

  test("resume delegates to the CLI's resumed run, and its flags are RUNS_SCHEMA's", async () => {
    const seen: (readonly string[])[] = [];
    await runRunsCommand(["resume", "sess_00000000000000aa", "--prompt", "go"], {
      resume: async (argv) => {
        seen.push(argv);
      },
    });
    expect(seen).toEqual([["sess_00000000000000aa", "--prompt", "go"]]);
    // And the three a paused graph run takes, which a session's resume does not.
    expect(Object.keys(CLI_FAMILY.sub.resume.flags).sort()).toEqual(
      [...RUNS_SCHEMA.flags.map((f) => f.name), "checkpoint", "decision", "harness"].sort(),
    );
    for (const flag of RUNS_SCHEMA.flags) {
      const kind = (CLI_FAMILY.sub.resume.flags as Record<string, string>)[flag.name];
      expect(`${flag.name} ${kind}`).toBe(
        `${flag.name} ${flag.takesValue === true ? "value" : "boolean"}`,
      );
    }
  });
});

describe("crewhaus runs create and retry, by someone who may not start the run", () => {
  /** The CLI's own service, whose user is a principal this Home knows nothing of. */
  async function asStranger(starts: ApiRunInput[]) {
    const setUp = await ensureAccessSetUp(env["CREWHAUS_HANGAR_ROOT"] as string, {
      localActor: "local:owner@elsewhere",
    });
    if (!setUp.ok) throw new Error(setUp.reason);
    const direct = directControl({ env, cwd: dir });
    const actor = mintId("prn");
    const control: typeof direct = {
      ...direct,
      commands: {
        ...direct.commands,
        submit: (request, effect) => direct.commands.submit({ ...request, actor }, effect),
      },
    };
    return {
      env,
      cwd: dir,
      control: () => control,
      home: () => ({
        startRunJob: async (_d: string, apiRun: ApiRunInput) => {
          starts.push(apiRun);
          return { ok: true as const, runId: "run_0000000000000001", pid: 1 };
        },
      }),
    };
  }

  test("starts nothing, prints why and exits 51, with --json too; a retry never says it was already retried", async () => {
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", "agent.ts"), "// bundle\n");
    writeFileSync(
      join(dir, "dist", "package.json"),
      JSON.stringify({
        name: "crewhaus-compiled-bundle",
        crewhaus: { specHash: "x", compiledWith: "0.9.0" },
      }),
    );
    const file = join(base, "input.txt");
    writeFileSync(file, "Summarise the quarterly report.");
    const old = mintRunId();
    for (const state of ["queued", "running", "interrupted"]) plant({ id: old, state });
    const inputs = join(dir, controlPaths(dir).inputsDir);
    mkdirSync(inputs, { recursive: true });
    writeFileSync(join(inputs, `${old}.txt`), "Summarise.", { mode: 0o600 });
    const starts: ApiRunInput[] = [];
    const deps = await asStranger(starts);
    for (const argv of [
      ["create", dir, "--input-file", file],
      ["retry", old, "--harness", dir],
    ]) {
      const verb = argv[0] as string;
      const said = await runRunsCommand(argv, deps);
      expect([verb, said.exitCode]).toEqual([verb, 51]);
      expect(said.lines[0]).toMatch(
        new RegExp(`^runs ${verb}: run run_\\w{26} was not started: Whoever asked for this run`),
      );
      expect(said.lines[1]).toMatch(/^ {2}receipt cmd_/);
      expect(said.lines.join("\n")).not.toContain("already retried");
      const json = await runRunsCommand([...argv, "--json"], deps);
      expect([verb, json.exitCode]).toEqual([verb, 51]);
      const printed = JSON.parse(json.lines.join("\n")) as {
        run: { id: string };
        receipt: { state: string; outcome: { code: string } };
      };
      expect(printed.run.id).toMatch(/^run_/);
      expect([printed.receipt.state, printed.receipt.outcome.code]).toEqual([
        "rejected",
        "forbidden",
      ]);
    }
    expect(starts).toEqual([]);
  });

  test("the CLI's own starter hands its supervisor the check, which asks again before it spawns", async () => {
    writeFileSync(
      join(dir, "crewhaus.yaml"),
      "name: alpha\ntarget: workflow\nmodel: claude-sonnet-5\nsteps:\n  - name: one\n    instructions: Summarise.\n",
    );
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", "agent.ts"), "// bundle\n");
    const runId = mintRunId();
    plant({ id: runId, state: "queued" });
    const stdinFile = join(base, "input.txt");
    writeFileSync(stdinFile, "Summarise.");
    let spawned = 0;
    const ops = {
      ...createProcessOps(),
      spawn: () => {
        spawned += 1;
        throw new Error("nothing is spawned here");
      },
    };
    const start = cliRunHome({ env: { ...env, ANTHROPIC_API_KEY: "x" }, cwd: dir, ops })(
      dir,
    ).startRunJob;
    if (start === undefined) throw new Error("the CLI starts jobs");
    const answers = [true, false];
    const answer = await start(dir, { runId, stdinFile }, () => answers.shift() ?? false);
    expect(answers).toEqual([]);
    expect("error" in answer ? answer.error.message : answer).toContain("may not start it now");
    expect(spawned).toBe(0);
  });

  test("the CLI's own starter asks once before it begins, and begins nothing on a no", async () => {
    const start = cliRunHome({ env, cwd: dir })(dir).startRunJob;
    if (start === undefined) throw new Error("the CLI starts jobs");
    let asked = 0;
    const answer = await start(dir, { runId: mintRunId(), stdinFile: join(base, "x") }, () => {
      asked += 1;
      return false;
    });
    expect(asked).toBe(1);
    expect(answer).toMatchObject({ ok: false, reason: "plan-failed", stage: "spawn" });
    expect("error" in answer ? answer.error.message : "").toContain("may not start it now");
  });
});

describe("crewhaus runs show: what a run's rows say", () => {
  test("the parent from the running row when the newest leaves it out; a mark row moves no run", async () => {
    const parent = mintRunId();
    const runId = mintRunId();
    plant({ id: runId, state: "running", parent, session: "sess_00000000000000aa" });
    plant({ id: runId, state: "waiting-for-approval", decision: "appr_00000000000000ab" });
    const shown = await runRunsCommand(["show", runId, "--harness", dir, "--json"], {
      env,
      cwd: dir,
    });
    expect(shown.exitCode).toBe(0);
    expect(JSON.parse(shown.lines.join("\n"))).toMatchObject({
      id: runId,
      state: "waiting-for-approval",
      parent,
    });
    const text = await runRunsCommand(["show", runId, "--harness", dir], { env, cwd: dir });
    expect(text.lines).toContain(`  parent ${parent}`);
    plant({ id: runId, state: "succeeded" });
    plant({ id: runId, mark: "sensitivity", peopleProjection: [`home/person/${mintId("psn")}`] });
    const after = await runRunsCommand(["show", runId, "--harness", dir, "--json"], {
      env,
      cwd: dir,
    });
    expect(JSON.parse(after.lines.join("\n"))["state"]).toBe("succeeded");
    expect(JSON.stringify(after.lines)).not.toContain("peopleProjection");
    const listed = await runRunsCommand(["list", "--harness", dir, "--json"], { env, cwd: dir });
    expect(listed.lines.join("\n")).toContain("succeeded");
    const odd = mintRunId();
    plant({ id: odd, state: "running", parent: "x\u001b]0;y" });
    const oddShown = await runRunsCommand(["show", odd, "--harness", dir, "--json"], {
      env,
      cwd: dir,
    });
    expect("parent" in JSON.parse(oddShown.lines.join("\n"))).toBe(false);
  });
});

describe("crewhaus runs inspect: the family row", () => {
  test("--help prints the family's usage, which names inspect and its flags", async () => {
    const out = await runRunsCommand(["inspect", "--help"], { env, cwd: dir });
    expect(out.exitCode).toBe(0);
    const usage = out.lines.join("\n");
    expect(usage).toContain("crewhaus runs inspect <run|session>");
    expect(usage).toContain("--timeline key|full");
    expect(usage).toContain("[--ignore-pause]");
    expect(out.lines).toEqual((await runRunsCommand(["--help"], { env, cwd: dir })).lines);
  });

  test("an unknown flag is refused, naming the flags inspect takes", async () => {
    await expect(
      runRunsCommand(["inspect", mintRunId(), "--full"], { env, cwd: dir }),
    ).rejects.toThrow(
      'runs inspect: unknown flag "--full" (expected: --harness, --run, --timeline, --why, --context, --limit, --before, --json)',
    );
  });
});

describe("crewhaus run --input-file: the input record", () => {
  const EXECUTION = "run_00000000000000cc";
  function record(runId: string, body: Record<string, unknown> = {}): string {
    const inputs = join(dir, controlPaths(dir).inputsDir);
    mkdirSync(inputs, { recursive: true });
    const file = join(inputs, `${runId}.json`);
    writeFileSync(file, JSON.stringify({ v: 1, run: runId, input: "Summarise.", ...body }), {
      mode: 0o600,
    });
    return file;
  }
  function prepared(runId: string): void {
    plant({ id: runId, state: "queued" });
    plant({ id: runId, state: "preparing", execution: EXECUTION });
  }
  const envFor = (runId: string) => ({ CREWHAUS_RUN_ID: runId, CREWHAUS_EXECUTION_ID: EXECUTION });

  test("a good record runs: its input and its subject", () => {
    const runId = mintRunId();
    prepared(runId);
    const file = record(runId, { subject: "app:home:ada" });
    expect(readRunInputRecord(file, dir, envFor(runId))).toEqual({
      run: runId,
      input: "Summarise.",
      subject: "app:home:ada",
    });
  });

  test("outside the inputs folder, a link, another run's record, and a run its records do not hand over are each refused", () => {
    const runId = mintRunId();
    prepared(runId);
    const good = record(runId);
    const outside = join(base, "elsewhere.json");
    writeFileSync(outside, JSON.stringify({ v: 1, run: runId, input: "x" }));
    expect(() => readRunInputRecord(outside, dir, envFor(runId))).toThrow("must lie inside");
    const link = join(dir, controlPaths(dir).inputsDir, "link.json");
    symlinkSync(good, link);
    expect(() => readRunInputRecord(link, dir, envFor(runId))).toThrow("is a link");
    const other = mintRunId();
    expect(() => readRunInputRecord(good, dir, envFor(other))).toThrow("not started for");
    expect(() => readRunInputRecord(good, dir, { CREWHAUS_RUN_ID: runId })).toThrow("do not hand");
    const unqueued = mintRunId();
    const stray = record(unqueued);
    expect(() => readRunInputRecord(stray, dir, envFor(unqueued))).toThrow("do not hand");
  });
});

describe("a planted run row's controls print as escapes", () => {
  test("runs list and runs show, as text and as --json", async () => {
    const runId = mintRunId();
    const first = {
      id: runId,
      state: `queued${PLANTED[0]}`,
      trigger: { kind: `api${PLANTED[2]}` },
      at: `2026-12-01${PLANTED[1]}`,
      session: `sess${PLANTED[3]}${PLANTED[4]}`,
    };
    const last = {
      id: runId,
      state: `failed${PLANTED[5]}${PLANTED[6]}`,
      trigger: { kind: `api${PLANTED[1]}${PLANTED[3]}` },
      at: `2026-12-02${PLANTED[2]}`,
      failureClass: `crash${PLANTED[0]}${PLANTED[4]}`,
    };
    plant(first);
    plant(last);
    const odd = `run_${PLANTED[0]}`;
    plant({ id: odd, state: "queued" });

    const listed = await runRunsCommand(["list", "--harness", dir], { env, cwd: dir });
    const listText = listed.lines.join("\n");
    expect(rawMarks(listText)).toEqual([...noneRaw]);
    expect(listText).toContain("run_\\u001b]52;c;Y2xpcA==\\u0007");
    expect(listText).toContain("failed\\u034f\\u{e0041}");
    expect(listText).toContain("api\\u001b]0;pwned\\u0007\\u202e");

    const shown = await runRunsCommand(["show", runId, "--harness", dir], { env, cwd: dir });
    const showText = shown.lines.join("\n");
    expect(rawMarks(showText)).toEqual([...noneRaw]);
    expect(showText).toContain("session sess\\u202e\\u200b");
    expect(showText).toContain("failed: crash\\u001b]52;c;Y2xpcA==\\u0007\\u200b");
    expect(showText).toContain("first recorded 2026-12-01\\u001b]0;pwned\\u0007");

    const listedJson = await runRunsCommand(["list", "--harness", dir, "--json"], {
      env,
      cwd: dir,
    });
    const listJson = listedJson.lines.join("\n");
    expect(rawMarks(listJson)).toEqual([...noneRaw]);
    const views = JSON.parse(listJson) as Array<Record<string, unknown>>;
    expect(views.map((v) => v["id"]).sort()).toEqual([odd, runId].sort());

    const shownJson = await runRunsCommand(["show", runId, "--harness", dir, "--json"], {
      env,
      cwd: dir,
    });
    const showJson = shownJson.lines.join("\n");
    expect(rawMarks(showJson)).toEqual([...noneRaw]);
    expect(JSON.parse(showJson)).toEqual({
      id: runId,
      state: last.state,
      trigger: last.trigger.kind,
      firstAt: first.at,
      lastAt: last.at,
      session: first.session,
      failureClass: last.failureClass,
    });
  });
});

describe("the hooks that prepare a run `crewhaus runs` starts", () => {
  /** Start a run whose postCompile hook writes its environment down and refuses the start. */
  async function hookEnv(extra: Record<string, string>): Promise<Record<string, string>> {
    writeFileSync(join(dir, "crewhaus.yaml"), "name: alpha\ntarget: cli\n");
    mkdirSync(join(dir, ".crewhaus"), { recursive: true });
    const seen = join(base, "seen.json");
    const probe = join(base, "probe.ts");
    writeFileSync(
      probe,
      `require("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.env)); process.exit(1);\n`,
    );
    writeFileSync(
      join(dir, ".crewhaus", "settings.json"),
      JSON.stringify({ manager: { hooks: { postCompile: [process.execPath, probe] } } }),
    );
    const bin = join(dir, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "crewhaus"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const runId = mintRunId();
    plant({ id: runId, state: "queued", by: "sys:reconcile" });
    const inputFile = join(dir, "input.json");
    writeFileSync(inputFile, JSON.stringify({ v: 1, run: runId, input: "x" }), { mode: 0o600 });
    const opts = { env: { PATH: process.env["PATH"] ?? "", ...env, ...extra }, cwd: dir };
    const started = await cliRunHome(opts)(dir).startRunJob(dir, { runId, inputFile }, () => true);
    expect(started).toMatchObject({ ok: false, reason: "prepare-refused" });
    return JSON.parse(readFileSync(seen, "utf8")) as Record<string, string>;
  }
  const TOLD = {
    ...Object.fromEntries([...RESERVED_ENV_NAMES].map((name) => [name, ""])),
    CREWHAUS_HOME_JOB: "1",
  };
  const told = (seen: Record<string, string>) =>
    Object.fromEntries([...RESERVED_ENV_NAMES].map((name) => [name, seen[name]]));

  test("are told every reserved name by the command that starts it, and no env file is read for one", async () => {
    const planted = {
      CREWHAUS_HOME_JOB_OWNER: "1",
      CREWHAUS_HOME_JOB_DECIDER: "owner",
      CREWHAUS_HOME_JOB_COMMAND: mintId("cmd"),
      CREWHAUS_LEASE_REF: "x",
      CREWHAUS_SERVER: "https://home.example",
      CREWHAUS_INTAKE_PAUSE_IGNORED: "1",
    };
    const lines = Object.entries({ ...planted, CREWHAUS_AGENT_TOOL: "planted" });
    writeFileSync(join(dir, ".env"), lines.map(([k, v]) => `${k}=${v}\n`).join(""));
    expect(told(await hookEnv(planted))).toEqual(TOLD);
  }, 20_000); // runs a real hook

  test("run under the lease of the Home job that starts it, and hold no class by it", async () => {
    const held = await acquireMutatingLease(
      dir,
      { head: "server", kind: "graph-resume" },
      { probe: createProcessOps() },
    );
    if (!held.ok) throw new Error("the lease is held");
    try {
      const { leaseRef } = held.lease;
      expect(told(await hookEnv({ CREWHAUS_LEASE_REF: leaseRef }))).toEqual({
        ...TOLD,
        CREWHAUS_LEASE_REF: leaseRef,
      });
    } finally {
      held.release();
    }
  }, 20_000); // runs a real hook
});
