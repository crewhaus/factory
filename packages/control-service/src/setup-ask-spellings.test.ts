/**
 * An agreement's setup asks hold for a setup file's name with a stream after it, and for one
 * that ends in a dot. Read through the canonicaliser a run uses, for a file that does not exist
 * yet.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_DEFAULT_RULES,
  type RuleSet,
  type ToolCallContext,
  emptyRuleSet,
  evaluateWithReason,
} from "@crewhaus/permission-engine";
import { expandAuthority, flagsOf } from "@crewhaus/permission-engine/authority";
// runtime-core's package entry does not export it; this is the module the gate reads paths through.
import { workspacePathCanonicalizer } from "../../runtime-core/src/path-canonical";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // Windows may not remove a name that ends in a dot; the folder is temporary.
    }
  }
});

/** A write of `path` in the workspace at `root`, decided by the operate preset's rules. */
function decisionFor(path: string, root: string) {
  const flags = flagsOf("write");
  if (flags === undefined) throw new Error("no flags for write");
  const rules: RuleSet = {
    ...emptyRuleSet,
    yaml: expandAuthority({ preset: "operate" }, { tools: ["write"] }).rules.map((r) => ({
      type: r.type,
      pattern: r.pattern,
      source: "yaml" as const,
    })),
    builtin: [...BUILTIN_DEFAULT_RULES],
  };
  const operativeValues = workspacePathCanonicalizer(root)(path);
  const call: ToolCallContext = {
    toolName: flags.name,
    input: { path, content: "x" },
    operativeValues,
    readOnly: flags.readOnly,
    destructive: flags.destructive,
    ...(flags.requiresSandbox ? { requiresSandbox: true } : {}),
  };
  const { decision } = evaluateWithReason(call, "default", rules, { sandboxAvailable: false });
  return { decision, operativeValues };
}

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), "setup-ask-"));
  roots.push(root);
  return root;
}

test("a write to a setup file asks the owner, and one elsewhere runs on its own", () => {
  const root = workspace();
  expect(decisionFor("AGENTS.md", root).decision).toBe("ask");
  expect(decisionFor("src/x.ts", root).decision).toBe("allow");
});

test.if(process.platform === "win32")(
  "a write to a setup file asks the owner when a stream follows its name, and when it ends in a dot",
  () => {
    for (const spelling of ["AGENTS.md::$DATA", "CLAUDE.md."]) {
      const root = workspace();
      const { decision, operativeValues } = decisionFor(spelling, root);
      const canonical = operativeValues.map((value) => value.canonical);
      // What the name opens, for the log. Windows may refuse the write.
      let written: string;
      try {
        writeFileSync(join(root, spelling), "x");
        written = "written";
      } catch (error) {
        written = (error as NodeJS.ErrnoException).code ?? "refused";
      }
      const held = readdirSync(root);
      console.log(`setup-ask ${JSON.stringify({ spelling, canonical, written, held })}`);
      expect({ spelling, decision }).toEqual({ spelling, decision: "ask" });
      expect(held.length).toBe(written === "written" ? 1 : 0);
    }
  },
);
