/**
 * What starts by itself runs the build a person activated: its kept copy is put back when a
 * later compile left another one in the bundle directory, and nothing is touched otherwise.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { specRevision } from "@crewhaus/ir/policy";
import { BUILD_NOT_ACTIVE_MESSAGE } from "./active-build";
import { ARTIFACTS_DIR, materializeBuild, needsInstall, retainBuild } from "./artifacts";
import { createPrepareRunner } from "./prepare";
import type { SpawnRequest } from "./process-ops";
import { readRunfile } from "./runfiles";
import { buildSpawnPlan } from "./spawn-contracts";
import { createHarnessSupervisor } from "./supervisor";
import { activateBuildForTest, createFakeClock, createFakeProcessOps } from "./testkit";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function put(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

const SPEC = "name: demo\ntarget: channel\n";
const PIN = "@crewhaus/demo-package";
const manifest = (version: string) => JSON.stringify({ dependencies: { [PIN]: version } });
const DIST = { entry: "dist/daemon.ts", bootInputs: [], shape: "channel" };

/** A harness whose build A is active, with A's packages installed. */
async function harness(opts: { readonly kept?: boolean; readonly settings?: object } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "chsup-kept-"));
  roots.push(dir);
  put(dir, "crewhaus.yaml", SPEC);
  if (opts.settings !== undefined) {
    put(dir, ".crewhaus/settings.json", JSON.stringify({ manager: opts.settings }));
  }
  put(dir, "dist/daemon.ts", "// A\n");
  put(dir, "dist/package.json", manifest("1.0.0"));
  installed(dir, "1.0.0");
  const { digest } = activateBuildForTest(dir, DIST.entry, { specHash: specRevision(SPEC) });
  if (opts.kept !== false) {
    expect(await retainBuild(dir, DIST)).toEqual({ kept: true, digest });
  }
  return { dir, digest };
}

const installed = (dir: string, version: string): void =>
  put(dir, `dist/node_modules/${PIN}/package.json`, JSON.stringify({ version }));

/** A later compile of another shape: another entry, an extra file, and A's entry gone. */
function compileB(dir: string, version = "1.0.0"): void {
  rmSync(join(dir, "dist/daemon.ts"));
  put(dir, "dist/agent.ts", "// B\n");
  put(dir, "dist/extra.ts", "// B's\n");
  put(dir, "dist/package.json", manifest(version));
  installed(dir, version);
}

const settled = async (done: () => boolean): Promise<void> => {
  for (let i = 0; i < 400 && !done(); i++) await new Promise((next) => setTimeout(next, 5));
};

/** A supervisor whose own steps (a compile, an install) end as `step` says. */
function supervise(dir: string, step: (argv: readonly string[]) => number = () => 0) {
  const clock = createFakeClock();
  const ops = createFakeProcessOps({ now: clock.now });
  const steps: string[][] = [];
  const stepOps = {
    ...ops,
    spawn: (request: SpawnRequest) => {
      steps.push([...request.argv]);
      const child = createFakeProcessOps();
      const spawned = child.spawn(request);
      child.last()?.exit(step(request.argv));
      return spawned;
    },
  };
  let seq = 0;
  const supervisor = createHarnessSupervisor({
    harnessDir: dir,
    target: "channel",
    ops,
    clock,
    plan: () =>
      buildSpawnPlan({ harnessDir: dir, target: "channel", processEnv: {}, ports: { port: 3000 } }),
    managerVersion: "0.9.0-test",
    newRunId: () => `run_${String(++seq).padStart(16, "0")}`,
    prepare: () =>
      createPrepareRunner({
        harnessDir: dir,
        target: "channel",
        ops: stepOps,
        env: {},
        crewhausBin: "/bin/crewhaus",
      }),
  });
  /** Crash the daemon, let its restart run, and answer how that ended. */
  const crash = async (): Promise<string> => {
    const before = ops.children.length;
    ops.last()?.exit(1);
    await settled(() => supervisor.snapshot().state !== "running");
    clock.advance(60_000);
    await settled(
      () => ops.children.length > before || supervisor.snapshot().refusal !== undefined,
    );
    await supervisor.idle();
    const { refusal, state } = supervisor.snapshot();
    return refusal?.message ?? state;
  };
  return { ops, steps, supervisor, crash };
}

describe("a restart after a crash", () => {
  test("runs the active build whatever a later compile left, and keeps that one", async () => {
    const { dir, digest } = await harness();
    const h = supervise(dir);
    expect((await h.supervisor.start()).ok).toBe(true);
    compileB(dir);
    expect(await h.crash()).toBe("running");
    expect(h.ops.children).toHaveLength(2);
    expect(h.ops.last()?.request.argv.join(" ")).toContain("daemon.ts");
    expect(readRunfile(dir)).toMatchObject({ artifactDigest: digest, entry: "daemon.ts" });
    expect(readFileSync(join(dir, "dist/daemon.ts"), "utf8")).toBe("// A\n");
    expect([
      existsSync(join(dir, "dist/agent.ts")),
      existsSync(join(dir, "dist/extra.ts")),
    ]).toEqual([false, false]);
    // B is kept, and A's own packages were there already: nothing was installed.
    expect(readdirSync(join(dir, ARTIFACTS_DIR)).filter((n) => n !== "lock")).toHaveLength(2);
    expect(h.steps).toEqual([]);
    h.supervisor.close();
  }, 20_000);

  test("with no bundle directory left at all, too", async () => {
    const { dir } = await harness();
    const h = supervise(dir);
    expect((await h.supervisor.start()).ok).toBe(true);
    rmSync(join(dir, "dist"), { recursive: true });
    expect(await h.crash()).toBe("running");
    expect(readFileSync(join(dir, "dist/daemon.ts"), "utf8")).toBe("// A\n");
    // Its packages went with the folder.
    expect(h.steps).toEqual([["bun", "install", "--cwd", join(dir, "dist")]]);
    h.supervisor.close();
  }, 20_000);

  test("installs only when it put files back whose packages are not there, once", async () => {
    const { dir } = await harness();
    const h = supervise(dir);
    expect((await h.supervisor.start()).ok).toBe(true);
    installed(dir, "9.9.9");
    // Its files are in place: whatever is installed, a restart changes nothing.
    expect(await h.crash()).toBe("running");
    expect(h.steps).toEqual([]);
    compileB(dir, "2.0.0");
    expect(await h.crash()).toBe("running");
    expect(h.steps).toEqual([["bun", "install", "--cwd", join(dir, "dist")]]);
    h.supervisor.close();
  }, 20_000);

  test("installs what the build was kept with, or nothing; without a lockfile it keeps the new one", async () => {
    const lock = (note: string) =>
      `{ "workspaces": { "": { "dependencies": { "${PIN}": "1.0.0" } } }, "note": "${note}" }\n`;
    const { dir, digest } = await harness();
    const kept = join(dir, ARTIFACTS_DIR, digest.slice("sha256:".length), "bun.lock");
    const h = supervise(dir, () => {
      put(dir, "dist/bun.lock", lock("written by the install"));
      return 0;
    });
    expect((await h.supervisor.start()).ok).toBe(true);
    // Another build's packages are installed, then it crashes: this one's were never recorded.
    compileB(dir, "2.0.0");
    expect(await h.crash()).toBe("running");
    h.supervisor.close();
    expect(h.steps).toEqual([["bun", "install", "--cwd", join(dir, "dist")]]);
    expect(readFileSync(kept, "utf8")).toBe(lock("written by the install"));
    // From now on it is that one or none, and a failed install is not tried another way.
    installed(dir, "1.0.0");
    const again = supervise(dir, () => 1);
    rmSync(join(dir, ".crewhaus/run/daemon.json"), { force: true });
    expect((await again.supervisor.start()).ok).toBe(true);
    compileB(dir, "2.0.0");
    rmSync(join(dir, "dist/bun.lock"));
    expect(await again.crash()).toContain("bun install --frozen-lockfile --cwd dist failed");
    expect(again.steps).toEqual([
      ["bun", "install", "--frozen-lockfile", "--cwd", join(dir, "dist")],
    ]);
    expect(readFileSync(join(dir, "dist/bun.lock"), "utf8")).toBe(lock("written by the install"));
  });

  test("installs again where another lockfile was, though every named package is there", async () => {
    const lock = (note: string) =>
      `{ "workspaces": { "": { "dependencies": { "${PIN}": "1.0.0" } } }, "note": "${note}" }\n`;
    for (const other of [lock("another"), undefined, lock("its own")]) {
      const { dir, digest } = await harness({ kept: false });
      put(dir, "dist/bun.lock", lock("its own"));
      const kept = await retainBuild(dir, { entry: "dist/daemon.ts", shape: "channel" });
      expect(kept).toMatchObject({ kept: true, digest });
      compileB(dir);
      rmSync(join(dir, "dist/bun.lock"));
      if (other !== undefined) put(dir, "dist/bun.lock", other);
      const steps = other === lock("its own") ? 0 : 1;
      for (const attempt of [1, 2]) {
        const h = supervise(dir, () => (attempt === 1 ? 1 : 0));
        const started = await h.supervisor.startAfterReboot();
        expect([other, attempt, started.ok]).toEqual([
          other,
          attempt,
          steps === 0 || attempt === 2,
        ]);
        const install = ["bun", "install", "--frozen-lockfile", "--cwd", join(dir, "dist")];
        expect([other, attempt, h.steps]).toEqual([other, attempt, new Array(steps).fill(install)]);
        expect(readFileSync(join(dir, "dist/bun.lock"), "utf8")).toBe(lock("its own"));
        h.supervisor.close();
        rmSync(join(dir, ".crewhaus/run/daemon.json"), { force: true });
      }
      expect(needsInstall(dir, digest, join(dir, "dist"))).toBe(false);
    }
  }, 20_000);

  test("stays stopped when that install fails", async () => {
    const { dir } = await harness();
    const h = supervise(dir, () => 1);
    expect((await h.supervisor.start()).ok).toBe(true);
    compileB(dir, "2.0.0");
    expect(await h.crash()).toContain("bun install --cwd dist failed");
    expect([h.ops.children.length, h.supervisor.snapshot().state]).toEqual([1, "stopped"]);
    h.supervisor.close();
  }, 20_000);

  test("an install that is still owed is done by the next start, however the last one ended", async () => {
    const { dir } = await harness();
    compileB(dir, "2.0.0");
    // The files are back, and the install fails: each start after it tries again, or refuses.
    for (const attempt of [1, 2]) {
      const h = supervise(dir, () => 1);
      const answer = await h.supervisor.startAfterReboot();
      expect([attempt, answer.ok]).toEqual([attempt, false]);
      expect(JSON.stringify(answer)).toContain("bun install --cwd dist failed");
      expect([attempt, h.steps, h.ops.children.length]).toEqual([
        attempt,
        [["bun", "install", "--cwd", join(dir, "dist")]],
        0,
      ]);
      expect(readFileSync(join(dir, "dist/daemon.ts"), "utf8")).toBe("// A\n");
      h.supervisor.close();
    }
    const good = supervise(dir, () => {
      installed(dir, "1.0.0");
      return 0;
    });
    expect((await good.supervisor.startAfterReboot()).ok).toBe(true);
    expect(good.steps).toHaveLength(1);
    good.supervisor.close();
    // Nothing is owed any more: a start that changes no file installs nothing.
    installed(dir, "9.9.9");
    rmSync(join(dir, ".crewhaus/run/daemon.json"), { force: true });
    const after = supervise(dir);
    expect((await after.supervisor.startAfterReboot()).ok).toBe(true);
    expect(after.steps).toEqual([]);
    after.supervisor.close();
  }, 20_000);

  test("one that failed once the named package was there is run again, whatever is put back next", async () => {
    const { dir, digest } = await harness();
    /** As Bun ends when a package below the named one cannot be had. */
    const half = (argv: readonly string[]): number => {
      if (argv[1] === "install") installed(dir, "1.0.0");
      return 1;
    };
    const install = ["bun", "install", "--cwd", join(dir, "dist")];
    compileB(dir, "2.0.0");
    for (const attempt of [1, 2, 3]) {
      if (attempt === 3) {
        // Another build that names the same version is put in its place, and this one back.
        compileB(dir, "1.0.0");
      }
      const h = supervise(dir, half);
      expect([attempt, (await h.supervisor.startAfterReboot()).ok]).toEqual([attempt, false]);
      expect([attempt, h.steps, h.ops.children.length]).toEqual([attempt, [install], 0]);
      h.supervisor.close();
    }
    expect(needsInstall(dir, digest, join(dir, "dist"))).toBe(true);
    const good = supervise(dir);
    expect((await good.supervisor.startAfterReboot()).ok).toBe(true);
    expect(good.steps).toEqual([install]);
    good.supervisor.close();
    rmSync(join(dir, ".crewhaus/run/daemon.json"), { force: true });
    const after = supervise(dir);
    expect((await after.supervisor.startAfterReboot()).ok).toBe(true);
    expect(after.steps).toEqual([]);
    after.supervisor.close();
  }, 20_000);

  test("one that stopped between the files and their install is completed, by autoCompile too", async () => {
    for (const settings of [undefined, { autoCompile: true }]) {
      const { dir, digest } = await harness(settings === undefined ? {} : { settings });
      compileB(dir, "2.0.0");
      expect(await materializeBuild(dir, digest)).toMatchObject({ state: "restored" });
      const h = supervise(dir, () => {
        installed(dir, "1.0.0");
        return 0;
      });
      const started =
        settings === undefined ? await h.supervisor.startAfterReboot() : await h.supervisor.start();
      expect([settings, started.ok, h.steps]).toEqual([
        settings,
        true,
        [["bun", "install", "--cwd", join(dir, "dist")]],
      ]);
      h.supervisor.close();
    }
  }, 20_000);

  test("of a build in place needs no kept copy, and with none another build stays stopped", async () => {
    const { dir } = await harness({ kept: false });
    const h = supervise(dir);
    expect((await h.supervisor.start()).ok).toBe(true);
    expect(await h.crash()).toBe("running");
    put(dir, "dist/daemon.ts", "// changed\n");
    expect(await h.crash()).toBe(BUILD_NOT_ACTIVE_MESSAGE);
    expect([h.ops.children.length, h.supervisor.snapshot().state]).toEqual([2, "stopped"]);
    expect(readFileSync(join(dir, "dist/daemon.ts"), "utf8")).toBe("// changed\n");
    h.supervisor.close();
  }, 20_000);

  test("stays stopped, saying why, when its kept copy was changed", async () => {
    const { dir, digest } = await harness();
    const h = supervise(dir);
    expect((await h.supervisor.start()).ok).toBe(true);
    const place = join(dir, ARTIFACTS_DIR, digest.slice("sha256:".length));
    put(place, "files/dist/daemon.ts", "// planted\n");
    compileB(dir);
    expect(await h.crash()).toBe(
      "The kept copy of this build can't be used: dist/daemon.ts changed.",
    );
    expect(h.ops.children).toHaveLength(1);
    expect(readFileSync(join(dir, "dist/agent.ts"), "utf8")).toBe("// B\n");
    h.supervisor.close();
  }, 20_000);

  test("a start after a reboot does the same, and leaves a daemon that is up alone", async () => {
    const { dir } = await harness();
    compileB(dir);
    const h = supervise(dir);
    expect((await h.supervisor.startAfterReboot()).ok).toBe(true);
    expect(h.ops.last()?.request.argv.join(" ")).toContain("daemon.ts");
    // Another manager finds that daemon up, and changes nothing below it.
    compileB(dir);
    const other = createHarnessSupervisor({
      harnessDir: dir,
      target: "channel",
      ops: h.ops,
      clock: createFakeClock(),
      plan: () =>
        buildSpawnPlan({ harnessDir: dir, target: "cli", processEnv: {}, crewhausBin: undefined }),
    });
    expect(await other.startAfterReboot()).toMatchObject({ ok: false, reason: "already-running" });
    expect(readFileSync(join(dir, "dist/agent.ts"), "utf8")).toBe("// B\n");
    other.close();
    h.supervisor.close();
  }, 20_000);
});

describe("manager.autoCompile", () => {
  test("puts the kept build back and compiles nothing; with no copy it compiles once", async () => {
    for (const kept of [true, false]) {
      const { dir } = await harness({ kept, settings: { autoCompile: true } });
      // The compile of a harness with no copy brings A back, as a real one would.
      const h = supervise(dir, (argv) => {
        if (argv[1] === "compile") put(dir, "dist/daemon.ts", "// A\n");
        return 0;
      });
      put(dir, "dist/daemon.ts", "// changed\n");
      expect([kept, (await h.supervisor.start()).ok]).toEqual([kept, true]);
      const compiles = h.steps.filter((argv) => argv[1] === "compile");
      expect([kept, compiles.length]).toEqual([kept, kept ? 0 : 1]);
      expect(readFileSync(join(dir, "dist/daemon.ts"), "utf8")).toBe("// A\n");
      h.supervisor.close();
    }
  }, 20_000);

  test("an install after its own compile that failed is run again too, with a build active or none", async () => {
    for (const active of [true, false]) {
      const { dir } = await harness({ kept: false, settings: { autoCompile: true } });
      if (!active) rmSync(join(dir, ".crewhaus/run/control/deployments.jsonl"));
      const failing = (argv: readonly string[]): number => {
        if (argv[1] !== "compile") return 1;
        put(dir, "dist/daemon.ts", active ? "// A\n" : "// new\n");
        return 0;
      };
      put(dir, "dist/daemon.ts", "// changed\n");
      const past = new Date(Date.now() - 60_000);
      utimesSync(join(dir, "dist/daemon.ts"), past, past);
      for (const attempt of [1, 2]) {
        const h = supervise(dir, failing);
        expect([active, attempt, (await h.supervisor.start()).ok]).toEqual([
          active,
          attempt,
          false,
        ]);
        const ran = h.steps.map((argv) => argv[1]);
        expect([active, attempt, ran.at(-1), h.ops.children.length]).toEqual([
          active,
          attempt,
          "install",
          0,
        ]);
        h.supervisor.close();
      }
    }
  }, 20_000);

  test("with a saved edit that is not active, runs the active build all the same", async () => {
    const { dir } = await harness({ settings: { autoCompile: true } });
    put(dir, "crewhaus.yaml", `${SPEC}# edited\n`);
    put(dir, "dist/daemon.ts", "// the edit's build\n");
    const h = supervise(dir);
    expect((await h.supervisor.start()).ok).toBe(true);
    expect(readFileSync(join(dir, "dist/daemon.ts"), "utf8")).toBe("// A\n");
    expect(h.steps).toEqual([]);
    h.supervisor.close();
  }, 20_000);

  test("a restart decides before it stops: a kept copy that can be used goes on, one that cannot refuses", async () => {
    const { dir } = await harness({ settings: { autoCompile: true } });
    const h = supervise(dir);
    expect((await h.supervisor.start()).ok).toBe(true);
    put(dir, "dist/daemon.ts", "// changed\n");
    put(dir, "package.json", "{}");
    const why = "package.json changed since this build. Put it back, or build again.";
    expect(await h.supervisor.restart()).toMatchObject({
      ok: false,
      reason: "build-not-active",
      message: why,
      kept: true,
    });
    expect([h.ops.children.length, h.ops.last()?.alive]).toEqual([1, true]);
    expect(readFileSync(join(dir, "dist/daemon.ts"), "utf8")).toBe("// changed\n");
    rmSync(join(dir, "package.json"));
    expect(await h.supervisor.restart()).toMatchObject({ ok: true });
    expect(h.ops.children).toHaveLength(2);
    expect(readFileSync(join(dir, "dist/daemon.ts"), "utf8")).toBe("// A\n");
    h.supervisor.close();
  }, 20_000);
});
