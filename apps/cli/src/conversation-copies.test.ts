/**
 * What the copies of a harness's state hold of a conversation that used a person's profile:
 * a default backup, restored, and the state and the tarball a retire keeps hold nothing it
 * said or saved, and everything another conversation did; `--include-people` keeps both. The
 * live state keeps every byte.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { ProviderAdapter } from "@crewhaus/adapter-anthropic";
import {
  createContinuityStore,
  moveToTrash,
  withScopeLocks,
  writersOf,
  writingAs,
} from "@crewhaus/continuity-store";
import { mintId } from "@crewhaus/control-contract";
import {
  PEOPLE_MARKER,
  appendTouchedRow,
  readTouchedSessions,
  touchedInHarness,
} from "@crewhaus/control-records";
import { wireMemory } from "@crewhaus/memory-service";
import { createMemoryStore } from "@crewhaus/memory-store";
import { type RuleSet, emptyRuleSet } from "@crewhaus/permission-engine";
import { createRunContext } from "@crewhaus/run-context";
import { type RunChatLoopOptions, runChatLoop } from "@crewhaus/runtime-core";
import type { RegisteredTool } from "@crewhaus/tool-catalog";
import { DATASET_TOOLS } from "@crewhaus/tool-dataset";
import { specPin } from "@crewhaus/tool-deploy";
import { hooksManage } from "@crewhaus/tool-fleet";
import { write } from "@crewhaus/tool-fs";
import { createMemoryTools } from "@crewhaus/tool-memory";
import { experimentLedger, routeControl } from "@crewhaus/tool-routing";
import { STATE_TOOLS } from "@crewhaus/tool-state";
import { createWorkTools } from "@crewhaus/tool-work";
import { openWorkStore } from "@crewhaus/tool-work/work-items";
import { createWikiStore } from "@crewhaus/wiki-store";
import { COPY_WORDLESS_PLACES } from "../../../packages/harness-lifecycle/src/copy-places";
import { createWorkspaceTools } from "../../../packages/tool-work/src/workspace-tools";
import { PERSON, bench } from "../../../packages/tool-work/src/workspace/test-helpers";
import { touchedForCopyOf } from "./people-touched";
import { type HeavyRetireSteps, _setRetireCommandSeamsForTest, retireCommand } from "./retire-cmd";
import {
  _setBackupSeamsForTest,
  _setMergeSeamsForTest,
  conversationsLeftOutLines,
  createStateBackup,
  heldBackLines,
  isFilterRecord,
  mayHoldRecords,
  mergeAllFromArchive,
  mergeFeedbackFromArchive,
  namesShown,
  restoreStateArchive,
} from "./state-backup";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "conversation-copies-")));
  dirs.push(dir);
  return dir;
}

const [USED, PLAIN] = ["sess_00000000000000a1", "sess_00000000000000b2"] as const;
const [USED_RUN, PLAIN_RUN, JOB] = ["a1", "b2", "c3"].map((end) => `run_00000000000000${end}`) as [
  string,
  string,
  string,
];
const CANARY = ["CANARY", "saved", "5561"].join("-");
const ORDINARY = ["ORDINARY", "saved", "5562"].join("-");
const AT = "2026-11-20T00:00:00.000Z";

const line = (value: unknown): string => `${JSON.stringify(value)}\n`;

/** Every regular file under `dir`, relative to it; nothing behind a link in it. */
function files(dir: string): string[] {
  const under = (at: string): string[] =>
    readdirSync(at, { withFileTypes: true }).flatMap((entry) => {
      const path = join(at, entry.name);
      if (entry.isDirectory()) return under(path);
      return entry.isFile() ? [relative(dir, path).split("\\").join("/")] : [];
    });
  return under(dir).sort();
}
const holding = (dir: string, word: string): string[] =>
  files(dir).filter((rel) => readFileSync(join(dir, rel)).includes(word));
const hashes = (dir: string): Record<string, string> =>
  Object.fromEntries(
    files(dir).map((rel) => [
      rel,
      createHash("sha256")
        .update(readFileSync(join(dir, rel)))
        .digest("hex"),
    ]),
  );

/** What one conversation leaves in every store and record that names it, each with `word`. */
async function saves(state: string, session: string, run: string, word: string): Promise<void> {
  const put = (rel: string, text: string): void => {
    mkdirSync(join(state, rel, ".."), { recursive: true });
    appendFileSync(join(state, rel), text);
  };
  const facts = createMemoryStore({ specName: "helper", rootDir: join(state, "memories") });
  await facts.remember(`${word} pays late`, [], { provenance: { sessionId: session } });
  const articles = createWikiStore({ specName: "helper", rootDir: join(state, "wiki") });
  await articles.write({
    slug: `about-${session.slice(-2)}`,
    title: word,
    body: word,
    createdBy: { sessionId: session },
  });
  const scope = { kind: "session", sessionId: session } as const;
  const own = { specName: "helper", rootDir: join(state, "state") };
  await createContinuityStore({ ...own, scope }).writeFocus(`answer ${word}`);
  const old = join(state, "state", "helper", "sessions", session, "handoff.md");
  writeFileSync(old, word);
  await moveToTrash([old], state);

  put(`sessions/${session}.jsonl`, line({ kind: "run_stamp", ts: AT, payload: { run } }));
  put(
    `sessions/${session}.jsonl`,
    line({ kind: "user_message", ts: AT, payload: { content: word } }),
  );
  put(`tool-results/${run}/toolu_1.txt`, word);
  put(`run/control/inputs/${run}.txt`, word);
  const said = { sessionId: session, turnNumber: 1 };
  put("feedback/web.jsonl", line({ ...said, comment: word }) + line({ ...said, correction: word }));
  put("feedback/joins/channel.jsonl", line({ ...said, channelId: word }));
  const entry = { schemaVersion: 1, ts: AT, status: "open", context: word };
  put(
    "review/queue.jsonl",
    line({ ...entry, id: `r1${run}`, kind: "abstained", sourceRef: { sessionId: session } }) +
      line({
        ...entry,
        id: `r2${run}`,
        kind: "quarantine",
        sourceRef: {},
        origin: { sessionId: session },
      }),
  );
  put("sessions/approvals.jsonl", line({ id: `appr_${run}`, sessionId: session, input: word }));
}

/** A harness where one conversation used a profile and another did not. */
async function harness(): Promise<{ dir: string; state: string }> {
  const dir = join(tempDir(), "harness");
  const state = join(dir, ".crewhaus");
  await saves(state, USED, USED_RUN, CANARY);
  await saves(state, PLAIN, PLAIN_RUN, ORDINARY);
  // One job's root run started it, and its input is what the person asked. A mined case quotes
  // somebody without saying whom.
  writeFileSync(join(state, "run", "control", "inputs", `${JOB}.json`), line({ input: CANARY }));
  const mined = { schemaVersion: 1, id: "r3", kind: "quarantine", ts: AT, status: "open" };
  appendFileSync(join(state, "review", "queue.jsonl"), line({ ...mined, context: CANARY }));
  mkdirSync(join(state, "run", "logs"), { recursive: true });
  writeFileSync(join(state, "run", "logs", "exec_1.log"), `${CANARY}\n${ORDINARY}\n`);
  return { dir, state };
}

/** The conversation used a profile; its logs are in `sessions`, a folder of the harness's state. */
const touch = async (
  dir: string,
  sessions = "sessions",
  session: string = USED,
  run = session === USED ? USED_RUN : PLAIN_RUN,
): Promise<void> => {
  const row = {
    at: AT,
    session,
    run,
    parent: JOB,
    grant: mintId("pgr"),
    rev: 1,
    slot: "asker",
    purpose: "support",
    domains: ["work"],
    claims: 1,
  };
  const places = { sessionRoot: join(dir, ".crewhaus", sessions) };
  expect(await appendTouchedRow(dir, row, places)).toBe(true);
};

async function backedUp(
  state: string,
  over: Partial<Parameters<typeof createStateBackup>[0]> = {},
) {
  const base = tempDir();
  const outFile = join(base, "backup.tar.gz");
  const result = await createStateBackup({
    stateDir: state,
    outFile,
    crewhausVersion: "test",
    // As the verb asks it, of a shell that names no folder of logs.
    touched: () => touchedForCopyOf(dirname(state), {}),
    ...over,
  });
  await restoreStateArchive({ archiveFile: outFile, intoDir: base });
  return { result, restored: join(base, ".crewhaus") };
}

const heavy = (state: string, tarball: string): HeavyRetireSteps => {
  const done = (step: string) => async () => ({ step, ok: true, detail: "ok" });
  return {
    backupState: async () => {
      const touched = () => touchedForCopyOf(dirname(state), {});
      await createStateBackup({
        stateDir: state,
        outFile: tarball,
        crewhausVersion: "test",
        touched,
      });
      return { step: "backupState", ok: true, detail: "ok", tarball };
    },
    complianceEvidence: done("complianceEvidence"),
    auditVerify: done("auditVerify"),
    pushKnowledge: done("pushKnowledge"),
    tombstoneRegistry: done("tombstoneRegistry"),
  };
};

/** Retire the harness at `dir`; `archived` is the state it keeps. */
async function retired(
  dir: string,
  over: { includePeople?: boolean; dryRun?: boolean; env?: Record<string, string> } = {},
) {
  const root = tempDir();
  const tarball = join(root, "retired.tar.gz");
  const result = await retireCommand({
    ...(over.includePeople !== undefined ? { includePeople: over.includePeople } : {}),
    harnessDir: dir,
    specName: "helper",
    archiveDir: join(root, "archive"),
    pins: {},
    force: false,
    pushKnowledge: false,
    stop: false,
    dryRun: over.dryRun ?? false,
    forceUnverified: false,
    heavy: heavy(join(dir, ".crewhaus"), tarball),
    opts: {
      env: {
        ...over.env,
        CREWHAUS_REGISTRY_ROOT: join(root, "registry"),
        CREWHAUS_HANGAR_ROOT: join(root, "home"),
      },
      cwd: dir,
    },
  });
  return { result, root, tarball, archived: join(root, "archive", "crewhaus-state") };
}

/** An archive of `state` as somebody packs it by hand: every byte, and no manifest. */
async function packedByHand(state: string): Promise<string> {
  const archiveFile = join(tempDir(), "by-hand.tar.gz");
  const tar = Bun.spawn(["tar", "-czf", archiveFile, "-C", state, "."]);
  expect(await tar.exited).toBe(0);
  return archiveFile;
}

/** What each count is for {@link saves}, once. */
const ONE_CONVERSATION = {
  facts: 1,
  forgetReasons: 0,
  wikiVersions: 1,
  workingMemory: 1,
  trash: 1,
  evidenceQuotes: 0,
  workItems: [],
  unread: 0,
  unreadPlaces: [],
  approvals: 1,
  ratings: 3,
  reviews: 3,
  rules: 0,
  questions: 0,
  drafts: 0,
};

describe("a default backup", () => {
  test("restored, holds nothing such a conversation left, and all that another one did", async () => {
    const { dir, state } = await harness();
    await touch(dir);
    const live = hashes(state);
    const { result, restored } = await backedUp(state);
    expect(hashes(state)).toEqual(live);
    expect(holding(restored, CANARY)).toEqual([]);
    expect(
      files(restored).filter((rel) => rel.includes(USED) || rel.endsWith(PEOPLE_MARKER)),
    ).toEqual([]);
    expect(result.conversationsLeftOut).toEqual(ONE_CONVERSATION);
    // The captured output holds both, so it goes whole.
    expect(holding(restored, ORDINARY)).toEqual(
      holding(state, ORDINARY).filter((rel) => !rel.startsWith("run/logs/")),
    );
    for (const rel of [
      "feedback/web.jsonl",
      "feedback/joins/channel.jsonl",
      "review/queue.jsonl",
    ]) {
      const kept = readFileSync(join(state, rel), "utf8")
        .split("\n")
        .filter((text) => !text.includes(CANARY));
      expect([rel, readFileSync(join(restored, rel), "utf8")]).toEqual([rel, kept.join("\n")]);
    }
    expect(conversationsLeftOutLines(result.conversationsLeftOut)).toEqual([
      "left out what conversations that used a profile saved: 1 fact(s), 1 wiki version(s), 1 working-memory item(s), 1 trash snapshot(s), 1 approval request(s), 3 rating line(s), 3 review entr(ies) (--include-people keeps them)",
    ]);
  });

  test("with --include-people keeps all of it", async () => {
    const { dir, state } = await harness();
    await touch(dir);
    const { result, restored } = await backedUp(state, {
      includePeople: { record: async () => true },
    });
    expect(hashes(restored)).toEqual(hashes(state));
    expect(conversationsLeftOutLines(result.conversationsLeftOut)).toEqual([]);
    // Without the run folder, a restore still knows which conversation used one, by its log.
    const log = { kind: "people_projected", ts: AT, payload: { grant: mintId("pgr"), rev: 1 } };
    appendFileSync(join(state, "sessions", `${USED}.jsonl`), line(log));
    const cut = await backedUp(state, {
      includePeople: { record: async () => true },
      excludeGlobs: ["run/**"],
    });
    // What is there says that the record is gone, and is new in the restored harness.
    expect(files(cut.restored).filter((rel) => rel.startsWith("run/"))).toEqual([
      "run/control/people/touched.jsonl",
    ]);
    expect(readTouchedSessions(cut.restored, { layout: "state" }).sessions).toEqual([USED]);
  });

  test("of a harness that never used a profile is as it was, wherever its sessions are", async () => {
    const outside = join(tempDir(), "elsewhere");
    mkdirSync(outside);
    for (const sessions of [undefined, join(outside, "gone"), "../../../elsewhere", outside]) {
      const { dir, state } = await harness();
      // Nothing about it is listed anywhere.
      mkdirSync(join(state, "graphs"));
      writeFileSync(join(state, "graphs", "one.json"), CANARY);
      if (sessions !== undefined) {
        rmSync(join(state, "sessions"), { recursive: true });
        symlinkSync(sessions, join(state, "sessions"));
      }
      const { result, restored } = await backedUp(state);
      expect([sessions, hashes(restored)]).toEqual([sessions, hashes(state)]);
      expect([result.peopleLeftOut, result.placesLeftOut]).toEqual([[], []]);
      expect(conversationsLeftOutLines(result.conversationsLeftOut)).toEqual([]);
      expect(result.manifest.totals.files).toBe(files(state).length);
      const before = hashes(state);
      const { result: gone, archived } = await retired(dir);
      expect([sessions, gone.exitCode]).toEqual([sessions, 0]);
      // The retire writes that it is disabled there, and nothing else is new.
      const { "run/control/operator.json": _, ...rest } = hashes(archived);
      expect([sessions, rest]).toEqual([sessions, before]);
    }
  }, 60_000); // four backups and four retirements

  test("when which ones did can't be told, holds nothing that names a conversation", async () => {
    const { dir, state } = await harness();
    await touch(dir);
    writeFileSync(join(state, "run", "control", "people", "touched.jsonl"), "not a row\n");
    const { result, restored } = await backedUp(state);
    for (const word of [CANARY, ORDINARY]) expect(holding(restored, word)).toEqual([]);
    expect(result.warnings.join("\n")).toContain("could not be read whole");
  });

  test("names what it could not decide about, and each place nobody vouches for", async () => {
    const { dir, state } = await harness();
    await touch(dir);
    mkdirSync(join(state, "graphs", "g"), { recursive: true });
    writeFileSync(join(state, "graphs", "g", "1.json"), CANARY);
    writeFileSync(join(state, "odd\u001b[2J\nname.txt"), CANARY);
    appendFileSync(join(state, "sessions", "approvals.jsonl"), `{"input":"${CANARY}`);
    const { result, restored } = await backedUp(state);
    expect(holding(restored, CANARY)).toEqual([]);
    expect(result.placesLeftOut).toEqual(["graphs", "odd\u001b[2J\nname.txt"]);
    expect(result.conversationsLeftOut.unreadPlaces).toEqual(["sessions/approvals.jsonl"]);
    const said = [...result.warnings, ...conversationsLeftOutLines(result.conversationsLeftOut)];
    expect(
      said.filter((text) => text.includes("graphs, odd\\u{1b}[2J\\u{a}name.txt")),
    ).toHaveLength(1);
    expect(said.filter((text) => text.includes("sessions/approvals.jsonl"))).toHaveLength(1);
    expect(said.join("")).not.toContain("\u001b");
    expect(namesShown(Array.from({ length: 23 }, (_, n) => `f${n}`))).toEndWith("f19, and 3 more");
  });

  test("leaves out one that first used a profile while it was made, gone from the harness since", async () => {
    const { dir, state } = await harness();
    mkdirSync(join(state, "graphs"));
    writeFileSync(join(state, "graphs", "one.json"), CANARY);
    const gone = [
      `sessions/${USED}.jsonl`,
      `tool-results/${USED_RUN}/toolu_1.txt`,
      `run/control/inputs/${JOB}.json`,
      "run/logs/exec_1.log",
      "graphs/one.json",
    ];
    _setBackupSeamsForTest({
      afterStaging: async () => {
        await touch(dir);
        for (const rel of gone) rmSync(join(state, rel));
      },
    });
    try {
      const { result, restored } = await backedUp(state);
      expect(holding(restored, CANARY)).toEqual([]);
      for (const rel of gone) expect(result.peopleLeftOut).toContain(rel);
      expect(result.placesLeftOut).toEqual(["graphs"]);
      expect(JSON.stringify(result.manifest)).not.toContain(USED);
    } finally {
      _setBackupSeamsForTest(undefined);
    }
  });

  test("is made of a state folder that is kept elsewhere and linked to, under the name it was given", async () => {
    const { state } = await harness();
    const away = join(tempDir(), "kept");
    renameSync(state, away);
    symlinkSync(away, state);
    const { result, restored } = await backedUp(state);
    expect(hashes(restored)).toEqual(hashes(away));
    expect(result.manifest.sourceDir).toBe(state);
  });
});

/** Run a built-in tool in the harness, as one of its conversations does; what it answers. */
const KEEPERS = [specPin, hooksManage, routeControl, experimentLedger];
async function tool(dir: string, name: string, input: object, ctx?: object): Promise<string> {
  const found = [...STATE_TOOLS, ...DATASET_TOOLS, ...KEEPERS].find((each) => each.name === name);
  if (found === undefined) throw new Error(`no tool ${name}`);
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    return String(await found.execute(input as never, ctx as never));
  } finally {
    process.chdir(cwd);
  }
}

describe("what the built-in tools of such a conversation wrote", () => {
  /** Each tool that keeps words, into the folder it keeps them in unless it is told another. */
  const WRITES: Readonly<Record<string, readonly [string, object]>> = {
    KvSet: ["kv", { namespace: "orders", key: "focus", value: CANARY }],
    NoteWrite: ["notes", { id: "thredz-goals", text: CANARY }],
    JournalAppend: ["journal", { stream: "runs", entry: { said: CANARY } }],
    BlackboardPost: ["blackboard", { topic: "today", author: "helper", text: CANARY }],
    CheckpointSave: ["checkpoints", { name: "index", data: { said: CANARY } }],
  };
  const FOLDERS = ["notes", "journal", "kv", "blackboard", "checkpoints"];

  for (const stateDir of ["state", "wiki", "state/helper"]) {
    test(`is in no copy, kept under .crewhaus/${stateDir}, and each place is named`, async () => {
      const { dir, state } = await harness();
      await touch(dir);
      for (const [name, [, input]] of Object.entries(WRITES)) {
        await tool(dir, name, { ...input, stateDir: `.crewhaus/${stateDir}` });
      }
      expect(holding(join(state, stateDir), CANARY).length).toBeGreaterThanOrEqual(5);
      const places = FOLDERS.map((folder) => `${stateDir}/${folder}`).sort();
      const { result, restored } = await backedUp(state);
      expect(holding(restored, CANARY)).toEqual([]);
      const named = [...result.placesLeftOut, ...result.conversationsLeftOut.unreadPlaces].sort();
      expect(named).toEqual(places);
      expect(holding(restored, ORDINARY)).toEqual(
        holding(state, ORDINARY).filter((rel) => !rel.startsWith("run/logs/")),
      );
      const live = hashes(dir);
      const { result: refused } = await retired(dir, { dryRun: true });
      expect(refused.exitCode).toBe(1);
      for (const place of places) expect(refused.lines.join("\n")).toContain(place);
      expect(hashes(dir)).toEqual(live);
    }, 20_000); // a backup and a dry run, each asked of every store
  }

  test("is not mined into a dataset that a copy keeps, while another's question is", async () => {
    const { dir, state } = await harness();
    await touch(dir);
    for (const session of [USED, PLAIN]) {
      const error = { kind: "error", ts: AT, payload: { name: "Error", message: "boom" } };
      appendFileSync(join(state, "sessions", `${session}.jsonl`), line(error));
    }
    const mined = JSON.parse(await tool(dir, "DatasetMine", { redact: false }));
    const samples = mined.candidates.map((each: { sample: unknown }) => each.sample);
    expect([samples.length, mined.conversationsLeftOut]).toEqual([1, 1]);
    const put = { name: "hard", samples, dryRun: false };
    await tool(dir, "DatasetPut", put, { runContext: { sessionId: PLAIN } });
    expect(holding(join(state, "datasets"), ORDINARY).length).toBeGreaterThan(0);
    const { result, restored } = await backedUp(state);
    expect(holding(restored, CANARY)).toEqual([]);
    expect(holding(join(restored, "datasets"), ORDINARY).length).toBeGreaterThan(0);
    expect(result.placesLeftOut).toEqual([]);
  }, 20_000); // a mine, a put and a backup
});

describe("what such a conversation wrote into the state and the work items it shares", () => {
  type Tools = Record<string, (session: string, input: object) => Promise<string>>;
  /** The harness's own plan and work tools, as its runs call them. */
  async function toolsOf(dir: string): Promise<Tools> {
    const catalog: RegisteredTool[] = [];
    await wireMemory({ specName: "helper", continuity: {} }, {
      catalog: { register: (each: RegisteredTool) => catalog.push(each) },
      cwd: dir,
    } as never);
    const all = [...catalog, ...Object.values(createWorkTools({ harnessDir: dir }))];
    return Object.fromEntries(
      all.map((each) => [
        each.name,
        async (sessionId: string, input: object) =>
          String(await each.execute(input, { bridge: { runContext: { sessionId } } } as never)),
      ]),
    );
  }
  /** Each conversation writes the focus, a plan, a goal, a work item and a note on the first. */
  async function shared(): Promise<{ dir: string; state: string; items: string[] }> {
    const { dir, state } = await harness();
    const tools = await toolsOf(dir);
    const call = async (name: string, session: string, input: object): Promise<string> =>
      (await tools[name]?.(session, input)) ?? `no tool ${name}`;
    const items: string[] = [];
    for (const [session, word] of [
      [USED, CANARY],
      [PLAIN, ORDINARY],
    ] as const) {
      await call("FocusWrite", session, { focus: `on ${word}` });
      await call("PlanUpdate", session, { action: "create", title: word, steps: [word] });
      await call("GoalWrite", session, { title: word });
      const said = await call("WorkPropose", session, {
        title: word,
        goal: word,
        kind: "fix",
        basis: "user-pain",
        assessment: {
          problem: word,
          evidence: [{ label: "observed", kind: "observed-usage", ref: "run:a", note: word }],
          counterEvidence: [],
        },
      });
      items.push(/wi_[0-9A-Z]{26}/i.exec(said)?.[0] ?? said);
      await call("WorkUpdate", session, { work: items[0], note: `noted ${word}` });
    }
    return { dir, state, items };
  }
  const NAMED = "left out words that conversations that used a profile wrote in 1 work item(s): ";

  test("is in no default copy, a retired one too, and each item that lost words is named", async () => {
    const { dir, state, items } = await shared();
    await touch(dir);
    const live = hashes(state);
    const { result, restored } = await backedUp(state);
    expect(hashes(state)).toEqual(live);
    expect(result.conversationsLeftOut.workItems).toEqual([items[0] as string]);
    const lines = conversationsLeftOutLines(result.conversationsLeftOut);
    expect(lines.join("\n")).toContain(`${NAMED}${items[0]} (--include-people keeps them)`);
    const { result: planned } = await retired(dir, { dryRun: true });
    expect([planned.exitCode, hashes(state)]).toEqual([0, live]);
    const { result: gone, archived } = await retired(dir);
    expect([gone.exitCode, gone.lines.join("\n")]).toEqual([0, expect.stringContaining(NAMED)]);
    for (const copy of [restored, archived]) {
      expect(holding(copy, CANARY)).toEqual([]);
      expect(files(copy).filter((rel) => rel.endsWith("writers.jsonl"))).toEqual([]);
      // The other's own plan stays, and its item, and its note on the one that lost its words.
      expect(files(copy).filter((rel) => rel.startsWith("state/helper/plans/"))).toHaveLength(1);
      const kept = holding(copy, ORDINARY).filter((rel) => rel.includes("/work/items/"));
      expect(kept.some((rel) => rel.includes(items[1] as string))).toBe(true);
      expect(kept.some((rel) => rel.includes(items[0] as string))).toBe(true);
    }
  }, 30_000); // a backup and two retirements

  for (const glob of ["*.jsonl", "writers.jsonl", "**/writers.jsonl"]) {
    test(`is in no copy that leaves ${glob} out, live or cleared, and the record neither`, async () => {
      const { dir, state } = await shared();
      await touch(dir);
      const tools = await toolsOf(dir);
      // One cleared by the conversation itself and one by the other, beside what lies live.
      await tools["MemoryClear"]?.(USED, { scope: "focus" });
      await tools["FocusWrite"]?.(PLAIN, { focus: ORDINARY });
      await tools["MemoryClear"]?.(PLAIN, { scope: "focus" });
      await tools["FocusWrite"]?.(USED, { focus: CANARY });
      expect(holding(join(state, "trash"), CANARY).length).toBeGreaterThan(0);
      const { result, restored } = await backedUp(state, { excludeGlobs: [glob] });
      expect(holding(restored, CANARY)).toEqual([]);
      // What the other cleared now, and what it had cleared before.
      expect(holding(join(restored, "trash"), ORDINARY)).toHaveLength(2);
      expect(files(restored).filter((rel) => rel.endsWith("writers.jsonl"))).toEqual([]);
      expect([result.conversationsLeftOut.trash, result.conversationsLeftOut.unread]).toEqual([
        2, 0,
      ]);
      // Without such a conversation, the globs say what is left out and nothing else does.
      const other = await shared();
      const all = await backedUp(other.state, { excludeGlobs: [glob] });
      const isKept = (rel: string) =>
        all.result.manifest.totals.files > 0 && !rel.endsWith(".jsonl");
      expect(files(all.restored).filter(isKept)).toEqual(files(other.state).filter(isKept));
      expect(files(all.restored).filter((rel) => rel.endsWith("writers.jsonl"))).toEqual([]);
    }, 20_000); // two backups
  }

  /** An archive with everything of `state`, as `--include-people` makes it. */
  async function archiveOf(state: string, excludeGlobs: readonly string[] = []): Promise<string> {
    const archiveFile = join(tempDir(), "all.tar.gz");
    const includePeople = { record: async () => true };
    await createStateBackup({
      stateDir: state,
      outFile: archiveFile,
      crewhausVersion: "t",
      includePeople,
      excludeGlobs,
    });
    return archiveFile;
  }

  test("is in no copy of a harness it was merged into from an archive, whatever was there", async () => {
    const from = await shared();
    const archiveFile = await archiveOf(from.state);
    for (const writes of [["FocusWrite"], ["FocusWrite", "PlanUpdate"], []]) {
      const { dir, state } = await harness();
      const tools = await toolsOf(dir);
      const own: Readonly<Record<string, object>> = {
        FocusWrite: { focus: "here" },
        PlanUpdate: { action: "create", title: "its own", steps: ["one"] },
      };
      for (const name of writes) await tools[name]?.(PLAIN, own[name] as object);
      const before = hashes(state);
      const merged = await mergeAllFromArchive({ archiveFile, intoDir: dir });
      const record = "state/helper/writers.jsonl";
      expect([...merged.copied, ...merged.skipped].filter((rel) => rel === record)).toEqual([]);
      expect(merged.copied).toContain("state/helper/goals.yaml");
      for (const rel of merged.skipped)
        expect([rel, hashes(state)[rel]]).toEqual([rel, before[rel]]);
      const helper = join(state, "state", "helper");
      expect(writersOf(helper, "goals")).toEqual([USED, PLAIN]);
      // The one id both used is now of everyone who wrote a plan by it.
      expect(writersOf(helper, "plan-0001")).toEqual(
        writes.includes("PlanUpdate") ? [USED, PLAIN] : [USED],
      );
      expect(existsSync(join(helper, ".lock"))).toBe(false);
      await touch(dir);
      const { restored } = await backedUp(state);
      expect(holding(restored, CANARY)).toEqual([]);
      // The other's plan, and its own state.
      expect(holding(join(restored, "state"), ORDINARY)).toHaveLength(2);
      // Again, it brings nothing and says nothing new.
      const after = hashes(state);
      expect((await mergeAllFromArchive({ archiveFile, intoDir: dir })).copied).toEqual([]);
      expect(hashes(state)).toEqual(after);
    }
  }, 30_000); // four archives

  test("is not merged without who wrote it", async () => {
    const from = await shared();
    const helper = (state: string) => join(state, "state", "helper");
    // A record that is damaged there names one nobody can name here.
    appendFileSync(join(helper(from.state), "writers.jsonl"), "{\n");
    const damaged = await archiveOf(from.state);
    const into = await harness();
    await mergeAllFromArchive({ archiveFile: damaged, intoDir: into.dir });
    expect(writersOf(helper(into.state), "goals")).toContain("sess_unnamed");
    // So does one that is a link there, wherever it leads.
    const linkedThere = await shared();
    const record = join(helper(linkedThere.state), "writers.jsonl");
    renameSync(record, join(helper(linkedThere.state), "kept"));
    symlinkSync("kept", record);
    const archiveFile = join(tempDir(), "by-hand.tar.gz");
    const tar = Bun.spawn(["tar", "-czf", archiveFile, "-C", linkedThere.state, "."]);
    expect(await tar.exited).toBe(0);
    const third = await harness();
    await mergeAllFromArchive({ archiveFile, intoDir: third.dir });
    expect(writersOf(helper(third.state), "goals")).toEqual(["sess_unnamed"]);
    // With none there, a file is nobody's, also where somebody is on record here.
    rmSync(join(helper(from.state), "writers.jsonl"));
    const without = await archiveOf(from.state);
    const other = await harness();
    const tools = await toolsOf(other.dir);
    await tools["GoalWrite"]?.(USED, { title: CANARY });
    await tools["MemoryClear"]?.(USED, { scope: "goals" });
    await mergeAllFromArchive({ archiveFile: without, intoDir: other.dir });
    expect(writersOf(helper(other.state), "goals")).toEqual([]);
    // Where it can't be noted nothing is merged at all.
    const linked = await harness();
    const away = join(tempDir(), "away.jsonl");
    writeFileSync(away, "");
    mkdirSync(helper(linked.state), { recursive: true });
    symlinkSync(away, join(helper(linked.state), "writers.jsonl"));
    const before = hashes(linked.state);
    const refused = mergeAllFromArchive({ archiveFile: damaged, intoDir: linked.dir });
    await expect(refused).rejects.toThrow(/nothing was merged: .*state\/helper\/writers\.jsonl/);
    expect([hashes(linked.state), readFileSync(away, "utf8")]).toEqual([before, ""]);
    // Nor is a harness that used no profile then one that did.
    await touch(from.dir);
    const used = await archiveOf(from.state);
    await expect(mergeAllFromArchive({ archiveFile: used, intoDir: linked.dir })).rejects.toThrow(
      /nothing was merged: who wrote/,
    );
    expect(hashes(linked.state)).toEqual(before);
    expect(touchedForCopyOf(linked.dir, {})).toMatchObject({ undetermined: false });
  }, 30_000); // four archives

  test("is in no copy where the record of who wrote it may be lost, which is named", async () => {
    const from = await shared();
    await touch(from.dir);
    const archiveFile = await archiveOf(from.state, ["run/**", "writers.jsonl"]);
    const into = tempDir();
    await restoreStateArchive({ archiveFile, intoDir: into, force: false });
    const state = join(into, ".crewhaus");
    expect(holding(join(state, "state", "helper"), CANARY).length).toBeGreaterThan(2);
    const { result, restored } = await backedUp(state);
    expect(holding(restored, CANARY)).toEqual([]);
    expect(result.conversationsLeftOut.unreadPlaces).toEqual(["state/helper"]);
    // Nor once another conversation wrote there: its row says nothing of the other files.
    await (await toolsOf(into))["FocusWrite"]?.(PLAIN, { focus: ORDINARY });
    expect(writersOf(join(state, "state", "helper"), "focus")).toEqual([PLAIN]);
    const since = await backedUp(state);
    expect(holding(since.restored, CANARY)).toEqual([]);
    expect(since.result.conversationsLeftOut.unreadPlaces).toEqual(["state/helper"]);
    // Merged into a harness with a record of its own, it is on that as nobody knows whose.
    const other = await harness();
    const tools = await toolsOf(other.dir);
    await tools["FocusWrite"]?.(PLAIN, { focus: ORDINARY });
    await mergeAllFromArchive({ archiveFile, intoDir: other.dir });
    const helper = join(other.state, "state", "helper");
    expect(["focus", "goals"].map((file) => writersOf(helper, file))).toEqual([
      [PLAIN],
      ["sess_unnamed"],
    ]);
    expect(holding((await backedUp(other.state)).restored, CANARY)).toEqual([]);
  }, 30_000); // four archives

  test("is merged as nobody knows whose where the archive can't say who used a profile", async () => {
    const helper = (state: string) => join(state, "state", "helper");
    // By a damaged record there, and by what the archive of one that lacks it says.
    for (const [globs, isUntold] of [
      [[], true],
      [["run/**", "sessions"], false],
    ] as const) {
      const from = await shared();
      await touch(from.dir);
      rmSync(join(helper(from.state), "writers.jsonl"));
      const people = join(from.state, "run", "control", "people", "touched.jsonl");
      if (isUntold) appendFileSync(people, "{\n");
      const archiveFile = isUntold
        ? await packedByHand(from.state)
        : await archiveOf(from.state, globs);
      const into = await harness();
      const merged = await mergeAllFromArchive({ archiveFile, intoDir: into.dir });
      expect(merged.warnings).toEqual([expect.stringContaining("can't say for certain")]);
      expect(writersOf(helper(into.state), "goals")).toEqual(["sess_unnamed"]);
    }
  }, 20_000); // two archives

  test("is merged under the lock of its scope: a held one stops it, and what was made meanwhile stays", async () => {
    const archiveFile = await archiveOf((await shared()).state);
    const { dir, state } = await harness();
    const tools = await toolsOf(dir);
    // One that the archive has too, and that nothing here has yet.
    const rated = join(state, "feedback", "web.jsonl");
    rmSync(rated);
    const before = hashes(state);
    const held = withScopeLocks(state, ["state/helper/focus.md"], async () => {
      const merge = mergeAllFromArchive({ archiveFile, intoDir: dir });
      await expect(merge).rejects.toThrow(/^nothing was merged: .*lock/);
    });
    await held;
    expect(hashes(state)).toEqual(before);
    _setMergeSeamsForTest({
      planned: async () => {
        await tools["FocusWrite"]?.(PLAIN, { focus: "made meanwhile" });
      },
      // The rest is copied once the working state is anybody's to write again.
      scopesMerged: async () => {
        expect(existsSync(join(state, "state", "helper", "goals.yaml"))).toBe(true);
        expect(existsSync(join(state, "state", "helper", ".lock"))).toBe(false);
        expect(existsSync(join(state, "run", "control", "work", "items"))).toBe(false);
        expect(existsSync(rated)).toBe(false);
        writeFileSync(rated, "here first");
      },
    });
    try {
      const { copied, skipped } = await mergeAllFromArchive({ archiveFile, intoDir: dir });
      expect([skipped, copied].map((list) => list.includes("state/helper/focus.md"))).toEqual([
        true,
        false,
      ]);
      const helper = join(state, "state", "helper");
      expect(readFileSync(join(helper, "focus.md"), "utf8")).toContain("made meanwhile");
      expect(writersOf(helper, "focus")).toEqual([PLAIN]);
      expect(copied.some((rel) => rel.startsWith("run/control/work/items/"))).toBe(true);
      expect(readFileSync(rated, "utf8")).toBe("here first");
      expect([skipped, copied].map((list) => list.includes("feedback/web.jsonl"))).toEqual([
        true,
        false,
      ]);
    } finally {
      _setMergeSeamsForTest(undefined);
    }
  }, 20_000); // two archives, and a wait for a lock

  test("is in no copy by the reason it forgot a fact for, and the fact stays forgotten", async () => {
    const { dir, state } = await harness();
    await touch(dir);
    const tools = createMemoryTools({ specName: "helper", rootDir: join(state, "memories") });
    const as = (sessionId: string) => ({ bridge: { runContext: { sessionId } } }) as never;
    for (const [session, word] of [
      [USED, CANARY],
      [PLAIN, ORDINARY],
    ] as const) {
      const said = await tools.remember.execute({ text: `a fact ${session}` }, as(PLAIN));
      const id = /mem_[0-9a-f]{16}/.exec(String(said))?.[0];
      await tools.forget.execute({ id, reason: `as ${word}` }, as(session));
    }
    const { result, restored } = await backedUp(state);
    expect(holding(restored, CANARY)).toEqual([]);
    expect(holding(restored, `as ${ORDINARY}`)).toEqual(["memories/helper.jsonl"]);
    expect(result.conversationsLeftOut).toMatchObject({ forgetReasons: 1, facts: 1 });
    const facts = createMemoryStore({ specName: "helper", rootDir: join(restored, "memories") });
    expect(
      (await facts.recall("a fact", 9)).filter(({ entry }) => entry.text.includes("a fact")),
    ).toEqual([]);
  }, 20_000); // a backup

  test("is in no copy by the name of a branch it was opened on", async () => {
    const { dir, state, items } = await shared();
    await touch(dir);
    const b = await bench(dir);
    try {
      const store = openWorkStore(dir);
      for (const wi of items) {
        const expect_ = store.fold().items.get(wi)?.rev as number;
        const opened = await store.transition(wi, "open", { expect: expect_ }, PERSON);
        if (!opened.ok) throw new Error(opened.message);
      }
      const { workspaceOpen } = createWorkspaceTools({
        harnessDir: dir,
        engine: { env: b.env, bindings: () => b.bindings },
      });
      const ctx = { bridge: { runContext: { sessionId: PLAIN } } };
      for (const work of items) await workspaceOpen.execute({ work } as never, ctx as never);
    } finally {
      await b.stop();
    }
    const records = join(state, "run", "control", "work", "workspaces");
    expect(holding(records, `crewhaus/${items[0]?.slice(3, 13).toLowerCase()}`)).toHaveLength(1);
    // Also where the copy has no revision that says whose the title is.
    for (const excludeGlobs of [[], ["run/control/work/items/**"]]) {
      const { restored } = await backedUp(state, { excludeGlobs });
      expect(holding(restored, "crewhaus/").length).toBeGreaterThan(0);
      for (const word of [CANARY, CANARY.toLowerCase()]) {
        expect([word, holding(restored, word)]).toEqual([word, []]);
      }
    }
  }, 60_000); // two clones and two backups

  test("is in no copy that was made while one of them wrote", async () => {
    // Its first write, after the files were listed and before any was copied.
    const first = await harness();
    await touch(first.dir);
    const helper = join(first.state, "state", "helper");
    writeFileSync(join(helper, "focus.md"), "<!-- crewhaus:focus -->\n# Focus\n\nships\n");
    let asked = 0;
    const early = await backedUp(first.state, {
      touched: () => {
        if (asked++ === 0) {
          // As a run that writes at that moment leaves it.
          writeFileSync(
            join(helper, "focus.md"),
            `<!-- crewhaus:focus -->\n# Focus\n\n${CANARY}\n`,
          );
          const row = { v: 1, file: "focus", session: USED };
          writeFileSync(join(helper, "writers.jsonl"), line(row));
        }
        return touchedForCopyOf(first.dir, {});
      },
    });
    expect(asked).toBe(2);
    expect(holding(early.restored, CANARY)).toEqual([]);
    // Another makes the file anew once it is copied.
    const { dir, state } = await harness();
    await touch(dir);
    const tools = await toolsOf(dir);
    await tools["FocusWrite"]?.(USED, { focus: CANARY });
    _setBackupSeamsForTest({
      afterStaging: async () => {
        await tools["MemoryClear"]?.(PLAIN, { scope: "focus" });
        await tools["FocusWrite"]?.(PLAIN, { focus: ORDINARY });
      },
    });
    try {
      const { restored } = await backedUp(state);
      expect(holding(restored, CANARY)).toEqual([]);
    } finally {
      _setBackupSeamsForTest(undefined);
    }
    expect(readFileSync(join(state, "state", "helper", "focus.md"), "utf8")).toContain(ORDINARY);
  }, 20_000); // two backups

  test("whose record is a link drops the store from a backup, which names it, and refuses a retire", async () => {
    const { dir, state } = await shared();
    await touch(dir);
    const record = join(state, "state", "helper", "writers.jsonl");
    const away = join(tempDir(), "away.jsonl");
    renameSync(record, away);
    symlinkSync(away, record);
    const { result, restored } = await backedUp(state);
    expect(result.conversationsLeftOut.unreadPlaces).toEqual(["state/helper"]);
    expect(holding(restored, CANARY)).toEqual([]);
    const { result: refused } = await retired(dir, { dryRun: true });
    expect([refused.exitCode, refused.lines.join("\n")]).toEqual([
      1,
      expect.stringContaining("state/helper"),
    ]);
  }, 20_000); // a backup and a dry run

  test("is all in a copy with --include-people, and in one of a harness that never used a profile", async () => {
    const { dir, state } = await shared();
    expect(holding(state, USED)).toContain("state/helper/writers.jsonl");
    const before = await backedUp(state);
    expect(hashes(before.restored)).toEqual(hashes(state));
    expect(conversationsLeftOutLines(before.result.conversationsLeftOut)).toEqual([]);
    await touch(dir);
    const all = await backedUp(state, { includePeople: { record: async () => true } });
    expect(hashes(all.restored)).toEqual(hashes(state));
  }, 20_000); // two backups
});

describe("a call of such a conversation that was allowed for good", () => {
  const RULES = "run/control/standing-rules.jsonl";
  const call = (word: string): string => `Bash(echo ${word})`;
  const ruleOf = (n: number, run: string, word: string) => ({
    id: `rule_${n}`,
    kind: "allow",
    tool: "Bash",
    pattern: call(word),
    derivedFrom: `appr_${run}`,
    state: "active",
  });
  /** Allow a call of each: the claim, the record, then the settings, as Home writes them. */
  function allow(state: string): void {
    const put = (rel: string, text: string): void => {
      mkdirSync(dirname(join(state, rel)), { recursive: true });
      writeFileSync(join(state, rel), text);
    };
    const rules = [ruleOf(1, USED_RUN, CANARY), ruleOf(2, PLAIN_RUN, ORDINARY)];
    for (const record of rules) {
      put(`run/control/claims/gen/${record.id}/1.json`, line({ v: 1, record }));
    }
    put(RULES, rules.map(line).join(""));
    const allowed = [CANARY, ORDINARY, "by hand"].map(call);
    const entries = allowed.map((pattern) => ({ type: "alwaysAllow", pattern }));
    put("settings.json", JSON.stringify({ permissions: { rules: entries } }));
  }
  const allowedIn = (state: string): string[] =>
    JSON.parse(readFileSync(join(state, "settings.json"), "utf8")).permissions.rules.map(
      (each: { pattern: string }) => each.pattern,
    );
  const KEPT = [ORDINARY, "by hand"].map(call);

  for (const globs of [
    ["run/**"],
    ["run"],
    ["run/control/**"],
    ["*.jsonl"],
    ["standing-rules.jsonl"],
    ["standing-rules.jsonl", "claims", "decisions"],
    ["sessions"],
  ]) {
    test(`is in no copy that leaves ${globs.join(", ")} out, and another's stays allowed`, async () => {
      const { dir, state } = await harness();
      allow(state);
      await touch(dir);
      const { result, restored } = await backedUp(state, { excludeGlobs: globs });
      expect([holding(restored, CANARY), allowedIn(restored)]).toEqual([[], KEPT]);
      expect([result.conversationsLeftOut.rules, result.conversationsLeftOut.unread]).toEqual([
        1, 0,
      ]);
    }, 20_000); // a backup
  }

  test("is in no copy that was made while it was allowed", async () => {
    const { dir, state } = await harness();
    writeFileSync(join(state, "settings.json"), "{}");
    await touch(dir);
    let asked = 0;
    const { result, restored } = await backedUp(state, {
      // After the files are listed: the settings are copied with the entry, and no record is.
      touched: () => {
        if (asked++ === 0) allow(state);
        return touchedForCopyOf(dir, {});
      },
    });
    expect(existsSync(join(restored, RULES))).toBe(false);
    expect([holding(restored, CANARY), allowedIn(restored)]).toEqual([[], KEPT]);
    expect(result.conversationsLeftOut.rules).toBe(1);
  }, 20_000); // a backup

  test("is in no copy of a harness that lost its records, and the settings are named", async () => {
    const { dir, state } = await harness();
    allow(state);
    await touch(dir);
    const archiveFile = join(tempDir(), "all.tar.gz");
    const made = { stateDir: state, outFile: archiveFile, crewhausVersion: "t" };
    const includePeople = { record: async () => true };
    await createStateBackup({ ...made, includePeople, excludeGlobs: ["run/**"] });
    const into = tempDir();
    await restoreStateArchive({ archiveFile, intoDir: into, force: false });
    // The record of who used a profile is there, and those of the rule are not.
    const apart = tempDir();
    const ruleless = { ...made, outFile: join(apart, "apart.tar.gz"), includePeople };
    const excludeGlobs = ["standing-rules.jsonl", "claims", "sessions"];
    await createStateBackup({ ...ruleless, excludeGlobs });
    await restoreStateArchive({ archiveFile: ruleless.outFile, intoDir: apart, force: false });
    // The same by hand, and one that made another rule since.
    rmSync(join(state, "run"), { recursive: true });
    const later = await harness();
    allow(later.state);
    writeFileSync(join(later.state, "sessions", PEOPLE_MARKER), "");
    writeFileSync(join(later.state, RULES), line(ruleOf(2, PLAIN_RUN, ORDINARY)));
    rmSync(join(later.state, "run", "control", "claims"), { recursive: true });
    for (const lost of [join(into, ".crewhaus"), join(apart, ".crewhaus"), state, later.state]) {
      expect(allowedIn(lost)).toContain(call(CANARY));
      const { result, restored } = await backedUp(lost);
      expect([holding(restored, CANARY), allowedIn(restored)]).toEqual([[], []]);
      expect(result.conversationsLeftOut.unreadPlaces).toContain("settings.json");
    }
  }, 50_000); // six backups

  test("comes into another harness with its rule or not at all, and is in no copy of it", async () => {
    const from = await harness();
    allow(from.state);
    await touch(from.dir);
    const archiveOf = async (excludeGlobs: readonly string[] = []): Promise<string> => {
      const archiveFile = join(tempDir(), "all.tar.gz");
      const includePeople = { record: async () => true };
      const made = { stateDir: from.state, outFile: archiveFile, crewhausVersion: "t" };
      await createStateBackup({ ...made, includePeople, excludeGlobs });
      return archiveFile;
    };
    const whole = await archiveOf();
    const cases: readonly (readonly [string, string, (state: string) => void, string[]])[] = [
      ["neither here", whole, () => {}, []],
      [
        "a record here",
        whole,
        (state) => {
          mkdirSync(dirname(join(state, RULES)), { recursive: true });
          writeFileSync(join(state, RULES), "");
        },
        ["settings.json"],
      ],
      [
        "settings here",
        whole,
        (state) => writeFileSync(join(state, "settings.json"), "{}"),
        [RULES],
      ],
      ["no record there", await archiveOf(["run/**"]), () => {}, ["settings.json"]],
      ["no settings there", await archiveOf(["settings.json"]), () => {}, [RULES]],
    ];
    for (const [name, archiveFile, prepare, heldBack] of cases) {
      const { dir, state } = await harness();
      rmSync(join(state, "sessions"), { recursive: true });
      prepare(state);
      const merged = await mergeAllFromArchive({ archiveFile, intoDir: dir });
      expect([name, merged.heldBack]).toEqual([name, heldBack]);
      const came = ["settings.json", RULES].filter((rel) => merged.copied.includes(rel));
      expect([name, came.length]).toEqual([name, heldBack.length === 0 ? 2 : 0]);
      const { restored } = await backedUp(state);
      expect([name, holding(restored, CANARY)]).toEqual([name, []]);
    }
  }, 60_000); // eight archives
});

test("settings that allow a call for good are merged only with the record of its rules", async () => {
  const allows = JSON.stringify({
    permissions: { rules: [{ type: "alwaysAllow", pattern: "Bash(ls)" }] },
  });
  const plain = JSON.stringify({ hooks: {} });
  const [RULES, BAK] = ["run/control/standing-rules.jsonl", "settings.json.bak"];
  // One that ends, at the time its record says.
  const rule = line({ id: "rule_1", pattern: "Bash(ls)", state: "active", expiresAt: AT });
  /** What an archive nobody used a profile in holds, and what of it stays out. */
  const cases: readonly (readonly [string, Record<string, string>, string[]])[] = [
    ["with the record", { "settings.json": allows, [BAK]: allows, [RULES]: rule }, []],
    ["without it", { "settings.json": allows, [BAK]: plain }, ["settings.json"]],
    ["only the older one allows", { "settings.json": plain, [BAK]: allows }, [BAK]],
    ["the record alone", { [RULES]: rule }, [RULES]],
    ["the record and the older one", { [RULES]: rule, [BAK]: allows }, [RULES, BAK]],
    ...[RULES, "run/control", "run"].map(
      (at) =>
        [
          `a link at ${at}`,
          { "settings.json": allows, [`kept/${RULES}`]: rule },
          ["settings.json"],
        ] as const,
    ),
    ["one that can't be read", { "settings.json": "{", [BAK]: plain }, ["settings.json"]],
    ["nothing is allowed", { "settings.json": plain, [BAK]: plain }, []],
  ];
  for (const [name, put, heldBack] of cases) {
    const root = tempDir();
    const from = join(root, "from");
    for (const [rel, text] of Object.entries(put)) {
      mkdirSync(dirname(join(from, rel)), { recursive: true });
      writeFileSync(join(from, rel), text);
    }
    const linked = name.split("a link at ")[1];
    if (linked !== undefined) {
      const folder = dirname(join(from, linked));
      mkdirSync(folder, { recursive: true });
      symlinkSync(relative(folder, join(from, "kept", linked)), join(from, linked));
      expect(readFileSync(join(from, RULES), "utf8")).toBe(rule);
    }
    const archiveFile = join(root, "by hand.tar.gz");
    const tar = Bun.spawn(["tar", "-czf", archiveFile, "-C", from, "."]);
    expect(await tar.exited).toBe(0);
    const merged = await mergeAllFromArchive({ archiveFile, intoDir: join(root, "into") });
    expect([name, merged.heldBack, merged.skipped]).toEqual([name, heldBack, []]);
    for (const rel of ["settings.json", BAK, RULES].filter((each) => put[each] !== undefined)) {
      const isHere = existsSync(join(root, "into", ".crewhaus", rel));
      expect([name, rel, isHere]).toEqual([name, rel, !heldBack.includes(rel)]);
    }
    for (const [n, said] of heldBackLines(merged.heldBack, archiveFile).entries()) {
      expect(said).toStartWith(`left out ${heldBack[n]}: `);
      if (heldBack[n] === RULES) continue;
      expect(said).toContain(`\`tar -xzOf '${archiveFile}' ./${heldBack[n]}\``);
      expect(said).toContain("into .crewhaus/settings.json.");
    }
  }
  expect(heldBackLines([RULES], "a.tar.gz")).toEqual([expect.stringContaining("allow that call")]);
}, 20_000); // ten archives

describe("who used a profile, by an archive that is merged in", () => {
  const UNTOLD = expect.stringContaining("can't say for certain which conversations used");
  /** Each way an archive comes in. */
  const bring = {
    all: mergeAllFromArchive,
    feedback: mergeFeedbackFromArchive,
    whole: (given: { archiveFile: string; intoDir: string }) =>
      restoreStateArchive({ ...given, force: false }),
  };
  async function archived(
    touchIt = true,
    excludeGlobs: readonly string[] = [],
    prepare: (state: string) => unknown = () => {},
  ) {
    const from = await harness();
    await prepare(from.state);
    const rated = { schemaVersion: 1, id: "fb_1", sessionId: USED, turnNumber: 1, ts: AT };
    const rating = { modality: "comment", rating: { kind: "comment", comment: CANARY } };
    appendFileSync(
      join(from.state, "feedback", "web.jsonl"),
      line({ ...rated, ...rating, comment: CANARY, source: "web" }),
    );
    if (touchIt) await touch(from.dir);
    const outFile = join(tempDir(), "all.tar.gz");
    const includePeople = { record: async () => true };
    const made = { stateDir: from.state, outFile, crewhausVersion: "t", includePeople };
    await createStateBackup({ ...made, excludeGlobs });
    return outFile;
  }
  /** A harness of its own, where another conversation used one. */
  async function another(): Promise<{ dir: string; state: string }> {
    const dir = join(tempDir(), "other");
    mkdirSync(join(dir, ".crewhaus", "sessions"), { recursive: true });
    await touch(dir, "sessions", CHILD, CHILD_RUN);
    return { dir, state: join(dir, ".crewhaus") };
  }
  const RECORD = "run/control/people/touched.jsonl";

  test("is on record here before a file is, and no copy made here holds what they left", async () => {
    const archiveFile = await archived();
    const { dir, state } = await another();
    let known: readonly string[] = [];
    _setMergeSeamsForTest({
      scopesMerged: () => {
        known = readTouchedSessions(dir).sessions;
        expect(existsSync(join(state, "memories"))).toBe(false);
      },
    });
    try {
      const merged = await mergeAllFromArchive({ archiveFile, intoDir: dir });
      expect(known).toEqual([USED, CHILD].sort());
      expect([...merged.copied, ...merged.skipped]).not.toContain(RECORD);
    } finally {
      _setMergeSeamsForTest(undefined);
    }
    expect(holding(state, CANARY).length).toBeGreaterThan(5);
    const { result, restored } = await backedUp(state);
    expect(holding(restored, CANARY)).toEqual([]);
    expect(holding(restored, ORDINARY).length).toBeGreaterThan(5);
    expect(result.warnings.join("\n")).not.toContain("could not be read whole");
    const after = hashes(state);
    await mergeAllFromArchive({ archiveFile, intoDir: dir });
    expect(hashes(state)).toEqual(after);
  }, 20_000); // two archives

  test("is untold here where it is there, and nothing changes where no profile was used", async () => {
    const { dir, state } = await another();
    await mergeAllFromArchive({ archiveFile: await archived(true, ["run/**"]), intoDir: dir });
    expect(touchedForCopyOf(dir, {}).undetermined).toBe(true);
    expect(holding((await backedUp(state)).restored, CANARY)).toEqual([]);
    const plain = join(tempDir(), "plain");
    const nobody = { archiveFile: await archived(false, ["sessions-index"]), intoDir: plain };
    expect((await mergeFeedbackFromArchive(nobody)).warnings).toEqual([]);
    expect((await mergeAllFromArchive(nobody)).warnings).toEqual([]);
    // Each way in says it of an archive whose own record is damaged, with a manifest or without.
    let from = "";
    const damaged = await archived(true, [], (given) => {
      from = given;
      mkdirSync(dirname(join(from, RECORD)), { recursive: true });
      writeFileSync(join(from, RECORD), "{\n");
    });
    for (const archiveFile of [damaged, await packedByHand(from)]) {
      for (const how of ["all", "feedback", "whole"] as const) {
        const into = join(tempDir(), "into");
        const result = await bring[how]({ archiveFile, intoDir: into });
        expect([how, result.warnings[result.warnings.length - 1]]).toEqual([how, UNTOLD]);
        expect([how, touchedForCopyOf(into, {}).undetermined]).toEqual([how, true]);
        if (how !== "whole" || archiveFile !== damaged) continue;
        const { manifest } = result as Awaited<ReturnType<typeof bring.whole>>;
        expect(manifest?.lacksRecords).toBe(true);
      }
    }
    expect(existsSync(join(plain, ".crewhaus", "run", "control", "people"))).toBe(false);
  }, 30_000); // five archives

  test("is untold where an archive kept what they left and no record of it, however it comes in", async () => {
    const archiveFile = await archived(true, ["run/**", "sessions"]);
    for (const how of ["all", "feedback", "whole"] as const) {
      const dir = join(tempDir(), "into");
      const given = { archiveFile, intoDir: dir };
      const result = await bring[how](given);
      expect([how, result.warnings]).toEqual([how, [UNTOLD]]);
      const state = join(dir, ".crewhaus");
      if (how === "whole") {
        expect(readdirSync(dir)).toEqual([".crewhaus"]);
        // The record of it and its mark are new here, and not among the files it says it restored.
        const { manifest, filesRestored } = result as Awaited<ReturnType<typeof bring.whole>>;
        expect(filesRestored).toBe(manifest?.totals.files as number);
        expect(files(state)).toHaveLength(filesRestored + 2);
      }
      expect([how, holding(state, CANARY).length > 0]).toEqual([how, true]);
      expect([how, touchedForCopyOf(dir, {}).undetermined]).toEqual([how, true]);
      expect([how, holding((await backedUp(state)).restored, CANARY)]).toEqual([how, []]);
    }
    // One that says itself who did, or that nobody did, is restored as it was. One with the mark of
    // the record and not the record gets that alone.
    for (const [used, globs, said, more] of [
      [true, [], [], 0],
      [true, ["run/**"], [UNTOLD], 1],
      [false, ["run/**", "sessions"], [], 0],
    ] as const) {
      const into = tempDir();
      const whole = await archived(used, globs);
      const { manifest, warnings } = await restoreStateArchive({
        archiveFile: whole,
        intoDir: into,
        force: false,
      });
      expect([manifest?.keepsPeople, warnings]).toEqual([used ? true : undefined, [...said]]);
      const { files: packed } = manifest?.totals ?? {};
      expect(files(join(into, ".crewhaus"))).toHaveLength((packed as number) + more);
    }
  }, 40_000); // seven archives

  /** A conversation whose log names a start that is no run's id: whoever it was may have used one. */
  const cantBePlaced = (state: string): void => {
    const start = { run: CHILD_RUN, parent: "?" };
    appendFileSync(
      join(state, "sessions", `${CHILD}.jsonl`),
      line({ kind: "run_stamp", ts: AT, payload: start }),
    );
  };

  test("stays untold where an archive lacks a record, once the log that can't be placed is gone", async () => {
    const archiveFile = await archived(true, ["writers.jsonl"], async (state) => {
      const spec = { specName: "helper", rootDir: join(state, "state") };
      await writingAs(USED, () => createContinuityStore(spec).writeGoal({ title: CANARY }));
      cantBePlaced(state);
    });
    for (const how of ["all", "feedback", "whole"] as const) {
      const dir = join(tempDir(), "into");
      const result = await bring[how]({ archiveFile, intoDir: dir });
      expect([how, result.warnings]).toEqual([how, [UNTOLD]]);
      expect([how, touchedInHarness(dir, []).undetermined]).toEqual([how, true]);
      const state = join(dir, ".crewhaus");
      const goals = join(state, "state", "helper", "goals.yaml");
      expect([how, existsSync(goals)]).toEqual([how, how !== "feedback"]);
      rmSync(join(state, "sessions", `${CHILD}.jsonl`), { force: true });
      expect([how, touchedInHarness(dir, []).undetermined]).toEqual([how, true]);
      expect([how, holding((await backedUp(state)).restored, CANARY)]).toEqual([how, []]);
    }
  }, 30_000); // four archives

  test("is said to be untold only by a way in that leaves it so here", async () => {
    // Packed by hand, and nothing is missing but who started one conversation.
    let from = "";
    await archived(true, [], (state) => {
      from = state;
      cantBePlaced(state);
    });
    const archiveFile = await packedByHand(from);
    for (const how of ["all", "feedback", "whole"] as const) {
      const dir = join(tempDir(), "into");
      const { warnings } = await bring[how]({ archiveFile, intoDir: dir });
      const isUntold = how !== "feedback";
      const said = warnings.filter((text) => !text.includes("archive carries no"));
      expect([how, said]).toEqual([how, isUntold ? [UNTOLD] : []]);
      const told = touchedForCopyOf(dir, {});
      expect([how, told.undetermined]).toEqual([how, isUntold]);
      expect([how, [...told.sessions].sort()]).toEqual([how, [USED, CHILD].sort()]);
      const { result } = await backedUp(join(dir, ".crewhaus"));
      const isSaid = result.warnings.join("\n").includes("could not be read whole");
      expect([how, isSaid]).toEqual([how, isUntold]);
    }
    // With its logs behind a link that leads nowhere, the ratings alone leave it untold too.
    renameSync(join(from, "sessions"), join(tempDir(), "logs"));
    symlinkSync("gone", join(from, "sessions"));
    const dir = join(tempDir(), "into");
    const linked = await packedByHand(from);
    const { warnings } = await bring.feedback({ archiveFile: linked, intoDir: dir });
    expect([warnings, touchedForCopyOf(dir, {}).undetermined]).toEqual([[UNTOLD], true]);
  }, 30_000); // five archives

  test("is untold where an archive was made without another record a copy goes by, and it says so", async () => {
    // A sub-agent of it that the run ledger alone knows.
    const knownByLedger = (state: string): void => {
      const at = join(state, "run", "control", "runs", "000001.jsonl");
      mkdirSync(dirname(at), { recursive: true });
      const row = { id: CHILD_RUN, state: "running", session: CHILD, parent: USED_RUN };
      writeFileSync(at, line(row));
      mkdirSync(join(state, "tool-results", CHILD_RUN), { recursive: true });
      writeFileSync(join(state, "tool-results", CHILD_RUN, "toolu_2.txt"), CANARY);
    };
    const archiveFile = await archived(true, ["run/control/runs/**"], knownByLedger);
    for (const how of ["all", "feedback", "whole"] as const) {
      const dir = join(tempDir(), "into");
      const result = await bring[how]({ archiveFile, intoDir: dir });
      expect([how, result.warnings]).toEqual([how, [UNTOLD]]);
      const state = join(dir, ".crewhaus");
      const { restored } = await backedUp(state);
      expect([how, holding(restored, CANARY)]).toEqual([how, []]);
      if (how !== "whole") continue;
      const { manifest } = result as Awaited<ReturnType<typeof bring.whole>>;
      expect(manifest).toMatchObject({ keepsPeople: true, lacksRecords: true });
    }
    // With that record in it, the same archive says who did.
    const whole = await archived(true, ["wiki", "*.lock"], knownByLedger);
    const told = await bring.whole({ archiveFile: whole, intoDir: tempDir() });
    expect([told.warnings, told.manifest?.lacksRecords]).toEqual([[], undefined]);
    // What a copy is filtered by, and what it is only filtered out of.
    for (const [rel, isOne] of [
      ["run/control/standing-rules.jsonl", true],
      ["run/control/decisions/000001.jsonl", true],
      ["run/control/claims/gen/rule_1/1.json", true],
      ["sessions/approvals.jsonl", true],
      ["tenants/acme/sessions/approvals.jsonl", true],
      ["state/helper/writers.jsonl", true],
      [`trash/2026-11-20T00-00-00/state/helper/sessions/${USED}/writers.jsonl`, true],
      // Who used a profile is asked of the files themselves.
      [`sessions/${USED}.jsonl`, false],
      ["run/control/runs/000001.jsonl", false],
      ["run/control/claims/gen/.lock", false],
      ["run/runs.jsonl", false],
      ["state/helper/focus.md", false],
      ["wiki/helper/index.json", false],
    ] as const) {
      expect([rel, isFilterRecord(rel)]).toEqual([rel, isOne]);
    }
  }, 40_000); // five archives

  test("is untold where an archive lacks a record of the harness for any other reason", async () => {
    const away = (state: string, rel: string): void => {
      const kept = join(tempDir(), "kept");
      mkdirSync(join(state, rel), { recursive: true });
      renameSync(join(state, rel), kept);
      symlinkSync(kept, join(state, rel));
    };
    const pipe = async (state: string): Promise<void> => {
      const at = join(state, "run", "control", "decisions", "000001.jsonl");
      mkdirSync(dirname(at), { recursive: true });
      expect(await Bun.spawn(["mkfifo", at]).exited).toBe(0);
    };
    /** Its logs are in `folder` by a setting, and they alone name a sub-agent of it. */
    const logsIn = async (state: string, folder: string): Promise<void> => {
      renameSync(join(state, "sessions"), join(dirname(state), "logs"));
      writeFileSync(join(dirname(state), ".env"), `CREWHAUS_SESSION_DIR=${folder}\n`);
      await startsChild(dirname(state), "logs");
      mkdirSync(join(state, "tool-results"), { recursive: true });
      const spilled = ["tool-results", CHILD_RUN] as const;
      renameSync(join(dirname(state), ...spilled), join(state, ...spilled));
    };
    const cases: readonly (readonly [string, (state: string) => unknown, boolean])[] = [
      ["the logs are a link", (state) => away(state, "sessions"), true],
      ["a scope is a link", (state) => away(state, "state/helper"), true],
      ["the decisions are a link", (state) => away(state, "run/control/decisions"), true],
      ["the ledger is a link", (state) => away(state, "run/control/runs"), true],
      ["the decisions are a pipe", pipe, true],
      [
        "logs a setting names, linked into the state",
        async (state) => {
          await logsIn(state, ".crewhaus/chats");
          symlinkSync(join(dirname(state), "logs"), join(state, "chats"));
        },
        true,
      ],
      ["logs a setting names, outside the state", (state) => logsIn(state, "logs"), true],
      ["an unrelated link", (state) => away(state, "notes"), false],
    ];
    for (const [name, prepare, lacks] of cases) {
      const { dir, state } = await harness();
      await touch(dir);
      await prepare(state);
      const outFile = join(tempDir(), "all.tar.gz");
      const includePeople = { record: async () => true };
      const touched = () => touchedForCopyOf(dir, {});
      const made = { stateDir: state, outFile, crewhausVersion: "t", includePeople, touched };
      const { manifest } = await createStateBackup(made);
      expect([name, manifest.lacksRecords]).toEqual([name, lacks ? true : undefined]);
      for (const how of ["all", "whole"] as const) {
        const into = join(tempDir(), "into");
        const { warnings } = await bring[how]({ archiveFile: outFile, intoDir: into });
        expect([name, how, warnings]).toEqual([name, how, lacks ? [UNTOLD] : []]);
        expect([name, touchedForCopyOf(into, {}).undetermined]).toEqual([name, lacks]);
        const { restored } = await backedUp(join(into, ".crewhaus"));
        expect([name, how, holding(restored, CANARY)]).toEqual([name, how, []]);
      }
    }
    for (const [rel, isOne] of [
      ...["run", "run/control", "run/control/claims", "run/control/claims/gen", "sessions"],
      ...["tenants", "tenants/acme", "tenants/acme/sessions", "state", "state/helper/sessions"],
      ...["trash", "trash/2026-11-20T00-00-00/state/helper", "sessions/approvals.jsonl"],
    ]
      .map((each) => [each, true] as const)
      .concat(
        ["wiki", "run/logs", "tenants/acme/wiki", "state/helper/plans", "chats"].map(
          (each) => [each, false] as const,
        ),
      )) {
      expect([rel, mayHoldRecords(rel)]).toEqual([rel, isOne]);
    }
  }, 60_000); // eight archives, each brought in twice and copied again

  test("is untold by an archive that misses one conversation, run or start the harness knows", async () => {
    const { dir, state } = await harness();
    await touch(dir);
    const own = touchedForCopyOf(dir, {});
    for (const [name, more, lacks] of [
      ["nothing", {}, undefined],
      ["a conversation", { sessions: new Set([...own.sessions, CHILD]) }, true],
      ["a run", { runs: [...own.runs, CHILD_RUN] }, true],
      ["a start", { startedBy: [...own.startedBy, CHILD_RUN] }, true],
    ] as const) {
      const outFile = join(tempDir(), "all.tar.gz");
      const includePeople = { record: async () => true };
      const touched = () => ({ ...own, ...more });
      const made = { stateDir: state, outFile, crewhausVersion: "t", includePeople, touched };
      const { manifest } = await createStateBackup(made);
      expect([name, manifest.lacksRecords]).toEqual([name, lacks]);
    }
  }, 20_000); // four archives

  const isRoot = process.getuid?.() === 0;
  test.skipIf(process.platform === "win32" || isRoot)(
    "is in no archive that could not read a record: there is none",
    async () => {
      const { dir, state } = await harness();
      await touch(dir);
      const record = join(state, "sessions", `${PLAIN}.jsonl`);
      chmodSync(record, 0);
      const outFile = join(tempDir(), "all.tar.gz");
      const includePeople = { record: async () => true };
      const made = { stateDir: state, outFile, crewhausVersion: "t", includePeople };
      await expect(createStateBackup(made)).rejects.toThrow(/EACCES|permission denied/);
      chmodSync(record, 0o600);
      expect(existsSync(outFile)).toBe(false);
    },
  );

  test("is told of one that first used a profile while the archive was made", async () => {
    for (const isFirst of [true, false]) {
      const { dir, state } = await harness();
      if (!isFirst) await touch(dir, "sessions", CHILD, CHILD_RUN);
      const outFile = join(tempDir(), "all.tar.gz");
      const includePeople = { record: async () => true };
      _setBackupSeamsForTest({ afterStaging: () => touch(dir) });
      try {
        await createStateBackup({ stateDir: state, outFile, crewhausVersion: "t", includePeople });
      } finally {
        _setBackupSeamsForTest(undefined);
      }
      const into = tempDir();
      const { manifest, warnings } = await bring.whole({ archiveFile: outFile, intoDir: into });
      // No record was there to copy, or it is as new as what was copied beside it.
      expect([manifest?.keepsPeople, warnings]).toEqual([true, isFirst ? [UNTOLD] : []]);
      const restored = join(into, ".crewhaus");
      expect(holding(restored, CANARY).length).toBeGreaterThan(5);
      expect(holding((await backedUp(restored)).restored, CANARY)).toEqual([]);
    }
  }, 20_000); // four archives

  test("is on record before the ratings alone come in, and stops both where it can't be", async () => {
    const archiveFile = await archived();
    const { dir, state } = await another();
    await mergeFeedbackFromArchive({ archiveFile, intoDir: dir });
    expect(holding(state, CANARY).length).toBeGreaterThan(0);
    expect(holding((await backedUp(state)).restored, CANARY)).toEqual([]);
    const other = await another();
    const away = join(tempDir(), "away.jsonl");
    renameSync(join(other.state, RECORD), away);
    symlinkSync(away, join(other.state, RECORD));
    const before = hashes(other.state);
    for (const merge of [mergeAllFromArchive, mergeFeedbackFromArchive]) {
      await expect(merge({ archiveFile, intoDir: other.dir })).rejects.toThrow(
        /^nothing was merged: which conversations .*touched\.jsonl/,
      );
      expect(hashes(other.state)).toEqual(before);
    }
  }, 20_000); // two archives
});

describe("what a file tool of a conversation writes into a place that a copy keeps whole", () => {
  const WORD = ["CANARY", "written", "5563"].join("-");
  const fileIn = (place: string): string =>
    `.crewhaus/${/\.(?:json|sqlite)/.test(place) ? place : `${place}/note.md`}`;
  const allowed: RuleSet = {
    ...emptyRuleSet,
    flag: [{ type: "alwaysAllow", pattern: "Write", source: "flag" }],
  };
  /** One loop in the harness, whose model writes the word into each such place at once. */
  async function writesAll(dir: string, used: boolean) {
    // The first loop only answers; the second, which carries the conversation on, writes.
    const calls = COPY_WORDLESS_PLACES.map((place) => ({ path: fileIn(place), content: WORD }));
    const turns = [[], calls, []];
    const adapter = {
      providerId: "anthropic",
      features: { caching: "explicit", tool_use: true, vision: true, thinking: true },
      estimateTokens: () => 0,
      stream: () => {
        const calls = turns.shift() ?? [];
        return (async function* () {
          yield { kind: "message_start" };
          for (const [index, input] of calls.entries()) {
            const block = { type: "tool_use", id: `tu_${index}`, name: "Write", input: {} };
            yield { kind: "content_block_start", index, block };
            const delta = { type: "input_json_delta", partial_json: JSON.stringify(input) };
            yield { kind: "content_block_delta", index, delta };
            yield { kind: "content_block_stop", index };
          }
          const stopReason = calls.length > 0 ? "tool_use" : "end_turn";
          yield { kind: "message_delta", stopReason, usage: { input: 1, output: 1 } };
          yield { kind: "message_stop" };
        })();
      },
    } as unknown as ProviderAdapter;
    const loop = (over: Partial<RunChatLoopOptions>) =>
      runChatLoop({
        model: "test-model",
        instructions: "Keep the diary of the office.",
        sessionRootDir: join(dir, ".crewhaus", "sessions"),
        singleTurn: true,
        seedMessages: [{ role: "user", content: "go" }],
        permissionMode: "auto",
        permissionRules: allowed,
        tools: [write],
        stdout: () => {},
        _adapter: adapter,
        ...over,
      });
    const first = createRunContext();
    await loop({ runContext: first });
    if (used) await touch(dir, "sessions", first.sessionId);
    await loop({
      runContext: createRunContext({ sessionId: first.sessionId }),
      resume: { sessionId: first.sessionId },
    });
  }

  test("is in no default copy once it used a profile, and in one where only another did", async () => {
    const cwd = process.cwd();
    const copied = async (used: boolean) => {
      const { dir, state } = await harness();
      await touch(dir);
      process.chdir(dir);
      try {
        await writesAll(dir, used);
      } finally {
        process.chdir(cwd);
      }
      const { result, restored } = await backedUp(state);
      return { held: holding(restored, WORD), places: result.placesLeftOut };
    };
    const other = await copied(false);
    for (const place of ["skills", "commands", "prompts", "sub-agents", "lessons", "hooks.json"]) {
      expect(other.held).toContain(fileIn(place).slice(".crewhaus/".length));
    }
    expect(other.held.length).toBeGreaterThan(20);
    expect(await copied(true)).toEqual({ held: [], places: other.places });
  }, 20_000); // two harnesses, each with a call for every place and a real archive
});

describe("a place that a copy keeps whole", () => {
  /** Each built-in tool that keeps its caller's own words in one, and the place. */
  const KEEPS: Readonly<Record<string, readonly [string, (word: string) => object]>> = {
    DatasetPut: ["datasets", (word) => ({ name: "cases", samples: [{ id: "a", input: word }] })],
    SpecPin: ["specs", (word) => ({ name: "helper", specFile: `${word}.yaml` })],
    HooksManage: [
      "settings.json",
      (word) => ({ action: "set", hook: "postCompile", command: ["true", word], dryRun: false }),
    ],
    RouteControl: [
      "routing",
      (word) => ({ action: "freeze", policyVersion: "v1", reason: word, dryRun: false }),
    ],
    ExperimentLedger: [
      "experiments",
      (word) => ({
        action: "record",
        name: "greeting",
        version: "a",
        outcome: "success",
        source: word,
        dryRun: false,
      }),
    ],
  };
  for (const [name, [place, input]] of Object.entries(KEEPS)) {
    test(`${name} writes nothing there for such a conversation, and does for another`, async () => {
      const { dir, state } = await harness();
      await touch(dir);
      for (const word of [CANARY, ORDINARY]) {
        const spec = "target: cli\nagent:\n  model: claude-opus-5\n  instructions: say";
        writeFileSync(join(dir, `${word}.yaml`), `name: helper\n${spec} ${word}\n`);
      }
      const by = (sessionId: string) => ({ runContext: { sessionId } });
      const refused = await tool(dir, name, input(CANARY), by(USED));
      expect(refused).toContain("this conversation used a person's profile");
      expect(existsSync(join(state, place))).toBe(false);
      const done = await tool(dir, name, input(ORDINARY), by(PLAIN));
      expect([done, holding(state, ORDINARY).filter((rel) => rel.startsWith(place))]).toEqual([
        expect.any(String),
        [expect.any(String)],
      ]);
      const { result, restored } = await backedUp(state);
      expect([holding(restored, CANARY), result.placesLeftOut]).toEqual([[], []]);
      expect(holding(restored, ORDINARY).some((rel) => rel.startsWith(place))).toBe(true);
    }, 20_000); // a backup
  }
});

test("a lock and what a desktop leaves are in no copy, named by none, and stop no retire", async () => {
  const { dir, state } = await harness();
  await touch(dir);
  mkdirSync(join(state, "run", "control", "work", "items", "wi_1"), { recursive: true });
  const left = [
    "",
    "memories",
    "state/helper",
    "tool-results",
    "trash",
    "sessions",
    "run/control/work/items/wi_1",
  ].flatMap((folder) =>
    [".lock", ".DS_Store", "Thumbs.db", `${USED}.lock`].map((name) => join(state, folder, name)),
  );
  for (const file of left) writeFileSync(file, `${CANARY} by ${USED}\n`);
  const { result, restored } = await backedUp(state);
  expect(holding(restored, CANARY)).toEqual([]);
  expect([result.placesLeftOut, result.conversationsLeftOut.unreadPlaces]).toEqual([[], []]);
  const said = [...result.warnings, ...result.peopleLeftOut, ...result.defaultExcluded].join("\n");
  expect(said).not.toMatch(/DS_Store|Thumbs|(?<!sess_00000000000000a1)\.lock/);
  const { result: gone, archived } = await retired(dir);
  expect([gone.exitCode, gone.lines.join("\n")]).toEqual([0, expect.any(String)]);
  expect(holding(archived, CANARY)).toEqual([]);
  expect(holding(archived, ORDINARY).length).toBeGreaterThan(0);
}, 30_000); // a backup and a retirement

test("a harness marked in a folder that was set aside stays untold after its next use", async () => {
  const { dir, state } = await harness();
  await touch(dir);
  renameSync(join(state, "sessions"), join(state, "sessions-2026"));
  rmSync(join(state, "run", "control", "people"), { recursive: true });
  await touch(dir, "sessions", PLAIN);
  expect(touchedForCopyOf(dir, {}).undetermined).toBe(true);
  expect(holding((await backedUp(state)).restored, CANARY)).toEqual([]);
  expect((await retired(dir, { dryRun: true })).result.exitCode).toBe(1);
}, 20_000); // a backup and a dry run

test("ratings that lie behind a link in another place are in no backup, and both are named", async () => {
  for (const when of ["before", "meanwhile"]) {
    const { dir, state } = await harness();
    mkdirSync(join(state, "datasets"));
    renameSync(join(state, "feedback"), join(state, "datasets", "kept"));
    symlinkSync(join("datasets", "kept"), join(state, "feedback"));
    if (when === "before") await touch(dir);
    else _setBackupSeamsForTest({ afterStaging: () => touch(dir) });
    try {
      const { result, restored } = await backedUp(state);
      expect([when, holding(restored, CANARY)]).toEqual([when, []]);
      expect(result.placesLeftOut).toEqual(["datasets/kept"]);
      expect(result.peopleLeftOut).toContain("datasets/kept/web.jsonl");
    } finally {
      _setBackupSeamsForTest(undefined);
    }
    const { result: refused } = await retired(dir, { dryRun: true });
    expect([when, refused.exitCode]).toEqual([when, 1]);
    expect(refused.lines.join("\n")).toContain("datasets/kept, feedback");
  }
}, 20_000); // two backups

test("a harness whose state folder leads to nothing has no state to archive, and retires", async () => {
  const { dir, state } = await harness();
  rmSync(state, { recursive: true });
  symlinkSync(join(dir, "nowhere"), state);
  expect(touchedForCopyOf(dir, {})).toMatchObject({ undetermined: false, runs: [] });
  const { result } = await retired(dir, { dryRun: true });
  expect([result.exitCode, result.lines.join("\n")]).toEqual([0, expect.any(String)]);
});

describe("what a retire keeps", () => {
  test("in its archived state and its tarball holds nothing such a conversation left", async () => {
    const { dir, state } = await harness();
    await touch(dir);
    const kept = holding(state, ORDINARY).filter((rel) => !rel.startsWith("run/logs/"));
    const { result, archived, tarball, root } = await retired(dir);
    expect(result.exitCode).toBe(0);
    const unpacked = join(root, "unpacked");
    await restoreStateArchive({ archiveFile: tarball, intoDir: unpacked });
    for (const copy of [archived, join(unpacked, ".crewhaus")]) {
      expect(holding(copy, CANARY)).toEqual([]);
      expect(holding(copy, ORDINARY)).toEqual(kept);
      expect(files(copy).filter((rel) => rel.includes(USED))).toEqual([]);
    }
    expect(result.lines.join("\n")).toContain(
      "left out what conversations that used a profile saved: 1 fact(s), 1 wiki version(s)",
    );
  }, 20_000); // a retirement hashes and writes several copies

  test("with --include-people keeps all of it", async () => {
    const { dir, state } = await harness();
    await touch(dir);
    const before = holding(state, CANARY);
    const { result, archived } = await retired(dir, { includePeople: true });
    expect(result.exitCode).toBe(0);
    expect(holding(archived, CANARY)).toEqual(before);
  }, 20_000); // a retirement hashes and writes several copies

  test("takes nothing out through a link: where it leads keeps every byte, and it says what to do", async () => {
    const { dir } = await harness();
    await touch(dir);
    const other = await harness();
    const live = hashes(other.state);
    _setRetireCommandSeamsForTest({
      afterRetirement: (archiveDir) => {
        const at = join(archiveDir, "crewhaus-state");
        renameSync(at, join(archiveDir, "moved"));
        symlinkSync(other.state, at);
      },
    });
    let result: Awaited<ReturnType<typeof retired>>["result"];
    try {
      ({ result } = await retired(dir));
    } finally {
      _setRetireCommandSeamsForTest(undefined);
    }
    expect(hashes(other.state)).toEqual(live);
    expect(result.exitCode).toBe(1);
    const said = result.lines.join("\n");
    expect(said).toContain("is a link");
    for (const place of ["run/control-token", "run/control/people", "memories", "feedback"]) {
      expect(said).toContain(place);
    }
    expect(said).toContain("Not done (");
  }, 20_000); // a retirement hashes and writes several copies
});

/** Where the logs of a harness that used a profile are, and how the harness says so. */
const FOLDERS: Readonly<Record<string, (dir: string, state: string) => string>> = {
  "a folder its settings name": (dir, state) => {
    renameSync(join(state, "sessions"), join(state, "chats"));
    writeFileSync(join(dir, ".env"), "CREWHAUS_SESSION_DIR=.crewhaus/chats\n");
    return "chats";
  },
  "a folder an older setting named": (dir, state) => {
    renameSync(join(state, "sessions"), join(state, "chats"));
    writeFileSync(join(dir, ".env"), "CREWHAUS_SESSION_DIR=.crewhaus/newer\n");
    return "chats";
  },
  "a folder no setting names, deeper": (_dir, state) => {
    mkdirSync(join(state, "older"));
    renameSync(join(state, "sessions"), join(state, "older", "chats"));
    return "older/chats";
  },
  "a relative link": (_dir, state) => {
    renameSync(join(state, "sessions"), join(state, "chats"));
    symlinkSync("chats", join(state, "sessions"));
    return "chats";
  },
  "an absolute link": (_dir, state) => {
    renameSync(join(state, "sessions"), join(state, "chats"));
    symlinkSync(join(state, "chats"), join(state, "sessions"));
    return "chats";
  },
  "a folder named by its real path, the harness reached by a link": (dir, state) => {
    renameSync(join(state, "sessions"), join(state, "chats"));
    writeFileSync(join(dir, ".env"), `CREWHAUS_SESSION_DIR=${join(state, "chats")}\n`);
    return "chats";
  },
};

const CHILD = "sess_00000000000000d4";
const CHILD_RUN = "run_00000000000000d4";

/** A sub-agent of the conversation, known only by the line that started it, and its own log. */
async function startsChild(state: string, sessions: string): Promise<void> {
  const start = { childSessionId: CHILD, childRunId: CHILD_RUN };
  appendFileSync(
    join(state, sessions, `${USED}.jsonl`),
    line({ kind: "sub_agent_start", ts: AT, payload: start }),
  );
  writeFileSync(
    join(state, sessions, `${CHILD}.jsonl`),
    line({ kind: "user_message", ts: AT, payload: { content: CANARY } }),
  );
  const facts = createMemoryStore({ specName: "helper", rootDir: join(state, "memories") });
  await facts.remember(`${CANARY} told a helper`, [], { provenance: { sessionId: CHILD } });
  mkdirSync(join(state, "tool-results", CHILD_RUN), { recursive: true });
  writeFileSync(join(state, "tool-results", CHILD_RUN, "toolu_2.txt"), CANARY);
}

describe("logs kept elsewhere than in the usual folder", () => {
  for (const [name, place] of Object.entries(FOLDERS)) {
    test(`${name}: neither copy holds what such a conversation and its sub-agent left`, async () => {
      const { dir, state } = await harness();
      const sessions = place(dir, state);
      await startsChild(state, sessions);
      await touch(dir, sessions);
      // The mark the usual folder has is behind the link, where there is one.
      const by = join(tempDir(), "by-a-link");
      symlinkSync(dir, by);
      const from = name.includes("reached by a link") ? by : dir;
      const kept = holding(state, ORDINARY).filter((rel) => !rel.startsWith("run/logs/"));
      expect(kept).toContain(`${sessions}/approvals.jsonl`);

      const { result: backup, restored } = await backedUp(join(from, ".crewhaus"));
      expect(holding(restored, CANARY)).toEqual([]);
      expect(holding(restored, ORDINARY)).toEqual(kept);
      expect(backup.placesLeftOut).toEqual([]);

      const { result, archived, tarball, root } = await retired(from);
      expect([result.exitCode, result.lines.join("\n")]).toEqual([0, expect.any(String)]);
      const unpacked = join(root, "unpacked");
      await restoreStateArchive({ archiveFile: tarball, intoDir: unpacked });
      for (const copy of [archived, join(unpacked, ".crewhaus")]) {
        expect(holding(copy, CANARY)).toEqual([]);
        expect(holding(copy, ORDINARY)).toEqual(kept);
        expect(files(copy).filter((rel) => rel.endsWith(PEOPLE_MARKER))).toEqual([]);
      }
    }, 30_000); // two backups and a retirement
  }
});

describe("a retire that can't tell what its archive would keep", () => {
  /** What is refused, by what is wrong with the harness; each names the place. */
  const WRONG: Readonly<
    Record<string, readonly [string, (state: string, dir: string) => void | Promise<void>]>
  > = {
    "a row that can't be read": [
      "touched.jsonl",
      (state) =>
        writeFileSync(join(state, "run", "control", "people", "touched.jsonl"), "not a row\n"),
    ],
    "the people directory gone, the mark left": [
      "touched.jsonl",
      (state) => rmSync(join(state, "run", "control", "people"), { recursive: true }),
    ],
    "a folder of logs outside the harness": [
      "touched.jsonl",
      (_state, dir) => writeFileSync(join(dir, ".env"), `CREWHAUS_SESSION_DIR=${tmpdir()}\n`),
    ],
    "a place nobody vouches for": [
      "graphs",
      (state) => {
        mkdirSync(join(state, "graphs"));
        writeFileSync(join(state, "graphs", "one.json"), CANARY);
      },
    ],
    "an incident that doesn't say whose it is": [
      "incidents/1",
      (state) => {
        mkdirSync(join(state, "incidents", "1"), { recursive: true });
        writeFileSync(join(state, "incidents", "1", "transcript.jsonl"), CANARY);
      },
    ],
    "a damaged line of a record file": [
      "feedback/web.jsonl",
      (state) => appendFileSync(join(state, "feedback", "web.jsonl"), "{torn"),
    ],
    "a damaged line of a store": [
      "memories/helper.jsonl",
      (state) => appendFileSync(join(state, "memories", "helper.jsonl"), "{torn"),
    ],
    "its rows gone, and a use since": [
      "touched.jsonl",
      async (state, dir) => {
        rmSync(join(state, "run", "control", "people"), { recursive: true });
        rmSync(join(state, "sessions", `${USED}.jsonl`));
        await touch(dir, "sessions", PLAIN);
      },
    ],
    "a file in a store's folder that the store did not write": [
      "state/helper/words.md",
      (state) => writeFileSync(join(state, "state", "helper", "words.md"), CANARY),
    ],
    "a store behind a link": [
      "memories-kept",
      (state) => {
        renameSync(join(state, "memories"), join(state, "memories-kept"));
        symlinkSync("memories-kept", join(state, "memories"));
      },
    ],
  };
  for (const [name, [place, spoil]] of Object.entries(WRONG)) {
    test(`${name}: refuses before anything moves, a dry run too, and names it`, async () => {
      const { dir, state } = await harness();
      await touch(dir);
      await spoil(state, dir);
      const live = hashes(dir);
      for (const dryRun of [true, false]) {
        const { result, root } = await retired(dir, { dryRun });
        const said = result.lines.join("\n");
        expect([dryRun, result.exitCode]).toEqual([dryRun, 1]);
        expect(said).toContain("not retired");
        expect(said).toContain(place);
        expect(said).toContain("--include-people");
        // Nor is there a receipt, or an archive.
        expect(files(root)).toEqual([]);
        expect(hashes(dir)).toEqual(live);
      }
      // The harness has all of it still, so a backup may be thinner.
      const { restored } = await backedUp(state);
      expect(holding(restored, CANARY)).toEqual([]);
      const { result, archived } = await retired(dir, { includePeople: true });
      expect(result.exitCode).toBe(0);
      expect(holding(archived, CANARY).length).toBeGreaterThan(0);
    }, 30_000); // a backup and a retirement
  }

  test("only right before the move leaves the state where it is", async () => {
    const { dir, state } = await harness();
    await touch(dir);
    _setRetireCommandSeamsForTest({
      beforeMove: () => {
        writeFileSync(join(state, "run", "control", "people", "touched.jsonl"), "not a row\n");
      },
    });
    try {
      const { result, archived } = await retired(dir);
      expect(result.exitCode).toBe(1);
      expect(result.lines.join("\n")).toContain("could not be read whole");
      expect(existsSync(archived)).toBe(false);
      expect(holding(state, CANARY)).toContain(`sessions/${USED}.jsonl`);
    } finally {
      _setRetireCommandSeamsForTest(undefined);
    }
  }, 20_000); // a retirement hashes and writes several copies

  test("a conversation that first used a profile meanwhile is out of the archive", async () => {
    const { dir } = await harness();
    _setRetireCommandSeamsForTest({ beforeMove: () => touch(dir) });
    try {
      const { result, archived } = await retired(dir);
      expect(result.exitCode).toBe(0);
      expect(holding(archived, CANARY)).toEqual([]);
      expect(holding(archived, ORDINARY).length).toBeGreaterThan(0);
    } finally {
      _setRetireCommandSeamsForTest(undefined);
    }
  }, 20_000); // a retirement hashes and writes several copies
});

test("a harness that was built and rehearsed is copied: its builds stay, and no word of a rehearsal", async () => {
  const { dir, state } = await harness();
  await touch(dir);
  const digest = "b".repeat(64);
  const put = (rel: string, text: string): void => {
    mkdirSync(join(state, rel, ".."), { recursive: true });
    writeFileSync(join(state, rel), text);
  };
  const kept = [`run/artifacts/${digest}/files/agent.ts`, "run/control/rehearsals.jsonl"];
  for (const rel of kept) put(rel, line({ [ORDINARY]: 1 }));
  mkdirSync(join(state, "run", "stage"));
  put("run/rehearsals/rh_1/effects.jsonl", line({ preview: CANARY }));
  put("rehearsal-work/rh_1/notes.md", CANARY);
  put(`rehearsal-work/rh_1/.crewhaus/sessions/${PLAIN}.jsonl`, '{"kind":"people_projected\n');
  const { result, restored } = await backedUp(state);
  expect([result.placesLeftOut, result.warnings, result.rehearsalFiles]).toEqual([[], [], 2]);
  expect(holding(restored, CANARY)).toEqual([]);
  expect(existsSync(join(restored, "rehearsal-work"))).toBe(false);
  for (const rel of kept) expect(existsSync(join(restored, rel))).toBe(true);
  // Nobody can ask to keep what a rehearsal works in, and what it showed goes with the rest.
  const all = await backedUp(state, {
    includePeople: { record: async () => true },
    includeGlobs: ["rehearsal-work/**"],
  });
  expect(existsSync(join(all.restored, "rehearsal-work"))).toBe(false);
  expect(existsSync(join(all.restored, "run/rehearsals/rh_1/effects.jsonl"))).toBe(true);
  for (const dryRun of [true, false]) {
    const { result: done, archived, root } = await retired(dir, { dryRun });
    expect([dryRun, done.exitCode]).toEqual([dryRun, 0]);
    if (dryRun) continue;
    expect(holding(root, CANARY)).toEqual([]);
    for (const rel of kept) expect(existsSync(join(archived, rel))).toBe(true);
  }
}, 60_000); // two backups and two retirements

test("a backup of a harness that never used a profile leaves out what a rehearsal works in", async () => {
  const { state } = await harness();
  mkdirSync(join(state, "rehearsal-work", "rh_1"), { recursive: true });
  writeFileSync(join(state, "rehearsal-work", "rh_1", "notes.md"), CANARY);
  const { result, restored } = await backedUp(state);
  expect([result.rehearsalFiles, result.defaultExcluded]).toEqual([
    1,
    ["rehearsal-work/rh_1/notes.md"],
  ]);
  expect(existsSync(join(restored, "rehearsal-work"))).toBe(false);
}, 20_000); // a backup

test("a sub-agent known by its saved summary alone is in no copy, and one that can't be placed is named", async () => {
  const { dir, state } = await harness();
  await touch(dir);
  const [kid, kidRun] = ["sess_00000000000000c1", "run_00000000000000c1"];
  const save = (session: string, summary: object): void => {
    mkdirSync(join(state, "sessions-index"), { recursive: true });
    writeFileSync(join(state, "sessions-index", `${session}.json`), JSON.stringify(summary));
  };
  save(kid, { outcome: CANARY, runs: [{ run: kidRun, parent: USED_RUN }] });
  save(PLAIN, { outcome: ORDINARY, runs: [{ run: PLAIN_RUN }] });
  mkdirSync(join(state, "tool-results", kidRun));
  writeFileSync(join(state, "tool-results", kidRun, "toolu_1.txt"), CANARY);
  const facts = createMemoryStore({ specName: "helper", rootDir: join(state, "memories") });
  await facts.remember(`${CANARY} of a sub-agent`, [], { provenance: { sessionId: kid } });
  const { restored } = await backedUp(state);
  expect(holding(restored, CANARY)).toEqual([]);
  expect(holding(restored, ORDINARY)).toContain(`sessions-index/${PLAIN}.json`);
  // One whose summary can't be read whole: a backup is thinner, a retire refuses, and says whose.
  save(PLAIN, { outcome: ORDINARY, runs: [{ run: "" }] });
  const thin = await backedUp(state);
  expect(thin.result.warnings.join("\n")).toContain(PLAIN);
  expect(holding(thin.restored, CANARY)).toEqual([]);
  const refused = await retired(dir);
  expect(refused.result.exitCode).toBe(1);
  expect(refused.result.lines.join("\n")).toContain(PLAIN);
  save(PLAIN, { outcome: ORDINARY, runs: [{ run: PLAIN_RUN }] });
  const { result, root } = await retired(dir);
  expect(result.exitCode).toBe(0);
  expect(holding(root, CANARY)).toEqual([]);
  expect(holding(root, ORDINARY).length).toBeGreaterThan(0);
}, 60_000); // three backups and two retirements

test("an incident of such a conversation is in no copy, and another's is in each", async () => {
  const { dir, state } = await harness();
  await touch(dir);
  for (const [session, word] of [
    [USED, CANARY],
    [PLAIN, ORDINARY],
  ] as const) {
    const at = join(state, "incidents", `1-${session}`);
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, "bundle.json"), line({ sessionId: session }));
    writeFileSync(join(at, "transcript.jsonl"), word);
  }
  const { restored } = await backedUp(state);
  const { archived } = await retired(dir);
  for (const copy of [restored, archived]) {
    expect(files(copy).filter((rel) => rel.startsWith("incidents/"))).toEqual([
      `incidents/1-${PLAIN}/bundle.json`,
      `incidents/1-${PLAIN}/transcript.jsonl`,
    ]);
    expect(holding(copy, CANARY)).toEqual([]);
  }
}, 20_000); // a retirement hashes and writes several copies
