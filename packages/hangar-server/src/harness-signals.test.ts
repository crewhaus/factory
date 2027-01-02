/**
 * What Home's notifications ask of a harness: each kind by itself, so records that are there
 * and cannot be read make their own kind unknown and no other, of this harness or of another;
 * a harness whose folder is away or shut is unknown as a whole; and what cannot be read is
 * said once for as long as it lasts.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type HarnessSignal, STATE_KEYED_KINDS } from "@crewhaus/attention/notifications";
import { controlPaths } from "@crewhaus/control-records";
import { openBudgetLedger, periodOf } from "@crewhaus/control-records/budget";
import type { HangarHarnessEntry } from "@crewhaus/harness-registry";
import { makeFixtureHarness } from "./fixture";
import { createHarnessSignals } from "./harness-signals";

const made: string[] = [];
afterEach(() => {
  while (made.length > 0) rmSync(made.pop() as string, { recursive: true, force: true });
});
/** Modes hold neither on Windows nor for root. */
const modesHold = process.platform !== "win32" && process.getuid?.() !== 0;
const NOW = Date.parse("2026-11-10T12:00:00.000Z");
const ALL = [...STATE_KEYED_KINDS].sort();

function fixture(states: Readonly<Record<string, string>> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "harness-signals-")));
  made.push(root);
  const entries = ["one", "two"].map((name, i) => {
    const dir = makeFixtureHarness(join(root, name), { specName: name });
    const incidents = join(dir, ".crewhaus", "incidents");
    mkdirSync(incidents, { recursive: true });
    writeFileSync(join(incidents, "inc_1.json"), "{}\n");
    const id = `hrn_00000000000000a${i + 1}`;
    return { id, dir, specName: name, groups: [], missingSince: null } as unknown;
  }) as readonly HangarHarnessEntry[];
  const warnings: string[] = [];
  const signals = createHarnessSignals({
    env: {},
    now: () => NOW,
    procStateOf: (dir) => states[dir.slice(root.length + 1)] ?? null,
    onWarn: (message) => warnings.push(message),
  });
  const [one] = entries as [HangarHarnessEntry];
  const read = () => signals(entries) as readonly [HarnessSignal, HarnessSignal];
  return { entries, one, warnings, signals, read };
}

describe("the signals of a harness", () => {
  test("say nothing is unknown while everything can be read, also where there are no records", () => {
    const { read, warnings } = fixture({ one: "crash-looping" });
    expect(read().map((s) => [s.openIncidents, s.procState, s.unread])).toEqual([
      [1, "crash-looping", undefined],
      [1, null, undefined],
    ]);
    expect(warnings).toEqual([]);
  });

  test("name the one kind whose records cannot be read, and warn once while that lasts", () => {
    const { one, read, warnings } = fixture({ one: "crash-looping" });
    const records = join(one.dir, ".crewhaus");
    const places: ReadonlyArray<readonly [string, string]> = [
      ["incident-opened", join(records, "incidents")],
      ["dream-overdue", join(records, "dream")],
      ["eval-gate-failed", join(records, "evals")],
      ["budget-80", join(one.dir, controlPaths(one.dir).budgetDir)],
    ];
    for (const [i, [kind, at]] of places.entries()) {
      mkdirSync(at, { recursive: true });
      renameSync(at, `${at}.kept`);
      // A link to itself: it is there, and nobody can open it.
      symlinkSync(at, at);
      for (const _tick of [1, 2]) {
        const [first, second] = read();
        expect([kind, first.unread]).toEqual([kind, [kind as never]]);
        expect(first.procState).toBe("crash-looping");
        expect([second.unread, second.openIncidents]).toEqual([undefined, 1]);
      }
      expect(warnings.filter((w) => w.includes(kind))).toHaveLength(1);
      expect(warnings).toHaveLength(i + 1);
      rmSync(at);
      renameSync(`${at}.kept`, at);
      expect(read()[0].unread).toBeUndefined();
    }
  });

  test("a dream of another spec that cannot be read is unknown too, and a stray file is none", () => {
    const { one, read } = fixture();
    const dreams = join(one.dir, ".crewhaus", "dream");
    const other = join(dreams, "other");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(dreams, "notes.txt"), "not a dream\n");
    writeFileSync(join(other, "state.json"), '{"lastRunAt":"2026-11-10","lastOutcome":"ok"}\n');
    expect(read()[0].unread).toBeUndefined();
    for (const at of [other, join(other, "state.json")]) {
      renameSync(at, join(one.dir, "kept"));
      symlinkSync(join(one.dir, "nobody"), at);
      expect([at, read()[0].unread]).toEqual([at, ["dream-overdue"]]);
      // Moved, not removed: a link to a folder cannot be removed everywhere.
      renameSync(at, join(one.dir, `put-${at.length}`));
      renameSync(join(one.dir, "kept"), at);
    }
    expect(read()[0].unread).toBeUndefined();
  });

  test("a dream known to be overdue is told of beside one that cannot be read", () => {
    const { one, read } = fixture();
    const dreams = join(one.dir, ".crewhaus", "dream");
    writeFileSync(
      join(one.dir, "crewhaus.yaml"),
      "name: one\ntarget: cli\nagent:\n  model: claude-opus-5\n  instructions: help\nmemory:\n  dream:\n    every: 1h\n",
    );
    const state = (name: string, text: string) => {
      mkdirSync(join(dreams, name), { recursive: true });
      writeFileSync(join(dreams, name, "state.json"), text);
    };
    state("one", '{"lastRunAt":"2026-11-01T12:00:00.000Z","lastOutcome":"ok"}\n');
    const now = () => [read()[0].overdueDreams, read()[0].unread];
    expect(now()).toEqual([["one"], undefined]);
    state("renamed", '{"lastRun');
    expect(now()).toEqual([["one"], ["dream-overdue"]]);
    // One that cannot even be opened, in a folder that can.
    rmSync(join(dreams, "renamed"), { recursive: true });
    symlinkSync(join(one.dir, "nobody"), join(dreams, "renamed"));
    expect(now()).toEqual([["one"], ["dream-overdue"]]);
    // Its own, cut off, says nothing; what was told of it stands.
    state("one", '{"lastRunAt"');
    expect(now()).toEqual([[], ["dream-overdue"]]);
  });

  test("spending that was read is told of when more of it cannot be", async () => {
    const { one, signals } = fixture();
    writeFileSync(
      join(one.dir, "crewhaus.yaml"),
      "name: one\ntarget: cli\nagent:\n  model: claude-opus-5\n  instructions: help\nbudget:\n  usd: 5\n  period: {every: month, usd: 10}\n",
    );
    const def = { every: "month", usdMicros: 10_000_000 } as const;
    const ledger = openBudgetLedger(one.dir, def, { now: () => NOW });
    await ledger.reserve({ id: "rsv_a", usdMicros: 9_500_000 });
    await ledger.settle({ id: "rsv_a", usdMicros: 9_500_000 });
    const { periodId } = periodOf(def, NOW);
    mkdirSync(join(one.dir, controlPaths(one.dir).budgetDir, periodId, "000002.jsonl"));
    const [signal] = signals([one]);
    expect([signal?.budgetUsedRatio, signal?.unread]).toEqual([0.95, ["budget-80"]]);
  });

  test("one read that breaks off is that kind's alone", () => {
    const { one, read, warnings } = fixture();
    const at = join(one.dir, ".crewhaus", "incidents");
    renameSync(at, `${at}.kept`);
    writeFileSync(at, "");
    const [first, second] = read();
    expect([first.unread, first.openIncidents]).toEqual([["incident-opened"], 0]);
    expect([second.unread, second.openIncidents]).toEqual([undefined, 1]);
    expect(warnings).toEqual([expect.stringContaining(one.id)]);
  });

  test("without its spec, only what the spec says is unknown", () => {
    const { one, read } = fixture({ one: "crash-looping" });
    writeFileSync(join(one.dir, "crewhaus.yaml"), "");
    const [first] = read();
    expect([...(first.unread ?? [])].sort()).toEqual([
      "budget-80",
      "credential-probe-failed",
      "dream-overdue",
      "eval-gate-failed",
    ]);
    expect([first.openIncidents, first.procState]).toEqual([1, "crash-looping"]);
  });

  test("are all unknown for a harness whose folder is away, which still has its row", () => {
    const { one, entries, signals, read } = fixture({ one: "crash-looping" });
    renameSync(one.dir, `${one.dir}.away`);
    const [first, second] = read();
    expect([...(first.unread ?? [])].sort()).toEqual(ALL);
    expect([first.harnessId, first.openIncidents, second.openIncidents]).toEqual([one.id, 0, 1]);
    // What Home's own process says of it needs no folder.
    expect(first.procState).toBe("crash-looping");
    renameSync(`${one.dir}.away`, one.dir);
    expect(read()[0].unread).toBeUndefined();
    // Marked away in the registry, it is until the registry has seen it again.
    const marked = entries.map((e, i) => (i === 0 ? { ...e, missingSince: "2026-11-10" } : e));
    expect([...(signals(marked)[0]?.unread ?? [])].sort()).toEqual(ALL);
  });

  test("are all unknown for a harness with a file in its folder's place, also one that can be run", () => {
    const { one, read } = fixture();
    for (const mode of [0o644, 0o755]) {
      renameSync(one.dir, `${one.dir}.kept`);
      writeFileSync(one.dir, "", { mode });
      expect([mode, [...(read()[0].unread ?? [])].sort()]).toEqual([mode, ALL]);
      rmSync(one.dir);
      renameSync(`${one.dir}.kept`, one.dir);
    }
    expect(read()[0].unread).toBeUndefined();
  });

  test.if(modesHold)("are all unknown for a harness whose folder cannot be opened", () => {
    const { one, read } = fixture();
    chmodSync(one.dir, 0o000);
    try {
      expect([...(read()[0].unread ?? [])].sort()).toEqual(ALL);
    } finally {
      chmodSync(one.dir, 0o700);
    }
  });
});
