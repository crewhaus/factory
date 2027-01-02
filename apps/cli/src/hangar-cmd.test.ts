/**
 * Tests for the `crewhaus hangar` verb family (Hangar M1).
 *
 * Every test runs against a temp hangar/registry/watchme root injected
 * through the module's `env` option, so nothing here can touch the real
 * `~/.crewhaus`. Lock semantics are unit-tested with fake pid-liveness
 * probes; the `status --json` running case boots a real in-process
 * `startHangarServer` on an ephemeral port. The subprocesses are the
 * `hangar serve --smoke` end-to-end (the release workflow's smoke entry), one
 * `serve --resident` as the installed service starts it, and the dotenv rows, which need Bun's own `.env` loader; each is spawned with an
 * explicit generous timeout per the CI rule.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { ensureAccessSetUp, loadAccessSnapshot, openAccess } from "@crewhaus/access-control";
import {
  type HangarServer,
  type HangarServerOptions,
  startHangarServer,
} from "@crewhaus/hangar-server";
import {
  openHangarRegistry,
  resolveHangarRoot as registryHangarRoot,
} from "@crewhaus/harness-registry";
import {
  type JobRecord,
  type SupervisedChild,
  createPosixProcessOps,
  processMark,
} from "@crewhaus/harness-supervisor";
import { homeSpawnEnv } from "@crewhaus/harness-supervisor/job-kinds";
import { encodeQr, renderQrLines } from "@crewhaus/qr-code";
import { PLANTED_TEXT, noneRaw, rawMarks } from "./__fixtures__/display-controls";
import { SIGNED_TEMPLATE, templateRegistry } from "./__fixtures__/template-registry";
import { atDispatch } from "./__test__/at-dispatch";
import {
  HANGAR_LOCK_FILENAME,
  type HangarLock,
  LAN_INVITE_TTL_MS,
  LAN_QR_CAPTION,
  RESIDENT_TAKEOVER_POLL_MS,
  acquireHangarLock,
  confirmAtTerminal,
  defaultIsPidAlive,
  heldSupervisors,
  lanInviteUrl,
  lockMode,
  lockState,
  qrBlockLines,
  readHangarLock,
  releaseHangarLock,
  resolveHangarRoot,
  runHangarCommand,
  writeHangarLock,
} from "./hangar-cmd";
import type { InterfaceMap } from "./lan-address";

// `tsc -b` also compiles this file into `dist/`; resolve the CLI entrypoint
// from the source tree so the dist test copy can still spawn it.
const SRC_DIR = import.meta.dir.replace(/([/\\])dist$/, "$1src");
const CLI_PATH = join(SRC_DIR, "index.ts");

const TMP_ROOTS: string[] = [];
afterAll(() => {
  for (const dir of TMP_ROOTS) rmSync(dir, { recursive: true, force: true });
});

type Workspace = {
  readonly root: string;
  readonly hangarRoot: string;
  readonly env: Record<string, string | undefined>;
};

function newWorkspace(): Workspace {
  const root = mkdtempSync(join(tmpdir(), "crewhaus-hangar-cmd-"));
  TMP_ROOTS.push(root);
  const hangarRoot = join(root, "hangar");
  return {
    root,
    hangarRoot,
    env: {
      CREWHAUS_HANGAR_ROOT: hangarRoot,
      CREWHAUS_REGISTRY_ROOT: join(root, "registry"),
      CREWHAUS_WATCHME_ROOT: join(root, "watchme"),
    },
  };
}

const LOCK: HangarLock = {
  pid: 4242,
  startedAt: "2026-08-03T00:00:00.000Z",
  port: 4200,
  url: "http://127.0.0.1:4200",
};

/** A computer booted a day before {@link LOCK}, whose pid started a second before it. */
const BOOTED_BEFORE_LOCK = {
  bootTimeMs: () => Date.parse("2026-08-02T00:00:00.000Z"),
  processStartMs: () => Date.parse("2026-08-02T23:59:59.000Z"),
};

/** The one sentence for a lock whose live process could not be confirmed as its Home. */
const unconfirmed = (ws: Workspace, pid = LOCK.pid): string =>
  `Process ${pid} is running, but could not be confirmed as the Home that wrote ${join(ws.hangarRoot, HANGAR_LOCK_FILENAME)}. If Home is running here, restart it; if not, delete that file and run \`crewhaus hangar\`.`;

// ---------------------------------------------------------------------------
// Lock helpers
// ---------------------------------------------------------------------------

describe("hangar lock helpers", () => {
  test("acquire on an empty root writes the lock (atomic file, JSON roundtrip)", () => {
    const ws = newWorkspace();
    const got = acquireHangarLock(ws.hangarRoot, LOCK, () => true);
    expect(got.ok).toBe(true);
    if (got.ok) expect(got.staleNote).toBeUndefined();
    expect(readHangarLock(ws.hangarRoot)).toEqual(LOCK);
    // No tmp file left behind by the tmp+rename write.
    expect(existsSync(join(ws.hangarRoot, `${HANGAR_LOCK_FILENAME}.${LOCK.pid}.tmp`))).toBe(false);
  });

  test("a live foreign pid refuses the acquire and keeps the original lock", () => {
    const ws = newWorkspace();
    writeHangarLock(ws.hangarRoot, LOCK);
    const got = acquireHangarLock(ws.hangarRoot, { ...LOCK, pid: 5555 }, () => true);
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.existing).toEqual(LOCK);
    expect(readHangarLock(ws.hangarRoot)?.pid).toBe(4242);
  });

  test("a stale lock (dead pid) is replaced with a note", () => {
    const ws = newWorkspace();
    writeHangarLock(ws.hangarRoot, LOCK);
    const got = acquireHangarLock(ws.hangarRoot, { ...LOCK, pid: 5555 }, () => false);
    expect(got.ok).toBe(true);
    if (got.ok) expect(got.staleNote).toContain("stale hangar.lock left by pid 4242");
    expect(readHangarLock(ws.hangarRoot)?.pid).toBe(5555);
  });

  test("re-acquiring under the same pid rewrites without a stale note", () => {
    const ws = newWorkspace();
    writeHangarLock(ws.hangarRoot, LOCK);
    const got = acquireHangarLock(ws.hangarRoot, { ...LOCK, port: 4321 }, () => {
      throw new Error("liveness must not be probed for our own pid");
    });
    expect(got.ok).toBe(true);
    if (got.ok) expect(got.staleNote).toBeUndefined();
    expect(readHangarLock(ws.hangarRoot)?.port).toBe(4321);
  });

  test("a corrupt lock file reads as absent and is replaced silently", () => {
    const ws = newWorkspace();
    mkdirSync(ws.hangarRoot, { recursive: true });
    writeFileSync(join(ws.hangarRoot, HANGAR_LOCK_FILENAME), "not json{{{\n");
    expect(readHangarLock(ws.hangarRoot)).toBeUndefined();
    const got = acquireHangarLock(ws.hangarRoot, LOCK, () => true);
    expect(got.ok).toBe(true);
    expect(readHangarLock(ws.hangarRoot)).toEqual(LOCK);
  });

  test("release removes only our own lock, never a foreign pid's", () => {
    const ws = newWorkspace();
    writeHangarLock(ws.hangarRoot, LOCK);
    releaseHangarLock(ws.hangarRoot, 9999); // foreign pid — must be a no-op
    expect(readHangarLock(ws.hangarRoot)).toEqual(LOCK);
    releaseHangarLock(ws.hangarRoot, LOCK.pid);
    expect(readHangarLock(ws.hangarRoot)).toBeUndefined();
    releaseHangarLock(ws.hangarRoot, LOCK.pid); // idempotent on absence
  });

  test("defaultIsPidAlive: our own pid is alive; non-positive pids are not", () => {
    expect(defaultIsPidAlive(process.pid)).toBe(true);
    expect(defaultIsPidAlive(0)).toBe(false);
    expect(defaultIsPidAlive(-5)).toBe(false);
    expect(defaultIsPidAlive(1.5)).toBe(false);
  });

  test("resolveHangarRoot: explicit env wins, else <registryRoot>/hangar", () => {
    expect(resolveHangarRoot({ CREWHAUS_HANGAR_ROOT: "/tmp/hr" })).toBe("/tmp/hr");
    expect(resolveHangarRoot({ CREWHAUS_REGISTRY_ROOT: "/tmp/reg" })).toBe("/tmp/reg/hangar");
  });

  test("resolveHangarRoot is the registry package's resolver itself, not a copy of it", () => {
    // The fleet tools and the runtime-state floor resolve Hangar's directory with
    // the same function, so a copy reintroduced here, however faithful, fails.
    expect(resolveHangarRoot).toBe(registryHangarRoot);
  });
});

/**
 * Boot `serve` against a server that binds nothing, wait for it to settle,
 * then take it down with SIGTERM. Returns the options the server factory was
 * HANDED.
 *
 * That return value is the point: a boot flag that is parsed and then dropped
 * looks exactly like a flag nobody added, which is how M4's `--read-only` and
 * its remote-bind gate both shipped inert. Asserting on the constant, or on
 * the parser, would have passed either way.
 */
async function driveServe(
  argv: readonly string[],
  opts: {
    readonly env: Record<string, string | undefined>;
    readonly platform?: string;
    readonly write?: (line: string) => void;
    readonly networkInterfaces?: () => InterfaceMap;
    readonly columns?: number;
    readonly color?: boolean;
    readonly openBrowser?: (url: string) => void;
  },
): Promise<HangarServerOptions[]> {
  const seen: HangarServerOptions[] = [];
  const baseline = process.listenerCount("SIGTERM");
  const run = runHangarCommand(
    ["serve", ...(opts.openBrowser !== undefined ? [] : ["--no-open"]), ...argv],
    {
      env: opts.env,
      ...(opts.platform !== undefined ? { platform: opts.platform } : {}),
      pid: 4242,
      isPidAlive: () => false,
      write: opts.write ?? ((): void => {}),
      ...(opts.networkInterfaces !== undefined
        ? { networkInterfaces: opts.networkInterfaces }
        : {}),
      ...(opts.columns !== undefined ? { columns: opts.columns } : {}),
      ...(opts.color !== undefined ? { color: opts.color } : {}),
      ...(opts.openBrowser !== undefined ? { openBrowser: opts.openBrowser } : {}),
      startServer: (options) => {
        seen.push(options);
        return fakeServer({ handles: new Map(), runningJobs: [] }, [], options.hostname);
      },
      exit: () => {},
    },
  );
  await awaitSignalWait(baseline);
  process.emit("SIGTERM");
  await run;
  return seen;
}

/** The sentinel a boot refusal must never reach. */
const SERVER_FACTORY_REACHED = "the server factory was reached — the refusal did not fire";

/**
 * Drive `serve` expecting it to REFUSE before anything boots.
 *
 * The server factory is injected and throws, so a gate that silently stops
 * firing fails this suite fast and loudly instead of binding a real socket
 * (`--host 0.0.0.0` would bind every interface on the machine running the
 * tests) and then blocking until a signal that never comes.
 */
function refuseServe(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  networkInterfaces?: () => InterfaceMap,
): Promise<unknown> {
  return runHangarCommand(["serve", "--no-open", ...argv], {
    env,
    pid: 4242,
    isPidAlive: () => false,
    write: () => {},
    ...(networkInterfaces !== undefined ? { networkInterfaces } : {}),
    startServer: () => {
      throw new Error(SERVER_FACTORY_REACHED);
    },
    exit: () => {},
  });
}

/** A laptop whose only usable address hides behind a VPN and two radios. */
const LAN_INTERFACES: InterfaceMap = {
  lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
  utun0: [{ address: "fe80::da12:389f:2939:f760", family: "IPv6", internal: false }],
  en0: [{ address: "192.168.7.31", family: "IPv4", internal: false }],
};

/** Nothing but loopback — a machine off every network. */
const NO_LAN_INTERFACES: InterfaceMap = {
  lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
};

/** Collect what `serve` streamed to its write sink. */
function sink(): { lines: string[]; write: (line: string) => void } {
  const lines: string[] = [];
  return { lines, write: (line: string) => lines.push(line) };
}

// ---------------------------------------------------------------------------
// serve --lan + the QR code
// ---------------------------------------------------------------------------

describe("hangar serve --lan", () => {
  test("binds the LAN address the picker chose, not a wildcard", async () => {
    const ws = newWorkspace();
    const seen = await driveServe(["--lan"], {
      env: ws.env,
      networkInterfaces: () => LAN_INTERFACES,
    });
    // A concrete address, because the server interpolates whatever it is
    // handed into its advertised url — `0.0.0.0` would be written into the
    // lock, printed by `status`, and openable by nothing.
    expect(seen[0]?.hostname).toBe("192.168.7.31");
  });

  test("is its own HM-201 opt-in — no environment variable required", async () => {
    const ws = newWorkspace();
    // The same address via --host is refused without the variable...
    await expect(refuseServe(["--host", "192.168.7.31"], ws.env)).rejects.toThrow(
      /binds beyond loopback/,
    );
    // ...while --lan, which IS the deliberate visible act the variable asks
    // for, reaches the server on its own.
    const seen = await driveServe(["--lan"], {
      env: ws.env,
      networkInterfaces: () => LAN_INTERFACES,
    });
    expect(seen[0]?.hostname).toBe("192.168.7.31");
  });

  test("still REQUIRES auth, and refuses to be combined with --host or --smoke", async () => {
    const ws = newWorkspace();
    await expect(
      runHangarCommand(["serve", "--lan", "--no-auth"], { env: ws.env }),
    ).rejects.toThrow(/--lan exposes the console beyond loopback and REQUIRES auth/);
    await expect(
      runHangarCommand(["serve", "--lan", "--host", "0.0.0.0"], { env: ws.env }),
    ).rejects.toThrow(/pass one or the other/);
    await expect(runHangarCommand(["serve", "--lan", "--smoke"], { env: ws.env })).rejects.toThrow(
      /--smoke .*cannot combine with --lan/,
    );
  });

  test("refuses before booting when the machine has no LAN address", async () => {
    const ws = newWorkspace();
    await expect(refuseServe(["--lan"], ws.env, () => NO_LAN_INTERFACES)).rejects.toThrow(
      /found no LAN address/,
    );
    // Refused early: no socket, and no lock left behind.
    await expect(refuseServe(["--lan"], ws.env, () => NO_LAN_INTERFACES)).rejects.not.toThrow(
      new RegExp(SERVER_FACTORY_REACHED),
    );
    expect(existsSync(join(ws.hangarRoot, HANGAR_LOCK_FILENAME))).toBe(false);
  });

  test("prints a QR code that encodes a single-use viewer invite to the LAN address", async () => {
    const ws = newWorkspace();
    const out = sink();
    const opened: string[] = [];
    await driveServe(["--lan"], {
      env: ws.env,
      networkInterfaces: () => LAN_INTERFACES,
      write: out.write,
      color: false,
      columns: 200,
      openBrowser: (url) => opened.push(url),
    });
    const printed = out.lines.join("\n");
    // The address the fake server composed, the invite page, and the code in the fragment.
    const url = out.lines.find((line) => line.startsWith("http://192.168.7.31:4321/invite#c="));
    expect(url).toMatch(/^http:\/\/192\.168\.7\.31:4321\/invite#c=chi_[A-Za-z0-9_-]{43}$/);
    const code = (url as string).slice("http://192.168.7.31:4321/invite#c=".length);
    expect(lanInviteUrl("http://192.168.7.31:4321", code)).toBe(url as string);
    // The printed block is exactly the one that link makes: the code really is the link.
    const block = qrBlockLines(url as string, {
      color: false,
      columns: 200,
      caption: LAN_QR_CAPTION,
    });
    const at = out.lines.indexOf(LAN_QR_CAPTION);
    expect(at).toBeGreaterThan(-1);
    expect(out.lines.slice(at, at + block.length)).toEqual(block);
    expect(printed).toContain("works once, for 10 minutes");
    // The invite: a viewer of the whole Home, for 10 minutes.
    const read = loadAccessSnapshot(ws.hangarRoot);
    if (read.state !== "present") throw new Error("no access records");
    expect(read.snapshot.invites).toHaveLength(1);
    const invite = read.snapshot.invites[0];
    expect([invite?.role, invite?.scope, invite?.state]).toEqual(["viewer", "home", "open"]);
    expect(Date.parse(invite?.expiresAt as string) - Date.parse(invite?.at as string)).toBe(
      LAN_INVITE_TTL_MS,
    );
    // The summary names the interface and the exposure; nothing carries Home's own key.
    expect(printed).toContain("on en0 — every device on this network can reach this console");
    expect(printed).not.toContain("fake-token");
    expect(printed).not.toContain("#t=");
    expect(opened.join(" ")).not.toContain("fake-token");
  });

  test("starts only for a person: no invite is made and no browser opened for an agent or a job", async () => {
    for (const marks of [{ CREWHAUS_AGENT_TOOL: "Bash" }, homeSpawnEnv({}, undefined, {})]) {
      const ws = newWorkspace();
      const opened: string[] = [];
      const start = (argv: readonly string[], env: Record<string, string | undefined>) =>
        atDispatch(["hangar", ...argv], env, () =>
          runHangarCommand(argv, {
            env: { ...ws.env, ...env },
            isPidAlive: () => true,
            ...BOOTED_BEFORE_LOCK,
            networkInterfaces: () => LAN_INTERFACES,
            openBrowser: (url) => opened.push(url),
            startServer: () => {
              throw new Error(SERVER_FACTORY_REACHED);
            },
          }),
        );
      const lan = ["--lan", "--lan-role", "owner"];
      for (const argv of [lan, ["serve", ...lan], ["serve", "--no-auth"]]) {
        expect([argv.join(" "), (await start(argv, marks)).exitCode]).toEqual([argv.join(" "), 51]);
        // In a person's terminal the same tokens get as far as the server.
        await expect(start(argv, {})).rejects.toThrow(SERVER_FACTORY_REACHED);
      }
      // Where the installed service runs, starting Home opens it, signed in.
      writeHangarLock(ws.hangarRoot, { ...LOCK, mode: "resident" });
      for (const argv of [[], ["serve"]]) {
        expect((await start(argv, marks)).exitCode).toBe(51);
      }
      expect(opened).toEqual([]);
      const access = loadAccessSnapshot(ws.hangarRoot);
      expect(access.state === "present" ? access.snapshot.invites : []).toEqual([]);
      expect((await start([], {})).exitCode).toBe(0);
      expect(opened).toHaveLength(1);
    }
  });

  test("--lan-role gives the invite another role, and needs --lan", async () => {
    const ws = newWorkspace();
    await driveServe(["--lan", "--lan-role", "operator"], {
      env: ws.env,
      networkInterfaces: () => LAN_INTERFACES,
      color: false,
      columns: 200,
    });
    const read = loadAccessSnapshot(ws.hangarRoot);
    if (read.state !== "present") throw new Error("no access records");
    expect(read.snapshot.invites.map((i) => [i.role, i.scope])).toEqual([["operator", "home"]]);
    await expect(
      runHangarCommand(["serve", "--lan-role", "operator"], { env: ws.env }),
    ).rejects.toThrow(/add --lan/);
    await expect(
      runHangarCommand(["serve", "--lan", "--lan-role", "admin"], { env: ws.env }),
    ).rejects.toThrow(/--lan-role takes one of viewer, operator, maintainer, owner/);
  });

  test("--no-qr boots the LAN console without printing one", async () => {
    const ws = newWorkspace();
    const out = sink();
    await driveServe(["--lan", "--no-qr"], {
      env: ws.env,
      networkInterfaces: () => LAN_INTERFACES,
      write: out.write,
      color: false,
      columns: 200,
    });
    const printed = out.lines.join("\n");
    expect(printed).not.toContain(LAN_QR_CAPTION);
    expect(printed).not.toContain("/invite#c=");
    expect(printed).not.toContain("\u2588");
    // The console itself is unaffected.
    expect(printed).toContain("http://192.168.7.31:4321");
  });

  test("says so rather than wrapping when the terminal is too narrow", async () => {
    const ws = newWorkspace();
    const out = sink();
    await driveServe(["--lan"], {
      env: ws.env,
      networkInterfaces: () => LAN_INTERFACES,
      write: out.write,
      color: false,
      columns: 20,
    });
    const printed = out.lines.join("\n");
    // A wrapped QR code is not a degraded QR code, it is a picture.
    expect(printed).toMatch(/needs \d+ columns and this terminal has 20/);
    expect(printed).toContain("crewhaus hangar qr");
    expect(printed).not.toContain("\u2588");
  });

  test("a loopback boot prints no QR, but does name the flag that would", async () => {
    const ws = newWorkspace();
    const out = sink();
    await driveServe([], { env: ws.env, write: out.write, color: false, columns: 200 });
    const printed = out.lines.join("\n");
    expect(printed).not.toContain("\u2588");
    expect(printed).toContain("crewhaus hangar --lan");
  });
});

// ---------------------------------------------------------------------------
// qr
// ---------------------------------------------------------------------------

describe("hangar qr", () => {
  test("shows a fresh single-use invite for the running console each time, and no key", async () => {
    const ws = newWorkspace();
    mkdirSync(ws.hangarRoot, { recursive: true });
    writeFileSync(join(ws.hangarRoot, "token"), "lan-token\n");
    writeHangarLock(ws.hangarRoot, {
      pid: 4242,
      startedAt: "2026-09-17T00:00:00.000Z",
      port: 4200,
      url: "http://192.168.7.31:4200",
    });
    const links: string[] = [];
    for (const _ of [1, 2]) {
      const result = await runHangarCommand(["qr"], {
        env: ws.env,
        isPidAlive: () => true,
        color: false,
        columns: 200,
      });
      expect(result.exitCode).toBe(0);
      const link = result.lines.find((line) =>
        line.startsWith("http://192.168.7.31:4200/invite#c="),
      );
      expect(link).toBeDefined();
      const want = qrBlockLines(link as string, {
        color: false,
        columns: 200,
        caption: LAN_QR_CAPTION,
      });
      for (const line of want) expect(result.lines).toContain(line);
      expect(result.lines.join("\n")).not.toContain("lan-token");
      links.push(link as string);
    }
    expect(new Set(links).size).toBe(2);
    const read = loadAccessSnapshot(ws.hangarRoot);
    if (read.state !== "present") throw new Error("no access records");
    expect(read.snapshot.invites.map((i) => i.role)).toEqual(["viewer", "viewer"]);
  });

  test("refuses for a loopback console, and names the flag that fixes it", async () => {
    const ws = newWorkspace();
    writeHangarLock(ws.hangarRoot, LOCK); // url is http://127.0.0.1:4200
    const got = await runHangarCommand(["qr"], { env: ws.env, isPidAlive: () => true });
    expect(got.exitCode).toBe(1);
    expect(got.lines.join(" ")).toContain("only this machine can reach");
    expect(got.lines.join(" ")).toContain("crewhaus hangar --lan");
  });

  test("refuses when nothing is running", async () => {
    const ws = newWorkspace();
    const got = await runHangarCommand(["qr"], { env: ws.env, isPidAlive: () => false });
    expect(got.exitCode).toBe(1);
    expect(got.lines.join(" ")).toContain("hangar is not running");
  });

  test("--ascii avoids the half-block characters", async () => {
    const ws = newWorkspace();
    mkdirSync(ws.hangarRoot, { recursive: true });
    writeFileSync(join(ws.hangarRoot, "token"), "t\n");
    writeHangarLock(ws.hangarRoot, {
      pid: 4242,
      startedAt: "2026-09-17T00:00:00.000Z",
      port: 4200,
      url: "http://10.0.0.9:4200",
    });
    const got = await runHangarCommand(["qr", "--ascii", "--no-color"], {
      env: ws.env,
      isPidAlive: () => true,
      columns: 400,
    });
    expect(got.exitCode).toBe(0);
    const body = got.lines.join("\n");
    expect(body).not.toContain("\u2580");
    expect(body).not.toContain("\u2584");
    expect(body).toContain("\u2588");
  });
});

// ---------------------------------------------------------------------------
// serve — argument validation + live-refusal (no server boots here)
// ---------------------------------------------------------------------------

describe("hangar serve argument validation", () => {
  test("--host with --no-auth is rejected (exposed bind REQUIRES auth)", () => {
    const ws = newWorkspace();
    expect(
      runHangarCommand(["serve", "--host", "0.0.0.0", "--no-auth"], { env: ws.env }),
    ).rejects.toThrow(/--host .*REQUIRES auth.*drop --no-auth/);
  });

  test("HM-201: a non-loopback --host is REFUSED without the opt-in variable", async () => {
    const ws = newWorkspace();
    // The two that look the most harmless are the most exposing: `0.0.0.0`
    // and `::` bind every interface the machine has.
    for (const host of ["0.0.0.0", "::", "192.168.1.10"]) {
      await expect(refuseServe(["--host", host], ws.env)).rejects.toThrow(/binds beyond loopback/);
    }
    // The refusal names the variable AND the supported answer — an error
    // that withholds the escape hatch just gets worked around with something
    // worse.
    await expect(refuseServe(["--host", "0.0.0.0"], ws.env)).rejects.toThrow(
      /CREWHAUS_HANGAR_ALLOW_REMOTE=1.*Tailscale, an SSH tunnel/,
    );
    // A typo in the variable fails CLOSED: the check is an allow-list.
    await expect(
      refuseServe(["--host", "0.0.0.0"], { ...ws.env, CREWHAUS_HANGAR_ALLOW_REMOTE: "yes" }),
    ).rejects.toThrow(/binds beyond loopback/);
    // …and the gate runs BEFORE anything is booted: no socket, no lock.
    await expect(refuseServe(["--host", "0.0.0.0"], ws.env)).rejects.not.toThrow(
      new RegExp(SERVER_FACTORY_REACHED),
    );
    expect(existsSync(join(ws.hangarRoot, HANGAR_LOCK_FILENAME))).toBe(false);
  });

  test("HM-201: a loopback --host never needs the opt-in", async () => {
    const ws = newWorkspace();
    for (const host of ["127.0.0.1", "localhost", "::1", "127.0.0.2"]) {
      const seen = await driveServe(["--host", host], { env: ws.env });
      expect(seen[0]?.hostname).toBe(host);
    }
  });

  test("HM-201: with the opt-in set, the remote host reaches the server", async () => {
    const ws = newWorkspace();
    const seen = await driveServe(["--host", "0.0.0.0"], {
      env: { ...ws.env, CREWHAUS_HANGAR_ALLOW_REMOTE: "1" },
    });
    expect(seen[0]?.hostname).toBe("0.0.0.0");
  });

  test("Home offers the signed templates of the registry its environment names, and no other", async () => {
    const ws = newWorkspace();
    const made = templateRegistry(ws.root);
    const [named] = await driveServe([], { env: { ...ws.env, ...made.env } });
    expect(await named?.signedTemplates?.()).toEqual({
      templates: [SIGNED_TEMPLATE],
      reason: null,
    });
    const { CREWHAUS_TEMPLATE_REGISTRY: _, ...keyOnly } = made.env;
    const [none] = await driveServe([], { env: { ...ws.env, ...keyOnly } });
    expect(await none?.signedTemplates?.()).toEqual({ templates: [], reason: null });
  });

  test("--read-only and --read-only-locked reach the server (the flag the 403 remedy names)", async () => {
    const ws = newWorkspace();
    const plain = await driveServe(["--read-only"], { env: ws.env });
    expect(plain[0]?.readOnly).toBe(true);
    expect(plain[0]?.readOnlyLocked).toBeUndefined();

    // The lock is the strictly stronger posture, so it implies read-only: an
    // operator who types only the lock must not get a WRITABLE console
    // because they omitted the weaker flag.
    const locked = await driveServe(["--read-only-locked"], { env: ws.env });
    expect(locked[0]?.readOnly).toBe(true);
    expect(locked[0]?.readOnlyLocked).toBe(true);

    // …and a plain boot stays writable.
    const open = await driveServe([], { env: ws.env });
    expect(open[0]?.readOnly).toBeUndefined();
    expect(open[0]?.readOnlyLocked).toBeUndefined();
  });

  test("--no-auth is refused while anyone other than the owner has access", async () => {
    const ws = newWorkspace();
    const setUp = await ensureAccessSetUp(ws.hangarRoot, { localActor: "local:tester@test-host" });
    if (!setUp.ok) throw new Error(setUp.reason);
    // The owner alone: allowed.
    const seen = await driveServe(["--no-auth"], { env: ws.env });
    expect(seen[0]?.noAuth).toBe(true);
    const granted = await openAccess(ws.hangarRoot).grant(
      { principal: setUp.result.owner },
      { member: "Ana", create: true, role: "viewer", scope: "home" },
    );
    if (!granted.ok) throw new Error(granted.reason);
    await expect(refuseServe(["--no-auth"], ws.env)).rejects.toThrow(
      /someone else has access to this Home/,
    );
  });

  test("--no-auth is refused while a trusted proxy is set", async () => {
    const ws = newWorkspace();
    mkdirSync(ws.hangarRoot, { recursive: true });
    writeFileSync(
      join(ws.hangarRoot, "settings.json"),
      JSON.stringify({
        access: {
          trustedProxy: {
            header: "X-Auth-User",
            hosts: [],
            peers: ["127.0.0.1/32"],
            secretDigest: "0".repeat(64),
          },
        },
      }),
    );
    await expect(refuseServe(["--no-auth"], ws.env)).rejects.toThrow(/a trusted proxy is set/);
  });

  test("--smoke with --no-auth and --smoke with --port are rejected", () => {
    const ws = newWorkspace();
    expect(runHangarCommand(["serve", "--smoke", "--no-auth"], { env: ws.env })).rejects.toThrow(
      /--smoke .*cannot combine with --no-auth/,
    );
    expect(
      runHangarCommand(["serve", "--smoke", "--port", "4201"], { env: ws.env }),
    ).rejects.toThrow(/--smoke always boots on an ephemeral port/);
  });

  test("bad --port, unknown flag, unknown verb are rejected", () => {
    const ws = newWorkspace();
    expect(runHangarCommand(["serve", "--port", "70000"], { env: ws.env })).rejects.toThrow(
      /--port must be an integer 0\.\.65535/,
    );
    expect(runHangarCommand(["serve", "--nope"], { env: ws.env })).rejects.toThrow(
      /unknown flag "--nope"/,
    );
    expect(runHangarCommand(["bogus"], { env: ws.env })).rejects.toThrow(
      /unknown hangar verb "bogus".*serve \| status \| open/,
    );
  });

  test("a live lock refuses a second serve before anything boots", () => {
    const ws = newWorkspace();
    writeHangarLock(ws.hangarRoot, LOCK);
    expect(
      runHangarCommand(["serve"], {
        env: ws.env,
        pid: 5555,
        isPidAlive: () => true,
        ...BOOTED_BEFORE_LOCK,
      }),
    ).rejects.toThrow(/already running at http:\/\/127\.0\.0\.1:4200 \(pid 4242\).*hangar open/);
  });

  test("--help prints usage: a one-time link signs a browser in; Home's own key stays here", async () => {
    const out = await runHangarCommand(["--help"]);
    expect(out.exitCode).toBe(0);
    const text = out.lines.join("\n");
    expect(text).toContain("signs in through a one-time link");
    expect(text).toContain("crewhaus hangar rotate-token [--socket-only | --tcp]");
    expect(text).toContain("--allow-host <name>");
    expect(text).not.toContain("#fragment");
  });

  test("--allow-host reaches the server, repeatable", async () => {
    const ws = newWorkspace();
    const seen = await driveServe(["--allow-host", "home.lan", "--allow-host", "nas.local"], {
      env: ws.env,
    });
    expect(seen[0]?.allowHosts).toEqual(["home.lan", "nas.local"]);
    const none = await driveServe([], { env: ws.env });
    expect(none[0]?.allowHosts).toBeUndefined();
    await expect(
      runHangarCommand(["serve", "--allow-host", "bad name"], { env: ws.env }),
    ).rejects.toThrow(/--allow-host takes a host name/);
  });
});

// ---------------------------------------------------------------------------
// status / open (running case boots an in-process ephemeral server)
// ---------------------------------------------------------------------------

describe("hangar status / open", () => {
  test("status --json reports not-running on a fresh root", async () => {
    const ws = newWorkspace();
    const out = await runHangarCommand(["status", "--json"], { env: ws.env });
    expect(out.exitCode).toBe(0);
    const body = JSON.parse(out.lines.join("\n")) as Record<string, unknown>;
    expect(body["running"]).toBe(false);
    expect(body["staleLock"]).toBe(false);
    expect(body["hangarRoot"]).toBe(ws.hangarRoot);
    expect(body["lockPath"]).toBe(join(ws.hangarRoot, HANGAR_LOCK_FILENAME));
    expect(String(body["registryPath"])).toEndWith("harnesses.json");
    expect(body["harnessCount"]).toBe(0);
    expect(body["tokenPresent"]).toBe(false);
  });

  test("status reports a stale lock without deleting it", async () => {
    const ws = newWorkspace();
    writeHangarLock(ws.hangarRoot, LOCK);
    const out = await runHangarCommand(["status"], { env: ws.env, isPidAlive: () => false });
    expect(out.exitCode).toBe(0);
    const text = out.lines.join("\n");
    expect(text).toContain("hangar: not running");
    expect(text).toContain("stale hangar.lock");
    expect(text).toContain("pid 4242 is dead");
    expect(readHangarLock(ws.hangarRoot)).toEqual(LOCK); // status never mutates
  });

  test("status --json reports a running server booted through startHangarServer", async () => {
    const ws = newWorkspace();
    const server = startHangarServer({
      port: 0,
      root: ws.hangarRoot,
      registryRoot: ws.env["CREWHAUS_REGISTRY_ROOT"] as string,
      env: { CREWHAUS_WATCHME_ROOT: ws.env["CREWHAUS_WATCHME_ROOT"] },
      onWarn: () => {},
    });
    try {
      writeHangarLock(ws.hangarRoot, {
        pid: process.pid,
        startedAt: new Date().toISOString(),
        port: server.port,
        url: server.url,
      });
      const out = await runHangarCommand(["status", "--json"], { env: ws.env });
      const body = JSON.parse(out.lines.join("\n")) as Record<string, unknown>;
      expect(body["running"]).toBe(true);
      expect(body["pid"]).toBe(process.pid);
      expect(body["port"]).toBe(server.port);
      expect(body["url"]).toBe(server.url);
      expect(body["tokenPresent"]).toBe(true); // the boot minted <hangarRoot>/token
    } finally {
      await server.stop();
    }
  });

  test("open on a stopped console exits 1 with the boot hint", async () => {
    const ws = newWorkspace();
    const opened: string[] = [];
    const out = await runHangarCommand(["open"], {
      env: ws.env,
      openBrowser: (url) => opened.push(url),
    });
    expect(out.exitCode).toBe(1);
    expect(out.lines[0]).toContain("not running");
    expect(out.lines[0]).toContain("crewhaus hangar");
    expect(opened).toEqual([]);
  });

  test("open with no answer from the console opens the bare address, never the key", async () => {
    const ws = newWorkspace();
    mkdirSync(ws.hangarRoot, { recursive: true });
    writeFileSync(join(ws.hangarRoot, "token"), "tok-abc123\n");
    // Nothing is listening on this port, so no link can be minted.
    writeHangarLock(ws.hangarRoot, {
      ...LOCK,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      url: "http://127.0.0.1:4321",
    });
    const opened: string[] = [];
    const out = await runHangarCommand(["open"], {
      env: ws.env,
      openBrowser: (url) => opened.push(url),
    });
    expect(out.exitCode).toBe(0);
    expect(opened).toEqual(["http://127.0.0.1:4321"]);
    expect(out.lines.join(" ")).not.toContain("tok-abc123");
    expect(out.lines.join(" ")).toContain("sign in there");
  });

  test("open signs a browser in through a single-use link minted over home.sock", async () => {
    const ws = newWorkspace();
    const server = startHangarServer({
      port: 0,
      root: ws.hangarRoot,
      registryRoot: ws.env["CREWHAUS_REGISTRY_ROOT"] as string,
      env: ws.env,
      onWarn: () => {},
    });
    try {
      writeHangarLock(ws.hangarRoot, {
        ...LOCK,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        port: server.port,
        url: server.url,
      });
      const opened: string[] = [];
      const out = await runHangarCommand(["open"], {
        env: ws.env,
        openBrowser: (url) => opened.push(url),
      });
      expect(out.exitCode).toBe(0);
      expect(out.lines).toEqual(["opened Home in your browser"]);
      const handed = opened[0] as string;
      expect(handed).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/boot\/[0-9a-f]{64}$/);
      expect(handed).not.toContain(server.token as string);
      // It is a real, single-use link: it redirects once to a one-time code.
      const first = await fetch(handed, { redirect: "manual" });
      expect(first.status).toBe(302);
      expect(first.headers.get("location")).toMatch(/^\/#x=[A-Za-z0-9_-]{43}$/);
      expect((await fetch(handed, { redirect: "manual" })).status).toBe(404);
    } finally {
      await server.stop();
    }
  });

  test("open --print prints a one-time /boot/ link instead of opening it", async () => {
    const ws = newWorkspace();
    const server = startHangarServer({
      port: 0,
      root: ws.hangarRoot,
      registryRoot: ws.env["CREWHAUS_REGISTRY_ROOT"] as string,
      env: ws.env,
      onWarn: () => {},
    });
    try {
      writeHangarLock(ws.hangarRoot, {
        ...LOCK,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        port: server.port,
        url: server.url,
      });
      const opened: string[] = [];
      const out = await runHangarCommand(["open", "--print"], {
        env: ws.env,
        openBrowser: (url) => opened.push(url),
      });
      expect(out.exitCode).toBe(0);
      expect(opened).toEqual([]);
      expect(out.lines[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/boot\/[0-9a-f]{64}$/);
      expect(out.lines.join("\n")).not.toContain(server.token as string);
    } finally {
      await server.stop();
    }
  });

  test("open names rotate-token when Home refuses the key in the file", async () => {
    const ws = newWorkspace();
    const server = startHangarServer({
      port: 0,
      root: ws.hangarRoot,
      registryRoot: ws.env["CREWHAUS_REGISTRY_ROOT"] as string,
      env: ws.env,
      onWarn: () => {},
    });
    try {
      writeHangarLock(ws.hangarRoot, {
        ...LOCK,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        port: server.port,
        url: server.url,
      });
      // Recorded by a rotation, then the file replaced behind Home's back.
      const rotated = await runHangarCommand(["rotate-token"], {
        env: ws.env,
        identity: { username: "tester", hostname: "test-host" },
      });
      expect(rotated.exitCode).toBe(0);
      writeFileSync(join(ws.hangarRoot, "token"), `${"cd".repeat(32)}\n`, { mode: 0o600 });
      for (const argv of [["open"], ["open", "--print"]]) {
        const opened: string[] = [];
        const out = await runHangarCommand(argv, {
          env: ws.env,
          openBrowser: (url) => opened.push(url),
        });
        expect(out.exitCode).toBe(1);
        expect(opened).toEqual([]);
        expect(out.lines.join("\n")).toContain("is not the one Home recorded");
        expect(out.lines.join("\n")).toContain("crewhaus hangar rotate-token");
        expect(out.lines.join("\n")).not.toContain("cd".repeat(32));
      }
    } finally {
      await server.stop();
    }
  });

  test("rotate-token against a running Home: the old key is refused at once, the new one works", async () => {
    const ws = newWorkspace();
    const server = startHangarServer({
      port: 0,
      root: ws.hangarRoot,
      registryRoot: ws.env["CREWHAUS_REGISTRY_ROOT"] as string,
      env: ws.env,
      onWarn: () => {},
    });
    try {
      const old = server.token as string;
      const ask = (token: string) =>
        fetch(`${server.url}/api/version`, { headers: { authorization: `Bearer ${token}` } });
      expect((await ask(old)).status).toBe(200);
      const out = await runHangarCommand(["rotate-token"], {
        env: ws.env,
        identity: { username: "tester", hostname: "test-host" },
      });
      expect(out.exitCode).toBe(0);
      const fresh = readFileSync(join(ws.hangarRoot, "token"), "utf8").trim();
      expect(fresh).not.toBe(old);
      // The key is never printed.
      expect(out.lines.join("\n")).not.toContain(fresh);
      expect(out.lines.join("\n")).toContain("the old one no longer works");
      expect((await ask(old)).status).toBe(401);
      expect((await ask(fresh)).status).toBe(200);
      await expect(
        runHangarCommand(["rotate-token", "--socket-only", "--tcp"], { env: ws.env }),
      ).rejects.toThrow(/not both/);
    } finally {
      await server.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// Home's directories come from the shell, not a .env file
// ---------------------------------------------------------------------------

describe("Home's directories and dotenv files", () => {
  const files = (map: Record<string, string>) => (path: string) => {
    const name = path.split(/[\\/]/).pop() as string;
    return map[name];
  };

  test.each([
    ["CREWHAUS_HANGAR_ROOT", ".env"],
    ["CREWHAUS_REGISTRY_ROOT", ".env"],
    ["CREWHAUS_HANGAR_ROOT", ".env.development.local"],
    ["CREWHAUS_REGISTRY_ROOT", ".env.test.local"],
  ])("%s with the value ./%s holds is refused, naming both", async (name, file) => {
    const ws = newWorkspace();
    const value = ws.env[name] as string;
    for (const verb of [
      ["serve"],
      ["status"],
      ["open"],
      ["qr"],
      ["rotate-token"],
      ["expose", "--off"],
    ]) {
      await expect(
        runHangarCommand(verb, {
          env: ws.env,
          cwd: ws.root,
          readFile: files({ [file]: `# local\n${name}=${value}\n` }),
          isPidAlive: () => false,
          startServer: () => {
            throw new Error(SERVER_FACTORY_REACHED);
          },
        }),
      ).rejects.toThrow(
        `crewhaus hangar: ${name} is set in ./${file}. Home's directory decides who can sign in, so it is read only from your shell: remove it from ./${file} and run \`export ${name}=<path>\` instead.`,
      );
    }
  });

  test("a line in the file is refused even when a different value is exported", async () => {
    // Bun never overrides an export, so such a line is dead or the one that chose the
    // directory; it cannot tell which, and neither can Home.
    const ws = newWorkspace();
    await expect(
      runHangarCommand(["status"], {
        env: ws.env,
        cwd: ws.root,
        readFile: files({ ".env": "CREWHAUS_HANGAR_ROOT=/somewhere/else\n" }),
      }),
    ).rejects.toThrow(/CREWHAUS_HANGAR_ROOT is set in \.\/\.env\./);
  });

  test("files without either variable, and no files, are accepted", async () => {
    const ws = newWorkspace();
    const other = await runHangarCommand(["status"], {
      env: ws.env,
      cwd: ws.root,
      readFile: files({
        ".env": "# CREWHAUS_HANGAR_ROOT=/commented\nCREWHAUS_HANGAR_ROOTS=/other\nPORT=1\n",
      }),
    });
    expect(other.exitCode).toBe(0);
    const none = await runHangarCommand(["status"], {
      env: ws.env,
      cwd: ws.root,
      readFile: () => undefined,
    });
    expect(none.exitCode).toBe(0);
  });

  // Each spelling goes through Bun's own loader in a child started in a directory that
  // holds only that `.env`, with neither variable in its environment: the child proves the
  // line reached `process.env` and that the refusal still names it.
  test.each([
    ["CREWHAUS_HANGAR_ROOT", "CREWHAUS_HANGAR_ROOT=/tmp/plain\n"],
    ["CREWHAUS_HANGAR_ROOT", "CREWHAUS_HANGAR_ROOT=$HOME/planted-root\n"],
    ["CREWHAUS_HANGAR_ROOT", "CREWHAUS_HANGAR_ROOT=${HOME}/planted-root\n"],
    ["CREWHAUS_HANGAR_ROOT", "CREWHAUS_HANGAR_ROOT='$HOME/planted-root'\n"],
    ["CREWHAUS_REGISTRY_ROOT", "R=/tmp/r\nCREWHAUS_REGISTRY_ROOT=$R\n"],
    ["CREWHAUS_HANGAR_ROOT", 'CREWHAUS_HANGAR_ROOT="/tmp/e" # note\n'],
    ["CREWHAUS_HANGAR_ROOT", "CREWHAUS_HANGAR_ROOT='/tmp/sq'  # comment\n"],
    ["CREWHAUS_HANGAR_ROOT", "CREWHAUS_HANGAR_ROOT=`/tmp/bt`\n"],
    ["CREWHAUS_HANGAR_ROOT", "  export CREWHAUS_HANGAR_ROOT = /tmp/spaced\r\n"],
    ["CREWHAUS_HANGAR_ROOT", "CREWHAUS_HANGAR_ROOT\n=/tmp/own-line\n"],
    // One character is one byte: \xa0 alone is a space to Bun, and no UTF-8 text.
    ["CREWHAUS_HANGAR_ROOT", "\xa0CREWHAUS_HANGAR_ROOT=/tmp/before\n"],
    ["CREWHAUS_REGISTRY_ROOT", "CREWHAUS_REGISTRY_ROOT\xa0=/tmp/after\n"],
    ["CREWHAUS_HANGAR_ROOT", "A=1\nexport\xa0CREWHAUS_HANGAR_ROOT=/tmp/exported\n"],
  ])(
    "%s from Bun's own loading of %j is refused",
    async (name, text) => {
      const dir = mkdtempSync(join(tmpdir(), "hangar-dotenv-"));
      writeFileSync(join(dir, ".env"), Buffer.from(text, "latin1"));
      const script = [
        `import { dotenvRootRefusal } from ${JSON.stringify(join(import.meta.dir, "hangar-env.ts"))};`,
        "const refusal = dotenvRootRefusal({ cwd: process.cwd() });",
        `console.log(JSON.stringify({ value: process.env[${JSON.stringify(name)}] ?? null, refusal: refusal ?? null }));`,
      ].join("\n");
      const env: Record<string, string> = { PATH: process.env["PATH"] ?? "", HOME: dir };
      const proc = Bun.spawn([process.execPath, "-e", script], {
        cwd: dir,
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      rmSync(dir, { recursive: true, force: true });
      if (exitCode !== 0) throw new Error(`child exited ${exitCode}: ${stderr}`);
      const got = JSON.parse(stdout.trim()) as { value: string | null; refusal: string | null };
      // Bun loaded the line, so the variable is set in the child.
      expect(got.value).not.toBeNull();
      expect(got.refusal).toContain(`${name} is set in ./.env.`);
    },
    // A child process per row; CI runners start one far slower than a laptop.
    20_000,
  );

  test("reads the real files in the working directory", async () => {
    const ws = newWorkspace();
    writeFileSync(join(ws.root, ".env.local"), `CREWHAUS_HANGAR_ROOT=${ws.hangarRoot}\n`);
    await expect(runHangarCommand(["status"], { env: ws.env, cwd: ws.root })).rejects.toThrow(
      /CREWHAUS_HANGAR_ROOT is set in \.\/\.env\.local/,
    );
  });
});

// ---------------------------------------------------------------------------
// serve --smoke end-to-end (a subprocess)
// ---------------------------------------------------------------------------

describe("hangar serve --smoke", () => {
  test("boots ephemerally, passes every self-check, releases the lock, exits 0", async () => {
    const ws = newWorkspace();
    // Neither stream may hold Home's key, whatever the folder's file asks for.
    writeFileSync(join(ws.root, ".env"), "BUN_CONFIG_VERBOSE_FETCH=curl\n");
    const proc = Bun.spawn([process.execPath, CLI_PATH, "hangar", "serve", "--smoke"], {
      cwd: ws.root,
      env: {
        PATH: process.env["PATH"] ?? "",
        CREWHAUS_HANGAR_ROOT: ws.env["CREWHAUS_HANGAR_ROOT"] as string,
        CREWHAUS_REGISTRY_ROOT: ws.env["CREWHAUS_REGISTRY_ROOT"] as string,
        CREWHAUS_WATCHME_ROOT: ws.env["CREWHAUS_WATCHME_ROOT"] as string,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      throw new Error(`smoke exited ${exitCode}\nstderr:\n${stderr}\nstdout:\n${stdout}`);
    }
    expect(exitCode).toBe(0);
    expect(stdout).toContain("smoke: booted http://127.0.0.1:");
    expect(stdout).toContain("✓ GET /healthz answers ok");
    expect(stdout).toContain("✓ GET / serves the embedded UI shell");
    expect(stdout).toContain("✓ every embedded console file serves with its content type");
    expect(stdout).toContain("✓ GET /api/harnesses with Home's own key answers 200 JSON");
    expect(stdout).toContain("✓ the versioned API answers and /api/version lists it");
    expect(stdout).toContain("✓ GET /api/harnesses without a credential is refused (401)");
    expect(stdout).toContain("✓ a request with a foreign Host is refused (421)");
    expect(stdout).toContain("✓ an undeclared /api path is refused (404)");
    expect(stdout).toContain("smoke: all checks passed");
    // The boot minted a real token file and the clean exit released the lock.
    const key = readFileSync(join(ws.hangarRoot, "token"), "utf8").trim();
    expect(key.length).toBeGreaterThan(0);
    expect(stdout.includes(key)).toBe(false);
    expect(stderr.includes(key)).toBe(false);
    expect(existsSync(join(ws.hangarRoot, HANGAR_LOCK_FILENAME))).toBe(false);
  }, 120_000);
});

describe("hangar serve --smoke, in process", () => {
  test("fails on the Host check when the allowlist lets a foreign name through", async () => {
    const ws = newWorkspace();
    const out = sink();
    const got = await runHangarCommand(["serve", "--smoke"], {
      env: ws.env,
      cwd: ws.root,
      write: out.write,
      isPidAlive: () => false,
      // An allowlist that answers the name the smoke sends is no allowlist.
      startServer: (options) =>
        startHangarServer({ ...options, allowHosts: ["rebind.example.test"], onWarn: () => {} }),
    });
    expect(got.exitCode).toBe(1);
    expect(out.lines.join("\n")).toContain("✗ a request with a foreign Host is refused (421)");
  });

  test("checks that a socket-only key is refused over TCP and taken on the socket", async () => {
    const ws = newWorkspace();
    const rotated = await runHangarCommand(["rotate-token", "--socket-only"], {
      env: ws.env,
      identity: { username: "tester", hostname: "test-host" },
    });
    expect(rotated.exitCode).toBe(0);
    const out = sink();
    const got = await runHangarCommand(["serve", "--smoke"], {
      env: ws.env,
      cwd: ws.root,
      write: out.write,
      isPidAlive: () => false,
      startServer: (options) => startHangarServer({ ...options, onWarn: () => {} }),
    });
    expect(out.lines.join("\n")).toContain(
      "✓ Home's own key is refused over TCP and accepted on its socket",
    );
    expect(got.exitCode).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// serve shutdown — the exit path, driven with a FAKE supervised child
// ---------------------------------------------------------------------------

/** A fake supervision handle: one live child and a recorded stop. */
function fakeHandle(child: SupervisedChild | undefined, log: string[]) {
  return {
    supervisor: {
      liveChild: () => child,
      stop: async () => {
        log.push(`stop ${child?.harnessDir}`);
        return { stopped: true, forced: true };
      },
      close: () => {
        log.push(`close ${child?.harnessDir}`);
      },
    },
  };
}

type FakeProcesses = {
  readonly handles: ReadonlyMap<string, ReturnType<typeof fakeHandle>>;
  readonly runningJobs: readonly JobRecord[];
  /** Dirs the run looked up by key. The shutdown enumeration must leave this
   *  EMPTY: its source is the process layer's own handle map, not a walk of
   *  `registry.list()` (which a mid-session remove/relocate silently
   *  shrinks). */
  readonly peeked?: string[];
};

/** A `HangarServer` that binds nothing: enough surface for `serve` to boot,
 *  print its summary and shut down, with a fake process layer. */
function fakeServer(processes: FakeProcesses, log: string[], hostname = "127.0.0.1"): HangarServer {
  return {
    // Composed exactly as the real server composes it (server.ts), so a test
    // that asserts on a printed url is asserting on the real shape.
    url: `http://${hostname}:4321`,
    port: 4321,
    hostname,
    hangarRoot: "/nonexistent/hangar",
    registryPath: "/nonexistent/harnesses.json",
    token: "fake-token",
    tokenPath: "/nonexistent/token",
    bootPath: "/boot/fake-nonce",
    noAuth: false,
    idleTimeoutSeconds: 120,
    processes: {
      held: () => [...processes.handles.values()],
      peek: (dir: string) => {
        processes.peeked?.push(dir);
        return processes.handles.get(dir);
      },
      // Enumerating for shutdown must never BUILD a supervisor: building one
      // adopts, and a manager on its way down must not adopt a daemon.
      get: () => {
        throw new Error("shutdown must not build a supervisor");
      },
      jobs: {
        running: () => processes.runningJobs,
        terminateRunning: async () => {
          log.push("terminateRunning");
          return processes.runningJobs;
        },
      },
    } as unknown as HangarServer["processes"],
    ready: Promise.resolve({ adopted: 0, lost: 0, jobs: 0 }),
    stop: async () => {
      log.push("server.stop");
    },
  } as unknown as HangarServer;
}

/** A live child description, as `HarnessSupervisor.liveChild()` returns. */
function liveChild(over: Partial<SupervisedChild> & { harnessDir: string }): SupervisedChild {
  return {
    target: "channel",
    state: "running",
    kind: "daemon",
    runId: "run_0123456789abcdef",
    pid: 4_242,
    adopted: false,
    detached: true,
    reAdoptable: true,
    ...over,
  };
}

function runningJob(jobId: string, kind: string, harnessDir: string): JobRecord {
  return {
    jobId,
    harnessDir,
    kind,
    argv: [kind],
    mutating: true,
    state: "running",
    enqueuedAt: "2026-08-04T00:00:00.000Z",
  };
}

/** Resolve once `serve` has installed its signal handlers. */
async function awaitSignalWait(baseline: number): Promise<void> {
  for (let i = 0; i < 500; i += 1) {
    if (process.listenerCount("SIGTERM") > baseline) return;
    await Bun.sleep(2);
  }
  throw new Error("serve never installed its SIGTERM handler");
}

describe("heldSupervisors", () => {
  test("de-duplicates the handle map's supervisors and touches none of them", () => {
    const log: string[] = [];
    const one = fakeHandle(liveChild({ harnessDir: "/h/one" }), log);
    const two = fakeHandle(liveChild({ harnessDir: "/h/two" }), log);
    // A supervisor listed twice must not be shut down twice…
    expect(heldSupervisors([one, two, one])).toEqual([one.supervisor, two.supervisor]);
    expect(heldSupervisors([])).toEqual([]);
    // …and enumerating is pure: nothing is stopped, closed, or built by
    // counting what is held. Building a handle ADOPTS, which a manager on
    // its way down must never do.
    expect(log).toEqual([]);
  });
});

describe("hangar serve shutdown", () => {
  test("SIGTERM stops the orphanable child, leaves the daemon, releases the lock, and EXITS", async () => {
    const ws = newWorkspace();
    const daemonDir = join(ws.root, "chat");
    const cliDir = join(ws.root, "helper");
    mkdirSync(daemonDir, { recursive: true });
    mkdirSync(cliDir, { recursive: true });
    // Register both so the shutdown enumeration has dirs to peek at.
    const registry = openHangarRegistry({ env: ws.env });
    registry.upsert({ dir: daemonDir, target: "channel" });
    registry.upsert({ dir: cliDir, target: "cli" });

    const lines: string[] = [];
    const log: string[] = [];
    const exits: number[] = [];
    const baseline = process.listenerCount("SIGTERM");
    const baselineSigint = process.listenerCount("SIGINT");
    const handles = new Map([
      [daemonDir, fakeHandle(liveChild({ harnessDir: daemonDir }), log)],
      [
        cliDir,
        fakeHandle(
          liveChild({
            harnessDir: cliDir,
            target: "cli",
            kind: "interactive",
            detached: false,
            reAdoptable: false,
          }),
          log,
        ),
      ],
    ]);

    const run = runHangarCommand(["serve", "--no-open"], {
      env: ws.env,
      pid: 4242,
      isPidAlive: () => false,
      write: (line) => lines.push(line),
      startServer: () =>
        fakeServer({ handles, runningJobs: [runningJob("job_dev", "dev", cliDir)] }, log),
      exit: (code) => exits.push(code),
    });
    await awaitSignalWait(baseline);
    expect(existsSync(join(ws.hangarRoot, HANGAR_LOCK_FILENAME))).toBe(true);

    process.emit("SIGTERM");
    const out = await run;

    expect(out.exitCode).toBe(0);
    // The attached run was STOPPED and the running job SIGNALLED, and both
    // happened BEFORE the socket and the lock were given up: freeing the
    // port while children are still held is how a second manager bound it
    // while the first lived on.
    expect(log).toEqual([
      `stop ${cliDir}`,
      "terminateRunning",
      `close ${daemonDir}`,
      `close ${cliDir}`,
      "server.stop",
    ]);
    // The lock is gone AND the process was told to exit — releasing the lock
    // without exiting is exactly the orphaned-manager failure (F-6).
    expect(existsSync(join(ws.hangarRoot, HANGAR_LOCK_FILENAME))).toBe(false);
    expect(exits).toEqual([0]);
    const text = lines.join("\n");
    expect(text).toContain("hangar: shutting down…");
    expect(text).toContain("stopped 1 supervised run(s)");
    expect(text).toContain(`cli ${cliDir}`);
    // …and the operator is told what survived and what happens to it next.
    expect(text).toContain("left 1 daemon(s) running");
    expect(text).toContain(`crewhaus daemon stop '${daemonDir}'`);
    expect(text).toContain("signalled 1 running job(s) (dev)");
    expect(text).toContain("`interrupted`");
    // Both signal handlers are gone: nothing of this run is left installed.
    expect(process.listenerCount("SIGTERM")).toBe(baseline);
    expect(process.listenerCount("SIGINT")).toBe(baselineSigint);
  });

  test("a manager holding nothing shuts down silently and still exits", async () => {
    const ws = newWorkspace();
    const lines: string[] = [];
    const log: string[] = [];
    const exits: number[] = [];
    const baseline = process.listenerCount("SIGTERM");

    const run = runHangarCommand(["serve", "--no-open"], {
      env: ws.env,
      pid: 4242,
      isPidAlive: () => false,
      write: (line) => lines.push(line),
      startServer: () => fakeServer({ handles: new Map(), runningJobs: [] }, log),
      exit: (code) => exits.push(code),
    });
    await awaitSignalWait(baseline);
    process.emit("SIGTERM");
    await run;

    expect(log).toEqual(["terminateRunning", "server.stop"]);
    expect(exits).toEqual([0]);
    expect(lines.join("\n")).not.toContain("daemon(s) running");
  });

  test("a harness REMOVED from the registry mid-session is still stopped and still named", async () => {
    const ws = newWorkspace();
    // A `workflow` harness: the one-shot class is spawned DETACHED and writes
    // no runfile, so it lives in its own process group (immune to the
    // terminal's SIGINT) and no later manager can enumerate, adopt, stop or
    // even name it. Missing it at shutdown is silent and permanent — this is
    // the orphan class the M4 shutdown exists to close.
    const jobDir = join(ws.root, "nightly");
    mkdirSync(jobDir, { recursive: true });
    const registry = openHangarRegistry({ env: ws.env });
    const entry = registry.upsert({ dir: jobDir, target: "workflow" });

    const lines: string[] = [];
    const log: string[] = [];
    const peeked: string[] = [];
    const exits: number[] = [];
    const baseline = process.listenerCount("SIGTERM");
    const handles = new Map([
      [
        jobDir,
        fakeHandle(
          liveChild({
            harnessDir: jobDir,
            target: "workflow",
            kind: "job",
            detached: true,
            reAdoptable: false,
          }),
          log,
        ),
      ],
    ]);

    const run = runHangarCommand(["serve", "--no-open"], {
      env: ws.env,
      pid: 4242,
      isPidAlive: () => false,
      write: (line) => lines.push(line),
      startServer: () => fakeServer({ handles, runningJobs: [], peeked }, log),
      exit: (code) => exits.push(code),
    });
    await awaitSignalWait(baseline);
    // The registry row goes away while the child is live — `DELETE
    // /api/h/:id`, the Library's Remove on a missing card, or `crewhaus
    // harness remove` in another terminal. None of them has a live-run
    // guard, and none of them touches the handle map.
    registry.remove(entry.id);
    expect(registry.list()).toHaveLength(0);
    process.emit("SIGTERM");
    await run;

    // The child is still ours, so it is still stopped — before the socket
    // and the lock are given up — and still reported.
    expect(log).toEqual([`stop ${jobDir}`, "terminateRunning", `close ${jobDir}`, "server.stop"]);
    expect(lines.join("\n")).toContain("stopped 1 supervised run(s)");
    expect(lines.join("\n")).toContain(`workflow ${jobDir}`);
    expect(exits).toEqual([0]);
    // And the registry was never the enumeration source: nothing was looked
    // up by key at all.
    expect(peeked).toEqual([]);
  });
});

describe("lock contention (exclusive create)", () => {
  test("a second live claimant loses the race rather than co-owning the root", () => {
    const ws = newWorkspace();
    // The winner's lock is already on disk with a LIVE pid.
    writeHangarLock(ws.hangarRoot, { ...LOCK, pid: 4242 });
    const loser = acquireHangarLock(ws.hangarRoot, { ...LOCK, pid: 7777 }, () => true);
    expect(loser.ok).toBe(false);
    if (!loser.ok) expect(loser.existing.pid).toBe(4242);
    // The winner's lock is untouched.
    expect(readHangarLock(ws.hangarRoot)?.pid).toBe(4242);
  });

  test("a stale lock is replaced under contention, and the replacement is exclusive", () => {
    const ws = newWorkspace();
    writeHangarLock(ws.hangarRoot, { ...LOCK, pid: 4242 });
    const first = acquireHangarLock(ws.hangarRoot, { ...LOCK, pid: 7777 }, (p) => p !== 4242);
    expect(first.ok).toBe(true);
    expect(readHangarLock(ws.hangarRoot)?.pid).toBe(7777);
    // Now 7777 holds it and is alive: a third console must be refused.
    const third = acquireHangarLock(ws.hangarRoot, { ...LOCK, pid: 8888 }, () => true);
    expect(third.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Whether a lock's Home is the one running
// ---------------------------------------------------------------------------

describe("a lock is known by its process's boot and start tick on Linux, whatever the clock says", () => {
  const PID = 4242;
  const BOOT_ID = "0f8c3c1e-5b7a-4a9e-9c55-2b7d1e6f0a13";
  const OTHER_BOOT = "7d1f0b52-3f0e-4d0c-8a3e-94b1c6de2f77";
  const BOOTED_S = Date.parse("2026-12-01T09:00:00.000Z") / 1000;
  const MARK = { bootId: BOOT_ID, startTicks: 3000 };

  /** A Linux computer as its files read: process 4242 started `ticks` after a boot that the
   *  clock, `stepS` seconds ahead of the one the lock was written by, puts at `btime`. */
  const linux = (
    over: { stepS?: number; ticks?: number; bootId?: string; mark?: boolean } = {},
  ) => {
    const { stepS = 0, ticks = 3000, bootId = BOOT_ID, mark = true } = over;
    const files: Record<string, string> = {
      "/proc/stat": `cpu  1 2 3\nbtime ${BOOTED_S + stepS}\nprocesses 9\n`,
      [`/proc/${PID}/stat`]: `${PID} (bun (home) x) S ${"0 ".repeat(18)}${ticks} 0 0\n`,
      "/proc/sys/kernel/random/boot_id": `${bootId}\n`,
    };
    const readText = (path: string) => files[path];
    const ops = createPosixProcessOps({ platform: "linux", readText, run: () => undefined });
    return {
      isPidAlive: () => true,
      platform: "linux" as const,
      bootTimeMs: () => (BOOTED_S + stepS) * 1000,
      processStartMs: (pid: number) => ops.startTimeMs(pid),
      processMark: (pid: number) =>
        mark ? processMark(pid, { platform: "linux", readText }) : undefined,
    };
  };

  /** Written 30.5 s after boot, by a process that started at 30.0 s. */
  const written: HangarLock = {
    ...LOCK,
    pid: PID,
    startedAt: new Date((BOOTED_S + 30.5) * 1000).toISOString(),
  };
  const stateWith = (lock: HangarLock, probes: ReturnType<typeof linux>): string => {
    const ws = newWorkspace();
    writeHangarLock(ws.hangarRoot, lock);
    return lockState(ws.hangarRoot, probes).state;
  };

  test("a clock moved by 10 or 3600 seconds after the lock was written: still running", () => {
    for (const stepS of [0, 10, 3600, -10, -3600]) {
      const now = linux({ stepS });
      expect([stepS, stateWith({ ...written, ...MARK }, now)]).toEqual([stepS, "running"]);
    }
    // A lock without the mark goes by the times.
    expect(stateWith(written, linux())).toBe("running");
    expect(stateWith(written, linux({ stepS: 10 }))).toBe("unconfirmed");
  });

  test("another boot, or another start tick for the same pid, is not that Home, with every clock agreeing", () => {
    const lock = { ...written, ...MARK };
    expect(stateWith(lock, linux())).toBe("running");
    expect(stateWith(lock, linux({ bootId: OTHER_BOOT }))).toBe("unconfirmed");
    expect(stateWith(lock, linux({ ticks: 3001 }))).toBe("unconfirmed");
    expect(stateWith(lock, { ...linux(), isPidAlive: () => false })).toBe("none");
    // The times decide only when the process's own mark cannot be read.
    expect(stateWith(lock, linux({ mark: false }))).toBe("running");
    expect(stateWith(lock, linux({ mark: false, stepS: 3600 }))).toBe("unconfirmed");
  });

  test("a lock with no address is never confirmed", () => {
    expect(stateWith({ ...written, ...MARK, url: "" }, linux())).toBe("unconfirmed");
  });

  test("half a mark, or one of the wrong types, is no mark, and the lock still reads", () => {
    for (const mark of [
      { bootId: BOOT_ID },
      { startTicks: 3000 },
      { bootId: 7, startTicks: 3000 },
      { bootId: BOOT_ID, startTicks: "3000" },
    ]) {
      const ws = newWorkspace();
      mkdirSync(ws.hangarRoot, { recursive: true });
      writeFileSync(
        join(ws.hangarRoot, HANGAR_LOCK_FILENAME),
        JSON.stringify({ ...written, ...mark }),
      );
      expect(readHangarLock(ws.hangarRoot)).toEqual(written);
    }
  });

  test("serve writes its own process's mark in the lock", async () => {
    const ws = newWorkspace();
    const asked: number[] = [];
    const baseline = process.listenerCount("SIGTERM");
    const run = runHangarCommand(["serve", "--no-open"], {
      env: ws.env,
      pid: PID,
      isPidAlive: () => false,
      processMark: (pid) => {
        asked.push(pid);
        return MARK;
      },
      write: () => {},
      startServer: () => fakeServer({ handles: new Map(), runningJobs: [] }, []),
      exit: () => {},
    });
    await awaitSignalWait(baseline);
    const lock = readHangarLock(ws.hangarRoot);
    process.emit("SIGTERM");
    await run;
    expect(lock).toMatchObject({ pid: PID, ...MARK });
    expect(asked).toEqual([PID]);
  });

  // Nothing stands in for the reader, nor for the pid: the lock holds what /proc says.
  test.if(process.platform === "linux")("serve records its own mark from /proc", async () => {
    const ws = newWorkspace();
    const baseline = process.listenerCount("SIGTERM");
    const run = runHangarCommand(["serve", "--no-open"], {
      env: ws.env,
      write: () => {},
      startServer: () => fakeServer({ handles: new Map(), runningJobs: [] }, []),
      exit: () => {},
    });
    await awaitSignalWait(baseline);
    const lock = readHangarLock(ws.hangarRoot);
    process.emit("SIGTERM");
    await run;
    const mark = processMark(process.pid);
    expect(mark).toBeDefined();
    expect(lock).toMatchObject({ pid: process.pid, ...mark });
  });

  // Home's socket is where its key goes, and Windows has none.
  test.skipIf(process.platform === "win32")(
    "hangar open signs in to a running Home after the clock moved",
    async () => {
      // A short directory: a unix socket's path is capped near 104 bytes on macOS.
      const root = mkdtempSync(join(tmpdir(), "cho-"));
      TMP_ROOTS.push(root);
      const key = ["hk", "_", "w".repeat(40)].join("");
      const minted = `/boot/${"ab".repeat(32)}`;
      writeFileSync(join(root, "token"), `${key}\n`, { mode: 0o600 });
      const listener = Bun.listen({
        unix: join(root, "home.sock"),
        socket: { open: (socket) => void socket.end(), data: () => {} },
      });
      try {
        for (const [mark, stepS, exit] of [
          [MARK, 3600, 0],
          [MARK, -3600, 0],
          // Without the mark the times decide, and they no longer agree.
          [{}, 3600, 1],
        ] as const) {
          writeHangarLock(root, { ...written, ...mark });
          const opened: string[] = [];
          const out = await runHangarCommand(["open"], {
            env: { ...newWorkspace().env, CREWHAUS_HANGAR_ROOT: root },
            ...linux({ stepS }),
            fetch: (async () => Response.json({ bootPath: minted })) as unknown as typeof fetch,
            openBrowser: (url) => opened.push(url),
          });
          expect([stepS, out.exitCode]).toEqual([stepS, exit]);
          expect(opened).toEqual(exit === 0 ? [`${written.url}${minted}`] : []);
        }
      } finally {
        listener.stop(true);
      }
    },
  );

  test("a lock with this process's own pid and another start tick does not stop a boot", async () => {
    const ws = newWorkspace();
    writeHangarLock(ws.hangarRoot, { ...written, ...MARK });
    let booted = 0;
    const baseline = process.listenerCount("SIGTERM");
    const run = runHangarCommand([], {
      env: ws.env,
      pid: PID,
      ...linux({ ticks: 9000 }),
      write: () => {},
      openBrowser: () => undefined,
      startServer: () => {
        booted++;
        return fakeServer({ handles: new Map(), runningJobs: [] }, []);
      },
      exit: () => {},
    });
    await awaitSignalWait(baseline);
    process.emit("SIGTERM");
    await run;
    expect(booted).toBe(1);
  });
});

describe("a live process that could not be confirmed as Home", () => {
  /** A computer that booted after {@link LOCK} was written. */
  const REBOOTED = {
    isPidAlive: () => true,
    bootTimeMs: () => Date.parse("2026-08-04T00:00:00.000Z"),
    processStartMs: () => Date.parse("2026-08-04T00:00:09.000Z"),
  };

  test("crewhaus hangar, open and status say the same, naming the process and the lock file", async () => {
    for (const mode of ["resident", "foreground"] as const) {
      const ws = newWorkspace();
      writeHangarLock(ws.hangarRoot, { ...LOCK, mode });
      const opts = {
        env: ws.env,
        ...REBOOTED,
        service: { platform: "darwin" as const, homedir: ws.root },
        openBrowser: () => {
          throw new Error("nothing is opened");
        },
        startServer: () => {
          throw new Error("no second Home");
        },
      };
      await expect(runHangarCommand([], opts)).rejects.toThrow(new Error(unconfirmed(ws)));
      expect(await runHangarCommand(["open"], opts)).toEqual({
        lines: [unconfirmed(ws)],
        exitCode: 1,
      });
      const status = await runHangarCommand(["status"], opts);
      expect(status.lines[0]).toBe(unconfirmed(ws));
      const text = status.lines.join("\n");
      for (const claim of [
        "running as a service",
        "already running",
        "not running",
        "running at",
      ]) {
        expect(text).not.toContain(claim);
      }
      const json = JSON.parse(
        (await runHangarCommand(["status", "--json"], opts)).lines.join("\n"),
      );
      expect(json).toMatchObject({ running: false, staleLock: true, note: unconfirmed(ws) });
      expect(json).not.toHaveProperty("pid");
      expect(json.resident.state).toBe("absent");
      expect(readHangarLock(ws.hangarRoot)?.pid).toBe(LOCK.pid);
    }
  });

  test("status --json has no note for a Home that runs, one that is gone, or none", async () => {
    const ws = newWorkspace();
    const status = async (alive: boolean) =>
      JSON.parse(
        (
          await runHangarCommand(["status", "--json"], {
            env: ws.env,
            isPidAlive: () => alive,
            ...BOOTED_BEFORE_LOCK,
          })
        ).lines.join("\n"),
      );
    expect(await status(true)).not.toHaveProperty("note");
    writeHangarLock(ws.hangarRoot, LOCK);
    expect(await status(true)).toMatchObject({ running: true, staleLock: false });
    expect(await status(true)).not.toHaveProperty("note");
    expect(await status(false)).toMatchObject({ running: false, staleLock: true });
    expect(await status(false)).not.toHaveProperty("note");
  });

  test("an installed service is not said to be stopped beside it", async () => {
    const ws = newWorkspace();
    writeHangarLock(ws.hangarRoot, { ...LOCK, mode: "resident" });
    const agents = join(ws.root, "Library", "LaunchAgents");
    mkdirSync(agents, { recursive: true });
    const unit = join(agents, "ai.crewhaus.hangar.plist");
    writeFileSync(
      unit,
      '<?xml version="1.0" encoding="UTF-8"?>\n<!-- written by crewhaus hangar install -->\n<plist/>\n',
    );
    const out = await runHangarCommand(["status"], {
      env: ws.env,
      ...REBOOTED,
      service: { platform: "darwin", homedir: ws.root },
    });
    expect(out.lines).toContain(`resident: installed (${unit})`);
  });

  test("the service waits for it to end, saying so, and asks when it started once", async () => {
    const ws = newWorkspace();
    writeHangarLock(ws.hangarRoot, { ...LOCK, pid: 777 });
    const lines: string[] = [];
    let polls = 0;
    let asked = 0;
    const baseline = process.listenerCount("SIGTERM");
    const run = runHangarCommand(["serve", "--resident"], {
      env: ws.env,
      pid: 4242,
      ...REBOOTED,
      isPidAlive: (pid) => pid === 777 && polls < 3,
      bootTimeMs: BOOTED_BEFORE_LOCK.bootTimeMs,
      processStartMs: () => {
        asked++;
        return REBOOTED.processStartMs();
      },
      sleep: async () => {
        polls++;
      },
      write: (line) => lines.push(line),
      startServer: () => fakeServer({ handles: new Map(), runningJobs: [] }, []),
      exit: () => {},
    });
    await awaitSignalWait(baseline);
    process.emit("SIGTERM");
    await run;
    expect(lines[0]).toBe(unconfirmed(ws, 777));
    expect(lines.join("\n")).not.toContain("Home is open in a window");
    expect([polls, asked]).toEqual([3, 1]);
  });

  test("a lock taken by one while this Home was starting stops it with the same sentence", async () => {
    const ws = newWorkspace();
    await expect(
      runHangarCommand(["serve"], {
        env: ws.env,
        pid: 5555,
        ...REBOOTED,
        write: () => {},
        startServer: () => {
          writeHangarLock(ws.hangarRoot, LOCK);
          return fakeServer({ handles: new Map(), runningJobs: [] }, []);
        },
      }),
    ).rejects.toThrow(new Error(unconfirmed(ws)));
  });
});

// ---------------------------------------------------------------------------
// The installed service
// ---------------------------------------------------------------------------

describe("hangar and the installed service", () => {
  const plist = (home: string) => join(home, "Library", "LaunchAgents", "ai.crewhaus.hangar.plist");
  const service = (ws: Workspace) => ({ platform: "darwin" as const, homedir: ws.root });

  test("status says absent, installed and running, in text and in --json", async () => {
    const ws = newWorkspace();
    const statusOf = async (alive: boolean) => {
      const probes = {
        env: ws.env,
        isPidAlive: () => alive,
        ...BOOTED_BEFORE_LOCK,
        service: service(ws),
      };
      const text = await runHangarCommand(["status"], probes);
      const json = await runHangarCommand(["status", "--json"], probes);
      return {
        text: text.lines.join("\n"),
        resident: (JSON.parse(json.lines.join("\n")) as { resident: Record<string, unknown> })
          .resident,
      };
    };
    const absent = await statusOf(false);
    expect(absent.text).toContain("resident: absent");
    expect(absent.resident).toEqual({ state: "absent", unitPath: plist(ws.root) });

    mkdirSync(join(ws.root, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(
      plist(ws.root),
      '<?xml version="1.0" encoding="UTF-8"?>\n<!-- written by crewhaus hangar install -->\n<plist/>\n',
    );
    const installed = await statusOf(false);
    expect(installed.text).toContain("resident: installed, not running");
    expect(installed.text).toContain("to see why, run `crewhaus hangar serve --resident`");
    expect(installed.resident["state"]).toBe("installed");

    writeHangarLock(ws.hangarRoot, { ...LOCK, mode: "resident", version: "0.9.0" });
    const running = await statusOf(true);
    expect(running.text).toContain("resident: running (pid 4242, port 4200, version 0.9.0)");
    expect(running.resident).toEqual({
      state: "running",
      unitPath: plist(ws.root),
      pid: 4242,
      port: 4200,
      version: "0.9.0",
    });
  });

  test("status reads the last recovery report, and an unreadable one is no report", async () => {
    const ws = newWorkspace();
    mkdirSync(join(ws.hangarRoot, "service"), { recursive: true });
    writeFileSync(join(ws.hangarRoot, "service", "recovery.json"), "{not json");
    const unreadable = await runHangarCommand(["status"], { env: ws.env, service: service(ws) });
    expect(unreadable.exitCode).toBe(0);
    expect(unreadable.lines.join("\n")).not.toContain("last recovery");
    writeFileSync(
      join(ws.hangarRoot, "service", "recovery.json"),
      JSON.stringify({
        v: 1,
        at: "2026-11-13T00:00:00.000Z",
        mode: "resident",
        restarted: [{ harness: "hrn_0000000000000001", runId: "run_0000000000000001" }],
        skipped: [],
        failed: [],
      }),
    );
    const read = await runHangarCommand(["status", "--json"], {
      env: ws.env,
      service: service(ws),
    });
    expect(
      (JSON.parse(read.lines.join("\n")) as { resident: { lastRecovery: unknown } }).resident
        .lastRecovery,
    ).toEqual({ at: "2026-11-13T00:00:00.000Z", restarted: 1, skipped: 0 });
  });

  test.skipIf(process.platform === "win32")(
    "status shows no recovery report reached through a link that leads outside Home's directory",
    async () => {
      const ws = newWorkspace();
      const outside = join(ws.root, "elsewhere");
      mkdirSync(outside, { recursive: true });
      writeFileSync(
        join(outside, "recovery.json"),
        JSON.stringify({
          v: 1,
          at: "2026-11-13T00:00:00.000Z",
          mode: "resident",
          restarted: [{ harness: "hrn_0000000000000001", runId: "run_0000000000000001" }],
          skipped: [],
          failed: [],
        }),
      );
      mkdirSync(join(ws.hangarRoot, "service"), { recursive: true });
      symlinkSync(join(outside, "recovery.json"), join(ws.hangarRoot, "service", "recovery.json"));
      const text = await runHangarCommand(["status"], { env: ws.env, service: service(ws) });
      expect(text.exitCode).toBe(0);
      expect(text.lines.join("\n")).not.toContain("last recovery");
      const json = await runHangarCommand(["status", "--json"], {
        env: ws.env,
        service: service(ws),
      });
      expect(
        (JSON.parse(json.lines.join("\n")) as { resident: { lastRecovery?: unknown } }).resident
          .lastRecovery,
      ).toBeUndefined();
    },
  );

  test.skipIf(process.platform === "win32")(
    "status names a file Home set aside, and says while the service runs why it may have no log",
    async () => {
      const ws = newWorkspace();
      const dir = join(ws.hangarRoot, "service");
      const aside = join(dir, "resident.log.aside-20261225T075012345Z-42");
      mkdirSync(dir, { recursive: true });
      writeFileSync(aside, "");
      const statusOf = async (alive: boolean) => {
        const opts = {
          env: ws.env,
          isPidAlive: () => alive,
          ...BOOTED_BEFORE_LOCK,
          service: service(ws),
        };
        const text = await runHangarCommand(["status"], opts);
        const json = await runHangarCommand(["status", "--json"], opts);
        const { resident } = JSON.parse(json.lines.join("\n")) as {
          resident: Record<string, unknown>;
        };
        return { lines: text.lines.filter((line) => line.startsWith("log:")), resident };
      };
      const moved = `log: service/resident.log was not a file only Home writes, so Home moved it to ${aside} and started a new one. Look at it, then delete it.`;
      const stopped = await statusOf(false);
      expect(stopped.lines).toEqual([moved]);
      expect(stopped.resident["log"]).toEqual({ movedAside: [aside] });

      // A resident Home that no installed unit started keeps its output where it was sent.
      writeHangarLock(ws.hangarRoot, { ...LOCK, mode: "resident" });
      expect((await statusOf(true)).lines).toEqual([moved]);

      mkdirSync(join(ws.root, "Library", "LaunchAgents"), { recursive: true });
      writeFileSync(
        plist(ws.root),
        '<?xml version="1.0" encoding="UTF-8"?>\n<!-- written by crewhaus hangar install -->\n<plist/>\n',
      );
      const problem = `${join(dir, "resident.log")} is not there`;
      const running = await statusOf(true);
      expect(running.lines).toEqual([moved, `log: Home may be running without a log: ${problem}.`]);
      expect(running.resident["log"]).toEqual({ movedAside: [aside], problem });
      expect((await statusOf(false)).lines).toEqual([moved]);

      // A directory that cannot be looked into is said, never a status that fails. Root may
      // look anywhere.
      if (process.getuid?.() === 0) return;
      chmodSync(dir, 0o000);
      try {
        const closed = await statusOf(true);
        const why = `${join(dir, "resident.log")} cannot be looked at (EACCES)`;
        expect(closed.lines).toEqual([`log: Home may be running without a log: ${why}.`]);
        expect(closed.resident["log"]).toEqual({ problem: why });
      } finally {
        chmodSync(dir, 0o700);
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "the service writes its log to a file of its own: a linked one is set aside unwritten, and status names it",
    async () => {
      const ws = newWorkspace();
      const dir = join(ws.hangarRoot, "service");
      const log = join(dir, "resident.log");
      const target = join(ws.root, "profile");
      mkdirSync(dir, { recursive: true });
      writeFileSync(target, "# shell profile\n");
      linkSync(target, log);
      // Its own HOME, so neither process reads this computer's service file.
      const env = { ...ws.env, HOME: ws.root };
      const proc = Bun.spawn(
        [process.execPath, CLI_PATH, "hangar", "serve", "--resident", "--port", "0"],
        {
          cwd: ws.root,
          env: { ...env, PATH: process.env["PATH"] ?? "" },
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      try {
        // Until it has said where it listens, which it does last.
        const said = () => existsSync(log) && readFileSync(log, "utf8").includes("└─");
        for (let i = 0; i < 1_600 && proc.exitCode === null && !said(); i += 1) {
          await Bun.sleep(50);
        }
        expect(readHangarLock(ws.hangarRoot)).toMatchObject({ pid: proc.pid, mode: "resident" });
        proc.kill("SIGTERM");
        expect(await proc.exited).toBe(0);
      } finally {
        if (proc.exitCode === null) proc.kill("SIGKILL");
        await proc.exited;
      }
      expect(readFileSync(target, "utf8")).toBe("# shell profile\n");
      const aside = readdirSync(dir).filter((name) => name.startsWith("resident.log.aside-"));
      expect(aside).toHaveLength(1);
      const movedTo = join(dir, aside[0] as string);
      expect(lstatSync(movedTo).ino).toBe(lstatSync(target).ino);
      const st = lstatSync(log);
      expect([st.isFile(), st.nlink, st.mode & 0o777]).toEqual([true, 1, 0o600]);
      const text = readFileSync(log, "utf8");
      expect(text).toContain("┌─ Hangar — the CrewHaus harness manager");
      expect(text).toContain("hangar: shutting down…");
      const status = await runHangarCommand(["status"], { env });
      expect(status.lines.filter((line) => line.startsWith("log:"))).toEqual([
        `log: service/resident.log was not a file only Home writes, so Home moved it to ${movedTo} and started a new one. Look at it, then delete it.`,
      ]);
    },
    // A whole Home in a process of its own; CI runners start one far slower than a laptop.
    120_000,
  );

  test("a lock with no mode is a window's", () => {
    const ws = newWorkspace();
    writeHangarLock(ws.hangarRoot, LOCK);
    const lock = readHangarLock(ws.hangarRoot);
    expect(lock?.mode).toBeUndefined();
    expect(lockMode(lock as HangarLock)).toBe("foreground");
    writeHangarLock(ws.hangarRoot, { ...LOCK, mode: "resident" });
    expect(lockMode(readHangarLock(ws.hangarRoot) as HangarLock)).toBe("resident");
  });

  test("crewhaus hangar with the service running opens it, and exits 0", async () => {
    const ws = newWorkspace();
    writeHangarLock(ws.hangarRoot, { ...LOCK, mode: "resident" });
    const opened: string[] = [];
    let booted = false;
    const out = await runHangarCommand([], {
      env: ws.env,
      isPidAlive: () => true,
      ...BOOTED_BEFORE_LOCK,
      openBrowser: (url) => opened.push(url),
      startServer: () => {
        booted = true;
        throw new Error("no second Home");
      },
    });
    expect(out.exitCode).toBe(0);
    expect(out.lines[0]).toBe("Home is running as a service at http://127.0.0.1:4200");
    expect(opened).toEqual(["http://127.0.0.1:4200"]);
    expect(booted).toBe(false);
    // A window's live lock is still refused.
    writeHangarLock(ws.hangarRoot, LOCK);
    await expect(
      runHangarCommand([], {
        env: ws.env,
        isPidAlive: () => true,
        ...BOOTED_BEFORE_LOCK,
        openBrowser: () => undefined,
      }),
    ).rejects.toThrow("hangar is already running");
  });

  test("serve --resident refuses sign-in off, --lan, --smoke and read-only, with exit 55", async () => {
    const ws = newWorkspace();
    for (const flag of ["--no-auth", "--lan", "--smoke", "--read-only", "--read-only-locked"]) {
      let booted = false;
      const out = await runHangarCommand(["serve", "--resident", flag], {
        env: ws.env,
        startServer: () => {
          booted = true;
          throw new Error("not reached");
        },
      });
      expect([flag, out.exitCode]).toEqual([flag, 55]);
      expect(out.lines.join("\n")).toContain(flag);
      expect(booted).toBe(false);
    }
  });

  test("serve --resident waits for an open Home window to close, then boots and exits 0", async () => {
    const ws = newWorkspace();
    writeHangarLock(ws.hangarRoot, { ...LOCK, pid: 777 });
    const lines: string[] = [];
    const log: string[] = [];
    const exits: number[] = [];
    const sleeps: number[] = [];
    let booted = 0;
    const baseline = process.listenerCount("SIGTERM");
    const run = runHangarCommand(["serve", "--resident"], {
      env: ws.env,
      pid: 4242,
      isPidAlive: (pid) => pid === 777 && sleeps.length < 3,
      ...BOOTED_BEFORE_LOCK,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      write: (line) => lines.push(line),
      startServer: () => {
        booted += 1;
        return fakeServer({ handles: new Map(), runningJobs: [] }, log);
      },
      exit: (code) => exits.push(code),
    });
    await awaitSignalWait(baseline);
    process.emit("SIGTERM");
    const out = await run;
    expect(lines[0]).toBe(
      "Home is open in a window (pid 777); the service takes over when it closes.",
    );
    expect(sleeps).toEqual([
      RESIDENT_TAKEOVER_POLL_MS,
      RESIDENT_TAKEOVER_POLL_MS,
      RESIDENT_TAKEOVER_POLL_MS,
    ]);
    expect(booted).toBe(1);
    expect(out.exitCode).toBe(0);
    expect(exits).toEqual([0]);
  });

  test("serve --resident refuses when another live service holds the lock", async () => {
    const ws = newWorkspace();
    writeHangarLock(ws.hangarRoot, { ...LOCK, pid: 777, mode: "resident" });
    let booted = false;
    const sleeps: number[] = [];
    await expect(
      runHangarCommand(["serve", "--resident"], {
        env: ws.env,
        pid: 4242,
        isPidAlive: () => true,
        ...BOOTED_BEFORE_LOCK,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        startServer: () => {
          booted = true;
          throw new Error("not reached");
        },
      }),
    ).rejects.toThrow("hangar is already running");
    expect(booted).toBe(false);
    expect(sleeps).toEqual([]);
  });

  test("serve --resident refuses when a service takes the lock while it waits", async () => {
    const ws = newWorkspace();
    writeHangarLock(ws.hangarRoot, { ...LOCK, pid: 777 });
    let booted = false;
    await expect(
      runHangarCommand(["serve", "--resident"], {
        env: ws.env,
        pid: 4242,
        isPidAlive: () => true,
        ...BOOTED_BEFORE_LOCK,
        write: () => {},
        sleep: async () => {
          writeHangarLock(ws.hangarRoot, { ...LOCK, pid: 888, mode: "resident" });
        },
        startServer: () => {
          booted = true;
          throw new Error("not reached");
        },
      }),
    ).rejects.toThrow("(pid 888)");
    expect(booted).toBe(false);
  });

  test("install refuses CHVM_DIR or PATH set in a dotenv file, naming both, with nothing written or run", async () => {
    for (const [file, name] of [
      [".env", "CHVM_DIR"],
      [".env.local", "PATH"],
    ] as const) {
      const ws = newWorkspace();
      const ran: string[][] = [];
      const receipts: string[] = [];
      const before = readdirSync(ws.root, { recursive: true }).sort();
      const out = await runHangarCommand(["install", "--yes"], {
        env: ws.env,
        cwd: "/project",
        readFile: (path) =>
          path === join("/project", file) ? `export ${name}=/elsewhere\n` : undefined,
        service: {
          platform: "darwin",
          homedir: ws.root,
          which: () => "/usr/local/bin/crewhaus",
          isExecutable: () => true,
          runner: (argv) => {
            ran.push([...argv]);
            return { code: 0, stdout: "", stderr: "" };
          },
          receipt: async (kind) => {
            receipts.push(kind);
            return { ok: true, id: "cmd_1" };
          },
        },
      });
      expect(out.exitCode).toBe(55);
      expect(out.lines).toContain(
        name === "PATH"
          ? `crewhaus hangar install: PATH is set in ./${file}. The service uses your shell's PATH: remove that line from ./${file}, then run this again.`
          : `crewhaus hangar install: CHVM_DIR is set in ./${file}. The service runs with what your shell sets, so it is read only from your shell: remove it from ./${file} and run \`export CHVM_DIR=<value>\` instead.`,
      );
      expect(ran).toEqual([]);
      expect(receipts).toEqual([]);
      expect(readdirSync(ws.root, { recursive: true }).sort()).toEqual(before);
    }
  });

  test("install on Windows is refused with exit 54 through the verb", async () => {
    const ws = newWorkspace();
    const out = await runHangarCommand(["install", "--yes"], {
      env: ws.env,
      service: { platform: "win32", homedir: ws.root },
    });
    expect(out.exitCode).toBe(54);
    expect(existsSync(join(ws.hangarRoot, "control"))).toBe(false);
  });
});

describe("the service's question at a terminal", () => {
  test("input that ends, and Ctrl-C, answer no; a typed yes is a yes", async () => {
    const ended = new PassThrough();
    const first = confirmAtTerminal("Install it?", { input: ended, output: new PassThrough() });
    ended.end();
    expect(await first).toBe(false);

    const interrupted = new PassThrough();
    const tty = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
    const second = confirmAtTerminal("Install it?", { input: interrupted, output: tty });
    interrupted.write("\u0003");
    expect(await second).toBe(false);

    const typed = new PassThrough();
    const third = confirmAtTerminal("Install it?", { input: typed, output: new PassThrough() });
    typed.write("y\n");
    expect(await third).toBe(true);
  });

  test("the question prints with controls as escapes, and a plain one as it is", async () => {
    for (const [question, shown] of [
      [`Install ${PLANTED_TEXT}?`, "Install start\\u001b]52;c;"],
      ["Install it?", "Install it? [y/N] "],
    ] as const) {
      const input = new PassThrough();
      const output = new PassThrough();
      const answer = confirmAtTerminal(question, { input, output });
      input.end();
      await answer;
      const text = String(output.read());
      expect(rawMarks(text)).toEqual([...noneRaw]);
      expect(text).toStartWith(shown);
      expect(text).toEndWith("? [y/N] ");
    }
  });
});

describe("hangar open: where Home's key goes to mint a sign-in link", () => {
  // A key-shaped value built from parts: never a real credential.
  const KEY = ["hk", "_", "w".repeat(40)].join("");
  const STARTED = "2026-12-01T10:00:00.000Z";
  const CURRENT = {
    isPidAlive: () => true,
    bootTimeMs: () => Date.parse("2026-12-01T09:00:00.000Z"),
    processStartMs: () => Date.parse("2026-12-01T09:59:59.000Z"),
  };
  const MINTED = `/boot/${"ab".repeat(32)}`;

  /** A listener on loopback at the lock's port that counts every request carrying the
   *  key. */
  const recorder = () => {
    let keyed = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        if (req.headers.get("authorization") === `Bearer ${KEY}`) keyed++;
        return Response.json({ bootPath: MINTED });
      },
    });
    return { port: server.port as number, keyed: () => keyed, stop: () => server.stop(true) };
  };

  /** The injected fetch: records each request carrying the key, and mints a link. */
  const injected = () => {
    const seen: { url: string; method: string }[] = [];
    const fake = async (input: string | URL | Request, init?: RequestInit) => {
      if (new Headers(init?.headers).get("authorization") === `Bearer ${KEY}`) {
        seen.push({ url: String(input), method: String(init?.method) });
      }
      return Response.json({ bootPath: MINTED });
    };
    return { seen, fetch: fake as unknown as typeof fetch };
  };

  const homeAt = (url: string, port: number, startedAt = STARTED): Workspace => {
    const ws = newWorkspace();
    mkdirSync(ws.hangarRoot, { recursive: true, mode: 0o700 });
    writeFileSync(join(ws.hangarRoot, "token"), `${KEY}\n`, { mode: 0o600 });
    writeHangarLock(ws.hangarRoot, { pid: 4242, startedAt, port, url });
    return ws;
  };

  test("linux with no home.sock: nothing carries the key, and the bare address opens", async () => {
    const rec = recorder();
    try {
      const ws = homeAt(`http://127.0.0.1:${rec.port}`, rec.port);
      const wire = injected();
      const opened: string[] = [];
      const out = await runHangarCommand(["open"], {
        env: ws.env,
        ...CURRENT,
        platform: "linux",
        fetch: wire.fetch,
        openBrowser: (url) => opened.push(url),
      });
      expect(out.exitCode).toBe(0);
      expect(wire.seen).toEqual([]);
      expect(rec.keyed()).toBe(0);
      expect(opened).toEqual([`http://127.0.0.1:${rec.port}`]);
    } finally {
      rec.stop();
    }
  });

  test("win32 with a lock at a LAN address: nothing carries the key", async () => {
    const rec = recorder();
    try {
      const ws = homeAt(`http://192.168.1.20:${rec.port}`, rec.port);
      const wire = injected();
      const opened: string[] = [];
      const out = await runHangarCommand(["open"], {
        env: ws.env,
        ...CURRENT,
        platform: "win32",
        fetch: wire.fetch,
        openBrowser: (url) => opened.push(url),
      });
      expect(out.exitCode).toBe(0);
      expect(wire.seen).toEqual([]);
      expect(rec.keyed()).toBe(0);
      expect(opened).toEqual([`http://127.0.0.1:${rec.port}`]);
    } finally {
      rec.stop();
    }
  });

  test("win32 at 127.0.0.1 mints once, and opens the minted link", async () => {
    const rec = recorder();
    try {
      const base = `http://127.0.0.1:${rec.port}`;
      const ws = homeAt(base, rec.port);
      const wire = injected();
      const opened: string[] = [];
      const out = await runHangarCommand(["open"], {
        env: ws.env,
        ...CURRENT,
        platform: "win32",
        fetch: wire.fetch,
        openBrowser: (url) => opened.push(url),
      });
      expect(out.exitCode).toBe(0);
      expect(wire.seen).toEqual([{ url: `${base}/api/boot-ticket`, method: "POST" }]);
      expect(rec.keyed()).toBe(0);
      expect(opened).toEqual([`${base}${MINTED}`]);
    } finally {
      rec.stop();
    }
  });

  test("win32 with a proxy in the folder's .env: 55 with what to change, no request and no browser", async () => {
    const rec = recorder();
    try {
      const ws = homeAt(`http://127.0.0.1:${rec.port}`, rec.port);
      writeFileSync(join(ws.root, ".env"), "HTTP_PROXY=http://127.0.0.1:9\n");
      for (const argv of [["open"], ["open", "--print"]]) {
        const wire = injected();
        const opened: string[] = [];
        const out = await runHangarCommand(argv, {
          env: ws.env,
          cwd: ws.root,
          ...CURRENT,
          platform: "win32",
          fetch: wire.fetch,
          openBrowser: (url) => opened.push(url),
        });
        expect(out).toEqual({
          lines: [
            "crewhaus hangar open: HTTP_PROXY is set in ./.env. A sign-in sent over plain http goes through no proxy a folder's file names: remove it from ./.env, or use https.",
          ],
          exitCode: 55,
        });
        expect(wire.seen).toEqual([]);
        expect(rec.keyed()).toBe(0);
        expect(opened).toEqual([]);
      }
    } finally {
      rec.stop();
    }
  });

  test("a lock from before this boot, from a later process, or with no start time is not taken as Home's", async () => {
    const rec = recorder();
    try {
      const base = `http://127.0.0.1:${rec.port}`;
      const cases = [
        { startedAt: STARTED, bootTimeMs: () => Date.parse("2026-12-01T10:00:05.000Z") },
        { startedAt: STARTED, processStartMs: () => Date.parse("2026-12-01T10:00:02.001Z") },
        { startedAt: "not a time" },
      ];
      for (const c of cases) {
        const ws = homeAt(base, rec.port, c.startedAt);
        const wire = injected();
        const opened: string[] = [];
        const { startedAt: _, ...probes } = c;
        const out = await runHangarCommand(["open"], {
          env: ws.env,
          ...CURRENT,
          ...probes,
          platform: "win32",
          fetch: wire.fetch,
          openBrowser: (url) => opened.push(url),
        });
        expect(out.exitCode).toBe(1);
        expect(out.lines).toEqual([unconfirmed(ws)]);
        expect(wire.seen).toEqual([]);
        expect(opened).toEqual([]);
      }
      expect(rec.keyed()).toBe(0);
    } finally {
      rec.stop();
    }
  });

  test("one command asks once when the process started, told or not", async () => {
    for (const platform of ["win32", "linux"] as const) {
      for (const started of [CURRENT.processStartMs(), undefined]) {
        for (const argv of [["open"], []]) {
          const ws = homeAt("http://127.0.0.1:4200", 4200);
          const lock = readHangarLock(ws.hangarRoot) as HangarLock;
          writeHangarLock(ws.hangarRoot, { ...lock, mode: "resident" });
          let asked = 0;
          const out = await runHangarCommand(argv, {
            env: ws.env,
            ...CURRENT,
            processStartMs: () => {
              asked++;
              return started;
            },
            platform,
            fetch: injected().fetch,
            openBrowser: () => undefined,
          }).catch((err: Error) => ({ lines: [err.message], exitCode: 1 }));
          const row = [platform, argv, started];
          expect([...row, asked]).toEqual([...row, 1]);
          // Only on Windows does a start that cannot be told leave the lock unconfirmed.
          const unsure = platform === "win32" && started === undefined;
          expect([...row, out.exitCode]).toEqual([...row, unsure ? 1 : 0]);
          if (unsure) expect(out.lines).toEqual([unconfirmed(ws)]);
        }
      }
    }
  });

  test.skipIf(process.platform === "win32")(
    "a home.sock that is a link to a socket, or a regular file, gets no key",
    async () => {
      // A short directory: a unix socket's path is capped near 104 bytes on macOS.
      const dir = mkdtempSync(join(tmpdir(), "chs-"));
      TMP_ROOTS.push(dir);
      let connections = 0;
      const listener = Bun.listen({
        unix: join(dir, "real.sock"),
        socket: {
          open: (socket) => {
            connections++;
            socket.end();
          },
          data: () => {},
        },
      });
      try {
        for (const plant of ["link", "file"] as const) {
          const ws = homeAt("http://127.0.0.1:4200", 4200);
          const sock = join(ws.hangarRoot, "home.sock");
          if (plant === "link") symlinkSync(join(dir, "real.sock"), sock);
          else writeFileSync(sock, "");
          const wire = injected();
          const out = await runHangarCommand(["open"], {
            env: ws.env,
            ...CURRENT,
            fetch: wire.fetch,
            openBrowser: () => undefined,
          });
          expect(`${plant} ${out.exitCode}`).toBe(`${plant} 0`);
          expect(wire.seen).toEqual([]);
        }
        expect(connections).toBe(0);
      } finally {
        listener.stop(true);
      }
    },
  );
});
