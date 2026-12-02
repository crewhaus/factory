/**
 * A child-process probe for reads of a named pipe with no writer: it boots a Home, plants
 * the pipes the scenario names in a registered harness, makes the requests that read them,
 * prints one JSON line of `{label: status}`, and exits. A read that waited on a pipe would
 * never print, so the parent test, which kills this process at its deadline, fails instead
 * of freezing its own runner.
 *
 * Usage: `bun fifo-reads.ts <runfile|ledger|capped|settings-beside|documents|spec|quality-history|
 * quality-pins>`.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bearer } from "./browser";
import { type V1Home, v1Home } from "./v1-home";

const SPEC = "pipes";

/** Make a named pipe at `path`, replacing whatever is there. */
function fifo(path: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  rmSync(path, { force: true });
  const made = Bun.spawnSync(["mkfifo", path]);
  if (made.exitCode !== 0) throw new Error(`mkfifo failed: ${made.stderr.toString()}`);
}

async function statuses(
  home: V1Home,
  requests: ReadonlyArray<readonly [string, string, string, unknown?]>,
): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [label, method, path, body] of requests) {
    out[label] = (await home.call(method, path, body === undefined ? {} : { body })).status;
  }
  return out;
}

/**
 * The JSON documents Home reads beside the routes: an eval run's results, a memory
 * state document (both memory readers) and a session's metadata, each a named pipe.
 * Each reader is called directly; `1` means it answered absent, `0` anything else.
 */
async function documents(): Promise<Record<string, number>> {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { evalRunView } = await import("../evals");
  const { watchmeView } = await import("../memory");
  const { readJsonSafe } = await import("../memory-ops");
  const { listSessions } = await import("../sessions");
  const dir = mkdtempSync(join(tmpdir(), "hangar-fifo-docs-"));
  try {
    const ch = join(dir, ".crewhaus");
    const run = "run_00000000000000f1";
    fifo(join(ch, "evals", run, "results.json"));
    fifo(join(ch, "watchme", "state.json"));
    fifo(join(ch, "knowledge.json"));
    fifo(join(ch, "sessions", "sess_00000000000000f1.json"));
    const view = evalRunView(dir, run);
    const sessions = listSessions(dir, Date.now());
    const session = sessions.sessions.find((row) => row.id === "sess_00000000000000f1");
    return {
      evalRun: view !== undefined && view.summary === null ? 1 : 0,
      memory: watchmeView(dir).state === null ? 1 : 0,
      memoryOps: readJsonSafe(join(ch, "knowledge.json")) === undefined ? 1 : 0,
      // The row is listed with its defaults: the metadata reads as absent.
      session:
        session !== undefined && "name" in session && session.name === "" && session.model === ""
          ? 1
          : 0,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main(scenario: string): Promise<Record<string, number>> {
  if (scenario === "documents") return await documents();
  const home = await v1Home();
  try {
    const h = await home.harness(SPEC);
    const run = join(h.dir, ".crewhaus", "run");
    const harnessRoutes = [
      ["harness", "GET", `/api/v1/harnesses/${h.id}`],
      ["capabilities", "GET", `/api/v1/harnesses/${h.id}/capabilities`],
    ] as const;
    if (scenario === "runfile") {
      fifo(join(run, "daemon.json"));
      return await statuses(home, harnessRoutes);
    }
    if (scenario === "ledger") {
      mkdirSync(run, { recursive: true });
      writeFileSync(
        join(run, "daemon.json"),
        `${JSON.stringify({
          v: 1,
          pid: process.pid,
          pidStartTimeMs: Date.now(),
          argvFingerprint: "0".repeat(64),
          runId: "run_00000000000000c1",
          startedAt: new Date().toISOString(),
        })}\n`,
      );
      fifo(join(run, "runs.jsonl"));
      return await statuses(home, harnessRoutes);
    }
    if (scenario === "capped") {
      const ch = join(h.dir, ".crewhaus");
      fifo(join(ch, "wiki", SPEC, "articles", "piped.md"));
      fifo(join(ch, "state", SPEC, "focus.md"));
      fifo(join(ch, "settings.json"));
      return await statuses(home, [
        ["wiki", "GET", `/api/h/${h.id}/memory/wiki/piped/versions`],
        ["continuity", "GET", `/api/h/${h.id}/memory/continuity`],
        [
          "settings",
          "PUT",
          `/api/h/${h.id}/inspect/settings`,
          { settings: { permissions: { allow: ["Read"] } }, dryRun: true },
        ],
      ]);
    }
    if (scenario === "spec") {
      // The spec itself is a named pipe: the lists, the status line, the spend and the
      // harness's stream still answer.
      fifo(join(h.dir, "crewhaus.yaml"));
      const out = await statuses(home, [
        ["harnesses", "GET", "/api/v1/harnesses"],
        ["status", "GET", "/api/v1/home/status"],
        ["spend", "GET", "/api/v1/spend"],
      ]);
      const controller = new AbortController();
      const res = await fetch(`${home.t.base}/api/v1/harnesses/${h.id}/events`, {
        headers: bearer(home.session),
        signal: controller.signal,
      });
      out["stream"] = res.status;
      controller.abort();
      // One tick of every sweep (the notifications and the Advisor's among them) reads
      // the spec too, and the legacy health and spec routes answer after it.
      await home.t.server.scheduler.tick();
      await home.t.server.scheduler.idle();
      out["tick"] = 1;
      Object.assign(
        out,
        await statuses(home, [
          ["legacySpec", "GET", `/api/h/${h.id}/spec`],
          ["legacyHealth", "GET", `/api/h/${h.id}/health`],
          ["afterTick", "GET", "/api/v1/harnesses"],
        ]),
      );
      return out;
    }
    if (scenario === "quality-history" || scenario === "quality-pins") {
      mkdirSync(join(h.dir, "eval"), { recursive: true });
      writeFileSync(
        join(h.dir, "eval", "graders.yaml"),
        "graders:\n  - name: exact\n    type: exact_match\ncriteria:\n  - id: c1\n    title: T\n    measured_by: [exact]\n",
      );
      if (scenario === "quality-history") {
        fifo(join(h.dir, ".crewhaus", "run", "control", "quality", "criteria-history.jsonl"));
        return await statuses(home, [
          ["criteria", "GET", `/api/v1/harnesses/${h.id}/quality/criteria`],
          ["criterion", "GET", `/api/v1/harnesses/${h.id}/quality/criteria/c1`],
        ]);
      }
      // A named pipe for the pinned baselines: the trends, the eval history views and
      // the fleet card answer.
      fifo(join(h.dir, ".crewhaus", "evals", "baselines.json"));
      return await statuses(home, [
        ["trends", "GET", `/api/v1/harnesses/${h.id}/quality/trends`],
        ["evals", "GET", `/api/h/${h.id}/evals`],
        ["overview", "GET", `/api/v1/harnesses/${h.id}/quality`],
      ]);
    }
    if (scenario === "settings-beside") {
      // A named pipe beside the settings file: the write neither opens it nor waits on it.
      fifo(join(h.dir, ".crewhaus", "settings.json.hangar-tmp"));
      return await statuses(home, [
        [
          "settings",
          "PUT",
          `/api/h/${h.id}/inspect/settings`,
          { settings: { permissions: { allow: ["Read"] } }, confirmName: SPEC },
        ],
      ]);
    }
    throw new Error(`unknown scenario ${scenario}`);
  } finally {
    await home.t.stop();
  }
}

const result = await main(process.argv[2] ?? "");
process.stdout.write(`${JSON.stringify(result)}\n`);
process.exit(0);
