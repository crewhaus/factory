/**
 * Runs eight packages that keep dated records with the clock days ahead, to find a test that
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
import { dirname, join } from "node:path";

const ROOT = dirname(import.meta.dir);
const PRELOAD = join(ROOT, "scripts", "shifted-clock-preload.ts");

/**
 * Eight packages that keep records with a lifetime. Others do too, or test against these
 * packages' records (runtime-core, channel-adapter-base, people-service and more), and are
 * not run here: a pass says nothing about them.
 */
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

const BACKDATED =
  "the test dates a file by the moved clock with utimesSync, which stays on the real one";
const LIVE_LOCK =
  "the live lock this test holds looks old to statSync, which stays on the real clock";
const REAL_CLOCK = "the operating system says when a process started, on the real clock";
const READ_TWICE =
  "a file's time is read once through fs.promises, which moves with the clock, and once with lstatSync, which stays on the real one";
const PRELOAD_SEEN = "the test lists the child's whole environment, where the preload is";

/**
 * The tests that fail on Linux, where the job runs, only because this run moves one clock
 * and not the others. A test that fails twice under one name has two rows. A test that an
 * expired date fails never belongs here. A listed test fails already, so this run cannot say
 * whether it also holds a date that expires: keep the list short.
 */
export const ARTIFACTS: readonly Artifact[] = [
  {
    package: "packages/session-store",
    file: "src/index.test.ts",
    test: "evictExpiredSessions onBeforeEvict hook (#57) > a throwing hook never blocks eviction",
    why: BACKDATED,
  },
  {
    package: "packages/session-store",
    file: "src/index.test.ts",
    test: "evictExpiredSessions onBeforeEvict hook (#57) > fires the hook for each evicted session BEFORE unlinking",
    why: BACKDATED,
  },
  {
    package: "packages/session-store",
    file: "src/index.test.ts",
    test: "session-store — evictExpiredSessions (standalone TTL pass) > evicts expired sessions (file + sibling log) and returns their ids",
    why: BACKDATED,
  },
  {
    package: "packages/session-store",
    file: "src/index.test.ts",
    test: "session-store — evictExpiredSessions (standalone TTL pass) > honours custom ttlDays and the now seam",
    why: BACKDATED,
  },
  {
    package: "packages/session-store",
    file: "src/index.test.ts",
    test: "session-store — list and TTL eviction > T3 — backdating an mtime to >30 days evicts the file and its event log",
    why: BACKDATED,
  },
  {
    package: "packages/session-store",
    file: "src/index.test.ts",
    test: "session-store — list and TTL eviction > custom ttlDays is honoured",
    why: BACKDATED,
  },
  {
    package: "packages/session-store",
    file: "src/index.test.ts",
    test: "session-store — list and TTL eviction > list()-time eviction also unlinks the .events.jsonl watchme trace sibling",
    why: BACKDATED,
  },
  {
    package: "packages/session-store",
    file: "src/index.test.ts",
    test: "session-store — list stat() TOCTOU race (ENOENT skip) > eviction swallows unlink rejections (best-effort .catch arrows)",
    why: BACKDATED,
  },
  {
    package: "packages/control-records",
    file: "src/budget.test.ts",
    test: "holders carry their start time > another process's start time: read on Linux, could not tell elsewhere",
    why: REAL_CLOCK,
  },
  {
    package: "packages/control-service",
    file: "src/areas/knowledge.test.ts",
    test: "working memory > a clear is found by the files it moved",
    why: READ_TWICE,
  },
  {
    package: "packages/hangar-server",
    file: "src/schedulers.test.ts",
    test: "bundle freshness (F-5) > a pre-F-5 bundle falls back to mtimes and LABELS the answer approximate",
    why: BACKDATED,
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
    file: "src/index.test.ts",
    test: "crewhaus retention (item 35) > a real sweep deletes expired sessions, keeps audit day files, and appends verifiable evidence",
    why: BACKDATED,
  },
  {
    package: "apps/cli",
    file: "src/index.test.ts",
    test: "crewhaus retention (item 35) > purge --dry-run via the CLI leaves files intact and appends no evidence (F1 BLOCKER)",
    why: BACKDATED,
  },
  {
    package: "apps/cli",
    file: "src/index.test.ts",
    test: "crewhaus retention (item 35) > sweep --dry-run reports the would-delete set without deleting or appending evidence",
    why: BACKDATED,
  },
  {
    package: "apps/cli",
    file: "src/sessions-cli.test.ts",
    test: "crewhaus sessions summarize (#57) > --evicted: indexes the session BEFORE unlinking it",
    why: BACKDATED,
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
 * The files and the failed tests of bun's own JUnit report for the test files `present` in
 * `dir`. A suite inside a suite is a describe. Bun names a file from the folder the process is
 * in when the test ends: by its whole path, or from a folder above it by the end of that path.
 */
function readReport(xml: string, dir: string, present: ReadonlySet<string>): Report {
  const root = dir.replaceAll("\\", "/");
  const fileOf = (named: string): string => {
    const name = named.replaceAll("\\", "/");
    if (present.has(name)) return name;
    const same = [...present].filter((file) => {
      const path = `${root}/${file}`;
      return path === name || path.endsWith(`/${name}`);
    });
    return same.length === 1 ? (same[0] as string) : name;
  };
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
      const file = fileOf(attribute(tag, "file"));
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

/**
 * What bun's closing count says went wrong outside any test. The report leaves that out: a
 * describe that throws while its file loads is not in it, nor are its tests.
 */
export function errorsOutsideTests(printed: string): string[] {
  const count = [
    ...Bun.stripANSI(printed).matchAll(/^ \d+ pass\n((?: .*\n)*)Ran \d+ tests? across /gm),
  ].at(-1)?.[1];
  if (count === undefined) return ["bun's closing count of errors was not found"];
  const errors = /^ (\d+) errors?$/m.exec(count)?.[1];
  return errors === undefined ? [] : [`errors outside any test: ${errors} (see the log)`];
}

/** Pass `stream` on if asked to, until it or the process ends, and return the end of it. */
async function followOutput(
  stream: ReadableStream<Uint8Array>,
  exited: Promise<unknown>,
  show: boolean,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let end = "";
  const toEnd = (async () => {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      if (show) process.stderr.write(next.value);
      end = (end + decoder.decode(next.value, { stream: true })).slice(-16_384);
    }
  })();
  await exited;
  // What the process wrote is in the pipe by now, but a process that a test left running can
  // hold the pipe open for as long as it likes.
  await Promise.race([toEnd, Bun.sleep(2_000)]);
  await reader.cancel();
  return end;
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
        stderr: "pipe",
      },
    );
    const printed = await followOutput(proc.stderr, proc.exited, output === "inherit");
    const code = await proc.exited;
    let xml = "";
    try {
      xml = readFileSync(report, "utf8");
    } catch {}
    const present = new Set(
      [...new Bun.Glob("src/**/*.test.{ts,tsx}").scanSync({ cwd: dir, dot: true })].map((path) =>
        path.replaceAll("\\", "/"),
      ),
    );
    const { files, failed } = readReport(xml, realpathSync(dir), present);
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
    for (const file of present) {
      if (!files.has(file) && !silent.delete(file)) {
        problems.push(`${file}: is not in the report, so it did not load or registered no test`);
      }
    }
    for (const file of silent) problems.push(`${file}: is listed as without tests and is not`);

    // The exit code cannot show these where an artifact is listed: there it is never 0.
    problems.push(...errorsOutsideTests(printed));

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
