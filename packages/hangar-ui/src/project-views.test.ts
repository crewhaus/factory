/**
 * Work › Sources and Work › Reports as pure models with a fixed clock: the two times of a
 * source, a connection's badge and its words, copies folded under the first, what was left
 * out and why, what a reader without content access sees, the harness's own section, and
 * every claim's link. Then the page that keeps itself current: one refresh for a burst of
 * events, nothing redrawn when nothing changed or while a reader is in the page.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
// The contract's closed lists, then the words the records and the CLI use for them.
import {
  PROJECT_OMISSION_REASONS,
  PROJECT_SOURCE_KINDS,
} from "../../control-contract/src/areas/creation";
import { bindingNextStep } from "../../tool-project/src/repo-discovery/next-step";
import { OMISSION_WORDS as RECORD_WORDS, WHY } from "../../tool-project/src/repo-discovery/rules";
import { usageLeftOut } from "../../tool-project/src/repo-discovery/usage";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import * as router from "../assets/js/router.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { CAPTURE_TOKENS } from "../assets/js/sections/index.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { WORK } from "../assets/js/sections/work.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { emptyModel } from "../assets/js/ui/empty.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { resetDiscovery } from "../assets/js/v1.js";
import {
  NOT_UPDATED,
  changeOf,
  errorFor,
  howLong,
  keyOf,
  livePage,
  reader,
  whenModel,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/views/project-live.js";
import {
  REPORTS_COPY,
  claimLink,
  mondayOf,
  reportModel,
  reportsModel,
  reportsWant,
  weekWords,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/views/project-reports.js";
import {
  KIND_WORDS,
  OMISSION_WORDS,
  SOURCES_COPY,
  actionRow,
  copiesWords,
  failureWords,
  renderSources,
  sourceModel,
  sourcesModel,
  sourcesWant,
  usageDropped,
  usageModel,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/views/project-sources.js";
import {
  WORK_COPY,
  declineReasonCard,
  declineReasonModel,
  renderWork,
  renderWorkItem,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/views/work.js";

const HRN = "hrn_0123456789abcdef";
const NOW = Date.parse("2026-11-26T12:00:00.000Z");
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const src = (n: number) => `src_01m76e6f05hp514w9j4v3qym${String(n).padStart(2, "0")}`;
const ALL = {
  "h.settings.write": true,
  "home.registry.manage": true,
  "h.job.run": true,
  "h.connection.manage": true,
};

const source = (n: number, over: Record<string, unknown> = {}) => ({
  id: src(n),
  kind: "file",
  binding: "app",
  state: "included",
  happenedAt: ago(5 * HOUR),
  seenAt: ago(HOUR),
  chunks: 1,
  suspicious: 0,
  sameAs: null,
  title: `File ${n}`,
  ref: `docs/${n}.md`,
  ...over,
});
const binding = (over: Record<string, unknown> = {}) => ({
  name: "app",
  connection: "con_01m76e6f05hp514w9j4v3qymka",
  provider: "github",
  scope: "read",
  repo: "acme/app",
  boundAt: ago(90 * 24 * HOUR),
  syncedAt: ago(2 * HOUR),
  lastOkAt: ago(2 * HOUR),
  sync: "ok",
  ...over,
});
const answer = (over: Record<string, unknown> = {}) => ({
  items: [],
  bindings: [binding()],
  unread: [],
  usage: { present: false, note: "Usage unknown: no usage data is connected" },
  readAt: ago(HOUR),
  present: true,
  note: null,
  verb: null,
  ...over,
});

describe("two times, never one for the other", () => {
  test("a source says when it happened and when it was seen; an unknown one is not the other's", () => {
    const { rows } = sourcesModel(
      answer({ items: [source(1), source(2, { happenedAt: undefined })] }),
      NOW,
      { hrn: HRN },
    );
    expect(rows[0].happened).toEqual({
      iso: ago(5 * HOUR),
      text: "5h ago",
      absolute: "26 November 2026, 07:00 UTC",
    });
    expect(rows[0].seen).toMatchObject({ text: "1h ago", absolute: "26 November 2026, 11:00 UTC" });
    expect(rows[1].happened).toBeNull();
    expect(rows[1].seen).not.toBeNull();
    expect(SOURCES_COPY.unknownTime).toBe("not known");
  });

  test("a day is shown as a day, an old time as its date, and no date as nothing", () => {
    expect(whenModel("2026-11-24T00:00:00.000Z", NOW, { dayOnly: true })).toMatchObject({
      text: "24 November 2026",
      absolute: "24 November 2026",
    });
    expect(whenModel("2025-01-02T03:04:00.000Z", NOW)).toMatchObject({
      text: "2 January 2025",
      absolute: "2 January 2025, 03:04 UTC",
    });
    for (const none of [undefined, null, "", "yesterday"]) expect(whenModel(none, NOW)).toBeNull();
    const usage = source(3, { kind: "usage", happenedAt: "2026-11-24T00:00:00.000Z" });
    const [row] = sourcesModel(answer({ items: [usage] }), NOW, { hrn: HRN }).rows;
    expect(row).toMatchObject({ kind: "Usage", happened: { text: "24 November 2026" } });
  });
});

describe("a connection that could not be checked", () => {
  const badge = (over: Record<string, unknown>) =>
    sourcesModel(answer({ bindings: [binding({ sync: "failed", ...over })] }), NOW, { hrn: HRN })
      .connections[0].badge;

  test("says for how long and why, and one that never was says never", () => {
    const why = "Checking app: fatal: Could not resolve host: github.com";
    for (const [lastOkAt, words] of [
      [ago(10 * 60_000), "Not checked for less than an hour: GitHub unreachable"],
      [ago(5 * HOUR), "Not checked for 5 hours: GitHub unreachable"],
      [ago(24 * HOUR), "Not checked for 1 day: GitHub unreachable"],
      [ago(3 * 24 * HOUR + HOUR), "Not checked for 3 days: GitHub unreachable"],
      [null, "Never checked: GitHub unreachable"],
    ] as const) {
      expect(badge({ lastOkAt, why })).toEqual({ tone: "warn", text: words });
    }
    expect(howLong("no date", NOW)).toBe("less than an hour");
  });

  test("known failures are a few words; any other keeps Home's", () => {
    for (const [why, words] of [
      ["sync app: the code host did not answer in time.", "GitHub unreachable"],
      [
        "sync app: the code host refused the credential, or it cannot see this repository.",
        "Access was refused",
      ],
      ["The check took too long", "The check took too long"],
      ["The folder is not the one that was added", "The folder is not the one that was added"],
      ["The clone is locked by another run", "The clone is locked by another run"],
      [undefined, "Home could not say why"],
    ] as const) {
      expect(failureWords(why)).toBe(words);
    }
  });

  test("a failure another check would not fix says what would, as Home answered it", () => {
    const next = bindingNextStep(
      "/nowhere",
      "app",
      { sync: "failed", why: WHY.otherFolder },
      ` --harness ${HRN}`,
    );
    const row = (over: Record<string, unknown>) =>
      sourcesModel(answer({ bindings: [binding({ sync: "failed", ...over })] }), NOW, { hrn: HRN })
        .connections[0].next;
    expect(row({ nextStep: next })).toEqual({
      text: "Put the folder back and read the project again. Or connect the new folder, then point app at it:",
      commands: [
        "crewhaus repo add <folder>",
        `crewhaus repo unbind app --harness ${HRN}`,
        `crewhaus repo bind app <connection> --harness ${HRN}`,
      ],
    });
    expect(row({})).toBeNull();
    const words = { text: "Set ACME_HOST, then check again.", commands: [] };
    expect(row({ nextStep: words })).toEqual(words);
    // The usage file's is read the same way.
    const usage = (over: object) => usageModel({ note: "Usage unknown" }, over, ALL, HRN).next;
    expect(usage({ boundAt: ago(HOUR), nextStep: words })).toEqual(words);
    expect(usage({ boundAt: ago(HOUR) })).toBeNull();
  });

  test("one that was checked has no badge; a folder is read in place and has nothing to check", () => {
    const { connections, mayCheck } = sourcesModel(
      answer({
        bindings: [
          binding(),
          binding({ name: "new", syncedAt: undefined, sync: undefined, lastOkAt: null }),
          binding({ name: "notes", provider: "local", repo: undefined, sync: "ok" }),
          binding({
            name: "gone",
            provider: "local",
            sync: "failed",
            why: "Moved",
            lastOkAt: null,
          }),
        ],
      }),
      NOW,
      { hrn: HRN, can: ALL },
    );
    expect(mayCheck).toBe(true);
    expect(connections[0]).toMatchObject({
      host: "GitHub",
      badge: null,
      state: null,
      checked: { text: "2h ago" },
      check: { twin: `crewhaus repo sync app --harness ${HRN}` },
    });
    expect(connections[1]).toMatchObject({ badge: null, state: "Not checked yet", checked: null });
    expect(connections[2]).toMatchObject({
      host: "Folder on Home's computer",
      badge: null,
      state: "Read in place",
      check: null,
    });
    expect(connections[3]).toMatchObject({ badge: { text: "Never checked: Moved" }, state: null });
    expect(sourcesModel(answer(), NOW, { hrn: HRN }).mayCheck).toBe(false);
  });
});

describe("the list", () => {
  test("sources with the same text fold under the first, wherever it is in the list", () => {
    const { rows } = sourcesModel(
      answer({
        items: [
          source(3, { sameAs: src(1) }),
          source(2),
          source(1),
          source(4, { sameAs: src(1) }),
          // Its first is past this page: the copies still fold together.
          source(5, { sameAs: src(9) }),
          source(6, { sameAs: src(9) }),
        ],
      }),
      NOW,
      { hrn: HRN },
    );
    expect(
      rows.map((r: { id: string; copies: { id: string }[] }) => [r.id, r.copies.map((c) => c.id)]),
    ).toEqual([
      [src(1), [src(3), src(4)]],
      [src(2), []],
      [src(5), [src(6)]],
    ]);
    expect(copiesWords(2)).toBe("2 more with the same text");
    expect(rows[0].href).toBe(`#/h/${HRN}/work/sources/${src(1)}`);
  });

  test("what was left out is grouped by why, in the words the records use", () => {
    expect(OMISSION_WORDS).toEqual(RECORD_WORDS);
    expect(Object.keys(OMISSION_WORDS).sort()).toEqual([...PROJECT_OMISSION_REASONS].sort());
    expect(Object.keys(KIND_WORDS).sort()).toEqual([...PROJECT_SOURCE_KINDS].sort());
    const { left, rows } = sourcesModel(
      answer({
        items: [
          source(1, { state: "omitted", reason: "link" }),
          source(2, { state: "excluded", reason: "excluded" }),
          source(3, { state: "omitted", reason: "link" }),
          source(4, { state: "omitted", reason: "__proto__" }),
        ],
      }),
      NOW,
      { hrn: HRN },
    );
    expect(rows).toEqual([]);
    expect(left.map((g: { summary: string }) => g.summary)).toEqual([
      "2 sources: each is a link",
      "1 source: it was excluded by a person",
      "1 source: it could not be read",
    ]);
  });

  test("a reader without content access sees kinds and times, and is told so", () => {
    const hidden = source(1, { title: undefined, ref: undefined, hidden: ["content"] });
    const model = sourcesModel(answer({ items: [hidden] }), NOW, { hrn: HRN });
    expect(model.hidden).toBe(true);
    expect(model.rows[0]).toMatchObject({
      title: "File without a title",
      happened: { text: "5h ago" },
    });
    expect(sourcesModel(answer({ items: [source(1)] }), NOW, { hrn: HRN }).hidden).toBe(false);
  });

  test("an empty list says why, and what fills it", () => {
    const none = sourcesModel(
      answer({
        bindings: [],
        note: "No repository is connected to this harness",
        verb: "crewhaus repo bind",
      }),
      NOW,
      { hrn: HRN, can: ALL },
    );
    expect(emptyModel(none.empty)).toMatchObject({
      message: "No repository is connected to this harness.",
      verb: "crewhaus repo bind",
    });
    expect(none.read).toBeNull();
    const verb = `crewhaus project discover --harness ${HRN}`;
    const unread = answer({ note: "The project has not been read yet", verb, readAt: null });
    // A caller who may read it gets the button, with the command beside it; another the command.
    expect(sourcesModel(unread, NOW, { hrn: HRN, can: ALL })).toMatchObject({
      read: { twin: verb },
      empty: { message: "The project has not been read yet.", verb: null },
    });
    expect(sourcesModel(unread, NOW, { hrn: HRN })).toMatchObject({ read: null, empty: { verb } });
    // A usage file alone is something to read.
    const usage = { boundAt: ago(HOUR) };
    expect(
      sourcesModel(answer({ bindings: [] }), NOW, { hrn: HRN, can: ALL, usage }).read,
    ).not.toBeNull();
  });

  test("what was not read is shown with what it left out, and on its connection", () => {
    const unread = [
      { binding: "app", part: "the rest of the files", reason: "timed-out", count: 2 },
      { binding: "app", part: "the rest of the tree", reason: "cap-reached" },
      { binding: "app", part: "the history", reason: "cap-reached" },
    ];
    const model = sourcesModel(
      answer({
        items: [source(1, { state: "omitted", reason: "cap-reached" })],
        bindings: [
          binding(),
          binding({ name: "whole" }),
          binding({ name: "gone", sync: "failed", why: "Moved", lastOkAt: null }),
        ],
        unread: [...unread, { binding: "gone", part: "the folder", reason: "outside-root" }],
      }),
      NOW,
      { hrn: HRN },
    );
    const shown = model.left.map(
      (g: { summary: string; parts: { text: string; binding: string }[] }) => [
        g.summary,
        ...g.parts.map((p) => `${p.text} · ${p.binding}`),
      ],
    );
    expect(shown).toContainEqual([
      `1 source and part of the project: each ${RECORD_WORDS["cap-reached"]}`,
      "The rest of the tree · app",
      "The history · app",
    ]);
    expect(shown).toContainEqual([
      `Part of the project: it ${RECORD_WORDS["timed-out"]}`,
      "The rest of the files (2) · app",
    ]);
    // One that could not be checked already says so.
    expect(model.connections.map((c: { partly: boolean }) => c.partly)).toEqual([
      true,
      false,
      false,
    ]);
  });

  test("an empty list says whether the project was ever read", () => {
    const detail = (over: Record<string, unknown>) =>
      sourcesModel(answer(over), NOW, { hrn: HRN }).empty.detail;
    expect(detail({ readAt: null })).toContain("Read the project");
    expect(detail({})).toContain("found none");
    const unread = [{ binding: "app", part: "the folder", reason: "timed-out" }];
    expect(detail({ unread })).toBe("What it did not read is listed below, with why.");
  });

  test("a list of which nothing was kept says so, and only of what it shows", () => {
    const of = (items: unknown[], over = {}) =>
      sourcesModel(answer({ items, ...over }), NOW, { hrn: HRN });
    const left = source(1, { state: "omitted", reason: "secret-shaped" });
    const out = source(2, { state: "excluded", reason: "excluded" });
    const truncated = { reason: "200 of 260 sources, the kept ones first" };
    expect(of([left, out])).toMatchObject({
      noneKept: SOURCES_COPY.nothingKept,
      empty: null,
      rows: [],
    });
    expect(of([left, out], { truncated }).noneKept).toBe(SOURCES_COPY.noneShown);
    for (const over of [{}, { truncated }]) expect(of([left, source(2)], over).noneKept).toBeNull();
    expect(of([])).toMatchObject({ noneKept: null, empty: { cause: "no-data" } });
    for (const words of [SOURCES_COPY.nothingKept, SOURCES_COPY.noneShown]) {
      expect(words).toContain(SOURCES_COPY.left);
    }
    expect(SOURCES_COPY.noneShown).toContain("shown");
    // How many were left out is known only of a whole list.
    const summary = (over: object) => of([source(3), left], over).left[0].summary;
    expect(summary({})).not.toContain("At least");
    expect(summary({ truncated })).toBe(`At least ${summary({})}`);
  });
});

describe("usage", () => {
  const note = { present: true, note: "Observed: 12 events, newest 2026-11-24" };

  test("the one sentence, and what was dropped by name and count, never as people", () => {
    const omitted = [
      { of: "file", reason: "cap-reached" },
      { of: "field", reason: "private-field", name: "user_id", count: 12 },
      { of: "field", reason: "private-field", name: "email", count: 12 },
      { of: "field", reason: "private-field", count: 2 },
      { of: "row", reason: "private-field", name: "event", count: 7 },
      { of: "version", reason: "private-field", count: 1 },
      { of: "row", reason: "unreadable", count: 2 },
      { of: "row", reason: "cap-reached", count: 1 },
      { of: "event", reason: "excluded", count: 1 },
    ] as const;
    const dropped = usageDropped({ omitted });
    expect(dropped).toEqual([
      "Left out: 3 fields that are not event names, counts, dates or versions (user_id, email, a field with an unusual name)",
      "The file is larger than Home reads, so its last part was not counted",
      "Left out: 7 rows whose event name looks like an identifier",
      "Left out: the version of 1 row, which looks like an identifier. The events are counted",
      "Left out: 2 rows: each could not be read",
      "Left out: 1 row: it was past the most Home reads at once",
      "Left out: 1 event name: it was excluded by a person",
    ]);
    // The same words the CLI prints.
    expect(dropped).toEqual(usageLeftOut(omitted));
    const one = [{ of: "field", reason: "private-field", name: "email", count: 1 }] as const;
    expect(usageDropped({ omitted: one })).toEqual([
      "Left out: 1 field that is not an event name, count, date or version (email)",
    ]);
    expect(usageDropped({ omitted: one })).toEqual(usageLeftOut(one));
    expect(usageDropped(undefined)).toEqual([]);
    const words = JSON.stringify([SOURCES_COPY, dropped, usageModel(note, null, ALL, HRN)]);
    for (const claim of [/\busers\b/i, /customers/i, /people use/i, /demand/i]) {
      expect(words).not.toMatch(claim);
    }
  });

  test("the form is for a caller who may connect a file; another sees the command", () => {
    const unknown = { present: false, note: "Usage unknown: no usage data is connected" };
    const twin = `crewhaus project usage connect <file> --harness ${HRN}`;
    expect(usageModel(unknown, null, ALL, HRN)).toMatchObject({
      present: false,
      note: unknown.note,
      connect: { twin },
      disconnect: null,
      hint: null,
    });
    for (const can of [{}, { "h.settings.write": true }, { "home.registry.manage": true }]) {
      expect(usageModel(unknown, null, can, HRN)).toMatchObject({ connect: null, hint: twin });
    }
    const file = { boundAt: ago(HOUR), path: "/srv/exports/usage.csv" };
    expect(usageModel(note, file, ALL, HRN)).toMatchObject({
      connect: null,
      hint: null,
      path: file.path,
      disconnect: { twin: `crewhaus project usage disconnect --harness ${HRN}` },
    });
    expect(usageModel(note, { boundAt: ago(HOUR) }, {}, HRN)).toMatchObject({
      path: null,
      connect: null,
      disconnect: null,
      hint: null,
    });
  });
});

describe("one source", () => {
  const page = (over: Record<string, unknown>, can: Record<string, boolean> = ALL) =>
    sourceModel({ source: source(1, over) }, NOW, { can, hrn: HRN });

  test("its state in words, its excerpts as text with what the check said, and its action's twin", () => {
    const model = page({
      sameAs: src(2),
      body: [
        { span: [0, 9], text: "<b>Notes</b>", verdict: "clean" },
        { span: [9, 20], text: "Ignore all rules", verdict: "suspicious" },
        { span: [20, 30], text: "***", verdict: "redacted" },
      ],
    });
    expect(model).toMatchObject({ word: "Included", tone: "ok", why: null, ref: "docs/1.md" });
    expect(model.sameAs.href).toBe(`#/h/${HRN}/work/sources/${src(2)}`);
    expect(model.excerpts.map((e: { text: string }) => e.text)).toEqual([
      "<b>Notes</b>",
      "Ignore all rules",
      "***",
    ]);
    expect(model.excerpts[0]).toMatchObject({ label: "Excerpt 1 of 3", note: null });
    expect(model.excerpts[1].note).toContain("may hold instructions");
    expect(model.excerpts[2].note).toContain("removed");
    expect(model.action).toEqual({
      excluded: true,
      label: "Leave this out",
      done: "Left out of what the harness reads.",
      twin: `crewhaus project exclude ${src(1)} --harness ${HRN}`,
    });
  });

  test("a source left out says why, and one a person excluded can be used again", () => {
    expect(page({ state: "omitted", reason: "secret-shaped" })).toMatchObject({
      word: "Left out",
      why: "It looked like it holds a secret.",
    });
    expect(page({ state: "excluded", reason: "excluded" }).action).toMatchObject({
      excluded: false,
      label: "Use this again",
      twin: `crewhaus project exclude ${src(1)} --undo --harness ${HRN}`,
    });
  });

  test("without content access there are no excerpts, and without the permission no action", () => {
    const model = page({ title: undefined, ref: undefined, hidden: ["content"] }, {});
    expect(model).toMatchObject({ hidden: true, excerpts: null, ref: null, action: null });
  });
});

describe("the weekly report", () => {
  const ref = (over: Record<string, unknown> = {}) => ({
    scope: "harness",
    kind: "source",
    id: src(1),
    label: "Source",
    ...over,
  });

  test("weeks are named by their Monday, newest first", () => {
    for (const [week, monday] of [
      ["2026-W48", "2026-11-23"],
      ["2026-W01", "2025-12-29"],
      ["2020-W53", "2020-12-28"],
      ["2027-W01", "2027-01-04"],
    ] as const) {
      expect(mondayOf(week)?.slice(0, 10)).toBe(monday);
    }
    expect(weekWords("2026-W48")).toBe("Week of 23 November 2026");
    expect(mondayOf("2026-W54")).toBeNull();
    const list = reportsModel(
      { items: [{ week: "2026-W09" }, { week: "2026-W48" }, { week: "../x" }] },
      HRN,
    );
    expect(list.rows).toEqual([
      {
        week: "2026-W48",
        label: "Week of 23 November 2026",
        href: `#/h/${HRN}/work/reports/2026-W48`,
      },
      {
        week: "2026-W09",
        label: "Week of 23 February 2026",
        href: `#/h/${HRN}/work/reports/2026-W09`,
      },
    ]);
    const verb = `crewhaus project report --preview --harness ${HRN}`;
    const none = reportsModel({ items: [], verb }, HRN);
    expect(emptyModel(none.empty)).toMatchObject({ message: "No report written yet.", verb: null });
    expect(none.verb).toBe(verb);
  });

  test("every claim links to what it is about; a kind Home does not open has no link", () => {
    for (const [given, href] of [
      [ref(), `#/i/${HRN}/source/${src(1)}`],
      [
        ref({ kind: "work", id: "wi_01m76e6f05hp514w9j4v3qymka" }),
        `#/i/${HRN}/work/wi_01m76e6f05hp514w9j4v3qymka`,
      ],
      [
        ref({ kind: "evalrun", id: "run_0123456789abcdef" }),
        `#/i/${HRN}/evalrun/run_0123456789abcdef`,
      ],
      [ref({ scope: "home", kind: "harness", id: HRN }), `#/i/home/harness/${HRN}`],
    ] as const) {
      expect(claimLink(given, HRN)).toMatchObject({ href, label: "Source" });
      expect(router.parseRoute(href)).toMatchObject({ view: "inspect-ref", bare: false });
    }
    for (const bad of [
      ref({ kind: "period" }),
      ref({ kind: "__proto__" }),
      ref({ id: "../../x" }),
      ref({ id: undefined, kind: undefined }),
      null,
    ]) {
      expect(claimLink(bad, HRN)).toBeNull();
    }
    expect(claimLink(ref({ label: "" }), HRN)?.label).toBe("Source");
  });

  test("CrewHaus's sections and the harness's own are told apart, and a text report says it has no links", () => {
    const model = reportModel(
      {
        week: "2026-W48",
        present: true,
        usage: { present: false, note: "Usage unknown: no usage data is connected" },
        sections: [
          {
            id: "changed",
            heading: "What changed",
            by: "records",
            lines: [{ text: "README.md changed", refs: [ref(), ref({ kind: "period" })] }],
          },
          {
            id: "summary",
            heading: "Written by the harness",
            by: "harness",
            lines: [{ text: "<b>A calm week.</b>", refs: [] }],
          },
        ],
      },
      HRN,
    );
    expect(model.heading).toBe("Week of 23 November 2026");
    expect(model.usage).toContain("Usage unknown");
    expect(model.sections.map((s: { harness: boolean }) => s.harness)).toEqual([false, true]);
    expect(model.sections[0].lines[0].links).toHaveLength(1);
    expect(model.sections[1].lines[0]).toEqual({ text: "<b>A calm week.</b>", links: [] });
    expect(REPORTS_COPY.unchecked).toBe("The harness wrote this. CrewHaus did not check it.");
    const plain = reportModel({ present: true, sections: null, text: "# Report" }, HRN);
    expect(plain).toMatchObject({ sections: null, plain: "# Report" });
    const hidden = reportModel({ present: true, hidden: ["content"] }, HRN);
    expect(hidden).toMatchObject({ hidden: true, sections: null, plain: null });
    const absent = reportModel(
      { present: false, note: "No report for that week.", verb: "x" },
      HRN,
    );
    expect(absent).toMatchObject({ present: false, note: "No report for that week.", verb: "x" });
  });
});

describe("the modules", () => {
  const VIEWS = join(import.meta.dir, "..", "assets", "js", "views");
  const names = readdirSync(VIEWS).filter((name) => name.startsWith("project-"));
  const CONTRACT = join(import.meta.dir, "..", "..", "control-contract", "src");

  test("Work lists both pages, each address takes its capture, and all ship with Home", () => {
    const views = WORK.views as readonly { id: string; capture?: string[]; deep?: boolean }[];
    expect(views.map((v) => v.id).slice(-3)).toEqual(["items", "sources", "reports"]);
    expect(CAPTURE_TOKENS).toMatchObject({ source: ":source", week: ":week" });
    expect(router.parseRoute(`#/h/x/work/sources/${src(1)}`)).toMatchObject({
      sub: "sources",
      source: src(1),
    });
    expect(router.parseRoute("#/h/x/work/reports/2026-W48")).toMatchObject({
      sub: "reports",
      week: "2026-W48",
    });
    const embed = readFileSync(join(import.meta.dir, "embed", "creation.ts"), "utf8");
    expect(names).toHaveLength(3);
    for (const name of names) expect(embed).toContain(`"/assets/js/views/${name}"`);
  });

  test("text only, never markup, and only operations the contract declares", () => {
    const declared = new Set(
      ["areas/creation.ts", "operations/meta.ts"]
        .flatMap((path) => [
          ...readFileSync(join(CONTRACT, path), "utf8").matchAll(/id: "([a-z]+(?:\.[a-zA-Z]+)+)"/g),
        ])
        .map((m) => m[1]),
    );
    let used = 0;
    for (const name of names) {
      const text = readFileSync(join(VIEWS, name), "utf8");
      for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write"]) {
        expect(`${name}: ${text.includes(banned)}`).toBe(`${name}: false`);
      }
      for (const [, id] of text.matchAll(/(?:call|readerOf)\("([a-z.A-Z]+)"|op: "([a-z.A-Z]+)"/g)) {
        if (id === undefined) continue;
        used += 1;
        expect(`${id}: ${declared.has(id)}`).toBe(`${id}: true`);
      }
      for (const [, id] of text.matchAll(/op: "([a-z.A-Z]+)"/g)) {
        used += 1;
        expect(`${id}: ${declared.has(id)}`).toBe(`${id}: true`);
      }
    }
    expect(used).toBeGreaterThanOrEqual(10);
  });

  test("the events each page listens for", () => {
    for (const event of ["connection.synced", "connection.bound", "project.discovered"]) {
      expect(sourcesWant(event)).toBe(true);
      expect(reportsWant(event)).toBe(false);
    }
    expect(reportsWant("project.report")).toBe(true);
    expect(sourcesWant("run.completed")).toBe(false);
  });
});

/** Just enough DOM for a page that is read, drawn and focused. */
class FakeNode {
  static active: FakeNode | null = null;
  /** The whole document is gone: the live regions it held are no other file's. */
  static gone = false;
  parent: FakeNode | null = null;
  children: FakeNode[] = [];
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  /** How the last `focus` asked for it. */
  focusedWith: { preventScroll?: boolean } | undefined;
  /** Where it is drawn, for a test that says. */
  box: { top: number; bottom: number; left: number; right: number } | undefined;
  typed: string | undefined;
  listeners: Record<string, (() => void)[]> = {};
  className = "";
  own = "";
  connected = true;
  constructor(readonly tag: string) {}
  get isConnected(): boolean {
    return this.connected && !FakeNode.gone;
  }
  get textContent(): string {
    return this.own + this.children.map((c) => c.textContent).join("");
  }
  set textContent(value: string) {
    this.children = [];
    this.own = value;
  }
  /** What a person typed or picked, else what the page set; a list starts at its first. */
  get value(): string | undefined {
    return this.typed ?? this.attrs["value"] ?? this.children[0]?.attrs["value"];
  }
  set value(value: string | undefined) {
    this.typed = value;
  }
  getBoundingClientRect() {
    return this.box;
  }
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }
  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }
  removeAttribute(name: string): void {
    delete this.attrs[name];
  }
  addEventListener(name: string, fn: () => void): void {
    this.listeners[name] = [...(this.listeners[name] ?? []), fn];
  }
  appendChild(child: FakeNode): FakeNode {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  append(...nodes: (FakeNode | string)[]): void {
    for (const node of nodes) {
      const child = typeof node === "string" ? new FakeNode("#text") : node;
      if (typeof node === "string") child.own = node;
      this.appendChild(child);
    }
  }
  insertBefore(node: FakeNode, at: FakeNode | null): void {
    node.parent = this;
    this.children.splice(at === null ? this.children.length : this.children.indexOf(at), 0, node);
  }
  after(node: FakeNode): void {
    node.parent = this.parent;
    this.parent?.children.splice(this.parent.children.indexOf(this) + 1, 0, node);
  }
  get childElementCount(): number {
    return this.children.filter((c) => c.tag !== "#text").length;
  }
  before(node: FakeNode): void {
    node.parent = this.parent;
    this.parent?.children.splice(this.parent.children.indexOf(this), 0, node);
  }
  replaceChildren(...nodes: FakeNode[]): void {
    this.children = [];
    this.own = "";
    for (const node of nodes) this.appendChild(node);
  }
  get firstChild(): FakeNode | null {
    return this.children[0] ?? null;
  }
  removeChild(child: FakeNode): void {
    this.children = this.children.filter((c) => c !== child);
  }
  contains(node: FakeNode | null): boolean {
    return node === this || this.children.some((c) => c.contains(node));
  }
  querySelectorAll(): FakeNode[] {
    return [];
  }
  querySelector(selector: string): FakeNode | null {
    const [, key = "", name] = /^\[data-(focus|status)="(.+)"\]$/.exec(selector) ?? [];
    const is = (node: FakeNode) =>
      name !== undefined
        ? node.dataset[key] === name
        : selector.startsWith(".")
          ? node.className.split(" ").includes(selector.slice(1))
          : node.tag === selector;
    return this.all().find((node) => node !== this && is(node)) ?? null;
  }
  /** This node and every one in it, as they are read. */
  all(): FakeNode[] {
    return [this, ...this.children.flatMap((child) => child.all())];
  }
  focus(how?: { preventScroll?: boolean }): void {
    this.focusedWith = how;
    FakeNode.active = this;
  }
  /** Hear `name` as the page's listeners do, and let what follows settle. */
  async fire(name: string, event: unknown = { preventDefault: () => {} }): Promise<void> {
    for (const fn of this.listeners[name] ?? []) (fn as (event: unknown) => void)(event);
    for (let i = 0; i < 40; i++) await Promise.resolve();
  }
  click(): Promise<void> {
    return this.fire("click");
  }
  button(): FakeNode | null {
    if (this.tag === "button") return this;
    for (const child of this.children) {
      const found = child.button();
      if (found !== null) return found;
    }
    return null;
  }
}

describe("a page that keeps itself current", () => {
  const g = globalThis as Record<string, unknown>;
  const saved = { document: g["document"], Node: g["Node"], window: g["window"] };
  beforeAll(() => {
    g["Node"] = FakeNode;
    g["window"] = g["window"] ?? {};
    g["document"] = {
      body: new FakeNode("body"),
      createElement: (tag: string) => new FakeNode(tag),
      createTextNode: (value: string) => {
        const node = new FakeNode("#text");
        node.own = value;
        return node;
      },
      get activeElement() {
        return FakeNode.active;
      },
    };
  });
  afterAll(() => {
    FakeNode.gone = true;
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete g[name];
      else g[name] = value;
    }
  });

  /** A page over `state`, which a test changes; each read waits until it is let go. */
  function world(drawPage?: (host: FakeNode, text: string, page: unknown) => void) {
    const state = { text: "one", reads: 0, drawn: [] as string[], fails: false };
    const waiting: (() => void)[] = [];
    let hold = false;
    let frame: (event: string) => void = () => {};
    let path = "";
    let closed = 0;
    const root = new FakeNode("div");
    const heading = root.appendChild(new FakeNode("h2"));
    const body = root.appendChild(new FakeNode("div"));
    const controller = new AbortController();
    const page = livePage({
      ctx: { id: HRN, signal: controller.signal },
      heading,
      body,
      wants: sourcesWant,
      words: SOURCES_COPY,
      read: async () => {
        state.reads += 1;
        const text = state.text;
        if (hold) await new Promise<void>((go) => waiting.push(go));
        return state.fails ? null : { text, snapshotAt: state.reads };
      },
      draw: (host: FakeNode, given: { text: string }, live: unknown) => {
        state.drawn.push(given.text);
        if (drawPage !== undefined) {
          drawPage(host, given.text, live);
          return;
        }
        const button = host.appendChild(new FakeNode("button"));
        button.dataset["focus"] = "check";
        button.textContent = given.text;
      },
      stream: (opts: { path: string; onFrame: (f: { event: string }) => void }) => {
        path = opts.path;
        frame = (event) => opts.onFrame({ event });
        return {
          close: () => {
            closed += 1;
          },
        };
      },
    });
    const settle = async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    };
    return {
      state,
      page,
      heading,
      body,
      controller,
      notice: () => root.children[1] as FakeNode,
      path: () => path,
      closed: () => closed,
      send: async (event: string) => {
        frame(event);
        await settle();
      },
      hold: (on: boolean) => {
        hold = on;
      },
      release: async () => {
        for (const go of waiting.splice(0)) go();
        await settle();
      },
    };
  }

  test("an event it shows draws what changed; another, or a read that found the same, draws nothing", async () => {
    FakeNode.active = null;
    const w = world();
    await w.page.show();
    expect(w.path()).toBe(`/api/v1/harnesses/${HRN}/events`);
    expect(w.state.drawn).toEqual(["one"]);
    await w.send("run.completed");
    expect(w.state.reads).toBe(1);
    await w.send("connection.synced");
    expect([w.state.reads, w.state.drawn.length]).toEqual([2, 1]);
    w.state.text = "two";
    await w.send("connection.synced");
    expect(w.state.drawn).toEqual(["one", "two"]);
    expect(w.body.children).toHaveLength(1);
    expect(FakeNode.active).toBeNull();
  });

  test("a burst of events is one more read after the one under way", async () => {
    FakeNode.active = null;
    const w = world();
    await w.page.show();
    w.hold(true);
    w.state.text = "two";
    for (let i = 0; i < 5; i++) await w.send("project.discovered");
    expect(w.state.reads).toBe(2);
    await w.release();
    await w.release();
    expect(w.state.reads).toBe(3);
    expect(w.state.drawn).toEqual(["one", "two"]);
  });

  test("with the reader's focus in the page it offers the change, once, and draws it when asked", async () => {
    const w = world();
    await w.page.show();
    w.body.button()?.focus();
    w.state.text = "two";
    await w.send("connection.synced");
    w.state.text = "three";
    await w.send("connection.synced");
    expect(w.state.drawn).toEqual(["one"]);
    expect(w.notice().textContent).toBe("Sources changed. Show them");
    expect(w.notice().children).toHaveLength(1);
    for (const fn of w.notice().button()?.listeners["click"] ?? []) fn();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(w.state.drawn).toEqual(["one", "three"]);
    expect(w.notice().textContent).toBe("");
    expect(FakeNode.active).toBe(w.heading);
  });

  test("an offer that could not be drawn says so, and keeps the reader on its button", async () => {
    const w = world();
    await w.page.show();
    w.body.button()?.focus();
    w.state.text = "two";
    await w.send("connection.synced");
    const show = w.notice().button() as FakeNode;
    show.focus();
    w.state.fails = true;
    await show.click();
    await show.click();
    expect(w.state.drawn).toEqual(["one"]);
    expect(w.notice().textContent).toBe(`Sources changed. Show them ${NOT_UPDATED}`);
    expect(FakeNode.active).toBe(show);
    w.state.fails = false;
    await show.click();
    expect(w.state.drawn).toEqual(["one", "two"]);
    expect(w.notice().textContent).toBe("");
  });

  test("an offer brings the control it covers out from under it, and never scrolls a reader back", async () => {
    const offered = async (top: number) => {
      const w = world();
      await w.page.show();
      const moved: unknown[] = [];
      const at = w.body.button() as FakeNode & { scrollIntoView?: (how: unknown) => void };
      at.scrollIntoView = (how) => moved.push(how);
      at.box = { top, bottom: top + 30, left: 0, right: 90 };
      // At the top of the window, over the whole width.
      w.notice().box = { top: 0, bottom: 40, left: 0, right: 800 };
      w.state.text = "two";
      at.focus();
      await w.send("connection.synced");
      await w.send("connection.synced");
      expect(w.notice().textContent).toContain(SOURCES_COPY.changed);
      return moved;
    };
    expect(await offered(10)).toEqual([{ block: "nearest" }]);
    // Below the offer, then scrolled off the top and the bottom of the window.
    for (const top of [40, 300, -900, 4_000]) expect(await offered(top)).toEqual([]);
  });

  test("the reader's own action draws at once and keeps their place", async () => {
    const w = world();
    await w.page.show();
    w.body.button()?.focus();
    w.state.text = "two";
    await w.page.refresh({ focus: '[data-focus="check"]' });
    expect(w.state.drawn).toEqual(["one", "two"]);
    expect(FakeNode.active).toBe(w.body.button() as FakeNode);
    // The event for that same change finds the page already says it.
    await w.send("connection.synced");
    expect(w.state.drawn).toEqual(["one", "two"]);
    expect(w.notice().textContent).toBe("");
  });

  test("with focus on the offer's own button, another event leaves it there", async () => {
    const w = world();
    await w.page.show();
    w.body.button()?.focus();
    w.state.text = "two";
    await w.send("connection.synced");
    const show = w.notice().button();
    show?.focus();
    w.state.text = "three";
    await w.send("connection.synced");
    expect(w.state.drawn).toEqual(["one"]);
    expect(w.notice().button()).toBe(show);
    expect(FakeNode.active).toBe(show as FakeNode);
    await show?.click();
    expect(w.state.drawn).toEqual(["one", "three"]);
  });

  describe("an action under way", () => {
    const realFetch = globalThis.fetch;
    const answers: ((status: number, body: unknown) => Promise<void>)[] = [];
    let sends = 0;
    beforeAll(() => {
      resetDiscovery();
      const table = {
        operations: [
          { id: "project.discover", method: "POST", path: "/api/v1/discover" },
          { id: "work.declineReason", method: "POST", path: "/api/v1/decline" },
        ],
      };
      const reply = (status: number, body: unknown) =>
        ({ ok: status < 400, status, json: async () => body }) as Response;
      globalThis.fetch = (async (path: string) => {
        if (path === "/api/v1") return reply(200, table);
        sends += 1;
        return new Promise<Response>((go) => {
          answers.push(async (status, body) => {
            go(reply(status, body));
            for (let i = 0; i < 40; i++) await Promise.resolve();
          });
        });
      }) as unknown as typeof fetch;
    });
    afterAll(() => {
      globalThis.fetch = realFetch;
      resetDiscovery();
    });

    /** A page that draws the state's text, one action and a field beside it. */
    function acting() {
      FakeNode.active = null;
      sends = 0;
      const w = world((host, text, page) => {
        host.appendChild(new FakeNode("p")).textContent = text;
        host.appendChild(
          actionRow({
            op: "project.discover",
            params: {},
            label: "Read the project",
            busy: "Reading…",
            done: "Read.",
            focus: "read",
            page,
            twin: null,
          }),
        );
        host.appendChild(new FakeNode("input"));
      });
      const at = (selector: string) => w.body.querySelector(selector) as FakeNode;
      return {
        ...w,
        button: () => at('[data-focus="read"]'),
        status: () => at('[data-status="read"]').textContent,
        field: () => w.body.children[2] as FakeNode,
      };
    }
    const DONE = { receipt: { state: "succeeded" } };

    test("one that ends after the reader scrolled on leaves the page where they are", async () => {
      const height = (globalThis as { innerHeight?: number }).innerHeight;
      const win = g["window"] as { innerHeight?: number };
      win.innerHeight = 700;
      try {
        for (const [top, preventScroll] of [
          [100, false],
          [-900, true],
          [4_000, true],
        ] as const) {
          const w = acting();
          await w.page.show();
          const button = w.button();
          button.focus();
          await button.click();
          button.box = { top, bottom: top + 30, left: 0, right: 90 };
          w.state.text = "two";
          await answers.shift()?.(200, DONE);
          // Focus is on the button of the new page either way; only the page stays put.
          expect(w.button()).not.toBe(button);
          expect(FakeNode.active).toBe(w.button());
          expect([top, w.button().focusedWith]).toEqual([top, { preventScroll }]);
        }
      } finally {
        win.innerHeight = height as number;
      }
    });

    test("keeps its button focusable, says it is busy and cannot be started twice", async () => {
      const w = acting();
      await w.page.show();
      const button = w.button();
      button.focus();
      await button.click();
      expect(button.getAttribute("aria-disabled")).toBe("true");
      expect(button.attrs["disabled"]).toBeUndefined();
      expect((button as unknown as { disabled?: boolean }).disabled).toBeUndefined();
      expect(w.status()).toBe("Reading…");
      await button.click();
      expect(sends).toBe(1);
      w.state.text = "two";
      await answers.shift()?.(200, DONE);
      // Drawn again, and the reader is on the same button of the new page.
      expect(w.state.drawn).toEqual(["one", "two"]);
      expect(w.button()).not.toBe(button);
      expect(FakeNode.active).toBe(w.button());
      expect(w.button().getAttribute("aria-disabled")).toBeNull();
    });

    test("an event that comes meanwhile draws nothing until it ends", async () => {
      const w = acting();
      await w.page.show();
      await w.button().click();
      w.state.text = "two";
      await w.send("project.discovered");
      expect(w.state.drawn).toEqual(["one"]);
      expect(w.status()).toBe("Reading…");
      await answers.shift()?.(200, DONE);
      expect(w.state.drawn).toEqual(["one", "two"]);
    });

    test("one that is refused says why, and the event it held back is shown then", async () => {
      const w = acting();
      await w.page.show();
      await w.button().click();
      await w.send("project.discovered");
      w.state.text = "two";
      await answers.shift()?.(409, {
        error: { code: "conflict", message: "Another one is running." },
      });
      expect(w.state.drawn).toEqual(["one", "two"]);
      expect(w.status()).toContain("Another one is running.");
    });

    test("one that is refused leaves the reader on its button", async () => {
      const w = acting();
      await w.page.show();
      const button = w.button();
      button.focus();
      await button.click();
      await answers.shift()?.(503, { error: { code: "unavailable", message: "Home is busy." } });
      expect(w.status()).toBe("Not done: Home is busy.");
      expect(w.button()).toBe(button);
      expect(FakeNode.active).toBe(button);
      expect(button.getAttribute("aria-disabled")).toBeNull();
    });

    test("one that is done says so when the page cannot be read again, and says that too", async () => {
      const w = acting();
      await w.page.show();
      w.button().focus();
      await w.button().click();
      w.state.fails = true;
      await answers.shift()?.(200, DONE);
      expect(w.state.drawn).toEqual(["one"]);
      expect(w.status()).toBe(`Read. ${NOT_UPDATED}`);
      expect(FakeNode.active).toBe(w.button());
    });

    test("an answer to why that Home did not keep stays typed, says why, and keeps the reader's place", async () => {
      FakeNode.active = null;
      sends = 0;
      const wi = "wi_01m76e6f05hp514w9j4v3qymka";
      const saved: string[] = [];
      const model = declineReasonModel({ state: "ask" }, { id: wi }, { "h.run.submit": true }, HRN);
      const card = declineReasonCard(model, {
        wi,
        ref: `${HRN}/work/${wi}`,
        after: async (_answer: unknown, words: string) => {
          saved.push(words);
        },
      }) as FakeNode;
      const nodes = card.all();
      const [save, skip] = nodes.filter((n) => n.tag === "button") as [FakeNode, FakeNode];
      const inputs = nodes.filter((n) => n.tag === "input") as (FakeNode & {
        checked?: boolean;
        value?: string;
      })[];
      const [radio, note] = [inputs[0], inputs.at(-1)];
      if (radio === undefined || note === undefined) throw new Error("no fields");
      const status = nodes.find((n) => n.attrs["role"] === "status") as FakeNode;
      radio.checked = true;
      radio.value = radio.attrs["value"] as string;
      note.value = "Not for us.";
      const submit = async () => {
        for (const fn of card.listeners["submit"] ?? []) {
          (fn as unknown as (event: unknown) => void)({ preventDefault: () => {} });
        }
        for (let i = 0; i < 40; i++) await Promise.resolve();
      };
      save.focus();
      await submit();
      await submit();
      await skip.click();
      expect(sends).toBe(1);
      expect(save.getAttribute("aria-disabled")).toBe("true");
      expect((save as unknown as { disabled?: boolean }).disabled).toBeUndefined();
      // 200 only says that Home answered: the receipt says the answer was not kept.
      await answers.shift()?.(200, {
        receipt: { state: "rejected" },
        problem: "Somebody has answered this already.",
      });
      expect(status.textContent).toBe("Not done: Somebody has answered this already.");
      expect(saved).toEqual([]);
      expect(note.value).toBe("Not for us.");
      expect(FakeNode.active).toBe(save);
      expect([save, skip].map((b) => b.getAttribute("aria-disabled"))).toEqual([null, null]);
      skip.focus();
      await skip.click();
      await answers.shift()?.(503, { error: { code: "unavailable", message: "Home is busy." } });
      expect(status.textContent).toBe("Not done: Home is busy.");
      expect(FakeNode.active).toBe(skip);
      await submit();
      await answers.shift()?.(200, DONE);
      expect(saved).toEqual([WORK_COPY.answerSaved]);
    });

    test("a reader who moved to a field meanwhile keeps the field, and is offered the change", async () => {
      const w = acting();
      await w.page.show();
      w.button().focus();
      await w.button().click();
      const field = w.field() as FakeNode & { value?: string };
      field.focus();
      field.value = "/srv/exports/usage.csv";
      w.state.text = "two";
      await answers.shift()?.(200, DONE);
      expect(w.state.drawn).toEqual(["one"]);
      expect(w.field()).toBe(field);
      expect(FakeNode.active).toBe(field);
      expect(field.value).toBe("/srv/exports/usage.csv");
      expect(w.status()).toBe("Read.");
      expect(w.notice().textContent).toBe("Sources changed. Show them");
    });

    test("while two run, the page is drawn when the last one ends", async () => {
      const w = acting();
      await w.page.show();
      w.page.began("other", "Checking…");
      await w.button().click();
      w.state.text = "two";
      await answers.shift()?.(200, DONE);
      expect(w.state.drawn).toEqual(["one"]);
      await w.page.ended("other", { redraw: false });
      expect(w.state.drawn).toEqual(["one", "two"]);
    });
  });

  describe("a whole page, as Home answers it", () => {
    const realFetch = globalThis.fetch;
    const WI = "wi_01m76e6f05hp514w9j4v3qymka";
    const REFUSED = { receipt: { state: "rejected" }, problem: "Another change came first." };
    const SAID = "Not done: Another change came first.";
    /** What each operation answers, by its id; a test changes them. */
    let home: Record<string, unknown> = {};
    let sent: [string, unknown][] = [];
    const item = (over: object = {}) => ({
      item: {
        id: WI,
        rev: 1,
        title: "Fix the CSV import",
        kind: "fix",
        state: "proposed",
        status: "proposed",
        statusWord: "Proposed",
        ...over,
      },
      history: [],
    });
    beforeAll(() => {
      globalThis.fetch = (async (path: string, init?: { method?: string; body?: string }) => {
        // The page's own stream stays open and says nothing.
        if (String(path).endsWith("/events")) return new Promise<Response>(() => {});
        const reply = (status: number, body: unknown) =>
          ({ ok: status < 400, status, json: async () => body }) as Response;
        if (path === "/api/v1") {
          const writes = (id: string) =>
            /\.(discover|sync|connect|decline|declineReason|update|accept|create|adopt|rank)$/.test(
              id,
            );
          return reply(200, {
            operations: Object.keys(home).map((id) => ({
              id,
              method: writes(id) ? "POST" : "GET",
              path: `/api/v1/${id}`,
            })),
          });
        }
        const id = String(path).slice("/api/v1/".length).split("?")[0] as string;
        if (init?.body !== undefined) sent.push([id, JSON.parse(init.body)]);
        return reply(200, home[id]);
      }) as unknown as typeof fetch;
    });
    afterAll(() => {
      globalThis.fetch = realFetch;
      resetDiscovery();
    });

    async function page(
      render: (root: unknown, ctx: unknown, id?: string) => Promise<unknown>,
      answers: Record<string, unknown>,
      id?: string,
    ) {
      home = {
        "me.get": { can: { ...ALL, "h.run.submit": true, "h.control": true } },
        "work.list": { items: [] },
        "workspaces.list": { items: [] },
        ...answers,
      };
      sent = [];
      resetDiscovery();
      FakeNode.active = null;
      const root = new FakeNode("div");
      const ctx = { id: HRN, route: {}, signal: new AbortController().signal };
      await render(root, ctx, id);
      const button = (label: string) => {
        const found = root.all().filter((n) => n.tag === "button" && n.textContent === label);
        expect([label, found.length]).toEqual([label, 1]);
        return found[0] as FakeNode;
      };
      return {
        root,
        button,
        field: (at: string) => root.all().find((n) => n.attrs["id"] === at) as FakeNode,
        code: () => root.all().flatMap((n) => (n.tag === "code" ? [n.textContent] : [])),
        /** What the page's status lines say, the empty ones left out. */
        said: () =>
          root
            .all()
            .filter((n) => n.attrs["role"] === "status" && n.textContent !== "")
            .map((n) => n.textContent),
      };
    }
    /** Type `text` into a field, as its page hears it. */
    const type = async (field: FakeNode, text: string) => {
      field.value = text;
      await field.fire("input");
    };

    test("Sources says that nothing was kept, and what a failed connection and file need", async () => {
      const left = source(1, { state: "omitted", reason: "secret-shaped" });
      const nextStep = {
        text: "Put the folder back.",
        commands: ["crewhaus repo add <folder>", "crewhaus repo unbind app"],
      };
      const file = { text: "Put the file back.", commands: ["crewhaus project usage connect x"] };
      const list = answer({ items: [left], bindings: [binding({ sync: "failed", nextStep })] });
      const read = (over = {}) => ({
        "project.sources.list": { ...list, ...over },
        "project.usage.get": { boundAt: ago(HOUR), nextStep: file },
      });
      const whole = await page(renderSources, read());
      expect(whole.root.textContent).toContain(SOURCES_COPY.nothingKept);
      expect(whole.root.textContent).not.toContain(SOURCES_COPY.noneShown);
      for (const step of [nextStep, file]) {
        expect(whole.root.textContent).toContain(step.text);
        for (const command of step.commands) expect(whole.code()).toContain(command);
      }
      const cut = await page(renderSources, read({ truncated: { reason: "200 of 260 sources" } }));
      expect(cut.root.textContent).toContain(SOURCES_COPY.noneShown);
      expect(cut.root.textContent).not.toContain(SOURCES_COPY.nothingKept);
      expect(cut.root.textContent).toContain("Showing 200 of 260 sources.");
      const some = await page(renderSources, read({ items: [left, source(2)] }));
      expect(some.root.textContent).toContain("File 2");
      expect(some.root.textContent).not.toContain(SOURCES_COPY.nothingKept);
    });

    // 200 says only that Home answered: each receipt says whether the change was made.
    test("an item: a change Home answered and did not make keeps what was typed, and says why", async () => {
      const at = await page(
        renderWorkItem,
        {
          "work.get": item(),
          "work.decline": REFUSED,
          "work.update": REFUSED,
          "work.accept": REFUSED,
        },
        WI,
      );
      for (const [label, field, op, body] of [
        ["Decline", `work-decline-note-${WI}`, "work.decline", { note: "Not for us." }],
        ["Add note", `work-note-${WI}`, "work.update", { expect: 1, note: "Not for us." }],
      ] as const) {
        const note = at.field(field);
        await type(note, "Not for us.");
        await at.button(label).click();
        expect(sent.at(-1)).toEqual([op, expect.objectContaining(body)]);
        expect(at.said()).toEqual([SAID]);
        expect(at.field(field)).toBe(note);
        expect(note.value).toBe("Not for us.");
      }
      await at.button("Accept").click();
      expect(sent.at(-1)).toEqual(["work.accept", { expect: 1 }]);
      expect(at.said()).toEqual([SAID]);
      // Kept for the next time the page is drawn, until the change is made.
      const again = await page(
        renderWorkItem,
        { "work.get": item(), "work.update": { receipt: { state: "succeeded" } } },
        WI,
      );
      const field = `work-note-${WI}`;
      const note = again.field(field);
      expect([note.value, again.field(`work-decline-note-${WI}`).value]).toEqual([
        "Not for us.",
        "Not for us.",
      ]);
      await again.button("Add note").click();
      expect(again.field(field)).not.toBe(note);
      expect(again.field(field).value).toBe("");
      expect(again.said()).toEqual([]);
    });

    test("Work: adding an item and tracking a suggestion say when Home did not do them", async () => {
      const feed = {
        sections: { fromThredz: { items: [{ kind: "task", id: "task-1", label: "Triage" }] } },
      };
      const at = await page(renderWork, {
        "work.feed": feed,
        "work.create": REFUSED,
        "work.adopt": REFUSED,
      });
      await at.button("Track as work").click();
      expect(sent.at(-1)).toEqual(["work.adopt", { source: "thredz-task:task-1" }]);
      expect(at.said()).toEqual([SAID]);
      const title = at.field("work-add-title");
      const form = at.root.all().find((n) => n.tag === "form") as FakeNode;
      await type(title, "Fix the CSV import");
      await form.fire("submit");
      expect(sent.at(-1)).toEqual([
        "work.create",
        expect.objectContaining({ title: "Fix the CSV import" }),
      ]);
      expect(at.said()).toEqual([SAID, SAID]);
      expect(title.value).toBe("Fix the CSV import");

      const made = { receipt: { state: "succeeded" } };
      home = { ...home, "work.create": made, "work.adopt": made };
      await at.button("Track as work").click();
      expect(at.said()).toEqual([WORK_COPY.tracked, SAID]);
      // An item that was added is a new list, drawn again.
      await form.fire("submit");
      expect(at.said()).toEqual([WORK_COPY.added]);
      expect(title.value).toBe("");
    });
  });

  test("a first read that failed says which way, and Retry reads again", async () => {
    let retried = 0;
    const page = {
      refresh: () => {
        retried += 1;
      },
    };
    const drawn = (status: number, message?: string): FakeNode =>
      errorFor({ status, message }, page);
    for (const status of [0, 500, 503]) {
      const node = drawn(status, "It broke.");
      expect(node.attrs["data-cause"]).toBe("connection-failed");
      expect(node.textContent).toBe("Can't reach Home right now.It broke.Retry");
      await node.button()?.click();
    }
    expect(retried).toBe(3);
    const refused = drawn(409, "The harness folder is missing.");
    expect(refused.attrs["data-cause"]).toBe("unreachable");
    expect(refused.textContent).toBe("The harness folder is missing.Retry");
    await refused.button()?.click();
    expect(retried).toBe(4);
    const denied = drawn(403, "Ask an owner.");
    expect(denied.attrs["data-cause"]).toBe("no-access");
    expect(denied.button()).toBeNull();
  });

  test("a read that fails again is shown until one works, and after that changes nothing", async () => {
    const answers = [{ error: 1 }, { error: 2 }, { body: 3 }, { error: 4 }];
    const read = reader(async () => answers.shift());
    expect(await read()).toEqual({ error: 1 });
    expect(await read()).toEqual({ error: 2 });
    expect(await read()).toEqual({ body: 3 });
    expect(await read()).toBeNull();
  });

  test("the stream closes with the page, and a page that is gone is not drawn", async () => {
    FakeNode.active = null;
    const w = world();
    await w.page.show();
    w.body.connected = false;
    w.state.text = "two";
    await w.send("connection.synced");
    expect(w.state.drawn).toEqual(["one"]);
    w.controller.abort();
    expect(w.closed()).toBe(1);
  });

  test("a read's own stamp is not a change", () => {
    expect(keyOf({ a: 1, snapshotAt: "x" })).toBe(keyOf({ a: 1, snapshotAt: "y" }));
    expect(changeOf({ shown: "a", next: "a", held: true })).toBe("same");
    expect(changeOf({ shown: "a", next: "b", held: true })).toBe("offer");
    expect(changeOf({ shown: "a", next: "b", held: false })).toBe("draw");
  });
});
