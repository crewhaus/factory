/**
 * Where Home puts a receipt into an answer, and who reads the computer's name in it. In the
 * versioned API a receipt has two places, every operation keeps to them, and what stands
 * anywhere else is not touched. Outside it, the server's own sources are read: each place that
 * puts a receipt anywhere calls `receiptFor` there, or is on the short list of places that
 * put it into no answer.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, sep } from "node:path";
import { OPERATIONS } from "@crewhaus/control-contract";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import ts from "typescript";
import type { RequestAccess } from "../access";
import { HOME_COMPUTER, bodyFor, hostNameFor, receiptFor } from "./host-name";

const access = (manages: boolean) =>
  ({
    authorize: (permission: string) => ({
      allow: manages && permission === "home.settings.manage",
    }),
  }) as unknown as RequestAccess;
const receipt = (host: string) => ({
  id: "cmd_01m76e6f05hp514w9j4v3qymkt",
  executor: { pid: 1, startedAt: "2026-12-28T00:00:00.000Z", host, head: "server" },
});

type Node = Readonly<Record<string, unknown>>;
const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null;

/** Every path at which `schema` holds a command receipt. */
function receiptPaths(schema: unknown): string[] {
  const found = new Set<string>();
  const walk = (node: unknown, path: string, open: readonly unknown[]): void => {
    if (!isNode(node) || open.includes(node)) return;
    if (node === (SCHEMAS.commandReceipt as unknown)) {
      found.add(path);
      return;
    }
    const def = isNode(node["_def"]) ? node["_def"] : {};
    const within = [...open, node];
    const shape = typeof def["shape"] === "function" ? def["shape"]() : def["shape"];
    if (isNode(shape)) {
      for (const [name, field] of Object.entries(shape)) walk(field, `${path}.${name}`, within);
    }
    walk(def["type"], `${path}[]`, within);
    walk(def["valueType"], `${path}{}`, within);
    for (const part of ["innerType", "schema", "left", "right", "in", "out"]) {
      walk(def[part], path, within);
    }
    const options = def["options"];
    for (const one of Array.isArray(options) ? options : []) walk(one, path, within);
  };
  walk(schema, "", []);
  return [...found];
}

describe("where an answer holds a receipt", () => {
  test("under `receipt`, but for the two operations that answer receipts themselves", () => {
    const places = new Map<string, string[]>();
    for (const op of OPERATIONS) {
      for (const path of receiptPaths(
        (SCHEMAS as Readonly<Record<string, unknown>>)[op.response],
      )) {
        places.set(path, [...(places.get(path) ?? []), op.id]);
      }
    }
    expect(places.get(".receipt")?.length).toBeGreaterThan(100);
    places.delete(".receipt");
    expect(Object.fromEntries(places)).toEqual({
      "": ["commands.get"],
      ".items[]": ["commands.list"],
    });
  });

  test("there, and in a refusal's details, it is the caller's to read; the rest is as given", () => {
    const host = hostname();
    const beside = { input: { executor: { host } }, items: [{ receipt: receipt(host) }] };
    const answer = { ...beside, receipt: receipt(host) };
    const refusal = { error: { code: "conflict", current: beside, details: answer } };
    const shown = { ...beside, receipt: receipt(HOME_COMPUTER) };
    for (const reader of [access(false), undefined]) {
      expect(bodyFor(answer, reader)).toEqual(shown);
      expect(bodyFor(refusal, reader)).toEqual({ error: { ...refusal.error, details: shown } });
    }
    expect(bodyFor(answer, access(true))).toEqual(answer);
    expect(bodyFor(refusal, access(true))).toEqual(refusal);
    for (const other of ["text", null, [receipt(host)], { receipt: "cmd_1" }, { receipt: null }]) {
      expect(bodyFor(other, undefined)).toEqual(other);
    }
  });
});

test("a receipt that names no computer is given as it is, and who may read the name", () => {
  const plain = { id: "cmd_1" } as { id: string; executor?: { host: string } };
  expect(receiptFor(plain, undefined)).toBe(plain);
  expect(hostNameFor(access(true))).toBe(hostname());
  expect(hostNameFor(access(false))).toBeUndefined();
  expect(hostNameFor(undefined)).toBeUndefined();
});

// ---------------------------------------------------------------------------
// The server's sources
// ---------------------------------------------------------------------------

const SRC = dirname(import.meta.dir);

const parsed = (source: string): ts.SourceFile =>
  ts.createSourceFile("source.ts", source, ts.ScriptTarget.Latest, true);

/** Every source of the server but its tests, by its path under `src`. */
const FILES = (readdirSync(SRC, { recursive: true }) as string[])
  .map((path) => path.split(sep).join("/"))
  .filter((path) => /\.ts$/.test(path) && !/\.test\.ts$|\.type-check\.ts$|__test__\//.test(path))
  .sort()
  .map((path) => [path, parsed(readFileSync(join(SRC, path), "utf8"))] as const);

/** The functions and hooks that say they answer a command's receipt itself, by name. */
const GIVES = new Set<string>();
for (const [, file] of FILES) {
  const walk = (node: ts.Node): void => {
    const made = ts.isPropertySignature(node) ? node.type : node;
    if (
      made !== undefined &&
      ts.isFunctionLike(made) &&
      /^(?:Promise<)?CommandReceipt\b/.test(made.type?.getText() ?? "")
    ) {
      const named = ts.isArrowFunction(made) ? made.parent : node;
      const name = (named as { readonly name?: ts.Node }).name?.getText();
      if (name !== undefined) GIVES.add(name);
    }
    ts.forEachChild(node, walk);
  };
  walk(file);
}

/** The calls that make an answer, or its text. */
const ANSWERS = /^(?:json|answered|errResponse|refuse|HttpError|Response|JSON\.stringify)$/;

/** A receipt by its name; one in capitals is a list of words. */
const NAMED = /(?:^r|R)eceipts?$/;

/** What masks an answer and leaves its shape: the one function, and the masks it ends with. */
const MASKS = /^(?:homeAnswer|maskDeep)$/;

/** Whether an expression is a receipt as Home keeps it: something of that name, whole. */
function isRaw(node: ts.Node | undefined): boolean {
  if (node === undefined) return false;
  if (ts.isIdentifier(node)) return NAMED.test(node.text);
  if (ts.isPropertyAccessExpression(node)) return isRaw(node.name);
  if (ts.isElementAccessExpression(node)) {
    const name = node.argumentExpression;
    return ts.isStringLiteral(name) ? NAMED.test(name.text) : isRaw(node.expression);
  }
  if (ts.isConditionalExpression(node)) return isRaw(node.whenTrue) || isRaw(node.whenFalse);
  if (ts.isBinaryExpression(node)) {
    const kind = node.operatorToken.kind;
    if (kind === ts.SyntaxKind.AmpersandAmpersandToken) return isRaw(node.right);
    const either =
      kind === ts.SyntaxKind.BarBarToken || kind === ts.SyntaxKind.QuestionQuestionToken;
    return either && (isRaw(node.left) || isRaw(node.right));
  }
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAwaitExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node)
  ) {
    return isRaw(node.expression);
  }
  if (ts.isSpreadElement(node)) return isRaw(node.expression);
  if (!ts.isCallExpression(node)) return false;
  const called = node.expression.getText();
  // `homeAnswer(receipt, scrub)`: masked, and still as Home keeps it.
  return MASKS.test(called) ? isRaw(node.arguments[0]) : GIVES.has(called.replace(/^.*\./s, ""));
}

/** Whether `receiptFor` made the value, masked or not. */
function isShown(node: ts.Node): boolean {
  if (!ts.isCallExpression(node)) return false;
  const name = node.expression.getText();
  if (name === "receiptFor") return true;
  const first = node.arguments[0];
  return MASKS.test(name) && first !== undefined && isShown(first);
}

/** Whether a field named for a receipt holds more than its id, its count or a word. */
function isMade({ name, initializer: value }: ts.PropertyAssignment): boolean {
  if (!NAMED.test(name.getText())) return false;
  const leaf = ts.isPropertyAccessExpression(value) ? value.name.text : "";
  return !ts.isStringLiteral(value) && !["id", "length"].includes(leaf);
}

type Place = { readonly text: string; readonly name?: string; readonly shown: boolean };

/**
 * Each place in a source where a receipt goes into an object, a list, or an answer, is handed
 * back by a function, or gets another name.
 */
function placesIn(file: ts.SourceFile): Place[] {
  const places: Place[] = [];
  const note = (node: ts.Node, shown: boolean, name?: string): void => {
    const text = node.getText().replace(/\s+/g, " ");
    places.push({ text, shown, ...(name === undefined ? {} : { name }) });
  };
  const walk = (node: ts.Node): void => {
    if (ts.isShorthandPropertyAssignment(node)) {
      if (isRaw(node.name)) note(node, false, node.name.text);
    } else if (ts.isPropertyAssignment(node)) {
      const shown = isShown(node.initializer);
      if (shown || isRaw(node.initializer) || isMade(node)) {
        note(node, shown, node.name.getText());
      }
    } else if (ts.isSpreadAssignment(node)) {
      if (isRaw(node.expression)) note(node, false);
    } else if (ts.isArrayLiteralExpression(node)) {
      if (node.elements.some(isRaw)) note(node, false);
    } else if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      if (ANSWERS.test(node.expression.getText()) && node.arguments?.some(isRaw)) note(node, false);
    } else if (ts.isVariableDeclaration(node)) {
      if (isRaw(node.initializer) && !isRaw(node.name)) note(node, false);
    } else if (ts.isBinaryExpression(node)) {
      const set = node.operatorToken.kind === ts.SyntaxKind.EqualsToken;
      if (set && !ts.isIdentifier(node.left) && isRaw(node.right)) note(node, false);
    } else if (ts.isReturnStatement(node)) {
      if (isRaw(node.expression)) note(node, false);
    } else if (ts.isArrowFunction(node)) {
      if (isRaw(node.body)) note(node, false);
    }
    ts.forEachChild(node, walk);
  };
  walk(file);
  return places;
}

/**
 * Outside the versioned API, the places that hold a receipt as Home keeps it, each read by a
 * person: none of them is an answer.
 */
const NO_ANSWER: Readonly<Record<string, string>> = {
  "ingress.ts: value: receipt": "what the inbound record's command hands to its caller",
  "ingress.ts: winner = answer.receipt": "read to tell whether a delivery is a duplicate",
  "ingress.ts: receipt": "the delivery that the work is done for",
  "route-table.ts: receipt": "where a route's receipt is written, a word of the table",
  "security-ops.ts: receipts": "an agent's own payments, no command's receipt",
  "server.ts: return answer.ok ? answer.receipt : undefined;":
    "handed to the sign-in routes, which put it into the answer",
  "sign-in-routes.ts: return await extras.onInviteAccepted({ principal });":
    "handed to the two answers to someone who joins, which put it in",
  "server.ts: receipt": "the operator control that a deadline applies",
};

const sources = FILES.map(([path, file]) => [path, placesIn(file)] as const);

describe("where the server's sources put a receipt", () => {
  test("outside the versioned API through `receiptFor`, or into no answer", () => {
    const outside = sources
      .filter(([path]) => !path.startsWith("v1/"))
      .flatMap(([path, places]) => places.map((place) => ({ path, ...place })));
    const shown = outside.filter((one) => one.shown).map((one) => one.path);
    expect(shown).toEqual(["receipts.ts", "receipts.ts", "sign-in-routes.ts", "sign-in-routes.ts"]);
    const raw = outside.filter((one) => !one.shown).map((one) => `${one.path}: ${one.text}`);
    // Each of the list is there once: one that is gone leaves it, and a second one is read.
    expect(raw.sort()).toEqual(Object.keys(NO_ANSWER).sort());
  });

  test("in the versioned API as `receipt`, where its exit and `invoke` read it", () => {
    const inside = sources.filter(([path]) => path.startsWith("v1/") && path !== "v1/host-name.ts");
    const fields = inside.flatMap(([path, places]) =>
      places.flatMap(({ name, text, shown }) =>
        name === undefined ? [] : [{ path, name, text, shown }],
      ),
    );
    expect(fields.filter((one) => one.name === "receipt").length).toBeGreaterThan(30);
    expect(fields.filter((one) => one.name !== "receipt" && !one.shown)).toEqual([]);
    // The one operation that answers a receipt as its whole body. Its list maps each through it.
    expect(fields.filter((one) => one.shown).map((one) => one.path)).toEqual(["v1/commands.ts"]);
  });

  test("a receipt put in as Home keeps it is found, however it is written", () => {
    expect([...GIVES]).toEqual(expect.arrayContaining(["noteAccepted", "onInviteAccepted"]));
    for (const source of [
      "answered({ ok: true, ...(receipt !== undefined ? { receipt } : {}) })",
      "answered({ receipt: await noteAccepted(extras, who) ?? answer.receipt })",
      "answered({ receipt: await extras.onInviteAccepted({ principal }) })",
      "const joined = await noteAccepted(extras, who); answered({ joined })",
      "json({ command: answer.receipt })",
      "json({ ...answer.receipt })",
      "json(answer.receipt, 200)",
      "json({ receipt: maskDeep(receipt, scrub) })",
      "json({ items: [first.receipt] })",
      "new Response(JSON.stringify(receipt))",
      'json({ done: answer["receipt"] })',
      "const done = answer.receipt; json({ done })",
      "body.receipt = submitted.receipt",
      "const answerOf = () => submitted.receipt!",
      "function f() { return (submitted.receipt as Row) }",
    ]) {
      expect([source, placesIn(parsed(source)).some((one) => !one.shown)]).toEqual([source, true]);
    }
    for (const source of [
      "answered({ ...(receipt !== undefined ? { receipt: receiptFor(receipt, who) } : {}) })",
      "json({ receipt: maskDeep(receiptFor(answer.receipt, who), scrub) })",
      "json({ ok: true, receipt: receipt.id })",
      "if (receipt === undefined) return undefined",
    ]) {
      expect([source, placesIn(parsed(source)).filter((one) => !one.shown)]).toEqual([source, []]);
    }
  });
});
