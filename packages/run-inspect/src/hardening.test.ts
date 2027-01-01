/**
 * What the folds guarantee before a server serves them: recorded names resolve only to a
 * table's own entries; the session log is opened only as a file proven inside the
 * sessions folder; free text in a fixed line is one line; a wake marker belongs to the
 * run that read it; a run with nothing read is its own case; the run-ledger read is
 * capped and says so; a cost line with no amount is "Cost unknown"; a view is ready for a
 * key-name masker; and the timeline pages after an entry as well as before one.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _setIoTapForTest, controlPaths } from "@crewhaus/control-records";
import { REDACTED_VALUE, isCredentialKey } from "@crewhaus/spec-patch";
import { _setOpenHooksForTest } from "@crewhaus/tool-safety/fs";
import {
  LogBuilder,
  NOW,
  SESSION,
  apprId,
  decisionLine,
  harnessWith,
  removeFixtures,
  runId,
  simpleRun,
} from "./__fixtures__/build";
import {
  type LoadedRun,
  TOO_DEEP_MARKER,
  type TimelinePage,
  beforeMask,
  foldSummary,
  foldTimeline,
  foldWhy,
  loadRun,
  loadedRunFromText,
  timelineAll,
  withoutUnseen,
} from "./index";
import { sessionsPlace } from "./lines";

const outsideDirs: string[] = [];
afterAll(() => {
  removeFixtures();
  for (const dir of outsideDirs) rmSync(dir, { recursive: true, force: true });
});

const HEARTBEAT = { kind: "heartbeat", lane: "heartbeat", synthetic: true } as const;

function marker(b: LogBuilder, reason: string, by: string): number {
  return b.add("user_message", {
    content: `[crewhaus.control.v1 wake] lane=heartbeat reason=${reason}`,
    synthetic: true,
    control: { protocol: "crewhaus.control.v1", lane: "heartbeat", synthetic: true, reason, by },
  });
}

function load(dir: string, ref: string, extra: Partial<Parameters<typeof loadRun>[0]> = {}) {
  const got = loadRun({ harnessDir: dir, ref, envVars: {}, now: NOW, ...extra });
  if (!got.ok) throw new Error(got.message);
  return got;
}

function fromText(text: string, run: string): LoadedRun {
  const got = loadedRunFromText(text, { now: NOW, session: SESSION, run });
  if (!got.ok) throw new Error(got.message);
  return got;
}

function full(loaded: LoadedRun): TimelinePage {
  const page = foldTimeline(loaded, { view: "full", limit: 500 });
  if ("ok" in page) throw new Error(page.message);
  return page;
}

describe("recorded names resolve only to a table's own entries", () => {
  test("a session line of kind 'constructor' is an other entry", () => {
    const b = new LogBuilder();
    const run = runId(1);
    const spans = simpleRun(b, run, 0x100);
    b.add("constructor", { x: 1 }, { run, span: spans.root });
    b.add("toString", {}, { run, span: spans.root });
    const page = full(fromText(b.text(), run));
    const odd = page.entries.filter((e) => e.title.startsWith("Recorded: "));
    expect(odd.map((e) => [e.kind, e.group, e.title])).toEqual([
      ["other", "other", "Recorded: toString"],
      ["other", "other", "Recorded: constructor"],
    ]);
  });

  test("a trigger of kind 'toString' gives a string title", () => {
    const b = new LogBuilder();
    const run = runId(1);
    simpleRun(b, run, 0x100, { trigger: { kind: "toString" } });
    const summary = foldSummary(fromText(b.text(), run));
    expect(typeof summary.title).toBe("string");
    expect(summary.title).toBe("Started by toString");
    // A check whose gate is named like a built-in property reads as a check.
    const c = new LogBuilder();
    const spans = simpleRun(c, run, 0x100);
    c.add(
      "verdict",
      { v: 1, run, gate: "constructor", outcome: "deny" },
      { run, span: spans.tool },
    );
    const titles = full(fromText(c.text(), run)).entries.map((e) => e.title);
    expect(titles).toContain("Check: deny");
  });
});

describe("where a session root sits inside its harness", () => {
  test("its links followed, a part not made yet by its name, and nowhere when that cannot be told", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "run-inspect-place-")));
    outsideDirs.push(base);
    const harness = join(base, "harness");
    mkdirSync(join(harness, "logs"), { recursive: true });
    symlinkSync("logs", join(harness, "to-logs"));
    symlinkSync("loop", join(harness, "loop"));
    symlinkSync(harness, join(base, "alias"));
    const relOf = (root: string) => sessionsPlace(join(base, "alias"), root)?.rel;
    expect(relOf(join(harness, "logs"))).toBe("logs");
    expect(relOf(join(base, "alias", "to-logs", "new", "x"))).toBe(join("logs", "new", "x"));
    expect(relOf(harness)).toBe("");
    expect(relOf(join(harness, "loop", "x"))).toBeUndefined();
    expect(relOf(base)).toBeUndefined();
    const shouted = join(base, "HARNESS", "logs");
    expect(relOf(shouted)).toBe(existsSync(shouted) ? "logs" : undefined);
  });
});

describe("the session log is opened only as a file proven inside the sessions folder", () => {
  test("a sessions folder swapped for a link out between the check and the open is refused, and nothing outside is read", () => {
    const b = new LogBuilder();
    simpleRun(b, runId(1), 0x100);
    const { dir, sessions } = harnessWith({ log: b.text() });
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "run-inspect-outside-")));
    outsideDirs.push(outside);
    const canary = new LogBuilder();
    simpleRun(canary, runId(2), 0x200, { ask: "CANARY-OUTSIDE" });
    writeFileSync(join(outside, `${SESSION}.jsonl`), canary.text());
    let swapped = 0;
    _setOpenHooksForTest({
      beforeOpen: (real) => {
        if (!real.endsWith(`${SESSION}.jsonl`) || swapped > 0) return;
        swapped += 1;
        renameSync(sessions, `${sessions}.moved`);
        symlinkSync(outside, sessions);
      },
    });
    const reads: Array<[number, number]> = [];
    let answer: ReturnType<typeof loadRun>;
    try {
      answer = loadRun({
        harnessDir: dir,
        ref: SESSION,
        envVars: {},
        now: NOW,
        onRead: (position, length) => reads.push([position, length]),
      });
    } finally {
      _setOpenHooksForTest({});
    }
    expect(swapped).toBe(1);
    expect(answer).toMatchObject({
      ok: false,
      code: "unsupported",
      message: "the session log leads out of the sessions folder",
    });
    expect(reads).toEqual([]);
    expect(JSON.stringify(answer)).not.toContain("CANARY");
  });
});

describe("the run's records are read only as files proven inside the harness", () => {
  /** A harness and, outside it, a sessions folder holding a canary log and decision line. */
  function swappable() {
    const run = runId(1);
    const b = new LogBuilder();
    simpleRun(b, run, 0x100);
    const { dir, sessions } = harnessWith({
      log: b.text(),
      rows: [{ id: run, state: "succeeded", session: SESSION, sessionAt: 0 }],
      decisions: [decisionLine("park", apprId(1), { runId: run })],
    });
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "run-inspect-outside-")));
    outsideDirs.push(outside);
    const canary = new LogBuilder();
    simpleRun(canary, runId(2), 0x200, { ask: "CANARY-OUTSIDE" });
    writeFileSync(join(outside, `${SESSION}.jsonl`), canary.text());
    const segments = join(outside, "approvals.d", "decisions");
    mkdirSync(segments, { recursive: true });
    writeFileSync(
      join(segments, "000001.jsonl"),
      `${JSON.stringify(decisionLine("park", apprId(7), { runId: run }))}\n`,
    );
    const swap = () => {
      renameSync(sessions, `${sessions}.moved`);
      symlinkSync(outside, sessions);
    };
    return { run, dir, swap };
  }

  test("a sessions folder swapped for a link out after the root was checked: the log is refused, nothing outside read", () => {
    const { run, dir, swap } = swappable();
    let swapped = 0;
    // The swap lands after the root's check and the ledger read, as the log is opened.
    _setIoTapForTest({
      open: (given) => {
        if (!given.endsWith(`${SESSION}.jsonl`) || swapped > 0) return;
        swapped += 1;
        swap();
      },
    });
    const reads: Array<[number, number]> = [];
    let answer: ReturnType<typeof loadRun>;
    try {
      answer = loadRun({
        harnessDir: dir,
        ref: run,
        envVars: {},
        now: NOW,
        onRead: (position, length) => reads.push([position, length]),
      });
    } finally {
      _setIoTapForTest(undefined);
    }
    expect(swapped).toBe(1);
    expect(answer).toMatchObject({ ok: false, code: "unsupported" });
    expect((answer as { message: string }).message).toContain("leads out");
    expect(reads).toEqual([]);
    expect(JSON.stringify(answer)).not.toContain("CANARY");
  });

  test("swapped as the decision log is read: no outside decision is read", () => {
    const { run, dir, swap } = swappable();
    let swapped = 0;
    _setIoTapForTest({
      open: (given) => {
        if (!given.includes("approvals.d") || swapped > 0) return;
        swapped += 1;
        swap();
      },
    });
    let loaded: LoadedRun;
    try {
      loaded = load(dir, run);
    } finally {
      _setIoTapForTest(undefined);
    }
    expect(swapped).toBe(1);
    expect(loaded.decisions).toEqual([]);
    expect(JSON.stringify(loaded)).not.toContain(apprId(7));
  });
});

describe("free text in a fixed line is one line", () => {
  test("a marker reason holding a newline and U+202E is flat in the summary and the timeline", () => {
    const b = new LogBuilder();
    marker(b, "line one\nline two \u202Eevil", "max\u2028ops");
    const run = runId(1);
    simpleRun(b, run, 0x100, { trigger: HEARTBEAT });
    const loaded = fromText(b.text(), run);
    const words = foldSummary(loaded).wake?.value?.words ?? "";
    expect(words).toBe("operator wake: line one line two evil (by max ops)");
    const entries = full(loaded).entries;
    const start = entries.find((e) => e.kind === "run-start");
    const wake = entries.find((e) => e.kind === "operator-wake");
    expect(start?.detail).toBe(words);
    expect(wake?.detail).toBe("line one line two evil (by max ops)");
    for (const text of [words, start?.detail ?? "", wake?.detail ?? ""]) {
      expect(text).not.toMatch(/[\n\u202E\u2028]/);
    }
  });
});

describe("a wake marker belongs to the run that read it", () => {
  test("with run records off, a synthetic second run's reason is never the first run's, and is the second's", () => {
    const b = new LogBuilder();
    b.add("user_message", { content: "run one ask" });
    b.add("assistant_message", { content: [{ type: "text", text: "run one answer" }] });
    marker(b, "second run reason", "max");
    const second = b.size;
    b.add("user_message", { content: "run two ask" });
    b.add("assistant_message", { content: [{ type: "text", text: "run two answer" }] });
    const [one, two] = [runId(1), runId(2)];
    const { dir } = harnessWith({
      log: b.text(),
      rows: [
        { id: one, state: "running", trigger: { kind: "cli" }, session: SESSION, sessionAt: 0 },
        { id: one, state: "succeeded", trigger: { kind: "cli" } },
        { id: two, state: "running", trigger: HEARTBEAT, session: SESSION, sessionAt: second },
        { id: two, state: "succeeded", trigger: HEARTBEAT },
      ],
    });
    const first = load(dir, one);
    expect(first.mode).toBe("records-off");
    const firstSummary = foldSummary(first);
    expect(firstSummary.wake).toBeUndefined();
    expect(JSON.stringify(firstSummary)).not.toContain("second run reason");
    expect(JSON.stringify(full(first))).not.toContain("second run reason");
    expect(JSON.stringify(foldWhy(first, "tool:0000000000000104"))).not.toContain(
      "second run reason",
    );
    const later = load(dir, two);
    const summary = foldSummary(later);
    expect(summary.wake).toMatchObject({
      state: "reconstructed",
      rule: "synthetic-marker-by-position",
      value: { reason: "second run reason", by: "max" },
    });
    const wake = full(later).entries.find((e) => e.kind === "operator-wake");
    expect(wake?.detail).toBe("second run reason (by max)");
    expect(summary.asked.value).toBe("run two ask");
  });

  test("a stamped run never shows another run's marker it holds", () => {
    const b = new LogBuilder();
    const run = runId(1);
    const spans = simpleRun(b, run, 0x100);
    // A marker written while the run was open, for a later run's wake.
    b.add("user_message", {
      content: "x",
      synthetic: true,
      control: { lane: "heartbeat", synthetic: true, reason: "later poke", by: "max" },
    });
    b.add("user_message", { content: "more" }, { run, span: spans.root });
    const text = JSON.stringify(full(fromText(b.text(), run)));
    expect(text).not.toContain("later poke");
  });
});

describe("a run with nothing read", () => {
  test("its gaps say the transcript was removed, never that records were off", () => {
    const run = runId(1);
    const { dir, sessions } = harnessWith({
      log: "",
      rows: [
        { id: run, state: "succeeded", trigger: { kind: "cli" }, session: SESSION, sessionAt: 0 },
      ],
    });
    rmSync(join(sessions, `${SESSION}.jsonl`));
    const loaded = load(dir, run);
    expect(loaded.mode).toBe("unread");
    const reasons = foldSummary(loaded).gaps.map((g) => g.reason);
    expect(reasons).toContain("evicted");
    expect(reasons).not.toContain("records-off");
  });

  test("a run whose rows name no session yet answers from its rows", () => {
    const [queued, failed] = [runId(1), runId(2)];
    const { dir } = harnessWith({
      rows: [
        { id: queued, state: "queued", trigger: { kind: "api" } },
        { id: failed, state: "preparing", trigger: { kind: "api" } },
        { id: failed, state: "failed", failureClass: "compile" },
      ],
    });
    const q = load(dir, queued);
    expect(q.mode).toBe("unread");
    const summary = foldSummary(q);
    expect(summary.subject).toEqual({ kind: "run", run: queued });
    expect(summary.status.value).toMatchObject({ state: "queued" });
    expect(summary.trigger.value).toMatchObject({ kind: "api" });
    expect(summary.gaps.map((g) => g.reason)).toContain("not-recorded");
    expect(foldTimeline(q, { view: "full" })).toMatchObject({ entries: [], empty: "no-data" });
    expect(foldSummary(load(dir, failed)).status.value).toMatchObject({
      state: "failed",
      failureClass: "compile",
    });
  });

  test("a run whose lines carry its id but whose stamp is missing keeps those lines", () => {
    const run = runId(1);
    const b = new LogBuilder();
    b.add("user_message", { content: "tagged ask" }, { run });
    b.add("assistant_message", { content: [{ type: "text", text: "tagged answer" }] }, { run });
    const { dir } = harnessWith({
      log: b.text(),
      rows: [
        { id: run, state: "succeeded", trigger: { kind: "cli" }, session: SESSION, sessionAt: 0 },
      ],
    });
    const loaded = load(dir, run);
    expect(loaded.mode).toBe("stamped");
    const details = full(loaded).entries.map((e) => e.detail);
    expect(details).toContain("tagged ask");
    expect(details).toContain("tagged answer");
    expect(foldSummary(loaded).gaps.map((g) => g.reason)).not.toContain("records-off");
  });
});

describe("the run-ledger read is capped and says so", () => {
  /** A harness whose run ledger holds `filler` rows of other runs, then `rows`. */
  function bigLedger(
    filler: number,
    rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
    log: string,
  ) {
    const first = { id: runId(900_000), state: "running", trigger: { kind: "cli" } };
    const { dir } = harnessWith({ log, rows: [first] });
    const runsDir = join(dir, controlPaths(dir).runsDir);
    const segment = readdirSync(runsDir).find((name) => name.endsWith(".jsonl"));
    if (segment === undefined) throw new Error("no ledger segment");
    const lines: string[] = [];
    for (let i = 0; i < filler; i++) {
      lines.push(
        JSON.stringify({
          at: "2026-11-14T11:00:00.000Z",
          id: runId(100_000 + i),
          state: "succeeded",
          trigger: { kind: "cli" },
          session: "sess_00000000000000ff",
          sessionAt: i,
        }),
      );
    }
    for (const row of rows) lines.push(JSON.stringify({ at: "2026-11-14T11:59:00.000Z", ...row }));
    appendFileSync(join(runsDir, segment), `${lines.join("\n")}\n`);
    return dir;
  }

  function counted<T>(fn: () => T): { readonly value: T; readonly bytes: number } {
    let bytes = 0;
    _setIoTapForTest({
      read: (_position, length) => {
        bytes += length;
      },
    });
    try {
      return { value: fn(), bytes };
    } finally {
      _setIoTapForTest(undefined);
    }
  }

  test("past the cap, older rows are left unread, a truncated gap says so, and the reads stop", () => {
    const b = new LogBuilder();
    simpleRun(b, runId(1), 0x100);
    const dir = bigLedger(4000, [], b.text());
    const capped = counted(() => load(dir, SESSION, { ledgerScanMaxRows: 2500 }));
    const whole = counted(() => load(dir, SESSION));
    expect(capped.value.gaps).toContainEqual({ reason: "truncated" });
    expect(whole.value.gaps.some((g) => g.reason === "truncated")).toBe(false);
    expect(capped.bytes).toBeGreaterThan(0);
    expect(capped.bytes).toBeLessThan(whole.bytes * 0.75);
  }, 20_000); // writes and reads thousands of ledger rows

  test("a run named by its id stops reading once its rows and its session's are read", () => {
    const run = runId(1);
    const b = new LogBuilder();
    simpleRun(b, run, 0x100);
    const dir = bigLedger(
      6000,
      [
        { id: run, state: "running", trigger: { kind: "cli" }, session: SESSION, sessionAt: 0 },
        { id: run, state: "succeeded", trigger: { kind: "cli" } },
      ],
      b.text(),
    );
    const byRun = counted(() => load(dir, run));
    const bySession = counted(() => load(dir, SESSION, { run }));
    expect(byRun.value.rows.map((row) => row["state"])).toEqual(["running", "succeeded"]);
    expect(foldSummary(byRun.value).status.value?.word).toBe("Finished");
    expect(byRun.value.gaps.some((g) => g.reason === "truncated")).toBe(false);
    // The newest page holds its rows, the next none of its session's: two pages of seven.
    expect(byRun.bytes).toBeLessThan(bySession.bytes * 0.5);
  }, 20_000); // writes and reads thousands of ledger rows
});

describe("a run read by its id", () => {
  test("a run no wake started reads only bytes from its sessionAt", () => {
    const b = new LogBuilder();
    for (let i = 0; i < 5000; i++) b.add("tool_stats", { toolName: "Read", durationMs: i });
    const sessionAt = b.size;
    const run = runId(7);
    simpleRun(b, run, 0x700);
    const { dir } = harnessWith({
      log: b.text(),
      rows: [
        { id: run, state: "succeeded", trigger: { kind: "cli" }, session: SESSION, sessionAt },
      ],
    });
    const reads: Array<[number, number]> = [];
    const loaded = load(dir, run, { onRead: (position, length) => reads.push([position, length]) });
    expect(foldSummary(loaded).asked.value).toBe("please read the notes");
    expect(reads.length).toBeGreaterThan(0);
    expect(Math.min(...reads.map(([position]) => position))).toBe(sessionAt);
    expect(reads.reduce((sum, [, length]) => sum + length, 0)).toBe(b.size - sessionAt);
  });
});

describe("cost", () => {
  test("a cost line that records no amount makes the cost unknown, never $0", () => {
    const run = runId(1);
    for (const line of [
      { inputTokens: 10, outputTokens: 5 },
      { costUsdMicros: "12", inputTokens: 10 },
      { costUsdMicros: 400 },
    ]) {
      const b = new LogBuilder();
      simpleRun(b, run, 0x100, { cost: [{ costUsdMicros: 400 }, line] });
      const cost = foldSummary(fromText(b.text(), run)).cost;
      if (line.costUsdMicros === 400) {
        expect(cost.value?.usdMicros).toBe(800);
        continue;
      }
      expect(cost).toMatchObject({
        state: "not-recorded",
        gap: { reason: "not-recorded" },
        value: { usdMicros: null, unknown: "not-recorded", words: "Cost unknown" },
      });
    }
  });
});

describe("beforeMask", () => {
  // A masker that finds nothing of its own.
  const options = {
    isSecretName: isCredentialKey,
    redacted: REDACTED_VALUE,
    mask: (text: string) => text,
  };
  /** As Home asks: only a text the masker would change loses its unseen characters. */
  const keeping = { ...options, keepsUnseen: true };
  /** One that finds a value of its own. */
  const finds = (value: string) => ({
    ...options,
    mask: (text: string) => text.replaceAll(value, "***"),
  });

  test("a JSON text's values under credential names are replaced, and it is written back as JSON", () => {
    const pw = ["pw", "7q1"].join("-");
    const key = ["k", "ab9"].join("");
    const view = {
      entries: [
        { detail: JSON.stringify({ password: pw, nested: [{ api_key: key }], ok: "fine" }) },
      ],
      plain: "not json",
      broken: "{ nope",
    };
    const out = beforeMask(view, options) as {
      entries: [{ detail: string }];
      plain: string;
      broken: string;
    };
    expect(JSON.parse(out.entries[0].detail)).toEqual({
      password: REDACTED_VALUE,
      nested: [{ api_key: REDACTED_VALUE }],
      ok: "fine",
    });
    expect(JSON.stringify(out)).not.toContain(pw);
    expect(JSON.stringify(out)).not.toContain(key);
    expect(out.plain).toBe("not json");
    expect(out.broken).toBe("{ nope");
  });

  test("a value split by a control or a format character is whole again, newlines and tabs kept", () => {
    const out = beforeMask(
      { a: "ab\u0007cd", b: "x\u200By", c: "one\ntwo\tthree", "k\u0000ey": 1 },
      options,
    );
    expect(out).toEqual({ a: "abcd", b: "xy", c: "one\ntwo\tthree", key: 1 });
  });

  test("a value or a key split by a default-ignorable character is whole again", () => {
    expect(beforeMask({ content: "sec\u034fret" }, options)).toEqual({ content: "secret" });
    // Inside a JSON text, a credential's split name is whole again and its value replaced.
    const detail = JSON.stringify({ "api\u034f_key": "k-1" });
    expect(JSON.parse((beforeMask({ detail }, options) as { detail: string }).detail)).toEqual({
      api_key: REDACTED_VALUE,
    });
    expect(beforeMask({ "pass\u034fword": "x", tag: "a\u{E0041}b\u3164c" }, options)).toEqual({
      password: "x",
      tag: "abc",
    });
  });

  test("an emoji's and a keycap's selector are kept, and one that splits a value is not", () => {
    const drawn = {
      heart: "\u2764\ufe0f",
      tools: "\u{1f6e0}\ufe0f",
      flag: "\u{1f3f3}\ufe0f",
      one: "1\ufe0f\u20e3",
    };
    expect(beforeMask(drawn, options)).toEqual(drawn);
    const changed = beforeMask(drawn, { ...keeping, mask: (text) => `${text}.` });
    expect(Object.values(changed as object)).toEqual(Object.values(drawn));
    for (const split of ["sec\ufe0fret", "sec\ufe00ret"]) {
      expect(beforeMask({ content: split }, options)).toEqual({ content: "secret" });
      expect(beforeMask({ content: split }, { ...keeping, ...finds("secret") })).toEqual({
        content: "secret",
      });
    }
  });

  const FLAGS = [
    "--api-key",
    "--api\u200b-key",
    "--pass\u00adword",
    "--api\u034f-key",
    "--api\ufe0f-key",
    "--api\udb40\u0007\udc41-key",
  ];

  test("a credential's name split by two lone surrogate halves is whole again", () => {
    const name = "pass\udb40\u0007\udc41word";
    const row = { [name]: "q7w" };
    expect(beforeMask({ row, text: JSON.stringify(row) }, options)).toEqual({
      row: { password: "q7w" },
      text: JSON.stringify({ [name]: REDACTED_VALUE }),
    });
  });

  test("the value after a credential flag in a list of arguments is replaced, also when the flag is split", () => {
    const v = ["plain", "Zq7w"].join("-");
    for (const flag of FLAGS) {
      for (const opts of [options, keeping]) {
        const list = { args: ["run", flag, v, "kept"] };
        const out = beforeMask(list, opts) as { args: string[] };
        expect([flag, out.args.slice(2)]).toEqual([flag, [REDACTED_VALUE, "kept"]]);
        const text = (beforeMask({ text: JSON.stringify(list) }, opts) as { text: string }).text;
        expect([flag, (JSON.parse(text) as typeof list).args.slice(2)]).toEqual([
          flag,
          [REDACTED_VALUE, "kept"],
        ]);
      }
    }
    // A flag that names no credential keeps the value after it.
    const port = { args: ["--port", "3000", "--po\u200brt", "3001"] };
    expect(beforeMask(port, keeping)).toEqual(port);
  });

  test("every string inside the element after a credential flag is replaced, and nothing else in it", () => {
    const list = ["--api-key", "--token", { a: ["v1", 2, null, true], b: { c: "v2" } }, "kept"];
    const want = [
      "--api-key",
      REDACTED_VALUE,
      { a: [REDACTED_VALUE, 2, null, true], b: { c: REDACTED_VALUE } },
      "kept",
    ];
    expect(beforeMask(list, options)).toEqual(want);
    expect(JSON.parse(beforeMask(JSON.stringify(list), options) as string)).toEqual(want);
  });

  test("deep in a JSON text, the value after a credential flag is replaced", () => {
    const v = ["plain", "Zq7w"].join("-");
    for (const flag of FLAGS) {
      // The whole list deep in it, and a list near its top whose value is deep in it.
      let below: unknown = [flag, v];
      for (let i = 0; i < 70; i += 1) below = { a: below };
      let across: unknown = v;
      for (let i = 0; i < 70; i += 1) across = [across];
      for (const value of [below, { args: [flag, across] }]) {
        const out = JSON.stringify(beforeMask({ text: JSON.stringify(value) }, options));
        expect([flag, out.includes(v), out.includes(REDACTED_VALUE)]).toEqual([flag, false, true]);
      }
    }
  });

  /** `value`, `depth` objects deep. */
  const nested = (value: unknown, depth: number): unknown => {
    let out = value;
    for (let i = 0; i < depth; i += 1) out = { a: out };
    return out;
  };

  /** `text` with every character `which` finds written as its JSON escape. */
  const escaped = (text: string, which: RegExp): string =>
    text.replace(which, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const BEYOND_ASCII = /[^\x20-\x7e]/g;

  test("deep in a JSON text, a credential's name or flag that only a parse can read still replaces its value", () => {
    const v = ["plain", "Zq7w"].join("-");
    const n = 123456789;
    const say = (inner: string): string =>
      JSON.stringify(nested(inner, 70)).replaceAll('\\"', "\\u0022");
    for (const text of [
      JSON.stringify(nested({ "pass\ufe0fword": n }, 70)),
      JSON.stringify(nested(["--pass\ufe0fword", [v]], 70)),
      say(`say {"pass\ufe0fword":"${v}"} end`),
      say(`say ["--pass\ufe0fword","${v}"] end`),
    ]) {
      const out = JSON.stringify(beforeMask({ text: escaped(text, BEYOND_ASCII) }, keeping));
      expect([text, out.includes(v) || out.includes(String(n))]).toEqual([text, false]);
      expect(out).toContain(REDACTED_VALUE);
    }
  });

  test("a value split by an escaped invisible character is found at every depth of a JSON text", () => {
    const [head, rest] = [["env", "fixture"].join("-"), ["value", "5d2a"].join("-")];
    const secret = `${head}${rest}`;
    const written = (inner: unknown, depth: number): string =>
      escaped(JSON.stringify(nested(inner, depth)), BEYOND_ASCII);
    for (const opts of [finds(secret), { ...finds(secret), keepsUnseen: true }]) {
      for (const split of [`${head}\u200b${rest}`, `${head}\ud83d\ufe0f${rest}`]) {
        for (const depth of [1, 62, 63, 64, 65, 70, 200]) {
          for (const say of [
            (text: string) => text,
            (text: string) => ({ [text]: 1 }),
            (text: string) => [text],
          ]) {
            expect([depth, beforeMask(written(say(split), depth), opts)]).toEqual([
              depth,
              written(say("***"), depth),
            ]);
          }
        }
      }
    }
    // A joined emoji the masker would not change is served as it came.
    const family = "\u{1f468}\u200d\u{1f469}";
    const text = JSON.stringify(nested({ [family]: family }, 70));
    for (const given of [text, escaped(text, BEYOND_ASCII)]) {
      expect(beforeMask(given, { ...finds(secret), keepsUnseen: true })).toBe(given);
    }
  });

  test("the value after a quoted credential flag is replaced in a text that is no one JSON document", () => {
    const v = ["pl!in", "Zq7w"].join("@");
    const list = (flag: string, value = v): string =>
      escaped(JSON.stringify({ args: [flag, value] }), BEYOND_ASCII);
    for (const flag of FLAGS) {
      const one = list(flag);
      const texts = {
        "two documents": `${one}\n${one}`,
        "cut before its end": one.slice(0, -2),
        "cut inside the value": one.slice(0, -4),
        "its key given twice": `${one.slice(0, -1)},"args":[]}`,
        "a JSON text inside a cut one": JSON.stringify({ out: one }).slice(0, -1),
        "a list on its own lines": `got\n[\n  "${flag}" ,\n  "${v}"\n]\n{`,
      };
      for (const [name, text] of Object.entries(texts)) {
        const out = beforeMask({ text }, options) as { text: string };
        expect([flag, name, out.text.includes(v.slice(0, 6))]).toEqual([flag, name, false]);
        expect(out.text).toContain(REDACTED_VALUE);
      }
    }
    // Two flags in a row, each with what follows it, and a name after a flag.
    const row = `["--api-key","--token","${v}","kept"] {"--token":"${v}","password":"${v}"} [`;
    expect(beforeMask(row, options)).toBe(
      `["--api-key","${REDACTED_VALUE}","${REDACTED_VALUE}","kept"] {"--token":"${REDACTED_VALUE}","password":"${REDACTED_VALUE}"} [`,
    );
    // The value ends where JSON ends it: at the quote after a whole number of backslashes.
    expect(beforeMask('["--token","x\\\\","kept"] [', options)).toBe(
      `["--token","${REDACTED_VALUE}","kept"] [`,
    );
  });

  test("a quoted credential name or flag is read however it is written in a text that is no one JSON document", () => {
    const v = ["pl!in", "Zq7w"].join("@");
    const long = `the-${"very-".repeat(12)}long-api-key`;
    const names = [
      "password",
      "pass\u200bword",
      "pass\rword",
      "pass\bw\ford",
      "\u200bpassword",
      long,
    ];
    for (const name of names) {
      for (const value of [
        { args: [`--${name}`, v] },
        { args: [`\u200b--${name}`, v] },
        { [name]: v },
      ]) {
        // As it stands, and as a JSON text inside one, two and three others.
        let text = escaped(JSON.stringify(value), BEYOND_ASCII);
        for (let level = 0; level <= 3; level += 1) {
          for (const whole of [`${text}\n${text}`, text.slice(0, -1)]) {
            const out = beforeMask(whole, options) as string;
            expect([name, level, whole, out.includes(v)]).toEqual([name, level, whole, false]);
            expect(out).toContain(REDACTED_VALUE);
          }
          text = JSON.stringify({ out: text });
        }
      }
    }
  });

  test("a pretty-printed list inside a JSON string is read as one on a single line", () => {
    const v = ["pl!in", "Zq7w"].join("@");
    const lists = [
      JSON.stringify({ args: ["--api-key", v, "kept"] }, null, 2),
      JSON.stringify({ args: ["--api-key", v, "kept"] }, null, "\t"),
      `[\r\n"--api-key"\r\n,\r\n"${v}",\r\n"kept"]`,
      `{"password"\n:\n"${v}", "note": "kept"}`,
    ];
    for (const list of lists) {
      let text = list;
      for (let level = 0; level <= 3; level += 1) {
        for (const one of [
          text,
          text.replace(/\\+[nrt]/g, (w) =>
            w.replace(/[nrt]$/, (c) => ({ n: "u000a", r: "u000D", t: "u0009" })[c] as string),
          ),
        ]) {
          for (const whole of [`${one}\n${one}`, one.slice(0, -1)]) {
            const out = beforeMask(whole, options) as string;
            expect([level, whole, out.includes(v)]).toEqual([level, whole, false]);
            expect(out).toContain(REDACTED_VALUE);
            expect(out).toContain("kept");
          }
        }
        text = JSON.stringify({ out: text });
      }
    }
    const spaced = `{"out":"[\\"--api-key\\",\\u0020\\"${v}\\"]"`;
    expect(beforeMask(spaced, options)).toBe(spaced.replace(v, REDACTED_VALUE));
    // An object's key on the next line is no element of a list.
    const pair = JSON.stringify({ out: '{"flag":"--api-key",\n"next"\n:\n"kept"}' }).slice(0, -1);
    expect(beforeMask(pair, options)).toBe(pair);
  });

  test("what follows a replaced value stays, and all of the value is replaced, when it holds a flag of its own", () => {
    const v = ["pl!in", "Zq7w"].join("@");
    // The value is a list with a flag: its tail is part of the value.
    const list = JSON.stringify(["--password", "x", v]);
    expect(beforeMask(`${JSON.stringify(["--api-key", list, "kept"])} [`, options)).toBe(
      `["--api-key","${REDACTED_VALUE}","kept"] [`,
    );
    // A flag in the value whose own value does not close inside it.
    const open = JSON.stringify(`a "--token","${v}`);
    expect(beforeMask(`["--api-key",${open},"kept"] {"note":"kept too"} [`, options)).toBe(
      `["--api-key","${REDACTED_VALUE}","kept"] {"note":"kept too"} [`,
    );
  });

  test("a value cut short and the one after it, quoted less deep, are both replaced whole", () => {
    const [cut, head, tail] = [
      ["cut", "Zq7w"],
      ["he!d", "4f1a"],
      ["t@il", "9c3e"],
    ].map((p) => p.join("-")) as [string, string, string];
    /** `text` inside `level` JSON strings. */
    const inStrings = (text: string, level: number): string =>
      level === 0 ? text : inStrings(JSON.stringify(text).slice(1, -1), level - 1);
    const list = (value: string): string => JSON.stringify(["--api-key", value]);
    const object = (value: string): string => JSON.stringify({ password: value });
    for (const first of [list, object]) {
      for (const next of [list, object]) {
        for (const [outer, inner] of [
          [1, 0],
          [2, 0],
          [2, 1],
          [3, 1],
        ] as const) {
          // The first ends inside its value; the next one's value holds that depth's quote.
          const quote = `${"\\".repeat(2 ** (outer - inner) - 1)}"`;
          const open = inStrings(first(cut).slice(0, -2), outer);
          const whole = inStrings(next(`${head}@@${tail}`), inner).replace(
            "@@",
            inStrings(quote, inner),
          );
          for (const text of [`${open} ${whole} end`, `${open} ${whole} ${whole} end`]) {
            const out = beforeMask(text, options) as string;
            const shown = [cut, head, tail].filter((part) => out.includes(part));
            expect([text, shown]).toEqual([text, []]);
            expect(out).toContain(REDACTED_VALUE);
            // What follows stays where the first value has an end: the names are read before
            // the flags, so a list cut short before an object finds none.
            const ends = first === object || next === list;
            expect([text, out.endsWith(" end")]).toEqual([text, ends]);
          }
        }
      }
    }
    // One that stands whole inside the first value leaves that value's own end where it is.
    for (const inner of [object(head), list(head)]) {
      expect(beforeMask(`{\\"password\\":\\"${cut} ${inner} ${tail}\\"} end`, options)).toBe(
        `{\\"password\\":\\"${REDACTED_VALUE}\\"} end`,
      );
    }
    // A name that is no credential's, and a flag that is no element of a list, end nothing.
    for (const after of ['{"note":"a\\"kept"}', '{"flag":"--api-key","a\\"kept":"b"}']) {
      expect(beforeMask(`{\\"password\\":\\"${cut} ${after}`, options)).toBe(
        `{\\"password\\":\\"${REDACTED_VALUE}${after.slice(after.indexOf('\\"kept'))}`,
      );
    }
  });

  test("a name that begins in a replaced value and opens another just where that one ends is in it", () => {
    const [cut, tail] = [["cut", "Zq7w"].join("-"), ["t@il", "9c3e"].join("-")];
    // The next value begins with a quote, which is where the one cut short is taken to end.
    for (const first of [`{\\"password\\":\\"${cut} `, `[\\"--api-key\\",\\"${cut} `]) {
      for (const next of [`{"password":"\\"${tail}"}`, `["--api-key","\\"${tail}"]`]) {
        const out = beforeMask(`${first}${next} end`, options) as string;
        const shown = [cut, tail].filter((part) => out.includes(part));
        expect([first, next, shown]).toEqual([first, next, []]);
        expect(out.split(REDACTED_VALUE)).toHaveLength(2);
      }
    }
    // A name quoted deeper is the end of its text: everything after the value stays.
    const after = '"} and "more" \\"text\\" kept';
    expect(beforeMask(`{"password":"${cut} \\"password\\":\\"${after}`, options)).toBe(
      `{"password":"${REDACTED_VALUE}${after}`,
    );
  });

  test("a value cut short in one string of a JSON text leaves the rest of the text to be read", () => {
    const v = ["pl!in", "Zq7w"].join("@");
    const cut = ["cut", "4f1a"].join("-");
    const mark = REDACTED_VALUE;
    for (const log of [
      `POST {"password":"${cut}`,
      `ran ["cmd","--api-key","${cut}`,
      // Two of them, the first one quoted deeper.
      `msg="{\\"password\\":\\"${cut}\n{"level":"info","token":"${cut} \\"x`,
      `{\\"password\\":\\"${cut}\nran ["cmd","--token","B\\"${cut}`,
    ]) {
      const record = (value: string, line: string) => ({
        env: value === mark ? mark : { DB_PASS: value },
        args: ["--api-key", { deep: value }, "kept"],
        log: line,
        token: value === mark ? mark : [value],
        exitCode: 7,
        // The next quote is where the cut value is taken to end.
        note: `${value === mark ? mark : "the"}" kept`,
      });
      const line = `${log.slice(0, log.indexOf(cut))}${mark}`;
      for (const space of [undefined, 2]) {
        let given = JSON.stringify(record(v, log), null, space);
        let wanted = JSON.stringify(record(mark, line), null, space);
        // As it is, as a string of another record, and as one of that one's.
        for (let level = 0; level < 3; level++) {
          expect(beforeMask(given, options)).toBe(wanted);
          given = JSON.stringify({ inner: given, after: "kept" }, null, space);
          wanted = JSON.stringify({ inner: wanted, after: "kept" }, null, space);
        }
      }
    }
  });

  test("a value that goes on in the next strings of a JSON text is replaced in each of them", () => {
    const [a, b, c] = ["cut-4f1a", "m!d-Zq7w", "t@il-9c3e"] as const;
    const mark = REDACTED_VALUE;
    // The lines of a file, the pieces of a stream, one text shown in parts, and a log.
    const shapes: ((parts: readonly string[]) => unknown)[] = [
      (parts) => ({ lines: parts, exitCode: 7 }),
      (parts) => parts.map((delta, index) => ({ index, delta })),
      ([before, match, after, ...rest]) => ({ before, match, after, rest }),
      (parts) => parts.map((part) => JSON.stringify({ msg: part, ok: true })),
    ];
    for (const open of ['  "password": "', '["--api-key","']) {
      const given = [`kept ${open}${a}`, b, "", "[1, 2]", `${c}", "kept": 1`, "kept too"];
      const wanted = [`kept ${open}${mark}`, mark, "", mark, `${mark}", "kept": 1`, "kept too"];
      for (const shape of shapes) {
        let text = JSON.stringify(shape(given));
        let masked = JSON.stringify(shape(wanted));
        // As it is, as a string of a record, and as one of that one's.
        for (let level = 0; level < 3; level++) {
          expect(beforeMask(text, options)).toBe(masked);
          expect(beforeMask(masked, options)).toBe(masked);
          text = JSON.stringify({ inner: text, next: "kept" });
          masked = JSON.stringify({ inner: masked, next: "kept" });
        }
      }
    }
    // Two at once, the first one quoted deeper: each ends at its own quote.
    const two = [`{\\"password\\":\\"${a} {"token":"${b}`, `${b}\\" ${c}`, `${c}" kept`];
    expect(beforeMask(JSON.stringify(two), options)).toBe(
      JSON.stringify([`{\\"password\\":\\"${mark}`, mark, `${mark}" kept`]),
    );
    // One quoted deeper inside the first: what comes next is hidden up to the first one's quote.
    const both = [`{"password":"${a}`, `{\\"token\\":\\"${b}`, `x\\" ${c}" kept`];
    expect(beforeMask(JSON.stringify(both), options)).toBe(
      JSON.stringify([`{"password":"${mark}`, mark, `${mark}" kept`]),
    );
    // The next string is the next one in the text, also under a number or a key given twice.
    for (const keys of [
      ["1003", "1002", "7", "8"],
      ["text", "12", "-1", "0"],
      ["a", "b", "a", "a"],
    ]) {
      const say = (...parts: string[]): string =>
        `{${parts.map((part, i) => `"${keys[i]}":${JSON.stringify(part)}`).join()}}`;
      expect(beforeMask(say(`"password": "${a}`, b, `${c}", kept`, "kept"), options)).toBe(
        say(`"password": "${mark}`, mark, `${mark}", kept`, "kept"),
      );
    }
    // The strings of a list are the next ones too, however the record before it ended.
    for (const before of ["{}", '{"id":1,"result":{}}\n', "[{}]\n", '{"a":1,}\n']) {
      const say = (...parts: string[]): string => `${before}${JSON.stringify(parts)}`;
      const [given, wanted] = [
        say(`{"password":"${a}`, `${c}"}`),
        say(`{"password":"${mark}`, mark),
      ];
      expect(beforeMask(given, options)).toBe(wanted.replace(`"${mark}"]`, `"${mark}\\"}"]`));
      expect(beforeMask(JSON.stringify({ given }), options)).not.toContain(c);
    }
    // A record that comes next is not the rest of it.
    const next = JSON.stringify([`{"password":"${a}`, '{"note":"kept"}', "kept"]);
    expect(beforeMask(next, options)).toBe(next.replace(a, mark));
  });

  test("a value is replaced wherever its text is cut into strings, a quote of its own included", () => {
    const secret = ['QX"Z', '\\\\"Z'].join("\\");
    const inString = (text: string): string => JSON.stringify(text).slice(1, -1);
    for (const make of [
      (value: string) => JSON.stringify({ password: value, kept: "kept" }),
      (value: string) => JSON.stringify(["--api-key", value, "kept"]),
    ]) {
      for (const written of [make, (value: string) => inString(make(value))]) {
        const text = `see ${written(secret)} end`;
        const from = text.indexOf("Q");
        for (let i = from; i < text.length; i++) {
          for (let j = i; j <= Math.min(i + 5, text.length); j++) {
            const parts = [text.slice(0, i), text.slice(i, j), text.slice(j)];
            for (const given of [parts, parts.map((part) => JSON.stringify({ part }))]) {
              const out = beforeMask(JSON.stringify(given), options) as string;
              // The word after the value stays, where no cut goes through it.
              const kept = out.includes("end") || j > text.length - 3;
              expect([parts, /[QXZ]/.test(out), kept]).toEqual([parts, false, true]);
            }
          }
        }
      }
    }
  }, 20_000);

  test("a value cut short in what is replaced whole goes on after it, up to its own quote", () => {
    const [cut, tail] = ["cut-4f1a", "t@il-9c3e"] as const;
    const mark = REDACTED_VALUE;
    const log = `{"password":"${cut}`;
    const deep = (leaf: unknown): unknown => {
      let value = leaf;
      for (let i = 0; i < 70; i += 1) value = [value];
      return value;
    };
    const split = log.replace("pass", "pass\u200B");
    for (const whole of [{ token: { log: split } }, ["--api-key", { log }], deep(log)]) {
      const text = JSON.stringify([whole, tail, deep(tail), `${tail}" kept`, "kept"]);
      const out = beforeMask(text.replace("\u200B", "\\u200b"), options) as string;
      expect([out.includes(cut), out.includes(tail)]).toEqual([false, false]);
      expect(out.endsWith(`,"${mark}\\" kept","kept"]`)).toBe(true);
    }
    // One that ends inside it is over.
    for (const strings of [[`${tail}"`], [`${tail}"`, "x"], [`${tail}" ${log}`, `${tail}"`]]) {
      const text = JSON.stringify([log, { token: strings }, "kept"]);
      expect(beforeMask(text, options)).toBe(
        JSON.stringify([`{"password":"${mark}`, { token: mark }, "kept"]),
      );
    }
    // Of a key given twice, a parse keeps the last one.
    const twice = `{"a":${JSON.stringify(log)},"a":1}`;
    const out = beforeMask(JSON.stringify([twice, tail]), options) as string;
    expect([out.includes(cut), out.includes(tail)]).toEqual([false, false]);
  });

  test("a JSON text of any depth can be shown, with nothing but its secrets replaced", () => {
    const v = ["pl!in", "Zq7w"].join("@");
    // This one finds a value only right after its name.
    const mask = (text: string): string => text.replaceAll('"id":"k-1"', '"id":"***"');
    for (const depth of [70, 5_000, 45_000, 200_000]) {
      const [lists, ends] = ["[".repeat(depth), "]".repeat(depth)];
      const say = (value: string, id: string): string =>
        `{\n "password":"${value}","a":${lists}{"token":\n "${value}", "id":\n "${id}"}${ends}}`;
      // Compared as booleans: a failure would print the whole text.
      const given = say(v, "k-1");
      const shown = beforeMask(given, options) === say(REDACTED_VALUE, "k-1");
      const masked = beforeMask(given, { ...options, mask }) === say(REDACTED_VALUE, "***");
      expect([depth, shown, masked]).toEqual([depth, true, true]);
    }
  }, 20_000);

  test("in a JSON text nothing changes but the values that are replaced", () => {
    const v = ["pl!in", "Zq7w"].join("@");
    const mark = JSON.stringify(REDACTED_VALUE);
    // Its space, the order of its keys, one given twice and its numbers are as they came.
    const named = (value: string): string =>
      `{ "b" : 1.50,\n\t"12":12345678901234567890 ,"token" : ${value} ,"2":-0, "a":[ ],
        "token":${value},"a" : {"api_key":${value} }, "password":null, "ok":true }\n`;
    for (const value of [
      `"${v}"`,
      "123456789",
      "true",
      `["${v}" ]`,
      `{"\\u0078":{"token":["${v}"]},"y":"${v}"}`,
      `{"x":"${v}","y\\u200b":{"token\\u200b":["${v}"]}}`,
    ]) {
      const text = named(value);
      expect(beforeMask(text, options)).toBe(named(mark));
      // Several in a row are read one by one, and one with a comma too many as well.
      expect(beforeMask(`${text}[1,2]${text}`, options)).toBe(`${named(mark)}[1,2]${named(mark)}`);
      const comma = (inner: string): string => `[{"a":[1,],"token":${inner},},]`;
      expect(beforeMask(comma(value), options)).toBe(comma(mark));
    }
    const listed = (value: string): string =>
      `[ "--api-key" , ${value} , 1e3, "--token",[ ${value},2.0, null,{"n" : ${value}} ],{"k":"kept"} ]`;
    expect(beforeMask(listed(`"${v}"`), options)).toBe(listed(mark));
    // A list is read as one however the record before it ended, a name with no value included.
    for (const before of [
      "{}",
      '{"id":1,"result":{}}\n',
      "[{}]\n",
      '{"a":1,}\n',
      '{"password":}\n',
    ]) {
      const say = (value: string): string => `${before}["npx","--api-key",${value},"kept",{"n":1}]`;
      const [given, wanted] = [say(`"${v}"`), say(mark)];
      expect(beforeMask(given, options)).toBe(wanted);
      expect(beforeMask(JSON.stringify({ given }), options)).toBe(
        JSON.stringify({ given: wanted }),
      );
    }
  });

  test("the masker reads a JSON text without its space and spare escapes too, and the text keeps them", () => {
    const v = ["2abcDEFghi", "Zq7wKLmno"].join("");
    // This masker, like Home's, looks a few characters past a name.
    const mask = (text: string): string =>
      text.replace(/(--authtoken["',]{1,4})2abcDEFghiZq7wKLmno/g, "$1***");
    // What is served: what the masker finds in the text as it stands is left to it.
    const shown = (text: string): string => mask(beforeMask(text, { ...options, mask }) as string);
    const value = { args: ["http", "--authtoken", v], note: "two  words", port: 80, on: null };
    for (const one of [value, ["--authtoken", v, value.note]]) {
      const [laidOut, tight] = [JSON.stringify(one, null, 2), JSON.stringify(one)];
      const caf = (text: string): string => text.replace("two  words", "tw\\u006f  \\/words");
      for (const text of [
        laidOut,
        tight,
        laidOut.replace("Zq", "\\u005aq"),
        tight.replace("Zq", "\\u005aq"),
        laidOut.replaceAll(" ", "\t"),
        caf(laidOut),
      ]) {
        const wanted = text.replace(/2abc[^"]*/, "***");
        // Alone, with space around it, and as one of two in a row.
        for (const [given, out] of [
          [text, wanted],
          [`\n${text}\n\n${text} \n`, `\n${wanted}\n\n${wanted} \n`],
        ] as const) {
          expect(shown(given)).toBe(out);
          expect(shown(JSON.stringify({ given }))).toBe(JSON.stringify({ given: out }));
          expect(beforeMask(given, options)).toBe(given);
        }
      }
      // An unseen character written as an escape is none to the masker, in the value or its name.
      const keeps = { ...options, keepsUnseen: true };
      for (const unseen of ["u200b", "u0007", "u001B", "u0000", "r", "b", "f", "ud83d", "u007f"]) {
        for (const at of ["Zq", "token"]) {
          const split = (text: string): string => text.replace(at, `\\${unseen}${at}`);
          for (const text of [laidOut, tight]) {
            const wanted = split(text).replace(/2abc[^"]*/, "***");
            expect(beforeMask(split(text), { ...keeps, mask })).toBe(wanted);
            expect(beforeMask(split(text), keeps)).toBe(split(text));
            const noted = (one: string): string =>
              one.replace("two  words", `two\\${unseen} words`);
            expect(beforeMask(noted(text), { ...keeps, mask })).toBe(noted(text.replace(v, "***")));
          }
        }
      }
      // It is found by its flag also when that flag is hidden as the value of the one before it.
      const after = JSON.stringify(one, null, 2).replace('"--auth', '"--api-key",\n "--auth');
      expect(beforeMask(after, { ...options, mask })).toBe(
        after.replace("--authtoken", REDACTED_VALUE).replace(v, "***"),
      );
      // The next value is found beside one that is replaced by its name.
      const named = (key: string, value: string, space?: number): string =>
        JSON.stringify({ password: key, one }, null, space).replace(v, value);
      for (const space of [undefined, 2]) {
        expect(beforeMask(named(v, v, space), options)).toBe(named(REDACTED_VALUE, v, space));
        expect(beforeMask(named(v, v, space), { ...options, mask })).toBe(
          named(REDACTED_VALUE, "***", space),
        );
      }
    }
  });

  test("the masker reads a text with what is hidden in it and without, so each value is found by its own name", () => {
    const v = ["2abcDEFghi", "Zq7wKLmno"].join("");
    // This masker, like Home's, takes a long word after one that ends like a flag for its value.
    const mask = (text: string): string =>
      text.replace(/(-(?:secret|auth)["']?[,:=\s]{1,4}["']?)[A-Za-z0-9-]{8,}/g, "$1***");
    for (const [next, hidden] of [
      [`--basic-auth=${v}`, "***=***"],
      [`--auth ${v}`, "--auth ***"],
      [`"x-vault-auth":"${v}"`, '"***":"***"'],
    ] as const) {
      for (const [open, close] of [
        ["run ", " now"],
        ["HTTP/1.1 200 OK\n\n{", "}"],
        ["{", ',"items":[1,2'],
      ]) {
        for (const between of [",", " ", ",\n  "]) {
          const say = (own: string, rest: string): string =>
            `${open}"password":"${own}"${between}${rest}${close}`;
          const given = say("dev-secret", next);
          const wanted = say(REDACTED_VALUE, hidden);
          expect(beforeMask(given, { ...options, mask })).toBe(wanted);
          // The same as one string of a JSON text.
          expect(beforeMask(JSON.stringify({ given, n: 1 }), { ...options, mask })).toBe(
            JSON.stringify({ given: wanted, n: 1 }),
          );
        }
      }
    }
    // A flag and its value in a list, in a line that holds more than the list.
    const list = (own: string, value: string): string =>
      `spawn ["mcp","--token","${own}","--basic-auth","${value}"] failed`;
    expect(beforeMask(list("my-secret", v), { ...options, mask })).toBe(
      list(REDACTED_VALUE, "***").replace("--basic-auth", "***"),
    );
  });

  test("what the masker finds only beside an unseen character is replaced, and the character goes", () => {
    const v = ["2abcDEFghi", "Zq7wKLmno"].join("");
    const mask = (text: string): string =>
      text
        .replace(/(-auth["']?[,:=\s]{1,4}["']?)[A-Za-z0-9-]{8,}/g, "$1***")
        .replace(/\bsk-[A-Za-z0-9]{8,}/g, "***");
    for (const unseen of ["\ufe0f", "\u200b", "\u0007", "\u007f"]) {
      for (const [given, wanted] of [
        [`mcp --no-auth ${unseen}--api-auth=${v}`, "mcp --no-auth ***=***"],
        [`{"password":"x"} foo${unseen}sk-${v}`, `{"password":"${REDACTED_VALUE}"} foo***`],
        [
          `{"password":"x"} ${v}${unseen}\n --auth ${v}`,
          `{"password":"${REDACTED_VALUE}"} ${v}\n --auth ***`,
        ],
      ] as const) {
        for (const opts of [options, keeping]) {
          expect(beforeMask(given, { ...opts, mask })).toBe(wanted);
        }
        // As one string of a JSON text, the character and the names written as escapes. They stay.
        const written = (text: string): string =>
          escaped(JSON.stringify({ given: text }), /[^ -~]|a(?=uth)|s(?=k-)/g);
        const out = beforeMask(written(given), { ...options, mask }) as string;
        const read = (JSON.parse(out) as { given: string }).given;
        expect(withoutUnseen(mask(read))).toBe(mask(wanted));
      }
    }
    // A value that holds one is replaced whole, though the masker finds its first part as it came.
    const halves = `run --basic-auth ${v}\u200b-${v} now`;
    for (const opts of [options, keeping]) {
      expect(beforeMask(halves, { ...opts, mask })).toBe("run --basic-auth *** now");
      expect(beforeMask({ a: `{"password":"x"} ${halves}` }, { ...opts, mask })).toEqual({
        a: `{"password":"${REDACTED_VALUE}"} run --basic-auth *** now`,
      });
    }
    // Two strings of a text that only its layout keeps apart.
    const apart = (said: string, name: string, value: string): string =>
      `{\n        "n": "${said}",\n        "${name}":\n            "${value}"\n}`;
    expect(beforeMask(apart("--no-auth", "\\u200b--api-auth", v), { ...options, mask })).toBe(
      apart("--no-auth", "\\u200b***", "***"),
    );
    // A token split by one, right after a line break that the text writes as an escape.
    expect(beforeMask('{"log":"one\\nsk-2abc\\u200bDEFghi","n":1}', { ...options, mask })).toBe(
      '{"log":"one\\n***","n":1}',
    );
    // A variable's value that holds one: a file whose lines end in two characters.
    const file = ["-----BEGIN KEY-----", v, "-----END KEY-----"].join("\r\n");
    const named = (text: string): string => text.replaceAll(file, "«A_KEY»");
    for (const opts of [options, keeping]) {
      expect(beforeMask(`one ${file} two`, { ...opts, mask: named })).toBe("one «A_KEY» two");
      expect(beforeMask(JSON.stringify({ log: `a\n${file}\nb` }), { ...opts, mask: named })).toBe(
        JSON.stringify({ log: "a\n«A_KEY»\nb" }),
      );
    }
    // A carriage return is one: a text with something to hide is served with plain line ends.
    expect(beforeMask(`{\r\n  "password": "x",\r\n  "b": "${v}"\r\n}`, { ...keeping, mask })).toBe(
      `{\n  "password": "${REDACTED_VALUE}",\n  "b": "${v}"\n}`,
    );
    // Where nothing is found, a text keeps them.
    const plain = "one\r\ntwo\ufe0f --no-auth";
    expect(beforeMask(plain, { ...keeping, mask })).toBe(plain);
  });

  test("marks never make a text many times as long, however deep they stand in other texts", () => {
    const nested = (depth: number, inner: string): string => {
      let text = inner;
      for (let i = 0; i < depth; i += 1) text = JSON.stringify({ in: text });
      return text;
    };
    const many = `{"a":1${",key:1".repeat(2_000)}}`;
    for (let depth = 0; depth <= 7; depth += 1) {
      const text = nested(depth, many);
      const out = beforeMask(text, options) as string;
      expect([depth, out.length < 5 * text.length, out.includes("key:1")]).toEqual([
        depth,
        true,
        false,
      ]);
      // A few of them are replaced where they stand.
      const few = (value: string): string => nested(depth, `{"a":1,key:${value},key:${value}}`);
      expect(beforeMask(few("1"), options) === few(`"${REDACTED_VALUE}"`)).toBe(true);
    }
    // A short value goes by its variable's name, a long one too.
    const name = `«${"A_LONG_NAME_".repeat(6)}»`;
    const mask = (text: string): string => text.replaceAll("5d2a", name);
    expect(beforeMask('{"n":"5d2a","m":1}', { ...options, mask })).toBe(`{"n":"${name}","m":1}`);
  });

  test("the masker is asked once for each text, however many ways that text is read", () => {
    let asked: string[] = [];
    const mask = (text: string): string => {
      asked.push(text);
      return text.replaceAll("2abcDEF", "***");
    };
    const inner = JSON.stringify([{ password: "x", log: 'say "2abcDEF"', n: ["kept", "2abcDEF"] }]);
    for (const text of [
      inner,
      JSON.stringify({ inner }),
      `{"n":"a "b","in":${JSON.stringify(inner)}}`,
    ]) {
      asked = [];
      const out = beforeMask({ text }, { ...options, mask }) as { text: string };
      expect([out.text.includes("2abcDEF"), out.text.includes("kept")]).toEqual([false, true]);
      expect(asked.length).toBeGreaterThan(1);
      expect(asked.length).toBe(new Set(asked).size);
    }
  });

  test("a text twice as long has the masker asked about twice as much, and as often", () => {
    const row = { password: "x", args: ["--api-key", "x"], note: 'say "hi"\u200b' };
    const kinds: ReadonlyArray<readonly [string, (n: number) => string]> = [
      ["records", (n) => JSON.stringify(Array(n).fill(row))],
      ["records in a record", (n) => JSON.stringify({ log: JSON.stringify(Array(n).fill(row)) })],
      ["names in any text", (n) => 'so "password": "x", '.repeat(n)],
      ["a text cut short", (n) => JSON.stringify(Array(n).fill(row)).slice(0, -3)],
      ["lines of a file", (n) => JSON.stringify({ lines: Array(n).fill('"--api-key",') })],
    ];
    for (const [kind, make] of kinds) {
      const work = (n: number): { times: number; characters: number } => {
        let times = 0;
        let characters = 0;
        const mask = (text: string): string => {
          times += 1;
          characters += text.length;
          return text;
        };
        beforeMask({ text: make(n) }, { ...options, mask });
        return { times, characters };
      };
      const [once, twice] = [work(100), work(200)];
      expect(once.times).toBeGreaterThan(0);
      expect([kind, twice.times <= 2.1 * once.times + 5]).toEqual([kind, true]);
      expect([kind, twice.characters <= 2.1 * once.characters]).toEqual([kind, true]);
    }
  });

  test("the masker is asked about twenty times a string's length at most, and a string that takes more is replaced", () => {
    let asked = 0;
    const mask = (text: string): string => {
      asked += text.length;
      return text;
    };
    const read = (view: unknown): unknown => {
      asked = 0;
      return beforeMask(view, { ...options, mask });
    };
    const nested = (levels: number, wrap: (inner: string) => string, inner: string): string => {
      let text = inner;
      for (let i = 0; i < levels; i += 1) text = wrap(text);
      return text;
    };
    // A character nobody sees is one more way to read a text, and so is a quote too many.
    const around =
      (note: string) =>
      (inner: string): string =>
        `{"note":"${note}\\u200b","password":"x","in":${JSON.stringify(inner)}}`;
    const long = "some words ".repeat(2_000);
    const strings = [
      nested(7, around("ab"), long),
      nested(7, around('a "b'), long),
      nested(7, around('a "b'), "some words "),
    ];
    for (const text of strings) {
      expect(read(text)).toBe(REDACTED_VALUE);
      expect(asked).toBeLessThanOrEqual(20 * text.length);
    }
    // The same text again is one more reading of it, though the masker need not answer twice.
    expect(read(JSON.stringify(Array(10).fill(strings[1])))).toBe(REDACTED_VALUE);
    // Each string of a view is on its own.
    expect(read([...strings, '{"password":"x"}', "kept"])).toEqual([
      ...strings.map(() => REDACTED_VALUE),
      `{"password":"${REDACTED_VALUE}"}`,
      "kept",
    ]);
    expect(asked).toBeLessThanOrEqual(20 * strings.join("").length);

    // Long texts laid out in three others, with a value and a joined emoji in each, are read.
    const laidOut =
      (value: string) =>
      (inner: string): string =>
        JSON.stringify({ note: "a\u200db", password: value, in: inner }, null, 2).replace(
          "\u200d",
          "\\u200d",
        );
    for (const inner of [
      long,
      JSON.stringify(
        Array.from({ length: 500 }, (_, id) => ({ id, name: `n${id}` })),
        null,
        2,
      ),
    ]) {
      const out = read(nested(3, laidOut("x"), inner));
      expect(out === nested(3, laidOut(REDACTED_VALUE), inner)).toBe(true);
    }
    // An error of the masker's own stays one.
    const broken = (): string => {
      throw new Error("no answer");
    };
    expect(() => beforeMask('{"a":"b"}', { ...options, mask: broken })).toThrow("no answer");
  });

  test("a variable's value is replaced by its name where it stands, whatever it takes along", () => {
    const [v, own] = [["2abcDEFghi", "Zq7wKLmno"].join(""), ["hunter", "5d2a"].join("-")];
    const say = (account: string, value: string): string =>
      `{ "accounts": ${account},\n "args": [ "--authtoken",\n "${value}" ], "note": "kept" }`;
    const masking = (value: string) => ({
      ...options,
      mask: (text: string): string =>
        text
          .replaceAll(value, "«NAME»")
          .replace(/(--authtoken["',]{1,4})[A-Za-z0-9]{8,}/g, "$1***"),
    });
    // The value of a variable may be a JSON text of its own, laid out by hand, with a
    // credential's name in it or without one.
    for (const account of [`{ "bob": "${own}" }`, `{ "password": "${own}",\n "n": 1 }`]) {
      for (const value of [v, v.replace("Zq", "\\u005aq")]) {
        expect(beforeMask(say(account, value), masking(account))).toBe(say("«NAME»", "***"));
      }
    }
    // One that takes a quote with it, or a bracket, leaves the rest to be read all the same.
    for (const part of [`"bob": "${own}`, `{ "bob": "${own}"`, `"bob": "${own}" },`]) {
      const account = `{ "bob": "${own}" }`;
      expect(beforeMask(say(account, v), masking(part))).toBe(
        say(account, "***").replace(part, "«NAME»"),
      );
    }
    expect(beforeMask(say("1", v), masking(`"note": "ke`))).toBe(
      say("1", "***").replace(`"note": "ke`, "«NAME»"),
    );
    // Between two of them a comma stays: with a line break after it, it is no part of either.
    const pair = (one: string, token: string): string =>
      `[ ${one},\n  ${one}, { "token": "${token}" } ]`;
    const list = `{ "bob": "${own}", "n": 1 }`;
    expect(beforeMask(pair(list, own), masking(list))).toBe(pair("«NAME»", REDACTED_VALUE));
    // One may run over the end of a value that is hidden by its name, end right before it or
    // begin right after it.
    const near = (value: string, rest: string): string =>
      `{ "n": 1,"password": ${value}${rest}: 2, "note": "kept" }`;
    for (const [part, wanted] of [
      ['5d2a", "n"', `"${REDACTED_VALUE}"«NAME»: 2, "note": "kept" }`],
      [', "n"', `"${REDACTED_VALUE}"«NAME»: 2, "note": "kept" }`],
      ['1,"password": ', `«NAME»"${REDACTED_VALUE}", "n": 2, "note": "kept" }`],
      [',"password": "hun', `«NAME»"${REDACTED_VALUE}", "n": 2, "note": "kept" }`],
      // Found only without the space, and in the mark of the value that is hidden.
      [',"n"', `"${REDACTED_VALUE}"«NAME»: 2, "note": "kept" }`],
      ['1,"password":', `«NAME» "${REDACTED_VALUE}", "n": 2, "note": "kept" }`],
      ['acted]","n"', '{ "n": 1,"password": «NAME»: 2, "note": "kept" }'],
    ] as const) {
      const out = beforeMask(near(`"${own}"`, ', "n"'), masking(part)) as string;
      expect(out.slice(-wanted.length)).toBe(wanted);
    }
    expect(beforeMask(`{ "n": 1,"password":"${own}" }`, masking('"password":'))).toBe(
      `{ "n": 1,«NAME»"${REDACTED_VALUE}" }`,
    );
    // One in a text that has space where the variable has none, with an escape it needs.
    const compact = JSON.stringify({ bob: `say "${own}"\n` });
    expect(beforeMask(say(JSON.stringify(JSON.parse(compact), null, 2), v), masking(compact))).toBe(
      say("«NAME»", "***"),
    );
    // Two of them side by side, in a string with an escape in front of them.
    const both = (one: string, two: string, key: string): string =>
      `{"password":"${key}","log":"a\\t${one}${two}\\tb"}`;
    const two = {
      ...options,
      mask: (text: string) => text.replaceAll(own, "«NAME»").replaceAll("twoValue", "«TWO»"),
    };
    expect(beforeMask(both(own, "twoValue", "x"), two)).toBe(
      both("«NAME»", "«TWO»", REDACTED_VALUE),
    );
    // What looks like a mark and was there before stays as it is written.
    const quote = (value: string): string => `{"log":"\\u00abBonjour\\u00bb *** ${value}\\t!"}`;
    expect(beforeMask(quote(own), masking(own))).toBe(quote("«NAME»"));
    // Its name is a mark also when the name holds another one's value.
    const twice = { ...options, mask: (text: string) => text.replaceAll(own, "«A_«B»_C»") };
    expect(beforeMask(say(`["${own}", "x"]`, "n"), twice)).toBe(say('["«A_«B»_C»", "x"]', "n"));
  });

  test("a text the masker changes in another way than by a mark is hidden whole", () => {
    const text = '{"note":"one two","password":"x1"}';
    for (const mask of [
      (one: string) => one.toUpperCase(),
      (one: string) => one.replace("one", ""),
      (one: string) => one.replace("one", "*** and more"),
      (one: string) => `${one}.`,
      // Something else is gone, in front of the first mark or after the last one.
      (one: string) => one.replace('{"note"', "").replace("two", "***"),
      (one: string) => one.replace('"x1"}', "").replace("two", "***"),
    ]) {
      expect(beforeMask(text, { ...options, mask })).toBe(REDACTED_VALUE);
    }
    // It may write one space for those in front of a value, and a star may stand there already.
    const mask = (one: string): string => one.replaceAll(/\b(bearer)\s+[a-z0-9]{8,}/gi, "$1 ***");
    const say = (value: string): string => `{"password":"${value}"}\nh: Bearer`;
    expect(beforeMask(`${say("x1")}\n\tabcd12345.`, { ...options, mask })).toBe(
      `${say(REDACTED_VALUE)} ***.`,
    );
    expect(beforeMask(`${say("x1")} *abcd12345* now`, finds("abcd12345"))).toBe(
      `${say(REDACTED_VALUE)} ***** now`,
    );
  });

  test("what two readings hide in one place is one mark", () => {
    // The value under a name, and the start of it as the masker finds it.
    const v = ["env-fixture", "5d2a"].join("-");
    expect(beforeMask(`say {"password":"${v} and on"} now`, finds(v))).toBe(
      `say {"password":"${REDACTED_VALUE}"} now`,
    );
    // An empty value, in a text that is read in more ways than one.
    const say = (value: string): string =>
      `{"note":"a "b","log":"POST {\\"password\\":\\"${value}\\"} 1","token":"${value}"}`;
    expect(beforeMask(say(""), options)).toBe(say(REDACTED_VALUE));
  });

  test("a string JSON does not allow leaves the text around it to be read", () => {
    const v = ["pl!in", "Zq7w"].join("@");
    const mark = JSON.stringify(REDACTED_VALUE);
    for (const odd of ["-----BEGIN\nMII\n-----END", "a\tb", "C:\\x", 'a\n\\"b']) {
      const say = (key: string, value: string): string =>
        `{"private_key":${key},"env":${value},"args":["--api-key",{"deep":${key}}],"note":"${odd}"}`;
      const text = say(`"${odd}"`, `{"DB":"${v}"}`);
      expect(beforeMask(text, options)).toBe(say(mark, mark));
      const record = JSON.stringify({ result: text, ok: true });
      expect(beforeMask(record, options)).toBe(
        JSON.stringify({ result: say(mark, mark), ok: true }),
      );
    }
    // A quote too many in a value that is replaced is gone with it.
    const stray = (key: string, value: string): string =>
      `["{\\"password\\":\\"${key}\\",\\"n\\":1}", {"env":${value}}]`;
    const [given, wanted] = [stray(`a",${v}`, `{"DB":"${v}"}`), stray(REDACTED_VALUE, mark)];
    expect(beforeMask(given, options)).toBe(wanted);
    // The masker reads what is left of it as it reads any other text.
    const mask = (text: string): string =>
      text.replaceAll('\\"n\\":1', "«N»").replace('}",{"id":"k-1"', '}",{"id":"***"');
    const listed = (text: string, id: string): string => `${text.slice(0, -2)},"id": "${id}"}]`;
    const more = (text: string, id: string): string =>
      text.replace('{"env"', `{"id":  "${id}","env"`);
    expect(beforeMask(more(given, "k-1"), { ...options, mask })).toBe(
      more(wanted, "***").replace('\\"n\\":1', "«N»"),
    );
    expect(beforeMask(listed(given, "k-1"), { ...options, mask })).toBe(
      listed(wanted, "k-1").replace('\\"n\\":1', "«N»"),
    );
  });

  test("in a JSON text a name after the last quote of a key or an argument is a name", () => {
    const v = ["pl!in", "Zq7w"].join("@");
    const mark = JSON.stringify(REDACTED_VALUE);
    const say = (value: string): string =>
      `{"form-data; name=\\"password":${value},"a=\\"b\\"; name=\\"token":${value},"a \\"b":"kept","args":["x \\"--api-key",${value},"kept"]}`;
    expect(beforeMask(say(`"${v}"`), options)).toBe(say(mark));
  });

  test("a key of a JSON text is read like any other string, and is no part of a value that goes on", () => {
    const v = ["pl!in", "Zq7w"].join("@");
    const say = (value: string): string =>
      JSON.stringify({
        [JSON.stringify({ url: "/x", password: value, env: { DB: value } })]: "hit",
        [`POST {"token":"${value}"}`]: { n: 1 },
        ok: "kept",
      });
    expect(beforeMask(say(v), options)).toBe(
      say(REDACTED_VALUE).replace(`{\\"DB\\":\\"${REDACTED_VALUE}\\"}`, `\\"${REDACTED_VALUE}\\"`),
    );
    // A key's own quote ends no value, and a value a key ends inside of goes nowhere.
    const parts = (first: string, second: string): string =>
      JSON.stringify([`a {"password":"${first}`, { 'the "key"': `${second}", "n":1}` }, "kept"]);
    expect(beforeMask(parts("pl!in", "Zq7w"), options)).toBe(parts(REDACTED_VALUE, REDACTED_VALUE));
    const cut = (value: string): string => JSON.stringify({ [`{"password":"${value}`]: "kept" });
    expect(beforeMask(cut(v), options)).toBe(cut(REDACTED_VALUE));
  });

  test("each text inside a text is read once, and one that lies too deep in others is replaced", () => {
    let asked = 0;
    const isSecretName = (name: string): boolean => {
      if (name === "innermost") asked += 1;
      return options.isSecretName(name);
    };
    const nested = (levels: number, wrap: (inner: string) => string, inner: string): string => {
      let text = inner;
      for (let i = 0; i < levels; i += 1) text = wrap(text);
      return text;
    };
    // A quote too many in the last string, and gone with the value it stands in.
    const stray =
      (value: string) =>
      (inner: string): string =>
        `[${JSON.stringify(inner)},"{\\"password\\":\\"${value}\\"}"]`;
    const inner = '{"innermost":1}';
    expect(
      beforeMask(nested(7, stray('a"b'), inner), { ...options, isSecretName }) ===
        nested(7, stray(REDACTED_VALUE), inner),
    ).toBe(true);
    expect(asked).toBeLessThan(10);
    for (const wrap of [
      (inner: string): string => JSON.stringify([inner]),
      (inner: string): string => JSON.stringify({ [inner]: 1 }),
    ]) {
      expect(beforeMask(nested(7, wrap, inner), options) === nested(7, wrap, inner)).toBe(true);
      expect(beforeMask(nested(8, wrap, inner), options) === nested(8, wrap, REDACTED_VALUE)).toBe(
        true,
      );
    }
    // One that is replaced so may end inside of a value too.
    const lines = (first: string, second: string): string =>
      nested(7, (text) => JSON.stringify([text]), JSON.stringify([first, `${second}", "n":1}`]));
    expect(
      beforeMask(lines('{"password":"pl!in', "Zq7w"), options) ===
        lines(REDACTED_VALUE, REDACTED_VALUE),
    ).toBe(true);
    // Written with a few characters a level, a text can hold far more of them than it has room
    // for when each is written out.
    const coded = (inner: string): string =>
      `{"password":"x","in":"${inner.replaceAll("\\", "\\u005c").replaceAll('"', "\\u0022")}"}`;
    const text = nested(60, coded, inner);
    expect((beforeMask(text, options) as string).length).toBeLessThan(text.length);
  });

  test("a quote too many in a string of a JSON text is part of the string", () => {
    const v = ["pl!in", "Zq7w"].join("@");
    const mark = JSON.stringify(REDACTED_VALUE);
    for (const odd of ['a\\\\"q', 'a"q', 'a" q"1', 'say "hi" there', 'a\\\\" -']) {
      const say = (key: string, value: string): string =>
        `{"api_key":${key},"note":"${odd}", "token":["x",${value}],"args":["--api-key",${key},"${odd}"] ,"env":{"DB":${value}}}`;
      const wanted = `{"api_key":${mark},"note":"${odd}", "token":${mark},"args":["--api-key",${mark},"${odd}"] ,"env":${mark}}`;
      const text = say(`"${odd}${v}"`, `"${v}"`);
      expect(beforeMask(text, options)).toBe(wanted);
      expect(beforeMask(JSON.stringify([text]), options)).toBe(JSON.stringify([wanted]));
      // The masker reads it without its space too, its quotes as they are.
      const id = (value: string): string => `, "id" :\n "${value}", "note"`;
      const mask = (one: string): string => one.replaceAll('"id":"k-1"', '"id":"***"');
      expect(beforeMask(text.replace(',"note"', id("k-1")), { ...options, mask })).toBe(
        wanted.replace(',"note"', id("***")),
      );
    }
    // Also when no quoted value follows a credential's name.
    for (const say of [
      (_: string, env: string) => `{"note":"a "b","env":${env},"n":1}`,
      (value: string) => `{"note":"say "hi" to","args":["--api-key",["${value}"]]}`,
    ]) {
      expect(beforeMask(say(v, `{"DB":"${v}"}`), options)).toBe(say(REDACTED_VALUE, mark));
    }
  });

  test("a value cut short in a text with a quote too many ends with its string", () => {
    const [v, cut] = [["pl!in", "Zq7w"].join("@"), ["cut", "4f1a"].join("-")];
    const mark = REDACTED_VALUE;
    const texts: ReadonlyArray<(value: string, env: string, short: string) => string> = [
      (value, _, short) => `{"client_secret":"${value}","log":"{\\"token\\":\\"${short}"}`,
      (value, _, short) => `{"token":["${value}"],"log":"POST {\\"token\\":\\"${short}","n":1}`,
      (value, env, short) =>
        `{"env":${env},"cmd":"{\\"password\\":\\"${value}\\"}","log":"[\\"--token\\",\\"${short}"}`,
      (_, env, short) =>
        `{ "note": "a "b" c", "env": ${env}, "log": "POST {\\"token\\":\\"${short}", "exit": 0 }`,
      // A part of the value reads as a key, and the next as what is under it.
      (_, env, short) => `{"env":${env},"n":"a "b","{\\"token\\":\\"${short}":"${short}\\"} kept"}`,
      (value, env, short) =>
        `{"run {\\"token\\":\\"${value}\\"} now":1,"env":${env},"log":"{\\"token\\":\\"${short}"}`,
    ];
    for (const [i, say] of texts.entries()) {
      for (const stray of ['"', '" ', '"x"']) {
        let given = say(`${v}${stray}KLm9no`, `{"DB":"${v}"}`, cut);
        let wanted = say(mark, `"${mark}"`, mark).replace(
          `"token":["${mark}"]`,
          `"token":"${mark}"`,
        );
        // As it is, as a string of another record, and as one of that one's.
        for (let level = 0; level < 3; level++) {
          expect([i, level, beforeMask(given, options)]).toEqual([i, level, wanted]);
          given = JSON.stringify({ given });
          wanted = JSON.stringify({ given: wanted });
        }
      }
    }
  });

  test("beside a quote too many, a string that is a JSON text is read as one, whatever is cut short", () => {
    const [v, cut] = [["pl!in", "Zq7w"].join("@"), ["cut", "4f1a"].join("-")];
    const mark = REDACTED_VALUE;
    const log = (short: string): string => `POST {"token":"${short}`;
    const text = (value: unknown, rest: object): string =>
      JSON.stringify(JSON.stringify({ env: value, ...rest }));
    for (const value of [{ DB: v }, ["x", v], 123456789]) {
      // The value that is cut short stands in the same text as the credential, one level down.
      const say = (env: unknown, short: string): string =>
        `{"note":"a "b","result":${text(env, { log: log(short) })}}`;
      let given = say(value, cut);
      let wanted = say(mark, mark);
      for (let level = 0; level < 3; level++) {
        expect([level, beforeMask(given, options)]).toEqual([level, wanted]);
        given = JSON.stringify({ given });
        wanted = JSON.stringify({ given: wanted });
      }
      // It stands in the string before it. What lies between the two may be hidden with it.
      for (const one of [
        `{"note":"a "b","log":${JSON.stringify(log(cut))},"next":${text(value, { n: 1 })}}`,
        `["run [\\"--token\\",\\"${cut}",${text(value, { n: 1 })},"say "hi" now"]`,
        // And the quote too many in another credential's own value.
        `{"log":"run [\\"--token\\",\\"${cut}","next":${text(value, {})},"r":"{\\"password\\":\\"abc"Zq7w\\"}"}`,
      ]) {
        for (const all of [one, JSON.stringify({ one }), JSON.stringify([{ one }])]) {
          const out = beforeMask(all, options) as string;
          const left = ["Zq7w", cut, "123456789"].filter((secret) => out.includes(secret));
          expect([all, left]).toEqual([all, []]);
        }
      }
    }
  });

  test("beside a quote too many, a string's names are read however its quotes and letters are written", () => {
    const say = (one: string, two: string, end: string): string =>
      `{"note":"a "b","log":"POST {\\"token\\":\\"${one}\\"} {\\u0022pass\\u200bword\\u0022:\\u0022${two}\\u0022}"${end}}`;
    // Also with a value cut short after it, which would take the rest of the text along.
    for (const end of [() => "", (value: string) => `,"next":"{\\"token\\":\\"${value}"`]) {
      expect(beforeMask(say("a1b2", "c3d4", end("e5f6")), options)).toBe(
        say(REDACTED_VALUE, REDACTED_VALUE, end(REDACTED_VALUE)),
      );
    }
  });

  test("a value that goes on in a text with a quote too many ends at its own quote", () => {
    const [v, cut] = [["pl!in", "Zq7w"].join("@"), ["cut", "4f1a"].join("-")];
    const mark = REDACTED_VALUE;
    const text = (note: string, log: string, env: string): string =>
      `{"note":"${note}","log":"${log}\\",\\"n\\":1}","last":"say "hi" now","env":${env}}`;
    for (const [first, given, wanted] of [
      // Its quote has no escape: the first quote of the text ends it.
      ['{"password":"@@', text("a", "b", `{"DB":"${v}"}`), text("a", "b", `"${mark}"`)],
      // It has one: the value is what each string holds up to the first of those.
      [
        'msg="{\\"password\\":\\"@@',
        text(cut, cut, `{"DB":"${v}"}`),
        text(mark, mark, `"${mark}"`),
      ],
    ] as const) {
      expect(
        beforeMask([JSON.stringify([first.replace("@@", cut), given, "kept"])], options),
      ).toEqual([JSON.stringify([first.replace("@@", mark), wanted, "kept"])]);
    }
    // Its own quote too many does not end it, nor does one in the string after it.
    const lines = (value: string, next: string, last: string): string =>
      JSON.stringify([`["{\\"token\\":\\"${value}","${next}",{"k\\"ey":1}]`, `${last}\\" kept`]);
    expect(beforeMask([lines(`${cut}"Zq7w`, `x"${v}`, v)], options)).toEqual([
      lines(mark, mark, mark),
    ]);
    // One that begins in such a text goes on in the string after it, whatever its keys hold.
    const starts = (value: string, last: string): string =>
      `{"log":"{\\"token\\":\\"${value}","k\\"ey":1,"last":"${last}"}`;
    expect(
      beforeMask([JSON.stringify([starts(cut, 'say "hi" now'), `${v}\\" kept`])], options),
    ).toEqual([JSON.stringify([starts(mark, mark), `${mark}\\" kept`])]);
  });

  test("a quote too many in a credential's own value is part of the value, whatever stands around it", () => {
    const mark = REDACTED_VALUE;
    for (const stray of ['"', '" ', '"x"']) {
      const v = `pl-Zq7w${stray}KLm9no`;
      const texts: Array<[string, string]> = [
        ...[
          (value: string) =>
            `{"cmd":"curl -d '{\\"password\\":\\"${value}\\"}' https://h","exit":0}`,
          (value: string) => `{"cmd":"run [\\"--api-key\\", \\"${value}\\"] now", "exit":0}`,
          (value: string) => `{"lines":["> {\\"token\\": \\"${value}\\"}","ok"],"exit":0}`,
          (value: string) => `{"cmd":"{\\"password\\":\\"${value}\\",\\"n\\":1}","exit":0}`,
          (value: string) => `{"password":"${value}","note":"a "b", "exit":0}`,
        ].map((say): [string, string] => [say(v), say(mark)]),
        // It goes on in the next string, or its record is cut short.
        [
          `["{\\"password\\":\\"${v}","KLm9no\\"}", "kept"]`,
          `["{\\"password\\":\\"${mark}\\"}", "kept"]`,
        ],
        [
          `{"log":"{\\"password\\":\\"${v}","exit":0}`,
          `{"log":"{\\"password\\":\\"${mark}","exit":0}`,
        ],
      ];
      for (const [given, wanted] of texts) {
        expect(beforeMask(given, options)).toBe(wanted);
        expect(beforeMask(JSON.stringify({ given }), options)).toBe(
          JSON.stringify({ given: wanted }),
        );
      }
    }
  });

  test("the masker reads a text with a quote too many before its strings are read", () => {
    const flagged = ["2abcDEFghi", "Zq7wKLmno"].join("");
    const mask = (text: string): string =>
      text.replace(/("--authtoken",")[A-Za-z0-9]{8,}/g, "$1***").replace('gone"', "«NAME»");
    const list = (key: string, value: string): string =>
      `["--api-key","${key}" /* prod */,"--authtoken","${value}",{"env":{"DB":"x"}}]`;
    // The comment makes one string of the first value and the flag after it.
    const wanted = `["--api-key","${REDACTED_VALUE}","***",{"env":"${REDACTED_VALUE}"}]`;
    expect(beforeMask(list("k1k1", flagged), { ...options, mask })).toBe(wanted);
    expect(beforeMask(JSON.stringify([list("k1k1", flagged)]), { ...options, mask })).toBe(
      JSON.stringify([wanted]),
    );
    // One that takes a quote with it leaves the rest of the text to be read as it was.
    const odd = (note: string, value: string, env: string): string =>
      `{"note":"a "b ${note},"password":"${value}","env":${env}}`;
    expect(beforeMask(odd('gone"', "k1k1", '{"DB":"x"}'), { ...options, mask })).toBe(
      odd("«NAME»", REDACTED_VALUE, `"${REDACTED_VALUE}"`),
    );
  });

  test("what stands where a key belongs is read too: a list, an object or a name without quotes", () => {
    const v = ["pl!in", "Zq7w"].join("@");
    for (const say of [
      (value: string) => `{["--api-key","${value}"]}`,
      (value: string) => `[{["a"]},"--api-key","${value}"]`,
      (value: string) => `{"a":1,["--api-key","${value}"],"b":2}`,
      (value: string) => `{"password":"${value}",["kept","--api-key","${value}"],"b":{"c":"kept"}}`,
      (value: string) => `{{"password":"${value}"},"b":["--api-key","${value}"]}`,
      (value: string) => `{ password: "${value}", list: [ "kept", "--api-key", "${value}" ] }`,
      (value: string) => `{"in":"{ api_key: \\"${value}\\", kept: \\"kept\\" }"}`,
    ]) {
      expect(beforeMask(say(v), options)).toBe(say(REDACTED_VALUE));
    }
  });

  test("a text that is not quite JSON is read by its quoted names and flags", () => {
    const v = ["pl!in", "Zq7w"].join("@");
    for (const say of [
      (value: string) => `{"a":1} "--api-key", "${value}"`,
      (value: string) => `{"a":1,"--api-key","${value}","b":2}`,
      (value: string) => `["a" "password":"${value}"]`,
      (value: string) => `{"a":"x" "--api-key","${value}":1}`,
      (value: string) => `{"token":[1},"password":"${value}"]`,
      (value: string) => `["--api-key","${value}" "kept"]`,
    ]) {
      expect(beforeMask(say(v), options)).toBe(say(REDACTED_VALUE));
    }
    // A backslash outside its strings is part of a plain value.
    const plain = (value: string): string =>
      `{ "n": a\\n\\b, "tab": "\\t", "env": [ "${value}" ] }`;
    expect(beforeMask(plain(v), options)).toBe(plain(v).replace(/\[.*\]/, `"${REDACTED_VALUE}"`));
    expect(beforeMask(plain(v), finds(v))).toBe(plain(v).replace(/\[.*\]/, `"${REDACTED_VALUE}"`));
    expect(beforeMask(plain(v).replace("env", "x"), finds(v))).toBe(
      plain("***").replace("env", "x"),
    );
    expect(beforeMask(`["--api-key","password":"${v}"]`, options)).toBe(
      `["--api-key","${REDACTED_VALUE}":"${REDACTED_VALUE}"]`,
    );
  });

  test("the masker reads each string of a JSON text as it reads, and what it finds goes where it stands", () => {
    const secret = ["env-fixture", "5d2a"].join("-");
    const say = (value: string, rest: string): string => `{"${value}": "x ${value}", ${rest}}`;
    const rest = '"path":"a\\/b","e":"C:\\x caf\\u00e9"';
    const given = say(secret.replace("v", "\\u0076"), rest);
    expect(beforeMask(given, finds(secret))).toBe(say("***", rest));
    expect(beforeMask(JSON.stringify([given]), finds(secret))).toBe(
      JSON.stringify([say("***", rest)]),
    );
    expect(beforeMask(given, options)).toBe(given);
    // One that goes over the end of a string is found in the text without its layout.
    const mask = (text: string): string => text.replace(`"${secret}":"x`, "***");
    expect(beforeMask(given, { ...options, mask })).toBe(
      `{*** ${secret.replace("v", "\\u0076")}", ${rest}}`,
    );
    // A raw line break, which JSON does not allow in a string, stays.
    const broken = (value: string): string => `{"a":"one\ntwo ${value}"}`;
    expect(beforeMask(broken(secret.replace("v", "\\u0076")), finds(secret))).toBe(broken("***"));
    // The two escapes of an emoji are one character, however many stand before it.
    const smile = ["p\u{1F600}ss", "Zq7w"].join("-");
    for (const before of ["", "\\u4e2d".repeat(999), "\\u4e2d".repeat(1000)]) {
      const one = (value: string): string => `{"a":"${before}${value}\\ud83d\\ude00"}`;
      const text = one(smile.replace("\u{1F600}", "\\ud83d\\ude00"));
      expect(beforeMask(text, finds(smile)) === one("***")).toBe(true);
      expect(
        beforeMask(JSON.stringify([text]), finds(smile)) === JSON.stringify([one("***")]),
      ).toBe(true);
    }
  });

  test("a value that begins with the mark and goes on is replaced whole", () => {
    const v = ["pl!in", "Zq7w"].join("@");
    for (const text of [
      `see {"password":"${REDACTED_VALUE}\\"${v}"} [`,
      `see {"password":"${REDACTED_VALUE} ${v}"} [`,
      `see ["--api-key","${REDACTED_VALUE}\\\\\\"${v}"] [`,
    ]) {
      const end = text.includes("api-key") ? '"] [' : '"} [';
      expect(beforeMask(text, options)).toBe(
        `${text.slice(0, text.indexOf(REDACTED_VALUE))}${REDACTED_VALUE}${end}`,
      );
    }
  });

  test("a list cut inside its value is no object, whatever the text goes on with", () => {
    const v = ["pl!in", "Zq7w"].join("@");
    const rest = '":"x","b":"c"}';
    /** A text as it is written inside `level` JSON strings. */
    const inside = (text: string, level: number): string =>
      level === 0 ? text : inside(JSON.stringify(text).slice(1, -1), level - 1);
    for (const open of [
      '["--port","3000","--api-key","',
      'args: "--api-key", "',
      'x: "y", "--api-key",\n  "',
    ]) {
      for (const level of [0, 1, 2, 3]) {
        const text = inside(`${open}${v} ... [2000 characters cut] ... ame${rest}`, level);
        expect([level, beforeMask(text, options)]).toEqual([
          level,
          inside(`${open}${REDACTED_VALUE}${rest}`, level),
        ]);
      }
    }
  });

  test("a quoted name is one when both its quotes are written alike, whatever stands before the first", () => {
    const v = ["pl!in", "Zq7w"].join("@");
    const quote = (backslashes: number): string => `${"\\".repeat(backslashes)}"`;
    for (const front of ["", "x ", "\n", '"', 'a" ']) {
      for (const first of [0, 1, 2, 3, 4, 6, 7, 8]) {
        for (const second of [0, 1, 3, 7]) {
          const q = quote(second);
          const say = (value: string): string =>
            `${front}${quote(first)}password${q}:${q}${value}${q} kept`;
          // More of them in front of the first quote are not the quote's own.
          const wanted = first >= second ? say(REDACTED_VALUE) : say(v);
          expect([front, first, second, beforeMask(say(v), options)]).toEqual([
            front,
            first,
            second,
            wanted,
          ]);
        }
      }
    }
    // So is the quote in front of its value.
    for (const text of [`x "password":\\"${v}" kept`, `x \\"password\\":"${v}\\" kept`]) {
      expect(beforeMask(text, options)).toBe(text);
    }
  });

  test("a long run of space changes no answer, before a credential's name or flag or after it", () => {
    const v = ["pl!in", "Zq7w"].join("@");
    const spaces = " ".repeat(400_000);
    const breaks = "\\n".repeat(400_000);
    const texts = {
      "spaces before a name": `see "a"${spaces}\n{"password":"${v}"} [`,
      "spaces before a flag": `see "a"${spaces}\n["--api-key","${v}"] [`,
      "escaped line breaks before a name": `see "a"${breaks}{"password":"${v}"} [`,
      "escaped line breaks before a flag": `see "a"${breaks}["--api-key","${v}"] [`,
      "spaces between a name and its value": `see {"password"${spaces}:${spaces}"${v}"} [`,
      "spaces between a flag and its value": `see ["--api-key"${spaces},${spaces}"${v}"] [`,
    };
    for (const [name, text] of Object.entries(texts)) {
      // Compared as booleans: a failure would print the whole text.
      const out = beforeMask(text, options) as string;
      expect([name, out === text.replace(v, REDACTED_VALUE)]).toEqual([name, true]);
    }
  });

  test("a quoted credential flag that is no element of a list changes nothing", () => {
    for (const text of [
      '{"flag":"--api-key","next":"kept"} {',
      '{"flag":"--api-key" , "next" : "kept"}',
      '{ "flag" :\n  "--api-key",\n  "next":\n  "kept" } {',
      '{\\"flag\\" :\\r\\n\\t\\"--api-key\\",\\n  \\"next\\":\\"kept\\"} {',
      // The end of a longer string, before the object's next key.
      JSON.stringify({ log: 'argv: ["run","--api-key', next: "kept" }),
      `${JSON.stringify({ log: 'argv: ["run","--api-key', next: "kept" })}\n{}`,
      `${JSON.stringify({ log: 'argv: ["run","--api-key', next: "kept" })} {`,
      '["--port","3000"] [',
      '["api-key","kept"] [',
    ]) {
      expect(beforeMask(text, options)).toBe(text);
    }
  });

  test("a JSON text whose value after a credential flag is already replaced is returned byte for byte", () => {
    const text = `{ "args": [ "--api-key",  "${REDACTED_VALUE}" ],\n  "n": 1.0 }`;
    expect(beforeMask(text, options)).toBe(text);
  });

  const pw = ["pw", "7q1"].join("-");
  const kab = ["k", "ab9"].join("");

  test("a __proto__ key stays a field of its own, in a view and inside a JSON text", () => {
    const input = JSON.parse('{"__proto__":{"cmd":"x"},"note":"hi"}');
    const out = beforeMask(
      { input, text: '{"__proto__":{"password":"x1"},"note":"hi"}' },
      options,
    ) as {
      input: Record<string, unknown>;
      text: string;
    };
    expect(Object.hasOwn(out.input, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(out.input)).toBe(Object.prototype);
    expect(JSON.stringify(out.input)).toBe('{"__proto__":{"cmd":"x"},"note":"hi"}');
    expect(JSON.parse(out.text)).toEqual(
      JSON.parse(`{"__proto__":{"password":"${REDACTED_VALUE}"},"note":"hi"}`),
    );
  });

  test("a quoted value after a quoted credential name is replaced in any text, whatever its length", () => {
    const http = beforeMask(`HTTP/1.1 200 OK\n\n{"password":"${pw}"}`, options);
    expect(http).toBe(`HTTP/1.1 200 OK\n\n{"password":"${REDACTED_VALUE}"}`);
    const cut = beforeMask(`{"api_key":"${kab}","body":"cut`, options);
    expect(cut).toBe(`{"api_key":"${REDACTED_VALUE}","body":"cut`);
    const escaped = beforeMask(`log: {\\"token\\":\\"${kab}\\"} end`, options);
    expect(String(escaped)).not.toContain(kab);
    // A name that is not a credential's keeps its value.
    expect(beforeMask('say {"note":"kept"}', options)).toBe('say {"note":"kept"}');
  });

  test("deep in a JSON text, a credential's name no quoted-value rule can read still replaces the value", () => {
    const n = "123456789";
    const escapedKey = `{"\\u0070assword":"${pw}"}`;
    for (const inner of [`{"password":${n}}`, escapedKey]) {
      // As a subtree of a JSON text, 70 objects deep.
      let subtree = inner;
      for (let i = 0; i < 70; i += 1) subtree = `{"a":${subtree}}`;
      // As a JSON text held in a string leaf 70 objects deep.
      let leaf: unknown = inner;
      for (let i = 0; i < 70; i += 1) leaf = { a: leaf };
      for (const text of [JSON.stringify({ wrapped: subtree }), JSON.stringify(leaf)]) {
        const out = JSON.stringify(beforeMask({ result: text }, options));
        expect([inner, out.includes(n) || out.includes(pw)]).toEqual([inner, false]);
        expect(out).toContain(REDACTED_VALUE);
      }
    }
    // The same values shallow are replaced under their own key, and nothing else is.
    const shallow = beforeMask({ result: `{"password":${n},"note":"kept"}` }, options);
    expect(JSON.parse((shallow as { result: string }).result)).toEqual({
      password: REDACTED_VALUE,
      note: "kept",
    });
  });

  test("two keys that differ by an unseen character stay two keys", () => {
    const out = beforeMask({ "a\u200B": 1, a: 2, "pass\u200Bword": "x1" }, options) as Record<
      string,
      unknown
    >;
    expect(Object.keys(out).sort()).toEqual(["a", "a\u200B", "password"].sort());
    expect(out["a"]).toBe(2);
    expect(out["a\u200B"]).toBe(1);
  });

  test("past the depth cap a value is replaced, never returned as it is", () => {
    let deep = `{"password":"${pw}"}`;
    for (let i = 0; i < 70; i += 1) deep = `{"a":${deep}}`;
    const out = beforeMask({ result: JSON.stringify({ wrapped: deep }) }, options);
    expect(JSON.stringify(out)).not.toContain(pw);
    let tree: unknown = { password: pw };
    for (let i = 0; i < 300; i += 1) tree = { a: tree };
    const walked = JSON.stringify(beforeMask(tree, options));
    expect(walked).not.toContain(pw);
    expect(walked).toContain(TOO_DEEP_MARKER);
  });
});

describe("paging after an entry", () => {
  test("after names an entry: only the newer ones, newest first; with before, it is refused", () => {
    const b = new LogBuilder();
    const run = runId(1);
    simpleRun(b, run, 0x100);
    const loaded = fromText(b.text(), run);
    const all = full(loaded).entries;
    expect(all.length).toBeGreaterThan(5);
    const anchor = all[4]?.id as string;
    const page = foldTimeline(loaded, { view: "full", after: anchor });
    if ("ok" in page) throw new Error(page.message);
    expect(page.entries.map((e) => e.id)).toEqual(all.slice(0, 4).map((e) => e.id));
    const limited = foldTimeline(loaded, { view: "full", after: anchor, limit: 2 });
    if ("ok" in limited) throw new Error(limited.message);
    expect(limited.entries.map((e) => e.id)).toEqual(all.slice(0, 2).map((e) => e.id));
    expect(foldTimeline(loaded, { after: anchor, before: anchor })).toMatchObject({
      ok: false,
      code: "invalid",
    });
    expect(foldTimeline(loaded, { after: "s:999999" })).toMatchObject({
      ok: false,
      code: "invalid",
    });
  });
});

describe("the timeline's work grows with the run, not with its square", () => {
  /** A run of `n` session lines and `n` execution events between them, in time. */
  function busyRun(n: number): LoadedRun {
    const run = runId(1);
    const b = new LogBuilder();
    for (let i = 0; i < n; i++) b.add("user_message", { content: `ask ${i}` }, { run });
    const loaded = fromText(b.text(), run);
    const t0 = NOW - 60_000;
    const entries = Array.from({ length: n }, (_, i) => ({
      off: i * 100,
      event: {
        kind: "tool_call_end",
        runId: run,
        toolName: "Bash",
        isError: false,
        // Between session lines i and i + 1, newest last.
        timestamp: new Date(t0 + 10 * (i + 1) + 5).toISOString(),
      },
    }));
    return {
      ...loaded,
      executionEvents: {
        present: true,
        pruned: false,
        entries,
        truncated: false,
        torn: 0,
        from: "index",
      },
    };
  }

  /** How many elements `find` and `findIndex` visit while `fn` runs. */
  function visits(fn: () => void): number {
    const proto = Array.prototype as unknown as Record<string, unknown>;
    const saved = { find: proto["find"], findIndex: proto["findIndex"] };
    let count = 0;
    for (const name of ["find", "findIndex"] as const) {
      const real = saved[name] as (this: unknown[], p: (...a: unknown[]) => unknown) => unknown;
      proto[name] = function (this: unknown[], predicate: (...a: unknown[]) => unknown) {
        return real.call(this, (...args: unknown[]) => {
          count += 1;
          return predicate(...args);
        });
      };
    }
    try {
      fn();
    } finally {
      proto["find"] = saved.find;
      proto["findIndex"] = saved.findIndex;
    }
    return count;
  }

  test("2 000 lines and 2 000 events are placed in one pass, in time order", () => {
    const loaded = busyRun(2_000);
    let all: ReturnType<typeof timelineAll> | undefined;
    const work = visits(() => {
      all = timelineAll(loaded);
    });
    // Linear in the run: a few visits per entry at most.
    expect(work).toBeLessThan(20_000);
    const ids = (all?.entries ?? []).map((entry) => entry.id);
    expect(ids.filter((id) => id.startsWith("x:"))).toHaveLength(2_000);
    // Newest first: the last event, then the last line, and so on down.
    expect(ids.slice(0, 2)).toEqual(["x:199900", `s:${ids[1]?.slice(2)}`]);
    expect(ids.at(-1)?.startsWith("s:")).toBe(true);
    // The same entries a page-by-page read gives.
    const paged: string[] = [];
    let before: string | undefined;
    for (;;) {
      const page = foldTimeline(loaded, {
        view: "full",
        limit: 500,
        ...(before ? { before } : {}),
      });
      if ("ok" in page) throw new Error(page.message);
      paged.push(...page.entries.map((entry) => entry.id));
      if (page.next === undefined) break;
      before = page.next;
    }
    expect(paged).toEqual(ids);
  }, 20_000); // eight folds of a 4 000-entry run
});
