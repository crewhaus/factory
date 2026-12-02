/**
 * Revoking access through Home settles what it left. A member's job queued from a browser
 * session ends with the device that session was issued to, and a sign-out of their own does
 * not end it. Removing a member ends every way they are signed in, a tab-only LAN session
 * among them, and the answer counts only what its one receipt shows. The preview writes
 * nothing.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { openAccess } from "@crewhaus/access-control";
import type { Ledger } from "@crewhaus/control-records";
import { commandsLedgerOf } from "@crewhaus/control-service";
import type { JobRecord, JobRunner } from "@crewhaus/harness-supervisor";
import { acceptInvite, acceptInviteTabOnly, bearer } from "../__test__/browser";
import { type V1Home, v1Home } from "../__test__/v1-home";

const homes: V1Home[] = [];
afterEach(async () => {
  while (homes.length > 0) await (homes.pop() as V1Home).t.stop();
});

function rowsOf(ledger: Ledger): Record<string, unknown>[] {
  if (!("dir" in ledger.records)) throw new Error("segmented ledgers only");
  const dir = join(ledger.root, ledger.records.dir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /^\d{6}\.jsonl$/.test(name))
    .sort()
    .flatMap((name) =>
      readFileSync(join(dir, name), "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    );
}

/** A runner that counts its calls and holds each job until the test releases it. */
function heldRunner() {
  const started: string[] = [];
  const releases = new Map<string, () => void>();
  const run: JobRunner = (job) => {
    started.push(job.jobId);
    return new Promise((resolve) => releases.set(job.jobId, () => resolve({ exitCode: 0 })));
  };
  return { run, started, release: (jobId: string) => releases.get(jobId)?.() };
}

function jobRows(hangarRoot: string, jobId: string): Record<string, unknown>[] {
  const path = join(hangarRoot, "jobs.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((row) => row["jobId"] === jobId);
}

async function until(done: () => boolean, turns = 200): Promise<boolean> {
  for (let i = 0; i < turns; i += 1) {
    if (done()) return true;
    await Bun.sleep(25);
  }
  return done();
}

async function invite(h: V1Home, role: string): Promise<string> {
  const done = await openAccess(h.t.hangarRoot).createInvite(
    { principal: h.owner },
    { role, scope: "home" },
  );
  if (!done.ok) throw new Error(done.reason);
  return done.result.code;
}

describe("a job a member queued from a browser session", () => {
  /** A member's compile from their browser, waiting behind the owner's. */
  async function queuedFromSession() {
    const runner = heldRunner();
    const h = await v1Home({ runJob: runner.run });
    homes.push(h);
    const { id, dir } = await h.harness("revoked-device");
    const member = await acceptInvite(h.t.fetchRaw, await invite(h, "maintainer"), "Ana");
    const owners = await h.call("POST", `/api/h/${id}/jobs`, { body: { kind: "compile" } });
    expect(owners.status).toBe(202);
    const ownerJob = (owners.body["job"] as JobRecord).jobId;
    const theirs = await h.call("POST", `/api/h/${id}/jobs`, {
      body: { kind: "compile" },
      secret: member.session,
    });
    expect(theirs.status).toBe(202);
    const memberJob = (theirs.body["job"] as JobRecord).jobId;
    expect(runner.started).toEqual([ownerJob]);
    const receipt = rowsOf(commandsLedgerOf(dir)).find(
      (row) => row["kind"] === "legacy.submitJob" && row["actor"] === member.answer["principal"],
    );
    expect(receipt?.["sessionRef"]).toMatch(/^crd_/);
    return { h, dir, runner, member, ownerJob, memberJob, receiptId: receipt?.["id"] };
  }

  test("ends with its device: no runner call, and its receipt reads rejected, forbidden", async () => {
    const q = await queuedFromSession();
    const revoked = await q.h.call("POST", `/api/v1/access/devices/${q.member.device}/revoke`, {
      body: {},
    });
    expect(revoked.status).toBe(200);
    q.runner.release(q.ownerJob);
    const last = () => jobRows(q.h.t.hangarRoot, q.memberJob).at(-1)?.["state"];
    expect(await until(() => last() === "cancelled")).toBe(true);
    await q.h.t.server.controlService.jobs.idle();
    expect(q.runner.started.filter((job) => job === q.memberJob)).toEqual([]);
    const rows = rowsOf(commandsLedgerOf(q.dir)).filter((row) => row["id"] === q.receiptId);
    expect(rows.at(-1)?.["state"]).toBe("rejected");
    expect((rows.at(-1)?.["outcome"] as { code?: string })?.code).toBe("forbidden");
  }, 20_000);

  test("signing out of it themselves does not end what they queued", async () => {
    const q = await queuedFromSession();
    const out = await q.h.call("POST", "/api/v1/auth/sign-out", {
      body: {},
      secret: q.member.session,
    });
    expect(out.status).toBe(200);
    q.runner.release(q.ownerJob);
    expect(await until(() => q.runner.started.includes(q.memberJob))).toBe(true);
    expect(q.runner.started.filter((job) => job === q.memberJob)).toHaveLength(1);
    q.runner.release(q.memberJob);
  }, 20_000);
});

describe("removing a member through Home", () => {
  test("ends a tab-only LAN session, and answers only what its receipt shows", async () => {
    const h = await v1Home({ lanHost: "127.0.0.1" });
    homes.push(h);
    const tab = await acceptInviteTabOnly(h.t.fetchRaw, await invite(h, "viewer"), "Ana");
    expect(tab.status).toBe(200);
    const principal = String(tab.body["principal"]);
    const before = await h.t.fetchRaw("/api/harnesses", { headers: bearer(tab.session) });
    expect(before.status).toBe(200);

    const removed = await h.call("POST", `/api/v1/access/members/${principal}/remove`, {
      body: {},
    });
    expect(removed.status).toBe(200);
    const after = await h.t.fetchRaw("/api/harnesses", { headers: bearer(tab.session) });
    expect(after.status).toBe(401);

    const receipt = removed.body["receipt"] as {
      state: string;
      effects: { kind: string; status: string; observed?: string }[];
    };
    expect(receipt.state).toBe("succeeded");
    const shown = (observed: string) =>
      receipt.effects.filter((e) => e.kind === "access" && e.observed === observed).length;
    expect(removed.body["revoked"]).toEqual({
      grants: shown("grant.revoked"),
      tokens: shown("credential.revoked"),
      links: shown("link.revoked"),
      invites: shown("invite.withdrawn"),
      devices: shown("device.revoked"),
      sessions: shown("session.ended"),
    });
    expect((removed.body["revoked"] as { sessions: number }).sessions).toBe(1);
  }, 20_000);

  test("the preview answers what would change and writes nothing", async () => {
    const h = await v1Home();
    homes.push(h);
    const member = await acceptInvite(h.t.fetchRaw, await invite(h, "viewer"), "Ana");
    const principal = String(member.answer["principal"]);
    const accessDir = join(h.t.hangarRoot, "access");
    // The access records only: usage.json records last use, flushed on its own after a
    // sign-in, and is not access state.
    const snapshot = () =>
      Object.fromEntries(
        readdirSync(accessDir)
          .filter((name) => name.endsWith(".jsonl") || name.endsWith(".json"))
          .filter((name) => name !== "usage.json")
          .map((name) => [name, readFileSync(join(accessDir, name), "utf8")]),
      );
    const before = snapshot();
    const preview = await h.call("POST", "/api/v1/access/revocations/preview", {
      body: { target: principal },
    });
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      queuedRuns: 0,
      acceptedCommands: 0,
      unusedGrants: 0,
      deviceRequests: 0,
      runningRuns: [],
      standingRules: [],
    });
    expect(snapshot()).toEqual(before);
  }, 20_000);
});
