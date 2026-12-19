/**
 * Runs the packages that keep dated records with the clock days ahead, to find a test that
 * will start failing on a later date before it does.
 *
 *   bun scripts/shifted-clock.ts [days=45] [package directory…]
 *
 * A failure here is usually a test that writes a record at a fixed date and has it read on
 * the real clock. Fix the test: pass its own clock to every reader, or build the date from
 * `Date.now()`. The failures that are only the moved clock's doing are listed in `ARTIFACTS`,
 * each by name, and the list must match exactly: a row that stopped failing fails the run too.
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";

const ROOT = dirname(import.meta.dir);
const PRELOAD = join(ROOT, "scripts", "shifted-clock-preload.ts");

/** The packages whose records have a lifetime. */
export const PACKAGES = [
  "packages/session-store",
  "packages/control-records",
  "packages/control-service",
  "packages/access-control",
  "packages/attention",
  "packages/spec-patch",
  "packages/hangar-server",
  "apps/cli",
] as const;

/** A test file of one package, and why it is an exception. */
export type FileException = {
  readonly package: string;
  readonly file: string;
  readonly why: string;
};

/** One expected failure: `test` is every describe and the test's name, joined by " > ". */
export type Artifact = FileException & { readonly test: string };

const FILE_TIME = "the code compares a file's time, which did not move, with the clock";
const LIVE_LOCK = "a moved clock makes the live lock this test holds look old";
const REAL_CLOCK = "the operating system says when a process started, on the real clock";
const PRELOAD_SEEN = "the test lists the child's whole environment, where the preload is";

/**
 * The tests that fail on Linux, where the job runs, only because this run moves one clock
 * and not the others. A test that fails twice under one name has two rows. A test that an
 * expired date fails never belongs here.
 */
export const ARTIFACTS: readonly Artifact[] = [
  {
    package: "packages/session-store",
    file: "src/first-decision.test.ts",
    test: "the first decision wins > a sweep holding the lock: a park waits for it, and is not lost to the rewrite",
    why: LIVE_LOCK,
  },
  {
    package: "packages/session-store",
    file: "src/hybrid-fields-060.test.ts",
    test: "session-store — pin / models are additive > a malformed pin or models on disk is dropped on load, never fatal",
    why: FILE_TIME,
  },
  {
    package: "packages/session-store",
    file: "src/index.test.ts",
    test: "session-store — evictExpiredSessions (standalone TTL pass) > does not read or parse survivors (malformed survivor is untouched)",
    why: FILE_TIME,
  },
  {
    package: "packages/session-store",
    file: "src/index.test.ts",
    test: "session-store — evictExpiredSessions (standalone TTL pass) > evicts expired sessions (file + sibling log) and returns their ids",
    why: FILE_TIME,
  },
  {
    package: "packages/session-store",
    file: "src/index.test.ts",
    test: "session-store — list and TTL eviction > T3 — backdating an mtime to >30 days evicts the file and its event log",
    why: FILE_TIME,
  },
  {
    package: "packages/session-store",
    file: "src/index.test.ts",
    test: "session-store — list and TTL eviction > list is best-effort: a malformed surviving file is skipped, not fatal",
    why: FILE_TIME,
  },
  {
    package: "packages/session-store",
    file: "src/index.test.ts",
    test: "session-store — list and TTL eviction > list skips files that do not match the sess_ id format",
    why: FILE_TIME,
  },
  {
    package: "packages/session-store",
    file: "src/index.test.ts",
    test: "session-store — list stat() TOCTOU race (ENOENT skip) > a file vanishing between readdir and stat is skipped, not fatal",
    why: FILE_TIME,
  },
  {
    package: "packages/control-records",
    file: "src/budget.test.ts",
    test: "holders carry their start time > another process's start time: read on Linux, could not tell elsewhere",
    why: REAL_CLOCK,
  },
  {
    package: "packages/control-records",
    file: "src/ledger.test.ts",
    test: "one claim winner under an injected lock steal (brief 324) > a stolen lock really does let both run: without it the second writer would wait",
    why: LIVE_LOCK,
  },
  {
    package: "packages/access-control",
    file: "src/sign-in.test.ts",
    test: "joining from an invite > a busy access lock refuses the accept as retryable and spends nothing; the same code then joins",
    why: LIVE_LOCK,
  },
  {
    package: "packages/hangar-server",
    file: "src/schedulers.test.ts",
    test: "bundle freshness (F-5) > a pre-F-5 bundle falls back to mtimes and LABELS the answer approximate",
    why: FILE_TIME,
  },
  {
    package: "packages/hangar-server",
    file: "src/sign-in-routes.test.ts",
    test: "joining from an invite > with the access lock busy, a join answers 503 retryable and spends nothing; the code then joins",
    why: LIVE_LOCK,
  },
  {
    package: "packages/hangar-server",
    file: "src/spec-validation.test.ts",
    test: "the child check > a real child is given PATH alone: the harness's .env and bunfig.toml never apply",
    why: PRELOAD_SEEN,
  },
  {
    package: "apps/cli",
    file: "src/api-cmd.test.ts",
    test: "crewhaus api on this computer: which lock and which socket count > on Windows, the operating system's own start time decides whether the lock's pid is Home's",
    why: REAL_CLOCK,
  },
  {
    package: "apps/cli",
    file: "src/eval-bridge-smoke.test.ts",
    test: "eval bridge smoke — channel (channel-resume-turn) > both a history-less and a history-carrying sample run through the REAL runTurn",
    why: FILE_TIME,
  },
  {
    package: "apps/cli",
    file: "src/init-conversation.test.ts",
    test: "runConversationalInterview — resume > an interrupted interview resumes: ledger-seeded first assistant message, replayed history, no duplicate questions",
    why: FILE_TIME,
  },
  {
    package: "apps/cli",
    file: "src/init-conversation.test.ts",
    test: "runConversationalInterview — terminal failure mid-interview > a funding failure surfaces the classified FailureReport + saved-interview hint, and --resume completes the interview",
    why: FILE_TIME,
  },
  {
    package: "apps/cli",
    file: "src/lineage-real-tools.test.ts",
    test: "a run's own record, against the tools that write under a directory > JournalAppend refuses a stream that resolves into it, through runChatLoop",
    why: FILE_TIME,
  },
  {
    package: "apps/cli",
    file: "src/lineage-real-tools.test.ts",
    test: "a value on a NAME=value line, as a real tool prints it > GitDiff's patch: a send of the value after a resume is refused",
    why: FILE_TIME,
  },
  {
    package: "apps/cli",
    file: "src/lineage-real-tools.test.ts",
    test: "a value on a NAME=value line, as a real tool prints it > GitShow's file at a ref: a send of the value after a resume is refused",
    why: FILE_TIME,
  },
  {
    package: "apps/cli",
    file: "src/lineage-real-tools.test.ts",
    test: "a value on a NAME=value line, as a real tool prints it > GitShow's patch: a send of the value after a resume is refused",
    why: FILE_TIME,
  },
  {
    package: "apps/cli",
    file: "src/lineage-real-tools.test.ts",
    test: "a value on a NAME=value line, as a real tool prints it > Grep's path:line: form: a send of the value after a resume is refused",
    why: FILE_TIME,
  },
  {
    package: "apps/cli",
    file: "src/lineage-real-tools.test.ts",
    test: "a value on a NAME=value line, as a real tool prints it > Read of a commented-out line: a send of the value after a resume is refused",
    why: FILE_TIME,
  },
  {
    package: "apps/cli",
    file: "src/lineage-real-tools.test.ts",
    test: "a value on a NAME=value line, as a real tool prints it > Read of minified JSON: a send of the value after a resume is refused",
    why: FILE_TIME,
  },
  {
    package: "apps/cli",
    file: "src/run-approvals-e2e.test.ts",
    test: "the documented park → grant → resume round trip > `runs resume` accepts --ask-mode and forwards it to the resumed run",
    why: FILE_TIME,
  },
  {
    package: "apps/cli",
    file: "src/run-approvals-e2e.test.ts",
    test: "the documented park → grant → resume round trip > a granted approval is consumed on the next run and the tool actually executes",
    why: FILE_TIME,
  },
  {
    package: "apps/cli",
    file: "src/runs.test.ts",
    test: "resolveRunsResumeTarget > the resumed loop's running row continues the parked run and was started by a resume",
    why: FILE_TIME,
  },
  {
    package: "apps/cli",
    file: "src/sessions-cli.test.ts",
    test: "crewhaus sessions summarize (#57) > --evicted leaves a fresh session (and its transcript) untouched",
    why: FILE_TIME,
  },
  {
    package: "apps/cli",
    file: "src/watchme-report.test.ts",
    test: "runWatchmeReport > lock contention → locked outcome, nothing written",
    why: LIVE_LOCK,
  },
];

/** Test files that rightly register no test on Linux, so no report names them. */
export const WITHOUT_TESTS: readonly FileException[] = [];

type Report = { readonly files: ReadonlySet<string>; readonly failed: readonly string[] };

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };
const decode = (text: string): string =>
  text.replace(/&(?:#(\d+)|(\w+));/g, (whole, code, name) =>
    code !== undefined ? String.fromCodePoint(Number(code)) : (ENTITIES[name] ?? whole),
  );
const attribute = (tag: string, name: string): string =>
  decode(new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? "");
const nameOf = (file: string, test: string): string => `${file}: ${test}`;

/**
 * The files and the failed tests of bun's own JUnit report for `dir`. A suite inside a suite
 * is a describe. Bun names a file from the folder the process is in when the test ends, so a
 * file whose tests change folder is named by its whole path.
 */
function readReport(xml: string, dir: string): Report {
  const files = new Set<string>();
  const failed: string[] = [];
  const suites: string[] = [];
  let current = "";
  for (const [tag, closing, kind] of xml.matchAll(
    /<(\/?)(testsuite|testcase|failure|error)\b[^<>]*>/g,
  )) {
    if (kind === "testsuite") {
      if (closing !== "") suites.pop();
      else if (!tag.endsWith("/>")) suites.push(attribute(tag, "name"));
    } else if (closing === "" && kind === "testcase") {
      const named = attribute(tag, "file");
      const file = (isAbsolute(named) ? relative(dir, named) : named).replaceAll("\\", "/");
      files.add(file);
      current = nameOf(file, [...suites.slice(1), attribute(tag, "name")].join(" > "));
    } else if (closing === "") failed.push(current);
  }
  return { files, failed };
}

function tally(names: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return counts;
}

/** Run one package's tests `shift` days ahead and say everything that is wrong with the result. */
export async function checkPackage(
  dir: string,
  shift: number,
  expected: {
    readonly artifacts?: readonly Pick<Artifact, "file" | "test">[];
    readonly withoutTests?: readonly Pick<FileException, "file">[];
    readonly output?: "inherit" | "ignore";
  } = {},
): Promise<string[]> {
  const { artifacts = [], withoutTests = [], output = "inherit" } = expected;
  const temp = mkdtempSync(join(realpathSync(tmpdir()), "shifted-clock-report-"));
  try {
    const report = join(temp, "junit.xml");
    const proc = Bun.spawn(
      [
        process.execPath,
        "test",
        "src",
        // A slow runner is not an expired date: only a test that declares less gets less.
        "--timeout=60000",
        "--reporter=junit",
        `--reporter-outfile=${report}`,
      ],
      {
        cwd: dir,
        env: { ...process.env, SHIFT_DAYS: String(shift), BUN_OPTIONS: `--preload=${PRELOAD}` },
        stdin: "ignore",
        stdout: output,
        stderr: output,
      },
    );
    const code = await proc.exited;
    let xml = "";
    try {
      xml = readFileSync(report, "utf8");
    } catch {}
    const { files, failed } = readReport(xml, realpathSync(dir));
    if (files.size === 0) return [`no test reported a result (exit code ${code})`];

    const problems: string[] = [];
    const seen = tally(failed);
    const listed = tally(artifacts.map((a) => nameOf(a.file, a.test)));
    for (const name of new Set([...seen.keys(), ...listed.keys()])) {
      const times = seen.get(name) ?? 0;
      const rows = listed.get(name) ?? 0;
      if (rows === 0) problems.push(`${name}: failed`);
      else if (times === 0) problems.push(`${name}: is a listed artifact and did not fail`);
      else if (times !== rows) problems.push(`${name}: failed ${times} times, listed ${rows}`);
    }

    const silent = new Set(withoutTests.map((f) => f.file));
    for (const path of new Bun.Glob("src/**/*.test.{ts,tsx}").scanSync({ cwd: dir, dot: true })) {
      const file = path.replaceAll("\\", "/");
      if (!files.has(file) && !silent.delete(file)) {
        problems.push(`${file}: is not in the report, so it did not load or registered no test`);
      }
    }
    for (const file of silent) problems.push(`${file}: is listed as without tests and is not`);

    if (code !== 0 && failed.length === 0 && problems.length === 0) {
      problems.push(`exit code ${code}, and the report shows no failure`);
    }
    return problems;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [days = "45", ...only] = process.argv.slice(2);
  const shift = Number(days);
  const unknown = only.filter((name) => !(PACKAGES as readonly string[]).includes(name));
  if (!Number.isFinite(shift) || unknown.length > 0) {
    console.error(`usage: bun scripts/shifted-clock.ts [days] [${PACKAGES.join(" | ")}]…`);
    process.exit(2);
  }
  const found: string[] = [];
  for (const name of only.length > 0 ? only : PACKAGES) {
    console.log(`\n== ${name}, ${shift} days ahead`);
    const mine = (row: FileException) => row.package === name;
    const problems = await checkPackage(join(ROOT, name), shift, {
      artifacts: ARTIFACTS.filter(mine),
      withoutTests: WITHOUT_TESTS.filter(mine),
    });
    found.push(...problems.map((problem) => `${name}/${problem}`));
  }
  console.log(
    found.length === 0
      ? `\nOnly the listed artifacts failed ${shift} days ahead.`
      : `\n${shift} days ahead:\n${found.map((line) => `  ${line}`).join("\n")}`,
  );
  if (found.length > 0) process.exit(1);
}
