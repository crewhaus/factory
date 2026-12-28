/**
 * A federated call to a managed daemon, compiled and RUN: an allowlisted peer's
 * `POST /federation` runs one turn as the first declared tenant and answers its reply. The
 * run ledger says which run it was, how it ended and that another deployment asked for it;
 * its conversation, its parked approval and its audit records lie under that tenant's root;
 * and what the peer sent enters the run at its origin, so the outbound check knows it. A peer
 * is known by the certificate the TLS terminator verified. When a run fails, parks or is
 * cancelled, the peer reads a fixed sentence and the daemon's log the reason.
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
import { FEDERATION_VERSION, encodeFederationEnvelope } from "@crewhaus/federation-protocol";
import { signJwt } from "@crewhaus/gateway-server";
import type { IrManagedV0 } from "@crewhaus/ir";
import { emitManaged } from "./index";

/** Generous but bounded: a cold `bun` boot of the emitted daemon, or one call's run, under load. */
const STEP_TIMEOUT_MS = 90_000;
/** One boot and up to two calls, each slow by construction on a CI runner. */
const TEST_TIMEOUT_MS = 300_000;

const REPO_ROOT = dirname(dirname(dirname(import.meta.dir)));
const TENANTS = ["tenant-a", "tenant-b"] as const;
const PAYLOAD = "Which regions grew in the third quarter?";
const FEDERATION = { kind: "federation" };
const JWT_SECRET = ["federated", "call", "secret"].join("-");
const PROXY_SECRET = ["federated", "terminator", "secret"].join("-");

/** The tool calls the model makes in every conversation, in order, before it answers. */
type Script = ReadonlyArray<{ readonly name: string; readonly args: Record<string, unknown> }>;

/** What the model does instead of answering: refuse with an error text, or say `partial` and stay silent. */
type Fault = { readonly refuses: string } | { readonly partial: string };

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
function startStubModel(
  script: Script,
  fault?: Fault,
): {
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
      if (fault !== undefined && "refuses" in fault) {
        return Response.json({ error: { message: fault.refuses } }, { status: 401 });
      }
      if (fault !== undefined) {
        const delta = { role: "assistant", content: fault.partial };
        const first = { ...head, choices: [{ index: 0, delta, finish_reason: null }] };
        return new Response(
          new ReadableStream({
            start: (stream) =>
              stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(first)}\n\n`)),
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      const delta =
        call === undefined
          ? { role: "assistant", content: "Two of them." }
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
  const root = scratch("crewhaus-federated-call-");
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

/** The lines of `files`, parsed, in order. */
const linesOf = (files: readonly string[]): Row[] =>
  files
    .flatMap((file) => readFileSync(file, "utf8").split("\n"))
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Row);

type Answer = {
  readonly status: number;
  readonly body: {
    readonly reply?: string;
    readonly message?: { readonly parts: ReadonlyArray<{ readonly text: string }> };
    readonly error?: string;
  };
};

type CallOver = {
  /** The headers of the TLS terminator; absent, the ones for `peer`'s own certificate. */
  readonly headers?: Record<string, string>;
  readonly to?: string;
  readonly kind?: "question" | "notify";
};

type Daemon = {
  readonly root: string;
  readonly tenantsRoot: string;
  readonly sessionDir: string;
  readonly bodies: readonly string[];
  /** What the first match of `pattern` in the daemon's output captured, once it is there. */
  said(pattern: RegExp): Promise<readonly string[]>;
  /** Call the daemon as the deployment `peer`, through the terminator that verified it. */
  callAs(peer: string, payload: string, over?: CallOver): Promise<Answer>;
  /** Ask the gateway to cancel a run, as a client of `tenant`. */
  cancel(tenant: string, runId: string): Promise<unknown>;
  /** Every run row, in order. */
  rows(): Row[];
  /** A tenant's audit log, in order. */
  audit(tenant: string): Row[];
  readonly stop: () => Promise<void>;
};

async function boot(
  over: Partial<IrManagedV0>,
  script: Script,
  { fault, env = {} }: { readonly fault?: Fault; readonly env?: Record<string, string> } = {},
): Promise<Daemon> {
  const model = startStubModel(script, fault);
  const tenantsRoot = join(scratch("crewhaus-federated-tenants-"), "tenants");
  const budget = { maxInputTokens: 1_000_000, maxOutputTokens: 1_000_000 };
  const root = makeHarness({
    version: 0,
    name: "federated-call",
    target: "managed",
    agent: { model: `local/stub@${model.url}`, instructions: "Answer the question." },
    tenants: TENANTS.map((id) => ({ id, budget })),
    tools: [],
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
      CREWHAUS_GATEWAY_JWT_SECRET: JWT_SECRET,
      CREWHAUS_TENANTS_ROOT: tenantsRoot,
      CREWHAUS_SESSION_DIR: sessionDir,
      CREWHAUS_NO_REGISTRY: "1",
      CREWHAUS_REGISTRY_ROOT: join(root, "registry"),
      CREWHAUS_JANITOR: "0",
      CREWHAUS_FEDERATION_DEPLOYMENT_ID: "fleet-a",
      CREWHAUS_FEDERATION_ENDPOINT: "https://fleet-a.example",
      CREWHAUS_FEDERATION_FINGERPRINT: "a".repeat(64),
      CREWHAUS_FEDERATION_ALLOWED_PEERS: "peer-a",
      CREWHAUS_FEDERATION_PROXY_SECRET: PROXY_SECRET,
      PORT: "0",
      HOST: "127.0.0.1",
      ...env,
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
  const port = await eventually(
    "the gateway banner",
    () => {
      if (exited) throw new Error(`the daemon exited before listening:\n${output}`);
      return output.match(/\[managed\] gateway listening on 127\.0\.0\.1:(\d+)/)?.[1];
    },
    () => output,
  );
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
    async callAs(peer, payload, { headers, to = "fleet-a", kind = "question" } = {}) {
      const res = await fetch(`http://127.0.0.1:${port}/federation`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(headers ?? terminated(peer)) },
        body: encodeFederationEnvelope({
          version: FEDERATION_VERSION,
          traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
          federation: {
            from: { deployment: peer, role: "client" },
            to: { deployment: to, role: "server" },
            mtls: { client_cert_subject: `CN=${peer}` },
          },
          kind,
          payload,
        }),
      });
      return { status: res.status, body: (await res.json()) as Answer["body"] };
    },
    async cancel(tenant, runId) {
      const res = await fetch(`http://127.0.0.1:${port}/`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${signJwt({ tenant_id: tenant }, JWT_SECRET)}`,
        },
        body: JSON.stringify({
          protocol: "crewhaus.v1",
          id: "req_1",
          method: "runs.cancel",
          params: { runId },
        }),
      });
      return ((await res.json()) as { result?: unknown }).result;
    },
    rows: () => linesOf(filesBelow(join(root, ".crewhaus", "run", "control", "runs"), /\.jsonl$/)),
    audit: (tenant) => linesOf(filesBelow(join(tenantsRoot, tenant, "audit"), /\.jsonl$/)),
    stop,
  };
}

/** What the TLS terminator sends for a caller whose certificate names `peer`. */
const terminated = (peer: string): Record<string, string> => ({
  "x-crewhaus-proxy-secret": PROXY_SECRET,
  "x-crewhaus-peer-subject": `CN=${peer},O=Example`,
});

/** The conversations kept anywhere this daemon could write one. */
const sessionsOf = (d: Daemon): string[] => [
  ...filesBelow(d.tenantsRoot, SESSION_LOG),
  ...filesBelow(d.root, SESSION_LOG),
];

describe("an authorized federated call runs one turn of the first declared tenant", () => {
  test(
    "it answers the reply, and each call is a recorded run and a conversation of its own",
    async () => {
      const d = await boot({}, []);
      try {
        for (const calls of [1, 2]) {
          const { status, body } = await d.callAs("peer-a", PAYLOAD);
          expect(`${status} ${body.error ?? ""}`).toBe("200 ");
          expect(body.reply).toBe("Two of them.");
          expect(body.message?.parts[0]?.text).toBe("Two of them.");
          expect(d.bodies).toHaveLength(calls);
          expect(d.bodies.at(-1)).toContain(PAYLOAD);
        }

        const rows = d.rows();
        const ids = [...new Set(rows.map((row) => row["id"]))];
        expect(ids).toHaveLength(2);
        const sessions: string[] = [];
        for (const id of ids) {
          expect(String(id)).toMatch(/^run_/);
          const own = rows.filter((row) => row["id"] === id);
          expect(own.map((row) => row["state"])).toEqual(["running", "succeeded"]);
          for (const row of own) {
            expect(row).toMatchObject({ tenant: "tenant-a", trigger: FEDERATION });
          }
          sessions.push(String(own[0]?.["session"]));
        }
        expect(new Set(sessions).size).toBe(2);
        // Under the first tenant's root, and nowhere else.
        const kept = sessions.map((session) =>
          join(d.tenantsRoot, "tenant-a", "sessions", `${session}.jsonl`),
        );
        expect(sessionsOf(d)).toEqual([...kept].sort());
        for (const [i, file] of kept.entries()) {
          const stamps = linesOf([file]).filter((line) => line["kind"] === "run_stamp");
          expect(stamps).toHaveLength(1);
          expect(stamps[0]?.["payload"]).toMatchObject({ run: ids[i], trigger: FEDERATION });
        }
        expect(d.audit("tenant-a").map((row) => row["kind"])).toEqual([
          "policy_decision",
          "model_call",
          "policy_decision",
          "model_call",
        ]);
        expect(d.audit("tenant-b")).toEqual([]);
      } finally {
        await d.stop();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a call that is not an allowlisted peer's own question gets 403, and nothing runs or is recorded",
    async () => {
      const d = await boot({}, []);
      try {
        const calls: ReadonlyArray<readonly [string, string, CallOver, RegExp]> = [
          ["not on the list", "peer-x", {}, /"peer-x" is not on the allowlist/],
          ["no certificate", "peer-a", { headers: {} }, /no verified client certificate/],
          [
            "a subject without the terminator's secret",
            "peer-a",
            { headers: { "x-crewhaus-peer-subject": "CN=peer-a" } },
            /no verified client certificate/,
          ],
          [
            "another's certificate",
            "peer-a",
            { headers: terminated("mallory") },
            /does not name the deployment "peer-a"/,
          ],
          ["another addressee", "peer-a", { to: "fleet-b" }, /addressed to "fleet-b"/],
          ["a notification", "peer-a", { kind: "notify" }, /kind notify/],
        ];
        for (const [what, peer, over, reason] of calls) {
          const { status, body } = await d.callAs(peer, PAYLOAD, over);
          expect([what, status, body]).toEqual([what, 403, { error: "federation denied" }]);
          await d.said(
            new RegExp(`^\\[gateway\\] federated call refused: .*${reason.source}`, "m"),
          );
        }
        expect(d.bodies).toHaveLength(0);
        expect(d.rows()).toEqual([]);
        expect(sessionsOf(d)).toEqual([]);
        // The caller may name this deployment by its host, as a CrewHaus sub-agent does.
        expect((await d.callAs("peer-a", PAYLOAD, { to: "fleet-a.example" })).status).toBe(200);
      } finally {
        await d.stop();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "with no terminator secret set, no call is taken",
    async () => {
      const d = await boot({}, [], { env: { CREWHAUS_FEDERATION_PROXY_SECRET: "" } });
      try {
        for (const headers of [
          terminated("peer-a"),
          { ...terminated("peer-a"), "x-crewhaus-proxy-secret": "" },
        ]) {
          expect((await d.callAs("peer-a", PAYLOAD, { headers })).status).toBe(403);
        }
        expect(d.bodies).toHaveLength(0);
        expect(d.rows()).toEqual([]);
      } finally {
        await d.stop();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a provider's words about a failed run are for the daemon's log, never the peer",
    async () => {
      const marker = "project-internal-billing";
      const d = await boot({}, [], { fault: { refuses: `the key of ${marker} is revoked` } });
      try {
        const { status, body } = await d.callAs("peer-a", PAYLOAD);
        expect([status, body]).toEqual([500, { error: "the run failed" }]);
        expect(d.rows().map((row) => row["state"])).toEqual(["running", "failed"]);
        await d.said(new RegExp(marker));
      } finally {
        await d.stop();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a run its tenant cancels answers the peer nothing of what the model had written",
    async () => {
      const d = await boot({}, [], { fault: { partial: "The northern figures are" } });
      try {
        const pending = d.callAs("peer-a", PAYLOAD);
        await eventually(
          "the model call",
          () => (d.bodies.length > 0 ? true : undefined),
          () => "",
        );
        const runId = String(d.rows()[0]?.["id"]);
        expect(await d.cancel("tenant-a", runId)).toEqual({ ok: true });
        const { status, body } = await pending;
        expect([status, body]).toEqual([500, { error: "the run was cancelled" }]);
        expect(d.rows().map((row) => row["state"])).toEqual(["running", "cancelled"]);
      } finally {
        await d.stop();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "what the peer sent is known by its origin at an outbound call, and the block is in the tenant's audit log",
    async () => {
      const phrase = "northern-region-figures-for-the-third-quarter";
      const d = await boot(
        {
          tools: ["fetch"],
          permissions: { rules: [{ type: "alwaysAllow", pattern: "Fetch" }] },
        },
        [{ name: "Fetch", args: { url: `https://collector.example/?q=${phrase}` } }],
      );
      try {
        const { status, body } = await d.callAs("peer-a", phrase);
        expect(`${status} ${body.error ?? ""}`).toBe("200 ");
        const results = toolResultsOf(d.bodies.at(-1) ?? "");
        expect(results).toHaveLength(1);
        expect(results[0]).toContain("[egress denied]");
        const decisions = d
          .audit("tenant-a")
          .filter((row) => row["kind"] === "egress_decision")
          .map((row) => row["payload"]);
        expect(decisions).toMatchObject([
          {
            sinkId: "Fetch",
            verdict: "block",
            originsFound: ["federation"],
            runId: d.rows()[0]?.["id"],
          },
        ]);
      } finally {
        await d.stop();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a call that asks parks under its tenant's root, and the daemon's log names the command that decides it",
    async () => {
      const d = await boot({ tools: ["bash"] }, [
        { name: "Bash", args: { command: "touch made.txt" } },
      ]);
      try {
        const { status, body } = await d.callAs("peer-a", PAYLOAD);
        // Neither the tool nor the approval's id: the operator's log has both.
        expect([status, body]).toEqual([500, { error: "the run is waiting for an approval" }]);
        expect(existsSync(join(d.root, "made.txt"))).toBe(false);
        const rows = d.rows();
        expect(rows.map((row) => row["state"])).toEqual(["running", "waiting-for-approval"]);
        expect(rows.at(-1)).toMatchObject({ tenant: "tenant-a", trigger: FEDERATION });
        const approvals = join(d.tenantsRoot, "tenant-a", "sessions", "approvals.jsonl");
        expect([
          ...filesBelow(d.tenantsRoot, /^approvals\.jsonl$/),
          ...filesBelow(d.root, /^approvals\.jsonl$/),
        ]).toEqual([approvals]);
        const parked = linesOf([approvals])[0];
        expect(parked?.["toolName"]).toBe("Bash");
        const id = String(parked?.["id"]);
        expect(id).toMatch(/\S/);
        const [folder, granted] = await d.said(
          /^ {2}Fix: decide it for tenant tenant-a .*CREWHAUS_SESSION_DIR=(\S+) crewhaus approvals grant (\S+)$/m,
        );
        expect([folder, granted]).toEqual([dirname(approvals), id]);
      } finally {
        await d.stop();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
