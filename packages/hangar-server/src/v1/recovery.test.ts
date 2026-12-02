/**
 * Home's recovery sweeps: an interrupted run that asked for one automatic retry is retried
 * once, as the person who queued it, and only while they may still submit runs; a queued
 * run past its queue limit is cancelled. Home's tick is driven by the test, on its clock.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openAccess } from "@crewhaus/access-control";
import { mintRunId } from "@crewhaus/control-contract";
import { append, controlPaths, readClaim, readPage, runsLedger } from "@crewhaus/control-records";
import { type V1Home, v1Home } from "../__test__/v1-home";

let home: V1Home;
let clock = Date.now();

beforeAll(async () => {
  home = await v1Home({ now: () => clock });
}, 60_000);

afterAll(async () => {
  await home?.t.stop();
});

const rowsOf = (dir: string) =>
  readPage(runsLedger(dir), { limit: 1000 })
    .items.map((item) => ({ ...item.record }))
    .reverse();

async function managed(name: string) {
  const h = await home.harness(name, { target: "managed" });
  mkdirSync(join(h.dir, "dist"), { recursive: true });
  writeFileSync(join(h.dir, "dist", "daemon.ts"), "// bundle\n");
  writeFileSync(
    join(h.dir, "dist", "package.json"),
    JSON.stringify({
      name: "crewhaus-compiled-bundle",
      crewhaus: { specHash: "x", compiledWith: "0.9.0" },
    }),
  );
  return h;
}

/** A run queued by `by` that asked to be retried once, interrupted while it ran. */
function interrupted(dir: string, by: string, more: Record<string, unknown> = {}): string {
  const id = mintRunId();
  const at = new Date(clock - 120_000).toISOString();
  for (const row of [
    { state: "queued", tenant: "home", by, onInterrupt: "retry-once", ...more },
    { state: "running", tenant: "home" },
    { state: "interrupted", tenant: "home" },
  ]) {
    append(runsLedger(dir), { id, at, trigger: { kind: "api" }, ...row });
  }
  const inputs = join(dir, controlPaths(dir).inputsDir);
  mkdirSync(inputs, { recursive: true });
  writeFileSync(
    join(inputs, `${id}.json`),
    `${JSON.stringify({ v: 1, run: id, input: "Brief." })}\n`,
  );
  return id;
}

const tick = async () => {
  await home.t.server.scheduler.tick();
  await home.t.server.scheduler.idle();
};

describe("an interrupted run that asked to be retried once", () => {
  test("is retried once, as a retry, and the retry asks for nothing more", async () => {
    const h = await managed("retry-once");
    const olly = await home.member("Olly", "operator");
    const old = interrupted(h.dir, olly.principal);
    await tick();
    clock += 61_000;
    await tick();
    const attempts = rowsOf(h.dir).filter((row) => row["attemptOf"] === old);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ state: "queued", by: olly.principal });
    expect((attempts[0]?.["trigger"] as { kind: string }).kind).toBe("retry");
    expect("onInterrupt" in (attempts[0] ?? {})).toBe(false);
    const claim = readClaim(runsLedger(h.dir), `retry/${old}`);
    expect(claim.ok && claim.content.record["by"]).toBe(olly.principal);
  });

  test("starts nothing once the person who queued it may no longer submit runs", async () => {
    const h = await managed("retry-once-revoked");
    const vic = await home.member("Vic", "operator");
    const old = interrupted(h.dir, vic.principal);
    const revoked = await openAccess(home.t.hangarRoot).revoke(
      { principal: home.owner },
      vic.grant,
    );
    expect(revoked.ok).toBe(true);
    clock += 61_000;
    await tick();
    expect(rowsOf(h.dir).some((row) => row["attemptOf"] === old)).toBe(false);
    const claim = readClaim(runsLedger(h.dir), `retry/${old}`);
    expect(claim.ok && claim.content.record["skipped"]).toBe("permission");
  });
});

describe("a queued run past its queue limit", () => {
  test("is cancelled queue_expired by Home's sweep; reads leave it queued until then", async () => {
    const h = await managed("queue-expiry");
    const id = mintRunId();
    append(runsLedger(h.dir), {
      id,
      state: "queued",
      at: new Date(clock).toISOString(),
      trigger: { kind: "api" },
      tenant: "home",
      by: "sys:test",
      queuedUntil: new Date(clock + 3_600_000).toISOString(),
    });
    const before = rowsOf(h.dir).length;
    const read = await home.call("GET", `/api/v1/runs/${id}?harness=${h.id}`);
    expect(read.status).toBe(200);
    await home.call("GET", `/api/v1/harnesses/${h.id}/runs`);
    expect(rowsOf(h.dir)).toHaveLength(before);
    clock += 3_600_000 + 61_000;
    await tick();
    expect(
      rowsOf(h.dir)
        .filter((row) => row["id"] === id)
        .at(-1),
    ).toMatchObject({
      state: "cancelled",
      reason: "queue_expired",
    });
  });
});
