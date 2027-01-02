/**
 * What the Knowledge screens say and decide, read without a DOM and with a fixed clock: a word
 * for every kind the contract has, a use that is not on record never read as a zero, which call
 * each change makes, and which offers are buttons.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { KNOWLEDGE_MODULE, THREDZ_OBJECTS } from "../../control-contract/src/areas/knowledge";
import { KNOWLEDGE_LIFECYCLES, KNOWLEDGE_STORES } from "../../control-contract/src/knowledge";
import { EMPTY_REASONS } from "../../control-contract/src/lists";
import { SEARCH_KINDS } from "../../control-contract/src/search";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { emptyModel } from "../assets/js/ui/empty.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import * as models from "../assets/js/views/knowledge-models.js";

const M = models;
const SRC = join(import.meta.dir, "..", "..");
const HRN = "hrn_0123456789abcdef";
const PAGE = `#/h/${HRN}/knowledge/memory`;
const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const AT = { now: NOW, harness: HRN, page: PAGE };
const OPERATIONS = new Set<string>(KNOWLEDGE_MODULE.operations.map((op) => op.id));

type Over = Record<string, unknown>;
const item = (over: Over = {}) => ({
  id: "facts~bot~-~mem_0123456789abcdef",
  ref: {
    harness: HRN,
    store: "facts",
    backend: "local",
    spec: "bot",
    localId: "mem_0123456789abcdef",
  },
  title: "Refunds over $500 need a second approval",
  scope: { kind: "spec" },
  lifecycle: "live",
  author: { kind: "extractor" },
  origin: { kind: "conversation", session: "sess_0123456789abcdef" },
  evidence: { status: "available" },
  tags: [],
  usage: { runs: 0, recorded: false },
  operations: [],
  ...over,
});
const article = (over: Over = {}) =>
  item({
    id: "wiki~bot~-~billing-faq",
    ref: { harness: HRN, store: "wiki", backend: "local", spec: "bot", localId: "billing-faq" },
    title: "Billing FAQ",
    status: "published",
    version: 3,
    ...over,
  });
const hosted = (partition = "c", over: Over = {}) =>
  article({
    id: `wiki~-~${partition}~billing-faq`,
    ref: {
      harness: HRN,
      store: "wiki",
      backend: "thredz",
      spec: "-",
      partition,
      localId: "billing-faq",
    },
    ...over,
  });
const can = (op: string, cliTwin: string | null = null) => ({ op, supported: true, cliTwin });

/** The members of a union type in a source file, by its name. */
function unionOf(file: string, name: string): string[] {
  const source = readFileSync(join(SRC, file), "utf8");
  const at = source.indexOf(name);
  expect(at).toBeGreaterThan(-1);
  const body = source.slice(at, source.indexOf(";", at));
  return [...body.matchAll(/\|\s*"([^"]+)"/g)].map((m) => m[1] as string);
}

describe("a word for every kind", () => {
  test("every store has one and several, and a search kind has a word", () => {
    expect(Object.keys(M.STORE_WORDS)).toEqual([...KNOWLEDGE_STORES]);
    for (const kind of SEARCH_KINDS) {
      const [one, many] = [M.storeWord(kind), M.storeWord(kind, 2)];
      expect([kind, one.length > 2, many.length > 2]).toEqual([kind, true, true]);
      // No raw id: "criterion" is spelled as a person reads it, and its plural is a word too.
      expect([kind, /[_~]/.test(one + many)]).toEqual([kind, false]);
    }
    expect([M.storeWord("criterion", 2), M.storeWord("wiki"), M.storeWord("facts", 1)]).toEqual([
      "Criteria",
      "Article",
      "Fact",
    ]);
  });

  test("every state has a word beside its mark, and the store's own word while it is live", () => {
    expect(Object.keys(M.LIFECYCLE_WORDS)).toEqual([...KNOWLEDGE_LIFECYCLES]);
    const words = KNOWLEDGE_LIFECYCLES.map((lifecycle) => M.stateOf(item({ lifecycle })).word);
    expect(new Set(words).size).toBe(KNOWLEDGE_LIFECYCLES.length);
    for (const [over, word, tone] of [
      [{ status: "published" }, "Live", "ok"],
      [{ status: "in_progress" }, "In progress", "info"],
      [{ status: "proposal" }, "Proposal", "info"],
      [{ status: "archived" }, "Archived", "off"],
      [{ lifecycle: "superseded", status: "published" }, "Replaced", "off"],
      [{ lifecycle: "a-new-one" }, "A new one", "off"],
    ] as const) {
      expect(M.stateOf(item(over))).toEqual({ word, tone });
    }
  });

  test("every author and every source has words, and nobody is named", () => {
    const authors = unionOf("control-contract/src/knowledge.ts", "export type KnowledgeAuthorKind");
    const origins = unionOf("control-contract/src/knowledge.ts", "export type KnowledgeOriginKind");
    expect([authors.length, origins.length]).toEqual([6, 8]);
    expect(Object.keys(M.AUTHOR_WORDS).sort()).toEqual(authors.sort());
    expect(Object.keys(M.ORIGIN_WORDS).sort()).toEqual(origins.sort());
    const actor = "prn_01m76e6f05hp514w9j4v3qymka";
    for (const kind of authors) {
      const words = M.authorWords({
        kind,
        actor,
        cmd: "cmd_01m76e6f05hp514w9j4v3qymka",
        via: "hangar",
      });
      expect([kind, words.includes("prn_") || words.includes("cmd_")]).toEqual([kind, false]);
    }
    expect(M.authorWords({ kind: "operator", via: "hangar" })).toBe("by a person, in Home");
    expect(M.authorWords({ kind: "operator", via: "cli" })).toBe("by a person, in a terminal");
    expect(M.authorWords({ kind: "extractor" })).toBe("by the harness, from a conversation");
    expect(M.authorWords({ kind: "extractor", via: "dream" })).toBe("by the harness");
    expect(M.authorWords(undefined)).toBe("author not recorded");
  });

  test("every reason a list is empty is a cause an empty state takes, with a sentence", () => {
    expect(Object.keys(M.EMPTY_CAUSE_OF).sort()).toEqual([...EMPTY_REASONS].sort());
    for (const reason of EMPTY_REASONS) {
      for (const remedy of [undefined, "Ask an owner for access."]) {
        const model = emptyModel(M.emptyOf({ reason, remedy }));
        expect([reason, model.message.length > 8]).toEqual([reason, true]);
        // "… it." is what a cause says when nobody told it what it is about.
        expect([reason, / it\.$/.test(model.message)]).toEqual([reason, false]);
        if (remedy !== undefined) {
          expect([reason, [model.message, model.detail].includes(remedy)]).toEqual([reason, true]);
        }
      }
    }
    // Filters keep their own sentence and their way out.
    const onClear = () => undefined;
    expect(M.emptyOf({ reason: "filtered", remedy: "Remove a filter." }, { onClear })).toEqual({
      cause: "filtered",
      detail: "Remove a filter.",
      onAction: onClear,
    });
  });

  test("everything a Thredz key can reach has a word", () => {
    expect(Object.keys(M.THREDZ_OBJECT_WORDS)).toEqual([...THREDZ_OBJECTS]);
  });
});

describe("one item as a line", () => {
  test("a use that is not on record has no number, and is never called a use of none", () => {
    for (const usage of [undefined, { runs: 0, recorded: false }, { runs: 7, recorded: false }]) {
      expect(M.useWords(usage)).toBe("use not recorded");
    }
    expect(M.useWords({ runs: 0, recorded: true })).toBe("no use on record");
    expect(M.useWords({ runs: 1, recorded: true })).toBe("used in 1 run");
    expect(M.useWords({ runs: 12, recorded: true })).toBe("used in 12 runs");
  });

  test("a fact shows no confidence, whatever its record holds; an article and a dataset do", () => {
    const row = (over: Over) => M.rowModel(item(over), AT);
    expect(row({ confidence: 0.9 }).confidence).toBeNull();
    expect(M.rowModel(article({ confidence: 0.84 }), AT).confidence).toBe("confidence 84%");
    const dataset = {
      id: "datasets~-~-~billing",
      ref: { store: "datasets", backend: "local", localId: "billing" },
    };
    expect(row({ ...dataset, confidence: 1 }).confidence).toBe("confidence 100%");
    expect(M.rowModel(article({ confidence: 4 }), AT).confidence).toBeNull();
    expect(row(dataset).cases).toBe(`#/h/${HRN}/quality/datasets`);
  });

  test("a replaced one links what replaced it, over the page it is on", () => {
    const next = "facts~bot~-~mem_fedcba9876543210";
    const row = M.rowModel(item({ lifecycle: "superseded", supersededBy: next }), {
      ...AT,
      page: `${PAGE}?status=all`,
    });
    expect(row.replacedBy).toBe(
      `${PAGE}?status=all&inspect=${encodeURIComponent(`${HRN}/knowledge/${next}`)}`,
    );
    expect(M.rowModel(item(), AT).replacedBy).toBeNull();
  });

  test("a fact's one date is when it was written; what can be edited says when it changed", () => {
    const written = { createdAt: "2026-12-20T09:00:00.000Z" };
    expect(M.rowModel(item(written), AT)).toMatchObject({
      dated: "written",
      updated: { text: "3h ago" },
    });
    const changed = { ...written, updatedAt: "2026-12-20T11:00:00.000Z" };
    expect(M.rowModel(article(changed), AT)).toMatchObject({
      dated: "changed",
      updated: { text: "1h ago" },
    });
  });

  test("only an article of the harness's own has a page", () => {
    expect(M.rowModel(article(), AT).article).toBe(`#/h/${HRN}/knowledge/wiki/billing-faq`);
    expect(M.rowModel(hosted(), AT).article).toBeNull();
    expect(M.rowModel(article({ id: "wiki~bot~t.acme~billing-faq" }), AT).article).toBeNull();
    expect(M.rowModel(item(), AT).article).toBeNull();
  });

  test("the Thredz page is linked for the crew's own articles only, and the rest say whose they are", () => {
    const place = (partition: string) => M.thredzPlace(HRN, hosted(partition));
    expect(place("c")).toEqual({
      words: "The crew's own",
      crew: true,
      link: `#/h/${HRN}/knowledge/thredz/wiki/billing-faq`,
    });
    expect(place("c.docs")).toEqual({
      words: "The crew's own, in the space docs",
      crew: true,
      link: null,
    });
    expect(place("r.researcher.notes")).toEqual({
      words: "The role researcher's own, in the space notes",
      crew: false,
      link: null,
    });
    expect(place("r.researcher").link).toBeNull();
  });
});

describe("what an item offers", () => {
  const action = (of: unknown, offer: unknown) => M.actionOf(of, offer, HRN);

  test("a supported offer is a button with its command; an unsupported one is words", () => {
    const command = 'crewhaus memory correct mem_1 --text "<text>" --reason "<why>"';
    expect(action(item(), can("correct", command))).toMatchObject({
      kind: "correct",
      button: true,
      command,
      operation: "knowledge.facts.correct",
    });
    expect(
      action(item(), { op: "forget", supported: false, reason: "It was replaced.", cliTwin: null }),
    ).toMatchObject({ button: false, reason: "It was replaced.", command: null });
    // Without a reason it still says something, and is no button.
    expect(action(item(), { op: "forget", supported: false })).toMatchObject({
      button: false,
      reason: "This can't be done here.",
    });
  });

  test("an offer this console does not know draws no button: its command, or why not", () => {
    expect(action(item(), can("verify", "crewhaus datasets verify billing"))).toMatchObject({
      kind: null,
      button: false,
      command: "crewhaus datasets verify billing",
    });
    for (const op of ["adopt", "edit", "remove", "unmark", "unarchive", "toString", "__proto__"]) {
      expect([op, action(item(), can(op)).button]).toEqual([op, false]);
    }
  });

  test("an archived article offers to restore it, wherever it is kept and whatever it is offered", () => {
    const archived = { kind: "unarchive", label: "Restore", button: true };
    expect(action(article({ lifecycle: "archived" }), can("restore"))).toMatchObject(archived);
    expect(action(hosted("c", { status: "archived" }), can("archive"))).toMatchObject(archived);
    expect(action(hosted(), can("archive"))).toMatchObject({ kind: "archive", label: "Archive…" });
  });

  test("restore is one call for an article and another for what was cleared", () => {
    const plan = item({
      id: "plans~bot~-~plan-0001@0123456789ab",
      ref: { store: "plans", backend: "local", spec: "bot", localId: "plan-0001" },
      lifecycle: "deleted-restorable",
    });
    const stamp = "2026-07-13T19-04-12-1";
    const command = `crewhaus state restore --trash ${stamp}`;
    const back = action(plan, can("restore", command));
    expect(back).toMatchObject({
      kind: "restore",
      operation: "knowledge.working.restore",
      button: true,
    });
    expect(M.stampOf(back.command)).toBe(stamp);
    expect(M.requestOf("restore", plan, { stamp }, HRN)).toEqual({
      operation: "knowledge.working.restore",
      params: { h: HRN },
      body: { stamp },
    });
    expect(M.requestOf("unarchive", article({ lifecycle: "archived" }), {}, HRN)).toEqual({
      operation: "knowledge.wiki.archive",
      params: { h: HRN, item: "wiki~bot~-~billing-faq" },
      body: { archived: false, expectVersion: 3 },
    });
    // A command that does not name a stamp: the command is shown, and there is no button.
    for (const other of ["crewhaus state restore", `${command} --force`, null]) {
      expect([other, M.stampOf(other)]).toEqual([other, null]);
      expect(action(plan, can("restore", other)).button).toBe(false);
    }
  });

  test("text in Thredz is edited where it is kept: a link for the crew's own, words for the rest", () => {
    expect(action(hosted("c"), can("revise"))).toMatchObject({
      button: false,
      link: { href: `#/h/${HRN}/knowledge/thredz/wiki/billing-faq`, label: "Edit in Thredz" },
    });
    expect(action(hosted("r.researcher.notes"), can("revise"))).toMatchObject({
      button: false,
      reason: "The role researcher's own, in the space notes. Change its text in Thredz.",
    });
    expect(action(article(), can("revise"))).toMatchObject({ button: true, kind: "revise" });
    const record = (partition: string) =>
      item({
        id: `records~-~${partition}~rec1`,
        ref: { store: "records", backend: "thredz", partition, localId: "rec1" },
      });
    expect(action(record("c.docs"), can("revise-fields")).button).toBe(true);
    expect(action(record("r.researcher"), can("revise-fields"))).toMatchObject({
      button: false,
      reason: "Home can't show this record's fields. Change them in Thredz.",
    });
  });

  test("each change makes the call the contract has for it, with what it was given", () => {
    const fact = item();
    const calls: [string, unknown, Over, string, unknown][] = [
      [
        "correct",
        fact,
        { text: "Two days", reason: "Policy" },
        "knowledge.facts.correct",
        { text: "Two days", reason: "Policy" },
      ],
      ["forget", fact, { reason: "Old" }, "knowledge.facts.forget", { reason: "Old" }],
      ["mark", fact, {}, "knowledge.facts.mark", { category: "person" }],
      ["unmark", fact, {}, "knowledge.facts.mark", { category: null }],
      ["archive", article(), {}, "knowledge.wiki.archive", { archived: true, expectVersion: 3 }],
      [
        "rollback",
        article(),
        { toVersion: 1 },
        "knowledge.wiki.rollback",
        { toVersion: 1, expectVersion: 3 },
      ],
      [
        "revise",
        article(),
        { body: "New", version: 4 },
        "knowledge.wiki.revise",
        { body: "New", expectVersion: 4 },
      ],
      [
        "revise",
        article(),
        { body: "New", title: "T" },
        "knowledge.wiki.revise",
        { body: "New", title: "T", expectVersion: 3 },
      ],
      ["signals", hosted(), {}, "knowledge.wiki.signals", { verified: true, expectVersion: 3 }],
      [
        "revise-fields",
        fact,
        { fields: { a: 1 }, updatedAt: "2026-12-01T00:00:00Z" },
        "knowledge.records.revise",
        { fields: { a: 1 }, expectUpdatedAt: "2026-12-01T00:00:00Z" },
      ],
      ["save-to-thredz", article(), {}, "knowledge.thredz.save", { expectVersion: 3 }],
      [
        "save-to-thredz",
        article(),
        { thredzVersion: 7 },
        "knowledge.thredz.save",
        { expectVersion: 3, expectThredzVersion: 7 },
      ],
      ["trash", hosted(), {}, "knowledge.thredz.trash", {}],
      ["retire", fact, { reason: "" }, "knowledge.lessons.retire", {}],
      ["retire", fact, { reason: "Wrong" }, "knowledge.lessons.retire", { reason: "Wrong" }],
      [
        "clear",
        null,
        { scope: "all", session: "", spec: "", fingerprint: "f" },
        "knowledge.working.clear",
        { scope: "all", fingerprint: "f" },
      ],
      [
        "clear",
        null,
        { scope: "plans", session: "sess_1", spec: "bot", fingerprint: "f" },
        "knowledge.working.clear",
        { scope: "plans", session: "sess_1", spec: "bot", fingerprint: "f" },
      ],
      [
        "erase",
        fact,
        { digest: "d", name: "bot", includeSources: true },
        "knowledge.erase",
        { items: [fact.id], includeSources: true, digest: "d", confirmName: "bot" },
      ],
    ];
    for (const [kind, of, values, operation, body] of calls) {
      const asked = M.requestOf(kind, of, values, HRN);
      expect([kind, asked.operation, asked.body]).toEqual([kind, operation, body]);
      expect(OPERATIONS.has(asked.operation)).toBe(true);
    }
    // Each kind the console knows is asked for above, or by the restore test.
    const asked = new Set([...calls.map(([kind]) => kind), "restore", "unarchive"]);
    expect(Object.keys(M.OFFERS).filter((kind) => !asked.has(kind))).toEqual([]);
    for (const [kind, row] of Object.entries(M.OFFERS) as [string, { operation: string }][]) {
      expect([kind, OPERATIONS.has(row.operation)]).toEqual([kind, true]);
    }
  });

  test("a receipt says whether search shows it: soon, or why it never will", () => {
    const note = (effects: unknown) => M.searchNote({ effects });
    expect(
      note([
        { kind: "knowledge", status: "done" },
        { kind: "index", status: "done" },
      ]),
    ).toBeNull();
    expect(note([{ kind: "index", status: "unknown" }])).toBe("Search shows it soon.");
    expect(note([{ kind: "index", status: "skipped", note: "Left out." }])).toBe("Left out.");
    expect(M.searchNote(undefined)).toBeNull();
  });
});

describe("deleting personal data", () => {
  test("everything that stays, and everything that goes, has words", () => {
    const codes = unionOf("knowledge-index/src/erasure.ts", "export type ErasureResidue");
    expect(codes).toHaveLength(13);
    expect(Object.keys(M.RESIDUE_WORDS).sort()).toEqual(codes.sort());
    const stores = unionOf("knowledge-index/src/erasure.ts", "export type ErasureTargetStore");
    expect(stores.length).toBeGreaterThan(5);
    expect(Object.keys(M.ERASED_WORDS).sort()).toEqual(stores.sort());
  });

  test("a plan says what goes and what stays; a code nobody knows still shows", () => {
    const model = M.erasePlanModel(
      {
        targets: [
          { store: "facts", count: 1 },
          { store: "trash", count: 2 },
          { store: "a-new-store", count: 3 },
          { store: "search-index", count: 0 },
        ],
        residue: [
          { code: "backups" },
          { code: "session-logs", until: "2027-01-19T00:00:00.000Z" },
          { code: "a-new-code" },
        ],
        refusals: [],
      },
      NOW,
    );
    expect(model.will).toEqual([
      "1 line about it in the fact file",
      "2 trash snapshots",
      "3 parts of something else (a-new-store)",
    ]);
    expect(model.cannot[0]).toBe("Backups you made.");
    expect(model.cannot[1]).toEndWith("Kept until 19 January 2027.");
    expect(model.cannot[2]).toBe("Something else that can't be deleted here (a-new-code).");
    expect(model.ready).toBe(true);
  });

  test("a refusal, or nothing to delete, holds it back", () => {
    const targets = [{ store: "facts", count: 1 }];
    const refusals = [{ item: "facts~bot~-~mem_0123456789abcdef", reason: "It is not marked." }];
    const refused = M.erasePlanModel({ targets, residue: [], refusals }, NOW);
    expect([refused.ready, refused.refusals]).toEqual([
      false,
      [{ item: "Fact", reason: "It is not marked." }],
    ]);
    expect(M.erasePlanModel({ targets: [], residue: [], refusals: [] }, NOW).ready).toBe(false);
    expect(M.erasePlanModel(null, NOW).ready).toBe(false);
  });

  test("one that did not finish names what is left, and calls nothing deleted", () => {
    const lines = M.notErased({
      effects: [
        { kind: "facts", status: "done" },
        { kind: "trash", status: "failed", note: "could not be read" },
        { kind: "erasure", status: "failed" },
        { kind: "index", status: "failed" },
      ],
    });
    expect(lines).toEqual([
      "Not deleted: trash snapshots. Could not be read.",
      "Not all of it was deleted.",
    ]);
  });
});

describe("a deletion that is wrong as a whole", () => {
  test("is Home's own sentence, and names nothing as left", () => {
    const receipt = {
      effects: [{ kind: "erasure", status: "failed", note: "the record could not be written" }],
    };
    expect([M.erasureNote(receipt), M.notErased(receipt)]).toEqual([
      "The record could not be written.",
      [],
    ]);
    const places = { effects: [{ kind: "trash", status: "failed" }] };
    expect([M.erasureNote(places), M.erasureNote(undefined)]).toEqual([null, null]);
  });
});

describe("every change", () => {
  test("has words for while it runs", () => {
    const rows = Object.entries(M.OFFERS) as [string, { busy?: string }][];
    expect(rows.length).toBeGreaterThan(10);
    for (const [kind, row] of rows)
      expect([kind, row.busy]).toEqual([kind, expect.stringMatching(/^[A-Z].+…$/)]);
  });
});

describe("where an item was used", () => {
  const run = "run_01m76e6f05hp514w9j4v3qymka";

  test("not recorded is said, with why, and has no number in it", () => {
    const note = "Which runs used this isn't recorded. That doesn't mean none did.";
    const model = M.usageModel({ recorded: false, runs: [], note }, AT);
    expect([model.state, model.words, model.note]).toEqual(["not-recorded", "Not recorded.", note]);
    expect(model.words).not.toMatch(/\d|not used|never/i);
    expect(model.uses).toEqual([]);
  });

  test("recorded with no run is no use on record; the note on Thredz always shows", () => {
    const note = "Only lines a run recalled from Thredz on its own are recorded.";
    const none = M.usageModel({ recorded: true, runs: [], note, hidden: ["people"] }, AT);
    expect([none.state, none.words, none.note, none.people]).toEqual([
      "none",
      "No use on record.",
      note,
      "Runs about a person are left out.",
    ]);
    expect(none.people).not.toMatch(/\d/);
  });

  test("each use says when, how, which version, and what was hidden; decisions are ids", () => {
    const model = M.usageModel(
      {
        recorded: true,
        runs: [run],
        lastUsedAt: "2026-12-20T09:00:00.000Z",
        uses: [
          { run, at: "2026-12-20T09:00:00.000Z", via: "recall", status: "included", version: 2 },
          { run, at: "2026-12-20T08:00:00.000Z", via: "tool", status: "redacted" },
          { run, at: "2026-12-20T07:00:00.000Z", via: "tail", status: "warned" },
        ],
        older: [run],
        decisions: [{ decision: "appr_0123456789abcdef", run, at: "2026-12-20T09:00:00.000Z" }],
        truncated: true,
      },
      AT,
    );
    expect(model.words).toBe("Used in 1 run, last 3h ago.");
    expect(model.uses.map((u: Over) => [u["how"], u["version"], u["flag"]])).toEqual([
      ["recalled at the start", "version 2", null],
      ["returned by a tool", null, "hidden for safety"],
      ["part of the current plan", null, "flagged"],
    ]);
    expect(model.uses[0].href).toBe(`${PAGE}?inspect=${encodeURIComponent(`${HRN}/run/${run}`)}`);
    expect(model.older).toHaveLength(1);
    expect(model.decisions[0].href).toContain(
      encodeURIComponent("/decision/appr_0123456789abcdef"),
    );
    expect(model.truncated).toBe("Only the newest are listed.");
  });

  test("the page says what it covers, and what Thredz leaves out, above every list", () => {
    expect(M.USAGE_COVERS).toContain("only what a run recalled on its own is counted");
    expect(M.USED_LISTS.map((l: Over) => [l["used"], l["title"]])).toEqual([
      ["most", "Used most"],
      ["idle", "No use in 30 days"],
      ["older", "Used an earlier version"],
    ]);
    expect(M.USED_LISTS[2].empty).toContain("Only articles record which version a run saw.");
    const row = M.usedRow(article({ usage: { runs: 0, recorded: true } }), AT);
    expect([row.use, row.last, row.older]).toEqual(["No use on record", null, null]);
    expect(row.href).toContain("inspect-tab=used");
    const older = M.usedRow(article({ usage: { runs: 3, recorded: true, older: 2 } }), AT);
    expect(older.older).toBe("2 runs saw an earlier version");
  });
});

describe("history and why", () => {
  test("newest first, each with its reason and its author; an older version can come back", () => {
    const answer = {
      rows: [
        {
          at: "2026-12-01T00:00:00.000Z",
          what: "version",
          version: 1,
          author: { kind: "agent" },
          body: "One",
        },
        {
          at: "2026-12-02T00:00:00.000Z",
          what: "version",
          version: 2,
          author: { kind: "operator", via: "cli" },
          body: "Two",
        },
        {
          at: "2026-12-03T00:00:00.000Z",
          what: "version",
          version: 3,
          author: { kind: "operator" },
          body: "Three",
        },
      ],
    };
    const offered = article({ operations: [can("rollback")] });
    const rows = M.historyModel(answer, { now: NOW, item: offered });
    expect(rows.map((r: Over) => [r["what"], r["author"], r["rollback"]])).toEqual([
      ["Version 3, the current one", "by a person", null],
      ["Version 2", "by a person, in a terminal", 2],
      ["Version 1", "by the harness", 1],
    ]);
    expect(M.versionsOf(answer, offered)).toEqual([2, 1]);
    const held = M.historyModel(answer, { now: NOW, item: article() });
    expect(held.every((r: Over) => r["rollback"] === null)).toBe(true);
    const facts = M.historyModel(
      {
        rows: [
          { what: "created", body: "Old" },
          { what: "superseded", reason: "Policy changed" },
        ],
      },
      { now: NOW },
    );
    expect(facts.map((r: Over) => [r["what"], r["reason"]])).toEqual([
      ["Stopped being used", "Policy changed"],
      ["Written", null],
    ]);
  });

  test("the conversation behind it is linked while it is there, and can be kept until it goes", () => {
    const answer = {
      why: "From a conversation.",
      author: { kind: "extractor" },
      origin: { kind: "tool-result", session: "sess_0123456789abcdef", toolUseIds: ["toolu_1"] },
      evidence: { status: "available", evictsAt: "2027-01-19T00:00:00.000Z" },
    };
    const may = { "h.memory.write": true };
    const model = M.whyModel(answer, { ...AT, can: may });
    expect(model.session.href).toContain(encodeURIComponent("/session/sess_0123456789abcdef"));
    expect(model.evidence).toBe("This conversation is removed on 19 January 2027.");
    expect(model.keep?.operation).toBe("knowledge.evidence.keep");
    expect(M.whyModel(answer, { ...AT, can: {} }).keep).toBeNull();
    const kept = M.whyModel({ ...answer, evidence: { status: "available" } }, { ...AT, can: may });
    expect([kept.evidence, kept.keep]).toEqual(["This conversation is kept.", null]);
    const gone = M.whyModel({ ...answer, evidence: { status: "evicted" } }, { ...AT, can: may });
    expect([gone.session.gone, gone.keep, gone.evidence]).toEqual([true, null, null]);
  });
});

describe("the Memory list's filters", () => {
  test("a known value is kept, an unknown one is dropped and never sent", () => {
    const all = {
      type: "wiki",
      status: "archived",
      scope: "tenant",
      backend: "thredz",
      tag: "billing",
    };
    expect(M.filtersOf(all)).toEqual(all);
    const bad = { type: "fact", status: "gone", scope: "x", backend: "__proto__", tag: "a\u0000b" };
    expect(M.filtersOf(bad)).toEqual(M.NO_FILTERS);
    expect(M.filtersOf({ tag: "x".repeat(65) }).tag).toBeNull();
    expect(M.listQuery(M.filtersOf(bad))).toEqual({ status: "live", limit: "50" });
  });

  test("the address holds what was chosen, and nothing for what a list starts with", () => {
    expect(M.addressOf(M.NO_FILTERS)).toEqual([]);
    const chosen = M.filtersOf({ status: "all", type: "facts" });
    expect(M.addressOf(chosen)).toEqual([
      ["type", "facts"],
      ["status", "all"],
    ]);
    // "all" is the page's own word: Home is asked for no state at all.
    expect(M.listQuery(chosen, "next1")).toEqual({ type: "facts", limit: "50", cursor: "next1" });
    expect(M.statesShown(chosen)).toStartWith("Everything is shown");
    expect(M.statesShown(M.NO_FILTERS)).toBe("Only what is in use is shown.");
  });
});

describe("the Summary", () => {
  test("counts in words, each a link to all of its kind; a store at zero is left out", () => {
    const model = M.summaryModel(
      {
        stores: { facts: 12, wiki: 1, plans: 0 },
        backends: [{ tier: "wiki", backend: "thredz", message: "Articles are kept in Thredz." }],
        freshness: { from: "index", asOf: "2026-12-20T11:00:00.000Z" },
        usageRecorded: true,
        notes: [{ message: "One article is damaged." }],
        truncated: {
          reason: "Only the first 5,000 are counted.",
          verb: "crewhaus knowledge status",
        },
      },
      AT,
    );
    expect(model.known).toEqual([
      { words: "12 facts", href: `${PAGE}?type=facts&status=all` },
      { words: "1 article", href: `${PAGE}?type=wiki&status=all` },
    ]);
    expect([model.search, model.inThredz, model.saved]).toEqual([
      "Up to date, 1h ago.",
      true,
      null,
    ]);
    expect(model.truncated).toEqual({
      words: "Only the first 5,000 are counted.",
      command: "crewhaus knowledge status",
    });
    expect(M.summaryModel({ freshness: { from: "direct-fold" } }, AT).search).toBe(
      "Being brought up to date. Lists are current.",
    );
  });

  test("what was saved here while Thredz was away is counted, dated and offered", () => {
    const saved = (items: unknown[]) =>
      M.summaryModel({ savedHere: { since: "2026-12-18T10:00:00.000Z", items } }, AT).saved;
    const one = saved([article({ operations: [can("save-to-thredz")] })]);
    expect(one.words).toBe(
      "1 article was saved here since 18 December 2026, while Thredz could not be reached. The harness doesn't read it.",
    );
    expect(one.rows[0].action).toMatchObject({ kind: "save-to-thredz", button: true });
    expect(saved([])).toBeNull();
  });
});

describe("search", () => {
  const join2 = (pieces: { text: string }[]) => pieces.map((p) => p.text).join("");

  test("highlights that overlap, run past the end or are out of order are left out", () => {
    const text = "billing and refunds";
    expect(
      M.highlighted(text, [
        [0, 7],
        [12, 19],
      ]),
    ).toEqual([
      { text: "billing", mark: true },
      { text: " and ", mark: false },
      { text: "refunds", mark: true },
    ]);
    for (const ranges of [
      [
        [0, 7],
        [3, 9],
      ],
      [[12, 99]],
      [
        [12, 19],
        [0, 7],
      ],
      [[5, 5]],
      [[-1, 4]],
      [["0", 7]],
      [null],
      "no",
      undefined,
    ]) {
      expect([JSON.stringify(ranges), join2(M.highlighted(text, ranges))]).toEqual([
        JSON.stringify(ranges),
        text,
      ]);
    }
    expect(M.highlighted("", [[0, 1]])).toEqual([]);
  });

  test("a result opens what it is, and the kinds with no inspector their own page", () => {
    const hit = (kind: string, href: string) => ({
      kind,
      title: "T",
      href,
      source: { harness: HRN, harnessName: "bot", backend: "thredz" },
      freshness: { stale: true },
    });
    const model = M.searchModel(
      {
        total: 4,
        items: [
          hit("facts", `/#/i/${HRN}/knowledge/facts~bot~-~mem_1`),
          hit("criterion", `/#/h/${HRN}`),
          hit("grader", `/#/h/${HRN}`),
          hit("dataset", `/#/h/${HRN}`),
          hit("facts", "https://example.com/"),
        ],
        coverage: { kinds: ["facts", "wiki"], namesOnly: [HRN], thredz: "off" },
        facets: { kind: { facts: 3, grader: 1, wiki: 0 } },
      },
      AT,
    );
    expect(model.hits.map((h: Over) => h["href"])).toEqual([
      `#/i/${HRN}/knowledge/facts~bot~-~mem_1`,
      `#/h/${HRN}/quality/criteria`,
      `#/h/${HRN}/quality/graders`,
      `#/h/${HRN}/quality/datasets`,
      null,
    ]);
    expect(model.total).toBe("4 results.");
    expect(model.covered).toEqual([
      "Searched: facts, articles.",
      "Search is still being built here. Names are searchable now.",
      "Names kept in Thredz are not searched.",
    ]);
    expect(model.hits[0]).toMatchObject({ source: "bot · Fact · Thredz", stale: true });
    expect(model.kinds.map((k: Over) => k["words"])).toEqual(["Facts (3)", "Graders (1)"]);
    // Home names a kind once: a conversation is not also its summary's kind.
    const named = SEARCH_KINDS.filter((kind) => !["sessions", "datasets"].includes(kind));
    const whole = M.searchModel(
      { coverage: { kinds: named, namesOnly: ["hrn_other"], thredz: "cached" } },
      AT,
    );
    expect(whole.covered).toEqual([
      "Everything this harness keeps was searched.",
      "Thredz: names only, as Home last saw them.",
    ]);
  });
});

describe("a Thredz key", () => {
  test("whose it is, where its value comes from, and what it reaches, all in words", () => {
    const crew = M.identityModel({
      identity: "crew",
      source: "The harness's .env",
      reachable: true,
      objects: [
        { object: "article", read: true, write: true },
        { object: "credential", read: false, write: false, reason: "It needs an admin key." },
      ],
    });
    expect(crew).toMatchObject({
      name: "The crew's key",
      space: "No space is set",
      source: "Read from: The harness's .env",
      reach: "Reachable",
    });
    expect(crew.objects).toEqual([
      { object: "Articles", read: "Yes", write: "Yes", reason: "" },
      { object: "Keys", read: "No", write: "No", reason: "It needs an admin key." },
    ]);
    expect(M.identityModel({ identity: "role:researcher", space: "notes" })).toMatchObject({
      name: "Role researcher",
      space: "Space notes",
      source: "No key was found",
      reach: "Not reachable",
    });
    expect([M.leftOutWords(undefined), M.leftOutWords(1)]).toEqual([
      null,
      "1 more key is named in the spec and not looked at here.",
    ]);
  });
});
