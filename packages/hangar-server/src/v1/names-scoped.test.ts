/**
 * Home names a person on a harness only when a live grant covering that harness (home, group
 * or harness scope) is theirs: a harness's owner, search's owner chip, who decided a request,
 * an inbox item's assignee and the author of a message on an item. A principal anything else
 * names, and free text, read as "a person", as no owner or with no name beside their id.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadAccessSnapshot, openAccess } from "@crewhaus/access-control";
import { THREADS_REL, appendAction } from "@crewhaus/attention/act";
import { type AttentionItem, mintId, mintRunId } from "@crewhaus/control-contract";
import { append, runsLedger } from "@crewhaus/control-records";
import { commandsLedgerOf } from "@crewhaus/control-service";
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

const AGO = (ms: number) => new Date(Date.now() - ms).toISOString();

/** One failed run, whose group is a problem item. */
function failRun(dir: string): void {
  const id = mintRunId();
  const trigger = { kind: "api" };
  append(runsLedger(dir), { id, state: "running", at: AGO(120_000), trigger });
  append(runsLedger(dir), {
    id,
    state: "failed",
    at: AGO(90_000),
    trigger,
    failureClass: "tool_error",
  });
}

/** The harness's failed-runs item, as the owner reads it. */
async function failuresOf(h: string): Promise<AttentionItem> {
  const res = await home.call("GET", `/api/v1/attention?harness=${h}&state=all`);
  expect(res.status).toBe(200);
  const found = (res.body["items"] as AttentionItem[]).find((i) => i.kind === "run-failures");
  if (found === undefined) throw new Error(`no failed-runs item on ${h}`);
  return found;
}

const SAID = "a word from rae";

/**
 * On harness `h`: Rae is assigned its failed-runs item, and a message by her is on its
 * thread, with the act and the receipt that let it be listed, as the act writes them.
 */
async function plantRaeOn(h: { id: string; dir: string }): Promise<AttentionItem> {
  failRun(h.dir);
  const item = await failuresOf(h.id);
  const assigned = await appendAction(h.dir, item, {
    state: "assigned",
    event: "assigned",
    at: AGO(30_000),
    by: home.owner,
    via: "home",
    evidenceRev: item.evidenceRev,
    to: rae.principal,
  });
  if (assigned !== undefined) throw new Error(assigned.message);
  const att = item.ref.split("/").pop() ?? "";
  const at = AGO(20_000);
  const cmd = mintId("cmd");
  mkdirSync(join(h.dir, THREADS_REL), { recursive: true });
  writeFileSync(
    join(h.dir, THREADS_REL, `${att}.jsonl`),
    `${JSON.stringify({ v: 1, at, by: rae.principal, via: "home", text: SAID })}\n`,
  );
  const said = await appendAction(h.dir, item, {
    state: "assigned",
    event: "message",
    at,
    by: rae.principal,
    via: "home",
    evidenceRev: item.evidenceRev,
    cmd,
  });
  if (said !== undefined) throw new Error(said.message);
  append(commandsLedgerOf(h.dir), {
    id: cmd,
    v: 1,
    kind: "attention.messages.add",
    state: "succeeded",
    acceptedAt: at,
    actor: rae.principal,
    target: `home/harness/${h.id}`,
  });
  return item;
}

describe("an assignee and a message's author are named only on a harness a grant of theirs covers", () => {
  test("Rae's assignment and message on A name no one; the same on B name her", async () => {
    const onA = await plantRaeOn(a);
    const onB = await plantRaeOn(b);
    const read = async (h: { id: string }, item: AttentionItem) => {
      const list = await home.call("GET", `/api/v1/attention?harness=${h.id}&state=all`);
      expect(list.status).toBe(200);
      const listed = (list.body["items"] as AttentionItem[]).find((i) => i.ref === item.ref);
      const ref = encodeURIComponent(item.ref.split("/").pop() ?? "");
      const thread = await home.call("GET", `/api/v1/harnesses/${h.id}/attention/${ref}/messages`);
      expect(thread.status).toBe(200);
      return { list: list.body, listed, thread: thread.body };
    };
    const atA = await read(a, onA);
    const atB = await read(b, onB);
    // Both reads carry Rae's id where the item and the thread name her: the fixture holds.
    for (const at of [atA, atB]) {
      expect(at.listed?.assignee).toBe(rae.principal);
      expect((at.thread["items"] as Array<{ by: string; text: string }>).map((m) => m.by)).toEqual([
        rae.principal,
      ]);
    }
    // The positive control: on B, where her grant is, both name her.
    const raeNamed = [{ id: rae.principal, name: "Rae" }];
    expect(atB.list["people"]).toEqual(raeNamed);
    expect(atB.thread["people"]).toEqual(raeNamed);
    // On A, where no grant of hers is, neither does: her id stays, and no name is beside it.
    expect(atA.list["people"]).toBeUndefined();
    expect(atA.thread["people"]).toBeUndefined();
    const scanned = JSON.stringify([atA.list, atA.thread]);
    expect(scanned.split(rae.principal).length - 1).toBeGreaterThanOrEqual(2);
    expect(scanned).not.toContain('"Rae"');
  });

  test("a list across both harnesses names her on neither, since one of them is A", async () => {
    const list = await home.call("GET", "/api/v1/attention?state=all");
    expect(list.status).toBe(200);
    const mine = (list.body["items"] as AttentionItem[]).filter(
      (i) => i.assignee === rae.principal,
    );
    expect(mine.map((i) => i.harness).sort()).toEqual([a.id, b.id].sort());
    expect(list.body["people"]).toBeUndefined();
    expect(JSON.stringify(list.body)).not.toContain('"Rae"');
  });
});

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
