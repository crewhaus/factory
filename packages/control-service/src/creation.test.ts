/**
 * The creation area's commands: connections in Home's records, bindings in the harness's,
 * the build check on a binding, and what a retire ends.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ModelConnection, writeOwnerBlock } from "@crewhaus/access-control";
import { CREATION_COMMAND_KINDS, type CommandReceipt, mintId } from "@crewhaus/control-contract";
import {
  type HomeInstallationBinding,
  type LedgerRecord,
  appendConnection,
  casAppend,
  changeConnections,
  connectionBindingsFileOf,
  connectionLineFrom,
  connectionSubjectDigest,
  controlPaths,
  deploymentsLedger,
  foldConnections,
  projectEventsLedger,
  projectUsageFileOf,
  readConnectionBindings,
  readDeployments,
  readHomeInstallationBindings,
  readPage,
  readProjectUsage,
  readSubjects,
  writeHarnessIdentity,
  writeHomeInstallationBinding,
  writeSubjects,
} from "@crewhaus/control-records";
import { refreshLeases } from "@crewhaus/github-app";
import {
  HARNESS_IDENTITY_REL,
  HOME_ACCESS_REL,
  readRecordedAccess,
  unbindCommand,
} from "@crewhaus/harness-registry";
import { readLease, shellWord } from "@crewhaus/tool-codehost/credentials";
import { writeBindings } from "@crewhaus/tool-work/workspace";
// The GitHub App package's own test set-up: a Home with a connected app and a fake GitHub.
import {
  type Interrupt,
  REVOKE,
  type TestHome,
  inJson,
  interrupting,
  removeRoots,
  seedHome,
  timeOf,
} from "../../github-app/src/test-helpers";
import { fakeGitHub } from "../../service-fakes/src/index";
import { OTHER_SPEC_HASH, bindActiveBuild } from "../../tool-work/src/workspace/test-helpers";
import { AREA_RUNTIMES, compositionProblems } from "./areas";
import {
  CREATION_RUNTIME,
  type ConnectionCaller,
  type ConnectionHome,
  MODEL_SETTINGS_REF,
  MODEL_SET_KIND,
  type ProjectPlan,
  REPOSITORY_BINDINGS_REVOKER,
  modelSetBody,
  projectCommands,
} from "./areas/creation";
import { unfinishedLines } from "./areas/lease-effects";
import {
  NOW,
  type Rig,
  fakeProbe,
  plantRehearsal,
  readyBuild,
  removeTempDirs,
  rig,
  tempDir,
} from "./test-helpers";

afterEach(removeTempDirs);

const HRN = "hrn_0123456789abcdef";
const OWNER = mintId("prn");
const MANAGER: ConnectionCaller = { by: OWNER, managesRegistry: true };

function homeOf(r: Rig): ConnectionHome {
  return {
    hangarRoot: r.hangarRoot,
    harnessDirs: () => [r.harness],
    registeredDirs: () => [{ id: HRN, dir: r.harness }],
    now: () => NOW,
  };
}

async function submit(
  r: Rig,
  kind: string,
  plan: ProjectPlan | Promise<ProjectPlan>,
  /** `binding`: Home's ledger, for a change made at this harness. */
  ledger: "workspace" | "binding" | "harness",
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
      ledger: ledger === "harness" ? { harness: r.harness } : "workspace",
      ...(ledger === "binding" ? { onHarness: r.harness } : {}),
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

async function addFolder(r: Rig, path: string): Promise<string> {
  const added = await submit(
    r,
    "connections.repositories.add",
    projectCommands().add(homeOf(r), MANAGER, { provider: "local", path }),
    "workspace",
  );
  return added.value?.["connection"] as string;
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
      "binding",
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
    expect(busy.verb).toBe(`crewhaus repo unbind widgets --harness ${HRN}`);

    expect(
      (await submit(r, "connections.unbind", work.unbind(home, head, "widgets"), "binding")).receipt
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
    await bindActiveBuild(r.harness, { v: 1, repositories: [BUILD_BINDING] });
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
      "binding",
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
    await submit(r, "connections.unbind", work.unbind(homeOf(r), head, "widgets"), "harness");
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
    // A check that failed names both: why it failed, and that no open page was told.
    const synced = await submit(
      r,
      "connections.sync",
      projectCommands({
        sync: async () => ({ ok: false, code: "unavailable", message: "no answer" }),
      }).sync(homeOf(r), head, "widgets"),
      "harness",
    );
    expect(synced.receipt).toMatchObject({
      state: "failed",
      effects: [{ kind: "events", status: "failed", note: expect.any(String) }],
    });
    expect(synced.value).toEqual({ problem: "no answer" });
    const gone = await submit(
      r,
      "connections.unbind",
      projectCommands().unbind(homeOf(r), head, "widgets"),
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

describe("use-grants, removal everywhere, and each credential's own server", () => {
  async function addRepo(r: Rig, repo: string, by = MANAGER): Promise<string> {
    const added = await submit(
      r,
      "connections.repositories.add",
      projectCommands().add(homeOf(r), by, {
        provider: "github",
        repo,
        credentialRef: { kind: "env", name: "ACME_TOKEN" },
      }),
      "workspace",
    );
    return added.value?.["connection"] as string;
  }

  test("a member with no grant is refused bind; granted, they bind; ungranted, refused again, the binding kept", async () => {
    const r = rig();
    const work = projectCommands();
    const con = await addRepo(r, "acme/widgets");
    const member = mintId("prn");
    const caller = { by: member, managesRegistry: false };
    const head = { harnessDir: r.harness, harness: HRN };
    const bind = (name: string) =>
      work.bind(homeOf(r), head, caller, { name, connection: con, scope: "read" });
    expect(
      !bind("widgets").ok && (bind("widgets") as { refusal: { code: string } }).refusal.code,
    ).toBe("forbidden");
    const stranger = work.grant(homeOf(r), caller, con, member, true);
    expect(!stranger.ok && stranger.refusal.code).toBe("forbidden");
    const granted = await submit(
      r,
      "connections.grant",
      work.grant(homeOf(r), MANAGER, con, member, true),
      "workspace",
    );
    expect(granted.receipt?.state).toBe("succeeded");
    const bound = await submit(r, "connections.bind", bind("widgets"), "binding");
    expect(bound.receipt?.state).toBe("succeeded");
    await submit(
      r,
      "connections.ungrant",
      work.grant(homeOf(r), MANAGER, con, member, false),
      "workspace",
    );
    const again = bind("widgets-two");
    expect(!again.ok && again.refusal.code).toBe("forbidden");
    const read = readConnectionBindings(r.harness);
    expect(read.state === "present" && read.file.bindings["widgets"]?.connection).toBe(con);
  });

  test("removal is refused while an archived harness binds it, and when a folder cannot be read", async () => {
    const r = rig();
    const work = projectCommands();
    const con = await addRepo(r, "acme/widgets");
    const head = { harnessDir: r.harness, harness: HRN };
    await submit(
      r,
      "connections.bind",
      work.bind(homeOf(r), head, MANAGER, { name: "widgets", connection: con, scope: "read" }),
      "binding",
    );
    // The live list leaves the archived harness out; every registry entry does not.
    const archivedOnly: ConnectionHome = {
      ...homeOf(r),
      harnessDirs: () => [],
      registeredDirs: () => [{ id: HRN, dir: r.harness }],
    };
    const bound = work.remove(archivedOnly, MANAGER, con);
    expect(!bound.ok && bound.refusal.reason).toBe("connection_bound");
    const missing: ConnectionHome = {
      ...homeOf(r),
      registeredDirs: () => [{ id: "hrn_fedcba9876543210", dir: join(r.harness, "gone") }],
    };
    const unreadable = work.remove(missing, MANAGER, con);
    expect(!unreadable.ok && unreadable.refusal).toMatchObject({
      code: "unavailable",
      verb: "crewhaus harness relocate hrn_fedcba9876543210 <folder>",
    });
    // A folder that is there with bindings nobody can read is not one to relocate.
    const torn = join(r.harness, connectionBindingsFileOf(r.harness));
    writeFileSync(torn, "{");
    const drop = work.remove(archivedOnly, MANAGER, con);
    expect(!drop.ok && drop.refusal).toMatchObject({
      reason: "harness_unreadable",
      verb: `crewhaus harness remove ${HRN}`,
    });
    expect(!unreadable.ok && unreadable.refusal.message).toContain("hrn_fedcba9876543210");
  });

  test("a removal line keeps the connection's own kind", async () => {
    const r = rig();
    const work = projectCommands();
    const con = await addRepo(r, "acme/widgets");
    const home: ConnectionHome = { ...homeOf(r), registeredDirs: () => [] };
    await submit(r, "connections.remove", work.remove(home, MANAGER, con), "workspace");
    const fold = foldConnections(r.hangarRoot, { withRemoved: true });
    expect(fold.ok && fold.connections.find((c) => c.id === con)).toMatchObject({
      kind: "repository",
      state: "removed",
    });
  });

  test("an env connection is bound only where the build names its own server, and the binding records that server", async () => {
    const r = rig();
    const work = projectCommands();
    const head = { harnessDir: r.harness, harness: HRN };
    const ghe = { api: "https://ghe.example.com/api/v3", git: "https://ghe.example.com" };
    await bindActiveBuild(r.harness, {
      v: 1,
      repositories: [{ ...BUILD_BINDING, repo: "acme/widgets", server: ghe }],
    });
    // Added for GitHub's own server: the build's other server is refused.
    const github = await addRepo(r, "acme/widgets");
    const bindGithub = () =>
      work.bind(homeOf(r), head, MANAGER, { name: "app", connection: github, scope: "propose" });
    // Another build's file says nothing of where the active one delivers.
    const repositories = [{ ...BUILD_BINDING, repo: "acme/widgets", server: ghe }];
    writeBindings(r.harness, { v: 1, repositories, specHash: OTHER_SPEC_HASH });
    expect(bindGithub().ok).toBe(true);
    await bindActiveBuild(r.harness, { v: 1, repositories });
    const refused = bindGithub();
    expect(!refused.ok && refused.refusal).toMatchObject({
      code: "conflict",
      reason: "connection_mismatch",
      field: "name",
    });
    expect(readConnectionBindings(r.harness).state).toBe("absent");
    // A server that is not an origin is refused before anything is written.
    const bad = await projectCommands().add(homeOf(r), MANAGER, {
      provider: "github",
      repo: "acme/other",
      credentialRef: { kind: "env", name: "ACME_TOKEN" },
      apiOrigin: "https://ghe.example.com/api/v3",
    });
    expect(!bad.ok && bad.refusal).toMatchObject({ reason: "invalid_field", field: "apiOrigin" });
    // Added for that server, it binds, and the binding names the server.
    const added = await submit(
      r,
      "connections.repositories.add",
      projectCommands().add(homeOf(r), MANAGER, {
        provider: "github",
        repo: "acme/gadgets",
        credentialRef: { kind: "env", name: "GHE_TOKEN" },
        apiOrigin: "https://ghe.example.com",
      }),
      "workspace",
    );
    const ghCon = added.value?.["connection"] as string;
    await bindActiveBuild(r.harness, {
      v: 1,
      repositories: [{ ...BUILD_BINDING, repo: "acme/gadgets", server: ghe }],
    });
    const bound = await submit(
      r,
      "connections.bind",
      work.bind(homeOf(r), head, MANAGER, { name: "app", connection: ghCon, scope: "propose" }),
      "binding",
    );
    expect(bound.receipt?.state).toBe("succeeded");
    const read = readConnectionBindings(r.harness);
    expect(read.state === "present" && read.file.bindings["app"]).toMatchObject({
      credentialRef: { kind: "env", name: "GHE_TOKEN" },
      apiOrigin: "https://ghe.example.com",
    });
  });

  test("a connection with no credential keeps the server it was added for, and is bound only there", async () => {
    const r = rig();
    const work = projectCommands();
    const head = { harnessDir: r.harness, harness: HRN };
    const added = await submit(
      r,
      "connections.repositories.add",
      work.add(homeOf(r), MANAGER, {
        provider: "github",
        repo: "acme/widgets",
        apiOrigin: "https://ghe.example.com",
      }),
      "workspace",
    );
    const con = added.value?.["connection"] as string;
    const bind = (name: string) =>
      work.bind(homeOf(r), head, MANAGER, { name, connection: con, scope: "read" });
    const build = (server: { api: string; git: string }) =>
      bindActiveBuild(r.harness, {
        v: 1,
        repositories: [{ ...BUILD_BINDING, repo: "acme/widgets", server }],
      });
    await build({ api: "https://api.github.com", git: "https://github.com" });
    const other = bind("app");
    expect(!other.ok && other.refusal).toMatchObject({
      code: "conflict",
      reason: "connection_mismatch",
      message: expect.stringContaining("https://ghe.example.com"),
    });
    await build({ api: "https://ghe.example.com/api/v3", git: "https://ghe.example.com" });
    // Under a name the build declares, and under one it does not.
    for (const name of ["app", "second"]) {
      expect((await submit(r, "connections.bind", bind(name), "binding")).receipt?.state).toBe(
        "succeeded",
      );
      const read = readConnectionBindings(r.harness);
      const bound = read.state === "present" ? read.file.bindings[name] : undefined;
      expect(bound?.apiOrigin).toBe("https://ghe.example.com");
      expect(bound).not.toHaveProperty("credentialRef");
    }
  });

  test("a company's GitHub at ghe.com is one server under either of its origins", async () => {
    const r = rig();
    const work = projectCommands();
    const server = { api: "https://api.acme.ghe.com", git: "https://acme.ghe.com" };
    await bindActiveBuild(r.harness, {
      v: 1,
      repositories: [{ ...BUILD_BINDING, repo: "acme/widgets", server }],
    });
    const add = (apiOrigin: string) =>
      submit(
        r,
        "connections.repositories.add",
        work.add(homeOf(r), MANAGER, {
          provider: "github",
          repo: "acme/widgets",
          credentialRef: { kind: "env", name: "GHE_TOKEN" },
          apiOrigin,
        }),
        "workspace",
      );
    const con = (await add(server.git)).value?.["connection"] as string;
    expect((await add(server.api)).refusal).toBe("conflict already_connected");
    const other = (await add("https://api.other.ghe.com")).value?.["connection"] as string;
    const head = { harnessDir: r.harness, harness: HRN };
    const bind = (connection: string) =>
      work.bind(homeOf(r), head, MANAGER, { name: "app", connection, scope: "propose" });
    const wrong = bind(other);
    expect(!wrong.ok && wrong.refusal.reason).toBe("connection_mismatch");
    expect((await submit(r, "connections.bind", bind(con), "binding")).receipt?.state).toBe(
      "succeeded",
    );
    const read = readConnectionBindings(r.harness);
    expect(read.state === "present" && read.file.bindings["app"]?.apiOrigin).toBe(server.api);
  });

  test("an installation's repository bound where the build names another server is refused connection_mismatch", async () => {
    const r = rig();
    await bindActiveBuild(r.harness, {
      v: 1,
      repositories: [
        {
          ...BUILD_BINDING,
          repo: "acme/widgets",
          server: { api: "https://ghe.example.com/api/v3", git: "https://ghe.example.com" },
        },
      ],
    });
    const work = projectCommands();
    // A repository reached through a GitHub App installation on github.com.
    const con = mintId("con");
    const installation = mintId("con");
    const wrote = await appendConnection(r.hangarRoot, {
      v: 1,
      at: new Date(NOW).toISOString(),
      id: con,
      event: "added",
      state: "pending",
      kind: "repository",
      provider: "github",
      owner: OWNER,
      installation,
      repoId: 7,
      credentialRef: { kind: "installation", connection: installation, repoId: 7 },
      subjectDigest: await connectionSubjectDigest(r.hangarRoot, "github", "acme/widgets"),
    });
    expect(wrote).toMatchObject({ ok: true });
    const subjects = readSubjects(r.hangarRoot);
    await writeSubjects(
      r.hangarRoot,
      { con, subject: { label: "acme/widgets", repo: "acme/widgets", host: "github.com" } },
      subjects.state === "present" ? subjects.rev : 0,
    );
    const head = { harnessDir: r.harness, harness: HRN };
    const plan = work.bind(homeOf(r), head, MANAGER, {
      name: "app",
      connection: con,
      scope: "read",
    });
    expect(!plan.ok && plan.refusal).toMatchObject({
      reason: "connection_mismatch",
      field: "name",
    });
    expect(readConnectionBindings(r.harness).state).toBe("absent");
    // The API the app is on and another server's git is a mismatch too: the token reaches both.
    for (const server of [
      { api: "https://api.github.com", git: "https://ghe.example.com" },
      { api: "https://ghe.example.com", git: "https://github.com" },
    ]) {
      await bindActiveBuild(r.harness, {
        v: 1,
        repositories: [{ ...BUILD_BINDING, repo: "acme/widgets", server }],
      });
      const mixed = work.bind(homeOf(r), head, MANAGER, {
        name: "app",
        connection: con,
        scope: "read",
      });
      expect(!mixed.ok && mixed.refusal.reason).toBe("connection_mismatch");
    }
    expect(readHomeInstallationBindings(r.hangarRoot).state).toBe("absent");
  });

  test("a repository with its own variable is refused where only the build's git server differs, and can be added again for another server", async () => {
    const r = rig();
    const work = projectCommands();
    const own = (apiOrigin?: string) =>
      submit(
        r,
        "connections.repositories.add",
        work.add(homeOf(r), MANAGER, {
          provider: "github",
          repo: "acme/widgets",
          credentialRef: { kind: "env", name: "ACME_HOST" },
          ...(apiOrigin !== undefined ? { apiOrigin } : {}),
        }),
        "workspace",
      );
    const con = (await own()).value?.["connection"] as string;
    await bindActiveBuild(r.harness, {
      v: 1,
      repositories: [
        {
          ...BUILD_BINDING,
          repo: "acme/widgets",
          server: { api: "https://api.github.com", git: "https://ghe.example.com" },
        },
      ],
    });
    const head = { harnessDir: r.harness, harness: HRN };
    const plan = work.bind(homeOf(r), head, MANAGER, {
      name: "app",
      connection: con,
      scope: "propose",
    });
    expect(!plan.ok && plan.refusal).toMatchObject({
      reason: "connection_mismatch",
      message: expect.stringContaining("git from https://ghe.example.com"),
    });
    // The same owner/name on another server is another repository; on its own server it is not.
    const there = await own("https://ghe.example.com");
    expect(there.receipt?.state).toBe("succeeded");
    expect(there.value?.["connection"]).not.toBe(con);
    expect((await own("https://ghe.example.com")).refusal).toBe("conflict already_connected");
    expect((await own("https://api.github.com")).refusal).toBe("conflict already_connected");
  });

  test("binding an installation's repository records it on Home's side, at its scope; unbinding drops the record", async () => {
    const r = rig();
    const con = mintId("con");
    const installation = mintId("con");
    const wrote = await appendConnection(r.hangarRoot, {
      v: 1,
      at: new Date(NOW).toISOString(),
      id: con,
      event: "added",
      state: "pending",
      kind: "repository",
      provider: "github",
      owner: OWNER,
      installation,
      repoId: 7,
      credentialRef: { kind: "installation", connection: installation, repoId: 7 },
      subjectDigest: await connectionSubjectDigest(r.hangarRoot, "github", "acme/widgets"),
    });
    expect(wrote).toMatchObject({ ok: true });
    await writeSubjects(
      r.hangarRoot,
      { con, subject: { label: "acme/widgets", repo: "acme/widgets", host: "github.com" } },
      0,
    );
    const head = { harnessDir: r.harness, harness: HRN };
    const record = () => {
      const read = readHomeInstallationBindings(r.hangarRoot);
      return read.state === "present" ? read.bindings[HRN]?.["app"] : undefined;
    };
    for (const scope of ["read", "propose"] as const) {
      const bound = await submit(
        r,
        "connections.bind",
        projectCommands().bind(homeOf(r), head, MANAGER, { name: "app", connection: con, scope }),
        "binding",
      );
      expect(bound.receipt?.state).toBe("succeeded");
      expect(record()).toEqual({ connection: con, repoId: 7, repo: "acme/widgets", scope });
    }
    const unbound = await submit(
      r,
      "connections.unbind",
      projectCommands().unbind(homeOf(r), head, "app"),
      "binding",
    );
    expect(unbound.receipt?.state).toBe("succeeded");
    expect(record()).toBeUndefined();
    // Each bind and the unbind is one event of the harness's own log, naming the connection.
    expect(eventsOf(r).map((e) => [e["type"], e["connection"]])).toEqual([
      ["connection.bound", con],
      ["connection.bound", con],
      ["connection.unbound", con],
    ]);
    // Bound to read where it could propose is a change too; what Home alone held ends once.
    for (const scope of ["propose", "read"] as const) {
      await submit(
        r,
        "connections.bind",
        projectCommands().bind(homeOf(r), head, MANAGER, { name: "app", connection: con, scope }),
        "binding",
      );
    }
    rmSync(join(r.harness, connectionBindingsFileOf(r.harness)));
    await submit(
      r,
      "connections.unbind",
      projectCommands().unbind(homeOf(r), head, "app"),
      "binding",
    );
    expect(
      eventsOf(r)
        .slice(3)
        .map((e) => e["type"]),
    ).toEqual(["connection.bound", "connection.bound", "connection.unbound"]);
  });

  test("a folder Home does not list: its own entry goes, and that is one event", async () => {
    const r = rig();
    const con = await bound(r);
    const head = { harnessDir: r.harness, harness: HRN };
    const home: ConnectionHome = { ...homeOf(r), registeredDirs: () => [] };
    const before = eventsOf(r).length;
    const gone = await submit(
      r,
      "connections.unbind",
      projectCommands().unbind(home, head, "widgets"),
      "harness",
    );
    expect(gone.receipt?.state).toBe("succeeded");
    expect(eventsOf(r).slice(before)).toMatchObject([
      { type: "connection.unbound", connection: con },
    ]);
  });

  test("a harness whose folder is gone ends its access, and no folder is made to say so", async () => {
    const r = rig();
    const con = await bound(r);
    rmSync(r.harness, { recursive: true });
    await writeHomeInstallationBinding(r.hangarRoot, {
      harness: HRN,
      name: "widgets",
      binding: { connection: con, repoId: 7, repo: "acme/widgets", scope: "read" },
    });
    const head = { harnessDir: r.harness, harness: HRN };
    const gone = await submit(
      r,
      "connections.unbind",
      projectCommands().unbind(homeOf(r), head, "widgets"),
      "binding",
    );
    expect(gone.receipt?.state).toBe("succeeded");
    expect(existsSync(r.harness)).toBe(false);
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

  test("every command that changes a session has its recovery, in Home's own ledger or in its harness's", () => {
    const kinds = CREATION_COMMAND_KINDS.map((row) => row.id).filter((kind) =>
      kind.startsWith("creation."),
    );
    expect(kinds.length).toBeGreaterThan(10);
    // These act on the harness the setup made, so its own history holds their receipts.
    const onHarness = [
      "creation.build",
      "creation.rehearse",
      "creation.activate",
      "creation.corrections.add",
    ];
    for (const kind of kinds) {
      expect(`${kind} ${Object.hasOwn(CREATION_RUNTIME.executors ?? {}, kind)}`).toBe(
        `${kind} true`,
      );
      expect(`${kind} ${Object.hasOwn(CREATION_RUNTIME.reconcilers ?? {}, kind)}`).toBe(
        `${kind} true`,
      );
      expect(`${kind} ${(CREATION_RUNTIME.workspace ?? []).includes(kind)}`).toBe(
        `${kind} ${!onHarness.includes(kind)}`,
      );
    }
    expect(onHarness.filter((kind) => !kinds.includes(kind as never))).toEqual([]);
  });

  test("a build, a rehearsal and a correction are done when the harness's records name the command", async () => {
    const r = rig();
    const look = async (kind: string, id: string, alive = false) =>
      CREATION_RUNTIME.reconcilers?.[kind]?.(
        { id, kind } as CommandReceipt,
        {
          harnessDir: r.harness,
          // The process of every planted rehearsal is the first one.
          probe: fakeProbe({ 1: { alive } }),
          now: () => NOW,
        } as never,
      );
    const [built, asked, fixed, other] = [0, 1, 2, 3].map(() => mintId("cmd")) as string[];
    expect(await look("creation.build", String(built))).toBe("not-done");
    expect(await look("creation.rehearse", String(asked))).toBe("not-done");
    expect(await look("creation.corrections.add", String(fixed))).toBe("not-done");
    const { dep, digest } = await readyBuild(r.harness, {
      rehearsal: null,
      over: { preparedCmd: built },
    });
    const cmds = { completed: String(asked), running: mintId("cmd"), failed: mintId("cmd") };
    for (const [state, cmd] of Object.entries(cmds)) {
      plantRehearsal(r.harness, { deployment: dep, digest, state: state as never, over: { cmd } });
    }
    mkdirSync(join(r.harness, "eval"), { recursive: true });
    const line = { id: "corrected_1", input: `"cmd":"${other}"`, metadata: { cmd: fixed } };
    writeFileSync(join(r.harness, "eval", "dataset.jsonl"), `${JSON.stringify(line)}\n`);
    expect(await look("creation.build", String(built))).toBe("done");
    expect(await look("creation.rehearse", cmds.completed)).toBe("done");
    expect(await look("rehearsals.create", cmds.running, true)).toBe("unknown");
    // One whose process is gone did not complete, whatever its row says still.
    expect(await look("rehearsals.create", cmds.running)).toBe("not-done");
    expect(await look("rehearsals.create", cmds.failed)).toBe("not-done");
    expect(await look("creation.corrections.add", String(fixed))).toBe("done");
    // Words in an example are not the mark of the command that wrote it.
    expect(await look("creation.corrections.add", String(other))).toBe("not-done");
    // An installation is of the build that runs: with none, nobody can say.
    expect(await look("deployments.install", mintId("cmd"))).toBe("unknown");
    const ledger = deploymentsLedger(r.harness);
    const read = readDeployments(r.harness);
    const row = read.state === "present" ? read.records[0] : undefined;
    const active = { ...row, state: "active" } as unknown as LedgerRecord;
    expect(await casAppend(ledger, dep, "prepared", active)).toMatchObject({ applied: true });
    expect(await look("deployments.install", mintId("cmd"))).toBe("done");
    const pinned = { dependencies: { "left-pad": "1.3.0" } };
    writeFileSync(join(r.harness, "dist", "package.json"), JSON.stringify(pinned));
    expect(await look("deployments.install", mintId("cmd"))).toBe("not-done");
  });

  test("a session command is done when the session says it finished, and asks a person when it does not", async () => {
    const r = rig();
    const crs = mintId("crs");
    const session = join(r.hangarRoot, "creation", crs);
    mkdirSync(join(session, "steps"), { recursive: true });
    const [known, started, torn] = [mintId("cmd"), mintId("cmd"), mintId("cmd")];
    // A step is marked before its work starts, so its row says nothing about how it ended.
    writeFileSync(
      join(session, "steps", "000001.jsonl"),
      ["working", "succeeded"]
        .map((to) => `${JSON.stringify({ step: "generate", to, cmd: started })}\n`)
        .join(""),
    );
    const row = (cmd: string, kind: string) => JSON.stringify({ at: "", cmd, kind });
    writeFileSync(
      join(session, "commands.jsonl"),
      `${row(known, "creation.generate")}\n${row(known, "creation.start")}\n${row(torn, "creation.generate").slice(0, -1)}`,
    );
    const look = (kind: string, id: string, target?: string) =>
      CREATION_RUNTIME.reconcilers?.[kind]?.(
        { id, kind, ...(target !== undefined ? { target } : {}) } as CommandReceipt,
        { hangarRoot: r.hangarRoot, now: NOW } as never,
      );
    const at = `home/creation/${crs}`;
    expect(await look("creation.generate", known, at)).toBe("done");
    expect(await look("creation.generate", started, at)).toBe("unknown");
    expect(await look("creation.generate", torn, at)).toBe("unknown");
    // The same receipt under another kind is not this command.
    expect(await look("creation.cancel", known, at)).toBe("unknown");
    const run = CREATION_RUNTIME.executors?.["creation.generate"];
    const asked = (id: string) =>
      run?.({
        receipt: { id, kind: "creation.generate", target: at } as CommandReceipt,
        harnessDir: r.hangarRoot,
      } as never);
    expect((await asked(known))?.state).toBe("succeeded");
    expect((await asked(started))?.state).toBe("unknown");
    // A start names no session: each one is asked.
    expect(await look("creation.start", known)).toBe("done");
    expect(await look("creation.generate", known, "home/creation/../../x")).toBe("unknown");
  });

  test("setting Home's model is done while the settings hold exactly that, and asked about once they changed", async () => {
    const r = rig();
    const CONNECTION = {
      provider: "anthropic",
      model: "claude-sonnet-5",
      keyVariable: "HOME_MODEL",
    } as const;
    const submitted = async (connection?: ModelConnection) => {
      const answer = await r.service.commands.submit(
        {
          kind: MODEL_SET_KIND,
          target: MODEL_SETTINGS_REF,
          ledger: "workspace",
          via: "cli",
          body: modelSetBody(connection),
        },
        async () => {
          writeOwnerBlock(r.hangarRoot, "model", connection);
          return { settle: { state: "succeeded" }, value: undefined };
        },
      );
      if (!answer.ok) throw new Error(answer.refusal.message);
      return answer.receipt;
    };
    const look = async (receipt: CommandReceipt) => {
      const seen = await CREATION_RUNTIME.reconcilers?.[MODEL_SET_KIND]?.(receipt, {
        hangarRoot: r.hangarRoot,
        now: NOW,
      } as never);
      const ran = await CREATION_RUNTIME.executors?.[MODEL_SET_KIND]?.({
        receipt,
        harnessDir: r.hangarRoot,
      } as never);
      return [seen, ran?.state];
    };
    const set = await submitted(CONNECTION);
    expect(set.target).toBe("home/settings/model");
    expect(await look(set)).toEqual(["done", "succeeded"]);
    writeOwnerBlock(r.hangarRoot, "model", { ...CONNECTION, keyVariable: "OTHER_MODEL" });
    expect(await look(set)).toEqual(["unknown", "unknown"]);
    const cleared = await submitted();
    expect(await look(cleared)).toEqual(["done", "succeeded"]);
    expect(await look(set)).toEqual(["unknown", "unknown"]);
    // Settings that cannot be read as a connection are not the ones anyone set.
    writeOwnerBlock(r.hangarRoot, "model", { provider: "nobody" });
    expect(await look(cleared)).toEqual(["unknown", "unknown"]);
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
        "binding",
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

/** A test that makes a whole Home, an app's key included, and asks a loopback GitHub. */
const slow = (name: string, body: () => Promise<void>): void => test(name, body, 20_000);

describe("a binding through a GitHub App, and the token Home issued for it", () => {
  type Extra = Parameters<typeof seedHome>[1];
  type World = {
    readonly home: TestHome;
    readonly fake: ReturnType<typeof fakeGitHub>;
    readonly r: Rig;
    readonly work: ReturnType<typeof projectCommands>;
    readonly head: { readonly harnessDir: string; readonly harness: string };
    /** Run one change to the bindings as a command. */
    readonly change: (kind: string, plan: ProjectPlan) => ReturnType<typeof submit>;
    readonly refresh: () => ReturnType<typeof refreshLeases>;
    readonly recorded: () => unknown;
    readonly bound: () => unknown;
  };

  async function on(body: (w: World) => Promise<void>, extra: Extra = {}, stopAt?: Interrupt) {
    const fake = fakeGitHub();
    try {
      const seeded = await seedHome(fake, extra);
      const home = stopAt === undefined ? seeded : interrupting(seeded, stopAt).home;
      const r = rig({ hangarRoot: home.hangarRoot, harness: home.harnessDir });
      await body({
        home,
        fake,
        r,
        work: projectCommands({ github: { secrets: home.secrets, ports: home.ports } }),
        head: { harnessDir: r.harness, harness: HRN },
        change: (kind, plan) =>
          submit(r, kind, plan, kind === "connections.sync" ? "harness" : "binding"),
        refresh: () =>
          refreshLeases({ ...seeded, harnesses: [{ id: HRN, dir: r.harness }], force: true }),
        recorded: () => {
          const read = readHomeInstallationBindings(r.hangarRoot);
          if (read.state === "unreadable") throw new Error(read.reason);
          return read.state === "present" ? read.bindings[HRN] : undefined;
        },
        bound: () => {
          const read = readConnectionBindings(r.harness);
          if (read.state === "unreadable") throw new Error(read.reason);
          return read.state === "present" ? read.file.bindings : undefined;
        },
      });
    } finally {
      await fake.stop();
      removeRoots();
    }
  }
  const bindAt = (w: World, scope: "read" | "propose", name = "app", connection?: string) =>
    w.work.bind(homeOf(w.r), w.head, MANAGER, {
      name,
      connection: connection ?? w.home.repo.con,
      scope,
    });
  const rewrite = (w: World, change: (bindings: Record<string, unknown>) => void) => {
    const file = join(w.r.harness, connectionBindingsFileOf(w.r.harness));
    const read = JSON.parse(readFileSync(file, "utf8"));
    change(read.bindings);
    writeFileSync(file, JSON.stringify(read));
  };

  for (const [from, to] of [
    ["propose", "read"],
    ["read", "propose"],
  ] as const) {
    slow(`binding at ${to} what was bound at ${from} ends the old token in the same command`, () =>
      on(
        async (w) => {
          await w.refresh();
          const old = w.fake.issuedTokens()[0]?.token as string;
          const done = await w.change("connections.bind", bindAt(w, to));
          expect(done.receipt?.state).toBe("succeeded");
          expect(done.receipt?.effects).toContainEqual({
            kind: "lease",
            ref: `home/harness/${HRN}`,
            status: "done",
            observed: "app",
          });
          expect(w.fake.revokedTokens()).toEqual([old]);
          expect(readLease(w.r.harness, "app")).toEqual({ state: "absent" });
          await w.refresh();
          const next = Object.values(w.fake.issuedTokens()[1]?.permissions ?? {});
          expect(next.includes("write")).toBe(to === "propose");
        },
        { scope: from },
      ),
    );
  }

  for (const [what, change] of [
    [
      "no longer names it",
      (b: Record<string, unknown>) => {
        Reflect.deleteProperty(b, "app");
      },
    ],
    [
      "says it has a variable",
      (b: Record<string, unknown>) => {
        (b["app"] as Record<string, unknown>)["credentialRef"] = { kind: "env", name: "ACME_HOST" };
      },
    ],
  ] as const) {
    slow(`unbinding goes by Home's record when the harness's file ${what}`, () =>
      on(async (w) => {
        await w.refresh();
        rewrite(w, change);
        const done = await w.change(
          "connections.unbind",
          w.work.unbind(homeOf(w.r), w.head, "app"),
        );
        expect(done.receipt?.state).toBe("succeeded");
        // The connection whose access ended is the one Home recorded.
        expect(done.receipt?.effects?.[0]?.ref).toBe(`home/connection/${w.home.repo.con}`);
        expect(w.fake.revokedTokens()).toEqual([w.fake.issuedTokens()[0]?.token as string]);
        expect(w.recorded()).toBeUndefined();
        expect(w.bound()).toEqual({});
        expect(readLease(w.r.harness, "app")).toEqual({ state: "absent" });
      }),
    );
  }

  slow("an unbind GitHub did not answer says the token stays valid, and until when", () =>
    on(
      async (w) => {
        await w.refresh();
        const done = await w.change(
          "connections.unbind",
          w.work.unbind(homeOf(w.r), w.head, "app"),
        );
        expect(done.receipt?.state).toBe("succeeded");
        const note = `GitHub did not confirm that app's token is over. It is valid until ${timeOf(w.fake.issuedTokens()[0])}.`;
        expect(unfinishedLines(done.receipt?.effects)).toEqual([note]);
        expect(w.recorded()).toBeUndefined();
        expect(readLease(w.r.harness, "app")).toEqual({ state: "absent" });
      },
      {},
      { match: REVOKE, answer: () => new Response(null, { status: 503 }) },
    ),
  );

  slow("a head with no GitHub never calls a token over", () =>
    on(async (w) => {
      await w.refresh();
      const done = await w.change(
        "connections.unbind",
        projectCommands().unbind(homeOf(w.r), w.head, "app"),
      );
      expect(unfinishedLines(done.receipt?.effects)[0]).toContain("It is valid until");
      expect(w.fake.revokedTokens()).toEqual([]);
    }),
  );

  slow(
    "a rebind that lost to another change is rejected, and leaves both records as they were",
    () =>
      on(
        async (w) => {
          await w.refresh();
          const plan = bindAt(w, "propose");
          const local = realpathSync(mkdtempSync(join(tmpdir(), "creation-folder-")));
          const folder = await addFolder(w.r, local);
          const won = await w.change("connections.bind", bindAt(w, "read", "notes", folder));
          expect(won.receipt?.state).toBe("succeeded");
          const before = [w.recorded(), w.bound()];
          const lost = await w.change("connections.bind", plan);
          expect(lost.receipt?.state).toBe("rejected");
          expect([w.recorded(), w.bound()]).toEqual(before);
          expect(w.recorded()).toMatchObject({ app: { scope: "read" } });
          expect(w.fake.revokedTokens()).toEqual([]);
          expect(readLease(w.r.harness, "app").state).toBe("present");
        },
        { scope: "read" },
      ),
  );

  slow("of two first binds of one name one wins, and both records hold it", () =>
    on(
      async (w) => {
        const [one, two] = w.home.extraRepos.map((repo) => bindAt(w, "read", "second", repo.con));
        if (one === undefined || two === undefined) throw new Error("two repositories are seeded");
        const states = (
          await Promise.all([w.change("connections.bind", one), w.change("connections.bind", two)])
        ).map((d) => d.receipt?.state);
        expect(states.toSorted()).toEqual(["rejected", "succeeded"]);
        const winner = w.home.extraRepos[states.indexOf("succeeded")]?.con as string;
        expect(w.recorded()).toMatchObject({ second: { connection: winner } });
        expect(w.bound()).toMatchObject({ second: { connection: winner } });
      },
      { extraRepos: ["acme/gears", "acme/cogs"] },
    ),
  );

  slow("a first bind that fails leaves no record on Home's side", () =>
    on(
      async (w) => {
        const plan = bindAt(w, "read", "second", w.home.extraRepos[0]?.con);
        // Someone else's change lands between the plan and the write.
        expect(
          (await w.change("connections.unbind", w.work.unbind(homeOf(w.r), w.head, "app"))).receipt
            ?.state,
        ).toBe("succeeded");
        expect((await w.change("connections.bind", plan)).receipt?.state).toBe("rejected");
        expect(w.recorded()).toBeUndefined();
        expect(w.bound()).toEqual({});
      },
      { extraRepos: ["acme/gears"] },
    ),
  );

  /** What a person does to the harness's folder between a plan and its effect, or before. */
  const hinder: readonly [string, (w: World) => Promise<void> | void, boolean][] = [
    [
      "its file changed since it was read",
      async (w) => {
        const folder = await addFolder(
          w.r,
          realpathSync(mkdtempSync(join(tmpdir(), "creation-folder-"))),
        );
        const won = await w.change("connections.bind", bindAt(w, "read", "notes", folder));
        expect(won.receipt?.state).toBe("succeeded");
      },
      true,
    ],
    // Neither its records nor its command ledger can be written without this lock.
    ["its own lock cannot be taken", (w) => holdLock(w), false],
    [
      "its file cannot be read",
      (w) => writeFileSync(join(w.r.harness, connectionBindingsFileOf(w.r.harness)), "{"),
      false,
    ],
    ["its folder is gone", (w) => rmSync(w.r.harness, { recursive: true }), false],
  ];
  const lockOf = (w: World) => join(w.r.harness, controlPaths(w.r.harness).lockFile);
  const holdLock = (w: World) => {
    mkdirSync(lockOf(w), { recursive: true });
  };

  for (const [when, what] of hinder.flatMap(([what, get, follows]) =>
    (["before", "after"] as const).map((at) => [at, { what, get, follows }] as const),
  )) {
    slow(`an unbind ends the access where ${what.what}, ${when} it is planned`, () =>
      on(async (w) => {
        await w.refresh();
        if (when === "before") await what.get(w);
        const plan = w.work.unbind(homeOf(w.r), w.head, "app");
        if (when === "after") await what.get(w);
        const done = await w.change("connections.unbind", plan);
        expect(done.receipt?.state).toBe("succeeded");
        expect(w.recorded()).toBeUndefined();
        expect(w.fake.revokedTokens()).toEqual([w.fake.issuedTokens()[0]?.token as string]);
        expect(readLease(w.r.harness, "app")).toEqual({ state: "absent" });
        const left = unfinishedLines(done.receipt?.effects);
        if (what.follows) {
          expect(left).toEqual([]);
          expect(w.bound()).not.toHaveProperty("app");
        } else {
          expect(left).toHaveLength(1);
          expect(left[0]).toStartWith(
            "Home ended app, and the harness's own file could not follow, so it may still list it:",
          );
        }
        expect(await w.refresh()).toMatchObject({ minted: 0 });
      }),
    );

    slow(`a bind to read ends the wider token where ${what.what}, ${when} it is planned`, () =>
      on(
        async (w) => {
          await w.refresh();
          if (when === "before") await what.get(w);
          const plan = bindAt(w, "read");
          if (when === "after") await what.get(w);
          const done = await w.change("connections.bind", plan);
          expect(done.receipt?.state).toBe("succeeded");
          expect(w.recorded()).toMatchObject({ app: { scope: "read" } });
          expect(w.fake.revokedTokens()).toEqual([w.fake.issuedTokens()[0]?.token as string]);
          expect(readLease(w.r.harness, "app")).toEqual({ state: "absent" });
          const left = unfinishedLines(done.receipt?.effects);
          if (what.follows) {
            expect(left).toEqual([]);
            expect(w.bound()).toMatchObject({ app: { scope: "read" } });
          } else {
            expect(left[0]).toStartWith("app is bound to read, and the harness's own file");
            // The folder still asks for more than Home recorded, so nothing is issued.
            expect(await w.refresh()).toMatchObject({ minted: 0 });
          }
        },
        { scope: "propose" },
      ),
    );
  }

  slow("with the harness's folder gone, access still ends, and nothing else is changed there", () =>
    on(
      async (w) => {
        await w.refresh();
        const folder = await addFolder(
          w.r,
          realpathSync(mkdtempSync(join(tmpdir(), "creation-folder-"))),
        );
        expect(
          (await w.change("connections.bind", bindAt(w, "read", "notes", folder))).receipt?.state,
        ).toBe("succeeded");
        rmSync(w.r.harness, { recursive: true });
        const missing = { code: "conflict", reason: "harness_missing" };
        // Widening, a first bind, and a binding only the folder held each need the folder.
        for (const plan of [
          bindAt(w, "propose"),
          bindAt(w, "read", "other", folder),
          w.work.unbind(homeOf(w.r), w.head, "notes"),
        ]) {
          expect(!plan.ok && plan.refusal).toMatchObject(missing);
        }
        const widen = bindAt(w, "propose");
        expect(!widen.ok && widen.refusal.verb).toBe(`crewhaus repo unbind app --harness ${HRN}`);
        const first = bindAt(w, "read", "other", folder);
        expect(!first.ok && first.refusal.verb).toBe(`crewhaus harness relocate ${HRN} <folder>`);
        const unbound = await w.change(
          "connections.unbind",
          w.work.unbind(homeOf(w.r), w.head, "app"),
        );
        expect(unbound.receipt?.state).toBe("succeeded");
        expect(unfinishedLines(unbound.receipt?.effects)).toEqual([
          "Home ended app, and the harness's own file could not follow, so it may still list it: the harness's folder is missing, or cannot be read",
        ]);
        expect(w.recorded()).toBeUndefined();
        expect(w.fake.revokedTokens()).toHaveLength(1);
        // It stays gone.
        expect(existsSync(w.r.harness)).toBe(false);
      },
      { scope: "read" },
    ),
  );

  // A folder its owner may not open is open to the superuser all the same.
  const shut = process.getuid?.() === 0 || process.platform === "win32" ? test.skip : test;
  shut(
    "a harness that shuts its own folder keeps no access",
    async () => {
      await on(async (w) => {
        await w.refresh();
        chmodSync(w.r.harness, 0o000);
        try {
          const done = await w.change(
            "connections.unbind",
            w.work.unbind(homeOf(w.r), w.head, "app"),
          );
          expect(done.receipt?.state).toBe("succeeded");
          expect(w.recorded()).toBeUndefined();
          expect(w.fake.revokedTokens()).toEqual([w.fake.issuedTokens()[0]?.token as string]);
        } finally {
          chmodSync(w.r.harness, 0o700);
        }
      });
    },
    20_000,
  ); // A whole Home and its app are made, and a loopback GitHub is asked.

  for (const [what, scope, plan] of [
    ["narrows", "propose", (w: World) => bindAt(w, "read")],
    ["widens", "read", (w: World) => bindAt(w, "propose")],
    [
      "moves to another repository",
      "propose",
      (w: World) => bindAt(w, "read", "app", w.home.extraRepos[0]?.con),
    ],
  ] as const) {
    slow(`a bind that ${what} what was unbound since it was planned brings nothing back`, () =>
      on(
        async (w) => {
          await w.refresh();
          if (what === "moves to another repository") {
            rewrite(w, (b) => {
              Reflect.deleteProperty(b, "app");
            });
          }
          const planned = plan(w);
          // Its own file does not follow, so only Home's record tells the two apart.
          holdLock(w);
          const unbound = await w.change(
            "connections.unbind",
            w.work.unbind(homeOf(w.r), w.head, "app"),
          );
          expect(unbound.receipt?.state).toBe("succeeded");
          rmSync(lockOf(w), { recursive: true });
          const file = w.bound();
          const late = await w.change("connections.bind", planned);
          expect(late.receipt?.state).toBe("rejected");
          expect(late.value?.["problem"]).toContain("Another change to app came first");
          expect(w.recorded()).toBeUndefined();
          expect(w.bound()).toEqual(file);
          expect(await w.refresh()).toMatchObject({ minted: 0 });
        },
        { scope, extraRepos: ["acme/gears"] },
      ),
    );
  }

  slow("an unbind whose folder could not follow takes the name out when it is run again", () =>
    on(async (w) => {
      holdLock(w);
      const unbind = () =>
        w.change("connections.unbind", w.work.unbind(homeOf(w.r), w.head, "app"));
      expect((await unbind()).receipt?.state).toBe("succeeded");
      expect(w.bound()).toHaveProperty("app");
      // Only the folder is left to change, so its failure is the command's.
      expect((await unbind()).receipt?.state).toBe("failed");
      rmSync(lockOf(w), { recursive: true });
      const again = await unbind();
      expect([again.receipt?.state, w.bound()]).toEqual(["succeeded", {}]);
      expect((await unbind()).refusal).toBe("not_found binding_unknown");
    }),
  );

  slow(
    "when Home's record cannot be changed, the token ends all the same and the command fails",
    () =>
      on(async (w) => {
        await w.refresh();
        const file = join(w.r.hangarRoot, "connections", "installation-bindings.json");
        writeFileSync(file, "{");
        const done = await w.change(
          "connections.unbind",
          w.work.unbind(homeOf(w.r), w.head, "app"),
        );
        expect(done.receipt?.state).toBe("failed");
        expect(done.value?.["problem"]).toBe("Home's record of app could not be changed.");
        expect(w.fake.revokedTokens()).toEqual([w.fake.issuedTokens()[0]?.token as string]);
        expect(readFileSync(file, "utf8")).toBe("{");
        // A bind gives access, so it needs the record; its refusal names what ends access.
        const bind = bindAt(w, "read");
        expect(!bind.ok && bind.refusal).toMatchObject({
          reason: "bindings_unreadable",
          verb: `crewhaus repo unbind app --harness ${HRN}`,
        });
      }),
  );

  slow(
    "binding a name to a credential of the harness's own drops what Home recorded under it",
    () =>
      on(async (w) => {
        await w.refresh();
        // The harness's own file holds the name no more; Home's record still does.
        rewrite(w, (b) => {
          Reflect.deleteProperty(b, "app");
        });
        const added = await submit(
          w.r,
          "connections.repositories.add",
          w.work.add(homeOf(w.r), MANAGER, {
            provider: "github",
            repo: "acme/own",
            credentialRef: { kind: "env", name: "ACME_HOST" },
          }),
          "workspace",
        );
        const done = await w.change(
          "connections.bind",
          bindAt(w, "propose", "app", added.value?.["connection"] as string),
        );
        expect(done.receipt?.state).toBe("succeeded");
        expect(w.recorded()).toBeUndefined();
        expect(w.bound()).toMatchObject({ app: { credentialRef: { kind: "env" } } });
        expect(w.fake.revokedTokens()).toEqual([w.fake.issuedTokens()[0]?.token as string]);
      }),
  );

  /** Move `app` to the app's second repository, as a person does once the folder lost the name. */
  const moveApp = async (w: World, scope: "read" | "propose") => {
    rewrite(w, (b) => {
      Reflect.deleteProperty(b, "app");
    });
    const { con } = w.home.extraRepos[0] as { con: string };
    return w.change("connections.bind", bindAt(w, scope, "app", con));
  };

  slow(
    "a name moves between two repositories of the app: the first's token ends, and the second's is issued",
    () =>
      on(
        async (w) => {
          await w.refresh();
          const moved = await moveApp(w, "read");
          expect(moved.receipt?.state).toBe("succeeded");
          const there = w.home.extraRepos[0];
          expect(w.recorded()).toMatchObject({
            app: { connection: there?.con, repo: "acme/gears", scope: "read" },
          });
          expect(w.bound()).toMatchObject({ app: { connection: there?.con } });
          expect(w.fake.revokedTokens()).toEqual([w.fake.issuedTokens()[0]?.token as string]);
          expect(await w.refresh()).toMatchObject({ minted: 1, failed: [] });
          const lease = readLease(w.r.harness, "app");
          expect(lease.state === "present" && lease.lease.repo).toBe("acme/gears");
        },
        { extraRepos: ["acme/gears"] },
      ),
  );

  slow(
    "a narrowing that another change overtook leaves that change's token and its lease alone",
    () =>
      on(
        async (w) => {
          await w.refresh();
          const late = bindAt(w, "read");
          expect((await moveApp(w, "propose")).receipt?.state).toBe("succeeded");
          await w.refresh();
          const [first, second] = w.fake.issuedTokens();
          const lease = readLease(w.r.harness, "app");
          expect(lease.state === "present" && lease.lease.token).toBe(second?.token as string);
          const done = await w.change("connections.bind", late);
          expect(done.receipt?.state).toBe("rejected");
          expect(w.fake.revokedTokens()).toEqual([first?.token as string]);
          expect(readLease(w.r.harness, "app")).toEqual(lease);
          expect(w.recorded()).toMatchObject({ app: { repo: "acme/gears", scope: "propose" } });
        },
        { scope: "propose", extraRepos: ["acme/gears"] },
      ),
  );

  slow(
    "a name that moves to another repository loses the first one's access, whatever follows",
    () =>
      on(
        async (w) => {
          await w.refresh();
          rewrite(w, (b) => {
            Reflect.deleteProperty(b, "app");
          });
          const plan = bindAt(w, "read", "app", w.home.extraRepos[0]?.con);
          holdLock(w);
          const done = await w.change("connections.bind", plan);
          expect(done.receipt?.state).toBe("failed");
          expect(w.recorded()).toBeUndefined();
          expect(w.fake.revokedTokens()).toEqual([w.fake.issuedTokens()[0]?.token as string]);
        },
        { extraRepos: ["acme/gears"] },
      ),
  );

  /** The harness's own list cannot be written, while its event log can; answers the way back. */
  const shutList = (w: World): (() => void) => {
    const file = join(w.r.harness, connectionBindingsFileOf(w.r.harness));
    const held = readFileSync(file, "utf8");
    rmSync(file);
    mkdirSync(file);
    return () => {
      rmSync(file, { recursive: true });
      writeFileSync(file, held);
    };
  };

  slow("a name that moves to another repository ends one and binds one, an event each", () =>
    on(
      async (w) => {
        const first = w.home.repo.con;
        const second = w.home.extraRepos[0]?.con as string;
        const told = (from: number) =>
          eventsOf(w.r)
            .slice(from)
            .map((e) => [e["type"], e["connection"]]);
        const before = eventsOf(w.r).length;
        expect((await moveApp(w, "read")).receipt?.state).toBe("succeeded");
        expect(told(before)).toEqual([
          ["connection.unbound", first],
          ["connection.bound", second],
        ]);
        // The harness's own list could not follow: what ended is told, and nothing was bound.
        const moved = eventsOf(w.r).length;
        rewrite(w, (b) => {
          Reflect.deleteProperty(b, "app");
        });
        const back = bindAt(w, "read", "app", first);
        shutList(w);
        expect((await w.change("connections.bind", back)).receipt?.state).toBe("failed");
        expect(w.recorded()).toBeUndefined();
        expect(told(moved)).toEqual([["connection.unbound", second]]);
      },
      { extraRepos: ["acme/gears"] },
    ),
  );

  slow("a bind that narrows is an event only once the harness's own list says so", () =>
    on(
      async (w) => {
        const before = eventsOf(w.r).length;
        const plan = bindAt(w, "read");
        const open = shutList(w);
        const done = await w.change("connections.bind", plan);
        // Home's record is narrowed all the same; the harness's own list still says otherwise.
        expect(w.recorded()).toMatchObject({ app: { scope: "read" } });
        expect(done.receipt?.effects?.filter((e) => e.kind === "events")).toEqual([]);
        expect(eventsOf(w.r)).toHaveLength(before);
        open();
        expect(w.bound()).toMatchObject({ app: { scope: "propose" } });
        await w.change("connections.bind", bindAt(w, "read"));
        expect(
          eventsOf(w.r)
            .slice(before)
            .map((e) => [e["type"], e["connection"]]),
        ).toEqual([["connection.bound", w.home.repo.con]]);
      },
      { scope: "propose" },
    ),
  );

  slow(
    "in a copy, a moved folder and an unlisted one, only a GitHub App's binding is refused",
    () =>
      on(async (w) => {
        await w.refresh();
        const copy = realpathSync(mkdtempSync(join(tmpdir(), "creation-copy-")));
        cpSync(w.r.harness, copy, { recursive: true });
        const head = { harnessDir: copy, harness: HRN };
        const listed = (dir: string, id = HRN): ConnectionHome => ({
          ...homeOf(w.r),
          registeredDirs: () => [{ id, dir }],
        });
        const through = { name: "app", connection: w.home.repo.con, scope: "read" as const };
        const before = [w.recorded(), w.bound()];
        for (const [home, message, where, verb] of [
          [
            listed(w.r.harness),
            "a copy of a harness Home lists elsewhere",
            `Also on record as app, and left alone: ${HRN}. `,
            `crewhaus harness add ${shellWord(copy)}`,
          ],
          [
            listed(join(w.r.harness, "gone")),
            "a folder that is gone",
            "lists at a folder that is gone",
            `crewhaus harness relocate ${HRN} ${shellWord(copy)}`,
          ],
        ] as const) {
          const refusal = { code: "precondition_failed", reason: "harness_unregistered" };
          const bind = w.work.bind(home, head, MANAGER, through);
          expect(!bind.ok && bind.refusal).toMatchObject({
            ...refusal,
            message: expect.stringContaining(message),
            verb,
          });
          const unbind = w.work.unbind(home, head, "app");
          expect(!unbind.ok && unbind.refusal).toMatchObject({ ...refusal, verb });
          if (unbind.ok) throw new Error("refused");
          expect(unbind.refusal.message).toContain(where);
          // A harness that is where Home lists it is never named with a command that ends it.
          expect(unbind.refusal.message.includes("repo unbind")).toBe(where.includes("gone"));
          expect(unbind.refusal.message).toContain(`(${verb})`);
          // A folder read in place is the copy's own to bind and unbind.
          const folder = await addFolder(
            w.r,
            realpathSync(mkdtempSync(join(tmpdir(), "creation-folder-"))),
          );
          const own = { name: "notes", connection: folder, scope: "read" as const };
          for (const [kind, plan] of [
            ["connections.bind", () => w.work.bind(home, head, MANAGER, own)],
            ["connections.unbind", () => w.work.unbind(home, head, "notes")],
          ] as const) {
            expect((await w.change(kind, plan())).receipt?.state).toBe("succeeded");
          }
        }
        expect([w.recorded(), w.bound()]).toEqual(before);
        expect(w.fake.revokedTokens()).toEqual([]);
        expect(readLease(w.r.harness, "app").state).toBe("present");

        // No entry holds the id any more: the harness was taken off Home's list, and what it
        // still has ends by that id. Nothing is bound to it again until Home lists it.
        const unlisted = listed(w.r.harness, "hrn_fedcba9876543210");
        const bind = w.work.bind(unlisted, w.head, MANAGER, through);
        expect(!bind.ok && bind.refusal).toMatchObject({
          reason: "harness_unregistered",
          verb: `crewhaus harness add ${shellWord(w.r.harness)}`,
        });
        const here = w.work.unbind(unlisted, w.head, "app");
        expect(!here.ok && here.refusal).toMatchObject({
          reason: "harness_unregistered",
          message: expect.stringContaining(`app for ${HRN}, which is not on its list`),
          verb: `crewhaus repo unbind app --harness ${HRN}`,
        });
        const ended = await w.change(
          "connections.unbind",
          w.work.unbind(unlisted, { harness: HRN }, "app"),
        );
        expect(ended.receipt?.state).toBe("succeeded");
        expect(ended.value).toMatchObject({
          connection: w.home.repo.con,
          did: expect.stringContaining("Home lists no folder for that harness"),
        });
        expect(w.recorded()).toBeUndefined();
        expect(w.fake.revokedTokens()).toEqual([w.fake.issuedTokens()[0]?.token as string]);
        const again = w.work.unbind(unlisted, { harness: HRN }, "app");
        expect(!again.ok && again.refusal.reason).toBe("binding_unknown");
        // With nothing on record any more, the folder's own entry goes, and that is all it says.
        const own = await w.change("connections.unbind", w.work.unbind(unlisted, w.head, "app"));
        expect(own.value?.["did"]).toBe(
          "Took app out of this folder only: Home lists no harness here, so no access was ended.",
        );
        expect(w.bound()).toEqual({});
      }),
  );

  const OTHER = "hrn_00000000000000e3";
  const ENDS = `crewhaus repo unbind app --harness ${HRN}`;
  /** A kept receipt has no other harness's id, no folder and no command in it. */
  const expectKeepsNoOther = (receipt: CommandReceipt | undefined, own: string) => {
    const text = JSON.stringify(receipt?.effects ?? []);
    expect((text.match(/hrn_[0-9a-f]+/g) ?? []).filter((id) => id !== own)).toEqual([]);
    expect(text).not.toContain("crewhaus ");
    expect(text).not.toContain(inJson(realpathSync(tmpdir())));
  };
  /** `dir` with the id its own file names changed, taken away, or left. */
  const identity = {
    kept: () => {},
    changed: (dir: string) => writeHarnessIdentity(dir, { id: OTHER }),
    deleted: (dir: string) => rmSync(join(dir, HARNESS_IDENTITY_REL)),
  };

  for (const [what, spoil] of Object.entries(identity)) {
    slow(`in a folder Home does not list, a recorded name is refused: its own id ${what}`, () =>
      on(async (w) => {
        writeHarnessIdentity(w.r.harness, { id: HRN });
        await w.refresh();
        const moved = realpathSync(mkdtempSync(join(tmpdir(), "creation-moved-")));
        cpSync(w.r.harness, moved, { recursive: true });
        spoil(moved);
        const gone = join(w.r.harness, "gone");
        const relocate = `crewhaus harness relocate ${HRN} ${shellWord(moved)}`;
        for (const [dir, says, verb] of [
          [gone, `app for ${HRN}, which it lists at a folder that is gone`, relocate],
          [
            join(moved, ".crewhaus"),
            `app for ${HRN}, which it lists at a folder with no harness in it`,
            relocate,
          ],
          [
            w.r.harness,
            `Also on record as app, and left alone: ${HRN}.`,
            `crewhaus harness add ${shellWord(moved)}`,
          ],
        ] as const) {
          const home = { ...homeOf(w.r), registeredDirs: () => [{ id: HRN, dir }] };
          for (const harness of [HRN, OTHER]) {
            const plan = w.work.unbind(home, { harnessDir: moved, harness }, "app");
            expect(!plan.ok && plan.refusal).toMatchObject({
              code: "precondition_failed",
              reason: "harness_unregistered",
              verb,
            });
            if (plan.ok) throw new Error("refused");
            expect(plan.refusal.message).toContain(says);
            expect(plan.refusal.message.includes(ENDS)).toBe(dir !== w.r.harness);
          }
        }
        expect(w.recorded()).toMatchObject({ app: { connection: w.home.repo.con } });
        expect(w.fake.revokedTokens()).toEqual([]);
      }),
    );
  }

  slow(
    "while Home cannot read its whole list, nothing it says puts a folder on it or ends another's access",
    () =>
      on(async (w) => {
        await w.refresh();
        const list = join(w.r.hangarRoot, "harnesses.json");
        const lost: ConnectionHome = {
          ...homeOf(w.r),
          registeredDirs: () => [],
          listUnreadable: () => list,
          paths: true,
        };
        const refusal = {
          code: "unavailable",
          reason: "registry_unreadable",
          message: `Home cannot read its list of harnesses (${list}). Repair it, or move it away to start a new list.`,
          verb: null,
        };
        const through = { name: "app", connection: w.home.repo.con, scope: "read" as const };
        const moved = {
          ...lost,
          registeredDirs: () => [{ id: HRN, dir: join(w.r.harness, "gone") }],
        };
        for (const plan of [
          w.work.bind(lost, w.head, MANAGER, through),
          w.work.bind(moved, w.head, MANAGER, through),
          w.work.unbind(lost, w.head, "app"),
        ]) {
          expect(!plan.ok && plan.refusal).toEqual(refusal as never);
        }
        const told = w.work.unbind({ ...lost, paths: false }, w.head, "app");
        expect(!told.ok && told.refusal.message).toBe(
          "Home cannot read its list of harnesses. Repair it, or move it away to start a new list.",
        );
        // A listed folder beside the row that was lost: the lost one's access is named alone.
        const mine = realpathSync(mkdtempSync(join(tmpdir(), "creation-own-")));
        writeFileSync(join(mine, "crewhaus.yaml"), "name: own\n");
        const beside = { ...lost, registeredDirs: () => [{ id: OTHER, dir: mine }] };
        const plan = w.work.unbind(beside, { harnessDir: mine, harness: OTHER }, "app");
        expect(!plan.ok && plan.refusal).toEqual({
          code: "not_found",
          reason: "binding_unknown",
          message: `No repository is bound as app. Home still has GitHub access on record as app, to propose changes, for ${HRN}. Home cannot read its whole list of harnesses, so it may be a harness that is there.`,
        });
        expect(w.fake.revokedTokens()).toEqual([]);
        // By its id, access is ended from Home's own record alone.
        const ended = await w.change(
          "connections.unbind",
          w.work.unbind(lost, { harness: HRN }, "app"),
        );
        expect(ended.value?.["did"]).toBe(
          `Ended app for ${HRN}. Home cannot read its list of harnesses, so a folder that lists app still does.`,
        );
        expect(w.fake.revokedTokens()).toEqual([w.fake.issuedTokens()[0]?.token as string]);
      }),
  );

  slow(
    "an unbind by an id on no list goes by this Home's record, and names what another still has",
    () =>
      on(async (w) => {
        const other = realpathSync(mkdtempSync(join(tmpdir(), "creation-home-")));
        const kept = readHomeInstallationBindings(w.r.hangarRoot);
        if (kept.state !== "present") throw new Error("recorded");
        const binding = kept.bindings[HRN]?.["app"] ?? null;
        const home: ConnectionHome = {
          ...homeOf(w.r),
          paths: true,
          registeredDirs: () => [],
          homes: () => [w.r.hangarRoot, other],
        };
        const unbind = () => w.work.unbind(home, { harness: HRN }, "app");
        await writeHomeInstallationBinding(other, { harness: HRN, name: "app", binding });
        const first = await w.change("connections.unbind", unbind());
        expect(first.receipt?.state).toBe("succeeded");
        expect(first.value?.["stands"]).toEqual([
          expect.stringContaining(`To end it: ${unbindCommand("app", HRN, other)}`),
        ]);
        expect(unfinishedLines(first.receipt?.effects)).toEqual([
          "1 record of GitHub access that may be this harness's still stands.",
        ]);
        // The other Home's record cannot be read, and this Home's is and holds the name.
        await writeHomeInstallationBinding(w.r.hangarRoot, { harness: HRN, name: "app", binding });
        writeFileSync(join(other, "connections", "installation-bindings.json"), "{");
        const done = await w.change("connections.unbind", unbind());
        expect(done.receipt?.state).toBe("succeeded");
        expect(w.recorded()).toBeUndefined();
        expect(done.value?.["stands"]).toEqual([
          expect.stringContaining(join(other, "connections")),
        ]);
        // With nothing of its own to end, it may be the other's, so nothing is taken for done.
        const none = unbind();
        expect(!none.ok && none.refusal).toMatchObject({
          reason: "bindings_unreadable",
          message: expect.stringContaining("Repair it first."),
        });
      }),
  );

  slow("a token that is out counts as access on record, without a binding", () =>
    on(async (w) => {
      await w.refresh();
      rmSync(join(w.r.hangarRoot, "connections", "installation-bindings.json"));
      const moved = realpathSync(mkdtempSync(join(tmpdir(), "creation-moved-")));
      cpSync(w.r.harness, moved, { recursive: true });
      const home = {
        ...homeOf(w.r),
        registeredDirs: () => [{ id: HRN, dir: join(w.r.harness, "gone") }],
      };
      const plan = w.work.unbind(home, { harnessDir: moved, harness: OTHER }, "app");
      expect(!plan.ok && plan.refusal).toMatchObject({
        message: expect.stringContaining(ENDS),
        verb: `crewhaus harness relocate ${HRN} ${shellWord(moved)}`,
      });
      const ended = await w.change(
        "connections.unbind",
        w.work.unbind({ ...home, registeredDirs: () => [] }, { harness: HRN }, "app"),
      );
      expect(ended.receipt?.state).toBe("succeeded");
      expect(w.fake.revokedTokens()).toEqual([w.fake.issuedTokens()[0]?.token as string]);
    }),
  );

  slow("a listed folder Home records nothing for says that only its own entry went", () =>
    on(async (w) => {
      await w.refresh();
      const moved = realpathSync(mkdtempSync(join(tmpdir(), "creation-moved-")));
      cpSync(w.r.harness, moved, { recursive: true });
      const other = join(realpathSync(mkdtempSync(join(tmpdir(), "creation-home-"))), "hangar");
      mkdirSync(other);
      const elsewhere = "hrn_00000000000000e4";
      const kept = readHomeInstallationBindings(w.r.hangarRoot);
      if (kept.state !== "present") throw new Error("recorded");
      await writeHomeInstallationBinding(other, {
        harness: elsewhere,
        name: "app",
        binding: kept.bindings[HRN]?.["app"] ?? null,
      });
      const home: ConnectionHome = {
        ...homeOf(w.r),
        paths: true,
        homes: () => [w.r.hangarRoot, other],
        registeredDirs: () => [
          { id: HRN, dir: join(w.r.harness, "gone") },
          { id: OTHER, dir: moved },
        ],
      };
      const head = { harnessDir: moved, harness: OTHER };
      const done = await w.change("connections.unbind", w.work.unbind(home, head, "app"));
      expect(done.receipt?.state).toBe("succeeded");
      expect(done.value?.["did"]).toStartWith("Took app out of this folder only");
      const said = done.value?.["stands"] as string[];
      expect(said).toHaveLength(2);
      expect(said[0]).toEndWith(`: ${ENDS}`);
      expect(said[1]).toEndWith(`: ${unbindCommand("app", elsewhere, other)}`);
      // What is kept counts them, in words that are true for any reader.
      expect(unfinishedLines(done.receipt?.effects)).toEqual([
        "2 records of GitHub access that may be this harness's still stand.",
      ]);
      expectKeepsNoOther(done.receipt, OTHER);
      expect(readConnectionBindings(moved)).toMatchObject({ file: { bindings: {} } });
      expect(w.recorded()).toMatchObject({ app: {} });
      expect(w.fake.revokedTokens()).toEqual([]);
      // Nothing is left to take out: the records that stand are still named.
      const again = w.work.unbind(home, head, "app");
      expect(!again.ok && again.refusal).toMatchObject({
        reason: "binding_unknown",
        message: expect.stringContaining(ENDS),
      });
      // A caller who may not see a harness is told how many there are, and no id.
      const unseen = w.work.unbind({ ...home, sees: () => false }, head, "app");
      if (unseen.ok) throw new Error("refused");
      expect(unseen.refusal.message).toContain("2 more harnesses you cannot see");
      expect(JSON.stringify(unseen.refusal)).not.toContain("hrn_");
      // One who does not manage Home is told of the other Home, and not where it is.
      const elsewhereOnly = { ...home, paths: false, sees: (id: string) => id === elsewhere };
      const without = w.work.unbind(elsewhereOnly, head, "app");
      if (without.ok) throw new Error("refused");
      expect(without.refusal.message).toContain("Another Home that serves this list");
      expect(without.refusal.message).toContain("Someone who manages that Home can end it.");
      expect(without.refusal.verb).toBeUndefined();
      expect(JSON.stringify(without.refusal)).not.toContain(inJson(other));
    }),
  );

  slow("an unbind in a listed folder leaves a healthy harness's access under the name alone", () =>
    on(async (w) => {
      await w.refresh();
      const mine = realpathSync(mkdtempSync(join(tmpdir(), "creation-own-")));
      writeFileSync(join(mine, "crewhaus.yaml"), "name: own\n");
      const home: ConnectionHome = {
        ...homeOf(w.r),
        paths: true,
        registeredDirs: () => [
          { id: HRN, dir: w.r.harness },
          { id: OTHER, dir: mine },
        ],
      };
      const head = { harnessDir: mine, harness: OTHER };
      const plan = w.work.unbind(home, head, "app");
      if (plan.ok) throw new Error("refused");
      expect(plan.refusal).toMatchObject({
        reason: "binding_unknown",
        message: `No repository is bound as app. Also on record as app, and left alone: ${HRN}.`,
      });
      expect(plan.refusal.verb).toBeUndefined();
      // With an entry of its own the entry goes, and the receipt says nothing of the other.
      cpSync(join(w.r.harness, ".crewhaus"), join(mine, ".crewhaus"), { recursive: true });
      const done = await w.change("connections.unbind", w.work.unbind(home, head, "app"));
      expect(done.value?.["stands"]).toEqual([`Also on record as app, and left alone: ${HRN}.`]);
      expect(unfinishedLines(done.receipt?.effects)).toEqual([]);
      expectKeepsNoOther(done.receipt, OTHER);
      expect(w.recorded()).toMatchObject({ app: {} });
      expect(w.fake.revokedTokens()).toEqual([]);
      expect(readLease(w.r.harness, "app").state).toBe("present");
    }),
  );

  slow("a change that takes access away says what another Home still gives the harness", () =>
    on(
      async (w) => {
        const other = realpathSync(mkdtempSync(join(tmpdir(), "creation-home-")));
        const kept = readHomeInstallationBindings(w.r.hangarRoot);
        if (kept.state !== "present") throw new Error("recorded");
        const binding = kept.bindings[HRN]?.["app"] ?? null;
        // Another harness's binding there is not this one's, whatever it is called.
        for (const harness of [HRN, OTHER]) {
          await writeHomeInstallationBinding(other, { harness, name: "app", binding });
        }
        const home: ConnectionHome = {
          ...homeOf(w.r),
          paths: true,
          homes: () => [w.r.hangarRoot, other],
        };
        const bind = (at: ConnectionHome, scope: "read" | "propose", connection: string) =>
          w.work.bind(at, w.head, MANAGER, { name: "app", connection, scope });
        const ends = unbindCommand("app", HRN, other);
        const line = `Another Home that serves this list still has GitHub access on record as app, to propose changes, for ${HRN}. To end it: ${ends}`;
        const gears = w.home.extraRepos[0]?.con as string;
        const unbind = (at: ConnectionHome) => w.work.unbind(at, w.head, "app");
        for (const [kind, plan] of [
          ["connections.bind", () => bind(home, "read", w.home.repo.con)],
          [
            "connections.bind",
            () => {
              // With no entry of its own in the way, the name moves to another repository.
              rewrite(w, (b) => Reflect.deleteProperty(b, "app"));
              return bind(home, "read", gears);
            },
          ],
          ["connections.unbind", () => unbind(home)],
        ] as const) {
          const done = await w.change(kind, plan());
          expect([kind, done.refusal, done.receipt?.state]).toEqual([kind, undefined, "succeeded"]);
          expect(done.value?.["stands"]).toEqual([line]);
          expect(unfinishedLines(done.receipt?.effects)).toEqual([
            "1 record of GitHub access that may be this harness's still stands.",
          ]);
          expectKeepsNoOther(done.receipt, HRN);
        }
        // A caller who does not manage Home learns that there is one, and who can end it.
        const elsewhere = { ...home, paths: false };
        await w.change("connections.bind", bind(elsewhere, "read", gears));
        const told = await w.change("connections.unbind", unbind(elsewhere));
        expect(told.value?.["stands"]).toEqual([
          `Another Home that serves this list still has GitHub access on record as app, to propose changes, for ${HRN}. Someone who manages that Home can end it.`,
        ]);
        // One whose record cannot be read may hold it.
        const record = join(other, "connections", "installation-bindings.json");
        const text = readFileSync(record, "utf8");
        writeFileSync(record, "{");
        await w.change("connections.bind", bind(home, "read", gears));
        const unread = await w.change("connections.unbind", unbind(home));
        expect(unfinishedLines(unread.receipt?.effects)).toEqual([
          "A record of GitHub access cannot be read.",
        ]);
        expect(String(unread.value?.["stands"])).toContain(join(other, "connections"));
        writeFileSync(record, text);
        // Once it is ended there too, the answer is the one of a list with one Home.
        await w.change(
          "connections.unbind",
          w.work.unbind(
            { ...home, hangarRoot: other, registeredDirs: () => [] },
            { harness: HRN },
            "app",
          ),
        );
        await w.change("connections.bind", bind(home, "read", gears));
        const alone = await w.change("connections.unbind", unbind(home));
        expect(alone.value).toEqual({ connection: gears });
        expect(unfinishedLines(alone.receipt?.effects)).toEqual([]);
      },
      { extraRepos: ["acme/gears"] },
    ),
  );

  slow("where only a token is on record, an unbind says that the token is what it ended", () =>
    on(async (w) => {
      const record = join(w.r.hangarRoot, "connections", "installation-bindings.json");
      const bindings = readFileSync(record, "utf8");
      for (const entry of [true, false]) {
        writeFileSync(record, bindings);
        await w.refresh();
        rmSync(record);
        if (!entry) rewrite(w, (b) => Reflect.deleteProperty(b, "app"));
        const done = await w.change(
          "connections.unbind",
          w.work.unbind(homeOf(w.r), w.head, "app"),
        );
        expect(done.receipt?.state).toBe("succeeded");
        expect(done.value?.["did"]).toBe(
          `Ended the GitHub token Home had out for app.${entry ? " Took app out of this folder." : ""}`,
        );
        expect(w.fake.revokedTokens()).toEqual(w.fake.issuedTokens().map((t) => t.token));
        if (entry) {
          await w.change("connections.bind", bindAt(w, "propose"));
        }
      }
      expect(w.fake.issuedTokens()).toHaveLength(2);
    }),
  );

  slow("a token that ran out, or is over, is not access on record", () =>
    on(async (w) => {
      await w.refresh();
      rmSync(join(w.r.hangarRoot, "connections", "installation-bindings.json"));
      const file = join(w.r.hangarRoot, "connections", "github-tokens.json");
      const issued = JSON.parse(readFileSync(file, "utf8"));
      const copy = realpathSync(mkdtempSync(join(tmpdir(), "creation-copy-")));
      cpSync(w.r.harness, copy, { recursive: true });
      const home = { ...homeOf(w.r), registeredDirs: () => [] };
      const plan = () => w.work.unbind(home, { harnessDir: copy, harness: OTHER }, "app");
      const [token] = issued.tokens;
      expect(plan().ok).toBe(false);
      for (const change of [
        { expiresAt: new Date(NOW - 1000).toISOString() },
        { expiresAt: new Date(NOW + 3_600_000).toISOString(), over: true },
      ]) {
        writeFileSync(file, JSON.stringify({ ...issued, tokens: [{ ...token, ...change }] }));
        expect(plan().ok).toBe(true);
      }
    }),
  );

  slow("an unbind in an unlisted folder looks at Home's record again when it runs", () =>
    on(async (w) => {
      const kept = readHomeInstallationBindings(w.r.hangarRoot);
      if (kept.state !== "present") throw new Error("recorded");
      const write = (binding: HomeInstallationBinding | null) =>
        writeHomeInstallationBinding(w.r.hangarRoot, { harness: HRN, name: "app", binding });
      await write(null);
      const home = { ...homeOf(w.r), registeredDirs: () => [] };
      const plan = w.work.unbind(home, w.head, "app");
      expect(plan.ok).toBe(true);
      await write(kept.bindings[HRN]?.["app"] ?? null);
      const before = w.bound();
      const done = await w.change("connections.unbind", plan);
      expect(done.receipt?.state).toBe("rejected");
      expect(w.bound()).toEqual(before);
      expect(w.recorded()).toMatchObject({ app: {} });
    }),
  );

  slow("a bind records no access once the list no longer names the harness here", () =>
    on(async (w) => {
      await w.change("connections.unbind", w.work.unbind(homeOf(w.r), w.head, "app"));
      let id = HRN;
      const home = { ...homeOf(w.r), registeredDirs: () => [{ id, dir: w.r.harness }] };
      const plan = w.work.bind(home, w.head, MANAGER, {
        name: "app",
        connection: w.home.repo.con,
        scope: "read",
      });
      expect(plan.ok).toBe(true);
      id = OTHER;
      const done = await w.change("connections.bind", plan);
      expect(done.receipt).toMatchObject({ state: "rejected", outcome: { code: "conflict" } });
      expect([w.recorded(), w.bound()]).toEqual([undefined, {}]);
    }),
  );

  slow(
    "away from the folder Home lists, the folder's own file never says whose binding a name is",
    () =>
      on(async (w) => {
        await w.refresh();
        const copy = realpathSync(mkdtempSync(join(tmpdir(), "creation-copy-")));
        cpSync(w.r.harness, copy, { recursive: true });
        const head = { harnessDir: copy, harness: HRN };
        const file = join(copy, connectionBindingsFileOf(copy));
        const own = JSON.parse(readFileSync(file, "utf8"));
        own.bindings.app = {
          ...own.bindings.app,
          connection: mintId("con"),
          credentialRef: { kind: "env", name: "ACME_HOST" },
        };
        own.bindings.notes = own.bindings.app;
        writeFileSync(file, JSON.stringify(own));
        const homes = join(w.r.hangarRoot, "connections", "installation-bindings.json");
        const recorded = readFileSync(homes, "utf8");
        const at = (dir: string): ConnectionHome => ({
          ...homeOf(w.r),
          registeredDirs: () => [{ id: HRN, dir }],
        });
        for (const home of [at(w.r.harness), at(join(w.r.harness, "gone"))]) {
          const named = w.work.unbind(home, head, "app");
          expect(!named.ok && named.refusal.reason).toBe("harness_unregistered");
          // A record that cannot be read may hold any name, whether or not Home lists the id.
          for (const file of [homes, join(w.r.hangarRoot, "connections", "github-tokens.json")]) {
            const text = readFileSync(file, "utf8");
            writeFileSync(file, "{");
            for (const harness of [HRN, OTHER]) {
              const any = w.work.unbind(home, { ...head, harness }, "notes");
              expect(!any.ok && any.refusal).toMatchObject({
                reason: "bindings_unreadable",
                message: expect.stringContaining("Repair it first."),
              });
            }
            writeFileSync(file, text);
          }
        }
        expect(readFileSync(file, "utf8")).toBe(JSON.stringify(own));
        // A name Home has no record of is the folder's own, and nothing is asked of Home.
        const done = await w.change(
          "connections.unbind",
          w.work.unbind(at(w.r.harness), head, "notes"),
        );
        expect(done.receipt).toMatchObject({
          state: "succeeded",
          effects: [
            {
              kind: "binding",
              ref: `home/connection/${own.bindings.notes.connection}`,
              note: expect.stringContaining("Home lists no harness here"),
            },
          ],
        });
        expect(readFileSync(homes, "utf8")).toBe(recorded);
        expect(w.fake.revokedTokens()).toEqual([]);
      }),
  );

  slow("an unbind ends what Home records when it runs, and names the connection it ended", () =>
    on(
      async (w) => {
        const gears = w.home.extraRepos[0]?.con as string;
        const unbindApp = () => w.work.unbind(homeOf(w.r), w.head, "app");
        const end = async (plan: ProjectPlan) => {
          const done = await w.change("connections.unbind", plan);
          expect(done.receipt?.state).toBe("succeeded");
          expect([w.recorded(), w.bound()]).toEqual([undefined, {}]);
          expect(await w.refresh()).toMatchObject({ minted: 0 });
          return done.receipt?.effects?.[0]?.ref;
        };
        // Planned for one repository, run once the name is another's.
        const first = unbindApp();
        expect(await end(unbindApp())).toBe(`home/connection/${w.home.repo.con}`);
        expect((await w.change("connections.bind", bindAt(w, "read", "app", gears))).refusal).toBe(
          undefined,
        );
        await w.refresh();
        expect(await end(first)).toBe(`home/connection/${gears}`);

        // Planned for a folder read in place, run once the name is a GitHub App's.
        const folder = await addFolder(
          w.r,
          realpathSync(mkdtempSync(join(tmpdir(), "creation-folder-"))),
        );
        await w.change("connections.bind", bindAt(w, "read", "app", folder));
        const local = unbindApp();
        expect(await end(unbindApp())).toBe(`home/connection/${folder}`);
        const bound = await w.change("connections.bind", bindAt(w, "propose", "app", gears));
        expect(bound.receipt?.state).toBe("succeeded");
        await w.refresh();
        expect(await end(local)).toBe(`home/connection/${gears}`);
        expect(w.fake.revokedTokens()).toEqual(w.fake.issuedTokens().map((t) => t.token));

        // Run once someone else has unbound it: there is nothing left to end.
        await w.change("connections.bind", bindAt(w, "read", "app", gears));
        const late = unbindApp();
        await end(unbindApp());
        expect(await end(late)).toBeUndefined();
      },
      { extraRepos: ["acme/gears"] },
    ),
  );

  test("the registry reads Home's installation bindings as the writer keeps them", async () => {
    const hangarRoot = realpathSync(mkdtempSync(join(tmpdir(), "creation-access-")));
    const said = (id = HRN) => readRecordedAccess(hangarRoot, id);
    const write = (name: string, binding: HomeInstallationBinding | null) =>
      writeHomeInstallationBinding(hangarRoot, { harness: HRN, name, binding });
    const binding = {
      connection: mintId("con"),
      repoId: 7,
      repo: "acme/widgets",
      scope: "read",
    } as const;
    expect(said()).toEqual({ state: "none" });
    for (const name of ["docs", "app"]) expect((await write(name, binding)).ok).toBe(true);
    expect(existsSync(join(hangarRoot, HOME_ACCESS_REL))).toBe(true);
    expect(said()).toEqual({ state: "recorded", names: ["app", "docs"] });
    expect(said("hrn_fedcba9876543210")).toEqual({ state: "none" });
    for (const name of ["docs", "app"]) await write(name, null);
    expect(said()).toEqual({ state: "none" });
  });

  slow("removing a connection ends every token issued under it, and its name goes", () =>
    on(async (w) => {
      await w.refresh();
      // Both records let go of it without the command that ends its token.
      rewrite(w, (b) => {
        Reflect.deleteProperty(b, "app");
      });
      const file = join(w.r.hangarRoot, "connections", "installation-bindings.json");
      rmSync(file);
      const plan = w.work.remove(homeOf(w.r), MANAGER, w.home.repo.con);
      // A record that cannot be read by then holds nothing up, and the answer says so.
      writeFileSync(file, "{");
      const done = await submit(w.r, "connections.remove", plan, "workspace");
      expect(done.receipt?.state).toBe("succeeded");
      expect(unfinishedLines(done.receipt?.effects)).toEqual([
        expect.stringContaining(`Home may still have bindings to it: ${HOME_ACCESS_REL}`),
      ]);
      expect(w.fake.revokedTokens()).toEqual([w.fake.issuedTokens()[0]?.token as string]);
      const names = readSubjects(w.r.hangarRoot);
      expect(names.state === "present" && Object.keys(names.subjects)).not.toContain(
        w.home.repo.con,
      );
    }),
  );

  slow("with its harness's folder gone, a removal names the unbind, then where it is now", () =>
    on(async (w) => {
      rmSync(w.r.harness, { recursive: true });
      const plan = () => w.work.remove(homeOf(w.r), MANAGER, w.home.repo.con);
      const bound = plan();
      expect(!bound.ok && bound.refusal).toMatchObject({
        reason: "connection_bound",
        verb: `crewhaus repo unbind app --harness ${HRN}`,
      });
      await w.change("connections.unbind", w.work.unbind(homeOf(w.r), w.head, "app"));
      const gone = plan();
      expect(!gone.ok && gone.refusal).toMatchObject({
        reason: "harness_unreadable",
        verb: `crewhaus harness relocate ${HRN} <folder>`,
      });
    }),
  );

  slow(
    "a connection Home's record still binds is not removed, though the harness's file is empty",
    () =>
      on(async (w) => {
        rewrite(w, (b) => {
          Reflect.deleteProperty(b, "app");
        });
        const plan = w.work.remove(homeOf(w.r), MANAGER, w.home.repo.con);
        expect(!plan.ok && plan.refusal.reason).toBe("connection_bound");
      }),
  );

  slow(
    "a sync of one harness's own never says whether the app covers the repository, and the next refresh still mints",
    () =>
      on(async (w) => {
        const { con } = w.home.repo;
        let answer: { ok: true } | { ok: false; code: string; message: string } = { ok: true };
        const work = projectCommands({ sync: async () => answer });
        const stateNow = () => {
          const fold = foldConnections(w.r.hangarRoot);
          return fold.ok ? fold.connections.find((c) => c.id === con)?.state : fold.reason;
        };
        const stateAfter = async (ok: boolean) => {
          answer = ok ? { ok } : { ok, code: "unavailable", message: "no answer" };
          const done = await w.change("connections.sync", work.sync(homeOf(w.r), w.head, "app"));
          expect(done.receipt?.state).toBe(ok ? "succeeded" : "failed");
          // The harness's own log says the state it stays in.
          expect(eventsOf(w.r).at(-1)).toMatchObject({
            type: "connection.synced",
            sync: ok ? "ok" : "failed",
            state: stateNow(),
          });
          return stateNow();
        };
        expect(stateNow()).toBe("pending");
        expect(await stateAfter(false)).toBe("pending");
        expect(await w.refresh()).toMatchObject({ minted: 1, failed: [] });
        expect(await stateAfter(true)).toBe("connected");
        expect(await stateAfter(false)).toBe("connected");
        // Nor when the harness's own file no longer says that an app reaches it.
        rewrite(w, (b) => {
          Reflect.deleteProperty(b["app"] as object, "credentialRef");
        });
        expect(await stateAfter(false)).toBe("connected");
        // One GitHub took off the installation stays off it, whatever a sync could still read.
        await changeConnections(w.r.hangarRoot, (held) => {
          const found = held.records.get(con);
          if (found === undefined) throw new Error("no record");
          const at = new Date(NOW).toISOString();
          held.append(connectionLineFrom(found, { event: "state", state: "unreachable", at }));
        });
        expect(await stateAfter(true)).toBe("unreachable");
        // A file that names another kind of connection moves none.
        rewrite(w, (b) => {
          (b["app"] as { connection: string }).connection = w.home.installation.con;
        });
        const text = () => {
          const folder = join(w.r.hangarRoot, "connections");
          const logs = readdirSync(folder).filter((name) => name.endsWith(".jsonl"));
          expect(logs.length).toBeGreaterThan(0);
          return logs.map((name) => readFileSync(join(folder, name), "utf8")).join("");
        };
        const before = text();
        answer = { ok: true };
        await w.change("connections.sync", work.sync(homeOf(w.r), w.head, "app"));
        expect(text()).toBe(before);
      }),
  );
});
