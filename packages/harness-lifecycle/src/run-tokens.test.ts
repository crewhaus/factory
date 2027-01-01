import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controlPaths, sessionFoldersWithin } from "@crewhaus/control-records";
import { outOfPlaceIn } from "./copy-places";
import {
  RUN_TOKEN_FILES,
  StateDirectoryError,
  inputFilesOf,
  leaveOutConversationLines,
  peopleArtifactsIn,
  peopleArtifactsOf,
  removePeopleArtifacts,
  removeRehearsalCopies,
  removeRunTokens,
  stateHoldsPeople,
  touchedForCopy,
  undecidedIn,
  withoutConversationLines,
} from "./index";

const RUN_TOKENS = ["run/control-token", "run/gateway-jwt-secret", "run/mcp-token"] as const;
const SESSION_ID = "sess_00000000000000fe";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "crewhaus-run-tokens-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** A running daemon's state: its three run tokens (fresh random values,
 *  0600), the run dir's .gitignore and one session. Returns the token values. */
function seedRunningState(stateDir: string): Record<string, string> {
  mkdirSync(join(stateDir, "run"), { recursive: true });
  mkdirSync(join(stateDir, "sessions"), { recursive: true });
  const values: Record<string, string> = {};
  for (const rel of RUN_TOKENS) {
    const value = randomBytes(24).toString("hex");
    writeFileSync(join(stateDir, rel), value, { mode: 0o600 });
    values[rel] = value;
  }
  writeFileSync(join(stateDir, "run", ".gitignore"), "*\n");
  writeFileSync(join(stateDir, "sessions", `${SESSION_ID}.jsonl`), '{"ts":1}\n');
  return values;
}

describe("an archived state directory holds no run token", () => {
  test("removeRunTokens removes the three and nothing else", () => {
    const stateDir = join(tmp, "crewhaus-state");
    seedRunningState(stateDir);
    mkdirSync(join(stateDir, "memories"), { recursive: true });
    writeFileSync(join(stateDir, "memories", "control-token"), "a note\n");
    expect(RUN_TOKEN_FILES).toEqual([...RUN_TOKENS]);
    expect(removeRunTokens(stateDir)).toEqual([...RUN_TOKENS]);
    for (const rel of RUN_TOKENS) expect(existsSync(join(stateDir, rel))).toBe(false);
    expect(existsSync(join(stateDir, "run", ".gitignore"))).toBe(true);
    expect(existsSync(join(stateDir, "memories", "control-token"))).toBe(true);
    expect(existsSync(join(stateDir, "sessions", `${SESSION_ID}.jsonl`))).toBe(true);
    // Nothing left to remove the second time.
    expect(removeRunTokens(stateDir)).toEqual([]);
  });

  test.skipIf(process.platform === "win32")(
    "removeRunTokens never follows a linked run directory",
    () => {
      const outside = join(tmp, "outside");
      seedRunningState(outside);
      const stateDir = join(tmp, "crewhaus-state");
      mkdirSync(stateDir, { recursive: true });
      symlinkSync(join(outside, "run"), join(stateDir, "run"));
      expect(removeRunTokens(stateDir)).toEqual([]);
      for (const rel of RUN_TOKENS) expect(existsSync(join(outside, rel))).toBe(true);
    },
  );

  test("a state directory with no run directory has nothing to remove", () => {
    const stateDir = join(tmp, "crewhaus-state");
    mkdirSync(join(stateDir, "sessions"), { recursive: true });
    expect(removeRunTokens(stateDir)).toEqual([]);
    expect(removeRunTokens(join(tmp, "absent"))).toEqual([]);
  });
});

describe("an archived state directory holds no people record", () => {
  const TOUCHED = "sess_00000000000000a1";
  const UNTOUCHED = "sess_00000000000000b2";
  const RUN = "run_0123456789abcdef";
  const GRANT = "pgr_01jd0000000000000000000000";

  /** A state directory where one conversation used a profile and another did not. */
  function seedPeople(stateDir: string): void {
    const people = join(stateDir, "run", "control", "people");
    mkdirSync(join(people, "inbox", GRANT), { recursive: true });
    writeFileSync(
      join(people, "touched.jsonl"),
      `${JSON.stringify({ v: 1, at: "2026-11-20T00:00:00.000Z", session: TOUCHED, run: RUN, grant: GRANT, rev: 1 })}\n`,
    );
    writeFileSync(join(people, "inbox", GRANT, "000001.jsonl"), "{}\n");
    mkdirSync(join(stateDir, "sessions"), { recursive: true });
    mkdirSync(join(stateDir, "sessions-index"), { recursive: true });
    for (const id of [TOUCHED, UNTOUCHED]) {
      for (const ext of [".json", ".jsonl", ".events.jsonl"]) {
        writeFileSync(join(stateDir, "sessions", `${id}${ext}`), "{}\n");
      }
      writeFileSync(join(stateDir, "sessions-index", `${id}.json`), "{}\n");
      mkdirSync(join(stateDir, "proofs", "demo", id), { recursive: true });
      writeFileSync(join(stateDir, "proofs", "demo", id, "turn-1.json"), "{}\n");
    }
    mkdirSync(join(stateDir, "tool-results", RUN), { recursive: true });
    writeFileSync(join(stateDir, "tool-results", RUN, "tu_1.txt"), "spilled\n");
    mkdirSync(join(stateDir, "memories"), { recursive: true });
    writeFileSync(join(stateDir, "memories", "demo.jsonl"), "{}\n");
  }

  test("removePeopleArtifacts removes the people records and a touched conversation's files, and nothing else", () => {
    const stateDir = join(tmp, "crewhaus-state");
    seedPeople(stateDir);
    expect(peopleArtifactsOf(stateDir)).toEqual(
      [
        "run/control/people/touched.jsonl",
        `run/control/people/inbox/${GRANT}/000001.jsonl`,
        `sessions/${TOUCHED}.json`,
        `sessions/${TOUCHED}.jsonl`,
        `sessions/${TOUCHED}.events.jsonl`,
        `sessions-index/${TOUCHED}.json`,
        `proofs/demo/${TOUCHED}/turn-1.json`,
        `tool-results/${RUN}/tu_1.txt`,
      ].sort(),
    );
    const removed = removePeopleArtifacts(stateDir);
    expect(removed).toHaveLength(8);
    expect(existsSync(join(stateDir, "run", "control", "people"))).toBe(false);
    for (const rel of removed) expect(existsSync(join(stateDir, rel))).toBe(false);
    for (const ext of [".json", ".jsonl", ".events.jsonl"]) {
      expect(existsSync(join(stateDir, "sessions", `${UNTOUCHED}${ext}`))).toBe(true);
    }
    expect(existsSync(join(stateDir, "sessions-index", `${UNTOUCHED}.json`))).toBe(true);
    expect(existsSync(join(stateDir, "proofs", "demo", UNTOUCHED, "turn-1.json"))).toBe(true);
    expect(existsSync(join(stateDir, "memories", "demo.jsonl"))).toBe(true);
    expect(removePeopleArtifacts(stateDir)).toEqual([]);
  });

  test("a linked people directory and a linked sessions directory are never followed", () => {
    const stateDir = join(tmp, "crewhaus-state");
    const outside = join(tmp, "outside");
    seedPeople(outside);
    mkdirSync(join(stateDir, "run", "control"), { recursive: true });
    symlinkSync(
      join(outside, "run", "control", "people"),
      join(stateDir, "run", "control", "people"),
    );
    symlinkSync(join(outside, "sessions"), join(stateDir, "sessions"));
    // A linked people directory is not read, so any conversation may have used a profile:
    // the linked sessions directory goes too, as a link, never followed.
    expect(removePeopleArtifacts(stateDir)).toEqual(["run/control/people", "sessions"]);
    expect(existsSync(join(stateDir, "run", "control", "people"))).toBe(false);
    expect(existsSync(join(outside, "run", "control", "people", "touched.jsonl"))).toBe(true);
    expect(existsSync(join(outside, "sessions", `${TOUCHED}.jsonl`))).toBe(true);
  });

  test("a sub-agent a touched conversation started is touched too", () => {
    const stateDir = join(tmp, "crewhaus-state");
    seedPeople(stateDir);
    const CHILD = "sess_00000000000000c3";
    writeFileSync(
      join(stateDir, "sessions", `${TOUCHED}.jsonl`),
      `${JSON.stringify({ kind: "sub_agent_start", payload: { name: "helper", childSessionId: CHILD } })}\n`,
    );
    writeFileSync(join(stateDir, "sessions", `${CHILD}.jsonl`), "{}\n");
    expect(peopleArtifactsOf(stateDir)).toContain(`sessions/${CHILD}.jsonl`);
    expect(peopleArtifactsOf(stateDir)).not.toContain(`sessions/${UNTOUCHED}.jsonl`);
  });

  test("people records that cannot be read whole leave every conversation's files out", () => {
    const stateDir = join(tmp, "crewhaus-state");
    seedPeople(stateDir);
    const people = join(stateDir, "run", "control", "people");
    const real = join(tmp, "touched-real.jsonl");
    writeFileSync(real, `${JSON.stringify({ v: 1, at: "x", session: UNTOUCHED })}\n`);
    rmSync(join(people, "touched.jsonl"));
    symlinkSync(real, join(people, "touched.jsonl"));
    const found = peopleArtifactsIn(stateDir);
    expect(found.undetermined).toBe(true);
    for (const id of [TOUCHED, UNTOUCHED]) {
      expect(found.files).toContain(`sessions/${id}.jsonl`);
      expect(found.files).toContain(`sessions-index/${id}.json`);
    }
    expect(found.files).not.toContain("memories/demo.jsonl");
  });

  test("a touched conversation's approval requests leave the approvals file it keeps", () => {
    const stateDir = join(tmp, "crewhaus-state");
    seedPeople(stateDir);
    const lines = [
      { id: "appr_1", sessionId: TOUCHED, input: { note: "planted" } },
      { id: "appr_2", sessionId: UNTOUCHED, input: { note: "kept" } },
    ].map((r) => JSON.stringify(r));
    // In a folder of session files under another name too, one that no setting names.
    mkdirSync(join(stateDir, "older", "talks"), { recursive: true });
    const kept = ["sessions", "older/talks"].map((folder) =>
      join(stateDir, folder, "approvals.jsonl"),
    );
    // One whose end is missing is about anyone.
    for (const at of kept) writeFileSync(at, `${lines.join("\n")}\n{"id":"appr_3","input":"pla`);
    expect(leaveOutConversationLines(stateDir, touchedForCopy(stateDir))).toEqual({
      approvals: 4,
      ratings: 0,
      reviews: 0,
      rules: 0,
      questions: 0,
      drafts: 0,
      damaged: ["older/talks/approvals.jsonl", "sessions/approvals.jsonl"],
    });
    for (const at of kept) expect(readFileSync(at, "utf8")).toBe(`${lines[1]}\n`);
  });

  test("a sub-agent's spilled results go with it, at any depth, by the line that started it", () => {
    const stateDir = join(tmp, "crewhaus-state");
    seedPeople(stateDir);
    const [CHILD, GRANDCHILD] = ["sess_00000000000000c3", "sess_00000000000000c4"];
    const [CHILD_RUN, GRANDCHILD_RUN] = ["run_00000000000000c3", "run_00000000000000c4"];
    const start = (session: string, run: string) =>
      `${JSON.stringify({ kind: "sub_agent_start", payload: { childSessionId: session, childRunId: run } })}\n`;
    writeFileSync(
      join(stateDir, "sessions", `${TOUCHED}.jsonl`),
      start(CHILD, CHILD_RUN as string),
    );
    // The grandchild has no log of its own here.
    writeFileSync(
      join(stateDir, "sessions", `${CHILD}.jsonl`),
      start(GRANDCHILD as string, GRANDCHILD_RUN as string),
    );
    for (const run of [CHILD_RUN, GRANDCHILD_RUN]) {
      mkdirSync(join(stateDir, "tool-results", run as string), { recursive: true });
      writeFileSync(join(stateDir, "tool-results", run as string, "tu_1.txt"), "spilled\n");
    }
    const spilled = peopleArtifactsOf(stateDir).filter((rel) => rel.startsWith("tool-results/"));
    expect(spilled).toEqual(
      [CHILD_RUN, GRANDCHILD_RUN, RUN].map((run) => `tool-results/${run}/tu_1.txt`),
    );
  });

  test("the inputs of its runs and of what started them go, and the output captured here", () => {
    const stateDir = join(tmp, "crewhaus-state");
    seedPeople(stateDir);
    const [ROOT, OTHER] = ["run_00000000000000d1", "run_00000000000000d2"];
    const run = join(stateDir, "run", "control");
    mkdirSync(join(run, "inputs"), { recursive: true });
    mkdirSync(join(stateDir, "run", "logs"), { recursive: true });
    for (const name of [`${ROOT}.json`, `${RUN}.txt`, `${OTHER}.json`]) {
      writeFileSync(join(run, "inputs", name), "{}\n");
    }
    writeFileSync(join(stateDir, "run", "logs", "daemon.log"), "what was said\n");
    writeFileSync(
      join(stateDir, "sessions", `${TOUCHED}.jsonl`),
      `${JSON.stringify({ kind: "run_stamp", ts: "2026-11-21T00:00:00.000Z", payload: { run: RUN, parent: ROOT } })}\n`,
    );
    const files = peopleArtifactsOf(stateDir).filter((rel) => rel.startsWith("run/"));
    expect(files.filter((rel) => !rel.startsWith("run/control/people/"))).toEqual([
      `run/control/inputs/${ROOT}.json`,
      `run/control/inputs/${RUN}.txt`,
      "run/logs/daemon.log",
    ]);
    // When it can't be told, every one.
    writeFileSync(join(run, "people", "touched.jsonl"), "not a row\n");
    expect(peopleArtifactsOf(stateDir)).toContain(`run/control/inputs/${OTHER}.json`);
    // With no such conversation, none.
    rmSync(join(run, "people"), { recursive: true });
    expect(peopleArtifactsOf(stateDir)).toEqual([]);
    expect(inputFilesOf({ runs: [RUN], startedBy: [ROOT as string] })).toEqual([
      `run/control/inputs/${RUN}.json`,
      `run/control/inputs/${RUN}.txt`,
      `run/control/inputs/${ROOT}.json`,
      `run/control/inputs/${ROOT}.txt`,
    ]);
  });

  test("the mark in a session folder is a people file, and says the logs are to be read", () => {
    const stateDir = join(tmp, "crewhaus-state");
    seedPeople(stateDir);
    rmSync(join(stateDir, "run", "control", "people"), { recursive: true });
    writeFileSync(
      join(stateDir, "sessions", `${TOUCHED}.jsonl`),
      `${JSON.stringify({ kind: "people_projected", payload: { grant: GRANT, rev: 1 } })}\n`,
    );
    expect(peopleArtifactsOf(stateDir)).toEqual([]);
    writeFileSync(join(stateDir, "sessions", ".people"), "");
    const files = peopleArtifactsOf(stateDir);
    expect(files).toContain("sessions/.people");
    expect(files).toContain(`sessions/${TOUCHED}.jsonl`);
  });

  test("session logs kept in another folder are asked, and listed when they are in this state", () => {
    const stateDir = join(tmp, "crewhaus-state");
    seedPeople(stateDir);
    const CHILD = "sess_00000000000000c3";
    const [moved, elsewhere] = [join(stateDir, "talks"), join(tmp, "elsewhere")];
    for (const dir of [moved, elsewhere]) mkdirSync(dir);
    writeFileSync(
      join(elsewhere, `${TOUCHED}.jsonl`),
      `${JSON.stringify({ kind: "sub_agent_start", payload: { childSessionId: CHILD } })}\n`,
    );
    for (const id of [CHILD, UNTOUCHED]) writeFileSync(join(moved, `${id}.jsonl`), "{}\n");
    const sessionRoots = [moved, elsewhere, join(stateDir, "sessions")];
    const touched = touchedForCopy(stateDir, { sessionRoots });
    expect([[...touched.sessions].sort(), touched.undetermined]).toEqual([[TOUCHED, CHILD], false]);
    const theirs = () =>
      peopleArtifactsIn(stateDir, touched).files.filter((rel) => rel.startsWith("talks/"));
    expect(theirs()).toEqual([`talks/${CHILD}.jsonl`]);
    // What else is in such a folder is nobody's to vouch for.
    writeFileSync(join(moved, "notes.txt"), "what was said\n");
    expect(theirs()).toEqual(["talks/notes.txt", `talks/${CHILD}.jsonl`]);
  });

  test("a customer's conversation that used a profile goes with its files, and another's stays", () => {
    const stateDir = join(tmp, "crewhaus-state");
    seedPeople(stateDir);
    const [CHILD, OTHER] = ["sess_00000000000000c3", "sess_00000000000000c4"];
    const own = "tenants/acme";
    const put = (rel: string, text: string) => {
      mkdirSync(join(stateDir, rel, ".."), { recursive: true });
      writeFileSync(join(stateDir, rel), text);
    };
    const start = { kind: "sub_agent_start", payload: { childSessionId: CHILD } };
    put(`${own}/sessions/${TOUCHED}.jsonl`, `${JSON.stringify(start)}\n`);
    for (const id of [CHILD, OTHER]) {
      put(`${own}/sessions/${id}.jsonl`, "{}\n");
      put(`${own}/sessions-index/${id}.json`, "{}\n");
      put(`${own}/proofs/demo/${id}/turn-1.json`, "{}\n");
    }
    const requests = [CHILD, OTHER].map((sessionId) => `${JSON.stringify({ sessionId })}\n`);
    put(`${own}/sessions/approvals.jsonl`, requests.join(""));
    const theirs = (ids: readonly string[]) =>
      ids.flatMap((id) => [
        `${own}/proofs/demo/${id}/turn-1.json`,
        `${own}/sessions-index/${id}.json`,
        `${own}/sessions/${id}.jsonl`,
      ]);
    const listed = () => peopleArtifactsOf(stateDir).filter((rel) => rel.startsWith(own));
    expect(listed()).toEqual(
      [...theirs([CHILD as string]), `${own}/sessions/${TOUCHED}.jsonl`].sort(),
    );
    leaveOutConversationLines(stateDir, touchedForCopy(stateDir));
    removePeopleArtifacts(stateDir);
    expect(readFileSync(join(stateDir, own, "sessions/approvals.jsonl"), "utf8")).toBe(
      requests[1] as string,
    );
    for (const rel of theirs([OTHER as string])) expect(existsSync(join(stateDir, rel))).toBe(true);
    // When it can't be told, every customer's conversation goes.
    put("run/control/people/touched.jsonl", "not a row\n");
    expect(listed()).toEqual(theirs([OTHER as string]).sort());
  });

  test("session folders that can't all be read leave it untold, where there are people records", () => {
    const stateDir = join(tmp, "crewhaus-state");
    seedPeople(stateDir);
    const unreadable = { sessionRoots: "unreadable" } as const;
    // Those that were found are named.
    const told = touchedForCopy(stateDir, unreadable);
    expect([[...told.sessions], told.undetermined]).toEqual([[TOUCHED], true]);
    rmSync(join(stateDir, "run", "control", "people"), { recursive: true });
    expect(touchedForCopy(stateDir, unreadable)).toEqual(NOBODY);
  });

  /** The answer of a harness that never used a profile. */
  const NOBODY = { sessions: new Set(), undetermined: false, runs: [], startedBy: [] };

  test("a folder that can't be opened says nothing in a harness that never used a profile", () => {
    const outside = join(tmp, "outside");
    mkdirSync(outside);
    for (const target of [join(tmp, "gone"), "../../gone", outside]) {
      const stateDir = mkdtempSync(join(tmp, "state-"));
      symlinkSync(target, join(stateDir, "sessions"));
      mkdirSync(join(stateDir, "graphs"));
      writeFileSync(join(stateDir, "graphs", "one.json"), "{}\n");
      expect([target, stateHoldsPeople(stateDir)]).toEqual([target, false]);
      expect([target, touchedForCopy(stateDir)]).toEqual([target, NOBODY]);
      expect(peopleArtifactsOf(stateDir)).toEqual([]);
      expect(undecidedIn(stateDir, touchedForCopy(stateDir))).toEqual([]);
      // With people records it can't be told.
      mkdirSync(join(stateDir, "run", "control", "people"), { recursive: true });
      expect([target, touchedForCopy(stateDir).undetermined]).toEqual([target, target !== outside]);
    }
    // The mark at the end of a link says it, and one in any folder of the state.
    writeFileSync(join(outside, ".people"), "");
    const linked = mkdtempSync(join(tmp, "state-"));
    symlinkSync(outside, join(linked, "sessions"));
    expect([stateHoldsPeople(linked), touchedForCopy(linked).undetermined]).toEqual([true, true]);
    const marked = mkdtempSync(join(tmp, "state-"));
    mkdirSync(join(marked, "a", "b"), { recursive: true });
    writeFileSync(join(marked, "a", "b", ".people"), "");
    expect([stateHoldsPeople(marked), touchedForCopy(marked).undetermined]).toEqual([true, true]);
    const elsewhere = mkdtempSync(join(tmp, "state-"));
    expect(stateHoldsPeople(elsewhere)).toBe(false);
    expect(stateHoldsPeople(elsewhere, [outside])).toBe(true);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a folder of the state that can't be listed leaves it untold, where there are people records",
    () => {
      const stateDir = join(tmp, "crewhaus-state");
      seedPeople(stateDir);
      const closed = join(stateDir, "skills", "closed");
      mkdirSync(closed, { recursive: true });
      expect(touchedForCopy(stateDir).undetermined).toBe(false);
      chmodSync(closed, 0o000);
      try {
        const touched = touchedForCopy(stateDir);
        expect([[...touched.sessions], touched.undetermined]).toEqual([[TOUCHED], true]);
        expect(undecidedIn(stateDir, touched)).toEqual(["skills/closed"]);
        rmSync(join(stateDir, "run", "control", "people"), { recursive: true });
        expect(touchedForCopy(stateDir)).toEqual(NOBODY);
      } finally {
        chmodSync(closed, 0o700);
      }
    },
  );

  test("an incident goes when it names such a conversation or run, or doesn't say whose it is", () => {
    const stateDir = join(tmp, "crewhaus-state");
    seedPeople(stateDir);
    const incident = (name: string, record: string | undefined, file = "incident.json") => {
      const at = join(stateDir, "incidents", name);
      mkdirSync(at, { recursive: true });
      if (record !== undefined) writeFileSync(join(at, file), record);
      writeFileSync(join(at, "transcript.jsonl"), "what was said\n");
    };
    const of = (sessionId: string, runId = "run_00000000000000ff") =>
      JSON.stringify({ sessionId, runId });
    incident("1-by-session", of(TOUCHED));
    incident("2-by-run", of(UNTOUCHED, RUN));
    incident("3-collected", JSON.stringify({ sessionId: TOUCHED }), "bundle.json");
    incident("4-another", of(UNTOUCHED));
    incident("5-torn", "{");
    incident("6-says-nothing", undefined);
    const { files, unread } = peopleArtifactsIn(stateDir);
    const left = new Set(
      files.filter((rel) => rel.startsWith("incidents/")).map((rel) => rel.split("/")[1]),
    );
    expect([...left]).toEqual([
      "1-by-session",
      "2-by-run",
      "3-collected",
      "5-torn",
      "6-says-nothing",
    ]);
    expect(unread).toEqual(["incidents/5-torn", "incidents/6-says-nothing"]);
    expect(undecidedIn(stateDir, touchedForCopy(stateDir))).toEqual([...unread]);
  });

  test("a place nobody vouches for goes whole and is named; the listed ones stay", () => {
    const stateDir = join(tmp, "crewhaus-state");
    seedPeople(stateDir);
    const put = (rel: string) => {
      mkdirSync(join(stateDir, rel, ".."), { recursive: true });
      writeFileSync(join(stateDir, rel), "{}\n");
    };
    const known = [
      "settings.json",
      "settings.json.bak",
      "skills/a/SKILL.md",
      "evals/index.jsonl",
      "feedback/.distill-state.json",
      "memories/archive/demo/000001.jsonl",
      "dedup.sqlite-wal",
      "run/runs.jsonl",
      "run/control/runs/000001.jsonl",
      "run/control/work/000001.jsonl",
      "run/control/work/items/wi_1/1.json",
      "tenants/acme/evals/index.jsonl",
      "tool-results/run_00000000000000ff/tu_1.txt",
    ];
    const unknown = [
      "feedback/joins/deep/1.jsonl",
      "feedback/notes.txt",
      "graphs/g/1.json",
      "ledger.sqlite",
      "memories/notes.txt",
      "review/drafts/1.jsonl",
      "tenants/acme/wiki/loose.md",
      "notes.md",
      "older/deep/what.txt",
      "proofs/demo/artifacts/prf_1.json",
      "run/something/1.json",
      "run/control/something.jsonl",
      "run/control/inputs/what.txt",
      "run/control/work/checks/wi_1/a.log",
      "sessions/what.txt",
      "tenants/acme/graphs/1.json",
      "tenants/what.txt",
      "tool-results/loose.txt",
    ];
    for (const rel of [...known, ...unknown]) put(rel);
    put(`older/${UNTOUCHED}.jsonl`);
    const places = [
      "feedback/joins",
      "feedback/notes.txt",
      "graphs",
      "ledger.sqlite",
      "memories/notes.txt",
      "notes.md",
      "older/deep",
      "proofs/demo/artifacts",
      "review/drafts",
      "run/control/inputs/what.txt",
      "run/control/something.jsonl",
      "run/control/work/checks",
      "run/something",
      "sessions/what.txt",
      "tenants/acme/graphs",
      "tenants/acme/wiki/loose.md",
      "tenants/what.txt",
      "tool-results/loose.txt",
    ];
    const touched = touchedForCopy(stateDir);
    const { files, unplaced } = peopleArtifactsIn(stateDir, touched);
    expect(unplaced).toEqual(places);
    expect(undecidedIn(stateDir, touched)).toEqual(places);
    expect(files.filter((rel) => unknown.includes(rel))).toEqual([...unknown].sort());
    expect(files.filter((rel) => known.includes(rel) || rel.startsWith("older/sess"))).toEqual([]);
    // Without such a conversation nothing is asked, and nothing goes.
    rmSync(join(stateDir, "run", "control", "people"), { recursive: true });
    expect(peopleArtifactsOf(stateDir)).toEqual([]);
  });

  test("each place the control records name is decided about, and so are builds and rehearsals", () => {
    const stateDir = join(tmp, "crewhaus-state");
    seedPeople(stateDir);
    const { root: _, ...paths } = controlPaths(tmp);
    // A place without an ending is a folder.
    const named = Object.values(paths)
      .map((rel) =>
        rel
          .split("\\")
          .join("/")
          .replace(/^\.crewhaus\//, ""),
      )
      .filter((rel) => !/^run\/control(?:\/(?:people|inputs)|$)/.test(rel))
      .map((rel) => (/\.\w+$|\/lock$/.test(rel) ? rel : `${rel}/1.json`));
    expect(named.length).toBeGreaterThan(20);
    const digest = "a".repeat(64);
    const kept = [
      "run/control/rehearsals.jsonl",
      `run/artifacts/${digest}/manifest.json`,
      `run/artifacts/${digest}/files/dist/agent.ts`,
      "run/artifacts/install-owed.json",
      "run/stage/build-1/bundle/agent.ts",
    ];
    const shown = [
      "run/rehearsals/rh_1/result.json",
      "run/rehearsals/rh_1/effects.jsonl",
      `run/rehearsals/rh_1/session/${UNTOUCHED}.jsonl`,
    ];
    const worked = ["rehearsal-work/rh_1/notes.md", "rehearsal-work/rh_1/.crewhaus/run/words"];
    for (const rel of [...named, ...kept, ...shown, ...worked]) {
      mkdirSync(join(stateDir, rel, ".."), { recursive: true });
      writeFileSync(join(stateDir, rel), "{}\n");
    }
    // Where a rehearsal's copy links to is nothing of the state's either.
    symlinkSync(join(tmp, "elsewhere"), join(stateDir, "rehearsal-work", "rh_1", "linked"));
    // The folder of a compile that is over.
    mkdirSync(join(stateDir, "run", "stage"), { recursive: true });
    const touched = touchedForCopy(stateDir);
    expect(undecidedIn(stateDir, touched)).toEqual([]);
    const { files, unplaced } = peopleArtifactsIn(stateDir, touched);
    expect(unplaced).toEqual([]);
    expect(files.filter((rel) => kept.includes(rel))).toEqual([]);
    expect(files.filter((rel) => rel.startsWith("run/rehearsals/rh_1/"))).toEqual(
      [...shown].sort(),
    );
    // Nobody keeps the copies, so nobody counts them as such a conversation's.
    expect(files.filter((rel) => rel.startsWith("rehearsal-work"))).toEqual([]);
    // Whatever is damaged or shut in one says nothing of the harness.
    const copied = join(stateDir, "rehearsal-work", "rh_1", ".crewhaus", "sessions");
    mkdirSync(copied, { recursive: true });
    writeFileSync(join(copied, `${UNTOUCHED}.jsonl`), '{"kind":"people_projected\n');
    expect(touchedForCopy(stateDir).undetermined).toBe(false);
    // Under that name in a customer's folder it is a place like any other.
    mkdirSync(join(stateDir, "tenants", "acme", "rehearsal-work"), { recursive: true });
    writeFileSync(join(stateDir, "tenants", "acme", "rehearsal-work", "x.md"), "");
    expect(undecidedIn(stateDir, touched)).toEqual(["tenants/acme/rehearsal-work"]);
  });

  test("a conversation whose log is gone goes by its saved summary, with what its runs left", () => {
    const stateDir = join(tmp, "crewhaus-state");
    seedPeople(stateDir);
    const [kid, deep] = ["sess_00000000000000c1", "sess_00000000000000c2"];
    const [kidRun, deepRun] = ["run_00000000000000c1", "run_00000000000000c2"];
    const save = (at: string, session: string, runs: unknown): void => {
      mkdirSync(join(stateDir, at, "sessions-index"), { recursive: true });
      const text = JSON.stringify({ sessionId: session, outcome: "words", runs });
      writeFileSync(join(stateDir, at, "sessions-index", `${session}.json`), text);
    };
    save("", kid, [{ run: kidRun, parent: RUN }]);
    save("tenants/acme", deep, [{ run: deepRun, parent: kidRun }]);
    const theirs = [
      `sessions-index/${kid}.json`,
      `tenants/acme/sessions-index/${deep}.json`,
      `tool-results/${kidRun}/tu_1.txt`,
      `run/control/inputs/${deepRun}.txt`,
    ];
    for (const rel of theirs.slice(2)) {
      mkdirSync(join(stateDir, rel, ".."), { recursive: true });
      writeFileSync(join(stateDir, rel), "words\n");
    }
    const touched = touchedForCopy(stateDir);
    expect([[...touched.sessions].sort(), touched.undetermined]).toEqual([
      [TOUCHED, kid, deep],
      false,
    ]);
    expect(undecidedIn(stateDir, touched)).toEqual([]);
    const { files } = peopleArtifactsIn(stateDir, touched);
    expect(files.filter((rel) => theirs.includes(rel))).toEqual([...theirs].sort());
    expect(files).not.toContain(`sessions-index/${UNTOUCHED}.json`);
    // One whose runs can't be read may have left files under a run that nothing names.
    save("", UNTOUCHED, [{ run: "" }]);
    const untold = touchedForCopy(stateDir);
    expect([untold.undetermined, untold.untold]).toEqual([true, [UNTOUCHED]]);
    expect(peopleArtifactsIn(stateDir, untold).untold).toEqual([UNTOUCHED]);
  });

  test("a copy goes by every saved summary, however much they hold together", () => {
    const stateDir = join(tmp, "crewhaus-state");
    seedPeople(stateDir);
    const index = join(stateDir, "sessions-index");
    mkdirSync(index, { recursive: true });
    const long = JSON.stringify({ outcome: "x".repeat(1024 * 1024 - 100) });
    for (let i = 0; i < 66; i += 1) {
      writeFileSync(join(index, `sess_${i.toString(16).padStart(16, "0")}.json`), long);
    }
    const last = "sess_ffffffffffffffff";
    const runs = [{ run: "run_00000000000000c1", parent: RUN }];
    writeFileSync(join(index, `${last}.json`), JSON.stringify({ runs }));
    const touched = touchedForCopy(stateDir);
    expect([[...touched.sessions].sort(), touched.undetermined, touched.untold]).toEqual([
      [TOUCHED, last],
      false,
      undefined,
    ]);
  }, 60_000); // writes and reads 66 MiB

  test("a store behind a link is out of the reach of its filter, and is named", () => {
    const stateDir = join(tmp, "crewhaus-state");
    seedPeople(stateDir);
    mkdirSync(join(stateDir, "memories-kept"));
    rmSync(join(stateDir, "memories"), { recursive: true });
    symlinkSync("memories-kept", join(stateDir, "memories"));
    symlinkSync(join(tmp, "gone"), join(stateDir, "feedback"));
    // One that is known to hold no word may be anywhere.
    symlinkSync(join(tmp, "gone"), join(stateDir, "skills"));
    expect(peopleArtifactsIn(stateDir).unplaced).toEqual(["feedback", "memories", "memories-kept"]);
  });

  test("a link counts as what it leads to: the same filter's place, or it is named with it", () => {
    const at = (rel: string) => join(tmp, "crewhaus-state", rel);
    /** What is named once `link` leads to `target`, a folder with one file in it. */
    const named = (link: string, target: string, file = "x.jsonl"): readonly string[] => {
      rmSync(at(""), { recursive: true, force: true });
      seedPeople(at(""));
      rmSync(at("memories"), { recursive: true });
      for (const dir of [at(target), join(at(link), "..")]) mkdirSync(dir, { recursive: true });
      writeFileSync(join(at(target), file), "{}\n");
      symlinkSync(at(target), at(link));
      const { files, unplaced } = peopleArtifactsIn(at(""), touchedForCopy(at("")));
      for (const rel of unplaced.filter((each) => each !== link)) {
        expect(files).toContain(`${rel}/${file}`);
      }
      return unplaced;
    };
    // Into a place that is kept whole, beside a listed place, and behind another filter.
    expect(named("feedback", "datasets/kept")).toEqual(["datasets/kept", "feedback"]);
    expect(named("memories", "datasets")).toEqual(["datasets", "memories"]);
    expect(named("memories", "feedback")).toEqual(["feedback", "memories"]);
    expect(named("state/bot", "evals/bot")).toEqual(["evals/bot", "state/bot"]);
    expect(named("run/control/inputs", "specs/in")).toEqual(["run/control/inputs", "specs/in"]);
    expect(named("tool-results/run_00000000000000ff", "metrics/r")).toEqual([
      "metrics/r",
      "tool-results/run_00000000000000ff",
    ]);
    expect(named("tenants/acme", "datasets/acme")).toEqual(["datasets/acme", "tenants/acme"]);
    expect(named("notes", "datasets/notes")).toEqual(["datasets/notes", "notes"]);
    // To where the same filter goes, to logs, and one of no name that leads to a listed place.
    expect(named("feedback", "tenants/acme/feedback")).toEqual([]);
    expect(named("sessions-old", "older", `${UNTOUCHED}.jsonl`)).toEqual([]);
    expect(named("examples", "datasets")).toEqual([]);
  });

  test("in a store's place only the files its filter reads stay, at any depth", () => {
    const stateDir = join(tmp, "crewhaus-state");
    seedPeople(stateDir);
    const session = `state/bot/sessions/${UNTOUCHED}`;
    const stamp = "trash/2026-11-20T00-00-00";
    const read = [
      "memories/archive/bot/000001.jsonl",
      "state/bot/focus.md",
      "state/bot/goals.yaml",
      "state/bot/handoff.md",
      "state/bot/thredz-goals.json",
      "state/bot/writers.jsonl",
      `${session}/writers.jsonl`,
      `${stamp}/state/bot/writers.jsonl`,
      "state/bot/plans/plan-0001-a.md",
      "trash/restored.jsonl",
      "memories/bot.jsonl",
      `${session}/focus.md`,
      `${session}/plans/plan-0002-b.md`,
      "wiki/bot/index.json",
      "wiki/bot/articles/terms.md",
      "wiki/bot/versions/terms/1.md",
      `${stamp}/state/bot/focus.md`,
      `${stamp}-2/${session}/plans/plan-0001-a.md`,
      "run/control/work/items/wi_1/1.json",
    ];
    // Each file with the place it is named by: a folder with nothing the filter reads, whole.
    const missed: Readonly<Record<string, string>> = {
      "memories/archive/bot/notes.txt": "",
      "memories/archive/loose.txt": "",
      "memories/what was said.jsonl": "",
      "state/loose.md": "",
      "state/kv/orders/1.json": "state/kv",
      "state/bot/words.md": "",
      "state/bot/plans/words.md": "",
      "state/bot/sessions/words.md": "",
      "state/bot/deep/er/words.md": "state/bot/deep",
      [`${session}/words.md`]: "",
      [`${session}/plans/deep/words.md`]: `${session}/plans/deep`,
      "wiki/bot/words.md": "",
      "wiki/bot/articles/Words.txt": "",
      "wiki/bot/articles/deep/terms.md": "wiki/bot/articles/deep",
      "wiki/bot/versions/terms/words.md": "",
      "wiki/bot/versions/loose.md": "",
      "trash/loose.md": "",
      "trash/older/state/bot/focus.md": "trash/older",
      [`${stamp}/kv/1.json`]: `${stamp}/kv`,
      [`${stamp}/state/bot/words.md`]: "",
      "run/control/work/items/loose.json": "",
      "run/control/work/items/wi_1/deep/1.json": "run/control/work/items/wi_1/deep",
      "run/control/work/items/wi_1/words.json": "",
    };
    const put = (rel: string) => {
      mkdirSync(join(stateDir, rel, ".."), { recursive: true });
      writeFileSync(join(stateDir, rel), "{}\n");
    };
    for (const rel of read) put(rel);
    const touched = touchedForCopy(stateDir);
    expect(peopleArtifactsIn(stateDir, touched).unplaced).toEqual([]);
    for (const rel of Object.keys(missed)) put(rel);
    const { files, unplaced } = peopleArtifactsIn(stateDir, touched);
    const places = Object.entries(missed).map(([rel, place]) => place || rel);
    expect(unplaced).toEqual(places.sort());
    expect(files.filter((rel) => rel in missed)).toEqual(Object.keys(missed).sort());
    expect(files.filter((rel) => read.includes(rel))).toEqual([]);
  });

  test("a lock and what a desktop leaves go without a word, whatever they hold", () => {
    const stateDir = join(tmp, "crewhaus-state");
    seedPeople(stateDir);
    const NAMES = [".lock", "x.lock", ".gitkeep", ".DS_Store", "Thumbs.db", "desktop.ini"];
    const folders = [
      "",
      "memories",
      "feedback",
      "feedback/joins",
      "review",
      "wiki/bot",
      "wiki/bot/versions/terms",
      "trash",
      "trash/2026-11-20T00-00-00/state/bot",
      "run",
      "run/control",
      "run/control/work/items",
      "run/control/work/items/wi_1",
      "tenants",
      "tenants/acme",
      "proofs",
      "proofs/demo",
      "tool-results",
      "incidents",
      "run/control/inputs",
      "state/bot",
      "sessions",
    ];
    const left = folders.flatMap((folder) =>
      [...NAMES, "._a.jsonl", "._1.json"].map((name) =>
        folder === "" ? name : `${folder}/${name}`,
      ),
    );
    for (const rel of left) {
      mkdirSync(join(stateDir, rel, ".."), { recursive: true });
      writeFileSync(join(stateDir, rel), `said by ${TOUCHED}\n`);
    }
    const touched = touchedForCopy(stateDir);
    expect(undecidedIn(stateDir, touched)).toEqual([]);
    const found = peopleArtifactsIn(stateDir, touched);
    expect([found.unplaced, found.unread]).toEqual([[], []]);
    expect([...found.leftBehind]).toEqual([...left].sort());
    expect(found.files.filter((rel) => left.includes(rel))).toEqual([]);
    // They are out of the copy, and the caller is not told.
    const removed = removePeopleArtifacts(stateDir, found);
    expect(removed.filter((rel) => left.includes(rel))).toEqual([]);
    expect(left.filter((rel) => existsSync(join(stateDir, rel)))).toEqual([]);
    // Without such a conversation each of them stays.
    rmSync(join(stateDir, "run", "control", "people"), { recursive: true, force: true });
    writeFileSync(join(stateDir, ".DS_Store"), "Bud1");
    expect(peopleArtifactsIn(stateDir, NOBODY)).toMatchObject({ files: [], leftBehind: [] });
  });

  test("a lock that is named for a conversation or a run is that one's", () => {
    const stateDir = join(tmp, "crewhaus-state");
    seedPeople(stateDir);
    const [theirs, other] = [
      [TOUCHED, "run_00000000000000a1"],
      [UNTOUCHED, "run_00000000000000ff"],
    ].map(([session, run]) => [
      `sessions/${session}.lock`,
      `sessions-index/${session}.lock`,
      `proofs/demo/${session}.lock`,
      `tool-results/${run}.lock`,
      `run/control/inputs/${run}.lock`,
    ]) as [string[], string[]];
    for (const rel of [...theirs, ...other]) {
      mkdirSync(join(stateDir, rel, ".."), { recursive: true });
      writeFileSync(join(stateDir, rel), "words\n");
    }
    const touched = { ...touchedForCopy(stateDir), runs: ["run_00000000000000a1"] };
    const { files, leftBehind, unplaced } = peopleArtifactsIn(stateDir, touched);
    expect(files.filter((rel) => rel.endsWith(".lock"))).toEqual([...theirs].sort());
    expect([leftBehind, unplaced]).toEqual([[...other].sort(), []]);
  });

  test("a folder that goes while the state is walked is gone, and not named", () => {
    const stateDir = join(tmp, "crewhaus-state");
    seedPeople(stateDir);
    mkdirSync(join(stateDir, "wiki", "bot"), { recursive: true });
    const { folders } = sessionFoldersWithin(stateDir);
    const real = { ...fs }.readdirSync;
    const listed = spyOn(fs, "readdirSync").mockImplementation(((path: string, how: never) => {
      const entries = real(path, how);
      if (path === join(stateDir, "wiki")) rmSync(join(path, "bot"), { recursive: true });
      return entries;
    }) as never);
    try {
      expect(outOfPlaceIn(stateDir, folders).unplaced).toEqual([]);
      expect(existsSync(join(stateDir, "wiki", "bot"))).toBe(false);
    } finally {
      listed.mockRestore();
    }
  });
});

describe("a state directory that is not a directory of its own", () => {
  const every = [removeRunTokens, peopleArtifactsIn, removePeopleArtifacts] as const;
  const codeOf = (fn: (dir: string) => unknown, dir: string): string | undefined => {
    try {
      fn(dir);
      return undefined;
    } catch (err) {
      return err instanceof StateDirectoryError ? err.code : String(err);
    }
  };

  test("is refused by each of them, and what it leads to keeps every file", () => {
    const live = join(tmp, "live");
    seedRunningState(live);
    const before = readdirSync(live, { recursive: true }).sort();
    const link = join(tmp, "crewhaus-state");
    symlinkSync(live, link);
    writeFileSync(join(tmp, "file"), "");
    const nothing = { sessions: new Set<string>(), undetermined: true };
    for (const fn of [...every, (dir: string) => leaveOutConversationLines(dir, nothing)]) {
      expect([codeOf(fn, link), codeOf(fn, join(tmp, "file"))]).toEqual([
        "linked",
        "not-a-directory",
      ]);
      // Nothing there is nothing to do.
      expect(codeOf(fn, join(tmp, "absent"))).toBeUndefined();
    }
    expect(readdirSync(live, { recursive: true }).sort()).toEqual(before);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "nor is one that can't be looked at",
    () => {
      const parent = join(tmp, "closed");
      mkdirSync(join(parent, "crewhaus-state"), { recursive: true });
      chmodSync(parent, 0o000);
      try {
        for (const fn of every) {
          expect(codeOf(fn, join(parent, "crewhaus-state"))).toBe("unreadable");
        }
      } finally {
        chmodSync(parent, 0o700);
      }
    },
  );
});

describe("the lines about a conversation", () => {
  const [USED, PLAIN] = ["sess_00000000000000a1", "sess_00000000000000b2"];
  const usedBy = { sessions: new Set([USED as string]), undetermined: false };
  const untold = { sessions: new Set<string>(), undetermined: true };
  const text = (lines: readonly string[]): string => lines.map((line) => `${line}\n`).join("");
  const rating = (sessionId: string | undefined, more = {}) =>
    JSON.stringify({ sessionId, turnNumber: 1, ...more });
  const entry = (more: object) => JSON.stringify({ schemaVersion: 1, id: "rev_1", ...more });

  test("leave a ratings file, and every other line keeps its bytes", () => {
    // Spaces, an escape and a blank line that no writer here makes.
    const kept = `{"sessionId" : "${PLAIN}",  "comment":"\\u00e9t\u00e9"}`;
    const lines = [rating(USED, { comment: "planted" }), kept, "", rating(undefined), rating(USED)];
    expect(withoutConversationLines("feedback", text(lines), usedBy)).toEqual({
      text: text([kept, "", rating(undefined)]),
      leftOut: 2,
      damaged: 0,
    });
    expect(withoutConversationLines("feedback", text(lines), untold)).toEqual({
      text: text(["", rating(undefined)]),
      leftOut: 3,
      damaged: 0,
    });
    // A line nobody can read is about anyone.
    expect(withoutConversationLines("feedback", "{torn\n", usedBy)).toEqual({
      text: "",
      leftOut: 1,
      damaged: 1,
    });
    // With no such conversation nothing goes, not even that.
    const none = { sessions: new Set<string>(), undetermined: false };
    expect(withoutConversationLines("feedback", "{torn\n", none)).toEqual({
      text: "{torn\n",
      leftOut: 0,
      damaged: 0,
    });
  });

  test("leave the review queue by what an entry quotes, one that doesn't say whom too", () => {
    const lines = {
      bySource: entry({ kind: "abstained", sourceRef: { sessionId: USED } }),
      byOrigin: entry({
        kind: "quarantine",
        sourceRef: { datasetName: "d" },
        origin: { sessionId: USED },
      }),
      byNobody: entry({ kind: "quarantine", sourceRef: { datasetName: "d" } }),
      other: entry({ kind: "abstained", sourceRef: { sessionId: PLAIN } }),
      ofNone: entry({ kind: "needs_review", sourceRef: { runId: "r", sampleId: "s" } }),
    };
    const all = text(Object.values(lines));
    expect(withoutConversationLines("review", all, usedBy)).toEqual({
      text: text([lines.other, lines.ofNone]),
      leftOut: 3,
      damaged: 0,
    });
    expect(withoutConversationLines("review", all, untold).text).toBe(text([lines.ofNone]));
  });

  test("leave a copy: its ratings, its joins, its reviews and its approvals", () => {
    const stateDir = join(tmp, "crewhaus-state");
    const put = (rel: string, bytes: Uint8Array | string) => {
      mkdirSync(join(stateDir, rel, ".."), { recursive: true });
      writeFileSync(join(stateDir, rel), bytes);
    };
    // Bytes that are no UTF-8, in a line that stays.
    const odd = Buffer.concat([
      Buffer.from(`{"sessionId":"${PLAIN}","comment":"`),
      Buffer.from([0xe9, 0xff]),
      Buffer.from('"}\n'),
    ]);
    put("feedback/web.jsonl", Buffer.concat([Buffer.from(text([rating(USED)])), odd]));
    put("feedback/joins/channel.jsonl", text([rating(USED), rating(PLAIN)]));
    put("review/queue.jsonl", text([entry({ kind: "abstained", sourceRef: { sessionId: USED } })]));
    put("sessions/approvals.jsonl", text([rating(USED), rating(PLAIN)]));
    expect(leaveOutConversationLines(stateDir, usedBy)).toEqual({
      approvals: 1,
      ratings: 2,
      reviews: 1,
      rules: 0,
      questions: 0,
      drafts: 0,
      damaged: [],
    });
    expect(readFileSync(join(stateDir, "feedback/web.jsonl")).equals(odd)).toBe(true);
    for (const rel of ["feedback/joins/channel.jsonl", "sessions/approvals.jsonl"]) {
      expect(readFileSync(join(stateDir, rel), "utf8")).toBe(text([rating(PLAIN)]));
    }
    expect(readFileSync(join(stateDir, "review/queue.jsonl"), "utf8")).toBe("");
    // The only copy left loses no line because nobody could read it.
    put("feedback/web.jsonl", `${rating(USED)}\n{torn`);
    put("review/queue.jsonl", text([entry({ kind: "abstained", sourceRef: { sessionId: USED } })]));
    expect(() => leaveOutConversationLines(stateDir, usedBy, { unreadPart: "refuse" })).toThrow(
      /feedback\/web\.jsonl could not be read/,
    );
    expect(readFileSync(join(stateDir, "feedback/web.jsonl"), "utf8")).toContain("{torn");
    expect(readFileSync(join(stateDir, "review/queue.jsonl"), "utf8")).toContain(USED);
  });
});

describe("an archived state directory holds no rehearsal's copy", () => {
  test("each goes whole, and what rehearsals showed stays", () => {
    const stateDir = join(tmp, "crewhaus-state");
    mkdirSync(join(stateDir, "rehearsal-work", "rh_1", ".crewhaus", "run"), { recursive: true });
    writeFileSync(join(stateDir, "rehearsal-work", "rh_1", "notes.md"), "a copy\n");
    mkdirSync(join(stateDir, "run", "rehearsals", "rh_1"), { recursive: true });
    writeFileSync(join(stateDir, "run", "rehearsals", "rh_1", "result.json"), "{}");
    expect(removeRehearsalCopies(stateDir)).toEqual(["rh_1"]);
    expect(existsSync(join(stateDir, "rehearsal-work"))).toBe(false);
    expect(existsSync(join(stateDir, "run", "rehearsals", "rh_1", "result.json"))).toBe(true);
    expect(removeRehearsalCopies(stateDir)).toEqual([]);
  });

  test.skipIf(process.platform === "win32")(
    "a link at its name, or in it, is never followed",
    () => {
      const outside = join(tmp, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "theirs.md"), "kept\n");
      const linked = join(tmp, "linked");
      mkdirSync(linked);
      symlinkSync(outside, join(linked, "rehearsal-work"));
      expect(removeRehearsalCopies(linked)).toEqual(["rehearsal-work"]);
      const inside = join(tmp, "inside");
      mkdirSync(join(inside, "rehearsal-work"), { recursive: true });
      symlinkSync(outside, join(inside, "rehearsal-work", "rh_1"));
      expect(removeRehearsalCopies(inside)).toEqual(["rh_1"]);
      for (const dir of [linked, inside])
        expect(existsSync(join(dir, "rehearsal-work"))).toBe(false);
      expect(existsSync(join(outside, "theirs.md"))).toBe(true);
    },
  );
});
