/**
 * A paused run's verdict through the API: approving or rejecting it needs deciding AND
 * submitting runs on the harness, a person (never a service) gives it, and the resume job it
 * queues is checked again for both when it starts, so a caller who lost their grant while it
 * waited starts nothing and the pause still waits. The move of an approved version is checked
 * the same way, for the deploy permission it needs.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openAccess } from "@crewhaus/access-control";
import { attRefOf, checkpointKeyOf } from "@crewhaus/attention";
import { mintId } from "@crewhaus/control-contract";
import { append, decisionsLedger, foldStates, readDeployQuorums } from "@crewhaus/control-records";
import { commandsLedgerOf } from "@crewhaus/control-service";
import type { JobRecord } from "@crewhaus/harness-supervisor";
import { type V1Home, v1Home } from "../__test__/v1-home";

const AGO = (ms: number) => new Date(Date.now() - ms).toISOString();

let home: V1Home;
const started: JobRecord[] = [];
const holds: Array<(answer: { exitCode?: number }) => void> = [];
let n = 0;

beforeAll(async () => {
  home = await v1Home({
    streamTimings: { pollMs: 10, heartbeatMs: 60_000 },
    // One job at a time, each held until the test lets it end: a second job waits.
    jobConcurrency: 1,
    runJob: (job) => {
      started.push(job);
      return new Promise((resolve) => holds.push(resolve));
    },
  });
}, 60_000);

afterAll(async () => {
  for (const release of holds.splice(0)) release({ exitCode: 0 });
  await home?.t.stop();
});

/** A graph harness with a build that can resume, paused at one checkpoint. */
async function pausedHarness(): Promise<{ id: string; dir: string; ref: string }> {
  n += 1;
  const made = await home.harness(`paused-${n}`, {
    target: "graph",
    bundle: { entry: "agent.ts", specHash: "x", compiledWith: "0.9.0" },
  });
  await home.sync();
  const grun = "grun_0123456789abcdef";
  const ckpt = "ckpt_0123456789abcdef";
  const folder = join(made.dir, ".crewhaus", "graphs", grun);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "_meta.json"),
    JSON.stringify({
      version: 1,
      graphRunId: grun,
      head: ckpt,
      createdAt: AGO(60_000),
      pendingHitl: { checkpointId: ckpt, nodeName: "ship", prompt: "ship it?", at: AGO(60_000) },
    }),
  );
  return { ...made, ref: attRefOf(made.id, "checkpoint", checkpointKeyOf({ grun, ckpt })) };
}

const resolvePath = (h: string, ref: string) => `/api/v1/harnesses/${h}/attention/${ref}/resolve`;

async function itemState(h: string): Promise<unknown> {
  const res = await home.call("GET", `/api/v1/attention?harness=${h}&state=all`);
  const items = res.body["items"] as Record<string, unknown>[];
  return items.find((i) => i["kind"] === "checkpoint")?.["state"];
}

function receiptOf(dir: string, id: string): Record<string, unknown> | undefined {
  const fold = foldStates(commandsLedgerOf(dir));
  return fold.ok
    ? (fold.objects.get(id)?.record as Record<string, unknown> | undefined)
    : undefined;
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe("a paused run's verdict", () => {
  test("a service that may decide but not submit runs is refused, naming h.run.submit, and nothing is queued", async () => {
    const h = await pausedHarness();
    const decider = await home.service("decider", [h.id], {
      permissions: ["home.read", "h.read", "h.decision.resolve"],
    });
    const before = started.length;
    for (const choice of ["approve", "reject"]) {
      const res = await home.call("POST", resolvePath(h.id, h.ref), {
        body: { choice },
        secret: decider.secret,
      });
      expect([choice, res.status]).toEqual([choice, 403]);
      expect((res.body["error"] as Record<string, unknown>)["needs"]).toBe("h.run.submit");
    }
    expect(started.length).toBe(before);
    expect(await itemState(h.id)).toBe("open");
  });

  test("a service that holds both is still refused: a person resumes a paused run", async () => {
    const h = await pausedHarness();
    const both = await home.service("resumer", [h.id], {
      permissions: ["home.read", "h.read", "h.decision.resolve", "h.run.submit"],
    });
    const before = started.length;
    const res = await home.call("POST", resolvePath(h.id, h.ref), {
      body: { choice: "approve" },
      secret: both.secret,
    });
    expect(res.status).toBe(403);
    expect((res.body["error"] as Record<string, unknown>)["reason"]).toBe("service");
    expect(started.length).toBe(before);
    expect(await itemState(h.id)).toBe("open");
  });

  test("a verdict whose giver lost their grant while it waited starts nothing, and the pause still waits", async () => {
    // Hold the only job slot with a verdict on another harness.
    const busy = await pausedHarness();
    const first = await home.call("POST", resolvePath(busy.id, busy.ref), {
      body: { choice: "approve" },
    });
    expect(first.status).toBe(202);
    await until(() => started.some((job) => job.harnessDir === busy.dir), "the first job");

    const h = await pausedHarness();
    const operator = await home.member(`Olly ${n}`, "operator");
    const queued = await home.call("POST", resolvePath(h.id, h.ref), {
      body: { choice: "approve" },
      secret: operator.secret,
    });
    expect(queued.status).toBe(202);
    const receipt = (queued.body["receipt"] as { id: string }).id;
    expect(started.some((job) => job.harnessDir === h.dir)).toBe(false);
    // What the check asks before it starts is on the waiting job itself.
    const waiting = home.t.server.processes.jobs.pending().find((j) => j.harnessDir === h.dir);
    expect(waiting?.needs).toEqual(["h.decision.resolve", "h.run.submit"]);

    const revoked = await openAccess(home.t.hangarRoot).revoke(
      { principal: home.owner },
      operator.grant,
    );
    expect(revoked.ok).toBe(true);
    // The slot frees; the waiting job is checked before it starts.
    holds.shift()?.({ exitCode: 0 });
    await until(() => receiptOf(h.dir, receipt)?.["state"] === "rejected", "the refusal");
    const outcome = receiptOf(h.dir, receipt)?.["outcome"] as Record<string, unknown>;
    expect(outcome["code"]).toBe("forbidden");
    expect(outcome["needs"]).toBe("h.decision.resolve");
    expect(started.some((job) => job.harnessDir === h.dir)).toBe(false);
    expect(await itemState(h.id)).toBe("open");
  });

  test("a waiting version move whose giver may still decide but no longer deploy moves nothing, naming h.deploy", async () => {
    const h = await home.harness(`promoted-${n}`, {
      target: "managed",
      bundle: { entry: "daemon.ts", specHash: "x", compiledWith: "0.9.0" },
    });
    writeFileSync(
      join(h.dir, ".crewhaus", "environments.json"),
      JSON.stringify({ environments: { prod: { requireApproval: true, minApprovals: 1 } } }),
    );
    const asked = append(decisionsLedger(h.dir), {
      id: mintId("dec"),
      kind: "deploy-quorum",
      state: "pending",
      createdAt: AGO(60_000),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      requiredClass: "maintainer",
      subject: {
        spec: "support-bot",
        environment: "prod",
        version: "v2",
        specHash: `sha256:${"ab".repeat(32)}`,
      },
    });
    expect(asked.ok).toBe(true);
    // Two grants: operator everywhere, which decides; maintainer here, which also deploys.
    const mover = await home.member(`Mo ${n}`, "operator");
    const access = openAccess(home.t.hangarRoot);
    const deploys = await access.grant(
      { principal: home.owner },
      { member: mover.principal, role: "maintainer", scope: `harness:${h.id}` },
    );
    if (!deploys.ok) throw new Error(deploys.reason);
    await home.sync();
    const read = await home.call("GET", `/api/v1/attention?harness=${h.id}&state=all`);
    const ref = (read.body["items"] as Record<string, unknown>[]).find(
      (i) => i["kind"] === "deploy-approval",
    )?.["ref"] as string;
    const vote = await home.call("POST", resolvePath(h.id, ref), { body: { choice: "approve" } });
    expect([vote.status, vote.body["state"]]).toEqual([200, "resolved"]);

    // Hold the only job slot with a verdict on another harness.
    const busy = await pausedHarness();
    const first = await home.call("POST", resolvePath(busy.id, busy.ref), {
      body: { choice: "approve" },
    });
    expect(first.status).toBe(202);
    await until(() => started.some((job) => job.harnessDir === busy.dir), "the first job");
    const queued = await home.call("POST", resolvePath(h.id, ref), {
      body: { choice: "promote" },
      secret: mover.secret,
    });
    expect([queued.status, queued.body["error"] ?? null]).toEqual([202, null]);
    const receipt = (queued.body["receipt"] as { id: string }).id;
    const waiting = home.t.server.processes.jobs.pending().find((j) => j.harnessDir === h.dir);
    expect(waiting?.needs).toEqual(["h.deploy", "h.decision.resolve"]);

    expect((await access.revoke({ principal: home.owner }, deploys.result.grant.id)).ok).toBe(true);
    for (const release of holds.splice(0)) release({ exitCode: 0 });
    await until(() => receiptOf(h.dir, receipt)?.["state"] === "rejected", "the refusal");
    const outcome = receiptOf(h.dir, receipt)?.["outcome"] as Record<string, unknown>;
    expect([outcome["code"], outcome["needs"]]).toEqual(["forbidden", "h.deploy"]);
    expect(started.some((job) => job.harnessDir === h.dir)).toBe(false);
    const quorums = readDeployQuorums(h.dir);
    expect(quorums.state === "present" && quorums.rows[0]?.state).toBe("granted");
  });

  test("the resume job is queued needing both permissions", async () => {
    const h = await pausedHarness();
    // Free the slot first, so this job starts.
    for (const release of holds.splice(0)) release({ exitCode: 0 });
    const res = await home.call("POST", resolvePath(h.id, h.ref), { body: { choice: "reject" } });
    expect(res.status).toBe(202);
    await until(() => started.some((job) => job.harnessDir === h.dir), "the resume job");
    const job = started.find((j) => j.harnessDir === h.dir);
    expect(job?.needs).toEqual(["h.decision.resolve", "h.run.submit"]);
  });
});
