/**
 * Shipped source does not read the output of a synchronously started program itself.
 *
 * On macOS, Bun 1.3.14 can lose all of that output while the machine is busy, and still
 * answer with exit code 0. `runToEnd` (`@crewhaus/tool-safety/run-to-end`) sends it to
 * files instead. So this reads every shipped source with the TypeScript parser and finds
 * each place that writes out one of the names `spawnSync`, `execFileSync` and `execSync`:
 * as an identifier, or as a whole string. It judges by the name alone, never by where the
 * name came from, since a file can get hold of the module in more ways than a list holds.
 * A text that holds a call of one is found too: it may be code that `compile` prints.
 *
 * Allowed is only a direct call whose options, written out, leave nothing to read (both
 * output streams ignored or inherited), with the import that brings its name in. An option
 * left out counts as read, since a pipe is the default.
 *
 * Not seen: a name the source does not write out, because it is built at run time
 * (`Bun["spawn" + "Sync"]`) or spelt with escapes.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import ts from "typescript";
import { isTestOnly } from "./test-only";

const ROOT = dirname(import.meta.dir);
const NAMES: ReadonlySet<string> = new Set(["spawnSync", "execFileSync", "execSync"]);
const HELPER = "packages/tool-safety/src/streams/run-to-end.ts";
/** The files that read it themselves. */
const EXEMPT: Readonly<Record<string, number>> = {
  // Once to files, and once through pipes, on Windows.
  [HELPER]: 2,
  // The system's process listing, through a pipe when no folder has room for it. One that is
  // lost lacks this process itself, so it counts as none and is asked for again.
  "packages/tool-safety/src/streams/process-tree.ts": 1,
};
/** The starts whose output nobody reads. */
const UNREAD: Readonly<Record<string, number>> = {
  "apps/cli/src/hidden-input.ts": 1,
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

/**
 * What the options give for `name`. Nothing when it is not plain what they give: for a
 * spread or a computed key among them, a method, or the same name twice.
 */
function option(options: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  const given: ts.Expression[] = [];
  for (const property of options.properties) {
    if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) {
      return undefined;
    }
    if (ts.isComputedPropertyName(property.name)) return undefined;
    if (property.name.text !== name) continue;
    given.push(ts.isPropertyAssignment(property) ? bare(property.initializer) : property.name);
  }
  return given.length === 1 ? given[0] : undefined;
}

const unread = (value: ts.Expression | undefined): boolean =>
  value !== undefined &&
  ts.isStringLiteralLike(value) &&
  (value.text === "ignore" || value.text === "inherit");

/** Whether a call's written-out options leave none of the output to read. */
function readsNothing(call: ts.CallExpression, fromBun: boolean): boolean {
  // Behind a spread, nobody can say which argument is the options.
  if (call.arguments.some((argument) => ts.isSpreadElement(argument))) return false;
  // Bun takes `(options)` or `(cmd, options)`, and reads nothing behind the options.
  const [first, second] = call.arguments;
  const only = first !== undefined && ts.isObjectLiteralExpression(bare(first));
  const last = fromBun ? (only ? first : second) : call.arguments.at(-1);
  const options = last === undefined ? undefined : bare(last);
  if (options === undefined || !ts.isObjectLiteralExpression(options)) return false;
  const names = options.properties.map(({ name }) =>
    name === undefined || ts.isComputedPropertyName(name) ? undefined : name.text,
  );
  if (names.includes("stdio")) {
    const stdio = option(options, "stdio");
    if (stdio === undefined || !ts.isArrayLiteralExpression(stdio)) return unread(stdio);
    const [, out, err] = stdio.elements;
    return [out, err].every((stream) => stream !== undefined && unread(bare(stream)));
  }
  return fromBun && unread(option(options, "stdout")) && unread(option(options, "stderr"));
}

/** Every place in `text` that names a synchronous start, and every string that holds a call of one. */
function usesIn(file: string, text: string): Found[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: Found[] = [];
  const imported: ts.Identifier[] = [];

  const add = (node: ts.Node, use: string, allowed = false): void => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    found.push({ line: line + 1, use, allowed });
  };

  /** A name written out: allowed when it is called there and then with nothing left to read. */
  const named = (name: ts.Node): void => {
    const { parent } = name;
    if (ts.isIdentifier(name) && ts.isImportSpecifier(parent) && !parent.propertyName) {
      imported.push(name);
      return;
    }
    const member = ts.isPropertyAccessExpression(parent) && parent.name === name;
    let at: ts.Node = member ? parent : name;
    const use = at.getText(source);
    while (ts.isParenthesizedExpression(at.parent) || ts.isNonNullExpression(at.parent)) {
      at = at.parent;
    }
    const call = at.parent;
    const called = ts.isIdentifier(name) && ts.isCallExpression(call) && call.expression === at;
    const on = member ? parent.expression : undefined;
    const fromBun = on !== undefined && ts.isIdentifier(on) && on.text === "Bun";
    add(name, use, called && readsNothing(call, fromBun));
  };

  const visit = (node: ts.Node): void => {
    const isText = ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node);
    if ((isText || ts.isIdentifier(node)) && NAMES.has(node.text)) named(node);
    else if (isText) {
      const held = /\b(?:spawnSync|execFileSync|execSync)\(/.exec(node.text)?.[0];
      if (held !== undefined) add(node, `a text with ${held}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  // An import is part of the allowed call it serves. Without one it is a finding of its own.
  for (const name of imported) {
    if (!found.some(({ use, allowed }) => allowed && use === name.text)) add(name, name.text);
  }
  return found.sort((a, b) => a.line - b.line);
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
        `${file}:${line} names a synchronous start whose output could be read (${use}). On macOS, Bun can lose all of it and still say exit code 0. Use \`runToEnd\` of @crewhaus/tool-safety/run-to-end, or \`spawnBounded\` of @crewhaus/tool-safety/streams where the caller can wait.`,
      );
    }
  }
  expect(problems).toEqual([]);
  // The scan reached these, and took them for what they are.
  expect(allowed).toEqual({ ...UNREAD });
  expect(read).toEqual({ ...EXEMPT });
}, 20_000); // slow by construction: every shipped source is read

const READ = ["read"];
/** The import, or whatever else took it from the module, and the call. */
const TWICE = ["read", "read"];
const NODE = 'from "node:child_process"';

/** What the scan says of each planted source: `read`, `allowed`, or nothing found. */
const PLANTED: ReadonlyArray<readonly [source: string, answer: readonly string[]]> = [
  // Each way to get at one.
  [`import { spawnSync } ${NODE};\nspawnSync("a", []);`, TWICE],
  ['import { execSync } from "child_process";\nexecSync("a");', TWICE],
  [`import { execFileSync as go } ${NODE};\ngo("a", ["b"]);`, READ],
  [`import { execFileSync as go } ${NODE};\ngo("a", ["b"], { stdio: "ignore" });`, READ],
  [`import * as cp ${NODE};\ncp.spawnSync("a");`, READ],
  [`import cp ${NODE};\ncp["execSync"]("a");`, READ],
  ['import cp = require("child_process");\ncp.spawnSync("a");', READ],
  ['const cp = require("node:child_process");\ncp.execSync("a");', READ],
  ['const { spawnSync: go } = require("node:child_process");\ngo("a");', READ],
  ['const { "spawnSync": go } = require("node:child_process");\ngo("a");', READ],
  ['const { ["spawnSync"]: go } = require("node:child_process");\ngo("a");', READ],
  ['const { ...cp } = require("child_process");\ncp.execSync("a");', READ],
  ['const cp = where ? require("child_process") : undefined;\ncp?.execSync("a");', READ],
  ['const cp = await import("node:child_process");\ncp.execFileSync("a");', READ],
  ['(await import("node:child_process")).execFileSync("a");', READ],
  ['const [cp] = await Promise.all([import("node:child_process")]);\ncp.execSync("a");', READ],
  ['const load = () => import("node:child_process");\n(await load()).execSync("a");', READ],
  ['import("node:child_process").then((cp) => cp.execSync("a"));', READ],
  ['require("child_process").execSync("a");', READ],
  ['const cp = process.getBuiltinModule("node:child_process");\ncp.execSync("a");', READ],
  ['const req = createRequire(import.meta.url);\nreq("node:child_process").execSync("a");', READ],
  ['let cp;\ncp = require("child_process");\ncp.execSync("a");', READ],
  ['let cp;\ncp ??= require("child_process");\ncp.execSync("a");', READ],
  ['let execSync;\n({ execSync } = require("child_process"));', TWICE],
  ['class A {\n  cp = require("child_process");\n  b = () => this.cp.execSync("a");\n}', READ],
  ['Bun.spawnSync(["a"]);', READ],
  ['Bun["spawnSync"](["a"]);', READ],
  ['Bun[`spawnSync`](["a"]);', READ],
  ['globalThis.Bun.spawnSync(["a"]);', READ],
  ["(Bun as { spawnSync: Go }).spawnSync(argv);", TWICE],
  ['import { spawnSync } from "bun";\nspawnSync(["a"]);', TWICE],
  ['import bun from "bun";\nbun.spawnSync(["a"]);', READ],
  ["const { spawnSync: go } = Bun;\ngo(argv);", READ],
  ["const b = Bun;\nb.spawnSync(argv);", READ],
  ["const { Bun: b } = globalThis;\nb.spawnSync(argv);", READ],
  ["function f(b = Bun) {\n  return b.spawnSync(argv);\n}", READ],
  ['Reflect.get(Bun, "spawnSync")(argv);', READ],
  // Handed on, it is read by somebody else.
  [`import { spawnSync } ${NODE};\nconst f = (go = spawnSync) => go("a");`, TWICE],
  ["const go = Bun.spawnSync;\ngo(argv);", READ],
  ['Bun.spawnSync.call(Bun, argv, { stdout: "ignore", stderr: "ignore" });', READ],
  [`import { spawnSync } ${NODE};\nconst deps = { spawnSync };`, TWICE],
  [`export { spawnSync } ${NODE};`, READ],
  [`import { spawnSync } ${NODE};\nexport { spawnSync };`, TWICE],
  [`import { spawnSync } ${NODE};`, READ],
  // Whoever takes it from there has to name it.
  [`export * ${NODE};`, []],
  // The options.
  ['Bun.spawnSync(argv, { stdout: "ignore", stderr: "inherit" });', ["allowed"]],
  ['Bun.spawnSync({ cmd: argv, stdout: "ignore", stderr: "ignore" });', ["allowed"]],
  ['Bun.spawnSync(argv, { stdio: ["ignore", "inherit", "ignore"] });', ["allowed"]],
  ['Bun.spawnSync(argv, { cwd, stdout: "ignore", stderr: "ignore" });', ["allowed"]],
  ['Bun.spawnSync(argv, { stdout: "ignore" });', READ],
  ['Bun.spawnSync(argv, { stdout: "pipe", stderr: "ignore" });', READ],
  ['Bun.spawnSync(argv, { stdout, stderr: "ignore" });', READ],
  ['Bun.spawnSync(argv, { stdout: "ignore", stderr: "ignore", ...more });', READ],
  ['Bun.spawnSync(argv, { stdout: "ignore", stderr: "ignore", [key]: "pipe" });', READ],
  ['Bun.spawnSync(argv, { stdout: "ignore", stderr: "ignore", stdio });', READ],
  [
    'Bun.spawnSync(argv, { stdout: "ignore", stderr: "ignore", "stdio": ["ignore", "pipe", "pipe"] });',
    READ,
  ],
  ['Bun.spawnSync(...argvs, { stdout: "ignore", stderr: "ignore" });', READ],
  // Bun reads the first options only.
  ['Bun.spawnSync({ cmd: argv }, { stdout: "ignore", stderr: "ignore" });', READ],
  ["Bun.spawnSync(argv, options);", READ],
  [`import { spawnSync } ${NODE};\nspawnSync("a", [], { stdio: "ignore" });`, ["allowed"]],
  [`import { execSync } ${NODE};\nexecSync("a", { stdio: "inherit" });`, ["allowed"]],
  [`import * as cp ${NODE};\ncp.execSync("a", { stdio: "inherit" });`, ["allowed"]],
  // One allowed call does not cover the next.
  [
    `import { spawnSync } ${NODE};\nspawnSync("a", [], { stdio: "ignore" });\nspawnSync("a");`,
    ["allowed", "read"],
  ],
  [`import { spawnSync } ${NODE};\nspawnSync("a", [], { stdio: "pipe" });`, TWICE],
  [
    `import { spawnSync } ${NODE};\nspawnSync("a", [], { stdio: ["ignore", "pipe", "ignore"] });`,
    TWICE,
  ],
  [`import { spawnSync } ${NODE};\nspawnSync("a", [], { stdio: ["ignore", "ignore"] });`, TWICE],
  // node's form knows no `stdout`.
  [
    `import { spawnSync } ${NODE};\nspawnSync("a", [], { stdout: "ignore", stderr: "ignore" });`,
    TWICE,
  ],
  // Code that `compile` would print.
  ["const text = 'spawnSync(\"a\")';", READ],
  ["const text = `const ran = Bun.spawnSync(${argv});`;", READ],
  ["const text = `${argv} execSync(x)`;", READ],
  // The name decides, wherever it comes from.
  ['import { spawnSync } from "./mine";\nspawnSync("a");', TWICE],
  ["const mine = { spawnSync: 1 };\nmine.spawnSync;", TWICE],
  ["type Go = typeof Bun.spawnSync;", READ],
  // No use at all.
  ["// Bun.spawnSync(argv)\n/** spawnSync(argv) */\nconst a = 1;", []],
  [`import { spawn } ${NODE};\nspawn("a");`, []],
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
