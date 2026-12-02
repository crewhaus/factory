/**
 * `armScheduleLanes` (#514): one wake loop per named lane, each on its own
 * clock. Driven by a fake timer queue; nothing here waits on the wall clock.
 */
import { describe, expect, test } from "bun:test";
import { NoWakeError, type WakeScheduleLane, armSchedule, armScheduleLanes } from "./index";

type Pending = { readonly id: number; readonly at: number; readonly fn: () => void };

/** A fake clock and timer queue: `advanceTo` fires due timers in time order. */
function fakeTimers(start = 0) {
  let now = start;
  let nextId = 1;
  let pending: Pending[] = [];
  const counts = { set: 0, clear: 0 };
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  return {
    counts,
    now: () => now,
    pending: () => pending.length,
    /** The fire time of every pending timer, earliest first. */
    pendingAts: () => pending.map((p) => p.at).sort((a, b) => a - b),
    setTimer: (fn: () => void, ms: number): unknown => {
      counts.set += 1;
      const id = nextId++;
      pending.push({ id, at: now + ms, fn });
      return id;
    },
    clearTimer: (handle: unknown): void => {
      counts.clear += 1;
      pending = pending.filter((p) => p.id !== handle);
    },
    async advanceTo(t: number): Promise<void> {
      await flush();
      for (;;) {
        const due = pending.filter((p) => p.at <= t).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (due === undefined) break;
        pending = pending.filter((p) => p.id !== due.id);
        now = due.at;
        due.fn();
        await flush();
      }
      now = t;
    },
  };
}

const A_B: ReadonlyArray<WakeScheduleLane> = [
  { name: "a", kind: "interval", everyMs: 1000 },
  { name: "b", kind: "interval", everyMs: 3000 },
];

describe("armScheduleLanes", () => {
  test("each lane wakes on its own cadence", async () => {
    const t = fakeTimers();
    const wakes: Record<string, number> = { a: 0, b: 0 };
    armScheduleLanes(A_B, {
      onWake: (name) => {
        wakes[name] = (wakes[name] ?? 0) + 1;
      },
      now: t.now,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
    });
    await t.advanceTo(6000);
    expect(wakes).toEqual({ a: 6, b: 2 });
  });

  test("a lane held in its wake never holds up another, and re-arms only once released", async () => {
    const t = fakeTimers();
    const wakes: Record<string, number> = { a: 0, b: 0 };
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    armScheduleLanes(A_B, {
      onWake: async (name) => {
        wakes[name] = (wakes[name] ?? 0) + 1;
        if (name === "a" && wakes[name] === 1) await held;
      },
      now: t.now,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
    });
    await t.advanceTo(6000);
    expect(wakes).toEqual({ a: 1, b: 2 });
    // Only b's next timer is pending: a has not re-armed.
    expect(t.pending()).toBe(1);
    release();
    await t.advanceTo(6000);
    expect(t.pending()).toBe(2);
    await t.advanceTo(7000);
    expect(wakes).toEqual({ a: 2, b: 2 });
  });

  test("a throwing wake reaches onError with its lane's name, and the lane re-arms", async () => {
    const t = fakeTimers();
    const errors: Array<readonly [string, string]> = [];
    let aWakes = 0;
    armScheduleLanes(A_B, {
      onWake: (name) => {
        if (name === "a") {
          aWakes += 1;
          throw new Error(`boom ${aWakes}`);
        }
      },
      onError: (err, name) => errors.push([name, (err as Error).message]),
      now: t.now,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
    });
    await t.advanceTo(2000);
    expect(errors).toEqual([
      ["a", "boom 1"],
      ["a", "boom 2"],
    ]);
    expect(aWakes).toBe(2);
  });

  test("cancel() clears every pending timer, once", async () => {
    const t = fakeTimers();
    let wakes = 0;
    const armed = armScheduleLanes(A_B, {
      onWake: () => {
        wakes += 1;
      },
      now: t.now,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
    });
    expect(t.pending()).toBe(2);
    armed.cancel();
    expect(t.counts.clear).toBe(2);
    expect(t.pending()).toBe(0);
    armed.cancel();
    expect(t.counts.clear).toBe(2);
    await t.advanceTo(10_000);
    expect(wakes).toBe(0);
  });

  const refused: ReadonlyArray<readonly [string, ReadonlyArray<WakeScheduleLane>, RegExp]> = [
    ["zero lanes", [], /at least one lane/],
    [
      "nine lanes",
      Array.from({ length: 9 }, (_, i) => ({
        name: `l${i}`,
        kind: "interval" as const,
        everyMs: 1000,
      })),
      /at most 8 lanes/,
    ],
    [
      "a repeated name",
      [
        { name: "a", kind: "interval", everyMs: 1000 },
        { name: "a", kind: "interval", everyMs: 2000 },
      ],
      /"a" is used twice/,
    ],
    ["an empty name", [{ name: "", kind: "interval", everyMs: 1000 }], /non-empty name/],
  ];
  for (const [label, lanes, message] of refused) {
    test(`${label} throws a TypeError before any timer is set`, () => {
      const t = fakeTimers();
      expect(() =>
        armScheduleLanes(lanes, {
          onWake: () => {},
          now: t.now,
          setTimer: t.setTimer,
          clearTimer: t.clearTimer,
        }),
      ).toThrow(TypeError);
      expect(() => armScheduleLanes(lanes, { onWake: () => {}, setTimer: t.setTimer })).toThrow(
        message,
      );
      expect(t.counts.set).toBe(0);
    });
  }

  test("a lane that cannot be armed leaves no lane armed", async () => {
    const t = fakeTimers();
    let wakes = 0;
    const lanes: ReadonlyArray<WakeScheduleLane> = [
      { name: "a", kind: "interval", everyMs: 1000 },
      { name: "b", kind: "cron", cron: "0 17 * * 5", timezone: "Not/AZone" },
      { name: "c", kind: "interval", everyMs: 3000 },
    ];
    expect(() =>
      armScheduleLanes(lanes, {
        onWake: () => {
          wakes += 1;
        },
        now: t.now,
        setTimer: t.setTimer,
        clearTimer: t.clearTimer,
      }),
    ).toThrow(RangeError);
    expect(t.pending()).toBe(0);
    expect(t.counts.set).toBe(1);
    expect(t.counts.clear).toBe(1);
    await t.advanceTo(10_000);
    expect(wakes).toBe(0);
  });

  test("nextAt(name) is each armed lane's pending fire time, jitter included", async () => {
    const t = fakeTimers();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const armed = armScheduleLanes(A_B, {
      onWake: async (name) => {
        if (name === "a") await held;
      },
      now: t.now,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
    });
    expect(armed.nextAt("a")).toBe(1000);
    expect(armed.nextAt("b")).toBe(3000);
    expect(armed.nextAt("zzz")).toBeUndefined();
    await t.advanceTo(1000);
    // Lane a is in its wake: no timer is pending for it.
    expect(armed.nextAt("a")).toBeUndefined();
    expect(armed.nextAt("b")).toBe(3000);
    release();
    await t.advanceTo(1000);
    expect(armed.nextAt("a")).toBe(2000);
    armed.cancel();
    expect(armed.nextAt("a")).toBeUndefined();
    expect(armed.nextAt("b")).toBeUndefined();

    const j = fakeTimers();
    const jittered = armScheduleLanes(
      [{ name: "a", kind: "interval", everyMs: 1000, jitterMs: 100 }],
      {
        onWake: () => {},
        now: j.now,
        rand: () => 1,
        setTimer: j.setTimer,
        clearTimer: j.clearTimer,
      },
    );
    expect(j.pendingAts()).toEqual([1100]);
    expect(jittered.nextAt("a")).toBe(1100);
    jittered.cancel();
  });
});

describe("a cron with no wake within a year", () => {
  test("is armed with no next wake, says why once, and never throws or rejects; the other lanes arm", async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onRejection);
    try {
      // From 1 April 2029 the next 31 March is 2030's, the Sunday Berlin skips 02:00-03:00.
      const start = Date.parse("2029-04-01T00:00:00.000Z");
      const t = fakeTimers(start);
      const errors: Array<[string, unknown]> = [];
      const armed = armScheduleLanes(
        [
          { name: "hourly", kind: "interval", everyMs: 3_600_000 },
          { name: "skipped", kind: "cron", cron: "30 2 31 3 *", timezone: "Europe/Berlin" },
        ],
        {
          onWake: () => {},
          onError: (err, name) => errors.push([name, err]),
          now: t.now,
          setTimer: t.setTimer,
          clearTimer: t.clearTimer,
        },
      );
      expect(armed.nextAt("hourly")).toBe(start + 3_600_000);
      expect(armed.nextAt("skipped")).toBeUndefined();
      expect(errors.map(([name]) => name)).toEqual(["skipped"]);
      expect(errors[0]?.[1]).toBeInstanceOf(NoWakeError);
      expect(String((errors[0]?.[1] as Error).message)).toStartWith("no next wake:");
      // The hourly lane keeps waking; the other lane says nothing more.
      await t.advanceTo(start + 3 * 3_600_000);
      expect(armed.nextAt("hourly")).toBe(start + 4 * 3_600_000);
      expect(armed.nextAt("skipped")).toBeUndefined();
      expect(errors).toHaveLength(1);
      armed.cancel();
      await new Promise((r) => setTimeout(r, 0));
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
    // One year-long minute search per arm: about a second here, more on a slow runner.
  }, 60_000);

  test("a re-arm after a wake that finds no next one leaves the loop waiting, with no rejection", async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onRejection);
    try {
      // 29 February 2028 matches; the next one, in 2032, is past a year.
      const start = Date.parse("2028-02-28T00:00:00.000Z");
      const t = fakeTimers(start);
      const errors: unknown[] = [];
      let wakes = 0;
      const armed = armSchedule(
        { kind: "cron", cron: "0 0 29 2 *" },
        {
          onWake: () => {
            wakes += 1;
          },
          onError: (err) => errors.push(err),
          now: t.now,
          setTimer: t.setTimer,
          clearTimer: t.clearTimer,
        },
      );
      const leap = Date.parse("2028-02-29T00:00:00.000Z");
      expect(armed.nextAt()).toBe(leap);
      await t.advanceTo(leap);
      expect(wakes).toBe(1);
      expect(armed.nextAt()).toBeUndefined();
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(NoWakeError);
      // Still waiting to search again: one timer is pending.
      expect(t.pending()).toBe(1);
      armed.cancel();
      await new Promise((r) => setTimeout(r, 0));
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
    // Two year-long minute searches: a few seconds on a slow runner.
  }, 60_000);
});

describe("a lane that catches up", () => {
  test("reads its own last wake by name and tells its wake how many ticks it missed", async () => {
    const start = 10 * 3_600_000;
    const t = fakeTimers(start);
    const asked: string[] = [];
    const wakes: Array<[string, unknown]> = [];
    const armed = armScheduleLanes(
      [
        { name: "hourly", kind: "interval", everyMs: 3_600_000, catchUp: "once" },
        { name: "plain", kind: "interval", everyMs: 3_600_000 },
      ],
      {
        onWake: (name, tick) => {
          wakes.push([name, tick ?? null]);
        },
        lastWakeAt: (name) => {
          asked.push(name);
          return start - 3 * 3_600_000;
        },
        now: t.now,
        setTimer: t.setTimer,
        clearTimer: t.clearTimer,
      },
    );
    await t.advanceTo(start);
    expect(asked).toEqual(["hourly"]);
    expect(wakes).toEqual([["hourly", { catchUp: { missed: 3 } }]]);
    armed.cancel();
  });
});
