/**
 * Every call that compiles or lowers a spec says which file the spec was read from, or is
 * listed here with why it does not need to.
 *
 * Under an agreement, a harness asks its owner before a tool changes the harness's own setup:
 * the spec under whatever name it has, and each file the spec names, where it lands. The
 * compiler can only write those rules for the file it is told about (`specFile`), so an entry
 * point that runs the harness's agent or builds its bundle passes the path.
 *
 * The guard reads the syntax of every non-test source under `packages/` and `apps/`. It
 * follows `lower`, `lowerWithWarnings`, `compile` and `compileDraft` from
 * `@crewhaus/compiler` and `@crewhaus/compile-service`, through a static or dynamic import,
 * an alias, a namespace and, inside those two packages, a relative import; and the wrappers
 * that take a `specFile` themselves, by name. A call passes when its options hold a
 * `specFile`; any other one, and one of these functions handed on as a value, needs an entry
 * in {@link LISTED}, keyed by file and enclosing function and never by line.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { isTestOnly } from "../../../scripts/test-only";

const ROOT = path.resolve(import.meta.dir, "../../..");

/** Followed from an import of the two packages: other packages have a `lower` or `compile` too. */
const IMPORTED = new Set(["lower", "lowerWithWarnings", "compile", "compileDraft"]);
/** Counted by name in any file: no other function has one of these names. */
const BY_NAME = new Set([
  "lowerWithWarnings",
  "compileDraft",
  "previewAgreement",
  "cliIr",
  "policyRevisionOfText",
  "prepareBridgedCandidate",
]);
/** The wrappers whose second argument is the path itself, not options that hold it. */
const TAKES_PATH = new Set(["cliIr", "policyRevisionOfText"]);
const PACKAGES = /^@crewhaus\/(?:compiler|compile-service)(?:\/|$)/;
const OWN_SOURCE = /^packages\/(?:compiler|compile-service)\/src\//;

type Edit = { readonly start: number; readonly end: number; readonly text: string };
type Call = {
  readonly file: string;
  /** The enclosing functions, and the names they are kept under, outermost first. */
  readonly fn: string;
  /** The function called, with ` as a value` when it is handed on and not called. */
  readonly callee: string;
  readonly line: number;
  /** What to rewrite to take `specFile` out of the call; empty when it passes none. */
  readonly passes: readonly Edit[];
};

function unwrap(node: ts.Expression): ts.Expression {
  let at = node;
  while (
    ts.isParenthesizedExpression(at) ||
    ts.isAsExpression(at) ||
    ts.isSatisfiesExpression(at) ||
    ts.isNonNullExpression(at) ||
    ts.isAwaitExpression(at)
  ) {
    at = at.expression;
  }
  return at;
}

/** Whether `node` names no file: `undefined`, `null`, or a text that is no absolute path. */
const isAbsent = (node: ts.Expression): boolean => {
  const at = unwrap(node);
  if (ts.isStringLiteralLike(at)) return !path.isAbsolute(at.text);
  return (
    (ts.isIdentifier(at) && at.text === "undefined") ||
    at.kind === ts.SyntaxKind.NullKeyword ||
    ts.isVoidExpression(at)
  );
};

/** The `const` named `name` in the function `from` sits in, when it has one. */
function constIn(from: ts.Node, name: string): ts.Expression | undefined {
  let scope: ts.Node = from;
  while (!ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
  let found: ts.Expression | undefined;
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name &&
      node.initializer !== undefined &&
      (node.parent.flags & ts.NodeFlags.Const) !== 0
    ) {
      found = node.initializer;
    }
    ts.forEachChild(node, visit);
  };
  visit(scope);
  return found;
}

/** The edits that take `specFile` out of the options `node`; empty when it holds none. */
function specFileIn(node: ts.Expression, depth = 0): Edit[] {
  if (depth > 5) return [];
  const at = unwrap(node);
  if (ts.isObjectLiteralExpression(at)) {
    let held: Edit[] = [];
    for (const property of at.properties) {
      if (ts.isSpreadAssignment(property)) {
        const spread = specFileIn(property.expression, depth + 1);
        if (spread.length > 0) held = [...held, ...spread];
        continue;
      }
      if (property.name === undefined || !("text" in property.name)) continue;
      if (property.name.text !== "specFile") continue;
      // A later `specFile: undefined` takes an earlier one back.
      held =
        ts.isPropertyAssignment(property) && isAbsent(property.initializer)
          ? []
          : [...held, { start: property.getStart(), end: property.end, text: "removed: 0" }];
    }
    return held;
  }
  if (ts.isConditionalExpression(at)) {
    return [...specFileIn(at.whenTrue, depth + 1), ...specFileIn(at.whenFalse, depth + 1)];
  }
  if (ts.isIdentifier(at)) {
    const held = constIn(at, at.text);
    return held === undefined ? [] : specFileIn(held, depth + 1);
  }
  return [];
}

/** The functions around `node`, each by its own name or the name it is kept under. */
function enclosing(node: ts.Node): string {
  const names: string[] = [];
  let inFunction = false;
  for (let at: ts.Node = node; !ts.isSourceFile(at); at = at.parent) {
    const named = at as { readonly name?: ts.Node };
    const name = named.name !== undefined && "text" in named.name ? named.name.text : undefined;
    if (ts.isFunctionLike(at)) {
      inFunction = true;
      if (typeof name === "string") names.unshift(name);
    } else if (
      inFunction &&
      typeof name === "string" &&
      (ts.isVariableDeclaration(at) || ts.isPropertyAssignment(at) || ts.isClassDeclaration(at))
    ) {
      names.unshift(name);
    }
  }
  return names.join(".") || "<module>";
}

/** Whether a module specifier in `file` leads to one of the two packages. */
function leadsThere(file: string, specifier: string): boolean {
  if (PACKAGES.test(specifier)) return true;
  if (!specifier.startsWith(".")) return false;
  return OWN_SOURCE.test(path.posix.join(path.posix.dirname(file), specifier));
}

/** Every call of a tracked function in one source, and every tracked function used as a value. */
function collectCalls(file: string, source: string): Call[] {
  const own = OWN_SOURCE.test(file);
  const names =
    own ||
    /@crewhaus\/(?:compiler|compile-service)\b|compiler\/src|compile-service\/src/.test(source);
  if (!names && ![...BY_NAME].some((name) => source.includes(name))) return [];
  if (![...IMPORTED, ...BY_NAME].some((name) => source.includes(name))) {
    return [];
  }
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);

  // The local name of each tracked function this file imports or declares, and the names that
  // hold a whole module.
  const bound = new Map<string, string>();
  const modules = new Set<string>();
  const importOf = (node: ts.Expression | undefined): boolean => {
    if (node === undefined) return false;
    const at = unwrap(node);
    if (ts.isIdentifier(at)) return modules.has(at.text);
    const [first] = ts.isCallExpression(at) ? at.arguments : [];
    return (
      ts.isCallExpression(at) &&
      (at.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(at.expression) && at.expression.text === "require")) &&
      first !== undefined &&
      ts.isStringLiteralLike(first) &&
      leadsThere(file, first.text)
    );
  };
  const take = (pattern: ts.ObjectBindingPattern): void => {
    for (const one of pattern.elements) {
      const from = one.propertyName ?? one.name;
      if (!ts.isIdentifier(from) || !ts.isIdentifier(one.name)) continue;
      if (IMPORTED.has(from.text) || BY_NAME.has(from.text)) bound.set(one.name.text, from.text);
    }
  };
  const bind = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const bindings = node.importClause?.namedBindings;
      const there = leadsThere(file, node.moduleSpecifier.text);
      if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
        if (there) modules.add(bindings.name.text);
      } else if (bindings !== undefined) {
        for (const one of bindings.elements) {
          const name = (one.propertyName ?? one.name).text;
          if (BY_NAME.has(name) || (there && IMPORTED.has(name))) bound.set(one.name.text, name);
        }
      }
    } else if (ts.isVariableDeclaration(node) && importOf(node.initializer)) {
      if (ts.isIdentifier(node.name)) modules.add(node.name.text);
      else if (ts.isObjectBindingPattern(node.name)) take(node.name);
    } else if (ts.isVariableDeclaration(node) && ts.isArrayBindingPattern(node.name)) {
      // `const [{ lower }, …] = await Promise.all([import("…"), …])`.
      const all = node.initializer === undefined ? undefined : unwrap(node.initializer);
      const list = all !== undefined && ts.isCallExpression(all) ? all.arguments[0] : undefined;
      if (list !== undefined && ts.isArrayLiteralExpression(list)) {
        for (const [i, one] of node.name.elements.entries()) {
          if (!ts.isBindingElement(one) || !importOf(list.elements[i])) continue;
          if (ts.isIdentifier(one.name)) modules.add(one.name.text);
          else if (ts.isObjectBindingPattern(one.name)) take(one.name);
        }
      }
    } else if (
      ts.isBinaryExpression(node) &&
      ts.isIdentifier(node.left) &&
      ASSIGNS.has(node.operatorToken.kind) &&
      importOf(node.right)
    ) {
      // `mod ??= await import("…")`.
      modules.add(node.left.text);
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "then" &&
      importOf(node.expression.expression)
    ) {
      // `import("…").then(({ lower }) => …)`.
      const [then] = node.arguments;
      const given = then !== undefined && ts.isFunctionLike(then) ? then.parameters[0] : undefined;
      if (given !== undefined && ts.isIdentifier(given.name)) modules.add(given.name.text);
      else if (given !== undefined && ts.isObjectBindingPattern(given.name)) take(given.name);
    } else if (ts.isFunctionDeclaration(node) && ts.isSourceFile(node.parent)) {
      const name = node.name?.text;
      if (name !== undefined && (BY_NAME.has(name) || (own && IMPORTED.has(name)))) {
        bound.set(name, name);
      }
    }
    ts.forEachChild(node, bind);
  };
  // Twice, so that a name bound below the function that reads it is known there too.
  bind(tree);
  bind(tree);

  const calls: Call[] = [];
  const add = (node: ts.Node, callee: string, passes: readonly Edit[]): void => {
    const line = tree.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    calls.push({ file, fn: enclosing(node), callee, line, passes });
  };
  /** The tracked function `node` names: a bound name, or a property in a file that names a package. */
  const trackedBy = (node: ts.Expression): string | undefined => {
    const at = unwrap(node);
    if (ts.isIdentifier(at)) {
      return bound.get(at.text) ?? (BY_NAME.has(at.text) ? at.text : undefined);
    }
    const name = ts.isPropertyAccessExpression(at)
      ? at.name.text
      : ts.isElementAccessExpression(at) && ts.isStringLiteralLike(at.argumentExpression)
        ? at.argumentExpression.text
        : undefined;
    if (name === undefined) return undefined;
    return BY_NAME.has(name) || (names && IMPORTED.has(name)) ? name : undefined;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = trackedBy(node.expression);
      if (callee !== undefined) {
        const options = node.arguments[callee === "prepareBridgedCandidate" ? 0 : 1];
        let passes: Edit[] = [];
        if (options !== undefined) {
          passes = !TAKES_PATH.has(callee)
            ? specFileIn(options)
            : isAbsent(options)
              ? []
              : [{ start: options.getStart(), end: options.end, text: "undefined" }];
        }
        add(node, callee, passes);
        for (const argument of node.arguments) visit(argument);
        return;
      }
    }
    if (ts.isExportDeclaration(node)) {
      const from = node.moduleSpecifier;
      if (from !== undefined && ts.isStringLiteral(from) && !own && !node.isTypeOnly) {
        if (leadsThere(file, from.text) && node.exportClause === undefined) {
          add(node, "* as a value", []);
        } else if (node.exportClause !== undefined && ts.isNamedExports(node.exportClause)) {
          for (const one of node.exportClause.elements) {
            const name = (one.propertyName ?? one.name).text;
            if (BY_NAME.has(name) || (IMPORTED.has(name) && leadsThere(file, from.text))) {
              add(one, `${name} as a value`, []);
            }
          }
        }
      }
      return;
    }
    if (ts.isImportDeclaration(node) || ts.isTypeNode(node)) return;
    if (ts.isIdentifier(node) && modules.has(node.text) && !readsOne(node)) {
      add(node, "* as a value", []);
    }
    if (ts.isIdentifier(node) && bound.has(node.text)) {
      const parent = node.parent as ts.Node & { readonly name?: ts.Node };
      const isName = parent.name === node && !ts.isShorthandPropertyAssignment(parent);
      const isKey = ts.isBindingElement(parent) && parent.propertyName === node;
      if (!isName && !isKey) add(node, `${bound.get(node.text)} as a value`, []);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return calls;
}

const ASSIGNS = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
]);

/**
 * Whether a name that holds a whole module is only declared, assigned, or read for one named
 * thing here: anything else hands every function of the module on.
 */
function readsOne(node: ts.Identifier): boolean {
  let at: ts.Node = node;
  while (
    ts.isParenthesizedExpression(at.parent) ||
    ts.isAsExpression(at.parent) ||
    ts.isNonNullExpression(at.parent) ||
    ts.isAwaitExpression(at.parent)
  ) {
    at = at.parent;
  }
  const { parent } = at;
  if (ts.isPropertyAccessExpression(parent)) return true;
  if (ts.isElementAccessExpression(parent)) {
    return parent.expression === at && ts.isStringLiteralLike(parent.argumentExpression);
  }
  if (ts.isVariableDeclaration(parent)) return parent.name === at || !ts.isIdentifier(parent.name);
  if (ts.isBinaryExpression(parent)) {
    const kind = parent.operatorToken.kind;
    const compares =
      kind >= ts.SyntaxKind.EqualsEqualsToken && kind <= ts.SyntaxKind.ExclamationEqualsEqualsToken;
    return compares || (parent.left === at && ASSIGNS.has(kind));
  }
  // A parameter, a property's or a binding's own name.
  return (
    (parent as { readonly name?: ts.Node }).name === at && !ts.isShorthandPropertyAssignment(parent)
  );
}

/**
 * The functions of one source that take an optional `specFile` and hand it to a tracked call:
 * a caller that leaves it out says so nowhere, so each is tracked by name as well.
 */
function wrappersIn(file: string, source: string): string[] {
  const calls = collectCalls(file, source).filter((call) => call.passes.length > 0);
  if (calls.length === 0) return [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const held = (type: ts.TypeNode | undefined, depth = 0): boolean => {
    if (type === undefined || depth > 3) return false;
    if (ts.isIntersectionTypeNode(type)) return type.types.some((one) => held(one, depth + 1));
    if (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)) {
      const { text } = type.typeName;
      return tree.statements.some((one) =>
        ts.isTypeAliasDeclaration(one) && one.name.text === text
          ? held(one.type, depth + 1)
          : ts.isInterfaceDeclaration(one) && one.name.text === text && members(one.members),
      );
    }
    return ts.isTypeLiteralNode(type) && members(type.members);
  };
  const members = (of: ts.NodeArray<ts.TypeElement>): boolean =>
    of.some(
      (one) =>
        ts.isPropertySignature(one) &&
        one.questionToken !== undefined &&
        ts.isIdentifier(one.name) &&
        one.name.text === "specFile",
    );
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) {
      const takes = node.parameters.some(
        (one) =>
          (one.questionToken !== undefined &&
            ts.isIdentifier(one.name) &&
            one.name.text === "specFile") ||
          held(one.type),
      );
      const holds = calls.some((call) =>
        call.passes.some((edit) => node.pos <= edit.start && edit.end <= node.end),
      );
      const name = enclosing(node).split(".").pop() ?? "";
      const tracked = BY_NAME.has(name) || (OWN_SOURCE.test(file) && IMPORTED.has(name));
      if (takes && holds && !tracked) out.push(`untracked wrapper: ${file} ${enclosing(node)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return out;
}

type Listed = {
  readonly file: string;
  readonly fn: string;
  readonly callee: string;
  /** How many such calls the function holds, exactly. */
  readonly calls: number;
  readonly reason: string;
};

const LISTED: readonly Listed[] = [
  {
    file: "apps/cli/src/index.ts",
    fn: "runCompile",
    callee: "lower",
    calls: 2,
    reason:
      "one draws the agent loop, one names the target for --check; the bundle's own calls pass specFile",
  },
  {
    file: "apps/cli/src/index.ts",
    fn: "runCompileWatch.runCycle",
    callee: "compile",
    calls: 1,
    reason: "checks in memory that the edited spec compiles; writes no bundle",
  },
  {
    file: "apps/cli/src/index.ts",
    fn: "runStrictScopeGate",
    callee: "lower",
    calls: 1,
    reason: "checks the scopes of the tools the spec names",
  },
  {
    file: "apps/cli/src/index.ts",
    fn: "runDoctor",
    callee: "lower",
    calls: 1,
    reason: "reports on the spec's proof level and its checkers",
  },
  {
    file: "apps/cli/src/index.ts",
    fn: "runDoctorModels",
    callee: "lower",
    calls: 1,
    reason: "reports on the models the spec names",
  },
  {
    file: "apps/cli/src/index.ts",
    fn: "runDoctorSlo",
    callee: "lower",
    calls: 1,
    reason: "reads the response-time target and the model",
  },
  {
    file: "apps/cli/src/index.ts",
    fn: "runDoctorFix",
    callee: "lower",
    calls: 1,
    reason: "reads the tool names whose scope a fix can mark",
  },
  {
    file: "apps/cli/src/index.ts",
    fn: "collectModelPlanFindings",
    callee: "lower",
    calls: 1,
    reason: "reports on the spec's model plan",
  },
  {
    file: "apps/cli/src/index.ts",
    fn: "declaredPricingOfSpecText",
    callee: "lower",
    calls: 1,
    reason: "reads the prices the spec declares",
  },
  {
    file: "apps/cli/src/index.ts",
    fn: "runMcpDoctor",
    callee: "lower",
    calls: 1,
    reason: "reads the MCP servers to probe",
  },
  {
    file: "apps/cli/src/index.ts",
    fn: "lintContextFromCwd",
    callee: "lower",
    calls: 1,
    reason: "reads what the lint checks compare against",
  },
  {
    file: "apps/cli/src/index.ts",
    fn: "runTools",
    callee: "lower",
    calls: 2,
    reason: "lists the tools the spec grants",
  },
  {
    file: "apps/cli/src/index.ts",
    fn: "createClaudeMutatorForSpec",
    callee: "lower",
    calls: 1,
    reason: "reads the agent's model",
  },
  {
    file: "apps/cli/src/index.ts",
    fn: "runEvalLeaderboardCommand",
    callee: "lower",
    calls: 1,
    reason: "reads the model pool",
  },
  {
    file: "apps/cli/src/index.ts",
    fn: "lowerSpecAt",
    callee: "lower",
    calls: 1,
    reason: "reads the model pool and its settings for the models commands",
  },
  {
    file: "apps/cli/src/index.ts",
    fn: "cwdSpecIr",
    callee: "lower",
    calls: 1,
    reason: "reads the model names a judge can refer to",
  },
  {
    file: "apps/cli/src/index.ts",
    fn: "loadWatchmeIr",
    callee: "lower",
    calls: 1,
    reason: "reads the watchme settings",
  },
  {
    file: "apps/cli/src/index.ts",
    fn: "runExportClaudePlugin",
    callee: "lower",
    calls: 1,
    reason: "writes a Claude Code plugin from the instructions and servers",
  },
  {
    file: "apps/cli/src/index.ts",
    fn: "runCloudDeploy",
    callee: "lower",
    calls: 1,
    reason: "reads the target shape and the name for the deploy files",
  },
  {
    file: "apps/cli/src/index.ts",
    fn: "runLoadtestCmd",
    callee: "lower",
    calls: 1,
    reason: "reads the target shape; the load test answers from a stub",
  },
  {
    file: "apps/cli/src/index.ts",
    fn: "runOnchain",
    callee: "lower",
    calls: 1,
    reason: "reads the transaction policy",
  },
  {
    file: "apps/cli/src/index.ts",
    fn: "runChannel",
    callee: "lower",
    calls: 1,
    reason: "reads the channels to provision or verify",
  },
  {
    file: "apps/cli/src/criteria-cmd.ts",
    fn: "cliPreviewRegrade",
    callee: "lower",
    calls: 1,
    reason: "grades a recorded run again; no agent runs",
  },
  {
    file: "apps/cli/src/dream-cli.ts",
    fn: "loadDreamSpec",
    callee: "lower",
    calls: 1,
    reason: "runs the memory pass, whose tools are the memory's own",
  },
  {
    file: "apps/cli/src/eval-provability.ts",
    fn: "parkedProvabilityBlock",
    callee: "lower",
    calls: 1,
    reason: "reads the proof block",
  },
  {
    file: "apps/cli/src/lint.ts",
    fn: "permissionRuleWarnings",
    callee: "lower",
    calls: 1,
    reason: "checks the rules the spec's author wrote",
  },
  {
    file: "apps/cli/src/lint.ts",
    fn: "applyLintFixes",
    callee: "lower",
    calls: 1,
    reason: "looks for the next credential reference to fix",
  },
  {
    file: "apps/cli/src/meta-harness-mutator.ts",
    fn: "createMetaHarnessMutatorForSpec",
    callee: "lower",
    calls: 1,
    reason: "reads the agent's model",
  },
  {
    file: "apps/cli/src/people-runtime.ts",
    fn: "harnessDataPathFor",
    callee: "lower",
    calls: 1,
    reason: "reads the places the harness sends text",
  },
  {
    file: "apps/cli/src/provability-cli.ts",
    fn: "loadSpec",
    callee: "lower",
    calls: 1,
    reason: "reads the proof block, the name and the tools",
  },
  {
    file: "apps/cli/src/quality-runners.ts",
    fn: "hasExternalWriteTools",
    callee: "cliIr",
    calls: 1,
    reason: "reads the tools and MCP servers",
  },
  {
    file: "apps/cli/src/quality-runners.ts",
    fn: "addedToolSurface",
    callee: "cliIr",
    calls: 2,
    reason: "compares the tools of two specs",
  },
  {
    file: "apps/cli/src/quality-runners.ts",
    fn: "qualityRunners.regrade",
    callee: "cliIr",
    calls: 1,
    reason: "grades a recorded run again; no agent runs",
  },
  {
    file: "apps/cli/src/quality-runners.ts",
    fn: "currentCheckInstrument",
    callee: "cliIr",
    calls: 1,
    reason: "reads what the check measures with",
  },
  {
    file: "apps/cli/src/thredz-probe.ts",
    fn: "thredzProbeTarget",
    callee: "lower",
    calls: 1,
    reason: "reads one MCP server's settings",
  },
  {
    file: "apps/cli/src/watchme-synthesize.ts",
    fn: "gateSpecYaml",
    callee: "compile",
    calls: 1,
    reason: "checks in memory that a proposed spec compiles; writes no bundle",
  },
  {
    file: "packages/compile-service/src/stages.ts",
    fn: "runCheckStages",
    callee: "lowerWithWarnings",
    calls: 1,
    reason: "checks a draft spec; writes no bundle",
  },
  {
    file: "packages/compiler/src/index.ts",
    fn: "lower",
    callee: "lowerWithWarnings",
    calls: 1,
    reason: "hands its options on whole, specFile included",
  },
  {
    file: "packages/compiler/src/sentinel.ts",
    fn: "compiledExits",
    callee: "lower",
    calls: 1,
    reason: "test support: compiles fixed specs to scan their text",
  },
  {
    file: "packages/compiler/src/sentinel.ts",
    fn: "compiledExits",
    callee: "compile",
    calls: 2,
    reason: "test support: compiles fixed specs to scan their text",
  },
  {
    file: "packages/compiler-worker/src/index.ts",
    fn: "handleLoop",
    callee: "lower",
    calls: 1,
    reason: "draws the agent loop",
  },
  {
    file: "packages/creation-engine/src/generation.ts",
    fn: "dryRun",
    callee: "compile",
    calls: 1,
    reason: "checks in memory that a proposed spec compiles; writes no bundle",
  },
  {
    file: "packages/creation-engine/src/shapes.ts",
    fn: "provabilityScaffoldNotes",
    callee: "lowerWithWarnings",
    calls: 1,
    reason: "reads what the proof level needs",
  },
  {
    file: "packages/eval-runner/src/provability.ts",
    fn: "defaultProvabilityBlock",
    callee: "lower",
    calls: 1,
    reason: "lowers a fixed spec for the defaults of a proof block",
  },
  {
    file: "packages/harness-advice/src/doctor-checks.ts",
    fn: "extractChannelIr",
    callee: "lower",
    calls: 1,
    reason: "reads the channels",
  },
  {
    file: "packages/smoke-harness/src/index.ts",
    fn: "runShapeSmoke",
    callee: "compile as a value",
    calls: 1,
    reason: "test support: compiles fixture specs",
  },
  {
    file: "packages/smoke-harness/src/runtime-service.ts",
    fn: "compileFixtureToDisk",
    callee: "compile",
    calls: 1,
    reason: "test support: compiles fixture specs",
  },
  {
    file: "packages/tool-crewhaus/src/index.ts",
    fn: "specCompileCheck.execute",
    callee: "compile",
    calls: 1,
    reason: "checks in memory that a spec compiles; writes no bundle",
  },
  {
    file: "packages/tool-crewhaus/src/index.ts",
    fn: "preflightRun.execute",
    callee: "compile",
    calls: 1,
    reason: "reads the compile warnings; writes no bundle",
  },
];

/** How many calls pass a specFile. */
const PASSING = 38;

const RULE =
  "an entry point that runs the harness's agent or builds its bundle passes specFile (the absolute path of the spec it read); a call that only reads the spec is listed here with its reason";

/** What is wrong: a call with no `specFile` and no entry, and an entry that no longer holds. */
function problemsOf(calls: readonly Call[], listed: readonly Listed[]): string[] {
  const key = (one: { file: string; fn: string; callee: string }) =>
    `${one.file} ${one.fn} ${one.callee}`;
  const found = new Map<string, Call[]>();
  for (const call of calls) {
    if (call.passes.length > 0) continue;
    found.set(key(call), [...(found.get(key(call)) ?? []), call]);
  }
  const problems: string[] = [];
  const allowed = new Map(listed.map((one) => [key(one), one]));
  for (const [at, held] of found) {
    const count = allowed.get(at)?.calls ?? 0;
    if (held.length > count) {
      problems.push(
        `new caller: ${at} (${held.length} without specFile, ${count} listed; line ${held.map((c) => c.line).join(", ")}): ${RULE}`,
      );
    }
  }
  for (const [at, one] of allowed) {
    const held = found.get(at)?.length ?? 0;
    if (held < one.calls) problems.push(`stale entry: ${at} (${held} found, ${one.calls} listed)`);
  }
  return problems;
}

/** Every non-test source of the packages and the apps, by its path from the root. */
function sources(): Array<readonly [string, string]> {
  const out: Array<readonly [string, string]> = [];
  for (const group of ["packages", "apps"]) {
    for (const name of readdirSync(path.join(ROOT, group)).sort()) {
      let files: string[];
      try {
        files = readdirSync(path.join(ROOT, group, name, "src"), { recursive: true }) as string[];
      } catch {
        continue; // no src directory
      }
      for (const rel of files.sort()) {
        if (!/\.tsx?$/.test(rel) || isTestOnly(rel)) continue;
        const file = [group, name, "src", ...rel.split(path.sep)].join("/");
        out.push([file, readFileSync(path.join(ROOT, file), "utf8")]);
      }
    }
  }
  return out;
}

/** One call as fixtures read it: the function it is in, what it calls, whether it passes. */
const seen = (file: string, source: string) =>
  collectCalls(file, source).map((c) => [c.fn, c.callee, c.passes.length > 0]);

describe("every call that compiles a spec says which file it was read from", () => {
  let scanned: { files: ReturnType<typeof sources>; calls: Call[] } | undefined;
  const scan = () => {
    if (scanned === undefined) {
      const files = sources();
      scanned = { files, calls: files.flatMap(([file, source]) => collectCalls(file, source)) };
    }
    return scanned;
  };

  test("the sources pass: each call passes specFile or is listed, and no entry is stale", () => {
    expect(problemsOf(scan().calls, LISTED)).toEqual([]);
    expect(LISTED.filter((one) => one.reason.trim() === "")).toEqual([]);
    expect(new Set(LISTED.map((one) => `${one.file} ${one.fn} ${one.callee}`)).size).toBe(
      LISTED.length,
    );
  }, 60_000); // Reads every source of the workspace and parses those that name a compile.

  test("a function that hands on an optional specFile is tracked by name itself", () => {
    expect(scan().files.flatMap(([file, source]) => wrappersIn(file, source))).toEqual([]);
    const file = "packages/some-service/src/index.ts";
    const from = 'import { lower } from "@crewhaus/compiler";\n';
    for (const source of [
      "export function irOf(text: string, specFile?: string) { return lower(text, { specFile }); }",
      "const irOf = (o: { readonly specFile?: string }) => lower(text, { specFile: o.specFile });",
      "type Options = { specFile?: string };\nfunction irOf(o: Options) { return lower(text, { specFile: o.specFile }); }",
    ]) {
      expect(wrappersIn(file, from + source)).toEqual([`untracked wrapper: ${file} irOf`]);
    }
    // One that asks each caller for the path needs no entry: the types ask.
    const asks =
      "function irOf(text: string, specFile: string | undefined) { return lower(text, { specFile }); }";
    expect(wrappersIn(file, from + asks)).toEqual([]);
  }, 60_000); // The scan, and a second look at the sources that pass a specFile.

  test("taking specFile out of any one call that passes it fails", () => {
    const { files, calls } = scan();
    const text = new Map(files);
    const trees = new Map<string, ts.SourceFile>();
    let mutated = 0;
    for (const call of calls.filter((c) => c.passes.length > 0)) {
      const source = text.get(call.file) ?? "";
      const tree =
        trees.get(call.file) ??
        ts.createSourceFile(call.file, source, ts.ScriptTarget.Latest, true);
      trees.set(call.file, tree);
      const [first] = call.passes;
      // The statement the call is in, behind the file's imports: what decides the answer.
      const statement = tree.statements.find(
        (one) => first !== undefined && one.pos <= first.start && first.end <= one.end,
      );
      if (statement === undefined) throw new Error(`no statement holds ${call.file}:${call.line}`);
      let body = statement.getFullText();
      for (const edit of [...call.passes].sort((a, b) => b.start - a.start)) {
        body = `${body.slice(0, edit.start - statement.pos)}${edit.text}${body.slice(edit.end - statement.pos)}`;
      }
      const imports = tree.statements.filter(ts.isImportDeclaration).map((one) => one.getText());
      const problems = problemsOf(
        collectCalls(call.file, `${imports.join("\n")}\n${body}`),
        LISTED.filter((one) => one.file === call.file && one.fn === call.fn),
      );
      expect({
        call: `${call.file} ${call.fn} ${call.callee}`,
        fails: problems.some((p) =>
          p.startsWith(`new caller: ${call.file} ${call.fn} ${call.callee} `),
        ),
      }).toEqual({ call: `${call.file} ${call.fn} ${call.callee}`, fails: true });
      mutated += 1;
    }
    // A call that starts to pass specFile joins this count.
    expect(mutated).toBe(PASSING);
  }, 60_000); // The scan, when this test runs alone, and one statement parsed for each call.

  test("a new caller fails with what to do, and passes with specFile or an entry", () => {
    const file = "packages/some-service/src/index.ts";
    const imports = 'import { compileDraft } from "@crewhaus/compile-service";\n';
    const source = `${imports}export async function build(text: string) {\n  return compileDraft(text, { compiledWith });\n}\n`;
    const [problem, ...rest] = problemsOf(collectCalls(file, source), []);
    expect(rest).toEqual([]);
    expect(problem).toContain(`new caller: ${file} build compileDraft`);
    expect(problem).toContain("passes specFile (the absolute path of the spec it read)");
    expect(problem).toContain("is listed here with its reason");
    const given = source.replace("{ compiledWith }", "{ compiledWith, specFile }");
    expect(problemsOf(collectCalls(file, given), [])).toEqual([]);
    const entry = { file, fn: "build", callee: "compileDraft", calls: 1, reason: "a check" };
    expect(problemsOf(collectCalls(file, source), [entry])).toEqual([]);
    // One more call than listed, one fewer, and one that passes now.
    expect(problemsOf(collectCalls(file, source), [{ ...entry, calls: 2 }])).toEqual([
      `stale entry: ${file} build compileDraft (1 found, 2 listed)`,
    ]);
    expect(problemsOf(collectCalls(file, given), [entry])).toEqual([
      `stale entry: ${file} build compileDraft (0 found, 1 listed)`,
    ]);
    const twice = source.replace("  return", "  await compileDraft(text, {});\n  return");
    expect(problemsOf(collectCalls(file, twice), [entry])[0]).toContain(
      "2 without specFile, 1 listed",
    );
  });

  test("a call is found through an import, a module, a promise of one, or a value", () => {
    const file = "packages/some-service/src/index.ts";
    const from = '"@crewhaus/compiler"';
    for (const [source, callee] of [
      [`import { lower as l } from ${from};\nfunction f() { l(spec); }`, "lower"],
      [`import * as c from ${from};\nfunction f() { c.compile(text); }`, "compile"],
      [
        `async function f() { const { compile: go } = await import(${from}); go(text); }`,
        "compile",
      ],
      [`async function f() { (await import(${from})).lower(spec); }`, "lower"],
      [
        `async function f() { const [{ lower }] = await Promise.all([import(${from})]); lower(spec); }`,
        "lower",
      ],
      [
        'type S = typeof import("@crewhaus/compile-service");\nasync function f(service: S) { service.compileDraft(text, {}); }',
        "compileDraft",
      ],
      [
        `import { compile } from ${from};\nfunction f(d: D) { const go = d.compile ?? compile; }`,
        "compile as a value",
      ],
      [`import { lower } from ${from};\nfunction f() { return { lower }; }`, "lower as a value"],
      [`import * as c from ${from};\nfunction f() { c["compile"](text); }`, "compile"],
      [`import * as c from ${from};\nfunction f() { run(c); }`, "* as a value"],
      [`import * as c from ${from};\nfunction f() { c[name](text); }`, "* as a value"],
      [`function f() { return import(${from}).then((c) => c.lower(spec)); }`, "lower"],
      [`function f() { return import(${from}).then(({ compile: go }) => go(text)); }`, "compile"],
      [
        `let mod;\nasync function f() { mod ??= await import(${from}); const { compile } = mod; compile(text); }`,
        "compile",
      ],
    ] as const) {
      expect([source, seen(file, source)]).toEqual([source, [["f", callee, false]]]);
    }
    // Inside the two packages the import is relative.
    expect(
      seen(
        "packages/compiler/src/lower/x.ts",
        'import { compile } from "../index";\nconst f = () => compile(text);',
      ),
    ).toEqual([["f", "compile", false]]);
    // Handed on to another module.
    expect(seen(file, `export { compile } from ${from};`)).toEqual([
      ["<module>", "compile as a value", false],
    ]);
    // Another package's function of the same name, and a type, are not calls of it.
    for (const other of [
      'import { compile } from "./select";\nfunction f() { compile(text); }',
      "function lower(s: string) { return s; }\nconst x = lower(name);",
      `import { lower } from ${from};\ntype Ir = ReturnType<typeof lower>;`,
      `import { type Spec } from ${from};\nfunction f(range: Range) { return range.lower; }`,
    ]) {
      expect([other, seen(file, other)]).toEqual([other, []]);
    }
  });

  test("specFile counts where the options hold it, and nowhere else", () => {
    const file = "packages/some-service/src/index.ts";
    const inside = (call: string, before = "") =>
      seen(
        file,
        `import { compile, lower } from "@crewhaus/compiler";\nfunction f() { ${before}${call}; }`,
      ).map(([, , ok]) => ok);
    for (const [call, before] of [
      ["lower(spec, { specFile })"],
      ["lower(spec, { today, specFile: path })"],
      ["lower(spec, path !== undefined ? { specFile: path } : {})"],
      ["compile(text, { ...(path !== undefined ? { specFile: path } : {}) })"],
      ["compile(text, options)", "const options = { specFile: path }; "],
      ["compile(text, { strict, ...named })", "const named = has ? { specFile: path } : {}; "],
      ["cliIr(text, specFile)"],
      ["policyRevisionOfText(text, specFile)"],
      ["previewAgreement(text, { specFile })"],
      ["prepareBridgedCandidate({ patchedYaml, specFile })"],
    ] as const) {
      expect([call, inside(call, before)]).toEqual([call, [true]]);
    }
    for (const [call, before] of [
      ["lower(spec)"],
      ["lower(spec, {})"],
      ["lower(spec, { specFile: undefined })"],
      ["lower(spec, { specFile: path, specFile: undefined })"],
      ['lower(parseSpec(readFileSync(specFile, "utf-8")))'],
      ["compile(read({ specFile }), { strict })"],
      ["compile(text, options)"],
      ["compile(text, options)", "let options = { specFile: path }; "],
      ["cliIr(text)"],
      ["cliIr(text, undefined)"],
      ["policyRevisionOfText(text, undefined)"],
      ["lower(spec, { specFile: null })"],
      ['lower(spec, { specFile: "" })'],
      ['lower(spec, { specFile: "agent.yaml" })'],
      ["previewAgreement(text, { preset })"],
      ["prepareBridgedCandidate({ patchedYaml }, { specFile })"],
    ] as const) {
      expect([call, inside(call, before)]).toEqual([call, [false]]);
    }
  });
});
