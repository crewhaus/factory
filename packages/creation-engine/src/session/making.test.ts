/**
 * The steps on the harness a session made: each ends as the harness's own records say, a stop in
 * between is read back from them and never run a second time, a session is ready only for a
 * build that was rehearsed, and what building and rehearsing leave goes with the setup until a
 * build was activated.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { REHEARSABLE_SHAPES, mintId, mintRunId } from "@crewhaus/control-contract";
import {
  type LedgerRecord,
  append,
  casAppend,
  commandsLedgerOf,
  controlPaths,
  deploymentsLedger,
  foldStanding,
  rehearsalsLedger,
  runsLedger,
} from "@crewhaus/control-records";
import { closeExecution, openRootRun } from "@crewhaus/harness-supervisor";
import { specRevision } from "@crewhaus/ir/policy";
import { catalog } from "../catalog";
import { sessionView } from "../view";
import { HARNESS_AT_WORK, RECORDS_UNREADABLE, RETIRE_INSTEAD } from "./harness-folder";
import {
  type MadeStep,
  type StepEnd,
  builtView,
  currentBuild,
  holdMade,
  markActivated,
  nextMade,
  runMadeStep,
  seenStep,
} from "./making";
import { cleanup, cleanupPlan, resume } from "./resume";
import { cancelSession } from "./steps";
import {
  digestOf,
  moveSession,
  openSession,
  readFinishedCommands,
  readSession,
  readSteps,
  recordResource,
  sessionHolder,
  transition,
  underLease,
} from "./store";

const ROOTS: string[] = [];
afterAll(() => {
  for (const dir of ROOTS) rmSync(dir, { recursive: true, force: true });
});
const temp = (name: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `creation-making-${name}-`)));
  ROOTS.push(dir);
  return dir;
};

const SPEC = "name: helper\ntarget: cli\n";
const digest = (letter: string) => `sha256:${letter.repeat(64)}`;
const ME = { managesHome: true, managesRegistry: true, owner: true };

/** A session that made its harness, as a generate leaves it. */
function made(name: string, spec = SPEC) {
  const base = temp(name);
  const root = join(base, "creation");
  const dir = join(base, "helper");
  mkdirSync(join(dir, "eval"), { recursive: true });
  const specFile = join(dir, "crewhaus.yaml");
  const examples = join(dir, "eval", "dataset.jsonl");
  const cases = '{"id":"rehearsal_01","input":"Say what you can do."}\n';
  writeFileSync(specFile, spec);
  writeFileSync(examples, cases);
  const { crs } = openSession({
    root,
    outcome: "something-else",
    createdBy: null,
    from: "cli",
  });
  recordResource(root, crs, { kind: "harness-dir", path: dir, state: "finished" });
  for (const [kind, path, text] of [
    ["spec-file", specFile, spec],
    ["eval-file", examples, cases],
  ] as const) {
    recordResource(root, crs, { kind, path, sha256: digestOf(text), state: "finished" });
  }
  moveSession(root, crs, "generated", { harness: { id: null, dir } });
  const head = () => readSession(root, crs).head;
  return { root, dir, crs, specFile, head };
}
type Made = ReturnType<typeof made>;

/** A build of the saved spec, recorded as a staged compile records it. */
async function built(
  { dir }: Pick<Made, "dir">,
  { cmd, build = "a", ...over }: { cmd?: string; build?: string } & Record<string, unknown> = {},
): Promise<string> {
  const id = mintId("dep");
  const row = {
    id,
    state: "prepared",
    artifact: {
      digest: digest(build),
      specHash: specRevision(SPEC),
      shape: "cli",
      entry: "dist/agent.ts",
    },
    ...(cmd !== undefined ? { preparedCmd: cmd } : {}),
    ...over,
  };
  expect(await casAppend(deploymentsLedger(dir), id, null, row as never)).toMatchObject({
    ok: true,
  });
  return id;
}

async function rehearsed(
  { dir }: Pick<Made, "dir">,
  deployment: string,
  over: Record<string, unknown> = {},
): Promise<string> {
  const { state = "completed", ...rest } = over;
  const id = mintId("rh");
  const row = {
    id,
    state: "running",
    deployment,
    artifactDigest: digest("a"),
    input: { kind: "case", ref: "rehearsal_01", inputDigest: digest("b") },
    effects: { captured: 0, local: 0 },
    asks: 0,
    code: "none",
    cost: { usdMicros: 0, unpriced: false },
    holder: { pid: 1, host: "here", startedAt: "2026-11-01T00:00:00.000Z", head: "cli" },
    startedAt: "2026-11-01T00:00:00.000Z",
    ...rest,
  };
  const ledger = rehearsalsLedger(dir);
  expect(append(ledger, row as unknown as LedgerRecord)).toMatchObject({ ok: true });
  if (state !== "running") {
    const next = { ...row, state } as unknown as LedgerRecord;
    expect(await casAppend(ledger, id, "running", next)).toMatchObject({ applied: true });
  }
  return id;
}

const activated = async ({ dir }: Made, id: string, cmd: string): Promise<void> => {
  const ledger = deploymentsLedger(dir);
  const { gen: _g, ...row } = currentBuild(dir) as LedgerRecord;
  const next = { ...row, state: "active", cmd } as unknown as LedgerRecord;
  expect(await casAppend(ledger, id, "prepared", next)).toMatchObject({ applied: true });
};

/** A process that is gone, on this computer, as a record names its holder. */
async function gone() {
  const child = Bun.spawn([process.execPath, "--version"], { stdout: "ignore" });
  await child.exited;
  return { pid: child.pid, host: hostname(), startedAt: "2026-11-01T00:00:00.000Z" };
}
/** This process, as a record names a holder that is alive. */
const alive = () => ({
  pid: process.pid,
  host: hostname(),
  startedAt: new Date(Date.now() - process.uptime() * 1_000).toISOString(),
});

/** Every move of one step, in order. */
const moves = ({ root, crs }: Made, step: MadeStep): string[] =>
  readSteps(root, crs)
    .filter((row) => row.step === step)
    .map((row) => row.to);

describe("a step ends as the harness's records say", () => {
  test("a build is done once its row names the command, and not when the start check was red", async () => {
    for (const [startCheck, end] of [
      [undefined, "succeeded"],
      ["passed", "succeeded"],
      ["failed", "failed"],
    ] as const) {
      const s = made(`build-${end}-${startCheck}`);
      const cmd = mintId("cmd");
      const got = await runMadeStep(s.root, s.crs, "build", { cmd }, async () => {
        await built(s, { cmd, ...(startCheck !== undefined ? { startCheck } : {}) });
        return undefined;
      });
      expect([startCheck, got]).toEqual([startCheck, { state: end }]);
      expect(moves(s, "build")).toEqual(["working", end]);
      const finished = readFinishedCommands(s.root, s.crs).map((row) => row.cmd);
      expect(finished).toEqual(end === "succeeded" ? [cmd] : []);
    }
  });

  test("a build whose command left no row failed, also when another one left its own", async () => {
    const s = made("build-none");
    const got = await runMadeStep(s.root, s.crs, "build", { cmd: mintId("cmd") }, async () => {
      await built(s, { cmd: mintId("cmd") });
      return undefined;
    });
    expect(got).toEqual({ state: "failed" });
  });

  test("a rehearsal: completed, failed, without its key, and of a shape that has none", async () => {
    for (const [over, end, session] of [
      [{}, { state: "succeeded" }, "ready"],
      [{ state: "failed", reason: "model" }, { state: "failed" }, "generated"],
      [{ state: "cancelled" }, { state: "failed" }, "generated"],
      [
        { state: "failed", reason: "credentials" },
        { state: "needs-user-action", remedy: "set-model-credential" },
        "generated",
      ],
      [
        { state: "skipped", reason: "rehearsal-unsupported" },
        { state: "needs-user-action", remedy: "owner-acknowledgement" },
        "generated",
      ],
    ] as const) {
      const s = made("rehearse");
      const dep = await built(s);
      const cmd = mintId("cmd");
      const got = await runMadeStep(s.root, s.crs, "rehearse", { cmd }, async () => {
        await rehearsed(s, dep, { ...over, cmd });
        return undefined;
      });
      const remedy = "remedy" in end ? end.remedy : undefined;
      expect([got, s.head().state, s.head().remedies?.["rehearse"]]).toEqual([
        end as StepEnd,
        session,
        remedy,
      ]);
    }
  });

  test("a rehearsal is told apart from one of an earlier build, also when it left no record", async () => {
    const s = made("tried");
    const run = (step: MadeStep) =>
      runMadeStep(s.root, s.crs, step, { cmd: mintId("cmd") }, async () => ({ state: "failed" }));
    const tried = () => builtView(s.root, s.head())?.triedSinceBuild;
    const seen: unknown[] = [tried()];
    for (const step of ["build", "rehearse", "build"] as const) {
      await run(step);
      seen.push(tried());
    }
    expect(seen).toEqual([false, false, true, false]);
  });

  test("a rehearsal of an earlier build leaves the session as it is", async () => {
    const s = made("earlier");
    const first = await built(s, { build: "a" });
    await built(s, { build: "c" });
    const cmd = mintId("cmd");
    await runMadeStep(s.root, s.crs, "rehearse", { cmd }, async () => {
      await rehearsed(s, first, { cmd });
      return undefined;
    });
    expect([s.head().steps["rehearse"], s.head().state]).toEqual(["succeeded", "generated"]);
    expect(nextMade(s.root, s.head())).toBe("rehearse");
  });
});

describe("one at a time, and only on a harness that is there", () => {
  test("the session is held from the start of the work to its end", async () => {
    const s = made("held");
    const work = Promise.withResolvers<void>();
    const cmd = mintId("cmd");
    const going = runMadeStep(s.root, s.crs, "build", { cmd, homeJob: true }, async () => {
      await work.promise;
      return { state: "succeeded" };
    });
    expect(sessionHolder(s.root, s.crs)).toMatchObject({
      what: "building your harness",
      homeJob: true,
    });
    const other = () =>
      runMadeStep(s.root, s.crs, "rehearse", { cmd: mintId("cmd") }, async () => undefined);
    expect(other).toThrow(expect.objectContaining({ code: "busy" }));
    work.resolve();
    await going;
    expect(sessionHolder(s.root, s.crs)).toBeUndefined();
  });

  test("held before it begins: what looks first and refuses writes nothing, and the session is let go", async () => {
    const s = made("looked");
    const before = readSteps(s.root, s.crs);
    const looked = holdMade(s.root, s.crs, "activate", {}, async () => {
      expect(sessionHolder(s.root, s.crs)?.what).toBe("activating it");
      await Promise.resolve();
      throw new Error("another build is there");
    });
    await expect(looked).rejects.toThrow("another build is there");
    expect(sessionHolder(s.root, s.crs)).toBeUndefined();
    expect(readSteps(s.root, s.crs)).toEqual(before);
    expect(readFinishedCommands(s.root, s.crs)).toEqual([]);
  });

  test("the session stays held past the answer, until the step that was begun has ended", async () => {
    const s = made("answered");
    const work = Promise.withResolvers<StepEnd>();
    const cmd = mintId("cmd");
    const answered = Promise.withResolvers<string>();
    const over = holdMade(s.root, s.crs, "activate", {}, async (begin) => {
      void begin(cmd, () => work.promise);
      answered.resolve("activated");
    });
    expect(await answered.promise).toBe("activated");
    expect(sessionHolder(s.root, s.crs)?.what).toBe("activating it");
    work.resolve({ state: "succeeded" });
    await over;
    expect(sessionHolder(s.root, s.crs)).toBeUndefined();
    expect(moves(s, "activate")).toEqual(["working", "succeeded"]);
    expect(readFinishedCommands(s.root, s.crs)).toEqual([expect.objectContaining({ cmd })]);
  });

  test("a start that is refused leaves the step to be tried again, and lets the session go", async () => {
    const s = made("refused");
    const start = () =>
      runMadeStep(s.root, s.crs, "build", { cmd: mintId("cmd") }, () => {
        throw new Error("no room for another job");
      });
    expect(start).toThrow("no room for another job");
    expect(moves(s, "build")).toEqual(["working", "failed"]);
    expect(sessionHolder(s.root, s.crs)).toBeUndefined();
  });

  test("no harness yet, one that is gone, and one that was activated", async () => {
    const run = (s: Pick<Made, "root" | "crs">, step: MadeStep) => () =>
      runMadeStep(s.root, s.crs, step, { cmd: mintId("cmd") }, async () => undefined);
    const root = join(temp("none"), "creation");
    const { crs } = openSession({ root, outcome: null, createdBy: null, from: "cli" });
    expect(run({ root, crs }, "build")).toThrow("Create it first");
    const gone = made("gone");
    rmSync(gone.dir, { recursive: true });
    expect(run(gone, "build")).toThrow("is not there any more");
    expect(builtView(gone.root, gone.head())).toBeNull();
    const done = made("activated");
    markActivated(done.root, done.crs, {});
    for (const step of ["build", "rehearse"] as const) {
      expect(run(done, step)).toThrow(expect.objectContaining({ code: "illegal" }));
    }
    expect(moves(done, "build")).toEqual([]);
  });
});

describe("a stop in between", () => {
  /** Picked up again as both heads do it: under a receipt of its own. */
  const pickedUp = ({ root, crs }: Made) => resume(root, crs, [], { cmd: mintId("cmd") });
  /** The step's row says it works, and the process that ran it is gone. */
  const stopped = (s: Made, step: MadeStep, cmd: string) => {
    transition(s.root, s.crs, step, "working", { cmd });
  };

  test("resume reads a finished build and a finished rehearsal back, and starts neither again", async () => {
    const s = made("resume");
    const [build, rehearse] = [mintId("cmd"), mintId("cmd")];
    stopped(s, "build", build);
    const dep = await built(s, { cmd: build });
    // The page says so before anybody picks it up.
    const steps = () =>
      Object.fromEntries(
        sessionView(s.root, s.crs, ME, { model: null }).steps.map((x) => [x.step, x.state]),
      );
    expect(steps()["build"]).toBe("succeeded");
    expect((await pickedUp(s)).retry).toBe("rehearse");
    expect(moves(s, "build")).toEqual(["working", "unknown", "succeeded"]);
    stopped(s, "rehearse", rehearse);
    await rehearsed(s, dep, { cmd: rehearse });
    expect((await pickedUp(s)).retry).toBe("activate");
    expect([moves(s, "rehearse"), s.head().state]).toEqual([
      ["working", "unknown", "succeeded"],
      "ready",
    ]);
  });

  test("an activation that was made is one, whatever stopped after it", async () => {
    const s = made("activation");
    const cmd = mintId("cmd");
    const dep = await built(s);
    await rehearsed(s, dep);
    stopped(s, "activate", cmd);
    await activated(s, dep, cmd);
    expect((await pickedUp(s)).retry).toBeNull();
    expect([s.head().state, s.head().steps["activate"]]).toEqual(["activated", "succeeded"]);
    // It ended as the command it ran under, whoever found out.
    const last = readSteps(s.root, s.crs).findLast((row) => row.step === "activate");
    expect([last?.to, last?.cmd]).toEqual(["succeeded", cmd]);
  });

  test("the next step finds a lost activation too, and changes nothing of a harness that runs", async () => {
    const s = made("activation-next");
    const cmd = mintId("cmd");
    const dep = await built(s);
    await rehearsed(s, dep);
    stopped(s, "activate", cmd);
    await activated(s, dep, cmd);
    let ran = false;
    const next = () =>
      runMadeStep(s.root, s.crs, "build", { cmd: mintId("cmd") }, async () => {
        ran = true;
        return undefined;
      });
    expect(next).toThrow(expect.objectContaining({ code: "illegal" }));
    expect([ran, s.head().state, nextMade(s.root, s.head())]).toEqual([false, "activated", null]);
  });

  test("a step the records say nothing of stays to be tried again", async () => {
    const s = made("unknown");
    stopped(s, "build", mintId("cmd"));
    expect((await pickedUp(s)).retry).toBe("build");
    expect(s.head().steps["build"]).toBe("unknown");
  });

  test("a rehearsal whose own process still runs is said to run", async () => {
    const s = made("still");
    const cmd = mintId("cmd");
    const dep = await built(s);
    stopped(s, "rehearse", cmd);
    await rehearsed(s, dep, { state: "running", cmd, holder: { ...alive(), head: "cli" } });
    expect(seenStep(s.root, s.head(), "rehearse")).toEqual({ state: "working" });
    await pickedUp(s);
    expect(s.head().steps["rehearse"]).toBe("unknown");
  });

  test("a rehearsal whose process is gone was interrupted: it is said, and can be tried again", async () => {
    const s = made("gone-rehearsal");
    const cmd = mintId("cmd");
    const dep = await built(s);
    stopped(s, "rehearse", cmd);
    const rh = await rehearsed(s, dep, {
      state: "running",
      cmd,
      holder: { ...(await gone()), head: "cli" },
    });
    const view = () => sessionView(s.root, s.crs, ME, { model: null });
    const step = () => view().steps.find((x) => x.step === "rehearse")?.state;
    expect([step(), view().built?.rehearsal]).toEqual([
      "failed",
      { id: rh, state: "failed", reason: "interrupted", byLastStep: true },
    ]);
    expect((await pickedUp(s)).retry).toBe("rehearse");
    expect([step(), s.head().steps["rehearse"]]).toEqual(["failed", "failed"]);
  });
});

describe("what is left before it runs", () => {
  test("from nothing built to activated, and back when the saved spec changes", async () => {
    const s = made("order");
    const at = () => nextMade(s.root, s.head());
    const now = () => builtView(s.root, s.head(), { sandbox: true });
    expect([at(), now()?.build, now()?.example]).toEqual([
      "build",
      null,
      { id: "rehearsal_01", text: "Say what you can do." },
    ]);
    const dep = await built(s, { startCheck: "passed" });
    expect([at(), now()]).toEqual([
      "rehearse",
      {
        build: {
          deployment: dep,
          state: "prepared",
          startCheck: "passed",
          stale: false,
          byLastStep: false,
        },
        rehearsal: null,
        triedSinceBuild: false,
        rehearsable: true,
        runsContinuously: false,
        sandbox: true,
        example: { id: "rehearsal_01", text: "Say what you can do." },
        start: null,
      },
    ]);
    const rh = await rehearsed(s, dep, { state: "failed", reason: "timeout" });
    expect([at(), now()?.rehearsal]).toEqual([
      "rehearse",
      { id: rh, state: "failed", reason: "timeout", byLastStep: false },
    ]);
    await rehearsed(s, dep);
    expect(at()).toBe("activate");
    writeFileSync(s.specFile, `${SPEC}model: claude-opus-5\n`);
    expect([at(), now()?.build?.stale]).toEqual(["build", true]);
  });

  test("a shape that cannot be rehearsed goes on to its activation", async () => {
    const s = made("graph");
    await built(s, {
      artifact: { digest: digest("a"), specHash: specRevision(SPEC), shape: "graph", entry: "e" },
    });
    expect([nextMade(s.root, s.head()), builtView(s.root, s.head())?.rehearsable]).toEqual([
      "activate",
      false,
    ]);
  });

  test("a build a rollback prepared is not the one to activate", async () => {
    const s = made("rollback");
    const dep = await built(s);
    await built(s, { build: "c", restores: dep });
    expect(currentBuild(s.dir)?.["id"]).toBe(dep);
  });

  test("no outcome makes a shape that cannot be rehearsed, so none is offered to go without", () => {
    const shapes = catalog().outcomes.flatMap((o) => o.shapes);
    expect(shapes.length).toBeGreaterThan(5);
    for (const shape of shapes) expect(REHEARSABLE_SHAPES).toContain(shape as never);
  });
});

describe("cleaning up after a rehearsal, and after an activation", () => {
  /** The files a staged build and a rehearsal leave beside their records. */
  function leavings({ dir }: Made, rh: string): void {
    for (const rel of [
      `.crewhaus/run/artifacts/${"a".repeat(64)}/manifest.json`,
      `.crewhaus/run/artifacts/${"a".repeat(64)}/files/dist/agent.ts`,
      `.crewhaus/run/rehearsals/${rh}/result.json`,
      `.crewhaus/run/rehearsals/${rh}/session/sess_1.jsonl`,
      ".crewhaus/run/logs/run_0123456789abcdef.log",
      controlPaths(dir).harnessIdentityFile,
      controlPaths(dir).mutatingLeaseFile,
    ]) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), "{}\n");
    }
  }
  /** A run from its start to its end, as the command that ran it records it. */
  async function ran({ dir }: Made, id: string, kind: "rehearsal" | "cli"): Promise<void> {
    const execution = "run_0123456789abcdef";
    openRootRun(dir, id, execution, "2026-11-01T00:00:00.000Z", { trigger: { kind } });
    const root = { id, ending: { state: "succeeded" } } as const;
    await closeExecution(dir, { execution, root, now: Date.now });
    expect(foldStanding(runsLedger(dir))).toMatchObject({ ok: true, anomalies: [] });
  }
  const ALLOWED = { registered: () => false, mayRemove: () => true, running: () => false };
  const whole = (s: Made, confirm: boolean) =>
    cleanup(s.root, s.crs, cleanupPlan(s.root, s.crs), {
      confirm,
      confirmName: "helper",
      harness: ALLOWED,
    });

  test("a harness that was built and rehearsed goes whole", async () => {
    const s = made("clean");
    const run = mintRunId();
    const dep = await built(s);
    const rh = await rehearsed(s, dep, { run });
    leavings(s, rh);
    await ran(s, run, "rehearsal");
    const done = await whole(s, true);
    expect(done.kept).toEqual([]);
    expect(existsSync(s.dir)).toBe(false);
  });

  test("a version a build registered goes; one a person put there or pinned stays", async () => {
    for (const [text, pins, goes] of [
      [SPEC, {}, true],
      [`${SPEC}# mine\n`, {}, false],
      [SPEC, { prod: "v1" }, false],
    ] as const) {
      const s = made("versions");
      await built(s);
      const at = join(s.dir, ".crewhaus", "specs", "helper");
      mkdirSync(at, { recursive: true });
      writeFileSync(join(at, "v1.yaml"), text);
      writeFileSync(join(at, "CHANGELOG.md"), "# helper\n");
      writeFileSync(join(at, "manifest.json"), JSON.stringify({ versions: ["v1"], pins }));
      const done = await whole(s, true);
      expect([goes, existsSync(s.dir)]).toEqual([goes, !goes]);
      expect(done.kept.map((k) => k.why)).toEqual(goes ? [] : ["it holds this harness's history"]);
    }
  });

  test("a run of its own is the harness's history, and stays", async () => {
    const s = made("ran");
    await built(s);
    await ran(s, mintRunId(), "cli");
    const done = await whole(s, true);
    expect(done.kept.map((k) => [k.item.kind, k.why])).toContainEqual([
      "harness-dir",
      "it holds this harness's history",
    ]);
    expect(readdirSync(s.dir)).toContain(".crewhaus");
  });

  test("an activated one is retired, never cleaned up, whoever activated it", async () => {
    for (const how of ["here", "elsewhere"] as const) {
      const s = made(`active-${how}`);
      const dep = await built(s);
      await activated(s, dep, mintId("cmd"));
      if (how === "here") markActivated(s.root, s.crs, {});
      const plan = [{ kind: "spec-file", path: s.specFile, confirmName: "helper" } as const];
      const dry = await cleanup(s.root, s.crs, plan, { harness: ALLOWED });
      expect([how, dry.blocked, dry.removed]).toEqual([how, true, []]);
      const real = cleanup(s.root, s.crs, plan, {
        confirm: true,
        confirmName: "helper",
        harness: ALLOWED,
      });
      await expect(real).rejects.toThrow(RETIRE_INSTEAD);
      expect(existsSync(s.specFile)).toBe(true);
    }
  });
});

describe("a cleanup keeps clear of what is at work, and of what nobody can read", () => {
  const spared = ({ dir, specFile }: Made) =>
    [specFile, join(dir, "eval", "dataset.jsonl")].map((path) => existsSync(path));
  const clean = (s: Made, running: () => boolean | Promise<boolean> = () => false) =>
    cleanup(s.root, s.crs, cleanupPlan(s.root, s.crs), {
      confirm: true,
      confirmName: "helper",
      harness: { registered: () => false, mayRemove: () => true, running },
    });
  const receipt = (s: Made, state: "accepted" | "running", executor: object) => {
    const row = {
      id: mintId("cmd"),
      v: 1,
      kind: "deployments.prepare",
      target: "home/harness/hrn_0123456789abcdef",
      actor: "local:sys",
      via: "home",
      fingerprint: "x",
      state: "accepted",
      acceptedAt: "2026-11-01T00:00:00.000Z",
      executor: { ...executor, head: "server" },
      effects: [],
      retry: { safe: false },
    };
    const ledger = commandsLedgerOf(s.dir);
    expect(append(ledger, row as unknown as LedgerRecord)).toMatchObject({ ok: true });
    if (state === "accepted") return;
    expect(append(ledger, { ...row, state } as unknown as LedgerRecord)).toMatchObject({
      ok: true,
    });
  };

  test("a rehearsal that runs keeps every file; one whose process is gone keeps none", async () => {
    for (const [holder, goes] of [
      [alive(), false],
      [await gone(), true],
    ] as const) {
      const s = made(`clean-rehearsing-${goes}`);
      const dep = await built(s);
      await rehearsed(s, dep, { state: "running", holder: { ...holder, head: "cli" } });
      const done = clean(s);
      if (goes) expect((await done).kept).toEqual([]);
      else await expect(done).rejects.toThrow("It is being rehearsed");
      expect([goes, spared(s), existsSync(s.dir)]).toEqual([goes, [!goes, !goes], !goes]);
    }
  });

  test("a build that waits its turn, or runs, keeps every file; one whose process is gone keeps none", async () => {
    for (const [state, holder, goes] of [
      ["accepted", alive(), false],
      ["running", alive(), false],
      ["accepted", await gone(), true],
      ["running", await gone(), true],
    ] as const) {
      const s = made(`clean-${state}-${goes}`);
      receipt(s, state, holder);
      const dry = await cleanup(s.root, s.crs, cleanupPlan(s.root, s.crs), {});
      expect([state, goes, dry.blocked ?? false]).toEqual([state, goes, !goes]);
      const done = clean(s);
      if (goes) expect((await done).kept).toEqual([]);
      else await expect(done).rejects.toThrow(HARNESS_AT_WORK);
      expect([state, spared(s), existsSync(s.dir)]).toEqual([state, [!goes, !goes], !goes]);
    }
  });

  // File modes say nothing on Windows, or to root.
  const canRefuse = process.platform !== "win32" && process.getuid?.() !== 0;
  test.skipIf(!canRefuse)("records nobody can read keep every file", async () => {
    const s = made("clean-unreadable");
    const dep = await built(s);
    await rehearsed(s, dep);
    await activated(s, dep, mintId("cmd"));
    const file = join(s.dir, controlPaths(s.dir).deploymentsFile);
    chmodSync(file, 0o000);
    try {
      const dry = await cleanup(s.root, s.crs, cleanupPlan(s.root, s.crs), {});
      expect([dry.blocked, dry.removed]).toEqual([true, []]);
      await expect(clean(s)).rejects.toThrow(RECORDS_UNREADABLE);
      expect(spared(s)).toEqual([true, true]);
    } finally {
      chmodSync(file, 0o600);
    }
  });

  test("a line of the builds that cannot be read keeps every file: it may be an activation", async () => {
    const s = made("clean-damaged");
    await built(s);
    appendFileSync(join(s.dir, controlPaths(s.dir).deploymentsFile), "{not a line\n");
    await expect(clean(s)).rejects.toThrow(RECORDS_UNREADABLE);
    expect(spared(s)).toEqual([true, true]);
  });

  test("a build activated while the cleanup was asking keeps every file", async () => {
    const s = made("clean-raced");
    const dep = await built(s);
    await rehearsed(s, dep);
    const done = clean(s, async () => {
      await activated(s, dep, mintId("cmd"));
      return false;
    });
    await expect(done).rejects.toThrow(RETIRE_INSTEAD);
    expect([spared(s), existsSync(s.dir)]).toEqual([[true, true], true]);
  });
});

test("a setup whose build was activated is not cancelled, and is told how to stop the harness", async () => {
  const s = made("cancel-activated");
  markActivated(s.root, s.crs, {});
  expect(() => cancelSession(s.root, s.crs)).toThrow("crewhaus daemon stop");
  expect(s.head().state).toBe("activated");
});

test("how a start went is kept with the activation, in closed words, until the next one", async () => {
  const s = made("start-kept");
  const start = { state: "not-started", why: "runs-this" } as const;
  const activation = (end: StepEnd) =>
    runMadeStep(s.root, s.crs, "activate", { cmd: mintId("cmd") }, async () => {
      markActivated(s.root, s.crs, {});
      return end;
    });
  await activation({ state: "succeeded", start });
  expect(builtView(s.root, s.head())?.start).toEqual(start);
  await activation({ state: "succeeded" });
  expect(builtView(s.root, s.head())?.start).toBeNull();
});

test("a step row never says what was built or asked: a stopped one is read under the lease", () => {
  const s = made("rows");
  transition(s.root, s.crs, "build", "working", { cmd: mintId("cmd") });
  underLease(s.root, s.crs, { what: "looking", state: "live" }, () => undefined);
  const [row] = readSteps(s.root, s.crs).slice(-1);
  expect(Object.keys(row ?? {}).sort()).toEqual(["at", "from", "step", "to"]);
});
