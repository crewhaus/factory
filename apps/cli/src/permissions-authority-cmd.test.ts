/**
 * `crewhaus permissions classes` and `crewhaus permissions preview` (#517): the CLI twins of
 * Setup › Authority. A temp Home and a temp harness only; both verbs write nothing.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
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
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { casAppend, deploymentsLedger } from "@crewhaus/control-records";
import { SHIP_ROW } from "@crewhaus/permission-engine/authority";
import { permissionsClasses, permissionsPreview } from "./permissions-authority-cmd";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
};

function tree(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (at: string) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else out.set(path, readFileSync(path, "latin1"));
    }
  };
  walk(dir);
  return out;
}

const SPEC = `name: steward
target: cli
agent:
  model: claude-opus-4-7
  instructions: Help.
tools: [read, bash, deployRollback]
permissions:
  authority:
    preset: prepare
    classes:
      draft: {commands: [bun test], checks_on: this-computer}
  decisions:
    deadline: 1d
    if_unanswered: continue-independent
`;

async function harness(
  active: boolean,
  ask: readonly string[] = ["Bash"],
): Promise<{ dir: string; env: Record<string, string> }> {
  const dir = temp("permissions-authority-");
  writeFileSync(join(dir, "crewhaus.yaml"), SPEC);
  if (active) {
    const id = mintId("dep");
    const row = {
      id,
      harness: "hrn_0123456789abcdef",
      artifact: { digest: "d".repeat(64), shape: "cli", entry: "dist/agent.ts", bootInputs: [] },
      policyRevision: `sha256:${"3".repeat(64)}`,
      decisionPolicy: {
        preset: "prepare",
        classOf: {},
        raises: { ship: "maintainer", govern: "owner" },
        classPolicy: {
          research: "auto",
          draft: "auto",
          publish: "ask",
          ship: "ask",
          govern: "owner",
        },
        allow: ["Bash(bun test)", "Bash(bun test *)"],
        ask,
        limits: { commands: ["bun test"] },
        deadlineMs: 86_400_000,
        ifUnanswered: "continue-independent",
        localChecks: true,
      },
    };
    await casAppend(deploymentsLedger(dir), id, null, { ...row, state: "prepared" });
    await casAppend(deploymentsLedger(dir), id, "prepared", {
      ...row,
      state: "active",
      activatedAt: new Date().toISOString(),
    });
  }
  return { dir, env: { CREWHAUS_HANGAR_ROOT: temp("permissions-authority-home-") } };
}

describe("crewhaus permissions classes", () => {
  test("reads the active agreement: each class, the ship row, deadlines and the checks line", async () => {
    const { dir, env } = await harness(true);
    const before = tree(dir);
    const out = permissionsClasses(["--harness", dir], { env });
    expect(out.exitCode).toBe(0);
    const text = out.lines.join("\n");
    expect(text).toContain("Preset: Prepare");
    expect(text).toContain(SHIP_ROW.merge);
    expect(text).toContain(SHIP_ROW.spend);
    expect(text).toContain("Decide within 1 day. If no one does: skip it and keep working.");
    expect(text).toContain("Runs your project's checks on this computer: yes");
    expect(text).toContain("Fallbacks apply while Home is running");
    const json = JSON.parse(
      permissionsClasses(["--harness", dir, "--json"], { env }).lines[0] ?? "",
    );
    expect(json).toMatchObject({ present: true, checksOnThisComputer: true });
    expect(json.rows.map((r: { class: string }) => r.class)).toEqual([
      "research",
      "draft",
      "publish",
      "ship",
      "govern",
    ]);
    expect(tree(dir)).toEqual(before);
  });

  test("with no active agreement it says so and what fills it", async () => {
    const { dir, env } = await harness(false);
    const out = permissionsClasses(["--harness", dir], { env });
    expect(out.exitCode).toBe(0);
    expect(out.lines.join("\n")).toContain("No agreement is active");
  });

  test("an unknown flag is refused", async () => {
    const { dir, env } = await harness(false);
    expect(() => permissionsClasses(["--harness", dir, "--write"], { env })).toThrow(
      "unknown flag --write",
    );
  });
});

describe("crewhaus permissions classes: conflicts by path", () => {
  test("a settings allow that covers a file the active agreement asks about is one", async () => {
    const { dir, env } = await harness(true, ["Write(exam/graders.yaml)", "Write(exam/**)"]);
    mkdirSync(join(dir, ".crewhaus"), { recursive: true });
    writeFileSync(
      join(dir, ".crewhaus", "settings.json"),
      JSON.stringify({
        permissions: {
          rules: ["Write(exam/*.yaml)", "Write(src/**)"].map((pattern) => ({
            type: "alwaysAllow",
            pattern,
          })),
        },
      }),
    );
    const json = JSON.parse(
      permissionsClasses(["--harness", dir, "--json"], { env }).lines[0] ?? "",
    );
    expect(
      json.conflicts.map((c: { setting: string; agreement: string }) => [c.setting, c.agreement]),
    ).toEqual([["alwaysAllow Write(exam/*.yaml)", "alwaysAsk Write(exam/graders.yaml)"]]);
  });

  test("an absolute settings allow is a conflict where the harness is, by whatever path it is opened", async () => {
    const { dir, env } = await harness(true, ["Write(exam/graders.yaml)"]);
    const real = realpathSync(dir);
    const alias = join(temp("permissions-authority-alias-"), "steward");
    symlinkSync(real, alias);
    writeFileSync(
      join(dir, "crewhaus.yaml"),
      SPEC.replace("tools: [read,", "tools: [write, read,"),
    );
    mkdirSync(join(dir, ".crewhaus"), { recursive: true });
    const settings = (pattern: string) =>
      writeFileSync(
        join(dir, ".crewhaus", "settings.json"),
        JSON.stringify({ permissions: { rules: [{ type: "alwaysAllow", pattern }] } }),
      );
    for (const at of [real, alias]) {
      for (const [pattern, count] of [
        [`Write(${real}/exam/**)`, 1],
        [`Write(${real}-other/**)`, 0],
      ] as const) {
        settings(pattern);
        const classes = permissionsClasses(["--harness", at, "--json"], { env });
        expect(JSON.parse(classes.lines[0] ?? "").conflicts).toHaveLength(count);
      }
      for (const [pattern, count] of [
        [`Write(${real}/eval/**)`, 1],
        [`Write(${real}-other/**)`, 0],
      ] as const) {
        settings(pattern);
        const preview = permissionsPreview(["--harness", at], { env });
        const said = preview.lines.filter((l) => l.startsWith("Conflict: the setting "));
        expect([at, pattern, said.length]).toEqual([at, pattern, count]);
      }
    }
  });
});

describe("crewhaus permissions preview", () => {
  test("lists every rule the saved agreement creates, and writes nothing", async () => {
    const { dir, env } = await harness(false);
    const before = tree(dir);
    const out = permissionsPreview(["--harness", dir], { env });
    expect(out.exitCode).toBe(0);
    const text = out.lines.join("\n");
    expect(text).toContain("alwaysAllow Bash(bun test *)");
    expect(text).toContain("alwaysAsk DeployRollback");
    expect(text).toContain("alwaysAsk Bash(**gh** merge**)");
    const observe = permissionsPreview(["--harness", dir, "--preset", "observe", "--json"], {
      env,
    });
    const body = JSON.parse(observe.lines[0] ?? "");
    expect(body.preset).toBe("observe");
    expect(
      body.rows.some((r: { rule: { pattern: string } }) => r.rule.pattern === "Read(**)"),
    ).toBe(true);
    expect(tree(dir)).toEqual(before);
  });

  test("a rule pattern holding an invisible character prints escaped", async () => {
    const { dir, env } = await harness(false);
    mkdirSync(join(dir, ".crewhaus"), { recursive: true });
    const pattern = "Bash(bun test \u3164\u{E0100}*)";
    writeFileSync(
      join(dir, ".crewhaus", "settings.json"),
      JSON.stringify({ permissions: { rules: [{ type: "alwaysDeny", pattern }] } }),
    );
    const out = permissionsPreview(["--harness", dir], { env });
    expect(out.exitCode).toBe(0);
    const text = out.lines.join("\n");
    const line = out.lines.find((l) => l.startsWith("  overridden by "));
    expect(line).toBeDefined();
    expect(line).toContain("\\u3164");
    expect(line).toContain("\\u{e0100}");
    expect(text).not.toContain("\u3164");
    expect(text).not.toContain("\u{E0100}");
  });

  test("a linked setup file is listed where it lands, and a setting that covers it is a conflict", async () => {
    const { dir, env } = await harness(false);
    writeFileSync(
      join(dir, "crewhaus.yaml"),
      SPEC.replace("tools: [read,", "tools: [write, read,"),
    );
    mkdirSync(join(dir, "data", "eval"), { recursive: true });
    symlinkSync(join("data", "eval"), join(dir, "eval"));
    mkdirSync(join(dir, ".crewhaus"), { recursive: true });
    writeFileSync(
      join(dir, ".crewhaus", "settings.json"),
      JSON.stringify({
        permissions: { rules: [{ type: "alwaysAllow", pattern: "Write(data/**)" }] },
      }),
    );
    const out = permissionsPreview(["--harness", dir], { env });
    expect(out.exitCode).toBe(0);
    const text = out.lines.join("\n");
    expect(text).toContain("alwaysAsk Write(eval/graders.yaml)");
    expect(text).toContain("alwaysAsk Write(data/eval/graders.yaml)");
    expect(out.lines.filter((l) => l.startsWith("Conflict: the setting "))).toEqual([
      expect.stringContaining("Write(data/**)"),
    ]);
  });

  test("a preset outside the three is refused with exit 2", async () => {
    const { dir, env } = await harness(false);
    const out = permissionsPreview(["--harness", dir, "--preset", "everything"], { env });
    expect(out.exitCode).toBe(2);
    expect(out.lines.join("\n")).toContain('"observe", "prepare" or "operate"');
  });
});

describe("a settings rule's pattern prints as it is held", () => {
  const PATTERN = "Bash(gh pr merge \u202e\u200b*)";
  const ESCAPED = '"alwaysAllow Bash(gh pr merge \\u202e\\u200b*)';
  const settle = (dir: string) => {
    mkdirSync(join(dir, ".crewhaus"), { recursive: true });
    writeFileSync(
      join(dir, ".crewhaus", "settings.json"),
      JSON.stringify({ permissions: { rules: [{ type: "alwaysAllow", pattern: PATTERN }] } }),
    );
  };
  const raw = (text: string) =>
    ["\u202e", "\u200b"].map((c) => `${c.codePointAt(0)?.toString(16)}:${text.includes(c)}`);

  test("classes: the conflict line shows the pattern escaped, and so does --json", async () => {
    const { dir, env } = await harness(true);
    settle(dir);
    const text = permissionsClasses(["--harness", dir], { env }).lines.join("\n");
    expect(raw(text)).toEqual(["202e:false", "200b:false"]);
    expect(text).toContain(`Conflict: the setting ${ESCAPED}`);
    const json = permissionsClasses(["--harness", dir, "--json"], { env }).lines.join("\n");
    expect(raw(json)).toEqual(["202e:false", "200b:false"]);
    expect(JSON.parse(json).conflicts[0].setting).toBe(`alwaysAllow ${PATTERN}`);
  });

  test("preview: the conflict and overridden-by lines show the pattern escaped, and so does --json", async () => {
    const { dir, env } = await harness(false);
    settle(dir);
    const text = permissionsPreview(["--harness", dir], { env }).lines.join("\n");
    expect(raw(text)).toEqual(["202e:false", "200b:false"]);
    expect(text).toContain(`Conflict: the setting ${ESCAPED}`);
    expect(text).toContain(`  overridden by ${ESCAPED} (settings)"`);
    const json = permissionsPreview(["--harness", dir, "--json"], { env }).lines.join("\n");
    expect(raw(json)).toEqual(["202e:false", "200b:false"]);
    expect(JSON.parse(json).conflicts[0].setting).toBe(`alwaysAllow ${PATTERN}`);
  });
});
