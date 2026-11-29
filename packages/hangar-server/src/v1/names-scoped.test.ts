/**
 * Home names a person on a harness only when a live grant covering that harness (home, group
 * or harness scope) is theirs: a harness's owner, search's owner chip and who decided a
 * request. A principal anything else names, and free text, read as "a person" or as no owner.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadAccessSnapshot, openAccess } from "@crewhaus/access-control";
import { type V1Home, v1Home } from "../__test__/v1-home";

const STAMP = new Date(Date.now() - 60_000).toISOString();
const NAMED = "appr_00000000000000c7";
const FREE = "appr_00000000000000c8";

let home: V1Home;
let a: { id: string; dir: string };
let b: { id: string; dir: string };
let rae: { principal: string; secret: string };
let ownerName: string;

const decided = (id: string, extra: Record<string, unknown>) => ({
  id,
  toolName: "SendMessage",
  inputHash: `hash-${id}`,
  input: { channel: "ops", text: "hello" },
  runId: "run_00000000000000c0",
  sessionId: "sess_00000000000000cc",
  surface: "daemon",
  createdAt: STAMP,
  decision: "grant",
  decidedAt: STAMP,
  decidedVia: "home",
  ...extra,
});

beforeAll(async () => {
  home = await v1Home();
  a = await home.harness("named-alpha", { approvals: [] });
  b = await home.harness("named-beta", { approvals: [] });
  rae = await home.member("Rae", "operator", { scope: `harness:${b.id}` });
  await home.sync();
  const read = loadAccessSnapshot(home.t.hangarRoot);
  if (read.state !== "present") throw new Error(read.state);
  ownerName = String(read.snapshot.subjects.principals[home.owner]?.displayName);
  // Harness A, which no grant but the owner's covers, carries a list naming Rae as its owner,
  // and requests whose records name her.
  const control = join(a.dir, ".crewhaus", "run", "control");
  mkdirSync(control, { recursive: true });
  writeFileSync(
    join(control, "approvers.json"),
    `${JSON.stringify({
      v: 1,
      epoch: 1,
      generatedAt: STAMP,
      harness: a.id,
      owner: rae.principal,
      governedSince: STAMP,
      members: [],
      links: [],
      accessRoot: realpathSync(home.t.hangarRoot),
    })}\n`,
  );
  const sessions = join(a.dir, ".crewhaus", "sessions");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(
    join(sessions, "approvals.jsonl"),
    [
      decided(NAMED, { decidedByPrincipal: rae.principal, decidedBy: "Rae" }),
      decided(FREE, { decidedBy: "alice" }),
    ]
      .map((row) => JSON.stringify(row))
      .join("\n")
      .concat("\n"),
  );
}, 60_000); // a booted Home and a member's sign-in

afterAll(async () => {
  await home?.t.stop();
});

const rowOf = async (id: string) => {
  const res = await home.call("GET", "/api/v1/harnesses");
  expect(res.status).toBe(200);
  return {
    body: res.body,
    row: (res.body["items"] as Record<string, unknown>[]).find((r) => r["id"] === id),
  };
};

const chipOf = async (id: string) => {
  const res = await home.call("GET", "/api/search?q=named");
  expect(res.status).toBe(200);
  const entries = res.body["entries"] as Array<Record<string, unknown>>;
  const row = entries.find((e) => e["kind"] === "harness" && e["harnessId"] === id);
  expect(row).toBeDefined();
  return { body: res.body, owner: row?.["owner"] };
};

const decisionOf = (id: string) => home.call("GET", `/api/v1/decisions/${a.id}/decision/${id}`);

describe("a name is shown only for a person a grant on this harness covers", () => {
  test("a list naming a member of another harness gives this one no owner, in the list and in search", async () => {
    const { body, row } = await rowOf(a.id);
    expect(row).toBeDefined();
    expect(row?.["owner"]).toBeUndefined();
    expect(row?.["ownerLabel"]).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("Rae");
    expect(JSON.stringify(body)).not.toContain(rae.principal);
    const chip = await chipOf(a.id);
    expect(chip.owner).toBeUndefined();
    expect(JSON.stringify(chip.body)).not.toContain("Rae");
  });

  test("a decider a grant here does not cover, and free text, read as a person", async () => {
    const named = await decisionOf(NAMED);
    expect(named.status).toBe(200);
    expect(named.body["decidedByText"]).toBe("Decided by a person");
    expect(JSON.stringify(named.body)).not.toContain("Rae");
    const free = await decisionOf(FREE);
    expect(free.status).toBe(200);
    expect(free.body["decidedByText"]).toBe("Decided by a person");
    expect(JSON.stringify(free.body)).not.toContain("alice");
  });

  test("once a grant here covers her, she is named as who decided, and the owner is Home's", async () => {
    const granted = await openAccess(home.t.hangarRoot).grant(
      { principal: home.owner },
      { member: rae.principal, role: "operator", scope: `harness:${a.id}` },
    );
    if (!granted.ok) throw new Error(granted.reason);
    const named = await decisionOf(NAMED);
    expect(named.body["decidedByText"]).toBe("Decided by Rae");
    // Free text never names anyone.
    expect((await decisionOf(FREE)).body["decidedByText"]).toBe("Decided by a person");
    // The grant makes Home govern the harness: its owner is the one Home's records give.
    const { row } = await rowOf(a.id);
    expect(row?.["owner"]).toBe(home.owner);
    expect(row?.["ownerLabel"]).toBe(ownerName);
    expect((await chipOf(a.id)).owner).toBe(ownerName);
    expect(ownerName).not.toBe("Rae");
  });
});
