/**
 * The run inspector's views, without a DOM: how each field is known, the gap words, the
 * steps "Why did this happen?" opens, a cost nobody priced, content left out for want of
 * the right to read it, Run again's offer and its one key, the timeline's nesting,
 * paging and live reads, Play back's requests, and the raw view's labels.
 *
 * The inspection area's constants are read from their own sources by path: this
 * package depends on neither of them.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { onUnauthorized } from "../assets/js/api.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import * as panel from "../assets/js/inspect/panel.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import * as contextView from "../assets/js/inspect/run/context.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import * as models from "../assets/js/inspect/run/models.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import * as playback from "../assets/js/inspect/run/playback.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import * as runAgain from "../assets/js/inspect/run/run-again.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import * as timeline from "../assets/js/inspect/run/timeline.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import * as v1 from "../assets/js/v1.js";

type Answer = { ok: boolean; status: number; body?: unknown; error?: Record<string, unknown> };
type Call = (id: string, opts?: Record<string, unknown>) => Promise<Answer>;
type Entry = Record<string, unknown> & { id: string };
type Row = { entry: Entry; children: Row[] };

const M = models as {
  INSPECT_GAP_REASONS: readonly string[];
  GAP_COPY: Readonly<Record<string, string>>;
  WHY_NOTE: string;
  HIDDEN_FOR_SAFETY: string;
  ONLY_INSTRUCTIONS: string;
  NO_CONTENT_ACCESS: string;
  RAW_OWNERS_ONLY: string;
  WHY_ACTION_RE: RegExp;
  CONTEXT_CALL_RE: RegExp;
  provenanceWord(state: unknown): string;
  whyActionFor(entry: unknown): string | null;
  contextTargetFor(entry: unknown): string | null;
  costWords(cost: unknown): string;
  summaryLines(
    summary: unknown,
    opts?: { now?: number },
  ): {
    when: string;
    noContent: string | null;
    fields: { id: string; label: string; text: string; badge: string }[];
    gaps: { reason: string | null; words: string; remedy: string | null }[];
    status: { word: string; tone: string };
    final: boolean;
  };
  timelineRows(entries: unknown[]): Row[];
  timelineEmpty(
    state: unknown,
    shown: number,
  ): { text: string; offer: string | null; gaps: unknown[] } | null;
  filterEntries(entries: unknown[], groups: Set<string>): Entry[];
  whySections(record: unknown): Array<Record<string, unknown> & { id: string; lines: string[] }>;
  contextRows(
    answer: unknown,
    opts?: { read?: string },
  ): Array<{
    title: string;
    included: { kind: string; text: string; hidden?: boolean; label?: string }[];
    available: string[];
    onlyInstructions: string | null;
    now: string;
  }>;
  rawRows(
    answer: unknown,
  ): { id: string; text: string; labels: { path: string; words: string }[] }[];
  refusalWords(answer: unknown, opts?: { what?: string }): { title: string; retry: boolean };
  runAgainModel(descriptor: unknown): {
    offer: boolean;
    reason: string | null;
    verb: string | null;
  };
};

const RUN = "run_01m76e6f05hp514w9j4v3qymka";
const HRN = "hrn_0123456789abcdef";
const SPAN = "0000000000000104";

/** A source file of another package, imported by path. */
async function sibling(path: string): Promise<Record<string, unknown>> {
  return import(new URL(`../../${path}`, import.meta.url).href);
}

describe("how a field is known, and why a part is missing", () => {
  test("each provenance state has its word", () => {
    expect(
      ["recorded", "reconstructed", "not-recorded", "generated"].map(M.provenanceWord),
    ).toEqual(["Recorded", "Pieced together", "Not recorded", "Generated"]);
  });

  test("the gap words are the inspection area's reasons, worded as the read model words them", async () => {
    const area = await sibling("control-contract/src/areas/inspection.ts");
    const model = await sibling("run-inspect/src/model.ts");
    expect(Object.keys(M.GAP_COPY)).toEqual([...(area["INSPECT_GAP_REASONS"] as string[])]);
    expect(M.INSPECT_GAP_REASONS).toEqual([...(area["INSPECT_GAP_REASONS"] as string[])]);
    // The read model's words, as plain text: the console draws no code marks.
    const words = Object.entries(model["GAP_WORDS"] as Record<string, string>).map(
      ([reason, text]) => [reason, text.replaceAll("`", "")],
    );
    expect(M.GAP_COPY).toEqual(Object.fromEntries(words));
    expect(Object.values(M.GAP_COPY).some((text) => text.includes("`"))).toBe(false);
    expect(M.WHY_NOTE).toBe(model["WHY_NOTE"] as string);
    expect(M.HIDDEN_FOR_SAFETY).toBe(model["HIDDEN_FOR_SAFETY"] as string);
    expect(M.ONLY_INSTRUCTIONS).toBe(model["ONLY_INSTRUCTIONS"] as string);
    expect(M.WHY_ACTION_RE.source).toBe((area["WHY_ACTION_RE"] as RegExp).source);
    expect(M.CONTEXT_CALL_RE.source).toBe((area["CONTEXT_CALL_RE"] as RegExp).source);
  });
});

describe("the step a timeline entry opens", () => {
  test("a tool, an answer, a model call and a turn each name their step; nothing else does", async () => {
    const area = await sibling("control-contract/src/areas/inspection.ts");
    const re = area["WHY_ACTION_RE"] as RegExp;
    const cases: Array<[Record<string, unknown>, string | null]> = [
      [{ kind: "tool", span: SPAN }, `tool:${SPAN}`],
      [{ kind: "answer", span: SPAN }, `answer:${SPAN}`],
      [{ kind: "model-call", span: SPAN }, `model:${SPAN}`],
      [{ kind: "turn", span: SPAN }, `turn:${SPAN}`],
      [{ kind: "tool" }, null],
      [{ kind: "tool", span: "0000000000000XYZ" }, null],
      [{ kind: "tool", span: "000000000000010" }, null],
      [{ kind: "tool", span: SPAN.toUpperCase().replace("0104", "01AB") }, null],
      [{ kind: "check", span: SPAN }, null],
      [{ kind: "message", span: SPAN }, null],
      [null, null],
    ];
    for (const [entry, want] of cases) {
      const action = M.whyActionFor(entry);
      expect([entry, action]).toEqual([entry, want]);
      if (action !== null) expect(re.test(action)).toBe(true);
    }
    expect(M.contextTargetFor({ kind: "model-call", span: SPAN })).toBe(SPAN);
    expect(M.contextTargetFor({ kind: "tool", span: SPAN })).toBeNull();
    expect(M.contextTargetFor({ kind: "model-call", span: "nope" })).toBeNull();
  });
});

describe("the summary", () => {
  const summary = (over: Record<string, unknown> = {}) => ({
    subject: { kind: "run", run: RUN },
    title: "Started by a person",
    status: { state: "recorded", value: { state: "succeeded", word: "Finished" }, refs: [] },
    trigger: { state: "recorded", value: { kind: "cli", words: "Started from the terminal" } },
    asked: { state: "recorded", value: "How do I export my data?", refs: [] },
    happened: { state: "recorded", value: "Used Read once.", refs: [] },
    outcome: { state: "recorded", value: "Here is how.", refs: [] },
    cost: {
      state: "recorded",
      value: {
        usdMicros: null,
        lines: 1,
        unknown: "unpriced",
        words: "Cost unknown — a model has no price",
      },
      refs: [],
    },
    durationMs: { state: "recorded", value: 38_000, refs: [] },
    startedAt: "2026-11-30T11:56:00.000Z",
    revisions: { state: "recorded", value: { spec: "sha256:a1b2c3d4e5f60718293a" }, refs: [] },
    children: [],
    gaps: [],
    ...over,
  });
  const NOW = Date.parse("2026-11-30T12:00:00.000Z");

  test("a cost nobody priced is never $0", () => {
    const lines = M.summaryLines(summary(), { now: NOW });
    expect(lines.when).toBe("4 min ago · took 38 s · Cost unknown — a model has no price");
    expect(lines.when).not.toContain("$0");
    for (const cost of [
      { state: "recorded", value: { usdMicros: null, words: "$0" } },
      { state: "recorded", value: { usdMicros: null, words: "$0.00" } },
      { state: "recorded", value: { usdMicros: null } },
      { state: "not-recorded" },
    ]) {
      expect(M.costWords(cost)).not.toMatch(/\$0/);
    }
    expect(M.costWords({ state: "recorded", value: { usdMicros: 40_000 } })).toBe("$0.04");
    expect(M.costWords({ state: "not-recorded" })).toBe("Cost not tracked");
  });

  test("content left out is said once, in words, and no content field is drawn empty", () => {
    const { asked: _a, outcome: _o, ...rest } = summary();
    const hidden = M.summaryLines(
      {
        ...rest,
        hidden: ["content"],
        gaps: [{ reason: "no-access" }, { reason: "before-0.9", remedy: "crewhaus compile" }],
      },
      { now: NOW },
    );
    expect(hidden.noContent).toBe("You can see that this happened, but not what it contained.");
    expect(hidden.fields.map((f) => f.id)).toEqual(["happened"]);
    expect(hidden.fields.every((f) => f.text !== "")).toBe(true);
    // The no-access words are said once, not again as a gap line.
    expect(hidden.gaps.map((g) => g.reason)).toEqual(["before-0.9"]);
    expect(hidden.gaps[0]?.remedy).toBe("crewhaus compile");
    const shown = M.summaryLines(summary(), { now: NOW });
    expect(shown.noContent).toBeNull();
    expect(shown.fields.map((f) => [f.label, f.text, f.badge])).toEqual([
      ["What was asked", "How do I export my data?", "Recorded"],
      ["What happened", "Used Read once.", "Recorded"],
      ["Outcome", "Here is how.", "Recorded"],
    ]);
    expect(shown.status).toEqual({ word: "Finished", tone: "ok", badge: "Recorded" });
    expect(shown.final).toBe(true);
    // A field with no record says why, never nothing.
    const missing = M.summaryLines(
      summary({ outcome: { state: "not-recorded", refs: [], gap: { reason: "unfinished" } } }),
      { now: NOW },
    );
    expect(missing.fields.find((f) => f.id === "outcome")?.text).toBe(
      "Missing: the process stopped before this step finished.",
    );
  });

  test("a step Home will not explain to this caller is said in words, with no retry", () => {
    const forbidden = {
      ok: false,
      status: 403,
      error: { code: "forbidden", needs: "h.read.content", message: "needs h.read.content" },
    };
    const words = M.refusalWords(forbidden, { what: "this step" });
    expect(words.title).toBe("You can see that this step happened, but not its record.");
    expect(words.retry).toBe(false);
  });

  test("the Why tab draws a refusal in words, never an empty tab", async () => {
    const source = await Bun.file(
      new URL("../assets/js/inspect/run/why.js", import.meta.url),
    ).text();
    expect(source.includes('refusalBlock(refusalWords(answer, { what: "this step" }))')).toBe(true);
  });
});

describe("Run again", () => {
  test("a channel harness's own reason is shown as the server words it, and no button", async () => {
    const controls = await sibling("control-contract/src/run-controls.ts");
    const shapes = controls["SHAPE_RUN_CONTROLS"] as Record<string, Record<string, unknown>>;
    const descriptor = shapes["channel"]?.["runs.create"];
    const model = M.runAgainModel(descriptor);
    expect(model.offer).toBe(false);
    expect(model.reason).toBe(
      "A channel harness takes its work as messages: message it in the channel.",
    );
    expect(model.verb).toBeNull();
    expect(M.runAgainModel({ supported: "unknown", reason: "The executor is offline." })).toEqual({
      offer: false,
      reason: "The executor is offline.",
      verb: null,
    });
    expect(M.runAgainModel({ supported: false, reason: "r", verb: "crewhaus compile" }).verb).toBe(
      "crewhaus compile",
    );
    expect(M.runAgainModel({ supported: true }).offer).toBe(true);
    expect(M.runAgainModel(undefined).offer).toBe(false);
  });

  beforeEach(() => v1.resetDiscovery());
  afterEach(() => onUnauthorized(null));

  test("posts runs.create with the run it repeats and one Idempotency-Key, the same on a retry", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    let attempts = 0;
    const fetchImpl = async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      if (url === "/api/v1") {
        return Response.json({
          operations: [{ id: "runs.create", method: "POST", path: "/api/v1/harnesses/{h}/runs" }],
        });
      }
      attempts += 1;
      return attempts === 1
        ? Response.json({ error: { code: "unavailable", message: "busy" } }, { status: 503 })
        : Response.json(
            { run: { id: "run_01m76e6f05hp514w9j4v3qymkb" }, receipt: {} },
            { status: 202 },
          );
    };
    const action = (
      runAgain as {
        createRunAgain(o: Record<string, unknown>): {
          key: string;
          send(): Promise<Record<string, unknown>>;
        };
      }
    ).createRunAgain({
      harness: HRN,
      run: RUN,
      createAction: (id: string, opts: unknown) => v1.createAction(id, opts, fetchImpl),
    });
    expect(await action.send()).toEqual({ ok: false, words: "busy" });
    expect(await action.send()).toEqual({ ok: true, run: "run_01m76e6f05hp514w9j4v3qymkb" });
    const posts = seen.filter((s) => s.url !== "/api/v1");
    expect(posts.map((p) => [p.url, p.init.method])).toEqual([
      [`/api/v1/harnesses/${HRN}/runs`, "POST"],
      [`/api/v1/harnesses/${HRN}/runs`, "POST"],
    ]);
    const keys = posts.map((p) => new Headers(p.init.headers).get("Idempotency-Key"));
    expect(keys[0]).toBe(action.key);
    expect(keys[1]).toBe(keys[0]);
    expect(posts.map((p) => JSON.parse(String(p.init.body)))).toEqual([
      { from: RUN },
      { from: RUN },
    ]);
  });
});

describe("the timeline", () => {
  const e = (id: string, at: number, extra: Record<string, unknown> = {}): Entry => ({
    id,
    at: new Date(Date.UTC(2026, 10, 30, 12, 0, at)).toISOString(),
    kind: "note",
    group: "messages",
    importance: "key",
    title: id,
    ...extra,
  });
  const TURN = "0000000000000002";
  const MODEL = "0000000000000003";
  const TOOL = "0000000000000004";

  test("an entry nests under the step that owns its span, and an orphan sits at the top", () => {
    const entries = [
      e("s:9", 9, { kind: "turn", span: TURN, parent: "0000000000000001" }),
      e("s:7", 7, { kind: "check", group: "checks", span: TOOL, parent: TURN }),
      e("s:6", 6, { kind: "tool", group: "tools", span: TOOL, parent: TURN }),
      e("s:5", 5, { kind: "model-call", group: "models", span: MODEL, parent: TURN }),
      e("s:4", 4, { kind: "answer", span: MODEL, parent: TURN }),
      e("s:2", 2, {
        kind: "check",
        group: "checks",
        span: "00000000000000ff",
        parent: "00000000000000fe",
      }),
      e("s:1", 1, { kind: "run-start", span: "0000000000000001" }),
    ];
    const rows = M.timelineRows(entries);
    const shape = (list: Row[]): unknown[] =>
      list.map((row) =>
        row.children.length > 0 ? [row.entry.id, shape(row.children)] : row.entry.id,
      );
    expect(shape(rows)).toEqual([
      "s:1",
      // The orphan: no entry on the page owns its span or its parent.
      "s:2",
      [
        "s:9",
        [
          ["s:5", ["s:4"]],
          ["s:6", ["s:7"]],
        ],
      ],
    ]);
    // Filtered out, its owner is not on the page: the check sits at the top.
    const checks = M.timelineRows(M.filterEntries(entries, new Set(["checks"])));
    expect(shape(checks)).toEqual(["s:2", "s:7"]);
  });

  test("a key view that hides everything offers the full one; a run with no records names its gaps", () => {
    expect(M.timelineEmpty({ entries: [], empty: "filtered" }, 0)).toEqual({
      text: "No key events.",
      offer: "Show everything recorded",
      gaps: [],
    });
    const none = M.timelineEmpty(
      { entries: [], empty: "no-data", gaps: [{ reason: "evicted" }] },
      0,
    );
    expect(none?.offer).toBeNull();
    expect(none?.gaps).toEqual([
      {
        reason: "evicted",
        words: "This run's transcript was removed. Only a summary is left.",
        remedy: null,
      },
    ]);
    expect(M.timelineEmpty({ entries: [e("s:1", 1)] }, 1)).toBeNull();
  });

  /** A fake `call` that answers timeline pages from `pages`, recording each query. */
  function pager(pages: (query: Record<string, string>) => Record<string, unknown>) {
    const queries: Record<string, string>[] = [];
    const call: Call = async (id, opts = {}) => {
      expect(id).toBe("inspect.timeline");
      const query = (opts["query"] ?? {}) as Record<string, string>;
      queries.push(query);
      return {
        ok: true,
        status: 200,
        body: { gaps: [], truncated: false, view: query["view"], ...pages(query) },
      };
    };
    return { call, queries };
  }

  test("Show earlier events reads the page before the oldest one read", async () => {
    const { call, queries } = pager((q) =>
      q["before"] === undefined
        ? { entries: [e("s:30", 30), e("s:20", 20)], next: "s:20" }
        : { entries: [e("s:10", 10)] },
    );
    const t = (
      timeline as {
        createTimeline(o: Record<string, unknown>): {
          load(view?: string): Promise<unknown>;
          earlier(): Promise<number>;
          state(): { entries: Entry[]; next?: string };
        };
      }
    ).createTimeline({ call, harness: HRN, run: RUN });
    await t.load();
    expect(await t.earlier()).toBe(1);
    expect(queries).toEqual([
      { harness: HRN, view: "key" },
      { harness: HRN, view: "key", before: "s:20" },
    ]);
    expect(t.state().entries.map((x) => x.id)).toEqual(["s:30", "s:20", "s:10"]);
    expect(t.state().next).toBeUndefined();
    expect(await t.earlier()).toBe(0);
    expect(queries.length).toBe(2);
  });

  test("three frames inside one second make one read of new entries, and one more after it", async () => {
    let clock = 0;
    const timers: Array<() => void> = [];
    const { call, queries } = pager((q) =>
      q["after"] === undefined
        ? { entries: [e("s:10", 10)] }
        : { entries: [e(`s:${11 + timers.length}`, 11)] },
    );
    const t = (
      timeline as {
        createTimeline(o: Record<string, unknown>): {
          load(): Promise<unknown>;
          nudge(onNew: (fresh: Entry[]) => void): void;
          state(): { entries: Entry[] };
        };
      }
    ).createTimeline({
      call,
      harness: HRN,
      run: RUN,
      now: () => clock,
      setTimer: (fn: () => void) => {
        timers.push(fn);
        return timers.length;
      },
      clearTimer: () => {},
    });
    await t.load();
    const added: Entry[][] = [];
    const reads = () => queries.filter((q) => q["after"] !== undefined).length;
    for (const at of [0, 300, 600]) {
      clock = at;
      t.nudge((fresh) => added.push(fresh));
      await Bun.sleep(0);
    }
    expect(reads()).toBe(1);
    expect(queries.at(-1)).toMatchObject({ after: "s:10" });
    // One read waits for the second to pass; it is the only one.
    expect(timers.length).toBe(1);
    clock = 1000;
    timers[0]?.();
    await Bun.sleep(0);
    expect(reads()).toBe(2);
    expect(added.flat().length).toBeGreaterThan(0);
  });
});

describe("the timeline, live", () => {
  type Frame = { id: string | null; event: string; data: unknown };
  type Opened = {
    lastEventId: string | null;
    onFrame(frame: Frame): void;
    onEnd(reason: string): void;
    closed: boolean;
  };
  const T = timeline as {
    followRun(o: Record<string, unknown>): { stop(): void; cursor(): string | null } | null;
    liveStreamNext(o: Record<string, unknown>): string;
    disclosureWords(count: number, title: unknown): { visible: string; hidden: string };
    createTimeline(o: Record<string, unknown>): {
      load(): Promise<unknown>;
      nudge(onNew: (fresh: Entry[]) => void): void;
    };
  };
  const running = { status: { state: "recorded", value: { state: "running", word: "Running" } } };
  const finished = {
    status: { state: "recorded", value: { state: "succeeded", word: "Finished" } },
  };

  /** A fake `openRunStream`: each open is recorded, and closing it ends it as "closed". */
  function streams() {
    const opened: Opened[] = [];
    const open = (o: Omit<Opened, "closed">) => {
      const s: Opened = { ...o, closed: false };
      opened.push(s);
      return {
        close() {
          if (s.closed) return;
          s.closed = true;
          s.onEnd("closed");
        },
      };
    };
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const setTimer = (fn: () => void, ms: number) => timers.push({ fn, ms });
    return { opened, open, timers, setTimer };
  }

  test("a run whose summary is final opens no stream", () => {
    const s = streams();
    const live = T.followRun({ summary: finished, open: s.open, onFrame: () => {} });
    expect(live).toBeNull();
    expect(s.opened.length).toBe(0);
  });

  test("a pause reconnects from its resumeFrom, and the next frame still reads what came after", async () => {
    let clock = 0;
    const { call, queries } = (() => {
      const queries: Record<string, string>[] = [];
      const call: Call = async (_id, opts = {}) => {
        const query = (opts["query"] ?? {}) as Record<string, string>;
        queries.push(query);
        const entries =
          query["after"] === undefined
            ? [{ id: "s:10", title: "s:10" }]
            : [{ id: `s:${11 + queries.length}`, title: "new" }];
        return { ok: true, status: 200, body: { entries, gaps: [] } };
      };
      return { call, queries };
    })();
    const t = T.createTimeline({
      call,
      harness: HRN,
      run: RUN,
      now: () => clock,
      setTimer: () => 0,
      clearTimer: () => {},
    });
    await t.load();
    const s = streams();
    const live = T.followRun({
      summary: running,
      open: s.open,
      onFrame: () => t.nudge(() => {}),
      setTimer: s.setTimer,
      clearTimer: () => {},
    });
    expect(s.opened.length).toBe(1);
    expect(s.opened[0]?.lastEventId).toBeNull();
    s.opened[0]?.onFrame({ id: "c1", event: "run.trace", data: {} });
    await Bun.sleep(0);
    const reads = () => queries.filter((q) => q["after"] !== undefined).length;
    expect(reads()).toBe(1);
    // The server pauses at a cap, or when the run moves to a new execution.
    s.opened[0]?.onFrame({
      id: "c2",
      event: "stream.pause",
      data: { payload: { reason: "execution", resumeFrom: "c2-resume" } },
    });
    s.opened[0]?.onEnd("ended");
    expect(s.timers.length).toBe(1);
    s.timers[0]?.fn();
    expect(s.opened.length).toBe(2);
    expect(s.opened[1]?.lastEventId).toBe("c2-resume");
    clock = 5_000;
    s.opened[1]?.onFrame({ id: "c3", event: "run.trace", data: {} });
    await Bun.sleep(0);
    expect(reads()).toBe(2);
    // After the newest entry the first live read added.
    expect(queries.at(-1)?.["after"]).toBe("s:13");
    live?.stop();
  });

  test("a drop reconnects from the last frame after a doubling wait; a terminal frame ends it", () => {
    const s = streams();
    const frames: string[] = [];
    T.followRun({
      summary: running,
      open: s.open,
      onFrame: (f: Frame) => frames.push(f.event),
      setTimer: s.setTimer,
      clearTimer: () => {},
    });
    s.opened[0]?.onFrame({ id: "c1", event: "run.trace", data: {} });
    s.opened[0]?.onEnd("dropped");
    s.timers[0]?.fn();
    expect(s.opened[1]?.lastEventId).toBe("c1");
    s.opened[1]?.onEnd("dropped");
    expect(s.timers.map((t) => t.ms)).toEqual([1000, 2000]);
    s.timers[1]?.fn();
    // The run ends: its frame is read, the stream is closed, and nothing opens again.
    s.opened[2]?.onFrame({ id: "c9", event: "run.interrupted", data: {} });
    expect(frames).toEqual(["run.trace", "run.interrupted"]);
    expect(s.opened[2]?.closed).toBe(true);
    expect(s.opened.length).toBe(3);
    expect(s.timers.length).toBe(2);
  });

  test("a refusal stops live updates once and says so; this side closing it opens nothing", () => {
    const s = streams();
    const said: string[] = [];
    T.followRun({
      summary: running,
      open: s.open,
      onFrame: () => {},
      onStopped: (reason: string) => said.push(reason),
      setTimer: s.setTimer,
      clearTimer: () => {},
    });
    s.opened[0]?.onEnd("refused:404");
    expect(said).toEqual(["refused:404"]);
    expect(s.timers.length).toBe(0);
    const t = streams();
    const live = T.followRun({
      summary: running,
      open: t.open,
      onFrame: () => {},
      setTimer: t.setTimer,
      clearTimer: () => {},
    });
    live?.stop();
    expect(t.opened[0]?.closed).toBe(true);
    expect(t.timers.length).toBe(0);
    expect(T.liveStreamNext({ reason: "ended" })).toBe("check");
    expect(T.liveStreamNext({ reason: "ended", paused: true })).toBe("retry");
    expect(T.liveStreamNext({ reason: "dropped" })).toBe("retry");
    expect(T.liveStreamNext({ reason: "ended", ended: true })).toBe("stop");
    expect(T.liveStreamNext({ reason: "ended", signedOut: true })).toBe("refused");
  });

  /** A stream followed with `reread` answering as given; what it read and said, in order. */
  function followed(reread?: () => Promise<unknown>) {
    const s = streams();
    const frames: (Frame | null)[] = [];
    const said: string[] = [];
    let rereads = 0;
    const live = T.followRun({
      summary: running,
      open: s.open,
      onFrame: (f: Frame | null) => frames.push(f),
      onStopped: (reason: string) => said.push(reason),
      ...(reread !== undefined
        ? {
            reread: () => {
              rereads += 1;
              return reread();
            },
          }
        : {}),
      setTimer: s.setTimer,
      clearTimer: () => {},
    });
    return { ...s, frames, said, live, rereads: () => rereads };
  }
  const gap = (id: string | null, reason = "withheld"): Frame => ({
    id,
    event: "stream.gap",
    data: { payload: { reason } },
  });
  /** The newest stream sends these frames and ends by itself; then what waits a turn happens. */
  async function endsAfter(f: ReturnType<typeof followed>, ...sent: Frame[]): Promise<void> {
    for (const frame of sent) f.opened.at(-1)?.onFrame(frame);
    f.opened.at(-1)?.onEnd("ended");
    await Bun.sleep(0);
  }

  test("a stream that ends once the run has ended is read once more and never opened again", async () => {
    for (const state of ["succeeded", "failed", "cancelled", "interrupted"]) {
      const body = { status: { state: "recorded", value: { state, word: "Ended" } } };
      const f = followed(async () => ({ ok: true, status: 200, body }));
      await endsAfter(f, gap("c1"));
      expect(f.opened.length).toBe(1);
      expect(f.timers.length).toBe(0);
      expect(f.rereads()).toBe(1);
      // The last read is asked for without a frame, and nothing is said.
      expect(f.frames.slice(1)).toEqual([null]);
      expect(f.said).toEqual([]);
    }
  });

  test("a refused read of the run stops live updates once, and nothing is opened again", async () => {
    for (const status of [403, 401, 404]) {
      const f = followed(async () => ({ ok: false, status, error: { code: "forbidden" } }));
      await endsAfter(f, gap("c1"));
      expect(f.said).toEqual([`refused:${status}`]);
      expect(f.opened.length).toBe(1);
      expect(f.timers.length).toBe(0);
      expect(f.frames).not.toContain(null);
    }
  });

  test("while the run goes on, each stream that ends with nothing new doubles the wait", async () => {
    const gaps: Array<(n: number) => Frame> = [
      () => gap("c1"),
      (n) => gap(`c${n}`),
      (n) => gap(`c${n}`, "unreadable"),
      () => gap(null),
    ];
    for (const sent of gaps) {
      const f = followed(async () => ({ ok: true, status: 200, body: running }));
      for (let n = 1; n <= 7; n++) {
        await endsAfter(f, sent(n));
        expect(f.timers.length).toBe(n);
        // From the last frame that had a place.
        f.timers[n - 1]?.fn();
        expect(f.opened.at(-1)?.lastEventId).toBe(sent(n).id);
      }
      expect(f.timers.map((t) => t.ms)).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
      expect(f.said).toEqual([]);
      // An entry of the record moves the reader on: the next wait is the first one again.
      await endsAfter(f, { id: "c99", event: "run.trace", data: {} });
      expect(f.timers.at(-1)?.ms).toBe(1000);
      await f.timers.at(-1)?.fn();
      expect(f.opened.at(-1)?.lastEventId).toBe("c99");
      // The same entry again does not.
      await endsAfter(f, { id: "c99", event: "run.trace", data: {} });
      expect(f.timers.at(-1)?.ms).toBe(2000);
    }
  });

  test("not knowing whether the run has ended is no refusal: the stream is opened again", async () => {
    const unknown: Array<(() => Promise<unknown>) | undefined> = [
      async () => ({ ok: false, status: 0, error: { code: "unavailable" } }),
      async () => ({ ok: false, status: 503, error: { code: "unavailable" } }),
      async () => {
        throw new Error("no answer");
      },
      undefined,
    ];
    for (const reread of unknown) {
      const f = followed(reread);
      await endsAfter(f);
      expect(f.timers.map((t) => t.ms)).toEqual([1000]);
      expect(f.said).toEqual([]);
      f.timers[0]?.fn();
      expect(f.opened.length).toBe(2);
    }
  });

  test("closed while the run is read again: nothing is opened, armed or said", async () => {
    for (const answer of [
      { ok: true, status: 200, body: finished },
      { ok: true, status: 200, body: running },
      { ok: false, status: 403, error: {} },
    ]) {
      let release: (value: unknown) => void = () => undefined;
      const f = followed(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      await endsAfter(f, gap("c1"));
      f.live?.stop();
      release(answer);
      await Bun.sleep(0);
      expect([f.opened.length, f.timers.length, f.said.length]).toEqual([1, 0, 0]);
      expect(f.frames).not.toContain(null);
    }
  });

  test("a dropped stream is opened from its last frame without asking about the run", async () => {
    const f = followed(async () => ({ ok: true, status: 200, body: finished }));
    f.opened[0]?.onFrame(gap("c5"));
    f.opened[0]?.onEnd("dropped");
    await Bun.sleep(0);
    expect(f.rereads()).toBe(0);
    f.timers[0]?.fn();
    expect(f.opened[1]?.lastEventId).toBe("c5");
  });

  test("a disclosure's accessible name starts with what it shows, and its words never flip", () => {
    const words = T.disclosureWords(3, "Turn 1 ended");
    expect(words.visible).toBe("3 events inside");
    expect(`${words.visible}${words.hidden}`.startsWith(words.visible)).toBe(true);
    expect(`${words.visible}${words.hidden}`).toBe("3 events inside Turn 1 ended");
    expect(T.disclosureWords(1, "").visible).toBe("1 event inside");
    expect(JSON.stringify(words)).not.toMatch(/Show|Hide/);
  });
});

describe("Play back", () => {
  beforeEach(() => v1.resetDiscovery());
  afterEach(() => onUnauthorized(null));

  test("reads timeline pages only, and playing, stepping and pausing ask for nothing more", async () => {
    const urls: string[] = [];
    const fetchImpl = async (url: string) => {
      urls.push(url);
      if (url === "/api/v1") {
        return Response.json({
          operations: [
            { id: "inspect.timeline", method: "GET", path: "/api/v1/runs/{run}/timeline" },
          ],
        });
      }
      const before = new URL(url, "http://h").searchParams.get("before");
      const ids = before === null ? ["s:5", "s:4", "s:3"] : ["s:2", "s:1"];
      return Response.json({
        entries: ids.map((id) => ({
          id,
          at: "2026-11-30T12:00:00.000Z",
          kind: "note",
          group: "messages",
          importance: "key",
          title: id,
        })),
        gaps: [],
        truncated: false,
        view: "full",
        ...(before === null ? { next: "s:3" } : {}),
      });
    };
    const P = playback as {
      loadAllEntries(
        o: Record<string, unknown>,
      ): Promise<{ ok: boolean; entries: Entry[]; complete: boolean }>;
      createPlayback(
        entries: Entry[],
        o: { now: () => number },
      ): {
        play(): unknown;
        pause(): unknown;
        step(): unknown;
        speed(n: number): unknown;
        tick(): number;
        current(): Entry | null;
        readonly playing: boolean;
        readonly index: number;
      };
      playbackControls(reduce: boolean): string[];
      PLAYBACK_BANNER: string;
    };
    const all = await P.loadAllEntries({
      call: (id: string, opts: unknown) => v1.call(id, opts, fetchImpl),
      harness: HRN,
      run: RUN,
    });
    expect(all.complete).toBe(true);
    expect(all.entries.map((x) => x.id)).toEqual(["s:1", "s:2", "s:3", "s:4", "s:5"]);
    const afterLoad = urls.length;
    let clock = 0;
    const player = P.createPlayback(all.entries, { now: () => clock });
    expect(player.current()?.id).toBe("s:1");
    player.play();
    clock = 2500;
    expect(player.tick()).toBe(2);
    expect(player.current()?.id).toBe("s:3");
    player.pause();
    clock = 9000;
    expect(player.tick()).toBe(0);
    player.step();
    expect(player.current()?.id).toBe("s:4");
    player.speed(4);
    player.play();
    clock = 9250;
    expect(player.tick()).toBe(1);
    expect(player.playing).toBe(false);
    expect(player.current()?.id).toBe("s:5");
    expect(urls.length).toBe(afterLoad);
    expect(urls.filter((u) => u !== "/api/v1").every((u) => /\/timeline\?/.test(u))).toBe(true);
    expect(urls.filter((u) => u !== "/api/v1").every((u) => u.includes("view=full"))).toBe(true);
    expect(P.playbackControls(true)).toEqual(["step"]);
    expect(P.playbackControls(false)).toEqual(["play", "pause", "step", "speed"]);
    expect(P.PLAYBACK_BANNER).toBe("Playing back what was recorded. Nothing runs again.");
  });
});

describe("Why did this happen?", () => {
  test("seven sections in order, each with how it is known; a missing one says why", () => {
    const sections = M.whySections({
      action: `tool:${SPAN}`,
      kind: "tool",
      span: SPAN,
      started: { state: "recorded", value: { trigger: { words: "Started by a slack message" } } },
      used: {
        state: "not-recorded",
        refs: [],
        gap: { reason: "before-0.9", remedy: "crewhaus compile" },
      },
      rules: { state: "recorded", value: { spec: "sha256:a1b2c3d4e5f6a7b8", mode: "default" } },
      did: {
        state: "recorded",
        value: {
          what: "Called Write",
          tool: "Write",
          input: { path: "docs/export.md" },
          reasonGiven: "Update the docs.",
          note: "x",
        },
      },
      options: {
        state: "recorded",
        value: { models: [], toolChoice: { state: "not-recorded", refs: [] } },
      },
      checks: {
        state: "recorded",
        value: [
          { id: "s:1", gate: "permission", outcome: "allow", rules: ["Write(docs/**)"], later: [] },
          {
            id: "s:2",
            gate: "provability",
            outcome: "4/4 grounded",
            bundleHash: "sha256:feed",
            later: [],
          },
        ],
      },
      result: { state: "not-recorded", refs: [] },
      gaps: [],
    });
    expect(sections.map((s) => s.id)).toEqual([
      "started",
      "used",
      "rules",
      "did",
      "options",
      "checks",
      "result",
    ]);
    expect(sections.map((s) => s["badge"])).toEqual([
      "Recorded",
      "Not recorded",
      "Recorded",
      "Recorded",
      "Recorded",
      "Recorded",
      "Not recorded",
    ]);
    expect(sections[1]?.lines).toEqual([
      "Recorded before CrewHaus 0.9.0: no context or decision records.",
    ]);
    expect(sections[1]?.["remedy"]).toBe("crewhaus compile");
    expect(sections[6]?.lines).toEqual(["Not recorded."]);
    const did = sections[3] ?? { lines: [] };
    expect(did["reasonGiven"]).toBe("Update the docs.");
    // The fixed note, whatever the record carries.
    expect(did["note"]).toBe(M.WHY_NOTE);
    expect(did["input"]).toBe(JSON.stringify({ path: "docs/export.md" }, null, 2));
    const checks = sections[5]?.["checks"] as { lines: string[]; bundleHash?: string }[];
    expect(checks[0]?.lines).toEqual(["Permission: allowed", "Rules: Write(docs/**)"]);
    expect(checks[1]?.bundleHash).toBe("sha256:feed");
  });
});

describe("Context used", () => {
  test("a hidden item shows its rules and never text; tools and what was available are counted", () => {
    const rows = M.contextRows({
      calls: [
        {
          call: 1,
          span: SPAN,
          turn: { run: 1, session: 2 },
          model: { wire: "test-model", provider: "anthropic", params: { maxTokens: 8192 } },
          blocks: [{ kind: "instructions", bytes: 12, cached: true }],
          files: [{ path: "AGENTS.md", bytes: 2048 }],
          recalled: {
            state: "recorded",
            value: {
              requested: 5,
              returned: 2,
              items: [
                {
                  ref: { store: "memory", backend: "file", localId: "m1" },
                  status: "included",
                  score: 0.8,
                },
                {
                  ref: { store: "memory", backend: "file", localId: "m2" },
                  status: "redacted",
                  rules: ["inj-1", "inj-2"],
                  label: "Hidden for safety",
                },
              ],
            },
          },
          tools: { state: "recorded", value: { advertised: 12, inSpec: 14 } },
          messages: { count: 3, afterCompaction: false },
          onlyInstructions: false,
          changedSince: { state: "not-recorded", refs: [] },
        },
      ],
      gaps: [],
    });
    const [row] = rows;
    expect(row?.title).toBe("Context for model call 1 of 1, turn 2");
    const hidden = row?.included.find((i) => i.hidden === true);
    expect(hidden?.label).toBe("Hidden for safety");
    expect(hidden?.text).toContain("inj-1, inj-2");
    expect(hidden?.text).toContain("never shown to the model");
    expect(row?.included.map((i) => i.text)).toContain("Tools: 12 of 14 in the spec");
    expect(row?.included.map((i) => i.text)).toContain("instructions · 12 B · cached");
    expect(row?.available).toContain("Recalled: 5 requested, 2 returned");
    expect(row?.now).toBe("Now: not recorded");
    const only = M.contextRows({ calls: [{ call: 2, onlyInstructions: true }] })[0];
    expect(only?.onlyInstructions).toBe(M.ONLY_INSTRUCTIONS);
  });

  test("a call's number reads that call; a span reads all and opens the one it names", () => {
    const target = (contextView as { contextTarget(at: unknown): Record<string, unknown> })
      .contextTarget;
    // Every call is read, so the count is the run's; the numbered one is opened.
    expect(target("3")).toEqual({ call: "all", open: { call: 3 } });
    expect(target(SPAN)).toEqual({ call: "all", open: { span: SPAN } });
    expect(target(undefined)).toEqual({ call: "all", open: null });
    expect(target("../x")).toEqual({ call: "all", open: null });
  });
});

describe("Context used, one call", () => {
  test("one call read alone never claims a total; every call read counts them", () => {
    const single = M.contextRows(
      { calls: [{ call: 2, turn: { session: 1 } }], gaps: [] },
      {
        read: "2",
      },
    );
    expect(single[0]?.title).toBe("Context for model call 2, turn 1");
    // An answer that is not the whole set, even read as all, never says "of 1" for call 2.
    const partial = M.contextRows({ calls: [{ call: 2, turn: { session: 1 } }], gaps: [] });
    expect(partial[0]?.title).not.toContain("of 1");
    const all = M.contextRows({ calls: [{ call: 1 }, { call: 2 }, { call: 3 }] }, { read: "all" });
    expect(all.map((row) => row.title)).toEqual([
      "Context for model call 1 of 3",
      "Context for model call 2 of 3",
      "Context for model call 3 of 3",
    ]);
  });
});

describe("the inspector's heading", () => {
  test("names the kind of object and its id, never a machine state", () => {
    const heading = (panel as { headingText(noun: string, id: string, extra?: string): string })
      .headingText;
    expect(heading("Run", RUN)).toBe(`Run ${RUN}`);
    // Home's own summary of the object ("A waiting-for-approval run") is not the heading.
    expect(heading("Run", RUN, "A waiting-for-approval run")).toBe(`Run ${RUN}`);
  });
});

describe("Raw records", () => {
  test("a caller without the owner's right gets the owners-only words, with no retry", () => {
    const words = M.refusalWords({
      ok: false,
      status: 403,
      error: { code: "forbidden", needs: "h.files.raw", message: "needs h.files.raw" },
    });
    expect(words).toEqual({ title: M.RAW_OWNERS_ONLY, retry: false });
    expect(M.RAW_OWNERS_ONLY).toBe("Raw records are for this harness's owners.");
  });

  test("model thinking is labelled at its path, on its own line only", () => {
    const rows = M.rawRows({
      entries: [
        {
          id: "s:10",
          line: {
            kind: "assistant_message",
            payload: { content: [{ type: "thinking" }, { type: "text" }] },
          },
        },
        { id: "s:20", line: { kind: "user_message", payload: { content: "hi" } } },
      ],
      annotations: [
        { id: "s:10", path: ["payload", "content", 0], label: "thinking" },
        { id: "s:10", path: ["payload", "content", 2], label: "redacted-thinking" },
      ],
    });
    expect(rows.map((r) => r.labels)).toEqual([
      [
        { path: "payload.content[0]", words: "Model thinking" },
        { path: "payload.content[2]", words: "Model thinking (redacted)" },
      ],
      [],
    ]);
    expect(JSON.parse(rows[0]?.text ?? "null")).toMatchObject({ kind: "assistant_message" });
  });
});
