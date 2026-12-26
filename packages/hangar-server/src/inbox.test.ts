/**
 * The two fleet inboxes.
 *
 * The load-bearing assertions are about SIDE EFFECTS, not payload shapes:
 *
 *   - reading the approvals inbox must leave `approvals.jsonl` byte-identical
 *     (`PendingApprovalStore.list()` compacts; a polled inbox must not);
 *   - a grant written by the API must be the record the CLI's own store
 *     reads back, or the runtime would park the run forever on a decision
 *     the manager thinks it made;
 *   - a thumbs verdict on a session-turn review item must land as an
 *     ADJUDICATING FeedbackRecord on the session log, not just close the
 *     queue row — otherwise the next `crewhaus distill` re-opens it.
 */
import { describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ensureAccessSetUp, ensureToken, localActorOf } from "@crewhaus/access-control";
import { isStoredActor, mintId, mintRunId } from "@crewhaus/control-contract";
import { claimReviewEntry, extractFeedbackRecords } from "@crewhaus/feedback-distill";
import { createPendingApprovalStore, foldReadOnly } from "@crewhaus/session-store";
import { pendingApprovalCount } from "./approvals";
import { makeFixtureHarness } from "./fixture";
import { logLine } from "./fixture";
import { type TestServer, bootTestServer } from "./testkit";

const NOW = Date.parse("2026-08-03T00:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const DAY = 86_400_000;
const CLI_ACTOR = { by: `local:#${"0123456789abcdef".repeat(4)}`, via: "cli" };

async function register(t: TestServer, dir: string): Promise<string> {
  const res = await t.api("/api/harnesses", { method: "POST", body: JSON.stringify({ dir }) });
  return (res.body["entry"] as { id: string }).id;
}

function inboxHarness(t: TestServer, name: string): string {
  return makeFixtureHarness(join(t.harnessesRoot, name), {
    specName: name,
    sessions: [
      {
        id: "sess_00000000000000aa",
        updatedAt: iso(NOW - DAY),
        lastTurnIndex: 1,
        log: [
          logLine("user_message", { content: "do the thing" }, iso(NOW - DAY)),
          logLine(
            "assistant_message",
            { content: [{ type: "text", text: "done" }] },
            iso(NOW - DAY),
          ),
        ],
      },
    ],
    approvals: [
      {
        id: "appr_00000000000000b1",
        toolName: "SendMessage",
        inputHash: "hash-1",
        input: { channel: "ops", text: "ship it" },
        runId: "run_00000000000000b0",
        sessionId: "sess_00000000000000aa",
        surface: "daemon",
        createdAt: iso(NOW - DAY),
      },
    ],
    reviewQueue: [
      {
        schemaVersion: 1,
        id: "rev_rater_disagreement_sess_00000000000000aa_t1",
        kind: "rater_disagreement",
        sourceRef: { sessionId: "sess_00000000000000aa", turn: 1 },
        ts: iso(NOW - DAY),
        status: "open",
        context: "split verdict — a: up, b: down",
      },
      {
        schemaVersion: 1,
        id: "rev_quarantine_smoke_s9",
        kind: "quarantine",
        sourceRef: { dataset: "smoke", sampleId: "s9" },
        ts: iso(NOW - DAY),
        status: "open",
      },
    ],
  });
}

describe("approvals inbox", () => {
  test("reading the inbox never compacts the approvals ledger", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inboxHarness(t, "inbox-read");
      await register(t, dir);
      const path = join(dir, ".crewhaus", "sessions", "approvals.jsonl");
      const before = readFileSync(path, "utf8");

      for (let i = 0; i < 3; i += 1) {
        const res = await t.api("/api/approvals");
        expect(res.status).toBe(200);
        expect(res.body["pending"]).toBe(1);
      }

      // `PendingApprovalStore.list()` would have rewritten this file.
      expect(readFileSync(path, "utf8")).toBe(before);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("the verbatim tool input renders, masked", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inboxHarness(t, "inbox-input");
      await register(t, dir);
      const rows = (await t.api("/api/approvals")).body["approvals"] as Array<{
        input: { channel: string; text: string };
        parkedRun: { runId: string };
      }>;
      // An approver cannot judge a call they cannot see.
      expect(rows[0]?.input).toEqual({ channel: "ops", text: "ship it" });
      // …and the parked run is linked so grant-and-resume can chain.
      expect(rows[0]?.parkedRun.runId).toBe("run_00000000000000b0");
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("a grant written through the API is the record the CLI's own store reads back, naming who decided", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inboxHarness(t, "inbox-grant");
      const id = await register(t, dir);
      const granted = await t.api(`/api/h/${id}/approvals/appr_00000000000000b1/grant`, {
        method: "POST",
        body: JSON.stringify({ by: "operator@example.invalid" }),
      });
      expect(granted.status).toBe(200);

      // The CLI/runtime path: `get(toolName, inputHash)` is what re-resolves
      // a parked call. If the manager wrote a shape it does not recognize,
      // the run parks forever.
      const store = createPendingApprovalStore({
        rootDir: join(dir, ".crewhaus", "sessions"),
        now: () => new Date(NOW),
      });
      const seen = await store.get("SendMessage", "hash-1");
      expect(seen?.decision).toBe("grant");
      // The decider is who signed in (Home's own label, with no access records yet); a `by`
      // in the body is not. Home's operator label is what is shown.
      expect(seen?.decidedBy).toBe("hangar");
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("#383 — a standing (always) grant surfaces as granted-always, even once consumed", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = makeFixtureHarness(join(t.harnessesRoot, "inbox-always"), {
        specName: "inbox-always",
        sessions: [],
        approvals: [
          {
            id: "appr_00000000000000c1",
            toolName: "log_knowledge_gap",
            inputHash: "hash-2",
            input: { gap: "x" },
            runId: "run_00000000000000c0",
            sessionId: "sess_00000000000000aa",
            surface: "channel",
            createdAt: iso(NOW - DAY),
            decision: "grant",
            decidedBy: "slack:U9",
            decidedAt: iso(NOW - DAY + 1),
            always: true,
            // Consumed by the re-driven run — the standing state still wins.
            consumedAt: iso(NOW - DAY + 2),
          },
        ],
        reviewQueue: [],
      });
      await register(t, dir);
      const rows = (await t.api("/api/approvals?all=1")).body["approvals"] as Array<{
        id: string;
        status: string;
        always?: boolean;
      }>;
      const row = rows.find((r) => r.id === "appr_00000000000000c1");
      expect(row?.status).toBe("granted-always");
      expect(row?.always).toBe(true);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("a second decision is refused with 409, naming the first and not who made it", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inboxHarness(t, "inbox-twice");
      const id = await register(t, dir);
      const url = `/api/h/${id}/approvals/appr_00000000000000b1`;
      const denied = await t.api(`${url}/deny`, {
        method: "POST",
        body: JSON.stringify({ by: "first@example.invalid" }),
      });
      expect(denied.status).toBe(200);
      const granted = await t.api(`${url}/grant`, {
        method: "POST",
        body: JSON.stringify({ by: "second@example.invalid" }),
      });
      expect(granted.status).toBe(409);
      expect(String(granted.body["error"])).toBe("This request was already denied.");
      expect(JSON.stringify(granted.body)).not.toContain("first@example.invalid");
      const store = createPendingApprovalStore({
        rootDir: join(dir, ".crewhaus", "sessions"),
        now: () => new Date(NOW),
      });
      const seen = await store.get("SendMessage", "hash-1");
      expect(seen?.decision).toBe("deny");
      expect(seen?.decidedVia).toBe("home");
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("a decision on a file that can't be read is refused with 409, naming it by its place", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inboxHarness(t, "inbox-unreadable");
      const id = await register(t, dir);
      const log = join(dir, ".crewhaus", "sessions", "approvals.jsonl");
      const asked = readFileSync(log, "utf8");
      const url = `/api/h/${id}/approvals/appr_00000000000000b1`;
      for (const verb of ["grant", "deny"]) {
        rmSync(log, { recursive: true });
        // A folder at its name, then a file past the limit.
        if (verb === "grant") mkdirSync(log);
        else {
          writeFileSync(log, "");
          truncateSync(log, 2 ** 31);
        }
        const refused = await t.api(`${url}/${verb}`, { method: "POST", body: "{}" });
        expect(refused.status).toBe(409);
        const said = String(refused.body["error"]);
        expect(said).toStartWith("the approvals can't be read, so nothing was decided: ");
        expect(said).toContain("approvals.jsonl");
        expect(said).not.toContain(dir);
      }
      rmSync(log, { recursive: true });
      writeFileSync(log, asked);
      expect((await t.api(`${url}/grant`, { method: "POST", body: "{}" })).status).toBe(200);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("a request its run's cancel withdrew is refused with 409, saying it was withdrawn", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inboxHarness(t, "inbox-withdrawn");
      const id = await register(t, dir);
      const store = createPendingApprovalStore({
        rootDir: join(dir, ".crewhaus", "sessions"),
        now: () => new Date(NOW),
      });
      const cancelled = mintRunId();
      const withdrawn = await store.supersedeRun([cancelled, "run_00000000000000b0"], {
        reason: "run-cancelled",
      });
      expect(withdrawn.superseded).toEqual(["appr_00000000000000b1"]);
      const granted = await t.api(`/api/h/${id}/approvals/appr_00000000000000b1/grant`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      expect(granted.status).toBe(409);
      expect(String(granted.body["error"])).toBe(
        "This request was withdrawn: its run was cancelled.",
      );
      expect(JSON.stringify(granted.body)).not.toContain("replaced");
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("a decision is recorded as the signed-in owner, with Home's label and never the body's", async () => {
    const root = join(mkdtempSync(join(tmpdir(), "hangar-inbox-owner-")), "hangar");
    ensureToken(root);
    const setup = await ensureAccessSetUp(root, {
      localActor: localActorOf({ username: "tester", hostname: "test-host" }),
    });
    if (!setup.ok) throw new Error(setup.reason);
    const t = bootTestServer({
      now: () => NOW,
      prepare: (dirs) => cpSync(root, dirs.hangarRoot, { recursive: true }),
    });
    try {
      const dir = inboxHarness(t, "inbox-owner");
      const id = await register(t, dir);
      const res = await t.api(`/api/h/${id}/approvals/appr_00000000000000b1/grant`, {
        method: "POST",
        body: JSON.stringify({ by: "mallory" }),
      });
      expect(res.status).toBe(200);
      expect((res.body["receipt"] as { kind?: string }).kind).toBe("decisions.resolve");
      const record = foldReadOnly(join(dir, ".crewhaus", "sessions")).records[0];
      expect(record?.decidedBy).toBe("hangar");
      expect(record?.decidedByPrincipal).toBe(setup.result.owner);
      expect(JSON.stringify(record)).not.toContain("mallory");
    } finally {
      await t.stop();
      rmSync(dirname(root), { recursive: true, force: true });
    }
  }, 20_000);

  test("a governed harness refuses a decision nobody signed in for: 403, nothing claimed", async () => {
    const t = bootTestServer({ now: () => NOW, noAuth: true });
    try {
      const dir = inboxHarness(t, "inbox-anonymous");
      const control = join(dir, ".crewhaus", "run", "control");
      mkdirSync(control, { recursive: true });
      writeFileSync(
        join(control, "approvers.json"),
        `${JSON.stringify({
          v: 1,
          epoch: 1,
          generatedAt: iso(NOW - DAY),
          harness: "hrn_00000000000000c1",
          owner: mintId("prn"),
          governedSince: iso(NOW - DAY),
          members: [],
          links: [],
        })}\n`,
      );
      const id = await register(t, dir);
      const res = await t.api(`/api/h/${id}/approvals/appr_00000000000000b1/grant`, {
        method: "POST",
        body: JSON.stringify({ by: "owner" }),
      });
      expect(res.status).toBe(403);
      expect(String(res.body["error"])).toBe(
        "Decisions on this harness are made by its members. Sign in to Home, or ask its owner.",
      );
      const receipt = res.body["receipt"] as { kind?: string; state?: string };
      expect(receipt.kind).toBe("decisions.resolve");
      expect(receipt.state).toBe("rejected");
      expect(foldReadOnly(join(dir, ".crewhaus", "sessions")).records[0]?.decision).toBeUndefined();
      expect(
        existsSync(join(dir, ".crewhaus", "sessions", "approvals.d", "claims", "decision")),
      ).toBe(false);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("an approver list that cannot be read refuses the decision with 403", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inboxHarness(t, "inbox-governed");
      const control = join(dir, ".crewhaus", "run", "control");
      mkdirSync(control, { recursive: true });
      writeFileSync(join(control, "approvers.json"), "{ torn");
      const id = await register(t, dir);
      const res = await t.api(`/api/h/${id}/approvals/appr_00000000000000b1/grant`, {
        method: "POST",
        body: "{}",
      });
      expect(res.status).toBe(403);
      expect(String(res.body["error"])).toContain("crewhaus access sync");
      expect(foldReadOnly(join(dir, ".crewhaus", "sessions")).records[0]?.decision).toBeUndefined();
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("the inbox and the pending count agree with the store's fold on a flipped file", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = makeFixtureHarness(join(t.harnessesRoot, "inbox-flipped"), {
        specName: "inbox-flipped",
        sessions: [],
        approvals: [],
        reviewQueue: [],
      });
      const park = {
        id: "appr_00000000000000e1",
        toolName: "Bash",
        inputHash: "hash-e",
        input: { command: "ls" },
        runId: "run_00000000000000e0",
        sessionId: "sess_00000000000000aa",
        surface: "daemon",
        createdAt: iso(NOW - DAY),
      };
      const grant = { ...park, decision: "grant", decidedBy: "max", decidedAt: iso(NOW - DAY + 1) };
      // An 0.8.x writer flipped the grant back to waiting, last.
      writeFileSync(
        join(dir, ".crewhaus", "sessions", "approvals.jsonl"),
        `${[park, grant, park].map((l) => JSON.stringify(l)).join("\n")}\n`,
      );
      await register(t, dir);
      const folded = foldReadOnly(join(dir, ".crewhaus", "sessions")).records;
      expect(folded.map((r) => r.decision)).toEqual(["grant"]);
      const inbox = await t.api("/api/approvals?all=1");
      const rows = inbox.body["approvals"] as Array<{ id: string; status: string }>;
      expect(rows.find((r) => r.id === park.id)?.status).toBe("granted");
      expect(inbox.body["pending"]).toBe(0);
      expect(pendingApprovalCount(dir)).toBe(0);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("an unknown approval id is a 404, not a silent no-op", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inboxHarness(t, "inbox-404");
      const id = await register(t, dir);
      const res = await t.api(`/api/h/${id}/approvals/appr_0000000000000000/deny`, {
        method: "POST",
        body: "{}",
      });
      expect(res.status).toBe(404);
    } finally {
      await t.stop();
    }
  }, 20_000);
});

describe("review queue", () => {
  test("a thumbs verdict on a session turn writes an adjudicating FeedbackRecord", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inboxHarness(t, "review-adjudicate");
      const id = await register(t, dir);
      const res = await t.api(
        `/api/h/${id}/review/rev_rater_disagreement_sess_00000000000000aa_t1`,
        { method: "POST", body: JSON.stringify({ verdict: "up" }) },
      );
      expect(res.status).toBe(200);
      expect(res.body["adjudicated"]).toBe(true);

      // Settled at the SOURCE, not just in the queue: distill lets an
      // adjudication win the disagreement and stops re-opening the item.
      const log = readFileSync(
        join(dir, ".crewhaus", "sessions", "sess_00000000000000aa.jsonl"),
        "utf8",
      );
      const objects = log
        .split("\n")
        .filter((l) => l.trim() !== "")
        .map((l) => JSON.parse(l) as unknown);
      const records = extractFeedbackRecords(objects);
      expect(records.length).toBe(1);
      expect(records[0]?.adjudication).toBe(true);
      expect(records[0]?.rating.thumbs).toBe("up");
      expect(records[0]?.turnNumber).toBe(1);

      const queue = (await t.api("/api/review?all=1")).body["items"] as Array<{
        id: string;
        status: string;
      }>;
      expect(
        queue.find((i) => i.id === "rev_rater_disagreement_sess_00000000000000aa_t1")?.status,
      ).toBe("resolved");
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("a verdict on an item another surface took first writes no rating and no line", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inboxHarness(t, "review-race");
      const id = await register(t, dir);
      const item = "rev_rater_disagreement_sess_00000000000000aa_t1";
      const nowIso = new Date(NOW).toISOString();
      expect(claimReviewEntry(dir, item, { at: nowIso, actor: CLI_ACTOR }).outcome).toBe("claimed");
      const session = join(dir, ".crewhaus", "sessions", "sess_00000000000000aa.jsonl");
      const queue = join(dir, ".crewhaus", "review", "queue.jsonl");
      const before = [readFileSync(session, "utf8"), readFileSync(queue, "utf8")];
      const res = await t.api(`/api/h/${id}/review/${item}`, {
        method: "POST",
        body: JSON.stringify({ verdict: "up" }),
      });
      expect(res.status).toBe(200);
      expect(res.body["alreadyResolved"]).toBe(true);
      expect([readFileSync(session, "utf8"), readFileSync(queue, "utf8")]).toEqual(before);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("a verdict its session can't take leaves the item open, and the next one is recorded", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inboxHarness(t, "review-no-session");
      const id = await register(t, dir);
      const item = "rev_rater_disagreement_sess_00000000000000aa_t1";
      const session = join(dir, ".crewhaus", "sessions", "sess_00000000000000aa.jsonl");
      const queue = join(dir, ".crewhaus", "review", "queue.jsonl");
      const was = readFileSync(session, "utf8");
      const asked = readFileSync(queue, "utf8");
      const decide = () =>
        t.api(`/api/h/${id}/review/${item}`, {
          method: "POST",
          body: JSON.stringify({ verdict: "up" }),
        });
      rmSync(session);
      mkdirSync(session);
      for (const answer of [await decide(), await decide()]) {
        expect(answer.status).toBe(409);
        expect(String(answer.body["error"])).toContain("sess_00000000000000aa.jsonl");
        expect(JSON.stringify(answer.body)).not.toContain(dir);
      }
      expect(readFileSync(queue, "utf8")).toBe(asked);
      const items = (await t.api("/api/review?all=1")).body["items"] as Array<{
        id: string;
        status: string;
      }>;
      expect(items.find((i) => i.id === item)?.status).toBe("open");
      rmSync(session, { recursive: true });
      writeFileSync(session, was);
      const done = await decide();
      expect(done.status).toBe(200);
      expect(done.body["adjudicated"]).toBe(true);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("the resolved line records who resolved it and through which door", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inboxHarness(t, "review-actor");
      const id = await register(t, dir);
      await t.api(`/api/h/${id}/review/rev_quarantine_smoke_s9`, {
        method: "POST",
        body: JSON.stringify({ verdict: "pass" }),
      });
      const lines = readFileSync(join(dir, ".crewhaus", "review", "queue.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const last = lines.at(-1);
      expect(last?.["via"]).toBe("home");
      expect(isStoredActor(last?.["resolvedBy"])).toBe(true);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("a thumbs verdict on an item with no session turn is refused, not silently mis-recorded", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = inboxHarness(t, "review-refuse");
      const id = await register(t, dir);
      const res = await t.api(`/api/h/${id}/review/rev_quarantine_smoke_s9`, {
        method: "POST",
        body: JSON.stringify({ verdict: "down" }),
      });
      expect(res.status).toBe(409);
      expect(String(res.body["error"])).toContain("pass/fail");

      // …and pass/fail on the same item closes it.
      const ok = await t.api(`/api/h/${id}/review/rev_quarantine_smoke_s9`, {
        method: "POST",
        body: JSON.stringify({ verdict: "fail", note: "not a real case" }),
      });
      expect(ok.status).toBe(200);
      expect(ok.body["adjudicated"]).toBe(false);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("the inbox folds across every registered harness, oldest open first", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      await register(t, inboxHarness(t, "review-a"));
      await register(t, inboxHarness(t, "review-b"));
      const body = (await t.api("/api/review")).body;
      expect(body["open"]).toBe(4);
      const harnesses = new Set(
        (body["items"] as Array<{ harnessId: string }>).map((i) => i.harnessId),
      );
      expect(harnesses.size).toBe(2);
    } finally {
      await t.stop();
    }
  }, 20_000);
});

describe("a deeply nested tool input", () => {
  /** `inner`, wrapped in `levels` objects. */
  const nest = (inner: Record<string, unknown>, levels: number): Record<string, unknown> => {
    let out = inner;
    for (let i = 0; i < levels; i += 1) out = { n: out };
    return out;
  };

  test("keeps the fleet inbox answering, every harness's approval included", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      await register(t, inboxHarness(t, "deep-good"));
      const deep = makeFixtureHarness(join(t.harnessesRoot, "deep-input"), {
        specName: "deep-input",
        approvals: [
          {
            id: "appr_00000000000000d1",
            toolName: "SendMessage",
            inputHash: "hash-deep",
            input: nest({ leaf: "deep-leaf-marker" }, 20),
            runId: "run_00000000000000d0",
            sessionId: "sess_00000000000000dd",
            surface: "daemon",
            createdAt: iso(NOW - DAY),
          },
          {
            id: "appr_00000000000000d2",
            toolName: "SendMessage",
            inputHash: "hash-deep-person",
            input: nest({ items: [{ sensitivity: "people", ref: "deep-person-marker" }] }, 20),
            runId: "run_00000000000000d0",
            sessionId: "sess_00000000000000dd",
            surface: "daemon",
            createdAt: iso(NOW - DAY),
          },
        ],
      });
      await register(t, deep);
      for (const path of ["/api/approvals", "/api/approvals?all=1"]) {
        const res = await t.api(path);
        expect(`${path}: ${res.status}`).toBe(`${path}: 200`);
        const ids = (res.body["approvals"] as Array<{ id: string }>).map((a) => a.id).sort();
        expect(ids).toEqual([
          "appr_00000000000000b1",
          "appr_00000000000000d1",
          "appr_00000000000000d2",
        ]);
        const text = JSON.stringify(res.body);
        // A deep part that holds no one is shown in full; one that holds a person is not.
        expect(text).toContain("deep-leaf-marker");
        expect(text).not.toContain("deep-person-marker");
        expect(res.body["hidden"]).toEqual(["people"]);
      }
    } finally {
      await t.stop();
    }
  }, 20_000);
});
