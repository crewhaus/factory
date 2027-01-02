/**
 * Missed scheduled ticks in Home's Work feed: a tick this computer slept through reads as
 * asleep (from Home's host record), a run ledger longer than one read judges no tick
 * older than the oldest row it read and says the read was capped, and the period of an
 * interval lane is waited out from when each run's wake was done with it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mintRunId } from "@crewhaus/control-contract";
import { append, runsLedger } from "@crewhaus/control-records";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { writeHostRecord } from "./host";

const HOUR = 3_600_000;
const MINUTE = 60_000;

let home: V1Home;

beforeAll(async () => {
  home = await v1Home();
}, 60_000);

beforeEach(() => {
  // Until a test says otherwise, this computer never slept.
  writeHostRecord(home.t.hangarRoot, {
    v: 1,
    facts: { platform: "darwin" },
    checkedAt: new Date().toISOString(),
    resumes: [],
  });
});

/** Record the harness as registered `ago` ms before now, so its ticks are due. */
function backdate(id: string, ago: number): number {
  const path = join(home.t.registryRoot, "harnesses.json");
  const doc = JSON.parse(readFileSync(path, "utf8")) as {
    harnesses: Array<Record<string, unknown>>;
  };
  const at = Date.now() - ago;
  for (const entry of doc.harnesses) {
    if (entry["id"] === id) entry["registeredAt"] = new Date(at).toISOString();
  }
  writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`);
  return at;
}

afterAll(async () => {
  await home?.t.stop();
});

type Row = Record<string, unknown>;

async function scheduledOf(id: string): Promise<Record<string, unknown>> {
  const res = await home.call("GET", `/api/v1/harnesses/${id}/work/feed`);
  expect(res.status).toBe(200);
  const sections = res.body["sections"] as Record<string, Record<string, unknown>>;
  return sections["scheduled"] ?? {};
}

const scheduled = (name: string, every: string) =>
  home.harness(name, { specExtra: `schedule:\n  kind: interval\n  every: ${every}` });

describe("missed ticks in the Work feed", () => {
  test("a tick this computer slept through reads as asleep", async () => {
    const h = await scheduled("missed-asleep", "1h");
    const registered = backdate(h.id, 1.5 * HOUR + 2 * MINUTE);
    const clock = Date.now();
    // Asleep from half an hour to an hour and a half in: the first tick fell in it.
    writeHostRecord(home.t.hangarRoot, {
      v: 1,
      facts: { platform: "darwin" },
      checkedAt: new Date(clock).toISOString(),
      resumes: [{ at: new Date(registered + 1.5 * HOUR).toISOString(), gapMs: HOUR }],
    });
    const section = await scheduledOf(h.id);
    const rows = (section["items"] as Row[]).filter((r) => r["id"] !== "schedule");
    expect(rows).toHaveLength(1);
    expect(String(rows[0]?.["label"])).toEndWith(": this computer was asleep.");
    expect(rows[0]?.["verb"]).toBe(`crewhaus daemon wake ${h.id} --lane schedule`);
  });

  /** One run's ledger rows: `[state, minutes ago]`, oldest first; a row with no state is a mark. */
  function record(dir: string, clock: number, rows: [string | null, number][]): void {
    const id = mintRunId();
    for (const [state, minutes] of rows) {
      const written = append(runsLedger(dir), {
        id,
        at: new Date(clock - minutes * MINUTE).toISOString(),
        ...(state !== null
          ? { state, trigger: { kind: "schedule", lane: "schedule" } }
          : { mark: "sensitivity", restrictedEvidence: ["ev_1"] }),
      });
      if (!written.ok) throw new Error(written.reason);
    }
  }
  /** The Work feed's missed-tick rows: the minutes ago of each tick, and its words. */
  async function missedOf(id: string, clock: number): Promise<[number, string][]> {
    const section = await scheduledOf(id);
    return (section["items"] as Row[])
      .filter((r) => r["id"] !== "schedule")
      .flatMap((r) =>
        (r["ticks"] as string[]).map((tick): [number, string] => [
          Math.round((clock - Date.parse(tick)) / MINUTE),
          String(r["label"]).split(" UTC: ")[1] ?? String(r["label"]),
        ]),
      );
  }
  const NOT_RUNNING = "the harness wasn't running.";

  test("the period is waited out from a run's last row, whatever mark is added to it later", async () => {
    const h = await scheduled("missed-ends", "1h");
    backdate(h.id, 200 * MINUTE);
    const clock = Date.now();
    // 65 minutes long, and the next start is 60.5 minutes after its end.
    record(h.dir, clock, [
      ["queued", 155.6],
      ["running", 155.5],
      ["succeeded", 90.5],
      [null, 2],
    ]);
    record(h.dir, clock, [
      ["running", 30],
      ["succeeded", 29],
    ]);
    expect(await missedOf(h.id, clock)).toEqual([]);
  });

  test("a wake is over when its run parks: the decision and the run's end come later", async () => {
    const h = await scheduled("missed-parked", "1h");
    backdate(h.id, 115 * MINUTE);
    const clock = Date.now();
    record(h.dir, clock, [
      ["running", 111],
      ["waiting-for-approval", 110],
      ["running", 2],
      ["succeeded", 1],
    ]);
    expect(await missedOf(h.id, clock)).toEqual([[50, NOT_RUNNING]]);
  });

  test("an interrupted run's end is not on record: the period is counted from its start", async () => {
    const h = await scheduled("missed-interrupted", "1h");
    backdate(h.id, 115 * MINUTE);
    const clock = Date.now();
    // The row says when somebody looked, which is long after the run stopped.
    record(h.dir, clock, [
      ["running", 110],
      ["interrupted", 1],
    ]);
    expect(await missedOf(h.id, clock)).toEqual([[50, NOT_RUNNING]]);
  });

  test("an end that is still to come is not on record: the ticks after it are listed", async () => {
    const h = await scheduled("missed-ahead", "1h");
    backdate(h.id, 395 * MINUTE);
    const clock = Date.now();
    record(h.dir, clock, [
      ["running", 390],
      // The clock was ahead when the run ended, and was set back since.
      ["succeeded", -24 * 60],
    ]);
    expect(await missedOf(h.id, clock)).toEqual(
      [30, 90, 150, 210, 270, 330].map((ago): [number, string] => [ago, NOT_RUNNING]),
    );
  });

  test("a cron tick inside a wake of two runs is busy, though the second starts just after it", async () => {
    const h = await home.harness("missed-two-runs", {
      specExtra: 'schedule:\n  kind: cron\n  cron: "*/15 * * * *"',
    });
    const clock = Date.now();
    const quarter = 15 * MINUTE;
    // The newest quarter of an hour that is at least twenty minutes old.
    const tick = Math.floor((clock - 20 * MINUTE) / quarter) * quarter;
    const ago = (at: number) => (clock - at) / MINUTE;
    backdate(h.id, clock - (tick - quarter) + MINUTE);
    for (const [from, to] of [
      [tick - quarter, tick + MINUTE / 2],
      [tick + MINUTE / 2 + 1_000, tick + 10 * MINUTE],
    ] as const) {
      record(h.dir, clock, [
        ["running", ago(from)],
        ["succeeded", ago(to)],
      ]);
    }
    // Every later tick ran on time.
    for (let next = tick + quarter; next <= clock; next += quarter) {
      record(h.dir, clock, [["running", ago(next)]]);
    }
    expect(await missedOf(h.id, clock)).toEqual([
      [Math.round(ago(tick)), "the previous run was still going."],
    ]);
  });

  test("a ledger longer than one read judges no tick before the oldest row read, and says so", async () => {
    const h = await scheduled("missed-capped", "1m");
    backdate(h.id, 4 * 86_400_000);
    const clock = Date.now();
    // A run every minute for the last 4200 minutes, all after the harness was registered:
    // the newest 4096 rows are one read, and the older runs are not in it.
    for (let i = 4200; i >= 0; i--) {
      const written = append(runsLedger(h.dir), {
        id: mintRunId(),
        state: "running",
        at: new Date(clock - i * MINUTE).toISOString(),
        trigger: { kind: "schedule", lane: "schedule" },
      });
      if (!written.ok) throw new Error(written.reason);
    }
    const section = await scheduledOf(h.id);
    const rows = (section["items"] as Row[]).filter((r) => r["id"] !== "schedule");
    expect(rows).toEqual([]);
    expect(section["truncated"]).toBe(true);
    expect(section["note"]).toMatchObject({ verb: null });
    expect(String((section["note"] as Row)["reason"])).toContain("were read");
  }, 60_000); // 4200 appends, each one write: slow by construction on a busy runner.
});
