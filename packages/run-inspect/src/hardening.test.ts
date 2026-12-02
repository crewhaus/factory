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
} from "./index";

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
  const options = { isSecretName: isCredentialKey, redacted: REDACTED_VALUE };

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

  test("an emoji presentation selector is kept", () => {
    expect(beforeMask({ name: "ok\ufe0f" }, options)).toEqual({ name: "ok\ufe0f" });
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

  test("past the JSON text cap, a credential's name no quoted-value rule can read still replaces the value", () => {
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

  test("past the depth caps a value is replaced, never returned as it is", () => {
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
