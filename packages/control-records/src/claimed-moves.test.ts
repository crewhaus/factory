/**
 * In eight ledgers an object moves by a claim, so its lines alone do not say what state it is in:
 * `foldStanding` does. This reads the production source of every package and holds it to that. A
 * `foldStates` on one of the eight, or a page of one, stands only where it is reviewed below. In
 * every other ledger the line is the move.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";

const ROOT = join(import.meta.dir, "..", "..", "..");

/** What names one of the eight ledgers. */
const EIGHT = [
  "decisionsLedger",
  "deploymentsLedger",
  "delegationsLedger",
  "standingRulesLedger",
  "changesLedger",
  "commandsLedgerOf",
  "workspaceCommandsLedger",
  "pluginGrantsLedger",
  "attentionActionsLedger",
];
const ONE_OF_EIGHT = new RegExp(`\\b(?:${EIGHT.join("|")})\\(`);
/** What names a ledger where the line is the move. */
const ANOTHER = /\b(?!ledgerFor\b|ledgerOf\b)\w*Ledger(?:At|Of)?\(/;

/**
 * The reviewed calls whose ledger is one of the eight, or can't be told from the call: how many the
 * file has, and why they may read lines alone.
 */
const REVIEWED: Readonly<Record<string, readonly [calls: number, why: string]>> = {
  "foldStates apps/cli/src/runs.ts": [2, "the run ledger"],
  "foldStates packages/attention/src/act/ledger.ts": [
    1,
    "it follows the answer of its own compare-and-set",
  ],
  "foldStates packages/control-records/src/connections.ts": [1, "connections"],
  "foldStates packages/harness-supervisor/src/run-rows.ts": [2, "the run ledger"],
  "readPage apps/cli/src/runs.ts": [1, "the run ledger"],
  "readPage packages/attention/src/act/threads.ts": [
    2,
    "which command added a message, and who gave it: no state",
  ],
  "readPage packages/control-records/src/people.ts": [1, "who a record names, whatever its state"],
  "readPage packages/control-records/src/project-records.ts": [
    1,
    "whether a line names a command, in ledgers of lines",
  ],
  "readPage packages/control-records/src/runs.ts": [1, "the run ledger"],
  "readPage packages/control-service/src/areas/delegation.ts": [
    1,
    "whether a line names a command; what is only claimed is asked for beside it",
  ],
  "readPage packages/control-service/src/assistant-rules.ts": [1, "a rule's history"],
  "readPage packages/control-service/src/budget.ts": [1, "the budget ledger"],
  "readPage packages/control-service/src/delegations.ts": [1, "a rule's history"],
  "readPage packages/control-service/src/pages.ts": [
    1,
    "which objects a page has; their states are laid over",
  ],
  "readPage packages/hangar-server/src/v1/decided-by.ts": [
    1,
    "when a rule was turned on, from its history",
  ],
  "readPage packages/hangar-server/src/v1/work.ts": [
    1,
    "which jobs there are; their states are laid over",
  ],
  "readPage packages/harness-supervisor/src/runfiles.ts": [1, "the runs that were pruned"],
  "readPage packages/runtime-core/src/run-ledger.ts": [1, "the run ledger"],
  "readPage packages/session-store/src/approvals/log.ts": [
    1,
    "the log of tool approvals, whose claims are read beside it",
  ],
  "readPage packages/tool-project/src/repo-discovery/store.ts": [1, "project sources"],
  "readPage packages/tool-work/src/work-items/delivery.ts": [1, "the publish and outcome records"],
};

type Call = { readonly key: string; readonly verdict: "eight" | "other" | "unknown" };

/** The text of the first argument of the call whose `(` is at `open`. */
function firstArgument(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i];
    if (c === "(" || c === "[" || c === "{") depth += 1;
    else if (c === ")" || c === "]" || c === "}") depth -= 1;
    if ((depth === 1 && c === "," && i > open) || depth === 0)
      return text.slice(open + 1, i).trim();
  }
  return text.slice(open + 1);
}

/** Which kind of ledger an expression names, by itself or by the last value its name was given. */
function ledgerOf(expression: string, before: string): Call["verdict"] {
  if (ONE_OF_EIGHT.test(expression)) return "eight";
  if (ANOTHER.test(expression)) return "other";
  if (!/^\w+$/.test(expression)) return "unknown";
  const given = [
    ...before.matchAll(new RegExp(`\\b(?:const|let) ${expression}\\b[^=;]*=([^;]*);`, "g")),
  ];
  const parameter = before.lastIndexOf(`${expression}: `);
  const last = given.at(-1);
  if (last === undefined || (last.index as number) < parameter) return "unknown";
  if (ONE_OF_EIGHT.test(last[1] as string)) return "eight";
  return ANOTHER.test(last[1] as string) ? "other" : "unknown";
}

function callsIn(file: string, text: string): Call[] {
  const out: Call[] = [];
  for (const match of text.matchAll(/\b(foldStates|readPage)\(/g)) {
    const at = match.index as number;
    if (/function $/.test(text.slice(0, at)) || /^\s*(?:\*|\/\/)/.test(lineAt(text, at))) continue;
    const verdict = ledgerOf(firstArgument(text, at + match[0].length - 1), text.slice(0, at));
    out.push({ key: `${match[1]} ${file}`, verdict });
  }
  return out;
}

const lineAt = (text: string, at: number): string =>
  text.slice(text.lastIndexOf("\n", at) + 1, text.indexOf("\n", at));

/** Every production source of the repository's packages and apps, by its path from the root. */
function* sources(): Iterable<readonly [file: string, text: string]> {
  for (const area of ["packages", "apps"]) {
    for (const name of readdirSync(join(ROOT, area))) {
      const src = join(ROOT, area, name, "src");
      if (!existsSync(src)) continue;
      for (const entry of readdirSync(src, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile() || !/\.ts$/.test(entry.name) || /\.test\.ts$/.test(entry.name))
          continue;
        const path = join(entry.parentPath, entry.name);
        const file = relative(ROOT, path).split(sep).join("/");
        if (/__test__|__fixtures__|test-helpers|\/hangar-e2e\//.test(file)) continue;
        yield [file, readFileSync(path, "utf8")];
      }
    }
  }
}

describe("what state an object is in", () => {
  test("is read with its claimed moves in the ledgers that move by claims", () => {
    const seen = new Map<string, number>();
    let calls = 0;
    for (const [file, text] of sources()) {
      if (file === "packages/control-records/src/ledger.ts") continue;
      for (const { key, verdict } of callsIn(file, text)) {
        calls += 1;
        if (verdict !== "other") seen.set(key, (seen.get(key) ?? 0) + 1);
      }
    }
    // The search finds what it looks for.
    expect(calls).toBeGreaterThan(40);
    const reviewed = Object.entries(REVIEWED).map(([key, [count]]) => [key, count]);
    expect([...seen].sort()).toEqual(reviewed.sort() as never);
  }, 20_000); // reads every package's source

  test("the search tells the ledgers apart", () => {
    const verdicts = (text: string) => callsIn("f.ts", text).map((call) => call.verdict);
    expect(verdicts("const f = foldStates(decisionsLedger(dir));")).toEqual(["eight"]);
    expect(verdicts("const l = commandsLedgerOf(dir);\nreadPage(l, { limit: 1 });")).toEqual([
      "eight",
    ]);
    expect(verdicts("const l = runsLedger(dir);\nfoldStates(l);")).toEqual(["other"]);
    expect(verdicts("function f(ledger: Ledger) {\n  return foldStates(ledger);\n}")).toEqual([
      "unknown",
    ]);
    expect(verdicts("foldStates(ledgerFor(choice, root))")).toEqual(["unknown"]);
    expect(verdicts(" * foldStates(ledger) reads lines\n// readPage(ledger)\n")).toEqual([]);
  });
});
