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
  chmodSync,
  existsSync,
  lstatSync,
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
import type { OperativeArg } from "@crewhaus/tool-catalog";
import { operativeValuesOf } from "@crewhaus/tool-executor";
import { ToolPermissionError, edit, write } from "@crewhaus/tool-fs";
import { PATH_MAX } from "@crewhaus/tool-safety/fs";
import {
  MAX_PATH_CHARS,
  canonicalWorkspacePath,
  placeRecordingCanonicalizer,
  workspacePathCanonicalizer,
  workspaceRootSpellings,
} from "./path-canonical";
import { credentialFileRoots, runtimeStateRoots, storeFileRoots } from "./state-roots";
import { linkToDirectoryOfLength } from "./test-helpers";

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
      const [key, input] = ["typecheck", { cwd }] as const;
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

describe("the floor reads a declared path field where the path lands", () => {
  const walked: OperativeArg[] = [{ field: "dir", kind: "path", beneath: "all" }];
  const within: OperativeArg[] = [
    { field: "base", kind: "path" },
    { field: "dir", kind: "path", within: "base", beneath: "all" },
  ];
  const unwalked: OperativeArg[] = [
    { field: "base", kind: "path" },
    { field: "dir", kind: "path", within: "base" },
  ];
  const everyPath: OperativeArg[] = [
    { field: "base", kind: "path" },
    { field: "dir", kind: "path", within: "base", default: "*", beneath: "all" },
  ];
  const pattern: OperativeArg[] = [{ field: "pattern", kind: "path", glob: true }];
  const patterns: OperativeArg[] = [{ field: "patterns", kind: "path", glob: true }];

  const WALKS = ["acts on everything beneath", "no rule can allow that"];
  const NAMES = ["names a path where", "no rule can allow that"];
  const CREDENTIAL = ["names a credential file", "no rule can allow that"];
  const GIT = ["inside a repository's git directory", "no rule can allow that"];

  const allow = (rule: string): RuleSet => ({
    ...emptyRuleSet,
    flag: [{ type: "alwaysAllow", pattern: rule, source: "flag" }],
  });
  const RULES: ReadonlyArray<readonly [string, RuleSet]> = [
    ["no rule", emptyRuleSet],
    ["a bare allow", allow("*")],
  ];

  /**
   * base/{ws,hangar,inner}, with ws/lnk → base/inner, ws/ses → the session logs,
   * ws/gl → ws/.git, base/sib → ws/.crewhaus and base/gsib → ws/.git.
   */
  const layout = () => {
    const base = tempDir("floor-landing-");
    const ws = join(base, "ws");
    mkdirSync(join(ws, ".crewhaus", "sessions"), { recursive: true });
    mkdirSync(join(ws, "src"));
    const hangar = join(base, "hangar");
    mkdirSync(hangar);
    mkdirSync(join(base, "inner"));
    symlinkSync(join(base, "inner"), join(ws, "lnk"));
    symlinkSync(join(ws, ".crewhaus", "sessions"), join(ws, "ses"));
    symlinkSync(join(ws, ".crewhaus"), join(base, "sib"));
    mkdirSync(join(ws, ".git", "hooks"), { recursive: true });
    symlinkSync(join(ws, ".git"), join(ws, "gl"));
    symlinkSync(join(ws, ".git"), join(base, "gsib"));
    const roots = runtimeStateRoots(undefined, undefined, ws, { CREWHAUS_HANGAR_ROOT: hangar });
    return { base, ws, hangar, roots };
  };

  /** A tool that declares `args`, its call read and decided as the runtime reads and decides it. */
  const decide = (
    ws: string,
    args: OperativeArg[],
    input: Record<string, unknown>,
    rules: RuleSet,
    opts: Parameters<typeof evaluateWithReason>[3],
    readOnly = false,
    mode: "auto" | "default" = "auto",
  ) => {
    const operativeValues = operativeValuesOf(args, input, {
      canonicalizePath: workspacePathCanonicalizer(ws),
    });
    return evaluateWithReason(
      {
        toolName: "TreeSeed",
        input,
        ...(operativeValues !== undefined ? { operativeValues } : {}),
        readOnly,
        destructive: false,
      },
      mode,
      rules,
      { ...opts, workspaceRoots: workspaceRootSpellings(ws) },
    );
  };

  /** Denied, for the reason given, with no rule and under a bare allow. */
  const refused = (says: readonly string[], ...call: [...Parameters<typeof decide>]) => {
    const [ws, args, input, , opts, readOnly] = call;
    for (const [rule, rules] of RULES) {
      const verdict = decide(ws, args, input, rules, opts, readOnly);
      expect({
        input,
        rule,
        decision: verdict.decision,
        said: says.filter((text) => verdict.reason?.includes(text)),
      }).toEqual({ input, rule, decision: "deny", said: [...says] });
    }
  };

  /** Refused by each check that compares a call with a list of files: the runtime's, a store's, a credential's. */
  const refusedByAll = (
    { base, ws, roots }: ReturnType<typeof layout>,
    args: OperativeArg[],
    input: Record<string, unknown>,
    says: readonly string[] = WALKS,
  ) => {
    refused(says, ws, args, input, emptyRuleSet, { protectedRoots: roots });
    refused(says, ws, args, input, emptyRuleSet, {
      protectedFiles: storeFileRoots([join(base, "store", "focus.md")], ws),
    });
    refused(
      CREDENTIAL,
      ws,
      args,
      input,
      emptyRuleSet,
      { credentialRoots: credentialFileRoots(ws) },
      true,
    );
  };

  test("a path is compared with the roots where it lands, inside the workspace and out", () => {
    const { base, ws, roots } = layout();
    for (const [args, input, says] of [
      // Joined to its directory, or absolute, and landing inside the workspace.
      [within, { base: "src", dir: "../.crewhaus" }, WALKS],
      [within, { base: ".", dir: `${ws}/.crewhaus` }, WALKS],
      // Landing on a root itself, through a link, whether or not the tool walks it.
      [within, { base: "src", dir: "../ses" }, NAMES],
      [unwalked, { base: "src", dir: "../ses" }, NAMES],
      // Left out, for every path in the directory.
      [everyPath, { base: ".crewhaus" }, WALKS],
      // Out of the workspace, and back in through a link.
      [walked, { dir: "../sib" }, WALKS],
      // A `..` after a link climbs from where the link leads.
      [walked, { dir: "lnk/.." }, WALKS],
      [within, { base: ".", dir: "lnk/.." }, WALKS],
      [within, { base: "lnk", dir: ".." }, WALKS],
      [everyPath, { base: "lnk/.." }, WALKS],
      // A pattern, from the directory it fixes before its first wildcard.
      [pattern, { pattern: "../**" }, WALKS],
      [pattern, { pattern: "*/../../**" }, WALKS],
      [pattern, { pattern: "lnk/../**" }, WALKS],
      [pattern, { pattern: ".crewhaus/**" }, WALKS],
      [pattern, { pattern: ".crewhaus/run/**" }, NAMES],
      [pattern, { pattern: ".crewhaus/sessions/x.jsonl" }, NAMES],
      [pattern, { pattern: ".crewhaus/@(run)/**" }, WALKS],
      [pattern, { pattern: ".crewhaus/+(run)/**" }, WALKS],
      // From that directory too when a `..` follows the wildcard.
      [pattern, { pattern: "../{a/../ws/zz,hangar}/**" }, WALKS],
      [pattern, { pattern: "../hangar/{a/../../ws/zz,b}/**" }, NAMES],
      [pattern, { pattern: "lnk/../{a/../ws/zz,hangar}/**" }, WALKS],
      [pattern, { pattern: ".crewhaus/run/{a/../../../zz,b}/**" }, NAMES],
      [pattern, { pattern: `${ws}/.crewhaus/run/{a/../../../zz,b}/**` }, NAMES],
      [pattern, { pattern: "src/**/../.crewhaus/**" }, WALKS],
      [pattern, { pattern: "src/**/../../hangar/**" }, WALKS],
      [pattern, { pattern: "src/{../../,}hangar/**" }, WALKS],
      [pattern, { pattern: "{..,src}/**" }, WALKS],
      [pattern, { pattern: "src/[.][.]/.crewhaus/**" }, WALKS],
      // An absolute path joined to the directory, as `path.join` takes it.
      [within, { base: ".", dir: "/.crewhaus" }, WALKS],
      [within, { dir: "/.crewhaus" }, WALKS],
      [unwalked, { base: ".", dir: "/.crewhaus/run/x" }, NAMES],
      [within, { base: "..", dir: "/hangar" }, NAMES],
      [within, { base: ".", dir: "/../hangar" }, NAMES],
      // An empty directory is the workspace root.
      [within, { base: "", dir: ".crewhaus" }, WALKS],
      [within, { base: "", dir: "/.crewhaus" }, WALKS],
      [within, { base: "", dir: "../hangar" }, NAMES],
      [unwalked, { base: "", dir: ".crewhaus/run/x" }, NAMES],
      [unwalked, { base: "", dir: "/.crewhaus/run/x" }, NAMES],
      [everyPath, { base: "", dir: ".crewhaus" }, WALKS],
      [within, { base: "", dir: ".git/hooks" }, GIT],
      [unwalked, { base: "", dir: "/.git/hooks/pre-commit" }, GIT],
      // Brackets and braces that do not pair up, and an absolute alternative.
      [pattern, { pattern: "src/{a},../..}/hangar/**" }, WALKS],
      [pattern, { pattern: "src/{[,../..}/hangar/**" }, WALKS],
      [pattern, { pattern: "src/{@(a,../..}/hangar/**" }, WALKS],
      [pattern, { pattern: `{${base}/hangar,src}/**` }, WALKS],
      // A range or an escape that spells a `..` or an absolute path.
      [pattern, { pattern: "src/.{A..z..27}./.{A..z..27}./hangar/**" }, WALKS],
      [pattern, { pattern: "src/{.,b}\\\\./{.,b}\\\\./hangar/**" }, WALKS],
      [pattern, { pattern: "src\\/.\\./.crewhaus/run/*" }, NAMES],
      [pattern, { pattern: `{A..z..27}${base}/hangar/*` }, WALKS],
      // A `\` in the fixed start, as a separator and as an escape.
      [pattern, { pattern: "..\\**" }, WALKS],
      [pattern, { pattern: "src/\\\\../\\\\../hang*/{x,y}" }, WALKS],
      [pattern, { pattern: "src/..\\..\\hang*/*" }, WALKS],
      [pattern, { pattern: "..\\hangar\\*" }, NAMES],
      [pattern, { pattern: "../h\\angar/*" }, NAMES],
      [pattern, { pattern: ".\\\\./{hangar,x}/*" }, WALKS],
      [pattern, { pattern: "src/..\\.crewhaus/*" }, WALKS],
      [pattern, { pattern: ".crew\\haus/**" }, WALKS],
      [pattern, { pattern: ".crew\\haus/run/x" }, NAMES],
      [pattern, { pattern: "s\\es/*" }, NAMES],
      // An escape that is another character to some libraries, or any of several.
      [pattern, { pattern: "../\\wangar/*" }, WALKS],
      [pattern, { pattern: "../\\x68angar/*" }, WALKS],
      [pattern, { pattern: "../\\h/{hangar,x}/*" }, WALKS],
      // A group of names, and a name left out.
      [pattern, { pattern: "../(h|x)angar/*" }, WALKS],
      [pattern, { pattern: "../hangar(x)?/*" }, WALKS],
      [pattern, { pattern: "../!x/*" }, WALKS],
      // A segment that may be `..` once what a library leaves out is gone.
      [pattern, { pattern: "src/*/'..'/../hangar/*" }, WALKS],
      [pattern, { pattern: "..*/hangar/*" }, WALKS],
      // Several patterns in one call: beside one that starts outside, `??` may be `..`.
      [patterns, { patterns: ["../inner/**", "??/hangar/*"] }, WALKS],
      [patterns, { patterns: ["src/*", "../inner/*", "(*)/hangar/*"] }, WALKS],
      // Spaces around a pattern are no part of it to some libraries.
      [pattern, { pattern: " ../** " }, WALKS],
      [pattern, { pattern: " .crewhaus/**" }, WALKS],
      // Git's own directory, wherever it is named from.
      [within, { base: ".", dir: `${ws}/.git/hooks` }, GIT],
      [unwalked, { base: ".", dir: `${ws}/.git/hooks/pre-commit` }, GIT],
      [within, { base: "src", dir: "../gl/hooks" }, GIT],
      // An absolute path is also read joined to its directory, git's name in it included.
      [within, { base: ".", dir: "/other/repo/.git/hooks" }, GIT],
      [walked, { dir: "../gsib/hooks" }, GIT],
      [pattern, { pattern: "../gsib/hooks/*" }, GIT],
    ] as const) {
      refused(says, ws, args, input, emptyRuleSet, { protectedRoots: roots });
    }
  });

  test.if(process.platform === "darwin")(
    "a path spelled through the data volume is read under the name the system gives it",
    () => {
      const { base, ws, hangar, roots } = layout();
      const volume = "/System/Volumes/Data";
      symlinkSync(`${volume}/private/../../..${hangar}`, join(base, "far"));
      symlinkSync(`${volume}/private/../../..${hangar}/new.json`, join(ws, "near"));
      for (const [input, says] of [
        [{ dir: `${volume}${ws}/.crewhaus` }, WALKS],
        [{ dir: `${volume}${hangar}` }, NAMES],
        // Another letter case.
        [{ dir: `/SYSTEM/volumes/data${ws}/.crewhaus` }, WALKS],
        // A directory that holds the whole disk is a walk of `/`.
        [{ dir: "/System" }, WALKS],
        [{ dir: "/system" }, WALKS],
        [{ dir: "/System/Volumes" }, WALKS],
        [{ dir: volume }, WALKS],
        [{ dir: "/SYSTEM/volumes/data/" }, WALKS],
        // A `..` that climbs past the volume's own top.
        [{ dir: `${volume}/private/../../..${hangar}` }, NAMES],
        // The same through a link, to what is there and to a new name.
        [{ dir: "../far" }, NAMES],
        [{ dir: "../far/new" }, NAMES],
        [{ dir: "near" }, NAMES],
      ] as const) {
        refused(says, ws, walked, input, emptyRuleSet, { protectedRoots: roots });
      }
      refused(
        CREDENTIAL,
        ws,
        [{ field: "file", kind: "path" }],
        { file: `${volume}${ws}/.crewhaus/run/control-token` },
        emptyRuleSet,
        { credentialRoots: credentialFileRoots(ws) },
        true,
      );
    },
  );

  test("a path under a dotted name of macOS's root is a walk of every root, by all three checks", () => {
    const at = layout();
    const { ws } = at;
    const own = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
    Object.defineProperty(process, "platform", { ...own, value: "darwin" });
    try {
      const { dev, ino } = lstatSync(join(ws, "ses"));
      symlinkSync(`/.nofollow${ws}/src`, join(ws, "named"));
      const file: OperativeArg[] = [{ field: "file", kind: "path" }];
      for (const place of [
        // The number of a link itself, which is read from the directory that holds the numbers.
        `/.vol/${dev}/${ino}`,
        `/.vol/${dev}/${ino}/../x`,
        `/.nofollow${ws}/src`,
        "/.nofollow",
        `//.resolve/1${ws}/src`,
        `/usr/../.resolve/1${ws}/src`,
        "named",
        "named/x",
      ]) {
        for (const [args, input] of [
          [file, { file: place }],
          [walked, { dir: place }],
          [within, { base: "src", dir: place.startsWith("/") ? place : `../${place}` }],
          [unwalked, { base: "/", dir: place.startsWith("/") ? place.slice(1) : `${ws}/${place}` }],
          [everyPath, { base: place }],
          [pattern, { pattern: `${place}/*` }],
          [pattern, { pattern: `${place}/{${"x".repeat(MAX_PATH_CHARS)},*}/*` }],
          [patterns, { patterns: ["src/*", `${place}/**/*.ts`] }],
        ] as const) {
          refusedByAll(at, args, input);
        }
      }
    } finally {
      Object.defineProperty(process, "platform", own);
    }
  });

  test("a path whose place cannot be told is a walk of every root, by all three checks", () => {
    const at = layout();
    const { base, ws } = at;
    symlinkSync("loop", join(ws, "loop"));
    // A directory whose own path is longer than the system names, reached through short links.
    const names = Array.from({ length: Math.floor(MAX_PATH_CHARS / 500) }, () => "d".repeat(99));
    let through = ws;
    for (const link of ["deep", "further", "furthest"]) {
      mkdirSync(join(through, ...names), { recursive: true });
      symlinkSync(join(...names), join(through, link));
      through = join(through, link);
    }
    const file: OperativeArg[] = [{ field: "file", kind: "path" }];
    for (const place of [
      "loop/x",
      "loop/../x",
      "deep/further/furthest",
      "deep/further/furthest/x",
      `${base}/${"n".repeat(300)}/x`,
      // A text longer than any path, which a tool that folds it could open all the same.
      `${"a/../".repeat(MAX_PATH_CHARS / 4)}src/x`,
      "a/".repeat(MAX_PATH_CHARS),
    ]) {
      for (const [args, input] of [
        [file, { file: place }],
        [walked, { dir: place }],
        [within, { base: ".", dir: place }],
        [everyPath, { base: place }],
        [pattern, { pattern: `${place}/*` }],
      ] as const) {
        refusedByAll(at, args, input);
      }
    }
  });

  test("a link whose own path is as long as the system's limit is refused where it leads", () => {
    const at = layout();
    const { base, ws, hangar, roots } = at;
    const says = ["no rule can allow that"];
    const file: OperativeArg[] = [{ field: "file", kind: "path" }];
    for (const more of [-2, -1, 0, 1, 2]) {
      const near = `near${more}`;
      linkToDirectoryOfLength(ws, near, PATH_MAX + more - "/up".length);
      for (const [name, to] of [
        ["up", base],
        ["u!", base],
        ["ho", hangar],
      ] as const) {
        symlinkSync(to, join(ws, near, name));
        // By its short name every tool opens it.
        expect(existsSync(join(ws, near, name, "."))).toBe(true);
      }
      for (const [args, input] of [
        [walked, { dir: `${near}/up` }],
        [within, { base: near, dir: "up" }],
        [pattern, { pattern: `${near}/up/*/*` }],
        [pattern, { pattern: `${near}/u!/*/*` }],
      ] as const) {
        if (more < 0) refused(WALKS, ws, args, input, emptyRuleSet, { protectedRoots: roots });
        else refusedByAll(at, args, input, says);
      }
      for (const [args, input] of [
        [file, { file: `${near}/ho/new.json` }],
        [pattern, { pattern: `${near}/ho/kept*` }],
      ] as const) {
        refused(says, ws, args, input, emptyRuleSet, { protectedRoots: roots });
        const inside = decide(ws, args, input, allow("TreeSeed(**)"), {}, false, "default");
        expect({ input, decision: inside.decision }).toEqual({ input, decision: "ask" });
      }
    }
  });

  test("a pattern longer than a path, or with a name longer than any, is read from the directory it fixes", () => {
    const { base, ws, hangar, roots } = layout();
    symlinkSync(hangar, join(ws, "h"));
    const long = "x".repeat(MAX_PATH_CHARS);
    const name = "x".repeat(260);
    const opts = { protectedRoots: roots };
    for (const [written, says] of [
      [`.crewhaus/{run,${long}}/k*`, WALKS],
      [`.crewhaus/{run/*,${name}}`, WALKS],
      [`.crewhaus/run/{x,${long}}`, NAMES],
      [`${ws}/.crewhaus/{run,${long}}/k*`, WALKS],
      [`../hangar/{kept*,${long}}`, NAMES],
      [`../{hangar,${name}}/*`, WALKS],
      // From the workspace through a link that leads out, to a root and to what holds one.
      [`h/{kept*,${long}}`, NAMES],
      [`lnk/../{hangar,${long}}/*`, WALKS],
      // From outside through one that leads in.
      [`../sib/{run,${name}}/*`, WALKS],
      ...(process.platform === "darwin"
        ? ([[`/System/Volumes/Data${hangar}/{kept*,${long}}`, NAMES]] as const)
        : []),
    ] as const) {
      refused(says, ws, pattern, { pattern: written }, emptyRuleSet, opts);
    }
    refused(CREDENTIAL, ws, pattern, { pattern: `.crewhaus/{run,${long}}/*` }, emptyRuleSet, {
      credentialRoots: credentialFileRoots(ws),
    });
    refused(WALKS, ws, pattern, { pattern: `../{store,${long}}/*` }, emptyRuleSet, {
      protectedFiles: storeFileRoots([join(base, "store", "focus.md")], ws),
    });
    // One that keeps to a directory with no root in it is the rules' to decide.
    for (const written of [
      `src/{a,${long}}/*.ts`,
      `src/{a,${name}}/*.ts`,
      `src/{a,${"x".repeat(MAX_PATH_CHARS / 2 - 12)}}/*.ts`,
      `src/{a,${"é".repeat(260)}}/*.ts`,
      `src/{a,${"é".repeat(MAX_PATH_CHARS / 2)}}/*.ts`,
      `./src/{a,${name}}`,
      `src/\\[id\\]/{a,${name}}`,
    ]) {
      expect(decide(ws, pattern, { pattern: written }, allow("*"), opts).decision).toBe("allow");
      expect(
        decide(ws, pattern, { pattern: written }, allow("TreeSeed(lib/**)"), opts, false, "default")
          .decision,
      ).toBe("ask");
    }
    expect(
      decide(
        ws,
        pattern,
        { pattern: `src/{a,${name}}/*.ts` },
        allow("TreeSeed(src/**)"),
        opts,
        false,
        "default",
      ).decision,
    ).toBe("allow");
  });

  /** Names that are plain to one library, and a group, a list, a class or a `!` to another. */
  const SPECIAL_NAMES = [
    "(up)",
    "x(1)",
    "a|b",
    "!x",
    "up!",
    "{up}",
    "{up,x}",
    "{up",
    "up}",
    "[up]",
    "[up",
    "up]",
    "u*",
    "u?",
  ];

  // Slow by construction: it reads and decides a long list of patterns.
  test("a pattern is read on from an entry with the very name it writes", () => {
    const { base, ws, hangar, roots } = layout();
    const long = `{*,${"x".repeat(260)}}`;
    mkdirSync(join(ws, "app"));
    const floors = [
      { protectedRoots: roots },
      { protectedFiles: storeFileRoots([join(hangar, "focus.md")], ws) },
    ];
    for (const name of SPECIAL_NAMES) {
      // A link to the directory that holds Hangar's, and one to Hangar's own.
      symlinkSync(base, join(ws, "app", name));
      symlinkSync(hangar, join(ws, "app", `h${name}`));
      const escaped = name.replace(/[^\w]/g, "\\$&");
      for (const written of [
        `app/${name}/*/*`,
        `./app/${name}/${long}/*`,
        `${ws}/app/${name}/*/*`,
        `app/${name}/ws/../*/*`,
        `app/${name}`,
        `app/${escaped}/*/*`,
        `app/"${name}"/${long}/*`,
        `app/${name}/ws/app/${name}/*/*`,
        `${"./".repeat(MAX_PATH_CHARS)}app//${name}/*/*`,
      ]) {
        for (const opts of floors) {
          refused(WALKS, ws, pattern, { pattern: written }, emptyRuleSet, opts);
        }
      }
      for (const written of [`app/h${name}/*`, `app/h${name}/${long}`, `app/${name}/hangar/*`]) {
        refused(NAMES, ws, pattern, { pattern: written }, emptyRuleSet, { protectedRoots: roots });
      }
    }
  }, 60_000);

  test("a pattern is read on from an entry wherever the longest path ends in its text", () => {
    const { base, ws, roots } = layout();
    const opts = { protectedRoots: roots };
    mkdirSync(join(ws, "app"));
    symlinkSync(base, join(ws, "app", "(up)"));
    symlinkSync("../src", join(ws, "app", "(in)"));
    mkdirSync(join(ws, "app", "(dir)"));
    /** `dir` behind names that a `..` takes back, `chars` characters in all. */
    const padded = (dir: string, chars: number) => {
      const left = chars - dir.length;
      return `${"x".repeat((left % 7) + 3)}/../${"src/../".repeat(Math.floor(left / 7) - 1)}${dir}`;
    };
    /** By the rules alone, with no floor to refuse it first. */
    const decided = (written: string) =>
      decide(ws, pattern, { pattern: written }, allow("TreeSeed(app/**)"), {}, false, "default")
        .decision;
    for (const less of [-1, 0, 1, 2, 3, 4, 5, 6, 40, MAX_PATH_CHARS / 2 - 8]) {
      const app = padded("app/", MAX_PATH_CHARS - less);
      expect(app.length).toBe(MAX_PATH_CHARS - less);
      refused(
        ["no rule can allow that"],
        ws,
        pattern,
        { pattern: `${app}(up)/*/*` },
        allow("*"),
        opts,
      );
      expect({ less, decision: decided(`${app}(in)/*`) }).toEqual({ less, decision: "ask" });
    }
    // A text the OS takes is read as a short one is.
    const app = padded("app/", 200);
    refused(WALKS, ws, pattern, { pattern: `${app}(up)/*/*` }, allow("*"), opts);
    expect(decided(`${app}(dir)/*`)).toBe("allow");
    // Many `..` at the start climb no further than the top: such a text has a place.
    const top = `${"../".repeat(MAX_PATH_CHARS / 2)}${ws.slice(1)}/app`;
    for (const written of [`${top}/(up)/*/*`, `${top}/(up)/hangar/*`]) {
      refused(["no rule can allow that"], ws, pattern, { pattern: written }, allow("*"), opts);
    }
  });

  test("a pattern is read on from an entry behind a directory that is not there", () => {
    const { base, ws, hangar, roots } = layout();
    const opts = { protectedRoots: roots };
    // The directory above `lnk` holds Hangar's; a tool that walks a path itself leaves `none` by name.
    symlinkSync(join(ws, "src"), join(base, "(in)"));
    symlinkSync(hangar, join(base, "(h)"));
    for (const from of ["lnk/..", "lnk/../none/..", `${ws}/lnk/../none/..`]) {
      refused(WALKS, ws, pattern, { pattern: `${from}/(in)/sub/*` }, emptyRuleSet, opts);
      refused(NAMES, ws, pattern, { pattern: `${from}/(h)/*` }, emptyRuleSet, opts);
    }
  });

  test("a pattern is read on from an entry whose name it writes another way", () => {
    const { base, ws, roots } = layout();
    const opts = { protectedRoots: roots };
    mkdirSync(join(ws, "app"));
    // macOS counts a name in characters, and finds it whichever way its accents are written.
    for (const letters of process.platform === "darwin" ? [3, 200] : [3]) {
      const name = `(${"é".repeat(letters)})`;
      const apart = name.normalize("NFD");
      symlinkSync(base, join(ws, "app", name));
      refused(WALKS, ws, pattern, { pattern: `app/${name}/*/*` }, allow("*"), opts);
      if (!existsSync(join(ws, "app", apart))) continue;
      refused(WALKS, ws, pattern, { pattern: `app/${apart}/*/*` }, allow("*"), opts);
    }
  });

  // Slow by construction: it reads and decides a long list of patterns.
  test("a pattern is read on from each entry that a library may read one of its names as", () => {
    const { base, ws, hangar, roots } = layout();
    const opts = { protectedRoots: roots };
    const long = `{*,${"x".repeat(260)}}`;
    /** `written`, a name of the pattern, for an entry `name` in `app` that is a link out. */
    const leadsOut = (name: string, ...written: string[]) => {
      mkdirSync(join(ws, "app"));
      symlinkSync(base, join(ws, "app", name));
      symlinkSync(hangar, join(ws, "app", `h${name}`));
      for (const text of written) {
        for (const listed of [
          `app/${text}/*/*`,
          `app/${text}/${long}/*`,
          `"app"/${text}/{a,*}/*`,
        ]) {
          refused(WALKS, ws, pattern, { pattern: listed }, allow("*"), opts);
        }
        refused(NAMES, ws, pattern, { pattern: `app/h${text}/*` }, allow("*"), opts);
      }
      rmSync(join(ws, "app"), { recursive: true });
    };
    leadsOut("it's", '"it\'s"', "it\\'s", "`it's", "it's");
    leadsOut("[id]", "'[id]'", "\\[id\\]", '"[id"]', "'\\[id]'");
    leadsOut("a b", "'a b'", "a\\ b", '"a b"');
    leadsOut("a\u00a0b", "'ab'", "'a\u00a0b'", "a\\\u00a0b");
    leadsOut("\u200bab", "'\u200bab'", "\\\u200bab");
    leadsOut("{x,y}", "'{x,y}'", "\\{x,y\\}", '"{x,y"}');
    // A space at an end of the pattern is part of a name to one library, and none to another.
    symlinkSync(base, join(ws, "[d]"));
    symlinkSync(base, join(ws, " d"));
    for (const written of [" \\[d\\]/*/*", "./ [d]/*/*", "'[d]'/*/* ", " d/*/*", "' d'/*/*"]) {
      refused(WALKS, ws, pattern, { pattern: written }, allow("*"), opts);
    }
  }, 20_000);

  test("a `..` after a name that is not there leads out of the workspace, however that is written", () => {
    const { ws, roots } = layout();
    const opts = { protectedRoots: roots };
    mkdirSync(join(ws, "src"), { recursive: true });
    // Of the last ones no reading is free of what some library leaves out.
    const names = [
      "none",
      "'none'",
      '"no ne"',
      "no\\ne",
      " none",
      "`n`",
      "src/'n'/..",
      '" none"',
      "' n'",
    ];
    for (const name of names) {
      for (const rest of ["../../**", ".././../*/*", "../../{a,*}/*"]) {
        refused(WALKS, ws, pattern, { pattern: `${name}/${rest}` }, allow("*"), opts);
      }
      // Behind a `\\` that some library drops, a `..` may be anything.
      if (name.includes("\\")) continue;
      const inside = { pattern: `${name}/../src/*` };
      expect({ name, inside: decide(ws, pattern, inside, allow("*"), opts).decision }).toEqual({
        name,
        inside: "allow",
      });
    }
  });

  test("a pattern with a quoted or an escaped name is the rules' to decide where each entry stays inside", () => {
    const { ws, roots } = layout();
    const opts = { protectedRoots: roots };
    for (const name of ["it's", "[id]", "a b", "(shop)", "$x", "#y"]) {
      mkdirSync(join(ws, "app", name), { recursive: true });
    }
    symlinkSync("../src", join(ws, "app", "'in'"));
    const decided = (written: string, rule: string) =>
      decide(ws, pattern, { pattern: written }, allow(`TreeSeed(${rule})`), opts, false, "default")
        .decision;
    for (const [written, rule, decision] of [
      ["app/\\[id\\]/*", "app/**", "allow"],
      ["app/it's/*", "app/**", "allow"],
      ["app/'it\\'s'/*.ts", "app/**", "allow"],
      ["app/\\(shop\\)/\\[id\\]/*", "app/**", "allow"],
      ["app/a\\ b/*", "app/**", "allow"],
      ["app/\\$x/*", "app/**", "allow"],
      ["app/\\#y/*", "app/**", "allow"],
      ["app/'none'/*", "app/**", "allow"],
      ["app/\\[id\\]/*", "app/admin/**", "ask"],
      ['app/"it\'s"/*', 'app/"it\'s"/**', "allow"],
      // The entry `'in'` leads to `src`, by whichever name it is written.
      ["app/'in'/*", "app/**", "ask"],
      ["app/\\in/*", "app/**", "ask"],
      ['app/"in"/*', "app/**", "ask"],
      ['app/"in"/*', "**", "allow"],
      ["app/in/*", "app/**", "allow"],
    ] as const) {
      expect({ written, rule, decision: decided(written, rule) }).toEqual({
        written,
        rule,
        decision,
      });
    }
  });

  test("a pattern with a quoted name in a directory that cannot be listed may lie anywhere", () => {
    const { base, ws, roots } = layout();
    const opts = { protectedRoots: roots };
    mkdirSync(join(ws, "shut", "in"), { recursive: true });
    symlinkSync(base, join(ws, "shut", "'up'"));
    chmodSync(join(ws, "shut"), 0o300);
    try {
      for (const written of ['shut/"up"/*/*', "shut/\\up/*/*", "shut/'up'/*/*"]) {
        refused(["no rule can allow that"], ws, pattern, { pattern: written }, allow("*"), opts);
      }
      expect(decide(ws, pattern, { pattern: "shut/in/*" }, allow("*"), opts).decision).toBe(
        "allow",
      );
    } finally {
      chmodSync(join(ws, "shut"), 0o755);
    }
  });

  test("the floor holds for a path of many links", () => {
    const at = layout();
    const { base, ws, hangar, roots } = at;
    // A link to the directory it is in, written many times over.
    const name = "L".repeat(250);
    symlinkSync(".", join(ws, name));
    const front = `${name}/`.repeat(Math.ceil(PATH_MAX / name.length));
    symlinkSync(base, join(ws, "up"));
    symlinkSync(base, join(ws, "(up)"));
    symlinkSync(hangar, join(ws, "ho"));
    for (const [args, input, says] of [
      [[{ field: "file", kind: "path" }], { file: `${front}ho/new.json` }, NAMES],
      [walked, { dir: `${front}up` }, WALKS],
      [within, { base: `${front}lnk`, dir: ".." }, WALKS],
      [pattern, { pattern: `${front}ho/kept*` }, NAMES],
      [pattern, { pattern: `${front}up/*/*` }, WALKS],
      [pattern, { pattern: `${front}(up)/*/*` }, WALKS],
    ] as const) {
      refused(says, ws, [...args], input, emptyRuleSet, { protectedRoots: roots });
    }
  });

  test("a link as a pattern's last name is refused however many directories stand in front of it", () => {
    const { base, ws, roots } = layout();
    const opts = { protectedRoots: roots };
    let nest = "nest";
    // A pattern is read from at most sixteen directories: these come to fewer, as many and more.
    for (let depth = 1; depth <= 18; depth++) {
      nest += depth % 2 === 0 ? "/(a)" : "/{a}";
      mkdirSync(join(ws, nest), { recursive: true });
      symlinkSync(base, join(ws, nest, "(up)"));
      mkdirSync(join(ws, nest, "(in)"));
      refused(WALKS, ws, pattern, { pattern: `${nest}/(up)` }, allow("*"), opts);
      if (depth < 14) {
        const inside = { pattern: `${nest}/(in)` };
        expect(decide(ws, pattern, inside, allow("*"), opts).decision).toBe("allow");
      }
    }
  });

  // Slow by construction: each call reads a thousand patterns through a link.
  test("a link as a pattern's last name is refused however many patterns the call has", () => {
    const { base, ws, roots } = layout();
    const opts = { protectedRoots: roots };
    for (let i = 0; i < 40; i++) mkdirSync(join(ws, "many", `(d${i})`), { recursive: true });
    symlinkSync("many", join(ws, "to-many"));
    symlinkSync(base, join(ws, "many", "(up)"));
    // Each of these is read from one directory more, and together from as many as one call may be.
    const others = Array.from({ length: 1_024 }, (_, i) => `to-many/(d${i % 40})/x${i}*`);
    const up = { patterns: [...others, "many/(up)"] };
    refused(WALKS, ws, patterns, up, allow("*"), opts);
    const inside = { patterns: [...others, "many/(d1)"] };
    expect(decide(ws, patterns, inside, allow("*"), opts).decision).toBe("allow");
  }, 60_000);

  test.if(sep === "/")("a pattern is read on from an entry with a backslash in its name", () => {
    const { base, ws, hangar, roots } = layout();
    const opts = { protectedRoots: roots };
    mkdirSync(join(ws, "app"));
    for (const name of ["b\\q", "(b\\q)", "b\\\\q"]) {
      symlinkSync(base, join(ws, "app", name));
      symlinkSync(hangar, join(ws, "app", `h${name}`));
      // As it is, with each `\` escaped, and with every such character escaped.
      for (const written of [name, name.replace(/\\/g, "\\$&"), name.replace(/\W/g, "\\$&")]) {
        refused(WALKS, ws, pattern, { pattern: `app/${written}/*/*` }, emptyRuleSet, opts);
        refused(NAMES, ws, pattern, { pattern: `app/h${written}/*` }, emptyRuleSet, opts);
      }
    }
  });

  test("a pattern read on from an entry that leads to a directory too deep to name is refused", () => {
    const { ws, hangar, roots } = layout();
    const names = Array.from({ length: Math.floor(MAX_PATH_CHARS / 500) }, () => "d".repeat(99));
    let through = ws;
    for (const link of ["deep", "further", "furthest"]) {
      mkdirSync(join(through, ...names), { recursive: true });
      symlinkSync(join(...names), join(through, link));
      through = join(through, link);
    }
    symlinkSync(hangar, join(through, "h"));
    mkdirSync(join(ws, "app"));
    symlinkSync("../deep/further/furthest", join(ws, "app", "(deep)"));
    for (const written of ["app/(deep)/h/*", "app/(deep)/*", "app/(deep)/(x)/*", "app/(deep)"]) {
      refused(["no rule can allow that"], ws, pattern, { pattern: written }, emptyRuleSet, {
        protectedRoots: roots,
      });
    }
  });

  test("an allow covers a pattern read on from an entry where both places lie under it", () => {
    const { base, ws, roots } = layout();
    const long = `{*,${"x".repeat(260)}}`;
    mkdirSync(join(ws, "app", "(shop)", "[id]"), { recursive: true });
    mkdirSync(join(base, "out"));
    symlinkSync(join(base, "out"), join(ws, "app", "(out)"));
    symlinkSync("../src", join(ws, "app", "(in)"));
    symlinkSync("(shop)", join(ws, "app", "(same)"));
    // What an entry named `*` leads to is no place of a pattern that lists beside it.
    symlinkSync("../src", join(ws, "app", "*"));
    mkdirSync(join(ws, "src", "app", "(shop)"), { recursive: true });
    symlinkSync("src/app", join(ws, "linked"));
    mkdirSync(join(ws, ".github", "k"), { recursive: true });
    const decided = (written: string, rule: string) =>
      decide(
        ws,
        pattern,
        { pattern: written },
        allow(`TreeSeed(${rule})`),
        { protectedRoots: roots },
        false,
        "default",
      ).decision;
    for (const [written, rule, decision] of [
      ["app/(shop)/[id]/*", "app/**", "allow"],
      [`app/(shop)/[id]/${long}`, "app/**", "allow"],
      ["app/(shop)/[id]/page.tsx", "app/**", "allow"],
      ["app/(none)/[id]/*", "app/**", "allow"],
      ["app/(same)/[id]/*", "app/**", "allow"],
      ["app/(out)/*", "app/**", "ask"],
      [`app/(out)/${long}`, "app/**", "ask"],
      ["app/(in)/*", "app/**", "ask"],
      [`app/(in)/${long}`, "app/**", "ask"],
      ["app/(in)/*", "src/**", "ask"],
      [`${"./".repeat(MAX_PATH_CHARS)}app/(in)/*`, "src/**", "ask"],
      ["app/(in)/*", "**", "allow"],
      // Through a link to a directory, a pattern is read where a plain one is.
      ["linked/*", "src/**", "allow"],
      ["linked/(shop)/*", "src/**", "allow"],
      ["linked/(shop)/page.tsx", "src/**", "allow"],
      [`linked/(shop)/${long}`, "src/**", "allow"],
      ["linked/*", "linked/**", "ask"],
      ["linked/(shop)/*", "linked/**", "ask"],
      // The rest of a pattern keeps the first character of its first name.
      [`.git${"*".repeat(260)}/*`, "git*/**", "ask"],
      [`.git${"*".repeat(260)}/*`, ".git*/**", "allow"],
    ] as const) {
      expect({ written, rule, decision: decided(written, rule) }).toEqual({
        written,
        rule,
        decision,
      });
    }
  });

  test("in a workspace whose own path holds such names, a pattern below it is read from there", () => {
    const base = tempDir("floor-own-names-");
    const ws = join(base, "(work)", "[ws]");
    const hangar = join(base, "hangar");
    for (const dir of [hangar, join(ws, "src", "(a)"), join(base, "(work)", "inner")]) {
      mkdirSync(dir, { recursive: true });
    }
    symlinkSync(join(base, "(work)", "inner"), join(ws, "lnk"));
    symlinkSync(hangar, join(ws, "(h)"));
    const opts = {
      protectedRoots: runtimeStateRoots(undefined, undefined, ws, { CREWHAUS_HANGAR_ROOT: hangar }),
    };
    const decided = (written: string) =>
      decide(ws, pattern, { pattern: written }, allow("TreeSeed(**)"), opts, false, "default")
        .decision;
    for (const from of ["", `${ws}/`]) {
      for (const [written, decision] of [
        ["src/*", "allow"],
        ["src/(a)/*", "allow"],
        [`src/{a,${"x".repeat(260)}}/*`, "allow"],
        ["lnk/*", "ask"],
        ["(h)/*", "deny"],
      ] as const) {
        expect({ written: from + written, decision: decided(from + written) }).toEqual({
          written: from + written,
          decision,
        });
      }
    }
    // One beside it is read from each of those names.
    for (const written of [`${base}/(work)/inner/*`, `${ws}2/*`]) {
      expect(decided(written)).toBe("deny");
    }
  });

  test("a store below a name with a bracket in it is met by a pattern that writes that name", () => {
    const { ws } = layout();
    const opts = {
      protectedFiles: storeFileRoots([join(ws, "(state)", "store", "focus.md")], ws),
    };
    for (const written of [
      "(state)/store/*",
      "(state)/*",
      "\\(state\\)/**",
      `${ws}/(state)/store/*`,
    ]) {
      refused(WALKS, ws, pattern, { pattern: written }, emptyRuleSet, opts);
    }
    for (const written of ["(state)/other/*", "(states)/store/*"]) {
      expect(decide(ws, pattern, { pattern: written }, allow("*"), opts).decision).toBe("allow");
    }
  });

  test("a pattern in a directory that can be searched and not listed walks what the directory holds", () => {
    const { ws } = layout();
    mkdirSync(join(ws, "shut", "store"), { recursive: true });
    const opts = { protectedFiles: storeFileRoots([join(ws, "shut", "store", "focus.md")], ws) };
    chmodSync(join(ws, "shut"), 0o300);
    try {
      refused(WALKS, ws, pattern, { pattern: "shut/*" }, emptyRuleSet, opts);
      refused(WALKS, ws, pattern, { pattern: `shut/{a,${"x".repeat(260)}}` }, emptyRuleSet, opts);
    } finally {
      chmodSync(join(ws, "shut"), 0o755);
    }
    expect(decide(ws, pattern, { pattern: "src/*" }, allow("*"), opts).decision).toBe("allow");
  });

  test("a link that leads to nothing yet is read where the OS opens it, and where its text reads", () => {
    const { base, ws, roots } = layout();
    const file: OperativeArg[] = [{ field: "file", kind: "path" }];
    const store = join(base, "store", "focus.md");
    const secret = join(base, "harness.env");
    for (const [name, text] of [
      ["to-hangar", "lnk/../hangar/new.json"],
      ["to-dir", "lnk/../hangar/new"],
      ["to-run", "lnk/../.crewhaus/run/new.json"],
      ["to-store", "lnk/../store/focus.md"],
      ["to-secret", "lnk/../harness.env"],
    ] as const) {
      symlinkSync(text, join(ws, name));
    }
    for (const input of [
      { file: "to-hangar" },
      { file: "to-dir/x.json" },
      // The tools that resolve a path themselves open the link's text with its `..` collapsed.
      { file: "to-run" },
    ]) {
      refused(NAMES, ws, file, input, emptyRuleSet, { protectedRoots: roots });
    }
    refused(
      ["names a file a store keeps", "no rule can allow that"],
      ws,
      file,
      { file: "to-store" },
      emptyRuleSet,
      { protectedFiles: storeFileRoots([store], ws) },
    );
    refused(
      CREDENTIAL,
      ws,
      file,
      { file: "to-secret" },
      emptyRuleSet,
      { credentialRoots: storeFileRoots([secret], ws) },
      true,
    );
  });

  test("where a `..` after a link lands is read by all three checks", () => {
    const { base, ws, roots } = layout();
    for (const [args, input] of [
      [walked, { dir: "lnk/.." }],
      [within, { base: ".", dir: "lnk/.." }],
      [pattern, { pattern: "lnk/../**" }],
    ] as const) {
      refused(WALKS, ws, args, input, emptyRuleSet, { protectedRoots: roots });
      refused(WALKS, ws, args, input, emptyRuleSet, {
        protectedFiles: storeFileRoots([join(base, "store", "focus.md")], ws),
      });
      refused(
        CREDENTIAL,
        ws,
        args,
        input,
        emptyRuleSet,
        { credentialRoots: storeFileRoots([join(base, "harness.env")], ws) },
        true,
      );
    }
  });

  test("where every root lies in the workspace, a pattern that may lead anywhere is a walk of each", () => {
    const { ws, roots } = layout();
    const inside = roots.filter((root) => !root.startsWith("/") || root.startsWith(`${ws}/`));
    expect(inside.length).toBeGreaterThan(0);
    for (const written of [
      "src/**/../.crewhaus/**",
      "src/{../,}.crewhaus/run/**",
      "src/[.][.]/.crewhaus/**",
      "src/{../.crewhaus,x}/*",
      "src/{a},..}/.crewhaus/**",
      `{${ws}/.crewhaus,src}/**`,
    ]) {
      refused(WALKS, ws, pattern, { pattern: written }, emptyRuleSet, { protectedRoots: inside });
    }
  });

  test("the credential check reads a walk where it lands", () => {
    const { ws } = layout();
    const opts = { credentialRoots: credentialFileRoots(ws) };
    for (const [args, input] of [
      [within, { base: "src", dir: "../.crewhaus" }],
      [within, { base: ".", dir: `${ws}/.crewhaus` }],
      [everyPath, { base: ".crewhaus" }],
      [within, { base: ".", dir: "/.crewhaus" }],
      [unwalked, { base: ".", dir: "/.crewhaus/run/control-token" }],
      [within, { base: "", dir: ".crewhaus" }],
      [unwalked, { base: "", dir: ".crewhaus/run/control-token" }],
    ] as const) {
      refused(CREDENTIAL, ws, args, input, emptyRuleSet, opts, true);
    }
    refused(CREDENTIAL, ws, pattern, { pattern: ".crewhaus/**" }, emptyRuleSet, opts);
  });

  test("the workspace root, and a place that holds no root, are the rules' to decide", () => {
    const { base, ws, roots } = layout();
    const opts = { protectedRoots: roots };
    const decided = (args: OperativeArg[], input: Record<string, unknown>, at = ws, on = opts) =>
      RULES.map(([, rules]) => decide(at, args, input, rules, on).decision);
    const ordinary = RULES.map(
      ([, rules]) => decide(ws, walked, { dir: "src" }, rules, opts).decision,
    );
    expect(ordinary[1]).toBe("allow");
    for (const [args, input] of [
      [within, { base: "src", dir: ".." }],
      [within, { base: "src", dir: "../src" }],
      [within, { base: ".", dir: "/src" }],
      [within, { base: "", dir: "src" }],
      [within, { base: "", dir: "." }],
      [everyPath, { base: "src" }],
      [everyPath, {}],
      [walked, { dir: "src/.." }],
      [walked, { dir: "../ws" }],
      [pattern, { pattern: "src/**" }],
      [pattern, { pattern: "**/*.ts" }],
      [pattern, { pattern: "src/../src/*.{ts,tsx}" }],
      [pattern, { pattern: "{src,lib}{,/**}" }],
      [pattern, { pattern: "src/\\[id\\]/**" }],
      [pattern, { pattern: "src/a\\ b/*.ts" }],
      [pattern, { pattern: "src/\\d\\d/*.ts" }],
      [pattern, { pattern: "./\\[id\\]/page.tsx" }],
      [pattern, { pattern: "app/(shop)/[id]/page.tsx" }],
      [patterns, { patterns: ["src/**", "??/*.ts", "!dist/**"] }],
      [patterns, { patterns: ["src/**", `${ws}/src/*.ts`] }],
    ] as const) {
      expect({ input, decided: decided([...args], input) }).toEqual({ input, decided: ordinary });
    }
    // Where the link leads out to a directory that holds the workspace alone.
    const alone = join(base, "projects");
    const at = join(alone, "ws");
    mkdirSync(at, { recursive: true });
    mkdirSync(join(alone, "inner"));
    symlinkSync(join(alone, "inner"), join(at, "lnk"));
    const elsewhere = runtimeStateRoots(undefined, undefined, at, {
      CREWHAUS_HANGAR_ROOT: join(base, "hangar"),
    });
    expect(decided(walked, { dir: "lnk/.." }, at, { protectedRoots: elsewhere })).toEqual(ordinary);
  });

  /** A builtin's call under one allow, read as the runtime reads it. */
  const builtin = (
    ws: string,
    key: string,
    input: Record<string, unknown>,
    rule: string,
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
      allow(rule),
      { ...opts, workspaceRoots: workspaceRootSpellings(ws) },
    ).decision;
  };

  test("a file named within an empty directory is read from the workspace root", () => {
    const { ws, roots } = layout();
    const opts = { protectedRoots: roots };
    for (const [paths, decision] of [
      [[".crewhaus"], "deny"],
      [["/.crewhaus"], "deny"],
      [["src"], "allow"],
    ] as const) {
      expect({
        paths,
        decision: builtin(ws, "format", { cwd: "", paths: [...paths] }, "Format", opts),
      }).toEqual({ paths, decision });
    }
  });

  test("Glob's rules decide its patterns", () => {
    const { ws, roots } = layout();
    const opts = { protectedRoots: roots };
    for (const written of [
      "**/*.ts",
      "src/**",
      "src/*.{ts,tsx}",
      "{src,lib}{,/**}",
      "src/\\[id\\]/*",
      `src/{a,${"x".repeat(260)}}/*.ts`,
      `{src,${"x".repeat(MAX_PATH_CHARS)}}/*`,
    ]) {
      expect({
        written,
        decision: builtin(ws, "glob", { pattern: written }, "Glob(**)", opts),
      }).toEqual({ written, decision: "allow" });
    }
  });

  test("a scoped allow grants no pattern that climbs at or after its first wildcard", () => {
    const { ws } = layout();
    for (const written of [
      "src/{../../,}hangar/**",
      "src/**/../.crewhaus/**",
      "src/[.][.]/.crewhaus/**",
      "src/{a},../..}/hangar/**",
      "src/{[,../..}/hangar/**",
      "src/{@(a,../..}/hangar/**",
      "{/srv,src}/**",
      "src/.{A..z..27}./.{A..z..27}./hangar/*",
      "src/{.,b}\\\\./{.,b}\\\\./hangar/*",
      "src/..\\..\\*/x",
      "src/\\\\../\\\\../*/{x,y}",
    ]) {
      const at = (rule: string, given: string) =>
        decide(ws, pattern, { pattern: given }, allow(rule), {}, false, "default").decision;
      expect({
        written,
        climbs: at("TreeSeed(src/**)", written),
        everywhere: at("TreeSeed(**)", written),
        stays: at("TreeSeed(src/**)", "src/**/*.ts"),
      }).toEqual({ written, climbs: "ask", everywhere: "ask", stays: "allow" });
    }
  });

  test("a command's directory is read where the OS lands it: a scoped allow covers the workspace root alone", () => {
    const { ws, roots } = layout();
    const at = (cwd: string) =>
      builtin(ws, "runCommand", { argv: ["git", "status"], cwd }, "RunCommand(git *)", {
        protectedRoots: roots,
      });
    expect({ ".": at("."), "src/..": at("src/.."), "lnk/..": at("lnk/..") }).toEqual({
      ".": "allow",
      "src/..": "allow",
      "lnk/..": "ask",
    });
    // One whose place cannot be told may be any: no scoped allow covers it.
    symlinkSync("loop", join(ws, "loop"));
    expect(at("loop")).toBe("ask");
  });

  test("a command run through a name nobody can place is granted by no scoped allow, and every deny on a path fires", () => {
    const { ws } = layout();
    writeFileSync(join(ws, "src", "run.sh"), "#!/bin/sh\n");
    symlinkSync(`/.nofollow${ws}/src`, join(ws, "named"));
    const run: OperativeArg[] = [{ field: "argv", kind: "command", within: "cwd", env: "envSet" }];
    const rule = (type: "alwaysAllow" | "alwaysDeny", pattern: string) => ({
      type,
      pattern,
      source: "flag" as const,
    });
    const own = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
    Object.defineProperty(process, "platform", { ...own, value: "darwin" });
    try {
      const at = (input: Record<string, unknown>, ...flag: Array<ReturnType<typeof rule>>) => {
        const rec = placeRecordingCanonicalizer(ws);
        const operativeValues = operativeValuesOf(run, input, {
          canonicalizePath: rec.canonicalizePath,
          readProgramPath: rec.readProgramPath,
        });
        return evaluateWithReason(
          {
            toolName: "TreeSeed",
            input,
            ...(operativeValues !== undefined ? { operativeValues } : {}),
            readOnly: false,
            destructive: false,
          },
          "default",
          { ...emptyRuleSet, flag },
          { workspaceRoots: workspaceRootSpellings(ws) },
        ).decision;
      };
      for (const [input, placed] of [
        [
          { argv: ["./run.sh"], cwd: "named" },
          { argv: ["./run.sh"], cwd: "src" },
        ],
        [{ argv: ["./named/run.sh"] }, { argv: ["./src/run.sh"] }],
        [{ argv: ["sh", "named/run.sh"] }, { argv: ["sh", "src/run.sh"] }],
        [
          { argv: ["run.sh"], envSet: { PATH: "named" } },
          { argv: ["run.sh"], envSet: { PATH: "src" } },
        ],
        [{ argv: ["env", "-C", "named", "./run.sh"] }, { argv: ["env", "-C", "src", "./run.sh"] }],
      ]) {
        const allowed = [
          rule("alwaysAllow", "TreeSeed(**)"),
          rule("alwaysAllow", "TreeSeed(sh *)"),
          rule("alwaysAllow", "TreeSeed(./**)"),
        ];
        expect({
          input,
          scoped: at(input, ...allowed.slice(1)),
          deny: at(input, rule("alwaysDeny", "TreeSeed(src/**)"), rule("alwaysAllow", "TreeSeed")),
          bare: at(input, rule("alwaysAllow", "TreeSeed")),
          placed: at(
            placed,
            rule("alwaysDeny", "TreeSeed(lib/**)"),
            rule("alwaysAllow", "TreeSeed"),
          ),
        }).toEqual({ input, scoped: "ask", deny: "deny", bare: "allow", placed: "allow" });
      }
    } finally {
      Object.defineProperty(process, "platform", own);
    }
  });

  test("a path that leaves its directory is recorded where it lands, for an approval to bind", () => {
    const { ws } = layout();
    const rec = placeRecordingCanonicalizer(ws);
    operativeValuesOf(
      unwalked,
      { base: "src", dir: "../x" },
      { canonicalizePath: rec.canonicalizePath },
    );
    expect(rec.places().flatMap((place) => place.at)).toContain(`${ws}/x`);
  });
});
