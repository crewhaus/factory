/**
 * An adoption over Home's versioned API is decided twice: when it is asked for, and again,
 * for the same person, when the job that carries it out starts. The job here waits behind
 * another job on the same harness, and the person's role on the harness changes in Home's
 * access records in between.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openAccess } from "@crewhaus/access-control";
import { foldStates } from "@crewhaus/control-records";
import { commandsLedgerOf } from "@crewhaus/control-service";
import type { JobRecord, JobRunner } from "@crewhaus/harness-supervisor";
import { createChange, readChange } from "@crewhaus/quality-service";
import { type V1Home, v1Home } from "../__test__/v1-home";

const REV = `sha256:${"ab".repeat(32)}`;
const homes: V1Home[] = [];
afterEach(async () => {
  while (homes.length > 0) await (homes.pop() as V1Home).t.stop();
});

/** A runner whose jobs finish only when the test says. */
function holding() {
  const started: JobRecord[] = [];
  const finishers = new Map<string, () => void>();
  const run: JobRunner = (job) =>
    new Promise((resolve) => {
      started.push(job);
      finishers.set(job.jobId, () => resolve({ exitCode: 0 }));
    });
  return { run, started, finish: (jobId: string) => finishers.get(jobId)?.() };
}

/** A spec change filed straight into the records; an intent change is the owner's to adopt. */
async function plantChange(home: V1Home, dir: string, intent: boolean): Promise<string> {
  const base = readFileSync(join(dir, "crewhaus.yaml"), "utf8");
  const edited = base.replace("Answer briefly.", "Answer briefly and kindly.");
  const created = await createChange({
    harnessDir: dir,
    kind: "spec",
    source: "manual",
    spec: "crewhaus.yaml",
    graders: join("eval", "graders.yaml"),
    dataset: join("eval", "dataset.jsonl"),
    baseText: base,
    candidateText: intent ? `${edited}intent:\n  purpose: Help people.\n` : edited,
    actor: home.owner,
    now: Date.now,
  });
  if (!created.ok) throw new Error(created.reason);
  return created.row.id;
}

/** The receipt a v1 answer names, as the harness's ledger holds it now. */
function receiptOf(dir: string, id: string): Record<string, unknown> | undefined {
  const fold = foldStates(commandsLedgerOf(dir));
  if (!fold.ok) return undefined;
  return fold.objects.get(id)?.record as Record<string, unknown> | undefined;
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(5);
}

/**
 * A harness with a co-owner (a member holding the owner role on it, not Home's owner), a
 * job holding the harness, and the co-owner's adoption of an intent change queued behind it.
 */
async function queuedAdoption(name: string) {
  const runner = holding();
  const home = await v1Home({ runJob: runner.run });
  homes.push(home);
  const h = await home.harness(name);
  const coOwner = await home.member("cora", "owner", { scope: `harness:${h.id}` });
  const busy = await plantChange(home, h.dir, false);
  const chg = await plantChange(home, h.dir, true);
  await home.sync();
  const Q = `/api/v1/harnesses/${h.id}/quality/changes`;
  const first = await home.call("POST", `${Q}/${busy}/check`, { body: {} });
  expect(first.status).toBe(202);
  await until(() => runner.started.length === 1);
  const adopt = await home.call("POST", `${Q}/${chg}/adopt`, {
    secret: coOwner.secret,
    body: { expect: REV, withoutHoldout: true },
  });
  expect(adopt.status).toBe(202);
  const receipt = (adopt.body["receipt"] as { id: string }).id;
  const jobId = (adopt.body["job"] as { jobId: string }).jobId;
  // Queued behind the job that holds the harness, carrying the class its submit required.
  expect(runner.started.map((job) => job.jobId)).not.toContain(jobId);
  expect(receiptOf(h.dir, receipt)?.["state"]).toBe("accepted");
  return { home, h, runner, coOwner, chg, receipt, jobId };
}

describe("an adoption is decided again for the person who asked when its job starts", () => {
  test("a co-owner moved to maintainer before the job starts: refused, needs owner, nothing adopted", async () => {
    const { home, h, runner, coOwner, chg, receipt, jobId } = await queuedAdoption("demoted");
    // The co-owner becomes a maintainer on this harness, in Home's access records.
    const access = openAccess(home.t.hangarRoot);
    const maintainer = await access.grant(
      { principal: home.owner },
      { member: coOwner.principal, role: "maintainer", scope: `harness:${h.id}` },
    );
    if (!maintainer.ok) throw new Error(maintainer.reason);
    const revoked = await access.revoke({ principal: home.owner }, coOwner.grant);
    if (!revoked.ok) throw new Error(revoked.reason);
    const before = readChange(h.dir, chg);
    runner.finish((runner.started[0] as JobRecord).jobId);
    await until(() => receiptOf(h.dir, receipt)?.["state"] !== "accepted");
    const settled = receiptOf(h.dir, receipt);
    expect(settled?.["state"]).toBe("rejected");
    const outcome = settled?.["outcome"] as { code?: string; needs?: string } | undefined;
    expect([outcome?.code, outcome?.needs]).toEqual(["forbidden", "owner"]);
    expect(runner.started.map((job) => job.jobId)).not.toContain(jobId);
    expect(readChange(h.dir, chg)).toEqual(before);
  }, 30_000); // boots a Home, signs two people in, and waits on a queued job

  test("a co-owner who still holds the role: the adoption's job starts", async () => {
    const { h, runner, receipt, jobId } = await queuedAdoption("kept");
    runner.finish((runner.started[0] as JobRecord).jobId);
    await until(() => runner.started.some((job) => job.jobId === jobId));
    const started = runner.started.find((job) => job.jobId === jobId);
    expect(started?.decider).toBe("owner");
    await until(() => receiptOf(h.dir, receipt)?.["state"] === "running");
    expect(receiptOf(h.dir, receipt)?.["state"]).toBe("running");
  }, 30_000); // boots a Home, signs two people in, and waits on a queued job
});
