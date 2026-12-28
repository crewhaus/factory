/**
 * Revoking access through Home settles what it left. A member's job queued from a browser
 * session ends with the device that session was issued to, and a sign-out of their own does
 * not end it; so does a run they started from one. Removing a member ends every way they are signed in, a tab-only LAN session
 * among them, and the answer counts only what its one receipt shows. The preview writes
 * nothing.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { loadAccessSnapshot, openAccess } from "@crewhaus/access-control";
import { type Ledger, readClaim, runsLedger } from "@crewhaus/control-records";
import { SWEPT_FILE, commandsLedgerOf } from "@crewhaus/control-service";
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

describe("a run a member started from a browser session", () => {
  type Child = NonNullable<V1Home["t"]["ops"]>["children"][number];
  const isHook = (child: Child) => child.request.argv[0] === "/usr/bin/false";
  const isJob = (child: Child) => child.request.argv[1] === "run";

  /** A member's `runs.create` from their browser, waiting behind the owner's start. */
  async function waitingFromSession() {
    const h = await v1Home();
    homes.push(h);
    const { id, dir } = await h.harness("revoked-run");
    const bin = join(dir, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "crewhaus"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, "crewhaus"), 0o755);
    // A hook every start runs first: the owner's holds the harness's turn until it exits.
    mkdirSync(join(dir, ".crewhaus"), { recursive: true });
    writeFileSync(
      join(dir, ".crewhaus", "settings.json"),
      JSON.stringify({ manager: { hooks: { preSpawn: ["/usr/bin/false"] } } }),
    );
    const member = await acceptInvite(h.t.fetchRaw, await invite(h, "operator"), "Ana");
    const principal = String(member.answer["principal"]);
    const children = () => h.t.ops?.children ?? [];
    const create = (secret?: string) =>
      h.call("POST", `/api/v1/harnesses/${id}/runs`, {
        body: { input: "x" },
        ...(secret !== undefined ? { secret } : {}),
      });
    const owners = create();
    expect(await until(() => children().some(isHook))).toBe(true);
    const theirs = create(member.session);
    const queued = () =>
      rowsOf(runsLedger(dir)).find((row) => row["state"] === "queued" && row["by"] === principal);
    expect(await until(() => queued() !== undefined)).toBe(true);
    const row = queued() as Record<string, unknown>;
    const receipt = rowsOf(commandsLedgerOf(dir)).find((each) => each["id"] === row["cmd"]);
    // Its receipt and its row name the session it came through, one and the same.
    expect(receipt?.["kind"]).toBe("runs.create");
    expect(receipt?.["sessionRef"]).toMatch(/^crd_/);
    expect(row["bySession"]).toBe(receipt?.["sessionRef"]);
    const rows = () => rowsOf(runsLedger(dir)).filter((each) => each["id"] === row["id"]);
    return {
      h,
      member,
      principal,
      owners,
      theirs,
      children,
      rows,
      receiptId: receipt?.["id"],
      dir,
    };
  }

  test("ends with its device: the revocation cancels it, nothing is spawned for it, and its create answers 403", async () => {
    const q = await waitingFromSession();
    const revoked = await q.h.call("POST", `/api/v1/access/devices/${q.member.device}/revoke`, {
      body: {},
    });
    expect(revoked.status).toBe(200);
    // Cancelled there and then, by who revoked the device, while the owner's still holds the turn.
    expect(q.rows().at(-1)).toMatchObject({
      state: "cancelled",
      reason: "authority-revoked",
      by: q.h.owner,
    });
    q.children().find(isHook)?.exit(0);
    expect((await q.owners).status).toBe(202);
    const refused = await q.theirs;
    expect(refused.status).toBe(403);
    expect(refused.body["error"]).toMatchObject({
      code: "forbidden",
      reason: "permission",
      needs: "h.run.submit",
      details: { receipt: q.receiptId },
    });
    const last = rowsOf(commandsLedgerOf(q.dir))
      .filter((row) => row["id"] === q.receiptId)
      .at(-1);
    expect([last?.["state"], (last?.["outcome"] as { code?: string })?.code]).toEqual([
      "rejected",
      "forbidden",
    ]);
    expect(q.children().filter(isHook)).toHaveLength(1);
    expect(q.children().filter(isJob)).toHaveLength(1);
  }, 20_000);

  test("signing out of it themselves does not end it: it runs once its turn comes", async () => {
    const q = await waitingFromSession();
    const out = await q.h.call("POST", "/api/v1/auth/sign-out", {
      body: {},
      secret: q.member.session,
    });
    expect(out.status).toBe(200);
    expect(q.rows().at(-1)?.["state"]).toBe("queued");
    q.children().find(isHook)?.exit(0);
    expect((await q.owners).status).toBe(202);
    expect(await until(() => q.children().filter(isHook).length === 2)).toBe(true);
    q.children().filter(isHook)[1]?.exit(0);
    expect((await q.theirs).status).toBe(202);
    expect(q.children().filter(isJob)).toHaveLength(2);
  }, 20_000);
});

describe("a managed run a member queued from a browser session", () => {
  /** Admitted by Home, waiting for a daemon that is not running. */
  async function admittedFromSession() {
    const h = await v1Home();
    homes.push(h);
    const { id, dir } = await h.harness("revoked-managed", { target: "managed" });
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", "daemon.ts"), "// bundle\n");
    writeFileSync(
      join(dir, "dist", "package.json"),
      JSON.stringify({
        name: "crewhaus-compiled-bundle",
        crewhaus: { specHash: "x", compiledWith: "0.9.0" },
      }),
    );
    const member = await acceptInvite(h.t.fetchRaw, await invite(h, "operator"), "Ana");
    const created = await h.call("POST", `/api/v1/harnesses/${id}/runs`, {
      body: { input: "x", admission: "queue" },
      secret: member.session,
    });
    expect(created.status).toBe(202);
    const row = rowsOf(runsLedger(dir)).at(-1) as Record<string, unknown>;
    expect(row["bySession"]).toMatch(/^crd_/);
    const run = String(row["id"]);
    expect(readClaim(runsLedger(dir), `admit/${run}`).ok).toBe(true);
    const last = () =>
      rowsOf(runsLedger(dir))
        .filter((each) => each["id"] === run)
        .at(-1);
    return { h, dir, member, run, last };
  }

  for (const [name, between] of [
    ["", async () => undefined],
    [
      ", also when someone else's access changed since",
      async (h: V1Home) => {
        const other = await acceptInvite(h.t.fetchRaw, await invite(h, "operator"), "Bob");
        return async () => {
          const gone = await h.call(
            "POST",
            `/api/v1/access/members/${String(other.answer["principal"])}/remove`,
            { body: {} },
          );
          expect(gone.status).toBe(200);
        };
      },
    ],
  ] as const) {
    test(`a revoked device's run that could not be cancelled is cancelled by the next catch-up${name}`, async () => {
      const q = await admittedFromSession();
      const change = await between(q.h);
      await q.h.t.server.controlService.revocations.catchUp();
      expect(q.last()?.["state"]).toBe("queued");
      // A file where the run claims' folder goes: nothing can take the run's claim.
      const claims = join(q.dir, ".crewhaus", "run", "control", "claims", "run");
      writeFileSync(claims, "not a folder\n");
      const revoked = await q.h.call("POST", `/api/v1/access/devices/${q.member.device}/revoke`, {
        body: {},
      });
      expect(revoked.status).toBe(200);
      expect((revoked.body["receipt"] as { effects: unknown[] }).effects).toContainEqual(
        expect.objectContaining({ kind: "run", status: "failed" }),
      );
      expect(q.last()?.["state"]).toBe("queued");
      // On disk the records are past the last finished pass: a Home that restarts here sweeps too.
      const read = loadAccessSnapshot(q.h.t.hangarRoot);
      const mark = JSON.parse(readFileSync(join(q.h.t.hangarRoot, SWEPT_FILE), "utf8"));
      expect(read.state === "present" && read.snapshot.epoch).toBeGreaterThan(mark.accessRev);
      await change?.();
      rmSync(claims);
      await q.h.t.server.controlService.revocations.catchUp();
      expect(q.last()).toMatchObject({
        state: "cancelled",
        reason: "authority-revoked",
        by: "sys:reconcile",
      });
    }, 20_000);
  }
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
