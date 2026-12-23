/**
 * The creation area's commands: connections in Home's records, bindings in the harness's,
 * the build check on a binding, and what a retire ends.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ModelConnection, writeOwnerBlock } from "@crewhaus/access-control";
import { CREATION_COMMAND_KINDS, type CommandReceipt, mintId } from "@crewhaus/control-contract";
import {
  connectionBindingsFileOf,
  foldConnections,
  readConnectionBindings,
  readSubjects,
} from "@crewhaus/control-records";
import { writeBindings } from "@crewhaus/tool-work/workspace";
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
import { NOW, type Rig, removeTempDirs, rig } from "./test-helpers";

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

describe("the creation area's runtime", () => {
  test("composes with the others; the two kinds that reach the code host have reconcilers", () => {
    expect(compositionProblems(AREA_RUNTIMES)).toEqual([]);
    expect(AREA_RUNTIMES).toContain(CREATION_RUNTIME);
    expect(Object.keys(CREATION_RUNTIME.reconcilers ?? {})).toEqual(
      expect.arrayContaining(["connections.sync", "project.discover"]),
    );
  });

  test("every command that changes a session has its recovery, in Home's own ledger", () => {
    const kinds = CREATION_COMMAND_KINDS.map((row) => row.id).filter((kind) =>
      kind.startsWith("creation."),
    );
    expect(kinds.length).toBeGreaterThan(10);
    for (const kind of kinds) {
      expect(`${kind} ${Object.hasOwn(CREATION_RUNTIME.executors ?? {}, kind)}`).toBe(
        `${kind} true`,
      );
      expect(`${kind} ${Object.hasOwn(CREATION_RUNTIME.reconcilers ?? {}, kind)}`).toBe(
        `${kind} true`,
      );
      expect(CREATION_RUNTIME.workspace ?? []).toContain(kind);
    }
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
