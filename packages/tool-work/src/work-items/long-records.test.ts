/** What it costs to fold a long record, counted: a line costs what the line holds, however many came before it. */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Ledger, runsLedger, segmentRel } from "@crewhaus/control-records";
import { IN_PROPORTION, growth } from "../../../control-records/src/__test__/work";
import { publishLedger, readAttempts, readWorkspaces, workspacesLedger } from "./delivery";
import { workFeed } from "./feed";
import { type WorkCorrection, foldWorkLines } from "./fold";
import { foldMissedTicks } from "./missed-ticks";
import { type RankInput, rankWork } from "./ranker";

const LINES = 400;
const DEADLINE_MS = 60_000;

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const each = <T>(n: number, row: (i: number) => T): T[] =>
  Array.from({ length: n }, (_, i) => row(i));
const at = (i: number): string => new Date(1_780_000_000_000 + i * 1000).toISOString();
const hex = (i: number): string => i.toString(16).padStart(40, "0");
const LETTERS = "0123456789abcdefghjkmnpqrstvwxyz";
function id(kind: string, i: number): string {
  let tail = "";
  for (let k = 0, v = i; k < 8; k += 1, v = Math.floor(v / 32)) tail = LETTERS[v % 32] + tail;
  return `${kind}_01m9d71tf97bs80000${tail}`;
}
const WI = id("wi", 1);

/** A harness whose `ledger` holds `rows`. */
function harnessWith(ledger: (dir: string) => Ledger, rows: readonly object[]): string {
  const dir = mkdtempSync(join(tmpdir(), "long-records-"));
  roots.push(dir);
  const file = join(dir, segmentRel(ledger(dir).records, 1));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  return dir;
}

describe("a long record costs what its lines cost", () => {
  test(
    "an item with a long history and many runs",
    async () => {
      const rows = (lines: number): object[] => {
        const opened = { id: WI, event: "opened", state: "open", rev: 1, kind: "task", at: at(0) };
        const edits = each(lines, (i) => ({ id: WI, event: "edited", state: "open", at: at(i) }));
        // Every run twice: it is on the item once.
        const links = each(lines, (i) => ({
          id: WI,
          event: "linked",
          state: "open",
          run: id("run", Math.floor(i / 2)),
          at: at(i),
        }));
        return [opened, ...edits, ...links];
      };
      const item = foldWorkLines(rows(LINES)).items.get(WI);
      expect(item?.history.length).toBe(1 + 2 * LINES);
      expect(item?.runs).toEqual(each(LINES / 2, (i) => id("run", i)));
      const grows = await growth((size) => {
        const lines = rows(size);
        return () => foldWorkLines(lines);
      }, LINES);
      expect(grows).toBeLessThan(IN_PROPORTION);
    },
    DEADLINE_MS,
  );

  test(
    "a publish attempt whose every line has a field of its own",
    async () => {
      const of = (lines: number): string =>
        harnessWith(
          publishLedger,
          each(lines, (i) => ({
            v: 1,
            id: `${WI}:1`,
            wi: WI,
            attempt: 1,
            state: "started",
            at: at(i),
            [`f${i}`]: i,
          })),
        );
      const [attempt] = readAttempts(of(LINES)).get(WI) ?? [];
      expect(attempt).toMatchObject({ id: `${WI}:1`, f0: 0, [`f${LINES - 1}`]: LINES - 1 });
      expect(attempt?.at).toBe(at(LINES - 1));
      const grows = await growth((size) => {
        const dir = of(size);
        return () => readAttempts(dir);
      }, LINES);
      expect(grows).toBeLessThan(IN_PROPORTION);
    },
    DEADLINE_MS,
  );

  test(
    "a workspace with a result, and one held out, for every head",
    async () => {
      const line = (i: number, more: object) => ({
        v: 1,
        id: WI,
        state: "open",
        binding: "main",
        branch: "b",
        headSha: hex(i),
        at: at(i),
        results: [{ k: 0, exit: i % 2 }],
        ...more,
      });
      const of = (lines: number): string =>
        harnessWith(workspacesLedger, [
          line(0, { event: "opened" }),
          ...each(lines, (i) => line(i, { event: "checked" })),
          ...each(lines, (i) =>
            line(i, { event: "checked", baseSha: hex(1), mergeTree: hex(i), checkSet: "sha256:1" }),
          ),
        ]);
      const workspace = readWorkspaces(of(LINES)).get(WI);
      expect(workspace?.results.size).toBe(LINES);
      expect(workspace?.results.get(hex(3))).toEqual([{ k: 0, exit: 1 }]);
      expect(workspace?.heldOut.size).toBe(LINES);
      const grows = await growth((size) => {
        const dir = of(size);
        return () => readWorkspaces(dir);
      }, LINES);
      expect(grows).toBeLessThan(IN_PROPORTION);
    },
    DEADLINE_MS,
  );

  test(
    "a priority with very many items, corrected or not",
    async () => {
      const itemsOf = (n: number): RankInput[] =>
        each(n, (i) => ({
          wi: id("wi", i),
          kind: i === 0 ? "feature" : "fix",
          state: "open",
          createdAt: at(i),
          updatedAt: at(i),
        })) as unknown as RankInput[];
      const items = itemsOf(LINES);
      const ids = items.map(({ wi }) => wi);
      expect(
        rankWork(items, {})
          .items.map(({ wi }) => wi)
          .sort(),
      ).toEqual(ids);
      // Every fix above the one feature, by one example.
      const corrections = [
        { wi: ids[1], below: ids[0], scope: "similar", by: "x", at: at(0), seq: 1 },
      ] as unknown as WorkCorrection[];
      const moved = rankWork(items, { corrections }).items.map(({ wi }) => wi);
      expect(moved.at(-1)).toBe(ids[0]);
      expect([...moved].sort()).toEqual(ids);
      for (const given of [{}, { corrections }]) {
        const grows = await growth((size) => {
          const many = itemsOf(size);
          return () => rankWork(many, given);
        }, LINES);
        expect(grows).toBeLessThan(IN_PROPORTION);
      }
    },
    DEADLINE_MS,
  );

  test(
    "very many runs that work for no item",
    async () => {
      const of = (n: number): string =>
        harnessWith(
          runsLedger,
          each(n, (i) => ({
            v: 1,
            id: id("run", i),
            state: "running",
            trigger: { kind: "schedule" },
            at: at(i),
          })),
        );
      const read = (dir: string) => workFeed(dir, { now: () => 0, tools: true, content: true });
      const feed = await read(of(LINES));
      expect(feed.sections.workingNow?.items?.map(({ kind, count }) => [kind, count])).toEqual([
        ["runs", LINES],
      ]);
      const grows = await growth((size) => {
        const dir = of(size);
        return () => read(dir);
      }, LINES);
      expect(grows).toBeLessThan(IN_PROPORTION);
    },
    DEADLINE_MS,
  );

  test("no tick past the most that are shown is looked at, however many the week holds", () => {
    const week = 7 * 24 * 60 * 60 * 1000;
    /** How often the period of an interval is asked for, which each tick does. */
    const asked = (ticks: number): number => {
      let count = 0;
      const everyMs = {
        valueOf: () => {
          count += 1;
          return Math.floor(week / ticks);
        },
      };
      const { items } = foldMissedTicks({
        now: 1_780_000_000_000,
        schedules: [{ lane: "often", kind: "interval", everyMs }],
        runs: [],
        label: () => "not-running",
        paused: [],
        asleep: [],
      } as unknown as Parameters<typeof foldMissedTicks>[0]);
      expect(items.length).toBeGreaterThan(0);
      return count;
    };
    expect(asked(100_000)).toBe(asked(10_000));
  });
});
