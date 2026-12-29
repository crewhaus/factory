/**
 * The last steps of a setup through Home's versioned API: building the harness it made,
 * rehearsing that build, what activating it still needs, activating and starting it, and one
 * example more. Each needs the caller's own permission on the harness beside the session, its
 * receipt is in the harness's history, and the session says how each went from the harness's own
 * records. The jobs run here, as the commands they stand for leave their records.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDEMPOTENCY_HEADER, mintId } from "@crewhaus/control-contract";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import { controlPaths, readDeployments, readRehearsals } from "@crewhaus/control-records";
import { readSession, sessionHolder } from "@crewhaus/creation-engine/session";
import type { JobRunner } from "@crewhaus/harness-supervisor";
import { keptReady, plantRehearsal } from "../../../control-service/src/test-helpers";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { creationRootOf } from "./creation-sessions";
import { rehearsalRowEvent } from "./rehearsals";

const SLOW = 60_000; // whole generations, and Home's own jobs

type Job = Parameters<JobRunner>[0];
type Said = Awaited<ReturnType<JobRunner>>;

let home: V1Home;
let parent: string;
let mia: string;
/** The jobs Home started, and what the next one does in place of its command. */
let jobs: Job[] = [];
let next: ((job: Job, stopped: Promise<void>) => Promise<Said>) | undefined;

/** What the command of a job leaves in the harness when it goes well. */
async function goesWell(job: Job): Promise<Said> {
  const dir = String(job.harnessDir);
  const cmd = String(job.commandId);
  if (job.kind === "harness-build") {
    const specText = readFileSync(join(dir, "crewhaus.yaml"), "utf8");
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", "daemon.ts"), `// ${cmd}\n`);
    const startCheck = job.argv.includes("--check") ? { startCheck: "passed" } : {};
    const shape = /^target: (\w+)$/m.exec(specText)?.[1] ?? "cli";
    await keptReady(dir, "dist/daemon.ts", {
      specText,
      shape,
      rehearsal: null,
      over: { preparedCmd: cmd, ...startCheck },
    });
  }
  if (job.kind === "harness-rehearse") {
    const read = readDeployments(dir);
    const dep = job.argv[job.argv.indexOf("--deployment") + 1] ?? "";
    const row = read.state === "present" ? read.records.find((r) => r["id"] === dep) : undefined;
    const { digest } = row?.["artifact"] as { digest: string };
    plantRehearsal(dir, { deployment: dep, digest, state: "completed", over: { cmd } });
  }
  return { exitCode: 0 };
}

const runJob: JobRunner = async (job, ctx) => {
  jobs.push(job);
  const { promise, resolve } = Promise.withResolvers<void>();
  ctx.register({ terminate: resolve, forceKill: resolve });
  const run = next;
  next = undefined;
  return run === undefined ? goesWell(job) : run(job, promise);
};

beforeAll(async () => {
  parent = realpathSync(mkdtempSync(join(tmpdir(), "creation-made-")));
  home = await v1Home({ harnessParent: join(parent, "made"), runJob });
  mia = (await home.member("mia", "maintainer")).secret;
}, SLOW);
afterAll(async () => {
  await home?.t.stop();
  if (parent !== undefined) rmSync(parent, { recursive: true, force: true });
});

type Call = { body?: unknown; secret?: string | undefined; key?: string };
let keys = 0;
const post = (path: string, { body = {}, secret, key = `made-${++keys}` }: Call = {}) =>
  home.call("POST", path, {
    body,
    headers: { [IDEMPOTENCY_HEADER]: key },
    ...(secret !== undefined ? { secret } : {}),
  });
const session = (crs: string, secret?: string) =>
  home.call("GET", `/api/v1/creation/${crs}`, secret !== undefined ? { secret } : {});
const errorOf = (body: Record<string, unknown>) => body["error"] as Record<string, unknown>;

function parses(schema: string, body: unknown): void {
  const read = SCHEMAS[schema]?.safeParse(body);
  expect([schema, read?.success === true ? [] : read?.error.issues]).toEqual([schema, []]);
}

type Made = { crs: string; dir: string; id: string; at: string };

/** A setup whose harness was made, with the keys it needs. `managed` is one that keeps running. */
async function made(
  name: string,
  { secret, managed = false }: { secret?: string; managed?: boolean } = {},
): Promise<Made> {
  const outcome = managed ? "recurring-work" : "something-else";
  const started = await post("/api/v1/creation", { body: { outcome }, secret });
  const crs = String(started.body["session"]);
  const at = `/api/v1/creation/${crs}`;
  const { questions } = (await session(crs, secret)).body["session"] as {
    questions: { id: string; kind: string; default?: string }[];
  };
  for (const q of questions) {
    const body =
      q.id === "name"
        ? { text: name }
        : q.default !== undefined
          ? { unknown: true }
          : { text: "Keep my notes tidy." };
    const said = await post(`${at}/questions/${q.id}/answer`, { body, secret });
    expect([q.id, said.status, said.body["error"]]).toEqual([q.id, 200, undefined]);
  }
  const agreed = await home.call("PUT", `${at}/agreement`, {
    body: { expectedRev: 0, preset: "prepare", rows: { budget: 5 } },
    ...(secret !== undefined ? { secret } : {}),
  });
  expect([agreed.status, agreed.body["error"]]).toEqual([200, undefined]);
  const generated = await post(`${at}/generate`, { secret });
  expect([generated.status, generated.body["error"]]).toEqual([200, undefined]);
  const id = String(generated.body["harness"]);
  const dir = readSession(creationRootOf(home.t.hangarRoot), crs).head.harness?.dir ?? "";
  writeFileSync(join(dir, ".env"), "ANTHROPIC_API_KEY=loopback-only\n");
  return { crs, dir, id, at };
}

/** What an activation sends: the harness's newest build, as the page was shown it. */
function confirmed(m: Made, more: object = {}): object {
  const read = readDeployments(m.dir);
  const newest = read.state === "present" ? read.records.at(-1)?.["id"] : undefined;
  return { deployment: newest ?? mintId("dep"), host: "here", start: false, ...more };
}

/** Wait until nothing holds the session. A wait, never an assertion on time. */
async function settled(crs: string): Promise<Record<string, unknown>> {
  const root = creationRootOf(home.t.hangarRoot);
  for (let i = 0; i < 2_000 && sessionHolder(root, crs) !== undefined; i += 1) await Bun.sleep(5);
  const got = await session(crs);
  parses("creationSessionAnswer", got.body);
  return got.body["session"] as Record<string, unknown>;
}
const stepIn = (view: Record<string, unknown>, step: string) =>
  (view["steps"] as { step: string; state: string; remedy?: string }[]).find(
    (s) => s.step === step,
  );

async function readyToActivate(m: Made, secret?: string): Promise<void> {
  for (const verb of ["build", "rehearse"]) {
    const got = await post(`${m.at}/${verb}`, { secret });
    expect([verb, got.status, got.body["error"]]).toEqual([verb, 202, undefined]);
    await settled(m.crs);
  }
}

const receiptOf = async (cmd: unknown) =>
  (await home.call("GET", `/api/v1/commands/${String(cmd)}`)).body as Record<string, unknown>;
const active = (dir: string) => {
  const read = readDeployments(dir);
  return read.state === "present" ? read.active : undefined;
};

describe("from a made harness to one that runs", () => {
  test(
    "build, rehearse, look, activate: each says how it went, and the harness has the receipts",
    async () => {
      const m = await made("whole");
      const early = await home.call("GET", `${m.at}/gates`);
      expect([early.status, errorOf(early.body)["reason"]]).toEqual([409, "nothing_built"]);
      expect((await settled(m.crs))["next"]).toBe("build");

      const build = await post(`${m.at}/build`);
      parses("creationCommandAnswer", build.body);
      expect(build.body["harness"]).toBe(m.id);
      let view = await settled(m.crs);
      expect(view["built"]).toMatchObject({
        build: { state: "prepared", stale: false },
        rehearsal: null,
        rehearsable: true,
        example: { id: "rehearsal_01", text: "Keep my notes tidy." },
      });
      expect([stepIn(view, "build")?.state, view["next"]]).toEqual(["succeeded", "rehearse"]);
      expect(jobs.at(-1)?.argv).toEqual(["compile", "crewhaus.yaml", "--stage"]);
      const receipt = (build.body["receipt"] as { id: string }).id;
      expect(await receiptOf(receipt)).toMatchObject({
        kind: "creation.build",
        state: "succeeded",
        target: `home/harness/${m.id}`,
      });

      const gates = await home.call("GET", `${m.at}/gates`);
      parses("deploymentGatesAnswer", gates.body);
      expect(gates.body).toMatchObject({ owner: true, harness: m.id });
      const refused = await post(`${m.at}/activate`, { body: confirmed(m) });
      expect(refused.status).toBe(409);
      const { message, details } = errorOf(refused.body) as {
        message: string;
        details: { gates: { gate: string; result: string }[]; receipt: { state: string } };
      };
      expect([message, details.receipt.state]).toEqual([
        "This build was not rehearsed.",
        "rejected",
      ]);
      expect(details.gates.find((g) => g.gate === "rehearsal")?.result).toBe("not-run");
      view = await settled(m.crs);
      expect([view["state"], stepIn(view, "activate")?.state]).toEqual(["generated", "pending"]);

      await post(`${m.at}/rehearse`);
      view = await settled(m.crs);
      expect([view["state"], view["next"]]).toEqual(["ready", "activate"]);

      const key = "one-activation";
      const body = confirmed(m, { start: true });
      const done = await post(`${m.at}/activate`, { body, key });
      parses("creationActivateAnswer", done.body);
      expect([done.status, done.body["error"], done.body["start"]]).toEqual([
        200,
        undefined,
        undefined,
      ]);
      expect(done.body["deployment"]).toMatchObject({
        state: "active",
        gates: "passed",
        host: "here",
      });
      expect(active(m.dir)).toMatchObject({
        autostart: false,
        cmd: (done.body["receipt"] as { id: string }).id,
      });
      // Sent twice, it is one activation, and answered with its first receipt.
      const again = await post(`${m.at}/activate`, { body, key });
      expect([again.status, again.body["receipt"]]).toEqual([200, done.body["receipt"]]);
      view = await settled(m.crs);
      expect([view["state"], view["next"], view["made"]]).toEqual(["activated", null, 0]);

      const cleanup = await post(`${m.at}/cleanup`, {
        body: { dryRun: false, confirmName: "whole" },
      });
      expect([cleanup.status, String(errorOf(cleanup.body)["message"])]).toEqual([
        409,
        expect.stringContaining("Retire it instead"),
      ]);
      const late = await post(`${m.at}/build`);
      expect([late.status, errorOf(late.body)["reason"]]).toEqual([409, "session_illegal"]);
    },
    SLOW,
  );

  test(
    "one that was activated somewhere else is what the setup came to",
    async () => {
      const m = await made("elsewhere");
      await readyToActivate(m);
      const [row] = (readDeployments(m.dir) as { records: { id: string }[] }).records;
      const other = await post(`/api/v1/harnesses/${m.id}/deployments`, {
        body: { deployment: row?.id },
      });
      expect(other.status).toBe(200);
      const by = active(m.dir)?.["cmd"];
      const done = await post(`${m.at}/activate`, { body: confirmed(m) });
      expect([done.status, active(m.dir)?.["cmd"]]).toEqual([200, by]);
      expect((await settled(m.crs))["state"]).toBe("activated");
    },
    SLOW,
  );

  test(
    "one that keeps running gets its packages first, and is then asked to start",
    async () => {
      const m = await made("resident", { managed: true });
      await readyToActivate(m);
      // A build that never ran here names packages nobody installed.
      const read = readDeployments(m.dir);
      expect(read.state === "present" && read.records).toHaveLength(1);
      const pinned = { name: "crewhaus-bundle", dependencies: { "left-pad": "1.3.0" } };
      writeFileSync(join(m.dir, "dist", "package.json"), JSON.stringify(pinned));
      // The kept build is the one without it, so it is put back, and built again with it.
      next = async (job) => {
        writeFileSync(join(m.dir, "dist", "package.json"), JSON.stringify(pinned));
        return goesWell(job);
      };
      await readyToActivate(m);
      jobs = [];
      const body = confirmed(m, { start: true });
      const installing = Promise.withResolvers<Said>();
      next = () => installing.promise;
      const done = await post(`${m.at}/activate`, { body });
      parses("creationActivateAnswer", done.body);
      expect([done.status, done.body["start"]]).toEqual([200, { state: "installing" }]);
      expect(active(m.dir)).toMatchObject({ state: "active" });
      const held = (await session(m.crs)).body["session"] as Record<string, unknown>;
      expect([held["state"], stepIn(held, "activate")?.state]).toEqual(["activated", "working"]);
      installing.resolve({ exitCode: 1, error: "no network" });
      const stopped = await settled(m.crs);
      expect(jobs.map((j) => [j.kind, j.argv.join(" ")])).toEqual([
        ["harness-install", "deploy _install"],
      ]);
      expect(stepIn(stopped, "activate")).toEqual({
        step: "activate",
        state: "needs-user-action",
        remedy: "install-runtime-packages",
      });
      const kinds = async () => {
        const list = await home.call("GET", `/api/v1/harnesses/${m.id}/commands`);
        return (list.body["items"] as { kind: string }[]).map((r) => r.kind);
      };
      expect(await kinds()).not.toContain("controls.start");
      // Asked again, the packages install, and the start is a command of its own.
      const again = await post(`${m.at}/activate`, { body });
      expect(again.body["start"]).toEqual({ state: "installing" });
      const over = await settled(m.crs);
      expect([stepIn(over, "activate")?.state, over["next"]]).toEqual(["succeeded", null]);
      expect(await kinds()).toContain("controls.start");
    },
    SLOW,
  );

  test(
    "without a start it stays stopped, and the answer says how to start it",
    async () => {
      const m = await made("stopped", { managed: true });
      await readyToActivate(m);
      const done = await post(`${m.at}/activate`, { body: confirmed(m) });
      expect(done.body["start"]).toEqual({
        state: "not-started",
        message: "It stays stopped until you start it.",
        verb: `crewhaus daemon start ${m.id}`,
      });
    },
    SLOW,
  );

  test(
    "as a service only where Home is one: nothing is written, and the command is named",
    async () => {
      const m = await made("service");
      await readyToActivate(m);
      const before = readFileSync(join(m.dir, controlPaths(m.dir).deploymentsFile), "utf8");
      const got = await post(`${m.at}/activate`, { body: confirmed(m, { host: "service" }) });
      expect([got.status, errorOf(got.body)["reason"], errorOf(got.body)["verb"]]).toEqual([
        409,
        "service_absent",
        "crewhaus hangar install",
      ]);
      expect(readFileSync(join(m.dir, controlPaths(m.dir).deploymentsFile), "utf8")).toBe(before);
    },
    SLOW,
  );
});

describe("what a person confirms is what goes live", () => {
  /** The commands of the harness's own history that activate, whatever became of them. */
  const activations = async (m: Made): Promise<number> => {
    const list = await home.call("GET", `/api/v1/harnesses/${m.id}/commands`);
    const rows = list.body["items"] as { kind: string }[];
    return rows.filter((r) => r.kind === "creation.activate").length;
  };
  const bytesOf = (m: Made) =>
    readFileSync(join(m.dir, controlPaths(m.dir).deploymentsFile), "utf8");

  test(
    "a second build finished meanwhile: refused with that one's checks, and nothing is written",
    async () => {
      const m = await made("newer");
      await readyToActivate(m);
      const first = confirmed(m);
      expect((await post(`${m.at}/build`)).status).toBe(202);
      await settled(m.crs);
      const before = [await activations(m), bytesOf(m), (await settled(m.crs))["steps"]];
      const got = await post(`${m.at}/activate`, { body: first });
      const { deployment, start: _, host: __ } = confirmed(m) as Record<string, unknown>;
      expect([got.status, errorOf(got.body)["reason"]]).toEqual([409, "build_changed"]);
      const { details } = errorOf(got.body) as {
        details: { deployment: string; owner: boolean; gates: { gate: string; result: string }[] };
      };
      expect([details.deployment, details.owner]).toEqual([deployment as string, true]);
      expect(details.gates.find((g) => g.gate === "rehearsal")?.result).toBe("not-run");
      expect("receipt" in details).toBe(false);
      expect([await activations(m), bytesOf(m), (await settled(m.crs))["steps"]]).toEqual(before);
      expect(active(m.dir)).toBeUndefined();
      // Shown the newer one, and with it rehearsed, that one goes live.
      await post(`${m.at}/rehearse`);
      await settled(m.crs);
      expect((await post(`${m.at}/activate`, { body: confirmed(m) })).status).toBe(200);
      expect(active(m.dir)?.["id"]).toBe(deployment as never);
    },
    SLOW,
  );

  test(
    "what was confirmed for the first build counts for nothing on the second",
    async () => {
      const m = await made("unbounded");
      const spec = join(m.dir, "crewhaus.yaml");
      const text = readFileSync(spec, "utf8").replace(/^budget:\n(?: .*\n)+/m, "");
      writeFileSync(spec, text);
      await readyToActivate(m);
      const first = confirmed(m, { acknowledge: ["unbounded-spend"] });
      await readyToActivate(m);
      const got = await post(`${m.at}/activate`, { body: first });
      expect([got.status, errorOf(got.body)["reason"]]).toEqual([409, "build_changed"]);
      const again = await post(`${m.at}/activate`, { body: confirmed(m) });
      const { gates } = errorOf(again.body)["details"] as {
        gates: { gate: string; result: string }[];
      };
      expect(gates.find((g) => g.gate === "spend")?.result).toBe("needs-owner");
      expect(active(m.dir)).toBeUndefined();
    },
    SLOW,
  );

  test(
    "two presses at once activate one build once",
    async () => {
      const m = await made("twice");
      await readyToActivate(m);
      const body = confirmed(m);
      const both = await Promise.all([1, 2].map(() => post(`${m.at}/activate`, { body })));
      expect(both.map((r) => r.status)).toContain(200);
      for (const r of both.filter(({ status }) => status !== 200)) {
        expect([r.status, errorOf(r.body)["reason"]]).toEqual([409, "session_busy"]);
      }
      const moves = bytesOf(m)
        .split("\n")
        .filter((row) => row.includes('"state":"active"'));
      expect(new Set(moves.map((row) => (JSON.parse(row) as { cmd: string }).cmd)).size).toBe(1);
    },
    SLOW,
  );
});

describe("what a rehearsal is asked", () => {
  test(
    "a typed job waits in a file of its own, is on no command line, and goes with the job",
    async () => {
      const m = await made("typed");
      await post(`${m.at}/build`);
      await settled(m.crs);
      const words = "Tidy the notes about the garden.";
      let seen: { text: string; mode: number } | undefined;
      next = async (job) => {
        const file = join(m.dir, job.argv[job.argv.indexOf("--input-file") + 1] ?? "none");
        seen = { text: readFileSync(file, "utf8"), mode: statSync(file).mode & 0o777 };
        return goesWell(job);
      };
      const got = await post(`${m.at}/rehearse`, { body: { input: words, jobsPerWeek: 12 } });
      expect(got.status).toBe(202);
      await settled(m.crs);
      const argv = jobs.at(-1)?.argv ?? [];
      expect(JSON.stringify(argv)).not.toContain("garden");
      expect(argv.slice(-2)).toEqual(["--jobs-per-week", "12"]);
      expect(seen?.text).toBe(words);
      if (process.platform !== "win32") expect(seen?.mode).toBe(0o600);
      const file = argv[argv.indexOf("--input-file") + 1] ?? "";
      expect(file).toMatch(/^\.crewhaus\/run\/rehearsal-inputs\/cmd_[0-9a-z]{26}\.txt$/);
      expect(existsSync(join(m.dir, file))).toBe(false);
    },
    SLOW,
  );

  test(
    "two jobs at once, an empty one, a case that is no id and a build that is none are refused",
    async () => {
      const m = await made("asked");
      const at = `${m.at}/rehearse`;
      const reasonOf = async (body: unknown) => {
        const got = await post(at, { body });
        return [got.status, errorOf(got.body)["reason"]];
      };
      expect(await reasonOf({})).toEqual([409, "nothing_built"]);
      expect(await reasonOf({ case: "a", input: "b" })).toEqual([400, "invalid_field"]);
      expect(await reasonOf({ input: "  " })).toEqual([400, "invalid_field"]);
      expect(await reasonOf({ case: "../a" })).toEqual([400, "body_invalid"]);
      const direct = await post(`/api/v1/harnesses/${m.id}/rehearsals`, {
        body: { deployment: mintId("dep") },
      });
      expect([direct.status, errorOf(direct.body)["reason"]]).toEqual([404, "deployment_unknown"]);
      expect(readRehearsals(m.dir)).toEqual({ state: "absent" });
    },
    SLOW,
  );

  test(
    "a job that fails is a failed step and a failed receipt, with its words on the job",
    async () => {
      const m = await made("fails");
      next = async () => ({ exitCode: 1, error: "tools: there is no tool called wriet" });
      const got = await post(`${m.at}/build`);
      const view = await settled(m.crs);
      expect([stepIn(view, "build")?.state, view["built"]]).toMatchObject([
        "failed",
        { build: null },
      ]);
      expect(await receiptOf((got.body["receipt"] as { id: string }).id)).toMatchObject({
        state: "failed",
      });
      const listed = await home.call("GET", "/api/jobs");
      expect(JSON.stringify(listed.body)).toContain("there is no tool called wriet");
    },
    SLOW,
  );
});

describe("who may", () => {
  test(
    "another person's setup is one that is not there, for every operation",
    async () => {
      const m = await made("mine");
      const asks = [
        ["POST", "build", {}],
        ["POST", "rehearse", {}],
        ["GET", "gates", undefined],
        ["POST", "activate", confirmed(m)],
        ["POST", "corrections", { rh: mintId("rh"), expected: "x" }],
      ] as const;
      for (const [method, verb, body] of asks) {
        const got = await home.call(method, `${m.at}/${verb}`, {
          ...(body !== undefined ? { body } : {}),
          headers: { [IDEMPOTENCY_HEADER]: `theirs-${verb}` },
          secret: mia,
        });
        expect([verb, got.status, errorOf(got.body)["reason"]]).toEqual([
          verb,
          404,
          "session_unknown",
        ]);
      }
    },
    SLOW,
  );

  test(
    "owning the setup is not enough: each act needs its permission on the harness",
    async () => {
      const m = await made("scoped");
      // A token that may start setups and read this harness, and act on none; the setup is its own.
      const { secret, principal, credential } = await home.service("setter", [m.id], {
        permissions: ["home.read", "home.registry.manage", "h.read"],
      });
      const file = join(creationRootOf(home.t.hangarRoot), m.crs, "session.json");
      const head = JSON.parse(readFileSync(file, "utf8")) as object;
      writeFileSync(file, JSON.stringify({ ...head, createdBy: principal, credential }));
      expect((await session(m.crs, secret)).status).toBe(200);
      const before = jobs.length;
      for (const [verb, needs, body] of [
        ["build", "h.deploy", {}],
        ["rehearse", "h.eval.run", {}],
        ["corrections", "h.data.write", { rh: mintId("rh"), expected: "x" }],
      ] as const) {
        const got = await post(`${m.at}/${verb}`, { body, secret });
        expect([verb, got.status, errorOf(got.body)["needs"]]).toEqual([verb, 403, needs]);
      }
      expect(jobs.length).toBe(before);
      const act = await post(`${m.at}/activate`, { body: confirmed(m), secret });
      expect([act.status, errorOf(act.body)["reason"]]).toEqual([403, "human_only"]);
    },
    SLOW,
  );

  test(
    "a maintainer sets one up and runs it, and only the owner accepts what cannot be shown",
    async () => {
      const m = await made("hers", { secret: mia });
      await readyToActivate(m, mia);
      const before = readFileSync(join(m.dir, controlPaths(m.dir).deploymentsFile), "utf8");
      const got = await post(`${m.at}/activate`, {
        body: confirmed(m, { acknowledge: ["unbounded-spend"] }),
        secret: mia,
      });
      expect([got.status, errorOf(got.body)["reason"]]).toEqual([403, "owner_only"]);
      const [row] = (readDeployments(m.dir) as { records: { id: string }[] }).records;
      const direct = await post(`/api/v1/harnesses/${m.id}/deployments`, {
        body: { deployment: row?.id, acknowledge: ["unbounded-spend"] },
        secret: mia,
      });
      expect([direct.status, errorOf(direct.body)["reason"]]).toEqual([403, "owner_only"]);
      expect(readFileSync(join(m.dir, controlPaths(m.dir).deploymentsFile), "utf8")).toBe(before);
    },
    SLOW,
  );
});

test(
  "cancelling a setup stops the build it runs, and waits for it",
  async () => {
    const m = await made("cancelled");
    let ended = false;
    next = async (_job, stopped) => {
      await stopped;
      ended = true;
      return { exitCode: 143 };
    };
    expect((await post(`${m.at}/build`)).status).toBe(202);
    const busy = await post(`${m.at}/rehearse`);
    expect([busy.status, errorOf(busy.body)["reason"]]).toEqual([409, "nothing_built"]);
    const second = await post(`${m.at}/build`);
    expect([second.status, errorOf(second.body)["reason"]]).toEqual([409, "session_busy"]);
    const got = await post(`${m.at}/cancel`);
    expect([got.status, ended]).toEqual([200, true]);
    expect((await settled(m.crs))["state"]).toBe("cancelled");
  },
  SLOW,
);

describe("one example more", () => {
  test(
    "the corrected answer is added once, and every other line keeps its bytes",
    async () => {
      const m = await made("example");
      await readyToActivate(m);
      const file = join(m.dir, "eval", "dataset.jsonl");
      const before = readFileSync(file, "utf8");
      const asked = JSON.parse(before.split("\n")[0] ?? "") as { input: string };
      const digest = `sha256:${new Bun.CryptoHasher("sha256").update(asked.input).digest("hex")}`;
      const read = readDeployments(m.dir);
      const row = read.state === "present" ? read.records[0] : undefined;
      const { digest: build } = row?.["artifact"] as { digest: string };
      const rh = plantRehearsal(m.dir, {
        deployment: String(row?.["id"]),
        digest: build,
        state: "completed",
        over: { input: { kind: "case", ref: "rehearsal_01", inputDigest: digest } },
      });
      const at = `${m.at}/corrections`;
      const got = await post(at, { body: { rh, expected: "Your notes are tidy." } });
      parses("creationCorrectionAnswer", got.body);
      const added = readFileSync(file, "utf8").slice(before.length);
      expect(readFileSync(file, "utf8").startsWith(before)).toBe(true);
      expect(JSON.parse(added)).toEqual({
        id: got.body["case"],
        input: asked.input,
        expected_output: "Your notes are tidy.",
        metadata: { tags: ["rehearsal", "corrected"], cmd: (got.body["receipt"] as Job).id },
      });
      const again = await post(at, { body: { rh, expected: "Another." } });
      expect([again.status, errorOf(again.body)["reason"]]).toEqual([409, "already_corrected"]);
      // Another rehearsal was asked something this file no longer holds.
      const other = plantRehearsal(m.dir, {
        deployment: String(row?.["id"]),
        digest: build,
        state: "completed",
      });
      const changed = await post(at, { body: { rh: other, expected: "x" } });
      expect([changed.status, errorOf(changed.body)["reason"]]).toEqual([409, "example_changed"]);
      const none = await post(at, { body: { rh: mintId("rh"), expected: "x" } });
      expect(none.status).toBe(404);
      expect(readFileSync(file, "utf8")).toBe(before + added);
    },
    SLOW,
  );

  test(
    "a typed job is added only when all of it was kept",
    async () => {
      const m = await made("typed-example");
      await readyToActivate(m);
      const file = join(m.dir, "eval", "dataset.jsonl");
      const before = readFileSync(file, "utf8");
      const row = (readDeployments(m.dir) as { records: Record<string, unknown>[] }).records[0];
      const correct = async (job: object | undefined) => {
        const { digest } = row?.["artifact"] as { digest: string };
        const rh = plantRehearsal(m.dir, {
          deployment: String(row?.["id"]),
          digest,
          state: "completed",
          over: { input: { kind: "text", inputDigest: digest } },
        });
        const dir = join(m.dir, controlPaths(m.dir).rehearsalsDir, rh);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "result.json"), JSON.stringify({ v: 1, id: rh, job }));
        const got = await post(`${m.at}/corrections`, { body: { rh, expected: "Done." } });
        return [got.status, errorOf(got.body ?? {})?.["reason"]];
      };
      expect(await correct({ text: "Use «CRM_KEY» to look.", whole: false })).toEqual([
        409,
        "job_not_kept",
      ]);
      expect(await correct(undefined)).toEqual([409, "job_not_kept"]);
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(await correct({ text: "Tidy the shed.", whole: true })).toEqual([200, undefined]);
      expect(readFileSync(file, "utf8")).toContain("Tidy the shed.");
    },
    SLOW,
  );
});

describe("a harness's builds and rehearsals", () => {
  test(
    "a rehearsal shows what it held only to who may read content",
    async () => {
      const m = await made("shown");
      await readyToActivate(m);
      const read = readRehearsals(m.dir);
      const rh = read.state === "present" ? (read.rows.at(-1)?.id ?? "") : "";
      const dir = join(m.dir, controlPaths(m.dir).rehearsalsDir, rh);
      mkdirSync(dir, { recursive: true });
      const result = {
        v: 1,
        answer: "Three notes were tidied.",
        job: { text: "Tidy my notes.", whole: true },
        sources: [{ tool: "Read", what: "notes.md" }],
        notes: ["Rehearsed without its memory."],
        estimate: { jobsPerWeek: 5, from: "default", usdMicrosPerWeek: 5_000 },
      };
      writeFileSync(join(dir, "result.json"), JSON.stringify(result));
      const effect = { at: "2026-11-01", tool: "ChatPost", why: "external", preview: "to #garden" };
      writeFileSync(join(dir, "effects.jsonl"), `${JSON.stringify(effect)}\nnot a line\n`);
      writeFileSync(join(dir, "diff.patch"), "+tidy\n");
      const at = `/api/v1/harnesses/${m.id}/rehearsals`;
      const owner = await home.call("GET", `${at}/${rh}`);
      parses("rehearsalAnswer", owner.body);
      expect(owner.body).toMatchObject({
        notes: ["Rehearsed without its memory."],
        estimate: { usdMicrosPerWeek: 5_000 },
        note: null,
        shown: {
          job: "Tidy my notes.",
          answer: "Three notes were tidied.",
          effects: [{ tool: "ChatPost", why: "external", preview: "to #garden" }],
          asked: [],
          diff: "+tidy\n",
        },
      });
      expect(JSON.stringify(owner.body)).not.toContain("inputDigest");
      const vera = (await home.member("vera", "viewer")).secret;
      const viewer = await home.call("GET", `${at}/${rh}`, { secret: vera });
      parses("rehearsalAnswer", viewer.body);
      const text = JSON.stringify(viewer.body);
      if (viewer.body["needs"] !== undefined) {
        for (const held of ["garden", "tidied", "+tidy"]) expect(text).not.toContain(held);
      }
      const reader = await home.service("reader", [m.id], { permissions: ["h.read"] });
      const without = await home.call("GET", `${at}/${rh}`, { secret: reader.secret });
      expect(without.body).toMatchObject({ shown: null, needs: "h.read.content" });
      for (const held of ["garden", "tidied", "+tidy"]) {
        expect(JSON.stringify(without.body)).not.toContain(held);
      }
      const list = await home.call("GET", at);
      parses("rehearsalList", list.body);
      expect((list.body["items"] as { id: string }[]).map((r) => r.id)).toEqual([rh]);
      const ref = await home.call("GET", `/api/v1/refs/${m.id}/rehearsal/${rh}`);
      expect(ref.body["href"]).toBe(`/#/h/${m.id}/setup/deployment?rehearsal=${rh}`);
      expect((await home.call("GET", `${at}/${mintId("rh")}`)).status).toBe(404);
    },
    SLOW,
  );

  test(
    "a build beside the running one, what it needs, and back to the one before",
    async () => {
      const m = await made("versions");
      await readyToActivate(m);
      const at = `/api/v1/harnesses/${m.id}`;
      const ids = () =>
        (readDeployments(m.dir) as { records: { id: string }[] }).records.map((r) => r.id);
      const [first] = ids();
      expect((await post(`${at}/deployments`, { body: { deployment: first } })).status).toBe(200);
      const none = await post(`${at}/deployments/rollback`, {
        body: { from: first, to: "previous" },
      });
      expect([none.status, errorOf(none.body)["reason"]]).toEqual([409, "rollback_unavailable"]);
      jobs = [];
      const built = await post(`${at}/builds`, { body: { check: true } });
      expect([built.status, typeof built.body["job"]]).toEqual([202, "string"]);
      for (let i = 0; i < 2_000 && ids().length < 2; i += 1) await Bun.sleep(5);
      expect(jobs[0]?.argv).toEqual(["compile", "crewhaus.yaml", "--stage", "--check"]);
      const second = ids()[1] ?? "";
      const gates = await home.call("GET", `${at}/deployments/${second}/gates`);
      parses("deploymentGatesAnswer", gates.body);
      const rehearsed = await post(`${at}/rehearsals`, { body: { deployment: second } });
      expect(rehearsed.status).toBe(202);
      const isRehearsed = () => {
        const read = readRehearsals(m.dir);
        return read.state === "present" && read.rows.some((r) => r.deployment === second);
      };
      for (let i = 0; i < 2_000 && !isRehearsed(); i += 1) await Bun.sleep(5);
      expect((await post(`${at}/deployments`, { body: { deployment: second } })).status).toBe(200);
      // Another build runs than the one that is named: nothing is written, no receipt either.
      const file = join(m.dir, controlPaths(m.dir).deploymentsFile);
      const bytes = readFileSync(file, "utf8");
      const rollbacks = async () => {
        const list = await home.call("GET", `${at}/commands`);
        const rows = list.body["items"] as { kind: string }[];
        return rows.filter((r) => r.kind === "deployments.rollback").length;
      };
      const before = await rollbacks();
      const other = await post(`${at}/deployments/rollback`, { body: { from: first, to: first } });
      expect([other.status, errorOf(other.body)]).toMatchObject([
        409,
        { reason: "build_changed", current: { id: second } },
      ]);
      expect([await rollbacks(), readFileSync(file, "utf8")]).toEqual([before, bytes]);
      const back = await post(`${at}/deployments/rollback`, { body: { from: second, to: first } });
      parses("deploymentRollbackAnswer", back.body);
      expect(back.body).toMatchObject({ restores: first, savedSpecDiffers: false });
      expect(active(m.dir)).toMatchObject({ restores: first });
      const { secret } = await home.service("ci", [m.id], { permissions: ["h.deploy", "h.read"] });
      const byService = await post(`${at}/deployments/rollback`, {
        body: { from: String(active(m.dir)?.["id"]), to: second },
        secret,
      });
      expect([byService.status, errorOf(byService.body)["reason"]]).toEqual([403, "human_only"]);
    },
    SLOW,
  );

  test("each state of a rehearsal is one event, of ids and closed words", () => {
    const row = { id: mintId("rh"), deployment: mintId("dep"), startedAt: "2026-11-01T00:00:00Z" };
    const said = (state: string, more = {}) =>
      rehearsalRowEvent({ ...row, state, input: { ref: "secret-plan" }, ...more }, "hrn_1")?.type;
    expect(
      ["running", "completed", "failed", "cancelled", "skipped", "else"].map((s) => said(s)),
    ).toEqual([
      "rehearsal.started",
      "rehearsal.completed",
      "rehearsal.failed",
      "rehearsal.failed",
      "rehearsal.skipped",
      undefined,
    ] as never);
    const event = rehearsalRowEvent(
      { ...row, state: "failed", reason: "model", input: { ref: "x" } },
      "hrn_1",
    );
    expect(event?.payload).toEqual({
      rehearsal: row.id,
      state: "failed",
      deployment: row.deployment,
      reason: "model",
    });
  });
});
