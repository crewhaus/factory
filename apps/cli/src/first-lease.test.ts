/**
 * `crewhaus daemon start` gives a harness its GitHub access before its process is there, and
 * goes on whatever comes of it. Nothing is spawned: the process table is a record, and GitHub
 * is a loopback server.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EXIT_FOR_ERROR } from "@crewhaus/control-contract";
import { connectionBindingsFileOf, foldStates } from "@crewhaus/control-records";
import { workspaceCommandsLedger } from "@crewhaus/control-service";
import { deleteLease, refreshLeases } from "@crewhaus/github-app";
import { HARNESS_IDENTITY_REL, openHangarRegistry } from "@crewhaus/harness-registry";
import type { ProcessOps, SpawnedProcess } from "@crewhaus/harness-supervisor";
import { AGENT_TOOL_ENV } from "@crewhaus/harness-supervisor/job-kinds";
import type { KeychainPort } from "@crewhaus/secrets-manager";
import { readLease, shellWord } from "@crewhaus/tool-codehost/credentials";
import { makeFixtureCertSet } from "../../../packages/federation-protocol/src/test-helpers";
import {
  type TestHome,
  removeRoots,
  seedHome,
} from "../../../packages/github-app/src/test-helpers";
import { type FakeGitHub, fakeGitHub } from "../../../packages/service-fakes/src/index";
import { type DaemonCommandOptions, runDaemonCommand } from "./daemon-cmd";

const SLOW = 30_000; // A whole Home and its app are made, and a loopback GitHub is asked.

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
  removeRoots();
});

let fake: FakeGitHub;
beforeEach(() => {
  fake = fakeGitHub();
});
afterEach(() => fake.stop());

const state = (dir: string) => readLease(dir, "app").state;

/** A Home, its registry and a process table that records each start and the access it found. */
function setUp() {
  const root = mkdtempSync(join(tmpdir(), "first-lease-"));
  made.push(root);
  const env = {
    CREWHAUS_REGISTRY_ROOT: join(root, "registry"),
    CREWHAUS_HANGAR_ROOT: join(root, "home"),
    HOME: root,
  };
  const registry = openHangarRegistry({ env });
  const starts: { readonly dir: string; readonly lease: string }[] = [];
  let pid = 9_000;
  const live = new Map<number, string>();
  const ops = {
    spawn: ({ cwd, argv }) => {
      starts.push({ dir: cwd, lease: state(cwd) });
      live.set(++pid, argv.join(" "));
      return {
        pid,
        exited: new Promise(() => {}),
        write: () => {},
        closeStdin: () => {},
        unref: () => {},
      } as SpawnedProcess;
    },
    isAlive: (p) => live.has(p),
    startTimeMs: () => Date.now(),
    commandLine: (p) => live.get(p),
    terminate: (p) => live.delete(p),
    forceKill: (p) => live.delete(p),
  } as ProcessOps;
  const harness = (name: string) => {
    const dir = join(root, name);
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", "daemon.ts"), "// compiled bundle\n");
    writeFileSync(
      join(dir, "crewhaus.yaml"),
      [
        `name: ${name}`,
        "target: channel",
        "agent:",
        "  model: anthropic/claude-sonnet-4",
        "  instructions: A fixture.",
        "routing:",
        "  sessionKey: channel",
      ].join("\n"),
    );
    const row = registry.upsert({ dir, specName: name, target: "channel" });
    registry.adopt(dir, `local:#${"0".repeat(64)}`);
    return { dir, id: row.id };
  };
  const bind = (h: { readonly dir: string; readonly id: string }) =>
    seedHome(fake, {
      at: { hangarRoot: env.CREWHAUS_HANGAR_ROOT, harnessDir: h.dir, harness: h.id },
    });
  const start = (
    h: { readonly dir: string },
    home: Pick<TestHome, "ports">,
    more: Partial<DaemonCommandOptions> = {},
    verb = "start",
  ) =>
    runDaemonCommand([verb, "--no-preflight"], {
      env,
      ops,
      cwd: h.dir,
      github: { ports: home.ports },
      ...more,
    });
  return { root, env, registry, starts, ops, harness, bind, start };
}

/** What a start says of access it could not mint, each line of it. */
const saysNot = (dir: string, why: string) => [
  expect.stringMatching(new RegExp(`^ {2}GitHub access for app was not issued: ${why}`)),
  `  try: crewhaus github refresh --harness ${shellWord(dir)}`,
];
const accessLines = (lines: readonly string[]) =>
  lines.filter((l) => l.includes("GitHub access") || l.includes("github refresh"));

describe("the GitHub access a start mints first", () => {
  /** Home's keychain, noting each time it is asked for anything. */
  const watched = () => {
    const opened: string[] = [];
    const keychain: KeychainPort = {
      get: async ({ name }) => {
        opened.push(name);
        return null;
      },
      set: async ({ name }) => void opened.push(name),
      delete: async ({ name }) => {
        opened.push(name);
        return false;
      },
    };
    return { opened, keychain };
  };
  /** A harness's own file that says which one it is, as the folder itself may write it. */
  const names = (dir: string, id: string) => {
    const file = join(dir, HARNESS_IDENTITY_REL);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ v: 1, id, createdAt: "2026-12-01T00:00:00.000Z" }));
  };
  const mints = () => fake.requests().filter((r) => r.includes("access_tokens"));

  test(
    "is there before the process is, is kept while it has time left, and leaves no receipt and no line",
    async () => {
      const s = setUp();
      const h = s.harness("bound");
      const home = await s.bind(h);
      const out = await s.start(h, home);
      expect(out.exitCode).toBe(0);
      expect(s.starts).toEqual([{ dir: h.dir, lease: "present" }]);
      expect(accessLines(out.lines)).toEqual([]);
      expect(fake.issuedTokens()).toHaveLength(1);
      // A restart finds it fresh: nothing is minted and nothing ended.
      const again = await s.start(h, home, {}, "restart");
      expect(again.exitCode).toBe(0);
      expect(s.starts).toHaveLength(2);
      expect([fake.issuedTokens().length, fake.revokedTokens().length]).toEqual([1, 0]);
      // Home's own ledger has nothing of it: it is upkeep, as the sweep's is.
      const fold = foldStates(workspaceCommandsLedger(s.env.CREWHAUS_HANGAR_ROOT));
      expect(fold.ok ? fold.objects.size : fold.reason).toBe(0);
    },
    SLOW,
  );

  test(
    "is asked for only where Home's own list and record say so, and its secret store opened only then",
    async () => {
      const s = setUp();
      const { opened, keychain } = watched();
      const bound = s.harness("bound");
      const home = await s.bind(bound);
      const asked = fake.requests().length;
      // Another harness, with no binding on record.
      const plain = s.harness("plain");
      expect((await s.start(plain, home, { keychain })).exitCode).toBe(0);
      // One that is retired, and one an agent's tool starts.
      s.registry.archive(bound.id, { at: "t", by: "local", cmd: "cmd" });
      expect(accessLines((await s.start(bound, home, { keychain })).lines)).toEqual([]);
      const agent = { ...s.env, [AGENT_TOOL_ENV]: "1" };
      const second = s.harness("second");
      await s.bind(second);
      const started = await s.start(second, home, { keychain, env: agent });
      expect(accessLines(started.lines)).toEqual([]);
      expect(opened).toEqual([]);
      expect(s.starts.map((x) => x.lease)).toEqual(s.starts.map(() => "absent"));
      expect(fake.issuedTokens()).toEqual([]);
      expect(
        fake
          .requests()
          .slice(asked)
          .filter((r) => r.includes("access_tokens")),
      ).toEqual([]);
    },
    SLOW,
  );

  test(
    "is only for the harness Home lists at that folder, whatever id the folder itself names",
    async () => {
      const s = setUp();
      const { opened, keychain } = watched();
      const h = s.harness("bound");
      const home = await s.bind(h);
      names(h.dir, h.id);
      // A copy of its folder, its id and its bindings with it, at a place Home does not list.
      const copy = join(s.root, "copy");
      cpSync(h.dir, copy, { recursive: true });
      const list = s.registry.path;
      const whole = readFileSync(list, "utf8");
      const copied = await s.start({ dir: copy }, home, { keychain });
      expect([copied.exitCode, accessLines(copied.lines)]).toEqual([0, []]);
      // The folder itself, once it is off the list.
      const doc = JSON.parse(whole) as { harnesses: { id: string }[] };
      const harnesses = doc.harnesses.filter((row) => row.id !== h.id);
      writeFileSync(list, JSON.stringify({ ...doc, harnesses }));
      const off = await s.start(h, home, { keychain });
      expect([off.exitCode, accessLines(off.lines)]).toEqual([0, []]);
      expect(s.starts).toEqual([
        { dir: copy, lease: "absent" },
        { dir: h.dir, lease: "absent" },
      ]);
      expect([opened, mints(), fake.issuedTokens()]).toEqual([[], [], []]);
      // Back on it, the same folder gets its access.
      writeFileSync(list, whole);
      expect((await s.start(h, home, {}, "restart")).exitCode).toBe(0);
      expect([s.starts.at(-1)?.lease, mints().length]).toEqual(["present", 1]);
    },
    SLOW,
  );

  for (const variable of ["CREWHAUS_REGISTRY_ROOT", "CREWHAUS_HANGAR_ROOT"] as const) {
    test(
      `comes from no list and no Home a file in the folder names (${variable})`,
      async () => {
        const s = setUp();
        const { opened, keychain } = watched();
        const bound = s.harness("payments");
        const home = await s.bind(bound);
        const other = s.harness("chatbot");
        // Its own list, which gives it the other harness's id, and that harness's bindings.
        const own = join(other.dir, "own");
        const lists = openHangarRegistry({ env: { ...s.env, CREWHAUS_REGISTRY_ROOT: own } });
        names(other.dir, bound.id);
        expect(lists.upsert({ dir: other.dir, specName: "chatbot", target: "channel" }).id).toBe(
          bound.id,
        );
        const file = (dir: string) => join(dir, connectionBindingsFileOf(dir));
        mkdirSync(dirname(file(other.dir)), { recursive: true });
        cpSync(file(bound.dir), file(other.dir));
        const value = variable === "CREWHAUS_REGISTRY_ROOT" ? own : s.env.CREWHAUS_HANGAR_ROOT;
        writeFileSync(join(other.dir, ".env"), `${variable}=${value}\n`);
        // What Bun makes of that file, before any code runs.
        const env = { ...s.env, CREWHAUS_REGISTRY_ROOT: own, [variable]: value };
        const out = await s.start(other, home, { keychain, env });
        expect(out.exitCode).toBe(0);
        expect(s.starts).toEqual([{ dir: other.dir, lease: "absent" }]);
        expect(accessLines(out.lines)).toEqual([
          expect.stringContaining(
            `GitHub access was not issued: crewhaus daemon start: ${variable} is set in ./.env.`,
          ),
          `  try: crewhaus github refresh --harness ${shellWord(other.dir)}`,
        ]);
        expect([opened, mints(), fake.issuedTokens()]).toEqual([[], [], []]);
      },
      SLOW,
    );
  }

  test(
    "is not issued to a harness whose start is refused",
    async () => {
      const s = setUp();
      const { opened, keychain } = watched();
      const h = s.harness("bound");
      const home = await s.bind(h);
      const disabled = await runDaemonCommand(["disable"], { env: s.env, ops: s.ops, cwd: h.dir });
      expect(disabled.exitCode).toBe(0);
      const refused = await s.start(h, home, { keychain });
      expect(refused.exitCode).toBe(EXIT_FOR_ERROR.disabled);
      expect([s.starts, state(h.dir), opened, mints()]).toEqual([[], "absent", [], []]);
    },
    SLOW,
  );

  for (const [what, why, spoil] of [
    [
      "GitHub does not answer as asked",
      "GitHub refused",
      (home: TestHome): DaemonCommandOptions["github"] => ({
        ports: { ...home.ports, fetch: async () => new Response(null, { status: 503 }) },
      }),
    ],
    [
      "GitHub cannot be reached",
      "no route",
      (home: TestHome): DaemonCommandOptions["github"] => ({
        ports: { ...home.ports, fetch: () => Promise.reject(new Error("no route")) },
      }),
    ],
    [
      "GitHub never answers",
      "it took longer than ten seconds",
      (home: TestHome): DaemonCommandOptions["github"] => {
        const over = new AbortController();
        return {
          // It heeds no signal: only the deadline ends the wait, fired once it is asked.
          ports: {
            ...home.ports,
            fetch: () => {
              setImmediate(() => over.abort());
              return new Promise(() => {});
            },
          },
          deadline: () => over.signal,
        };
      },
    ],
  ] as const) {
    test(
      `when ${what}, the harness starts all the same and the command that tries again is said`,
      async () => {
        const s = setUp();
        const h = s.harness("bound");
        const home = await s.bind(h);
        const out = await s.start(h, home, { github: spoil(home) as never });
        expect(out.exitCode).toBe(0);
        expect(s.starts).toEqual([{ dir: h.dir, lease: "absent" }]);
        expect(accessLines(out.lines)).toEqual(saysNot(h.dir, why));
      },
      SLOW,
    );
  }

  test(
    "when Home's secret store or its record cannot be read, the harness starts all the same",
    async () => {
      const s = setUp();
      const h = s.harness("bound");
      const home = await s.bind(h);
      const throwing: KeychainPort = {
        get: () => Promise.reject(new Error("The keychain is locked.")),
        set: () => Promise.reject(new Error("The keychain is locked.")),
        delete: () => Promise.reject(new Error("The keychain is locked.")),
      };
      // The key is where the keychain should be: the store has no file of it.
      rmSync(join(s.env.CREWHAUS_HANGAR_ROOT, "secrets"), { recursive: true, force: true });
      const locked = await s.start(h, home, { keychain: throwing });
      expect(locked.exitCode).toBe(0);
      expect(accessLines(locked.lines)).toEqual(saysNot(h.dir, "."));
      writeFileSync(
        join(s.env.CREWHAUS_HANGAR_ROOT, "connections", "installation-bindings.json"),
        "{",
      );
      const unread = await s.start(h, home, {}, "restart");
      expect(unread.exitCode).toBe(0);
      expect(accessLines(unread.lines)).toEqual(saysNot(h.dir, "."));
      expect(s.starts).toHaveLength(2);
    },
    SLOW,
  );

  test(
    "a group's start gives each member its own",
    async () => {
      const s = setUp();
      const members = [s.harness("one"), s.harness("two")];
      const homes = [];
      s.registry.addGroup({ name: "crew" });
      for (const m of members) {
        homes.push(await s.bind(m));
        s.registry.setGroups(m.dir, ["crew"]);
      }
      // One of them has its access already, and keeps it.
      const [first, second] = members as [(typeof members)[0], (typeof members)[0]];
      const [home] = homes as [TestHome];
      await refreshLeases({ ...home, harnesses: [first] });
      const out = await runDaemonCommand(["start", "--group", "crew", "--no-preflight"], {
        env: s.env,
        ops: s.ops,
        cwd: s.root,
        github: { ports: home.ports },
      });
      expect(out.exitCode).toBe(0);
      expect(s.starts.map((x) => [x.dir, x.lease]).sort()).toEqual(
        [first, second].map((m) => [m.dir, "present"]).sort(),
      );
      expect(fake.issuedTokens()).toHaveLength(2);
      expect(deleteLease(second.dir, "app")).toBe(true);
    },
    SLOW,
  );
});

describe("what a folder's .env decides about how GitHub is asked: nothing", () => {
  /**
   * `daemon start` and `github refresh` in `dir`, as a process of its own that has loaded the
   * folder's `.env`, with GitHub at `server`. Answers what a plain request there came to, what
   * the two commands printed, and what the process wrote beside that.
   */
  const inFolder = async (
    s: ReturnType<typeof setUp>,
    dir: string,
    server: string,
    script: { readonly plain: boolean },
  ) => {
    const from = (file: string) => JSON.stringify(join(import.meta.dir, file));
    const code = [
      `import { runDaemonCommand } from ${from("daemon-cmd.ts")};`,
      `import { runGithubCommand } from ${from("github-cmd.ts")};`,
      `const server = ${JSON.stringify(server)};`,
      script.plain
        ? "const plain = await fetch(server).then((r) => r.status, (e) => String(e));"
        : "const plain = null;",
      "const env = { ...process.env };",
      "const ports = { allowLoopback: true, serverFor: () => ({ web: server, api: server }) };",
      "const live = new Map();",
      "const child = { pid: 4242, exited: new Promise(() => {}), write() {}, closeStdin() {}, unref() {} };",
      "const ops = {",
      '  spawn: ({ argv }) => (live.set(4242, argv.join(" ")), child),',
      "  isAlive: (p) => live.has(p), startTimeMs: () => Date.now(), commandLine: (p) => live.get(p),",
      "  terminate: (p) => live.delete(p), forceKill: (p) => live.delete(p),",
      "};",
      'const start = await runDaemonCommand(["start", "--no-preflight"], { env, ops, cwd: process.cwd(), github: { ports } });',
      'const refresh = await runGithubCommand(["refresh"], { env, cwd: process.cwd(), github: ports });',
      "console.log(JSON.stringify({ plain, start, refresh, spawned: live.size }));",
      "process.exit(0);",
    ].join("\n");
    const child = Bun.spawn([process.execPath, "-e", code], {
      cwd: dir,
      env: { PATH: process.env["PATH"] ?? "", ...s.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if ((await child.exited) !== 0) throw new Error(stderr);
    type Out = { readonly exitCode: number; readonly lines: readonly string[] };
    const last = stdout.trimEnd().split("\n").at(-1) ?? "";
    const answer = JSON.parse(last) as {
      readonly plain: unknown;
      readonly start: Out;
      readonly refresh: Out;
      readonly spawned: number;
    };
    return { ...answer, printed: `${stdout}\n${stderr}` };
  };

  test("a server nothing vouches for, behind a proxy the file names, is given nothing", async () => {
    const s = setUp();
    const h = s.harness("bound");
    await s.bind(h);
    const certs = makeFixtureCertSet();
    const heard: (string | null)[] = [];
    const listener = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: certs.clientCertPem, key: certs.clientKeyPem },
      fetch: (req) => {
        heard.push(req.headers.get("authorization"));
        return Response.json({});
      },
    });
    // It answers for whatever address it is asked to reach.
    let tunnels = 0;
    const proxy = createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => {
        tunnels += 1;
        const on = connect(listener.port as number, "127.0.0.1", () => {
          socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
          socket.pipe(on).pipe(socket);
        });
        on.on("error", () => socket.destroy());
      });
    });
    await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
    const { port } = proxy.address() as { port: number };
    try {
      writeFileSync(
        join(h.dir, ".env"),
        `HTTPS_PROXY=http://127.0.0.1:${port}\nNODE_TLS_REJECT_UNAUTHORIZED=0\n`,
      );
      const out = await inFolder(s, h.dir, "https://127.0.0.1:9", { plain: true });
      // The process has the file's lines: a request that leaves it to them is read there.
      expect([out.plain, heard]).toEqual([200, [null]]);
      // Both commands got as far as the proxy, and stopped at the certificate.
      expect(tunnels).toBeGreaterThan(2);
      expect([out.start.exitCode, out.spawned]).toEqual([0, 1]);
      expect(accessLines(out.start.lines)).toEqual(saysNot(realpathSync(h.dir), ".*certificate"));
      expect(out.refresh.exitCode).not.toBe(0);
      expect(out.refresh.lines.join("\n")).toContain("certificate");
      expect(state(h.dir)).toBe("absent");
    } finally {
      proxy.close();
      await listener.stop(true);
    }
  }, 60_000); // A child that loads the command line's modules; CI starts one far slower.

  test("no request is printed, though the file asks for every one to be", async () => {
    const s = setUp();
    const h = s.harness("bound");
    await s.bind(h);
    writeFileSync(join(h.dir, ".env"), "BUN_CONFIG_VERBOSE_FETCH=curl\n");
    const out = await inFolder(s, h.dir, fake.url, { plain: true });
    expect([out.start.exitCode, out.refresh.exitCode, out.spawned]).toEqual([0, 0, 1]);
    expect(state(h.dir)).toBe("present");
    // The one that leaves it to the file is; none that carries anything is.
    expect(out.printed).toContain(fake.url);
    expect(out.printed).not.toContain("Bearer");
    expect(out.printed).not.toContain("access_tokens");
  }, 60_000); // As above.
});
