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
import { createContinuityStore, moveToTrash } from "@crewhaus/continuity-store";
import { mintId } from "@crewhaus/control-contract";
import { PEOPLE_MARKER, appendTouchedRow, readTouchedSessions } from "@crewhaus/control-records";
import { createMemoryStore } from "@crewhaus/memory-store";
import { DATASET_TOOLS } from "@crewhaus/tool-dataset";
import { specPin } from "@crewhaus/tool-deploy";
import { hooksManage } from "@crewhaus/tool-fleet";
import { experimentLedger, routeControl } from "@crewhaus/tool-routing";
import { STATE_TOOLS } from "@crewhaus/tool-state";
import { createWikiStore } from "@crewhaus/wiki-store";
import { touchedForCopyOf } from "./people-touched";
import { type HeavyRetireSteps, _setRetireCommandSeamsForTest, retireCommand } from "./retire-cmd";
import {
  _setBackupSeamsForTest,
  conversationsLeftOutLines,
  createStateBackup,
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
const touch = async (dir: string, sessions = "sessions", session: string = USED): Promise<void> => {
  const row = {
    at: AT,
    session,
    run: session === USED ? USED_RUN : PLAIN_RUN,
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

/** What each count is for {@link saves}, once. */
const ONE_CONVERSATION = {
  facts: 1,
  wikiVersions: 1,
  workingMemory: 1,
  trash: 1,
  evidenceQuotes: 0,
  unread: 0,
  unreadPlaces: [],
  approvals: 1,
  ratings: 3,
  reviews: 3,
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
    expect(files(cut.restored).filter((rel) => rel.startsWith("run/"))).toEqual([]);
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
