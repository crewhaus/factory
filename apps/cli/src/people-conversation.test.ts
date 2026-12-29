/**
 * A conversation that used a person's profile notes, end to end: the real loop, spawner,
 * audit log, backup and erasure.
 *
 * What its sub-agents leave is found as part of it even when both conversations' logs are
 * gone, whether a sub-agent started after the notes were first used or before: a default
 * backup leaves it out, and the person's erasure removes it. The words of a justification,
 * the conversation's own and its sub-agent's, are in no audit file; the chain verifies
 * before and after the key that opens them is destroyed.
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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderAdapter } from "@crewhaus/adapter-anthropic";
import type {
  RuntimeBridge,
  SpawnSubAgentOptions,
  SubAgentDefinition,
} from "@crewhaus/agent-context-isolation";
import { openAuditLog, verify } from "@crewhaus/audit-log";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import { appendTouchedRow, readTouchedSessions } from "@crewhaus/control-records";
import { wireControl } from "@crewhaus/control-service";
import { peopleArtifactsIn, readHarnessFactStates } from "@crewhaus/harness-lifecycle";
import { createMemoryStore } from "@crewhaus/memory-store";
import { createPeopleAdmin } from "@crewhaus/people-service";
import { openVault } from "@crewhaus/people/vault";
import { createRunContext } from "@crewhaus/run-context";
import {
  PEOPLE_TOOL_REFUSED,
  type PeopleSeam,
  fenceOnlyPeopleSeam,
  runChatLoop,
} from "@crewhaus/runtime-core";
import { spawnSubAgent } from "@crewhaus/sub-agent-spawner";
import { buildTool } from "@crewhaus/tool-builder";
import { createTaskTool } from "@crewhaus/tool-task";
import type { TraceEvent } from "@crewhaus/trace-event-bus";
import { z } from "zod";
import { touchedIn, withoutTouched } from "./people-touched";
import { createStateBackup } from "./state-backup";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-people-conversation-")));
  dirs.push(dir);
  return dir;
};

const CANARY = ["PLANTED", "from", "the", "profile", "4417"].join("-");

type Block =
  | { readonly text: string }
  | { readonly name: string; readonly input: Record<string, unknown> };
/** An adapter that answers `turns[n]` on its nth call, and its last one from then on. */
function scripted(turns: readonly (readonly Block[])[]): ProviderAdapter {
  let n = 0;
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
      const blocks = turns[Math.min(n, turns.length - 1)] ?? [];
      const call = n;
      n += 1;
      return (async function* () {
        yield { kind: "message_start" } as const;
        for (const [index, block] of blocks.entries()) {
          if ("text" in block) {
            yield {
              kind: "content_block_start",
              index,
              block: { type: "text", text: "" },
            } as const;
            yield {
              kind: "content_block_delta",
              index,
              delta: { type: "text_delta", text: block.text },
            } as const;
          } else {
            yield {
              kind: "content_block_start",
              index,
              block: { type: "tool_use", id: `tu_${call}_${index}`, name: block.name, input: {} },
            } as const;
            yield {
              kind: "content_block_delta",
              index,
              delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
            } as const;
          }
          yield { kind: "content_block_stop", index } as const;
        }
        const uses = blocks.some((block) => "name" in block);
        yield { kind: "message_delta", stopReason: uses ? "tool_use" : "end_turn" } as const;
        yield { kind: "message_stop" } as const;
      })();
    },
  };
}

const HELPER: SubAgentDefinition = {
  name: "helper",
  description: "looks things up",
  instructions: "Look it up.",
  tools: ["Lookup", "Send"],
  inherit_bypass: true,
};
const TASK: Block = {
  name: "Task",
  input: { description: "d", prompt: "look it up", subagent_type: "helper" },
};
const LOOKUP: Block = {
  name: "Lookup",
  input: { about: "hours", justification: `the diary of ${CANARY} asks for it` },
};
/** An inside tool that has to be justified, and whose answer is too long to stay in a log. */
const lookup = buildTool({
  name: "Lookup",
  description: "looks up the diary",
  inputSchema: z.object({ about: z.string(), justification: z.string() }),
  readOnly: true,
  requireJustification: true,
  execute: async () => `${CANARY} `.repeat(1_000),
});

/** Run one conversation in `dir` that calls `turns`; each sub-agent it starts looks once. */
async function converse(
  dir: string,
  turns: readonly (readonly Block[])[],
  people: PeopleSeam,
  over: Partial<Parameters<typeof runChatLoop>[0]> = {},
  child: readonly (readonly Block[])[] = [[LOOKUP]],
): Promise<{ session: string; run: string; events: TraceEvent[] }> {
  const subAgents = new Map([[HELPER.name, HELPER]]);
  const runContext = createRunContext(
    over.resume !== undefined ? { sessionId: over.resume.sessionId } : {},
  );
  const events: TraceEvent[] = [];
  runContext.eventBus.subscribe((event) => void events.push(event));
  // The spilled tool results go under the working directory, as they do for a harness.
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    await runChatLoop({
      model: "test-model",
      instructions: "Keep the diary.",
      _adapter: scripted([...turns, [{ text: "done" }]]),
      runContext,
      sessionRootDir: join(dir, ".crewhaus", "sessions"),
      runLedgerDir: dir,
      settingsDir: dir,
      singleTurn: true,
      seedMessages: [{ role: "user", content: "go" }],
      tools: [lookup, createTaskTool({ subAgents })],
      permissionMode: "bypass",
      justificationJudge: async () => ({
        allow: true,
        reason: `it fits what ${CANARY} asked for`,
        judgeModel: "judge-1",
      }),
      installSigintHandler: false,
      subAgents,
      spawnSubAgent: (parent, opts: SpawnSubAgentOptions) =>
        spawnSubAgent(parent, { ...opts, _client: scripted([...child, [{ text: "read" }]]) }),
      people,
      ...over,
    });
  } finally {
    process.chdir(cwd);
  }
  return { session: runContext.sessionId, run: runContext.runId, events };
}

/** A seam over one grant that answers its notes from the `from`th model call on. */
function seamOver(
  dir: string,
  { person, grant }: { readonly person: string; readonly grant: string },
  from = 1,
  over: Partial<PeopleSeam> = {},
): PeopleSeam {
  let calls = 0;
  return {
    project: async () => {
      calls += 1;
      if (calls < from) return [];
      return [
        {
          projectionId: "prj-1",
          person,
          grant,
          rev: 1,
          slot: "asker",
          kind: "asker",
          purpose: "communication",
          domains: ["communication"],
          processing: { mode: "this-computer" },
          items: [{ ref: "pcl_01JX00000000000000000000A1", text: `${CANARY} likes mornings.` }],
        },
      ];
    },
    fence: { mode: "this-computer" },
    markTouched: ({ session, run, projection }) =>
      appendTouchedRow(
        dir,
        {
          at: new Date().toISOString(),
          session,
          ...(run !== undefined ? { run } : {}),
          grant: projection.grant,
          rev: projection.rev,
          slot: projection.slot,
          purpose: projection.purpose,
          domains: projection.domains,
          claims: projection.items.length,
        },
        { sessionRoot: join(dir, ".crewhaus", "sessions") },
      ),
    ...over,
  };
}

/** Every file under `dir` that holds `CANARY`, relative to it. */
function holding(dir: string, at = ""): string[] {
  return readdirSync(join(dir, at), { withFileTypes: true }).flatMap((entry) => {
    const rel = join(at, entry.name);
    if (entry.isDirectory()) return holding(dir, rel);
    return readFileSync(join(dir, rel)).includes(CANARY) ? [rel] : [];
  });
}

/** `answer`'s value, or a failure that says why. */
const ok = <T>(answer: { ok: true; value: T } | { ok: false; message: string }): T => {
  if (!answer.ok) throw new Error(answer.message);
  return answer.value;
};

/** A harness, a person whose profile it may use under one grant, and who may erase them. */
async function scene() {
  const base = tempDir();
  const dir = join(base, "harness");
  const state = join(dir, ".crewhaus");
  mkdirSync(join(state, "sessions"), { recursive: true });
  const hangarRoot = join(base, "hangar");
  const hrn = "hrn_00000000000000a1";
  const owner = mintId("prn");
  const vault = openVault({
    root: join(hangarRoot, "people"),
    env: { CREWHAUS_PEOPLE_SPACE_KEY: "ab".repeat(32) },
  });
  if (!vault.ok) throw new Error(vault.reason);
  const control = wireControl(
    {
      hangarRoot,
      identity: { username: "sam", hostname: "laptop" },
      now: Date.now,
      probe: { isAlive: () => true, startTimeMs: () => undefined },
      supervisorFor: () => undefined,
      drainRequest: () => async () => undefined,
    },
    { mode: "direct" },
  );
  const admin = createPeopleAdmin({
    vault,
    receipts: (request, effect) => control.commands.submit(request, effect),
    actor: owner,
    now: Date.now,
    erasure: {
      harnesses: () => [{ hrn, dir, name: "harness" }],
      cancelRun: async () => {},
      supersede: async () => {},
      hangarRoot,
      mayManage: () => true,
    },
  });
  ok(await admin.setup({ custody: "environment" }));
  const { person } = ok(await admin.createPerson({ kind: "personal", label: "Sam" }));
  const grant = mintId("pgr");
  mkdirSync(join(hangarRoot, "people", "grants"), { recursive: true });
  writeFileSync(
    join(hangarRoot, "people", "grants", `${grant}.json`),
    `${JSON.stringify({ pgr: grant, person, harness: hrn })}\n`,
  );
  return { base, dir, state, admin, person, grant };
}

describe("what the sub-agents of a conversation that used notes leave", () => {
  for (const [when, turns, from] of [
    ["a sub-agent started after the notes were first used", [[TASK]], 1],
    ["a sub-agent started before", [[TASK], [{ name: "Lookup", input: LOOKUP.input }]], 2],
  ] as const) {
    test(`${when} is part of it with both logs gone: not in a default backup, and erased with the person`, async () => {
      const { base, dir, state, admin, person, grant } = await scene();

      const parent = await converse(dir, turns, seamOver(dir, { person, grant }, from));
      const touched = readTouchedSessions(dir);
      const child = touched.sessions.find((id) => id !== parent.session);
      const childRun = touched.runs.find((id) => id !== parent.run);
      if (child === undefined || childRun === undefined)
        throw new Error("no sub-agent is recorded");
      expect([touched.sessions.length, touched.runs.length]).toEqual([2, 2]);
      const spilled = readdirSync(join(state, "tool-results", childRun));
      expect(spilled.length).toBeGreaterThan(0);
      for (const id of [parent.session, child]) rmSync(join(state, "sessions", `${id}.jsonl`));

      const found = peopleArtifactsIn(state);
      expect(found.undetermined).toBe(false);
      for (const name of spilled) {
        expect(found.files).toContain(`tool-results/${childRun}/${name}`);
      }
      const backup = await createStateBackup({
        stateDir: state,
        outFile: join(base, "backup.tgz"),
        crewhausVersion: "0.0.0",
      });
      for (const name of spilled) {
        expect(backup.peopleLeftOut).toContain(`tool-results/${childRun}/${name}`);
      }

      expect(holding(state).some((file) => file.includes(childRun))).toBe(true);
      const plan = ok(await admin.planErasure(person));
      ok(await admin.runErasure(person, { nonce: plan.nonce, confirm: "Sam" }));
      expect(existsSync(join(state, "tool-results", childRun))).toBe(false);
      expect(holding(state)).toEqual([]);
    }, 30_000);
  }

  test("each of a chain is part of it by the logs that are left, whichever one is gone", async () => {
    const [PARENT, CHILD, GRANDCHILD, OTHER] = ["a1", "b2", "c3", "d4"].map(
      (end) => `sess_00000000000000${end}`,
    ) as [string, string, string, string];
    const runs = Object.fromEntries(
      [PARENT, CHILD, GRANDCHILD, OTHER].map((id) => [id, mintRunId()]),
    );
    const at = Date.now();
    const line = (kind: string, payload: unknown) =>
      `${JSON.stringify({ ts: at, kind, payload })}\n`;
    const turn =
      line("user_message", { content: `tell ${CANARY}` }) +
      line("assistant_message", { content: [{ type: "text", text: CANARY }] });
    const starts = (id: string) =>
      line("sub_agent_start", { name: "helper", childSessionId: id, childRunId: runs[id] });
    const job = mintRunId();
    const logs: Record<string, string> = {
      [PARENT]: line("run_stamp", { run: runs[PARENT], parent: job }) + turn + starts(CHILD),
      [CHILD]:
        line("run_stamp", { run: runs[CHILD], parent: runs[PARENT] }) + turn + starts(GRANDCHILD),
      [GRANDCHILD]: line("run_stamp", { run: runs[GRANDCHILD], parent: runs[CHILD] }) + turn,
      // The same job's other conversation: nothing of it is anybody's here.
      [OTHER]: line("run_stamp", { run: runs[OTHER], parent: job }) + turn,
    };
    for (const gone of [PARENT, CHILD]) {
      const { base, dir, state, admin, person, grant } = await scene();
      const chain = [PARENT, CHILD, GRANDCHILD];
      const facts = createMemoryStore({ specName: "bot", rootDir: join(state, "memories") });
      for (const [id, log] of Object.entries(logs)) {
        if (id !== gone) writeFileSync(join(state, "sessions", `${id}.jsonl`), log);
        const spilled = join(state, "tool-results", runs[id] as string);
        mkdirSync(spilled, { recursive: true });
        writeFileSync(join(spilled, "toolu_1.txt"), CANARY);
        await facts.remember(`${CANARY} by ${id}`, [], { provenance: { sessionId: id } });
      }
      const places = { sessionRoot: join(state, "sessions") };
      const row = {
        at: new Date(at).toISOString(),
        session: PARENT,
        run: runs[PARENT] as string,
        grant,
        rev: 1,
        slot: "asker",
        purpose: "communication",
        domains: ["communication"],
        claims: 1,
      };
      expect(await appendTouchedRow(dir, row, places)).toBe(true);

      // Left out of a default backup, and of what learning and a push read.
      const backup = await createStateBackup({
        stateDir: state,
        outFile: join(base, "backup.tgz"),
        crewhausVersion: "0.0.0",
      });
      const spills = (ids: readonly string[]) =>
        ids.map((id) => `tool-results/${runs[id]}/toolu_1.txt`).sort();
      const leftOut = (prefix: string) => backup.peopleLeftOut.filter((f) => f.startsWith(prefix));
      expect([gone, leftOut("tool-results/")]).toEqual([gone, spills(chain)]);
      expect(leftOut("sessions/sess_")).toEqual(
        chain.filter((id) => id !== gone).map((id) => `sessions/${id}.jsonl`),
      );
      expect(backup.conversationsLeftOut.facts).toBe(3);
      const listed = Object.keys(logs).filter((id) => id !== gone);
      expect(withoutTouched(dir, places.sessionRoot, listed).kept).toEqual([OTHER]);
      expect([...touchedIn(dir, places.sessionRoot).sessions].sort()).toEqual(chain);
      const pushed = (await readHarnessFactStates(dir)).live.map((fact) => fact.text);
      expect(pushed).toEqual([`${CANARY} by ${OTHER}`]);

      const plan = ok(await admin.planErasure(person));
      ok(await admin.runErasure(person, { nonce: plan.nonce, confirm: "Sam" }));
      expect([gone, holding(state).sort()]).toEqual([
        gone,
        ["memories/bot.jsonl", `sessions/${OTHER}.jsonl`, ...spills([OTHER])].sort(),
      ]);
    }
  }, 30_000);

  test("a sub-agent that can't be recorded is not started, and the model is told why", async () => {
    const dir = tempDir();
    const state = join(dir, ".crewhaus");
    mkdirSync(join(state, "sessions"), { recursive: true });
    const ids = { person: mintId("psn"), grant: mintId("pgr") };
    const touched = join(state, "run", "control", "people", "touched.jsonl");
    let calls = 0;
    const seam = seamOver(dir, ids);
    const parent = await converse(dir, [[TASK]], {
      ...seam,
      // Written for the conversation, then taken away before the sub-agent starts.
      sinkOverride: () => undefined,
      markTouched: async (input) => {
        calls += 1;
        const written = await seam.markTouched(input);
        rmSync(touched);
        mkdirSync(touched);
        return written;
      },
    });
    expect(calls).toBe(1);
    const logs = readdirSync(join(state, "sessions")).filter((name) => name.endsWith(".jsonl"));
    expect(logs).toEqual([`${parent.session}.jsonl`]);
    const log = readFileSync(join(state, "sessions", `${parent.session}.jsonl`), "utf8");
    expect(log).not.toContain("sub_agent_start");
    expect(log).toContain(
      "The sub-agent was not started: this conversation uses private profile notes, and the sub-agent could not be recorded as part of it.",
    );
  });
});

test("a sub-agent of a resumed conversation sends nothing out through a tool its ended grant does not name", async () => {
  const dir = tempDir();
  mkdirSync(join(dir, ".crewhaus", "sessions"), { recursive: true });
  const ids = { person: mintId("psn"), grant: mintId("pgr") };
  const listed = { mode: "listed", providers: ["anthropic"], hosts: [] } as const;
  const seam = seamOver(dir, ids);
  const first = await converse(dir, [], {
    ...seam,
    fence: listed,
    project: async (input) =>
      (await seam.project(input)).map((notes) => ({ ...notes, processing: listed })),
  });
  const ran: string[] = [];
  const send = buildTool({
    name: "Send",
    description: "sends a message",
    inputSchema: z.object({ text: z.string() }),
    scope: "external",
    ioCapability: "network",
    execute: async ({ text }) => {
      ran.push(text);
      return "sent";
    },
  });
  const resumed = await converse(
    dir,
    [[TASK]],
    fenceOnlyPeopleSeam({ grantProcessing: async () => listed }),
    {
      resume: { sessionId: first.session },
      tools: [send, createTaskTool({ subAgents: new Map([[HELPER.name, HELPER]]) })],
    },
    [[{ name: "Send", input: { text: `${CANARY} likes mornings.` } }]],
  );
  expect(resumed.session).toBe(first.session);
  const child = readTouchedSessions(dir).sessions.find((id) => id !== first.session);
  const log = readFileSync(join(dir, ".crewhaus", "sessions", `${child}.jsonl`), "utf8");
  expect(log).toContain(JSON.stringify(PEOPLE_TOOL_REFUSED));
  expect(ran).toEqual([]);
});

test("no event of a conversation that used notes, or of its sub-agent, holds a word of a justification", async () => {
  const dir = tempDir();
  mkdirSync(join(dir, ".crewhaus", "sessions"), { recursive: true });
  const ids = { person: mintId("psn"), grant: mintId("pgr") };
  const childEvents: TraceEvent[] = [];
  const buses = new Set<unknown>();
  // A tool's first call hands over its loop's bus; the loop's next call is heard in full.
  const listening = {
    ...lookup,
    execute: async (_input: unknown, ctx?: { readonly bridge?: unknown }) => {
      const bus = (ctx?.bridge as RuntimeBridge).runContext.eventBus;
      if (!buses.has(bus)) bus.subscribe((event) => void childEvents.push(event));
      buses.add(bus);
      return "nothing";
    },
  };
  const { events } = await converse(
    dir,
    [[LOOKUP, TASK]],
    seamOver(dir, ids),
    { tools: [listening, createTaskTool({ subAgents: new Map([[HELPER.name, HELPER]]) })] },
    [[LOOKUP], [LOOKUP]],
  );
  expect(buses.size).toBe(2);
  const judged = (all: readonly TraceEvent[]) =>
    all.flatMap((event) =>
      event.kind === "permission_decision" && event.judgeModel !== undefined ? [event.reason] : [],
    );
  const SEALED = "justification: [sealed] [judge=judge-1]";
  expect([judged(events), judged(childEvents)]).toEqual([[SEALED], [SEALED]]);
  expect(JSON.stringify([events, childEvents])).not.toContain(CANARY);
});

describe("the audit log of a conversation that used notes", () => {
  test("holds no word of a justification, its sub-agent's neither, and verifies when the key is gone", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, ".crewhaus", "sessions"), { recursive: true });
    const auditDir = join(dir, ".crewhaus", "audit");
    const audit = await openAuditLog({ rootDir: auditDir });
    const ids = { person: mintId("psn"), grant: mintId("pgr") };
    const cipher = { name: "AES-GCM" } as const;
    /** The profile's audit key, as an erasure destroys it. */
    const keys = new Map([
      [
        "k1",
        await crypto.subtle.generateKey({ ...cipher, length: 256 }, false, ["encrypt", "decrypt"]),
      ],
    ]);
    const open = async ({ kid, iv, ct }: { kid: string; iv: string; ct: string }) => {
      const key = keys.get(kid);
      if (key === undefined) return undefined;
      const params = { ...cipher, iv: Buffer.from(iv, "base64") };
      return Buffer.from(
        await crypto.subtle.decrypt(params, key, Buffer.from(ct, "base64")),
      ).toString("utf8");
    };
    const askedFor: string[][] = [];
    const seam = seamOver(dir, ids, 1, {
      sealAuditText: async ({ text, grants }) => {
        askedFor.push([...grants]);
        const key = keys.get("k1");
        if (key === undefined) throw new Error("no key");
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ct = await crypto.subtle.encrypt({ ...cipher, iv }, key, Buffer.from(text));
        return {
          sealed: {
            alg: "A256GCM",
            kid: "k1",
            iv: Buffer.from(iv).toString("base64"),
            ct: Buffer.from(ct).toString("base64"),
          },
        };
      },
    });
    const parent = await converse(dir, [[LOOKUP, TASK]], seam, { justificationAuditSink: audit });

    const records = readdirSync(auditDir)
      .filter((name) => name.endsWith(".jsonl"))
      .flatMap((name) => readFileSync(join(auditDir, name), "utf8").split("\n"))
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as { kind: string; payload: Record<string, never> })
      .filter((record) => record.kind === "permission_justification_evaluated");
    expect(records).toHaveLength(2);
    expect(records.filter((r) => r.payload["sessionId"] === parent.session)).toHaveLength(1);
    expect(holding(auditDir)).toEqual([]);
    expect(askedFor).toEqual(Array(4).fill([ids.grant]));
    const words = async () =>
      Promise.all(
        records.flatMap(({ payload }) =>
          ["justification", "reason"].map((field) => open((payload[field] as never)["sealed"])),
        ),
      );
    const said = [`the diary of ${CANARY} asks for it`, `it fits what ${CANARY} asked for`];
    expect(await words()).toEqual([...said, ...said]);
    expect((await verify(auditDir)).ok).toBe(true);
    keys.clear();
    expect((await verify(auditDir)).ok).toBe(true);
    expect(await words()).toEqual(Array(4).fill(undefined));
  });
});
