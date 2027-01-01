/**
 * Every package file that names a harness's session logs, or the traces beside them, or asks
 * session-store where they are, is decided about here.
 *
 * Which conversations used a person's profile is asked in one place
 * (`@crewhaus/control-records`), and a tool that hands on what a log says, or learns from it,
 * asks there. A file that names a log and is not in the table below fails this test, however it
 * opens it or hands it on, so it is decided about when it is written: it asks, or the table
 * says why it need not. In a tool's package, naming the folder is enough. The command line has the same table in
 * `apps/cli/src/people-touched.test.ts`.
 */
import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PEOPLE_USE_KINDS } from "../packages/event-log/src/index";

const PACKAGES = join(import.meta.dir, "..", "packages");

/** Packages with nothing but tests and what tests need. */
const FOR_TESTS: ReadonlySet<string> = new Set(["hangar-e2e", "smoke-harness"]);

/** Files that ask which conversations used a profile, and what they do with a log. */
const ASKS: Readonly<Record<string, string>> = {
  "control-records/src/people-folders.ts": "asks for the tools, in each folder that holds logs",
  "dream-engine/src/phase1.ts": "has each conversation summarized, unless it used a profile",
  "dream-engine/src/index.ts": "folds in what a run did, unless its log says a use",
  "feedback-distill/src/collect.ts": "the learning verbs' reader",
  "hangar-server/src/people-marks.ts": "Home's people check: decides who is shown a conversation",
  "hangar-server/src/sessions.ts": "Home's one people check, and the transcripts behind it",
  "harness-lifecycle/src/retention.ts": "exports sessions, without these conversations",
  "knowledge-index/src/context.ts": "what the knowledge index lists, without these conversations",
  "memory-service/src/index.ts": "captures facts",
  "session-store/src/index.ts": "sums a conversation up",
  "tool-approvals/src/lib/sessions.ts": "PermissionsSuggest",
  "tool-crewhaus/src/index.ts": "SessionSummarize, TraceQuery; CostSummarize adds up numbers",
  "tool-dataset/src/index.ts": "DatasetMine",
  "tool-evalops/src/lib/coverage.ts": "EvalCoverage",
  "tool-obs/src/index.ts":
    "EventQuery, EventCounts, ToolCallStats, ErrorCluster, RunTimeline, IncidentBundle; CostReport adds up numbers",
  "tool-specops/src/index.ts": "SpecAdvise",
  "tool-work/src/work-items/seed.ts": "the adoption of a goal that nobody is on record for",
};

/** Files that need not ask, each with why. */
const NEED_NOT: Readonly<Record<string, string>> = {
  "agent-context-isolation/src/index.ts": "writes the log of the sub-agent it starts",
  "attention/src/adapters/approvals.ts": "reads the requests that wait for a person",
  "attention/src/adapters/runs.ts": "keeps a failed run's class and a digest of its message",
  "attention/src/authority-snapshot.ts": "counts what people approved, by tool and scope",
  "continuity-store/src/evidence.ts": "looks up the calls a conversation cites as its own proof",
  "continuity-store/src/index.ts": "keeps working state, in a folder of the same name",
  "control-records/src/people.ts": "is where the answer is made",
  "control-service/src/decision-runtime.ts": "reads who decided a request",
  "control-service/src/decisions.ts": "reads and settles the requests that wait for a person",
  "control-service/src/fallbacks.ts": "reads the requests that wait for a person",
  "control-service/src/retire.ts": "lets a retired harness's open requests expire",
  "control-service/src/revocation.ts": "reads and ends what a revoked approval let through",
  "control-service/src/runs.ts": "reads the requests a run waits for",
  "control-service/src/work.ts":
    "hands the folders to the adoption of a goal, which asks who used a profile",
  "control-service/src/workspaces.ts": "says where a request over a limit is kept",
  "creation-engine/src/interview.ts": "reads back the interview it has just held",
  "crew-orchestrator/src/index.ts": "writes the log of its own run",
  "eval-runner/src/run-sample.ts": "reads back the sample it has just run",
  "event-log/src/index.ts": "is the log's own reader and writer",
  "feedback-distill/src/adjudicate.ts": "appends a person's verdict to the log it is about",
  "gateway-protocol/src/control.ts": "appends that a conversation was woken",
  "grader-continuity/src/artifacts.ts": "reads the files of an eval sample",
  "hangar-server/src/constants.ts": "names the files, for Home's readers",
  "hangar-server/src/costs.ts": "adds up what models cost",
  "hangar-server/src/evals-ops.ts": "looks whether a reviewed conversation still has a log",
  "hangar-server/src/feedback-ops.ts": "shows a person the ratings people gave",
  "hangar-server/src/models.ts": "shows a person which model served each turn",
  "hangar-server/src/rollups.ts": "goes by the files' sizes and times",
  "hangar-server/src/runs.ts": "reads what a run printed, behind Home's people check",
  "hangar-server/src/v1/controls.ts": "says where a retired harness's open requests are",
  "hangar-server/src/v1/decisions.ts": "reads the requests that wait for a person",
  "hangar-server/src/v1/events.ts": "streams a run's trace, behind Home's people check",
  "hangar-server/src/v1/fallbacks.ts": "reads the requests that wait for a person",
  "harness-supervisor/src/run-detail.ts": "reads what a run printed, for Home",
  "harness-supervisor/src/runfiles.ts": "names and removes the files of what a run printed",
  "harness-supervisor/src/trace-pump.ts": "writes down what a run prints",
  "knowledge-index/src/adapters/types.ts": "looks whether a conversation's log is still there",
  "knowledge-index/src/usage.ts": "reads the decisions a person made in the runs that used an item",
  "people-service/src/erasure.ts": "looks whether an erased conversation's log is still there",
  "provability/src/evidence.ts": "collects what a conversation read, for its own proof",
  "quality-service/src/baseline-moves.ts": "finds the id of one tool call",
  "run-inspect/src/load.ts": "shows a person one run, in Home behind its people check",
  "runtime-core/src/admission.ts": "looks whether a person wrote after a run parked",
  "runtime-core/src/index.ts": "is the loop: a conversation's own log",
  "runtime-core/src/janitor.ts": "counts calls with no result",
  "runtime-core/src/observability.ts": "writes the trace beside a log",
  "runtime-core/src/run-ledger.ts": "asks how large a log is",
  "session-store/src/approvals/root.ts": "says where the logs are",
  "sub-agent-spawner/src/index.ts": "hands a sub-agent's answer to the one that started it",
  "target-channel-bot/src/index.ts": "appends a person's reaction, and an eval's history",
  "target-managed/src/index.ts": "looks whether the conversation a person rates has a log",
  "tool-approvals/src/index.ts": "says where the logs are; `lib/sessions.ts` reads them",
  "tool-approvals/src/lib/approvals.ts": "reads the requests that wait for a person",
  "tool-dataset/src/lib/sessions.ts": "reads a file for DatasetMine, which asks",
  "tool-evalops/src/index.ts": "says where the logs are; `lib/coverage.ts` reads them",
  "tool-evalops/src/lib/read.ts": "lists the logs for `lib/coverage.ts`",
  "tool-lifecycle/src/index.ts": "copies the sessions that harness-lifecycle's export names",
  "tool-lifecycle/src/lib/migrate.ts": "names the files of the sessions that are copied",
  "tool-plan/src/index.ts": "hands the folder to continuity-store's evidence",
  "tool-proof/src/index.ts": "checks a conversation's draft against its own calls",
  "tool-proof/src/lib/context.ts": "reads which conversation calls",
  "tool-proof/src/lib/evidence.ts": "collects a conversation's own calls",
  "tool-proof/src/lib/roots.ts": "says where the logs are",
  "tool-registry-manifest/src/flags.ts": "names the paths each tool opens",
  "tool-registry-manifest/src/generated.ts": "names the paths each tool opens",
  "tool-task/src/index.ts": "tells a sub-agent where its log goes",
  "tool-work/src/index.ts": "says where the logs are",
  "tool-work/src/work-items/evidence.ts":
    "looks whether a person wrote the words a caller quotes, and answers yes or no",
};

/** How a source names a session log, or a trace beside one. */
const LOG =
  /\bopenEventLog\(|\$\{(?:[\w.]*[sS]ession\w*|sid|id)\}\.jsonl|\.events\.jsonl|\bsession(?:Log|Events)Path\b|\bsessionsDir\b|\bSESSION_\w*(?:LOG|JSONL|FILE)_RE(?:GEX)?\b/;
/** How a tool's source names where the logs are. */
const PLACE =
  /["'`/]sessions["'`/]|\bSESSIONS_(?:REL|SUBDIR|DIR)\b|\bDEFAULT_SESSIONS_DIR\b|\b[sS]essionRoot(?:Dir)?s?\b|\bSessionEvents\b/;
/** How a source asks session-store for the folder. */
const FOLDER =
  /\b(?:containedSessionRoot|resolveHarnessSessionRoot|closedSessionRoot|harnessSessionRoots|harnessSessionPlaces)\(/;
const ASKING =
  /\b(?:conversationsLeftOut|touchedForLogsIn|touchedForSummaries|touchedForCopy|touchedOf|touchedInHarness|readTouchedSessions|readTouched|logMaySayUse|isPeopleTouched)\(/;

/** The sources of a package, no test among them, relative to it. */
function sourcesIn(pkg: string, rel = "src"): readonly string[] {
  if (!existsSync(join(PACKAGES, pkg, rel))) return [];
  return readdirSync(join(PACKAGES, pkg, rel), { withFileTypes: true }).flatMap((entry) => {
    const at = `${rel}/${entry.name}`;
    if (entry.isDirectory())
      return /^(?:__\w+__|fixtures)$/.test(entry.name) ? [] : sourcesIn(pkg, at);
    return /(?<!\.test|\.d|test-helpers|fixtures?)\.ts$/.test(entry.name) ? [at] : [];
  });
}

/** A source without its comments: prose about a log reads none. */
const codeOf = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/** How a tool asks which files of a folder of logs it leaves out, whatever it calls the folder. */
const LEAVES_OUT = /\bconversationsLeftOut\(/;

const reads = (pkg: string, code: string): boolean =>
  LEAVES_OUT.test(code) ||
  LOG.test(code) ||
  FOLDER.test(code) ||
  (pkg.startsWith("tool-") && PLACE.test(code));

test("each package file that names session logs asks which conversations used a profile, or need not", () => {
  const readers = new Map<string, string>();
  let looked = 0;
  for (const pkg of readdirSync(PACKAGES)) {
    if (FOR_TESTS.has(pkg)) continue;
    for (const rel of sourcesIn(pkg)) {
      looked += 1;
      const code = codeOf(readFileSync(join(PACKAGES, pkg, rel), "utf8"));
      if (reads(pkg, code)) readers.set(`${pkg}/${rel}`, code);
    }
  }
  expect(looked).toBeGreaterThan(1000);
  expect([...readers.keys()].sort()).toEqual(
    [...Object.keys(ASKS), ...Object.keys(NEED_NOT)].sort(),
  );
  const silent = Object.keys(ASKS).filter((file) => !ASKING.test(readers.get(file) ?? ""));
  expect(silent).toEqual([]);
});

test("the kinds that say a profile was used are the same where a log is asked and where it is written", () => {
  const listIn = (file: string, name: string): readonly string[] => {
    const text = codeOf(readFileSync(join(PACKAGES, file), "utf8"));
    const list = new RegExp(`const ${name}[^=]*= \\[([^\\]]*)\\]`).exec(text)?.[1] ?? "";
    return [...list.matchAll(/"([^"]+)"/g)].map(([, kind]) => kind as string).sort();
  };
  const written = listIn("event-log/src/index.ts", "PEOPLE_USE_KINDS");
  expect(written).toEqual([...PEOPLE_USE_KINDS].sort());
  expect(written).toEqual(["people_context", "people_projected"]);
  expect(listIn("control-records/src/people-folders.ts", "USE_KINDS")).toEqual(written);
});

test("a new reader is noticed, however it opens a log", () => {
  const seen = (pkg: string, code: string) => reads(pkg, codeOf(code));
  expect([
    seen("new", "const log = await openEventLog(id, { rootDir });"),
    seen("new", "readFileSync(join(root, `${sessionId}.jsonl`))"),
    seen("new", "openForReadFd(dir, `${row.sessionId}.events.jsonl`, {})"),
    seen("new", "return ports.tail(root, `${session}.jsonl`);"),
    seen("new", "const root = containedSessionRoot(dir, vars);"),
    seen("new", "for (const at of harnessSessionRoots(dir, vars) ?? []) take(at);"),
    seen("tool-new", 'readdirSync(join(harness, ".crewhaus", "sessions"))'),
    seen("tool-new", 'const DIR = ".crewhaus/sessions";'),
  ]).toEqual([true, true, true, true, true, true, true, true]);
  // Prose about one, and a file that is no log.
  expect([
    seen("new", "/** reads `<id>.events.jsonl` */\nreadFileSync(path)"),
    seen("tool-new", "// .crewhaus/sessions\nreadFileSync(path)"),
    seen("new", 'readFileSync(join(dir, "index.jsonl"))'),
  ]).toEqual([false, false, false]);
});
