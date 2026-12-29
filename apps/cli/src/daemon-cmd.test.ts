/**
 * `crewhaus daemon` — the terminal head of the supervision state tree.
 *
 * Everything here runs against an injected `ProcessOps` and clock, so no
 * daemon is ever spawned: the point of these tests is the WIRING (does the
 * verb resolve the right harness, gate the right spawn, read the right
 * scrubbed capture, speak the right control call), not the supervision
 * machinery, which `@crewhaus/harness-supervisor` proves in its own suite.
 *
 * The load-bearing claim under test is the covenant: a daemon started here
 * leaves exactly the harness-local state (`.crewhaus/run/`) the Hangar
 * console adopts, and vice versa.
 */
import { describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ensureAccessSetUp, localActorOf, openAccess } from "@crewhaus/access-control";
import { mintId } from "@crewhaus/control-contract";
import {
  append,
  casAppend,
  controlPaths,
  deploymentsLedger,
  foldStates,
  readDeployments,
} from "@crewhaus/control-records";
import { commandsLedgerOf, currentLocalIdentity } from "@crewhaus/control-service";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import type { Clock, ProcessOps, SpawnRequest, SpawnedProcess } from "@crewhaus/harness-supervisor";
import { hashSpecSource } from "@crewhaus/harness-supervisor";
import { homeSpawnEnv } from "@crewhaus/harness-supervisor/job-kinds";
import { createFileBackedRegistry } from "@crewhaus/spec-registry";
import { PLANTED, PLANTED_TEXT, noneRaw, rawMarks } from "./__fixtures__/display-controls";
import { registryPinFreshness, runDaemonCommand, supervisorFor } from "./daemon-cmd";

// --- seams -----------------------------------------------------------------

type FakeChild = {
  pid: number;
  request: SpawnRequest;
  signals: string[];
  /** Monotonic order this child was FIRST signalled, so a test can assert
   *  the order a walk stopped a fleet in rather than the order it spawned it. */
  signalSeq?: number;
  exit(code: number | null, signal?: string | null): void;
  writeLog(text: string): void;
};

type FakeOps = ProcessOps & { children: FakeChild[]; last(): FakeChild | undefined };

function fakeOps(now: () => number): FakeOps {
  let nextPid = 9_001;
  let signalSeq = 0;
  const children: FakeChild[] = [];
  const live = new Map<number, { startTimeMs: number; commandLine: string }>();
  const childFor = (pid: number): FakeChild | undefined => children.find((c) => c.pid === pid);
  return {
    children,
    last: () => children[children.length - 1],
    spawn: (request) => {
      const pid = nextPid;
      nextPid += 1;
      let settle: (v: { code: number | null; signal: string | null }) => void = () => {};
      const exited = new Promise<{ code: number | null; signal: string | null }>((r) => {
        settle = r;
      });
      const logPath = request.stdio.mode === "file" ? request.stdio.path : undefined;
      const child: FakeChild = {
        pid,
        request,
        signals: [],
        exit: (code, signal = null) => {
          live.delete(pid);
          settle({ code, signal });
        },
        writeLog: (text) => {
          if (logPath !== undefined) appendFileSync(logPath, text);
        },
      };
      children.push(child);
      live.set(pid, { startTimeMs: now(), commandLine: request.argv.join(" ") });
      return {
        pid,
        exited,
        write: () => {},
        closeStdin: () => {},
        unref: () => {},
      } as SpawnedProcess;
    },
    isAlive: (pid) => live.has(pid),
    startTimeMs: (pid) => live.get(pid)?.startTimeMs,
    commandLine: (pid) => live.get(pid)?.commandLine,
    terminate: (pid) => {
      const child = childFor(pid);
      if (child !== undefined && child.signalSeq === undefined) child.signalSeq = ++signalSeq;
      child?.signals.push("SIGTERM");
      child?.exit(null, "SIGTERM");
    },
    forceKill: (pid) => {
      const child = childFor(pid);
      if (child !== undefined && child.signalSeq === undefined) child.signalSeq = ++signalSeq;
      child?.signals.push("SIGKILL");
      child?.exit(null, "SIGKILL");
    },
  };
}

type Fixture = {
  readonly dir: string;
  readonly ops: FakeOps;
  readonly opts: {
    env: Record<string, string | undefined>;
    ops: ProcessOps;
    cwd: string;
    /** Pinned so the HM-188 win32 notice cannot prepend a line to the output
     *  these tests assert on when the suite runs on Windows. The notice has
     *  its own test, which injects `win32`. */
  };
  cleanup(): void;
};

/** A compiled channel harness whose spec parses — so a preflight refusal in
 *  these tests is the channel-secret boot gate, not a spec lint. */
function fixture(specLines?: readonly string[]): Fixture {
  const root = mkdtempSync(join(tmpdir(), "daemon-cmd-"));
  const dir = join(root, "harness");
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "dist", "daemon.ts"), "// compiled bundle\n");
  const spec = specLines ?? [
    "name: daemon-fixture",
    "target: channel",
    "agent:",
    "  model: anthropic/claude-sonnet-4",
    "  instructions: |",
    "    You are a fixture.",
    "routing:",
    "  sessionKey: channel",
  ];
  writeFileSync(join(dir, "crewhaus.yaml"), `${spec.join("\n")}\n`);
  // The REAL clock on purpose. An ADOPTED run is not ours to await — the
  // supervisor never held its exit promise — so its exit is noticed by the
  // log pump's liveness poll, which is a timer. A frozen clock would hang
  // every `stop`/`drain`/`restart` here, and the thing under test is the
  // wiring, not the backoff arithmetic (the supervisor's own suite owns
  // that, with its own controllable clock).
  const ops = fakeOps(() => Date.now());
  return {
    dir,
    ops,
    opts: {
      // A temp registry root so nothing here touches the real ~/.crewhaus.
      env: {
        CREWHAUS_REGISTRY_ROOT: join(root, "registry"),
        CREWHAUS_NO_REGISTRY: "1",
        HOME: root,
      },
      ops,
      cwd: dir,
      // This computer, as a test says it is: status never probes the real one here.
      hostFacts: () => ({ platform: "linux" as const, sleeps: false, lingering: false }),
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** A compiled crew harness — the shape whose INPUT is a document. */
function crewFixture(): Fixture {
  return fixture([
    "name: crew-fixture",
    "target: crew",
    "agent:",
    "  model: anthropic/claude-sonnet-4",
    "  instructions: |",
    "    You are a fixture.",
  ]);
}

type GroupFixture = {
  readonly ops: FakeOps;
  readonly opts: { env: Record<string, string | undefined>; ops: ProcessOps; cwd: string };
  dirOf(name: string): string;
  /** Member names in the order their daemons were SPAWNED. */
  spawnedNames(): string[];
  /** Member names in the order they were SIGNALLED. */
  signalledNames(): string[];
  cleanup(): void;
};

/**
 * A three-member fleet with a declared boot order, registered in a temp
 * registry: secretary first (everyone mounts its door), archivist second
 * (owns the shared space), chief last (it supervises the rest).
 *
 * Deliberately REGISTERED in the opposite order, so a walk that happens to
 * follow registry insertion order fails the test.
 */
function groupFixture(options: { withCli?: boolean; adopt?: boolean } = {}): GroupFixture {
  const root = mkdtempSync(join(tmpdir(), "daemon-group-"));
  const registryRoot = join(root, "registry");
  const ops = fakeOps(() => Date.now());
  const dirs = new Map<string, string>();

  const member = (name: string, target: string, order: number | undefined): void => {
    const dir = join(root, name);
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", target === "cli" ? "agent.ts" : "daemon.ts"), "// bundle\n");
    writeFileSync(
      join(dir, "crewhaus.yaml"),
      [
        `name: ${name}`,
        `target: ${target}`,
        "agent:",
        "  model: anthropic/claude-sonnet-4",
        "  instructions: |",
        "    A fixture.",
      ].join("\n"),
    );
    dirs.set(name, dir);
    const reg = openHangarRegistry({ root: registryRoot, env: {} });
    reg.upsert({ dir, specName: name, target, origin: "manual", originDetail: "test" });
    // A group start runs the members adopted on this machine.
    if (options.adopt !== false) reg.adopt(dir, `local:#${"0".repeat(64)}`);
    reg.addGroup({ name: "crew" });
    reg.setGroups(dir, ["crew"]);
    if (order !== undefined) reg.setGroupOrder(dir, "crew", order);
  };
  member("chief", "channel", 3);
  member("archivist", "channel", 2);
  member("secretary", "channel", 1);
  if (options.withCli === true) member("scratch", "cli", 4);

  const nameOf = (path: string): string =>
    [...dirs.entries()].find(([, dir]) => path.startsWith(dir))?.[0] ?? path;

  return {
    ops,
    opts: { env: { CREWHAUS_REGISTRY_ROOT: registryRoot }, ops, cwd: root },
    dirOf: (name) => dirs.get(name) as string,
    spawnedNames: () => ops.children.map((c) => nameOf(c.request.cwd)),
    signalledNames: () =>
      ops.children
        .filter((c) => c.signalSeq !== undefined)
        .sort((a, b) => (a.signalSeq as number) - (b.signalSeq as number))
        .map((c) => nameOf(c.request.cwd)),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/**
 * What a control-serving daemon writes at bind: the announcement on stdout
 * (the ONLY place a kernel-assigned port exists) plus the 0600 token file it
 * mints at the same moment. Written directly rather than compiled, because
 * the thing under test is the CLI's wiring, not the daemon emitter.
 */
function announceControl(f: Fixture, port: number): void {
  f.ops
    .last()
    ?.writeLog(
      `[control] crewhaus.control.v1 listening on http://127.0.0.1:${port} (token: .crewhaus/run/control-token)\n`,
    );
  // Built from parts: this repo's push protection rejects realistic secret
  // literals, and a fixture never needs one.
  const token = ["ctl", "fixture", "token"].join("-");
  writeFileSync(join(f.dir, ".crewhaus", "run", "control-token"), `${token}\n`, { mode: 0o600 });
}

/** A `fetch` that records the URLs it was asked for and answers `body`. */
function spyFetch(seen: string[], body: unknown, onCall?: () => void): typeof fetch {
  return (async (input: string | URL | Request) => {
    seen.push(String(input));
    onCall?.();
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

// --- tests -----------------------------------------------------------------

describe("crewhaus daemon", () => {
  test("--help lists every verb and says these drive the supervisor directly", async () => {
    const out = await runDaemonCommand(["--help"]);
    expect(out.exitCode).toBe(0);
    const text = out.lines.join("\n");
    for (const verb of ["start", "stop", "restart", "status", "logs", "wake", "drain"]) {
      expect(text).toContain(`crewhaus daemon ${verb}`);
    }
    expect(text).toContain("with no Hangar console running");
  });

  test("an unknown verb throws a plain Error (the entry file routes it through die())", async () => {
    await expect(runDaemonCommand(["frobnicate"])).rejects.toThrow(/unknown daemon verb/);
  });

  test("HM-188: every other platform is told nothing", async () => {
    const f = fixture();
    try {
      for (const platform of ["darwin", "linux"]) {
        const started = await runDaemonCommand(["restart", "--no-preflight"], {
          ...f.opts,
          platform,
        });
        expect(started.lines.join("\n")).not.toContain("UNVERIFIED");
      }
    } finally {
      f.cleanup();
    }
  });

  test("start spawns, writes the runfile the console adopts, and refuses a second start", async () => {
    const f = fixture();
    try {
      const started = await runDaemonCommand(["start", "--no-preflight"], f.opts);
      expect(started.exitCode).toBe(0);
      expect(started.lines[0]).toContain("started run_");
      expect(f.ops.children.length).toBe(1);

      // The harness-local state the OTHER head reads. This file is the whole
      // "one state tree, two heads" covenant.
      const runfile = JSON.parse(
        readFileSync(join(f.dir, ".crewhaus", "run", "daemon.json"), "utf8"),
      );
      expect(runfile.pid).toBe(f.ops.last()?.pid);
      expect(typeof runfile.argvFingerprint).toBe("string");

      const again = await runDaemonCommand(["start", "--no-preflight"], f.opts);
      expect(again.exitCode).toBe(55);
      expect(again.lines[0]).toContain("already running");
      expect(f.ops.children.length).toBe(1);
    } finally {
      f.cleanup();
    }
  });

  test("the control port is stamped in the ENV as 0 and the token never enters argv", async () => {
    const f = fixture();
    try {
      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      const request = f.ops.last()?.request;
      expect(request?.env["CREWHAUS_CONTROL_PORT"]).toBe("0");
      // Omitting the token is what makes the daemon MINT a fresh one each
      // boot — a token left by a dead daemon must not authenticate against
      // its replacement.
      expect(request?.env["CREWHAUS_CONTROL_TOKEN"]).toBeUndefined();
      expect(request?.argv.join(" ")).not.toContain("TOKEN");
      // …and cwd is the harness ROOT, never the bundle dir.
      expect(request?.cwd).toBe(f.dir);
    } finally {
      f.cleanup();
    }
  });

  test("a preflight refusal names the unforceable finding and --force cannot clear it", async () => {
    const f = fixture([
      "name: daemon-fixture",
      "target: channel",
      "agent:",
      "  model: anthropic/claude-sonnet-4",
      "  instructions: |",
      "    You are a fixture.",
      "routing:",
      "  sessionKey: channel",
      "channels:",
      "  slack:",
      "    botToken: $DAEMON_TEST_SLACK_BOT_TOKEN",
      "    signingSecret: $DAEMON_TEST_SLACK_SIGNING_SECRET",
    ]);
    try {
      const refused = await runDaemonCommand(["start"], f.opts);
      expect(refused.exitCode).toBe(55);
      const text = refused.lines.join("\n");
      expect(text).toContain("preflight refused the spawn");
      expect(text).toContain("cannot be overridden");
      expect(f.ops.children.length).toBe(0);

      const forced = await runDaemonCommand(["start", "--force"], f.opts);
      expect(forced.exitCode).toBe(55);
      expect(forced.lines.join("\n")).toContain("cannot be overridden");
      // The refusal REPLACED the spawn — it did not precede one.
      expect(f.ops.children.length).toBe(0);
    } finally {
      f.cleanup();
    }
  });

  test("an acknowledgement clears one start and the next start asks again", async () => {
    const f = fixture();
    try {
      const opts = { ...f.opts, env: { ...f.opts.env, HOME: f.dir } };
      const refused = await runDaemonCommand(["start"], opts);
      expect(refused.exitCode).toBe(55);
      expect(refused.lines.join("\n")).toContain("holds the home directory");
      expect(f.ops.children.length).toBe(0);

      // The fixture's spec has a blocking finding of its own, so the id clears
      // this line and the refusal stands on the other one.
      const acked = await runDaemonCommand(["start", "--ack", "workspace.holds-home"], opts);
      expect(acked.exitCode).toBe(55);
      expect(acked.lines.join("\n")).toContain("preflight refused the spawn");
      expect(acked.lines.join("\n")).not.toContain("holds the home directory");
      expect(f.ops.children.length).toBe(0);

      const forced = await runDaemonCommand(["start", "--force"], opts);
      expect(forced.exitCode).toBe(0);
      expect(f.ops.children.length).toBe(1);

      f.ops.last()?.exit(0);
      const next = await runDaemonCommand(["start"], opts);
      expect(next.exitCode).toBe(55);
      expect(next.lines.join("\n")).toContain("holds the home directory");
      expect(f.ops.children.length).toBe(1);
    } finally {
      f.cleanup();
    }
  });

  test("a restart that would be refused leaves the daemon running and says so", async () => {
    const f = fixture();
    try {
      const opts = { ...f.opts, env: { ...f.opts.env, HOME: f.dir } };
      expect((await runDaemonCommand(["start", "--force"], opts)).exitCode).toBe(0);
      const child = f.ops.last();
      const refused = await runDaemonCommand(["restart"], opts);
      expect(refused.exitCode).toBe(55);
      expect(refused.lines[0]).toStartWith(
        "daemon-fixture: not restarted, it keeps running — preflight refused: ",
      );
      expect(refused.lines.join("\n")).toContain("holds the home directory");
      expect(child?.signals).toEqual([]);
      expect(f.ops.children.length).toBe(1);
      // With the start's own flags it goes ahead.
      const restarted = await runDaemonCommand(["restart", "--force"], opts);
      expect(restarted.exitCode).toBe(0);
      expect(child?.signals).toEqual(["SIGTERM"]);
      expect(f.ops.children.length).toBe(2);
    } finally {
      f.cleanup();
    }
  });

  test("stop adopts a daemon this process did not spawn, then signals it", async () => {
    const f = fixture();
    try {
      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      const pid = f.ops.last()?.pid;

      // A FRESH command invocation: no in-memory supervisor knows this pid,
      // so `stop` has to adopt off the runfile first.
      const stopped = await runDaemonCommand(["stop"], f.opts);
      expect(stopped.exitCode).toBe(0);
      expect(stopped.lines[0]).toContain("stopped");
      expect(f.ops.children.find((c) => c.pid === pid)?.signals).toEqual(["SIGTERM"]);
    } finally {
      f.cleanup();
    }
  });

  test("stop with no runfile is a no-op that says so, not an error", async () => {
    const f = fixture();
    try {
      const out = await runDaemonCommand(["stop"], f.opts);
      expect(out.exitCode).toBe(0);
      expect(out.lines[0]).toContain("not running");
    } finally {
      f.cleanup();
    }
  });

  test("status reports liveness, the control port, recent runs, and the CLI twin", async () => {
    const f = fixture();
    try {
      const cold = await runDaemonCommand(["status"], f.opts);
      expect(cold.lines[0]).toContain("not running (no runfile)");
      expect(cold.lines.join("\n")).toContain("would run:");

      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      const hot = await runDaemonCommand(["status"], f.opts);
      expect(hot.lines[0]).toContain("running · pid");
      // No announcement has been pumped yet, so it must say so rather than
      // imply wake/drain will work.
      expect(hot.lines.join("\n")).toContain("control: none recorded");
    } finally {
      f.cleanup();
    }
  });

  test("status says where the harness runs, with the command that changes each line", async () => {
    const f = fixture();
    try {
      const out = await runDaemonCommand(["status"], f.opts);
      const text = out.lines.join("\n");
      expect(text).toContain("  where it runs:");
      expect(text).toContain("    Keeps running when you close Home.");
      expect(text).toContain("    Won't restart after a reboot. (crewhaus hangar install)");
      const json = JSON.parse(
        (await runDaemonCommand(["status", "--json"], f.opts)).lines.join("\n"),
      ) as { availability: Array<{ id: string }> };
      expect(json.availability.map((s) => s.id)).toEqual([
        "keeps-running",
        "no-restart-after-reboot",
      ]);
    } finally {
      f.cleanup();
    }
  });

  test("status --json is machine-readable and carries the same facts", async () => {
    const f = fixture();
    try {
      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      const out = await runDaemonCommand(["status", "--json"], f.opts);
      const parsed = JSON.parse(out.lines.join("\n")) as Record<string, unknown>;
      expect(parsed["running"]).toBe(true);
      expect(parsed["runClass"]).toBe("daemon");
      expect(parsed["target"]).toBe("channel");
      expect(parsed["controlPort"]).toBe(null);
      expect(Array.isArray(parsed["recentRuns"])).toBe(true);
    } finally {
      f.cleanup();
    }
  });

  test("status names the SHARED env files a fleet member reads, and where they resolved", async () => {
    const f = fixture();
    try {
      // The fleet layout the declaration exists for: one `.env` beside the
      // harness dir, declared rather than symlinked.
      const fleetRoot = join(f.dir, "..");
      writeFileSync(join(fleetRoot, ".env"), "SHARED_KEY=x\n");
      mkdirSync(join(f.dir, ".crewhaus"), { recursive: true });
      writeFileSync(
        join(f.dir, ".crewhaus", "settings.json"),
        JSON.stringify({ manager: { envFiles: ["../.env"] } }),
      );
      writeFileSync(join(f.dir, ".env"), "LOCAL_KEY=y\n");

      const out = await runDaemonCommand(["status"], f.opts);
      const text = out.lines.join("\n");
      expect(text).toContain("env files (lowest precedence first");
      expect(text).toContain("../.env →");
      expect(text).toContain("[shared]");
      expect(text).toContain("  .env");
      // A file list, never a value — status is piped and screen-shared.
      expect(text).not.toContain("SHARED_KEY");

      const json = JSON.parse(
        (await runDaemonCommand(["status", "--json"], f.opts)).lines.join("\n"),
      ) as { envFiles: Array<{ declaredAs: string; scope: string; present: boolean }> };
      expect(json.envFiles.map((r) => [r.declaredAs, r.scope, r.present])).toEqual([
        ["../.env", "shared", true],
        [".env", "harness", true],
      ]);
    } finally {
      f.cleanup();
    }
  });

  test("--group starts every member in boot order, and stop reverses it", async () => {
    const g = groupFixture();
    try {
      const started = await runDaemonCommand(
        ["start", "--group", "crew", "--no-preflight"],
        g.opts,
      );
      expect(started.exitCode).toBe(0);
      // secretary (1) → archivist (2) → chief (3): the dependency order the
      // group declares, not registry insertion order (which is reversed).
      expect(g.spawnedNames()).toEqual(["secretary", "archivist", "chief"]);
      expect(started.lines.join("\n")).toContain("start 3 member(s): 3 ok, 0 failed");

      const stopped = await runDaemonCommand(["stop", "--group", "crew"], g.opts);
      expect(stopped.exitCode).toBe(0);
      expect(g.signalledNames()).toEqual(["chief", "archivist", "secretary"]);
    } finally {
      g.cleanup();
    }
  });

  test("a group start skips a member not adopted here, and starts it once adopted", async () => {
    const g = groupFixture({ adopt: false });
    try {
      const out = await runDaemonCommand(["start", "--group", "crew", "--no-preflight"], g.opts);
      expect(out.lines.join("\n")).toContain(
        "not adopted on this machine — crewhaus harness adopt",
      );
      expect(g.spawnedNames()).toEqual([]);
      const reg = openHangarRegistry({
        root: join(dirname(g.dirOf("chief")), "registry"),
        env: {},
      });
      reg.adopt(g.dirOf("chief"), `local:#${"0".repeat(64)}`);
      await runDaemonCommand(["start", "--group", "crew", "--no-preflight"], g.opts);
      expect(g.spawnedNames()).toEqual(["chief"]);
    } finally {
      g.cleanup();
    }
  });

  test("a group member whose build is not the active one is refused; a single start records it", async () => {
    const g = groupFixture();
    try {
      // The first start records and activates what is there.
      await runDaemonCommand(["start", "--no-preflight"], { ...g.opts, cwd: g.dirOf("chief") });
      await runDaemonCommand(["stop"], { ...g.opts, cwd: g.dirOf("chief") });
      writeFileSync(join(g.dirOf("chief"), "dist", "daemon.ts"), "// recompiled\n");
      const group = await runDaemonCommand(["start", "--group", "crew", "--no-preflight"], g.opts);
      expect(group.lines.join("\n")).toContain("isn't the active deployment");
      const before = g.spawnedNames().filter((n) => n === "chief").length;
      const single = await runDaemonCommand(["start", "--no-preflight"], {
        ...g.opts,
        cwd: g.dirOf("chief"),
      });
      expect(single.exitCode).toBe(0);
      expect(g.spawnedNames().filter((n) => n === "chief").length).toBe(before + 1);
    } finally {
      g.cleanup();
    }
  });

  test("a member that refuses does not strand the ones behind it, and the walk exits 1", async () => {
    const g = groupFixture();
    try {
      // The middle member is already running, so its start refuses.
      await runDaemonCommand(["start", "--no-preflight"], {
        ...g.opts,
        cwd: g.dirOf("archivist"),
      });
      const out = await runDaemonCommand(["start", "--group", "crew", "--no-preflight"], g.opts);
      expect(out.exitCode).toBe(1);
      const text = out.lines.join("\n");
      expect(text).toContain("already running");
      expect(text).toContain("start 3 member(s): 2 ok, 1 failed");
      expect(text).toContain("failed: archivist");
      // The member AFTER the refusal still started.
      expect(g.spawnedNames()).toContain("chief");
    } finally {
      g.cleanup();
    }
  });

  test("shapes with no daemon are skipped WITH A NOTE, never silently dropped", async () => {
    const g = groupFixture({ withCli: true });
    try {
      const out = await runDaemonCommand(["start", "--group", "crew", "--no-preflight"], g.opts);
      const text = out.lines.join("\n");
      expect(text).toContain("skipped — cli is the interactive class");
      expect(text).toContain("1 skipped");
      // A skip is not a failure.
      expect(out.exitCode).toBe(0);
      expect(g.spawnedNames()).not.toContain("scratch");
    } finally {
      g.cleanup();
    }
  });

  test("--group refuses alongside a harness argument, and names unknown groups", async () => {
    const g = groupFixture();
    try {
      await expect(
        runDaemonCommand(["start", "--group", "crew", g.dirOf("chief")], g.opts),
      ).rejects.toThrow(/mutually exclusive/);
      await expect(runDaemonCommand(["start", "--group", "nope"], g.opts)).rejects.toThrow(
        /has no members.*known groups: crew/s,
      );
    } finally {
      g.cleanup();
    }
  });

  test("flags ride along to each member, even one whose value equals the group name", async () => {
    const g = groupFixture();
    try {
      // `--ack crew` would be eaten by a naive argv string-filter.
      const out = await runDaemonCommand(
        ["start", "--group", "crew", "--no-preflight", "--ack", "crew"],
        g.opts,
      );
      expect(out.exitCode).toBe(0);
      expect(g.spawnedNames()).toHaveLength(3);
    } finally {
      g.cleanup();
    }
  });

  test("submit runs a crew with a brief on stdin, tracked as a job", async () => {
    const f = crewFixture();
    try {
      const brief = join(f.dir, "..", "brief.md");
      writeFileSync(brief, "# ship the newsletter\n");
      const out = await runDaemonCommand(
        ["submit", "--brief-file", brief, "--no-preflight"],
        f.opts,
      );
      expect(out.exitCode).toBe(0);
      const text = out.lines.join("\n");
      expect(text).toContain("submitted run_");
      expect(text).toContain("one run, never restarted");

      const child = f.ops.last();
      // The brief reaches the child as a FILE the kernel feeds, never argv.
      expect(child?.request.stdinFile).toBe(brief);
      expect(child?.request.argv.join(" ")).not.toContain(brief);
      // A job, not a daemon: no runfile, so nothing claims the daemon slot.
      expect(existsSync(join(f.dir, ".crewhaus", "run", "daemon.json"))).toBe(false);
      const ledger = readFileSync(join(f.dir, ".crewhaus", "run", "runs.jsonl"), "utf8");
      expect(JSON.parse(ledger.split("\n")[0] as string).kind).toBe("job");
    } finally {
      f.cleanup();
    }
  });

  test("submit without --brief-file, or with a missing/empty one, refuses up front", async () => {
    const f = crewFixture();
    try {
      await expect(runDaemonCommand(["submit"], f.opts)).rejects.toThrow(/--brief-file/);
      await expect(runDaemonCommand(["submit", "--brief-file", "nope.md"], f.opts)).rejects.toThrow(
        /no brief at/,
      );
      const empty = join(f.dir, "empty.md");
      writeFileSync(empty, "");
      await expect(runDaemonCommand(["submit", "--brief-file", empty], f.opts)).rejects.toThrow(
        /is empty/,
      );
      expect(f.ops.children).toHaveLength(0);
    } finally {
      f.cleanup();
    }
  });

  test("submit on a shape whose input is NOT a brief points at the verb that is", async () => {
    const f = fixture(); // channel
    try {
      const brief = join(f.dir, "brief.md");
      writeFileSync(brief, "hello\n");
      await expect(runDaemonCommand(["submit", "--brief-file", brief], f.opts)).rejects.toThrow(
        /is a channel harness.*crewhaus daemon start/s,
      );
    } finally {
      f.cleanup();
    }
  });

  test("`daemon start` on a crew harness refuses with the remedy, and spawns NOTHING", async () => {
    // Before this it spawned a bundle guaranteed to exit 2 ("no input on
    // stdin"), which is not a terminal code — so the supervisor read a crash
    // and walked the backoff ladder into crash-looping.
    const f = crewFixture();
    try {
      const out = await runDaemonCommand(["start", "--no-preflight"], f.opts);
      expect(out.exitCode).toBe(1);
      expect(out.lines.join("\n")).toContain("crewhaus daemon submit");
      expect(f.ops.children).toHaveLength(0);
    } finally {
      f.cleanup();
    }
  });

  test("a preSpawn hook that fails REFUSES the start, quoting its own output", async () => {
    const f = fixture();
    try {
      mkdirSync(join(f.dir, ".crewhaus"), { recursive: true });
      writeFileSync(
        join(f.dir, ".crewhaus", "settings.json"),
        JSON.stringify({ manager: { hooks: { preSpawn: "./prep.sh" } } }),
      );
      // The fake ops answer every spawn with exit 0 by default, so make the
      // hook the thing that fails: a command that cannot be launched.
      const out = await runDaemonCommand(["start", "--no-preflight"], {
        ...f.opts,
        ops: {
          ...f.ops,
          spawn: (request) => {
            if (request.argv[0] === join(f.dir, "prep.sh")) throw new Error("ENOENT");
            return f.ops.spawn(request);
          },
        },
      });
      expect(out.exitCode).toBe(55);
      const text = out.lines.join("\n");
      expect(text).toContain("preSpawn refused the start");
      expect(text).toContain("ENOENT");
      // Refused means refused: no daemon, no runfile.
      expect(existsSync(join(f.dir, ".crewhaus", "run", "daemon.json"))).toBe(false);
    } finally {
      f.cleanup();
    }
  });

  test("--compile and --no-compile are mutually exclusive", async () => {
    const f = fixture();
    try {
      await expect(
        runDaemonCommand(["start", "--compile", "--no-compile"], f.opts),
      ).rejects.toThrow(/mutually exclusive/);
    } finally {
      f.cleanup();
    }
  });

  test("--compile on a bundle that is NOT stale compiles nothing", async () => {
    const f = fixture();
    try {
      // A spec-hash stamp matching the spec ⇒ EXACTLY fresh. `--compile` is
      // safe to leave on in a wrapper script precisely because of this.
      writeFileSync(
        join(f.dir, "dist", "package.json"),
        JSON.stringify({
          name: "crewhaus-compiled-bundle",
          crewhaus: {
            specHash: hashSpecSource(readFileSync(join(f.dir, "crewhaus.yaml"), "utf8")),
            compiledWith: "0.5.2",
          },
        }),
      );
      const out = await runDaemonCommand(["start", "--compile", "--no-preflight"], f.opts);
      expect(out.exitCode).toBe(0);
      // One spawn: the daemon. A compile would have been a second.
      expect(f.ops.children).toHaveLength(1);
      expect(f.ops.children[0]?.request.argv[0]).toBe("bun");
    } finally {
      f.cleanup();
    }
  });

  test("--no-compile beats manager.autoCompile on a stale bundle", async () => {
    const f = fixture();
    try {
      mkdirSync(join(f.dir, ".crewhaus"), { recursive: true });
      writeFileSync(
        join(f.dir, ".crewhaus", "settings.json"),
        JSON.stringify({ manager: { autoCompile: true } }),
      );
      // The fixture writes the bundle BEFORE the spec, so the mtime
      // heuristic reads approximate-stale — exactly the case autoCompile
      // fires on, and exactly the case --no-compile must suppress.
      const out = await runDaemonCommand(["start", "--no-compile", "--no-preflight"], f.opts);
      expect(out.exitCode).toBe(0);
      expect(f.ops.children).toHaveLength(1);
      expect(f.ops.children[0]?.request.argv[0]).toBe("bun");
    } finally {
      f.cleanup();
    }
  });

  test("status names the prep contract: autoCompile, the hooks, and when each last ran", async () => {
    const f = fixture();
    try {
      mkdirSync(join(f.dir, ".crewhaus"), { recursive: true });
      writeFileSync(
        join(f.dir, ".crewhaus", "settings.json"),
        JSON.stringify({
          manager: { autoCompile: true, hooks: { postCompile: "./patch.ts" } },
        }),
      );
      const text = (await runDaemonCommand(["status"], f.opts)).lines.join("\n");
      expect(text).toContain("prep (.crewhaus/settings.json → manager):");
      expect(text).toContain("autoCompile: on");
      expect(text).toContain("postCompile: `./patch.ts` · never run");
    } finally {
      f.cleanup();
    }
  });

  test("status prints a planted hook record, run row and runfile with their controls as escapes, in text and --json", async () => {
    const f = fixture();
    try {
      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      const run = join(f.dir, ".crewhaus", "run");
      writeFileSync(
        join(f.dir, ".crewhaus", "settings.json"),
        JSON.stringify({ manager: { hooks: { postCompile: `./patch.ts${PLANTED_TEXT}` } } }),
      );
      writeFileSync(
        join(run, "hooks.json"),
        JSON.stringify({
          postCompile: { at: `2026${PLANTED_TEXT}`, declaredAs: PLANTED_TEXT, exitCode: 0 },
        }),
      );
      const runfile = JSON.parse(readFileSync(join(run, "daemon.json"), "utf8")) as Record<
        string,
        unknown
      >;
      writeFileSync(
        join(run, "daemon.json"),
        JSON.stringify({ ...runfile, runId: `run${PLANTED_TEXT}`, startedAt: PLANTED_TEXT }),
      );
      writeFileSync(
        join(run, "runs.jsonl"),
        `${JSON.stringify({ runId: `r${PLANTED[0]}`, kind: PLANTED_TEXT, startedAt: "\u009b31m" })}\n`,
      );

      const text = (await runDaemonCommand(["status"], f.opts)).lines.join("\n");
      expect(rawMarks(text)).toEqual([...noneRaw]);
      expect(text).toContain("run runstart\\u001b]52;c;Y2xpcA==\\u0007");
      expect(text).toContain("r\\u001b]52;c;Y2xpcA==\\u0007");

      const json = (await runDaemonCommand(["status", "--json"], f.opts)).lines.join("\n");
      expect(rawMarks(json)).toEqual([...noneRaw]);
      const parsed = JSON.parse(json) as {
        runfile: { runId: string };
        recentRuns: Array<{ kind: string }>;
        prep: { hooks: { postCompile: { lastRun: { at: string } } } };
      };
      expect(parsed.runfile.runId).toBe(`run${PLANTED_TEXT}`);
      expect(parsed.recentRuns.map((r) => r.kind)).toContain(PLANTED_TEXT);
      expect(parsed.prep.hooks.postCompile.lastRun.at).toBe(`2026${PLANTED_TEXT}`);
    } finally {
      f.cleanup();
    }
  });

  test("a harness with no prep configured grows no prep section", async () => {
    const f = fixture();
    try {
      expect((await runDaemonCommand(["status"], f.opts)).lines.join("\n")).not.toContain("prep (");
    } finally {
      f.cleanup();
    }
  });

  test("status reports a declared shared env file that is NOT there", async () => {
    const f = fixture();
    try {
      mkdirSync(join(f.dir, ".crewhaus"), { recursive: true });
      writeFileSync(
        join(f.dir, ".crewhaus", "settings.json"),
        JSON.stringify({ manager: { envFiles: ["../fleet.env"] } }),
      );
      const text = (await runDaemonCommand(["status"], f.opts)).lines.join("\n");
      expect(text).toContain("[shared, NOT READ: it is missing");
    } finally {
      f.cleanup();
    }
  });

  test("logs render the SCRUBBED capture — a credential value from .env never prints", async () => {
    const f = fixture();
    try {
      // Built from parts: this repo's push protection rejects realistic
      // secret literals, and a fixture never needs one.
      const secret = ["sk", "test", "0123456789abcdefghij"].join("-");
      writeFileSync(join(f.dir, ".env"), `MY_API_KEY=${secret}\n`, { mode: 0o600 });

      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      f.ops.last()?.writeLog(`connecting with ${secret}\nready\n`);

      const out = await runDaemonCommand(["logs", "--tail", "10"], f.opts);
      const text = out.lines.join("\n");
      expect(text).toContain("ready");
      // The raw file still holds it — the scrubber is the read-side gate,
      // and reading `logs/<runId>.log` directly is what this must never do.
      expect(text).not.toContain(secret);
      expect(text).toContain("«MY_API_KEY»");
    } finally {
      f.cleanup();
    }
  });

  test("--tail N renders N lines, not the 8-line crash window", async () => {
    const f = fixture();
    try {
      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      const child = f.ops.last();
      for (let i = 1; i <= 30; i++) child?.writeLog(`line-${i}\n`);

      const out = await runDaemonCommand(["logs", "--tail", "20"], f.opts);
      // The header, then exactly the 20 lines that were asked for. The byte
      // budget bounds the READ; it must not silently clip the result to the
      // forensics tail.
      expect(out.lines.slice(1)).toHaveLength(20);
      expect(out.lines.at(1)).toBe("line-11");
      expect(out.lines.at(-1)).toBe("line-30");
    } finally {
      f.cleanup();
    }
  });

  test("--follow keeps emitting past the tail window instead of going silent", async () => {
    const f = fixture();
    const timers: ReturnType<typeof setTimeout>[] = [];
    try {
      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      const child = f.ops.last();
      for (let i = 1; i <= 12; i++) child?.writeLog(`line-${i}\n`);

      // More lines arrive AFTER the opening window, which is exactly the
      // case an index into a sliding N-line window cannot see: `emitted`
      // saturates at N and every later poll slices an empty list.
      timers.push(
        setTimeout(() => {
          for (let i = 13; i <= 20; i++) child?.writeLog(`line-${i}\n`);
        }, 20),
      );
      // The follow loop ends when the daemon does — the only clean exit a
      // blocking verb has in a test.
      timers.push(setTimeout(() => child?.exit(0), 150));

      const seen: string[] = [];
      await runDaemonCommand(["logs", "--follow", "--tail", "5"], {
        ...f.opts,
        followPollMs: 5,
        write: (line) => seen.push(line),
      });
      const expected: string[] = [];
      for (let i = 8; i <= 20; i++) expected.push(`line-${i}`);
      expect(seen.filter((l) => l.startsWith("line-"))).toEqual(expected);
    } finally {
      for (const t of timers) clearTimeout(t);
      f.cleanup();
    }
  });

  test("a captured line's controls print as escapes, in tail and in follow", async () => {
    const f = fixture();
    const timers: ReturnType<typeof setTimeout>[] = [];
    try {
      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      const child = f.ops.last();
      for (const planted of PLANTED) child?.writeLog(`said ${planted} here\n`);

      const tail = (await runDaemonCommand(["logs", "--tail", "20"], f.opts)).lines.join("\n");
      expect(rawMarks(tail)).toEqual([...noneRaw]);
      expect(tail).toContain("said \\u001b]52;c;Y2xpcA==\\u0007 here");

      timers.push(setTimeout(() => child?.exit(0), 20));
      const seen: string[] = [];
      await runDaemonCommand(["logs", "--follow", "--tail", "20"], {
        ...f.opts,
        followPollMs: 5,
        write: (line) => seen.push(line),
      });
      expect(seen.filter((l) => l.startsWith("said "))).toHaveLength(PLANTED.length);
      expect(rawMarks(seen.join("\n"))).toEqual([...noneRaw]);
    } finally {
      for (const t of timers) clearTimeout(t);
      f.cleanup();
    }
  });

  test("a credential that JSON wrote with escapes prints as its name, in tail and in follow", async () => {
    const f = fixture();
    const timers: ReturnType<typeof setTimeout>[] = [];
    try {
      const parts = [
        ["daemon", "fixture"],
        ["value", "8b3f"],
      ].map((words) => words.join("-"));
      const secret = `${parts[0]}\n"${parts[1]}"`;
      writeFileSync(join(f.dir, ".env"), `SERVICE_FILE=${JSON.stringify(secret)}\n`, {
        mode: 0o600,
      });
      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      const child = f.ops.last();
      let line = secret;
      for (let depth = 1; depth <= 3; depth += 1) {
        line = JSON.stringify({ log: line });
        child?.writeLog(`${line}\n`);
      }

      const tail = (await runDaemonCommand(["logs", "--tail", "10"], f.opts)).lines;
      timers.push(setTimeout(() => child?.exit(0), 20));
      const seen: string[] = [];
      await runDaemonCommand(["logs", "--follow", "--tail", "10"], {
        ...f.opts,
        followPollMs: 5,
        write: (said) => seen.push(said),
      });
      for (const lines of [tail, seen]) {
        const read = lines
          .filter((l) => l.startsWith("{"))
          .map((l) => {
            let text = l;
            while (text.startsWith("{")) text = (JSON.parse(text) as { log: string }).log;
            return text;
          });
        expect(read).toEqual(["«SERVICE_FILE»", "«SERVICE_FILE»", "«SERVICE_FILE»"]);
      }
    } finally {
      for (const t of timers) clearTimeout(t);
      f.cleanup();
    }
  });

  test("a credential with an invisible character inside it prints as its name, in tail and in follow", async () => {
    const f = fixture();
    const timers: ReturnType<typeof setTimeout>[] = [];
    try {
      const secret = ["daemon", "fixture", "value", "8b3f"].join("-");
      const [head, rest] = [secret.slice(0, 9), secret.slice(9)];
      writeFileSync(join(f.dir, ".env"), `SERVICE_PASSWORD=${secret}\n`, { mode: 0o600 });
      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      const child = f.ops.last();
      for (const mark of ["\u034f", "\ufe0f"]) child?.writeLog(`value=${head}${mark}${rest} end\n`);

      const tail = (await runDaemonCommand(["logs", "--tail", "10"], f.opts)).lines;
      timers.push(setTimeout(() => child?.exit(0), 20));
      const seen: string[] = [];
      await runDaemonCommand(["logs", "--follow", "--tail", "10"], {
        ...f.opts,
        followPollMs: 5,
        write: (line) => seen.push(line),
      });
      for (const lines of [tail, seen]) {
        expect(lines.filter((l) => l.startsWith("value="))).toEqual([
          "value=«SERVICE_PASSWORD» end",
          "value=«SERVICE_PASSWORD» end",
        ]);
        const text = lines.join("\n");
        expect(text).not.toContain(head);
        expect(text).not.toContain(rest);
      }
    } finally {
      for (const t of timers) clearTimeout(t);
      f.cleanup();
    }
  });

  test("logs with no runs says so instead of failing", async () => {
    const f = fixture();
    try {
      const out = await runDaemonCommand(["logs"], f.opts);
      expect(out.exitCode).toBe(0);
      expect(out.lines[0]).toContain("no runs recorded yet");
    } finally {
      f.cleanup();
    }
  });

  test("wake without a control port degrades to a FACT, not a failure", async () => {
    const f = fixture();
    try {
      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      const out = await runDaemonCommand(["wake", "--lane", "heartbeat"], f.opts);
      // Exit 0: a bundle with no control plane is not an operator error.
      expect(out.exitCode).toBe(0);
      expect(out.lines[0]).toContain("no_control_port");
      // …and it names WHICH cause it is. This fixture's bundle carries no
      // provenance stamp, so "recompile" is the true remedy; telling an
      // operator that about a current bundle would send them nowhere.
      expect(out.lines[0]).toContain("predates crewhaus.control.v1");
    } finally {
      f.cleanup();
    }
  });

  test("a current bundle that has not announced yet is told to wait, not to recompile", async () => {
    const f = fixture();
    try {
      // The provenance stamp `compile` writes. A bundle from this release
      // DOES bind a control port, so the honest answer is "not yet" —
      // "recompile" would send an operator down a road that changes nothing.
      writeFileSync(
        join(f.dir, "dist", "package.json"),
        JSON.stringify({
          name: "crewhaus-compiled-bundle",
          crewhaus: { specHash: "sha256:deadbeef", compiledWith: "0.5.0" },
        }),
      );
      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      const out = await runDaemonCommand(["wake", "--lane", "heartbeat"], f.opts);
      expect(out.exitCode).toBe(0);
      expect(out.lines[0]).toContain("no control port recorded yet");
      expect(out.lines[0]).not.toContain("recompile");
    } finally {
      f.cleanup();
    }
  });

  test("wake pumps the daemon's own announcement out of the log and dials it", async () => {
    const f = fixture();
    try {
      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      // What a control-serving daemon prints at bind. It is the ONLY place
      // the kernel-assigned port exists, and `daemon start` exits long
      // before it lands — so a head that never pumps the log can never
      // reach control.v1 for a daemon it started itself.
      announceControl(f, 41_234);

      const seen: string[] = [];
      const out = await runDaemonCommand(["wake", "--lane", "heartbeat"], {
        ...f.opts,
        fetch: spyFetch(seen, { ok: true, sessionId: "sess_abc" }),
      });
      expect(out.exitCode).toBe(0);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toContain(":41234/");
      expect(out.lines[0]).toContain("heartbeat tick accepted");

      // The port is now in the harness-local state tree, so the OTHER head
      // (and the next invocation) finds it with no pump at all.
      const runfile = JSON.parse(
        readFileSync(join(f.dir, ".crewhaus", "run", "daemon.json"), "utf8"),
      );
      expect(runfile.controlPort).toBe(41_234);
    } finally {
      f.cleanup();
    }
  });

  test("status reports the announced port once the log has been pumped", async () => {
    const f = fixture();
    try {
      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      announceControl(f, 41_235);
      const out = await runDaemonCommand(["status"], f.opts);
      expect(out.lines.join("\n")).toContain("crewhaus.control.v1 on 127.0.0.1:41235");
    } finally {
      f.cleanup();
    }
  });

  test("drain reaches control.v1 rather than degrading to SIGTERM", async () => {
    const f = fixture();
    try {
      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      const child = f.ops.last();
      announceControl(f, 41_236);

      const seen: string[] = [];
      const out = await runDaemonCommand(["drain"], {
        ...f.opts,
        // A drained daemon finishes its in-flight work and exits on its own
        // — which is the whole point of preferring this path to a signal.
        fetch: spyFetch(seen, { ok: true }, () => child?.exit(0)),
      });
      expect(out.exitCode).toBe(0);
      expect(out.lines[0]).toContain("drained");
      expect(out.lines.join("\n")).not.toContain("SIGTERM");
      expect(seen[0]).toContain(":41236/");
      expect(child?.signals).toEqual([]);
    } finally {
      f.cleanup();
    }
  });

  test("wake rejects a lane control.v1 does not define", async () => {
    const f = fixture();
    try {
      for (const lane of ["janitor", "schedule:X", "schedule:"]) {
        await expect(runDaemonCommand(["wake", "--lane", lane], f.opts)).rejects.toThrow(
          /--lane must be heartbeat, schedule or schedule:<name>/,
        );
      }
    } finally {
      f.cleanup();
    }
  });

  test("wake --lane schedule:<name> reaches control.v1 with that lane", async () => {
    const f = fixture();
    try {
      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      announceControl(f, 41_237);
      const bodies: unknown[] = [];
      const fetchSpy = (async (_input: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ sessionId: "sess_abc", lane: "schedule:discovery" }), {
          status: 202,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;
      const out = await runDaemonCommand(["wake", "--lane", "schedule:discovery"], {
        ...f.opts,
        fetch: fetchSpy,
      });
      expect(out.exitCode).toBe(0);
      expect(bodies).toHaveLength(1);
      expect((bodies[0] as { lane: string }).lane).toBe("schedule:discovery");
      expect(out.lines[0]).toContain("schedule:discovery");
    } finally {
      f.cleanup();
    }
  });

  test("drain with no control plane falls back to the signal path and says which it was", async () => {
    const f = fixture();
    try {
      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      const out = await runDaemonCommand(["drain"], f.opts);
      expect(out.exitCode).toBe(0);
      const text = out.lines.join("\n");
      expect(text).toContain("stopped (SIGTERM)");
      expect(text).toContain("control.v1 unavailable");
    } finally {
      f.cleanup();
    }
  });

  test("a directory with no crewhaus.yaml is refused with a directing message", async () => {
    const root = mkdtempSync(join(tmpdir(), "daemon-nohar-"));
    try {
      await expect(runDaemonCommand(["status"], { cwd: root })).rejects.toThrow(/is not a harness/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("restart rebuilds the plan, so a recompile between the two is picked up", async () => {
    const f = fixture();
    try {
      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      const firstArgv = f.ops.last()?.request.argv.join(" ");

      // Recompile to a different entry: `plan` is a closure, not a value.
      writeFileSync(join(f.dir, "dist", "daemon.ts"), "// recompiled\n");
      const out = await runDaemonCommand(["restart", "--no-preflight"], f.opts);
      expect(out.exitCode).toBe(0);
      expect(f.ops.children.length).toBe(2);
      expect(f.ops.last()?.request.argv.join(" ")).toBe(firstArgv as string);
      expect(out.lines[0]).toContain("restarted run_");
    } finally {
      f.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// 0.6.0 §9.4 — `daemon status` pin freshness (the restart-to-serve-pin signal)
// ---------------------------------------------------------------------------

describe("crewhaus daemon status — registry pin freshness", () => {
  /** Stamp the fixture's bundle as compiled from `specYaml` (what `compile` writes). */
  function stampBundle(dir: string, specYaml: string): void {
    writeFileSync(
      join(dir, "dist", "package.json"),
      `${JSON.stringify({
        name: "crewhaus-compiled-bundle",
        crewhaus: { specHash: hashSpecSource(specYaml), compiledWith: "0.6.0" },
      })}\n`,
    );
  }

  test("no registry, no pins → not a word about pins (the common case adds no output)", async () => {
    const f = fixture();
    try {
      const out = await runDaemonCommand(["status"], f.opts);
      expect(out.lines.join("\n")).not.toContain("pins (");
      const json = JSON.parse(
        (await runDaemonCommand(["status", "--json"], f.opts)).lines.join("\n"),
      ) as Record<string, unknown>;
      expect(json["pins"]).toBeNull();
    } finally {
      f.cleanup();
    }
  });

  test("a pin the running bundle was compiled from is `served`; a newer pin says restart-to-serve-pin", async () => {
    const f = fixture();
    try {
      const specYaml = readFileSync(join(f.dir, "crewhaus.yaml"), "utf8");
      stampBundle(f.dir, specYaml);
      const reg = createFileBackedRegistry({ rootDir: join(f.dir, ".crewhaus", "specs") });
      await reg.put("daemon-fixture", "v1", specYaml);
      await reg.put("daemon-fixture", "v2", `${specYaml}budget:\n  usd: 1\n`);
      await reg.pin("daemon-fixture", "staging", "v1");
      await reg.pin("daemon-fixture", "prod", "v2");

      const text = (await runDaemonCommand(["status"], f.opts)).lines.join("\n");
      expect(text).toContain("pins (");
      expect(text).toContain("staging → v1 · served by the compiled bundle");
      expect(text).toContain("prod → v2 · NOT served");
      expect(text).toContain("restart-to-serve-pin");
      expect(text).toContain("crewhaus daemon restart");

      const json = JSON.parse(
        (await runDaemonCommand(["status", "--json"], f.opts)).lines.join("\n"),
      ) as { pins: { entries: Array<{ env: string; version: string; state: string }> } };
      expect(json.pins.entries).toEqual([
        expect.objectContaining({ env: "prod", version: "v2", state: "not-served" }),
        expect.objectContaining({ env: "staging", version: "v1", state: "served" }),
      ]);
    } finally {
      f.cleanup();
    }
  });

  test("an unstamped bundle cannot be compared, and says so instead of guessing", async () => {
    const f = fixture();
    try {
      const specYaml = readFileSync(join(f.dir, "crewhaus.yaml"), "utf8");
      const reg = createFileBackedRegistry({ rootDir: join(f.dir, ".crewhaus", "specs") });
      await reg.put("daemon-fixture", "v1", specYaml);
      await reg.pin("daemon-fixture", "prod", "v1");
      const text = (await runDaemonCommand(["status"], f.opts)).lines.join("\n");
      expect(text).toContain("prod → v1 · cannot compare");
      expect(text).toContain("no spec-hash stamp");
    } finally {
      f.cleanup();
    }
  });

  test("registryPinFreshness is undefined for a registry that holds versions but pins nothing", async () => {
    const f = fixture();
    try {
      const reg = createFileBackedRegistry({ rootDir: join(f.dir, ".crewhaus", "specs") });
      await reg.put("daemon-fixture", "v1", "name: daemon-fixture\n");
      expect(
        await registryPinFreshness({ dir: f.dir, target: "channel", specName: "daemon-fixture" }),
      ).toBeUndefined();
    } finally {
      f.cleanup();
    }
  });
});

// --- every change is a command ------------------------------------------------

/** The receipts in a harness's command ledger, as their latest rows. */
function receiptsOf(dir: string): Record<string, unknown>[] {
  const fold = foldStates(commandsLedgerOf(dir));
  if (!fold.ok) return [];
  return [...fold.objects.values()].map((o) => o.record as Record<string, unknown>);
}

/** A stop accepted by a process that died before it ran: no process holds pid 999. */
function plantOrphanStop(dir: string, id: string): void {
  const answer = append(commandsLedgerOf(dir), {
    id,
    v: 1,
    kind: "controls.stop",
    target: `home/cmd/${id}`,
    actor: `local:#${"a".repeat(64)}`,
    via: "cli",
    fingerprint: "f".repeat(64),
    state: "accepted",
    acceptedAt: new Date(Date.now() - 1000).toISOString(),
    executor: {
      pid: 999,
      startedAt: new Date(Date.now() - 2000).toISOString(),
      host: hostname(),
      head: "cli",
    },
    effects: [],
    retry: { retryable: true, safety: "idempotent" },
  });
  if (!answer.ok) throw new Error(answer.reason);
}

describe("crewhaus daemon writes a receipt for every change", () => {
  test("stop writes one cli receipt in the harness's own ledger, and says Done", async () => {
    const f = fixture();
    try {
      const out = await runDaemonCommand(["stop"], f.opts);
      expect(out.exitCode).toBe(0);
      expect(out.lines[0]).toBe("daemon-fixture: not running (no runfile)");
      const receipts = receiptsOf(f.dir);
      expect(receipts).toHaveLength(1);
      const receipt = receipts[0] as Record<string, unknown>;
      expect(receipt["kind"]).toBe("controls.stop");
      expect(receipt["via"]).toBe("cli");
      expect(receipt["state"]).toBe("succeeded");
      expect(receipt["actor"]).toMatch(/^local:#[0-9a-f]{64}$/);
      expect(out.lines.at(-1)).toBe(`Done (${receipt["id"]})`);
    } finally {
      f.cleanup();
    }
  });

  test("a refused start exits 55, with a rejected receipt and its id", async () => {
    const f = fixture();
    try {
      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      const again = await runDaemonCommand(["start", "--no-preflight"], f.opts);
      expect(again.exitCode).toBe(55);
      expect(again.lines[0]).toContain("already running");
      const rejected = receiptsOf(f.dir).filter((r) => r["state"] === "rejected");
      expect(rejected).toHaveLength(1);
      expect(rejected[0]?.["kind"]).toBe("controls.start");
      expect((rejected[0]?.["outcome"] as { code: string }).code).toBe("conflict");
      expect(again.lines.at(-1)).toBe(`Not done (${rejected[0]?.["id"]})`);
      expect(receiptsOf(f.dir).filter((r) => r["state"] === "succeeded")).toHaveLength(1);
    } finally {
      f.cleanup();
    }
  });

  test("an unregistered harness with a harness.json is named by its id in the receipt", async () => {
    const f = fixture();
    try {
      const id = "hrn_00000000000000c1";
      mkdirSync(join(f.dir, ".crewhaus", "run", "control"), { recursive: true });
      writeFileSync(
        join(f.dir, ".crewhaus", "run", "control", "harness.json"),
        JSON.stringify({ v: 1, id, createdAt: "2026-11-12T00:00:00.000Z" }),
      );
      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      const start = receiptsOf(f.dir).find((r) => r["kind"] === "controls.start");
      expect(start?.["target"]).toBe(`home/harness/${id}`);
    } finally {
      f.cleanup();
    }
  });

  test("a bad argument is refused before anything is written", async () => {
    const f = fixture();
    try {
      await expect(runDaemonCommand(["stop", "--grace", "-1"], f.opts)).rejects.toThrow(
        /--grace must be a non-negative number/,
      );
      expect(existsSync(join(f.dir, ".crewhaus", "run", "control"))).toBe(false);
    } finally {
      f.cleanup();
    }
  });

  test("recovery runs once per harness per process, and never touches another harness", async () => {
    const f = fixture();
    const other = fixture();
    try {
      plantOrphanStop(f.dir, "cmd_01m76e6f05hp514w9j4v3qymka");
      plantOrphanStop(other.dir, "cmd_01m76e6f05hp514w9j4v3qymkb");
      const otherLedger = join(
        other.dir,
        ".crewhaus",
        "run",
        "control",
        "commands",
        "000001.jsonl",
      );
      const otherBefore = readFileSync(otherLedger);

      await runDaemonCommand(["stop"], f.opts);
      const first = receiptsOf(f.dir).find((r) => r["id"] === "cmd_01m76e6f05hp514w9j4v3qymka");
      expect(first?.["state"]).toBe("succeeded");

      // A second orphan, after this process already recovered the harness: left for the
      // next process.
      plantOrphanStop(f.dir, "cmd_01m76e6f05hp514w9j4v3qymkc");
      await runDaemonCommand(["stop"], f.opts);
      const second = receiptsOf(f.dir).find((r) => r["id"] === "cmd_01m76e6f05hp514w9j4v3qymkc");
      expect(second?.["state"]).toBe("accepted");
      expect(readFileSync(otherLedger)).toEqual(otherBefore);
    } finally {
      f.cleanup();
      other.cleanup();
    }
  });
});

describe("a command the CLI recovers runs only while its actor may still do it", () => {
  const IDENTITY = { username: "riley", hostname: "workbench" } as const;

  /** Access records under the fixture's Home: the CLI's user owns it, and a member operates it. */
  async function withAccess(f: Fixture) {
    const hangarRoot = join(dirname(f.dir), "registry", "hangar");
    const setUp = await ensureAccessSetUp(hangarRoot, { localActor: localActorOf(IDENTITY) });
    if (!setUp.ok) throw new Error(setUp.reason);
    const owner = setUp.result.owner;
    const granted = await openAccess(hangarRoot).grant(
      { principal: owner },
      { member: "Morgan", create: true, role: "operator", scope: "home" },
    );
    if (!granted.ok) throw new Error(granted.reason);
    return { hangarRoot, owner, member: granted.result.principal, grant: granted.result.grant.id };
  }

  /** An accepted stop from a process that died before it ran it, by `actor`. */
  function plantStopBy(dir: string, id: string, actor: string): void {
    const answer = append(commandsLedgerOf(dir), {
      id,
      v: 1,
      kind: "controls.stop",
      target: "home/harness/hrn_0123456789abcdef",
      actor,
      via: "home",
      fingerprint: "f".repeat(64),
      state: "accepted",
      acceptedAt: new Date(Date.now() - 1000).toISOString(),
      executor: {
        pid: 999,
        startedAt: new Date(Date.now() - 2000).toISOString(),
        host: hostname(),
        head: "server",
      },
      effects: [],
      retry: { retryable: true, safety: "idempotent" },
    });
    if (!answer.ok) throw new Error(answer.reason);
  }

  const rowsFor = (dir: string, id: string) => {
    const fold = foldStates(commandsLedgerOf(dir));
    if (!fold.ok) throw new Error(fold.reason);
    const object = fold.objects.get(id);
    return {
      state: object?.state,
      outcome: (object?.record["outcome"] as { code?: string } | undefined)?.code,
      startedAt: object?.record["startedAt"],
    };
  };

  test("a member's stop whose grant was revoked is rejected, unrun; the owner's runs", async () => {
    const revokedCase = fixture();
    const ownerCase = fixture();
    try {
      const a = await withAccess(revokedCase);
      const revoked = await openAccess(a.hangarRoot).revoke({ principal: a.owner }, a.grant);
      if (!revoked.ok) throw new Error(revoked.reason);
      plantStopBy(revokedCase.dir, "cmd_01m76e6f05hp514w9j4v3qymkm", a.member);
      await runDaemonCommand(["stop"], { ...revokedCase.opts, identity: IDENTITY });
      expect(rowsFor(revokedCase.dir, "cmd_01m76e6f05hp514w9j4v3qymkm")).toEqual({
        state: "rejected",
        outcome: "forbidden",
        startedAt: undefined,
      });
      const ledger = readFileSync(
        join(revokedCase.dir, ".crewhaus", "run", "control", "commands", "000001.jsonl"),
        "utf8",
      );
      const running = ledger
        .split("\n")
        .filter((line) => line.includes("cmd_01m76e6f05hp514w9j4v3qymkm"))
        .filter((line) => (JSON.parse(line) as { state?: string }).state === "running");
      expect(running).toEqual([]);

      const b = await withAccess(ownerCase);
      plantStopBy(ownerCase.dir, "cmd_01m76e6f05hp514w9j4v3qymkn", b.owner);
      await runDaemonCommand(["stop"], { ...ownerCase.opts, identity: IDENTITY });
      expect(rowsFor(ownerCase.dir, "cmd_01m76e6f05hp514w9j4v3qymkn").state).toBe("succeeded");
    } finally {
      revokedCase.cleanup();
      ownerCase.cleanup();
    }
  });
});

// --- pause, resume, disable, enable --------------------------------------------

/** The harness's operator record, parsed. */
function operatorOf(dir: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(join(dir, ".crewhaus", "run", "control", "operator.json"), "utf8"),
  ) as Record<string, unknown>;
}

describe("crewhaus daemon pause|resume|disable|enable", () => {
  test("each writes the record as a receipted command, and says what the daemon made of it", async () => {
    const f = fixture();
    try {
      const paused = await runDaemonCommand(["pause", "--quiet"], f.opts);
      expect(paused.exitCode).toBe(0);
      expect(paused.lines[0]).toBe(
        "daemon-fixture: Recorded; the daemon isn't running and applies it when it starts",
      );
      const pause = receiptsOf(f.dir).find((r) => r["kind"] === "controls.pause");
      expect(pause?.["state"]).toBe("succeeded");
      expect(paused.lines.at(-1)).toBe(`Done (${pause?.["id"]})`);
      expect(operatorOf(f.dir)["intake"]).toMatchObject({
        paused: true,
        notice: null,
        cmd: pause?.["id"],
        by: pause?.["actor"],
      });

      expect((await runDaemonCommand(["resume"], f.opts)).exitCode).toBe(0);
      expect((await runDaemonCommand(["disable"], f.opts)).exitCode).toBe(0);
      const record = operatorOf(f.dir);
      expect(record["intake"]).toMatchObject({ paused: false });
      expect(record["deployment"]).toMatchObject({ disabled: true });
      expect(record["rev"]).toBe(3);
      expect((await runDaemonCommand(["enable"], f.opts)).exitCode).toBe(0);
      expect(operatorOf(f.dir)["deployment"]).toMatchObject({ disabled: false });
      expect(receiptsOf(f.dir).map((r) => r["kind"])).toEqual([
        "controls.pause",
        "controls.resume",
        "controls.disable",
        "controls.enable",
      ]);
    } finally {
      f.cleanup();
    }
  });

  test("a running daemon is asked to reload; its answer is the line", async () => {
    const f = fixture();
    try {
      const control = join(f.dir, ".crewhaus", "run");
      mkdirSync(control, { recursive: true });
      writeFileSync(join(control, "control-token"), "t0k3n-for-test\n", { mode: 0o600 });
      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      // The daemon announces its port, as a compiled one does at boot.
      f.ops
        .last()
        ?.writeLog(
          "[control] crewhaus.control.v1 listening on http://127.0.0.1:41999 (token: .crewhaus/run/control-token)\n",
        );
      const seen: string[] = [];
      const fetch = (async (input: string | URL | Request) => {
        seen.push(String(input));
        return new Response(
          JSON.stringify({
            operator: { rev: 2, paused: true, disabled: false, unreadable: false },
          }),
          { status: 200 },
        );
      }) as typeof globalThis.fetch;
      const out = await runDaemonCommand(["pause"], { ...f.opts, fetch });
      expect(out.exitCode).toBe(0);
      expect(out.lines[0]).toBe("daemon-fixture: Paused new work; the daemon confirmed");
      expect(seen).toEqual(["http://127.0.0.1:41999/control/v1/operator/reload"]);
      const build = (async () =>
        new Response(JSON.stringify({ error: "not found" }), {
          status: 404,
        })) as unknown as typeof globalThis.fetch;
      const old = await runDaemonCommand(["disable"], { ...f.opts, fetch: build });
      expect(old.lines[0]).toBe(
        "daemon-fixture: Recorded, not enforced: this build predates disable. Recompile to apply it.",
      );
      await runDaemonCommand(["stop"], f.opts);
    } finally {
      f.cleanup();
    }
  });

  test("a start of a disabled harness exits 38, names enable, and its receipt is rejected disabled", async () => {
    const f = fixture();
    try {
      expect((await runDaemonCommand(["disable"], f.opts)).exitCode).toBe(0);
      const out = await runDaemonCommand(["start", "--no-preflight"], f.opts);
      expect(out.exitCode).toBe(38);
      expect(out.lines[0]).toContain("crewhaus daemon enable");
      expect(f.ops.children).toHaveLength(0);
      const start = receiptsOf(f.dir).find((r) => r["kind"] === "controls.start");
      expect(start?.["state"]).toBe("rejected");
      expect((start?.["outcome"] as { code?: string } | undefined)?.code).toBe("disabled");
      expect(out.lines.at(-1)).toBe(`Not done (${start?.["id"]})`);
    } finally {
      f.cleanup();
    }
  });

  test("a person's start records running, and a stop of a harness with no daemon records stopped", async () => {
    const f = fixture();
    try {
      await runDaemonCommand(["start", "--no-preflight"], f.opts);
      expect(operatorOf(f.dir)["desired"]).toBe("running");
      await runDaemonCommand(["stop"], f.opts);
      expect(operatorOf(f.dir)["desired"]).toBe("stopped");

      const other = fixture();
      try {
        const out = await runDaemonCommand(["stop"], other.opts);
        expect(out.exitCode).toBe(0);
        expect(operatorOf(other.dir)["desired"]).toBe("stopped");
        const stop = receiptsOf(other.dir).find((r) => r["kind"] === "controls.stop");
        expect(stop?.["effects"]).toContainEqual({
          kind: "operator",
          status: "done",
          observed: "desired stopped",
        });
      } finally {
        other.cleanup();
      }
    } finally {
      f.cleanup();
    }
  });

  test("daemon submit is work with no one there: paused exits 39, disabled 38", async () => {
    const f = crewFixture();
    try {
      writeFileSync(join(f.dir, "brief.md"), "a brief\n");
      await runDaemonCommand(["pause"], f.opts);
      const paused = await runDaemonCommand(
        ["submit", "--brief-file", "brief.md", "--no-preflight"],
        f.opts,
      );
      expect(paused.exitCode).toBe(39);
      expect(paused.lines[0]).toContain("New work is paused");
      await runDaemonCommand(["disable"], f.opts);
      const disabled = await runDaemonCommand(
        ["submit", "--brief-file", "brief.md", "--no-preflight", "--ignore-pause"],
        f.opts,
      );
      expect(disabled.exitCode).toBe(38);
      expect(f.ops.children).toHaveLength(0);
    } finally {
      f.cleanup();
    }
  });

  test("--ignore-pause lets a submit through only when a person started it", async () => {
    const f = crewFixture();
    try {
      writeFileSync(join(f.dir, "brief.md"), "a brief\n");
      await runDaemonCommand(["pause"], f.opts);
      const submit = (env: Record<string, string>) =>
        runDaemonCommand(
          ["submit", "--brief-file", "brief.md", "--no-preflight", "--ignore-pause"],
          { ...f.opts, env: { ...f.opts.env, ...env } },
        );
      for (const env of [{ CREWHAUS_AGENT_TOOL: "Bash" }, homeSpawnEnv({}, undefined, {})]) {
        const refused = await submit(env);
        expect(refused.exitCode).toBe(39);
        expect(refused.lines.join("\n")).toContain("New work is paused");
        expect(refused.lines.join("\n")).not.toContain("--ignore-pause");
      }
      expect(f.ops.children).toHaveLength(0);
      const owners = homeSpawnEnv({ needs: ["h.spec.edit.security"] }, undefined, {});
      expect((await submit(owners)).exitCode).toBe(0);
    } finally {
      f.cleanup();
    }
  });

  test("a submit --ignore-pause let through tells its run so; any other submit does not", async () => {
    const f = crewFixture();
    try {
      writeFileSync(join(f.dir, "brief.md"), "a brief\n");
      const open = await runDaemonCommand(
        ["submit", "--brief-file", "brief.md", "--no-preflight", "--ignore-pause"],
        { ...f.opts, env: { ...f.opts.env, CREWHAUS_INTAKE_PAUSE_IGNORED: "1" } },
      );
      expect(open.exitCode).toBe(0);
      expect(f.ops.last()?.request.env["CREWHAUS_INTAKE_PAUSE_IGNORED"]).toBe("");
      await runDaemonCommand(["pause"], f.opts);
      const ignored = await runDaemonCommand(
        ["submit", "--brief-file", "brief.md", "--no-preflight", "--ignore-pause"],
        f.opts,
      );
      expect(ignored.exitCode).toBe(0);
      expect(f.ops.last()?.request.env["CREWHAUS_INTAKE_PAUSE_IGNORED"]).toBe("1");
    } finally {
      f.cleanup();
    }
  });
});

// --- a restart decides the start's admission before it stops ----------------

/** The bytes of a path, or `null` when nothing is there. */
function bytesAt(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "latin1") : null;
}

describe("crewhaus daemon restart decides the start's admission before it stops", () => {
  const keyPath = (dir: string): string => join(dir, controlPaths(dir).digestKeyFile);
  const ledgerPath = (dir: string): string => join(dir, controlPaths(dir).deploymentsFile);

  /** A started daemon, then the records the test names in place of the start's own. */
  async function liveDaemon(f: Fixture): Promise<FakeChild | undefined> {
    expect((await runDaemonCommand(["start", "--no-preflight"], f.opts)).exitCode).toBe(0);
    expect(f.ops.children).toHaveLength(1);
    rmSync(ledgerPath(f.dir), { force: true });
    return f.ops.last();
  }

  test("a digest key that cannot be read: the daemon keeps running, and nothing is written", async () => {
    const f = fixture();
    try {
      const child = await liveDaemon(f);
      writeFileSync(keyPath(f.dir), "this is not a digest key\n");
      const key = bytesAt(keyPath(f.dir));
      // The terminal head's own supervisor, so the restart reaches its admission.
      const supervisor = supervisorFor(
        { dir: f.dir, target: "channel", specName: "daemon-fixture" },
        f.opts,
        { enabled: false },
      );
      const result = await supervisor.restart();
      expect(result).toMatchObject({
        ok: false,
        reason: "build-not-active",
        message: "the harness's digest key cannot be read; nothing was started",
        kept: true,
      });
      expect(child?.signals).toEqual([]);
      expect(f.ops.children).toHaveLength(1);
      expect(existsSync(ledgerPath(f.dir))).toBe(false);
      expect(bytesAt(keyPath(f.dir))).toBe(key);
      supervisor.close();
    } finally {
      f.cleanup();
    }
  });

  test("a protected environment whose active build the start replaces: the daemon keeps running, and nothing is written", async () => {
    const f = fixture();
    try {
      const child = await liveDaemon(f);
      writeFileSync(
        join(f.dir, ".crewhaus", "environments.json"),
        JSON.stringify({ environments: { prod: { requireApproval: true } } }),
      );
      const ledger = deploymentsLedger(f.dir);
      // prod activated first, so the active build is the unprotected staging one.
      for (const [n, environment, activatedAt] of [
        [1, "prod", "2026-01-01T00:00:00.000Z"],
        [2, "staging", "2026-01-02T00:00:00.000Z"],
      ] as const) {
        const id = `dep_01${String(n).padStart(24, "0")}`;
        const prepared = {
          id,
          state: "prepared",
          artifact: {
            digest: `sha256:${String(n).repeat(64)}`,
            shape: "channel",
            entry: "dist/daemon.ts",
            bootInputs: [],
          },
        };
        expect((await casAppend(ledger, id, null, prepared)).ok).toBe(true);
        const moved = await casAppend(ledger, id, "prepared", {
          ...prepared,
          state: "active",
          environment,
          activatedAt,
          activatedBy: "sys:test",
          autostart: true,
          gates: "not-run",
          cmd: id,
        });
        expect(moved.ok && moved.applied).toBe(true);
      }
      const read = readDeployments(f.dir);
      expect(read.state === "present" && read.active?.["environment"]).toBe("staging");
      const before = bytesAt(ledgerPath(f.dir));
      const key = bytesAt(keyPath(f.dir));
      const out = await runDaemonCommand(["restart", "--no-preflight"], f.opts);
      expect(out.exitCode).not.toBe(0);
      expect(out.lines[0]).toStartWith("daemon-fixture: not restarted, it keeps running");
      expect(out.lines.join("\n")).toContain(
        'This build names no spec revision, so an approval for "prod" can\'t bind to it.',
      );
      expect(child?.signals).toEqual([]);
      expect(f.ops.children).toHaveLength(1);
      expect(bytesAt(ledgerPath(f.dir))).toBe(before);
      expect(bytesAt(keyPath(f.dir))).toBe(key);
    } finally {
      f.cleanup();
    }
  });
});

// --- the operator record at every terminal entry point ----------------------

describe("a disabled harness is refused at each terminal entry point and spawns nothing", () => {
  test("a restart of a live daemon exits 38, and the daemon keeps running, never signalled", async () => {
    const f = fixture();
    try {
      expect((await runDaemonCommand(["start", "--no-preflight"], f.opts)).exitCode).toBe(0);
      const child = f.ops.last();
      expect((await runDaemonCommand(["disable"], f.opts)).exitCode).toBe(0);
      const out = await runDaemonCommand(["restart", "--no-preflight"], f.opts);
      expect(out.exitCode).toBe(38);
      expect(out.lines[0]).toStartWith("daemon-fixture: not restarted, it keeps running — ");
      expect(out.lines[0]).toContain("crewhaus daemon enable");
      expect(child?.signals).toEqual([]);
      expect(f.ops.children).toHaveLength(1);
      expect(f.ops.isAlive(child?.pid as number)).toBe(true);
      const restart = receiptsOf(f.dir).find((r) => r["kind"] === "controls.restart");
      expect((restart?.["outcome"] as { code?: string } | undefined)?.code).toBe("disabled");
    } finally {
      f.cleanup();
    }
  });

  test("a group start and a group restart refuse a disabled member and start the others", async () => {
    const g = groupFixture();
    try {
      const off = g.dirOf("archivist");
      expect((await runDaemonCommand(["disable", off], g.opts)).exitCode).toBe(0);
      const started = await runDaemonCommand(
        ["start", "--group", "crew", "--no-preflight"],
        g.opts,
      );
      expect(started.exitCode).not.toBe(0);
      const text = started.lines.join("\n");
      // The disabled member is refused for being disabled, not skipped as not adopted.
      expect(text).toContain("crewhaus daemon enable");
      expect(text).not.toContain("not adopted on this machine");
      expect(g.spawnedNames()).toEqual(["secretary", "chief"]);

      const restarted = await runDaemonCommand(
        ["restart", "--group", "crew", "--no-preflight"],
        g.opts,
      );
      expect(restarted.lines.join("\n")).toContain("crewhaus daemon enable");
      expect(g.spawnedNames().filter((n) => n === "archivist")).toEqual([]);
    } finally {
      g.cleanup();
    }
  });
});

describe("a start on a harness with an approver list names a principal only from the Home that wrote it", () => {
  /**
   * Home A, owned by this process's user; Home B, another root whose records link this
   * user to A's owner; and the fixture harness, whose approver list names A.
   */
  async function homes(f: Fixture) {
    const identity = currentLocalIdentity();
    const a = join(dirname(f.dir), "home-a");
    const setUpA = await ensureAccessSetUp(a, { localActor: localActorOf(identity) });
    if (!setUpA.ok) throw new Error(setUpA.reason);
    const owner = setUpA.result.owner;
    const b = join(dirname(f.dir), "home-b");
    const setUpB = await ensureAccessSetUp(b, {
      localActor: localActorOf({ username: "someone-else", hostname: "elsewhere" }),
    });
    if (!setUpB.ok) throw new Error(setUpB.reason);
    const link = mintId("lnk");
    const at = new Date().toISOString();
    const by = setUpB.result.owner;
    appendFileSync(
      join(b, "access", "principals.jsonl"),
      `${JSON.stringify({ id: owner, kind: "member", state: "active", at, by })}\n`,
    );
    appendFileSync(
      join(b, "access", "links.jsonl"),
      `${JSON.stringify({
        id: link,
        principal: owner,
        provider: "local",
        subjectRef: "e".repeat(64),
        verifiedVia: "owner",
        state: "active",
        at,
        by,
      })}\n`,
    );
    const subjectsFile = join(b, "access", "subjects.json");
    const subjects = JSON.parse(readFileSync(subjectsFile, "utf8")) as {
      links: Record<string, string>;
    };
    subjects.links[link] = localActorOf(identity);
    writeFileSync(subjectsFile, `${JSON.stringify(subjects, null, 2)}\n`);
    const control = join(f.dir, ".crewhaus", "run", "control");
    mkdirSync(control, { recursive: true });
    writeFileSync(
      join(control, "approvers.json"),
      `${JSON.stringify({
        v: 1,
        epoch: 1,
        generatedAt: at,
        harness: "hrn_00000000000000d1",
        owner,
        governedSince: new Date(Date.now() - 86_400_000).toISOString(),
        members: [],
        links: [],
        accessRoot: realpathSync(a),
      })}\n`,
    );
    return { a, b, owner };
  }

  const startAs = async (f: Fixture, hangarRoot: string) => {
    const out = await runDaemonCommand(["start", "--no-preflight"], {
      ...f.opts,
      env: { ...f.opts.env, CREWHAUS_HANGAR_ROOT: hangarRoot },
    });
    expect(out.exitCode).toBe(0);
    const start = receiptsOf(f.dir).find((r) => r["kind"] === "controls.start");
    const read = readDeployments(f.dir);
    const active = read.state === "present" ? read.active : undefined;
    return { actor: start?.["actor"], activatedBy: active?.["activatedBy"] };
  };

  test("under another Home's records the start and its activation record the keyed local actor", async () => {
    const f = fixture();
    try {
      const { b } = await homes(f);
      const { actor, activatedBy } = await startAs(f, b);
      expect(actor).toMatch(/^local:#[0-9a-f]{64}$/);
      expect(activatedBy).toMatch(/^local:#[0-9a-f]{64}$/);
    } finally {
      f.cleanup();
    }
  }, 20_000);

  test("under the Home the approver list names, both record the owner", async () => {
    const f = fixture();
    try {
      const { a, owner } = await homes(f);
      const { actor, activatedBy } = await startAs(f, a);
      expect(actor).toBe(owner);
      expect(activatedBy).toBe(owner);
    } finally {
      f.cleanup();
    }
  }, 20_000);
});
