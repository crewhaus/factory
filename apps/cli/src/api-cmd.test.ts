/**
 * `crewhaus api` against an in-process Home: over Home's own socket with Home's own key,
 * Home's key sent only to the running Home on this computer (on Windows over loopback to
 * a loopback IP address, nowhere but the socket elsewhere), and with `--server` through a
 * personal token kept for that Home. Each refusal ends with the control band's exit for its code.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { type AddressInfo, type Socket, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOKEN_FILENAME, openAccess, openDeviceRequests } from "@crewhaus/access-control";
import { OPERATIONS, PROTOCOL_HEADER, PROTOCOL_ID } from "@crewhaus/control-contract";
import { shellWord } from "@crewhaus/tool-codehost/credentials";
import { signInFromBootLink } from "../../../packages/hangar-server/src/__test__/browser";
import { makeFixtureHarness } from "../../../packages/hangar-server/src/fixture";
import { type TestServer, bootTestServer } from "../../../packages/hangar-server/src/testkit";
import { cutProxy } from "./__test__/cut-proxy";
import { closestOperations, runApiCommand } from "./api-cmd";
import { type HangarLock, writeHangarLock } from "./hangar-cmd";
import { type SecretsStore, localTransport, remoteStore } from "./remote-homes";

function memorySecrets(): SecretsStore & { readonly kept: Map<string, string> } {
  const kept = new Map<string, string>();
  return {
    kept,
    get: async (name) => kept.get(name) ?? null,
    set: async (name, value) => {
      kept.set(name, value);
    },
    delete: async (name) => kept.delete(name),
  };
}

/** An answer as Home gives it: JSON, under Home's protocol header. */
const homeJson = (body: unknown): Response =>
  Response.json(body, { headers: { [PROTOCOL_HEADER]: PROTOCOL_ID } });

let t: TestServer;
let harness: string;
let env: Record<string, string>;
const APPR = "appr_00000000000000c1";

beforeAll(async () => {
  t = bootTestServer();
  const owner = await signInFromBootLink(t.fetchRaw, t.server.bootPath as string);
  void owner;
  const dir = makeFixtureHarness(join(t.harnessesRoot, "alpha"), {
    specName: "alpha",
    approvals: [
      {
        id: APPR,
        toolName: "SendMessage",
        inputHash: "h",
        input: { channel: "ops" },
        runId: "run_00000000000000a0",
        sessionId: "sess_00000000000000aa",
        surface: "daemon",
        createdAt: new Date().toISOString(),
      },
    ],
  });
  const res = await t.api("/api/harnesses", { method: "POST", body: JSON.stringify({ dir }) });
  harness = (res.body["entry"] as { id: string }).id;
  env = { CREWHAUS_HANGAR_ROOT: t.hangarRoot, CREWHAUS_REGISTRY_ROOT: t.registryRoot };
  // Home's lock as a Home in this process writes it: this pid, started now.
  const url = new URL(t.server.url);
  writeHangarLock(t.hangarRoot, {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    port: Number(url.port),
    url: url.origin,
  });
}, 60_000);

afterAll(async () => {
  await t?.stop();
});

describe("crewhaus api on this computer", () => {
  test("harnesses.list prints the list", async () => {
    const out = await runApiCommand(["harnesses.list"], { env });
    expect(out.exitCode).toBe(0);
    const body = JSON.parse(out.lines.join("\n")) as { items: { id: string }[] };
    expect(body.items.map((item) => item.id)).toContain(harness);
  });

  test("404 exits 56, and 409 exits 53", async () => {
    const missing = await runApiCommand(["harnesses.get", "--param", "h=nope"], { env });
    expect(missing.exitCode).toBe(56);
    const ref = `${harness}/decision/${APPR}`;
    const first = await runApiCommand(
      ["decisions.resolve", "--param", `ref=${ref}`, "--body-file", "-"],
      { env, readStdin: async () => JSON.stringify({ choice: "deny" }) },
    );
    expect(first.exitCode).toBe(0);
    const second = await runApiCommand(
      ["decisions.resolve", "--param", `ref=${ref}`, "--body-file", "-"],
      { env, readStdin: async () => JSON.stringify({ choice: "grant" }) },
    );
    expect(second.exitCode).toBe(53);
  });

  test("an operation that takes a file sends its bytes and its name as they are", async () => {
    const started = await runApiCommand(["creation.start", "--body-file", "-"], {
      env,
      readStdin: async () => JSON.stringify({ outcome: "something-else", from: "cli" }),
    });
    const text = started.lines.join("\n");
    expect(started.exitCode, text).toBe(0);
    const crs = /\b(crs_[0-9a-z]{26})\b/.exec(text)?.[1] as string;
    const dir = mkdtempSync(join(tmpdir(), "api-cmd-file-"));
    try {
      // Bytes no text decoding keeps.
      const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0xff, 0xfe, 0x00, 0x80]);
      writeFileSync(join(dir, "plan.pdf"), bytes);
      const params = ["creation.uploads.add", "--param", `crs=${crs}`];
      const sent = await runApiCommand([...params, "--body-file", join(dir, "plan.pdf")], { env });
      expect(sent.exitCode, sent.lines.join("\n")).toBe(0);
      const uploads = join(t.hangarRoot, "creation", crs, "context", "uploads");
      const stored = readdirSync(uploads).map((name) => readFileSync(join(uploads, name)));
      expect(stored.map((b) => [...b])).toEqual([[...bytes]]);
      const none = await runApiCommand(params, { env });
      expect(none.exitCode).toBe(55);
      expect(none.lines[0]).toContain("--body-file");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an unknown operation exits 55 naming the closest ones", async () => {
    const out = await runApiCommand(["harness.list"], { env });
    expect(out.exitCode).toBe(55);
    expect(out.lines.join("\n")).toContain("harnesses.list");
    expect(closestOperations("harness.list")[0]).toBe("harnesses.list");
  });
});

describe("crewhaus api on this computer sends Home's key only to the running Home", () => {
  // A key-shaped value built from parts: never a real credential.
  const key = ["hk", "_", "q".repeat(40)].join("");
  const LOOPBACK = "http://127.0.0.1:47999";
  const STARTED = "2026-12-01T10:00:00.000Z";
  const LIVE: HangarLock = { pid: 4242, startedAt: STARTED, port: 47999, url: LOOPBACK };
  /** A computer booted an hour before the lock, whose pid 4242 started a second before it. */
  const CURRENT = {
    bootTimeMs: () => Date.parse("2026-12-01T09:00:00.000Z"),
    processStartMs: () => Date.parse("2026-12-01T09:59:59.000Z"),
  };
  const scratch: string[] = [];
  afterAll(() => {
    for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
  });

  /** A Home directory holding Home's key and, when given, a lock; never a socket. */
  const homeWith = (lock: HangarLock | undefined): Record<string, string> => {
    const root = mkdtempSync(join(tmpdir(), "crewhaus-api-local-"));
    scratch.push(root);
    writeFileSync(join(root, TOKEN_FILENAME), `${key}\n`, { mode: 0o600 });
    if (lock !== undefined) writeHangarLock(root, lock);
    return { CREWHAUS_HANGAR_ROOT: root };
  };

  /** A fetch that records each request and answers as Home does: discovery without a
   *  credential gets the sign-in methods and no operations, and a key gets a 401. */
  const counting = () => {
    const seen: { url: string; authorization: string | null }[] = [];
    const fake = async (input: string | URL | Request, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get("authorization");
      seen.push({ url: String(input), authorization });
      if (authorization === null) {
        return new Response(
          JSON.stringify({ protocol: PROTOCOL_ID, signIn: { methods: ["browser", "device"] } }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ error: { code: "unauthenticated", message: "sign in" } }),
        { status: 401 },
      );
    };
    return { seen, fetch: fake as unknown as typeof fetch };
  };

  test("a lock whose process is gone exits 52 and sends nothing, on every platform", async () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const wire = counting();
      const out = await runApiCommand(["harnesses.list"], {
        env: homeWith(LIVE),
        fetch: wire.fetch,
        isPidAlive: () => false,
        platform,
        ...CURRENT,
      });
      expect(out.exitCode).toBe(52);
      expect(out.lines.join("\n")).toContain("Home is not running on this computer");
      expect(wire.seen).toHaveLength(0);
    }
  });

  test("a lock with no address, and no lock at all, each exit 52 and send nothing", async () => {
    for (const lock of [{ ...LIVE, url: "" }, undefined]) {
      for (const platform of ["linux", "win32"] as const) {
        const wire = counting();
        const out = await runApiCommand(["harnesses.list"], {
          env: homeWith(lock),
          fetch: wire.fetch,
          isPidAlive: () => true,
          platform,
          ...CURRENT,
        });
        expect(out.exitCode).toBe(52);
        expect(out.lines.join("\n")).toContain("Home is not running on this computer");
        expect(wire.seen).toHaveLength(0);
      }
    }
  });

  for (const platform of ["linux", "darwin"] as const) {
    test(`on ${platform}, a running Home without its socket is refused here and sent nothing`, async () => {
      const env = homeWith(LIVE);
      for (const args of [["harnesses.list"], ["harnesses.list", "--json"]]) {
        const wire = counting();
        const out = await runApiCommand(args, {
          env,
          fetch: wire.fetch,
          isPidAlive: () => true,
          platform,
          ...CURRENT,
        });
        expect(out.exitCode).toBe(50);
        expect(wire.seen).toHaveLength(0);
        const text = out.lines.join("\n");
        expect(text).toContain("Home is running without its own socket");
        expect(text).toContain("this computer's key was not sent");
        expect(text).toContain("too long");
      }
    });
  }

  test("on Windows, a running Home at a loopback IP gets the key once, at that address", async () => {
    // Guards the other direction: Home's own key reaches a running Home where it
    // has no socket, so a change that drops the key everywhere fails here.
    for (const url of [LOOPBACK, "http://127.5.6.7:47999", "http://[::1]:47999"]) {
      const wire = counting();
      const out = await runApiCommand(["harnesses.list"], {
        env: homeWith({ ...LIVE, url }),
        fetch: wire.fetch,
        isPidAlive: () => true,
        platform: "win32",
        ...CURRENT,
      });
      expect(out.exitCode).toBe(50);
      expect(wire.seen).toHaveLength(1);
      expect(wire.seen[0]?.authorization).toBe(`Bearer ${key}`);
      expect(wire.seen[0]?.url).toStartWith(`${url}/`);
    }
  });

  test("on Windows, a running Home at any other address is sent nothing", async () => {
    for (const host of ["192.168.1.5", "0.0.0.0", "localhost", "home.example"]) {
      const wire = counting();
      const out = await runApiCommand(["harnesses.list"], {
        env: homeWith({ ...LIVE, url: `http://${host}:47999` }),
        fetch: wire.fetch,
        isPidAlive: () => true,
        platform: "win32",
        ...CURRENT,
      });
      expect(out.exitCode).toBe(50);
      expect(wire.seen).toHaveLength(0);
      expect(out.lines.join("\n")).toContain("not a loopback address");
    }
  });
});

describe("crewhaus api on this computer: which lock and which socket count", () => {
  const key = ["hk", "_", "z".repeat(40)].join("");
  const STARTED = "2026-12-01T10:00:00.000Z";
  const CURRENT = {
    isPidAlive: () => true,
    bootTimeMs: () => Date.parse("2026-12-01T09:00:00.000Z"),
    processStartMs: () => Date.parse("2026-12-01T09:59:59.000Z"),
  };
  const scratch: string[] = [];
  afterAll(() => {
    for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
  });
  /** A short Home directory (a unix socket's path is capped near 104 bytes on macOS). */
  const shortHome = (lock?: HangarLock): string => {
    const root = mkdtempSync(join(tmpdir(), "cha-"));
    scratch.push(root);
    writeFileSync(join(root, TOKEN_FILENAME), `${key}\n`, { mode: 0o600 });
    if (lock !== undefined) writeHangarLock(root, lock);
    return root;
  };
  const counting = () => {
    const seen: string[] = [];
    const fake = async (input: string | URL | Request, init?: RequestInit) => {
      if (new Headers(init?.headers).get("authorization") === `Bearer ${key}`) {
        seen.push(String(input));
      }
      return homeJson({ protocol: PROTOCOL_ID, operations: OPERATIONS, items: [] });
    };
    return { seen, fetch: fake as unknown as typeof fetch };
  };
  const LIVE: HangarLock = {
    pid: 4242,
    startedAt: STARTED,
    port: 47999,
    url: "http://127.0.0.1:47999",
  };

  test("on Windows, a lock from before this boot, from a later process, or with no start time is not running", async () => {
    const cases: { lock: HangarLock; probes: Partial<typeof CURRENT> }[] = [
      { lock: LIVE, probes: { bootTimeMs: () => Date.parse("2026-12-01T10:00:05.000Z") } },
      { lock: LIVE, probes: { processStartMs: () => Date.parse("2026-12-01T10:00:02.001Z") } },
      { lock: { ...LIVE, startedAt: "yesterday" }, probes: {} },
    ];
    for (const { lock, probes } of cases) {
      const wire = counting();
      const out = await runApiCommand(["harnesses.list"], {
        env: { CREWHAUS_HANGAR_ROOT: shortHome(lock) },
        fetch: wire.fetch,
        platform: "win32",
        ...CURRENT,
        ...probes,
      });
      expect(out.exitCode).toBe(52);
      expect(out.lines.join("\n")).toContain("Home is not running on this computer");
      expect(wire.seen).toEqual([]);
    }
  });

  test("a pid whose start cannot be told is not running on Windows, and passes the lock check elsewhere", async () => {
    const win = counting();
    const onWindows = await runApiCommand(["harnesses.list"], {
      env: { CREWHAUS_HANGAR_ROOT: shortHome(LIVE) },
      fetch: win.fetch,
      platform: "win32",
      ...CURRENT,
      processStartMs: () => undefined,
    });
    expect(onWindows.exitCode).toBe(52);
    expect(win.seen).toEqual([]);
    const linux = counting();
    const onLinux = await runApiCommand(["harnesses.list"], {
      env: { CREWHAUS_HANGAR_ROOT: shortHome(LIVE) },
      fetch: linux.fetch,
      platform: "linux",
      ...CURRENT,
      processStartMs: () => undefined,
    });
    // Past the lock: refused for having no socket of its own, not as not running.
    expect(onLinux.exitCode).toBe(50);
    expect(onLinux.lines.join("\n")).toContain("without its own socket");
    expect(linux.seen).toEqual([]);
  });

  test("on Windows, the operating system's own start time decides whether the lock's pid is Home's", async () => {
    // Nothing injected for the start time: the default probe asks the operating system.
    const recorder = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        if (req.headers.get("authorization") === `Bearer ${key}`) keyed.push(req.url);
        return Response.json({ protocol: PROTOCOL_ID, signIn: { methods: ["device"] } });
      },
    });
    const keyed: string[] = [];
    const child = Bun.spawn([process.execPath, "-e", "await Bun.sleep(60_000)"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      const url = `http://127.0.0.1:${recorder.port}`;
      const lockAt = (startedAt: number): HangarLock => ({
        pid: child.pid,
        startedAt: new Date(startedAt).toISOString(),
        port: recorder.port ?? 0,
        url,
      });
      const day = 86_400_000;
      const probes = {
        platform: "win32" as const,
        isPidAlive: () => true,
        bootTimeMs: () => Date.now() - 3 * day,
      };
      // Each lock is a day or more from the child's start, so the probe's answer decides
      // in any time zone (a process probe reads the zone the test runner's children get).
      // A lock written two days before the process that now holds its pid started.
      const recycled = await runApiCommand(["harnesses.list"], {
        env: { CREWHAUS_HANGAR_ROOT: shortHome(lockAt(Date.now() - 2 * day)) },
        ...probes,
      });
      expect(recycled.exitCode).toBe(52);
      expect(keyed).toEqual([]);
      // The same process holding a lock written after it started is running.
      const current = await runApiCommand(["harnesses.list"], {
        env: { CREWHAUS_HANGAR_ROOT: shortHome(lockAt(Date.now() + day)) },
        ...probes,
      });
      expect(current.exitCode).not.toBe(52);
      expect(keyed).toEqual([`${url}/api/v1`]);
    } finally {
      child.kill();
      recorder.stop(true);
    }
  }, 20_000); // the operating system's process probe can be slow on a loaded runner

  test.skipIf(process.platform === "win32")(
    "a home.sock that is a link to a socket, or a regular file, gets no key; a socket with no lock gets nothing",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "chs-"));
      scratch.push(dir);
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
          const root = shortHome(LIVE);
          const sock = join(root, "home.sock");
          if (plant === "link") symlinkSync(join(dir, "real.sock"), sock);
          else writeFileSync(sock, "");
          // The real fetch: a key sent over the linked socket would reach the listener.
          const out = await runApiCommand(["harnesses.list"], {
            env: { CREWHAUS_HANGAR_ROOT: root },
            ...CURRENT,
          });
          expect(`${plant} ${out.exitCode}`).toBe(`${plant} 50`);
          expect(out.lines.join("\n")).toContain("not one this user owns");
        }
        expect(connections).toBe(0);
        // A real socket, and no lock: nothing is sent.
        const root = shortHome();
        const own = Bun.listen({
          unix: join(root, "home.sock"),
          socket: {
            open: (socket) => {
              connections++;
              socket.end();
            },
            data: () => {},
          },
        });
        try {
          const wire = counting();
          const out = await runApiCommand(["harnesses.list"], {
            env: { CREWHAUS_HANGAR_ROOT: root },
            fetch: wire.fetch,
            ...CURRENT,
          });
          expect(out.exitCode).toBe(52);
          expect(wire.seen).toEqual([]);
          expect(connections).toBe(0);
        } finally {
          own.stop(true);
        }
      } finally {
        listener.stop(true);
      }
    },
  );

  test("a socket another user owns gets no key", () => {
    const root = shortHome(LIVE);
    const wire = counting();
    const uid = 501;
    const socketOf = (owner: number) => () => ({
      isSocket: () => true,
      isSymbolicLink: () => false,
      uid: owner,
    });
    const refused = localTransport(root, wire.fetch, {
      ...CURRENT,
      platform: "linux",
      uid,
      lstat: socketOf(uid + 1),
    });
    expect("reason" in refused ? refused.code : "sent").toBe("unauthenticated");
    // The same socket owned by this user is used.
    const used = localTransport(root, wire.fetch, {
      ...CURRENT,
      platform: "linux",
      uid,
      lstat: socketOf(uid),
    });
    expect("baseUrl" in used ? used.baseUrl : used.reason).toBe("http://localhost");
  });
});

describe("crewhaus api and the folder's dotenv files", () => {
  const FAR = "https://home.example";
  // A token-shaped value built from parts: never a real credential.
  const token = ["chp", "_", "k".repeat(32)].join("");
  const setup = async () => {
    const root = mkdtempSync(join(tmpdir(), "crewhaus-api-dotenv-"));
    scratchDirs.push(root);
    const secrets = memorySecrets();
    await remoteStore(root, secrets).write({ origin: FAR, token });
    const urls: string[] = [];
    const fetchStub = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return homeJson(
        String(input) === `${FAR}/api/v1`
          ? { protocol: PROTOCOL_ID, signIn: { methods: ["device"] }, operations: OPERATIONS }
          : {},
      );
    }) as unknown as typeof fetch;
    const files = (text: string) => (path: string) => (path.endsWith("/.env") ? text : undefined);
    return { root, secrets, urls, fetchStub, files };
  };
  const scratchDirs: string[] = [];
  afterAll(() => {
    for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
  });

  test("a Home named in ./.env is refused with 55 and nothing is sent; --server is sent", async () => {
    const { root, secrets, urls, fetchStub, files } = await setup();
    const home = { CREWHAUS_HANGAR_ROOT: root };
    const deps = { secrets, fetch: fetchStub, cwd: "/work", note: () => undefined };
    for (const value of [FAR, "https://other.example"]) {
      const out = await runApiCommand(["home.status"], {
        ...deps,
        env: { ...home, CREWHAUS_SERVER: value },
        readFile: files(`CREWHAUS_SERVER=${FAR}\n`),
      });
      expect(out.exitCode).toBe(55);
      expect(out.lines.join("\n")).toStartWith("api: CREWHAUS_SERVER is set in ./.env.");
    }
    expect(urls).toEqual([]);
    const env = { ...home, CREWHAUS_SERVER: FAR };
    const notes: string[] = [];
    const exported = await runApiCommand(["home.status"], {
      ...deps,
      env,
      readFile: files(""),
      note: (line) => notes.push(line),
    });
    expect(exported.exitCode).toBe(0);
    expect(notes).toEqual([`using Home at ${FAR} (CREWHAUS_SERVER)`]);
    const explicit = await runApiCommand(["home.status", "--server", FAR], {
      ...deps,
      env,
      readFile: files(`CREWHAUS_SERVER=${FAR}\n`),
    });
    expect(explicit.exitCode).toBe(0);
    expect(urls.every((url) => url.startsWith(FAR))).toBe(true);
    expect(urls.length).toBeGreaterThan(1);
  });

  test("Home's directories named in ./.env are refused with 55 before Home here is asked", async () => {
    const { root, secrets, urls, fetchStub, files } = await setup();
    for (const name of ["CREWHAUS_HANGAR_ROOT", "CREWHAUS_REGISTRY_ROOT"]) {
      const out = await runApiCommand(["home.status"], {
        env: { CREWHAUS_HANGAR_ROOT: root },
        secrets,
        fetch: fetchStub,
        cwd: "/work",
        readFile: files(`${name}=${root}\n`),
      });
      expect(out.exitCode).toBe(55);
      expect(out.lines.join("\n")).toStartWith(`crewhaus api: ${name} is set in ./.env.`);
    }
    expect(urls).toEqual([]);
  });
});

describe("crewhaus api prints what Home answered, and exits by it", () => {
  const FAR = "https://home.example";
  const LAN = "http://192.168.1.20:4200";
  const HRN = "hrn_0123456789abcdef";
  const CMD = "cmd_01m9d71tf97bs89yc8be9e9zsg";
  // A token-shaped value built from parts: never a real credential.
  const token = ["chp", "_", "k".repeat(32)].join("");
  const roots: string[] = [];
  afterAll(() => {
    for (const dir of roots) rmSync(dir, { recursive: true, force: true });
  });
  const STOP = ["controls.stop", "--param", `h=${HRN}`];
  const READ = ["runs.list", "--param", `h=${HRN}`];
  const discovery = () =>
    homeJson({
      protocol: PROTOCOL_ID,
      signIn: { methods: ["device"] },
      operations: OPERATIONS,
    });
  const signedIn = async (origin: string) => {
    const root = mkdtempSync(join(tmpdir(), "crewhaus-api-answer-"));
    roots.push(root);
    const secrets = memorySecrets();
    await remoteStore(root, secrets).write({ origin, token });
    return { env: { CREWHAUS_HANGAR_ROOT: root }, secrets, cwd: root };
  };
  /** A Home at `origin` that says what it can do, and answers the operation with `answer`. */
  const homeAt = async (origin: string, answer: () => Response) => {
    const urls: string[] = [];
    const stub = async (input: string | URL | Request) => {
      urls.push(String(input));
      return String(input) === `${origin}/api/v1` ? discovery() : answer();
    };
    return { urls, deps: { ...(await signedIn(origin)), fetch: stub as unknown as typeof fetch } };
  };
  const messageFor = (argv: readonly string[], origin: string) =>
    argv === STOP
      ? `Home at ${origin} answered without a receipt, so this may not have been done. Check the address, then look with crewhaus commands list --harness ${HRN} --server ${origin}`
      : `Home at ${origin} did not answer as a Home. Check the address.`;

  /** Both formats, each refused as not a Home's answer. */
  const refused = async (origin: string, deps: Parameters<typeof runApiCommand>[1]) => {
    for (const argv of [STOP, READ]) {
      const message = messageFor(argv, origin);
      const text = await runApiCommand([...argv, "--server", origin], deps);
      expect(text).toEqual({ lines: [message], exitCode: 54 });
      const json = await runApiCommand([...argv, "--server", origin, "--json"], deps);
      expect(json).toEqual({
        lines: [JSON.stringify({ error: { code: "unsupported_protocol", message } })],
        exitCode: 54,
      });
    }
  };

  test("a page, an empty body and null answered 200 exit 54", async () => {
    for (const answer of [
      () => new Response("<html>Sign in</html>", { headers: { "content-type": "text/html" } }),
      () => new Response(null, { status: 200 }),
      () => Response.json(null),
      () => Response.json({ error: "login_required" }),
    ]) {
      await refused(FAR, (await homeAt(FAR, answer)).deps);
    }
  });

  test("a sign-out, or a receipt, that something else answered exits 54 and says it may not be done", async () => {
    const undone = `Home at ${FAR} did not answer as a Home. This may not have been done. Check the address.`;
    const signOut = await homeAt(FAR, () => Response.json({ error: "login_required" }));
    const out = await runApiCommand(["auth.signOut", "--server", FAR], signOut.deps);
    expect(out).toEqual({ lines: [undone], exitCode: 54 });
    const body = { receipt: { id: CMD, state: "succeeded" } };
    const stop = await homeAt(FAR, () => Response.json(body));
    const stopped = await runApiCommand([...STOP, "--server", FAR], stop.deps);
    expect(stopped.exitCode).toBe(54);
    expect(stopped.lines[0]).toStartWith(`Home at ${FAR} did not answer as a Home, so this may`);
  });

  test("an address that answers its own JSON to everything exits 54, and is asked for nothing", async () => {
    const urls: string[] = [];
    const gateway = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return Response.json({ error: "login_required" });
    }) as unknown as typeof fetch;
    const deps = { ...(await signedIn(FAR)), fetch: gateway };
    const message = `Home at ${FAR} did not answer as a Home. Check the address.`;
    for (const argv of [STOP, READ]) {
      const text = await runApiCommand([...argv, "--server", FAR], deps);
      expect(text).toEqual({ lines: [message], exitCode: 54 });
      const json = await runApiCommand([...argv, "--server", FAR, "--json"], deps);
      expect(json).toEqual({
        lines: [JSON.stringify({ error: { code: "unsupported_protocol", message } })],
        exitCode: 54,
      });
    }
    expect(urls).toEqual(Array(4).fill(`${FAR}/api/v1`));
  });

  test("a redirect to a sign-in page exits 54, and the page is not printed", async () => {
    let logins = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        const { pathname } = new URL(req.url);
        if (pathname === "/api/v1") return discovery();
        if (pathname !== "/login") {
          return new Response(null, { status: 302, headers: { location: "/login" } });
        }
        logins++;
        return new Response("<html>Sign in</html>", { headers: { "content-type": "text/html" } });
      },
    });
    try {
      const origin = `http://127.0.0.1:${server.port}`;
      await refused(origin, await signedIn(origin));
      expect(logins).toBe(4);
    } finally {
      await server.stop(true);
    }
  });

  test("a sign-in lost on the way exits 50 after one request, and no operation is said to be missing", async () => {
    const home = new URL(t.server.url).origin;
    const seen: { path: string; authorization: string | null }[] = [];
    /** Home behind something that keeps the credential to itself. */
    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        const { pathname } = new URL(req.url);
        const headers = new Headers(req.headers);
        for (const name of ["authorization", "host"]) headers.delete(name);
        seen.push({ path: pathname, authorization: req.headers.get("authorization") });
        return fetch(`${home}${pathname}`, { method: req.method, headers });
      },
    });
    /** Another origin: what is sent on after a redirect there carries no credential. */
    const redirecting = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        const { pathname } = new URL(req.url);
        seen.push({ path: pathname, authorization: req.headers.get("authorization") });
        return Response.redirect(`${home}${pathname}`, 307);
      },
    });
    try {
      for (const server of [proxy, redirecting]) {
        const origin = `http://127.0.0.1:${server.port}`;
        const deps = await signedIn(origin);
        const message = `Home at ${origin} did not get the sign-in: something between may have redirected the request or dropped it. Check the address.`;
        for (const argv of [STOP, READ]) {
          seen.length = 0;
          const text = await runApiCommand([...argv, "--server", origin], deps);
          expect(text).toEqual({ lines: [message], exitCode: 50 });
          expect(seen).toEqual([{ path: "/api/v1", authorization: `Bearer ${token}` }]);
          const said = await runApiCommand([...argv, "--server", origin, "--json"], deps);
          expect(said).toEqual({
            lines: [JSON.stringify({ error: { code: "unauthenticated", message } })],
            exitCode: 50,
          });
        }
      }
    } finally {
      await proxy.stop(true);
      await redirecting.stop(true);
    }
  });

  test("a write whose table read is cut was not sent, and is not said to be done", async () => {
    const home = new URL(t.server.url).origin;
    for (const how of ["nothing", "half"] as const) {
      const proxy = await cutProxy(home, () => how);
      try {
        const deps = await signedIn(proxy.origin);
        const message = `Home at ${proxy.origin} did not answer, or its answer broke off.`;
        const text = await runApiCommand([...STOP, "--server", proxy.origin], deps);
        expect([how, text]).toEqual([how, { lines: [message], exitCode: 52 }]);
        const said = await runApiCommand([...STOP, "--server", proxy.origin, "--json"], deps);
        expect(JSON.parse(said.lines.join("\n"))).toEqual({
          error: { code: "unavailable", message, retryable: true },
        });
        expect(proxy.seen.map((request) => request.path)).toEqual(["/api/v1", "/api/v1"]);
      } finally {
        await proxy.stop();
      }
    }
  });

  test("an answer that does not come: a write may have been done, a read and what was not sent was not", async () => {
    const failing = async (code?: string) => {
      const stub = async (input: string | URL | Request) => {
        if (String(input) === `${LAN}/api/v1`) return discovery();
        throw Object.assign(new Error("see `verbose`"), code !== undefined ? { code } : {});
      };
      return { ...(await signedIn(LAN)), fetch: stub as unknown as typeof fetch };
    };
    const at = ["--server", LAN, "--allow-http"];
    const unsure = await failing("ECONNRESET");
    const stopped = await runApiCommand([...STOP, ...at], unsure);
    expect(stopped.exitCode).toBe(52);
    expect(stopped.lines.slice(0, 2)).toEqual([
      `Home at ${LAN} did not answer, or its answer broke off, so this may have been done.`,
      `  Look with crewhaus commands list --harness ${HRN} --server ${LAN} --allow-http`,
    ]);
    expect(await runApiCommand([...READ, ...at], unsure)).toEqual({
      lines: [`Home at ${LAN} did not answer, or its answer broke off.`],
      exitCode: 52,
    });
    const gone = await failing("ConnectionRefused");
    for (const argv of [STOP, READ]) {
      const message = `Home at ${LAN} could not be reached.`;
      expect(await runApiCommand([...argv, ...at], gone)).toEqual({
        lines: [message],
        exitCode: 52,
      });
      const said = await runApiCommand([...argv, ...at, "--json"], gone);
      expect(JSON.parse(said.lines.join("\n"))).toEqual({
        error: { code: "unavailable", message, retryable: true },
      });
    }
  });

  test("a key goes with every operation that takes one, and with no other", async () => {
    const sent: (string | null)[] = [];
    const deps = {
      ...(await signedIn(FAR)),
      mintKey: () => "fresh",
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input) === `${FAR}/api/v1`) {
          expect(new Headers(init?.headers).has("idempotency-key")).toBe(false);
          return discovery();
        }
        sent.push(new Headers(init?.headers).get("idempotency-key"));
        return homeJson({ receipt: { id: CMD, state: "succeeded" } });
      }) as unknown as typeof fetch,
    };
    const at = ["--param", `h=${HRN}`, "--server", FAR];
    const key = (value: string) => ["--idempotency-key", value];
    const modeOf = (id: string) => OPERATIONS.find((op) => op.id === id)?.idempotency;
    for (const [id, mode] of [
      ["controls.pause", "accepted"],
      ["github.leases.refresh", "required"],
      ["work.create", "required-for-services"],
    ] as const) {
      expect([id, modeOf(id)]).toEqual([id, mode]);
      sent.length = 0;
      expect((await runApiCommand([id, ...at], deps)).exitCode).toBe(0);
      expect((await runApiCommand([id, ...at, ...key("retry:1")], deps)).exitCode).toBe(0);
      expect([id, sent]).toEqual([id, ["cli:fresh", "retry:1"]]);
      // One that is no key is refused, and nothing is sent.
      for (const wrong of ["a b", "", "k".repeat(129)]) {
        expect(await runApiCommand([id, ...at, ...key(wrong)], deps)).toEqual({
          lines: [
            "api: --idempotency-key takes 1 to 128 letters, digits, dots, colons, dashes or underscores",
          ],
          exitCode: 55,
        });
      }
      expect(sent).toHaveLength(2);
    }
    for (const id of ["runs.list", "auth.signOut"]) {
      expect([id, modeOf(id)]).toEqual([id, "none"]);
      sent.length = 0;
      await runApiCommand([id, ...at], deps);
      expect([id, sent]).toEqual([id, [null]]);
      expect(await runApiCommand([id, ...at, ...key("retry:1")], deps)).toEqual({
        lines: [`api: ${id} takes no --idempotency-key`],
        exitCode: 55,
      });
      expect(sent).toHaveLength(1);
    }
  });

  test("a change that may have been done names the line that repeats it, as it was typed", async () => {
    const sentWith = async (origin: string) => ({
      ...(await signedIn(origin)),
      mintKey: () => "fresh",
      note: () => undefined,
      fetch: (async (input: string | URL | Request) => {
        if (String(input) === `${origin}/api/v1`) return discovery();
        throw Object.assign(new Error("gone"), { code: "ECONNRESET" });
      }) as unknown as typeof fetch,
    });
    const again = "  To send it again without doing it twice: crewhaus api";
    const typed = `controls.stop --param h=${HRN}`;
    const spaced = ["--query", "note=two words"];
    const far = await sentWith(FAR);
    const inShell = { ...far, env: { ...far.env, CREWHAUS_SERVER: FAR } };
    for (const [argv, deps, line] of [
      [
        [...STOP, "--server", FAR],
        far,
        `${again} ${typed} --server ${FAR} --idempotency-key cli:fresh`,
      ],
      [STOP, inShell, `${again} ${typed} --server ${FAR} --idempotency-key cli:fresh`],
      [
        ["call", ...STOP, "--idempotency-key", "retry:1", "--server", FAR, ...spaced],
        far,
        `${again} call ${typed} --idempotency-key retry:1 --server ${FAR} --query ${shellWord("note=two words")}`,
      ],
      [
        [...STOP, "--server", LAN, "--allow-http"],
        await sentWith(LAN),
        `${again} ${typed} --server ${LAN} --allow-http --idempotency-key cli:fresh`,
      ],
    ] as const) {
      const out = await runApiCommand(argv, deps);
      expect([out.exitCode, out.lines.length, out.lines.at(-1)]).toEqual([52, 3, line]);
      const json = await runApiCommand([...argv, "--json"], deps);
      const said = JSON.parse(json.lines.join("\n"));
      expect(said.error).toMatchObject({ code: "unavailable", retryable: false });
      expect(said.error.message).toStartWith(out.lines.slice(0, 2).join("\n"));
      expect(said.idempotencyKey).toBe(argv.includes("retry:1" as never) ? "retry:1" : "cli:fresh");
    }
    // A value a printed line cannot hold as it is: what to add to the same command, which
    // has the address when it was typed.
    const same = "  To send it again without doing it twice: run the same command with";
    const KEY = "--idempotency-key cli:fresh";
    const twoLines = ["--query", "note=one\ntwo"];
    for (const [argv, deps, line] of [
      [[...STOP, ...twoLines, "--server", FAR], far, `${same} ${KEY}`],
      [[...STOP, ...twoLines], inShell, `${same} --server ${FAR} ${KEY}`],
      [
        [...STOP, ...twoLines, "--server", FAR, "--idempotency-key", "retry:1"],
        far,
        `${same} --idempotency-key retry:1`,
      ],
    ] as const) {
      expect((await runApiCommand(argv, deps)).lines.slice(2)).toEqual([line]);
      const json = await runApiCommand([...argv, "--json"], deps);
      expect(JSON.parse(json.lines.join("\n")).error.message).toEndWith(`\n${line}`);
    }
    // On this computer no line names an address.
    const here = await runApiCommand(["controls.pause", "--param", `h=${harness}`], {
      env,
      mintKey: () => "fresh",
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        if (init?.method !== "POST") return fetch(input, init);
        throw Object.assign(new Error("gone"), { code: "ECONNRESET" });
      }) as unknown as typeof fetch,
    });
    expect(here).toEqual({
      lines: [
        "Home on this computer did not answer, or its answer broke off, so this may have been done.",
        `  Look with crewhaus commands list --harness ${harness}`,
        `${again} controls.pause --param h=${harness} --idempotency-key cli:fresh`,
      ],
      exitCode: 52,
    });
    // No key was sent with a sign-out, so nothing says how to repeat it.
    const out = await runApiCommand(["auth.signOut", "--server", FAR], far);
    expect(out.lines).toEqual([
      `Home at ${FAR} did not answer, or its answer broke off, so this may have been done.`,
    ]);
  });

  test("a PUT or a DELETE a Home received before it went away may have been done", async () => {
    const table = JSON.stringify(await discovery().json());
    for (const [id, method, params] of [
      ["connections.remove", "DELETE", ["--param", "con=con_1"]],
      ["notifications.settings.put", "PUT", []],
      ["connections.bind", "POST", ["--param", "con=con_1", "--param", `h=${HRN}`]],
    ] as const) {
      const row = OPERATIONS.find((op) => op.id === id);
      expect([id, row?.method]).toEqual([id, method]);
      const received: string[] = [];
      const open = new Set<Socket>();
      // It keeps the table's connection open, takes the change, and is gone.
      const server = createServer((socket) => {
        open.add(socket);
        socket.on("error", () => undefined);
        socket.on("data", (data) => {
          const [asked = ""] = data.toString("latin1").split(" ", 1);
          if (asked === "GET") {
            socket.write(
              `HTTP/1.1 200 OK\r\n${PROTOCOL_HEADER}: ${PROTOCOL_ID}\r\nconnection: keep-alive\r\ncontent-length: ${Buffer.byteLength(table)}\r\n\r\n${table}`,
            );
            return;
          }
          received.push(asked);
          server.close();
          for (const one of open) one.destroy();
        });
      });
      await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
      try {
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const deps = { ...(await signedIn(origin)), mintKey: () => "fresh" };
        const argv = [id, ...params, "--server", origin];
        const out = await runApiCommand([...argv, "--json"], deps);
        expect([id, received]).toEqual([id, [method]]);
        const said = JSON.parse(out.lines.join("\n"));
        const undone = `Home at ${origin} did not answer, or its answer broke off, so this may have been done.`;
        expect([id, out.exitCode, said.error.message.split("\n")[0]]).toEqual([id, 52, undone]);
        expect([id, said.error.retryable]).toEqual([id, false]);
        expect([id, said.idempotencyKey]).toEqual([
          id,
          row?.idempotency === "none" ? undefined : "cli:fresh",
        ]);
      } finally {
        for (const one of open) one.destroy();
        server.close();
      }
    }
  });

  test("the exit is the receipt's in both formats, and the answer is printed whole", async () => {
    const cases = [
      [{ state: "accepted" }, 0],
      [{ state: "running" }, 0],
      [{ state: "succeeded" }, 0],
      [{ state: "rejected", outcome: { code: "disabled", message: "It is off." } }, 38],
      [{ state: "rejected", outcome: { code: "invalid", message: "No." } }, 55],
      [{ state: "failed", outcome: { code: "unavailable", message: "Gone." } }, 52],
      [{ state: "failed", outcome: { code: "no-such-code", message: "?" } }, 1],
    ] as const;
    for (const [receipt, exit] of cases) {
      const body = { problem: "why", receipt: { id: CMD, ...receipt } };
      const { deps } = await homeAt(FAR, () => homeJson(body));
      for (const format of [[], ["--json"]]) {
        const out = await runApiCommand([...STOP, "--server", FAR, ...format], deps);
        expect([receipt, format, out.exitCode]).toEqual([receipt, format, exit]);
        expect(JSON.parse(out.lines.join("\n"))).toEqual(body);
      }
    }
    for (const body of [{}, { receipt: { id: CMD } }]) {
      const { deps } = await homeAt(FAR, () => homeJson(body));
      expect((await runApiCommand([...STOP, "--server", FAR], deps)).exitCode).toBe(54);
    }
  });

  test("a read that shows a rejected command's receipt exits 0", async () => {
    const receipt = { id: CMD, state: "rejected", outcome: { code: "disabled", message: "Off." } };
    const { deps } = await homeAt(FAR, () => homeJson({ ...receipt, receipt }));
    const argv = ["commands.get", "--param", `cmd=${CMD}`, "--server", FAR];
    expect((await runApiCommand(argv, deps)).exitCode).toBe(0);
  });

  test("a stream's events are printed", async () => {
    const events = 'event: run.started\ndata: {"n":1}\n\n';
    const stream = async (body: string | null) => {
      const headers = {
        "content-type": "text/event-stream; charset=utf-8",
        [PROTOCOL_HEADER]: PROTOCOL_ID,
      };
      const { deps } = await homeAt(FAR, () => new Response(body, { headers }));
      return runApiCommand(["events.fleet", "--server", FAR], deps);
    };
    const out = await stream(events);
    expect(out.exitCode).toBe(0);
    expect(JSON.parse(out.lines.join("\n"))).toBe(events);
    // One with nothing in it is not a stream Home opened.
    for (const body of [null, "", "null"]) expect((await stream(body)).exitCode).toBe(54);
  });

  test("plain http to an address on the network is refused with nothing sent, and sent with --allow-http", async () => {
    const { urls, deps } = await homeAt(LAN, () => homeJson({ ok: true }));
    const out = await runApiCommand(["home.status", "--server", LAN], deps);
    expect(out.exitCode).toBe(55);
    expect(out.lines.join("\n")).toStartWith(`api: ${LAN} is not encrypted`);
    expect(urls).toEqual([]);
    const sent = await runApiCommand(["home.status", "--server", LAN, "--allow-http"], deps);
    expect(sent.exitCode).toBe(0);
    expect(urls).toEqual([`${LAN}/api/v1`, `${LAN}/api/v1/home/status`]);
  });
});

describe("crewhaus api --server", () => {
  test("uses the kept personal token; a refusal for a role exits 51; none kept exits 50", async () => {
    const secrets = memorySecrets();
    const origin = new URL(t.server.url).origin;
    const none = await runApiCommand(["harnesses.list", "--server", origin], { env, secrets });
    expect(none.exitCode).toBe(50);
    // A viewer of the whole Home, signed in from another computer.
    const read = openAccess(t.hangarRoot).load();
    const owner = read.state === "present" ? (read.snapshot.owner as string) : "";
    const granted = await openAccess(t.hangarRoot).grant(
      { principal: owner },
      { member: "Vee", create: true, role: "viewer", scope: "home" },
    );
    if (!granted.ok) throw new Error(granted.reason);
    const devices = openDeviceRequests(t.hangarRoot);
    const start = await devices.start({ requestedFrom: { via: "home" } });
    if (!start.ok) throw new Error(start.reason);
    await devices.decide({
      caller: granted.result.principal,
      code: start.userCode,
      choice: "allow",
    });
    const polled = await devices.poll(start.pollRef);
    if (!polled.ok || polled.state !== "allowed") throw new Error("no token");
    await remoteStore(t.hangarRoot, secrets).write({
      origin,
      token: polled.secret,
      credentialRef: polled.token.id,
    });
    const listed = await runApiCommand(["harnesses.list", "--server", origin], { env, secrets });
    expect(listed.exitCode).toBe(0);
    const refused = await runApiCommand(
      ["controls.pause", "--param", `h=${harness}`, "--server", origin],
      { env, secrets },
    );
    expect(refused.exitCode).toBe(51);
  });
});
