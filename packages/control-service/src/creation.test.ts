/**
 * The creation area's commands: connections in Home's records, bindings in the harness's,
 * the build check on a binding, and what a retire ends.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, statSync } from "node:fs";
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
      (await submit(r, "connections.unbind", work.unbind(head, "widgets", r.hangarRoot), "harness"))
        .receipt?.state,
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
      projectCommands().unbind(head, "app", r.hangarRoot),
      "harness",
    );
    expect(unbound.receipt?.state).toBe("succeeded");
    expect(record()).toBeUndefined();
  });

  test("unbinding an installation binding releases its lease", async () => {
    const r = rig();
    const con = await addRepo(r, "acme/widgets");
    const head = { harnessDir: r.harness, harness: HRN };
    await submit(
      r,
      "connections.bind",
      projectCommands().bind(homeOf(r), head, MANAGER, {
        name: "widgets",
        connection: con,
        scope: "read",
      }),
      "harness",
    );
    // Rewrite the binding as an installation's, as a GitHub App connection binds.
    const read = readConnectionBindings(r.harness);
    if (read.state !== "present") throw new Error("no binding");
    const { writeConnectionBindings } = await import("@crewhaus/control-records");
    await writeConnectionBindings(
      r.harness,
      {
        set: "widgets",
        binding: {
          ...(read.file.bindings["widgets"] as NonNullable<(typeof read.file.bindings)["widgets"]>),
          credentialRef: { kind: "installation", connection: mintId("con"), repoId: 7 },
        },
      },
      { expectedRev: read.file.rev },
    );
    const released: string[] = [];
    const work = projectCommands({
      releaseLease: async (_head, name) => {
        released.push(name);
        return { revoked: false, deleted: true };
      },
    });
    const done = await submit(
      r,
      "connections.unbind",
      work.unbind(head, "widgets", r.hangarRoot),
      "harness",
    );
    expect(released).toEqual(["widgets"]);
    expect(done.receipt?.effects).toContainEqual(
      expect.objectContaining({ kind: "lease", status: "failed" }),
    );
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
