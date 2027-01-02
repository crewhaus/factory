/**
 * What a copy keeps of the calls a person allowed for good, and of the questions runs were
 * started with: not those of a conversation that used a profile, in any place that repeats them.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ProposalRow, StandingRuleRow } from "@crewhaus/control-records";
import { callsLeftOut } from "./copy-calls";
import { leaveOutConversationLines, undecidedIn } from "./run-tokens";

const [USED, PLAIN] = ["sess_00000000000000a1", "sess_00000000000000b2"] as const;
const usedBy = { sessions: new Set([USED]), undetermined: false };
const untold = { sessions: new Set<string>(), undetermined: true };
const AT = "2026-11-20T00:00:00.000Z";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "copy-calls-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const put = (rel: string, text: string): void => {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
};
const lines = (...rows: readonly unknown[]): string =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join("");
const read = (rel: string): string => readFileSync(join(dir, rel), "utf8");
/** Every file that holds `word`. */
const holding = (word: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
    .filter((rel) => read(rel).includes(word))
    .map((rel) => rel.split("\\").join("/"))
    .sort();

const call = (word: string): string => `Bash(echo ${word})`;
const rule = (id: string, word: string, over: Partial<StandingRuleRow>): StandingRuleRow => ({
  id,
  kind: "allow",
  tool: "Bash",
  pattern: call(word),
  createdBy: "prn_1",
  reason: "approval",
  createdAt: AT,
  expiresAt: AT,
  state: "active",
  ...over,
});
const request = (id: string, word: string, derivedFrom: string): ProposalRow => ({
  id,
  kind: "standing-rule-proposal",
  createdAt: AT,
  expiresAt: AT,
  requiredClass: "owner",
  derivedFrom,
  proposedBy: "prn_1",
  terms: { ruleKind: "allow", tool: "Bash", pattern: call(word), expiresAt: AT },
  state: "granted",
});
const claim = (record: { readonly id: string }) =>
  lines({ v: 1, claim: `gen/${record.id}/1`, at: AT, seg: 1, record });
const RULES = "run/control/standing-rules.jsonl";
const DECISIONS = "run/control/decisions/000001.jsonl";

/** A used conversation's calls and another's, allowed at once and on an owner's yes. */
function seed(): void {
  put(
    "sessions/approvals.jsonl",
    lines(
      { id: "appr_used", sessionId: USED, input: {} },
      { id: "appr_plain", sessionId: PLAIN, input: {} },
    ),
  );
  const rules = [
    rule("rule_used", "SECRET one", { derivedFrom: "appr_used" }),
    rule("rule_asked", "SECRET two", { proposal: "dec_used", reason: "proposal" }),
    rule("rule_gone", "SECRET three", { derivedFrom: "appr_not_here" }),
    rule("rule_plain", "ordinary", { derivedFrom: "appr_plain" }),
    rule("rule_also_asked", "ordinary too", { proposal: "dec_plain", reason: "proposal" }),
    rule("rule_hand", "mine", {}),
    // The same call allowed in both, and for the other it still stands.
    rule("rule_both", "both", { derivedFrom: "appr_used" }),
    rule("rule_also", "both", { derivedFrom: "appr_plain" }),
  ];
  put(RULES, lines(...rules, { ...rules[0], state: "revoked", revokedAt: AT }));
  const requests = [
    request("dec_used", "SECRET two", "appr_used"),
    request("dec_plain", "ordinary too", "appr_plain"),
  ];
  const other = { id: "dec_other", kind: "deploy-quorum", state: "pending" };
  put(DECISIONS, lines(...requests, other));
  for (const row of [...rules, ...requests, other]) {
    put(`run/control/claims/gen/${row.id}/1.json`, claim(row));
  }
  const allowed = [
    "SECRET one",
    "SECRET two",
    "SECRET three",
    "ordinary",
    "mine",
    "both",
    "by hand",
  ];
  const settings = {
    hooks: { a: "é" },
    permissions: {
      mode: "default",
      rules: [
        { type: "alwaysAsk", pattern: "Bash(rm *)" },
        ...allowed.map((word) => ({ type: "alwaysAllow", pattern: call(word) })),
      ],
    },
  };
  for (const name of ["settings.json", "settings.json.bak"]) put(name, JSON.stringify(settings));
  const start = (runId: string, over: object) => ({ runId, kind: "interactive", ...over });
  const argv = (word: string) => ["crewhaus", "run", "a.yaml", "--prompt", word, "--trace", "x"];
  put(
    "run/runs.jsonl",
    lines(
      start("exec_1", { argv: argv("SECRET question") }),
      start("exec_2", { argv: argv("ordinary question") }),
      start("exec_3", { argv: argv("SECRET, nobody knows whose") }),
      { runId: "exec_1", sessionId: USED, exitCode: 0 },
      { runId: "exec_2", sessionId: PLAIN },
    ),
  );
  for (const [kind, word] of [
    ["agent", "SECRET spec"],
    ["person", "ordinary spec"],
    ["process", "a setup's spec"],
  ]) {
    put(`run/spec/drafts/${kind}.json`, lines({ v: 1, at: AT, actor: { kind }, text: word }));
  }
}

describe("what a harness keeps of its calls and questions, in a copy", () => {
  test("goes with the conversation it was made in, in every place that repeats it", () => {
    seed();
    expect(holding("SECRET").length).toBeGreaterThan(8);
    expect(undecidedIn(dir, { ...usedBy, runs: [], startedBy: [] })).toEqual([]);
    const left = leaveOutConversationLines(dir, usedBy);
    expect(left).toMatchObject({ rules: 5, questions: 2, drafts: 1, approvals: 1, damaged: [] });
    expect(readdirSync(join(dir, "run/spec/drafts")).sort()).toEqual([
      "person.json",
      "process.json",
    ]);
    expect(holding("SECRET")).toEqual([]);
    const ids = (rel: string) =>
      read(rel)
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).id);
    expect(ids(RULES)).toEqual(["rule_plain", "rule_also_asked", "rule_hand", "rule_also"]);
    expect(ids(DECISIONS)).toEqual(["dec_plain", "dec_other"]);
    expect(existsSync(join(dir, "run/control/claims/gen/rule_both/1.json"))).toBe(false);
    expect(existsSync(join(dir, "run/control/claims/gen/dec_other/1.json"))).toBe(true);
    for (const name of ["settings.json", "settings.json.bak"]) {
      const { hooks, permissions } = JSON.parse(read(name));
      expect([hooks, permissions.mode]).toEqual([{ a: "é" }, "default"]);
      // An entry no record names is a person's own.
      expect(permissions.rules.map((each: { pattern: string }) => each.pattern)).toEqual([
        "Bash(rm *)",
        ...["ordinary", "mine", "both", "by hand"].map(call),
      ]);
    }
    const starts = read("run/runs.jsonl").trim().split("\n");
    expect(JSON.parse(starts[0] as string).argv).toEqual([
      "crewhaus",
      "run",
      "a.yaml",
      "--trace",
      "x",
    ]);
    expect(starts[1]).toContain("ordinary question");
  });

  test("goes of everyone when it can't be told, and a person's own rule stays", () => {
    seed();
    leaveOutConversationLines(dir, untold);
    expect(["SECRET", "both"].map(holding)).toEqual([[], []]);
    expect(holding("ordinary")).toEqual(["run/spec/drafts/person.json"]);
    expect(holding(call("mine"))).toContain(RULES);
  });

  test("is as it was where no such conversation is, and with nothing of it there", () => {
    seed();
    const before = holding("").map(read);
    leaveOutConversationLines(dir, { sessions: new Set(), undetermined: false });
    expect(holding("").map(read)).toEqual(before);
    rmSync(dir, { recursive: true });
    mkdirSync(dir);
    put("settings.json", "{ not json");
    expect(callsLeftOut(dir, usedBy)).toEqual({
      edits: [],
      rules: 0,
      questions: 0,
      drafts: 0,
      damaged: [],
    });
  });

  test("goes where a part can't be read, which is named, and the only copy left refuses", () => {
    const cut = '{"id":"rule_x","pattern":"Bash(SECRET';
    const damage: Readonly<Record<string, string>> = {
      [RULES]: cut,
      [DECISIONS]: cut,
      "run/control/claims/gen/rule_used/1.json": cut,
      "settings.json": cut,
      "run/runs.jsonl": '{"runId":"exec_9","argv":["--prompt","SECRET',
      "run/spec/drafts/cut.json": '{"v":1,"text":"SECRET',
    };
    for (const [rel, text] of Object.entries(damage)) {
      seed();
      put(rel, rel.endsWith(".jsonl") ? `${read(rel)}${text}` : text);
      // Without every rule's row, nobody can say which calls the settings allow are whose.
      const named = rel === RULES ? [rel, "settings.json", "settings.json.bak"] : [rel];
      expect(undecidedIn(dir, { ...usedBy, runs: [], startedBy: [] })).toEqual(named);
      const before = holding("").map(read);
      expect(() => leaveOutConversationLines(dir, usedBy, { unreadPart: "refuse" })).toThrow(
        `${rel} could not be read`,
      );
      expect(holding("").map(read)).toEqual(before);
      expect(leaveOutConversationLines(dir, usedBy).damaged).toEqual(named);
      expect([rel, holding("SECRET")]).toEqual([rel, []]);
    }
  });

  test("goes by what the text says, however it is written, and the rest keeps every letter", () => {
    const [theirs, other] = [call("中文 é SECRET"), call("中é mine")];
    /** As another writer may have: each letter past ASCII as an escape. */
    const escaped = (value: unknown) =>
      JSON.stringify(value).replace(
        /[^ -~]/g,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
      );
    put("sessions/approvals.jsonl", lines({ id: "appr_used", sessionId: USED, input: {} }));
    put(RULES, lines({ ...rule("rule_used", "", { derivedFrom: "appr_used" }), pattern: theirs }));
    const settings = {
      hooks: { a: "é中" },
      permissions: {
        rules: [theirs, other].map((pattern) => ({ type: "alwaysAllow", pattern })),
      },
    };
    const kept = { ...settings, permissions: { rules: settings.permissions.rules.slice(1) } };
    for (const text of [JSON.stringify(settings), escaped(settings)]) {
      put("settings.json", text);
      const { rules, damaged } = callsLeftOut(dir, usedBy);
      expect([rules, damaged]).toEqual([1, []]);
      const copy = mkdtempSync(join(tmpdir(), "copy-calls-text-"));
      cpSync(dir, copy, { recursive: true });
      leaveOutConversationLines(copy, usedBy);
      const left = readFileSync(join(copy, "settings.json"), "utf8");
      rmSync(copy, { recursive: true });
      expect(JSON.parse(left)).toEqual(kept);
      expect(left).toContain("é中");
    }
    // The same of a rule's record, and of a start's command.
    put(
      RULES,
      `${escaped({ ...rule("rule_used", "", { derivedFrom: "appr_used" }), pattern: theirs })}\n`,
    );
    put("settings.json", JSON.stringify(settings));
    const argv = ["crewhaus", "run", "é中.yaml", "--prompt", "SECRET"];
    put("run/runs.jsonl", lines({ runId: "exec_1", sessionId: USED, argv }));
    leaveOutConversationLines(dir, usedBy);
    expect([holding("SECRET"), JSON.parse(read("settings.json"))]).toEqual([[], kept]);
    expect(JSON.parse(read("run/runs.jsonl")).argv).toEqual(argv.slice(0, 3));
  });

  test("goes where its bytes are no text, which is named, and a line beside it keeps its own", () => {
    seed();
    const no = Buffer.from([0xff, 0xfe]);
    const cut = (text: string) => {
      const [before, after] = text.split("@") as [string, string];
      return Buffer.concat([Buffer.from(before), no, Buffer.from(after)]);
    };
    const settings = { permissions: { rules: [{ type: "alwaysAllow", pattern: call("@") }] } };
    writeFileSync(join(dir, "settings.json"), cut(JSON.stringify(settings)));
    const row = { runId: "exec_9", argv: ["crewhaus", "--prompt", "@"] };
    const plain = lines({ runId: "exec_2", argv: ["crewhaus", "é中"], sessionId: PLAIN });
    writeFileSync(
      join(dir, "run/runs.jsonl"),
      Buffer.concat([cut(`${JSON.stringify(row)}\n`), Buffer.from(plain)]),
    );
    expect(leaveOutConversationLines(dir, usedBy).damaged).toEqual([
      "run/runs.jsonl",
      "settings.json",
    ]);
    expect(existsSync(join(dir, "settings.json"))).toBe(false);
    expect(read("run/runs.jsonl")).toBe(plain);
  });

  test("a start of theirs keeps what it was started with, and no word a person wrote", () => {
    const G = "grun_00000000000000a1";
    const program = ["bun", "--no-env-file", "dist/agent.ts"];
    const cases: readonly (readonly [unknown, unknown])[] = [
      [
        [...program, "--resume", G, "SECRET"],
        [...program, "--resume", G],
      ],
      [[...program, "--verbose", "SECRET", "--trace", "x"], program],
      ["crewhaus run --prompt SECRET", []],
    ];
    const rows = cases.map(([argv], i) => ({ runId: `exec_${i}`, argv, sessionId: USED }));
    const whole = { runId: "exec_9", argv: [...program, "--streaming"], sessionId: USED };
    const other = { runId: "exec_8", argv: [...program, "--verbose", "mine"], sessionId: PLAIN };
    put("run/runs.jsonl", lines(...rows, whole, other));
    expect(leaveOutConversationLines(dir, usedBy)).toMatchObject({ questions: 3, damaged: [] });
    const left = read("run/runs.jsonl")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).argv);
    expect(left).toEqual([...cases.map(([, kept]) => kept), whole.argv, other.argv]);
    // A line that can't be read may hold any word, whatever it has the look of.
    for (const line of [
      '{"runId":"exec_7","argv":["crewhaus","SECRET',
      'run","c.yaml","--model","m","--prompt","SECRET"]}',
      ',"run","c.yaml","--resume","grun_00000000000000a1","SECRET"],"startedAt":"x"}',
      '{"runId":"exec_7","\\u0061rgv":["--prompt","SECRET',
      'SECRET"],"startedAt":"x"}',
      '{"runId":"exec_7","exitCode":',
    ]) {
      for (const text of [`${line}\n${lines(other, whole)}`, `${lines(other, whole)}${line}`]) {
        put("run/runs.jsonl", text);
        expect([line, leaveOutConversationLines(dir, usedBy).damaged]).toEqual([
          line,
          ["run/runs.jsonl"],
        ]);
        expect(read("run/runs.jsonl")).toBe(lines(other, whole));
      }
    }
  });

  /** The patterns the settings at `root` still allow. */
  const allowedIn = (root: string): string[] =>
    JSON.parse(readFileSync(join(root, "settings.json"), "utf8"))
      .permissions.rules.filter((each: { type: string }) => each.type === "alwaysAllow")
      .map((each: { pattern: string }) => each.pattern);
  const OTHERS = ["ordinary", "mine", "both", "by hand"].map(call);

  /** A copy of the harness without what `gone` picks, filtered by what the harness knows. */
  function copied(gone: readonly string[]): { copy: string; left: { rules: number } } {
    const copy = mkdtempSync(join(tmpdir(), "copy-calls-copy-"));
    try {
      cpSync(dir, copy, { recursive: true });
      for (const rel of gone) rmSync(join(copy, rel), { recursive: true });
      return { copy, left: leaveOutConversationLines(copy, usedBy, { live: dir }) };
    } catch (err) {
      rmSync(copy, { recursive: true, force: true });
      throw err;
    }
  }

  test("goes from the settings of a copy without the records, by the harness's own", () => {
    seed();
    const before = holding("").map(read);
    const claims = "run/control/claims";
    for (const gone of [["run/control"], [RULES], [RULES, claims], [RULES, DECISIONS, claims]]) {
      const { copy, left } = copied(gone);
      expect([gone, allowedIn(copy), left.rules > 0]).toEqual([gone, OTHERS, true]);
      rmSync(copy, { recursive: true });
    }
    // Without the approval requests the copy still says whose each rule is.
    const { copy } = copied(["sessions"]);
    expect(allowedIn(copy)).toEqual(OTHERS);
    expect(readFileSync(join(copy, RULES), "utf8")).toContain("rule_plain");
    rmSync(copy, { recursive: true });
    expect(holding("").map(read)).toEqual(before);
  });

  test("goes from the settings when a claim alone names the rule", () => {
    seed();
    rmSync(join(dir, RULES));
    leaveOutConversationLines(dir, usedBy);
    expect([holding("SECRET"), allowedIn(dir)]).toEqual([[], OTHERS]);
  });

  test("goes with every call no rule names, where the harness can't say which rules there are", () => {
    const claims = "run/control/claims/gen";
    const spoiled: readonly (readonly [string, () => void])[] = [
      [RULES, () => put(RULES, `${read(RULES)}{"id":"rule_x`)],
      [
        RULES,
        () => {
          rmSync(join(dir, RULES));
          mkdirSync(join(dir, RULES));
        },
      ],
      [`${claims}/rule_new/1.json`, () => put(`${claims}/rule_new/1.json`, "{")],
      [
        claims,
        () => {
          rmSync(join(dir, claims), { recursive: true });
          put(claims, "");
        },
      ],
    ];
    for (const [place, spoil] of spoiled) {
      seed();
      spoil();
      // What could not be read is named beside the settings, to a retire too.
      const named = [place, "settings.json", "settings.json.bak"];
      expect(undecidedIn(dir, { ...usedBy, runs: [], startedBy: [] })).toEqual(named);
      const { copy, left } = copied(["run/control"]);
      // Another conversation's that a rule still names stays, and so does a person's own rule.
      expect(allowedIn(copy)).toEqual(OTHERS.filter((each) => each !== call("by hand")));
      expect(left).toMatchObject({ damaged: named });
      rmSync(copy, { recursive: true });
      rmSync(dir, { recursive: true });
      mkdirSync(dir);
    }
  });

  test("goes with every call no rule names, where the records of a harness may be lost", () => {
    const settings = ["settings.json", "settings.json.bak"];
    // All of them are gone, or others were made since.
    for (const [gone, left] of [
      ["run", []],
      ["none", [call("mine")]],
    ] as const) {
      seed();
      if (gone === "run") rmSync(join(dir, gone), { recursive: true });
      expect([gone, leaveOutConversationLines(dir, untold).damaged]).toEqual([gone, settings]);
      expect([gone, allowedIn(dir)]).toEqual([gone, left]);
      rmSync(dir, { recursive: true });
      mkdirSync(dir);
    }
    // Where it can be told who used a profile, none there means there never was one.
    seed();
    rmSync(join(dir, "run"), { recursive: true });
    expect(leaveOutConversationLines(dir, usedBy).damaged).toEqual([]);
    expect(allowedIn(dir)).toContain(call("by hand"));
  });

  test("goes with every call no rule names, where one was allowed for good and its rule is gone", () => {
    for (const [session, id, damaged] of [
      [USED, "appr_lost", ["settings.json", "settings.json.bak"]],
      [PLAIN, "appr_lost", []],
      // With its rule on record nothing is missing.
      [USED, "appr_used", []],
    ] as const) {
      seed();
      const asked = { id, sessionId: session, input: {} };
      const rows = lines(asked, { ...asked, decision: "grant", always: true });
      put("sessions/approvals.jsonl", `${read("sessions/approvals.jsonl")}${rows}`);
      expect([id, leaveOutConversationLines(dir, usedBy).damaged]).toEqual([id, damaged]);
      expect(allowedIn(dir).includes(call("by hand"))).toBe(damaged.length === 0);
      expect(allowedIn(dir)).toContain(call("ordinary"));
      rmSync(dir, { recursive: true });
      mkdirSync(dir);
    }
  });

  test.skipIf(process.platform === "win32")("is not looked for behind a link", () => {
    seed();
    const away = mkdtempSync(join(tmpdir(), "copy-calls-away-"));
    writeFileSync(join(away, "rules.jsonl"), read(RULES));
    rmSync(join(dir, RULES));
    symlinkSync(join(away, "rules.jsonl"), join(dir, RULES));
    leaveOutConversationLines(dir, usedBy);
    expect(readFileSync(join(away, "rules.jsonl"), "utf8")).toContain("SECRET");
    // Nor are the claims, and the link is named.
    rmSync(join(dir, RULES));
    seed();
    const moves = "run/control/claims/gen";
    cpSync(join(dir, moves), join(away, "gen"), { recursive: true });
    rmSync(join(dir, moves), { recursive: true });
    symlinkSync(join(away, "gen"), join(dir, moves));
    const named = [moves, "settings.json", "settings.json.bak"];
    expect(undecidedIn(dir, { ...usedBy, runs: [], startedBy: [] })).toEqual(named);
    expect(leaveOutConversationLines(dir, usedBy).damaged).toEqual(named);
    expect(allowedIn(dir)).toEqual(OTHERS.filter((each) => each !== call("by hand")));
    expect(readFileSync(join(away, "gen", "rule_used", "1.json"), "utf8")).toContain("SECRET");
    // The same of one rule that no record names.
    rmSync(join(dir, moves));
    seed();
    symlinkSync(join(away, "gen", "rule_used"), join(dir, moves, "rule_new"));
    const one = [`${moves}/rule_new`, "settings.json", "settings.json.bak"];
    expect(undecidedIn(dir, { ...usedBy, runs: [], startedBy: [] })).toEqual(one);
    expect(leaveOutConversationLines(dir, usedBy).damaged).toEqual(one);
    expect(allowedIn(dir)).toEqual(OTHERS.filter((each) => each !== call("by hand")));
    rmSync(away, { recursive: true });
  });
});
