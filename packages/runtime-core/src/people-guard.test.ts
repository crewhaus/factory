/**
 * What a conversation that used profile notes is held to: its tools, its audit records and
 * the provability gate's own request while it runs, and its fence and all of these again
 * when it is resumed, whatever became of the grant and with or without a people seam. A
 * conversation that used none runs as one in a harness that never had a profile.
 *
 * Where the fence decides, the model string is a real one and `fetch` is counted, so the
 * request that is refused is the one that would be sent.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ProviderAdapter, ProviderRequest } from "@crewhaus/adapter-anthropic";
import { mintId } from "@crewhaus/control-contract";
import {
  PEOPLE_MARKER,
  appendTouchedRow,
  controlPaths,
  readTouchedSessions,
} from "@crewhaus/control-records";
import { type FailureReport, toFailureReport } from "@crewhaus/errors";
import type { Logger } from "@crewhaus/logging";
import { clearAdapterCache, resolveModel } from "@crewhaus/model-router";
import { emptyRuleSet } from "@crewhaus/permission-engine";
import { unverifiedBundle } from "@crewhaus/provability";
import {
  type LocalityFence,
  createRunContext,
  mintRunId,
  runWithScope,
  tagContent,
} from "@crewhaus/run-context";
import { withoutProxyVariables } from "@crewhaus/run-context/testing";
import { type PendingApprovalStore, createPendingApprovalStore } from "@crewhaus/session-store";
import { buildTool } from "@crewhaus/tool-builder";
import type { TraceEvent } from "@crewhaus/trace-event-bus";
import { z } from "zod";
import {
  PEOPLE_TOOL_REFUSED,
  type PeopleProjection,
  type PeopleSeam,
  type RunChatLoopOptions,
  fenceOnlyPeopleSeam,
  runChatLoop,
} from "./index";
import { _resetPeopleGuardForTest, peopleGuardOf } from "./people-guard";

const REFUSED =
  "This conversation uses private profile notes that may not leave through this tool, so it can't be used now.";
const HERE: LocalityFence = { mode: "this-computer" };
const LISTED: LocalityFence = { mode: "listed", providers: ["anthropic"], hosts: [] };
const NOTE = "Prefers replies before nine in the morning.";
const PERSON = mintId("psn");
const GRANT = mintId("pgr");
const OTHER_GRANT = mintId("pgr");
const REMOTE = "claude-haiku-4-5-20251001";

const TMP = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-people-guard-")));
const realFetch = globalThis.fetch;
const ANTHROPIC = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"] as const;
const own = ANTHROPIC.map((name) => [name, process.env[name]] as const);
let putBackProxies = (): void => {};
beforeAll(async () => {
  putBackProxies = withoutProxyVariables();
  for (const name of ANTHROPIC) Reflect.deleteProperty(process.env, name);
  process.env["ANTHROPIC_API_KEY"] = ["sk", "ant", "for", "tests"].join("-");
  // The router keeps one client per provider in a process, with the `fetch` and the key it was
  // made with. One is left here on purpose, as another test file may leave one, so that a test
  // below that sent through it would fail in whatever order the files run.
  clearAdapterCache();
  globalThis.fetch = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
  try {
    await resolveModel(REMOTE);
  } finally {
    globalThis.fetch = realFetch;
  }
});
afterAll(() => {
  clearAdapterCache();
  putBackProxies();
  for (const [name, value] of own) {
    if (value === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = value;
  }
  rmSync(TMP, { recursive: true, force: true });
});

/** Every request the loop sent while `globalThis.fetch` is the counting one. */
let sent: string[] = [];
beforeEach(() => {
  sent = [];
  _resetPeopleGuardForTest();
  // Each test's client is made in that test, with the `fetch` below.
  clearAdapterCache();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    sent.push(input instanceof Request ? await input.clone().text() : String(init?.body ?? ""));
    const event = (type: string, data: object) =>
      `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    return new Response(
      [
        event("message_start", {
          message: {
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: REMOTE,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        }),
        event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
        event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok" } }),
        event("content_block_stop", { index: 0 }),
        event("message_delta", {
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 1 },
        }),
        event("message_stop", {}),
      ].join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Harness = { readonly dir: string; readonly sessions: string; readonly touched: string };
function harness(): Harness {
  const dir = mkdtempSync(join(TMP, "harness-"));
  return places(dir);
}
const places = (dir: string): Harness => ({
  dir,
  sessions: join(dir, ".crewhaus", "sessions"),
  touched: join(dir, ".crewhaus", "run", "control", "people", "touched.jsonl"),
});

const projection = (grant = GRANT, processing = HERE, text = NOTE): PeopleProjection => ({
  projectionId: `prj-${grant}`,
  person: PERSON,
  grant,
  rev: 1,
  slot: "asker",
  kind: "asker",
  purpose: "communication",
  domains: ["communication"],
  processing,
  items: [{ ref: "pcl_01JX00000000000000000000A1", text, group: "Communication" }],
});

/** A live seam over one grant, writing the real row. */
function seamOver(
  h: Harness,
  over: Partial<PeopleSeam> = {},
  grant = GRANT,
  processing = HERE,
): PeopleSeam {
  return {
    project: async () => [projection(grant, processing)],
    fence: processing,
    markTouched: ({ session, run, projection: p }) =>
      appendTouchedRow(
        h.dir,
        {
          at: new Date().toISOString(),
          session,
          ...(run !== undefined ? { run } : {}),
          grant: p.grant,
          rev: p.rev,
          slot: p.slot,
          purpose: p.purpose,
          domains: p.domains,
          claims: p.items.length,
        },
        { sessionRoot: join(h.dir, ".crewhaus", "sessions") },
      ),
    ...over,
  };
}

type Call = { readonly name: string; readonly input: Record<string, unknown> };
/** An adapter that makes `turns[n]`'s tool calls on its nth call, then answers in words. */
function scripted(turns: readonly (readonly Call[])[]): ProviderAdapter & { requests: string[] } {
  const requests: string[] = [];
  return {
    requests,
    providerId: "anthropic",
    features: {
      caching: "explicit",
      tool_use: true,
      vision: true,
      thinking: true,
      web_search: true,
    },
    estimateTokens: () => 0,
    stream: (req: ProviderRequest) => {
      const n = requests.length;
      requests.push(JSON.stringify({ ...req, signal: undefined }));
      const calls = turns[n] ?? [];
      return (async function* () {
        yield { kind: "message_start" } as const;
        for (const [index, call] of calls.entries()) {
          yield {
            kind: "content_block_start",
            index,
            block: { type: "tool_use", id: `tu_${n}_${index}`, name: call.name, input: {} },
          } as const;
          yield {
            kind: "content_block_delta",
            index,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) },
          } as const;
          yield { kind: "content_block_stop", index } as const;
        }
        if (calls.length === 0) {
          yield {
            kind: "content_block_start",
            index: 0,
            block: { type: "text", text: "" },
          } as const;
          yield {
            kind: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "done" },
          } as const;
          yield { kind: "content_block_stop", index: 0 } as const;
        }
        yield {
          kind: "message_delta",
          stopReason: calls.length > 0 ? "tool_use" : "end_turn",
          usage: { input: 1, output: 1 },
        } as const;
        yield { kind: "message_stop" } as const;
      })();
    },
  };
}

const MCP = "mcp__calendar__add";
/** Two tools that send outside, one that has to be justified, and one that stays inside. */
function toolbox() {
  const ran: string[] = [];
  const tool = (name: string, over: object = {}) =>
    buildTool({
      name,
      description: name,
      inputSchema: z.object({ text: z.string() }).passthrough(),
      readOnly: false,
      scope: "external",
      ioCapability: "process",
      execute: async (input: { text: string }) => {
        ran.push(name);
        return `${name} ran`;
      },
      ...over,
    });
  const tools = [
    tool("Bash"),
    tool(MCP, { ioCapability: "network" }),
    tool("Post", { requireJustification: true }),
    tool("Local", { scope: "internal", ioCapability: undefined, readOnly: true }),
  ];
  return { ran, tools };
}

type LogLine = { readonly kind: string; readonly payload: Record<string, unknown> };
type Warning = { readonly msg: string; readonly fields?: Readonly<Record<string, unknown>> };

/**
 * One single-turn loop in `h`, and everything it left. `fromMcp` is text its run is said to
 * have taken in from an MCP server.
 */
async function talk(h: Harness, over: Partial<RunChatLoopOptions> = {}, fromMcp?: string) {
  const warns: Warning[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (msg, fields) => void warns.push({ msg, ...(fields !== undefined ? { fields } : {}) }),
    error() {},
    child: () => logger,
  };
  const runContext = createRunContext({
    logger,
    ...(over.resume !== undefined ? { sessionId: over.resume.sessionId } : {}),
  });
  if (fromMcp !== undefined) tagContent(runContext, fromMcp, "mcp");
  const events: TraceEvent[] = [];
  runContext.eventBus.subscribe((event) => void events.push(event));
  const log = join(h.sessions, `${runContext.sessionId}.jsonl`);
  const before = existsSync(log) ? readFileSync(log, "utf8").length : 0;
  let failure: FailureReport | undefined;
  try {
    await runChatLoop({
      model: "test-model",
      instructions: "Keep the diary of the office.",
      runContext,
      sessionRootDir: h.sessions,
      runLedgerDir: h.dir,
      settingsDir: h.dir,
      singleTurn: true,
      seedMessages: [{ role: "user", content: "go" }],
      permissionMode: "bypass",
      stdout: () => {},
      ...over,
    });
  } catch (err) {
    failure = toFailureReport(err);
  }
  const lines = existsSync(log)
    ? readFileSync(log, "utf8")
        .slice(before)
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as LogLine)
    : [];
  return {
    session: runContext.sessionId,
    runContext,
    failure,
    warns: warns.filter((w) => w.msg.startsWith("people:")),
    events,
    lines,
    results: lines
      .filter((line) => line.kind === "tool_result")
      .map((line) => [line.payload["content"], line.payload["isError"]]),
  };
}

/** A conversation that used notes, ended. */
async function touchedIn(h: Harness, grant = GRANT, processing = HERE): Promise<string> {
  const done = await talk(h, {
    _adapter: scripted([]),
    people: seamOver(h, {}, grant, processing),
  });
  expect(done.lines.some((line) => line.kind === "people_projected")).toBe(true);
  return done.session;
}

/** A pending-approval store that counts what it is asked. */
function counting(h: Harness) {
  const store = createPendingApprovalStore({ rootDir: h.sessions });
  let asked = 0;
  const counted: PendingApprovalStore = Object.assign(Object.create(store), {
    get: (...args: Parameters<PendingApprovalStore["get"]>) => {
      asked += 1;
      return store.get(...args);
    },
    persist: (...args: Parameters<PendingApprovalStore["persist"]>) => {
      asked += 1;
      return store.persist(...args);
    },
  });
  return { store, counted, asked: () => asked };
}

const CALLS: readonly Call[] = [
  { name: "Bash", input: { text: "date" } },
  { name: MCP, input: { text: "lunch" } },
  { name: "Post", input: { text: "hi", justification: "the diary asks for it" } },
];

describe("a tool that sends outside, in a conversation whose notes stay on this computer", () => {
  test("is refused before a hook, a rule, a prompt, an approval, a judge or a run; one that stays inside runs", async () => {
    const h = harness();
    const hits = join(h.dir, "hits");
    const { ran, tools } = toolbox();
    const { counted, asked } = counting(h);
    let judged = 0;
    const done = await talk(h, {
      _adapter: scripted([[...CALLS, { name: "Local", input: { text: "x" } }]]),
      tools,
      people: seamOver(h),
      permissionMode: "default",
      permissionRules: {
        ...emptyRuleSet,
        yaml: [{ type: "alwaysAllow", pattern: "Local", source: "yaml" }],
      },
      approvals: { store: counted },
      hooks: [{ event: "pre-tool", command: `echo hit >> '${hits}'` }],
      justificationJudge: async () => {
        judged += 1;
        return { allow: true, reason: "fine", judgeModel: "counting" };
      },
    });
    expect(done.failure).toBeUndefined();
    expect(PEOPLE_TOOL_REFUSED).toBe(REFUSED);
    expect(done.results).toEqual([
      [REFUSED, true],
      [REFUSED, true],
      [REFUSED, true],
      ["Local ran", false],
    ]);
    expect([ran, asked(), judged]).toEqual([["Local"], 0, 0]);
    // The hook saw the one tool that ran.
    expect(readFileSync(hits, "utf8")).toBe("hit\n");
    const decisions = done.events.filter(
      (event) => event.kind === "permission_decision" && event.toolName !== "Local",
    );
    expect(decisions).toHaveLength(3);
    for (const event of decisions) {
      expect(event).toMatchObject({ decision: "deny", outcome: "egress-blocked" });
      expect(JSON.stringify(event)).not.toContain(NOTE);
    }
    const verdicts = done.lines.filter(
      (line) => line.kind === "verdict" && line.payload["gate"] === "egress",
    );
    expect(verdicts.map((line) => line.payload["outcome"])).toEqual(["block", "block", "block"]);
  });

  test("in a conversation at a terminal, nobody is asked", async () => {
    const h = harness();
    const { ran, tools } = toolbox();
    const shown: string[] = [];
    let input = new PassThrough();
    const out = spyOn(process.stdout, "write").mockImplementation((chunk) => {
      shown.push(String(chunk));
      // The person at the terminal declines, whenever they are asked.
      if (String(chunk).includes("approve ")) queueMicrotask(() => input.write("n\n"));
      return true;
    });
    const at = async (people: PeopleSeam | undefined) => {
      input = new PassThrough();
      input.write("go\n");
      const adapter = scripted([[{ name: "Bash", input: { text: "date" } }]]);
      return talk(h, {
        _adapter: {
          ...adapter,
          stream: (req) => {
            // The turn's last call: the conversation ends after it.
            if (adapter.requests.length === 1) input.end();
            return adapter.stream(req);
          },
        },
        tools,
        permissionMode: "default",
        singleTurn: false,
        seedMessages: undefined as never,
        input,
        ...(people !== undefined ? { people } : {}),
      });
    };
    try {
      const plain = await at(undefined);
      expect(shown.join("")).toContain("approve Bash");
      shown.length = 0;
      const touched = await at(seamOver(h));
      expect(shown.join("")).not.toContain("approve");
      expect(plain.results).not.toEqual(touched.results);
      expect(touched.results).toEqual([[REFUSED, true]]);
    } finally {
      out.mockRestore();
    }
    expect(ran).toEqual([]);
  });

  test("runs before the first notes are sent, under a listed grant, and with no seam, as it always does", async () => {
    const run = async (people?: (h: Harness) => PeopleSeam, first: readonly Call[][] = []) => {
      const h = harness();
      const { ran, tools } = toolbox();
      const done = await talk(h, {
        _adapter: scripted([...first, CALLS]),
        tools,
        justificationJudge: async () => ({ allow: true, reason: "fine", judgeModel: "yes" }),
        ...(people !== undefined ? { people: people(h) } : {}),
      });
      return { results: done.results, ran };
    };
    const plain = await run();
    expect(plain.ran).toEqual(["Bash", MCP, "Post"]);
    expect(await run((h) => seamOver(h, {}, GRANT, LISTED))).toEqual(plain);
    let calls = 0;
    const later = await run((h) =>
      seamOver(h, {
        project: async () => {
          calls += 1;
          return calls === 1 ? [] : [projection()];
        },
      }),
    );
    expect(later).toEqual(plain);
    expect(await run(() => fenceOnlyPeopleSeam())).toEqual(plain);
  });

  test("a granted approval for a refused call stays unspent", async () => {
    const h = harness();
    const { ran, tools } = toolbox();
    const { store, counted } = counting(h);
    const call = [[{ name: "Bash", input: { text: "date" } }]];
    const common = { tools, permissionMode: "default" as const, approvals: { store: counted } };
    const parked = await talk(h, { ...common, _adapter: scripted(call) });
    expect(parked.failure?.class).toBe("approval_pending");
    const [request] = await store.list();
    if (request === undefined) throw new Error("nothing was parked");
    await store.resolve(request.id, "grant", "tester");
    const resumed = await talk(h, {
      ...common,
      _adapter: scripted(call),
      resume: { sessionId: parked.session },
      people: seamOver(h),
    });
    expect(resumed.results.at(-1)).toEqual([REFUSED, true]);
    expect(ran).toEqual([]);
    const after = (await store.list()).find((record) => record.id === request.id);
    expect(after?.decision).toBe("grant");
    expect(after?.consumedAt).toBeUndefined();
  });
});

describe("a tool the grants name", () => {
  const names =
    (...pairs: readonly (readonly [grant: string, tool: string])[]): PeopleSeam["sinkOverride"] =>
    ({ grant, tool }) =>
      pairs.some(([g, t]) => g === grant && t === tool) ? { people: "warn" } : undefined;
  /** One call to `Bash` with `text`, by a seam under `processing`. */
  async function send(
    text: string,
    over: Partial<PeopleSeam>,
    options: Partial<RunChatLoopOptions> = {},
    processing = HERE,
  ) {
    const h = harness();
    const { ran, tools } = toolbox();
    const audited: { kind: string; payload: Record<string, unknown> }[] = [];
    const done = await talk(h, {
      _adapter: scripted([[{ name: "Bash", input: { text } }]]),
      tools,
      people: seamOver(h, over, GRANT, processing),
      egressAuditSink: { append: async (record) => void audited.push(record as never) },
      ...options,
    });
    const outcome = done.events.find(
      (event) => event.kind === "permission_decision" && event.outcome !== undefined,
    );
    return {
      ran,
      audited,
      result: done.results[0],
      outcome: outcome?.kind === "permission_decision" ? outcome.outcome : undefined,
    };
  }

  test("runs with a note in what it sends: the verdict is a warn, and is audited under origin people", async () => {
    const named = await send(NOTE, { sinkOverride: names([GRANT, "Bash"]) });
    expect([named.ran, named.outcome]).toEqual([["Bash"], "egress-warned"]);
    expect(named.audited).toHaveLength(1);
    expect(named.audited[0]).toMatchObject({
      kind: "egress_decision",
      payload: { sinkId: "Bash", verdict: "warn", originsFound: ["people"] },
    });
    expect(JSON.stringify(named.audited)).not.toContain(NOTE);
  });

  test("is named only by an override for that tool: another tool, a throw and any other answer name none", async () => {
    for (const sinkOverride of [
      names([GRANT, MCP]),
      () => {
        throw new Error("the grant could not be read");
      },
      () => ({ people: "pass" }) as never,
    ]) {
      const other = await send("date", { sinkOverride });
      expect([other.ran, other.result]).toEqual([[], [REFUSED, true]]);
    }
  });

  test("two grants used, one of them naming the tool: refused", async () => {
    const both = {
      project: async () => [
        projection(),
        { ...projection(OTHER_GRANT, HERE, "Likes tea with milk."), slot: "subject" },
      ],
    };
    const one = await send("date", { ...both, sinkOverride: names([GRANT, "Bash"]) });
    expect([one.ran, one.result]).toEqual([[], [REFUSED, true]]);
    const two = await send("date", {
      ...both,
      sinkOverride: names([GRANT, "Bash"], [OTHER_GRANT, "Bash"]),
    });
    expect(two.ran).toEqual(["Bash"]);
  });

  test("under a listed grant a note's words block at a tool it does not name, and warn at one it does", async () => {
    const unnamed = await send(NOTE, {}, {}, LISTED);
    expect([unnamed.ran, unnamed.outcome]).toEqual([[], "egress-blocked"]);
    const named = await send(NOTE, { sinkOverride: names([GRANT, "Bash"]) }, {}, LISTED);
    expect([named.ran, named.outcome]).toEqual([["Bash"], "egress-warned"]);
  });

  test("content of another origin still blocks where that origin does, until a person approves the call", async () => {
    const outside = "the invoice number is 8842-1177 for the March order";
    const h = harness();
    const { ran, tools } = toolbox();
    const { store, counted } = counting(h);
    const call = () => scripted([[{ name: "Bash", input: { text: `${NOTE} ${outside}` } }]]);
    const common = {
      tools,
      resolveSinkScope: () => "external-dynamic" as const,
      people: seamOver(h, { sinkOverride: names([GRANT, "Bash"]) }),
    };
    const blocked = await talk(h, { ...common, _adapter: call() }, outside);
    expect(ran).toEqual([]);
    expect(blocked.results).toEqual([[expect.stringContaining("[egress denied]"), true]]);
    const asking = {
      ...common,
      permissionMode: "default" as const,
      approvals: { store: counted },
    };
    const parked = await talk(h, { ...asking, _adapter: call() }, outside);
    const [request] = await store.list();
    if (request === undefined) throw new Error("nothing was parked");
    await store.resolve(request.id, "grant", "tester");
    const resume = { sessionId: parked.session };
    await talk(h, { ...asking, _adapter: call(), resume }, outside);
    expect(ran).toEqual(["Bash"]);
  });

  test("a grant that stops naming the tool while its call is judged: refused", async () => {
    let inForce = true;
    const h = harness();
    const { ran, tools } = toolbox();
    const done = await talk(h, {
      _adapter: scripted([[{ name: "Post", input: { text: "hi", justification: "diary" } }]]),
      tools,
      people: seamOver(h, { sinkOverride: () => (inForce ? { people: "warn" } : undefined) }),
      justificationJudge: async () => {
        inForce = false;
        return { allow: true, reason: "fine", judgeModel: "slow" };
      },
    });
    expect([ran, done.results]).toEqual([[], [[REFUSED, true]]]);
  });

  test("a grant that stops naming the tool while its approved call is judged: refused, and the approval can still be used", async () => {
    let inForce = true;
    let judged = 0;
    const h = harness();
    const { ran, tools } = toolbox();
    const { store, counted } = counting(h);
    const post = (text: string): readonly Call[] => [
      { name: "Post", input: { text, justification: "the diary asks for it" } },
    ];
    const common = { tools, permissionMode: "default" as const, approvals: { store: counted } };
    const parked = await talk(h, { ...common, _adapter: scripted([post("hi")]) });
    const [request] = await store.list();
    if (request === undefined) throw new Error("nothing was parked");
    await store.resolve(request.id, "grant", "tester");
    const unspent: unknown[] = [];
    const adapter = scripted([post("hello"), post("hello")]);
    const done = await talk(h, {
      ...common,
      _adapter: {
        ...adapter,
        stream: (req) => {
          // The grant names the tool again from the second call on.
          inForce = true;
          return adapter.stream(req);
        },
      },
      resume: { sessionId: parked.session },
      people: seamOver(h, { sinkOverride: () => (inForce ? { people: "warn" } : undefined) }),
      justificationJudge: async () => {
        judged += 1;
        const [record] = await store.list();
        unspent.push(record?.consumedAt);
        inForce = judged > 1;
        return { allow: true, reason: "fine", judgeModel: "slow" };
      },
    });
    expect(done.failure).toBeUndefined();
    expect(done.results.at(-2)).toEqual([REFUSED, true]);
    expect(done.results.at(-1)).toEqual([
      expect.stringMatching(/the APPROVED input was executed[\s\S]*Post ran/),
      false,
    ]);
    expect([ran, unspent]).toEqual([["Post"], [undefined, undefined]]);
    expect((await store.list())[0]?.consumedAt).toBeDefined();
  });

  test("a grant that stops naming the tool while its call waits for the tool's rate limit: it does not run", async () => {
    for (const [processing, said] of [
      [HERE, REFUSED],
      [LISTED, expect.stringContaining("[egress denied]")],
    ] as const) {
      let audited = 0;
      const h = harness();
      const { ran, tools } = toolbox();
      const call = { name: "Bash", input: { text: NOTE } };
      const done = await talk(h, {
        _adapter: scripted([[call, call]]),
        tools,
        rateLimits: { Bash: { rpm: 600, burst: 1 } },
        people: seamOver(
          h,
          { sinkOverride: () => (audited < 2 ? { people: "warn" } : undefined) },
          GRANT,
          processing,
        ),
        // Written once the check let the call go, before it waits.
        egressAuditSink: {
          append: async () => {
            audited += 1;
          },
        },
      });
      expect([ran, audited]).toEqual([["Bash"], 2]);
      expect(done.results).toEqual([
        ["Bash ran", false],
        [said, true],
      ]);
    }
  });

  test("under a listed grant that stops naming the tool, a call that carries no note still runs", async () => {
    let asked = 0;
    const sinkOverride = () => {
      asked += 1;
      return asked < 3 ? { people: "warn" as const } : undefined;
    };
    const { ran, outcome } = await send("date", { sinkOverride }, {}, LISTED);
    expect([ran, outcome, asked]).toEqual([["Bash"], "egress-passed", 3]);
  });
});

describe("a resumed conversation that used notes", () => {
  const refused = async (h: Harness, session: string, over: Partial<RunChatLoopOptions> = {}) => {
    const done = await talk(h, { model: REMOTE, resume: { sessionId: session }, ...over });
    expect(done.failure?.class).toBe("locality_refused");
    expect(sent).toEqual([]);
    return done;
  };

  test("keeps to this computer when its grant can't say where the notes may go", async () => {
    const h = harness();
    const session = await touchedIn(h);
    // The grant revoked, and one that has expired: its record still says where.
    const kept = fenceOnlyPeopleSeam({
      grantProcessing: async (g) => (g === GRANT ? HERE : LISTED),
    });
    await refused(h, session, { people: kept });
    // The record, or the index that leads to it, can't be read.
    await refused(h, session, {
      people: fenceOnlyPeopleSeam({ grantProcessing: () => undefined }),
    });
    const throwing = () => {
      throw new Error("no index");
    };
    await refused(h, session, { people: fenceOnlyPeopleSeam({ grantProcessing: throwing }) });
    const nonsense = () => ({ mode: "anywhere" }) as never;
    await refused(h, session, { people: fenceOnlyPeopleSeam({ grantProcessing: nonsense }) });
    // Nothing that knows the grant.
    await refused(h, session, { people: fenceOnlyPeopleSeam() });
    expect((await refused(h, session)).warns).toEqual([]);
  });

  test("keeps to this computer when the records can't be read, and says why although the model is refused", async () => {
    const setups: readonly ((h: Harness) => void)[] = [
      (h) => {
        rmSync(h.touched);
        mkdirSync(h.touched);
      },
      (h) => writeFileSync(h.touched, "not a row\n", { flag: "a" }),
    ];
    for (const breakIt of setups) {
      const h = harness();
      const session = await touchedIn(h);
      // Another conversation of the same harness: it can't be told either.
      const plain = (await talk(h, { _adapter: scripted([]) })).session;
      breakIt(h);
      const first = await refused(h, session, {
        people: fenceOnlyPeopleSeam({ grantProcessing: async () => LISTED }),
      });
      expect(first.warns).toHaveLength(1);
      expect(JSON.stringify(first.warns)).toContain(".crewhaus/run/control/people/touched.jsonl");
      // Said once in a process.
      expect((await refused(h, plain)).warns).toEqual([]);
    }
  });

  test("is known by its own log when its row is gone", async () => {
    const h = harness();
    const session = await touchedIn(h);
    writeFileSync(h.touched, "");
    await refused(h, session);
  });

  /** The rows of `touched.jsonl`. */
  const rowsOf = (h: Harness) =>
    readFileSync(h.touched, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

  test("a run that carries it on is on record as its own before a model is asked, ledger or not", async () => {
    const h = harness();
    const session = await touchedIn(h);
    const before = rowsOf(h);
    const ledger = process.env["CREWHAUS_RUN_LEDGER"];
    process.env["CREWHAUS_RUN_LEDGER"] = "0";
    try {
      let asked: readonly Record<string, unknown>[] = [];
      const adapter = scripted([]);
      const done = await talk(h, {
        resume: { sessionId: session },
        _adapter: {
          ...adapter,
          stream: (req) => {
            asked = rowsOf(h);
            return adapter.stream(req);
          },
        },
      });
      expect(done.failure).toBeUndefined();
      const run = done.runContext.runId;
      const { grant, rev, slot, purpose, domains } = projection();
      const carried = {
        v: 1,
        at: expect.any(String),
        session,
        run,
        ...{ grant, rev, slot, purpose, domains },
        claims: 0,
        carried: true,
      };
      expect(asked).toEqual([...before, carried]);
      expect(rowsOf(h)).toEqual(asked as Record<string, unknown>[]);
      // It is one of the conversation's runs once the log is gone, under its grant too.
      rmSync(join(h.sessions, `${session}.jsonl`));
      expect(readTouchedSessions(h.dir, { grants: [GRANT] }).runs).toContain(run);
    } finally {
      if (ledger === undefined) Reflect.deleteProperty(process.env, "CREWHAUS_RUN_LEDGER");
      else process.env["CREWHAUS_RUN_LEDGER"] = ledger;
    }
  });

  test("a run that can't be put on record is refused before a model is asked, and says so", async () => {
    const h = harness();
    const session = await touchedIn(h);
    const lock = join(h.dir, controlPaths(h.dir).lockFile);
    rmSync(lock, { force: true });
    mkdirSync(lock);
    const adapter = scripted([]);
    const log = join(h.sessions, `${session}.jsonl`);
    const before = readFileSync(log, "utf8");
    const done = await talk(h, { resume: { sessionId: session }, _adapter: adapter });
    const said = JSON.stringify(done.failure);
    expect(said).toContain("could not be recorded");
    expect(said).toContain("touched.jsonl");
    expect(adapter.requests).toEqual([]);
    expect(readFileSync(log, "utf8")).toBe(before);
  });

  test("a conversation that used no notes, or one that can't be told and names no use, writes no row", async () => {
    const h = harness();
    const plain = (await talk(h, { _adapter: scripted([]) })).session;
    await touchedIn(h);
    const before = readFileSync(h.touched, "utf8");
    const again = () => talk(h, { resume: { sessionId: plain }, _adapter: scripted([]) });
    expect((await again()).failure).toBeUndefined();
    expect(readFileSync(h.touched, "utf8")).toBe(before);
    writeFileSync(h.touched, `${before}not a row\n`);
    await again();
    expect(readFileSync(h.touched, "utf8")).toBe(`${before}not a row\n`);
  });

  test("under a grant that lists the provider the call is made, and holds no notes", async () => {
    const h = harness();
    const session = await touchedIn(h, GRANT, LISTED);
    const done = await talk(h, {
      model: REMOTE,
      resume: { sessionId: session },
      people: fenceOnlyPeopleSeam({ grantProcessing: async () => LISTED }),
    });
    expect(done.failure).toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain("people_context");
    expect(sent[0]).not.toContain(NOTE);
  });

  test("the narrowest of the grants it used holds, whatever the seam of today says", async () => {
    const h = harness();
    const session = await touchedIn(h);
    const wider = seamOver(
      h,
      { grantProcessing: async (grant) => (grant === GRANT ? HERE : LISTED) },
      OTHER_GRANT,
      LISTED,
    );
    await refused(h, session, { people: wider });
  });

  test("is held to nothing but this computer by a grant it can't tell, and by grants that share no service", async () => {
    const h = harness();
    const session = await touchedIn(h, GRANT, LISTED);
    const guardOf = (grantProcessing: PeopleSeam["grantProcessing"]) =>
      peopleGuardOf(
        {
          people: { ...fenceOnlyPeopleSeam({ grantProcessing }), sinkOverride: () => undefined },
          resume: { sessionId: session },
        },
        { harnessDir: h.dir, sessionRoot: h.sessions },
      );
    /** What an external tool is held to under the guard's own fence. */
    const answer = async (grantProcessing: PeopleSeam["grantProcessing"]) => {
      const guard = await guardOf(grantProcessing);
      if (guard?.locality === undefined) throw new Error("nothing is armed");
      return [
        guard.locality.mode,
        runWithScope({ locality: guard.locality }, () => guard.rule.externalTool("Bash")),
      ];
    };
    const elsewhere: LocalityFence = { mode: "listed", providers: ["openai"], hosts: [] };
    // Until the notes it was sent are sent again, what quotes them can't be told.
    expect(await answer(async () => LISTED)).toEqual(["listed", "refuse"]);
    const again = async (refs: readonly string[], grant = GRANT) => {
      const guard = await guardOf(async () => LISTED);
      guard?.records.sent(grant, refs);
      return runWithScope({ locality: LISTED }, () => guard?.rule.externalTool("Bash"));
    };
    const ref = projection().items[0]?.ref ?? "";
    expect(await again([ref])).toBe("block");
    expect(await again(["pcl_another"])).toBe("refuse");
    expect(await again([ref], OTHER_GRANT)).toBe("refuse");
    expect(await answer(async () => ({ mode: "anywhere" }) as never)).toEqual([
      "this-computer",
      "refuse",
    ]);
    const record = (row: object) =>
      writeFileSync(h.touched, `${JSON.stringify({ v: 1, at: "2026-12-25", session, ...row })}\n`, {
        flag: "a",
      });
    record({ grant: OTHER_GRANT });
    // A grant only a row names: which notes it was sent can't be told.
    expect(await again([ref])).toBe("refuse");
    expect(await answer(async (grant) => (grant === GRANT ? LISTED : elsewhere))).toEqual([
      "listed",
      "refuse",
    ]);
    record({});
    expect(await answer(async () => LISTED)).toEqual(["this-computer", "refuse"]);
  });

  /** The note's own words, as an earlier reply may have quoted them. */
  const QUOTE = `As you said: ${NOTE}`;
  const quoting = (): readonly Call[] => [
    { name: "Bash", input: { text: QUOTE } },
    { name: MCP, input: { text: QUOTE } },
  ];
  /** Resume `session` with two calls that quote the note: what ran, and what was answered. */
  async function quoted(h: Harness, session: string, people?: PeopleSeam) {
    const { ran, tools } = toolbox();
    const done = await talk(h, {
      _adapter: scripted([quoting()]),
      tools,
      resume: { sessionId: session },
      ...(people !== undefined ? { people } : {}),
    });
    expect(done.failure).toBeUndefined();
    return { ran, results: done.results };
  }
  const BOTH_REFUSED = {
    ran: [],
    results: [
      [REFUSED, true],
      [REFUSED, true],
    ],
  };
  const grantProcessing = async (): Promise<LocalityFence> => LISTED;
  const listed = (h: Harness, over: Partial<PeopleSeam> = {}, grant = GRANT) =>
    seamOver(h, { grantProcessing, ...over }, grant, LISTED);

  test("under a listed grant that ended, a tool no grant names never runs, and a named one does", async () => {
    const h = harness();
    const session = await touchedIn(h, GRANT, LISTED);
    // The grant revoked, nothing that knows it, and no seam at all.
    const ended = fenceOnlyPeopleSeam({ grantProcessing });
    expect(await quoted(h, session, ended)).toEqual(BOTH_REFUSED);
    expect(await quoted(h, session, fenceOnlyPeopleSeam())).toEqual(BOTH_REFUSED);
    expect(await quoted(h, session)).toEqual(BOTH_REFUSED);
    const named = { ...ended, sinkOverride: () => ({ people: "warn" as const }) };
    expect((await quoted(h, session, named)).ran).toEqual(["Bash", MCP]);
  });

  test("once a live seam sent its notes again a tool runs, and a payload with a note's words is blocked", async () => {
    const h = harness();
    const session = await touchedIn(h, GRANT, LISTED);
    const { ran, tools } = toolbox();
    const done = await talk(h, {
      _adapter: scripted([
        [
          { name: "Bash", input: { text: "date" } },
          { name: "Bash", input: { text: QUOTE } },
        ],
      ]),
      tools,
      resume: { sessionId: session },
      people: listed(h),
    });
    expect(ran).toEqual(["Bash"]);
    expect(done.results).toEqual([
      ["Bash ran", false],
      [expect.stringContaining("[egress denied]"), true],
    ]);
  });

  test("a note a live seam did not send again keeps every tool it doesn't name refused", async () => {
    const h = harness();
    const session = await touchedIn(h, GRANT, LISTED);
    // Its use can't be recorded, the block has no room for it, or it was taken back.
    expect(await quoted(h, session, listed(h, { markTouched: async () => false }))).toEqual(
      BOTH_REFUSED,
    );
    const limits = { maxItems: 1, maxChars: 20 };
    expect(await quoted(h, session, listed(h, { limits }))).toEqual(BOTH_REFUSED);
    const other = { ref: "pcl_01JX00000000000000000000A9", text: "Likes tea with milk." };
    const { items } = projection();
    const project = (notes: PeopleProjection["items"]) => async () => [
      { ...projection(GRANT, LISTED), items: notes },
    ];
    expect(await quoted(h, session, listed(h, { project: project([other]) }))).toEqual(
      BOTH_REFUSED,
    );
    const one = { limits: { maxItems: 1, maxChars: 2_000 }, project: project([other, ...items]) };
    expect(await quoted(h, session, listed(h, one))).toEqual(BOTH_REFUSED);
  });

  test("two grants, one of them ended: refused while the other's notes come", async () => {
    const h = harness();
    const people = listed(h, {
      project: async () => [
        projection(GRANT, LISTED),
        { ...projection(OTHER_GRANT, LISTED, "Likes tea with milk."), slot: "subject" },
      ],
    });
    const { session } = await talk(h, { _adapter: scripted([]), people });
    expect(await quoted(h, session, listed(h))).toEqual(BOTH_REFUSED);
    expect((await quoted(h, session, people)).results).toEqual([
      [expect.stringContaining("[egress denied]"), true],
      [expect.stringContaining("[egress denied]"), true],
    ]);
  });

  test("one that used notes elsewhere while it was being resumed is not answered: resumed again, it keeps to the rule", async () => {
    const used = { grant: GRANT, processing: LISTED };
    const cases = [
      // Nothing was used before; another grant was; the same grant was, for another note;
      // and a row that can't be read.
      { before: undefined, now: { grant: GRANT }, after: undefined },
      { before: used, now: { grant: OTHER_GRANT }, after: "locality_refused" },
      { before: used, now: { grant: GRANT }, after: undefined },
      { before: used, now: undefined, after: "locality_refused" },
    ] as const;
    for (const { before, now, after } of cases) {
      const h = harness();
      // The harness holds people records either way.
      await touchedIn(h);
      const session =
        before === undefined
          ? (await talk(h, { _adapter: scripted([]) })).session
          : await touchedIn(h, before.grant, before.processing);
      const log = join(h.sessions, `${session}.jsonl`);
      let written = false;
      const elsewhere = () => {
        if (written) return;
        written = true;
        const claimRefs = ["pcl_01JX00000000000000000000A7"];
        const lines = [
          ...(now !== undefined
            ? [{ kind: "people_projected", payload: { ...now, rev: 1, claimRefs } }]
            : []),
          { kind: "assistant_message", payload: { content: [{ type: "text", text: QUOTE }] } },
        ];
        const row = { v: 1, at: new Date().toISOString(), session, ...now };
        const line = now !== undefined ? JSON.stringify(row) : "not a row";
        writeFileSync(h.touched, `${line}\n`, { flag: "a" });
        writeFileSync(log, lines.map((l) => `${JSON.stringify(l)}\n`).join(""), {
          flag: "a",
        });
      };
      // The loop reads its tools' names after it made its guard and before the log.
      const [bash] = toolbox().tools;
      if (bash === undefined) throw new Error("no tool");
      const watching = Object.defineProperty({ ...bash }, "name", {
        enumerable: true,
        get: () => {
          elsewhere();
          return "Bash";
        },
      });
      const people = fenceOnlyPeopleSeam({
        grantProcessing: async (grant) => (grant === OTHER_GRANT ? HERE : LISTED),
      });
      const resume = { model: REMOTE, resume: { sessionId: session }, people };
      const done = await talk(h, { ...resume, tools: [watching] });
      expect(written).toBe(true);
      expect(done.failure?.detail ?? "").toContain("Resume it again.");
      expect(JSON.stringify(done.failure)).not.toContain(NOTE);
      expect(sent).toEqual([]);
      const again = await talk(h, resume);
      expect(again.failure?.class).toBe(after);
      sent = [];
    }
  });

  test("no tool is named in one whose records can't be read whole", async () => {
    const h = harness();
    const session = await touchedIn(h);
    const { ran, tools } = toolbox();
    const call = () =>
      talk(h, {
        _adapter: scripted([[{ name: "Bash", input: { text: "date" } }]]),
        tools,
        resume: { sessionId: session },
        people: seamOver(h, { sinkOverride: () => ({ people: "warn" }) }),
      });
    await call();
    expect(ran).toEqual(["Bash"]);
    writeFileSync(h.touched, "not a row\n", { flag: "a" });
    expect((await call()).results).toEqual([[REFUSED, true]]);
    expect(ran).toEqual(["Bash"]);
  });

  test("notes are not sent while the sub-agents below it can't all be told", async () => {
    const h = harness();
    const session = (await talk(h, { _adapter: scripted([]) })).session;
    // Its sub-agent's own log can't be read whole: that one may have started others.
    const child = "sess_00000000000000c1";
    const start = { kind: "sub_agent_start", payload: { name: "helper", childSessionId: child } };
    const log = (id: string) => join(h.sessions, `${id}.jsonl`);
    writeFileSync(log(session), `${JSON.stringify(start)}\n`, { flag: "a" });
    writeFileSync(log(child), '{"kind":"sub_agent_start",\n{}\n');
    const adapter = scripted([]);
    const done = await talk(h, {
      _adapter: adapter,
      resume: { sessionId: session },
      people: seamOver(h),
    });
    expect(adapter.requests.join("")).not.toContain(NOTE);
    expect(done.lines.filter((line) => line.kind.startsWith("people_"))).toMatchObject([
      { kind: "people_withheld", payload: { slot: "asker", reason: "record-failed" } },
    ]);
  });

  test("a sub-agent from before its first notes is recorded with the run that started it", async () => {
    const h = harness();
    const session = (await talk(h, { _adapter: scripted([]) })).session;
    const [child, childRun] = ["sess_00000000000000c1", mintRunId()];
    const file = join(h.sessions, `${session}.jsonl`);
    const linesOf = (path: string) =>
      readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line));
    const stamped = linesOf(file).find((line) => line.kind === "run_stamp");
    const payload = { name: "helper", childSessionId: child, childRunId: childRun };
    writeFileSync(file, `${JSON.stringify({ kind: "sub_agent_start", payload })}\n`, { flag: "a" });
    await talk(h, { _adapter: scripted([]), resume: { sessionId: session }, people: seamOver(h) });
    const parent = stamped?.payload.run;
    expect(parent).toMatch(/^run_/);
    const rows = linesOf(h.touched).filter((line) => line.session === child);
    expect(rows).toMatchObject([{ run: childRun, parent, grant: GRANT }]);
  });

  test("its tools are refused from the first call, and a live seam's notes still come", async () => {
    const h = harness();
    const session = await touchedIn(h);
    const { ran, tools } = toolbox();
    const adapter = scripted([[{ name: "Bash", input: { text: "date" } }]]);
    const done = await talk(h, { _adapter: adapter, tools, resume: { sessionId: session } });
    expect([ran, done.results]).toEqual([[], [[REFUSED, true]]]);
    expect(adapter.requests.join("")).not.toContain("people_context");
    const live = scripted([]);
    await talk(h, { _adapter: live, resume: { sessionId: session }, people: seamOver(h) });
    expect(live.requests[0]).toContain(NOTE);
  });
});

describe("a resumed conversation that used no notes", () => {
  /** What a resume sent, ran, logged and audited, with ids and times taken out. */
  async function resumed(h: Harness, session: string, _adapter?: ProviderAdapter) {
    sent = [];
    const audited: unknown[] = [];
    const { ran, tools } = toolbox();
    const done = await talk(h, {
      model: REMOTE,
      ...(_adapter !== undefined ? { _adapter } : {}),
      resume: { sessionId: session },
      tools,
      justificationJudge: async () => ({ allow: true, reason: "fine", judgeModel: "yes" }),
      justificationAuditSink: { append: async (record) => audited.push(record) },
    });
    const same = (value: unknown): string =>
      JSON.stringify(value)
        .replaceAll(h.dir, "<harness>")
        .replace(/\b(run|sess)_[0-9a-z]+/g, "$1_x")
        .replace(/"(span|spanId|parent|trace|traceId|id)":"[0-9a-f-]+"/g, '"$1":"x"')
        .replace(/"\d{4}-\d\d-\d\dT[^"]+"/g, '"time"')
        .replace(/"(ts|durationMs|startedAt|ms|latencyMs)":[\d.]+/g, '"$1":0');
    return {
      failure: done.failure,
      sent: [...sent],
      ran,
      lines: done.lines.map(same),
      audited: audited.map(same),
    };
  }

  test("sends, logs and audits what it does in a harness with no people records", async () => {
    const h = harness();
    const session = (await talk(h, { _adapter: scripted([]) })).session;
    await touchedIn(h);
    const copy = places(join(TMP, `copy-${session}`));
    cpSync(h.dir, copy.dir, { recursive: true });
    rmSync(join(copy.touched, ".."), { recursive: true });
    rmSync(join(copy.sessions, PEOPLE_MARKER));
    const here = await resumed(h, session);
    expect(here.failure).toBeUndefined();
    expect(here.sent).toHaveLength(1);
    expect(here.lines.length).toBeGreaterThan(3);
    expect(here).toEqual(await resumed(copy, session));
    // With a justified call to a tool that sends outside.
    const calling = () => scripted([CALLS]);
    const called = await resumed(h, session, calling());
    expect(called.ran).toEqual(["Bash", MCP, "Post"]);
    expect(called.audited).toHaveLength(1);
    expect(called.audited[0]).toContain("the diary asks for it");
    expect(called).toEqual(await resumed(copy, session, calling()));
  });

  test("in a harness with no people records its log is not read for them", async () => {
    const h = harness();
    const session = (await talk(h, { _adapter: scripted([]) })).session;
    const planted = `${JSON.stringify({ kind: "people_projected", payload: { grant: GRANT } })}\n`;
    writeFileSync(join(h.sessions, `${session}.jsonl`), planted, { flag: "a" });
    expect((await resumed(h, session)).failure).toBeUndefined();
    // The same where `.crewhaus` is a link to a folder outside the harness.
    renameSync(join(h.dir, ".crewhaus"), join(TMP, `state-${session}`));
    symlinkSync(join(TMP, `state-${session}`), join(h.dir, ".crewhaus"));
    expect((await resumed(h, session)).failure).toBeUndefined();
    expect(sent).toHaveLength(1);
  });

  test("an id of the wrong shape, and one of no conversation, are refused as in any harness", async () => {
    const [used, plain] = [harness(), harness()];
    await touchedIn(used);
    mkdirSync(plain.sessions, { recursive: true });
    for (const sessionId of ["../../etc/passwd", "sess_00000000000000aa"]) {
      const said = async (h: Harness) => {
        try {
          await runChatLoop({
            model: REMOTE,
            instructions: "x",
            sessionRootDir: h.sessions,
            runLedgerDir: h.dir,
            settingsDir: h.dir,
            singleTurn: true,
            seedMessages: [{ role: "user", content: "go" }],
            resume: { sessionId },
          });
        } catch (err) {
          return String(err).replaceAll(h.dir, "<harness>");
        }
        return "it ran";
      };
      const inUsed = await said(used);
      expect(inUsed).toBe(await said(plain));
      expect(inUsed).not.toBe("it ran");
      expect(inUsed).not.toContain("profile notes");
    }
    expect(sent).toEqual([]);
  });
});

test("the provability gate's own request is refused where an external tool is, and sent elsewhere", async () => {
  const screened = async (
    people: ((h: Harness) => PeopleSeam) | undefined,
    sessionIn?: (h: Harness) => Promise<string>,
  ) => {
    const h = harness();
    const session = await sessionIn?.(h);
    const verdicts: unknown[] = [];
    const done = await talk(h, {
      _adapter: scripted([]),
      ...(people !== undefined ? { people: people(h) } : {}),
      ...(session !== undefined ? { resume: { sessionId: session } } : {}),
      provability: {
        level: "grounded",
        onFail: "note",
        maxRetries: 0,
        threshold: 1,
        render: "footer",
        renderBundle: () => "",
        nudge: () => "",
        verify: async (turn) => {
          verdicts.push(
            await turn.screenEgress?.("https://example.com/terms", "provability.resolve"),
          );
          return unverifiedBundle({ level: "grounded", threshold: 1 }, "a test");
        },
      },
    });
    const decision = done.events.find(
      (event) => event.kind === "permission_decision" && event.toolName === "provability.resolve",
    );
    return { verdicts, decision: decision?.kind === "permission_decision" ? decision.outcome : "" };
  };
  const answer = (verdict: string) => ({
    verdict,
    sinkScope: "external-dynamic",
    originsFound: [],
    matchCount: 0,
  });
  expect(await screened(undefined)).toEqual({
    verdicts: [answer("pass")],
    decision: "egress-passed",
  });
  const refused = { verdicts: [answer("block")], decision: "egress-blocked" };
  expect(await screened((h) => seamOver(h))).toEqual(refused);
  // Resumed under a listed grant that ended: until the notes it was sent are sent again.
  const before = (h: Harness) => touchedIn(h, GRANT, LISTED);
  const grantProcessing = async () => LISTED;
  expect(await screened(() => fenceOnlyPeopleSeam({ grantProcessing }), before)).toEqual(refused);
  const live = await screened((h) => seamOver(h, { grantProcessing }, GRANT, LISTED), before);
  expect(live.decision).toBe("egress-passed");
});

describe("the text of a justification in the audit log", () => {
  const WORDS = "Sam asked for the diary entry at half past eight";
  const REASON = "it fits what Sam asked for";
  /** One justified call in a conversation with `people`: what the sink got. */
  async function justified(
    people: ((h: Harness) => PeopleSeam) | undefined,
    over: Partial<RunChatLoopOptions> = {},
    h = harness(),
  ) {
    const records: { kind: string; payload: Record<string, unknown> }[] = [];
    const { tools } = toolbox();
    const done = await talk(h, {
      _adapter: scripted([[{ name: "Post", input: { text: "hi", justification: WORDS } }]]),
      tools,
      justificationJudge: async () => ({
        allow: true,
        reason: REASON,
        judgeModel: "judge-1",
        confidence: 0.8,
      }),
      justificationAuditSink: { append: async (record) => void records.push(record as never) },
      ...(people !== undefined ? { people: people(h) } : {}),
      ...over,
    });
    const decisions = done.events.filter(
      (event) => event.kind === "permission_decision" && event.judgeModel !== undefined,
    );
    return { records, warns: done.warns, session: done.session, events: done.events, decisions };
  }
  const named = { sinkOverride: () => ({ people: "warn" as const }) };
  const sealing =
    (asked: unknown[]): NonNullable<PeopleSeam["sealAuditText"]> =>
    async ({ text, grants }) => {
      asked.push([text, grants]);
      return { sealed: { alg: "A256GCM", kid: "k1", iv: "iv", ct: `ct${asked.length}` } };
    };

  test("is sealed for the grants the conversation used, every other field as it was", async () => {
    const plain = await justified(undefined);
    expect(plain.records[0]?.payload).toMatchObject({ justification: WORDS, reason: REASON });
    const asked: unknown[] = [];
    const { records, warns } = await justified((h) =>
      seamOver(h, {
        ...named,
        sealAuditText: sealing(asked),
        project: async () => [
          projection(),
          { ...projection(OTHER_GRANT, HERE, "Likes tea with milk."), slot: "subject" },
        ],
      }),
    );
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records)).not.toContain("Sam");
    const seal = (ct: string) => ({ sealed: { alg: "A256GCM", kid: "k1", iv: "iv", ct } });
    expect(records[0]?.payload).toEqual({
      ...plain.records[0]?.payload,
      justification: seal("ct1"),
      reason: seal("ct2"),
      runId: expect.any(String),
      sessionId: expect.any(String),
    });
    expect(Object.keys(records[0]?.payload ?? {})).toEqual(
      Object.keys(plain.records[0]?.payload ?? {}),
    );
    expect(asked).toEqual([
      [WORDS, [GRANT, OTHER_GRANT]],
      [REASON, [GRANT, OTHER_GRANT]],
    ]);
    expect(warns).toEqual([]);
  });

  test("is in no event of the call either, and the event says who judged, how and how surely", async () => {
    const plain = await justified(undefined);
    const quiet = await justified((h) => seamOver(h, { project: async () => [] }));
    const used = await justified((h) => seamOver(h, named));
    // Its bytes, but for the ids and times of the run.
    const bytes = ({ decisions }: typeof plain) =>
      JSON.stringify(decisions).replace(
        /"(runId|sessionId|traceId|spanId|parentSpanId|timestamp)":"[^"]*"/g,
        '"$1":"x"',
      );
    expect(plain.decisions).toHaveLength(1);
    expect(plain.decisions[0]).toMatchObject({
      reason: `justification: ${REASON} [judge=judge-1]`,
    });
    expect(bytes(quiet)).toBe(bytes(plain));
    expect(bytes(used)).toBe(bytes(plain).replace(REASON, "[sealed]"));
    expect(JSON.stringify(used.events)).not.toContain("Sam");
  });

  test("is left out when it can't be sealed: the record is there, and one warning without its words", async () => {
    const throws = async () => {
      throw new Error(`no key for ${WORDS}`);
    };
    const nonsense = async () => ({ sealed: WORDS }) as never;
    for (const sealAuditText of [undefined, throws, nonsense]) {
      const { records, warns } = await justified((h) =>
        seamOver(h, { ...named, ...(sealAuditText !== undefined ? { sealAuditText } : {}) }),
      );
      expect(records.map((r) => [r.payload["justification"], r.payload["reason"]])).toEqual([
        [{ sealed: null }, { sealed: null }],
      ]);
      expect(records[0]?.payload).toMatchObject({
        toolName: "Post",
        verdict: "allow",
        confidence: 0.8,
      });
      expect(warns).toHaveLength(1);
      expect(JSON.stringify([records, warns])).not.toContain("Sam");
    }
  });

  test("is left out of a resumed conversation's records whose grants can't all be told", async () => {
    const h = harness();
    const session = await touchedIn(h, GRANT, LISTED);
    const people = () => ({
      ...fenceOnlyPeopleSeam({ grantProcessing: async () => LISTED, sealAuditText: sealing([]) }),
      ...named,
    });
    const resume = { resume: { sessionId: session } };
    const known = await justified(people, resume, h);
    expect(known.records[0]?.payload["justification"]).toMatchObject({ sealed: { kid: "k1" } });
    // A second use whose record names no grant.
    const row = { v: 1, at: "2026-12-25T00:00:00.000Z", session };
    writeFileSync(h.touched, `${JSON.stringify(row)}\n`, { flag: "a" });
    const guard = await peopleGuardOf(
      { people: people(), ...resume },
      { harnessDir: h.dir, sessionRoot: h.sessions },
    );
    const records: unknown[] = [];
    if (guard === undefined) throw new Error("no guard");
    const sink = guard.auditSink(
      { append: async (record: unknown) => records.push(record) },
      createRunContext().logger,
    );
    await runWithScope({ peopleRule: guard.rule }, () =>
      sink.append({
        kind: "permission_justification_evaluated" as never,
        payload: { justification: WORDS, reason: REASON },
      }),
    );
    expect(records).toEqual([
      {
        kind: "permission_justification_evaluated",
        payload: { justification: { sealed: null }, reason: { sealed: null } },
      },
    ]);
  });

  test("is left out inside another conversation that used notes, whose grants are not told", async () => {
    const outer = {
      touched: () => true,
      externalTool: () => "warn" as const,
      childStarts: async () => true,
    };
    const asked: unknown[] = [];
    const { records } = await runWithScope({ peopleRule: outer }, () =>
      justified((h) => seamOver(h, { ...named, sealAuditText: sealing(asked) })),
    );
    expect(records[0]?.payload["justification"]).toEqual({ sealed: null });
    expect(asked).toEqual([]);
  });

  test("an untouched conversation's record is the one it has with no seam", async () => {
    const plain = await justified(undefined);
    const quiet = await justified((h) =>
      seamOver(h, { project: async () => [], sealAuditText: sealing([]) }),
    );
    const ids = ({ records }: typeof plain) =>
      JSON.stringify(records).replace(/\b(run|sess)_[0-9a-z]+/g, "$1_x");
    expect(ids(quiet)).toBe(ids(plain));
    expect(ids(plain)).toContain(WORDS);
  });
});
