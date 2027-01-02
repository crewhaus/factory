import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, renameSync, truncateSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type CursorSources, decodeCursor, encodeCursor } from "@crewhaus/control-contract";
import {
  advanceVector,
  positionsAtEnd,
  positionsAtEndChecked,
  resume,
  snapshotAt,
  sourcesBehind,
} from "./cursor";
import { _setIoTapForTest } from "./io";
import { append } from "./ledger";
import { attentionActionsLedger } from "./paths";
import { _setRollBytesForTest, segmentRel } from "./segments";
import { readPage } from "./tail";
import {
  deploymentsLedger,
  jsonLine,
  plant,
  removeTempDirs,
  runsLedger,
  segmentPath,
  tempDir,
} from "./test-helpers";

const CAPS = { maxLines: 100, maxBytes: 1024 * 1024 };

afterEach(() => {
  _setIoTapForTest(undefined);
  _setRollBytesForTest(undefined);
});
afterAll(removeTempDirs);

/** The `tail` of the position just past `bytes`: what a resume checks it by. */
function tailPast(bytes: string): string {
  const window = Buffer.from(bytes).subarray(-64);
  return createHash("sha256").update(window).digest("hex").slice(0, 8);
}

function roundTrips(sources: CursorSources): void {
  const decoded = decodeCursor(encodeCursor({ v: 1, kind: "vector", sources }));
  expect(decoded).toEqual({ ok: true, cursor: { v: 1, kind: "vector", sources } });
}

describe("resume", () => {
  test("brief 324: a torn final line waits, then is delivered exactly once", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    const path = segmentPath(runs, 1);
    const head = `${jsonLine({ n: 1 })}${jsonLine({ n: 2 })}`;
    plant(path, `${head}{"n":3`);

    const first = resume({ runs }, undefined, CAPS);
    expect(first.items.map((i) => i.kind === "line" && i.record["n"])).toEqual([1, 2]);
    expect(first.waiting).toBe(true);
    expect(first.next.runs?.[0]?.off).toBe(head.length);
    // Where it begins, and that every line there was is read.
    expect(first.torn).toEqual([
      { source: "runs", seg: 1, off: head.length, end: head.length + '{"n":3'.length },
    ]);
    expect(first.stopped).toBe(false);

    plant(path, `${head}${jsonLine({ n: 3 })}`);
    const second = resume({ runs }, first.next, CAPS);
    expect(second.items.map((i) => i.kind === "line" && i.record["n"])).toEqual([3]);
    expect([second.waiting, second.torn]).toEqual([false, []]);
    // A cap ends a read before its source does.
    expect(resume({ runs }, undefined, { ...CAPS, maxLines: 2 }).stopped).toBe(true);
    expect(resume({ runs }, undefined, { ...CAPS, maxBytes: head.length }).stopped).toBe(true);
    // An absent file ends in no line, and stops nothing.
    const absent = resume({ runs: runsLedger(tempDir()) }, undefined, CAPS);
    expect([absent.waiting, absent.torn, absent.stopped]).toEqual([true, [], false]);

    const third = resume({ runs }, second.next, CAPS);
    expect(third.items).toEqual([]);
  });

  test("brief 324: a malformed middle line is line, gap, line, and the next call continues", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    const a = jsonLine({ n: 1 });
    const bad = "garbage\n";
    const path = segmentPath(runs, 1);
    plant(path, `${a}${bad}${jsonLine({ n: 3 })}`);
    const first = resume({ runs }, undefined, CAPS);
    expect(first.items.map((i) => i.kind)).toEqual(["line", "gap", "line"]);
    expect(first.items[1]).toEqual({
      kind: "gap",
      source: "runs",
      from: { seg: 1, off: a.length },
      to: { seg: 1, off: a.length + bad.length },
      reason: "unreadable",
      after: { seg: 1, off: a.length + bad.length, tail: tailPast(`${a}${bad}`) },
    });
    append(runs, { n: 4 });
    const second = resume({ runs }, first.next, CAPS);
    expect(second.items.map((i) => i.kind === "line" && i.record["n"])).toEqual([4]);
  });

  test("brief 324: a file replaced by tmp and rename answers a reset, then resumes at `earliest`", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    append(runs, { n: 1 });
    append(runs, { n: 2 });
    const { next } = resume({ runs }, undefined, CAPS);
    const path = segmentPath(runs, 1);
    const replacement = `${path}.tmp`;
    writeFileSync(replacement, `${jsonLine({ n: 7 })}${jsonLine({ n: 8 })}`);
    renameSync(replacement, path);

    const answer = resume({ runs }, next, CAPS);
    expect(answer.items).toEqual([
      {
        kind: "reset",
        source: "runs",
        reason: "diverged",
        earliest: { seg: 1, off: 0, tail: "" },
      },
    ]);
    expect(answer.next).toEqual({ runs: [{ seg: 1, off: 0, tail: "" }] });
    const again = resume({ runs }, answer.next, CAPS);
    expect(again.items.map((i) => i.kind === "line" && i.record["n"])).toEqual([7, 8]);
  });

  test("brief 324: a file truncated below `off` answers a reset", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    append(runs, { n: 1 });
    append(runs, { n: 2 });
    const { next } = resume({ runs }, undefined, CAPS);
    truncateSync(segmentPath(runs, 1), 3);
    expect(resume({ runs }, next, CAPS).items.map((i) => i.kind)).toEqual(["reset"]);
  });

  test("brief 324: the same file, untouched and appended to, continues", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    append(runs, { n: 1 });
    const { next } = resume({ runs }, undefined, CAPS);
    append(runs, { n: 2 });
    const answer = resume({ runs }, next, CAPS);
    expect(answer.items.map((i) => i.kind === "line" && i.record["n"])).toEqual([2]);
  });

  test("the tail covers the 64 bytes before the offset, so a change right there is seen", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    const path = segmentPath(runs, 1);
    const pad = jsonLine({ text: "p".repeat(100) });
    plant(path, `${jsonLine({ text: "a".repeat(200) })}${pad}`);
    const { next } = resume({ runs }, undefined, CAPS);

    // More than 64 bytes before the offset is outside what a tail can see.
    plant(path, `${jsonLine({ text: "b".repeat(200) })}${pad}${jsonLine({ n: 3 })}`);
    const far = resume({ runs }, next, CAPS);
    expect(far.items.map((i) => i.kind === "line" && i.record["n"])).toEqual([3]);

    // The same length, with one byte changed inside the window.
    const near = jsonLine({ text: `${"p".repeat(99)}q` });
    plant(path, `${jsonLine({ text: "b".repeat(200) })}${near}${jsonLine({ n: 3 })}`);
    expect(resume({ runs }, next, CAPS).items.map((i) => i.kind)).toEqual(["reset"]);
  });

  test("an absent source at offset 0 is waiting, not a reset", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    const deployments = deploymentsLedger(root);
    const answer = resume({ runs, deployments }, undefined, CAPS);
    expect(answer.items).toEqual([]);
    expect(answer.waiting).toBe(true);
    expect(answer.next).toEqual({
      runs: [{ seg: 1, off: 0, tail: "" }],
      deployments: [{ seg: 0, off: 0, tail: "" }],
    });
    roundTrips(answer.next);
    const again = resume({ runs, deployments }, answer.next, CAPS);
    expect(again.items).toEqual([]);
    expect(again.waiting).toBe(true);
  });

  test("a missing file with a real offset is a reset", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    const answer = resume({ runs }, { runs: [{ seg: 1, off: 10, tail: "00000000" }] }, CAPS);
    expect(answer.items.map((i) => i.kind)).toEqual(["reset"]);
  });

  test("a source missing from the vector starts at its earliest position", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    const deployments = deploymentsLedger(root);
    append(runs, { n: 1 });
    append(deployments, { n: 2 });
    const { next } = resume({ runs }, undefined, CAPS);
    const answer = resume({ runs, deployments }, next, CAPS);
    const line = jsonLine({ n: 2 });
    expect(answer.items).toEqual([
      {
        kind: "line",
        source: "deployments",
        seg: 0,
        off: 0,
        record: { n: 2 },
        digest: lineDigest(line),
        after: { seg: 0, off: line.length, tail: tailPast(line) },
      },
    ]);
  });

  test("a client vector cannot make it throw: each bad entry answers a reset", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    append(runs, { n: 1 });
    append(runs, { n: 2 });
    const { next } = resume({ runs }, undefined, CAPS);
    const good = next.runs?.[0];
    if (good === undefined) throw new Error("no position");
    const bad: readonly unknown[] = [
      [{ seg: 1, off: -1, tail: "" }],
      [{ seg: 1, off: 1.5, tail: "00000000" }],
      [{ seg: 1, off: "3", tail: "00000000" }],
      [{ seg: "x", off: 0, tail: "" }],
      [{ seg: 1, off: 5, tail: "" }],
      [{ seg: 1, off: 5, tail: "ZZ" }],
      [{ seg: 1, off: 0, tail: "00000000" }],
      [{ seg: 1, off: 0, tail: "", extra: true }],
      [
        { seg: 2, off: 0, tail: "" },
        { seg: 1, off: 0, tail: "" },
      ],
      [],
      "not-an-array",
      null,
      // A mid-line offset, and one past the end.
      [{ seg: 1, off: good.off - 1, tail: good.tail }],
      [{ seg: 1, off: good.off + 100, tail: good.tail }],
    ];
    for (const entry of bad) {
      const answer = resume({ runs }, { runs: entry } as never, CAPS);
      expect(answer.items).toEqual([
        {
          kind: "reset",
          source: "runs",
          reason: "diverged",
          earliest: { seg: 1, off: 0, tail: "" },
        },
      ]);
      roundTrips(answer.next);
    }
  });

  test("a mid-line offset is a reset even when its tail hash is right", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    const text = jsonLine({ n: 1 });
    plant(segmentPath(runs, 1), text);
    const off = text.length - 3;
    const tail = createHash("sha256").update(text.slice(0, off)).digest("hex").slice(0, 8);
    const answer = resume({ runs }, { runs: [{ seg: 1, off, tail }] }, CAPS);
    expect(answer.items.map((i) => i.kind)).toEqual(["reset"]);
  });

  test("something that is not a vector at all resets every source", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    append(runs, { n: 1 });
    for (const vector of ["text", 7, []]) {
      const answer = resume({ runs }, vector as never, CAPS);
      expect(answer.items.map((i) => i.kind)).toEqual(["reset"]);
    }
  });

  test("a source the vector names but the call did not pass resets, with no earliest, and leaves `next`", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    append(runs, { n: 1 });
    const answer = resume(
      { runs },
      {
        runs: [{ seg: 1, off: 0, tail: "" }],
        decisions: [{ seg: 1, off: 0, tail: "" }],
        nonsense: "x",
      } as never,
      CAPS,
    );
    expect(answer.items).toEqual([
      {
        kind: "line",
        source: "runs",
        seg: 1,
        off: 0,
        record: { n: 1 },
        digest: lineDigest(jsonLine({ n: 1 })),
        after: { seg: 1, off: jsonLine({ n: 1 }).length, tail: tailPast(jsonLine({ n: 1 })) },
      },
      { kind: "reset", source: "decisions", reason: "diverged" },
      { kind: "reset", source: "nonsense" as never, reason: "diverged" },
    ]);
    expect(Object.keys(answer.next)).toEqual(["runs"]);
    roundTrips(answer.next);
  });

  test("a position in the wrong shape for a single file resets", () => {
    const root = tempDir();
    const deployments = deploymentsLedger(root);
    append(deployments, { n: 1 });
    const answer = resume({ deployments }, { deployments: [{ seg: 1, off: 0, tail: "" }] }, CAPS);
    expect(answer.items.map((i) => i.kind)).toEqual(["reset"]);
    expect(answer.next).toEqual({ deployments: [{ seg: 0, off: 0, tail: "" }] });
  });

  test("a line longer than maxBytes is a gap, and the reader moves past it", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    plant(
      segmentPath(runs, 1),
      `${jsonLine({ text: "x".repeat(200) })}${jsonLine({ n: 2 })}${jsonLine({ n: 3 })}`,
    );
    const caps = { maxLines: 10, maxBytes: 50 };
    const first = resume({ runs }, undefined, caps);
    expect(first.items.map((i) => i.kind)).toEqual(["gap"]);
    const second = resume({ runs }, first.next, caps);
    expect(second.items.map((i) => i.kind === "line" && i.record["n"])).toEqual([2, 3]);
  });

  test("reads start at the tail window, 64 bytes before the offset, counted", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    plant(segmentPath(runs, 1), `${jsonLine({ text: "x".repeat(500) })}${jsonLine({ n: 2 })}`);
    const { next } = resume({ runs }, undefined, CAPS);
    const off = next.runs?.[0]?.off ?? 0;
    expect(off).toBeGreaterThan(64);
    append(runs, { n: 3 });
    const positions: number[] = [];
    _setIoTapForTest({
      read: (position) => {
        positions.push(position);
      },
    });
    const answer = resume({ runs }, next, CAPS);
    expect(answer.items).toHaveLength(1);
    expect(positions.length).toBeGreaterThan(0);
    expect(Math.min(...positions)).toBe(off - 64);
  });

  test("an offset under 64 bytes reads from the start of the file", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    append(runs, { n: 1 });
    const { next } = resume({ runs }, undefined, CAPS);
    const positions: number[] = [];
    _setIoTapForTest({
      read: (position) => {
        positions.push(position);
      },
    });
    resume({ runs }, next, CAPS);
    expect(Math.min(...positions)).toBe(0);
  });

  test("a capped read continues in the next call with nothing lost", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    for (const n of [1, 2, 3, 4, 5]) append(runs, { n });
    const seen: unknown[] = [];
    let vector: CursorSources | undefined;
    for (let call = 0; call < 3; call += 1) {
      const answer = resume({ runs }, vector, { maxLines: 2, maxBytes: 1024 });
      expect(answer.items.length).toBeLessThanOrEqual(2);
      for (const item of answer.items) if (item.kind === "line") seen.push(item.record["n"]);
      vector = answer.next;
    }
    expect(seen).toEqual([1, 2, 3, 4, 5]);
  });

  test("the byte cap ends a read at a line boundary, and the next call continues", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    const line = jsonLine({ n: 1 });
    for (let i = 0; i < 6; i += 1) append(runs, { n: 1 });
    const answer = resume({ runs }, undefined, { maxLines: 100, maxBytes: line.length * 2 });
    expect(answer.items).toHaveLength(2);
    const rest = resume({ runs }, answer.next, { maxLines: 100, maxBytes: 1024 });
    expect(rest.items).toHaveLength(4);
  });

  test("caps are per source", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    const deployments = deploymentsLedger(root);
    for (const n of [1, 2, 3]) {
      append(runs, { n });
      append(deployments, { n });
    }
    const answer = resume({ runs, deployments }, undefined, { maxLines: 2, maxBytes: 1024 });
    expect(answer.items.filter((i) => i.source === "runs")).toHaveLength(2);
    expect(answer.items.filter((i) => i.source === "deployments")).toHaveLength(2);
  });

  test("a cap reached in the older position keeps the newer one in `next`", () => {
    _setRollBytesForTest(40);
    const root = tempDir();
    const runs = runsLedger(root);
    const pad = "x".repeat(50);
    append(runs, { pad });
    append(runs, { pad });
    const vector = snapshotAt({ runs });
    expect(vector.runs?.map((p) => p.seg)).toEqual([1, 2]);
    plant(segmentPath(runs, 1), `${jsonLine({ pad })}${jsonLine({ n: 1 })}${jsonLine({ n: 2 })}`);
    const answer = resume({ runs }, vector, { maxLines: 1, maxBytes: 1024 });
    expect(answer.items.map((i) => i.kind === "line" && i.record["n"])).toEqual([1]);
    expect(answer.next.runs?.map((p) => p.seg)).toEqual([1, 2]);
    roundTrips(answer.next);
    const rest = resume({ runs }, answer.next, CAPS);
    expect(rest.items.map((i) => i.kind === "line" && i.record["n"])).toEqual([2]);
  });
});

describe("snapshotAt", () => {
  test("list, then resume from snapshotAt, with an append after the page: no gap and no duplicate", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    for (const n of [1, 2]) append(runs, { n });
    const page = readPage(runs, { limit: 10 });
    append(runs, { n: 3 });
    expect(page.items.map((i) => i.record["n"])).toEqual([2, 1]);
    const answer = resume({ runs }, { runs: page.snapshotAt }, CAPS);
    expect(answer.items.map((i) => i.kind === "line" && i.record["n"])).toEqual([3]);
  });

  test("a line landing between the snapshot and the page's scan is ignored by the page, and resumed once", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    for (const n of [1, 2]) append(runs, { n });
    const rel = segmentRel(runs.records, 1);
    // How many times one page opens the newest segment: its snapshot first, its scan last.
    let opens = 0;
    _setIoTapForTest({
      open: (given) => {
        if (given === rel) opens += 1;
      },
    });
    readPage(runs, { limit: 10 });
    expect(opens).toBeGreaterThanOrEqual(2);
    const scanOpen = opens;

    // Now land a line just before the scan opens the segment, after the snapshot was taken.
    let seen = 0;
    let appending = false;
    _setIoTapForTest({
      open: (given) => {
        if (appending || given !== rel) return;
        seen += 1;
        if (seen !== scanOpen) return;
        appending = true;
        expect(append(runs, { n: 3 })).toMatchObject({ ok: true, seg: 1 });
        appending = false;
      },
    });
    const page = readPage(runs, { limit: 10 });
    _setIoTapForTest(undefined);
    expect(seen).toBe(scanOpen);
    expect(page.items.map((i) => i.record["n"])).toEqual([2, 1]);
    const answer = resume({ runs }, { runs: page.snapshotAt }, CAPS);
    expect(answer.items.map((i) => i.kind === "line" && i.record["n"])).toEqual([3]);
    expect(resume({ runs }, answer.next, CAPS).items).toEqual([]);
  });

  test("the snapshot ends at the last complete line, before a torn one", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    const line = jsonLine({ n: 1 });
    plant(segmentPath(runs, 1), `${line}{"n":2`);
    const vector = snapshotAt({ runs });
    expect(vector.runs?.[0]?.off).toBe(line.length);
    roundTrips(vector);
  });

  test("after a roll it holds the newest two segments, and a late line in the older is delivered", () => {
    _setRollBytesForTest(1);
    const root = tempDir();
    const runs = runsLedger(root);
    for (const n of [1, 2, 3]) append(runs, { n });
    const vector = snapshotAt({ runs });
    expect(vector.runs?.map((p) => p.seg)).toEqual([2, 3]);
    roundTrips(vector);
    // The way a writer that opened segment 2 before the roll lands its line.
    plant(segmentPath(runs, 2), `${jsonLine({ n: 2 })}${jsonLine({ n: "late" })}`);
    const answer = resume({ runs }, vector, CAPS);
    expect(answer.items.map((i) => i.kind === "line" && i.record["n"])).toEqual(["late"]);
  });

  test("absent sources get their first position, and the result always encodes", () => {
    const root = tempDir();
    const vector = snapshotAt({ runs: runsLedger(root), deployments: deploymentsLedger(root) });
    expect(vector).toEqual({
      runs: [{ seg: 1, off: 0, tail: "" }],
      deployments: [{ seg: 0, off: 0, tail: "" }],
    });
    roundTrips(vector);
  });

  test("every next and snapshot round-trips through the codec", () => {
    _setRollBytesForTest(1);
    const root = tempDir();
    const runs = runsLedger(root);
    const deployments = deploymentsLedger(root);
    let vector: CursorSources | undefined;
    for (const n of [1, 2, 3, 4]) {
      append(runs, { n });
      append(deployments, { n });
      roundTrips(snapshotAt({ runs, deployments }));
      const answer = resume({ runs, deployments }, vector, CAPS);
      roundTrips(answer.next);
      vector = answer.next;
    }
  });
});

describe("each item's position, and the vector past it", () => {
  /** Resume item by item, from the vector advanced past each one, and compare. */
  function stepwise(sources: Parameters<typeof resume>[0], start: CursorSources | undefined) {
    const whole = resume(sources, start, CAPS).items;
    let vector: CursorSources = start ?? {};
    for (const [index, item] of whole.entries()) {
      if (item.kind === "reset") continue;
      vector = advanceVector(vector, item);
      roundTrips(vector);
      const rest = resume(sources, vector, CAPS).items;
      const strip = (i: (typeof whole)[number]) => JSON.stringify(i);
      expect(rest.map(strip)).toEqual(whole.slice(index + 1).map(strip));
    }
    return whole;
  }

  test("every line's and gap's `after` resumes to exactly the next item", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    const deployments = deploymentsLedger(root);
    plant(segmentPath(runs, 1), `${jsonLine({ n: 1 })}garbage\n${jsonLine({ n: 3 })}`);
    append(deployments, { d: 1 });
    append(deployments, { d: 2 });
    const items = stepwise({ runs, deployments }, undefined);
    expect(items.map((i) => i.kind)).toEqual(["line", "gap", "line", "line", "line"]);
  });

  test("across a roll, a line landing in the previous segment is delivered once", () => {
    _setRollBytesForTest(1);
    const root = tempDir();
    const runs = runsLedger(root);
    append(runs, { n: 1 }); // segment 1
    append(runs, { n: 2 }); // past the threshold: segment 2
    const start = snapshotAt({ runs });
    expect(start.runs?.map((p) => p.seg)).toEqual([1, 2]);
    // A late appender still holds segment 1, and a new line lands in segment 3.
    writeFileSync(segmentPath(runs, 1), jsonLine({ n: 1.5 }), { flag: "a" });
    append(runs, { n: 3 });
    const items = stepwise({ runs }, start);
    expect(items.map((i) => i.kind === "line" && i.record["n"])).toEqual([1.5, 3]);
    let vector = start;
    for (const item of items) vector = advanceVector(vector, item);
    // The previous segment's entry moved, the newer one came in, two kept, ascending.
    expect(vector.runs?.map((p) => p.seg)).toEqual([2, 3]);
    expect(resume({ runs }, vector, CAPS).items).toEqual([]);
  });

  test("advanceVector keeps two ascending positions, moves the previous one in place, and is pure", () => {
    const at = (seg: number, off: number) => ({ seg, off, tail: off === 0 ? "" : "0123abcd" });
    const line = (seg: number, off: number) =>
      ({
        kind: "line",
        source: "runs",
        seg,
        off: 0,
        record: {},
        digest: "0123456789abcdef",
        after: at(seg, off),
      }) as const;
    const given: CursorSources = { runs: [at(3, 10), at(4, 20)] };
    const late = advanceVector(given, line(3, 50));
    expect(late.runs).toEqual([at(3, 50), at(4, 20)]);
    expect(given.runs).toEqual([at(3, 10), at(4, 20)]);
    const newer = advanceVector(given, line(5, 7));
    expect(newer.runs).toEqual([at(4, 20), at(5, 7)]);
    expect(advanceVector({}, line(1, 9)).runs).toEqual([at(1, 9)]);
    // Past an evicted gap, what lies below it is dropped, so it is never reported again.
    const evicted = advanceVector(given, {
      kind: "gap",
      source: "runs",
      from: { seg: 3, off: 10 },
      to: { seg: 4, off: 20 },
      reason: "evicted",
      after: at(4, 20),
    });
    expect(evicted.runs).toEqual([at(4, 20)]);
    // A reset goes back to its earliest, or leaves the source out.
    expect(
      advanceVector(given, {
        kind: "reset",
        source: "runs",
        reason: "diverged",
        earliest: at(1, 0),
      }).runs,
    ).toEqual([at(1, 0)]);
    expect(
      Object.keys(advanceVector(given, { kind: "reset", source: "runs", reason: "diverged" })),
    ).toEqual([]);
    for (const vector of [late, newer, evicted]) roundTrips(vector);
  });
});

describe("positionsAtEnd", () => {
  test("true at the end, false once a line lands or a segment rolls; it opens nothing", () => {
    _setRollBytesForTest(64);
    const root = tempDir();
    const runs = runsLedger(root);
    const deployments = deploymentsLedger(root);
    append(runs, { n: 1 });
    append(deployments, { d: 1 });
    const end = resume({ runs, deployments }, undefined, CAPS).next;
    const opened: string[] = [];
    _setIoTapForTest({ open: (given) => opened.push(given) });
    expect(positionsAtEnd({ runs, deployments }, end)).toBe(true);
    expect(opened.filter((given) => given.endsWith(".jsonl"))).toEqual([]);
    _setIoTapForTest(undefined);
    append(deployments, { d: 2 });
    expect(positionsAtEnd({ runs, deployments }, end)).toBe(false);
    const again = resume({ runs, deployments }, end, CAPS).next;
    expect(positionsAtEnd({ runs, deployments }, again)).toBe(true);
    append(runs, { n: "x".repeat(80) });
    append(runs, { n: 3 }); // a new segment
    expect(positionsAtEnd({ runs, deployments }, again)).toBe(false);
    expect(positionsAtEnd({ runs }, {})).toBe(false);
  });
});

describe("sourcesBehind", () => {
  test("names the sources a cap or a folder that cannot be listed cut short, and no other", () => {
    const root = tempDir();
    const sources = { runs: runsLedger(root), deployments: deploymentsLedger(root) };
    for (const n of [1, 2, 3]) append(sources.runs, { n });
    append(sources.deployments, { d: 1 });
    expect(sourcesBehind(sources, resume(sources, undefined, CAPS))).toEqual([]);
    const capped = resume(sources, undefined, { ...CAPS, maxLines: 2 });
    expect(sourcesBehind(sources, capped)).toEqual(["runs"]);
    // The next read goes on from there, and is behind in nothing.
    expect(sourcesBehind(sources, resume(sources, capped.next, CAPS))).toEqual([]);
    const folder = dirname(segmentPath(sources.runs, 1));
    renameSync(folder, `${folder}.kept`);
    writeFileSync(folder, "");
    expect(sourcesBehind(sources, resume(sources, undefined, CAPS))).toEqual(["runs"]);
  });

  test("one that ends in a line with no newline was read whole, beside one that is shut too", () => {
    const root = tempDir();
    const sources = { runs: runsLedger(root), attention: attentionActionsLedger(root) };
    append(sources.runs, { n: 1 });
    append(sources.attention, { d: 1 });
    appendFileSync(segmentPath(sources.runs, 1), '{"n":');
    const torn = resume(sources, undefined, CAPS);
    expect([torn.stopped, torn.stoppedIn, torn.torn.length]).toEqual([false, [], 1]);
    const folder = dirname(segmentPath(sources.attention, 1));
    renameSync(folder, `${folder}.kept`);
    writeFileSync(folder, "");
    const answer = resume(sources, undefined, CAPS);
    expect([answer.stopped, answer.stoppedIn]).toEqual([true, ["attention"]]);
    expect(sourcesBehind(sources, answer)).toEqual(["attention"]);
  });
});

/** The digest a line item carries: sha256 over the line without its newline, 16 hex. */
function lineDigest(line: string): string {
  return createHash("sha256").update(line.replace(/\n$/, "")).digest("hex").slice(0, 16);
}

describe("line digests and the tail-checked end", () => {
  test("a line item's digest is the sha256 prefix of its bytes", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    append(runs, { id: "a", n: 1 });
    const [item] = resume({ runs }, undefined, CAPS).items;
    expect(item?.kind).toBe("line");
    expect((item as { digest: string }).digest).toBe(lineDigest(jsonLine({ id: "a", n: 1 })));
  });

  test("a same-length rewrite inside the tail window is not at its end; size alone says it is", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    append(runs, { id: "run_A" });
    const { next } = resume({ runs }, undefined, CAPS);
    expect(positionsAtEndChecked({ runs }, next)).toBe(true);
    const file = `${root}/${segmentRel(runs.records, 1)}`;
    const before = readFileSync(file, "utf8");
    writeFileSync(file, before.replace("run_A", "run_B"));
    expect(readFileSync(file, "utf8").length).toBe(before.length);
    expect(positionsAtEnd({ runs }, next)).toBe(true);
    expect(positionsAtEndChecked({ runs }, next)).toBe(false);
  });
});
