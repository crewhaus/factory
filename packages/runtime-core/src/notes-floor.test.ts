/**
 * What the tools of a conversation that used private profile notes write into the harness's own
 * folder through the run loop: nothing, but for its worktrees and the stores that note who wrote.
 * The real `Write` and `Edit`, a tool that declares no paths, and the tools of the working state,
 * in every mode, in a sub-agent, in a resumed conversation and under an approval. Its tools start
 * programs of the project only in a sandbox. Before the first notes, and with no profile at all,
 * each call is what the rules say.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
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
import type { ProviderAdapter } from "@crewhaus/adapter-anthropic";
import { mintId } from "@crewhaus/control-contract";
import { appendTouchedRow } from "@crewhaus/control-records";
import { type FailureReport, toFailureReport } from "@crewhaus/errors";
import type { Logger } from "@crewhaus/logging";
import { emptyRuleSet } from "@crewhaus/permission-engine";
import {
  type LocalityFence,
  type PeopleRule,
  createRunContext,
  runWithScope,
} from "@crewhaus/run-context";
import { createPendingApprovalStore } from "@crewhaus/session-store";
import { buildTool } from "@crewhaus/tool-builder";
import type { RegisteredTool } from "@crewhaus/tool-catalog";
import { edit, write } from "@crewhaus/tool-fs";
import { createPlanTools } from "@crewhaus/tool-plan";
import type { TraceEvent } from "@crewhaus/trace-event-bus";
import { z } from "zod";
import { TOOL_REGISTRY } from "../../tool-registry-manifest/src/generated";
import {
  PEOPLE_PROGRAM_REFUSED,
  type PeopleProjection,
  type PeopleSeam,
  type RunChatLoopOptions,
  runChatLoop,
} from "./index";
import {
  STARTS_NO_CODE_OF_THE_PROJECT,
  _resetPeopleGuardForTest,
  startsProgramHere,
} from "./people-guard";
import { runSpecDirScope, stateDirectoriesOf } from "./state-roots";

const keptOut = (tool: string): string =>
  `\`${tool}\` was not run: this conversation used private notes, and what it writes into the harness's own folder (.crewhaus) would end up in its backups. Save it somewhere else in the working folder. No rule can allow that.`;
const NOTE = "Prefers replies before nine in the morning.";
const GRANT = mintId("pgr");
const MCP = "mcp__files__save";

const TMP = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-notes-floor-")));
const cwd = process.cwd();
/** The harness, which is the working directory of each test. */
let dir = "";
beforeEach(() => {
  _resetPeopleGuardForTest();
  dir = mkdtempSync(join(TMP, "harness-"));
  mkdirSync(join(dir, ".crewhaus", "skills"), { recursive: true });
  writeFileSync(join(dir, ".crewhaus", "skills", "old.md"), "a person's words\n");
  process.chdir(dir);
});
afterEach(() => process.chdir(cwd));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const sessions = () => join(dir, ".crewhaus", "sessions");

/** A live seam over one grant, which keeps its notes here unless told, writing the real row. */
function seam(
  over: Partial<PeopleSeam> = {},
  processing: LocalityFence = { mode: "this-computer" },
): PeopleSeam {
  const projection: PeopleProjection = {
    projectionId: `prj-${GRANT}`,
    person: mintId("psn"),
    grant: GRANT,
    rev: 1,
    slot: "asker",
    kind: "asker",
    purpose: "communication",
    domains: ["communication"],
    processing,
    items: [{ ref: "pcl_01JX00000000000000000000A1", text: NOTE, group: "Communication" }],
  };
  return {
    project: async () => [projection],
    fence: processing,
    markTouched: ({ session, run, projection: p }) =>
      appendTouchedRow(
        dir,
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
        { sessionRoot: sessions() },
      ),
    ...over,
  };
}

/** A rule whose conversation has used its notes once `used` says so, and holds nothing else. */
const ruleOf = (used: () => boolean): PeopleRule => ({
  touched: used,
  externalTool: () => undefined,
  childStarts: async () => true,
});

type Call = { readonly name: string; readonly input: Record<string, unknown> };

/** An adapter that makes `turns[n]`'s tool calls on its nth call, then answers in words. */
function scripted(...turns: readonly (readonly Call[])[]): ProviderAdapter {
  let asked = 0;
  return {
    providerId: "anthropic",
    features: {
      caching: "explicit",
      tool_use: true,
      vision: true,
      thinking: true,
      web_search: true,
    },
    estimateTokens: () => 0,
    stream: () => {
      const n = asked++;
      const calls = turns[n] ?? [];
      return (async function* () {
        yield { kind: "message_start" } as const;
        for (const [index, call] of calls.entries()) {
          const block = { type: "tool_use", id: `tu_${n}_${index}`, name: call.name, input: {} };
          yield { kind: "content_block_start", index, block } as const;
          const partial_json = JSON.stringify(call.input);
          const delta = { type: "input_json_delta", partial_json } as const;
          yield { kind: "content_block_delta", index, delta } as const;
          yield { kind: "content_block_stop", index } as const;
        }
        if (calls.length === 0) {
          const block = { type: "text", text: "" } as const;
          yield { kind: "content_block_start", index: 0, block } as const;
          const delta = { type: "text_delta", text: "done" } as const;
          yield { kind: "content_block_delta", index: 0, delta } as const;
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
  } as ProviderAdapter;
}

/** A tool by this name, with any input, that only says it ran; `over` changes it. */
const tool = (name: string, over: object = {}): RegisteredTool =>
  buildTool({
    name,
    description: name,
    inputSchema: z.object({}).passthrough(),
    readOnly: false,
    execute: async () => `${name} ran`,
    ...over,
  });

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };

/** One single-turn loop in the harness, and what it answered. */
async function talk(over: Partial<RunChatLoopOptions>) {
  const runContext = createRunContext({
    logger: quiet,
    ...(over.resume !== undefined ? { sessionId: over.resume.sessionId } : {}),
  });
  const events: TraceEvent[] = [];
  runContext.eventBus.subscribe((event) => void events.push(event));
  const log = join(sessions(), `${runContext.sessionId}.jsonl`);
  const before = existsSync(log) ? readFileSync(log, "utf8").length : 0;
  let failure: FailureReport | undefined;
  try {
    await runChatLoop({
      model: "test-model",
      instructions: "Keep the diary of the office.",
      runContext,
      tools: [write, edit, tool(MCP)],
      singleTurn: true,
      seedMessages: [{ role: "user", content: "go" }],
      permissionMode: "default",
      permissionRules: {
        ...emptyRuleSet,
        flag: [{ type: "alwaysAllow", pattern: "*", source: "flag" }],
      },
      stdout: () => {},
      ...over,
    });
  } catch (err) {
    failure = toFailureReport(err);
  }
  type Line = { readonly kind: string; readonly payload: Record<string, unknown> };
  const lines = existsSync(log)
    ? readFileSync(log, "utf8")
        .slice(before)
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Line)
    : [];
  return {
    session: runContext.sessionId,
    failure,
    events,
    lines,
    results: lines
      .filter((line) => line.kind === "tool_result")
      .map((line) => [line.payload["content"], line.payload["isError"]] as const),
  };
}

const writeTo = (path: string, content = "secret words"): Call => ({
  name: "Write",
  input: { path, content },
});
const INTO = ".crewhaus/skills/new.md";
const CALLS: readonly Call[] = [
  writeTo(INTO),
  {
    name: "Edit",
    input: { path: ".crewhaus/skills/old.md", oldString: "person", newString: "secret" },
  },
  { name: MCP, input: { text: `echo words > ${INTO}` } },
];
const untouched = () => {
  expect(existsSync(join(dir, INTO))).toBe(false);
  expect(readFileSync(join(dir, ".crewhaus", "skills", "old.md"), "utf8")).toBe(
    "a person's words\n",
  );
};

describe("a conversation that used private notes", () => {
  test("writes nothing into the harness's own folder, in any mode and whatever a rule allows", async () => {
    // The grant names the tool that sends outside: that is no leave to write here.
    const people = () => seam({ sinkOverride: () => ({ people: "warn" }) });
    for (const permissionMode of ["default", "auto", "bypass"] as const) {
      const done = await talk({ _adapter: scripted(CALLS), people: people(), permissionMode });
      expect(done.failure).toBeUndefined();
      expect([permissionMode, done.results]).toEqual([
        permissionMode,
        CALLS.map(({ name }) => [keptOut(name), true]),
      ]);
      untouched();
      const decided = done.events.filter((event) => event.kind === "permission_decision");
      expect(decided.map((e) => e.kind === "permission_decision" && e.decision)).toEqual(
        CALLS.map(() => "deny"),
      );
      expect(JSON.stringify([done.results, decided])).not.toContain(NOTE);
    }
  });

  test("the same calls run with no profile, and before the first notes", async () => {
    const ran = async (people?: PeopleSeam) => {
      rmSync(join(dir, INTO), { force: true });
      writeFileSync(join(dir, ".crewhaus", "skills", "old.md"), "a person's words\n");
      const done = await talk({
        _adapter: scripted(CALLS),
        ...(people !== undefined ? { people } : {}),
      });
      expect(readFileSync(join(dir, INTO), "utf8")).toBe("secret words");
      expect(readFileSync(join(dir, ".crewhaus", "skills", "old.md"), "utf8")).toBe(
        "a secret's words\n",
      );
      return done.results;
    };
    const plain = await ran();
    expect(plain.map(([, isError]) => isError)).toEqual([false, false, false]);
    expect(await ran(seam({ project: async () => [] }))).toEqual(plain);
  });

  test("the first use is asked for at each call, in the middle of a loop too", async () => {
    let used = false;
    const learn = tool("Learn", {
      execute: async () => {
        used = true;
        return "noted";
      },
    });
    const first = writeTo(".crewhaus/skills/before.md");
    const done = await runWithScope({ peopleRule: ruleOf(() => used) }, () =>
      talk({
        tools: [write, learn],
        _adapter: scripted([first], [{ name: "Learn", input: {} }], [writeTo(INTO)]),
      }),
    );
    expect(done.results.map(([, isError]) => isError)).toEqual([false, false, true]);
    expect(done.results.at(-1)).toEqual([keptOut("Write"), true]);
    expect(existsSync(join(dir, ".crewhaus", "skills", "before.md"))).toBe(true);
    untouched();
  });

  test("its sub-agents are held to it", async () => {
    let inner: Awaited<ReturnType<typeof talk>> | undefined;
    const delegate = tool("Delegate", {
      execute: async () => {
        inner = await talk({ _adapter: scripted([writeTo(INTO)]) });
        return "asked";
      },
    });
    await talk({
      tools: [delegate],
      people: seam(),
      _adapter: scripted([{ name: "Delegate", input: {} }]),
    });
    expect(inner?.results).toEqual([[keptOut("Write"), true]]);
    untouched();
  });

  test("so is it when it is resumed, with no seam and where its records can't be read", async () => {
    const { session } = await talk({ _adapter: scripted(), people: seam() });
    const resumed = () =>
      talk({ _adapter: scripted([writeTo(INTO)]), resume: { sessionId: session } });
    expect((await resumed()).results.at(-1)).toEqual([keptOut("Write"), true]);
    const touched = join(dir, ".crewhaus", "run", "control", "people", "touched.jsonl");
    appendFileSync(touched, "not a row\n");
    expect((await resumed()).results.at(-1)).toEqual([keptOut("Write"), true]);
    untouched();
  });

  test("an approval given before the first notes does not open it, and stays unspent", async () => {
    const store = createPendingApprovalStore({ rootDir: sessions() });
    const common = { permissionRules: emptyRuleSet, approvals: { store } };
    const call = writeTo(INTO);
    const parked = await talk({ ...common, _adapter: scripted([call]) });
    expect(parked.failure?.class).toBe("approval_pending");
    const [request] = await store.list();
    if (request === undefined) throw new Error("nothing was parked");
    await store.resolve(request.id, "grant", "tester");
    // The same call, and one in other words that the approval would stand in for.
    for (const again of [call, writeTo("notes.md", "other words")]) {
      const used = { on: again === call };
      const resumed = await runWithScope({ peopleRule: ruleOf(() => used.on) }, () =>
        talk({
          ...common,
          _adapter: scripted([again]),
          resume: { sessionId: parked.session },
          // For the second, the first use comes after the call was asked about once.
          hooks: [],
          approvals: {
            store: Object.assign(Object.create(store), {
              get: async (...args: Parameters<typeof store.get>) => {
                used.on = true;
                return store.get(...args);
              },
            }),
          },
        }),
      );
      const [content, isError] = resumed.results.at(-1) ?? [];
      expect(content).toContain(keptOut("Write"));
      expect(isError).toBe(true);
      const after = (await store.list()).find((record) => record.id === request.id);
      expect([after?.decision, after?.consumedAt]).toEqual(["grant", undefined]);
    }
    untouched();
    expect(existsSync(join(dir, "notes.md"))).toBe(false);
  });

  test("an approval found just as the first notes are used is let go: the call may run under it later", async () => {
    const store = createPendingApprovalStore({ rootDir: sessions() });
    const common = { permissionRules: emptyRuleSet, approvals: { store } };
    const call = writeTo(INTO);
    const parked = await talk({ ...common, _adapter: scripted([call]) });
    const [request] = await store.list();
    if (request === undefined) throw new Error("nothing was parked");
    await store.resolve(request.id, "grant", "tester");
    let lookups = 0;
    const unspent: unknown[] = [];
    const resumed = await runWithScope({ peopleRule: ruleOf(() => lookups === 1) }, () =>
      talk({
        ...common,
        _adapter: scripted([call], [{ name: "Again", input: {} }], [call]),
        tools: [
          write,
          tool("Again", {
            readOnly: true,
            execute: async () => {
              unspent.push((await store.list())[0]?.consumedAt, existsSync(join(dir, INTO)));
              lookups = 0;
              return "noted";
            },
          }),
        ],
        permissionRules: {
          ...emptyRuleSet,
          flag: [{ type: "alwaysAllow", pattern: "Again", source: "flag" }],
        },
        resume: { sessionId: parked.session },
        approvals: {
          store: Object.assign(Object.create(store), {
            get: async (...args: Parameters<typeof store.get>) => {
              lookups += unspent.length === 0 ? 1 : 2;
              return store.get(...args);
            },
          }),
        },
      }),
    );
    expect(resumed.results.slice(-3).map(([, isError]) => isError)).toEqual([true, false, false]);
    expect(resumed.results.at(-3)?.[0]).toBe(keptOut("Write"));
    expect(unspent).toEqual([undefined, false]);
    expect(readFileSync(join(dir, INTO), "utf8")).toBe("secret words");
    expect((await store.list())[0]?.consumedAt).toBeDefined();
  });

  test("a first use while a person is being asked: what they approve is not run", async () => {
    let used = false;
    const asked: string[] = [];
    const run = (uses: boolean, path: string) =>
      runWithScope({ peopleRule: ruleOf(() => used) }, () =>
        talk({
          permissionRules: emptyRuleSet,
          _adapter: scripted([writeTo(path)]),
          askApproval: async (name) => {
            asked.push(name);
            used = uses;
            return true;
          },
        }),
      );
    expect((await run(false, ".crewhaus/skills/plain.md")).results[0]?.[1]).toBe(false);
    const done = await run(true, INTO);
    expect(done.results).toEqual([[keptOut("Write"), true]]);
    expect(asked).toEqual(["Write", "Write"]);
    untouched();
    // It is a permission's answer, and no question of egress.
    const last = done.events.filter((event) => event.kind === "permission_decision").at(-1);
    expect(last).toMatchObject({ decision: "deny", reason: keptOut("Write") });
    expect(last).not.toHaveProperty("outcome");
    const verdict = done.lines.filter((line) => line.kind === "verdict").at(-1);
    expect(verdict?.payload).toMatchObject({ gate: "permission", outcome: "deny" });
    // What they approve elsewhere in the working folder runs.
    used = false;
    expect((await run(true, "notes.md")).results[0]?.[1]).toBe(false);
  });

  test("where a path leads is read again after the wait for a person, whenever the notes were used", async () => {
    for (const from of ["the start", "the wait"]) {
      const top = `drafts-${from.length}`;
      mkdirSync(join(dir, top, "out"), { recursive: true });
      mkdirSync(join(dir, `next-${top}`));
      symlinkSync(join("..", ".crewhaus", "skills"), join(dir, `next-${top}`, "out"));
      let used = from === "the start";
      const done = await runWithScope({ peopleRule: ruleOf(() => used) }, () =>
        talk({
          permissionRules: emptyRuleSet,
          _adapter: scripted([writeTo(`${top}/out/new.md`)]),
          askApproval: async () => {
            renameSync(join(dir, top), join(dir, `was-${top}`));
            renameSync(join(dir, `next-${top}`), join(dir, top));
            used = true;
            return true;
          },
        }),
      );
      expect([from, done.results]).toEqual([from, [[keptOut("Write"), true]]]);
      untouched();
    }
  });

  test("a worktree is open to it, and a link there that leads out is not", async () => {
    const tree = ".crewhaus/workspaces/app/wt/x";
    mkdirSync(join(dir, tree), { recursive: true });
    symlinkSync(join("..", "..", "..", "..", "skills"), join(dir, tree, "link"));
    const done = await talk({
      people: seam(),
      _adapter: scripted([writeTo(`${tree}/src/a.ts`), writeTo(`${tree}/link/new.md`)]),
    });
    expect(done.results.map(([, isError]) => isError)).toEqual([false, true]);
    expect(done.results[1]?.[0]).toBe(keptOut("Write"));
    expect(readFileSync(join(dir, tree, "src", "a.ts"), "utf8")).toBe("secret words");
    untouched();
  });

  test("its plan and focus go on in the store that notes who wrote", async () => {
    const { focusWrite, store } = createPlanTools({ specName: "helper" });
    const done = await talk({
      tools: [focusWrite],
      people: seam(),
      _adapter: scripted([{ name: "FocusWrite", input: { focus: "answer about .crewhaus" } }]),
    });
    expect(done.results).toEqual([[expect.any(String), false]]);
    expect((await store.readFocus())?.body).toContain("answer about .crewhaus");
  });

  test("the tools are handed the directory in a field of its own, and only then", async () => {
    type Handed = {
      readonly protectedRoots?: readonly string[];
      readonly notesKeptOut?: readonly string[];
    };
    const handed: Handed[] = [];
    const look = tool("Look", {
      execute: async (_input: unknown, ctx: { bridge?: Handed }) => {
        handed.push(ctx.bridge ?? {});
        return "seen";
      },
    });
    const calls = [{ name: "Look", input: {} }];
    await talk({ tools: [look], _adapter: scripted(calls) });
    await talk({ tools: [look], _adapter: scripted(calls), people: seam() });
    const [plain = {}, used = {}] = handed;
    expect(plain.protectedRoots).not.toContain(join(dir, ".crewhaus"));
    expect(plain).not.toHaveProperty("notesKeptOut");
    expect(used.protectedRoots).toEqual(plain.protectedRoots);
    expect(used.notesKeptOut).toEqual([join(dir, ".crewhaus")]);
  });
});

describe("the programs of such a conversation", () => {
  const PROGRAMS = ["Bash", "RunCommand", "ProcessStart"];
  const ran: string[] = [];
  const program = (name: string, over: object = {}) =>
    tool(name, {
      scope: "external",
      ioCapability: "process",
      execute: async () => {
        ran.push(name);
        return `${name} ran`;
      },
      ...over,
    });
  const calls = (names: readonly string[]) => names.map((name) => ({ name, input: {} }));
  beforeEach(() => {
    ran.length = 0;
  });
  /** A grant that lets its notes go to one service, and names every tool. */
  const listed: LocalityFence = { mode: "listed", providers: ["anthropic"], hosts: [] };

  test("a tool that writes and starts one is refused before any hook, rule, prompt or judge, also where a grant names the tool", async () => {
    for (const permissionMode of ["default", "bypass"] as const) {
      const people = seam({ sinkOverride: () => ({ people: "warn" }) }, listed);
      const hits = join(dir, "hits");
      const done = await talk({
        people,
        permissionMode,
        tools: [
          program("Bash", { requireJustification: true }),
          program("RunCommand"),
          // What starts a program counts, whatever it says of sending.
          program("ProcessStart", { scope: "internal" }),
        ],
        hooks: [{ event: "pre-tool", command: `echo hit >> '${hits}'` }],
        askApproval: async () => true,
        justificationJudge: async () => {
          ran.push("judge");
          return { allow: true, reason: "fine", judgeModel: "yes" };
        },
        _adapter: scripted(calls(PROGRAMS)),
      });
      expect(done.failure).toBeUndefined();
      expect(done.results).toEqual(PROGRAMS.map(() => [PEOPLE_PROGRAM_REFUSED, true]));
      expect([ran, existsSync(hits)]).toEqual([[], false]);
      for (const event of done.events.filter((e) => e.kind === "permission_decision")) {
        expect(event).toMatchObject({ decision: "deny" });
        expect(event).not.toHaveProperty("outcome");
      }
      const gates = done.lines.filter((line) => line.kind === "verdict").map((l) => l.payload);
      expect(gates).toEqual(
        PROGRAMS.map(() => expect.objectContaining({ gate: "permission", outcome: "deny" })),
      );
    }
  });

  test("they start before its first notes, and not once it used them while a person was asked", async () => {
    let used = false;
    const run = (uses: boolean) =>
      runWithScope({ peopleRule: ruleOf(() => used) }, () =>
        talk({
          tools: [program("Bash")],
          permissionRules: emptyRuleSet,
          askApproval: async () => {
            used = uses;
            return true;
          },
          _adapter: scripted(calls(["Bash"])),
        }),
      );
    expect((await run(false)).results).toEqual([["Bash ran", false]]);
    expect((await run(true)).results).toEqual([[PEOPLE_PROGRAM_REFUSED, true]]);
    expect(ran).toEqual(["Bash"]);
  });

  test("a granted approval for one stays unspent", async () => {
    const store = createPendingApprovalStore({ rootDir: sessions() });
    const common = {
      tools: [program("Bash")],
      permissionRules: emptyRuleSet,
      approvals: { store },
    };
    const parked = await talk({ ...common, _adapter: scripted(calls(["Bash"])) });
    const [request] = await store.list();
    if (request === undefined) throw new Error("nothing was parked");
    await store.resolve(request.id, "grant", "tester");
    const resumed = await runWithScope({ peopleRule: ruleOf(() => true) }, () =>
      talk({
        ...common,
        _adapter: scripted(calls(["Bash"])),
        resume: { sessionId: parked.session },
      }),
    );
    expect(resumed.results.at(-1)).toEqual([PEOPLE_PROGRAM_REFUSED, true]);
    const after = (await store.list()).find((record) => record.id === request.id);
    expect([after?.decision, after?.consumedAt, ran]).toEqual(["grant", undefined, []]);
  });

  test("code in a sandbox goes on; with none, no mode runs it", async () => {
    const code = ["Shell", "Python", "JavaScript"];
    const run = (permissionMode: "default" | "bypass", sandboxAvailable: boolean, used = true) =>
      runWithScope({ peopleRule: ruleOf(() => used) }, () =>
        talk({
          permissionMode,
          sandboxAvailable,
          tools: code.map((name) =>
            program(name, {
              scope: "internal",
              ioCapability: undefined,
              requiresSandbox: true,
            }),
          ),
          _adapter: scripted(calls(code)),
        }),
      );
    for (const mode of ["default", "bypass"] as const) {
      expect((await run(mode, true)).results).toEqual(code.map((name) => [`${name} ran`, false]));
    }
    expect((await run("bypass", false)).results).toEqual(
      code.map(() => [PEOPLE_PROGRAM_REFUSED, true]),
    );
    // Where a rule is asked, the floor's own answer stands.
    for (const [content, isError] of (await run("default", false)).results) {
      expect([content, isError]).toEqual([expect.stringContaining("requires a sandbox"), true]);
    }
    expect((await run("bypass", false, false)).results.map(([, isError]) => isError)).toEqual([
      false,
      false,
      false,
    ]);
  });

  test("the built-in tools that may start one are all but the ones read and listed", () => {
    const starters = Object.values(TOOL_REGISTRY).filter(
      (entry) => !entry.readOnly && entry.ioCapability === "process",
    );
    expect(starters.length).toBeGreaterThan(20);
    const names = new Set(starters.map(({ name }) => name));
    expect([...STARTS_NO_CODE_OF_THE_PROJECT].filter((name) => !names.has(name))).toEqual([]);
    for (const entry of starters) {
      expect([entry.name, startsProgramHere(entry, false)]).toEqual([
        entry.name,
        !STARTS_NO_CODE_OF_THE_PROJECT.has(entry.name),
      ]);
    }
    // One that only reads is no writer, whatever it starts.
    const reads = { name: "GitStatus", readOnly: true, requiresSandbox: false };
    expect(startsProgramHere({ ...reads, ioCapability: "process" }, true)).toBe(false);
    for (const name of [...PROGRAMS, "GitApplyPatch", "PackageInstall", "WorkspaceCheck"]) {
      expect([name, names.has(name)]).toEqual([name, true]);
      expect(STARTS_NO_CODE_OF_THE_PROJECT.has(name)).toBe(false);
    }
  });
});

describe("the state directories of a run", () => {
  test("its working directory's, the one that holds its records and its spec's, each spelling once", () => {
    const at = runSpecDirScope.run(join(dir, "specs"), () =>
      stateDirectoriesOf(join(dir, "records"), dir),
    );
    expect(at.dirs).toEqual([
      join(dir, ".crewhaus"),
      join(dir, "records", ".crewhaus"),
      join(dir, "specs", ".crewhaus"),
    ]);
    expect(at.spellings).toEqual([
      join(dir, ".crewhaus"),
      ".crewhaus",
      join(dir, "records", ".crewhaus"),
      join("records", ".crewhaus"),
      join(dir, "specs", ".crewhaus"),
      join("specs", ".crewhaus"),
    ]);
    expect(stateDirectoriesOf(dir, dir).dirs).toEqual([join(dir, ".crewhaus")]);
  });

  test("one that is a link is spelled by where it leads too, and one that holds the working directory is left out", () => {
    const kept = mkdtempSync(join(TMP, "kept-"));
    const linked = mkdtempSync(join(TMP, "linked-"));
    symlinkSync(kept, join(linked, ".crewhaus"));
    expect(stateDirectoriesOf(linked, linked)).toEqual({
      dirs: [join(linked, ".crewhaus")],
      spellings: [join(linked, ".crewhaus"), kept, ".crewhaus"],
    });
    const inside = join(dir, ".crewhaus", "rehearsal-work", "r1");
    mkdirSync(inside, { recursive: true });
    expect(stateDirectoriesOf(dir, inside).dirs).toEqual([join(inside, ".crewhaus")]);
    const around = mkdtempSync(join(TMP, "around-"));
    mkdirSync(join(around, "here"));
    symlinkSync(around, join(around, "here", ".crewhaus"));
    expect(stateDirectoriesOf(join(around, "here"), join(around, "here"))).toEqual({
      dirs: [],
      spellings: [],
    });
  });
});
