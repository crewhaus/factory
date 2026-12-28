/**
 * `previewAgreement` shows the rules a compile of the same spec writes, in the same order,
 * and names each settings allow that decides a call before one of them.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lower } from "@crewhaus/compiler";
import { type PermissionRule, emptyRuleSet, evaluate } from "@crewhaus/permission-engine";
import { parseSpec } from "@crewhaus/spec";
import { landingFs } from "../../compiler/src/lower/landing";
import { previewAgreement } from "./authority-preview";

const TMP: string[] = [];
afterAll(() => {
  for (const dir of TMP) rmSync(dir, { recursive: true, force: true });
});
function harness(links: Readonly<Record<string, string>>): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "authority-preview-")));
  TMP.push(dir);
  for (const [name, text] of Object.entries(links)) {
    mkdirSync(join(dir, text), { recursive: true });
    symlinkSync(text, join(dir, name));
  }
  return dir;
}

const SPEC = `name: steward
target: cli
agent:
  model: claude-opus-4-7
  instructions: Help.
tools: [read, write, workspacePublish]
memory:
  wiki:
    enabled: true
learning:
  domain: coffee
  exam: {dataset: exam/x.jsonl, graders: exam/graders.yaml}
mcp_servers:
  notes:
    transport: stdio
    command: node
    args: [mcp/server.js]
repositories:
  app:
    host: github
    repo: acme/app
permissions:
  rules:
    - {type: alwaysDeny, pattern: "Write(.env)"}
  authority:
    preset: prepare
    classes:
      publish: {policy: auto, destinations: ["github:acme/app"]}
`;

type Rules = ReadonlyArray<{ readonly type: string; readonly pattern: string }>;
/** The rules a compile adds after the spec's own. */
function compiledRules(specFile?: string): Rules {
  const spec = parseSpec(SPEC);
  const ir = lower(spec, specFile !== undefined ? { specFile } : {});
  return (ir as unknown as { permissions: { rules: Rules } }).permissions.rules.slice(1);
}
const previewed = (specFile?: string): Rules =>
  previewAgreement(SPEC, specFile !== undefined ? { specFile } : {}).rows.map((r) => r.rule);
const setting = (pattern: string): PermissionRule => ({
  type: "alwaysAllow",
  pattern,
  source: "settings",
});

describe("previewAgreement", () => {
  test("the rows are the rules a compile writes, in order: exam files, MCP files, repositories", () => {
    const rows = previewed();
    expect(rows).toEqual(compiledRules());
    const patterns = rows.map((r) => r.pattern);
    for (const pattern of [
      "Write(exam/graders.yaml)",
      "Write(exam/x.jsonl)",
      "Write(mcp/**)",
      "Write(mcp/server.js)",
      "mcp__notes__*",
      "WorkspacePublish",
    ]) {
      expect(patterns).toContain(pattern);
    }
    const named = previewed("agent.yaml");
    expect(named).toEqual(compiledRules("agent.yaml"));
    expect(named.map((r) => r.pattern)).toContain("Write(agent.yaml)");
  });

  test("with linked files, the rows name where they land, as the compile does", () => {
    const dir = harness({
      eval: "data/eval",
      exam: "tests/exam",
      mcp: "srv",
      skills: "kit/skills",
    });
    const specFile = join(dir, "crewhaus.yaml");
    const rows = previewed(specFile);
    expect(rows).toEqual(compiledRules(specFile));
    const patterns = rows.map((r) => r.pattern);
    for (const pattern of [
      "Write(data/eval/graders.yaml)",
      "Write(tests/exam/graders.yaml)",
      "Write(srv/server.js)",
      "Write(kit/skills/**)",
    ]) {
      expect(patterns).toContain(pattern);
    }
  });

  test("an absolute settings allow is read where the harness is, as the gate reads it", () => {
    const dir = harness({ skills: "kit/skills" });
    const specFile = join(dir, "crewhaus.yaml");
    const alias = join(harness({}), "alias");
    symlinkSync(dir, alias);
    const ask = "Write(exam/graders.yaml)";
    for (const [pattern, covers] of [
      [`Write(${dir}/exam/**)`, true],
      [`Write(${dir}/**)`, true],
      [`Write(${dir}/exam/graders.yaml)`, true],
      ["Write(exam/**)", true],
      [`Write(${dir}-other/exam/**)`, false],
      [`Write(${dir}/src/**)`, false],
    ] as const) {
      const rule = setting(pattern);
      for (const at of [specFile, join(alias, "crewhaus.yaml")]) {
        const answer = previewAgreement(SPEC, { existing: [rule], specFile: at });
        expect([pattern, answer.conflicts.length > 0]).toEqual([pattern, covers]);
        const row = answer.rows.find((r) => r.rule.pattern === ask);
        expect([pattern, row?.overriddenBy ?? []]).toEqual([
          pattern,
          covers ? [`alwaysAllow ${pattern} (settings)`] : [],
        ]);
      }
      // What a run decides, with the settings read before the rules the compile writes.
      const file = "exam/graders.yaml";
      const decided = evaluate(
        {
          toolName: "Write",
          input: { path: file, content: "x" },
          operativeValues: [{ kind: "path", canonical: [file, join(dir, file)] }],
          readOnly: false,
          destructive: true,
        },
        "default",
        {
          ...emptyRuleSet,
          settings: [rule],
          yaml: compiledRules(specFile).map((r) => ({ ...r, source: "yaml" }) as PermissionRule),
        },
      );
      expect([pattern, decided]).toEqual([pattern, covers ? "allow" : "ask"]);
    }
  });

  test("the links are read once for the rules and the rows", () => {
    const specFile = join(harness({ eval: "data/eval", skills: "kit/skills" }), "crewhaus.yaml");
    const readdir = spyOn(landingFs, "readdir");
    try {
      compiledRules(specFile);
      const once = readdir.mock.calls.length;
      expect(once).toBeGreaterThan(0);
      previewed(specFile);
      expect(readdir.mock.calls.length).toBe(2 * once);
    } finally {
      readdir.mockRestore();
    }
  });

  test("a settings allow that covers a protected file is a conflict, and its row says so", () => {
    const answer = previewAgreement(SPEC, {
      existing: [setting("Write(exam/**)"), setting("Write(src/**)")],
    });
    expect(answer.conflicts).toEqual([
      { setting: "alwaysAllow Write(exam/**)", agreement: "alwaysAsk Write(exam/graders.yaml)" },
    ]);
    const row = answer.rows.find((r) => r.rule.pattern === "Write(exam/graders.yaml)");
    expect(row?.overriddenBy).toEqual(["alwaysAllow Write(exam/**) (settings)"]);
  });
});
