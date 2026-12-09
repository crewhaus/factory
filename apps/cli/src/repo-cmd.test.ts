/**
 * `crewhaus repo` and `crewhaus project` against a temp Home and harness, through a direct
 * control service as the CLI runs them: a connection is added, listed and bound, a bound
 * folder is discovered, its sources print with every host-supplied name escaped, and every
 * change refuses under an agent's tool.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT_FOR_ERROR, mintId } from "@crewhaus/control-contract";
import {
  append,
  readConnectionBindings,
  writeConnectionBindings,
  writeHarnessIdentity,
} from "@crewhaus/control-records";
import { AREA_RUNTIMES, type ControlService, wireControl } from "@crewhaus/control-service";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { outcomesLedger } from "@crewhaus/tool-work/work-items";
import { PLANTED_TEXT, noneRaw, rawMarks } from "./__fixtures__/display-controls";
import { AGENT_TOOL_ENV } from "./approvals-cmd";
import { runProjectCommand } from "./project-cmd";
import { runRepoCommand } from "./repo-cmd";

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
  const deps = (extra: Record<string, string> = {}) => ({
    env: { ...env, ...extra },
    cwd: harness,
    control: () => service,
  });
  return {
    harness,
    hangarRoot,
    env,
    repo: (argv: readonly string[], extra: Record<string, string> = {}) =>
      runRepoCommand(argv, deps(extra)),
    project: (argv: readonly string[], extra: Record<string, string> = {}) =>
      runProjectCommand([...argv, "--harness", harness], deps(extra)),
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
    expect(unreadable.lines.join("\n")).toContain("crewhaus harness relocate|remove");
  });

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
    expect((await w.project(["sources"])).lines[0]).toContain("Not discovered yet");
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
