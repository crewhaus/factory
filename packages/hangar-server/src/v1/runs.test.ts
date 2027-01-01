/**
 * Runs through Home's versioned API, on fixture harnesses with Home's own fake process
 * seam (nothing is spawned): starting a run on a cli, crew, managed, channel and pipeline
 * harness, what the operator record and an old build refuse before anything is written, a
 * service's idempotency key, the subject permission, reading a run and its result, the
 * runs a service credential started answering to that credential alone, cancelling and
 * resuming, the operator prep every start runs, and how many API runs Home holds at once.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { openAccess } from "@crewhaus/access-control";
import { IDEMPOTENT_REPLAYED_HEADER, mintId, mintRunId } from "@crewhaus/control-contract";
import { makeSeal } from "@crewhaus/control-contract/http";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import { append, controlPaths, foldStates, readPage, runsLedger } from "@crewhaus/control-records";
import {
  READ_CAPS,
  projectOnce,
  reconcileRunCreate,
  recordRunSensitivity,
} from "@crewhaus/control-service";
import {
  createPendingApprovalStore,
  foldReadOnly,
  generateApprovalId,
  hashApprovalInput,
} from "@crewhaus/session-store";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { NEWEST_FOLD_LINES, RUN_LOOKUP_LINES, servedRun } from "./runs";

let home: V1Home;

beforeAll(async () => {
  // Its fake jobs never exit, so the default caps would fill; the cap tests boot their own.
  home = await v1Home({
    apiRunLimits: { perHome: Number.MAX_SAFE_INTEGER, perHarness: Number.MAX_SAFE_INTEGER },
  });
}, 60_000);

afterAll(async () => {
  await home?.t.stop();
});

const errorOf = (body: Record<string, unknown>) => body["error"] as Record<string, unknown>;

/** Every row of a harness's run ledger, oldest first. */
function rowsOf(dir: string): Record<string, unknown>[] {
  return readPage(runsLedger(dir), { limit: 1000 })
    .items.map((item) => ({ ...item.record }))
    .reverse();
}

/** A harness with its own `crewhaus` on hand, so a cli job plans without one on PATH. */
async function cliHarness(name: string) {
  const h = await home.harness(name);
  const bin = join(h.dir, "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "crewhaus"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "crewhaus"), 0o755);
  return h;
}

/** A compiled bundle stamped by `compiledWith`. */
function stamp(dir: string, entry: string, compiledWith: string): void {
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "dist", entry), "// bundle\n");
  writeFileSync(
    join(dir, "dist", "package.json"),
    JSON.stringify({ name: "crewhaus-compiled-bundle", crewhaus: { specHash: "x", compiledWith } }),
  );
}

const spawnedSince = (before: number) => (home.t.ops?.children ?? []).slice(before);

/** A harness's `preSpawn` hook, which a start runs before its job (an empty object: none). */
function hookOf(dir: string, preSpawn?: readonly string[]): void {
  mkdirSync(join(dir, ".crewhaus"), { recursive: true });
  writeFileSync(
    join(dir, ".crewhaus", "settings.json"),
    JSON.stringify(preSpawn === undefined ? {} : { manager: { hooks: { preSpawn } } }),
  );
}

type Child = NonNullable<V1Home["t"]["ops"]>["children"][number];

/** How long a child is waited for: a tests' machine may be busy. The tests that wait declare more. */
const CHILD_WITHIN_MS = 20_000;

/** The first child spawned on `on` since `from` that `matches`, waited for by the clock. */
async function childWhere(
  on: V1Home,
  from: number,
  matches: (child: Child) => boolean,
): Promise<Child> {
  const until = performance.now() + CHILD_WITHIN_MS;
  for (;;) {
    const found = (on.t.ops?.children ?? []).slice(from).find(matches);
    if (found !== undefined) return found;
    if (performance.now() > until) throw new Error("no such child was spawned");
    await Bun.sleep(1);
  }
}

const isHook = (child: Child) => child.request.argv[0] === "/usr/bin/false";
const isJob = (child: Child) => child.request.argv[1] === "run";

/** The files saved under a harness's run inputs. */
function inputsIn(dir: string): string[] {
  const inputs = join(dir, controlPaths(dir).inputsDir);
  return existsSync(inputs) ? readdirSync(inputs).sort() : [];
}

/**
 * An API run parked as the runtime leaves one: the root's rows, its top-level loop's own
 * run (`parent` the root) that parked, the root closed parked, its input file, and the
 * request bound to the loop run. `queued` sets fields of the root's queued row.
 */
async function parkedRun(dir: string, queued: Record<string, unknown> = { by: "sys:reconcile" }) {
  const runId = mintRunId();
  const child = mintRunId();
  const at = new Date().toISOString();
  const ledger = runsLedger(dir);
  const execution = "run_00000000000000aa";
  const row = (id: string, state: string, more: Record<string, unknown> = {}) =>
    append(ledger, { id, state, at, trigger: { kind: "api" }, ...more });
  row(runId, "queued", queued);
  row(runId, "preparing", { execution });
  row(runId, "running", { execution });
  row(child, "running", {
    parent: runId,
    session: "sess_00000000000000cc",
    resumeScope: `run:${runId}`,
    execution,
  });
  row(child, "waiting-for-approval");
  row(runId, "waiting-for-approval", { execution });
  const inputs = join(dir, controlPaths(dir).inputsDir);
  mkdirSync(inputs, { recursive: true });
  writeFileSync(join(inputs, `${runId}.json`), JSON.stringify({ v: 1, run: runId, input: "x" }), {
    mode: 0o600,
  });
  const approval = generateApprovalId();
  const store = createPendingApprovalStore({ rootDir: join(dir, ".crewhaus", "sessions") });
  await store.persist({
    id: approval,
    toolName: "Bash",
    inputHash: hashApprovalInput("Bash", { command: "ls" }),
    runId: child,
    sessionId: "sess_00000000000000cc",
    surface: "single-turn",
    createdAt: at,
    binding: { runId: child, resumeScope: `run:${runId}` },
  } as Parameters<typeof store.persist>[0]);
  return { runId, child, approval, store };
}

/** A parked API run whose decision is made: only a start stands between it and running again. */
async function decidedRun(dir: string, queued?: Record<string, unknown>) {
  const parked = await parkedRun(dir, queued);
  await parked.store.resolve(parked.approval, "grant", "owner");
  return parked;
}

const newestState = (dir: string, runId: string) => {
  const fold = foldStates(runsLedger(dir));
  return fold.ok ? fold.objects.get(runId)?.state : "unreadable";
};

describe("starting a run", () => {
  test("a cli run: 202, a 0600 record with the subject, a queued row naming who and the receipt, and a closed-vocabulary spawn", async () => {
    const h = await cliHarness("cli-start");
    // Naming who a run serves is its own permission.
    const minted = await openAccess(home.t.hangarRoot).mintServiceToken(
      { principal: home.owner },
      {
        service: "asserter",
        permissions: ["h.run.submit"],
        harnesses: [h.id],
        subjectAssert: true,
      },
    );
    if (!minted.ok) throw new Error(minted.reason);
    const svc = { secret: minted.result.secret };
    const before = home.t.ops?.children.length ?? 0;
    const input = ["Summarise", "the", "quarterly", "report."].join(" ");
    const res = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { input, subject: "customer-7" },
      secret: svc.secret,
      headers: { "Idempotency-Key": "cli-1" },
    });
    expect(res.status).toBe(202);
    const run = res.body["run"] as Record<string, unknown>;
    const receipt = res.body["receipt"] as Record<string, unknown>;
    const runId = String(run["id"]);
    expect(run).toMatchObject({ state: "queued", trigger: { kind: "api" }, harness: h.id });
    const file = join(h.dir, controlPaths(h.dir).inputsDir, `${runId}.json`);
    // Windows reports 0666 for any writable file, so 0600 is a POSIX claim; owner
    // read+write is what remains assertable there.
    if (process.platform === "win32") expect(statSync(file).mode & 0o600).toBe(0o600);
    else expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      v: 1,
      run: runId,
      input,
      subject: "customer-7",
    });
    const queued = rowsOf(h.dir).find((row) => row["id"] === runId && row["state"] === "queued");
    expect(queued?.["cmd"]).toBe(receipt["id"]);
    expect(queued?.["by"]).toBe(receipt["actor"]);
    const [child] = spawnedSince(before);
    expect(child?.request.argv).toEqual([
      join(h.dir, "node_modules", ".bin", "crewhaus"),
      "run",
      join(h.dir, "crewhaus.yaml"),
      "--input-file",
      file,
    ]);
    expect(child?.request.env["CREWHAUS_INPUT_ORIGIN"]).toBe("api");
    expect(child?.request.env["CREWHAUS_RUN_ID"]).toBe(runId);
    expect(JSON.stringify(child?.request.argv)).not.toContain("quarterly");
    expect(JSON.stringify(child?.request.env)).not.toContain("quarterly");
    expect(JSON.stringify(rowsOf(h.dir))).not.toContain("customer-7");
  });

  test("a crew run reads a text file on stdin; one stamped 0.8.2 is refused with `crewhaus compile`", async () => {
    const h = await home.harness("crew-start", { target: "crew" });
    stamp(h.dir, "daemon.ts", "0.8.2");
    const old = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { input: "Brief." },
    });
    expect(old.status).toBe(501);
    expect(errorOf(old.body)).toMatchObject({ code: "unsupported", verb: "crewhaus compile" });
    expect(rowsOf(h.dir)).toEqual([]);
    stamp(h.dir, "daemon.ts", "0.9.0");
    const before = home.t.ops?.children.length ?? 0;
    const res = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { input: "Brief." },
    });
    expect(res.status).toBe(202);
    const runId = String((res.body["run"] as Record<string, unknown>)["id"]);
    const [child] = spawnedSince(before);
    expect(child?.request.stdinFile).toBe(
      join(h.dir, controlPaths(h.dir).inputsDir, `${runId}.txt`),
    );
  });

  test("a channel or pipeline harness: 501 unsupported_by_shape, and no receipt", async () => {
    for (const target of ["channel", "pipeline"]) {
      const h = await home.harness(`${target}-start`, { target });
      const res = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
        body: { input: "x" },
      });
      expect(`${target} ${res.status}`).toBe(`${target} 501`);
      expect(errorOf(res.body)["reason"]).toBe("unsupported_by_shape");
      const commands = await home.call("GET", `/api/v1/harnesses/${h.id}/commands`);
      expect(commands.body["items"]).toEqual([]);
    }
  });

  test("a managed harness with no daemon: reject is 503 and writes nothing; queue records it for tenant home, settled by its reconciler", async () => {
    const h = await home.harness("managed-start", { target: "managed" });
    stamp(h.dir, "daemon.ts", "0.9.0");
    const rejected = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { input: "x" },
    });
    expect(rejected.status).toBe(503);
    expect(errorOf(rejected.body)).toMatchObject({
      code: "unavailable",
      reason: "executor_offline",
    });
    expect(rowsOf(h.dir)).toEqual([]);
    const queued = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { input: "x", admission: "queue" },
    });
    expect(queued.status).toBe(202);
    const receipt = queued.body["receipt"] as Record<string, unknown>;
    const runId = String((queued.body["run"] as Record<string, unknown>)["id"]);
    expect(rowsOf(h.dir)).toEqual([
      expect.objectContaining({ id: runId, state: "queued", tenant: "home", cmd: receipt["id"] }),
    ]);
    expect(existsSync(join(h.dir, controlPaths(h.dir).inputsDir, `${runId}.json`))).toBe(true);
    const seen = await reconcileRunCreate(receipt as never, {
      harnessDir: h.dir,
      probe: { isAlive: () => true, startTimeMs: () => undefined },
      now: Date.now,
    });
    expect(seen).toBe("done");
  });

  test("a managed harness stamped 0.8.2 with no daemon: queue is 501 with `crewhaus compile`, and nothing is written", async () => {
    const h = await home.harness("managed-old", { target: "managed" });
    stamp(h.dir, "daemon.ts", "0.8.2");
    const res = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { input: "x", admission: "queue" },
    });
    expect(res.status).toBe(501);
    expect(errorOf(res.body)).toMatchObject({ code: "unsupported", verb: "crewhaus compile" });
    expect(rowsOf(h.dir)).toEqual([]);
    expect(existsSync(join(h.dir, controlPaths(h.dir).inputsDir))).toBe(false);
    const commands = await home.call("GET", `/api/v1/harnesses/${h.id}/commands`);
    expect(commands.body["items"]).toEqual([]);
    const caps = await home.call("GET", `/api/v1/harnesses/${h.id}/capabilities`);
    expect(caps.status).toBe(200);
    expect(JSON.stringify(caps.body)).toContain("crewhaus compile");
  });

  test("paused and disabled are 503 before anything is written; an unknown work item is 404", async () => {
    const h = await cliHarness("paused-start");
    await home.call("POST", `/api/v1/harnesses/${h.id}/controls/pause`, { body: {} });
    const paused = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { input: "x" },
    });
    expect(paused.status).toBe(503);
    expect(errorOf(paused.body)["code"]).toBe("paused");
    await home.call("POST", `/api/v1/harnesses/${h.id}/controls/resume`, { body: {} });
    await home.call("POST", `/api/v1/harnesses/${h.id}/controls/disable`, { body: {} });
    const disabled = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { input: "x" },
    });
    expect(disabled.status).toBe(503);
    expect(errorOf(disabled.body)["code"]).toBe("disabled");
    await home.call("POST", `/api/v1/harnesses/${h.id}/controls/enable`, { body: {} });
    const work = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { input: "x", work: `${h.id}/work/wi_01m76e6f05hp514w9j4v3qymka` },
    });
    expect(work.status).toBe(404);
    expect(errorOf(work.body)["reason"]).toBe("work_unknown");
    expect(rowsOf(h.dir)).toEqual([]);
  });
});

describe("a service starting runs", () => {
  test("no Idempotency-Key is 400; the same key twice is one run, answered as a replay", async () => {
    const h = await cliHarness("service-start");
    const svc = await home.service("starter", [h.id], { permissions: ["h.run.submit"] });
    const none = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { input: "x" },
      secret: svc.secret,
    });
    expect(none.status).toBe(400);
    expect(errorOf(none.body)["reason"]).toBe("idempotency_required");
    const send = () =>
      home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
        body: { input: "x" },
        secret: svc.secret,
        headers: { "Idempotency-Key": "order-1" },
      });
    const first = await send();
    expect(first.status).toBe(202);
    const second = await send();
    expect(second.status).toBe(202);
    expect(second.headers.get(IDEMPOTENT_REPLAYED_HEADER)).toBe("true");
    const id = (res: typeof first) =>
      (res.body["run"] as Record<string, unknown> | undefined)?.["id"];
    expect(id(second)).toBe(id(first));
    expect(rowsOf(h.dir).filter((row) => row["state"] === "queued")).toHaveLength(1);
    // Paused now, a retry is still told the run it started, not refused.
    await home.call("POST", `/api/v1/harnesses/${h.id}/controls/pause`, { body: {} });
    const paused = await send();
    expect(paused.status).toBe(202);
    expect(paused.headers.get(IDEMPOTENT_REPLAYED_HEADER)).toBe("true");
    expect(id(paused)).toBe(id(first));
    // A fresh key is refused as paused.
    const fresh = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { input: "x" },
      secret: svc.secret,
      headers: { "Idempotency-Key": "order-2" },
    });
    expect(fresh.status).toBe(503);
    expect(errorOf(fresh.body)["code"]).toBe("paused");
    await home.call("POST", `/api/v1/harnesses/${h.id}/controls/resume`, { body: {} });
  });

  test("a cancel retried after it succeeded is answered with its receipt, not run_ended", async () => {
    const h = await cliHarness("service-cancel-retry");
    const elsewhere = await home.harness("service-cancel-elsewhere");
    // It cancels the run it started, whatever else it holds.
    const svc = await home.service("canceller", [elsewhere.id], { permissions: ["h.run.submit"] });
    const runId = mintRunId();
    append(runsLedger(h.dir), {
      id: runId,
      state: "queued",
      at: new Date().toISOString(),
      trigger: { kind: "api" },
      by: svc.principal,
      byCredential: svc.credential,
    });
    const cancel = () =>
      home.call("POST", `/api/v1/runs/${runId}/cancel`, {
        body: {},
        secret: svc.secret,
        headers: { "Idempotency-Key": "cancel-1" },
      });
    const first = await cancel();
    expect(first.status).toBe(200);
    const again = await cancel();
    expect(again.status).toBe(200);
    expect(again.headers.get(IDEMPOTENT_REPLAYED_HEADER)).toBe("true");
    expect((again.body["receipt"] as Record<string, unknown>)["id"]).toBe(
      (first.body["receipt"] as Record<string, unknown>)["id"],
    );
  });

  test("a subject without h.subject.assert is 403", async () => {
    const h = await cliHarness("subject-start");
    const svc = await home.service("no-subject", [h.id], { permissions: ["h.run.submit"] });
    const res = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { input: "x", subject: "customer-7" },
      secret: svc.secret,
      headers: { "Idempotency-Key": "s-1" },
    });
    expect(res.status).toBe(403);
    expect(errorOf(res.body)["needs"]).toBe("h.subject.assert");
  });

  test("a service reads, lists and cancels the runs it started, even where it reads nothing else", async () => {
    const h = await cliHarness("own-runs");
    const elsewhere = await home.harness("own-runs-elsewhere");
    // Its token covers another harness only: what it may do here is what it started.
    const svc = await home.service("own", [elsewhere.id], { permissions: ["h.run.submit"] });
    const ledger = runsLedger(h.dir);
    const [mineId, theirsId, unnamedId] = [mintRunId(), mintRunId(), mintRunId()];
    const at = new Date().toISOString();
    append(ledger, {
      id: mineId,
      state: "queued",
      at,
      trigger: { kind: "api" },
      by: svc.principal,
      byCredential: svc.credential,
    });
    // Its own principal, but no credential named: nothing grants it.
    append(ledger, {
      id: unnamedId,
      state: "queued",
      at,
      trigger: { kind: "api" },
      by: svc.principal,
    });
    append(ledger, {
      id: theirsId,
      state: "queued",
      at,
      trigger: { kind: "api" },
      by: "sys:reconcile",
    });
    const listed = await home.call("GET", `/api/v1/harnesses/${h.id}/runs`, { secret: svc.secret });
    expect(listed.status).toBe(200);
    expect((listed.body["items"] as { id: string }[]).map((r) => r.id)).toEqual([mineId]);
    expect((await home.call("GET", `/api/v1/runs/${mineId}`, { secret: svc.secret })).status).toBe(
      200,
    );
    expect(
      (await home.call("GET", `/api/v1/runs/${theirsId}`, { secret: svc.secret })).status,
    ).toBe(403);
    expect(
      (await home.call("GET", `/api/v1/runs/${unnamedId}`, { secret: svc.secret })).status,
    ).toBe(403);
    const cancel = await home.call("POST", `/api/v1/runs/${mineId}/cancel`, {
      body: {},
      secret: svc.secret,
    });
    expect(cancel.status).toBe(200);
    const all = await home.call("GET", `/api/v1/harnesses/${h.id}/runs`);
    expect((all.body["items"] as { id: string }[]).map((r) => r.id).sort()).toEqual(
      [mineId, theirsId, unnamedId].sort(),
    );
  });

  test("a service that started no run on a harness it may not read is refused its runs as for a harness this Home does not have", async () => {
    const h = await home.harness("not-mine");
    const elsewhere = await home.harness("not-mine-elsewhere");
    const svc = await home.service("stranger", [elsewhere.id], { permissions: ["h.run.submit"] });
    append(runsLedger(h.dir), {
      id: mintRunId(),
      state: "queued",
      at: new Date().toISOString(),
      trigger: { kind: "api" },
      by: "sys:reconcile",
    });
    const registered = await home.call("GET", `/api/v1/harnesses/${h.id}/runs`, {
      secret: svc.secret,
    });
    const absent = await home.call("GET", "/api/v1/harnesses/no-such-harness/runs", {
      secret: svc.secret,
    });
    expect(registered.status).toBe(403);
    expect(absent.status).toBe(registered.status);
    const shape = (res: typeof registered) => {
      const { code, reason } = errorOf(res.body);
      return { code, reason };
    };
    expect(shape(registered)).toEqual(shape(absent));
  });
});

describe("a list serves each run as it stands now", () => {
  /** Each run's newest ledger row, by id. */
  function newestStates(dir: string): Map<string, unknown> {
    const out = new Map<string, unknown>();
    for (const item of readPage(runsLedger(dir), { limit: 1000 }).items) {
      const id = String(item.record["id"]);
      if (!out.has(id)) out.set(id, item.record["state"]);
    }
    return out;
  }

  async function pages(h: { id: string }) {
    const first = await home.call("GET", `/api/v1/harnesses/${h.id}/runs?limit=1`);
    expect(first.status).toBe(200);
    const second = await home.call(
      "GET",
      `/api/v1/harnesses/${h.id}/runs?limit=1&cursor=${String(first.body["next"])}`,
    );
    expect(second.status).toBe(200);
    return { first: first.body, second: second.body };
  }

  test("a run whose newest row is newer than the page's cursor is served at that row, from the read model or the whole ledger", async () => {
    const h = await home.harness("list-newest");
    const [a, b] = [mintRunId(), mintRunId()];
    const row = (id: string, state: string) =>
      append(runsLedger(h.dir), {
        id,
        state,
        at: new Date().toISOString(),
        trigger: { kind: "api" },
      });
    row(b, "running"); // B enters
    row(a, "queued"); // A enters, newest
    row(b, "cancelled"); // B ends: newer than page 1's cursor
    const check = async (freshness: string, ended: string) => {
      const { first, second } = await pages(h);
      const one = first["items"] as Record<string, unknown>[];
      const two = second["items"] as Record<string, unknown>[];
      expect(one.map((r) => [r["id"], r["state"]])).toEqual([[a, "queued"]]);
      expect(two.map((r) => [r["id"], r["state"]])).toEqual([[b, ended]]);
      expect([first["freshness"], second["freshness"]]).toEqual([freshness, freshness]);
      expect(typeof second["asOf"]).toBe("string");
      const newest = newestStates(h.dir);
      for (const item of [...one, ...two]) {
        expect([item["id"], item["state"]]).toEqual([item["id"], newest.get(String(item["id"]))]);
      }
    };
    // With the read models projected; B's end then lands past what they saw.
    await projectOnce({
      hangarRoot: home.t.hangarRoot,
      harnesses: [{ id: h.id, dir: h.dir }],
      now: Date.now(),
    });
    await check("projection", "cancelled");
    // A row the read model has not seen yet: the read catches up past its cursor.
    row(b, "interrupted");
    await check("projection", "interrupted");
    // With no read model at all: the whole ledger, from its end.
    rmSync(join(home.t.hangarRoot, "cache", "index"), { recursive: true, force: true });
    await check("direct-fold", "interrupted");
    expect(existsSync(join(home.t.hangarRoot, "cache", "index"))).toBe(false);
  });

  test("a fold that stops at its cap says so", async () => {
    const h = await home.harness("list-capped");
    const old = mintRunId();
    append(runsLedger(h.dir), { id: old, state: "running", at: new Date().toISOString() });
    // More newer lines than the fold reads, and none of them is a run's entry.
    const lines = Array.from({ length: NEWEST_FOLD_LINES + 5 }, () =>
      JSON.stringify({ id: mintRunId(), state: "succeeded", at: "2026-11-14T00:00:00.000Z" }),
    ).join("\n");
    appendFileSync(join(h.dir, controlPaths(h.dir).runsDir, "000001.jsonl"), `${lines}\n`);
    const res = await home.call("GET", `/api/v1/harnesses/${h.id}/runs`);
    expect((res.body["items"] as Record<string, unknown>[]).map((r) => r["id"])).toEqual([old]);
    expect(res.body["truncated"]).toEqual({
      reason: "fold_capped",
      verb: `crewhaus runs list --harness ${h.id}`,
    });
  }, 20_000); // twenty thousand ledger lines read twice; slow on a loaded runner
});

describe("reading a run and its result", () => {
  function plant(dir: string, row: Record<string, unknown>): void {
    const written = append(runsLedger(dir), {
      at: new Date().toISOString(),
      trigger: { kind: "api" },
      ...row,
    });
    if (!written.ok) throw new Error(written.reason);
  }

  test("get is the folded run; result is its state, how it ended and an absolute inspection link", async () => {
    const h = await home.harness("read-runs");
    const runId = mintRunId();
    plant(h.dir, { id: runId, state: "running", session: "sess_00000000000000aa" });
    plant(h.dir, { id: runId, state: "succeeded" });
    const got = await home.call("GET", `/api/v1/runs/${runId}`);
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ id: runId, state: "succeeded", harness: h.id });
    const result = await home.call("GET", `/api/v1/runs/${runId}/result`);
    expect(result.body).toMatchObject({
      run: runId,
      state: "succeeded",
      sensitivity: "internal",
      outputRef: `${h.id}/session/sess_00000000000000aa`,
      inspectionUrl: `${home.t.server.url}/#/i/${h.id}/run/${runId}`,
    });
    expect("cost" in result.body).toBe(false);
    const hinted = await home.call("GET", `/api/v1/runs/${runId}?harness=${h.id}`);
    expect(hinted.status).toBe(200);
    expect((await home.call("GET", `/api/v1/runs/${mintRunId()}`)).status).toBe(404);
  });

  test("a run whose records name a person's records hides its content", async () => {
    const h = await home.harness("people-runs");
    const runId = mintRunId();
    plant(h.dir, { id: runId, state: "running", session: "sess_00000000000000bb" });
    plant(h.dir, {
      id: runId,
      state: "succeeded",
      peopleProjection: [`home/person/${mintId("psn")}`],
    });
    const result = await home.call("GET", `/api/v1/runs/${runId}/result`);
    expect(result.body).toMatchObject({ sensitivity: "people", hidden: ["people"] });
    expect("outputRef" in result.body).toBe(false);
  });
});

describe("cancelling and resuming", () => {
  test("a pending park is 409 to resume; once decided it is started again under the same run", async () => {
    const h = await cliHarness("resume-run");
    const { runId, approval, store } = await parkedRun(h.dir);
    const pending = await home.call("POST", `/api/v1/runs/${runId}/resume`, { body: {} });
    expect(pending.status).toBe(409);
    expect(errorOf(pending.body)["reason"]).toBe("decision_pending");
    await store.resolve(approval, "grant", "owner");
    const before = home.t.ops?.children.length ?? 0;
    const resumed = await home.call("POST", `/api/v1/runs/${runId}/resume`, { body: {} });
    expect(resumed.status).toBe(200);
    const [child] = spawnedSince(before);
    expect(child?.request.env["CREWHAUS_RUN_ID"]).toBe(runId);
    const fold = foldStates(runsLedger(h.dir));
    expect(fold.ok ? fold.objects.get(runId)?.state : "").toBe("preparing");
  });

  test("cancelling a parked run withdraws what it waits on; an ended one is 409", async () => {
    const h = await cliHarness("cancel-run");
    const { runId, child, approval } = await parkedRun(h.dir);
    const cancelled = await home.call("POST", `/api/v1/runs/${runId}/cancel`, { body: {} });
    expect(cancelled.status).toBe(200);
    expect((cancelled.body["receipt"] as Record<string, unknown>)["state"]).toBe("succeeded");
    const record = foldReadOnly(join(h.dir, ".crewhaus", "sessions")).records.find(
      (r) => r.id === approval,
    );
    expect(record?.supersededBy).toBe(runId);
    const fold = foldStates(runsLedger(h.dir));
    expect(fold.ok ? fold.objects.get(child)?.state : "").toBe("cancelled");
    const again = await home.call("POST", `/api/v1/runs/${runId}/cancel`, { body: {} });
    expect(again.status).toBe(409);
    expect(errorOf(again.body)["reason"]).toBe("run_ended");
  });
});

describe("a run answers to the credential that started it", () => {
  /** The four run operations a service may be refused, each with its own key. */
  const fourCalls = (runId: string, harness: string, secret: string) => [
    () => home.call("GET", `/api/v1/runs/${runId}`, { secret }),
    () => home.call("GET", `/api/v1/harnesses/${harness}/runs`, { secret }),
    () =>
      home.call("POST", `/api/v1/runs/${runId}/cancel`, {
        body: {},
        secret,
        headers: { "Idempotency-Key": `cancel-${mintRunId()}` },
      }),
    () =>
      home.call("POST", `/api/v1/runs/${runId}/resume`, {
        body: {},
        secret,
        headers: { "Idempotency-Key": `resume-${mintRunId()}` },
      }),
  ];

  test("a second token of the same service is refused the run its first token started, and nothing is written or spawned", async () => {
    const h = await cliHarness("cred-owner");
    const elsewhere = await home.harness("cred-owner-elsewhere");
    const first = await home.service("owner-svc", [h.id], { permissions: ["h.run.submit"] });
    const created = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { input: "x" },
      secret: first.secret,
      headers: { "Idempotency-Key": "cred-owner-1" },
    });
    expect(created.status).toBe(202);
    const served = created.body["run"] as Record<string, unknown>;
    const runId = String(served["id"]);
    expect("byCredential" in served).toBe(false);
    const queued = rowsOf(h.dir).find((row) => row["id"] === runId && row["state"] === "queued");
    expect(queued).toMatchObject({ by: first.principal, byCredential: first.credential });
    const got = await home.call("GET", `/api/v1/runs/${runId}`, { secret: first.secret });
    expect(got.status).toBe(200);
    expect("byCredential" in got.body).toBe(false);
    const listed = await home.call("GET", `/api/v1/harnesses/${h.id}/runs`, {
      secret: first.secret,
    });
    expect((listed.body["items"] as { id: string }[]).map((r) => r.id)).toEqual([runId]);
    expect(JSON.stringify(listed.body)).not.toContain("byCredential");

    const second = await home.service("owner-svc", [elsewhere.id]);
    expect(second.principal).toBe(first.principal);
    expect(second.credential).not.toBe(first.credential);
    const rows = rowsOf(h.dir).length;
    const before = home.t.ops?.children.length ?? 0;
    const statuses: number[] = [];
    for (const call of fourCalls(runId, h.id, second.secret)) statuses.push((await call()).status);
    expect(statuses).toEqual([403, 403, 403, 403]);
    expect(rowsOf(h.dir)).toHaveLength(rows);
    expect(spawnedSince(before)).toEqual([]);
    expect(newestState(h.dir, runId)).toBe("preparing");
  });

  test("once the starting token is revoked, no token of the service acts on its run", async () => {
    const h = await cliHarness("cred-revoked");
    const elsewhere = await home.harness("cred-revoked-elsewhere");
    const first = await home.service("revoked-svc", [h.id], { permissions: ["h.run.submit"] });
    const created = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { input: "x" },
      secret: first.secret,
      headers: { "Idempotency-Key": "cred-revoked-1" },
    });
    expect(created.status).toBe(202);
    const runId = String((created.body["run"] as Record<string, unknown>)["id"]);
    const second = await home.service("revoked-svc", [elsewhere.id]);
    const revoked = await openAccess(home.t.hangarRoot).revoke(
      { principal: home.owner },
      first.credential,
    );
    expect(revoked.ok).toBe(true);
    const third = await home.service("revoked-svc", [elsewhere.id], {
      permissions: ["h.run.submit"],
    });
    expect(third.principal).toBe(first.principal);
    const before = home.t.ops?.children.length ?? 0;
    for (const token of [second, third]) {
      const statuses: number[] = [];
      for (const call of fourCalls(runId, h.id, token.secret)) {
        statuses.push((await call()).status);
      }
      expect(statuses).toEqual([403, 403, 403, 403]);
    }
    // The revoked secret is refused at authentication.
    const statuses: number[] = [];
    for (const call of fourCalls(runId, h.id, first.secret)) statuses.push((await call()).status);
    expect(statuses).toEqual([401, 401, 401, 401]);
    expect(spawnedSince(before)).toEqual([]);
  });

  test("the starting credential reads, lists and cancels its run, but resumes it only while it may submit runs there", async () => {
    const h = await cliHarness("cred-no-submit");
    const elsewhere = await home.harness("cred-no-submit-elsewhere");
    const token = await home.service("no-submit-svc", [elsewhere.id]);
    const queued = { by: token.principal, byCredential: token.credential };
    const toResume = await decidedRun(h.dir, queued);
    const toCancel = await parkedRun(h.dir, queued);
    const got = await home.call("GET", `/api/v1/runs/${toResume.runId}`, { secret: token.secret });
    expect(got.status).toBe(200);
    const listed = await home.call("GET", `/api/v1/harnesses/${h.id}/runs`, {
      secret: token.secret,
    });
    expect(listed.status).toBe(200);
    expect((listed.body["items"] as { id: string }[]).map((r) => r.id).sort()).toEqual(
      [toResume.runId, toCancel.runId].sort(),
    );
    const before = home.t.ops?.children.length ?? 0;
    const resumed = await home.call("POST", `/api/v1/runs/${toResume.runId}/resume`, {
      body: {},
      secret: token.secret,
      headers: { "Idempotency-Key": "no-submit-resume" },
    });
    expect(resumed.status).toBe(403);
    expect(errorOf(resumed.body)["needs"]).toBe("h.run.submit");
    expect(spawnedSince(before)).toEqual([]);
    expect(newestState(h.dir, toResume.runId)).toBe("waiting-for-approval");
    const cancelled = await home.call("POST", `/api/v1/runs/${toCancel.runId}/cancel`, {
      body: {},
      secret: token.secret,
      headers: { "Idempotency-Key": "no-submit-cancel" },
    });
    expect(cancelled.status).toBe(200);
    expect((cancelled.body["receipt"] as Record<string, unknown>)["state"]).toBe("succeeded");
  });
});

describe("every API start runs the harness's operator prep", () => {
  test("a create whose preSpawn hook refuses runs only the hook, fails its receipt, and withdraws the run and its input", async () => {
    const h = await cliHarness("prep-create");
    hookOf(h.dir, ["/usr/bin/false"]);
    const before = home.t.ops?.children.length ?? 0;
    const pending = home.call("POST", `/api/v1/harnesses/${h.id}/runs`, { body: { input: "x" } });
    const hook = await childWhere(home, before, isHook);
    hook.exit(1);
    const res = await pending;
    expect(res.status).toBe(503);
    expect(errorOf(res.body)["reason"]).toBe("not_started");
    const spawned = spawnedSince(before);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.request.argv).toEqual(["/usr/bin/false"]);
    const commands = await home.call("GET", `/api/v1/harnesses/${h.id}/commands`);
    expect((commands.body["items"] as Record<string, unknown>[]).map((c) => c["state"])).toEqual([
      "failed",
    ]);
    const runId = String(rowsOf(h.dir).find((row) => row["state"] === "queued")?.["id"]);
    expect(rowsOf(h.dir).at(-1)).toMatchObject({
      id: runId,
      state: "cancelled",
      reason: "not-started",
    });
    expect(inputsIn(h.dir)).toEqual([]);
    // With no hook, the next create starts its job.
    hookOf(h.dir);
    const next = home.t.ops?.children.length ?? 0;
    const started = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { input: "x" },
    });
    expect(started.status).toBe(202);
    expect(spawnedSince(next).filter(isJob)).toHaveLength(1);
  }, 30_000); // waits for a child

  test("a resume whose preSpawn hook refuses runs only the hook, fails its receipt, and leaves the run parked", async () => {
    const h = await cliHarness("prep-resume");
    hookOf(h.dir, ["/usr/bin/false"]);
    const { runId } = await decidedRun(h.dir);
    const before = home.t.ops?.children.length ?? 0;
    const pending = home.call("POST", `/api/v1/runs/${runId}/resume`, { body: {} });
    const hook = await childWhere(home, before, isHook);
    hook.exit(1);
    const res = await pending;
    expect((res.body["receipt"] as Record<string, unknown>)["state"]).toBe("failed");
    expect(spawnedSince(before)).toHaveLength(1);
    expect(spawnedSince(before)[0]?.request.argv).toEqual(["/usr/bin/false"]);
    expect(newestState(h.dir, runId)).toBe("waiting-for-approval");
    expect(inputsIn(h.dir)).toEqual([`${runId}.json`]);
  }, 30_000); // waits for a child
});

describe("Home holds a bounded number of API runs at once", () => {
  // Each test boots a Home of its own, so the shared one's live runs do not count.
  test("a harness's fourth live run, and a resume past the cap, are refused busy before anything is written; one exit makes room", async () => {
    const own = await v1Home();
    try {
      const make = async (name: string) => {
        const h = await own.harness(name);
        const bin = join(h.dir, "node_modules", ".bin");
        mkdirSync(bin, { recursive: true });
        writeFileSync(join(bin, "crewhaus"), "#!/bin/sh\nexit 0\n");
        chmodSync(join(bin, "crewhaus"), 0o755);
        return h;
      };
      const h = await make("cap-harness");
      const create = () =>
        own.call("POST", `/api/v1/harnesses/${h.id}/runs`, { body: { input: "x" } });
      for (let i = 0; i < 3; i += 1) expect((await create()).status).toBe(202);
      const parked = await decidedRun(h.dir);
      const receipts = async () =>
        ((await own.call("GET", `/api/v1/harnesses/${h.id}/commands`)).body["items"] as unknown[])
          .length;
      const rows = rowsOf(h.dir).length;
      const inputs = inputsIn(h.dir);
      const children = own.t.ops?.children.length ?? 0;
      const commands = await receipts();
      const busy = await create();
      expect(busy.status).toBe(503);
      expect(busy.headers.get("retry-after")).toBe("10");
      expect(errorOf(busy.body)).toMatchObject({
        code: "unavailable",
        reason: "busy",
        retryAfterMs: 10_000,
      });
      const resumed = await own.call("POST", `/api/v1/runs/${parked.runId}/resume`, { body: {} });
      expect(resumed.status).toBe(503);
      expect(errorOf(resumed.body)).toMatchObject({ code: "unavailable", reason: "busy" });
      expect(rowsOf(h.dir)).toHaveLength(rows);
      expect(inputsIn(h.dir)).toEqual(inputs);
      expect(own.t.ops?.children.length).toBe(children);
      expect(await receipts()).toBe(commands);
      // One job exits: its supervisor lets go of it, and the next create is taken.
      own.t.ops?.children.find(isJob)?.exit(0);
      let tries = 0;
      let next = await create();
      while (next.status === 503 && tries < 200) {
        tries += 1;
        await Bun.sleep(0);
        next = await create();
      }
      expect(next.status).toBe(202);
    } finally {
      await own.t.stop();
    }
  }, 30_000); // boots a Home of its own

  test("Home's own cap counts every harness's live runs", async () => {
    const own = await v1Home({ apiRunLimits: { perHome: 2 } });
    try {
      const statuses: number[] = [];
      for (const name of ["home-cap-1", "home-cap-2", "home-cap-3"]) {
        const h = await own.harness(name);
        const bin = join(h.dir, "node_modules", ".bin");
        mkdirSync(bin, { recursive: true });
        writeFileSync(join(bin, "crewhaus"), "#!/bin/sh\nexit 0\n");
        chmodSync(join(bin, "crewhaus"), 0o755);
        const res = await own.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
          body: { input: "x" },
        });
        statuses.push(res.status);
        if (res.status === 503) {
          expect(errorOf(res.body)).toMatchObject({ reason: "busy" });
          expect(String(errorOf(res.body)["message"])).toStartWith("Home is already running");
          expect(inputsIn(h.dir)).toEqual([]);
        }
      }
      expect(statuses).toEqual([202, 202, 503]);
    } finally {
      await own.t.stop();
    }
  }, 30_000); // boots a Home of its own

  test("a queued run cancelled while it waits for its turn gives up its place at once and runs no hook", async () => {
    const own = await v1Home({ apiRunLimits: { perHarness: 2 } });
    try {
      const h = await own.harness("cancel-in-chain");
      const bin = join(h.dir, "node_modules", ".bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "crewhaus"), "#!/bin/sh\nexit 0\n");
      chmodSync(join(bin, "crewhaus"), 0o755);
      hookOf(h.dir, ["/usr/bin/false"]);
      const create = () =>
        own.call("POST", `/api/v1/harnesses/${h.id}/runs`, { body: { input: "x" } });
      const hooks = () => (own.t.ops?.children ?? []).filter(isHook);
      // The first start's hook holds the harness's turn; the second waits behind it.
      const first = create();
      const firstHook = await childWhere(own, 0, isHook);
      const waiting = create();
      let waitingRun: string | undefined;
      for (let tick = 0; tick < 5000 && waitingRun === undefined; tick += 1) {
        const ids = [...new Set(rowsOf(h.dir).map((row) => String(row["id"])))];
        if (ids.length === 2) waitingRun = ids[1];
        else await Bun.sleep(0);
      }
      if (waitingRun === undefined) throw new Error("the second run was never queued");
      const cancelled = await own.call("POST", `/api/v1/runs/${waitingRun}/cancel`, { body: {} });
      expect(cancelled.status).toBeLessThan(300);
      // Its place is free while the first hook still runs: a third create is admitted.
      const third = create();
      let admitted = false;
      for (let tick = 0; tick < 5000 && !admitted; tick += 1) {
        admitted = new Set(rowsOf(h.dir).map((row) => String(row["id"]))).size === 3;
        if (!admitted) await Bun.sleep(0);
      }
      expect(admitted).toBe(true);
      expect(hooks()).toEqual([firstHook]);
      firstHook.exit(0);
      expect((await first).status).toBe(202);
      expect((await waiting).status).toBe(503);
      const thirdHook = await childWhere(
        own,
        own.t.ops?.children.indexOf(firstHook) ?? 0,
        (c) => isHook(c) && c !== firstHook,
      );
      thirdHook.exit(0);
      expect((await third).status).toBe(202);
      // Two hooks ran, the first's and the third's: none for the cancelled run.
      expect(hooks()).toHaveLength(2);
      expect((own.t.ops?.children ?? []).filter(isJob)).toHaveLength(2);
    } finally {
      await own.t.stop();
    }
  }, 30_000); // boots a Home of its own

  test("two resumes of one parked run at once start one job", async () => {
    const h = await cliHarness("double-resume");
    const { runId } = await decidedRun(h.dir);
    const before = home.t.ops?.children.length ?? 0;
    const answers = await Promise.all([
      home.call("POST", `/api/v1/runs/${runId}/resume`, { body: {} }),
      home.call("POST", `/api/v1/runs/${runId}/resume`, { body: {} }),
    ]);
    expect(spawnedSince(before).filter(isJob)).toHaveLength(1);
    const states = answers
      .map((answer) => (answer.body["receipt"] as Record<string, unknown> | undefined)?.["state"])
      .sort();
    expect(states).toEqual(["failed", "succeeded"]);
  });
});

describe("retrying a run", () => {
  /** A managed harness with a run that ended `state`, its request kept or not. */
  async function endedRun(name: string, state: string, kept = true) {
    const h = await home.harness(name, { target: "managed" });
    stamp(h.dir, "daemon.ts", "0.9.0");
    const id = mintRunId();
    const at = new Date().toISOString();
    for (const row of [
      { state: "queued", tenant: "home", by: "sys:reconcile" },
      { state: "running", tenant: "home" },
      { state, tenant: "home" },
    ]) {
      append(runsLedger(h.dir), { id, at, trigger: { kind: "api" }, ...row });
    }
    if (kept) {
      const dir = join(h.dir, controlPaths(h.dir).inputsDir);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, `${id}.json`),
        `${JSON.stringify({ v: 1, run: id, input: "Brief." })}\n`,
      );
    }
    return { ...h, run: id };
  }
  const retry = (h: { id: string; run: string }, body: unknown = {}, secret?: string) =>
    home.call("POST", `/api/v1/runs/${h.run}/retry?harness=${h.id}`, {
      body,
      // A service names its retry, so a repeat is answered rather than retried again.
      ...(secret !== undefined ? { secret, headers: { "Idempotency-Key": `retry-${h.run}` } } : {}),
    });

  test("an interrupted run starts again once, linked by attemptOf; a second retry names the first", async () => {
    const h = await endedRun("retry-interrupted", "interrupted");
    const res = await retry(h);
    expect(res.status).toBe(202);
    const run = res.body["run"] as Record<string, unknown>;
    expect(run).toMatchObject({ state: "queued", attemptOf: h.run, harness: h.id });
    expect((res.body["receipt"] as Record<string, unknown>)["kind"]).toBe("runs.retry");
    // Its request was copied for the new run.
    expect(inputsIn(h.dir)).toContain(`${String(run["id"])}.json`);
    const again = await retry(h);
    expect(again.status).toBe(409);
    expect(errorOf(again.body)).toMatchObject({ code: "conflict", reason: "retry_claimed" });
    expect((errorOf(again.body)["details"] as Record<string, unknown>)["current"]).toBe(run["id"]);
    expect(rowsOf(h.dir).filter((row) => row["attemptOf"] === h.run)).toHaveLength(1);
  });

  test("runs.list serves a retry's attemptOf on the row it stands at, whatever its state", async () => {
    const h = await endedRun("retry-listed", "interrupted");
    const res = await retry(h);
    expect(res.status).toBe(202);
    const attempt = String((res.body["run"] as Record<string, unknown>)["id"]);
    const listed = async () => {
      const got = await home.call("GET", `/api/v1/harnesses/${h.id}/runs`);
      expect(got.status).toBe(200);
      const runList = (
        SCHEMAS as unknown as Record<string, { safeParse(v: unknown): { success: boolean } }>
      )["runList"];
      expect(runList?.safeParse(got.body).success).toBe(true);
      return (got.body["items"] as Array<Record<string, unknown>>).find((r) => r["id"] === attempt);
    };
    // The follower's later rows carry no link of their own.
    for (const state of ["running", "succeeded"]) {
      append(runsLedger(h.dir), {
        id: attempt,
        state,
        at: new Date().toISOString(),
        trigger: { kind: "api" },
        tenant: "home",
      });
      expect(await listed()).toMatchObject({ state, attemptOf: h.run });
    }
  });

  test("a run that finished, or whose request was not kept, is refused with what to do instead", async () => {
    const done = await endedRun("retry-succeeded", "succeeded");
    const finished = await retry(done);
    expect(finished.status).toBe(409);
    expect(errorOf(finished.body)).toMatchObject({
      code: "conflict",
      verb: `crewhaus runs create ${done.id} --from ${done.run}`,
    });
    const lost = await endedRun("retry-lost", "interrupted", false);
    const gone = await retry(lost);
    expect(gone.status).toBe(409);
    expect(String(errorOf(gone.body)["message"])).toContain("start new work");
    expect(rowsOf(lost.dir).some((row) => row["attemptOf"] !== undefined)).toBe(false);
  });

  test("a state that moved is 412, and a caller who may not read content is 403", async () => {
    const h = await endedRun("retry-precondition", "failed");
    const moved = await retry(h, { expect: "interrupted" });
    expect(moved.status).toBe(412);
    expect(errorOf(moved.body)["code"]).toBe("precondition_failed");
    const submitter = await home.service("retrier", [h.id], {
      permissions: ["h.read", "h.run.submit"],
    });
    const blind = await retry(h, {}, submitter.secret);
    expect(blind.status).toBe(403);
    expect(errorOf(blind.body)["needs"]).toBe("h.read.content");
    expect(rowsOf(h.dir).some((row) => row["attemptOf"] !== undefined)).toBe(false);
  });

  test("queueFor is at most 7d and only with admission queue; a queued run records when it expires", async () => {
    const h = await home.harness("queue-for", { target: "managed" });
    stamp(h.dir, "daemon.ts", "0.9.0");
    const long = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { input: "Brief.", admission: "queue", queueFor: "8d" },
    });
    expect(long.status).toBe(400);
    const loose = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { input: "Brief.", queueFor: "1h" },
    });
    expect(loose.status).toBe(400);
    const queued = await home.call("POST", `/api/v1/harnesses/${h.id}/runs`, {
      body: { input: "Brief.", admission: "queue", queueFor: "2h", onInterrupt: "retry-once" },
    });
    expect(queued.status).toBe(202);
    const run = queued.body["run"] as Record<string, unknown>;
    expect(run["onInterrupt"]).toBe("retry-once");
    const until = Date.parse(String(run["queuedUntil"]));
    expect(Math.abs(until - (Date.now() + 2 * 3_600_000))).toBeLessThan(60_000);
  });
});

describe("a start its own check refuses", () => {
  /**
   * What the route decided stands; the member's grant is taken away before the command's
   * effect runs, as a revocation that lands in between does.
   */
  async function refusedStart(name: string, act: "create" | "retry") {
    const own = await v1Home();
    try {
      const h = await own.harness(name, { target: "managed" });
      stamp(h.dir, "daemon.ts", "0.9.0");
      const ana = await own.member("Ana", "operator");
      let path = `/api/v1/harnesses/${h.id}/runs`;
      let body: Record<string, unknown> = { input: "x", admission: "queue" };
      if (act === "retry") {
        const id = mintRunId();
        const at = new Date().toISOString();
        for (const row of [
          { state: "queued", tenant: "home", by: ana.principal },
          { state: "running", tenant: "home" },
          { state: "interrupted", tenant: "home" },
        ]) {
          append(runsLedger(h.dir), { id, at, trigger: { kind: "api" }, ...row });
        }
        const inputs = join(h.dir, controlPaths(h.dir).inputsDir);
        mkdirSync(inputs, { recursive: true });
        writeFileSync(
          join(inputs, `${id}.json`),
          `${JSON.stringify({ v: 1, run: id, input: "Brief." })}\n`,
        );
        path = `/api/v1/runs/${id}/retry?harness=${h.id}`;
        body = {};
      }
      const commands = own.t.server.controlService.commands;
      const real = commands.submit;
      let submits = 0;
      const between = spyOn(commands, "submit").mockImplementation((async (
        ...args: Parameters<typeof real>
      ) => {
        submits += 1;
        if (submits === 1) {
          const done = await openAccess(own.t.hangarRoot).revoke(
            { principal: own.owner },
            ana.grant,
          );
          if (!done.ok) throw new Error(done.reason);
        }
        return real(...args);
      }) as never);
      const ask = () =>
        own.call("POST", path, {
          body,
          secret: ana.secret,
          headers: { "Idempotency-Key": "once" },
        });
      const first = await ask();
      expect(submits).toBe(1);
      // Given back, the repeat reaches the handler; it is answered with what was decided.
      const again = await openAccess(own.t.hangarRoot).grant(
        { principal: own.owner },
        { member: ana.principal, role: "operator", scope: "home" },
      );
      if (!again.ok) throw new Error(again.reason);
      const repeat = await ask();
      between.mockRestore();
      return { first, repeat, submits, dir: h.dir };
    } finally {
      await own.t.stop();
    }
  }

  for (const act of ["create", "retry"] as const) {
    test(`runs.${act}: 403 naming the permission and the receipt, and its repeat is answered the same`, async () => {
      const { first, repeat, submits, dir } = await refusedStart(`refused-${act}`, act);
      expect(first.status).toBe(403);
      const error = errorOf(first.body);
      expect(error).toMatchObject({
        code: "forbidden",
        reason: "permission",
        needs: "h.run.submit",
      });
      expect(String(error["message"])).not.toContain("already retried");
      const receipt = (error["details"] as Record<string, unknown>)["receipt"];
      expect(receipt).toMatch(/^cmd_/);
      expect(repeat.status).toBe(403);
      expect(errorOf(repeat.body)["details"]).toMatchObject({ receipt });
      expect(submits).toBe(1);
      // Nothing it queued is left waiting, and nothing it saved is left behind.
      const asked = rowsOf(dir).filter((row) => row["cmd"] === receipt);
      expect(asked.some((row) => row["state"] === "succeeded")).toBe(false);
      for (const id of new Set(asked.map((row) => String(row["id"])))) {
        expect(newestState(dir, id)).toBe("cancelled");
        expect(inputsIn(dir)).not.toContain(`${id}.json`);
      }
    }, 30_000); // boots a Home of its own
  }
});

describe("a run as it is served", () => {
  function plant(dir: string, row: Record<string, unknown>): void {
    const written = append(runsLedger(dir), {
      at: new Date().toISOString(),
      trigger: { kind: "api" },
      ...row,
    });
    if (!written.ok) throw new Error(written.reason);
  }
  const person = () => `home/person/${mintId("psn")}`;
  const listOf = async (h: string) =>
    ((await home.call("GET", `/api/v1/harnesses/${h}/runs`)).body["items"] ?? []) as Array<
      Record<string, unknown>
    >;

  test("a run marked after it ended hides its result, and still reads as succeeded", async () => {
    const h = await home.harness("marked-after-end");
    const runId = mintRunId();
    plant(h.dir, { id: runId, state: "running", session: "sess_00000000000000cc" });
    plant(h.dir, { id: runId, state: "succeeded" });
    expect(await recordRunSensitivity(h.dir, runId, { peopleProjection: [person()] })).toEqual({
      ok: true,
    });
    const result = await home.call("GET", `/api/v1/runs/${runId}/result`);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      state: "succeeded",
      sensitivity: "people",
      hidden: ["people"],
    });
    expect("outputRef" in result.body).toBe(false);
    const got = await home.call("GET", `/api/v1/runs/${runId}`);
    expect(got.body["state"]).toBe("succeeded");
    expect("session" in got.body).toBe(false);
    for (const pass of [false, true]) {
      if (pass)
        await projectOnce({ hangarRoot: home.t.hangarRoot, harnesses: [h], now: Date.now() });
      const item = (await listOf(h.id)).find((row) => row["id"] === runId);
      expect([pass, item?.["state"], item !== undefined && "session" in item]).toEqual([
        pass,
        "succeeded",
        false,
      ]);
    }
  });

  /** `n` rows of other runs, written at once to the ledger's segment. */
  function others(dir: string, n: number): void {
    const lines = Array.from({ length: n }, () =>
      JSON.stringify({ id: mintRunId(), state: "succeeded", at: "2026-11-14T00:00:00.000Z" }),
    ).join("\n");
    appendFileSync(join(dir, controlPaths(dir).runsDir, "000001.jsonl"), `${lines}\n`);
  }

  test("a mark older than the newest lookup lines still hides the run's result and session", async () => {
    const h = await home.harness("mark-out-of-window");
    const runId = mintRunId();
    plant(h.dir, { id: runId, state: "running", session: "sess_00000000000000e1" });
    expect(await recordRunSensitivity(h.dir, runId, { peopleProjection: [person()] })).toEqual({
      ok: true,
    });
    plant(h.dir, { id: runId, state: "waiting-for-approval" });
    // A busy harness: more of other runs' rows than a run is looked up in.
    others(h.dir, RUN_LOOKUP_LINES + 1);
    plant(h.dir, { id: runId, state: "running", session: "sess_00000000000000e1" });
    plant(h.dir, { id: runId, state: "succeeded" });
    for (const pass of [false, true]) {
      if (pass)
        await projectOnce({ hangarRoot: home.t.hangarRoot, harnesses: [h], now: Date.now() });
      const result = (await home.call("GET", `/api/v1/runs/${runId}/result`)).body;
      expect([pass, result["state"], result["sensitivity"], result["hidden"]]).toEqual([
        pass,
        "succeeded",
        "people",
        ["people"],
      ]);
      expect([pass, "outputRef" in result]).toEqual([pass, false]);
      const got = (await home.call("GET", `/api/v1/runs/${runId}`)).body;
      expect([pass, got["state"], "session" in got]).toEqual([pass, "succeeded", false]);
      const item = (await listOf(h.id)).find((row) => row["id"] === runId) ?? {};
      expect([pass, item["state"], "session" in item]).toEqual([pass, "succeeded", false]);
    }
  }, 20_000); // a thousand ledger lines read by each answer; slow on a loaded runner

  test("a run whose rows no read model can vouch for is served as marked until one can", async () => {
    const h = await home.harness("mark-unvouched");
    const runId = mintRunId();
    plant(h.dir, { id: runId, state: "running", session: "sess_00000000000000e2" });
    // More lines than a read folds without a saved projection.
    others(h.dir, READ_CAPS.maxLines + 1);
    plant(h.dir, { id: runId, state: "succeeded", session: "sess_00000000000000e2" });
    const hidden = (await home.call("GET", `/api/v1/runs/${runId}/result`)).body;
    expect([hidden["sensitivity"], hidden["hidden"], "outputRef" in hidden]).toEqual([
      "people",
      ["people"],
      false,
    ]);
    expect("session" in (await home.call("GET", `/api/v1/runs/${runId}`)).body).toBe(false);
    // Projected, the read model has seen every row: the run has no mark.
    await projectOnce({ hangarRoot: home.t.hangarRoot, harnesses: [h], now: Date.now() });
    const shown = (await home.call("GET", `/api/v1/runs/${runId}/result`)).body;
    expect([shown["sensitivity"], "hidden" in shown, shown["outputRef"]]).toEqual([
      "internal",
      false,
      `${h.id}/session/sess_00000000000000e2`,
    ]);
    expect((await home.call("GET", `/api/v1/runs/${runId}`)).body["session"]).toBe(
      "sess_00000000000000e2",
    );
  }, 20_000); // five thousand ledger lines folded by each answer; slow on a loaded runner

  test("marks, bookkeeping and undeclared keys are never served, and a people run drops its session", async () => {
    const h = await home.harness("served-fields");
    const runId = mintRunId();
    const trigger = {
      kind: "api",
      extra: "not declared",
      source: { platform: "slack", conversationRef: "c", messageRef: "m", other: 1 },
    };
    plant(h.dir, {
      id: runId,
      state: "running",
      session: "sess_00000000000000dd",
      resumeScope: "session",
      note: "a free-text field no schema declares",
      byCredential: mintId("crd"),
      bySession: mintId("crd"),
      claim: "c",
      peopleProjection: [person()],
      trigger,
    });
    plant(h.dir, {
      id: runId,
      state: "succeeded",
      trigger,
      restrictedEvidence: [`${h.id}/run/${runId}`],
    });
    for (const pass of [false, true]) {
      if (pass)
        await projectOnce({ hangarRoot: home.t.hangarRoot, harnesses: [h], now: Date.now() });
      const got = (await home.call("GET", `/api/v1/runs/${runId}`)).body;
      const item = (await listOf(h.id)).find((row) => row["id"] === runId) ?? {};
      for (const served of [got, item]) {
        for (const key of [
          "peopleProjection",
          "restrictedEvidence",
          "note",
          "byCredential",
          "bySession",
          "claim",
          "session",
          "resumeScope",
        ]) {
          expect([pass, key, key in served]).toEqual([pass, key, false]);
        }
        expect(served["state"]).toBe("succeeded");
        expect(served["trigger"]).toEqual({
          kind: "api",
          source: { platform: "slack", conversationRef: "c", messageRef: "m" },
        });
      }
    }
    // With people access, the session and resume scope are served; the marks never are.
    const released = servedRun(
      {
        row: { id: runId, state: "running", session: "sess_1", peopleProjection: ["x"] },
        marked: "people",
      },
      h.id,
      true,
    );
    expect(released["session"]).toBe("sess_1");
    expect("peopleProjection" in released).toBe(false);
  });

  test("a start field is served from the running row when the newest row leaves it out", async () => {
    const h = await home.harness("start-fields");
    const parent = mintRunId();
    const runId = mintRunId();
    plant(h.dir, { id: parent, state: "running" });
    plant(h.dir, { id: runId, state: "running", parent, session: "sess_00000000000000ee" });
    plant(h.dir, { id: runId, state: "waiting-for-approval", decision: "appr_00000000000000ab" });
    const got = await home.call("GET", `/api/v1/runs/${runId}`);
    expect(got.body).toMatchObject({ state: "waiting-for-approval", parent });
    const item = (await listOf(h.id)).find((row) => row["id"] === runId);
    expect(item?.["parent"]).toBe(parent);
    const odd = mintRunId();
    plant(h.dir, { id: odd, state: "running", parent: "x\u001b]0;y" });
    expect("parent" in (await home.call("GET", `/api/v1/runs/${odd}`)).body).toBe(false);
  });

  test("ledger rows with ids constructor and __proto__ leave the runs list as it was", async () => {
    const h = await home.harness("proto-ids");
    const runId = mintRunId();
    plant(h.dir, { id: runId, state: "running" });
    await projectOnce({ hangarRoot: home.t.hangarRoot, harnesses: [h], now: Date.now() });
    const before = await listOf(h.id);
    for (const bad of ["constructor", "__proto__"]) plant(h.dir, { id: bad, state: "running" });
    const report = await projectOnce({
      hangarRoot: home.t.hangarRoot,
      harnesses: [h],
      now: Date.now(),
    });
    expect(report.failed).toEqual([]);
    expect(await listOf(h.id)).toEqual(before);
    expect(before.map((row) => row["id"])).toEqual([runId]);
  });

  test("a token scoped to a run reads that run's result, not another's, and a people run hidden", async () => {
    const h = await home.harness("scoped-result");
    const runR = mintRunId();
    const other = mintRunId();
    plant(h.dir, { id: runR, state: "running", session: "sess_00000000000000f1" });
    plant(h.dir, { id: runR, state: "succeeded" });
    plant(h.dir, { id: other, state: "succeeded" });
    const svc = await home.service("result-portal", [h.id], { contentRead: true });
    const pair = await makeSeal();
    const minted = await home.call("POST", "/api/v1/access/scoped-tokens", {
      body: { refs: [`${h.id}/run/${runR}`], acts: ["run.result.read"], seal: pair.seal },
      secret: svc.secret,
    });
    expect(minted.status).toBe(200);
    const token = await pair.open(minted.body["issued"], "access.scopedTokens.mint");
    const mine = await home.call("GET", `/api/v1/runs/${runR}/result`, { secret: token });
    expect(mine.status).toBe(200);
    expect(mine.body).toMatchObject({ run: runR, state: "succeeded" });
    const theirs = await home.call("GET", `/api/v1/runs/${other}/result`, { secret: token });
    expect(theirs.status).toBe(403);
    expect(await recordRunSensitivity(h.dir, runR, { peopleProjection: [person()] })).toEqual({
      ok: true,
    });
    const hidden = await home.call("GET", `/api/v1/runs/${runR}/result`, { secret: token });
    expect(hidden.status).toBe(200);
    expect(hidden.body).toMatchObject({ sensitivity: "people", hidden: ["people"] });
    expect("outputRef" in hidden.body).toBe(false);
  });
});
