/**
 * Starting a run that read a person's records again: Run again (`runs.create` with
 * `from`) and retry are refused to a caller the people domain does not release the run to,
 * and the run a released caller, or Home's automatic retry, starts carries the source's
 * marks from its first row on. A job's loop, a run of its own, reads as its root does on
 * every route, and a run a damaged ledger line may have been about reads as marked.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { DomainChecker } from "@crewhaus/access-control";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import { append, controlPaths, readPage, runsLedger } from "@crewhaus/control-records";
import {
  RERUN_LEDGER_LINES,
  RUNS_PROJECTION,
  RUN_GAP_SKEW_MS,
  type RunsState,
  readModel,
  recordRunSensitivity,
} from "@crewhaus/control-service";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { logLine } from "../fixture";
import { RUN_LOOKUP_LINES, rowsWindow } from "./runs";

let home: V1Home;
let clock = Date.now();
let allow = false;
/** When set, which runs are released, by id; else all, or none, by `allow`. */
let releases: ((run: string) => boolean) | undefined;
const people: DomainChecker = (request) =>
  request.ref !== undefined && (releases !== undefined ? releases(request.ref.id) : allow)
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
    // Its mark lies further back than the lines a run's rows are read from.
    const filler = Array.from({ length: RERUN_LEDGER_LINES + 1 }, () =>
      JSON.stringify({ id: mintRunId(), state: "queued", at, trigger: { kind: "api" } }),
    ).join("\n");
    appendFileSync(join(h.dir, controlPaths(h.dir).runsDir, "000001.jsonl"), `${filler}\n`);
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
  }, 20_000); // four thousand ledger rows read by each request
});

describe("what a run that came from a marked run wrote", () => {
  const CANARY = "CANARY-LINEAGE-5520";
  const SESSION = "sess_00000000000000d7";
  const EXECUTION = "run_00000000000000d7";

  /** A run's rows, its conversation, its saved result and its execution's log, each with the canary. */
  function plantLoop(dir: string, id: string, more: Record<string, unknown>): void {
    const at = new Date(clock - 1000).toISOString();
    const row = (record: Record<string, unknown>) => {
      const written = append(runsLedger(dir), { id, at, trigger: { kind: "api" }, ...record });
      if (!written.ok) throw new Error(written.reason);
    };
    row({ state: "queued", by: "sys:reconcile", cmd: mintId("cmd"), ...more });
    row({ state: "running", session: SESSION, execution: EXECUTION, ...more });
    row({ state: "failed" });
    const crewhaus = join(dir, ".crewhaus");
    mkdirSync(join(crewhaus, "sessions"), { recursive: true });
    writeFileSync(
      join(crewhaus, "sessions", `${SESSION}.jsonl`),
      `${[
        logLine("run_stamp", { run: id }, at),
        logLine("user_message", { content: `about ${CANARY}` }, at),
      ]
        .map((line) => JSON.stringify(line))
        .join("\n")}\n`,
    );
    mkdirSync(join(crewhaus, "tool-results", id), { recursive: true });
    writeFileSync(join(crewhaus, "tool-results", id, "toolu_01.txt"), `${CANARY}\n`);
    mkdirSync(join(crewhaus, "run", "logs"), { recursive: true });
    writeFileSync(join(crewhaus, "run", "logs", `${EXECUTION}.log`), `${CANARY}\n`);
    writeFileSync(
      join(crewhaus, "run", "logs", `${EXECUTION}.events.jsonl`),
      `${JSON.stringify({ kind: "tool_call_end", runId: id, timestamp: at, note: CANARY })}\n`,
    );
  }

  test("reaches only a caller every marked run of its lineage is released to, on every route", async () => {
    const h = await cli("people-lineage-cli");
    const source = await markedRun(h.dir, "after-end");
    releases = () => true;
    const again = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { from: source.id },
    });
    expect(again.status).toBe(202);
    const r2 = String((again.body["run"] as Record<string, unknown>)["id"]);
    const t2 = mintRunId();
    const resumeScope = `session:${SESSION}`;
    plantLoop(h.dir, t2, { parent: r2, resumeScope });
    const inputs = join(h.dir, controlPaths(h.dir).inputsDir);
    writeFileSync(
      join(inputs, `${t2}.json`),
      `${JSON.stringify({ v: 1, run: t2, input: CANARY })}\n`,
    );
    const raw = (path: string) => `/api/h/${h.id}/inspect/raw?path=${encodeURIComponent(path)}`;
    const refused = [
      `/api/v1/runs/${t2}/request?harness=${h.id}`,
      `/api/v1/runs/${t2}/inspect?harness=${h.id}`,
      `/api/v1/harnesses/${h.id}/sessions/${SESSION}/inspect`,
      `/api/h/${h.id}/sessions/${SESSION}`,
      `/api/h/${h.id}/sessions/${SESSION}?raw=1`,
      raw(`.crewhaus/sessions/${SESSION}.jsonl`),
      raw(`.crewhaus/tool-results/${t2}/toolu_01.txt`),
    ];
    const get = `/api/v1/runs/${t2}?harness=${h.id}`;
    const result = `/api/v1/runs/${t2}/result?harness=${h.id}`;
    const detail = `/api/h/${h.id}/runs/${EXECUTION}`;
    /** The loop as the harness's run list serves it: the fields that name its conversation. */
    const listed = async () => {
      const res = await home.call("GET", `/api/v1/harnesses/${h.id}/runs`);
      const items = res.body["items"] as Record<string, unknown>[];
      const item = items.find((each) => each["id"] === t2);
      return [res.status, item?.["parent"], item?.["session"], item?.["resumeScope"]];
    };
    // The job started above still writes its own rows: only a run not here yet is a new one.
    const known = new Set(rowsOf(h.dir).map((row) => row["id"]));
    const kept = new Set(inputsIn(h.dir));
    for (const [who, release] of [
      ["no one", () => false],
      ["the loop alone", (run: string) => run === t2],
      ["all but the run it came from", (run: string) => run !== r2],
      ["all but the first run", (run: string) => run !== source.id],
    ] as const) {
      releases = release;
      for (const path of refused) {
        const res = await home.call("GET", path);
        expect([who, path, res.status]).toEqual([who, path, 403]);
        expect(JSON.stringify(res.body)).toContain("people_withheld");
        expect(JSON.stringify(res.body)).not.toContain(CANARY);
      }
      const served = await home.call("GET", get);
      expect([who, served.status, served.body["id"], "session" in served.body]).toEqual([
        who,
        200,
        t2,
        false,
      ]);
      expect([who, await listed()]).toEqual([who, [200, r2, undefined, undefined]]);
      const outcome = await home.call("GET", result);
      expect([who, outcome.body["sensitivity"], outcome.body["hidden"]]).toEqual([
        who,
        "people",
        ["people"],
      ]);
      expect("outputRef" in outcome.body).toBe(false);
      const shown = await home.call("GET", detail);
      expect([who, shown.status, shown.body["events"], shown.body["proseTail"]]).toEqual([
        who,
        200,
        [],
        [],
      ]);
      expect(shown.body["hidden"]).toEqual(["people"]);
      expect(JSON.stringify([served.body, outcome.body, shown.body])).not.toContain(CANARY);
      const from = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
        body: { from: t2 },
      });
      expect([who, from.status, errorOf(from.body)?.["reason"]]).toEqual([
        who,
        403,
        "people_withheld",
      ]);
      expect(rowsOf(h.dir).filter((row) => !known.has(row["id"]))).toEqual([]);
      expect(inputsIn(h.dir).filter((name) => !kept.has(name))).toEqual([]);
    }
    releases = () => true;
    for (const path of refused) {
      const res = await home.call("GET", path);
      expect([path, res.status]).toEqual([path, 200]);
      // The inspection explains a run; every other route serves its records.
      if (!path.includes("/inspect?harness=") && !path.endsWith("/inspect")) {
        expect([path, JSON.stringify(res.body).includes(CANARY)]).toEqual([path, true]);
      }
    }
    expect((await home.call("GET", get)).body["session"]).toBe(SESSION);
    expect(await listed()).toEqual([200, r2, SESSION, resumeScope]);
    expect((await home.call("GET", result)).body["outputRef"]).toBe(`${h.id}/session/${SESSION}`);
    const whole = await home.call("GET", detail);
    expect(whole.body["hidden"]).toBeUndefined();
    expect(JSON.stringify(whole.body["events"])).toContain(CANARY);
    const from = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, { body: { from: t2 } });
    expect(from.status).toBe(202);
    expect(queuedOf(h.dir, t2)?.["peopleProjection"]).toEqual([`${h.id}/run/${t2}`]);
    releases = undefined;
  }, 30_000); // some fifty requests

  test("a job whose loop alone is marked is started again only by a caller the loop is released to", async () => {
    const h = await cli("people-lineage-root");
    const at = new Date(clock - 60_000).toISOString();
    const [root, loop] = [mintRunId(), mintRunId()];
    const row = (record: Record<string, unknown>) => {
      const written = append(runsLedger(h.dir), { at, trigger: { kind: "api" }, ...record });
      if (!written.ok) throw new Error(written.reason);
    };
    row({ id: root, state: "queued", by: "sys:reconcile" });
    row({ id: loop, state: "running", parent: root });
    expect(await recordRunSensitivity(h.dir, loop, { peopleProjection: [person()] })).toEqual({
      ok: true,
    });
    row({ id: loop, state: "failed" });
    row({ id: root, state: "failed" });
    const inputs = join(h.dir, controlPaths(h.dir).inputsDir);
    mkdirSync(inputs, { recursive: true });
    writeFileSync(
      join(inputs, `${root}.json`),
      `${JSON.stringify({ v: 1, run: root, input: "Brief." })}\n`,
    );
    const starts = [
      [`/api/v1/harnesses/${h.id}/runs`, { from: root }],
      [`/api/v1/runs/${root}/retry?harness=${h.id}`, {}],
    ] as const;
    const rows = rowsOf(h.dir).length;
    const kept = inputsIn(h.dir);
    for (const release of [() => false, (run: string) => run === root]) {
      releases = release;
      for (const [path, body] of starts) {
        const res = await home.call("POST", path, { body });
        expect([path, res.status, errorOf(res.body)?.["reason"]]).toEqual([
          path,
          403,
          "people_withheld",
        ]);
      }
    }
    expect(rowsOf(h.dir)).toHaveLength(rows);
    expect(inputsIn(h.dir)).toEqual(kept);
    releases = () => true;
    for (const [path, body] of starts) {
      expect([path, (await home.call("POST", path, { body })).status]).toEqual([path, 202]);
    }
    const attempts = rowsOf(h.dir).filter(
      (each) => each["attemptOf"] === root && each["state"] === "queued",
    );
    expect(attempts.map((each) => each["peopleProjection"])).toEqual([
      [`${h.id}/run/${root}`],
      [`${h.id}/run/${root}`],
    ]);
    releases = undefined;
  }, 20_000); // six starts asked for

  test("a source whose attempt alone read a person's records is served, and is started again unmarked", async () => {
    const h = await cli("people-lineage-source");
    const attempt = await markedRun(h.dir, "after-end");
    const source = mintRunId();
    const at = new Date(clock - 180_000).toISOString();
    for (const record of [
      { id: source, state: "failed" },
      { id: attempt.id, state: "failed", attemptOf: source },
    ]) {
      const written = append(runsLedger(h.dir), { at, trigger: { kind: "api" }, ...record });
      if (!written.ok) throw new Error(written.reason);
    }
    writeFileSync(
      join(h.dir, controlPaths(h.dir).inputsDir, `${source}.json`),
      `${JSON.stringify({ v: 1, run: source, input: "Brief." })}\n`,
    );
    allow = false;
    const result = await home.call("GET", `/api/v1/runs/${source}/result?harness=${h.id}`);
    expect(result.body["sensitivity"]).toBe("internal");
    const again = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { from: source },
    });
    expect(again.status).toBe(202);
    const made = String((again.body["run"] as Record<string, unknown>)["id"]);
    const queued = rowsOf(h.dir).find((row) => row["id"] === made);
    expect(queued?.["attemptOf"]).toBe(source);
    expect("peopleProjection" in (queued ?? {})).toBe(false);
  });
});

describe("a run-ledger line that cannot be read", () => {
  const SESSION = "sess_00000000000000d8";

  /** A run with a conversation and a request, a mark row, and a run minted after the row that follows. */
  async function harnessWith(
    name: string,
    opts: { readonly damage: boolean | "at-end"; readonly peopleHeld: boolean },
  ) {
    const h = await cli(name);
    const now = clock - 60_000;
    const run = mintRunId({ now });
    const row = (record: Record<string, unknown>, at: number) => {
      const written = append(runsLedger(h.dir), {
        at: new Date(at).toISOString(),
        trigger: { kind: "api" },
        ...record,
      });
      if (!written.ok) throw new Error(written.reason);
    };
    row({ id: run, state: "running", session: SESSION }, now);
    const ledger = join(h.dir, controlPaths(h.dir).runsDir, "000001.jsonl");
    if (opts.damage === true) {
      // A mark row whose bytes no longer parse, or a line a crash left torn, then sealed.
      const before = readFileSync(ledger, "utf8");
      if (opts.peopleHeld) {
        expect(await recordRunSensitivity(h.dir, run, { peopleProjection: [person()] })).toEqual({
          ok: true,
        });
        const mark = readFileSync(ledger, "utf8").slice(before.length);
        writeFileSync(ledger, `${before}${mark.replace("{", "#")}`);
      } else writeFileSync(ledger, `${before}{"id":"run_\n`);
    }
    row({ id: run, state: "failed" }, now + 10);
    const after = now + 20 + RUN_GAP_SKEW_MS;
    const later = mintRunId({ now: after });
    row({ id: later, state: "queued" }, after);
    row({ id: later, state: "failed", session: "sess_00000000000000d9" }, after);
    if (opts.damage === "at-end") {
      // A mark row whose write stopped part way, with nothing written after it.
      const mark = { id: run, mark: "sensitivity", peopleProjection: [person()] };
      appendFileSync(ledger, JSON.stringify(mark).slice(0, -2));
    }
    const sessions = join(h.dir, ".crewhaus", "sessions");
    mkdirSync(sessions, { recursive: true });
    const at = new Date(now).toISOString();
    const log = logLine("user_message", { content: "hello" }, at);
    for (const [session, of] of [
      [SESSION, run],
      ["sess_00000000000000d9", later],
    ] as const) {
      writeFileSync(
        join(sessions, `${session}.jsonl`),
        `${[logLine("run_stamp", { run: of }, at), log]
          .map((line) => JSON.stringify(line))
          .join("\n")}\n`,
      );
    }
    const inputs = join(h.dir, controlPaths(h.dir).inputsDir);
    mkdirSync(inputs, { recursive: true });
    for (const each of [run, later]) {
      writeFileSync(
        join(inputs, `${each}.json`),
        `${JSON.stringify({ v: 1, run: each, input: "Brief." })}\n`,
      );
    }
    if (opts.peopleHeld) {
      mkdirSync(join(h.dir, dirname(controlPaths(h.dir).peopleTouchedFile)), { recursive: true });
    }
    const statuses = async (of: string, session: string) => {
      const get = await home.call("GET", `/api/v1/runs/${of}?harness=${h.id}`);
      expect(get.status).toBe(200);
      const out: unknown[] = ["session" in get.body];
      for (const path of [
        `/api/v1/runs/${of}/inspect?harness=${h.id}`,
        `/api/v1/runs/${of}/request?harness=${h.id}`,
        `/api/h/${h.id}/sessions/${session}`,
      ]) {
        const res = await home.call("GET", path);
        const text = JSON.stringify(res.body);
        out.push(res.status === 403 && text.includes("people_withheld") ? "withheld" : res.status);
      }
      return out;
    };
    expect(rowsWindow(h.dir, run).whole).toBe(opts.damage === false);
    return {
      run: () => statuses(run, SESSION),
      later: () => statuses(later, "sess_00000000000000d9"),
    };
  }

  const WITHHELD = [false, "withheld", "withheld", "withheld"];
  const SERVED = [true, 200, 200, 200];

  test("withholds the runs it may have been about from every caller, and no later one", async () => {
    const h = await harnessWith("people-line-damaged", { damage: true, peopleHeld: true });
    for (const released of [false, true]) {
      allow = released;
      expect([released, await h.run()]).toEqual([released, WITHHELD]);
      expect([released, await h.later()]).toEqual([released, SERVED]);
    }
    allow = false;
  }, 20_000); // sixteen requests

  test("withholds every run while the ledger ends in it, where a person's records are held", async () => {
    allow = true;
    const h = await harnessWith("people-line-at-end", { damage: "at-end", peopleHeld: true });
    expect([await h.run(), await h.later()]).toEqual([WITHHELD, WITHHELD]);
    allow = false;
    const none = await harnessWith("people-line-at-end-none", {
      damage: "at-end",
      peopleHeld: false,
    });
    expect([await none.run(), await none.later()]).toEqual([SERVED, SERVED]);
  }, 20_000); // sixteen requests

  test("withholds nothing where no person's record is held, and an undamaged ledger withholds nothing", async () => {
    allow = false;
    for (const [name, opts] of [
      ["people-line-torn", { damage: true, peopleHeld: false }],
      ["people-line-whole", { damage: false, peopleHeld: true }],
    ] as const) {
      const h = await harnessWith(name, opts);
      expect([name, await h.run(), await h.later()]).toEqual([name, SERVED, SERVED]);
    }
  }, 20_000); // sixteen requests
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
