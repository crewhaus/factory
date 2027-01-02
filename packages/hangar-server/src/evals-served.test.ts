/**
 * Every evals read answers fields it names, read from the source by its syntax tree.
 *
 * Each spread in `evals-ops.ts` is one that was looked at and is listed here. So is each
 * property that is given a part of a parsed file without a function in between: the guard
 * follows such a part through names, fields, choices, loops and list methods, and not
 * through any other call. A read that needs no content access has its handler in that
 * module. Made-up sources show what the guard sees.
 *
 * It points at the line while it is written. What holds every read to its fields, whatever
 * its source looks like, is `evals-served.contract.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import * as evalsOps from "./evals-ops";
import { M3_ROUTES } from "./m3-routes";
import { ROUTE_TABLE } from "./route-table";

/** What parses a harness's file. */
const READERS: ReadonlySet<string> = new Set([
  "readJson",
  "readJsonAt",
  "readJsonlCapped",
  "fieldsOf",
]);
/** The envelope every read answers with: three fields Home writes itself. */
const ENVELOPES: ReadonlySet<string> = new Set(["found", "absent"]);

const calls = (node: ts.Node, names: ReadonlySet<string>): boolean =>
  ts.isCallExpression(node) && ts.isIdentifier(node.expression) && names.has(node.expression.text);

/** What an expression still is of a file: a parsed value, or one of the index's typed lines. */
type Held = "parsed" | "lines" | undefined;
type Names = ReadonlyMap<string, Held>;

/** List methods that answer a part of the list they are called on. */
const PARTS: ReadonlySet<string> = new Set(
  "at concat filter find findLast flat pop reverse shift slice sort toReversed toSorted".split(" "),
);
/** List methods that answer what their callback does. */
const MAPS: ReadonlySet<string> = new Set(["map", "flatMap"]);
/** `x ?? y`, `x || y` and `x && y` answer one of their sides. */
const EITHER: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
]);

/**
 * What an expression holds of a parsed file, followed through the names it was bound to, its
 * fields and elements, both sides of a choice, and the list methods above. A call to anything
 * else answers what that function made, which is for the contract test to check.
 */
function heldBy(node: ts.Expression, names: Names): Held {
  const of = (each: ts.Expression): Held => heldBy(each, names);
  if (ts.isIdentifier(node)) return names.get(node.text);
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isAwaitExpression(node)
  )
    return of(node.expression);
  if (ts.isConditionalExpression(node)) return of(node.whenTrue) ?? of(node.whenFalse);
  if (ts.isBinaryExpression(node) && EITHER.has(node.operatorToken.kind))
    return of(node.left) ?? of(node.right);
  if (ts.isPropertyAccessExpression(node))
    return node.name.text !== "length" && of(node.expression) === "parsed" ? "parsed" : undefined;
  if (ts.isElementAccessExpression(node)) return of(node.expression);
  if (!ts.isCallExpression(node)) return undefined;
  if (calls(node, READERS)) return "parsed";
  if (calls(node, new Set(["runIndex"]))) return "lines";
  const [first] = node.arguments;
  if (calls(node, new Set(["asObject"]))) return first && of(first);
  if (!ts.isPropertyAccessExpression(node.expression)) return undefined;
  const { name, expression: list } = node.expression;
  if (PARTS.has(name.text)) return of(list);
  if (MAPS.has(name.text) && first && ts.isArrowFunction(first) && !ts.isBlock(first.body))
    return of(first.body);
  return undefined;
}

/** The names in `root` that hold something of a file, found until no more are. */
function namesIn(root: ts.Node): Names {
  const names = new Map<string, Held>();
  const bind = (name: ts.BindingName, held: Held): void => {
    if (held === undefined) return;
    if (ts.isIdentifier(name)) names.set(name.text, held);
    else for (const e of name.elements) if (ts.isBindingElement(e)) bind(e.name, held);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
      bind(node.name, heldBy(node.initializer, names));
    } else if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
      const [each] = node.initializer.declarations;
      if (each) bind(each.name, heldBy(node.expression, names));
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      // A callback is handed the entries of the list it goes over.
      const held = heldBy(node.expression.expression, names);
      for (const given of node.arguments) {
        if (ts.isArrowFunction(given) && given.parameters[0]) bind(given.parameters[0].name, held);
      }
    }
    ts.forEachChild(node, visit);
  };
  for (let before = -1; before !== names.size; ) {
    before = names.size;
    visit(root);
  }
  return names;
}

type Look = {
  /** Each spread but an envelope's, as `function: expression`, a long one by its beginning. */
  readonly spreads: readonly string[];
  /** Each property, list entry or assigned object that is a part of a parsed file. */
  readonly raw: readonly string[];
};

/** What a module's source spreads and hands on, by the top-level declaration it is in. */
function look(source: string): Look {
  const file = ts.createSourceFile("m.ts", source, ts.ScriptTarget.Latest, true);
  const [spreads, raw]: [string[], string[]] = [[], []];
  const word = (node: ts.Node): string => node.getText().replace(/\s+/g, " ");
  for (const statement of file.statements) {
    const name = ts.isFunctionDeclaration(statement)
      ? (statement.name?.text ?? "")
      : ts.isVariableStatement(statement)
        ? statement.declarationList.declarations.map((d) => d.name.getText()).join()
        : "";
    const names = namesIn(statement);
    const hands = (value: ts.Expression, as: ts.Node): void => {
      if (heldBy(value, names) !== undefined) raw.push(`${name}: ${word(as)}`);
    };
    const walk = (node: ts.Node): void => {
      if (ts.isSpreadAssignment(node) || ts.isSpreadElement(node)) {
        if (!calls(node.expression, ENVELOPES))
          spreads.push(`${name}: ${word(node.expression).slice(0, 48)}`);
      } else if (ts.isShorthandPropertyAssignment(node)) {
        hands(node.name, node.name);
      } else if (ts.isPropertyAssignment(node)) {
        hands(node.initializer, node);
      } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        // What is put on a list of an answer, or onto one of its objects.
        const { expression: to, name: how } = node.expression;
        if (how.text === "push" || (how.text === "assign" && word(to) === "Object"))
          for (const given of node.arguments) hands(given, node);
      }
      ts.forEachChild(node, walk);
    };
    walk(statement);
  }
  return { spreads: spreads.sort(), raw: raw.sort() };
}

const source = (file: string): string => readFileSync(join(import.meta.dir, file), "utf8");

describe("the evals reads", () => {
  test("each one that needs no content access is answered by evals-ops.ts, or is the history or a run", () => {
    const rows = ROUTE_TABLE.filter(
      (row) =>
        row.method === "GET" &&
        /^\/api\/h\/:id\/evals(?:\/|$)/.test(row.path) &&
        row.permission !== "h.read.content",
    );
    expect(rows.length).toBeGreaterThan(10);
    const ours = new Set<unknown>(Object.values(evalsOps));
    const handlers = new Map(M3_ROUTES.map((row) => [row.key, row.handler]));
    const elsewhere = rows.filter((row) => !ours.has(handlers.get(row.key))).map((row) => row.key);
    expect(elsewhere.sort()).toEqual(["evalRun", "evals"]);
  });

  test("spread nothing, and hand on nothing of a file, but what is listed here", () => {
    const { spreads, raw } = look(source("evals-ops.ts"));
    expect(raw).toEqual([
      // One of two words, asked for first; and the ids of sessions, each by its shape.
      'annotations: verdict: row["verdict"] === "pass" || row["verdict"] === "fail" ? row["verdict"] : null',
      'evalCoverage: sessions: (Array.isArray(gap["sessions"]) ? gap["sessions"] : []).filter( (s): s is string => typeof s === "string" && SESSION_ID_SHAPE.test(s), )',
    ]);
    expect(spreads).toEqual([
      "annotateSample: (correction !== undefined ? { correction } : {})",
      "annotateSample: (correction !== undefined ? { correction } : {})",
      "annotateSample: (note !== undefined ? { comment: note } : {})",
      "annotateSample: (note !== undefined ? { note } : {})",
      "annotateSample: (sessionId !== undefined ? { sessionId } : {})",
      "annotations: base",
      "calibrationOwnerReason: (graders !== undefined ? { graders: calibrationG",
      "evalLaunch: plan.warnings",
      "evalMatrix: rootCells",
      "evalsSegments: rest",
      'experimentRecord: argv.map((word) => twinWord(word, "<name>"))',
      "experimentRecord: placeholders",
      "experiments: new Set( listNames(dir) .filter((n) => n.endsWit",
      "experiments: t.sources",
      "experiments: tallies.entries()",
      "graderCards: [...byInstrument.entries()].map(([key, v]) => { ",
      "graderCards: byInstrument.entries()",
      "graderCards: p",
      'graderCards: plugins.map((p) => ({ kind: "plugin" as const, .',
      "graderCards: v.datasets",
      "optimizeSegments: rest",
      "optimizerArtifacts: relative",
      "optimizerArtifacts: relative",
      "optimizerArtifacts: segments",
      "sentinel: SENTINEL_BASELINE",
      "trendSeries: (entry?.measuredCount === 0 ? { measured: false ",
      'trendSeries: field("costUsd", p.costUsd)',
      'trendSeries: field("flakyCount", p.flakyCount)',
      'trendSeries: field("p95LatencyMs", p.p95LatencyMs)',
      'trendSeries: field("partial", p.partial)',
      'trendSeries: field("pinned", p.pinned)',
    ]);
  });

  test("and the fields they are made of are each named", () => {
    const { spreads, raw } = look(source("evals-fields.ts"));
    // Where in the spec a proposed change goes, each part a text.
    expect(raw).toEqual([
      'specPatchOf: path: path.filter((segment): segment is string => typeof segment === "string")',
    ]);
    const named = spreads.filter((each) => / field\(/.test(each));
    expect(named.length).toBeGreaterThan(40);
    expect(spreads.filter((each) => !named.includes(each))).toEqual([
      // A row `runRowsOf` made, and the two lists of a run's fields.
      "cellSummaryOf: row",
      "runRowOf: RUN_MAY_HOLD",
      "runRowOf: RUN_NEEDS",
    ]);
  });
});

describe("the guard", () => {
  const madeUp = (body: string): Look =>
    look(
      `export const madeUpRead = (ctx) => {\n  const runs = runIndex(ctx);\n${body}\n};\nconst other = 1;\n`,
    );

  test("sees a spread, whatever is around it", () => {
    expect(madeUp("  return { ...found(null), ...entry };").spreads).toEqual(["madeUpRead: entry"]);
    expect(madeUp("  return points.map((p) => ({ ...p, a: 1 }));").spreads).toEqual([
      "madeUpRead: p",
    ]);
    expect(madeUp("  return [...absent(a), ...lines];").spreads).toEqual(["madeUpRead: lines"]);
  });

  test("sees a parsed value handed on by name", () => {
    for (const bound of [
      'asObject(readJson(ctx, ["a"]))',
      'readJson(ctx, ["a"])',
      "runs[0] ?? null",
      "runs.find((r) => r.runId === id)",
      'hasDir ? readJson(ctx, ["a"]) : undefined',
      'asObject(asObject(readJson(ctx, ["a"]))?.["best"])',
      'readJson(ctx, ["a"])["rows"].map((r) => asObject(r)).find((r) => r !== undefined)',
      "readJsonlCapped(path, 5).objects",
      "(readJsonAt(path) as Report)",
    ]) {
      expect(madeUp(`  const report = ${bound};\n  return { report };`).raw).toEqual([
        "madeUpRead: report",
      ]);
      expect(madeUp(`  const r = ${bound};\n  return { report: r ?? null };`).raw).toEqual([
        "madeUpRead: report: r ?? null",
      ]);
    }
  });

  test("sees a part of a file taken out of it, on a list, or assigned", () => {
    const file = '  const file = asObject(readJson(ctx, ["a"]));\n';
    const loop = "  for (const line of readJsonlCapped(path, 5).objects) ";
    for (const [body, seen] of [
      [
        `${file}  return { best: asObject(file?.["best"]) ?? null };`,
        'best: asObject(file?.["best"]) ?? null',
      ],
      [`${file}  return { best: ok ? file["best"] : null };`, 'best: ok ? file["best"] : null'],
      [`${file}  const { best } = file;\n  return { best };`, "best"],
      [`${file}  return file.gaps.map((gap) => ({ all: gap }));`, "all: gap"],
      [`${loop}rows.push(line);`, "rows.push(line)"],
      [`${loop}rows.push({ by: line["by"] });`, 'by: line["by"]'],
      [`${file}  return Object.assign({}, file);`, "Object.assign({}, file)"],
    ] as const) {
      expect(madeUp(body).raw).toEqual([`madeUpRead: ${seen}`]);
    }
    const typed = `${file}  return { n: file["n"].length, ok: file["ok"] === true, by: nameOf(file["by"]) };`;
    expect(madeUp(typed).raw).toEqual([]);
  });

  test("sees a reader's answer as a property, and not one a picker is given", () => {
    expect(madeUp("  return { state: readJson(ctx, path) ?? null };").raw).toEqual([
      "madeUpRead: state: readJson(ctx, path) ?? null",
    ]);
    const picked = "  const file = readJson(ctx, path);\n  return { state: stateOf(file) };";
    expect(madeUp(picked)).toEqual({ spreads: [], raw: [] });
    expect(madeUp("  return { state: stateOf(readJson(ctx, path)) };").raw).toEqual([]);
  });
});
