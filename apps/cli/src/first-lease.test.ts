/**
 * `crewhaus daemon start` gives a harness its GitHub access before its process is there, and
 * goes on whatever comes of it. Nothing is spawned: the process table is a record, and GitHub
 * is a loopback server.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foldStates } from "@crewhaus/control-records";
import { workspaceCommandsLedger } from "@crewhaus/control-service";
import { deleteLease, refreshLeases } from "@crewhaus/github-app";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import type { ProcessOps, SpawnedProcess } from "@crewhaus/harness-supervisor";
import { AGENT_TOOL_ENV } from "@crewhaus/harness-supervisor/job-kinds";
import type { KeychainPort } from "@crewhaus/secrets-manager";
import { readLease, shellWord } from "@crewhaus/tool-codehost/credentials";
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
      const bound = s.harness("bound");
      const home = await s.bind(bound);
      const asked = fake.requests().length;
      // Another harness, with no binding on record.
      const plain = s.harness("plain");
      expect((await s.start(plain, home, { keychain })).exitCode).toBe(0);
      // One that is retired, one off the list, and one an agent's tool starts.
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
