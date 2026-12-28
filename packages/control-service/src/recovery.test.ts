/**
 * The runs a head retries once on its own, and the queued runs it ends: past their queue
 * limit, or asked for by someone who may no longer start them. All are decided from the run
 * ledger, through the claims a start races for.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import * as records from "@crewhaus/control-records";
import {
  RUN_ROW_PAGE_LINES,
  append,
  controlPaths,
  publishClaim,
  runsLedger,
} from "@crewhaus/control-records";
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
    expect(retryOnceCandidates(harness)).toEqual([
      { runId: asked, by: "prn_01HZZZZZZZZZZZZZZZZZZZZZZZ" },
    ]);
    // Its one retry claimed (started, or skipped), it is no candidate any more.
    expect(claimRetry(harness, asked, { skipped: "permission" }).ok).toBe(true);
    expect(retryOnceCandidates(harness)).toEqual([]);
  });

  test("a run whose row does not say readably what it was queued through is not retried", () => {
    const harness = tempDir("recovery-");
    for (const damaged of [
      { byCredential: 7 },
      { byCredential: "" },
      { bySession: "dev_x" },
      { byCredential: mintId("crd"), bySession: null },
    ]) {
      const id = mintRunId();
      plant(harness, {
        id,
        state: "queued",
        onInterrupt: "retry-once",
        by: mintId("prn"),
        ...damaged,
      });
      plant(harness, { id, state: "running" });
      plant(harness, { id, state: "interrupted" });
    }
    expect(retryOnceCandidates(harness)).toEqual([]);
  });

  test("a candidate carries the credential and the sign-in session its run was queued through", () => {
    const harness = tempDir("recovery-");
    const id = mintRunId();
    const [by, byCredential, bySession] = [mintId("prn"), mintId("crd"), mintId("crd")];
    plant(harness, {
      id,
      state: "queued",
      onInterrupt: "retry-once",
      by,
      byCredential,
      bySession,
    });
    plant(harness, { id, state: "running" });
    plant(harness, { id, state: "interrupted" });
    expect(retryOnceCandidates(harness)).toEqual([
      { runId: id, by, credential: byCredential, session: bySession },
    ]);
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

describe("queued runs whose asker may no longer start them", () => {
  const [ANA, BOB] = [mintId("prn"), mintId("prn")] as [string, string];
  /** A queued run and its input; a command of Home's queued it unless `cmd` is left out. */
  function waiting(harness: string, row: Record<string, unknown>, as = "json"): string {
    const id = mintRunId();
    plant(harness, { id, state: "queued", tenant: "home", ...row });
    input(harness, id, as);
    return id;
  }
  function input(harness: string, id: string, as = "json"): string {
    const dir = join(harness, controlPaths(harness).inputsDir);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${id}.${as}`);
    writeFileSync(file, "{}\n");
    return file;
  }
  const newer = (harness: string) => {
    for (let i = 0; i <= RUN_ROW_PAGE_LINES; i += 1) {
      plant(harness, { id: mintRunId(), state: "running" });
    }
  };
  const cmd = () => ({ cmd: mintId("cmd") });
  const last = (harness: string, id: string) => rowsFor(harness, id).at(-1);

  test("are cancelled on a no, and left on a yes or when it cannot be decided; each asker is asked about once", async () => {
    const harness = tempDir("recovery-");
    const [one, two] = [mintId("crd"), mintId("crd")];
    const no = [1, 2].map(() => waiting(harness, { by: ANA, byCredential: one, ...cmd() }));
    const yes = [
      waiting(harness, { by: ANA, byCredential: two, ...cmd() }),
      waiting(harness, { by: ANA, bySession: one, ...cmd() }),
      waiting(harness, { by: BOB, ...cmd() }),
    ];
    const unsure = waiting(harness, { by: BOB, byCredential: 7, ...cmd() });
    const nobodys = [
      waiting(harness, { by: ANA, byCredential: one }),
      waiting(harness, { by: "sys:scheduler", ...cmd() }),
      waiting(harness, { ...cmd() }),
    ];
    const asked: unknown[] = [];
    const stopped: string[] = [];
    const pass = () =>
      expireQueuedRuns(harness, NOW, {
        mayStart: (asker) => {
          asked.push(asker);
          return asker.unreadable === true ? undefined : asker.byCredential !== one;
        },
        stopRunJob: async (_dir, id) => {
          stopped.push(id);
          return true;
        },
      });
    expect((await pass()).sort()).toEqual([...no].sort());
    expect(stopped.sort()).toEqual([...no].sort());
    for (const id of no) {
      expect(last(harness, id)).toMatchObject({
        state: "cancelled",
        reason: "authority-revoked",
        by: "sys:reconcile",
        tenant: "home",
      });
      expect(existsSync(join(harness, controlPaths(harness).inputsDir, `${id}.json`))).toBe(false);
    }
    for (const id of [...yes, unsure, ...nobodys]) {
      expect(last(harness, id)?.["state"]).toBe("queued");
    }
    expect(asked).toHaveLength(5);
    expect(asked).toContainEqual({ by: ANA, byCredential: one });
    expect(asked).toContainEqual({ by: ANA, bySession: one });
    expect(await pass()).toEqual([]);
    // Without anyone to ask, nobody is refused.
    expect(await expireQueuedRuns(harness, NOW)).toEqual([]);
  });

  test("one past its queue limit ends for that, and one a start holds is left alone", async () => {
    const harness = tempDir("recovery-");
    const late = waiting(harness, { by: ANA, queuedUntil: iso(NOW - 1), ...cmd() });
    const started = waiting(harness, { by: ANA, ...cmd() });
    expect(publishClaim(runsLedger(harness), `run/${started}`, { pid: 1, host: "h" }).ok).toBe(
      true,
    );
    expect(await expireQueuedRuns(harness, NOW, { mayStart: () => false })).toEqual([late]);
    expect(last(harness, late)?.["reason"]).toBe("queue_expired");
    expect(last(harness, started)?.["state"]).toBe("queued");
  });

  test("one that waits behind many newer rows is found by its input; a ledger that cannot be read whole is said", async () => {
    const harness = tempDir("recovery-");
    const old = waiting(harness, { by: ANA, ...cmd() });
    const expired = waiting(harness, { by: "sys:test", queuedUntil: iso(NOW - 1) });
    // A shape that reads its input on stdin keeps it as text.
    const text = waiting(harness, { by: ANA, ...cmd() }, "txt");
    const textExpired = waiting(harness, { by: "sys:test", queuedUntil: iso(NOW - 1) }, "txt");
    newer(harness);
    const recent = waiting(harness, { by: ANA, ...cmd() });
    const home = { mayStart: () => false };
    const broken = spyOn(records, "foldStates").mockImplementation((() => ({
      ok: false,
      code: "io-error",
      path: "",
      reason: "gone",
    })) as never);
    try {
      await expect(expireQueuedRuns(harness, NOW, home)).rejects.toThrow("gone");
    } finally {
      broken.mockRestore();
    }
    expect(last(harness, recent)?.["state"]).toBe("cancelled");
    expect(last(harness, old)?.["state"]).toBe("queued");
    expect((await expireQueuedRuns(harness, NOW, home)).sort()).toEqual(
      [old, expired, text, textExpired].sort(),
    );
    for (const id of [old, text]) expect(last(harness, id)?.["reason"]).toBe("authority-revoked");
    for (const id of [expired, textExpired]) {
      expect(last(harness, id)?.["reason"]).toBe("queue_expired");
    }
    expect(readdirSync(join(harness, controlPaths(harness).inputsDir))).toEqual([]);
  }, 20_000);

  test("the whole ledger is read once, not on every pass, for inputs of runs that wait for nothing", async () => {
    const harness = tempDir("recovery-");
    const [parked, running, paused] = [mintRunId(), mintRunId(), mintRunId()];
    for (const id of [parked, running, paused]) {
      plant(harness, { id, state: "queued", by: ANA, ...cmd() });
      input(harness, id);
    }
    for (const id of [parked, running]) plant(harness, { id, state: "running" });
    plant(harness, { id: parked, state: "waiting-for-approval" });
    const orphan = input(harness, mintRunId());
    utimesSync(orphan, new Date(NOW - 3_600_000), new Date(NOW - 3_600_000));
    newer(harness);
    const folds = spyOn(records, "foldStates");
    try {
      const pass = async (mayStart = true): Promise<[string[], number]> => {
        const before = folds.mock.calls.length;
        const ended = await expireQueuedRuns(harness, NOW, { mayStart: () => mayStart });
        return [ended, folds.mock.calls.length - before];
      };
      // One of them waits still, so each pass looks at it.
      expect(await pass()).toEqual([[], 1]);
      expect(await pass()).toEqual([[], 1]);
      expect((await pass(false))[0]).toEqual([paused]);
      expect(await pass(false)).toEqual([[], 0]);
      expect(await pass(false)).toEqual([[], 0]);
      // An input whose row may not be written yet, and a new run that waits, are looked for.
      const fresh = input(harness, mintRunId());
      utimesSync(fresh, new Date(NOW - 1_000), new Date(NOW - 1_000));
      expect(await pass()).toEqual([[], 1]);
      expect(await pass()).toEqual([[], 1]);
      rmSync(fresh);
      const late = waiting(harness, { by: ANA, ...cmd() });
      newer(harness);
      expect((await pass(false))[0]).toEqual([late]);
    } finally {
      folds.mockRestore();
    }
  }, 20_000);
});
