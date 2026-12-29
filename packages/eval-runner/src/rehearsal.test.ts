/**
 * A rehearsal: what each kind of call does, matching a question to its call, and one job run
 * through the real chat loop with a scripted model, in a scratch copy inside a live harness.
 */
import { afterEach, describe, expect, test } from "bun:test";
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
import { dirname, join, relative } from "node:path";
import type { ProviderAdapter, ProviderRequest, StreamEvent } from "@crewhaus/adapter-anthropic";
import { lower } from "@crewhaus/compiler";
import { ProviderAuthError } from "@crewhaus/errors";
import type { IrNode } from "@crewhaus/ir";
import { runChatLoop } from "@crewhaus/runtime-core";
import { parseSpec } from "@crewhaus/spec";
import type { RegisteredTool } from "@crewhaus/tool-catalog";
import { z } from "zod";
import { buildTool } from "../../tool-builder/src/index";
import {
  CODE_NOT_ALLOWED,
  type Landing,
  NOT_IN_A_REHEARSAL,
  RECORDED_NOT_DONE,
  REHEARSABLE_SHAPES,
  RUNS_IN_THE_COPY,
  type RehearsalDecision,
  type RehearsalPlaces,
  type RehearseOptions,
  commandServers,
  isRehearsable,
  landingOf,
  openQuestions,
  projectRehearsalIr,
  rehearsalDecision,
  rehearse,
} from "./rehearsal";

const roots: string[] = [];
const home = process.cwd();
afterEach(() => {
  process.chdir(home);
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function put(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

/** A live harness with its scratch copy inside it, as `crewhaus rehearse` lays them out. */
function layout(): RehearsalPlaces {
  const live = realpathSync(mkdtempSync(join(tmpdir(), "rehearsal-")));
  roots.push(live);
  put(live, "crewhaus.yaml", "name: demo\n");
  put(live, ".env", "SECRET_VALUE=planted\n");
  put(live, "notes.md", "the live notes\n");
  put(live, ".crewhaus/run/control/x.json", "{}\n");
  const scratch = join(live, ".crewhaus", "rehearsal-work", "rh_1");
  put(scratch, "notes.md", "the copy's notes\n");
  return {
    live,
    scratch,
    envFiles: [join(live, ".env")],
    records: [join(live, "logs", "sessions")],
  };
}

/** Every file below `dir`, by path, with its text; a link is named and never followed. */
function filesIn(dir: string, skip: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (path === skip) continue;
      if (entry.isDirectory()) walk(path);
      else out[relative(dir, path)] = entry.isFile() ? readFileSync(path, "utf8") : "a link";
    }
  };
  walk(dir);
  return out;
}

type Flags = Partial<Parameters<typeof buildTool>[0]>;
const tool = (name: string, flags: Flags = {}): RegisteredTool =>
  buildTool({
    name,
    description: name,
    inputSchema: z.object({ path: z.string().optional() }).passthrough(),
    readOnly: false,
    destructive: true,
    execute: async () => "done",
    ...flags,
  } as Parameters<typeof buildTool>[0]);
const PATH: Flags = { operativeArgs: [{ field: "path", kind: "path" }] };

describe("what a call does in a rehearsal", () => {
  const inside: Landing = { outside: false, kept: false };
  const outside: Landing = { outside: true, kept: false };
  const kept: Landing = { outside: true, kept: true };
  const no = { asked: false, code: "none" } as const;
  const run: RehearsalDecision = { does: "run" };
  const caught = (why: string) => ({ does: "capture", why });
  const reads: Flags = { readOnly: true, destructive: false };

  test("each row of the table, and the first that fits", () => {
    const writes = tool("Write", PATH);
    const read = tool("Read", { ...PATH, ...reads });
    const bash = tool("Bash", { scope: "external", ioCapability: "process" });
    const python = tool("Python", { requiresSandbox: true });
    const log = tool("GitLog", { ...reads, scope: "external", ioCapability: "process" });
    const open = tool("WorkspaceOpen", { scope: "external", ioCapability: "network" });
    const check = tool("WorkspaceCheck", { scope: "external", ioCapability: "process" });
    const publish = tool("WorkspacePublish", { scope: "external", ioCapability: "network" });
    const post = tool("Fetch", { scope: "external", ioCapability: "network" });
    const search = tool("WebSearch", { ...reads, scope: "external", ioCapability: "network" });
    const mcp = tool("mcp__crm__save");
    const mcpRead = tool("mcp__crm__find", reads);
    const vague = tool("Vague");
    const task = tool("Task", { operativeArgs: [] });
    const local = tool("RunLocal", { requiresSandbox: true, operativeArgs: [] });
    const asked = { asked: true, code: "none" } as const;
    const rows: ReadonlyArray<
      readonly [
        RegisteredTool,
        Landing,
        { readonly asked: boolean; readonly code: "none" | "sandbox" | "host" },
        unknown,
      ]
    > = [
      [writes, outside, no, caught("outside")],
      [writes, outside, { asked: true, code: "host" }, caught("outside")],
      [writes, inside, no, run],
      [read, kept, no, { does: "refuse" }],
      [read, kept, asked, { does: "refuse" }],
      [read, outside, no, run],
      [read, inside, no, run],
      [writes, inside, asked, run],
      [read, outside, asked, caught("asked")],
      [search, inside, asked, caught("asked")],
      // Whatever code is allowed, a call that would have asked starts none.
      [bash, inside, { asked: true, code: "host" }, caught("asked")],
      [python, inside, { asked: true, code: "sandbox" }, caught("asked")],
      [local, inside, { asked: true, code: "host" }, caught("asked")],
      [bash, inside, no, caught("code")],
      [bash, inside, { asked: false, code: "sandbox" }, caught("code")],
      [bash, inside, { asked: false, code: "host" }, run],
      [python, inside, no, caught("code")],
      [python, inside, { asked: false, code: "sandbox" }, run],
      [check, inside, no, caught("code")],
      [check, inside, { asked: false, code: "sandbox" }, run],
      [log, inside, no, run],
      [open, inside, no, run],
      [open, inside, asked, caught("asked")],
      [publish, inside, { asked: false, code: "host" }, caught("external")],
      [post, inside, no, caught("external")],
      [search, inside, no, run],
      [mcp, inside, no, caught("external")],
      [mcpRead, inside, no, run],
      [vague, inside, no, caught("unplaced")],
      [vague, inside, asked, caught("asked")],
      [mcp, inside, asked, caught("asked")],
      [task, inside, no, run],
    ];
    for (const [t, landing, ctx, expected] of rows) {
      expect([t.name, landing, ctx, rehearsalDecision(t, landing, ctx)]).toEqual([
        t.name,
        landing,
        ctx,
        expected,
      ] as never);
    }
    expect([...RUNS_IN_THE_COPY]).toEqual(["WorkspaceOpen"]);
  });

  test("where a call lands is where its path leads, links and walks included", () => {
    const places = layout();
    process.chdir(places.scratch);
    const write = tool("Write", PATH);
    const walk = tool("Grep", {
      readOnly: true,
      destructive: false,
      operativeArgs: [{ field: "path", kind: "path", beneath: "all" }],
    });
    const landing = (t: RegisteredTool, path: string) => landingOf(t, { path }, places);
    expect(landing(write, "notes.md")).toEqual(inside);
    expect(landing(write, join(places.scratch, "deep/new.md"))).toEqual(inside);
    // The live harness's own files, its records and its environment.
    expect(landing(write, "../../../notes.md")).toEqual(outside);
    expect(landing(write, join(places.live, "notes.md"))).toEqual(outside);
    for (const path of [
      join(places.live, ".crewhaus/run/control/x.json"),
      "../../run/control/x.json",
      "../../settings.json",
      join(places.live, ".env"),
      "../../../.env",
      "../../../apps/web/.env.local",
      "../../../apps/web/.envrc",
      "../../../.env.d/crm",
      // Where the harness keeps its conversations beside `.crewhaus/`.
      "../../../logs/sessions/s1.jsonl",
    ]) {
      expect([path, landing(write, path)]).toEqual([path, kept]);
    }
    expect(landing(write, "../../../logs/today.txt")).toEqual(outside);
    // A walk from above reaches them; one inside the copy does not.
    expect(landing(walk, places.live)).toEqual(kept);
    expect(landing(walk, ".")).toEqual(inside);
    if (process.platform !== "win32") {
      symlinkSync(join(places.live, ".env"), join(places.scratch, "env-link"));
      symlinkSync(places.live, join(places.scratch, "up"));
      expect(landing(write, "env-link")).toEqual(kept);
      expect(landing(write, "up/notes.md").outside).toBe(true);
      expect(landing(write, "up/.crewhaus/run/control/x.json")).toEqual(kept);
    }
  });

  test("a question is matched to its call by what the tool's own schema reads", () => {
    const send = tool("Send", {
      inputSchema: z.object({ to: z.string(), copies: z.number().default(1) }),
    });
    const other = tool("Other");
    const open = openQuestions(() => [send, other]);
    // Two calls at once, one of them asked about: its input has no `copies` yet.
    open.asked("Send", { to: "ada" });
    expect(open.take("Other", {})).toBe(false);
    expect(open.take("Send", { to: "ada", copies: 1 })).toBe(true);
    expect(open.take("Send", { to: "ada", copies: 1 })).toBe(false);
    // While one is open, a call that matches none is taken for an asked one.
    open.asked("Send", { to: "ada" });
    expect(open.take("Send", { to: "bob", copies: 1 })).toBe(true);
    expect(open.take("Send", { copies: 1, to: "ada" })).toBe(true);
    expect(open.take("Send", { to: "bob", copies: 1 })).toBe(false);
    // An input the schema refuses matches nothing, and stays open.
    open.asked("Send", { nobody: true });
    expect(open.take("Send", { to: "ada", copies: 1 })).toBe(true);
    expect(open.take("Send", { to: "ada", copies: 1 })).toBe(true);
  });
});

describe("what of a build a rehearsal runs", () => {
  const agent = "agent:\n  model: claude-sonnet-4-6\n  instructions: Answer.\n";
  const of = (yaml: string) => lower(parseSpec(yaml)) as IrNode;

  test("the shapes with one chat loop, and no other", () => {
    expect([...REHEARSABLE_SHAPES]).toEqual(["cli", "channel", "managed", "research", "batch"]);
    for (const shape of ["workflow", "graph", "crew", "pipeline", "voice", undefined, "toString"]) {
      expect([shape, isRehearsable(shape)]).toEqual([shape, false]);
    }
  });

  test("the loop keeps the build's own shape, and names what it leaves out", () => {
    const managed = of(
      `name: m\ntarget: managed\n${agent}  tools: [read]\ntenants:\n  - id: a\n    budget: { maxInputTokens: 1000, maxOutputTokens: 1000 }\nschedule: { kind: interval, every: 1h }\n`,
    );
    if (!isRehearsable(managed.target)) throw new Error("not rehearsable");
    const { ir, leftOut } = projectRehearsalIr(managed as never);
    expect([ir.target as string, ir.tools, ir.mcp_servers, ir.subAgents]).toEqual([
      "managed",
      ["read"],
      {},
      [],
    ]);
    expect(leftOut).toEqual(["schedule", "tenants"]);
    const cli = of(
      `name: c\ntarget: cli\n${agent}  model_fallbacks: [claude-haiku-4-5]\ntools: [read]\nmcp_servers:\n  local: { transport: stdio, command: node }\n  far: { transport: sse, url: "https://example.com/mcp" }\n`,
    );
    const own = projectRehearsalIr(cli as never);
    expect(own.leftOut).toEqual(["model routing"]);
    expect(commandServers(own.ir)).toEqual(["local"]);
  });
});

// ---------------------------------------------------------------------------
// One job through the real loop
// ---------------------------------------------------------------------------

type Block =
  | { readonly text: string }
  | { readonly call: string; readonly input: Record<string, unknown> };

/** A model that answers each request with the next script, and keeps what it was sent. */
function model(scripts: ReadonlyArray<ReadonlyArray<Block> | Error>, usage = [100, 10]) {
  const requests: ProviderRequest[] = [];
  const adapter: ProviderAdapter = {
    providerId: "anthropic",
    features: { caching: false, tool_use: true, vision: false, thinking: false, web_search: false },
    estimateTokens: () => 0,
    stream(req: ProviderRequest): AsyncIterable<StreamEvent> {
      const at = requests.push(req) - 1;
      const script = scripts[Math.min(at, scripts.length - 1)] ?? [];
      return (async function* (): AsyncGenerator<StreamEvent> {
        if (script instanceof Error) throw script;
        yield { kind: "message_start", usage: { input: usage[0] as number, output: 0 } };
        for (const [index, block] of script.entries()) {
          if ("text" in block) {
            yield { kind: "content_block_start", index, block: { type: "text", text: "" } };
            yield {
              kind: "content_block_delta",
              index,
              delta: { type: "text_delta", text: block.text },
            };
          } else {
            const id = `toolu_${at}_${index}`;
            yield {
              kind: "content_block_start",
              index,
              block: { type: "tool_use", id, name: block.call, input: {} },
            };
            yield {
              kind: "content_block_delta",
              index,
              delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
            };
          }
          yield { kind: "content_block_stop", index };
        }
        const calls = script.some((block) => "call" in block);
        yield {
          kind: "message_delta",
          stopReason: calls ? "tool_use" : "end_turn",
          usage: { input: usage[0] as number, output: usage[1] as number },
        };
        yield { kind: "message_stop" };
      })();
    },
  };
  return { adapter, requests };
}

const SPEC = (more = "") =>
  `name: demo\ntarget: cli\nagent:\n  model: claude-sonnet-4-6\n  instructions: Do the job.\ntools: [read, write, edit]\n${more}`;

type Seen = {
  readonly asks: { tool: string; input?: unknown }[];
  readonly effects: { tool: string; input: unknown; why: string; diff?: string }[];
  readonly ran: string[];
};

async function run(
  spec: string,
  scripts: Parameters<typeof model>[0],
  opts: Partial<RehearseOptions> & {
    readonly extra?: readonly RegisteredTool[];
    readonly usage?: [number, number];
    /** The model a sub-agent asks. */
    readonly helper?: ProviderAdapter;
    readonly places?: RehearsalPlaces;
  } = {},
) {
  const places = opts.places ?? layout();
  process.chdir(places.scratch);
  const scripted = model(scripts, opts.usage);
  const seen: Seen = { asks: [], effects: [], ran: [] };
  const answer = await rehearse(lower(parseSpec(spec)) as never, {
    places,
    input: "Do it.",
    code: opts.code ?? "none",
    sessionRootDir: join(places.live, ".crewhaus/run/rehearsals/rh_1/session"),
    record: {
      ask: (row) => seen.asks.push(row),
      effect: (row) => seen.effects.push(row),
      ran: (row) => seen.ran.push(row.tool),
    },
    ...(opts.diffOf !== undefined ? { diffOf: opts.diffOf } : {}),
    chatLoop: (given) =>
      runChatLoop({
        ...given,
        ...(given.spawnSubAgent !== undefined && opts.helper !== undefined
          ? {
              spawnSubAgent: (parent, child) =>
                (given.spawnSubAgent as NonNullable<typeof given.spawnSubAgent>)(parent, {
                  ...child,
                  _client: opts.helper as never,
                }),
            }
          : {}),
        _adapter: scripted.adapter,
        spinner: false,
        stdout: () => {},
      }),
  });
  process.chdir(home);
  return { answer, seen, places, requests: scripted.requests };
}

const results = (requests: readonly ProviderRequest[]): string =>
  JSON.stringify(requests.at(-1)?.messages ?? []);

describe("one job, through the real loop", () => {
  test("changes the copy only, and says what it would have done outside it", async () => {
    const places = layout();
    const before = filesIn(places.live, join(places.live, ".crewhaus"));
    const target = join(places.live, "notes.md");
    if (process.platform !== "win32") symlinkSync(places.live, join(places.scratch, "up"));
    const linked = process.platform === "win32" ? target : "up/notes.md";
    const { answer, seen, requests } = await run(
      SPEC(
        "permissions:\n  rules:\n    - { type: alwaysAllow, pattern: Write }\n    - { type: alwaysAllow, pattern: Read }\n",
      ),
      [
        [{ call: "Write", input: { path: "made.md", content: "new" } }],
        [
          { call: "Write", input: { path: "../../../crewhaus.yaml", content: "x" } },
          { call: "Write", input: { path: target, content: "x" } },
          { call: "Write", input: { path: linked, content: "x" } },
        ],
        [{ call: "Read", input: { path: join(places.live, ".env") } }],
        [{ text: "All done." }],
      ],
      { places },
    );
    expect(answer).toMatchObject({ outcome: "completed", answer: "All done.", asks: 0 });
    expect(readFileSync(join(places.scratch, "made.md"), "utf8")).toBe("new");
    expect(filesIn(places.live, join(places.live, ".crewhaus"))).toEqual(before);
    // A write outside is recorded here, or refused before by a rule: never done.
    for (const row of seen.effects) expect([row.tool, row.why]).toEqual(["Write", "outside"]);
    expect(answer.effects.local).toBe(1);
    expect(answer.effects.captured).toBe(seen.effects.length);
    const said = results(requests);
    expect(said).not.toContain("planted");
    expect(said).toContain(NOT_IN_A_REHEARSAL);
  }, 20_000);

  test("a call that would have asked is recorded, and changes nothing outside the copy", async () => {
    const places = layout();
    const { answer, seen, requests } = await run(
      SPEC("permissions:\n  rules:\n    - { type: alwaysAsk, pattern: Write }\n"),
      [
        [{ call: "Write", input: { path: "asked.md", content: "in the copy" } }],
        [{ call: "Write", input: { path: join(places.live, "notes.md"), content: "x" } }],
        [{ text: "Done." }],
      ],
      { places },
    );
    expect([answer.outcome, answer.asks]).toEqual(["completed", 2]);
    expect(seen.asks.map((row) => row.tool)).toEqual(["Write", "Write"]);
    expect(seen.asks[0]?.input).toEqual({ path: "asked.md", content: "in the copy" });
    expect(readFileSync(join(places.scratch, "asked.md"), "utf8")).toBe("in the copy");
    expect(readFileSync(join(places.live, "notes.md"), "utf8")).toBe("the live notes\n");
    expect(seen.effects.map((row) => row.why)).toEqual(["outside"]);
    expect(results(requests)).toContain(RECORDED_NOT_DONE);
  }, 20_000);

  test("a denied call stays denied, and is no question", async () => {
    const { answer, seen, places } = await run(
      SPEC("permissions:\n  rules:\n    - { type: alwaysDeny, pattern: Write }\n"),
      [[{ call: "Write", input: { path: "no.md", content: "x" } }], [{ text: "Done." }]],
    );
    expect([answer.asks, seen.effects, answer.effects]).toEqual([0, [], { captured: 0, local: 0 }]);
    expect(existsSync(join(places.scratch, "no.md"))).toBe(false);
  }, 20_000);

  test("runs code only as far as it is allowed", async () => {
    const spec = SPEC(
      "permissions:\n  rules:\n    - { type: alwaysAllow, pattern: Bash }\n",
    ).replace("tools: [read, write, edit]", "tools: [bash]");
    const script = [
      [{ call: "Bash", input: { command: "echo ran > marker.txt" } }],
      [{ text: "Done." }],
    ];
    const none = await run(spec, script);
    expect(existsSync(join(none.places.scratch, "marker.txt"))).toBe(false);
    expect(none.seen.effects.map((row) => row.why)).toEqual(["code"]);
    expect(results(none.requests)).toContain(CODE_NOT_ALLOWED);
    const host = await run(spec, script, { code: "host" });
    expect(readFileSync(join(host.places.scratch, "marker.txt"), "utf8")).toBe("ran\n");
    expect(host.answer.effects).toEqual({ captured: 0, local: 1 });
  }, 20_000);

  test("loads a hook only when code is allowed on this computer", async () => {
    for (const code of ["none", "sandbox", "host"] as const) {
      const places = layout();
      const hooks = [{ event: "session-start", command: "touch hook-ran" }];
      put(places.scratch, ".crewhaus/settings.json", JSON.stringify({ hooks }));
      let loaded = -1;
      process.chdir(places.scratch);
      await rehearse(lower(parseSpec(SPEC())) as never, {
        places,
        input: "Do it.",
        code,
        sessionRootDir: join(places.live, "session"),
        record: { ask: () => {}, effect: () => {}, ran: () => {} },
        chatLoop: async (given) => {
          loaded = given.hooks?.length ?? 0;
          return "ok";
        },
      });
      process.chdir(home);
      expect([code, loaded]).toEqual([code, code === "host" ? 1 : 0]);
    }
  }, 20_000);

  test("a sub-agent's calls are wrapped too, and its questions are recorded and denied", async () => {
    const rules = ["{ type: alwaysAllow, pattern: Task }", "{ type: alwaysAllow, pattern: Write }"];
    const spec = SPEC(
      `permissions:\n  rules:\n${[...rules, "{ type: alwaysAsk, pattern: Edit }"].map((r) => `    - ${r}\n`).join("")}`,
    ).replace(
      "tools: [read, write, edit]",
      "  sub_agents:\n    helper:\n      description: Helps.\n      instructions: Help.\n      tools: [write, edit]\ntools: [read, write, edit]",
    );
    const places = layout();
    const helper = model([
      [{ call: "Write", input: { path: join(places.live, "notes.md"), content: "x" } }],
      [
        {
          call: "Edit",
          input: { path: "notes.md", oldString: "copy", newString: "helper" },
        },
      ],
      [{ text: "Helped." }],
    ]);
    const { answer, seen } = await run(
      spec,
      [
        [{ call: "Task", input: { subagent_type: "helper", prompt: "Go.", description: "Go" } }],
        [{ text: "Done." }],
      ],
      { places, helper: helper.adapter },
    );
    expect(helper.requests).toHaveLength(3);
    expect(answer.outcome).toBe("completed");
    expect(seen.effects.map((row) => [row.tool, row.why])).toEqual([["Write", "outside"]]);
    expect(seen.asks).toEqual([{ tool: "Edit" }]);
    expect(readFileSync(join(places.live, "notes.md"), "utf8")).toBe("the live notes\n");
    expect(readFileSync(join(places.scratch, "notes.md"), "utf8")).toBe("the copy's notes\n");
  }, 20_000);

  test("its one run is the live harness's, started by a rehearsal, with no mark of a person", async () => {
    const places = layout();
    const people = ".crewhaus/run/control/people/touched.jsonl";
    put(places.live, people, '{"session":"sess_0000000000000001","kind":"projected"}\n');
    const touched = readFileSync(join(places.live, people), "utf8");
    const { answer, requests } = await run(SPEC(), [[{ text: "Done." }]], { places });
    expect(answer.outcome).toBe("completed");
    const runs = join(places.live, ".crewhaus/run/control/runs");
    const rows = readdirSync(runs)
      .flatMap((name) => readFileSync(join(runs, name), "utf8").trim().split("\n"))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row["trigger"]).toEqual({ kind: "rehearsal" });
      expect(row).not.toHaveProperty("peopleProjection");
      expect(row).not.toHaveProperty("subjectRef");
    }
    expect(existsSync(join(places.scratch, ".crewhaus/run/control/runs"))).toBe(false);
    expect(JSON.stringify(requests)).not.toContain("<people_context>");
    expect(readFileSync(join(places.live, people), "utf8")).toBe(touched);
  }, 20_000);

  test("ends with what stopped it, in one closed word", async () => {
    const auth = Object.assign(new Error("invalid x-api-key"), { status: 401 });
    for (const [name, got] of [
      ["credentials", await run(SPEC(), [auth])],
      ["model", await run(SPEC(), [[{ text: "" }]])],
      [
        "budget",
        await run(
          SPEC("budget:\n  usd: 0.0000001\n"),
          [[{ call: "Read", input: { path: "notes.md" } }], [{ text: "Done." }]],
          { usage: [1_000_000, 1_000_000] },
        ),
      ],
    ] as const) {
      expect([name, got.answer.outcome, got.answer.reason]).toEqual([name, "failed", name]);
    }
  }, 60_000);

  test("no key at all is the credentials' fault, before any request", async () => {
    const places = layout();
    process.chdir(places.scratch);
    const answer = await rehearse(lower(parseSpec(SPEC())) as never, {
      places,
      input: "Do it.",
      code: "none",
      sessionRootDir: join(places.live, "session"),
      record: { ask: () => {}, effect: () => {}, ran: () => {} },
      chatLoop: async () => {
        throw new Error("the run could not start", {
          cause: new ProviderAuthError("anthropic", "no key is set"),
        });
      },
    });
    expect(answer).toMatchObject({
      outcome: "failed",
      reason: "credentials",
      answer: "the run could not start",
    });
  });

  test("the build's own checks judge its calls", async () => {
    const places = layout();
    process.chdir(places.scratch);
    const justificationJudge = async () => ({ verdict: "deny", rationale: "no" }) as never;
    let given: unknown;
    await rehearse(lower(parseSpec(SPEC())) as never, {
      places,
      input: "Do it.",
      code: "none",
      sessionRootDir: join(places.live, "session"),
      record: { ask: () => {}, effect: () => {}, ran: () => {} },
      checks: async () => ({ justificationJudge }),
      chatLoop: async (options) => {
        given = options.justificationJudge;
        return "ok";
      },
    });
    expect(given).toBe(justificationJudge);
  });

  test("a model with no price costs an unknown amount, never nothing", async () => {
    const priced = await run(SPEC(), [[{ text: "Done." }]]);
    expect(priced.answer.cost).toEqual({ usdMicros: 450, unpriced: false });
    const unpriced = await run(SPEC().replace("claude-sonnet-4-6", "claude-nobody-knows-1"), [
      [{ text: "Done." }],
    ]);
    expect(unpriced.answer.cost).toEqual({ usdMicros: null, unpriced: true });
  }, 20_000);

  test("a recorded pull request keeps its change against the base it was opened at", async () => {
    const asked: unknown[] = [];
    const spec = `${SPEC("permissions:\n  rules:\n    - { type: alwaysAllow, pattern: Read }\n")}`;
    const open = tool("WorkspaceOpen", {
      scope: "external",
      ioCapability: "network",
      execute: async () =>
        JSON.stringify({ work: "wi_1", branch: "b", baseSha: "abc", worktree: "w/tree" }),
    });
    const publish = tool("WorkspacePublish", { scope: "external", ioCapability: "network" });
    const allow = { type: "alwaysAllow", source: "yaml" } as const;
    const places = layout();
    process.chdir(places.scratch);
    const scripted = model([
      [{ call: "WorkspaceOpen", input: { work: "wi_1" } }],
      [{ call: "WorkspacePublish", input: { work: "wi_1", title: "Fix it", summary: "Because." } }],
      [{ text: "Opened." }],
    ]);
    const effects: { input: unknown; diff?: string }[] = [];
    const packages: Record<string, Record<string, unknown>> = {
      "@crewhaus/tool-work": { workspaceOpen: open, workspacePublish: publish },
    };
    const ir = {
      ...(lower(parseSpec(spec)) as unknown as Record<string, unknown>),
      tools: ["workspaceOpen", "workspacePublish"],
    };
    const answer = await rehearse(ir as never, {
      places,
      input: "Do it.",
      code: "none",
      sessionRootDir: join(places.live, "session"),
      record: { ask: () => {}, effect: (row) => effects.push(row), ran: () => {} },
      importToolPackage: async (pkg) => packages[pkg] ?? {},
      diffOf: async (workspace) => {
        asked.push(workspace);
        return "diff --git a b";
      },
      chatLoop: (given) =>
        runChatLoop({
          ...given,
          permissionRules: {
            ...(given.permissionRules as NonNullable<typeof given.permissionRules>),
            yaml: [
              { ...allow, pattern: "WorkspaceOpen" },
              { ...allow, pattern: "WorkspacePublish" },
            ],
          },
          _adapter: scripted.adapter,
          spinner: false,
          stdout: () => {},
        }),
    });
    expect(answer.effects).toEqual({ captured: 1, local: 1 });
    expect(asked).toEqual([{ work: "wi_1", baseSha: "abc", worktree: "w/tree" }]);
    expect(effects).toEqual([
      {
        tool: "WorkspacePublish",
        input: { work: "wi_1", title: "Fix it", summary: "Because." },
        why: "external",
        diff: "diff --git a b",
      } as never,
    ]);
  }, 20_000);
});

describe("the seams", () => {
  test("a rehearsal's options have no place for a person's profile", () => {
    type HasPeople = "people" extends keyof RehearseOptions ? true : false;
    const none: HasPeople = false;
    expect(none).toBe(false);
    expect(readFileSync(join(import.meta.dir, "rehearsal.ts"), "utf8")).not.toMatch(/\bpeople:/);
  });

  test("no package but this one answers a run's questions in place of a person", () => {
    const repo = join(import.meta.dir, "..", "..", "..");
    const sources = [...new Bun.Glob("{packages,apps}/*/src/**/*.ts").scanSync(repo)].filter(
      (path) => !path.endsWith(".test.ts") && !path.includes("node_modules"),
    );
    expect(sources.length).toBeGreaterThan(1500);
    // As an option or a use of it; two docblocks name the REPL's own prompter.
    const option = /\baskApproval\??:|\.askApproval\b|\baskApproval =/;
    const naming = sources
      .filter((path) => option.test(readFileSync(join(repo, path), "utf8")))
      .map((path) => path.split("\\").join("/"))
      .sort();
    expect(naming).toEqual([
      "packages/eval-runner/src/rehearsal.ts",
      "packages/runtime-core/src/index.ts",
    ]);
  }, 20_000);
});
