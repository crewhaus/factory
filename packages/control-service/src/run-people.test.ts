/**
 * The runtime asks the run ledger about one run (control-records' `runMayHoldPeople`), Home the
 * runs read model about all of them (`runLineageOf`). A run Home reads as `people` by a mark is
 * one to the runtime, and on a ledger that reads whole they say the same.
 */
import { afterAll, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import { append, controlPaths, runMayHoldPeople, runsLedger } from "@crewhaus/control-records";
import { runLineageOf, wholeRunsRead } from "./projector";

const TMP = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-run-people-")));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

/** Numbers in [0, 1) from a seed (mulberry32). */
function numbers(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

test("one run asked of the ledger answers as the runs read model does, over ledgers made at random", () => {
  const seed = 20_261_228;
  const next = numbers(seed);
  const start = Date.now() - 86_400_000;
  const answers = { people: 0, internal: 0 };
  for (let round = 0; round < 40; round += 1) {
    const dir = mkdtempSync(join(TMP, "harness-"));
    mkdirSync(join(dir, dirname(controlPaths(dir).peopleTouchedFile)), { recursive: true });
    const runs: string[] = [];
    for (let n = 0; n < 12; n += 1) {
      const id = mintRunId({ now: start + n * 60_000 });
      const row: Record<string, unknown> = {
        id,
        state: "queued",
        at: new Date(start + n * 60_000).toISOString(),
        trigger: { kind: "api" },
      };
      for (const field of ["parent", "attemptOf", "continues"]) {
        const from = runs[Math.floor(next() * runs.length)];
        if (from !== undefined && next() < 0.3) row[field] = from;
      }
      if (next() < 0.12) row["peopleProjection"] = [`home/person/${mintId("psn")}`];
      expect(append(runsLedger(dir), row).ok).toBe(true);
      runs.push(id);
    }
    const lineage = runLineageOf(wholeRunsRead(dir, Date.now()), { peopleHeld: true });
    for (const run of runs) {
      const said = lineage.classOf(run);
      const asked = runMayHoldPeople(dir, { own: [run], from: [], sessions: [], sessionRoot: dir });
      expect([seed, round, run, asked]).toEqual([seed, round, run, said === "people"]);
      answers[said === "people" ? "people" : "internal"] += 1;
    }
  }
  expect(answers.people).toBeGreaterThan(50);
  expect(answers.internal).toBeGreaterThan(50);
}, 20_000);

test("whatever Home withholds is marked over ledgers with damaged lines, and nothing it vouches for", () => {
  const seed = 20_261_229;
  const next = numbers(seed);
  const start = Date.now() - 86_400_000;
  const said = { people: 0, untold: 0, internal: 0 };
  for (let round = 0; round < 60; round += 1) {
    const dir = mkdtempSync(join(TMP, "damaged-"));
    mkdirSync(join(dir, dirname(controlPaths(dir).peopleTouchedFile)), { recursive: true });
    const runs: string[] = [];
    const rows: { at: number; row: Record<string, unknown>; damaged: boolean }[] = [];
    for (let n = 0; n < 10; n += 1) {
      const minted = start + n * 60_000;
      const id = mintRunId({ now: minted });
      const row: Record<string, unknown> = { id, state: "queued" };
      for (const field of ["parent", "attemptOf", "continues"]) {
        const from = runs[Math.floor(next() * runs.length)];
        if (from !== undefined && next() < 0.2) row[field] = from;
      }
      if (next() < 0.1) row["peopleProjection"] = [`home/person/${mintId("psn")}`];
      rows.push({ at: minted, row, damaged: n > 0 && next() < 0.06 });
      // A job's next row, after a wait in the queue.
      const later = minted + Math.floor(next() * 300_000);
      rows.push({ at: later, row: { id, state: "preparing" }, damaged: next() < 0.03 });
      runs.push(id);
    }
    const runsDir = join(dir, controlPaths(dir).runsDir);
    for (const { at, row, damaged } of rows.sort((a, b) => a.at - b.at)) {
      const line = { ...row, at: new Date(at).toISOString(), trigger: { kind: "api" } };
      if (damaged) {
        const newest = readdirSync(runsDir)
          .filter((name) => name.endsWith(".jsonl"))
          .sort()
          .at(-1) as string;
        appendFileSync(join(runsDir, newest), `${JSON.stringify(line).slice(0, -9)}\n`);
      } else expect(append(runsLedger(dir), line).ok).toBe(true);
    }
    const lineage = runLineageOf(wholeRunsRead(dir, Date.now()), { peopleHeld: true });
    for (const run of runs) {
      const home = lineage.classOf(run) ?? "untold";
      const asked = runMayHoldPeople(dir, { own: [run], from: [], sessions: [], sessionRoot: dir });
      expect([seed, round, run, home, asked]).toEqual([
        seed,
        round,
        run,
        home,
        home !== "internal",
      ]);
      said[home as keyof typeof said] += 1;
    }
  }
  for (const count of Object.values(said)) expect(count).toBeGreaterThan(50);
}, 20_000);
