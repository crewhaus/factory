/**
 * Where harnesses run: Home probes this computer only from its tick, caches what it
 * learned owner-only, notices a tick late enough to mean the computer slept, and answers
 * `host.get` and `harnesses.availability` from the cache without probing or spawning. The
 * recovery capability keys answer from the shape's table and the harness itself.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { HOST_FILE, HOST_HOME } from "./host";

type Schema = { safeParse(value: unknown): { success: boolean } };
const schemaOf = (id: string) => (SCHEMAS as unknown as Readonly<Record<string, Schema>>)[id];

let home: V1Home;
let clock = Date.now();
let probes = 0;
let spawned = 0;
const elsewhere = mkdtempSync(join(tmpdir(), "hangar-host-elsewhere-"));

beforeAll(async () => {
  // The sweep that notices a sleep keeps its last tick once for the process, as a Home has
  // a process to itself. Here another file's Home may have ticked before: such a tick, ten
  // minutes ago, and then one now, so that the first tick below is late for nobody. Both
  // are of a Home with no record, so they write nothing.
  const sweep = HOST_HOME.sweeps.find((s) => s.name === "host-resume");
  if (sweep === undefined) throw new Error("no host-resume sweep");
  for (const now of [clock - 10 * 60_000, clock]) {
    await sweep.run({ home: { hangarRoot: elsewhere }, now } as Parameters<typeof sweep.run>[0]);
  }
  home = await v1Home({
    now: () => clock,
    hostFacts: () => {
      probes += 1;
      return { platform: "linux", sleeps: false, suspendEnabled: false, lingering: false };
    },
  });
  spawned = home.t.ops?.children.length ?? 0;
}, 60_000);

afterAll(async () => {
  await home?.t.stop();
  rmSync(elsewhere, { recursive: true, force: true });
});

const tick = async () => {
  await home.t.server.scheduler.tick();
  await home.t.server.scheduler.idle();
};

describe("this computer, as Home knows it", () => {
  test("before Home has looked it says so; after its tick it answers from the cache, owner-only, with no host name", async () => {
    const before = await home.call("GET", "/api/v1/host");
    expect(before.status).toBe(200);
    expect(before.body["present"]).toBe(false);
    await tick();
    expect(probes).toBe(1);
    if (process.platform !== "win32") {
      expect(statSync(join(home.t.hangarRoot, HOST_FILE)).mode & 0o777).toBe(0o600);
    }
    const after = await home.call("GET", "/api/v1/host");
    expect(schemaOf("hostRead")?.safeParse(after.body).success).toBe(true);
    expect(after.body["host"]).toMatchObject({
      platform: "linux",
      lingering: false,
      resumeGaps: 0,
    });
    expect(JSON.stringify(after.body)).not.toContain(hostname());
    // Reads probe nothing and spawn nothing.
    await home.call("GET", "/api/v1/host");
    expect(probes).toBe(1);
    expect(home.t.ops?.children.length ?? 0).toBe(spawned);
  });

  test("a tick late enough to mean the computer slept is counted this week", async () => {
    clock += 60_000;
    await tick();
    clock += 15 * 60_000;
    await tick();
    const read = await home.call("GET", "/api/v1/host");
    expect((read.body["host"] as Record<string, unknown>)["resumeGaps"]).toBe(1);
  });

  test("a harness's availability is sentences with the command that changes each, from the cache", async () => {
    const h = await home.harness("availability-channel", { target: "channel" });
    const before = probes;
    const res = await home.call("GET", `/api/v1/harnesses/${h.id}/availability`);
    expect(res.status).toBe(200);
    expect(schemaOf("harnessAvailability")?.safeParse(res.body).success).toBe(true);
    const statements = res.body["statements"] as Array<Record<string, unknown>>;
    expect(statements.map((s) => s["id"])).toEqual([
      "keeps-running",
      "no-restart-after-reboot",
      "slept-this-week",
    ]);
    expect(statements[1]).toMatchObject({
      text: "Won't restart after a reboot.",
      verb: "crewhaus hangar install",
    });
    expect(res.body["verb"]).toBe(`crewhaus daemon status ${h.id}`);
    expect(probes).toBe(before);
    expect(home.t.ops?.children.length ?? 0).toBe(spawned);
  });
});

describe("what a harness's shape supports for recovery", () => {
  test("catch-up needs a declared schedule; dedupe and retry follow the shape", async () => {
    const plain = await home.harness("caps-channel", { target: "channel" });
    const caps = async (id: string) =>
      (await home.call("GET", `/api/v1/harnesses/${id}/capabilities`)).body as Record<
        string,
        Record<string, unknown>
      >;
    const unscheduled = await caps(plain.id);
    const cell = (body: Record<string, unknown>, key: string) =>
      ((body["capabilities"] ?? body) as Record<string, Record<string, unknown>>)[key];
    expect(cell(unscheduled, "schedule.catchUp")?.["supported"]).toBe(false);
    expect(cell(unscheduled, "runs.dedupeAcrossRestart")?.["supported"]).toBe(true);
    expect(cell(unscheduled, "runs.retry")?.["supported"]).toBe(false);
    const scheduled = await home.harness("caps-scheduled", { target: "channel" });
    writeFileSync(
      join(scheduled.dir, "crewhaus.yaml"),
      "name: caps-scheduled\ntarget: channel\nschedule:\n  kind: interval\n  every: 6h\n  catch_up: once\n",
    );
    expect(cell(await caps(scheduled.id), "schedule.catchUp")?.["supported"]).toBe(true);
  });
});
