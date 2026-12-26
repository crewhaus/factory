/**
 * Shipped source does not read the output of a synchronously started program itself.
 *
 * On macOS, Bun 1.3.14 can lose all of that output while the machine is busy, and still
 * answer with exit code 0. `runToEnd` (`@crewhaus/tool-safety/run-to-end`) sends it to
 * files instead. So this reads every shipped source with the TypeScript parser and finds
 * each use of `spawnSync`, `execFileSync` and `execSync` from `node:child_process`, and of
 * `Bun.spawnSync`. The only one allowed is a direct call whose options, written out, leave
 * nothing to read: both output streams ignored or inherited. An option left out counts as
 * read, since a pipe is the default.
 *
 * Not seen: a name built at run time (`Bun["spawn" + "Sync"]`), and a module handed on as
 * a value (`import("node:child_process").then((m) => ...)`).
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import ts from "typescript";
import { isTestOnly } from "./test-only";

const ROOT = dirname(import.meta.dir);
const NAMES: ReadonlySet<string> = new Set(["spawnSync", "execFileSync", "execSync"]);
const MODULES: ReadonlySet<string> = new Set(["child_process", "node:child_process", "bun"]);
const HELPER = "packages/tool-safety/src/streams/run-to-end.ts";
/** The one file that reads it itself: once to files, and once through pipes, on Windows. */
const EXEMPT: Readonly<Record<string, number>> = { [HELPER]: 2 };
/** The starts whose output nobody reads. */
const UNREAD: Readonly<Record<string, number>> = {
  "apps/cli/src/people-cmd.ts": 1,
  "packages/sandbox/src/index.ts": 1,
  "packages/tool-safety/src/streams/spawn.ts": 1,
};

type Found = { readonly line: number; readonly use: string; readonly allowed: boolean };

/** `node` without the parentheses, `as` and `!` around it. */
function bare(node: ts.Expression): ts.Expression {
  let at = node;
  while (
    ts.isParenthesizedExpression(at) ||
    ts.isAsExpression(at) ||
    ts.isSatisfiesExpression(at) ||
    ts.isNonNullExpression(at) ||
    ts.isTypeAssertionExpression(at)
  ) {
    at = at.expression;
  }
  return at;
}

/** The name of a property, of an import or of a pattern's key, when it is written out. */
function written(name: ts.Node | undefined): string | undefined {
  if (name === undefined) return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
  return ts.isComputedPropertyName(name) ? written(bare(name.expression)) : undefined;
}

/** What the options give for `name`. Nothing when a spread among them may say otherwise. */
function option(options: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  if (!options.properties.every((p) => !ts.isSpreadAssignment(p))) return undefined;
  const given = options.properties.filter((p) => written(p.name) === name);
  const [only] = given;
  return given.length === 1 && only !== undefined && ts.isPropertyAssignment(only)
    ? bare(only.initializer)
    : undefined;
}

const unread = (value: ts.Expression | undefined): boolean =>
  value !== undefined &&
  ts.isStringLiteralLike(value) &&
  (value.text === "ignore" || value.text === "inherit");

/** Whether a call's written-out options leave none of the output to read. */
function readsNothing(call: ts.CallExpression, fromBun: boolean): boolean {
  const last = call.arguments.at(-1);
  const options = last === undefined ? undefined : bare(last);
  if (options === undefined || !ts.isObjectLiteralExpression(options)) return false;
  const stdio = option(options, "stdio");
  if (stdio !== undefined) {
    if (!ts.isArrayLiteralExpression(stdio)) return unread(stdio);
    const [, out, err] = stdio.elements;
    return [out, err].every((stream) => stream !== undefined && unread(bare(stream)));
  }
  return fromBun && unread(option(options, "stdout")) && unread(option(options, "stderr"));
}

/** Every use of a synchronous start in `text`, and every string that holds a call of one. */
function usesIn(file: string, text: string): Found[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: Found[] = [];
  /** The names this file has for a start, and for a module that holds them; true for Bun's. */
  const starts = new Map<string, boolean>();
  const holders = new Map<string, boolean>([["Bun", true]]);

  const add = (node: ts.Node, use: string, allowed = false): void => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    found.push({ line: line + 1, use, allowed });
  };

  /** Whether an expression is such a module (true for Bun's), or undefined when it is not. */
  const holderOf = (expression: ts.Expression): boolean | undefined => {
    let at = bare(expression);
    if (ts.isAwaitExpression(at)) at = bare(at.expression);
    if (ts.isIdentifier(at)) return holders.get(at.text);
    if (ts.isPropertyAccessExpression(at) || ts.isElementAccessExpression(at)) {
      const key = ts.isPropertyAccessExpression(at)
        ? at.name.text
        : written(bare(at.argumentExpression));
      const on = bare(at.expression);
      if (key === "Bun" && ts.isIdentifier(on) && on.text === "globalThis") return true;
      return key === "default" ? holderOf(at.expression) : undefined;
    }
    if (!ts.isCallExpression(at)) return undefined;
    const loads =
      at.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(at.expression) && at.expression.text === "require");
    const [from] = at.arguments;
    const name = loads && from !== undefined ? written(bare(from)) : undefined;
    return name !== undefined && MODULES.has(name) ? name === "bun" : undefined;
  };

  /** Notes what `name` binds when it is given such a module. */
  const bind = (name: ts.BindingName, fromBun: boolean): void => {
    if (ts.isIdentifier(name)) {
      holders.set(name.text, fromBun);
      return;
    }
    if (!ts.isObjectBindingPattern(name)) return;
    for (const element of name.elements) {
      const key = written(element.propertyName ?? element.name);
      if (key === "Bun" || key === "default") bind(element.name, fromBun);
      else if (key !== undefined && NAMES.has(key) && ts.isIdentifier(element.name)) {
        starts.set(element.name.text, fromBun);
      }
    }
  };

  const declarations = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const from = node.moduleSpecifier.text;
      const clause = node.importClause;
      if (MODULES.has(from) && clause !== undefined && !clause.isTypeOnly) {
        const fromBun = from === "bun";
        if (clause.name !== undefined) holders.set(clause.name.text, fromBun);
        const named = clause.namedBindings;
        if (named !== undefined && ts.isNamespaceImport(named)) {
          holders.set(named.name.text, fromBun);
        } else if (named !== undefined) {
          for (const { propertyName, name } of named.elements) {
            const key = (propertyName ?? name).text;
            if (NAMES.has(key)) starts.set(name.text, fromBun);
            if (key === "default" || key === "Bun") holders.set(name.text, fromBun);
          }
        }
      }
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const from = written(node.moduleReference.expression);
      if (from !== undefined && MODULES.has(from)) holders.set(node.name.text, from === "bun");
    }
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
      const fromBun = holderOf(node.initializer);
      if (fromBun !== undefined) bind(node.name, fromBun);
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      const fromBun = holderOf(node.right);
      if (fromBun !== undefined) holders.set(node.left.text, fromBun);
    }
    ts.forEachChild(node, declarations);
  };

  /** A use: allowed when it is called there and then with nothing left to read. */
  const use = (node: ts.Expression, fromBun: boolean): void => {
    let at: ts.Node = node;
    while (ts.isParenthesizedExpression(at.parent) || ts.isNonNullExpression(at.parent)) {
      at = at.parent;
    }
    const call = at.parent;
    const called = ts.isCallExpression(call) && call.expression === at;
    add(node, node.getText(source), called && readsNothing(call, fromBun));
  };

  const uses = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isTypeNode(node)) return;
    if (ts.isExportDeclaration(node)) {
      const from = node.moduleSpecifier === undefined ? undefined : written(node.moduleSpecifier);
      if (node.isTypeOnly) return;
      const clause = node.exportClause;
      if (from !== undefined && !MODULES.has(from)) return;
      if (clause === undefined || ts.isNamespaceExport(clause)) add(node, node.getText(source));
      else {
        for (const { propertyName, name } of clause.elements) {
          const key = (propertyName ?? name).text;
          if (from === undefined ? starts.has(key) : NAMES.has(key)) add(node, key);
        }
      }
      return;
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      const held = /\b(?:spawnSync|execFileSync|execSync)\(/.exec(node.text)?.[0];
      if (held !== undefined) add(node, `a text with ${held}`);
    } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const key = ts.isPropertyAccessExpression(node)
        ? node.name.text
        : written(bare(node.argumentExpression));
      const fromBun = key !== undefined && NAMES.has(key) ? holderOf(node.expression) : undefined;
      if (fromBun !== undefined) use(node, fromBun);
    } else if (ts.isIdentifier(node) && starts.has(node.text)) {
      const { parent } = node;
      const isName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        ts.isBindingElement(parent);
      if (!isName) use(node, starts.get(node.text) === true);
    }
    ts.forEachChild(node, uses);
  };

  declarations(source);
  uses(source);
  return found;
}

const NAMED = /spawnSync|execFileSync|execSync/;

/** Every shipped source, by its path from the root. */
function shippedSources(): string[] {
  const glob = new Bun.Glob("{packages,apps}/*/src/**/*.{ts,tsx,js,mjs}");
  const files = [...glob.scanSync({ cwd: ROOT })].map((file) => file.split(sep).join("/"));
  // Not shipped, but it writes what it read into a file that is.
  files.push("scripts/generate-verbs-json.ts");
  return files.filter(
    (file) =>
      !/\/(?:dist|node_modules)\//.test(file) && !/\.d\.ts$/.test(file) && !isTestOnly(file),
  );
}

test("no shipped source reads the output of a synchronous start itself", () => {
  const files = shippedSources();
  expect(files.length).toBeGreaterThan(1_000);
  expect(files).toContain("scripts/generate-verbs-json.ts");

  const problems: string[] = [];
  const read: Record<string, number> = {};
  const allowed: Record<string, number> = {};
  for (const file of files) {
    const text = readFileSync(join(ROOT, file), "utf8");
    if (!NAMED.test(text)) continue;
    for (const { line, use, allowed: ok } of usesIn(file, text)) {
      const counts = ok ? allowed : read;
      counts[file] = (counts[file] ?? 0) + 1;
      if (ok || Object.hasOwn(EXEMPT, file)) continue;
      problems.push(
        `${file}:${line} takes the output of a synchronous start itself (${use}). On macOS, Bun can lose all of it and still say exit code 0. Use \`runToEnd\` of @crewhaus/tool-safety/run-to-end, or \`spawnBounded\` of @crewhaus/tool-safety/streams where the caller can wait.`,
      );
    }
  }
  expect(problems).toEqual([]);
  // The scan reached these, and took them for what they are.
  expect(allowed).toEqual({ ...UNREAD });
  expect(read).toEqual({ ...EXEMPT });
}, 20_000); // slow by construction: every shipped source is read

/** What the scan says of each planted source: `read`, `allowed`, or nothing found. */
const PLANTED: ReadonlyArray<readonly [source: string, answer: readonly string[]]> = [
  // Each way to get at one.
  ['import { spawnSync } from "node:child_process";\nspawnSync("a", []);', ["read"]],
  ['import { execSync } from "child_process";\nexecSync("a");', ["read"]],
  ['import { execFileSync as go } from "node:child_process";\ngo("a", ["b"]);', ["read"]],
  ['import * as cp from "node:child_process";\ncp.spawnSync("a");', ["read"]],
  ['import cp from "node:child_process";\ncp["execSync"]("a");', ["read"]],
  ['import cp = require("child_process");\ncp.spawnSync("a");', ["read"]],
  ['const cp = require("node:child_process");\ncp.execSync("a");', ["read"]],
  ['const { spawnSync: go } = require("node:child_process");\ngo("a");', ["read"]],
  ['const cp = await import("node:child_process");\ncp.execFileSync("a");', ["read"]],
  ['(await import("node:child_process")).execFileSync("a");', ["read"]],
  ['require("child_process").execSync("a");', ["read"]],
  ['Bun.spawnSync(["a"]);', ["read"]],
  ['Bun["spawnSync"](["a"]);', ["read"]],
  ['globalThis.Bun.spawnSync(["a"]);', ["read"]],
  ["(Bun as { spawnSync: Go }).spawnSync(argv);", ["read"]],
  ['import { spawnSync } from "bun";\nspawnSync(["a"]);', ["read"]],
  ['import bun from "bun";\nbun.spawnSync(["a"]);', ["read"]],
  ["const { spawnSync: go } = Bun;\ngo(argv);", ["read"]],
  ["const b = Bun;\nb.spawnSync(argv);", ["read"]],
  ['let cp;\ncp = require("child_process");\ncp.execSync("a");', ["read"]],
  // Handed on, it is read by somebody else.
  [
    'import { spawnSync } from "node:child_process";\nconst f = (go = spawnSync) => go("a");',
    ["read"],
  ],
  ["const go = Bun.spawnSync;\ngo(argv);", ["read"]],
  ['import { spawnSync } from "node:child_process";\nconst deps = { spawnSync };', ["read"]],
  ['export { spawnSync } from "node:child_process";', ["read"]],
  ['import { spawnSync } from "node:child_process";\nexport { spawnSync };', ["read"]],
  ['export * from "node:child_process";', ["read"]],
  // The options.
  ['Bun.spawnSync(argv, { stdout: "ignore", stderr: "inherit" });', ["allowed"]],
  ['Bun.spawnSync({ cmd: argv, stdout: "ignore", stderr: "ignore" });', ["allowed"]],
  ['Bun.spawnSync(argv, { stdio: ["ignore", "inherit", "ignore"] });', ["allowed"]],
  ['Bun.spawnSync(argv, { stdout: "ignore" });', ["read"]],
  ['Bun.spawnSync(argv, { stdout: "pipe", stderr: "ignore" });', ["read"]],
  ['Bun.spawnSync(argv, { stdout: "ignore", stderr: "ignore", ...more });', ["read"]],
  ["Bun.spawnSync(argv, options);", ["read"]],
  [
    'import { spawnSync } from "node:child_process";\nspawnSync("a", [], { stdio: "ignore" });',
    ["allowed"],
  ],
  [
    'import { execSync } from "node:child_process";\nexecSync("a", { stdio: "inherit" });',
    ["allowed"],
  ],
  [
    'import { spawnSync } from "node:child_process";\nspawnSync("a", [], { stdio: "pipe" });',
    ["read"],
  ],
  [
    'import { spawnSync } from "node:child_process";\nspawnSync("a", [], { stdio: ["ignore", "pipe", "ignore"] });',
    ["read"],
  ],
  [
    'import { spawnSync } from "node:child_process";\nspawnSync("a", [], { stdio: ["ignore", "ignore"] });',
    ["read"],
  ],
  // node's form knows no `stdout`.
  [
    'import { spawnSync } from "node:child_process";\nspawnSync("a", [], { stdout: "ignore", stderr: "ignore" });',
    ["read"],
  ],
  // Code that `compile` would print.
  ["const text = 'spawnSync(\"a\")';", ["read"]],
  ["const text = `const ran = Bun.spawnSync(${argv});`;", ["read"]],
  ["const text = `${argv} execSync(x)`;", ["read"]],
  // No use at all.
  ["// Bun.spawnSync(argv)\n/** spawnSync(argv) */\nconst a = 1;", []],
  ['import { spawn } from "node:child_process";\nspawn("a");', []],
  ['import { spawnSync } from "./mine";\nspawnSync("a");', []],
  ["const mine = { spawnSync: 1 };\nmine.spawnSync;", []],
  ["type Go = typeof Bun.spawnSync;", []],
  ['const text = "a spawnSync of its own";', []],
  ["Bun.spawn(argv);", []],
];

test("each form is found, allowed or left alone as it should be", () => {
  const answers = PLANTED.map(([source]) => [
    source,
    usesIn("planted.ts", source).map(({ allowed }): string => (allowed ? "allowed" : "read")),
  ]);
  expect(answers).toEqual(PLANTED.map(([source, answer]) => [source, [...answer]]));
  expect(usesIn("planted.ts", "\n\nBun.spawnSync(argv);")[0]).toEqual({
    line: 3,
    use: "Bun.spawnSync",
    allowed: false,
  });
});
