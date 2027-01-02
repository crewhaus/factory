/**
 * What a harness learned is written by one module of the command line,
 * `apps/cli/src/harness-file.ts`: a regular file inside the harness, whole or not at all.
 * Every other use in `apps/cli/src` of something in `node:fs` that can put a text in a file, and
 * of `Bun.write`, is in the table below with the reason it may: one row for each name in each
 * function. A new one fails here until it goes through that module or has its own row, and a
 * row that stands for nothing any more fails too. What a source writes through a function it is
 * given (`deps.fs.writeFile`) is counted where that function is made.
 */
import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import ts from "typescript";
import { isTestOnly } from "./test-only";

const CLI_SRC = join(dirname(import.meta.dir), "apps", "cli", "src");

const OUTPUT = "what a run puts into its own output folder";
const NOT_READ =
  "a report, a card or a proposal: no command reads it back unless a person names it";
const SOURCE = "a source file, a scaffold or a deploy file of the person's project";
const HOME = "Home's own files and this computer's settings, not a harness's";
const COPY = "a backup, a restored copy or the scratch of a rehearsal";
const READS = "it opens the file to read it, or to make it private";
const GUARDED =
  "it makes a file under a new name only, or follows a contained write to the same file";

const WRITERS: Readonly<Record<string, string>> = {
  "bundle-writer.ts › writeBundleFile › writeFileSync": GUARDED,
  "create-made.ts › runSelf › openSync": HOME,
  "criteria-cmd.ts › applyVerb › writeFileSync": SOURCE,
  "daemon-cmd.ts › createLogFollower › openSync": READS,
  "eval-leaderboard.ts › writeLeaderboardArtifacts › writeFileSync": OUTPUT,
  "flywheel.ts › scaffoldWorkflowFile › writeFileSync": SOURCE,
  "hangar-cmd.ts › createLockExclusive › writeFileSync": HOME,
  "hangar-cmd.ts › ownCrewhausArgv › writeFileSync": HOME,
  "hangar-cmd.ts › writeHangarLock › renameSync": HOME,
  "hangar-cmd.ts › writeHangarLock › writeFileSync": HOME,
  "hangar-env.ts › readDotenv › openSync": READS,
  "hangar-service.ts › install › writeFileSync": HOME,
  "harness-file.ts › rewritePrivateFile › openSync": READS,
  "inbox-acts.ts › readSmallFile › openSync": READS,
  "index.ts › createGitPrDriver › writeFileSync": SOURCE,
  "index.ts › createPublishPrDriver › writeFileSync": SOURCE,
  "index.ts › devCompileAndEmit › writeFileSync": OUTPUT,
  "index.ts › mirrorResponseRated › appendFileSync": GUARDED,
  "index.ts › runChannel › writeFileSync": SOURCE,
  "index.ts › runCompile › writeFileSync": OUTPUT,
  "index.ts › runContext › writeFileSync": NOT_READ,
  "index.ts › runDatasetsCard › writeFileSync": NOT_READ,
  "index.ts › runDistill › writeFileSync": NOT_READ,
  "index.ts › runDoctorFix › writeFileSync": SOURCE,
  "index.ts › runEvalCoverage › writeFileSync": NOT_READ,
  "index.ts › runEvalMatrixCommand › writeFileSync": OUTPUT,
  "index.ts › runEvalReportDiff › writeFileSync": NOT_READ,
  "index.ts › runEvalReportExport › writeFileSync": NOT_READ,
  "index.ts › runEvalReportTrends › writeFileSync": NOT_READ,
  "index.ts › runEvalSubcommand › writeFileSync": OUTPUT,
  "index.ts › runEvalSuiteCommand › writeFileSync": OUTPUT,
  "index.ts › runExportClaudePlugin › writeFileSync": SOURCE,
  "index.ts › runFailuresReport › writeFileSync": NOT_READ,
  "index.ts › runFlywheelRun › writeFileSync": OUTPUT,
  "index.ts › runGradersCard › writeFileSync": NOT_READ,
  "index.ts › runGradersSuggest › writeFileSync": SOURCE,
  "index.ts › runIncidentCollect › writeFileSync": NOT_READ,
  "index.ts › runIntents › writeFileSync": NOT_READ,
  "index.ts › runLoadtestCmd › writeFileSync": NOT_READ,
  "index.ts › runModelRightSize › writeFileSync": OUTPUT,
  "index.ts › runModelScan › writeFileSync": OUTPUT,
  "index.ts › runModelsCli › writeFileSync": NOT_READ,
  "index.ts › runModelsProposeAudition › writeFileSync": NOT_READ,
  "index.ts › runOnchain › writeFileSync": NOT_READ,
  "index.ts › runOptimize › writeFileSync": OUTPUT,
  "index.ts › runOptimizeFromAdvice › writeFileSync": OUTPUT,
  "index.ts › runPricing › writeFileSync": HOME,
  "index.ts › runRedteamGenerate › writeFileSync": SOURCE,
  "index.ts › runRetire › writeFileSync": COPY,
  "index.ts › runScaffoldEvals › writeFileSync": SOURCE,
  "index.ts › runSecurityDigest › writeFileSync": NOT_READ,
  "index.ts › runSessions › writeFileSync": NOT_READ,
  "index.ts › runVoiceEval › writeFileSync": OUTPUT,
  "index.ts › writeDeployFiles › writeFileSync": SOURCE,
  "index.ts › writeScaffoldAssets › writeFileSync": SOURCE,
  "judge-calibrate.ts › writeCalibrationFileAtomic › renameSync": GUARDED,
  "judge-calibrate.ts › writeCalibrationFileAtomic › writeFileSync": GUARDED,
  "optimize-stages.ts › prepareBridgedCandidate › writeFileSync": OUTPUT,
  "optimize-stages.ts › runStagedOptimize › writeFileSync": OUTPUT,
  "rehearse-child.ts › runRehearsalChild › writeFileSync": COPY,
  "rehearse-cmd.ts › selfArgv › openSync": COPY,
  "rehearse-evidence.ts › keep › writeFileSync": COPY,
  "rehearse-scratch.ts › copyClone › copyFileSync": COPY,
  "rehearse-scratch.ts › copyFile › writeFileSync": COPY,
  "rehearse-scratch.ts › makeScratch › writeFileSync": COPY,
  "remote-homes.ts › fileSecrets › writeFileSync": HOME,
  "remote-homes.ts › remoteStore › writeFileSync": HOME,
  "resident-log.ts › openResidentLog › renameSync": HOME,
  "resident-log.ts › writeThrough › writeSync": HOME,
  "runs-cmd.ts › readCreateInput › openSync": READS,
  "runs.ts › readRunInputRecord › openSync": READS,
  "serve-mcp.ts › resolveServeBearer › writeFileSync": GUARDED,
  "state-backup.ts › bringIn › copyFileSync": COPY,
  "state-backup.ts › createStateBackup › copyFileSync": COPY,
  "state-backup.ts › createStateBackup › writeFileSync": COPY,
  "state-backup.ts › fileHasSqliteHeader › openSync": READS,
  "state-backup.ts › mergeFeedbackFromArchive › writeFileSync": COPY,
  "state-backup.ts › packOwnerOnly › openSync": COPY,
  "state-backup.ts › packOwnerOnly › renameSync": COPY,
  "state-backup.ts › restoreStateArchive › renameSync": COPY,
  "state-backup.ts › stageWriters › writeFileSync": COPY,
  "triage.ts › writeRunVerdicts › writeFileSync": OUTPUT,
  "work-cmd.ts › readGoalFile › openSync": READS,
};

/**
 * What a source may take from `node:fs` without a row: it reads, or it makes, changes or removes
 * a place without putting a text in it. Any other name counts as a writer, one that this list
 * has never heard of too.
 */
const NO_WRITERS: ReadonlySet<string> = new Set(
  (
    "accessSync chmodSync closeSync constants existsSync fchmodSync fstatSync lstatSync mkdirSync " +
    "mkdtempSync readFileSync readSync readdirSync realpathSync rmSync rmdirSync statSync " +
    "unlinkSync watch"
  ).split(" "),
);
const FROM_FS = /^(?:node:)?fs(?:\/promises)?$/;
const isFs = (node: ts.Node | undefined): boolean =>
  node !== undefined && ts.isStringLiteral(node) && FROM_FS.test(node.text);

/** The top-level function, class or constant a node stands in. */
function aroundOf(node: ts.Node): string {
  let top = node;
  while (top.parent !== undefined && !ts.isSourceFile(top.parent)) top = top.parent;
  if (ts.isVariableStatement(top)) return top.declarationList.declarations[0]?.name.getText() ?? "";
  const { name } = top as { readonly name?: ts.Node };
  return name?.getText() ?? "(top level)";
}

/**
 * Each writer of `source`, `function › name`: a name of `node:fs` outside {@link NO_WRITERS},
 * wherever it is used and whatever it is called there, and `Bun.write`. A module that is not
 * taken apart where it is imported is a writer itself.
 */
function writersIn(source: string): Set<string> {
  const file = ts.createSourceFile("a.ts", source, ts.ScriptTarget.Latest, true);
  const found = new Set<string>();
  const at = (node: ts.Node, writer: string): void => {
    if (!NO_WRITERS.has(writer)) found.add(`${aroundOf(node)} › ${writer}`);
  };
  /** The name of each thing taken from `node:fs`, by what it is called here. */
  const taken = new Map<string, string>();
  /** What all of `node:fs` is called here. */
  const whole = new Set<string>();
  const visit = (node: ts.Node, see: (node: ts.Node) => void): void => {
    see(node);
    node.forEachChild((child) => visit(child, see));
  };
  visit(file, (node) => {
    if (ts.isImportDeclaration(node) && isFs(node.moduleSpecifier)) {
      const clause = node.importClause;
      if (clause === undefined || clause.isTypeOnly) return;
      if (clause.name !== undefined) whole.add(clause.name.text);
      const names = clause.namedBindings;
      if (names !== undefined && ts.isNamespaceImport(names)) whole.add(names.name.text);
      else if (names !== undefined && ts.isNamedImports(names)) {
        for (const one of names.elements) {
          if (!one.isTypeOnly) taken.set(one.name.text, (one.propertyName ?? one.name).text);
        }
      }
    }
    // `await import("node:fs")` and `require("node:fs")`.
    if (!ts.isCallExpression(node) || !isFs(node.arguments[0])) return;
    const from = ts.isAwaitExpression(node.parent) ? node.parent.parent : node.parent;
    if (ts.isVariableDeclaration(from) && ts.isObjectBindingPattern(from.name)) {
      for (const one of from.name.elements) {
        const name = (one.propertyName ?? one.name).getText();
        taken.set(one.name.getText(), name);
        at(node, name);
      }
    } else at(node, "node:fs");
  });
  visit(file, (node) => {
    if (!ts.isIdentifier(node)) return;
    const { parent } = node;
    if (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) {
      return;
    }
    const isMember = ts.isPropertyAccessExpression(parent) && parent.name === node;
    if (isMember) {
      if (node.text === "write" && parent.expression.getText() === "Bun") at(node, "Bun.write");
      return;
    }
    const isKey =
      (ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent)) && parent.name === node;
    if (isKey) return;
    const name = taken.get(node.text);
    if (name !== undefined) at(node, name);
    if (!whole.has(node.text)) return;
    let member = parent;
    if (ts.isPropertyAccessExpression(member) && member.name.text === "promises") {
      member = member.parent;
    }
    at(node, ts.isPropertyAccessExpression(member) ? member.name.text : "node:fs");
  });
  return found;
}

function sources(): string[] {
  return readdirSync(CLI_SRC, { recursive: true, encoding: "utf8" })
    .map((file) => file.split(sep).join("/"))
    .filter((file) => file.endsWith(".ts") && !isTestOnly(file))
    .sort();
}

test("the search finds a writer by what is taken from node:fs, whatever it is called", () => {
  const made = [
    'import { type Stats, existsSync, openSync, writeFileSync as put } from "node:fs";',
    'import * as disk from "node:fs";',
    'import later, { appendFile } from "node:fs/promises";',
    "export function one(path: string): boolean {",
    "  // put(path) in a comment, and a text: put(path)",
    '  return existsSync(path) && "put" !== path;',
    "}",
    "async function two(): Promise<void> {",
    "  put(",
    "    path,",
    "    text,",
    "  );",
    "}",
    'const three = (path: string) => openSync(path, "w");',
    "export const four = { write: appendFile, put: 1 };",
    "await Bun.write(path, text);",
    "class Five {",
    "  keep() {",
    "    disk.copyFileSync(a, b);",
    "    disk.promises.rename(a, b);",
    "    disk.readFileSync(a);",
    "    later.cp(a, b);",
    "    this.fs.writeFile(a, b);",
    "  }",
    "}",
    "async function six() {",
    '  const { readFileSync, writeSync: w } = await import("node:fs");',
    "  return hand(disk);",
    "}",
    'const seven = async () => (await import("fs")).writeFileSync(a, b);',
    "type Eight = { writeFile(path: string, text: string): void };",
  ].join("\n");
  expect([...writersIn(made)].sort()).toEqual(
    [
      "two › writeFileSync",
      "three › openSync",
      "four › appendFile",
      "(top level) › Bun.write",
      "Five › copyFileSync",
      "Five › rename",
      "Five › cp",
      "six › writeSync",
      "six › node:fs",
      "seven › node:fs",
    ].sort(),
  );
});

test("every other writer of the command line has its reason, and every reason a writer", () => {
  const files = sources();
  expect(files.length).toBeGreaterThan(100);
  const found = files.flatMap((file) =>
    [...writersIn(readFileSync(join(CLI_SRC, file), "utf8"))].map((one) => `${file} › ${one}`),
  );
  // An empty search would let the guard pass.
  expect(found.length).toBeGreaterThan(40);
  const listed = new Set(Object.keys(WRITERS));
  const here = new Set(found);
  expect(found.filter((writer) => !listed.has(writer))).toEqual([]);
  expect([...listed].filter((writer) => !here.has(writer))).toEqual([]);
});
