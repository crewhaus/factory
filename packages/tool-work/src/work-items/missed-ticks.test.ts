import { describe, expect, test } from "bun:test";
import { armSchedule } from "@crewhaus/durable-execution";
import {
  type LaneRun,
  MISSED_TICKS_MAX,
  ON_TIME_MS,
  foldMissedTicks,
  missedTickRows,
} from "./missed-ticks";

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

  test("an hourly lane whose runs last three minutes has no missed ticks, as its daemon arms them", async () => {
    const MINUTE = 60_000;
    const start = at("2026-11-18T10:00:00.000Z");
    let clock = start;
    const timers: { fn: () => void; ms: number }[] = [];
    const runs: LaneRun[] = [];
    const armed = armSchedule(
      { kind: "interval", everyMs: HOUR },
      {
        now: () => clock,
        setTimer: (fn, ms) => timers.push({ fn, ms }),
        clearTimer: () => {},
        onWake: async () => {
          const began = clock;
          clock += 3 * MINUTE;
          runs.push({ lane: "schedule:hourly", at: began, endedAt: clock });
        },
      },
    );
    while (clock < start + 8 * 24 * HOUR) {
      const timer = timers.shift();
      if (timer === undefined) throw new Error("nothing is armed");
      clock += timer.ms;
      timer.fn();
      // The wake is awaited before the next one is armed.
      await new Promise((resolve) => setImmediate(resolve));
    }
    armed.cancel();
    expect(runs.length).toBeGreaterThan(180);
    const apart = runs.slice(1).map((run, i) => run.at - (runs[i] as LaneRun).at);
    expect(new Set(apart)).toEqual(new Set([63 * MINUTE]));
    const schedule = { lane: "schedule:hourly", kind: "interval" as const, everyMs: HOUR };
    const fold = foldMissedTicks({ schedules: [schedule], runs, now: clock });
    expect(fold.items).toEqual([]);
    expect(fold.truncated).toBe(false);
  });

  test("an interval lane with no run for longer than its period after a run's end misses that tick", () => {
    const schedule = { lane: "schedule", kind: "interval" as const, everyMs: HOUR };
    const fold = foldMissedTicks({
      schedules: [schedule],
      runs: [
        {
          lane: "schedule",
          at: at("2026-11-26T09:00:00.000Z"),
          endedAt: at("2026-11-26T09:20:00.000Z"),
        },
        { lane: "schedule", at: at("2026-11-26T11:25:00.000Z") },
      ],
      now: at("2026-11-26T11:30:00.000Z"),
      since: at("2026-11-26T08:59:00.000Z"),
    });
    expect(fold.items.map((t) => [t.at, t.label])).toEqual([
      // An hour after the end, and the one the later run came late for.
      ["2026-11-26T11:20:00.000Z", "late"],
      ["2026-11-26T10:20:00.000Z", "not-running"],
    ]);
  });

  test("two runs of one wake: the period is waited out from the later end", () => {
    const schedule = { lane: "schedule", kind: "interval" as const, everyMs: HOUR };
    const run = (from: string, to?: string): LaneRun => ({
      lane: "schedule",
      at: at(`2026-11-26T${from}:00.000Z`),
      ...(to !== undefined ? { endedAt: at(`2026-11-26T${to}:00.000Z`) } : {}),
    });
    const fold = (runs: LaneRun[]) =>
      foldMissedTicks({
        schedules: [schedule],
        runs,
        now: at("2026-11-26T11:00:00.000Z"),
        since: at("2026-11-26T08:59:00.000Z"),
      }).items.map((t) => [t.at, t.label]);
    // In whichever order the runs are given.
    const wake = [run("09:00", "09:40"), run("09:01", "09:10"), run("10:40")];
    expect(fold(wake)).toEqual([]);
    expect(fold([...wake].reverse())).toEqual([]);
    expect(fold([run("09:01", "09:10"), run("10:40")])).toEqual([
      ["2026-11-26T10:10:00.000Z", "late"],
    ]);
  });

  test("a wake that caught up covers the gap it ended, and no tick of an earlier one", () => {
    const schedule = { lane: "schedule", kind: "interval" as const, everyMs: HOUR };
    const fold = foldMissedTicks({
      schedules: [schedule],
      runs: [
        { lane: "schedule", at: at("2026-11-26T04:00:00.000Z") },
        // The run before the gap took fifty minutes; the wake counted from its start.
        {
          lane: "schedule",
          at: at("2026-11-26T06:30:00.000Z"),
          endedAt: at("2026-11-26T07:20:00.000Z"),
        },
        { lane: "schedule", at: at("2026-11-26T10:40:00.000Z"), catchUp: { missed: 4 } },
      ],
      now: at("2026-11-26T10:41:00.000Z"),
      since: at("2026-11-26T03:59:00.000Z"),
    });
    expect(fold.items.map((t) => [t.at, t.label])).toEqual([
      ["2026-11-26T06:00:00.000Z", "late"],
      ["2026-11-26T05:00:00.000Z", "not-running"],
    ]);
    expect(fold.caughtUp).toHaveLength(1);
  });

  test("a cron tick inside an earlier run is busy, unless the lane was paused then", () => {
    const hourly = { lane: "schedule", kind: "cron" as const, cron: "0 * * * *" };
    const runs: LaneRun[] = [
      {
        lane: "schedule",
        at: at("2026-11-26T09:00:01.000Z"),
        endedAt: at("2026-11-26T10:15:00.000Z"),
      },
      { lane: "schedule", at: at("2026-11-26T11:00:00.000Z") },
    ];
    const input = {
      schedules: [hourly],
      runs,
      now: at("2026-11-26T11:30:00.000Z"),
      since: at("2026-11-26T08:30:00.000Z"),
    };
    const fold = foldMissedTicks(input);
    expect(fold.items).toEqual([
      { lane: "schedule", at: "2026-11-26T10:00:00.000Z", label: "busy" },
    ]);
    expect(missedTickRows(fold).map((row) => [row.label, row.text])).toEqual([
      ["busy", "Didn't run Thu 10:00 UTC: the previous run was still going."],
    ]);
    const label = (over: Partial<Parameters<typeof foldMissedTicks>[0]>) =>
      foldMissedTicks({ ...input, ...over }).items.map((t) => t.label);
    const hour = { from: at("2026-11-26T09:30:00.000Z"), to: at("2026-11-26T10:30:00.000Z") };
    expect(label({ pauses: [hour] })).toEqual(["paused"]);
    // Before asleep, and never by a run that was over, or whose end is not on record.
    const asleep = [{ at: hour.to, gapMs: HOUR }];
    expect(label({ resumes: asleep })).toEqual(["busy"]);
    const ended = (endedAt: string) => [
      { ...(runs[0] as LaneRun), endedAt: at(endedAt) },
      runs[1] as LaneRun,
    ];
    expect(label({ runs: ended("2026-11-26T09:59:59.000Z") })).toEqual(["not-running"]);
    expect(label({ runs: ended("2026-11-26T10:00:00.000Z") })).toEqual(["busy"]);
    const open = [{ lane: "schedule", at: at("2026-11-26T09:00:01.000Z") }, runs[1] as LaneRun];
    expect(label({ runs: open })).toEqual(["not-running"]);
    // A wake that caught up keeps the lane busy as any other run does.
    const caught = [
      { ...(runs[0] as LaneRun), at: at("2026-11-26T09:10:00.000Z"), catchUp: { missed: 1 } },
      runs[1] as LaneRun,
    ];
    expect(label({ runs: caught })).toEqual(["busy"]);
  });

  /** A cron lane's fold over runs on 26 November, each `[start, end?]`. */
  const cronOf = (cron: string, runs: [string, string?][], now: string, jitterMs?: number) =>
    foldMissedTicks({
      schedules: [
        { lane: "schedule", kind: "cron", cron, ...(jitterMs !== undefined ? { jitterMs } : {}) },
      ],
      runs: runs.map(([from, to]) => ({
        lane: "schedule",
        at: at(`2026-11-26T${from}Z`),
        ...(to !== undefined ? { endedAt: at(`2026-11-26T${to}Z`) } : {}),
      })),
      now: at(`2026-11-26T${now}Z`),
      since: at("2026-11-26T08:59:00Z"),
    }).items.map((t) => [t.at.slice(11, 16), t.label]);

  test("a cron tick inside a wake of several runs is busy, whichever of them started next", () => {
    // Hourly, one run per tenant: the second covers the tick, the third starts after it.
    const three: [string, string?][] = [
      ["09:00:00", "09:35:00"],
      ["09:35:00", "10:10:00"],
      ["10:10:00", "10:45:00"],
      ["11:00:00", "11:05:00"],
    ];
    expect(cronOf("0 * * * *", three, "11:30:00")).toEqual([["10:00", "busy"]]);
    // The next run of the wake starts within a minute of the tick, after it or before it.
    const quarter = "*/15 * * * *";
    for (const [first, second] of [
      ["09:15:30", "09:15:31"],
      ["09:14:30", "09:14:31"],
    ] as const) {
      const wake: [string, string?][] = [
        ["09:00:00", first],
        [second, "09:25:00"],
        ["09:30:00", "09:31:00"],
      ];
      expect([second, cronOf(quarter, wake, "09:40:00")]).toEqual([second, [["09:15", "busy"]]]);
    }
    // Every minute: the run after the busy tick stays the next tick's own.
    const minutes: [string, string?][] = [
      ["09:00:00", "09:01:30"],
      ["09:02:00", "09:02:10"],
      ["09:03:00", "09:03:10"],
    ];
    expect(cronOf("* * * * *", minutes, "09:03:30")).toEqual([["09:01", "busy"]]);
  });

  test("a wake that was over before its next tick leaves that tick to its own run", () => {
    const quarter = "*/15 * * * *";
    const over: [string, string?][] = [
      ["09:00:00", "09:14:30"],
      ["09:14:31", "09:14:50"],
    ];
    // Nothing ran at 09:15: the wake's last run is not that tick's.
    expect(cronOf(quarter, over, "09:20:00")).toEqual([["09:15", "not-running"]]);
    expect(cronOf(quarter, [...over, ["09:15:00", "09:16:00"]], "09:20:00")).toEqual([]);
    // A run that started early within the jitter is the tick's own, also right after another.
    const early: [string, string?][] = [
      ["09:00:00", "09:12:00"],
      ["09:12:00", "09:18:00"],
    ];
    expect(cronOf(quarter, early, "09:29:00", 5 * 60_000)).toEqual([]);
  });

  test("cron lanes armed as the daemon arms them: every tick left out is busy, none is late", async () => {
    const hourly = { kind: "cron" as const, cron: "0 * * * *" };
    const start = at("2026-11-25T00:00:00.000Z");
    // How many minutes each run of a wake takes, one wake after the other.
    const wakes = [[35, 35, 35], [10], [20, 41], [59, 2, 70], [61], [5, 5]];
    let clock = start - 1;
    let wake = 0;
    const timers: { fn: () => void; ms: number }[] = [];
    const runs: LaneRun[] = [];
    const ticks: number[] = [];
    const armed = armSchedule(hourly, {
      now: () => clock,
      setTimer: (fn, ms) => timers.push({ fn, ms }),
      clearTimer: () => {},
      onWake: async () => {
        ticks.push(clock);
        for (const minutes of wakes[wake++ % wakes.length] as number[]) {
          const began = clock;
          clock += minutes * 60_000;
          runs.push({ lane: "schedule", at: began, endedAt: clock });
          // The next tenant's run starts a moment later.
          clock += 40;
        }
      },
    });
    while (clock < start + 48 * HOUR) {
      const timer = timers.shift();
      if (timer === undefined) throw new Error("nothing is armed");
      clock += timer.ms;
      timer.fn();
      await new Promise((resolve) => setImmediate(resolve));
    }
    armed.cancel();
    const fold = foldMissedTicks({
      schedules: [{ lane: "schedule", ...hourly }],
      runs,
      now: clock,
      since: start,
    });
    // What the daemon skipped, by its own clock, is what is listed.
    const woke = new Set(ticks);
    const skipped: number[] = [];
    for (let tick = start + HOUR; tick <= clock - ON_TIME_MS; tick += HOUR) {
      if (!woke.has(tick)) skipped.push(tick);
    }
    expect(skipped.length).toBeGreaterThan(10);
    expect(fold.items.map((t) => at(t.at)).reverse()).toEqual(skipped);
    expect(new Set(fold.items.map((t) => t.label))).toEqual(new Set(["busy"]));
  });

  test("a cron wake of several runs that caught up covers the ticks before its first run only", () => {
    const run = (from: string, to: string): LaneRun => ({
      lane: "schedule",
      at: at(`2026-11-26T${from}:00Z`),
      endedAt: at(`2026-11-26T${to}:00Z`),
      catchUp: { missed: 2 },
    });
    const fold = foldMissedTicks({
      schedules: [{ lane: "schedule", kind: "cron", cron: "0 * * * *" }],
      runs: [run("11:20", "12:05"), run("12:05", "12:30")],
      now: at("2026-11-26T12:40:00Z"),
      since: at("2026-11-26T09:30:00Z"),
    });
    // 10:00 and 11:00 are the wake's; 12:00 came while it was going.
    expect(fold.items.map((t) => [t.at.slice(11, 16), t.label])).toEqual([["12:00", "busy"]]);
    // A daemon started again right after a long run catches up on the ticks inside it.
    const { catchUp: _none, ...long } = run("09:40", "11:20");
    const restarted = foldMissedTicks({
      schedules: [{ lane: "schedule", kind: "cron", cron: "0 * * * *" }],
      runs: [long, { ...run("11:20", "11:30"), at: at("2026-11-26T11:20:02Z") }],
      now: at("2026-11-26T11:40:00Z"),
      since: at("2026-11-26T09:30:00Z"),
    });
    expect(restarted.items).toEqual([]);
  });

  test("an end still to come is not on record: it hides no missed tick and keeps no lane busy", () => {
    const now = at("2026-11-26T09:30:00.000Z");
    const fold = (kind: "interval" | "cron", endedAt?: number) =>
      foldMissedTicks({
        schedules: [
          kind === "interval"
            ? { lane: "schedule", kind, everyMs: HOUR }
            : { lane: "schedule", kind, cron: "0 * * * *" },
        ],
        runs: [
          {
            lane: "schedule",
            at: at("2026-11-26T01:00:00.000Z"),
            ...(endedAt !== undefined ? { endedAt } : {}),
          },
        ],
        now,
        since: at("2026-11-26T00:59:00.000Z"),
      }).items;
    for (const kind of ["interval", "cron"] as const) {
      const open = fold(kind);
      expect(open).toHaveLength(8);
      expect(new Set(open.map((t) => t.label))).toEqual(new Set(["not-running"]));
      for (const ahead of [now + 1, now + HOUR, at("2030-01-01T00:00:00.000Z")]) {
        expect([kind, ahead, fold(kind, ahead)]).toEqual([kind, ahead, open]);
      }
      // An end that has come counts: the run had been going until then.
      expect(fold(kind, now)).not.toEqual(open);
    }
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
