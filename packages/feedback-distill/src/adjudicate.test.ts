/**
 * A verdict on a review entry, whichever surface gives it: a rating on a session's turn is
 * recorded on that session's log and then the entry is resolved; a verdict on an entry with
 * no turn is recorded on the entry; of two verdicts one is recorded, and the other writes
 * nothing; a sessions folder that cannot be reached takes no rating.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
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
import { adjudicateReviewEntry, isAdjudicable, isReviewVerdict, ratingRefusal } from "./adjudicate";
import { type ReviewQueueEntry, enqueueReviewEntries, reviewQueuePath } from "./review-queue";

const TS = "2026-11-19T10:00:00.000Z";
const SESSION = "sess_00000000000000aa";
const ANA = { by: "prn_00000000000000000000000001", via: "home" };
const BO = { by: `local:#${"0123456789abcdef".repeat(4)}`, via: "cli" };

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function harness(entry: Partial<ReviewQueueEntry> = {}): { dir: string; sessions: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "review-adjudicate-")));
  roots.push(dir);
  enqueueReviewEntries(dir, [
    {
      schemaVersion: 1,
      id: "rev_rater_disagreement_sess_00000000000000aa_t1",
      kind: "rater_disagreement",
      sourceRef: { sessionId: SESSION, turn: 1 },
      ts: TS,
      status: "open",
      ...entry,
    } as ReviewQueueEntry,
  ]);
  return { dir, sessions: join(dir, ".crewhaus", "sessions") };
}

const lines = (dir: string) => readFileSync(reviewQueuePath(dir), "utf8").trim().split("\n");

/** Every rating on a session's log. */
function ratings(sessions: string): Record<string, unknown>[] {
  if (!existsSync(sessions)) return [];
  return readdirSync(sessions)
    .filter((name) => name.startsWith(SESSION))
    .flatMap((name) => readFileSync(join(sessions, name), "utf8").trim().split("\n"))
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) => event["kind"] === "user_feedback");
}

describe("a verdict on a review entry", () => {
  test("a rating on a turn lands on the session's log, then the entry is resolved, once", async () => {
    const { dir, sessions } = harness();
    const id = "rev_rater_disagreement_sess_00000000000000aa_t1";
    const ask = (verdict: "up" | "down", actor: typeof ANA) =>
      adjudicateReviewEntry({
        harnessDir: dir,
        itemId: id,
        verdict,
        by: actor.by,
        actor,
        source: "cli",
        nowIso: TS,
        sessionRoot: () => ({ root: sessions }),
      });
    const [first, second] = await Promise.all([ask("up", ANA), ask("down", BO)]);
    const outcomes = [first.outcome, second.outcome].sort();
    expect(outcomes).toEqual(["already-resolved", "resolved"]);
    const won = first.outcome === "resolved" ? first : second;
    expect(won).toMatchObject({ adjudicated: true });
    const recorded = ratings(sessions);
    expect(recorded).toHaveLength(1);
    const payload = recorded[0]?.["payload"] as Record<string, unknown>;
    expect(payload).toMatchObject({ adjudication: true, source: "cli", sessionId: SESSION });
    const last = JSON.parse(lines(dir).at(-1) as string) as Record<string, unknown>;
    expect(last["status"]).toBe("resolved");
    expect([last["resolvedBy"], last["via"]]).toEqual(
      first.outcome === "resolved" ? [ANA.by, ANA.via] : [BO.by, BO.via],
    );
    expect(lines(dir)).toHaveLength(2);
  });

  test("a verdict on an entry with no turn is recorded on the entry, and no rating is", async () => {
    const { dir, sessions } = harness({
      id: "rev_abstained_run_00000000000000aa_s1",
      kind: "abstained",
      sourceRef: { runId: "run_00000000000000aa", sampleId: "s1" },
    });
    const base = {
      harnessDir: dir,
      itemId: "rev_abstained_run_00000000000000aa_s1",
      by: ANA.by,
      actor: ANA,
      nowIso: TS,
      sessionRoot: () => ({ root: sessions }),
    };
    const thumbs = await adjudicateReviewEntry({ ...base, verdict: "up" });
    expect(thumbs.outcome).toBe("rejected");
    expect(lines(dir)).toHaveLength(1);
    const passed = await adjudicateReviewEntry({ ...base, verdict: "pass", note: "fine" });
    expect(passed).toMatchObject({ outcome: "resolved", adjudicated: false, resolution: "fine" });
    expect(ratings(sessions)).toEqual([]);
  });

  test("a sessions folder that cannot be reached takes no rating, and nothing is written", async () => {
    const { dir, sessions } = harness();
    const answer = await adjudicateReviewEntry({
      harnessDir: dir,
      itemId: "rev_rater_disagreement_sess_00000000000000aa_t1",
      verdict: "down",
      by: BO.by,
      nowIso: TS,
      sessionRoot: () => ({ note: "outside the harness" }),
    });
    expect(answer).toEqual({ outcome: "rejected", reason: "outside the harness" });
    expect(lines(dir)).toHaveLength(1);
    expect(ratings(sessions)).toEqual([]);
    expect(existsSync(join(dir, ".crewhaus", "run", "control", "claims"))).toBe(false);
  });

  test("a review queue that is no regular file takes no verdict, and says so", async () => {
    const { dir, sessions } = harness();
    rmSync(reviewQueuePath(dir));
    mkdirSync(reviewQueuePath(dir));
    const answer = await adjudicateReviewEntry({
      harnessDir: dir,
      itemId: "rev_rater_disagreement_sess_00000000000000aa_t1",
      verdict: "up",
      by: ANA.by,
      nowIso: TS,
      sessionRoot: () => ({ root: sessions }),
    });
    expect(answer).toEqual({
      outcome: "rejected",
      reason: expect.stringMatching(/^the review queue could not be read: .*is a directory/),
    });
    expect(ratings(sessions)).toEqual([]);
  });

  describe("a verdict that can't be recorded claims nothing, so the next one can be", () => {
    const TURN = "rev_rater_disagreement_sess_00000000000000aa_t1";
    const ask = (at: ReturnType<typeof harness>, verdict: "up" | "pass") =>
      adjudicateReviewEntry({
        harnessDir: at.dir,
        itemId: TURN,
        verdict,
        by: ANA.by,
        actor: ANA,
        nowIso: TS,
        sessionRoot: () => ({ root: at.sessions }),
      });
    const claimed = (dir: string) => existsSync(join(dir, ".crewhaus", "run", "control", "claims"));

    test("a session log that is no file", async () => {
      const at = harness();
      const log = join(at.sessions, `${SESSION}.jsonl`);
      mkdirSync(log, { recursive: true });
      for (let i = 0; i < 2; i += 1) {
        expect(await ask(at, "up")).toEqual({
          outcome: "rejected",
          reason: expect.stringMatching(/^the session's log can't take a rating: /),
        });
      }
      expect([claimed(at.dir), lines(at.dir).length]).toEqual([false, 1]);
      // A verdict on the entry itself needs no session log.
      rmSync(log, { recursive: true });
      expect((await ask(at, "up")).outcome).toBe("resolved");
      expect(ratings(at.sessions)).toHaveLength(1);
    });

    // Root writes a file whatever its mode says.
    test.skipIf(process.getuid?.() === 0)(
      "no session log, in a folder that takes no file",
      async () => {
        const at = harness();
        mkdirSync(at.sessions, { recursive: true });
        chmodSync(at.sessions, 0o500);
        try {
          for (let i = 0; i < 2; i += 1) {
            expect(await ask(at, "up")).toEqual({
              outcome: "rejected",
              reason: expect.stringMatching(/^the session's log can't take a rating: /),
            });
          }
        } finally {
          chmodSync(at.sessions, 0o700);
        }
        expect([claimed(at.dir), lines(at.dir).length]).toEqual([false, 1]);
        expect((await ask(at, "up")).outcome).toBe("resolved");
      },
    );

    test.skipIf(process.getuid?.() === 0)("a queue that may not be written", async () => {
      const at = harness();
      const queue = reviewQueuePath(at.dir);
      chmodSync(queue, 0o400);
      for (const verdict of ["up", "pass", "up"] as const) {
        expect(await ask(at, verdict)).toEqual({
          outcome: "rejected",
          reason: expect.stringMatching(/^the review queue can't take a resolution: /),
        });
      }
      expect([claimed(at.dir), lines(at.dir).length]).toEqual([false, 1]);
      expect(ratings(at.sessions)).toEqual([]);
      chmodSync(queue, 0o600);
      expect((await ask(at, "up")).outcome).toBe("resolved");
    });

    test("asking whether a log can take a rating writes nothing, and makes no log", () => {
      const at = harness();
      expect(ratingRefusal(at.sessions, SESSION)).toBeUndefined();
      expect(existsSync(at.sessions)).toBe(false);
      mkdirSync(at.sessions, { recursive: true });
      expect(ratingRefusal(at.sessions, SESSION)).toBeUndefined();
      expect(readdirSync(at.sessions)).toEqual([]);
      writeFileSync(join(at.sessions, `${SESSION}.jsonl`), "x\n");
      expect(ratingRefusal(at.sessions, SESSION)).toBeUndefined();
      expect(readFileSync(join(at.sessions, `${SESSION}.jsonl`), "utf8")).toBe("x\n");
    });
  });

  test("an unknown entry, and words that are not verdicts", async () => {
    const { dir, sessions } = harness();
    const answer = await adjudicateReviewEntry({
      harnessDir: dir,
      itemId: "rev_abstained_nope",
      verdict: "pass",
      by: ANA.by,
      nowIso: TS,
      sessionRoot: () => ({ root: sessions }),
    });
    expect(answer).toEqual({ outcome: "not-found" });
    expect(["up", "down", "pass", "fail"].every(isReviewVerdict)).toBe(true);
    expect(isReviewVerdict("grant")).toBe(false);
    expect(isAdjudicable({ sourceRef: { sessionId: SESSION, turn: 1 } })).toBe(true);
    expect(isAdjudicable({ sourceRef: { runId: "run_00000000000000aa" } })).toBe(false);
  });
});
