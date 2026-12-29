/**
 * `crewhaus repo` and `crewhaus project` against a temp Home and harness, through a direct
 * control service as the CLI runs them: a connection is added, listed and bound, a bound
 * folder is discovered, its sources print with every host-supplied name escaped, and every
 * change refuses under an agent's tool.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT_FOR_ERROR, mintId } from "@crewhaus/control-contract";
import {
  append,
  appendConnection,
  connectionLineFrom,
  connectionSubjectDigest,
  controlPaths,
  foldConnections,
  foldStates,
  readConnectionBindings,
  readHomeInstallationBindings,
  readSubjects,
  writeConnectionBindings,
  writeHarnessIdentity,
  writeSubjects,
} from "@crewhaus/control-records";
import {
  AREA_RUNTIMES,
  type ControlService,
  commandsLedgerOf,
  wireControl,
  workspaceCommandsLedger,
} from "@crewhaus/control-service";
import { refreshLeases } from "@crewhaus/github-app";
import {
  HARNESS_IDENTITY_REL,
  openHangarRegistry,
  unbindCommand,
} from "@crewhaus/harness-registry";
import { readLease, shellWord } from "@crewhaus/tool-codehost/credentials";
import { outcomesLedger } from "@crewhaus/tool-work/work-items";
import { NOT_ACTIVE_BINDINGS, writeBindings } from "@crewhaus/tool-work/workspace";
import {
  REVOKE,
  interrupting,
  removeRoots,
  seedHome,
  timeOf,
} from "../../../packages/github-app/src/test-helpers";
import { fakeGitHub } from "../../../packages/service-fakes/src/index";
import {
  OTHER_SPEC_HASH,
  REPO,
  TOKEN_VARIABLE,
  bench,
  bindActiveBuild,
} from "../../../packages/tool-work/src/workspace/test-helpers";
import { PLANTED_TEXT, noneRaw, rawMarks } from "./__fixtures__/display-controls";
import { atDispatch } from "./__test__/at-dispatch";
import { AGENT_TOOL_ENV } from "./approvals-cmd";
import { runHarnessCommand } from "./harness-cmd";
import { runProjectCommand } from "./project-cmd";
import { type RepoDeps, runRepoCommand } from "./repo-cmd";

const HRN = "hrn_00000000000000e2";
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

function world() {
  const hangarRoot = tmp("repo-cmd-home-");
  const harness = tmp("repo-cmd-harness-");
  writeFileSync(join(harness, "crewhaus.yaml"), "name: steward\ntarget: cli\ntools: [read]\n");
  const written = writeHarnessIdentity(harness, { id: HRN, slug: "steward" });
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
  const deps = (extra: Record<string, string> = {}, cwd = harness) => ({
    env: { ...env, ...extra },
    cwd,
    control: () => service,
  });
  return {
    harness,
    hangarRoot,
    env,
    /** In the Home's own folder, with GitHub reached as `github` says. */
    deps: (github: RepoDeps["github"]): RepoDeps => ({ ...deps({}, hangarRoot), github }),
    repo: (argv: readonly string[], extra: Record<string, string> = {}) =>
      atDispatch(["repo", ...argv], deps(extra).env, () => runRepoCommand(argv, deps(extra))),
    /** In `cwd`, with GitHub reached as `github` says. */
    repoIn: (cwd: string, argv: readonly string[], github: RepoDeps["github"] = {}) =>
      runRepoCommand([...argv, "--harness", cwd], { ...deps({}, cwd), github }),
    project: (argv: readonly string[], extra: Record<string, string> = {}) =>
      atDispatch(["project", ...argv, "--harness", harness], deps(extra).env, () =>
        runProjectCommand([...argv, "--harness", harness], deps(extra)),
      ),
  };
}

const conOf = (lines: readonly string[]) =>
  /\b(con_[0-9a-z]{26})\b/.exec(lines.join("\n"))?.[1] ?? "";

describe("crewhaus repo", () => {
  test("add, list, bind, then remove is refused while bound and names unbind", async () => {
    const w = world();
    expect((await w.repo(["list"])).lines[0]).toContain("No repository is connected yet");
    const added = await w.repo(["add", "acme/widgets", "--credential-env", "WIDGETS_HOST"]);
    expect(added.exitCode).toBe(0);
    expect(added.lines[0]).toContain("pending until its first sync");
    const con = conOf(added.lines);
    const listed = await w.repo(["list"]);
    expect(listed.lines.join("\n")).toContain(con);
    expect(listed.lines.join("\n")).toContain("credential from WIDGETS_HOST");
    const bound = await w.repo([
      "bind",
      "widgets",
      con,
      "--scope",
      "propose",
      "--harness",
      w.harness,
    ]);
    expect(bound.exitCode).toBe(0);
    const read = readConnectionBindings(w.harness);
    expect(read.state === "present" && read.file.bindings["widgets"]).toMatchObject({
      connection: con,
      scope: "propose",
      credentialRef: { kind: "env", name: "WIDGETS_HOST" },
    });
    const removed = await w.repo(["remove", con]);
    expect(removed.exitCode).toBe(EXIT_FOR_ERROR.conflict);
    expect(removed.lines.join("\n")).toContain("try: crewhaus repo unbind");
    expect((await w.repo(["unbind", "widgets", "--harness", w.harness])).exitCode).toBe(0);
    expect((await w.repo(["remove", con])).exitCode).toBe(0);
  });

  test("Home's records are changed in no Home a .env file in the folder names, and nothing is written", async () => {
    const root = tmp("repo-dotenv-");
    const home = join(root, ".x");
    writeFileSync(join(root, ".env"), "export CREWHAUS_HANGAR_ROOT=./.x\n");
    writeFileSync(join(root, "crewhaus.yaml"), "name: x\ntarget: cli\n");
    const con = mintId("con");
    for (const argv of [
      ["add", "acme/app"],
      ["remove", con],
      ["bind", "app", con],
      ["unbind", "app"],
      ["unbind", "app", "--harness", HRN],
      ["grant", con, mintId("prn")],
      ["ungrant", con, mintId("prn")],
    ]) {
      const out = await runRepoCommand(argv, {
        env: {
          CREWHAUS_HANGAR_ROOT: home,
          CREWHAUS_REGISTRY_ROOT: join(root, "registry"),
          HOME: root,
        },
        cwd: root,
      });
      expect([argv[0], out.exitCode]).toEqual([argv[0], EXIT_FOR_ERROR.invalid]);
      expect(out.lines).toEqual([
        expect.stringContaining(`crewhaus repo ${argv[0]}: CREWHAUS_HANGAR_ROOT is set in ./.env.`),
      ]);
    }
    expect(readdirSync(root).sort()).toEqual([".env", "crewhaus.yaml"]);
  });

  test("list says which server a repository is on when that is not GitHub's own, in text and in --json", async () => {
    const w = world();
    const own = conOf((await w.repo(["add", "acme/widgets"])).lines);
    const con = mintId("con");
    const wrote = await appendConnection(w.hangarRoot, {
      v: 1,
      id: con,
      event: "added",
      kind: "repository",
      state: "pending",
      owner: mintId("prn"),
      at: new Date().toISOString(),
      provider: "github",
      subjectDigest: await connectionSubjectDigest(w.hangarRoot, "github", "company"),
    });
    expect(wrote).toMatchObject({ ok: true });
    const subjects = readSubjects(w.hangarRoot);
    const subject = {
      label: "acme/widgets",
      repo: "acme/widgets",
      apiOrigin: "https://api.acme.ghe.com",
    };
    const rev = subjects.state === "present" ? subjects.rev : 0;
    await writeSubjects(w.hangarRoot, { con, subject }, rev);
    const { lines } = await w.repo(["list"]);
    const line = (id: string) => lines.find((l) => l.startsWith(id));
    expect(line(con)).toEndWith("acme/widgets  on https://acme.ghe.com");
    expect(line(own)).toEndWith("acme/widgets");
    const { connections } = JSON.parse((await w.repo(["list", "--json"])).lines.join("\n"));
    const servers = connections.map((c: { id: string; server?: string }) => [c.id, c.server]);
    expect(new Map(servers)).toEqual(
      new Map([
        [own, undefined],
        [con, "https://acme.ghe.com"],
      ]),
    );
  });

  test("remove sees every registry entry: an archived harness that binds the connection refuses it, and a missing folder refuses too", async () => {
    const w = world();
    const con = conOf(
      (await w.repo(["add", "acme/widgets", "--credential-env", "WIDGETS_HOST"])).lines,
    );
    const archived = tmp("repo-cmd-archived-");
    const wrote = await writeConnectionBindings(
      archived,
      {
        set: "widgets",
        binding: {
          connection: con,
          kind: "repository",
          provider: "github",
          scope: "read",
          repo: "acme/widgets",
          credentialRef: { kind: "env", name: "WIDGETS_HOST" },
          boundAt: new Date().toISOString(),
          boundBy: mintId("prn"),
        },
      },
      { expectedRev: 0 },
    );
    expect(wrote.ok).toBe(true);
    const registry = openHangarRegistry({ env: w.env });
    const entry = registry.upsert({ dir: archived });
    registry.archive(entry.id, {
      at: new Date().toISOString(),
      by: mintId("prn"),
      cmd: mintId("cmd"),
    });
    const refused = await w.repo(["remove", con]);
    expect(refused.exitCode).toBe(EXIT_FOR_ERROR.conflict);
    expect(refused.lines.join("\n")).toContain(entry.id);
    expect(refused.lines.join("\n")).toContain("try: crewhaus repo unbind");
    // A registered folder Home cannot read: it cannot tell, so it refuses.
    rmSync(archived, { recursive: true, force: true });
    const unreadable = await w.repo(["remove", con]);
    expect(unreadable.exitCode).toBe(EXIT_FOR_ERROR.unavailable);
    expect(unreadable.lines.at(-1)).toBe(`  try: crewhaus harness relocate ${entry.id} <folder>`);
  });

  test("through a GitHub App: an unlisted folder and a copy are refused by name, and the original's record stays", async () => {
    const w = world();
    const fake = fakeGitHub();
    try {
      const seeded = await seedHome(fake, {
        at: { hangarRoot: w.hangarRoot, harnessDir: w.harness, harness: HRN },
      });
      const { con } = seeded.repo;
      // Home does not list the folder yet, though it carries an id.
      const unlisted = await w.repoIn(w.harness, ["bind", "app", con, "--scope", "read"]);
      expect(unlisted.exitCode).toBe(EXIT_FOR_ERROR.precondition_failed);
      expect(unlisted.lines.join("\n")).toContain("try: crewhaus harness add");
      expect(openHangarRegistry({ env: w.env }).upsert({ dir: w.harness }).id).toBe(HRN);
      const listed = { id: HRN, dir: w.harness };
      expect(await refreshLeases({ ...seeded, harnesses: [listed] })).toMatchObject({ minted: 1 });
      const copy = tmp("repo-cmd-copy-");
      cpSync(w.harness, copy, { recursive: true });
      const before = readHomeInstallationBindings(w.hangarRoot);
      expect(before).toMatchObject({ bindings: { [HRN]: { app: { scope: "propose" } } } });
      for (const argv of [
        ["bind", "app", con, "--scope", "read"],
        ["unbind", "app"],
      ]) {
        const refused = await w.repoIn(copy, argv, seeded.ports);
        expect(refused.exitCode).toBe(EXIT_FOR_ERROR.precondition_failed);
        expect(refused.lines.join("\n")).toContain(`crewhaus harness add ${shellWord(copy)}`);
        expect(refused.lines.at(-1)).toBe(`  try: crewhaus harness add ${shellWord(copy)}`);
        // The original is where Home lists it, so no command here ends its access.
        expect(refused.lines.join("\n")).not.toContain("--harness");
      }
      // Only a GitHub App's binding is refused there: the copy binds, syncs and unbinds its own.
      const notes = tmp("repo-cmd-notes-");
      writeFileSync(join(notes, "README.md"), "# Notes\n");
      const folder = conOf((await w.repo(["add", notes])).lines);
      for (const argv of [
        ["bind", "notes", folder],
        ["sync", "notes"],
        ["unbind", "notes"],
      ]) {
        const own = await w.repoIn(copy, argv, seeded.ports);
        expect(own.lines.join("\n")).not.toContain("a copy of a harness");
        if (argv[0] !== "sync") expect(own.exitCode).toBe(0);
      }
      expect(readHomeInstallationBindings(w.hangarRoot)).toEqual(before);
      expect(fake.revokedTokens()).toEqual([]);
      expect(readLease(w.harness, "app").state).toBe("present");
      // With the listed folder gone, the harness moved: Home is told where, then it goes on.
      const away = `${w.harness}-away`;
      dirs.push(away);
      renameSync(w.harness, away);
      const moved = await w.repoIn(copy, ["unbind", "app"], seeded.ports);
      expect(moved.exitCode).toBe(EXIT_FOR_ERROR.precondition_failed);
      expect(moved.lines.join("\n")).toContain(
        `crewhaus harness relocate ${HRN} ${shellWord(copy)}`,
      );
      renameSync(away, w.harness);
      // Where Home lists it, unbinding ends the token.
      expect((await w.repoIn(w.harness, ["unbind", "app"], seeded.ports)).exitCode).toBe(0);
      expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
    } finally {
      await fake.stop();
      removeRoots();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.

  test("a harness that holds its own lock keeps no access: unbind ends it, and says what the folder still lists", async () => {
    const w = world();
    const fake = fakeGitHub();
    try {
      const seeded = await seedHome(fake, {
        at: { hangarRoot: w.hangarRoot, harnessDir: w.harness, harness: HRN },
      });
      openHangarRegistry({ env: w.env }).upsert({ dir: w.harness });
      await refreshLeases({ ...seeded, harnesses: [{ id: HRN, dir: w.harness }] });
      // Nothing under the harness's control directory can be written without this lock.
      mkdirSync(join(w.harness, controlPaths(w.harness).lockFile));
      for (const argv of [
        ["bind", "app", seeded.repo.con, "--scope", "read"],
        ["unbind", "app"],
      ]) {
        const out = await w.repoIn(w.harness, argv, seeded.ports);
        expect(out.exitCode).toBe(0);
        expect(out.lines.join("\n")).toContain("the harness's own file");
        expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
      }
      expect(readHomeInstallationBindings(w.hangarRoot)).toMatchObject({ bindings: {} });
    } finally {
      await fake.stop();
      removeRoots();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.

  for (const [what, hide] of [
    ["spec file", (dir: string) => join(dir, "crewhaus.yaml")],
    ["folder", (dir: string) => dir],
  ] as const) {
    test(`a harness whose ${what} is gone is narrowed and unbound all the same, by its id or its folder`, async () => {
      const w = world();
      const fake = fakeGitHub();
      try {
        const seeded = await seedHome(fake, {
          at: { hangarRoot: w.hangarRoot, harnessDir: w.harness, harness: HRN },
        });
        openHangarRegistry({ env: w.env }).upsert({ dir: w.harness });
        await refreshLeases({ ...seeded, harnesses: [{ id: HRN, dir: w.harness }] });
        rmSync(hide(w.harness), { recursive: true });
        const at = (ref: string, argv: readonly string[]) =>
          runRepoCommand([...argv, "--harness", ref], w.deps(seeded.ports));
        const narrowed = await at(HRN, ["bind", "app", seeded.repo.con, "--scope", "read"]);
        expect([narrowed.exitCode, narrowed.lines[0]]).toEqual([
          0,
          `Bound app to ${seeded.repo.con}`,
        ]);
        expect(readHomeInstallationBindings(w.hangarRoot)).toMatchObject({
          bindings: { [HRN]: { app: { scope: "read" } } },
        });
        expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
        const unbound = await at(w.harness, ["unbind", "app"]);
        expect([unbound.exitCode, unbound.lines[0]]).toEqual([0, "Unbound app"]);
        expect(readHomeInstallationBindings(w.hangarRoot)).toMatchObject({ bindings: {} });
        expect(existsSync(w.harness)).toBe(what !== "folder");
        if (what === "folder") {
          expect(unbound.lines[1]).toContain("the harness's own file could not follow");
          const bound = await at(HRN, ["bind", "app", seeded.repo.con]);
          expect(bound.exitCode).toBe(EXIT_FOR_ERROR.conflict);
          expect(bound.lines[0]).toContain("This harness's folder is missing");
        }
        // Reading its repository is work in the folder, so it still needs a harness there.
        await expect(at(HRN, ["sync", "app"])).rejects.toThrow("is not a harness");
      } finally {
        await fake.stop();
        removeRoots();
      }
    }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.
  }

  /** A Home whose harness `HRN` is listed and bound through its app at propose, a token out. */
  async function bound(
    body: (b: {
      readonly w: ReturnType<typeof world>;
      readonly fake: ReturnType<typeof fakeGitHub>;
      readonly ports: RepoDeps["github"];
      readonly recorded: () => unknown;
      readonly refresh: () => ReturnType<typeof refreshLeases>;
      /** Run a `crewhaus harness` verb: its lines, or the message it stops with. */
      readonly harness: (...argv: string[]) => Promise<string>;
    }) => Promise<void>,
  ) {
    const w = world();
    const fake = fakeGitHub();
    const env = { ...w.env, CREWHAUS_WATCHME_ROOT: join(w.hangarRoot, "watchme") };
    try {
      const seeded = await seedHome(fake, {
        at: { hangarRoot: w.hangarRoot, harnessDir: w.harness, harness: HRN },
      });
      openHangarRegistry({ env }).upsert({ dir: w.harness });
      const refresh = () =>
        refreshLeases({
          ...seeded,
          harnesses: openHangarRegistry({ env })
            .list()
            .map((e) => ({ id: e.id, dir: e.dir })),
        });
      expect(await refresh()).toMatchObject({ minted: 1 });
      await body({
        w,
        fake,
        ports: seeded.ports,
        refresh,
        recorded: () => {
          const read = readHomeInstallationBindings(w.hangarRoot);
          return read.state === "present" ? read.bindings[HRN] : undefined;
        },
        harness: (...argv) =>
          runHarnessCommand(argv, { env }).then(
            (out) => out.lines.join("\n"),
            (err: Error) => `stopped: ${err.message}`,
          ),
      });
    } finally {
      await fake.stop();
      removeRoots();
    }
  }
  const OTHER = "hrn_00000000000000e3";
  const rowAt = (w: ReturnType<typeof world>, dir: string) =>
    openHangarRegistry({ env: w.env }).get(dir);
  const ENDS = `crewhaus repo unbind app --harness ${HRN}`;

  for (const how of ["by its folder", "through a link to its folder"]) {
    test(
      `a harness that names another id is still the one Home lists, registered again ${how}`,
      () =>
        bound(async ({ w, fake, ports, recorded, refresh, harness }) => {
          let dir = w.harness;
          if (how !== "by its folder") {
            dir = `${w.harness}-link`;
            dirs.push(dir);
            symlinkSync(w.harness, dir);
          }
          const file = join(w.harness, ".crewhaus", "run", "control", "connections.json");
          const held = readFileSync(file, "utf8");
          writeHarnessIdentity(w.harness, { id: OTHER });
          const added = await harness("add", dir);
          expect(added).toContain(`Harness ${HRN} keeps its id`);
          expect(added).toContain(ENDS);
          expect(openHangarRegistry({ env: w.env }).list()).toHaveLength(1);
          expect(rowAt(w, w.harness)?.id).toBe(HRN);

          expect((await w.repoIn(dir, ["unbind", "app"], ports)).lines[0]).toBe("Unbound app");
          expect(recorded()).toBeUndefined();
          expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
          // With the access over, the row takes the id the harness names, and may take it back.
          expect(await harness("add", dir)).not.toContain("keeps its id");
          expect(rowAt(w, w.harness)?.id).toBe(OTHER);
          writeHarnessIdentity(w.harness, { id: HRN });
          writeFileSync(file, held);
          await harness("add", dir);
          expect(rowAt(w, w.harness)?.id).toBe(HRN);
          expect(await refresh()).toMatchObject({ minted: 0 });
        }),
      20_000,
    ); // A whole Home and its app are made, and a loopback GitHub is asked.
  }

  test(
    "a harness with GitHub access is not taken off Home's list, and not given a new id",
    () =>
      bound(async ({ w, ports, harness }) => {
        const file = join(w.harness, ".crewhaus", "run", "control", "harness.json");
        const before = readFileSync(file, "utf8");
        for (const argv of [
          ["remove", HRN],
          ["remove", w.harness],
          ["fork", w.harness],
        ]) {
          const out = await harness(...argv);
          expect(out).toStartWith("stopped: ");
          expect(out).toContain("(app)");
          expect(out).toEndWith(ENDS);
        }
        expect(readFileSync(file, "utf8")).toBe(before);
        expect(rowAt(w, w.harness)?.id).toBe(HRN);
        // The command the refusal names ends it, wherever it is run.
        const ended = await runRepoCommand(ENDS.split(" ").slice(2), w.deps(ports));
        expect(ended.lines[0]).toBe("Unbound app");
        expect(await harness("fork", w.harness)).toContain(`(was ${HRN})`);
        const { id } = rowAt(w, w.harness) ?? {};
        expect(id).not.toBe(HRN);
        expect(await harness("remove", id as string)).toContain("removed");
      }),
    20_000,
  ); // A whole Home and its app are made, and a loopback GitHub is asked.

  for (const [what, move] of [
    ["moved", (w: ReturnType<typeof world>, to: string) => renameSync(w.harness, to)],
    [
      "moved, an empty folder left in its place",
      (w: ReturnType<typeof world>, to: string) => {
        renameSync(w.harness, to);
        mkdirSync(w.harness);
      },
    ],
    [
      "copied",
      (w: ReturnType<typeof world>, to: string) => cpSync(w.harness, to, { recursive: true }),
    ],
  ] as const) {
    test(
      `a folder that was ${what} does not say whose binding it holds`,
      () =>
        bound(async ({ w, fake, ports, recorded, harness }) => {
          const there = join(tmp("repo-cmd-there-"), "steward");
          move(w, there);
          // Its own file says the name is a variable's.
          const file = join(there, ".crewhaus", "run", "control", "connections.json");
          const own = JSON.parse(readFileSync(file, "utf8"));
          own.bindings.app.credentialRef = { kind: "env", name: "ACME_HOST" };
          writeFileSync(file, JSON.stringify(own));
          const before = recorded();
          const refused = await w.repoIn(there, ["unbind", "app"], ports);
          expect(refused.exitCode).toBe(EXIT_FOR_ERROR.precondition_failed);
          const relocate = `crewhaus harness relocate ${HRN} ${shellWord(there)}`;
          const add = `crewhaus harness add ${shellWord(there)}`;
          const copied = what === "copied";
          expect(refused.lines.at(-1)).toBe(`  try: ${copied ? add : relocate}`);
          expect(refused.lines[0]).toContain(`(${add})`);
          expect(refused.lines[0]?.includes(`(${relocate})`)).toBe(!copied);
          expect(refused.lines[0]?.includes(ENDS)).toBe(!copied);
          const place = what === "moved" ? ["relocate", HRN, there] : ["add", there];
          expect(recorded()).toEqual(before);
          expect(readFileSync(file, "utf8")).toBe(JSON.stringify(own));
          expect(fake.revokedTokens()).toEqual([]);

          // Each way on does what it says.
          if (what !== "moved") {
            await harness(...place);
            const only = await w.repoIn(there, ["unbind", "app"], ports);
            expect(only.exitCode).toBe(0);
            expect(only.lines[0]).toStartWith("Took app out of this folder only");
            // What may be this folder's comes with its command; the original's is left alone.
            expect(only.lines[1]).toEndWith(copied ? `left alone: ${HRN}.` : `: ${ENDS}`);
            expect(JSON.parse(readFileSync(file, "utf8")).bindings).toEqual({});
            expect(recorded()).toEqual(before);
            expect(fake.revokedTokens()).toEqual([]);
          }
          const ended = await runRepoCommand(ENDS.split(" ").slice(2), w.deps(ports));
          expect(ended.lines[0]).toBe("Unbound app");
          expect(recorded()).toBeUndefined();
          expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
          if (what === "moved") {
            await harness(...place);
            expect((await w.repoIn(there, ["unbind", "app"], ports)).exitCode).toBe(0);
          }
        }),
      20_000,
    ); // A whole Home and its app are made, and a loopback GitHub is asked.
  }

  for (const [what, spoil] of [
    ["changed", (dir: string) => writeHarnessIdentity(dir, { id: OTHER })],
    ["deleted", (dir: string) => rmSync(join(dir, HARNESS_IDENTITY_REL))],
  ] as const) {
    test(
      `a moved folder whose own id is ${what} is refused, and registered first it says what stands`,
      () =>
        bound(async ({ w, fake, ports, recorded, harness }) => {
          const there = join(tmp("repo-cmd-there-"), "steward");
          renameSync(w.harness, there);
          spoil(there);
          const before = recorded();
          const refused = await w.repoIn(there, ["unbind", "app"], ports);
          expect(refused.exitCode).toBe(EXIT_FOR_ERROR.precondition_failed);
          expect(refused.lines.at(-1)).toBe(
            `  try: crewhaus harness relocate ${HRN} ${shellWord(there)}`,
          );
          // An ordinary command lists the folder as a harness of its own.
          await harness("add", there);
          expect(rowAt(w, there)?.id).not.toBe(HRN);
          const out = await w.repoIn(there, ["unbind", "app"], ports);
          expect(out.exitCode).toBe(0);
          expect(out.lines[0]).toStartWith("Took app out of this folder only");
          expect(out.lines[1]).toEndWith(ENDS);
          expect(recorded()).toEqual(before);
          expect(fake.revokedTokens()).toEqual([]);
          const ended = await runRepoCommand(ENDS.split(" ").slice(2), w.deps(ports));
          expect(ended.lines[0]).toBe("Unbound app");
          expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
        }),
      20_000,
    ); // A whole Home and its app are made, and a loopback GitHub is asked.
  }

  for (const [what, place] of [
    [
      "now a link to a harness of its own",
      async (w: ReturnType<typeof world>, harness: (...argv: string[]) => Promise<string>) => {
        const there = join(tmp("repo-cmd-there-"), "steward");
        renameSync(w.harness, there);
        writeHarnessIdentity(there, { id: OTHER });
        await harness("add", there);
        symlinkSync(there, w.harness);
        return there;
      },
    ],
    [
      "listed at a folder inside it",
      async (w: ReturnType<typeof world>, harness: (...argv: string[]) => Promise<string>) => {
        mkdirSync(join(w.harness, "inner"));
        await harness("relocate", HRN, join(w.harness, "inner"));
        return w.harness;
      },
    ],
  ] as const) {
    test(
      `with the listed folder ${what}, no unbind says the access is over while it stands`,
      () =>
        bound(async ({ w, fake, ports, recorded, harness }) => {
          const there = await place(w, harness);
          const out = await w.repoIn(there, ["unbind", "app"], ports);
          expect(out.lines.join("\n")).not.toContain("Unbound");
          expect(out.lines.join("\n")).toContain(ENDS);
          expect(recorded()).toBeDefined();
          expect(fake.revokedTokens()).toEqual([]);
          const ended = await runRepoCommand(ENDS.split(" ").slice(2), w.deps(ports));
          expect(ended.lines[0]).toBe("Unbound app");
          expect(recorded()).toBeUndefined();
          expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
        }),
      20_000,
    ); // A whole Home and its app are made, and a loopback GitHub is asked.
  }

  test(
    "--harness takes an id Home has on record and does not list, and no other",
    () =>
      bound(async ({ w, fake, ports, recorded }) => {
        rmSync(join(w.hangarRoot, "registry", "harnesses.json"));
        const at = (id: string) =>
          runRepoCommand(["unbind", "app", "--harness", id], w.deps(ports));
        const unknown = await at(OTHER);
        expect(unknown.exitCode).toBe(EXIT_FOR_ERROR.not_found);
        expect(unknown.lines[0]).toContain("does not list it");
        const ended = await at(HRN);
        expect(ended.exitCode).toBe(0);
        expect(ended.lines[0]).toContain("Home lists no folder for that harness");
        expect(recorded()).toBeUndefined();
        expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
      }),
    20_000,
  ); // A whole Home and its app are made, and a loopback GitHub is asked.

  test(
    "access a Home at another root records holds the row for a command that names no root",
    () =>
      bound(async ({ w, ports, recorded }) => {
        // The bind below is through the app, so this Home is noted on the list.
        expect((await w.repoIn(w.harness, ["unbind", "app"], ports)).exitCode).toBe(0);
        const con = /con_[0-9a-z]{26}/.exec(
          (await w.repo(["list"])).lines.find((l) => l.includes("acme/")) ?? "",
        )?.[0] as string;
        expect((await w.repoIn(w.harness, ["bind", "app", con], ports)).exitCode).toBe(0);
        const plain = { ...w.env, CREWHAUS_HANGAR_ROOT: "" };
        writeHarnessIdentity(w.harness, { id: OTHER });
        const reg = openHangarRegistry({ env: plain });
        expect(reg.upsert({ dir: w.harness }).id).toBe(HRN);
        const elsewhere = unbindCommand("app", HRN, w.hangarRoot);
        expect(() => reg.remove(HRN)).toThrow(elsewhere);
        mkdirSync(join(w.hangarRoot, "registry", "hangar"));
        const out = await runRepoCommand(["unbind", "app", "--harness", w.harness], {
          ...w.deps(ports),
          env: plain,
        });
        expect(out.lines[0]).toStartWith("Took app out of this folder only");
        expect(out.lines[1]).toEndWith(elsewhere);
        expect(recorded()).toBeDefined();
      }),
    20_000,
  ); // A whole Home and its app are made, and a loopback GitHub is asked.

  test("an unbind that could not change Home's record says it is not done, and what stays valid", async () => {
    const w = world();
    const fake = fakeGitHub();
    try {
      const seeded = await seedHome(fake, {
        at: { hangarRoot: w.hangarRoot, harnessDir: w.harness, harness: HRN },
      });
      openHangarRegistry({ env: w.env }).upsert({ dir: w.harness });
      await refreshLeases({ ...seeded, harnesses: [{ id: HRN, dir: w.harness }] });
      writeFileSync(join(w.hangarRoot, "connections", "installation-bindings.json"), "{");
      const { home } = interrupting(seeded, {
        match: REVOKE,
        answer: () => new Response(null, { status: 503 }),
      });
      const out = await w.repoIn(w.harness, ["unbind", "app"], home.ports);
      expect(out.exitCode).toBe(EXIT_FOR_ERROR.unavailable);
      expect(out.lines[0]).toBe(
        "repo unbind: not done: Home's record of app could not be changed.",
      );
      expect(out.lines).toContain(
        `  GitHub did not confirm that app's token is over. It is valid until ${timeOf(fake.issuedTokens()[0])}.`,
      );
      expect(out.lines.at(-1)).toMatch(/^ {2}receipt cmd_/);
    } finally {
      await fake.stop();
      removeRoots();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.

  test("what a copy changes is in its own history, and what the listed harness changes is in Home's", async () => {
    const w = world();
    openHangarRegistry({ env: w.env }).upsert({ dir: w.harness });
    const copy = tmp("repo-cmd-copy-");
    cpSync(w.harness, copy, { recursive: true });
    const notes = tmp("repo-cmd-notes-");
    const folder = conOf((await w.repo(["add", notes])).lines);
    const kinds = (ledger: ReturnType<typeof workspaceCommandsLedger>) => {
      const fold = foldStates(ledger);
      if (!fold.ok) throw new Error(fold.reason);
      return [...fold.objects.values()]
        .map((o) => String(o.record["kind"]))
        .filter((kind) => kind !== "connections.repositories.add");
    };
    for (const dir of [copy, w.harness]) {
      expect((await w.repoIn(dir, ["bind", "notes", folder])).exitCode).toBe(0);
      expect((await w.repoIn(dir, ["unbind", "notes"])).exitCode).toBe(0);
    }
    const changes = ["connections.bind", "connections.unbind"];
    expect(kinds(commandsLedgerOf(copy))).toEqual(changes);
    expect(kinds(workspaceCommandsLedger(w.hangarRoot))).toEqual(changes);
    expect(kinds(commandsLedgerOf(w.harness))).toEqual([]);
  });

  test("an unbind GitHub did not confirm says so, and until when the token is valid", async () => {
    const w = world();
    const fake = fakeGitHub();
    try {
      const seeded = await seedHome(fake, {
        at: { hangarRoot: w.hangarRoot, harnessDir: w.harness, harness: HRN },
      });
      openHangarRegistry({ env: w.env }).upsert({ dir: w.harness });
      await refreshLeases({ ...seeded, harnesses: [{ id: HRN, dir: w.harness }] });
      const { home } = interrupting(seeded, {
        match: REVOKE,
        answer: () => new Response(null, { status: 503 }),
      });
      const out = await w.repoIn(w.harness, ["unbind", "app"], home.ports);
      expect(out.exitCode).toBe(0);
      expect(out.lines.slice(0, 2)).toEqual([
        "Unbound app",
        `  GitHub did not confirm that app's token is over. It is valid until ${timeOf(fake.issuedTokens()[0])}.`,
      ]);
    } finally {
      await fake.stop();
      removeRoots();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.

  test("sync and project discover refuse a connection Home's log holds as removed, and ask the host nothing", async () => {
    const w = world();
    const b = await bench(w.harness);
    const { fake } = b;
    try {
      const con = mintId("con");
      const line = {
        v: 1 as const,
        at: "2026-12-09T12:00:00.000Z",
        id: con,
        event: "added" as const,
        state: "pending" as const,
        kind: "repository" as const,
        provider: "github" as const,
        owner: mintId("prn"),
        subjectDigest: await connectionSubjectDigest(w.hangarRoot, "github", REPO),
        credentialRef: { kind: "env" as const, name: TOKEN_VARIABLE },
      };
      expect(await appendConnection(w.hangarRoot, line)).toEqual({ ok: true });
      const bound = await writeConnectionBindings(
        w.harness,
        {
          set: "app",
          binding: {
            connection: con,
            kind: "repository",
            provider: "github",
            scope: "read",
            repo: REPO,
            apiOrigin: fake.url,
            credentialRef: line.credentialRef,
            boundAt: line.at,
            boundBy: line.owner,
          },
        },
        { expectedRev: 0 },
      );
      expect(bound.ok).toBe(true);
      await bindActiveBuild(w.harness, b.bindings);
      // The harness's own files name another registry root; Home's root still decides.
      writeFileSync(
        join(w.harness, ".env"),
        `${TOKEN_VARIABLE}=${b.token}\nCREWHAUS_REGISTRY_ROOT=${join(w.hangarRoot, "elsewhere")}\n`,
        { mode: 0o600 },
      );
      const sync = () => w.repo(["sync", "app", "--harness", w.harness]);
      const discover = () => w.project(["discover", "--issue", "app#3"]);
      // While it stands, each asks the host.
      for (const run of [sync, discover]) {
        const before = fake.requests().length;
        await run();
        expect(fake.requests().length).toBeGreaterThan(before);
      }
      const fold = foldConnections(w.hangarRoot);
      const record = fold.ok ? fold.connections.find((c) => c.id === con) : undefined;
      if (record === undefined) throw new Error("the connection is not in Home's log");
      const gone = connectionLineFrom(record, {
        event: "removed",
        state: "removed",
        at: new Date().toISOString(),
      });
      expect(await appendConnection(w.hangarRoot, gone)).toEqual({ ok: true });
      const asked = fake.requests().length;
      for (const run of [sync, discover]) {
        const out = await run();
        expect(out.lines.join("\n")).toContain("connection was removed");
        expect(fake.requests().length).toBe(asked);
      }
    } finally {
      await b.stop();
    }
  }, 20_000); // Two whole discoveries against a loopback host.

  test("while the settings are another build's, a sync and a discovery say so and name no variable to set", async () => {
    const w = world();
    const con = conOf((await w.repo(["add", "acme/app"])).lines);
    expect((await w.repo(["bind", "app", con, "--harness", w.harness])).exitCode).toBe(0);
    const declares = { v: 1, repositories: [], tokenEnv: TOKEN_VARIABLE } as const;
    await bindActiveBuild(w.harness, declares);
    writeBindings(w.harness, { ...declares, specHash: OTHER_SPEC_HASH });
    const bound = () => {
      const read = readConnectionBindings(w.harness);
      const binding = read.state === "present" ? read.file.bindings["app"] : undefined;
      if (read.state !== "present" || binding === undefined) throw new Error("app is not bound");
      return { rev: read.file.rev, binding };
    };
    for (const run of [
      () => w.repo(["sync", "app", "--harness", w.harness]),
      () => w.project(["discover"]),
    ]) {
      // A public address, so that no name is looked up. With no credential it is never asked.
      const { why: _why, ...rest } = bound().binding;
      const binding = { ...rest, apiOrigin: "https://8.8.8.8" };
      const wrote = await writeConnectionBindings(
        w.harness,
        { set: "app", binding },
        { expectedRev: bound().rev },
      );
      expect(wrote.ok).toBe(true);
      await run();
      expect(bound().binding.why).toBe(NOT_ACTIVE_BINDINGS);
    }
  }, 20_000); // a sync and a discovery, each with git children

  test("every change refuses under an agent's tool, and writes nothing", async () => {
    const w = world();
    const refused = await w.repo(["add", "acme/widgets"], { [AGENT_TOOL_ENV]: "Bash" });
    expect(refused.exitCode).toBe(EXIT_FOR_ERROR.forbidden);
    expect((await w.repo(["list"])).lines[0]).toContain("No repository is connected yet");
    const project = await w.project(["discover"], { [AGENT_TOOL_ENV]: "Bash" });
    expect(project.exitCode).toBe(EXIT_FOR_ERROR.forbidden);
  });
});

describe("crewhaus project", () => {
  test("outcomes print a planted row with no control, bidirectional-text or invisible character", async () => {
    const w = world();
    append(outcomesLedger(w.harness), {
      v: 1,
      at: PLANTED_TEXT,
      id: mintId("wi"),
      pr: 3,
      state: "merged",
      by: "sys:tracker",
    });
    const out = await w.project(["outcomes"]);
    const text = out.lines.join("\n");
    expect(text).toContain("#3");
    expect(text).toContain("merged  start]52;c;Y2xpcA==mid]0;pwnedmid");
    expect(rawMarks(text)).toEqual([...noneRaw]);
  });

  test("discover a bound folder, and its sources print with names escaped", async () => {
    const w = world();
    expect((await w.project(["sources"])).lines[0]).toContain("No repository is connected");
    const folder = tmp("repo-cmd-folder-");
    writeFileSync(join(folder, "README.md"), "# Notes\nKeep it short.\n");
    mkdirSync(join(folder, "docs"));
    writeFileSync(join(folder, "docs", "clear\u001b[2Jscreen.md"), "A doc.\n");
    const con = conOf((await w.repo(["add", folder])).lines);
    expect((await w.repo(["bind", "notes", con, "--harness", w.harness])).exitCode).toBe(0);
    expect((await w.project(["sources"])).lines[0]).toContain("The project has not been read yet");
    const discovered = await w.project(["discover"]);
    expect(discovered.exitCode).toBe(0);
    expect(discovered.lines[0]).toContain("read");
    const sources = await w.project(["sources"]);
    const text = sources.lines.join("\n");
    expect(text).toContain("README.md");
    expect(text).toContain("screen.md");
    expect(text).not.toContain("\u001b");
    const src = /\b(src_[0-9a-z]{26})\b.*README/.exec(text)?.[1] as string;
    const one = await w.project(["sources", src]);
    expect(one.lines.join("\n")).toContain("Keep it short.");
    expect((await w.project(["exclude", src])).exitCode).toBe(0);
    expect((await w.project(["sources", src])).lines.join("\n")).toContain("No stored text");
    const preview = await w.project(["report", "--preview"]);
    expect(preview.lines[0]).toMatch(/^# Project report, \d{4}-W\d{2}$/);
    expect((await w.project(["reports"])).lines[0]).toContain("No report written yet");
  });
});
