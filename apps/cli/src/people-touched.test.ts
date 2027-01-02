/**
 * The learning verbs leave out every conversation that used a person's profile: by its own
 * log, or by the harness's people records. Each verb's session loop goes through the one
 * helper, and a pin below says so.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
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
import { join } from "node:path";
import {
  leftOutLine,
  sessionFoldersOf,
  touchedForCopyOf,
  touchedIn,
  withoutTouched,
} from "./people-touched";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const BY_LOG = "sess_00000000000000a1";
const BY_RECORD = "sess_00000000000000a2";
const PLAIN = "sess_00000000000000b3";

describe("withoutTouched", () => {
  test("leaves out a conversation whose log, or whose harness, says it used a profile", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "people-touched-")));
    dirs.push(dir);
    const sessions = join(dir, ".crewhaus", "sessions");
    mkdirSync(sessions, { recursive: true });
    const line = (kind: string) => `${JSON.stringify({ kind, payload: {} })}\n`;
    writeFileSync(
      join(sessions, `${BY_LOG}.jsonl`),
      line("user_message") + line("people_projected"),
    );
    writeFileSync(join(sessions, `${BY_RECORD}.jsonl`), line("user_message"));
    writeFileSync(join(sessions, `${PLAIN}.jsonl`), line("user_message") + line("people_withheld"));
    const people = join(dir, ".crewhaus", "run", "control", "people");
    mkdirSync(people, { recursive: true });
    writeFileSync(
      join(people, "touched.jsonl"),
      `${JSON.stringify({ v: 1, at: "2026-11-20T00:00:00.000Z", session: BY_RECORD })}\n`,
    );
    const read = withoutTouched(dir, sessions, [BY_LOG, BY_RECORD, PLAIN]);
    expect(read).toMatchObject({ kept: [PLAIN], leftOut: 2, undetermined: false, refused: [] });
    expect([BY_LOG, BY_RECORD, PLAIN].map(read.leaves)).toEqual([true, true, false]);
    expect(leftOutLine("distill", 2)).toBe(
      "[distill] left out 2 conversation(s) that used a person's profile, or may have\n",
    );
  });

  test("a conversation that can't be placed is left out by itself, and so is one its saved summary tells of", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "people-touched-")));
    dirs.push(dir);
    const state = join(dir, ".crewhaus");
    const sessions = join(state, "sessions");
    const [run, KID] = ["run_00000000000000a1", "sess_00000000000000c7"];
    for (const at of [sessions, join(state, "sessions-index"), join(state, "run/control/people")]) {
      mkdirSync(at, { recursive: true });
    }
    writeFileSync(join(sessions, `${BY_LOG}.jsonl`), '{"kind":"run_stamp\n');
    for (const id of [KID, PLAIN]) {
      writeFileSync(join(sessions, `${id}.jsonl`), `${JSON.stringify({ kind: "user_message" })}\n`);
    }
    const runs = [{ run: "run_00000000000000c7", parent: run }];
    writeFileSync(join(state, "sessions-index", `${KID}.json`), JSON.stringify({ runs }));
    const row = { v: 1, at: "2026-11-20T00:00:00.000Z", session: BY_RECORD, run };
    const file = join(state, "run/control/people/touched.jsonl");
    writeFileSync(file, `${JSON.stringify(row)}\n`);
    expect(withoutTouched(dir, sessions, [BY_LOG, KID, PLAIN])).toMatchObject({
      kept: [PLAIN],
      leftOut: 2,
      undetermined: false,
    });
  });

  test("people records that cannot be read whole leave every conversation out, and say why", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "people-touched-")));
    dirs.push(dir);
    const sessions = join(dir, ".crewhaus", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(
      join(sessions, `${PLAIN}.jsonl`),
      `${JSON.stringify({ kind: "user_message" })}\n`,
    );
    const people = join(dir, ".crewhaus", "run", "control", "people");
    mkdirSync(people, { recursive: true });
    writeFileSync(join(people, "touched.jsonl"), "not a row\n");
    const read = withoutTouched(dir, sessions, [PLAIN]);
    expect(read).toMatchObject({ kept: [], leftOut: 1, undetermined: true, refused: [] });
    expect(read.leaves(PLAIN)).toBe(true);
    expect(leftOutLine("distill", 1, true)).toContain("could not be read whole");
  });

  test("every folder the harness and this command keep logs in is asked, and one that can't be read", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "people-touched-")));
    dirs.push(dir);
    const [usual, moved, named] = [
      join(dir, ".crewhaus", "sessions"),
      join(dir, "talks"),
      join(dir, "elsewhere"),
    ] as [string, string, string];
    const start = (child: string) =>
      `${JSON.stringify({ kind: "sub_agent_start", payload: { childSessionId: child } })}\n`;
    for (const folder of [usual, moved, named]) mkdirSync(folder, { recursive: true });
    writeFileSync(join(moved, `${BY_RECORD}.jsonl`), start(BY_LOG));
    writeFileSync(join(named, `${BY_RECORD}.jsonl`), start(PLAIN));
    writeFileSync(join(dir, ".env"), "CREWHAUS_SESSION_DIR=talks\n");
    expect(sessionFoldersOf(dir, {})).toEqual([moved, usual]);
    expect(sessionFoldersOf(dir, { CREWHAUS_SESSION_DIR: named })).toEqual([moved, usual, named]);
    const none = { sessions: new Set(), undetermined: false };
    expect(touchedIn(dir, usual)).toEqual(none);
    const people = join(dir, ".crewhaus", "run", "control", "people");
    mkdirSync(people, { recursive: true });
    const row = { v: 1, at: "2026-11-20T00:00:00.000Z", session: BY_RECORD };
    writeFileSync(join(people, "touched.jsonl"), `${JSON.stringify(row)}\n`);
    expect([...touchedIn(dir, usual).sessions].sort()).toEqual([BY_LOG, BY_RECORD]);
    // A folder outside the harness says nothing of one that holds no people records.
    writeFileSync(join(dir, ".env"), `CREWHAUS_SESSION_DIR=${tmpdir()}\n`);
    expect(sessionFoldersOf(dir, {})).toBe("unreadable");
    expect(touchedIn(dir, usual).undetermined).toBe(true);
    rmSync(people, { recursive: true });
    expect(touchedIn(dir, usual)).toEqual(none);
    // Nor does it when the mark is in a folder of the state that nobody names.
    mkdirSync(join(dir, ".crewhaus", "older"));
    writeFileSync(join(dir, ".crewhaus", "older", ".people"), "");
    expect(touchedIn(dir, usual).undetermined).toBe(true);
  });

  test("a conversation is asked about by the id its files have, and by both of them", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "people-touched-")));
    dirs.push(dir);
    const sessions = join(dir, ".crewhaus", "sessions");
    mkdirSync(sessions, { recursive: true });
    const plain = `${JSON.stringify({ kind: "user_message", payload: {} })}\n`;
    for (const id of [BY_LOG, PLAIN]) {
      writeFileSync(join(sessions, `${id}.jsonl`), plain);
      writeFileSync(join(sessions, `${id}.events.jsonl`), plain);
    }
    writeFileSync(
      join(sessions, `${BY_LOG}.events.jsonl`),
      '{"kind":"people_context","slot":"asker","grant":"pgr_x","rev":1,"items":1,"withheld":0}\n',
    );
    const others = [PLAIN.toUpperCase(), PLAIN.replace("sess", "Sess"), `${PLAIN}.events`];
    const read = withoutTouched(dir, sessions, [BY_LOG, PLAIN, ...others]);
    expect(read).toMatchObject({ kept: [PLAIN], leftOut: 1, refused: others, unread: 3 });
    expect([BY_LOG, PLAIN, ...others].map(read.leaves)).toEqual([true, false, true, true, true]);
    // Nor is a rating under another spelling gone by, whoever was asked about.
    expect(others.map(withoutTouched(dir, sessions, [PLAIN]).leaves)).toEqual([true, true, true]);
  });

  test("each learning verb's session loop leaves them out", () => {
    const cli = readFileSync(join(import.meta.dir, "index.ts"), "utf8");
    // Each names itself to the one place that asks, by one of its three doors.
    const asked = [
      ...cli.matchAll(
        /\b(?:learnable|learnFrom|gatherTurnsAndFeedback(?:BySource)?|recentSessions|readRecentSessionEvents)\(\s*["`]([^"`]+)["`]/g,
      ),
    ].map(([, verb]) => verb);
    expect(asked.sort()).toEqual(
      [
        "advise",
        "auto-distill",
        "dataset mine",
        "dataset refresh-goldens",
        "distill",
        "eval coverage",
        "failures report",
        "faq distill",
        "fewshot harvest",
        "graders suggest",
        "intents",
        "judge calibrate",
        // `justification calibrate` and `justification preflight`.
        "justification ${action}",
        "lessons",
        "optimize --ratings",
        "permissions suggest",
        "pii tune",
        "security corpus",
        "sessions export",
        "tools audit",
        "watchme",
      ].sort(),
    );
    // A log or a feedback file is read as the harness's own in every one of them, by these
    // readers.
    expect(cli.split("readOwnFile(").length - 1).toBe(3);
    expect(cli).not.toContain("readFeedbackDir(");
    const watchme = readFileSync(join(import.meta.dir, "watchme-report.ts"), "utf8");
    expect(watchme.split("deps.touched()").length - 1).toBe(1);
    expect(watchme).toContain("if (ownFilesLeaveOut(opts.crewhausDir, own, held) !== undefined");
  });

  test("a function that knows where the logs are and opens files itself is one of these", () => {
    /** What each one opens, or why what it reads of a log is learned by nobody. */
    const decided: Readonly<Record<string, string>> = {
      "dream-cli.ts runVerb": "writes the log of its own conversation",
      "index.ts captureFeedback": "writes down what a person says",
      "index.ts ratedTurn": "finds the turn a person rates",
      "index.ts runAdvise": "asks; opens the spec, the audit log and proof bundles",
      "index.ts runChannel": "opens the spec",
      "index.ts runCostSummary": "adds up what one conversation cost",
      "index.ts runDoctorContextPressure": "counts tokens",
      "index.ts runEvalCoverage": "asks; opens the spec and datasets",
      "index.ts runFailuresReport": "asks; opens the incidents",
      "index.ts runGradersSuggest": "asks; opens the spec",
      "index.ts runIncidentCollect": "collects the one conversation a person names",
      "index.ts runJudgeCalibrate": "asks; opens the calibration file",
      "index.ts runJustification": "asks; opens the audit log",
      "index.ts runLessons": "asks through its ratings; opens the lessons",
      "index.ts runMcpDoctor": "counts calls and errors",
      "index.ts runPermissions": "asks through the recent sessions; opens the settings",
      "index.ts runSessionsTail": "shows the one conversation a person follows",
      "index.ts runTools": "asks through the recent sessions; opens the spec",
      "provability-cli.ts checkCommand": "checks the one answer a person names",
      "route.ts readRouteTimeline": "shows which model served each turn of one conversation",
      "security-digest.ts buildSecurityDigest": "opens the audit log",
      "security-digest.ts scanSessionDenials": "counts denials by rule",
      "state-backup.ts collectFeedbackRecords": "merges ratings a restore brings back",
    };
    const places =
      /SESSIONS_SUBDIR|SESSIONS_RELPATH|"sessions"|sessionJsonlPath|sessionLogPath|sessionsDir\b|rankedSessionLogs|listSessionIds|sessionIdsByRecency/;
    const opens =
      /\b(?:readFileSync|readFile|readHarnessFile|requireHarnessFile|openEventLog|createReadStream|Bun\.file)\(/;
    const starts = /^(?=(?:export )?(?:async )?function |(?:export )?const \w+ = (?:async )?\()/m;
    const sources = readdirSync(import.meta.dir).filter((name) => /(?<!\.test)\.ts$/.test(name));
    expect(sources.length).toBeGreaterThan(100);
    const found = sources.flatMap((name) =>
      readFileSync(join(import.meta.dir, name), "utf8")
        .split(starts)
        .filter((code) => places.test(code) && opens.test(code))
        .map((code) => `${name} ${/(?:function|const) (\w+)/.exec(code)?.[1]}`),
    );
    expect(found.sort()).toEqual(Object.keys(decided).sort());
  });
});

test("a copy asks in each folder of the state too, and one that never used a profile goes by its marks", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "people-touched-")));
  dirs.push(dir);
  const state = join(dir, ".crewhaus");
  const nobody = { sessions: new Set(), undetermined: false, runs: [], startedBy: [] };
  expect(touchedForCopyOf(dir, {})).toEqual(nobody);
  mkdirSync(join(state, "older"), { recursive: true });
  const start = { kind: "sub_agent_start", payload: { childSessionId: BY_LOG } };
  writeFileSync(join(state, "older", `${BY_RECORD}.jsonl`), `${JSON.stringify(start)}\n`);
  symlinkSync(join(dir, "gone"), join(state, "sessions"));
  writeFileSync(join(dir, ".env"), `CREWHAUS_SESSION_DIR=${tmpdir()}\n`);
  expect(touchedForCopyOf(dir, {})).toEqual(nobody);
  // The mark in a folder that is only named, by this command's environment, says it.
  mkdirSync(join(dir, "named"));
  writeFileSync(join(dir, "named", ".people"), "");
  expect(touchedForCopyOf(dir, { CREWHAUS_SESSION_DIR: "named" }).undetermined).toBe(true);
  expect(touchedForCopyOf(dir, {})).toEqual(nobody);
  rmSync(join(dir, ".env"));
  renameSync(join(state, "sessions"), join(dir, "led-nowhere"));
  const people = join(state, "run", "control", "people");
  mkdirSync(people, { recursive: true });
  const row = { v: 1, at: "2026-11-20T00:00:00.000Z", session: BY_RECORD };
  writeFileSync(join(people, "touched.jsonl"), `${JSON.stringify(row)}\n`);
  const told = touchedForCopyOf(dir, {});
  expect([[...told.sessions].sort(), told.undetermined]).toEqual([[BY_LOG, BY_RECORD], false]);
});
