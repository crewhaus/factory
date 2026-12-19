/**
 * The creation area's commands: connections in Home's records, bindings in the harness's,
 * the build check on a binding, and what a retire ends.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type CommandReceipt, mintId } from "@crewhaus/control-contract";
import {
  connectionBindingsFileOf,
  foldConnections,
  projectEventsLedger,
  projectUsageFileOf,
  readConnectionBindings,
  readPage,
  readProjectUsage,
  readSubjects,
} from "@crewhaus/control-records";
import { writeBindings } from "@crewhaus/tool-work/workspace";
import { AREA_RUNTIMES, compositionProblems } from "./areas";
import {
  CREATION_RUNTIME,
  type ConnectionCaller,
  type ConnectionHome,
  type ProjectPlan,
  REPOSITORY_BINDINGS_REVOKER,
  projectCommands,
} from "./areas/creation";
import { NOW, type Rig, removeTempDirs, rig, tempDir } from "./test-helpers";

afterEach(removeTempDirs);

const HRN = "hrn_0123456789abcdef";
const OWNER = mintId("prn");
const MANAGER: ConnectionCaller = { by: OWNER, managesRegistry: true };

function homeOf(r: Rig): ConnectionHome {
  return { hangarRoot: r.hangarRoot, harnessDirs: () => [r.harness], now: () => NOW };
}

async function submit(
  r: Rig,
  kind: string,
  plan: ProjectPlan | Promise<ProjectPlan>,
  ledger: "workspace" | "harness",
): Promise<{
  receipt?: CommandReceipt;
  value?: Record<string, unknown>;
  refusal?: string;
  verb?: string | null;
}> {
  const planned = await plan;
  if (!planned.ok) {
    return {
      refusal: `${planned.refusal.code} ${planned.refusal.reason}`,
      ...(planned.refusal.verb !== undefined ? { verb: planned.refusal.verb } : {}),
    };
  }
  const answer = await r.service.commands.submit(
    {
      kind,
      target: `home/harness/${HRN}`,
      ledger: ledger === "workspace" ? "workspace" : { harness: r.harness },
      via: "cli",
    },
    planned.effect,
  );
  if (!answer.ok) throw new Error(answer.refusal.message);
  return {
    receipt: answer.receipt,
    ...(answer.value !== undefined ? { value: answer.value as Record<string, unknown> } : {}),
  };
}

const BUILD_BINDING = {
  name: "app",
  host: "github" as const,
  repo: "acme/app",
  base: "trunk",
  branchPrefix: "crewhaus/",
  checks: [],
  checkTimeoutMs: 600_000,
  pullRequests: {
    draft: true,
    maxFiles: 20,
    maxLines: 800,
    revalidate: "rebase" as const,
    require: ["acceptance" as const],
  },
  server: { api: "https://api.github.com", git: "https://github.com" },
};

describe("connections", () => {
  test("add a repository, then bind it, then removing it is refused while bound, and allowed once unbound", async () => {
    const r = rig();
    const home = homeOf(r);
    const work = projectCommands();
    const added = await submit(
      r,
      "connections.repositories.add",
      work.add(home, MANAGER, { provider: "github", repo: "acme/widgets" }),
      "workspace",
    );
    expect(added.receipt?.state).toBe("succeeded");
    const con = added.value?.["connection"] as string;
    const fold = foldConnections(r.hangarRoot);
    expect(fold.ok && fold.connections.map((c) => [c.id, c.state, c.owner])).toEqual([
      [con, "pending", added.receipt?.actor],
    ]);
    const subjects = readSubjects(r.hangarRoot);
    expect(subjects.state === "present" && subjects.subjects[con]?.repo).toBe("acme/widgets");

    const again = await submit(
      r,
      "connections.repositories.add",
      work.add(home, MANAGER, { provider: "github", repo: "acme/widgets" }),
      "workspace",
    );
    expect(again.refusal).toBe("conflict already_connected");

    const head = { harnessDir: r.harness, harness: HRN, now: () => NOW };
    const caller = { by: added.receipt?.actor as string, managesRegistry: false };
    const bound = await submit(
      r,
      "connections.bind",
      work.bind(home, head, caller, { name: "widgets", connection: con, scope: "propose" }),
      "harness",
    );
    expect(bound.receipt?.state).toBe("succeeded");
    const read = readConnectionBindings(r.harness);
    expect(read.state === "present" && read.file.bindings["widgets"]).toMatchObject({
      connection: con,
      provider: "github",
      scope: "propose",
      repo: "acme/widgets",
      cmd: bound.receipt?.id,
    });
    // The managed clone's directory is made with the binding, so a run that starts later
    // counts the clone beside it as the engine's.
    expect(statSync(join(r.harness, ".crewhaus", "workspaces", "widgets")).isDirectory()).toBe(
      true,
    );
    expect(existsSync(join(r.harness, ".crewhaus", "workspaces", "widgets", "repo"))).toBe(false);

    const busy = await submit(
      r,
      "connections.remove",
      work.remove(home, MANAGER, con),
      "workspace",
    );
    expect(busy.refusal).toBe("conflict connection_bound");
    expect(busy.verb).toBe("crewhaus repo unbind");

    expect(
      (await submit(r, "connections.unbind", work.unbind(head, "widgets"), "harness")).receipt
        ?.state,
    ).toBe("succeeded");
    const removed = await submit(
      r,
      "connections.remove",
      work.remove(home, MANAGER, con),
      "workspace",
    );
    expect(removed.receipt?.state).toBe("succeeded");
    const after = foldConnections(r.hangarRoot);
    expect(after.ok && after.connections).toEqual([]);
  });

  test("a local folder is added by its real path and bound to read only", async () => {
    const r = rig();
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "creation-folder-")));
    const work = projectCommands();
    const added = await submit(
      r,
      "connections.repositories.add",
      work.add(homeOf(r), MANAGER, { provider: "local", path: folder }),
      "workspace",
    );
    const con = added.value?.["connection"] as string;
    const head = { harnessDir: r.harness, harness: HRN };
    const propose = await work.bind(homeOf(r), head, MANAGER, {
      name: "notes",
      connection: con,
      scope: "propose",
    });
    expect(!propose.ok && propose.refusal.reason).toBe("invalid_field");
    const missing = await work.add(homeOf(r), MANAGER, {
      provider: "local",
      path: join(folder, "nope"),
    });
    expect(!missing.ok && missing.refusal.reason).toBe("folder_unreadable");
  });

  test("who may bind: the connection's owner, or a registry manager; another maintainer is refused and nothing is written", async () => {
    const r = rig();
    const work = projectCommands();
    const added = await submit(
      r,
      "connections.repositories.add",
      work.add(homeOf(r), MANAGER, { provider: "github", repo: "acme/widgets" }),
      "workspace",
    );
    const con = added.value?.["connection"] as string;
    const head = { harnessDir: r.harness, harness: HRN };
    const other = { by: mintId("prn"), managesRegistry: false };
    const plan = work.bind(homeOf(r), head, other, {
      name: "widgets",
      connection: con,
      scope: "read",
    });
    expect(!plan.ok && plan.refusal.code).toBe("forbidden");
    expect(readConnectionBindings(r.harness).state).toBe("absent");
    const notManager = await work.add(homeOf(r), other, { provider: "github", repo: "acme/other" });
    expect(!notManager.ok && notManager.refusal.code).toBe("forbidden");
  });

  test("a binding the build declares as another repository, or on another base, is refused connection_mismatch", async () => {
    const r = rig();
    writeBindings(r.harness, { v: 1, repositories: [BUILD_BINDING] });
    const work = projectCommands();
    const added = await submit(
      r,
      "connections.repositories.add",
      work.add(homeOf(r), MANAGER, { provider: "github", repo: "acme/widgets" }),
      "workspace",
    );
    const con = added.value?.["connection"] as string;
    const head = { harnessDir: r.harness, harness: HRN };
    const other = work.bind(homeOf(r), head, MANAGER, {
      name: "app",
      connection: con,
      scope: "propose",
    });
    expect(!other.ok && other.refusal.reason).toBe("connection_mismatch");
    const same = await submit(
      r,
      "connections.repositories.add",
      work.add(homeOf(r), MANAGER, { provider: "github", repo: "acme/app" }),
      "workspace",
    );
    const appCon = same.value?.["connection"] as string;
    const base = work.bind(homeOf(r), head, MANAGER, {
      name: "app",
      connection: appCon,
      scope: "propose",
      base: "main",
    });
    expect(!base.ok && base.refusal.reason).toBe("connection_mismatch");
    expect(readConnectionBindings(r.harness).state).toBe("absent");
    const fine = await submit(
      r,
      "connections.bind",
      work.bind(homeOf(r), head, MANAGER, { name: "app", connection: appCon, scope: "propose" }),
      "harness",
    );
    expect(fine.receipt?.state).toBe("succeeded");
    const read = readConnectionBindings(r.harness);
    expect(read.state === "present" && read.file.bindings["app"]?.base).toBe("trunk");
  });

  test("discovery with no binding names the bind command; a head with no port is not served", () => {
    const r = rig();
    const head = { harnessDir: r.harness, harness: HRN };
    const none = projectCommands({ discover: async () => ({ ok: true }) }).discover(head, []);
    expect(!none.ok && none.refusal).toMatchObject({
      reason: "needs_connection",
      verb: "crewhaus repo bind",
    });
    const exclude = projectCommands().exclude(head, mintId("src"), true);
    expect(!exclude.ok && exclude.refusal.reason).toBe("not_served");
  });
});

/** The harness's project event lines, oldest first. */
const eventsOf = (r: Rig) =>
  readPage(projectEventsLedger(r.harness), { limit: 100 })
    .items.map((item) => item.record)
    .reverse();

/** A hosted repository, connected and bound as `name`; nothing read from it yet. */
async function bound(r: Rig, name = "widgets", repo = "acme/widgets"): Promise<string> {
  const work = projectCommands();
  const added = await submit(
    r,
    "connections.repositories.add",
    work.add(homeOf(r), MANAGER, { provider: "github", repo }),
    "workspace",
  );
  const con = added.value?.["connection"] as string;
  const head = { harnessDir: r.harness, harness: HRN, now: () => NOW };
  await submit(
    r,
    "connections.bind",
    work.bind(homeOf(r), head, MANAGER, { name, connection: con, scope: "read" }),
    "harness",
  );
  return con;
}

describe("the project event log", () => {
  const AT = new Date(NOW).toISOString();

  test("bind, sync, discover and unbind each append one line, with the receipt's id and no name", async () => {
    const r = rig();
    const head = { harnessDir: r.harness, harness: HRN, now: () => NOW };
    const con = await bound(r);
    const [line] = eventsOf(r);
    expect(line).toEqual({
      v: 1,
      at: AT,
      type: "connection.bound",
      connection: con,
      cmd: expect.stringMatching(/^cmd_/),
    });
    let answer: { ok: true } | { ok: false; code: string; message: string } = { ok: true };
    const counts = { included: 3, omitted: 1, sources: 4 };
    const work = projectCommands({
      sync: async () => answer,
      discover: async () => (answer.ok ? { ...answer, counts } : answer),
    });
    const sync = () =>
      submit(r, "connections.sync", work.sync(homeOf(r), head, "widgets"), "harness");
    const discover = () => submit(r, "project.discover", work.discover(head, undefined), "harness");
    const synced = await sync();
    const discovered = await discover();
    expect(eventsOf(r).slice(1)).toEqual([
      {
        v: 1,
        at: AT,
        type: "connection.synced",
        connection: con,
        state: "connected",
        sync: "ok",
        cmd: synced.receipt?.id,
      },
      { v: 1, at: AT, type: "project.discovered", counts, cmd: discovered.receipt?.id },
    ]);
    // A sync the host refused is still a sync that ran; a discovery that failed found nothing.
    answer = { ok: false, code: "unavailable", message: "GitHub said no to acme/widgets" };
    expect((await sync()).receipt?.state).toBe("failed");
    expect((await discover()).receipt?.state).toBe("failed");
    expect(eventsOf(r).slice(3)).toMatchObject([
      { type: "connection.synced", connection: con, state: "unreachable", sync: "failed" },
    ]);
    await submit(r, "connections.unbind", work.unbind(head, "widgets"), "harness");
    expect(eventsOf(r).slice(4)).toMatchObject([{ type: "connection.unbound", connection: con }]);
    expect(JSON.stringify(eventsOf(r))).not.toContain("widgets");
  });

  test("an effect that runs again under its receipt appends nothing", async () => {
    const r = rig();
    await bound(r);
    const head = { harnessDir: r.harness, harness: HRN, now: () => NOW };
    const plan = projectCommands({ discover: async () => ({ ok: true }) }).discover(head, []);
    if (!plan.ok) throw new Error(plan.refusal.message);
    const done = await submit(r, "project.discover", plan, "harness");
    const lines = eventsOf(r).length;
    const again = await plan.effect(done.receipt as CommandReceipt);
    expect(again.settle.state).toBe("succeeded");
    expect(eventsOf(r)).toHaveLength(lines);
  });

  test("a log that cannot be written leaves the change made, and the receipt says so", async () => {
    const r = rig();
    const dir = join(r.harness, projectEventsLedger(r.harness).records.dir as string);
    mkdirSync(dirname(dir), { recursive: true });
    writeFileSync(dir, "a file where the log's directory goes");
    const con = await bound(r);
    const read = readConnectionBindings(r.harness);
    expect(read.state === "present" && read.file.bindings["widgets"]?.connection).toBe(con);
    const head = { harnessDir: r.harness, harness: HRN, now: () => NOW };
    const gone = await submit(
      r,
      "connections.unbind",
      projectCommands().unbind(head, "widgets"),
      "harness",
    );
    expect(gone.receipt?.state).toBe("succeeded");
    expect(gone.receipt?.effects).toMatchObject([
      { kind: "binding", status: "done" },
      { kind: "events", status: "failed" },
    ]);
  });
});

describe("the usage file", () => {
  const head = (r: Rig) => ({ harnessDir: r.harness, harness: HRN, now: () => NOW });

  test("only a regular file outside the harness, named whole, by a person who manages the registry", () => {
    const r = rig();
    const outside = tempDir("creation-usage-");
    const good = join(outside, "usage.csv");
    writeFileSync(good, "event,date\n");
    mkdirSync(join(outside, "folder.csv"));
    symlinkSync(good, join(outside, "link.csv"));
    writeFileSync(join(r.harness, "inside.csv"), "event,date\n");
    const work = projectCommands();
    const refusal = (path: unknown, caller = MANAGER) => {
      const plan = work.connectUsage(head(r), caller, { path } as never);
      return plan.ok ? "taken" : `${plan.refusal.code} ${plan.refusal.reason}`;
    };
    expect(refusal(good)).toBe("taken");
    for (const path of [
      "usage.csv",
      join(outside, "link.csv"),
      join(outside, "folder.csv"),
      join(outside, "missing.csv"),
      join(r.harness, "inside.csv"),
      outside,
    ]) {
      expect(`${path} ${refusal(path)}`).toBe(`${path} invalid file_unusable`);
    }
    expect(refusal(7)).toBe("invalid invalid_field");
    expect(refusal(good, { by: OWNER, managesRegistry: false })).toBe("forbidden not_allowed");
    expect(existsSync(join(r.harness, projectUsageFileOf(r.harness)))).toBe(false);
  });

  test("connect, discover with no repository, and disconnect", async () => {
    const r = rig();
    const path = join(tempDir("creation-usage-"), "usage.jsonl");
    writeFileSync(path, "");
    const work = projectCommands({ discover: async () => ({ ok: true }) });
    expect(work.disconnectUsage(head(r))).toMatchObject({
      ok: false,
      refusal: { code: "not_found", reason: "usage_unknown" },
    });
    expect(work.discover(head(r), undefined)).toMatchObject({
      ok: false,
      refusal: { reason: "needs_connection" },
    });
    const connect = () =>
      submit(r, "project.usage.connect", work.connectUsage(head(r), MANAGER, { path }), "harness");
    const done = await connect();
    expect(done.receipt).toMatchObject({
      state: "succeeded",
      effects: [{ kind: "usage", status: "done" }],
    });
    expect(readProjectUsage(r.harness)).toEqual({
      state: "present",
      file: {
        v: 1,
        path,
        format: "jsonl",
        boundAt: new Date(NOW).toISOString(),
        boundBy: done.receipt?.actor as string,
        cmd: done.receipt?.id as string,
      },
    });
    // The receipt holds no path, as no receipt does.
    expect(JSON.stringify(done.receipt)).not.toContain("usage.jsonl");
    const reconcile = CREATION_RUNTIME.reconcilers?.["project.usage.connect"];
    const ctx = { harnessDir: r.harness } as never;
    expect(await reconcile?.(done.receipt as CommandReceipt, ctx)).toBe("done");
    expect((await connect()).receipt?.effects).toMatchObject([
      { kind: "usage", status: "skipped" },
    ]);
    expect(work.discover(head(r), undefined).ok).toBe(true);
    expect(work.discover(head(r), ["app#1"])).toMatchObject({
      ok: false,
      refusal: { reason: "invalid_field" },
    });
    const gone = await submit(
      r,
      "project.usage.disconnect",
      work.disconnectUsage(head(r)),
      "harness",
    );
    expect(gone.receipt?.state).toBe("succeeded");
    expect(readProjectUsage(r.harness)).toEqual({ state: "absent" });
    expect(existsSync(path)).toBe(true);
    expect(await reconcile?.(done.receipt as CommandReceipt, ctx)).toBe("unknown");
  });
});

describe("the creation area's runtime", () => {
  test("composes with the others; the two kinds that reach the code host have reconcilers", () => {
    expect(compositionProblems(AREA_RUNTIMES)).toEqual([]);
    expect(AREA_RUNTIMES).toContain(CREATION_RUNTIME);
    expect(Object.keys(CREATION_RUNTIME.reconcilers ?? {})).toEqual(
      expect.arrayContaining(["connections.sync", "project.discover"]),
    );
  });

  test("retire: each binding's end is one event, once for the retire, and the usage file is forgotten", async () => {
    const r = rig();
    const one = await bound(r, "one", "acme/one");
    const two = await bound(r, "two", "acme/two");
    const path = join(tempDir("creation-usage-"), "usage.jsonl");
    writeFileSync(path, "");
    const head = { harnessDir: r.harness, harness: HRN };
    const work = projectCommands();
    await submit(r, "project.usage.connect", work.connectUsage(head, MANAGER, { path }), "harness");
    const before = eventsOf(r).length;
    const ctx = { harnessDir: r.harness, actor: OWNER, now: NOW, cmd: mintId("cmd") };
    expect((await REPOSITORY_BINDINGS_REVOKER.plan(ctx)).map((p) => p.kind)).toEqual([
      "repository-binding",
      "repository-binding",
      "usage-file",
    ]);
    expect(eventsOf(r)).toHaveLength(before);
    const effects = await REPOSITORY_BINDINGS_REVOKER.revoke(ctx);
    expect(effects.map((e) => [e.kind, e.status])).toEqual([
      ["retire.repository-binding", "done"],
      ["retire.repository-binding", "done"],
      ["retire.usage-file", "done"],
    ]);
    expect(eventsOf(r).slice(before)).toEqual(
      [one, two].map((connection) => ({
        v: 1,
        at: new Date(NOW).toISOString(),
        type: "connection.unbound",
        connection,
        cmd: ctx.cmd,
      })),
    );
    expect(readProjectUsage(r.harness)).toEqual({ state: "absent" });
    expect(existsSync(path)).toBe(true);
    // Run again for the same retire, there is nothing left to end and nothing more to say.
    expect(await REPOSITORY_BINDINGS_REVOKER.revoke(ctx)).toEqual([]);
    expect(eventsOf(r)).toHaveLength(before + 2);
  });

  test("retire: plan lists one item per binding and writes nothing; revoke empties the bindings, one effect each", async () => {
    const r = rig();
    const work = projectCommands();
    const added = await submit(
      r,
      "connections.repositories.add",
      work.add(homeOf(r), MANAGER, { provider: "github", repo: "acme/widgets" }),
      "workspace",
    );
    const con = added.value?.["connection"] as string;
    const head = { harnessDir: r.harness, harness: HRN };
    for (const name of ["one", "two"]) {
      await submit(
        r,
        "connections.bind",
        work.bind(homeOf(r), head, MANAGER, { name, connection: con, scope: "read" }),
        "harness",
      );
    }
    const file = join(r.harness, connectionBindingsFileOf(r.harness));
    const before = statSync(file).mtimeMs;
    const ctx = { harnessDir: r.harness, actor: OWNER, now: NOW };
    const planned = await REPOSITORY_BINDINGS_REVOKER.plan(ctx);
    expect(planned.map((p) => [p.kind, p.note])).toEqual([
      ["repository-binding", "one"],
      ["repository-binding", "two"],
    ]);
    expect(statSync(file).mtimeMs).toBe(before);
    const effects = await REPOSITORY_BINDINGS_REVOKER.revoke(ctx);
    expect(effects.map((e) => [e.kind, e.status, e.observed])).toEqual([
      ["retire.repository-binding", "done", "one"],
      ["retire.repository-binding", "done", "two"],
    ]);
    const read = readConnectionBindings(r.harness);
    expect(read.state === "present" && read.file.bindings).toEqual({});
    expect(REPOSITORY_BINDINGS_REVOKER.connections).toBe(false);
  });
});
