/**
 * Whoever parses YAML says what is wrong with a text in fixed words (`yamlFaultWords` of
 * `@crewhaus/errors`). The parser's own message quotes the text, and a page or a log may show what an
 * error says.
 *
 * The guard reads every non-test source that parses YAML. A `catch` around a parse may give what it
 * caught to `yamlFaultWords` or ask its class, and nothing else. The message of an entry of a
 * document's `errors` is read nowhere. `parse` throws, and so does whatever makes the values or the text of
 * a parsed document (`toJS`, `toString`), of an alias that nothing answers to. One of these with no `catch`
 * of its file around it is listed below, with why its text is known to be YAML. `parseDocument` throws
 * nothing.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { isTestOnly } from "./test-only";

const ROOT = path.dirname(import.meta.dir);

/** How many of these in a file have no `catch` around them. Their text is known to be YAML. */
const UNCAUGHT: Readonly<Record<string, number>> = {
  // `parseSpec` accepted the text.
  "apps/cli/src/eval-provability.ts": 1,
  "apps/cli/src/hoist-models.ts": 1,
  // CrewHaus's own templates.
  "packages/creation-engine/src/catalog.ts": 1,
  // `parseSpec` accepted the text, and only a plain setting is added to it.
  "packages/creation-engine/src/shapes.ts": 1,
};

const PARSES = new Set(["parse", "parseDocument", "parseAllDocuments"]);
/** What makes the values or the text of a parsed document. */
const MAKES = new Set(["toJS", "toJSON", "toString"]);

type Found = { readonly said: string[]; readonly uncaught: number; readonly parses: number };

function faultsOf(name: string, text: string): Found {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  // The names this file gives the package and its functions.
  const functions = new Map<string, string>();
  const modules = new Set<string>();
  for (const node of source.statements) {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) continue;
    if (node.moduleSpecifier.text !== "yaml") continue;
    const { name: whole, namedBindings } = node.importClause ?? {};
    if (whole !== undefined) modules.add(whole.text);
    if (namedBindings === undefined) continue;
    if (ts.isNamespaceImport(namedBindings)) modules.add(namedBindings.name.text);
    else {
      for (const one of namedBindings.elements) {
        functions.set(one.name.text, (one.propertyName ?? one.name).text);
      }
    }
  }
  const parsed = (node: ts.Node): string | undefined => {
    if (!ts.isCallExpression(node)) return undefined;
    const { expression } = node;
    if (ts.isIdentifier(expression)) {
      const real = functions.get(expression.text);
      return real !== undefined && PARSES.has(real) ? real : undefined;
    }
    if (!ts.isPropertyAccessExpression(expression)) return undefined;
    const of = expression.expression.getText(source);
    const isOurs = modules.has(of) || of === "Bun.YAML";
    return isOurs && PARSES.has(expression.name.text) ? expression.name.text : undefined;
  };

  // The names a parsed document has in this file: it is given one, or its type says so.
  const documents = new Set<string>();
  const isDocument = (node: ts.Node | undefined): boolean =>
    node !== undefined && /^parse(?:All)?Documents?$/.test(parsed(node) ?? "");
  const isDocumentType = (type: ts.TypeNode | undefined): boolean =>
    type !== undefined &&
    [...functions].some(
      ([name, real]) =>
        /^(?:Document|parse(?:All)?Documents?)$/.test(real) &&
        new RegExp(`\\b${name}\\b`).test(type.getText(source)),
    );
  const nameDocuments = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isPropertySignature(node)) {
      const { parent } = node.parent;
      const isEach =
        parent !== undefined && ts.isForOfStatement(parent) && isDocument(parent.expression);
      const isMade = !ts.isPropertySignature(node) && isDocument(node.initializer);
      if (isMade || isEach || isDocumentType(node.type)) documents.add(node.name.getText(source));
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      isDocument(node.right)
    ) {
      documents.add(node.left.getText(source));
    }
    ts.forEachChild(node, nameDocuments);
  };
  nameDocuments(source);
  const isNamed = (node: ts.Node | undefined): boolean =>
    node !== undefined &&
    (isDocument(node) ||
      documents.has(ts.isPropertyAccessExpression(node) ? node.name.text : node.getText(source)));
  /** Whether a node makes the values or the text of a parsed document. */
  const makes = (node: ts.Node): boolean => {
    if (ts.isTemplateSpan(node)) return isNamed(node.expression);
    if (!ts.isCallExpression(node)) return false;
    const { expression } = node;
    if (ts.isIdentifier(expression))
      return expression.text === "String" && isNamed(node.arguments[0]);
    return (
      ts.isPropertyAccessExpression(expression) &&
      MAKES.has(expression.name.text) &&
      isNamed(expression.expression)
    );
  };

  const said: string[] = [];
  let uncaught = 0;
  let parses = 0;
  // The parses, and what else may throw the parser's error.
  let asked = 0;
  const lineOf = (node: ts.Node): string =>
    `${name}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
  const checkCatch = (clause: ts.CatchClause): void => {
    const caught = clause.variableDeclaration?.name;
    if (caught === undefined) return;
    if (!ts.isIdentifier(caught)) {
      said.push(`${lineOf(clause)} takes the error apart`);
      return;
    }
    const look = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node.text === caught.text) {
        const { parent } = node;
        // `yamlFaultWords(doc.errors[0] ?? err)` asks it too.
        const isOther =
          ts.isBinaryExpression(parent) &&
          parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken;
        const call = isOther ? parent.parent : parent;
        const isAsked =
          ts.isCallExpression(call) && call.expression.getText(source) === "yamlFaultWords";
        const isClass =
          ts.isBinaryExpression(parent) &&
          parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword;
        const isRethrown = ts.isThrowStatement(parent);
        if (!isAsked && !isClass && !isRethrown) said.push(`${lineOf(node)} hands on the error`);
        if (isRethrown) uncaught += 1;
      }
      ts.forEachChild(node, look);
    };
    look(clause.block);
  };
  const walk = (node: ts.Node, isCaught: boolean): void => {
    if (ts.isTryStatement(node) && node.catchClause !== undefined) {
      const before = asked;
      walk(node.tryBlock, true);
      if (asked > before) checkCatch(node.catchClause);
      walk(node.catchClause, isCaught);
      if (node.finallyBlock !== undefined) walk(node.finallyBlock, isCaught);
      return;
    }
    if (parsed(node) !== undefined) {
      parses += 1;
      asked += 1;
      if (!isCaught && parsed(node) === "parse") uncaught += 1;
    }
    if (makes(node)) {
      asked += 1;
      if (!isCaught) uncaught += 1;
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "message" &&
      /\.errors\b/.test(node.expression.getText(source)) &&
      functions.size + modules.size > 0
    ) {
      said.push(`${lineOf(node)} reads the message of a document's error`);
    }
    // What is called later runs outside the `try` it is written in.
    const isLater = ts.isFunctionLike(node);
    ts.forEachChild(node, (child) => walk(child, isCaught && !isLater));
  };
  walk(source, false);
  return { said, uncaught, parses };
}

function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!["node_modules", "dist", "__fixtures__", "__test__"].includes(entry.name))
        yield* sources(at);
    } else if (/\.(?:ts|tsx|mts)$/.test(entry.name) && !isTestOnly(at)) yield at;
  }
}

describe("what the YAML parser says of a text is never handed on", () => {
  test("no catch of a parse, and no reader of a document's errors, repeats it", () => {
    const said: string[] = [];
    const uncaught: Record<string, number> = {};
    let files = 0;
    for (const top of ["packages", "apps"]) {
      for (const { name } of readdirSync(path.join(ROOT, top), { withFileTypes: true })) {
        const src = path.join(ROOT, top, name, "src");
        let list: string[];
        try {
          list = [...sources(src)];
        } catch {
          continue;
        }
        for (const file of list) {
          const text = readFileSync(file, "utf8");
          if (!/["']yaml["']|Bun\.YAML/.test(text)) continue;
          const at = path.relative(ROOT, file).split(path.sep).join("/");
          const found = faultsOf(at, text);
          if (found.parses > 0) files += 1;
          said.push(...found.said);
          if (found.uncaught > 0) uncaught[at] = found.uncaught;
        }
      }
    }
    expect(said).toEqual([]);
    expect(uncaught).toEqual({ ...UNCAUGHT });
    expect(files).toBeGreaterThan(25);
  }, 60_000);

  test("the guard sees each way to hand it on", () => {
    const parses = 'import { type Document as Doc, parse as read, parseDocument } from "yaml";\n';
    for (const body of [
      "try { read(t); } catch (err) { throw new Error(err.message); }",
      "try { read(t); } catch (err) { throw new Error((err as Error).message); }",
      "try { read(t); } catch (err) { throw new Error(`${err}`); }",
      "try { read(t); } catch (err) { throw new Error('no', { cause: err }); }",
      "try { read(t); } catch ({ message }) { throw new Error(message); }",
      "try { if (a) { parseDocument(t).toJS(); } } catch (err) { log(String(err)); }",
      "const doc = parseDocument(t); if (doc.errors[0]) say(doc.errors[0]?.message);",
      "say(parseDocument(t).errors.map((e) => e).at(0).message);",
      "const doc = parseDocument(t); try { say(doc.toString()); } catch (err) { say(err.message); }",
    ]) {
      expect([body, faultsOf("a.ts", parses + body).said.length]).toEqual([body, 1]);
    }
    for (const body of [
      "read(t);",
      "try { x(); } catch (err) { read(t); }",
      "try { later(() => read(t)); } catch { }",
      "try { read(t); } catch (err) { throw err; }",
      "parseDocument(t).toJS();",
      "const doc = parseDocument(t); say(doc.toString());",
      "let doc; try { doc = parseDocument(t); } catch { } say(doc.toJSON());",
      "function f(doc: ReturnType<typeof parseDocument>) { return doc.toJS(); }",
      "function f(doc: Doc) { return `${doc}`; }",
      "type Ctx = { doc: Doc }; const f = (ctx: Ctx) => String(ctx.doc);",
    ]) {
      expect([body, faultsOf("a.ts", parses + body).uncaught]).toEqual([body, 1]);
    }
    // What has the same names and is no document.
    expect(faultsOf("a.ts", `${parses}say(url.toString(), when.toJSON());`).uncaught).toBe(0);
    for (const asked of ["err", "doc.errors[0] ?? err"]) {
      const good = `try { read(t); } catch (err) { say(yamlFaultWords(${asked})); }`;
      expect(faultsOf("a.ts", parses + good)).toEqual({ said: [], uncaught: 0, parses: 1 });
    }
  });
});
