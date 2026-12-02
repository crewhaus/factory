/**
 * Missed scheduled ticks in Home's Work feed: a tick this computer slept through reads as
 * asleep (from Home's host record), and a run ledger longer than one read judges no tick
 * older than the oldest row it read, and says the read was capped.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
