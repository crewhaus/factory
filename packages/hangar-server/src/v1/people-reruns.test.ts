/**
 * Starting a run that read a person's records again: Run again (`runs.create` with
 * `from`) and retry are refused to a caller the people domain does not release the run to,
 * and the run a released caller, or Home's automatic retry, starts carries the source's
 * marks from its first row on.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { DomainChecker } from "@crewhaus/access-control";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import { append, controlPaths, readPage, runsLedger } from "@crewhaus/control-records";
import {
  RUNS_PROJECTION,
  type RunsState,
  readModel,
  recordRunSensitivity,
} from "@crewhaus/control-service";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { RUN_LOOKUP_LINES } from "./runs";

let home: V1Home;
let clock = Date.now();
let allow = false;
const people: DomainChecker = (request) =>
  allow && request.ref !== undefined
    ? { allow: true, grant: "test-people-rule" }
    : { allow: false, needs: request.permission, role: null };

beforeAll(async () => {
  home = await v1Home({
    now: () => clock,
    domains: { people },
    apiRunLimits: { perHome: Number.MAX_SAFE_INTEGER, perHarness: Number.MAX_SAFE_INTEGER },
  });
}, 60_000);

afterAll(async () => {
  await home?.t.stop();
});

const person = () => `home/person/${mintId("psn")}`;
const errorOf = (body: Record<string, unknown>) => body["error"] as Record<string, unknown>;

function rowsOf(dir: string): Record<string, unknown>[] {
  return readPage(runsLedger(dir), { limit: 5000 })
    .items.map((item) => ({ ...item.record }))
    .reverse();
}

function inputsIn(dir: string): string[] {
  const inputs = join(dir, controlPaths(dir).inputsDir);
  return existsSync(inputs) ? readdirSync(inputs).sort() : [];
}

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

async function cli(name: string) {
  const h = await home.harness(name);
  const bin = join(h.dir, "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "crewhaus"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "crewhaus"), 0o755);
  return h;
}

/**
 * A run that ended `interrupted` with its request kept, marked with a person's ref either
 * before its last stateful row or after it.
 */
async function markedRun(
  dir: string,
  when: "before-end" | "after-end",
  queued: Record<string, unknown> = { by: "sys:reconcile" },
): Promise<{ id: string; ref: string }> {
  const id = mintRunId();
  const at = new Date(clock - 120_000).toISOString();
  const row = (more: Record<string, unknown>) => {
    const written = append(runsLedger(dir), { id, at, trigger: { kind: "api" }, ...more });
    if (!written.ok) throw new Error(written.reason);
  };
  const ref = person();
  const mark = async () =>
    expect(await recordRunSensitivity(dir, id, { peopleProjection: [ref] })).toEqual({ ok: true });
  row({ state: "queued", tenant: "home", ...queued });
  row({ state: "running", tenant: "home" });
  if (when === "before-end") await mark();
  row({ state: "interrupted", tenant: "home" });
  if (when === "after-end") await mark();
  const inputs = join(dir, controlPaths(dir).inputsDir);
  mkdirSync(inputs, { recursive: true });
  writeFileSync(
    join(inputs, `${id}.json`),
    `${JSON.stringify({ v: 1, run: id, input: "Brief." })}\n`,
  );
  return { id, ref };
}

const queuedOf = (dir: string, source: string) =>
  rowsOf(dir).find((row) => row["attemptOf"] === source && row["state"] === "queued");

describe("starting a run that read a person's records again", () => {
  test("is refused to a caller it is not released to, and starts nothing", async () => {
    for (const when of ["before-end", "after-end"] as const) {
      const h = await managed(`people-rerun-refused-${when}`);
      const source = await markedRun(h.dir, when);
      const rows = rowsOf(h.dir).length;
      const inputs = inputsIn(h.dir);
      allow = false;
      for (const [path, body] of [
        [`/api/v1/harnesses/${h.id}/runs`, { from: source.id, admission: "queue" }],
        [`/api/v1/runs/${source.id}/retry?harness=${h.id}`, {}],
      ] as const) {
        const res = await home.call("POST", path, { body });
        expect([when, path, res.status, errorOf(res.body)?.["reason"]]).toEqual([
          when,
          path,
          403,
          "people_withheld",
        ]);
        expect(errorOf(res.body)["details"]).toMatchObject({ hidden: ["people"] });
      }
      expect(rowsOf(h.dir)).toHaveLength(rows);
      expect(inputsIn(h.dir)).toEqual(inputs);
    }
  }, 20_000); // four refusals over two harnesses

  test("is refused when the source's rows lie further back than a run lookup reads", async () => {
    const h = await managed("people-rerun-refused-far");
    const source = await markedRun(h.dir, "before-end");
    // Newer lines past a run lookup's window, but inside the rerun plan's.
    const at = new Date(clock - 60_000).toISOString();
    const lines = Array.from({ length: RUN_LOOKUP_LINES + 1 }, () =>
      JSON.stringify({ id: mintRunId(), state: "succeeded", at, trigger: { kind: "api" } }),
    ).join("\n");
    appendFileSync(join(h.dir, controlPaths(h.dir).runsDir, "000001.jsonl"), `${lines}\n`);
    const rows = rowsOf(h.dir).length;
    const inputs = inputsIn(h.dir);
    allow = false;
    const res = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { from: source.id, admission: "queue" },
    });
    expect([res.status, errorOf(res.body)?.["reason"]]).toEqual([403, "people_withheld"]);
    expect(rowsOf(h.dir)).toHaveLength(rows);
    expect(inputsIn(h.dir)).toEqual(inputs);
    expect(queuedOf(h.dir, source.id)).toBeUndefined();
  }, 20_000); // a thousand ledger lines read

  test("by a released caller, the new run carries the source's marks from its queued row", async () => {
    for (const when of ["before-end", "after-end"] as const) {
      const h = await managed(`people-rerun-released-${when}`);
      const source = await markedRun(h.dir, when);
      allow = true;
      const retried = await home.call("POST", `/api/v1/runs/${source.id}/retry?harness=${h.id}`, {
        body: {},
      });
      expect([when, retried.status]).toEqual([when, 202]);
      const again = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
        body: { from: source.id, admission: "queue" },
      });
      expect([when, again.status]).toEqual([when, 202]);
      const made = rowsOf(h.dir).filter(
        (row) => row["attemptOf"] === source.id && row["state"] === "queued",
      );
      expect(made).toHaveLength(2);
      for (const row of made) expect(row["peopleProjection"]).toEqual([source.ref]);
      // A reader it is not released to is refused the new run's request.
      allow = false;
      const newRun = String((retried.body["run"] as Record<string, unknown>)["id"]);
      const request = await home.call("GET", `/api/v1/runs/${newRun}/request?harness=${h.id}`);
      expect([when, request.status, errorOf(request.body)?.["reason"]]).toEqual([
        when,
        403,
        "people_withheld",
      ]);
    }
  }, 20_000); // four starts and two reads

  test("on a job harness, Run again's queued row carries the source's marks too", async () => {
    const h = await cli("people-rerun-cli");
    const source = await markedRun(h.dir, "after-end");
    allow = true;
    const again = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { from: source.id },
    });
    expect(again.status).toBe(202);
    expect(queuedOf(h.dir, source.id)?.["peopleProjection"]).toEqual([source.ref]);
    allow = false;
  });

  test("a source whose rows are not all read is carried as marked, by its own ref", async () => {
    const h = await managed("people-rerun-not-whole");
    const id = mintRunId();
    const at = new Date(clock).toISOString();
    const row = (record: Record<string, unknown>) => {
      const written = append(runsLedger(h.dir), { at, trigger: { kind: "api" }, ...record });
      if (!written.ok) throw new Error(written.reason);
    };
    row({ id, state: "queued", tenant: "home", by: "sys:reconcile" });
    row({ id, state: "running", tenant: "home" });
    expect(await recordRunSensitivity(h.dir, id, { peopleProjection: [person()] })).toEqual({
      ok: true,
    });
    // Its mark lies further back than the lines a run is looked up in.
    for (let i = 0; i < RUN_LOOKUP_LINES + 1; i += 1) {
      row({ id: mintRunId(), state: "queued" });
    }
    row({ id, state: "interrupted", tenant: "home" });
    const inputs = join(h.dir, controlPaths(h.dir).inputsDir);
    mkdirSync(inputs, { recursive: true });
    writeFileSync(
      join(inputs, `${id}.json`),
      `${JSON.stringify({ v: 1, run: id, input: "Brief." })}\n`,
    );
    allow = false;
    const refused = await home.call("POST", `/api/v1/runs/${id}/retry?harness=${h.id}`, {
      body: {},
    });
    expect([refused.status, errorOf(refused.body)?.["reason"]]).toEqual([403, "people_withheld"]);
    allow = true;
    const retried = await home.call("POST", `/api/v1/runs/${id}/retry?harness=${h.id}`, {
      body: {},
    });
    expect(retried.status).toBe(202);
    expect(queuedOf(h.dir, id)?.["peopleProjection"]).toEqual([`${h.id}/run/${id}`]);
    allow = false;
  }, 20_000); // a thousand ledger rows written and read
});

describe("Home's automatic retry of a run that read a person's records", () => {
  const tick = async () => {
    await home.t.server.scheduler.tick();
    await home.t.server.scheduler.idle();
  };

  test("starts a run marked as its source was, whenever the mark was written", async () => {
    const olly = await home.member("Olly", "operator");
    for (const when of ["before-end", "after-end"] as const) {
      const h = await managed(`people-retry-once-${when}`);
      const source = await markedRun(h.dir, when, {
        by: olly.principal,
        onInterrupt: "retry-once",
      });
      await tick();
      clock += 61_000;
      await tick();
      const attempt = queuedOf(h.dir, source.id);
      expect([when, attempt?.["peopleProjection"]]).toEqual([when, [source.ref]]);
      const read = readModel<RunsState>(
        home.t.hangarRoot,
        h.id,
        h.dir,
        RUNS_PROJECTION,
        Date.now(),
      );
      expect(read.state.runs[String(attempt?.["id"])]?.marked).toBe("people");
    }
  }, 20_000); // two harnesses through two recovery ticks each
});
