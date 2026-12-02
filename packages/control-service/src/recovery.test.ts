/**
 * The runs a head retries once on its own, and the queued runs that waited past their
 * queue limit: both decided from the run ledger, through the claims a start races for.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mintRunId } from "@crewhaus/control-contract";
import { append, controlPaths, publishClaim, runsLedger } from "@crewhaus/control-records";
import { expireQueuedRuns, retryOnceCandidates } from "./recovery";
import { claimRetry } from "./rerun";
import { NOW, removeTempDirs, rowsOf, tempDir } from "./test-helpers";

afterEach(() => removeTempDirs());

const iso = (ms: number) => new Date(ms).toISOString();
const API = { kind: "api" } as const;

function plant(harness: string, row: Record<string, unknown>): void {
  const written = append(runsLedger(harness), { at: iso(NOW - 60_000), trigger: API, ...row });
  if (!written.ok) throw new Error(written.reason);
}
const rowsFor = (harness: string, id: string) =>
  rowsOf(runsLedger(harness)).filter((row) => row["id"] === id);

describe("the runs retried once on their own", () => {
  test("an interrupted run that asked for it, once; never one that did not, nor an attempt", () => {
    const harness = tempDir("recovery-");
    const asked = mintRunId();
    plant(harness, {
      id: asked,
      state: "queued",
      onInterrupt: "retry-once",
      by: "prn_01HZZZZZZZZZZZZZZZZZZZZZZZ",
    });
    plant(harness, { id: asked, state: "running" });
    plant(harness, { id: asked, state: "interrupted" });
    const plain = mintRunId();
    plant(harness, { id: plain, state: "queued", by: "sys:test" });
    plant(harness, { id: plain, state: "interrupted" });
    const attempt = mintRunId();
    plant(harness, {
      id: attempt,
      state: "queued",
      onInterrupt: "retry-once",
      attemptOf: plain,
      by: "sys:test",
    });
    plant(harness, { id: attempt, state: "interrupted" });
    const finished = mintRunId();
    plant(harness, { id: finished, state: "queued", onInterrupt: "retry-once", by: "sys:test" });
    plant(harness, { id: finished, state: "succeeded" });
    expect(retryOnceCandidates(harness).map((c) => c.runId)).toEqual([asked]);
    // Its one retry claimed (started, or skipped), it is no candidate any more.
    expect(claimRetry(harness, asked, { skipped: "permission" }).ok).toBe(true);
    expect(retryOnceCandidates(harness)).toEqual([]);
  });
});

describe("queued runs past their queue limit", () => {
  function queued(harness: string, until: number, tenant?: string): string {
    const id = mintRunId();
    plant(harness, {
      id,
      state: "queued",
      queuedUntil: iso(until),
      by: "sys:test",
      trigger: { kind: "api", via: "home" },
      ...(tenant !== undefined ? { tenant } : {}),
    });
    const dir = join(harness, controlPaths(harness).inputsDir);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}.json`), "{}\n");
    return id;
  }

  test("is cancelled queue_expired, keeping its trigger and tenant; its start gives up its place and its input goes", async () => {
    const harness = tempDir("recovery-");
    const late = queued(harness, NOW - 1, "home");
    const fresh = queued(harness, NOW + 60_000);
    const stopped: string[] = [];
    const cancelled = await expireQueuedRuns(harness, NOW, {
      stopRunJob: async (_dir, runId) => {
        stopped.push(runId);
        return true;
      },
    });
    expect(cancelled).toEqual([late]);
    expect(stopped).toEqual([late]);
    expect(rowsFor(harness, late).at(-1)).toMatchObject({
      state: "cancelled",
      reason: "queue_expired",
      by: "sys:reconcile",
      tenant: "home",
      trigger: { kind: "api", via: "home" },
    });
    expect(existsSync(join(harness, controlPaths(harness).inputsDir, `${late}.json`))).toBe(false);
    expect(rowsFor(harness, fresh).at(-1)?.["state"]).toBe("queued");
  });

  test("a run whose start already claimed it is left alone", async () => {
    const harness = tempDir("recovery-");
    const started = queued(harness, NOW - 1);
    expect(publishClaim(runsLedger(harness), `run/${started}`, { pid: 1, host: "h" }).ok).toBe(
      true,
    );
    expect(await expireQueuedRuns(harness, NOW)).toEqual([]);
    expect(rowsFor(harness, started).map((row) => row["state"])).toEqual(["queued"]);
  });
});
