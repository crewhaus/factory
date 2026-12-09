/**
 * What a harness, an agent, a task or a record wrote prints with every display control
 * as a visible escape: one value, one line, several lines, and `--json`. The CLI's own
 * stripping printer for run views removes exactly the same set, newline and tab aside,
 * and the commands that print record text take their printer from one module.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DISPLAY_CONTROL_RE } from "@crewhaus/permission-engine";
import { terminalSafe } from "@crewhaus/run-inspect";
import { PLANTED, PLANTED_TEXT, noneRaw, rawMarks } from "./__fixtures__/display-controls";
import {
  displayPattern,
  escapeControls,
  exitLines,
  jsonOut,
  jsonSafe,
  printable,
  printableLines,
} from "./printable";

describe("escapeControls: one value on one line", () => {
  test("every planted control is written as an escape", () => {
    const shown = escapeControls(PLANTED_TEXT);
    expect(rawMarks(shown)).toEqual([...noneRaw]);
    expect(shown).toContain("\\u001b]52;c;Y2xpcA==\\u0007");
    expect(shown).toContain("\\u001b]0;pwned\\u0007");
    expect(shown).toContain("\\u009b31m");
    expect(shown).toContain("\\u202e");
    expect(shown).toContain("\\u200b");
    expect(shown).toContain("\\u034f");
    expect(shown).toContain("\\u{e0041}");
  });

  test("newline and tab are escaped too, and plain text is as it is", () => {
    expect(escapeControls("a\nb\tc")).toBe("a\\u000ab\\u0009c");
    expect(escapeControls("run_01 queued café ✓")).toBe("run_01 queued café ✓");
  });

  test("an emoji presentation selector stays: it is part of a name", () => {
    expect(escapeControls("ok\ufe0f")).toBe("ok\ufe0f");
  });
});

describe("displayPattern", () => {
  test("a plain pattern as it is, one with a control as an escaped JSON string", () => {
    expect(displayPattern("Bash(git status)")).toBe("Bash(git status)");
    expect(displayPattern("a\u202eb\u200b")).toBe('"a\\u202eb\\u200b"');
  });
});

describe("printable: one printed line", () => {
  test("tab stays; newline and every other control print as escapes", () => {
    expect(printable("a\tb")).toBe("a\tb");
    expect(printable("a\nb")).toBe("a\\u000ab");
    expect(printable("x\u001b[8my")).toBe("x\\u001b[8my");
    expect(rawMarks(printable(PLANTED_TEXT))).toEqual([...noneRaw]);
    expect(printable("\u{E0041}")).toBe("\\u{e0041}");
  });

  test("printableLines keeps the lines it was given and escapes the rest", () => {
    expect(printableLines("one\u202e\ntwo\tthree")).toBe("one\\u202e\ntwo\tthree");
  });
});

describe("jsonSafe and jsonOut: --json", () => {
  const value = { outer: { list: [...PLANTED], text: PLANTED_TEXT }, plain: "a\nb\tc" };

  test("JSON output holds no raw control and parses back to the same value", () => {
    const text = jsonOut(value);
    expect(rawMarks(text)).toEqual([...noneRaw]);
    expect(JSON.parse(text)).toEqual(value);
    expect(text).toBe(jsonSafe(JSON.stringify(value, null, 2)));
  });

  test("an astral tag character is written as its surrogate pair, never as \\u{…}", () => {
    const text = jsonOut({ tag: "\u{E0041}" });
    expect(text).toContain("\\udb40\\udc41");
    expect(text).not.toContain("\\u{");
  });

  test("only the layout's newlines stay", () => {
    const text = jsonOut({ a: "x\u2028y", b: ["z"] });
    expect(text.split("\n").length).toBe(
      JSON.stringify({ a: 1, b: ["z"] }, null, 2).split("\n").length,
    );
    expect(text).toContain("x\\u2028y");
  });

  test("a plain text line under --json shows its controls as escapes", () => {
    const line = jsonSafe("runs create: \u001b]52;c;Y2xpcA==\u0007 refused");
    expect(line).toBe("runs create: \\u001b]52;c;Y2xpcA==\\u0007 refused");
  });

  test("exitLines picks the pass by mode", () => {
    expect(exitLines(["a\u001bb", "c\nd"], false)).toEqual(["a\\u001bb", "c\\u000ad"]);
    expect(exitLines(["a\u001bb", "c\nd"], true)).toEqual(["a\\u001bb", "c\nd"]);
  });
});

describe("the stripping printer for run views removes the same set", () => {
  // A walk over every code point: slow by construction on a busy runner.
  test("terminalSafe removes exactly the display controls other than newline and tab", () => {
    let matched = 0;
    const disagree: string[] = [];
    for (let code = 0; code <= 0x10ffff; code++) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const char = String.fromCodePoint(code);
      const display = DISPLAY_CONTROL_RE.test(char) && char !== "\n" && char !== "\t";
      if (display) matched++;
      if ((terminalSafe(char) === "") !== display) disagree.push(code.toString(16));
    }
    expect(disagree).toEqual([]);
    // The walk saw the set: C0 and C1 alone are 63 characters, tags and default
    // ignorables add thousands.
    expect(matched).toBeGreaterThan(4000);
  }, 20_000);
});

/** Every module that prints what a record holds, and so takes its printer from one place. */
const SAFE_OUTPUT_MODULES = [
  "api-cmd.ts",
  "approvals-cli.ts",
  "approvals-cmd.ts",
  "budget-cmd.ts",
  "changes-cmd.ts",
  "commands-cmd.ts",
  "daemon-cmd.ts",
  "delegations-cmd.ts",
  "deploy-approve-cmd.ts",
  "graph-resume.ts",
  "inbox-cmd.ts",
  "index.ts",
  "intents.ts",
  "knowledge-cmd.ts",
  "mcp-doctor.ts",
  "memory-cli.ts",
  "permissions-authority-cmd.ts",
  "remote-twin.ts",
  "runs-cmd.ts",
  "runs-inspect.ts",
  "security-digest.ts",
  "sessions-export.ts",
  "sessions-tail.ts",
  "watchme.ts",
  "work-cmd.ts",
] as const;

/**
 * Modules that print run views through the stripping printer at their one exit (every
 * returned line through `terminalSafe`), and --json through jsonOut.
 */
const TERMINAL_SAFE_MODULES = ["project-cmd.ts", "repo-cmd.ts", "workspace-cmd.ts"] as const;

const source = (name: string): string => readFileSync(join(import.meta.dir, name), "utf8");

describe("one printer for the commands that print record text", () => {
  test("each such module imports the shared printer", () => {
    const importing = SAFE_OUTPUT_MODULES.filter((name) =>
      source(name).includes('from "./printable"'),
    );
    expect(importing).toEqual([...SAFE_OUTPUT_MODULES]);
    expect(importing.length).toBe(SAFE_OUTPUT_MODULES.length);
  });

  test("the run-view modules strip every returned line with terminalSafe and print --json through jsonOut", () => {
    const both = TERMINAL_SAFE_MODULES.filter((name) => {
      const text = source(name);
      return (
        text.includes("lines: out.lines.map(terminalSafe)") && text.includes('from "./printable"')
      );
    });
    expect(both).toEqual([...TERMINAL_SAFE_MODULES]);
    expect(both.length).toBe(3);
  });

  test("printable.ts is the one module that defines a printer", () => {
    const definers = readdirSync(import.meta.dir)
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .filter((name) => /function (printable|jsonSafe|escapeControls)\(/.test(source(name)));
    expect(definers).toEqual(["printable.ts"]);
    expect(
      source("printable.ts").match(/function (printable|jsonSafe|escapeControls)\(/g)?.length,
    ).toBe(3);
  });
});
