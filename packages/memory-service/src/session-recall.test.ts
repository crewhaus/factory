/**
 * Batch E item 8 (G77) — session-summary recall (the third recall ranker).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionSummary } from "@crewhaus/session-store";
import { createSessionSummaryRecall } from "./session-recall";

let root: string;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function summary(over: Partial<SessionSummary> & { sessionId: string }): SessionSummary {
  return {
    schemaVersion: 1,
    turnCount: 1,
    toolsUsed: [],
    ratings: { positive: 0, negative: 0 },
    outcome: "",
    keyFacts: [],
    hadError: false,
    summarizedAt: "2026-07-15T10:00:00.000Z",
    ...over,
  };
}

/** Write the given summaries into a fresh sessions-index and return its dir. */
function seedIndex(summaries: SessionSummary[]): string {
  root = mkdtempSync(join(tmpdir(), "crewhaus-sessrecall-"));
  const indexDir = join(root, "sessions-index");
  mkdirSync(indexDir, { recursive: true });
  for (const s of summaries) {
    writeFileSync(join(indexDir, `${s.sessionId}.json`), `${JSON.stringify(s, null, 2)}\n`);
  }
  return indexDir;
}

describe("createSessionSummaryRecall", () => {
  test("a missing index dir recalls nothing (fresh harness)", async () => {
    root = mkdtempSync(join(tmpdir(), "crewhaus-sessrecall-"));
    const recall = createSessionSummaryRecall({ indexDir: join(root, "does-not-exist") });
    expect(await recall.recall("anything", 5)).toEqual([]);
  });

  test("an empty index recalls nothing", async () => {
    const indexDir = seedIndex([]);
    const recall = createSessionSummaryRecall({ indexDir });
    expect(await recall.recall("anything", 5)).toEqual([]);
  });

  test("ranks the most relevant session first and formats a pointer line", async () => {
    const indexDir = seedIndex([
      summary({
        sessionId: "sess-csv",
        outcome: "shipped the CSV export feature end to end",
        keyFacts: ["CSV export wired to the download button"],
      }),
      summary({
        sessionId: "sess-auth",
        outcome: "debugged an OAuth token refresh loop",
        keyFacts: ["token refresh now retries once"],
      }),
    ]);
    const recall = createSessionSummaryRecall({ indexDir });
    const lines = await recall.recall("how did we do the csv export", 5);
    expect(lines.length).toBeGreaterThanOrEqual(1);
    // The CSV session ranks first…
    expect(lines[0]).toContain("sess-csv");
    expect(lines[0]).toContain("2026-07-15");
    expect(lines[0]).toContain("shipped the CSV export");
    // …and its key facts ride along after the em dash.
    expect(lines[0]).toContain("download button");
  });

  test("respects the k cap", async () => {
    const indexDir = seedIndex([
      summary({ sessionId: "a", outcome: "fox alpha work" }),
      summary({ sessionId: "b", outcome: "fox beta work" }),
      summary({ sessionId: "c", outcome: "fox gamma work" }),
    ]);
    const recall = createSessionSummaryRecall({ indexDir });
    const lines = await recall.recall("fox", 2);
    expect(lines.length).toBe(2);
  });

  test("an empty or non-matching query recalls nothing", async () => {
    const indexDir = seedIndex([summary({ sessionId: "a", outcome: "shipped csv export" })]);
    const recall = createSessionSummaryRecall({ indexDir });
    expect(await recall.recall("", 5)).toEqual([]);
    expect(await recall.recall("   ", 5)).toEqual([]);
    // A query with no lexical overlap scores zero → no lines.
    expect(await recall.recall("zzzz nonexistentterm", 5)).toEqual([]);
  });

  test("k <= 0 recalls nothing", async () => {
    const indexDir = seedIndex([summary({ sessionId: "a", outcome: "shipped csv export" })]);
    const recall = createSessionSummaryRecall({ indexDir });
    expect(await recall.recall("csv", 0)).toEqual([]);
  });

  test("tool names are part of the ranked surface", async () => {
    const indexDir = seedIndex([
      summary({ sessionId: "used-grep", outcome: "looked around", toolsUsed: ["Grep", "Read"] }),
      summary({ sessionId: "used-bash", outcome: "looked around", toolsUsed: ["Bash"] }),
    ]);
    const recall = createSessionSummaryRecall({ indexDir });
    const lines = await recall.recall("grep", 5);
    expect(lines[0]).toContain("used-grep");
  });

  test("skips non-json files and malformed / wrong-shape records", async () => {
    const indexDir = seedIndex([summary({ sessionId: "good", outcome: "shipped csv export" })]);
    writeFileSync(join(indexDir, "notes.txt"), "csv export notes", "utf-8");
    writeFileSync(join(indexDir, "broken.json"), "{ not json", "utf-8");
    writeFileSync(join(indexDir, "wrong.json"), JSON.stringify({ hello: "csv export" }), "utf-8");
    const recall = createSessionSummaryRecall({ indexDir });
    const lines = await recall.recall("csv export", 5);
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("good");
  });

  test("a summary with no key facts still recalls (outcome only)", async () => {
    const indexDir = seedIndex([
      summary({ sessionId: "bare", outcome: "shipped the csv export", keyFacts: [] }),
    ]);
    const recall = createSessionSummaryRecall({ indexDir });
    const lines = await recall.recall("csv", 5);
    expect(lines[0]).toBe("[session:bare · 2026-07-15] shipped the csv export");
  });

  test("a malformed timestamp renders as ? rather than throwing", async () => {
    const indexDir = seedIndex([
      summary({ sessionId: "nodate", outcome: "shipped csv", summarizedAt: "not-a-date" }),
    ]);
    const recall = createSessionSummaryRecall({ indexDir });
    const lines = await recall.recall("csv", 5);
    expect(lines[0]).toContain("[session:nodate · ?]");
  });
});

// Attacker review (a C070 sibling): the sessions-index sits in .crewhaus/,
// which any agent with a write tool can reach, and it is read before every
// turn. readFile followed a link planted at a record's name and opened a
// FIFO, so one `mkfifo <index>/b.json` hung auto-recall, and every turn.
describe.skipIf(process.platform === "win32")("records that are not regular files", () => {
  const good = summary({ sessionId: "sess-good", outcome: "shipped the fox export" });

  test("a FIFO record is skipped, recall still answers, and the reason is logged once", async () => {
    const indexDir = seedIndex([good]);
    execFileSync("mkfifo", [join(indexDir, "b.json")]);
    const logged: string[] = [];
    const recall = createSessionSummaryRecall({ indexDir, log: (l) => logged.push(l) });
    expect((await recall.recall("fox export", 5)).join("\n")).toContain("sess-good");
    expect((await recall.recall("fox export", 5)).join("\n")).toContain("sess-good");
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("b.json");
  });

  test("a record linked to a file outside the index is not read through", async () => {
    const indexDir = seedIndex([good]);
    const outside = join(root, "outside.json");
    writeFileSync(
      outside,
      JSON.stringify(summary({ sessionId: "sess-planted", outcome: "fox export secrets" })),
    );
    symlinkSync(outside, join(indexDir, "planted.json"));
    const logged: string[] = [];
    const recall = createSessionSummaryRecall({ indexDir, log: (l) => logged.push(l) });
    const lines = (await recall.recall("fox export", 5)).join("\n");
    expect(lines).toContain("sess-good");
    expect(lines).not.toContain("sess-planted");
    expect(logged).toHaveLength(1);
  });

  test("a link at a record's name is not followed even inside the index", async () => {
    const indexDir = seedIndex([good]);
    symlinkSync(join(indexDir, "sess-good.json"), join(indexDir, "alias.json"));
    const logged: string[] = [];
    const recall = createSessionSummaryRecall({ indexDir, log: (l) => logged.push(l) });
    const lines = await recall.recall("fox export", 5);
    expect(lines).toHaveLength(1);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("alias.json");
  });

  test("a record past the size cap is skipped, not buffered", async () => {
    const indexDir = seedIndex([good]);
    writeFileSync(
      join(indexDir, "huge.json"),
      JSON.stringify(
        summary({ sessionId: "sess-huge", outcome: `fox export ${"x".repeat(1_100_000)}` }),
      ),
    );
    const logged: string[] = [];
    const recall = createSessionSummaryRecall({ indexDir, log: (l) => logged.push(l) });
    const lines = (await recall.recall("fox export", 5)).join("\n");
    expect(lines).not.toContain("sess-huge");
    expect(logged.join("")).toContain("huge.json is larger than");
  });
});

describe("a conversation that used private profile notes is not recalled", () => {
  const TOUCHED = "sess_00000000000000a1";
  const run = (n: number) => `run_00000000000000a${n}`;
  const [RUN, CHILD_RUN, OTHER_RUN] = [run(1), run(2), run(3)];
  const PLAIN = "sess_00000000000000b1";
  const NOTED = "sess_00000000000000a2";
  /** Each summary says the word it is asked by; the plain one says it least. */
  const kept: Readonly<Record<string, Partial<SessionSummary>>> = {
    [TOUCHED]: { runs: [{ run: run(4) }] },
    sess_00000000000000b2: { runs: [{ run: RUN }] },
    sess_00000000000000b3: { runs: [{ run: CHILD_RUN, parent: RUN }] },
    sess_00000000000000b4: { runs: "x" as never },
    // Its file has one conversation's name, and it says another's.
    sess_00000000000000b5: { sessionId: TOUCHED },
    // The sub-agent of a sub-agent, and of that one: no record names the runs between.
    sess_00000000000000c1: { runs: [{ run: run(6), parent: run(5) }] },
    sess_00000000000000c2: { runs: [{ run: run(5), parent: CHILD_RUN }] },
    // Started by a run that only the summary of the conversation that used notes names.
    sess_00000000000000c3: { runs: [{ run: run(7), parent: run(4) }] },
    // What started these can't be told, nor then what started the last.
    sess_00000000000000c4: { runs: [{ run: run(8), parent: "" }] },
    sess_00000000000000c5: { runs: [{ run: run(9), parent: "fedrun_abc1" }] },
    sess_00000000000000c6: { runs: [{ run: "run_00000000000000b0", parent: run(8) }] },
    // A run that used notes started the first run of one, and another run the second: what the
    // second started has read what the first left.
    sess_00000000000000d1: {
      runs: [
        { run: "run_00000000000000d1", parent: RUN },
        { run: "run_00000000000000d2", parent: OTHER_RUN },
      ],
    },
    sess_00000000000000d2: {
      runs: [{ run: "run_00000000000000d3", parent: "run_00000000000000d2" }],
    },
    // Not all of its runs could be read, and the one that could started another.
    sess_00000000000000d3: { runs: [{ run: "run_00000000000000d4" }, { run: "" }] },
    sess_00000000000000d4: {
      runs: [{ run: "run_00000000000000d5", parent: "run_00000000000000d4" }],
    },
    // Filed under the id of one that did, and it says another.
    [NOTED]: { sessionId: "sess_00000000000000b9" },
  };
  const plain: Readonly<Record<string, Partial<SessionSummary>>> = {
    [PLAIN]: {
      runs: [{ run: OTHER_RUN, parent: "run_00000000000000b1" }],
      outcome: "the export, among other things",
    },
    // It started the run that used notes, and nothing of that one is in it.
    sess_00000000000000b7: { runs: [{ run: "run_00000000000000b2" }] },
    sess_00000000000000b6: { runs: [{ run: "run_00000000000000b1" }] },
  };

  const B6 = "sess_00000000000000b6";
  const GRANT = "pgr_01jx0000000000000000000000";
  /** The harness's record of which conversations used notes. */
  function writeRecords(text: string): void {
    const people = join(root, ".crewhaus", "run", "control", "people");
    mkdirSync(people, { recursive: true });
    writeFileSync(join(people, "touched.jsonl"), text);
  }
  /** A harness's state folder, its index, and its record of who used notes. */
  function harness(touch: boolean): string {
    root = mkdtempSync(join(tmpdir(), "crewhaus-sessrecall-notes-"));
    const indexDir = join(root, ".crewhaus", "sessions-index");
    mkdirSync(indexDir, { recursive: true });
    for (const [id, over] of Object.entries({ ...kept, ...plain })) {
      const said = { outcome: "export export export", ...over };
      const text = JSON.stringify(summary({ sessionId: id, ...said }));
      writeFileSync(join(indexDir, `${id}.json`), text);
    }
    if (!touch) return indexDir;
    const row = { v: 1, at: "2026-07-15T10:00:00.000Z", session: TOUCHED, run: RUN };
    const parent = "run_00000000000000b2";
    const rows = [
      { ...row, parent, grant: GRANT, rev: 1 },
      { ...row, session: NOTED, run: run(4), grant: GRANT, rev: 1 },
    ];
    writeRecords(rows.map((each) => `${JSON.stringify(each)}\n`).join(""));
    return indexDir;
  }
  const recalled = async (indexDir: string, k: number, log?: (line: string) => void) => {
    const recall = createSessionSummaryRecall({ indexDir, ...(log !== undefined ? { log } : {}) });
    return (await recall.recallItems("export", k)).map(({ ref }) => ref?.localId).sort();
  };

  test("nor is one its run started, over any number of steps, before the best are picked", async () => {
    const indexDir = harness(true);
    expect(await recalled(indexDir, 20)).toEqual(Object.keys(plain).sort());
    rmSync(join(indexDir, "sess_00000000000000b7.json"));
    writeFileSync(
      join(indexDir, "sess_00000000000000b6.json"),
      JSON.stringify(
        summary({ sessionId: B6, outcome: "nothing asked", runs: plain[B6]?.runs ?? [] }),
      ),
    );
    expect(await recalled(indexDir, 1)).toEqual([PLAIN]);
  });

  test("a log that can't say who ran in it leaves the others as they are", async () => {
    const indexDir = harness(true);
    const sessions = join(indexDir, "..", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "sess_00000000000000e1.jsonl"), '{"kind":"run_stamp\n');
    expect(await recalled(indexDir, 20)).toEqual(Object.keys(plain).sort());
    // Its own summary, from a release that wrote down no runs, is not recalled.
    writeFileSync(join(sessions, "sess_00000000000000b7.jsonl"), '{"kind":"run_stamp\n');
    const b7 = summary({ sessionId: "sess_00000000000000b7", outcome: "export" });
    writeFileSync(join(indexDir, "sess_00000000000000b7.json"), JSON.stringify(b7));
    expect(await recalled(indexDir, 20)).toEqual([PLAIN, B6].sort());
  });

  test("beside one that can't be read, nor is one started by a run that none names", async () => {
    const indexDir = harness(true);
    const damaged = Object.keys(kept).filter((id) => /(b4|d[34])$/.test(id));
    for (const id of [B6, ...damaged]) rmSync(join(indexDir, `${id}.json`));
    const others = Object.keys(plain).filter((id) => id !== B6);
    expect(await recalled(indexDir, 20)).toEqual(others.sort());
    const path = join(indexDir, `${B6}.json`);
    const spoilt: readonly (() => void)[] = [
      () => writeFileSync(path, "{"),
      () => writeFileSync(path, "[]"),
      () => {
        writeFileSync(path, "");
        truncateSync(path, 1024 * 1024 + 1);
      },
      ...(process.platform === "win32" ? [] : [() => symlinkSync(join(root, "gone"), path)]),
    ];
    for (const spoil of spoilt) {
      rmSync(path, { force: true });
      spoil();
      expect(await recalled(indexDir, 20)).toEqual(others.filter((id) => id !== PLAIN));
    }
  });

  test("a harness where no conversation used notes recalls every one", async () => {
    const all = Object.keys({ ...kept, ...plain }).length;
    const indexDir = harness(false);
    expect(await recalled(indexDir, 20)).toHaveLength(all);
    writeRecords("");
    expect(await recalled(indexDir, 20)).toHaveLength(all);
  });

  test("when which did can't be read, none is recalled, and that is said once", async () => {
    const indexDir = harness(true);
    writeRecords("not a row\n");
    const said: string[] = [];
    const recall = createSessionSummaryRecall({ indexDir, log: (line) => said.push(line) });
    for (let i = 0; i < 2; i += 1) expect(await recall.recall("export", 20)).toEqual([]);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("private profile notes");
  });

  test("a sessions folder that was moved is where its logs are asked", async () => {
    const indexDir = harness(false);
    const moved = join(root, "elsewhere");
    mkdirSync(moved);
    writeRecords("");
    const line = { kind: "people_projected", payload: { grant: GRANT, rev: 1 }, ts: 1 };
    writeFileSync(join(moved, `${PLAIN}.jsonl`), `${JSON.stringify(line)}\n`);
    const at = async (sessionRoot?: string) => {
      const opts = { indexDir, ...(sessionRoot !== undefined ? { sessionRoot } : {}) };
      const items = await createSessionSummaryRecall(opts).recallItems("export", 20);
      return items.some(({ ref }) => ref?.localId === PLAIN);
    };
    expect([await at(), await at(moved)]).toEqual([true, false]);
  });
});
