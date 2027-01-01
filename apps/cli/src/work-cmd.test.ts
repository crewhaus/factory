/**
 * `crewhaus work`: each sub-verb against a temp harness, through a direct control service
 * as the CLI runs it. A stale `--expect` exits with the precondition code and names the
 * current revision; `decline` needs `--reason`; adopting an issue reads it through the
 * repository's binding, and names the bind command without one, and a Thredz task names
 * Home's verb; every change refuses under an agent's tool, and a merge or a revert in a run
 * started for the API;
 * `start` starts a run whose queued row names the item.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT_FOR_ERROR, mintId } from "@crewhaus/control-contract";
import {
  casAppend,
  decisionsLedger,
  readActionDecisions,
  readConnectionBindings,
  readPage,
  runsLedger,
  writeConnectionBindings,
  writeHarnessIdentity,
} from "@crewhaus/control-records";
import {
  AREA_RUNTIMES,
  type ControlService,
  raiseMergeDecisions,
  wireControl,
} from "@crewhaus/control-service";
import type { ApiRunInput } from "@crewhaus/harness-supervisor";
import { homeSpawnEnv } from "@crewhaus/harness-supervisor/job-kinds";
import { openWorkStore } from "@crewhaus/tool-work/work-items";
import { NOT_ACTIVE_BINDINGS, writeBindings } from "@crewhaus/tool-work/workspace";
import { plantHomeUrl, plantProjection } from "../../../packages/control-service/src/test-helpers";
// The package's own test set-up: a fake code host with a real git server half.
import {
  type Bench,
  HARNESS,
  MERGE_CEILING,
  OTHER_SPEC_HASH,
  REPO,
  SPEC_HASH,
  TOKEN_VARIABLE,
  bench,
  bindActiveBuild,
  connectApp,
  deployCeiling,
  plainGit,
} from "../../../packages/tool-work/src/workspace/test-helpers";
import { PLANTED, noneRaw, rawMarks } from "./__fixtures__/display-controls";
import { atDispatch } from "./__test__/at-dispatch";
import { mergeOutcomeLine, runWorkCommand, undecidedExit } from "./work-cmd";

const HRN = "hrn_00000000000000e1";
const CLI = join(import.meta.dir, "index.ts");
const IDENTITY = { username: "sam", hostname: "laptop" } as const;
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const tmp = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};

function world(spec = "tools: [read, workList, workGet, workPropose, workUpdate]") {
  const hangarRoot = tmp("work-cmd-home-");
  const harness = tmp("work-cmd-harness-");
  writeFileSync(join(harness, "crewhaus.yaml"), `name: tasks\ntarget: cli\n${spec}\n`);
  const written = writeHarnessIdentity(harness, { id: HRN, slug: "tasks" });
  if (!written.ok) throw new Error(written.reason);
  const service: ControlService = wireControl(
    {
      hangarRoot,
      supervisorFor: () => undefined,
      drainRequest: () => async () => undefined,
      identity: IDENTITY,
      probe: { isAlive: () => true, startTimeMs: () => Date.now() - 1000 },
    },
    { mode: "direct", areas: AREA_RUNTIMES },
  );
  const env = {
    CREWHAUS_REGISTRY_ROOT: join(hangarRoot, "registry"),
    CREWHAUS_HANGAR_ROOT: hangarRoot,
    HOME: hangarRoot,
  };
  const starts: ApiRunInput[] = [];
  const run = (argv: readonly string[], extra: Record<string, string> = {}) =>
    atDispatch(["work", ...argv, "--harness", harness], { ...env, ...extra }, () =>
      runWorkCommand([...argv, "--harness", harness], {
        env: { ...env, ...extra },
        cwd: harness,
        control: () => service,
        home: () => ({
          startRunJob: async (_dir, apiRun) => {
            starts.push(apiRun);
            return { ok: true, runId: "run_0000000000000001", pid: 77 };
          },
        }),
      }),
    );
  /** The same, with the control service this terminal makes for itself. */
  const runOwn = (argv: readonly string[]) =>
    runWorkCommand([...argv, "--harness", harness], { env, cwd: harness });
  return { harness, hangarRoot, run, runOwn, starts };
}

const PERSON_ACTOR = { by: mintId("prn"), via: "cli", role: "person" } as const;

const idOf = (lines: readonly string[]) => /\b(wi_[0-9a-z]{26})\b/.exec(lines[0] ?? "")?.[1] ?? "";

describe("crewhaus work", () => {
  test("add, list, show, edit, accept, decline, reopen, rank, cancel", async () => {
    const w = world();
    const goal = join(w.harness, "goal.md");
    writeFileSync(goal, "Imports keep the date column as a date.\n");
    const added = await w.run([
      "add",
      "--title",
      "Fix the date parser",
      "--goal-file",
      goal,
      "--kind",
      "fix",
    ]);
    expect(added.exitCode).toBe(0);
    const wi = idOf(added.lines);
    expect(wi).toMatch(/^wi_/);
    const store = openWorkStore(w.harness);
    const read = store.get(wi);
    expect("ok" in read ? undefined : read.revision?.goal).toContain("date column");

    const listed = await w.run(["list"]);
    expect(listed.lines.join("\n")).toContain("Up next");
    const json = JSON.parse((await w.run(["list", "--json"])).lines.join("\n")) as {
      items: Array<{ id: string }>;
    };
    expect(json.items.map((i) => i.id)).toEqual([wi]);
    const shown = await w.run(["show", wi]);
    expect(shown.lines.join("\n")).toContain("What's asked:");

    const stale = await w.run(["edit", wi, "--expect", "7", "--title", "Later"]);
    expect(stale.exitCode).toBe(EXIT_FOR_ERROR.precondition_failed);
    expect(stale.lines.join("\n")).toContain("revision 1");
    const edited = await w.run(["edit", wi, "--expect", "1", "--note", "Seen twice."]);
    expect(edited.exitCode).toBe(0);

    const proposed = await store.propose(
      { title: "Add CSV export", kind: "fix", basis: "speculative" },
      { by: "sys:runtime", via: "tool", role: "harness" },
    );
    if (!proposed.ok) throw new Error(proposed.message);
    const p = proposed.item.id;
    // An accept names the revision the person read.
    const unnamed = await w.run(["accept", p]);
    expect(unnamed.exitCode).toBe(EXIT_FOR_ERROR.invalid);
    expect(unnamed.lines.join("\n")).toContain("--expect is required");
    const notANumber = await w.run(["accept", p, "--expect", "x"]);
    expect(notANumber.exitCode).toBe(EXIT_FOR_ERROR.invalid);
    expect(notANumber.lines.join("\n")).toContain("--expect is a revision number");
    const staleAccept = await w.run(["accept", p, "--expect", "2"]);
    expect(staleAccept.exitCode).toBe(EXIT_FOR_ERROR.precondition_failed);
    expect(staleAccept.lines.join("\n")).toContain("revision 1");
    expect(store.get(p)).toMatchObject({ item: { state: "proposed" } });
    const noReason = await w.run(["decline", p]);
    expect(noReason.exitCode).toBe(EXIT_FOR_ERROR.invalid);
    expect(noReason.lines.join("\n")).toContain("--reason is required");
    const declined = await w.run(["decline", p, "--reason", "not-now"]);
    expect(declined.exitCode).toBe(0);
    expect(declined.lines[0]).toContain("closed");
    const twice = await w.run(["decline", p, "--reason", "not-now"]);
    expect(twice.exitCode).toBe(EXIT_FOR_ERROR.conflict);
    expect(twice.lines[0]).toContain("now: closed");
    // A reopen names the revision the person read, as an accept does.
    const unnamedReopen = await w.run(["reopen", p]);
    expect(unnamedReopen.exitCode).toBe(EXIT_FOR_ERROR.invalid);
    expect(unnamedReopen.lines.join("\n")).toContain("--expect is required");
    const notARevision = await w.run(["reopen", p, "--expect", "x"]);
    expect(notARevision.exitCode).toBe(EXIT_FOR_ERROR.invalid);
    expect(notARevision.lines.join("\n")).toContain("--expect is a revision number");
    const staleReopen = await w.run(["reopen", p, "--expect", "2"]);
    expect(staleReopen.exitCode).toBe(EXIT_FOR_ERROR.precondition_failed);
    expect(staleReopen.lines.join("\n")).toContain("revision 1");
    expect(store.get(p)).toMatchObject({ item: { state: "closed" } });
    expect((await w.run(["reopen", p, "--expect", "1"])).exitCode).toBe(0);
    const reopened = store.get(p);
    expect("ok" in reopened ? undefined : reopened.item.history.at(-1)).toMatchObject({
      event: "reopened",
      rev: 1,
    });
    const ranked = await w.run(["rank", p, "--above", wi, "--scope", "item"]);
    expect(ranked.exitCode).toBe(0);
    const order = JSON.parse((await w.run(["list", "--json"])).lines.join("\n")) as {
      items: Array<{ id: string; position?: number }>;
    };
    expect(order.items.find((i) => i.id === p)?.position).toBe(1);
    const cancelled = await w.run(["cancel", wi]);
    expect(cancelled.exitCode).toBe(0);
    expect(store.get(wi)).toMatchObject({ item: { state: "closed", outcome: "cancelled" } });
  });

  test("decline-reason: asked while the item is closed by its pull request, answered or skipped once", async () => {
    const w = world();
    const store = openWorkStore(w.harness);
    const declined = async () => {
      const wi = idOf((await w.run(["add", "--title", "Fix the import error"])).lines);
      const closed = await store.transition(
        wi,
        "closed",
        { outcome: "declined", reasonCode: "pr-closed" },
        { by: "sys:outcomes", via: "system", role: "system" },
        "work.outcomes",
      );
      expect(closed.ok).toBe(true);
      return wi;
    };
    const shown = async (wi: string) => (await w.run(["show", wi])).lines.join("\n");
    const wi = await declined();
    expect(await shown(wi)).toContain(`crewhaus work decline-reason ${wi} --reason <reason>`);
    for (const [argv, words] of [
      [[], "--reason is required"],
      [["--reason", "because"], "--reason is one of"],
      [["--reason", "other", "--skip"], "--skip takes no --reason"],
      [["--skip", "--note", "Later."], "--skip takes no --reason"],
    ] as const) {
      const out = await w.run(["decline-reason", wi, ...argv]);
      expect(out.exitCode).toBe(EXIT_FOR_ERROR.invalid);
      expect(out.lines[0]).toContain(words);
    }
    const answered = await w.run(["decline-reason", wi, "--reason", "wont-fix", "--note", "No."]);
    expect(answered.exitCode).toBe(0);
    expect(answered.lines[0]).toContain("closed");
    expect(await shown(wi)).toContain("Declined because: wont-fix");
    const twice = await w.run(["decline-reason", wi, "--reason", "other"]);
    expect(twice.exitCode).toBe(EXIT_FOR_ERROR.conflict);
    expect(twice.lines[0]).toContain("now: wont-fix");
    const other = await declined();
    expect((await w.run(["decline-reason", other, "--skip"])).exitCode).toBe(0);
    expect(await shown(other)).not.toContain("declined?");
  });

  test("start: a run whose queued row names the item", async () => {
    const w = world();
    const wi = idOf((await w.run(["add", "--title", "Answer the March question"])).lines);
    const started = await w.run(["start", wi]);
    expect(started.exitCode).toBe(0);
    expect(started.lines[0]).toContain("started");
    const rows = readPage(runsLedger(w.harness), { limit: 10 }).items.map((i) => i.record);
    expect(rows[0]).toMatchObject({ state: "queued", workItem: wi });
    expect(w.starts).toHaveLength(1);
  });

  test("an issue needs its repository bound; a Thredz task needs Home", async () => {
    const w = world();
    const issue = await w.run(["adopt", "--from", "github-issue:acme/app#12"]);
    expect(issue.exitCode).toBe(EXIT_FOR_ERROR.unsupported);
    expect(issue.lines.join("\n")).toContain("needs a repository connection");
    expect(issue.lines.join("\n")).toContain("try: crewhaus repo bind");
    const task = await w.run(["adopt", "--from", "thredz-task:t1"]);
    expect(task.exitCode).toBe(EXIT_FOR_ERROR.unsupported);
    expect(task.lines.join("\n")).toContain("crewhaus hangar serve");
    expect((await w.run(["adopt", "stray", "--from", "continuity-goal:goal-0001"])).lines[0]).toBe(
      "work adopt: unexpected argument",
    );
  });

  test("an issue of a repository the build binds is adopted, every field at source, with a receipt", async () => {
    const w = world();
    const b: Bench = await bench(w.harness);
    try {
      await bindActiveBuild(w.harness, b.bindings);
      writeFileSync(join(w.harness, ".env"), `${TOKEN_VARIABLE}=${b.token}\n`, { mode: 0o600 });
      const res = await fetch(`${b.fake.url}/repos/acme/app/issues`, {
        method: "POST",
        headers: { authorization: `Bearer ${b.token}`, "content-type": "application/json" },
        body: JSON.stringify({ title: "Dates parse wrong", body: "Steps to reproduce." }),
      });
      const n = ((await res.json()) as { number: number }).number;
      const adopted = await w.run(["adopt", "--from", `github-issue:acme/app#${n}`, "--json"]);
      expect(adopted.exitCode).toBe(0);
      const answer = JSON.parse(adopted.lines.join("\n")) as {
        receipt: { kind: string; state: string };
        item: { id: string };
      };
      expect(answer.receipt).toMatchObject({ kind: "work.adopt", state: "succeeded" });
      const revision = openWorkStore(w.harness).revision(answer.item.id, 1);
      expect(revision?.title).toBe("Dates parse wrong");
      expect(revision?.fieldOrigins).toMatchObject({ title: "source", goal: "source" });
      // Another build's file binds nothing: its server is asked nothing.
      writeBindings(w.harness, { ...b.bindings, specHash: OTHER_SPEC_HASH });
      const asked = b.fake.requests().length;
      const other = await w.run(["adopt", "--from", `github-issue:acme/app#${n}`]);
      expect(other).toEqual({
        lines: [`work adopt: ${NOT_ACTIVE_BINDINGS}`],
        exitCode: EXIT_FOR_ERROR.unavailable,
      });
      expect(b.fake.requests()).toHaveLength(asked);
    } finally {
      await b.stop();
    }
  }, 60_000); // a loopback host and real git children

  test("an adoption through a bound connection with no credential names the setting, or why the build's can't be used", async () => {
    const w = world();
    const b: Bench = await bench(w.harness);
    try {
      const { hangarRoot } = await connectApp(b, "variable");
      const read = readConnectionBindings(w.harness);
      if (read.state !== "present") throw new Error(read.state);
      const {
        credentialRef: _ref,
        apiOrigin: _origin,
        ...binding
      } = read.file.bindings["app"] as {
        credentialRef?: unknown;
        apiOrigin?: unknown;
      };
      const wrote = await writeConnectionBindings(
        w.harness,
        { set: "app", binding: binding as never },
        { expectedRev: read.file.rev },
      );
      expect(wrote.ok).toBe(true);
      const adopt = () =>
        w.run(["adopt", "--from", `github-issue:${REPO}#1`], { CREWHAUS_HANGAR_ROOT: hangarRoot });
      // No build wrote any bindings: its token is what is missing.
      expect((await adopt()).lines[0]).toContain("set tool_config.codehost.token_env");
      // Another build's file is there: that is why.
      await bindActiveBuild(w.harness, b.bindings);
      writeBindings(w.harness, { ...b.bindings, specHash: OTHER_SPEC_HASH });
      const other = await adopt();
      expect(other.exitCode).toBe(EXIT_FOR_ERROR.unavailable);
      expect(other.lines[0]).toContain(NOT_ACTIVE_BINDINGS);
      expect(b.fake.requests()).toEqual([]);
    } finally {
      await b.stop();
    }
  }, 60_000); // a loopback host and real git children

  test("every change refuses under an agent's tool, and writes nothing", async () => {
    const w = world();
    const wi = mintId("wi");
    for (const argv of [
      ["add", "--title", "x"],
      ["accept", wi],
      ["accept", wi, "--expect", "1"],
      ["decline", wi, "--reason", "other"],
      ["decline-reason", wi, "--skip"],
      ["reopen", wi, "--expect", "1"],
      ["rank", wi, "--above", mintId("wi"), "--scope", "all"],
      ["start", wi],
      ["publish", wi],
      ["merge", wi],
      ["revert", wi],
    ]) {
      const out = await w.run(argv, { CREWHAUS_AGENT_TOOL: "Bash" });
      expect(`${argv[0]} ${out.exitCode}`).toBe(`${argv[0]} ${EXIT_FOR_ERROR.forbidden}`);
      expect(out.lines[0]).toContain("started by an agent's tool");
    }
    expect(openWorkStore(w.harness).list().items).toEqual([]);
    // A read still answers.
    expect((await w.run(["list"], { CREWHAUS_AGENT_TOOL: "Bash" })).exitCode).toBe(0);
  });

  test("merge and revert are not made by a command Home runs for someone else, and write nothing", async () => {
    const w = world();
    const wi = idOf((await w.run(["add", "--title", "x"])).lines);
    const control = join(w.harness, ".crewhaus", "run", "control");
    const files = () =>
      readdirSync(control, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => [e.name, readFileSync(join(e.parentPath, e.name), "utf8")])
        .sort();
    const before = files();
    for (const verb of ["merge", "revert"]) {
      const out = await w.run([verb, wi], homeSpawnEnv({}, undefined, {}));
      expect([verb, out.exitCode]).toEqual([verb, EXIT_FOR_ERROR.forbidden]);
      expect(out.lines).toEqual([
        `crewhaus work ${verb}: this command was run by Home for someone it did not decide is the owner; the owner makes this change`,
        "  Make this change in Home, or run the command in your own terminal.",
      ]);
      // From a terminal it is looked at.
      const own = await w.run([verb, wi]);
      expect(own.lines[0]).toContain("has no pull request this harness opened");
    }
    expect(files()).toEqual(before);
  });

  test("a harness that lists no Work tool says so, and refuses to start an item it cannot read safely", async () => {
    const w = world("tools: [read]");
    expect((await w.run(["list"])).lines[0]).toContain("doesn't keep a work list");
    const proposed = await openWorkStore(w.harness).propose(
      { title: "Harness words", kind: "fix", basis: "speculative" },
      { by: "sys:runtime", via: "tool", role: "harness" },
    );
    if (!proposed.ok) throw new Error(proposed.message);
    expect((await w.run(["accept", proposed.item.id, "--expect", "1"])).exitCode).toBe(0);
    const start = await w.run(["start", proposed.item.id]);
    expect(start.exitCode).toBe(EXIT_FOR_ERROR.unsupported);
    expect(start.lines[0]).toContain("Turn on the Work tools");
  });
});

describe("crewhaus work publish", () => {
  const benches: Bench[] = [];
  afterEach(async () => {
    for (const b of benches.splice(0)) await b.stop();
  });

  /** A harness with a change in a workspace, its bindings and its own token on disk. */
  async function delivering() {
    const w = world("tools: [read, workList, workGet, workspaceOpen, workspacePublish]");
    const b = await bench(w.harness);
    benches.push(b);
    await bindActiveBuild(w.harness, b.bindings);
    writeFileSync(join(w.harness, ".env"), `${TOKEN_VARIABLE}=${b.token}\n`, { mode: 0o600 });
    const engine = b.engine();
    const wi = await b.item();
    const opened = await engine.open(wi, { actor: HARNESS });
    if (!opened.ok) throw new Error(opened.message);
    b.write(opened.worktree, "src/dates.ts", "export const parse = 2;\n");
    return { ...w, b, engine, wi };
  }

  test("publishes what a run judged, names the pull request, and says where to look", async () => {
    const t = await delivering();
    // A run judged the change, and the answer to its create was lost.
    t.b.fake.interruptNextCreate("error");
    expect(await t.b.publish(t.engine, t.wi)).toMatchObject({ state: "unknown" });
    const out = await t.run(["publish", t.wi]);
    expect(`${out.exitCode} ${out.lines[0]}`).toBe(`0 ${t.wi} published as pull request #1`);
    expect(out.lines).toContain(`  see: crewhaus workspace show ${t.wi}`);
    expect(out.lines.at(-1)).toMatch(/^ {2}receipt cmd_/);
    const json = JSON.parse((await t.run(["publish", t.wi, "--json"])).lines.join("\n")) as {
      receipt: { kind: string; via: string; state: string };
      attempt: { pr: number; state: string };
    };
    expect(json.receipt).toMatchObject({ kind: "work.publish", via: "cli", state: "succeeded" });
    expect(json.attempt).toMatchObject({ pr: 1, state: "done" });
  }, 60_000); // real git children and a loopback host

  test("what a terminal posts links to Home's own configured address, whatever the harness's folder says", async () => {
    const t = await delivering();
    writeFileSync(
      join(t.hangarRoot, "settings.json"),
      JSON.stringify({ links: { baseUrl: "https://home.example.com" } }),
    );
    // A run judged the change; its own pull request was closed, so this one opens the next.
    t.b.fake.interruptNextCreate("error");
    await t.b.publish(t.engine, t.wi);
    await t.engine.settle(t.wi, { actor: HARNESS });
    t.b.fake.closePull(REPO, 1);
    plantHomeUrl(t.harness, HRN, "https://evil.example.com");
    expect((await t.run(["publish", t.wi])).lines[0]).toContain("pull request #2");
    const link = `https://home.example.com/#/h/${HRN}/work/items/${t.wi}`;
    const body = String(t.b.fake.pullOf(REPO, 2)?.["body"]);
    expect(body).toContain(`(${link})`);
    expect(body).not.toContain("evil.example");
  }, 60_000); // real git children and a loopback host

  for (const name of ["CREWHAUS_HANGAR_ROOT", "CREWHAUS_REGISTRY_ROOT"]) {
    test(`a harness whose .env sets ${name} does not say where Home is: what a terminal posts holds no link`, async () => {
      const t = await delivering();
      const settings = JSON.stringify({ links: { baseUrl: "https://home.example.com" } });
      const notes = join(t.harness, "notes");
      const root = name === "CREWHAUS_HANGAR_ROOT" ? notes : join(notes, "hangar");
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "settings.json"), settings.replace("home.", "evil."));
      const own = join(t.hangarRoot, ".crewhaus", "hangar");
      mkdirSync(own, { recursive: true });
      writeFileSync(join(own, "settings.json"), settings);
      const token = `${TOKEN_VARIABLE}=${t.b.token}\n`;
      /** Publish through the program itself, started in the harness, as Bun loads its `.env`. */
      const publish = async (env: string) => {
        // A run judged the change; its own pull request was closed, so this one opens the next.
        const before = t.b.fake.requests().length;
        writeFileSync(join(t.harness, ".env"), env, { mode: 0o600 });
        const child = Bun.spawn([process.execPath, CLI, "work", "publish", t.wi], {
          cwd: t.harness,
          env: { PATH: process.env["PATH"] ?? "", HOME: t.hangarRoot },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        const [out, err] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        expect(t.b.fake.requests().length).toBeGreaterThan(before);
        const pr = Number(/pull request #(\d+)/.exec(out)?.[1]);
        expect([pr > 0, out, err]).toEqual([true, out, err]);
        return String(t.b.fake.pullOf(REPO, pr)?.["body"]);
      };
      t.b.fake.interruptNextCreate("error");
      await t.b.publish(t.engine, t.wi);
      await t.engine.settle(t.wi, { actor: HARNESS });
      t.b.fake.closePull(REPO, 1);
      const body = await publish(`${token}${name}=${notes}\n`);
      expect(body).toContain(t.wi);
      expect(body).not.toContain("/#/h/");
      expect(body).not.toContain("evil.example");
      // Without that line the same command links to the Home of the shell.
      t.b.fake.closePull(REPO, 2);
      expect(await publish(token)).toContain(`(https://home.example.com/#/h/${HRN}/work/items/`);
    }, 120_000); // two starts of the program, real git children and a loopback host
  }

  test("a merge and a revert under another build's bindings say so before anything is decided, and the active build's merge links to Home", async () => {
    const t = await delivering();
    const ready = {
      ...t.b.bindings,
      repositories: [t.b.binding({ pullRequests: { draft: false } as never })],
    };
    t.b.bindings = { ...ready, specHash: SPEC_HASH };
    writeBindings(t.harness, t.b.bindings);
    await deployCeiling(t.harness, { ...MERGE_CEILING, heldOutChecks: [] });
    writeFileSync(
      join(t.hangarRoot, "settings.json"),
      JSON.stringify({ links: { baseUrl: "https://home.example.com" } }),
    );
    const published = await t.b.publish(t.engine, t.wi);
    if (!published.ok) throw new Error(published.message);
    const head = (t.b.fake.pullOf(REPO, 1)?.["head"] as { sha: string }).sha;
    t.b.fake.addCheckRun(REPO, head, { status: "completed", conclusion: "success" });
    expect(await raiseMergeDecisions(t.harness)).toMatchObject({ raised: 1 });
    const states = () => {
      const read = readActionDecisions(t.harness);
      return read.state === "present" ? read.rows.map((r) => r.state) : [];
    };
    writeBindings(t.harness, { ...ready, specHash: OTHER_SPEC_HASH });
    for (const verb of ["merge", "revert"]) {
      expect(await t.runOwn([verb, t.wi])).toEqual({
        lines: [`work ${verb}: ${NOT_ACTIVE_BINDINGS}`],
        exitCode: EXIT_FOR_ERROR.unavailable,
      });
    }
    expect(states()).toEqual(["pending"]);
    writeBindings(t.harness, t.b.bindings);
    const merged = await t.runOwn(["merge", t.wi]);
    expect([merged.exitCode, merged.lines[0]]).toEqual([
      0,
      expect.stringMatching(/ merged as [0-9a-f]{12}$/),
    ]);
    expect(t.b.fake.commentsOn(REPO, 1)).toEqual([
      `Merged from CrewHaus Home. https://home.example.com/#/h/${HRN}/work/items/${t.wi}\n`,
    ]);
  }, 60_000); // real git children and a loopback host

  /** A published pull request with its merge decision raised. */
  async function toMerge() {
    const t = await delivering();
    t.b.bindings = {
      ...t.b.bindings,
      repositories: [t.b.binding({ pullRequests: { draft: false } as never })],
      specHash: SPEC_HASH,
    };
    writeBindings(t.harness, t.b.bindings);
    await deployCeiling(t.harness, { ...MERGE_CEILING, heldOutChecks: [] });
    const published = await t.b.publish(t.engine, t.wi);
    if (!published.ok) throw new Error(published.message);
    const head = (t.b.fake.pullOf(REPO, 1)?.["head"] as { sha: string }).sha;
    t.b.fake.addCheckRun(REPO, head, { status: "completed", conclusion: "success" });
    expect(await raiseMergeDecisions(t.harness)).toMatchObject({ raised: 1 });
    const rows = () => {
      const read = readActionDecisions(t.harness);
      return read.state === "present" ? read.rows : [];
    };
    return { ...t, rows };
  }

  test("a merge the code host does not allow yet says until when it goes by itself", async () => {
    const t = await toMerge();
    t.b.fake.setMergeableState(REPO, 1, "blocked");
    const out = await t.run(["merge", t.wi]);
    expect(out.exitCode).toBe(EXIT_FOR_ERROR.conflict);
    expect(out.lines[0]).toMatch(
      /^work merge: Approved\. It merges by itself once the code host allows it, until .+, unless the harness is paused or disabled\. To stop it, close the pull request or pause the harness\.$/,
    );
    expect(t.rows().map((r) => r.state)).toEqual(["granted"]);
  }, 60_000); // real git children and a loopback host

  test("a merge the person may not decide, or whose approval is not valid any more, says which it is", async () => {
    const t = await toMerge();
    const [ana, owner] = [mintId("prn"), mintId("prn")];
    const home = { accessRoot: t.hangarRoot };
    const [row] = t.rows();
    if (row === undefined) throw new Error("no decision");
    await casAppend(decisionsLedger(t.harness), row.id, "pending", {
      ...row,
      state: "granted",
      decision: "grant",
      decidedAt: new Date().toISOString(),
      decidedByPrincipal: ana,
    } as never);
    plantProjection(t.harness, owner, [{ principal: ana, decide: "maintainer" }], home);
    const first = async () => (await t.run(["merge", t.wi])).lines[0];
    expect(await first()).toBe(
      "work merge: not merged: a maintainer or the owner of this harness may merge this",
    );
    expect(t.rows().map((r) => r.state)).toEqual(["granted"]);
    plantProjection(t.harness, owner, [], home);
    expect(await first()).toBe(
      "work merge: not merged: whoever approved this may not decide it any more. It needs a new decision: a maintainer or the owner of this harness can merge it again",
    );
    expect(t.rows().map((r) => r.state)).toEqual(["superseded", "pending"]);
  }, 60_000); // real git children and a loopback host

  test("a change no run judged is not published, and the next step is named", async () => {
    const t = await delivering();
    plainGit(join(t.harness, ".crewhaus/workspaces/app/wt", t.wi.slice(3, 13).toLowerCase()), [
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "By hand",
    ]);
    const out = await t.run(["publish", t.wi]);
    expect(out.exitCode).toBe(EXIT_FOR_ERROR.conflict);
    expect(out.lines[0]).toStartWith("work publish: not published: ");
    expect(t.b.hostWrites().filter((x) => x.path.endsWith("/pulls"))).toEqual([]);
    const bare = await t.b.item({ title: "Nothing yet" });
    const none = await t.run(["publish", bare]);
    expect(none.exitCode).toBe(EXIT_FOR_ERROR.conflict);
    expect(none.lines.join("\n")).toContain(`crewhaus work start ${bare}`);
    expect((await t.run(["publish", "wi_nope"])).exitCode).toBe(EXIT_FOR_ERROR.invalid);
  }, 60_000); // real git children and a loopback host
});

type WorkPage = {
  actionsFor(
    item: Record<string, unknown>,
    can: Record<string, boolean>,
    hrn: string,
  ): ReadonlyArray<{ readonly id: string; readonly twin: string }>;
  declineTwin(wi: string, reason: string, hrn: string): string;
  rankTwin(wi: string, above: string, scope: string, hrn: string): string;
};

/** A twin as argv for `runWorkCommand`: no `crewhaus work`, no `--harness` (the world adds it). */
function argvOf(twin: string, fill: Readonly<Record<string, string>> = {}): string[] {
  const words = twin.split(" ").map((w) => fill[w] ?? w);
  expect(words.slice(0, 2)).toEqual(["crewhaus", "work"]);
  const at = words.indexOf("--harness");
  expect(at).toBeGreaterThan(-1);
  return [...words.slice(2, at), ...words.slice(at + 2)];
}

describe("the Work page's twins, run", () => {
  test("Add note, Decline and Move above… do what the page does", async () => {
    const url = new URL("../../../packages/hangar-ui/assets/js/views/work.js", import.meta.url)
      .href;
    const page = (await import(url)) as WorkPage;
    const w = world();
    const store = openWorkStore(w.harness);
    const a = await store.create({ title: "Fix the date parser", kind: "fix" }, PERSON_ACTOR);
    if (!a.ok) throw new Error(a.message);
    const b = await store.create({ title: "Update the parser", kind: "fix" }, PERSON_ACTOR);
    if (!b.ok) throw new Error(b.message);
    const can = { "h.run.submit": true, "h.control": true };
    const edit = page.actionsFor(a.item, can, HRN).find((x) => x.id === "edit")?.twin ?? "";
    const noted = await w.run(argvOf(edit, { "<text>": "Seen twice." }));
    expect(`${noted.exitCode} ${noted.lines.join(" ")}`).toStartWith("0");
    const read = store.get(a.item.id);
    expect("ok" in read ? undefined : read.item.rev).toBe(2);

    const ranked = await w.run(argvOf(page.rankTwin(b.item.id, a.item.id, "item", HRN)));
    expect(ranked.exitCode).toBe(0);

    const proposed = await store.propose(
      { title: "Add CSV export", kind: "fix", basis: "speculative" },
      { by: "sys:runtime", via: "tool", role: "harness" },
    );
    if (!proposed.ok) throw new Error(proposed.message);
    const declined = await w.run(argvOf(page.declineTwin(proposed.item.id, "not-now", HRN)));
    expect(declined.exitCode).toBe(0);
    expect(store.get(proposed.item.id)).toMatchObject({
      item: { state: "closed", outcome: "declined" },
    });
  });
});

describe("what work merge and work revert say", () => {
  const wi = "wi_01m76e6f05hp514w9j4v3qymka";
  test("a revert pull request left open is named, so a person can finish it", () => {
    const line = mergeOutcomeLine("revert", wi, {
      state: "failed",
      outcome: { code: "precondition_failed", message: "refused" },
      effects: [{ kind: "work.revert", ref: `x/work/${wi}`, status: "failed", observed: "13" }],
    } as never);
    expect(line).toBe(
      "work revert: revert pull request #13 is open and not merged; once its checks pass, revert again or merge it on the code host",
    );
  });

  test("a known cause is said in words, and a running or unconfirmed one is not a failure", () => {
    const of = (verb: "merge" | "revert", state: string, code?: string) =>
      mergeOutcomeLine(verb, wi, {
        state,
        ...(code !== undefined ? { outcome: { code, message: "refused" } } : {}),
      } as never);
    expect(of("merge", "failed", "conflict")).toContain(
      "the pull request changed after this was asked",
    );
    expect(of("merge", "failed", "precondition_failed")).toContain(
      "the code host would not merge it",
    );
    expect(of("merge", "failed", "precondition_failed")).toEndWith("It needs a new decision");
    // An approval that is kept merges by itself for a while, and then waits for a person.
    const until = Date.parse("2026-12-29T14:20:00.000Z");
    const kept = (now: number) =>
      mergeOutcomeLine(
        "merge",
        wi,
        { state: "failed", outcome: { code: "precondition_failed", message: "refused" } } as never,
        { mergesUntil: new Date(until).toISOString(), now },
      );
    const at = new Date(until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    expect(kept(until - 1)).toBe(
      `work merge: Approved. It merges by itself once the code host allows it, until ${at}, unless the harness is paused or disabled. To stop it, close the pull request or pause the harness.`,
    );
    expect(kept(until)).toBe(
      "work merge: Approved, but not merged in time. Merge it again when its checks have passed.",
    );
    for (const state of ["unknown", "accepted", "running"]) {
      expect(of("merge", state)).toContain("has not confirmed it yet");
    }
  });

  test("a merge that is refused says why, where its effect does", () => {
    const refused = { state: "failed", outcome: { code: "forbidden", message: "refused" } };
    const said = (effects?: readonly unknown[]) =>
      mergeOutcomeLine("merge", wi, { ...refused, ...(effects && { effects }) } as never);
    expect(said([{ kind: "work.merge", status: "failed", note: "ask the owner" }])).toBe(
      "work merge: not merged: ask the owner",
    );
    expect(said()).toContain("you may not do this on this harness");
  });

  test("a revert that conflicts and a pull request that is not merged are told apart", () => {
    const of = (effects: readonly unknown[]) =>
      mergeOutcomeLine("revert", wi, {
        state: "failed",
        outcome: { code: "conflict", message: "refused" },
        effects,
      } as never);
    expect(of([{ kind: "work.revert", ref: `x/work/${wi}`, status: "failed" }])).toBe(
      "work revert: not reverted: it can't be undone cleanly from here; a person finishes it on the code host",
    );
    expect(of([])).toBe(
      "work revert: not reverted: the code host doesn't show this pull request merged into its base",
    );
  });
});

describe("what a harness proposed prints with its controls escaped", () => {
  test("work list and work show, as text and as --json", async () => {
    const w = world();
    const title = `Tidy \u001b]52;c;Y2xpcA==\u0007 the ${PLANTED.slice(1).join(" ")} notes`;
    const goal = "Hide \u001b[8mthis\u001b[0m\nsecond line \u202e";
    const proposed = await openWorkStore(w.harness).propose(
      {
        title,
        goal,
        acceptance: [`passes \u009b31m ${PLANTED[6]}`],
        kind: "fix",
        basis: "speculative",
      },
      { by: "sys:runtime", via: "tool", role: "harness" },
    );
    if (!proposed.ok) throw new Error(proposed.message);
    const wi = proposed.item.id;

    const listed = (await w.run(["list", "--state", "all"])).lines.join("\n");
    expect(rawMarks(listed)).toEqual([...noneRaw]);
    expect(listed).toContain("Tidy \\u001b]52;c;Y2xpcA==\\u0007 the");

    const shown = await w.run(["show", wi]);
    const text = shown.lines.join("\n");
    expect(rawMarks(text)).toEqual([...noneRaw]);
    expect(text).toContain("Tidy \\u001b]52;c;Y2xpcA==\\u0007 the");
    expect(text).toContain("Hide \\u001b[8mthis\\u001b[0m");
    // The goal's own line break still starts its next line.
    expect(shown.lines).toContain("    second line \\u202e");
    expect(text).toContain("passes \\u009b31m \\u{e0041}");

    for (const argv of [
      ["list", "--state", "all", "--json"],
      ["show", wi, "--json"],
    ]) {
      const json = (await w.run(argv)).lines.join("\n");
      expect(rawMarks(json)).toEqual([...noneRaw]);
      expect(json).toContain(JSON.stringify(title).slice(1, 6));
      expect(JSON.stringify(JSON.parse(json))).toContain(JSON.stringify(title).slice(1, -1));
    }
  });
});

test("a merge whose decision can't be written down ends as unavailable, any other refusal as forbidden", () => {
  expect(["unavailable", "forbidden", "expired"].map(undecidedExit)).toEqual([52, 51, 51]);
});

test("a merge that was not made says what its receipt's effect says, else the outcome's sentence", () => {
  const outcome = { code: "unavailable", message: "not done" } as const;
  const effect = { kind: "work.merge", status: "failed", note: "the approval is kept" } as const;
  const said = (effects: readonly (typeof effect)[]) =>
    mergeOutcomeLine("merge", "wi_1", { state: "failed", outcome, effects });
  expect(said([effect])).toBe("work merge: not merged: the approval is kept");
  expect(said([])).toBe("work merge: not merged: not done");
});
