/**
 * A question at a terminal prints with every control and invisible character of what it
 * asks about as an escape. This scan sees two things in the sources, and each has to stand in
 * `printable(...)` or `printableLines(...)`, or be a fixed string:
 *
 * - what is printed as a question: the text given to a readline's `question(...)` or
 *   `setPrompt(...)`, and to a write or a `console` call when a value called prompt or
 *   question is in it. The escaping stands where it is printed, so it holds for every caller.
 * - a text put together from values that holds the marks of a question, `[y/N]`, `(yes/no)`
 *   or keys such as `[a]ccept / [r]eject`, wherever it stands and whatever it is called.
 *
 * It does not see a question without such marks that is written from a value of another name.
 * The one other place is runtime-core's approval question, whose module
 * (`approval-question.ts`) escapes each part of it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { isTestOnly } from "./test-only";

const ROOT = path.dirname(import.meta.dir);
/** The approval question: its module's texts, and where runtime-core prints them. */
const FROM_ITS_MODULE = [
  "packages/runtime-core/src/approval-question.ts: `approve ${name} ${text} [y/N] > `",
  "packages/runtime-core/src/approval-question.ts: `approve ${name} [y/N] > `",
  "packages/runtime-core/src/approval-question.ts: `Run ${name}?${notAll} Type yes in full [yes/N] > `",
  'packages/runtime-core/src/index.ts: clear + question.shown + "\\n".repeat(typedRows)',
  "packages/runtime-core/src/index.ts: question.prompt",
];

type Printed = { readonly text: string; readonly escaped: boolean };

const NAMED = /^(?:prompt|question)$/;
/** `[y/N]`, `(yes/no)` and the like, or keys in brackets: `[a]ccept / [r]eject`. */
const MARKS = /[[(]y(?:es)?\s*\/\s*no?[\])]|\[[a-z]\][a-z]+\s*\/\s*\[/i;

/** Every question that `text` prints or puts together, and whether it is escaped there. */
function printedIn(name: string, text: string): Printed[] {
  if (!/\bquestion\b|\bprompt\b|setPrompt/i.test(text) && !MARKS.test(text)) return [];
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const found = new Map<ts.Node, Printed>();
  /** Whether an identifier called prompt or question stands in `node`. */
  const holdsOne = (node: ts.Node): boolean =>
    (ts.isIdentifier(node) && NAMED.test(node.text)) ||
    (ts.forEachChild(node, (child) => holdsOne(child) || undefined) ?? false);
  /** Whether `node` is the body of something called prompt: `prompt: (text) => write(text)`. */
  const inOne = (node: ts.Node): boolean => {
    for (let at = node.parent; at !== undefined; at = at.parent) {
      if (ts.isPropertyAssignment(at) || ts.isVariableDeclaration(at)) {
        return NAMED.test(at.name.getText(source));
      }
      if (ts.isBlock(at)) return false;
    }
    return false;
  };
  const isConcatenation = (node: ts.Node): node is ts.BinaryExpression =>
    ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;
  /** A text with no value in it. */
  const isFixed = (node: ts.Node): boolean =>
    ts.isStringLiteralLike(node) ||
    (ts.isParenthesizedExpression(node) && isFixed(node.expression)) ||
    (isConcatenation(node) && isFixed(node.left) && isFixed(node.right));
  const escapes = (node: ts.Node): boolean =>
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    ["printable", "printableLines"].includes(node.expression.text);
  /** The whole text that `node` is a part of. */
  const wholeOf = (node: ts.Node): ts.Node =>
    isConcatenation(node.parent) || ts.isParenthesizedExpression(node.parent)
      ? wholeOf(node.parent)
      : node;
  const visit = (node: ts.Node): void => {
    ts.forEachChild(node, visit);
    if (ts.isTemplateExpression(node) || isConcatenation(node)) {
      const whole = wholeOf(node);
      if (MARKS.test(whole.getText(source)) && !isFixed(whole)) {
        const given = escapes(whole.parent) ? whole.parent : whole;
        found.set(given, { text: given.getText(source), escaped: given !== whole });
      }
    }
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    const [given] = node.arguments;
    if (given === undefined) return;
    const { expression: on, name: method } = node.expression;
    const asks = method.text === "question" || method.text === "setPrompt";
    // A child's stdin is no terminal.
    const writes =
      ((method.text === "write" && !on.getText(source).endsWith("stdin")) ||
        on.getText(source) === "console") &&
      (holdsOne(given) || inOne(node) || MARKS.test(given.getText(source)));
    if (!asks && !writes) return;
    found.set(given, { text: given.getText(source), escaped: isFixed(given) || escapes(given) });
  };
  visit(source);
  return [...found.values()];
}

const listFolder = (folder: string, recursive: boolean): string[] =>
  readdirSync(folder, { recursive }) as string[];

/** Every source file, by name: a folder lists its entries in an order of its own system. */
function sources(list = listFolder): string[] {
  const roots = [
    "apps/cli/src",
    ...list(path.join(ROOT, "packages"), false).map((name) => `packages/${name}/src`),
  ];
  const files = roots.flatMap((root) => {
    let names: string[];
    try {
      names = list(path.join(ROOT, root), true);
    } catch {
      return []; // a folder that is no package of sources
    }
    return names
      .map((name) => `${root}/${name.split(path.sep).join("/")}`)
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".d.ts") && !isTestOnly(file));
  });
  return files.sort();
}

describe("a question at a terminal escapes what it asks about", () => {
  // Reads the sources of two workspaces.
  test("each one is printed through printable() or is a fixed string", () => {
    const perFile: Record<string, number> = {};
    const bare: string[] = [];
    for (const file of sources()) {
      for (const printed of printedIn(file, readFileSync(path.join(ROOT, file), "utf8"))) {
        perFile[file] = (perFile[file] ?? 0) + 1;
        if (!printed.escaped) bare.push(`${file}: ${printed.text}`);
      }
    }
    expect(bare).toEqual(FROM_ITS_MODULE);
    // A scan that finds nothing proves nothing: a new place to ask adds itself here. Two of
    // the CLI's are its help, which shows such keys.
    expect(perFile).toEqual({
      "apps/cli/src/access-cmd.ts": 1,
      "apps/cli/src/approvals-cmd.ts": 1,
      "apps/cli/src/dataset-review.ts": 1,
      "apps/cli/src/hangar-cmd.ts": 1,
      "apps/cli/src/hangar-expose.ts": 1,
      "apps/cli/src/index.ts": 12,
      "apps/cli/src/people-cmd.ts": 1,
      "packages/runtime-core/src/approval-question.ts": 3,
      "packages/runtime-core/src/index.ts": 3,
    });
  }, 20_000);

  test("the scan reads the files in one order, whatever order a folder lists them in", () => {
    const files = sources();
    expect(files.length).toBeGreaterThan(20);
    expect(sources((folder, all) => listFolder(folder, all).reverse())).toEqual(files);
  }, 20_000);

  test("the scan sees a question printed in each of these ways", () => {
    const bare = (line: string, text: string) => [line, [{ text, escaped: false }]] as const;
    const fine = (line: string, text: string) => [line, [{ text, escaped: true }]] as const;
    const rows: ReadonlyArray<readonly [string, ReadonlyArray<Printed>]> = [
      bare('rl.question("remove " + name + "? ", done);', '"remove " + name + "? "'),
      bare("rl.question(asked, done);", "asked"),
      bare("rl.setPrompt(asked);", "asked"),
      fine("rl.question(printable(asked), done);", "printable(asked)"),
      fine('rl.question("Remove it? [y/N] ", done);', '"Remove it? [y/N] "'),
      bare("process.stdout.write(`${question}\\n> `);", "`${question}\\n> `"),
      bare("console.log(question);", "question"),
      fine("output.write(printableLines(prompt));", "printableLines(prompt)"),
      bare("const io = { prompt: given ?? ((text) => void process.stderr.write(text)) };", "text"),
      // Whatever it is called, and wherever it goes from there.
      bare("const line = `remove ${name}? [y/N] `;", "`remove ${name}? [y/N] `"),
      bare("console.log(`remove ${name}? (y/n) `);", "`remove ${name}? (y/n) `"),
      bare("ask(`remove ${name}? [yes/N] `);", "`remove ${name}? [yes/N] `"),
      bare('const line = "remove " + (name + "? (yes/no)");', '"remove " + (name + "? (yes/no)")'),
      bare(
        "process.stdout.write(`${name}: [a]ccept / [r]eject? `);",
        "`${name}: [a]ccept / [r]eject? `",
      ),
      fine(
        "const line = printable(`remove ${name}? [y/N] `);",
        "printable(`remove ${name}? [y/N] `)",
      ),
      ['const usage = "asks [y/N]" + " and waits";', []],
      ["child.stdin.write(prompt);", []],
      ["process.stdout.write(`removed ${name}`);", []],
    ];
    for (const [line, found] of rows) {
      expect({ line, found: printedIn("made-up.ts", line) }).toEqual({ line, found: [...found] });
    }
  });
});
