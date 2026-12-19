/**
 * The creation area's commands: connections in Home's records, bindings in the harness's,
 * the build check on a binding, and what a retire ends.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CommandReceipt, mintId } from "@crewhaus/control-contract";
import {
  appendConnection,
  connectionBindingsFileOf,
  connectionSubjectDigest,
  foldConnections,
  readConnectionBindings,
  readHomeInstallationBindings,
  readSubjects,
  writeSubjects,
} from "@crewhaus/control-records";
import { refreshLeases } from "@crewhaus/github-app";
import { readLease } from "@crewhaus/tool-codehost/credentials";
import { writeBindings } from "@crewhaus/tool-work/workspace";
// The GitHub App package's own test set-up: a Home with a connected app and a fake GitHub.
import {
  type Interrupt,
  REVOKE,
  type TestHome,
  interrupting,
  removeRoots,
  seedHome,
  timeOf,
} from "../../github-app/src/test-helpers";
import { fakeGitHub } from "../../service-fakes/src/index";
import { AREA_RUNTIMES, compositionProblems } from "./areas";
import {
  CREATION_RUNTIME,
  type ConnectionCaller,
  type ConnectionHome,
  type ProjectPlan,
  REPOSITORY_BINDINGS_REVOKER,
  projectCommands,
} from "./areas/creation";
import { unfinishedLines } from "./areas/lease-effects";
import { NOW, type Rig, removeTempDirs, rig } from "./test-helpers";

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
      (await submit(r, "connections.unbind", work.unbind(home, head, "widgets"), "harness")).receipt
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
    const bound = await submit(r, "connections.bind", bind("widgets"), "harness");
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
      "harness",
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
      verb: "crewhaus harness relocate|remove",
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
    writeBindings(r.harness, {
      v: 1,
      repositories: [{ ...BUILD_BINDING, repo: "acme/widgets", server: ghe }],
    });
    // Added for GitHub's own server: the build's other server is refused.
    const github = await addRepo(r, "acme/widgets");
    const refused = work.bind(homeOf(r), head, MANAGER, {
      name: "app",
      connection: github,
      scope: "propose",
    });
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
    writeBindings(r.harness, {
      v: 1,
      repositories: [{ ...BUILD_BINDING, repo: "acme/gadgets", server: ghe }],
    });
    const bound = await submit(
      r,
      "connections.bind",
      work.bind(homeOf(r), head, MANAGER, { name: "app", connection: ghCon, scope: "propose" }),
      "harness",
    );
    expect(bound.receipt?.state).toBe("succeeded");
    const read = readConnectionBindings(r.harness);
    expect(read.state === "present" && read.file.bindings["app"]).toMatchObject({
      credentialRef: { kind: "env", name: "GHE_TOKEN" },
      apiOrigin: "https://ghe.example.com",
    });
  });

  test("an installation's repository bound where the build names another server is refused connection_mismatch", async () => {
    const r = rig();
    writeBindings(r.harness, {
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
      writeBindings(r.harness, {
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
    writeBindings(r.harness, {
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
        "harness",
      );
      expect(bound.receipt?.state).toBe("succeeded");
      expect(record()).toEqual({ connection: con, repoId: 7, repo: "acme/widgets", scope });
    }
    const unbound = await submit(
      r,
      "connections.unbind",
      projectCommands().unbind(homeOf(r), head, "app"),
      "harness",
    );
    expect(unbound.receipt?.state).toBe("succeeded");
    expect(record()).toBeUndefined();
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
        change: (kind, plan) => submit(r, kind, plan, "harness"),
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

  slow("in a folder Home does not list under that id, nothing of Home's changes", () =>
    on(async (w) => {
      await w.refresh();
      const copy = realpathSync(mkdtempSync(join(tmpdir(), "creation-copy-")));
      cpSync(w.r.harness, copy, { recursive: true });
      const head = { harnessDir: copy, harness: HRN };
      const bind = w.work.bind(homeOf(w.r), head, MANAGER, {
        name: "app",
        connection: w.home.repo.con,
        scope: "read",
      });
      expect(!bind.ok && bind.refusal).toMatchObject({
        code: "precondition_failed",
        reason: "harness_unregistered",
        verb: "crewhaus harness add",
      });
      const before = w.recorded();
      const unbind = await w.change("connections.unbind", w.work.unbind(homeOf(w.r), head, "app"));
      expect(unbind.receipt?.state).toBe("succeeded");
      expect(w.recorded()).toEqual(before);
      expect(w.fake.revokedTokens()).toEqual([]);
      expect(readLease(w.r.harness, "app").state).toBe("present");
      expect(readLease(copy, "app")).toEqual({ state: "absent" });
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
    "a sync that failed leaves the connection unreachable, and the next refresh still mints",
    () =>
      on(async (w) => {
        const work = projectCommands({
          sync: async () => ({ ok: false, code: "unavailable", message: "no answer" }),
        });
        const done = await w.change("connections.sync", work.sync(homeOf(w.r), w.head, "app"));
        expect(done.receipt?.state).toBe("failed");
        const fold = foldConnections(w.r.hangarRoot);
        expect(fold.ok && fold.connections.find((c) => c.id === w.home.repo.con)?.state).toBe(
          "unreachable",
        );
        expect(await w.refresh()).toMatchObject({ minted: 1, failed: [] });
      }),
  );
});
