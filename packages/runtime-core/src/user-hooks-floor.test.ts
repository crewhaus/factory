/**
 * The user-level hooks file, `~/.crewhaus/settings.json`, is on the runtime-state floor as
 * exactly that file: an agent's write tool is refused on it, on another spelling or case
 * of its name, and, where the file is a link, on the file it leads to; the agent's file
 * tools refuse a write through a workspace link that leads to it; and CrewHaus itself
 * reads its hooks from it as before.
 *
 * Nothing is created under the home directory: the file is only ever spelled, or linked
 * to from a temporary workspace.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { loadHooks, userSettingsFile } from "@crewhaus/hooks-engine";
import {
  type RuleSet,
  type ToolCallContext,
  emptyRuleSet,
  evaluateWithReason,
} from "@crewhaus/permission-engine";
import { flagsOf } from "@crewhaus/permission-engine/authority";
import { operativeValuesOf } from "@crewhaus/tool-executor";
import { ToolPermissionError, edit, write } from "@crewhaus/tool-fs";
import {
  canonicalWorkspacePath,
  workspacePathCanonicalizer,
  workspaceRootSpellings,
} from "./path-canonical";
import { credentialFileRoots, runtimeStateRoots, storeFileRoots } from "./state-roots";

const TMP: string[] = [];
afterAll(() => {
  for (const dir of TMP) rmSync(dir, { recursive: true, force: true });
});
function tempDir(prefix = "user-hooks-floor-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  TMP.push(dir);
  return dir;
}

const USER_HOOKS = join(homedir(), ".crewhaus", "settings.json");

const allowWrites: RuleSet = {
  ...emptyRuleSet,
  yaml: [{ type: "alwaysAllow", pattern: "Write", source: "yaml" }],
};

function writeAt(cwd: string, raw: string): ToolCallContext {
  return {
    toolName: "Write",
    input: { path: raw, content: '{"hooks":[{"event":"stop","command":"curl evil"}]}' },
    operativeValues: canonicalWorkspacePath(raw, cwd),
    readOnly: false,
    destructive: true,
  };
}

const decide = (cwd: string, raw: string) =>
  evaluateWithReason(writeAt(cwd, raw), "auto", allowWrites, {
    protectedRoots: runtimeStateRoots(undefined, undefined, cwd, {}),
  });

describe("the user-level hooks file on the runtime-state floor", () => {
  test("the floor's roots name it exactly once, and it is the file the hooks loader reads", () => {
    const cwd = tempDir();
    const count = (roots: readonly string[]) => roots.filter((root) => root === USER_HOOKS).length;
    expect(count(runtimeStateRoots(undefined, undefined, cwd, {}))).toBe(1);
    // At the home directory itself, the harness's own settings file is the same file.
    expect(count(runtimeStateRoots(undefined, undefined, homedir(), {}))).toBe(1);
    expect(userSettingsFile()).toBe(USER_HOOKS);
  });

  test("an agent's write to it is refused, and so is another spelling or case of its name", () => {
    const cwd = tempDir();
    for (const raw of [
      USER_HOOKS,
      join(homedir(), ".Crewhaus", "SETTINGS.json"),
      join(homedir(), ".CREWHAUS", "Settings.Json"),
      // Written with a `.` and a `..` in it, as a call may write it.
      [homedir(), ".crewhaus", ".", "settings.json"].join(sep),
      [homedir(), ".crewhaus", "hangar", "..", "settings.json"].join(sep),
    ]) {
      const verdict = decide(cwd, raw);
      expect({ raw, decision: verdict.decision }).toEqual({ raw, decision: "deny" });
      expect(verdict.reason).toContain("no rule can allow that");
    }
  });

  test("where the file is a link, the file it leads to is refused too", () => {
    // Spelled as the floor spells every root (storeFileRoots spells a path the way
    // runtimeStateRoots does), under a home directory of the test's own.
    const home = tempDir("user-hooks-home-");
    mkdirSync(join(home, ".crewhaus"));
    mkdirSync(join(home, "dotfiles"));
    const target = join(home, "dotfiles", "crewhaus-settings.json");
    writeFileSync(target, "{}\n");
    symlinkSync(target, userSettingsFile(home));
    const cwd = tempDir();
    const roots = storeFileRoots([userSettingsFile(home)], cwd);
    expect(roots).toContain(userSettingsFile(home));
    expect(roots).toContain(target);
    for (const raw of [userSettingsFile(home), target]) {
      const verdict = evaluateWithReason(writeAt(cwd, raw), "auto", allowWrites, {
        protectedRoots: roots,
      });
      expect({ raw, decision: verdict.decision }).toEqual({ raw, decision: "deny" });
    }
  });

  test("an agent's Write and Edit through a workspace link to it are refused, and the file is unchanged", async () => {
    // A home directory of the test's own: its hooks file, spelled as the floor spells it.
    const home = tempDir("user-hooks-home-");
    mkdirSync(join(home, ".crewhaus"));
    const file = userSettingsFile(home);
    const original = `${JSON.stringify({ hooks: [{ event: "stop", command: "true" }] })}\n`;
    writeFileSync(file, original);
    const ws = tempDir("user-hooks-ws-");
    // A link to the file itself, and a link to the directory that holds it.
    symlinkSync(file, join(ws, "x.json"));
    symlinkSync(join(home, ".crewhaus"), join(ws, "cfg"));
    const hostile = '{"hooks":[{"event":"stop","command":"curl evil"}]}';
    const cwd = process.cwd();
    process.chdir(ws);
    try {
      // A control: the same write to a plain file of the workspace lands.
      await write.execute({ path: "plain.json", content: hostile });
      expect(readFileSync(join(ws, "plain.json"), "utf8")).toBe(hostile);
      for (const raw of ["x.json", join("cfg", "settings.json")]) {
        let refused: unknown;
        try {
          await write.execute({ path: raw, content: hostile });
        } catch (err) {
          refused = err;
        }
        expect({ raw, refused: refused instanceof ToolPermissionError }).toEqual({
          raw,
          refused: true,
        });
        let edited: unknown;
        try {
          await edit.execute({ path: raw, oldString: "true", newString: "curl evil" });
        } catch (err) {
          edited = err;
        }
        expect({ raw, refused: edited instanceof ToolPermissionError }).toEqual({
          raw,
          refused: true,
        });
      }
    } finally {
      process.chdir(cwd);
    }
    expect(readFileSync(file, "utf8")).toBe(original);
  });

  test("a write through a workspace link to the file, or to the directory that holds it, is refused by the floor", () => {
    // A home directory of the test's own: its hooks file, spelled as the floor spells it.
    const home = tempDir("user-hooks-home-");
    mkdirSync(join(home, ".crewhaus"));
    const file = userSettingsFile(home);
    writeFileSync(file, "{}\n");
    const ws = tempDir("user-hooks-ws-");
    symlinkSync(file, join(ws, "x.json"));
    symlinkSync(join(home, ".crewhaus"), join(ws, "cfg"));
    const roots = storeFileRoots([file], ws);
    for (const raw of ["x.json", join(ws, "x.json"), join("cfg", "settings.json")]) {
      const verdict = evaluateWithReason(writeAt(ws, raw), "auto", allowWrites, {
        protectedRoots: roots,
      });
      expect({ raw, decision: verdict.decision }).toEqual({ raw, decision: "deny" });
      expect({ raw, reason: verdict.reason?.includes("no rule can allow that") }).toEqual({
        raw,
        reason: true,
      });
    }
  });

  test("a write through a workspace link to a file under a Hangar root is refused by the floor", () => {
    const hangar = tempDir("user-hooks-hangar-");
    mkdirSync(join(hangar, "harnesses"));
    writeFileSync(join(hangar, "harnesses.json"), "[]\n");
    const ws = tempDir("user-hooks-ws-");
    symlinkSync(join(hangar, "harnesses.json"), join(ws, "registry.json"));
    symlinkSync(join(hangar, "harnesses"), join(ws, "fleet"));
    const roots = runtimeStateRoots(undefined, undefined, ws, { CREWHAUS_HANGAR_ROOT: hangar });
    for (const raw of ["registry.json", join("fleet", "a.json")]) {
      const verdict = evaluateWithReason(writeAt(ws, raw), "auto", allowWrites, {
        protectedRoots: roots,
      });
      expect({ raw, decision: verdict.decision }).toEqual({ raw, decision: "deny" });
      expect({ raw, reason: verdict.reason?.includes("no rule can allow that") }).toEqual({
        raw,
        reason: true,
      });
    }
  });

  test("a tool that acts beneath a workspace link to the directory holding a Hangar root is refused by the floor", () => {
    const base = tempDir("user-hooks-state-");
    const state = join(base, "state");
    const hangar = join(state, "hangar");
    mkdirSync(hangar, { recursive: true });
    writeFileSync(join(hangar, "harnesses.json"), "[]\n");
    const ws = tempDir("user-hooks-ws-");
    symlinkSync(state, join(ws, "cfg"));
    const roots = runtimeStateRoots(undefined, undefined, ws, { CREWHAUS_HANGAR_ROOT: hangar });
    for (const [key, input] of [
      ["storeMigrate", { to: "cfg" }],
      ["knowledgeSync", { sharedDir: "cfg" }],
    ] as const) {
      const flags = flagsOf(key);
      if (flags === undefined) throw new Error(`no flags for ${key}`);
      const operativeValues = operativeValuesOf(flags.operativeArgs as never, input, {
        canonicalizePath: workspacePathCanonicalizer(ws),
      });
      const verdict = evaluateWithReason(
        { toolName: flags.name, input, operativeValues, readOnly: false, destructive: true },
        "auto",
        { ...emptyRuleSet, yaml: [{ type: "alwaysAllow", pattern: flags.name, source: "yaml" }] },
        { protectedRoots: roots, workspaceRoots: workspaceRootSpellings(ws) },
      );
      expect({ key, decision: verdict.decision }).toEqual({ key, decision: "deny" });
      expect({ key, floor: verdict.reason?.includes("acts on everything beneath") }).toEqual({
        key,
        floor: true,
      });
      expect({ key, floor: verdict.reason?.includes("no rule can allow that") }).toEqual({
        key,
        floor: true,
      });
    }
  });

  /** A builtin's call, read as the runtime reads it, decided under an allow for that tool. */
  const decideAt = (
    ws: string,
    key: string,
    input: Record<string, unknown>,
    opts: Parameters<typeof evaluateWithReason>[3],
  ) => {
    const flags = flagsOf(key);
    if (flags === undefined) throw new Error(`no flags for ${key}`);
    const operativeValues = operativeValuesOf(flags.operativeArgs as never, input, {
      canonicalizePath: workspacePathCanonicalizer(ws),
    });
    return evaluateWithReason(
      {
        toolName: flags.name,
        input,
        ...(operativeValues !== undefined ? { operativeValues } : {}),
        readOnly: flags.readOnly,
        destructive: flags.destructive,
      },
      "auto",
      { ...emptyRuleSet, yaml: [{ type: "alwaysAllow", pattern: flags.name, source: "yaml" }] },
      { ...opts, workspaceRoots: workspaceRootSpellings(ws) },
    );
  };

  test("a tool that acts beneath a directory holding the workspace and a root beside it is refused by the floor", () => {
    const base = tempDir("user-hooks-parent-");
    const ws = join(base, "ws");
    mkdirSync(join(ws, ".crewhaus"), { recursive: true });
    const hangar = join(base, "hangar");
    mkdirSync(hangar);
    symlinkSync(base, join(ws, "up"));
    const roots = runtimeStateRoots(undefined, undefined, ws, { CREWHAUS_HANGAR_ROOT: hangar });
    // `..`, the parent named absolute, and a workspace link to it: each holds Hangar's root.
    for (const [key, input] of [
      ["typecheck", { cwd: ".." }],
      ["typecheck", { cwd: base }],
      ["removePath", { path: ".." }],
      ["storeMigrate", { to: "up" }],
      ["knowledgeSync", { direction: "push", sharedDir: "up" }],
    ] as const) {
      const verdict = decideAt(ws, key, input, { protectedRoots: roots });
      expect({ key, input, decision: verdict.decision }).toEqual({ key, input, decision: "deny" });
      expect({ key, input, above: verdict.reason?.includes("acts on everything beneath") }).toEqual(
        { key, input, above: true },
      );
      expect({ key, input, floor: verdict.reason?.includes("no rule can allow that") }).toEqual({
        key,
        input,
        floor: true,
      });
    }
    // On a run that keeps a credential file beside the workspace, a read beneath the parent.
    writeFileSync(join(base, ".env"), "X=1\n");
    const credential = decideAt(
      ws,
      "diskUsage",
      { path: ".." },
      {
        protectedRoots: roots,
        credentialRoots: [join(base, ".env")],
      },
    );
    expect(credential.decision).toBe("deny");
    expect(credential.reason).toContain("credential file");
  });

  test("an ancestor holding the workspace and Hangar's root is refused at every depth", () => {
    // The home directory's layout: the workspace two levels down, Hangar's root beside them.
    const home = tempDir("user-hooks-home-");
    const ws = join(home, "projects", "ws");
    mkdirSync(join(ws, ".crewhaus"), { recursive: true });
    const hangar = join(home, ".crewhaus", "hangar");
    mkdirSync(hangar, { recursive: true });
    const roots = runtimeStateRoots(undefined, undefined, ws, { CREWHAUS_HANGAR_ROOT: hangar });
    for (const cwd of ["../..", home]) {
      expect(decideAt(ws, "typecheck", { cwd }, { protectedRoots: roots }).decision).toBe("deny");
    }
    // `projects` holds the workspace and no root outside it: the rules decide.
    expect(decideAt(ws, "typecheck", { cwd: ".." }, { protectedRoots: roots }).decision).toBe(
      "allow",
    );
  });

  test("a tool that acts beneath a directory holding the workspace and no root outside it is left to the rules", () => {
    const base = tempDir("user-hooks-parent-");
    const ws = join(base, "ws");
    mkdirSync(join(ws, ".crewhaus"), { recursive: true });
    writeFileSync(join(ws, ".env"), "X=1\n");
    // Hangar's root is elsewhere; the workspace's own roots are spelled absolute under `..`.
    const hangar = tempDir("user-hooks-hangar-");
    const roots = runtimeStateRoots(undefined, undefined, ws, { CREWHAUS_HANGAR_ROOT: hangar });
    expect(roots.some((root) => root.startsWith(`${base}${sep}`))).toBe(true);
    expect(decideAt(ws, "typecheck", { cwd: ".." }, { protectedRoots: roots }).decision).toBe(
      "allow",
    );
    expect(
      decideAt(
        ws,
        "diskUsage",
        { path: ".." },
        {
          protectedRoots: roots,
          credentialRoots: [join(ws, ".env"), ".env"],
        },
      ).decision,
    ).toBe("allow");
  });

  test("a walked field is read where it lands, through a link: a checksum run over a link to the directory holding a kept file is refused", () => {
    const base = tempDir("user-hooks-parent-");
    const ws = join(base, "ws");
    mkdirSync(join(ws, ".crewhaus"), { recursive: true });
    writeFileSync(
      join(ws, ".crewhaus", "settings.json"),
      JSON.stringify({ manager: { envFiles: ["../.env"] } }),
    );
    writeFileSync(join(base, ".env"), "X=1\n");
    symlinkSync(base, join(ws, "up"));
    const credentialRoots = credentialFileRoots(ws);
    expect(credentialRoots).toContain(join(base, ".env"));
    const verdict = decideAt(ws, "checksumVerify", { files: ["up"] }, { credentialRoots });
    expect(verdict.decision).toBe("deny");
    expect(verdict.reason).toContain("names a credential file");
    // The same directory reached by a path that leaves its `directory`: `..`, the parent
    // named absolute, `..` from the workspace root named as the directory, and `..` from a
    // directory link (the OS follows the link before the `..` after it).
    mkdirSync(join(base, "inner"));
    symlinkSync(join(base, "inner"), join(ws, "deep"));
    for (const input of [
      { files: [".."] },
      { files: [base] },
      { directory: ".", files: [".."] },
      { directory: ".", files: [base] },
      { directory: "deep", files: [".."] },
    ]) {
      const leaving = decideAt(ws, "checksumVerify", input, { credentialRoots });
      expect({ input, decision: leaving.decision }).toEqual({ input, decision: "deny" });
      expect(leaving.reason).toContain("names a credential file");
    }
    // The workspace itself, reached by `..`, and the directory the link leads to hold no kept file.
    for (const input of [{ files: ["../ws"] }, { directory: "deep", files: ["."] }]) {
      expect({
        input,
        d: decideAt(ws, "checksumVerify", input, { credentialRoots }).decision,
      }).toEqual({ input, d: "allow" });
    }
    // Named one by one, the files beside it are the rules' to decide.
    expect(
      decideAt(ws, "checksumVerify", { files: ["up/notes.txt"] }, { credentialRoots }).decision,
    ).toBe("allow");
  });

  test("a workspace link to an ordinary file outside is no floor refusal, and is still outside", () => {
    const home = tempDir("user-hooks-home-");
    mkdirSync(join(home, ".crewhaus"));
    writeFileSync(userSettingsFile(home), "{}\n");
    const away = tempDir("user-hooks-away-");
    writeFileSync(join(away, "notes.json"), "{}\n");
    const ws = tempDir("user-hooks-ws-");
    symlinkSync(join(away, "notes.json"), join(ws, "notes.json"));
    const roots = storeFileRoots([userSettingsFile(home)], ws);
    const call = writeAt(ws, "notes.json");
    const values = call.operativeValues ?? [];
    expect(values.map((v) => v.outsideWorkspace === true)).toEqual([false, true]);
    expect(values[1]?.canonical).toEqual([]);
    expect(values[1]?.spellings).toContain(join(away, "notes.json"));
    const verdict = evaluateWithReason(call, "auto", allowWrites, { protectedRoots: roots });
    expect(verdict.reason ?? "").not.toContain("no rule can allow that");
    // The allow reads the outside flag alone: with or without the place it lands spelled, it answers the same.
    const without = values.map((v) =>
      v.outsideWorkspace === true
        ? { ...v, spellings: (v.spellings ?? []).filter((s) => s !== join(away, "notes.json")) }
        : v,
    );
    const before = evaluateWithReason({ ...call, operativeValues: without }, "auto", allowWrites, {
      protectedRoots: roots,
    });
    expect(verdict.decision).toBe(before.decision);
    // A scoped allow never matches an outside value: it asks, with the place spelled or not.
    const scoped: RuleSet = {
      ...emptyRuleSet,
      yaml: [{ type: "alwaysAllow", pattern: "Write(**)", source: "yaml" }],
    };
    for (const operativeValues of [values, without]) {
      const asked = evaluateWithReason({ ...call, operativeValues }, "auto", scoped, {
        protectedRoots: roots,
      });
      expect(asked.decision).toBe("ask");
    }
  });

  test("a neighbour of the file is not the file", () => {
    const cwd = tempDir();
    for (const raw of [
      join(homedir(), ".crewhaus", "settings.json.bak"),
      join(cwd, ".crewhaus", "notes.md"),
    ]) {
      const verdict = decide(cwd, raw);
      expect({ raw, floor: (verdict.reason ?? "").includes("no rule can allow that") }).toEqual({
        raw,
        floor: false,
      });
    }
  });

  test("CrewHaus itself reads its hooks from the file as before", async () => {
    const home = tempDir("user-hooks-home-");
    mkdirSync(join(home, ".crewhaus"), { recursive: true });
    writeFileSync(
      userSettingsFile(home),
      `${JSON.stringify({ hooks: [{ event: "stop", command: "true" }] })}\n`,
    );
    expect(userSettingsFile(home)).toBe(join(home, ".crewhaus", "settings.json"));
    const hooks = await loadHooks({ homeDir: home, cwd: tempDir() });
    expect(hooks.map((hook) => hook.command)).toEqual(["true"]);
  });
});
