/**
 * Lists every use of a harness's digest key, so a new use has to declare itself: this test
 * fails until it has a row saying what the key is used for. Every mention of the two
 * functions that hand the key out is a use, called or passed on, except a call whose own
 * arguments name another key file (`{ file: … }`, as the dedupe key's do).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

const REPO = join(import.meta.dir, "..", "..", "..");

type Row = {
  readonly file: string;
  /** How many times the file takes the default key, or hands on a way to. */
  readonly calls: number;
  /** What the key is used for. */
  readonly why: string;
};

const CONSUMERS: readonly Row[] = [
  {
    file: "packages/hangar-server/src/feedback-ops.ts",
    calls: 1,
    why: "The revision of a suggestion, which a confirm sends back; none is stored.",
  },
  {
    file: "packages/hangar-server/src/v1/knowledge-thredz.ts",
    calls: 1,
    why: "The digest of each field a command may have set, on its receipt.",
  },
  {
    file: "packages/hangar-server/src/v1/knowledge-writes.ts",
    calls: 2,
    why: "Makes sure a key exists before a target or a personal mark needs one; no digest is made here.",
  },
  {
    file: "packages/hangar-server/src/knowledge-observe.ts",
    calls: 1,
    why: "Compares a record's fields with the digests an interrupted command left.",
  },
  {
    file: "packages/control-service/src/areas/knowledge.ts",
    calls: 1,
    why: "Finds the personal fact a receipt names by its handle.",
  },
  {
    file: "packages/channel-adapter-base/src/inbound.ts",
    calls: 1,
    why: "The references a run's trigger is given, written once on it.",
  },
  {
    file: "packages/tool-work/src/workspace/engine.ts",
    calls: 1,
    why: "Names the file a blocked publish was about, on that one line.",
  },
  {
    file: "packages/knowledge-index/src/usage.ts",
    calls: 1,
    why: "Names the item a use is about, on that use's line.",
  },
  {
    file: "packages/knowledge-index/src/erasure.ts",
    calls: 1,
    why: "Who ran an erasure, written once on its own receipt.",
  },
  {
    file: "packages/knowledge-index/src/context.ts",
    calls: 1,
    why: "The handle a personal row is shown under, made at each read.",
  },
  {
    file: "packages/runtime-core/src/run-records.ts",
    calls: 2,
    why: "The fingerprints one run compares within itself.",
  },
  {
    file: "packages/control-service/src/actor.ts",
    calls: 1,
    why: "Names the caller, to find what they hid from themselves.",
  },
  {
    file: "packages/control-service/src/deployments.ts",
    calls: 2,
    why: "Asks whether the key can be read, and names who activated a build.",
  },
  {
    file: "packages/control-service/src/ledgers.ts",
    calls: 2,
    why: "The digest of a command's request, and who sent it, on its line.",
  },
  {
    file: "packages/control-service/src/delegations.ts",
    calls: 2,
    why: "The digest of a rule's page as it reads now, to confirm the one shown.",
  },
  {
    file: "packages/control-service/src/decisions.ts",
    calls: 2,
    why: "Names the local person who acted, on the line being written. A vote is counted under the dedupe key.",
  },
  {
    file: "packages/control-service/src/recovery.ts",
    calls: 1,
    why: "Compares who queued a run with this computer's own user, before an automatic retry.",
  },
  {
    file: "packages/quality-service/src/digests.ts",
    calls: 1,
    why: "The digest of a proposed change, compared when it is applied.",
  },
  {
    file: "apps/cli/src/harness-cmd.ts",
    calls: 1,
    why: "Who adopted a harness, written once on its registry row.",
  },
  {
    file: "apps/cli/src/daemon-cmd.ts",
    calls: 2,
    why: "Who started a daemon, written once on that start's records.",
  },
  {
    file: "apps/cli/src/knowledge-edit-cmd.ts",
    calls: 1,
    why: "Makes sure a key exists before a fact is marked personal; no digest is made here.",
  },
  {
    file: "apps/cli/src/rehearse-cmd.ts",
    calls: 1,
    why: "Who asked for the work a rehearsal does, in the copy it runs in and nowhere else.",
  },
  {
    file: "packages/hangar-e2e/src/seed/knowledge.ts",
    calls: 1,
    why: "A seeded harness's usage lines name their items as a run's do. Never published.",
  },
];

/** Comments and string contents blanked, so prose and messages never read as a call. */
function codeOf(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(
      /(^|[^:"'`\\])\/\/[^\n]*/g,
      (m, lead: string) => lead + " ".repeat(m.length - lead.length),
    )
    .replace(/"(?:[^"\\\n]|\\.)*"/g, (m) => `"${" ".repeat(Math.max(0, m.length - 2))}"`);
}

/** Uses whose call names another key file through a variable, so no reader of one call sees it. */
const OTHER_FILE: ReadonlyMap<string, number> = new Map([
  // `const file = { file: paths.subjectKey }`, for the key it makes and the key it reads.
  ["packages/access-control/src/device-requests.ts", 2],
]);

const NAMES = "(?:ensureDigestKey|readDigestKey)";

/** An import or a re-export, with nothing renamed: it brings a name in and takes no key. */
const BRINGS_IN = /\b(?:import|export)\s+(?:type\s+)?\{[^}]*\}\s*from\b/g;

/** A call's arguments from its opening parenthesis, across lines, or `undefined`. */
function argumentsAt(code: string, open: number): readonly string[] | undefined {
  let depth = 0;
  let from = open + 1;
  const out: string[] = [];
  for (let i = open; i < code.length; i += 1) {
    const c = code[i] as string;
    if ("([{".includes(c)) depth += 1;
    else if (")]}".includes(c)) depth -= 1;
    if (depth === 0 || (depth === 1 && c === ",")) {
      out.push(code.slice(from, i).trim());
      from = i + 1;
    }
    if (depth === 0) return out.filter((argument) => argument !== "");
  }
  return undefined;
}

/** Whether these arguments are a directory and an object that names a key file itself. */
const namesAFile = (args: readonly string[] | undefined): boolean =>
  args?.length === 2 && /^\{\s*file\s*(?::(?!\s*undefined\b)[\s\S]*)?,?\s*\}$/.test(args[1] ?? "");

/** How many times one file takes the default key, or hands on a function that would. */
function defaultKeyUses(source: string): number {
  const code = codeOf(source).replace(BRINGS_IN, (statement) =>
    new RegExp(`\\b${NAMES}\\s+as\\b`).test(statement) ? statement : "",
  );
  let uses = 0;
  for (const match of code.matchAll(new RegExp(`\\b${NAMES}\\b(\\s*\\()?`, "g"))) {
    const open = match[1] === undefined ? -1 : (match.index ?? 0) + match[0].length - 1;
    if (open === -1 || !namesAFile(argumentsAt(code, open))) uses += 1;
  }
  return uses;
}

function sourcesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const at = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourcesUnder(at));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(at);
  }
  return out;
}

/** The module that defines both functions. */
const DEFINES = "packages/control-records/src/digest.ts";

function found(): { readonly read: number; readonly calls: ReadonlyMap<string, number> } {
  const calls = new Map<string, number>();
  let read = 0;
  for (const group of ["packages", "apps"]) {
    for (const name of readdirSync(join(REPO, group))) {
      const src = join(REPO, group, name, "src");
      if (!existsSync(src)) continue;
      for (const path of sourcesUnder(src)) {
        read += 1;
        const file = relative(REPO, path).split("\\").join("/");
        if (file === DEFINES) continue;
        const n = defaultKeyUses(readFileSync(path, "utf8")) - (OTHER_FILE.get(file) ?? 0);
        if (n !== 0) calls.set(file, n);
      }
    }
  }
  return { read, calls };
}

/** What is wrong with the list: a consumer with no row, a changed count, a row for nothing. */
function problems(calls: ReadonlyMap<string, number>, rows: readonly Row[]): string[] {
  const out: string[] = [];
  const listed = new Map(rows.map((r) => [r.file, r]));
  for (const [file, n] of calls) {
    const row = listed.get(file);
    if (row === undefined) out.push(`${file}: no row says what it uses the key for`);
    else if (row.calls !== n) out.push(`${file}: ${n} calls, its row says ${row.calls}`);
  }
  for (const row of rows) if (!calls.has(row.file)) out.push(`${row.file}: a row for no call`);
  return out;
}

describe("who takes the harness's digest key", () => {
  test("every use is listed, with what the key is for", () => {
    const { read, calls } = found();
    expect(read).toBeGreaterThan(500);
    expect(calls.size).toBeGreaterThan(10);
    expect(problems(calls, CONSUMERS)).toEqual([]);
    for (const row of CONSUMERS) expect(row.why.length).toBeGreaterThan(20);
  }, 20_000); // reads every source file in the repository once

  test("a new consumer, a changed count and a stale row are each reported", () => {
    const { calls } = { calls: new Map([["packages/new/src/a.ts", 1]]) };
    expect(problems(calls, [])).toEqual([
      "packages/new/src/a.ts: no row says what it uses the key for",
    ]);
    const row: Row = { file: "packages/new/src/a.ts", calls: 2, why: "x" };
    expect(problems(calls, [row])).toEqual(["packages/new/src/a.ts: 1 calls, its row says 2"]);
    expect(problems(new Map(), [row])).toEqual(["packages/new/src/a.ts: a row for no call"]);
  });

  test("a call is counted by its arguments, wherever the line breaks", () => {
    expect(defaultKeyUses("const k = await ensureDigestKey(dir);")).toBe(1);
    expect(defaultKeyUses("await readDigestKey(\n  harness.dir,\n);")).toBe(1);
    expect(defaultKeyUses("await (opts.key ?? ensureDigestKey)(dir);")).toBe(1);
    expect(defaultKeyUses("await ensureDigestKey(join(a, b));")).toBe(1);
    expect(defaultKeyUses("await ensureDigestKey(dir, {\n  file: other(a, b),\n});")).toBe(0);
    expect(defaultKeyUses("await readDigestKey(dir, { file });")).toBe(0);
    expect(defaultKeyUses("// ensureDigestKey(dir)\n/* readDigestKey(dir) */")).toBe(0);
    expect(defaultKeyUses('say("ensureDigestKey(dir)");')).toBe(0);
    expect(defaultKeyUses('import { a, ensureDigestKey } from "x";')).toBe(0);
    expect(defaultKeyUses('export {\n  ensureDigestKey,\n  readDigestKey,\n} from "x";')).toBe(0);
  });

  test("a use is counted however the function is reached, and unless it names a file", () => {
    for (const form of [
      "await ensureDigestKey(dir, {});",
      "await ensureDigestKey(dir, undefined);",
      "await ensureDigestKey(dir, { file: undefined });",
      "await readDigestKey(dir, options);",
      "const key = make ? ensureDigestKey : given;\nawait key(dir);",
      "await (make ? readDigestKey : given)(dir);",
      "open({ digestKey: ensureDigestKey });",
      "await records.readDigestKey(dir);",
      'import { ensureDigestKey as key } from "x";\nawait key(dir);',
    ]) {
      expect([form, defaultKeyUses(form)]).toEqual([form, 1]);
    }
  });
});
