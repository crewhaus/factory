import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APPROVALS_FILE_REL,
  RUN_TOKEN_FILES,
  peopleArtifactsIn,
  peopleArtifactsOf,
  removePeopleArtifacts,
  removeRehearsalCopies,
  removeRunTokens,
  withoutSessionApprovals,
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
    writeFileSync(join(stateDir, APPROVALS_FILE_REL), `${lines.join("\n")}\n`);
    removePeopleArtifacts(stateDir);
    const kept = readFileSync(join(stateDir, APPROVALS_FILE_REL), "utf8");
    expect(kept).not.toContain("planted");
    expect(kept).toContain("appr_2");
    expect(withoutSessionApprovals(`${lines.join("\n")}\n`, new Set([TOUCHED]))).toBe(
      `${lines[1]}\n`,
    );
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
