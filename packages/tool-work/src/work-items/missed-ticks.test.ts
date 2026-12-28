import { describe, expect, test } from "bun:test";
import { MISSED_TICKS_MAX, ON_TIME_MS, foldMissedTicks } from "./missed-ticks";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-11-26T18:00:00.000Z");
const at = (iso: string): number => Date.parse(iso);
const DAILY = { lane: "schedule", kind: "cron" as const, cron: "0 14 * * *" };

describe("missed scheduled ticks", () => {
  test("a week of daily ticks: on time, late, paused, asleep and not running", () => {
    const fold = foldMissedTicks({
      schedules: [DAILY],
      runs: [
        { lane: "schedule", at: at("2026-11-20T14:00:05.000Z") },
        { lane: "schedule", at: at("2026-11-21T14:00:00.000Z") },
        // Ran two hours after its tick.
        { lane: "schedule", at: at("2026-11-22T16:00:00.000Z") },
        { lane: "schedule", at: at("2026-11-26T14:00:01.000Z") },
        // Another lane's run covers nothing here.
        { lane: "schedule:other", at: at("2026-11-23T14:00:00.000Z") },
      ],
      // Paused by an operator over the 23rd.
      pauses: [{ from: at("2026-11-23T00:00:00.000Z"), to: at("2026-11-23T23:00:00.000Z") }],
      // Asleep over the 24th's tick; on the 25th the harness was simply not running.
      resumes: [{ at: at("2026-11-24T20:00:00.000Z"), gapMs: 8 * HOUR }],
      now: NOW,
    });
    expect(fold.items).toEqual([
      { lane: "schedule", at: "2026-11-25T14:00:00.000Z", label: "not-running" },
      { lane: "schedule", at: "2026-11-24T14:00:00.000Z", label: "asleep" },
      { lane: "schedule", at: "2026-11-23T14:00:00.000Z", label: "paused" },
      { lane: "schedule", at: "2026-11-22T14:00:00.000Z", label: "late" },
    ]);
    expect(fold.truncated).toBe(false);
  });

  test("a run that caught up is listed apart, with how many it covered", () => {
    const fold = foldMissedTicks({
      schedules: [DAILY],
      runs: [{ lane: "schedule", at: at("2026-11-26T09:00:00.000Z"), catchUp: { missed: 2 } }],
      now: NOW,
      since: at("2026-11-24T00:00:00.000Z"),
    });
    expect(fold.caughtUp).toEqual([
      { lane: "schedule", at: "2026-11-26T09:00:00.000Z", missed: 2 },
    ]);
    // The two ticks before it are its own; the one after it did not run.
    expect(fold.items.map((t) => t.at)).toEqual(["2026-11-26T14:00:00.000Z"]);
  });

  test("ticks before the schedule existed do not count, and none in the future do", () => {
    const fold = foldMissedTicks({
      schedules: [{ lane: "schedule:hourly", kind: "interval", everyMs: HOUR }],
      runs: [],
      now: NOW,
      // The newest tick is a minute and a millisecond old: no longer starting.
      since: NOW - 3 * HOUR - ON_TIME_MS - 1,
    });
    expect(fold.items).toHaveLength(3);
    for (const tick of fold.items) expect(Date.parse(tick.at)).toBeLessThanOrEqual(NOW);
  });

  test("at most fifty rows, newest first, and the cap is reported", () => {
    const fold = foldMissedTicks({
      schedules: [{ lane: "schedule", kind: "interval", everyMs: HOUR }],
      runs: [],
      now: NOW,
    });
    expect(fold.items).toHaveLength(MISSED_TICKS_MAX);
    expect(fold.truncated).toBe(true);
    expect(Date.parse(fold.items[0]?.at ?? "")).toBeGreaterThan(
      Date.parse(fold.items[1]?.at ?? ""),
    );
  });

  test("a healthy hourly lane on its own phase has no missed ticks, whenever it is asked", () => {
    const schedule = { lane: "schedule:hourly", kind: "interval" as const, everyMs: HOUR };
    for (const offset of [0, 31 * 60_000, 59 * 60_000]) {
      // Every hour on the half hour, for longer than the window, up to now.
      const runs = [];
      for (let t = at("2026-11-18T00:30:07.000Z"); t <= NOW + offset; t += HOUR) {
        runs.push({ lane: "schedule:hourly", at: t });
      }
      const fold = foldMissedTicks({ schedules: [schedule], runs, now: NOW + offset });
      expect([offset, fold.items]).toEqual([offset, []]);
      expect(fold.truncated).toBe(false);
    }
  });

  test("an hourly lane that stopped for three hours misses the ticks in that gap", () => {
    const schedule = { lane: "schedule:hourly", kind: "interval" as const, everyMs: HOUR };
    const base = at("2026-11-26T08:30:00.000Z");
    const runs = [0, 1, 5, 6, 7, 8, 9].map((h) => ({
      lane: "schedule:hourly",
      at: base + h * HOUR,
    }));
    const fold = foldMissedTicks({
      schedules: [schedule],
      runs,
      now: base + 9 * HOUR + 1,
      since: base - 1,
    });
    expect(fold.items.map((t) => [t.at, t.label])).toEqual([
      ["2026-11-26T12:30:00.000Z", "not-running"],
      ["2026-11-26T11:30:00.000Z", "not-running"],
      ["2026-11-26T10:30:00.000Z", "not-running"],
    ]);
  });

  test("an hourly lane: a wake stands for the ticks just before it, an earlier gap stays", () => {
    const schedule = { lane: "schedule:hourly", kind: "interval" as const, everyMs: HOUR };
    const base = at("2026-11-26T04:30:00.000Z");
    const run = (h: number) => ({ lane: "schedule:hourly", at: base + h * HOUR });
    const fold = foldMissedTicks({
      schedules: [schedule],
      // Two ticks missed while nothing ran, then two more that the wake caught up on.
      runs: [run(0), run(3), { ...run(6), catchUp: { missed: 2 } }, run(7)],
      now: base + 7 * HOUR + 1,
      since: base - 1,
    });
    expect(fold.items.map((t) => [t.at, t.label])).toEqual([
      ["2026-11-26T06:30:00.000Z", "not-running"],
      ["2026-11-26T05:30:00.000Z", "not-running"],
    ]);
    expect(fold.caughtUp.map((t) => [t.at, t.missed])).toEqual([["2026-11-26T10:30:00.000Z", 2]]);
  });

  test("a daily lane that last ran before the week lists that week's ticks only", () => {
    const day = 24 * HOUR;
    const fold = foldMissedTicks({
      schedules: [{ lane: "schedule", kind: "interval" as const, everyMs: day }],
      runs: [{ lane: "schedule", at: NOW - 10 * day + HOUR }],
      now: NOW,
    });
    expect(fold.items.map((t) => at(t.at))).toEqual(
      [1, 2, 3, 4, 5, 6, 7].map((days) => NOW - days * day + HOUR),
    );
  });

  test("a jittered cron whose runs fall within the jitter has no missed ticks", () => {
    const schedule = { ...DAILY, jitterMs: 30 * 60_000 };
    // Each day's run up to 25 minutes either side of 14:00.
    const runs = [-25, 20, -10, 25, -24, 5, 0].map((m, i) => ({
      lane: "schedule",
      at: at("2026-11-20T14:00:00.000Z") + i * 24 * HOUR + m * 60_000,
    }));
    const fold = foldMissedTicks({ schedules: [schedule], runs, now: NOW });
    expect(fold.items).toEqual([]);
  });

  test("declared jitter is read from the spec", async () => {
    const { declaredSchedules } = await import("./missed-ticks");
    expect(
      declaredSchedules({ schedule: { kind: "cron", cron: "0 14 * * *", jitter: "5m" } }),
    ).toEqual([{ lane: "schedule", kind: "cron", cron: "0 14 * * *", jitterMs: 300_000 }]);
  });
});
