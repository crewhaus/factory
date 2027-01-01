/**
 * A request parked by a conversation that used profile notes carries the mark in both
 * approvals files, and one of any other conversation is written as it is with no mark.
 */
import { afterAll, afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderAdapter } from "@crewhaus/adapter-anthropic";
import { mintId } from "@crewhaus/control-contract";
import {
  append,
  appendTouchedRow,
  recordRunSensitivity,
  runsLedger,
} from "@crewhaus/control-records";
import { emptyRuleSet } from "@crewhaus/permission-engine";
import {
  createRunContext,
  currentPeopleRule,
  mintRunId,
  runWithScope,
} from "@crewhaus/run-context";
import {
  type PendingApproval,
  createPendingApprovalStore,
  foldReadOnly,
} from "@crewhaus/session-store";
import { buildTool } from "@crewhaus/tool-builder";
import { z } from "zod";
import { type PeopleSeam, type RunChatLoopOptions, runChatLoop } from "./index";

const TMP = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-people-parked-")));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));
const JOB_KEYS = ["CREWHAUS_RUN_ID", "CREWHAUS_EXECUTION_ID"] as const;
afterEach(() => {
  setSystemTime();
  for (const key of [...JOB_KEYS, "CREWHAUS_RUN_LEDGER"]) Reflect.deleteProperty(process.env, key);
});

type Harness = { readonly dir: string; readonly sessions: string; readonly touched: string };
function harness(): Harness {
  const dir = mkdtempSync(join(TMP, "harness-"));
  return {
    dir,
    sessions: join(dir, ".crewhaus", "sessions"),
    touched: join(dir, ".crewhaus", "run", "control", "people", "touched.jsonl"),
  };
}

const linesOf = (path: string): string[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "");

/** The two approvals files as written: the requests, and the decision log. */
function written(h: Harness): { requests: string[]; log: string[] } {
  const log = join(h.sessions, "approvals.d", "decisions");
  return {
    requests: linesOf(join(h.sessions, "approvals.jsonl")),
    log: readdirSync(log)
      .filter((name) => name.endsWith(".jsonl"))
      .sort()
      .flatMap((name) => linesOf(join(log, name))),
  };
}

type Call = { readonly name: string; readonly input: Record<string, unknown> };
/** An adapter that makes `turns[n]`'s tool calls on its nth request, then answers in words. */
function scripted(turns: readonly (readonly Call[])[]): ProviderAdapter {
  let at = 0;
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
      const n = at++;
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

/** A call that waits for a person in the default mode, and stays inside. */
const askedTool = (execute: (input: { text: string }) => Promise<string> = async () => "written") =>
  buildTool({
    name: "Write",
    description: "write a line",
    inputSchema: z.object({ text: z.string() }).strict(),
    readOnly: false,
    execute: execute as never,
  });

const ASK: Call = { name: "Write", input: { text: "lunch at noon" } };

/** One single-turn loop in `h`, whose request to write waits for a person. */
async function talk(
  h: Harness,
  over: Partial<RunChatLoopOptions> = {},
  context: Parameters<typeof createRunContext>[0] = {},
) {
  const runContext =
    over.runContext ??
    createRunContext({
      ...(over.resume !== undefined ? { sessionId: over.resume.sessionId } : {}),
      ...context,
    });
  const notified: PendingApproval[] = [];
  let failure: unknown;
  try {
    await runChatLoop({
      model: "test-model",
      instructions: "Keep the diary of the office.",
      runContext,
      sessionRootDir: h.sessions,
      runLedgerDir: h.dir,
      settingsDir: null,
      singleTurn: true,
      seedMessages: [{ role: "user", content: "go" }],
      permissionMode: "default",
      installSigintHandler: false,
      spinner: false,
      stdout: () => {},
      _adapter: scripted([[ASK]]),
      tools: [askedTool()],
      approvals: {
        store: createPendingApprovalStore({ rootDir: h.sessions }),
        notify: async (record) => void notified.push(record),
      },
      ...over,
    });
  } catch (err) {
    failure = err;
  }
  return { session: runContext.sessionId, runId: runContext.runId, notified, failure };
}

/** What the four steps below write, line for line. */
const REQUEST_LINES = [
  '{"id":"appr_first","toolName":"Write","inputHash":"f9ca3c577bbc93c9017a0ae0eaaef6d68996859ac1c4cae97d881e59db16296f","input":{"text":"lunch at noon"},"places":[],"runId":"run_01KBC5HB40000000000000000A","sessionId":"sess_00000000000000a1","surface":"single-turn","createdAt":"2026-12-01T09:00:00.000Z","actionClass":"draft","requiredClass":"operator","binding":{"runId":"run_01KBC5HB40000000000000000A","resumeScope":"session:sess_00000000000000a1","sessionId":"sess_00000000000000a1","resourceRevisionBound":false,"placesDigest":"6b4e65c275c64a8c59b1f450444d8f019590b0eef505de27b4ad3cff3613a640"},"bindingDigest":"2179ca6463b64fa20834534dbfb66e9f8db089e915c69ad756db629599252955"}',
  '{"id":"appr_first","toolName":"Write","inputHash":"f9ca3c577bbc93c9017a0ae0eaaef6d68996859ac1c4cae97d881e59db16296f","input":{"text":"lunch at noon"},"places":[],"runId":"run_01KBC5HB40000000000000000A","sessionId":"sess_00000000000000a1","surface":"single-turn","createdAt":"2026-12-01T09:00:00.000Z","actionClass":"draft","requiredClass":"operator","binding":{"runId":"run_01KBC5HB40000000000000000A","resumeScope":"session:sess_00000000000000a1","sessionId":"sess_00000000000000a1","resourceRevisionBound":false,"placesDigest":"6b4e65c275c64a8c59b1f450444d8f019590b0eef505de27b4ad3cff3613a640"},"bindingDigest":"2179ca6463b64fa20834534dbfb66e9f8db089e915c69ad756db629599252955","supersededBy":"appr_second","supersededReason":"other"}',
  '{"id":"appr_second","toolName":"Write","inputHash":"f9ca3c577bbc93c9017a0ae0eaaef6d68996859ac1c4cae97d881e59db16296f","input":{"text":"lunch at noon"},"places":[],"supersedes":{"id":"appr_first","places":[]},"runId":"run_01KBC5HB40000000000000000A","sessionId":"sess_00000000000000a1","surface":"single-turn","createdAt":"2026-12-01T09:00:00.000Z","requiredClass":"operator","binding":{"runId":"run_01KBC5HB40000000000000000A","resumeScope":"session:sess_00000000000000a1","sessionId":"sess_00000000000000a1","resourceRevisionBound":false,"placesDigest":"6b4e65c275c64a8c59b1f450444d8f019590b0eef505de27b4ad3cff3613a640"},"bindingDigest":"2179ca6463b64fa20834534dbfb66e9f8db089e915c69ad756db629599252955"}',
  '{"id":"appr_second","toolName":"Write","inputHash":"f9ca3c577bbc93c9017a0ae0eaaef6d68996859ac1c4cae97d881e59db16296f","input":{"text":"lunch at noon"},"places":[],"supersedes":{"id":"appr_first","places":[]},"runId":"run_01KBC5HB40000000000000000A","sessionId":"sess_00000000000000a1","surface":"single-turn","createdAt":"2026-12-01T09:00:00.000Z","requiredClass":"operator","binding":{"runId":"run_01KBC5HB40000000000000000A","resumeScope":"session:sess_00000000000000a1","sessionId":"sess_00000000000000a1","resourceRevisionBound":false,"placesDigest":"6b4e65c275c64a8c59b1f450444d8f019590b0eef505de27b4ad3cff3613a640"},"bindingDigest":"2179ca6463b64fa20834534dbfb66e9f8db089e915c69ad756db629599252955","decision":"grant","decidedAt":"2026-12-01T09:00:00.000Z","decidedVia":"cli"}',
];
const LOG_LINES = [
  '{"v":1,"at":"2026-12-01T09:00:00.000Z","event":"park","decision":"appr_first","runId":"run_01KBC5HB40000000000000000A","sessionId":"sess_00000000000000a1","tool":"Write","inputDigest":"37c23bad38610d4c688004761d1a0e25eced6f2a50152b04b54b3ea486e0e485","placesDigest":"6b4e65c275c64a8c59b1f450444d8f019590b0eef505de27b4ad3cff3613a640","bindingDigest":"2179ca6463b64fa20834534dbfb66e9f8db089e915c69ad756db629599252955","surface":"single-turn"}',
  '{"v":1,"at":"2026-12-01T09:00:00.000Z","event":"supersede","decision":"appr_first","runId":"run_01KBC5HB40000000000000000A","sessionId":"sess_00000000000000a1","tool":"Write","inputDigest":"37c23bad38610d4c688004761d1a0e25eced6f2a50152b04b54b3ea486e0e485","placesDigest":"6b4e65c275c64a8c59b1f450444d8f019590b0eef505de27b4ad3cff3613a640","bindingDigest":"2179ca6463b64fa20834534dbfb66e9f8db089e915c69ad756db629599252955","surface":"legacy","reason":"other"}',
  '{"v":1,"at":"2026-12-01T09:00:00.000Z","event":"park","decision":"appr_second","runId":"run_01KBC5HB40000000000000000A","sessionId":"sess_00000000000000a1","tool":"Write","inputDigest":"37c23bad38610d4c688004761d1a0e25eced6f2a50152b04b54b3ea486e0e485","placesDigest":"6b4e65c275c64a8c59b1f450444d8f019590b0eef505de27b4ad3cff3613a640","bindingDigest":"2179ca6463b64fa20834534dbfb66e9f8db089e915c69ad756db629599252955","surface":"single-turn"}',
  '{"v":1,"at":"2026-12-01T09:00:00.000Z","event":"decide","decision":"appr_second","runId":"run_01KBC5HB40000000000000000A","sessionId":"sess_00000000000000a1","tool":"Write","inputDigest":"37c23bad38610d4c688004761d1a0e25eced6f2a50152b04b54b3ea486e0e485","placesDigest":"6b4e65c275c64a8c59b1f450444d8f019590b0eef505de27b4ad3cff3613a640","bindingDigest":"2179ca6463b64fa20834534dbfb66e9f8db089e915c69ad756db629599252955","surface":"cli","choice":"grant"}',
];

const GRANT = mintId("pgr");
/** A live seam over one grant whose notes stay on this computer, writing the real row. */
function seamOver(h: Harness): PeopleSeam {
  return {
    project: async () => [
      {
        projectionId: `prj-${GRANT}`,
        person: mintId("psn"),
        grant: GRANT,
        rev: 1,
        slot: "asker",
        kind: "asker",
        purpose: "communication",
        domains: ["communication"],
        processing: { mode: "this-computer" },
        items: [
          {
            ref: "pcl_01JX00000000000000000000A1",
            text: "Prefers replies before nine in the morning.",
            group: "Communication",
          },
        ],
      },
    ],
    fence: { mode: "this-computer" },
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
  };
}

type Line = Readonly<Record<string, unknown>>;
const parsed = (lines: readonly string[]): Line[] => lines.map((line) => JSON.parse(line) as Line);

/** The one request of `h` is marked in its line, in its `park` line, and as it was told. */
function expectMarked(h: Harness, notified: readonly PendingApproval[]): string {
  const { requests, log } = written(h);
  expect(parsed(requests)).toMatchObject([{ toolName: "Write", sensitivity: "people" }]);
  expect(parsed(log)).toMatchObject([{ event: "park", sensitivity: "people" }]);
  expect(Object.keys(parsed(log)[0] as Line).at(-1)).toBe("sensitivity");
  expect(notified).toMatchObject([{ toolName: "Write", sensitivity: "people" }]);
  return parsed(requests)[0]?.["id"] as string;
}

describe("a request of a conversation that used profile notes", () => {
  test("is marked in both files and as it is told; denied, the resumed run is answered so and the line of the decision is marked", async () => {
    const h = harness();
    const { session, notified } = await talk(h, { people: seamOver(h) });
    const id = expectMarked(h, notified);
    const store = createPendingApprovalStore({ rootDir: h.sessions });
    const answer = await store.decide(
      id,
      { choice: "deny", actor: {}, via: "home" },
      { authorize: async () => ({ ok: true }) },
    );
    expect(answer.outcome).toBe("decided");
    const resumed = await talk(h, { resume: { sessionId: session }, people: seamOver(h) });
    expect([resumed.failure, resumed.notified]).toEqual([undefined, []]);
    const said = linesOf(join(h.sessions, `${session}.jsonl`)).filter((line) =>
      line.includes('"kind":"tool_result"'),
    );
    expect(said.join("")).toContain(`approval ${id} was denied`);
    expect(foldReadOnly(h.sessions).records).toMatchObject([
      { id, decision: "deny", sensitivity: "people" },
    ]);
    expect(parsed(written(h).log)).toMatchObject([
      { event: "park" },
      { event: "decide", choice: "deny", sensitivity: "people" },
    ]);
  });

  test("is marked when a sub-agent of that conversation parks it", async () => {
    const h = harness();
    let child: Awaited<ReturnType<typeof talk>> | undefined;
    const delegate = buildTool({
      name: "Delegate",
      description: "hand work on",
      inputSchema: z.object({}).strict(),
      readOnly: true,
      execute: async () => {
        const [session, run] = ["sess_00000000000000c1", mintRunId()];
        expect(await currentPeopleRule()?.childStarts({ session, run })).toBe(true);
        child = await talk(h, {}, { sessionId: session, runId: run });
        return "handed on";
      },
    });
    const parent = await talk(h, {
      people: seamOver(h),
      tools: [delegate],
      permissionRules: {
        ...emptyRuleSet,
        yaml: [{ type: "alwaysAllow", pattern: "Delegate", source: "yaml" }],
      },
      _adapter: scripted([[{ name: "Delegate", input: {} }]]),
    });
    expect(parent.failure).toBeUndefined();
    expectMarked(h, child?.notified ?? []);
    expect(foldReadOnly(h.sessions).records[0]?.sessionId).toBe("sess_00000000000000c1");
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "is marked in a resumed conversation while the people records can't be read",
    async () => {
      const h = harness();
      const { session } = await talk(h, { _adapter: scripted([]) });
      await talk(h, { _adapter: scripted([]), people: seamOver(h) });
      chmodSync(h.touched, 0o000);
      try {
        const { notified } = await talk(h, { resume: { sessionId: session } });
        expectMarked(h, notified);
      } finally {
        chmodSync(h.touched, 0o600);
      }
    },
  );
});

describe("a request asked again once its conversation has used notes", () => {
  test("gains the mark in one line, with no line in the decision log; asked a third time it is left as it is", async () => {
    const h = harness();
    const { session } = await talk(h);
    expect(written(h).requests.join("")).not.toContain("sensitivity");
    const again = await talk(h, { resume: { sessionId: session }, people: seamOver(h) });
    const { requests, log } = written(h);
    const [first, second] = parsed(requests);
    expect(requests).toHaveLength(2);
    expect(second).toEqual({ ...first, sensitivity: "people" });
    expect(again.notified).toMatchObject([{ id: first?.["id"], sensitivity: "people" }]);
    expect(parsed(log)).toMatchObject([{ event: "park" }]);
    expect(log.join("")).not.toContain("sensitivity");
    const store = createPendingApprovalStore({ rootDir: h.sessions });
    let writes = 0;
    const counted = Object.assign(Object.create(store) as typeof store, {
      persist: async (record: PendingApproval) => {
        writes += 1;
        await store.persist(record);
      },
    });
    const third = await talk(h, {
      resume: { sessionId: session },
      people: seamOver(h),
      approvals: { store: counted },
    });
    expect(String(third.failure)).toContain(first?.["id"] as string);
    expect(writes).toBe(0);
    // What a run's start folds away is the line before the mark.
    expect(parsed(written(h).requests)).toEqual([second as Line]);
    expect(written(h).log).toEqual(log);
  });

  test("a request that follows a job's next run is written once, with that run and the mark", async () => {
    const h = harness();
    const [first, second] = [mintRunId(), mintRunId()];
    const inJob = <T>(fn: () => Promise<T>) => runWithScope({ resumeScope: `run:${first}` }, fn);
    const { session } = await inJob(() => talk(h, {}, { runId: first }));
    await inJob(() =>
      talk(h, { resume: { sessionId: session }, people: seamOver(h) }, { runId: second }),
    );
    const [asked, followed, ...more] = parsed(written(h).requests);
    expect(more).toEqual([]);
    expect(asked).toMatchObject({ binding: { runId: first } });
    expect(followed).toMatchObject({
      id: asked?.["id"],
      binding: { runId: second },
      sensitivity: "people",
    });
  });
});

/** What a job's supervisor writes before it starts the job, and hands it. */
function job(h: Harness, more: Readonly<Record<string, unknown>> = {}): string {
  const [root, execution] = [mintRunId(), "run_00000000000000e1"];
  for (const [state, fields] of [
    ["queued", more],
    ["preparing", {}],
  ] as const) {
    const row = { id: root, state, at: new Date().toISOString(), trigger: { kind: "api" } };
    expect(append(runsLedger(h.dir), { ...row, execution, ...fields }).ok).toBe(true);
  }
  process.env["CREWHAUS_RUN_ID"] = root;
  process.env["CREWHAUS_EXECUTION_ID"] = execution;
  return root;
}
const MARK = { peopleProjection: [`home/person/${mintId("psn")}`] };
const WORDS = { name: "Write", input: { text: "what the notes said" } } satisfies Call;
/** What a loop runs with whose one call does `go`, as a tool that starts a sub-agent. */
const handsOn = (go: () => Promise<unknown>): Partial<RunChatLoopOptions> => ({
  tools: [
    buildTool({
      name: "Delegate",
      description: "hand work on",
      inputSchema: z.object({}).strict(),
      readOnly: true,
      execute: async () => {
        await go();
        return "handed on";
      },
    }),
  ],
  permissionRules: {
    ...emptyRuleSet,
    yaml: [{ type: "alwaysAllow", pattern: "Delegate", source: "yaml" }],
  },
  _adapter: scripted([[{ name: "Delegate", input: {} }]]),
});
/** A loop that uses profile notes and asks for nothing. */
const quiet = (h: Harness) => ({ people: seamOver(h), _adapter: scripted([]) });

describe("a request of a loop that used no notes itself", () => {
  test("is marked in a second loop of a conversation that did, with no seam or with one that projects nothing", async () => {
    for (const people of [undefined, { ...seamOver(harness()), project: async () => [] }]) {
      const h = harness();
      const runContext = createRunContext();
      expect((await talk(h, { ...quiet(h), runContext })).failure).toBeUndefined();
      const { notified } = await talk(h, {
        runContext,
        ...(people !== undefined ? { people } : {}),
      });
      expectMarked(h, notified);
    }
  });

  test("is marked in another loop of a job one loop of which used notes", async () => {
    const h = harness();
    const root = job(h);
    const first = await talk(h, quiet(h));
    const second = await talk(h);
    expect(second.session).not.toBe(first.session);
    expectMarked(h, second.notified);
    expect(foldReadOnly(h.sessions).records[0]?.binding?.resumeScope).toBe(`run:${root}`);
  });

  test("is marked in a job started again from the input of a run that read a person's records, and in its sub-agent", async () => {
    const h = harness();
    const source = mintRunId();
    const row = { id: source, state: "queued", at: new Date().toISOString() };
    expect(append(runsLedger(h.dir), { ...row, trigger: { kind: "api" } }).ok).toBe(true);
    job(h, { ...MARK, attemptOf: source });
    expectMarked(h, (await talk(h)).notified);

    const other = harness();
    job(other, MARK);
    const top = createRunContext();
    let child: Awaited<ReturnType<typeof talk>> | undefined;
    const delegate = buildTool({
      name: "Delegate",
      description: "hand work on",
      inputSchema: z.object({}).strict(),
      readOnly: true,
      execute: async () => {
        child = await talk(other, {}, { parent: top.runId });
        return "handed on";
      },
    });
    await talk(other, {
      runContext: top,
      tools: [delegate],
      permissionRules: {
        ...emptyRuleSet,
        yaml: [{ type: "alwaysAllow", pattern: "Delegate", source: "yaml" }],
      },
      _adapter: scripted([[{ name: "Delegate", input: {} }]]),
    });
    expectMarked(other, child?.notified ?? []);
  });

  test("is marked in a conversation an earlier run of which was marked", async () => {
    const h = harness();
    const earlier = await talk(h, { _adapter: scripted([]) });
    expect(await recordRunSensitivity(h.dir, earlier.runId, MARK)).toEqual({ ok: true });
    const { notified } = await talk(h, { resume: { sessionId: earlier.session } });
    expectMarked(h, notified);
  });

  test("asked again it gains the mark, whatever else its line says of it", async () => {
    const h = harness();
    const runContext = createRunContext();
    await talk(h, { runContext });
    const file = join(h.sessions, "approvals.jsonl");
    const [asked] = parsed(linesOf(file));
    writeFileSync(file, `${JSON.stringify({ ...asked, sensitivity: "internal" })}\n`);
    expect(await recordRunSensitivity(h.dir, runContext.runId, MARK)).toEqual({ ok: true });
    const again = await talk(h, { resume: { sessionId: runContext.sessionId } });
    expect(again.notified).toMatchObject([{ id: asked?.["id"], sensitivity: "people" }]);
    expect(parsed(linesOf(file)).at(-1)).toMatchObject({
      id: asked?.["id"],
      sensitivity: "people",
    });
  });

  test("carries no mark beside a conversation that used notes, and beside a marked run and job, on the same harness", async () => {
    const h = harness();
    await talk(h, quiet(h));
    job(h, MARK);
    await talk(h, { _adapter: scripted([]) });
    for (const key of JOB_KEYS) Reflect.deleteProperty(process.env, key);
    const plain = await talk(h);
    // Nor in a sub-agent's sub-agent, whose own parent has no row.
    const outer = createRunContext();
    const nested: PendingApproval[] = [];
    await talk(h, {
      runContext: outer,
      ...handsOn(async () => {
        const middle = createRunContext({ parent: outer.runId });
        await talk(h, {
          runContext: middle,
          ...handsOn(async () => {
            nested.push(...(await talk(h, {}, { parent: middle.runId })).notified);
          }),
        });
      }),
    });
    // Nor where no loop records rows: the loop around it answers for the run it came from.
    process.env["CREWHAUS_RUN_LEDGER"] = "0";
    const unrecorded = createRunContext();
    await talk(h, {
      runContext: unrecorded,
      ...handsOn(async () => {
        nested.push(...(await talk(h, {}, { parent: unrecorded.runId })).notified);
      }),
    });
    // One that names a run nothing tells about is marked.
    const untold = (await talk(h, {}, { parent: mintRunId() })).notified;
    Reflect.deleteProperty(process.env, "CREWHAUS_RUN_LEDGER");
    expect([...nested, ...untold].map((r) => "sensitivity" in r)).toEqual([false, false, true]);
    job(h);
    const inJob = await talk(h, { _adapter: scripted([[WORDS]]) });
    expect([...plain.notified, ...inJob.notified].map((r) => "sensitivity" in r)).toEqual([
      false,
      false,
    ]);
  });

  test("in a sub-agent's conversation carried on beside one that used notes, it goes by what started the sub-agent, at any depth", async () => {
    for (const marked of [false, true]) {
      const h = harness();
      await talk(h, quiet(h));
      const top = createRunContext();
      const middle = createRunContext({ parent: top.runId });
      const inner = createRunContext({ parent: middle.runId });
      const live: PendingApproval[] = [];
      const under = async (runContext: typeof top, go?: () => Promise<unknown>) => {
        const over = go !== undefined ? handsOn(go) : {};
        live.push(...(await talk(h, { runContext, ...over })).notified);
      };
      await under(top, () => under(middle, () => under(inner)));
      if (marked) expect(await recordRunSensitivity(h.dir, top.runId, MARK)).toEqual({ ok: true });
      for (const { sessionId } of [middle, inner]) {
        const again = await talk(h, { resume: { sessionId } });
        const once = await talk(h, { resume: { sessionId }, _adapter: scripted([[WORDS]]) });
        live.push(...again.notified, ...once.notified);
      }
      // The request made live, then two of each conversation carried on.
      expect(live.map((r) => "sensitivity" in r)).toEqual([false, marked, marked, marked, marked]);
    }
  });

  test("where the run ledger is off, it is marked in a job whose root is marked and in a run that continues a marked one", async () => {
    process.env["CREWHAUS_RUN_LEDGER"] = "0";
    const h = harness();
    job(h, MARK);
    expectMarked(h, (await talk(h)).notified);
    for (const key of JOB_KEYS) Reflect.deleteProperty(process.env, key);
    const other = harness();
    const [source, plain] = [mintRunId(), mintRunId()];
    for (const [id, more] of [
      [source, MARK],
      [plain, {}],
    ] as const) {
      const row = { id, state: "parked", at: new Date().toISOString(), trigger: { kind: "cli" } };
      expect(append(runsLedger(other.dir), { ...row, ...more }).ok).toBe(true);
    }
    const next = await talk(other, {}, { continues: plain });
    expect("sensitivity" in (next.notified[0] as PendingApproval)).toBe(false);
    const { notified } = await talk(other, {}, { continues: source });
    expect(notified).toMatchObject([{ sensitivity: "people" }]);
  });

  test("the failure of its run offers no standing rule, and any other's does", async () => {
    const fixOf = (failure: unknown) =>
      (failure as { report: { remediation: string } }).report.remediation;
    const h = harness();
    const [marked, plain] = [await talk(h, { people: seamOver(h) }), await talk(harness())];
    const id = (of: typeof marked) => of.notified[0]?.id as string;
    expect(fixOf(marked.failure)).toBe(
      `grant or deny approval ${id(marked)} out of band (e.g. \`crewhaus approvals grant ${id(marked)}\`), then resume the run: \`crewhaus runs resume ${marked.session}\``,
    );
    expect(fixOf(plain.failure)).toBe(
      `grant or deny approval ${id(plain)} out of band (e.g. \`crewhaus approvals grant ${id(plain)}\`; add \`--always\` to allow \`Write\` from now on), then resume the run: \`crewhaus runs resume ${plain.session}\``,
    );
  });
});

describe("a request of a conversation that used no notes", () => {
  test("is written, asked again, decided and replaced byte for byte as one in a harness that never had a profile", async () => {
    const h = harness();
    const keys = join(h.sessions, "approvals.d", "keys");
    mkdirSync(keys, { recursive: true, mode: 0o700 });
    writeFileSync(join(keys, "digest.key"), `${"ab".repeat(32)}\n`, { mode: 0o600 });
    setSystemTime(new Date("2026-12-01T09:00:00.000Z"));
    const [session, first, second] = [
      "sess_00000000000000a1",
      "run_01KBC5HB40000000000000000A",
      "run_01KBC5HB40000000000000000B",
    ];
    // The request, then the same call by a later run of the conversation: nothing is added.
    await talk(h, {}, { sessionId: session, runId: first });
    await talk(h, { resume: { sessionId: session } }, { runId: second });
    const store = createPendingApprovalStore({ rootDir: h.sessions });
    const [asked] = foldReadOnly(h.sessions).records;
    const free = { authorize: async () => ({ ok: true as const }) };
    const replaced = await store.supersede(
      asked?.id as string,
      { reason: "other", actor: {} },
      free,
    );
    const again = foldReadOnly(h.sessions).records.find((r) => r.id !== asked?.id);
    await store.decide(again?.id as string, { choice: "grant", actor: {}, via: "cli" }, free);
    expect(replaced.outcome).toBe("superseded");
    const ids = new Map([
      [asked?.id as string, "appr_first"],
      [again?.id as string, "appr_second"],
    ]);
    const plain = (line: string): string => {
      let text = line;
      for (const [id, name] of ids) text = text.replaceAll(id, name);
      return text;
    };
    const { requests, log } = written(h);
    expect(requests.map(plain)).toEqual(REQUEST_LINES);
    expect(log.map(plain)).toEqual(LOG_LINES);
  });
});
