import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import { isKnowledgeStore, parseKnowledgeId } from "@crewhaus/control-contract/knowledge";
import { appendTouchedRow, ensureDigestKey } from "@crewhaus/control-records";
import { isMemoryEntryId } from "@crewhaus/memory-store";
import {
  GONE_SESS,
  HRN,
  NOW,
  OTHER_SESS,
  SESS,
  holding,
  marker,
  memories,
  now,
  removeTempDirs,
  row,
  seedHarness,
  seedTenant,
  state,
  tempDir,
  touchedSession,
  wiki,
  write,
  writeJson,
} from "./__test__/fixtures";
import {
  ADAPTERS,
  adapterOf,
  changedAdapters,
  currentItems,
  foldItems,
  sourceMarks,
} from "./adapters";
import { HarnessRead, type ThredzSource } from "./context";
import { type AskedItem, type ReadItem, readHistory, readItem, readItems } from "./items";
import { buildShard } from "./shard";
import { whyOf } from "./why";

afterAll(removeTempDirs);

const readOf = (dir: string, over: Partial<ConstructorParameters<typeof HarnessRead>[0]> = {}) =>
  new HarnessRead({ harnessDir: dir, hrn: HRN, now, ...over });

/** A reader who may read what the harness knows. */
const reader = (dir: string) => ({ harnessDir: dir, hrn: HRN, now, canReadContent: true });

async function rows(dir: string, adapter: string, names: Readonly<Record<string, string>> = {}) {
  const found = ADAPTERS.find((a) => a.name === adapter);
  if (found === undefined) throw new Error(`no adapter ${adapter}`);
  const items = await found.list(readOf(dir));
  return items.map(({ item }) => row(item, names)).sort();
}

describe("one golden per adapter", () => {
  test("facts: live, replaced, forgotten, archived, expiring, with their authors; and the legacy shared file", async () => {
    const dir = tempDir();
    const ids = await seedHarness(dir);
    const { refunds, wrong, right, old, loose, passing } = ids;
    const facts = await rows(dir, "facts", { refunds, wrong, right, old, loose, passing });
    expect(facts.map((r) => r.replace(/~h[0-9a-f]{16} /, "~<hash> ")).sort()).toEqual(
      [
        "facts~bot~-~<refunds> | live | - | spec | agent | conversation | available | Refunds over 500 need a manager",
        "facts~bot~-~<wrong> | superseded | in the archive | spec | extractor | tool-result | available | The office opens at 8",
        "facts~bot~-~<right> | live | - | spec | operator | operator | not-recorded | The office opens at 9",
        "facts~bot~-~<old> | superseded | in the archive | spec | extractor | conversation | evicted | The old printer is on floor 2",
        "facts~bot~-~<loose> | live | - | spec | unknown | unknown | not-recorded | Nobody knows where this came from",
        "facts~bot~-~<passing> | live | - | spec | unknown | unknown | not-recorded | The fair is on this week",
        "shared~-~-~<hash> | live | - | shared | sync | sync | not-recorded | Invoices go out on Mondays",
      ].sort(),
    );
  });

  test("facts: what each links to, and when its evidence goes", async () => {
    const dir = tempDir();
    const ids = await seedHarness(dir);
    const read = async (id: string) => (await readItem(reader(dir), `facts~bot~-~${id}`))?.item;
    expect(await read(ids.right)).toMatchObject({
      correctionOf: `facts~bot~-~${ids.wrong}`,
      supersedes: `facts~bot~-~${ids.wrong}`,
      author: { kind: "operator", via: "cli" },
    });
    expect(await read(ids.wrong)).toMatchObject({
      supersededBy: `facts~bot~-~${ids.right}`,
      origin: { kind: "tool-result", session: SESS, toolUseIds: ["tu_1"] },
      evidence: { status: "available", evictsAt: "2026-11-19T00:00:00.000Z" },
    });
    expect(await read(ids.refunds)).toMatchObject({
      author: { kind: "agent", via: "remember", session: SESS },
    });
    expect(await read(ids.old)).toMatchObject({ evidence: { status: "evicted" } });
    // Its own time passed: a reader is told so, whatever the files said when folded.
    expect((await read(ids.passing))?.lifecycle).toBe("live");
    const later = await readItem(
      { ...reader(dir), now: () => new Date(NOW.getTime() + 2000) },
      `facts~bot~-~${ids.passing}`,
    );
    expect(later?.item.lifecycle).toBe("expired");
  });

  test("facts: the retention policy and a pin decide when a conversation goes", async () => {
    const dir = tempDir();
    const ids = await seedHarness(dir);
    const evidence = async () =>
      (await readItem(reader(dir), `facts~bot~-~${ids.refunds}`))?.item.evidence;
    writeJson(dir, join(".crewhaus", "retention.json"), { sessions: { maxAgeDays: 7 } });
    expect(await evidence()).toEqual({ status: "available", evictsAt: "2026-10-27T00:00:00.000Z" });
    writeJson(dir, join(".crewhaus", "retention.json"), { pins: [SESS] });
    expect(await evidence()).toEqual({ status: "available" });
  });

  test("wiki: articles, versions, status and who wrote the current one", async () => {
    const dir = tempDir();
    await seedHarness(dir);
    expect(await rows(dir, "wiki")).toEqual([
      "wiki~bot~-~billing-faq | live | published | spec | operator | document | not-recorded | Billing FAQ",
      "wiki~bot~-~old-news | archived | archived | spec | unknown | unknown | not-recorded | Old news",
    ]);
    const item = (await readItem(reader(dir), "wiki~bot~-~billing-faq"))?.item;
    expect(item).toMatchObject({
      version: 2,
      versions: 2,
      confidence: 0.5,
      verified: false,
      tags: ["billing"],
      origin: { sources: ["https://example.com/policy"] },
    });
  });

  test("what was cleared and can't be put back is not offered, and the reason is said", async () => {
    const restore = async (spoil: (dir: string, stamp: string) => Promise<unknown>) => {
      const dir = tempDir();
      const { trash } = await seedHarness(dir);
      await spoil(dir, trash);
      return (await foldItems(readOf(dir))).items.find(
        ({ item }) => item.lifecycle === "deleted-restorable",
      )?.item.operations;
    };
    expect(
      await restore((dir) =>
        state(dir, { session: SESS }).writeFocus("written in its place since"),
      ),
    ).toEqual([
      {
        op: "restore",
        supported: false,
        cliTwin: null,
        reason: expect.stringContaining("Clear that first"),
      },
    ]);
    expect(
      await restore(async (dir, stamp) =>
        write(dir, join(".crewhaus", "trash", stamp, "notes.txt"), "x"),
      ),
    ).toEqual([
      {
        op: "restore",
        supported: false,
        cliTwin: null,
        reason: expect.stringContaining("something besides"),
      },
    ]);
    // What an operating system leaves there is in nobody's way.
    expect(
      await restore(async (dir, stamp) =>
        write(dir, join(".crewhaus", "trash", stamp, ".DS_Store"), "x"),
      ),
    ).toMatchObject([{ op: "restore", supported: true }]);
  });

  test("working memory: the spec's, a conversation's, and what can be put back from the trash", async () => {
    const dir = tempDir();
    const ids = await seedHarness(dir);
    expect(await rows(dir, "working", { plan: ids.plan })).toEqual([
      "focus~bot~-~focus | live | - | spec | agent | unknown | not-recorded | Focus",
      expect.stringMatching(
        new RegExp(
          `^focus~bot~s\\.${SESS}~focus@[0-9a-f]{12} \\| deleted-restorable \\| - \\| session \\| unknown \\| unknown \\| not-recorded \\| Cleared focus$`,
        ),
      ),
      `focus~bot~s.${OTHER_SESS}~focus | live | - | session | agent | unknown | not-recorded | Focus`,
      "goals~bot~-~goal-0001 | live | open | spec | agent | unknown | not-recorded | Report sent",
      "plans~bot~-~<plan> | live | 0 of 2 proven | spec | agent | unknown | not-recorded | Migrate invoices",
      "requirements~bot~-~REQ-001 | live | open | spec | extractor | conversation | available | send it every Friday",
    ] as string[]);
    const trashed = (await foldItems(readOf(dir))).items.find(
      ({ item }) => item.lifecycle === "deleted-restorable",
    );
    expect(trashed?.item.expiresAt).toBe("2026-11-08T00:00:00.000Z");
    expect(trashed?.item.operations).toEqual([
      { op: "restore", supported: true, cliTwin: `crewhaus state restore --trash ${ids.trash}` },
    ]);
  });

  test("sessions, lessons, suggestions, documents and datasets", async () => {
    const dir = tempDir();
    const ids = await seedHarness(dir);
    expect(await rows(dir, "sessions")).toEqual([
      `sessions~-~-~${SESS} | live | - | spec | extractor | conversation | available | Conversation of 2026-10-20`,
    ]);
    expect(
      (await rows(dir, "lessons")).map((r) => r.replace(/l[0-9a-f]{16}/, "<l>")).sort(),
    ).toEqual(
      [
        "lessons~-~-~<l> | live | active | spec | extractor | feedback | available | Confirm the currency before quoting",
        "lessons~-~-~<l> | live | active | spec | extractor | tool-result | not-recorded | Watch out: the mail tool times out.",
        "lessons~-~-~<l> | retired | retired | spec | extractor | feedback | not-recorded | Retired lesson",
      ].sort(),
    );
    expect(
      (await rows(dir, "suggestions")).map((r) => r.replace(/d\.[0-9a-f]{16}/, "<d>")),
    ).toEqual([
      "suggestions~-~-~w.support-draft | live | proposal | spec | extractor | conversation | not-recorded | Drafted spec: support-draft",
      'suggestions~bot~-~<d> | live | proposal | spec | extractor | conversation | not-recorded | promotion candidate: "Refunds over 500 need a manager" corroborated across 2 se…',
    ]);
    expect(await rows(dir, "documents")).toEqual([
      "documents~-~-~a1b2c3d4e5f6 | live | indexed | spec | operator | document | not-recorded | docs/billing.md",
    ]);
    expect(await rows(dir, "datasets")).toEqual([
      "datasets~-~-~golden | live | v10 | spec | unknown | unknown | not-recorded | golden",
    ]);
    const { notes } = await foldItems(readOf(dir));
    expect(notes).toEqual([
      {
        code: "document-source-failed",
        store: "documents",
        count: 1,
        message: "A document source could not be read.",
      },
    ]);
    expect(ids.plan).toBe("plan-0001");
  });

  test("a customer's stores are theirs: their partition, and in no fleet answer", async () => {
    const dir = tempDir();
    const fact = await seedTenant(dir);
    const { items } = await foldItems(readOf(dir));
    expect(items.map(({ item }) => row(item, { fact }))).toEqual([
      `facts~bot~t.acme~<fact> | live | - | tenant | unknown | unknown | not-recorded | ${marker("tenant")} pays by invoice`,
      "focus~bot~t.acme~focus | live | - | tenant | agent | unknown | not-recorded | Focus",
      `wiki~bot~t.acme~account | live | published | tenant | unknown | unknown | not-recorded | Account of ${marker("tenant")}`,
    ]);
    expect(items.every(({ fleet }) => !fleet)).toBe(true);
    expect(items.flatMap(({ item }) => item.operations).some((op) => op.supported)).toBe(false);
  });

  test("a customer's session summaries and consolidation findings are theirs too", async () => {
    const dir = tempDir();
    const fact = await seedTenant(dir);
    const base = join(".crewhaus", "tenants", "acme");
    writeJson(dir, join(base, "sessions-index", `${OTHER_SESS}.json`), {
      schemaVersion: 1,
      sessionId: OTHER_SESS,
      outcome: `${marker("tenant")} renewed.`,
      summarizedAt: "2026-10-21T00:00:00.000Z",
    });
    writeJson(dir, join(base, "dream", "bot", "idempotency.json"), {
      version: 1,
      records: {
        newest: {
          completedAt: "2026-10-22T00:00:00.000Z",
          result: {
            phase1: { findings: [`promotion candidate: "pays by invoice" corroborated (${fact})`] },
          },
        },
      },
    });
    const sessions = await foldItems(readOf(dir));
    const theirs = sessions.items.filter(({ item }) =>
      ["sessions", "suggestions"].includes(item.ref.store),
    );
    expect(theirs.map(({ item }) => row(item).replace(/d\.[0-9a-f]{16}/, "<d>")).sort()).toEqual([
      `sessions~-~t.acme~${OTHER_SESS} | live | - | tenant | extractor | conversation | evicted | Conversation of 2026-10-21`,
      `suggestions~bot~t.acme~<d> | live | proposal | tenant | extractor | conversation | not-recorded | promotion candidate: "pays by invoice" corroborated (${fact})`,
    ]);
    expect(theirs.every(({ fleet, record }) => !fleet && record === undefined)).toBe(true);
    // Marked personal, the customer's fact takes its finding with it.
    await memories(dir, "bot", base).annotate(fact, { category: "person" });
    const after = await foldItems(readOf(dir));
    expect(after.items.some(({ item }) => item.ref.store === "suggestions")).toBe(false);
  });

  test("a summary is left out with the conversation that started it, as it says itself", async () => {
    const dir = tempDir();
    const [run, child, grand, other, earlier, two, plain, lost] = Array.from({ length: 8 }, () =>
      mintRunId(),
    );
    const id = (n: number) => `sess_00000000000001e${n}`;
    const more = (n: number) => `sess_00000000000001f${n}`;
    const runs: Readonly<Record<string, unknown>> = {
      // Read before the one that says who started its own starter.
      [id(0)]: [{ run: mintRunId(), parent: grand }],
      [id(1)]: [{ run }],
      [id(2)]: [{ run: child, parent: run }],
      [id(3)]: "x",
      [id(4)]: [{ run: other, parent: earlier }],
      [id(5)]: undefined,
      [id(6)]: [{ run: grand, parent: child }],
      [id(7)]: [{ run: mintRunId(), parent: "" }],
      [id(8)]: [{ run: mintRunId(), parent: "fedrun_abc1" }],
      [more(0)]: [{ run: earlier }],
      // The first run of one was started by a run that used notes, the second by another: what
      // the second started has read what the first left.
      [more(1)]: [
        { run: mintRunId(), parent: run },
        { run: two, parent: plain },
      ],
      [more(2)]: [{ run: mintRunId(), parent: two }],
      [more(3)]: [{ run: plain }],
      // Not all of its runs could be read, and the one that could started another.
      [more(4)]: [{ run: lost }, { run: "" }],
      [more(5)]: [{ run: mintRunId(), parent: lost }],
    };
    // Its file has one conversation's name, and it says another's.
    const odd = "sess_00000000000001ea";
    writeJson(dir, join(".crewhaus", "sessions-index", `${odd}.json`), {
      sessionId: SESS,
      outcome: "done",
    });
    // And one that says another is filed under the name of the one that used notes.
    writeJson(dir, join(".crewhaus", "sessions-index", `${SESS}.json`), {
      sessionId: more(9),
      outcome: "done",
    });
    const all = [...Object.keys(runs), odd, SESS].sort();
    for (const [session, said] of Object.entries(runs)) {
      const summary = { sessionId: session, outcome: "done", ...(said ? { runs: said } : {}) };
      writeJson(dir, join(".crewhaus", "sessions-index", `${session}.json`), summary);
    }
    const listed = async () => {
      const { items } = await foldItems(readOf(dir));
      const list = await readItems({ ...reader(dir), limit: 500 });
      const ids = items.map(({ item }) => item.ref.localId).sort();
      expect(list.items.map((item) => item.ref.localId).sort()).toEqual(ids);
      return ids;
    };
    expect(await listed()).toEqual(all);
    // A customer's summary says it of a conversation too.
    const customer = { sessionId: id(9), outcome: "done", runs: [{ run: other, parent: child }] };
    const theirs = join(".crewhaus", "tenants", "acme", "sessions-index");
    const row = { at: NOW.toISOString(), session: SESS, run, grant: mintId("pgr"), rev: 1 };
    const why = { slot: "asker", purpose: "support", domains: ["work"], claims: 1 };
    expect(
      await appendTouchedRow(
        dir,
        { ...row, ...why },
        { sessionRoot: join(dir, ".crewhaus", "sessions") },
      ),
    ).toBe(true);
    const left = [id(4), id(5), more(0), more(3)];
    expect(await listed()).toEqual(left);
    writeJson(dir, join(theirs, `${id(9)}.json`), customer);
    expect(await listed()).toEqual([id(5), more(0), more(3)]);
    rmSync(join(dir, theirs), { recursive: true });
    // Beside those that can't be read whole, one started by a run that none names.
    rmSync(join(dir, ".crewhaus", "sessions-index", `${more(0)}.json`));
    expect(await listed()).toEqual([id(5), more(3)]);
    for (const each of [id(3), more(4), more(5)]) {
      rmSync(join(dir, ".crewhaus", "sessions-index", `${each}.json`));
    }
    expect(await listed()).toEqual([id(4), id(5), more(3)]);
    writeFileSync(join(dir, ".crewhaus", "sessions-index", `${more(0)}.json`), "{");
    expect(await listed()).toEqual([id(5), more(3)]);
    const home = tempDir();
    const built = await buildShard({ hangarRoot: home, hrn: HRN, harnessDir: dir, now });
    expect(built.ok).toBe(true);
    const indexed = all.filter((each) => holding(home, each).length > 0);
    expect(indexed).toEqual([id(5), more(3)]);
    // A log that can't say who ran in it leaves the others as they are.
    const log = join(dir, ".crewhaus", "sessions", `${more(9)}.jsonl`);
    writeFileSync(log, '{"kind":"run_stamp\n');
    expect(await listed()).toEqual([id(5), more(3)]);
  });

  test("a customer's conversation keeps working memory of its own: it is not listed, and the list says so", async () => {
    const dir = tempDir();
    await seedTenant(dir);
    const base = join(".crewhaus", "tenants", "acme");
    await state(dir, { base, session: OTHER_SESS }).writeFocus("their own focus");
    const fold = await foldItems(readOf(dir));
    expect(fold.items.some(({ item }) => item.title.includes("their own"))).toBe(false);
    expect(fold.notes).toEqual([
      {
        code: "not-listed",
        store: "plans",
        count: 1,
        message:
          "A customer's conversation keeps working memory of its own, which isn't listed here.",
      },
    ]);
  });

  test("an older tree with no spec directory is read, and left out where a spec has one", async () => {
    const dir = tempDir();
    await seedHarness(dir);
    const flat = tempDir();
    mkdirSync(join(flat, ".crewhaus"), { recursive: true });
    renameSync(join(dir, ".crewhaus", "wiki", "bot"), join(flat, ".crewhaus", "wiki"));
    renameSync(join(dir, ".crewhaus", "state", "bot"), join(flat, ".crewhaus", "state"));
    const { items } = await foldItems(readOf(flat));
    expect(items.map(({ item }) => item.id)).toEqual([
      "focus~-~-~focus",
      `focus~-~s.${OTHER_SESS}~focus`,
      "goals~-~-~goal-0001",
      "plans~-~-~plan-0001",
      "requirements~-~-~REQ-001",
      "wiki~-~-~billing-faq",
      "wiki~-~-~old-news",
    ]);
    await wiki(flat).write({ slug: "new", title: "New", body: "x" });
    const ids = (await foldItems(readOf(flat))).items.map(({ item }) => item.id);
    expect(ids.filter((id) => id.startsWith("wiki~"))).toEqual(["wiki~bot~-~new"]);
  });

  test("Thredz rows come through the client, each in its own identity and space", async () => {
    const dir = tempDir();
    const thredz: ThredzSource = {
      state: "live",
      list: async () => ({
        wiki: [{ id: "665f1c2e9b1d4a0012abcdef", title: "Pricing", space: "sales", version: 3 }],
        records: [{ id: "665f1c2e9b1d4a0012abcde0", title: "Acme", role: "writer" }],
        tasks: [{ id: "665f1c2e9b1d4a0012abcde1", title: "Call back" }],
      }),
    };
    const { items } = await foldItems(readOf(dir, { thredz }));
    expect(items.map(({ item }) => `${item.id} ${item.ref.backend} ${item.author.kind}`)).toEqual([
      "records~-~r.writer~665f1c2e9b1d4a0012abcde0 thredz upstream",
      "tasks~-~c~665f1c2e9b1d4a0012abcde1 thredz upstream",
      "wiki~-~c.sales~665f1c2e9b1d4a0012abcdef thredz upstream",
    ]);
    // What Thredz listed under a name no item can have is said, with how many.
    const long: ThredzSource = {
      state: "live",
      list: async () => ({ wiki: [{ id: "one", title: "One" }], unaddressable: 2 }),
    };
    const some = await foldItems(readOf(dir, { thredz: long }));
    expect(some.items).toHaveLength(1);
    expect(some.notes).toEqual([
      expect.objectContaining({ code: "unaddressable", count: 2, store: "thredz" }),
    ]);
    const broken: ThredzSource = {
      state: "live",
      list: async () => Promise.reject(new Error("x")),
    };
    const down = await foldItems(readOf(dir, { thredz: broken }));
    expect(down.items).toEqual([]);
    expect(down.notes.map((n) => n.code)).toEqual(["unreadable"]);
  });
});

describe("a list says what it could not list", () => {
  test("a name too long to address is counted, never silently dropped", async () => {
    const dir = tempDir();
    const spec = "s".repeat(120);
    await wiki(dir, spec).write({ slug: "a".repeat(100), title: "Long", body: "x" });
    await wiki(dir, spec).write({ slug: "short", title: "Short", body: "x" });
    const fold = await foldItems(readOf(dir));
    expect(fold.items.map(({ item }) => item.ref.localId)).toEqual(["short"]);
    expect(fold.notes).toEqual([
      {
        code: "unaddressable",
        store: "wiki",
        count: 1,
        message: "An item here has a name too long to address, so it is left out.",
      },
    ]);
  });

  test("customers kept outside the harness are reported, not read", async () => {
    const dir = tempDir();
    const outside = tempDir();
    await seedTenant(outside);
    const away = readOf(dir, { tenantsRoot: join(outside, ".crewhaus", "tenants") });
    const fold = await foldItems(away);
    expect(fold.items).toEqual([]);
    expect(fold.notes.some((n) => n.code === "customers-outside")).toBe(true);
  });

  test("a store that leads out of the harness is not read, per file or per directory", async () => {
    const dir = tempDir();
    const outside = tempDir();
    await seedHarness(outside);
    mkdirSync(join(dir, ".crewhaus", "memories"), { recursive: true });
    symlinkSync(
      join(outside, ".crewhaus", "memories", "bot.jsonl"),
      join(dir, ".crewhaus", "memories", "bot.jsonl"),
    );
    for (const name of ["wiki", "state", "sessions-index", "datasets", "lessons"]) {
      symlinkSync(join(outside, ".crewhaus", name), join(dir, ".crewhaus", name));
    }
    symlinkSync(join(outside, "LESSONS.md"), join(dir, "LESSONS.md"));
    const fold = await foldItems(readOf(dir));
    expect(fold.items).toEqual([]);
    expect(fold.notes.map((n) => n.code)).toContain("outside-harness");
  });

  test("a link at a file's name is not followed, even to a file inside the harness", async () => {
    const dir = tempDir();
    await seedHarness(dir);
    for (const rel of [
      "LESSONS.md",
      join(".crewhaus", "run", "knowledge", "corpus.json"),
      join(".crewhaus", "sessions-index", `${SESS}.json`),
      join(".crewhaus", "memories", "bot.jsonl"),
    ]) {
      renameSync(join(dir, rel), join(dir, `${rel}.moved`));
      symlinkSync(join(dir, `${rel}.moved`), join(dir, rel));
    }
    const fold = await foldItems(readOf(dir));
    const stores = new Set(fold.items.map(({ item }) => item.ref.store));
    for (const store of ["documents", "sessions"] as const) {
      expect(`${store}: ${stores.has(store)}`).toBe(`${store}: false`);
    }
    const text = JSON.stringify(fold.items.filter(({ item }) => item.ref.store !== "suggestions"));
    for (const said of ["Refunds over 500", "Confirm the currency"]) {
      expect(`${said}: ${text.includes(said)}`).toBe(`${said}: false`);
    }
    expect(stores.has("wiki")).toBe(true);
    // What the link points at is not read, so a change there is no change to the store.
    const before = sourceMarks(readOf(dir));
    write(dir, "LESSONS.md.moved", "# LESSONS\n");
    write(dir, join(".crewhaus", "run", "knowledge", "corpus.json.moved"), "{}\n");
    expect(sourceMarks(readOf(dir))).toEqual(before);
  });

  test("a document row that is not one is passed over, and the rows beside it are listed", async () => {
    const dir = tempDir();
    writeJson(dir, join(".crewhaus", "run", "knowledge", "corpus.json"), {
      v: 1,
      sources: [
        { label: "docs/a.md", status: "included", docs: [null, 7, { source: "a1b2c3d4e5f6" }] },
      ],
    });
    expect(await rows(dir, "documents")).toEqual([
      "documents~-~-~a1b2c3d4e5f6 | live | indexed | spec | operator | document | not-recorded | docs/a.md",
    ]);
  });

  test("one unreadable store never empties the rest", async () => {
    const dir = tempDir();
    await seedHarness(dir);
    write(dir, join(".crewhaus", "state", "bot", "goals.yaml"), "goals: [unclosed");
    write(dir, join(".crewhaus", "wiki", "bot", "articles", "broken.md"), "no frontmatter");
    const fold = await foldItems(readOf(dir));
    const stores = new Set(fold.items.map(({ item }) => item.ref.store));
    expect(stores.has("goals")).toBe(false);
    for (const store of ["facts", "wiki", "plans", "lessons"] as const) {
      expect(stores.has(store)).toBe(true);
    }
    expect(
      fold.notes
        .filter((n) => n.code === "unreadable")
        .map((n) => n.store)
        .sort(),
    ).toEqual(["goals", "wiki"]);
  });
});

describe("every item", () => {
  test("has an id that parses back to where it is, unique, and is read by its own adapter", async () => {
    const dir = tempDir();
    await seedHarness(dir);
    await seedTenant(dir);
    const { items } = await foldItems(readOf(dir));
    expect(items.length).toBeGreaterThan(20);
    expect(new Set(items.map(({ item }) => item.id)).size).toBe(items.length);
    for (const { item } of items) {
      const parts = parseKnowledgeId(item.id);
      if (parts === undefined) throw new Error(item.id);
      expect(isKnowledgeStore(parts.store)).toBe(true);
      expect(parts.localId).toBe(item.ref.localId);
      expect(adapterOf(parts)?.stores).toContain(item.ref.store);
    }
    const current = await currentItems(
      readOf(dir),
      items.map(({ item }) => item.id),
    );
    expect([...current.keys()].sort()).toEqual(items.map(({ item }) => item.id).sort());
    for (const { item } of items) expect(current.get(item.id)?.item).toEqual(item);
  });

  test("masks what looks like a credential in its title, preview and tags", async () => {
    const dir = tempDir();
    const leaked = ["sk", "live", "a1B2".repeat(6)].join("_");
    await memories(dir).remember(`the key is ${leaked}`, [leaked]);
    const [first] = (await foldItems(readOf(dir))).items;
    expect(JSON.stringify(first?.item)).not.toContain(leaked);
    expect(first?.item.title).toContain("***");
    expect(first?.item.title.length).toBeLessThanOrEqual(80);
    expect(isMemoryEntryId(first?.item.ref.localId ?? "")).toBe(true);
  });

  test("a preview is at most 280 characters and a title 80", async () => {
    const dir = tempDir();
    await wiki(dir).write({ slug: "long", title: "t".repeat(200), body: "word ".repeat(400) });
    const [first] = (await foldItems(readOf(dir))).items;
    expect([...(first?.item.preview ?? "")].length).toBeLessThanOrEqual(280);
    expect([...(first?.item.title ?? "")].length).toBeLessThanOrEqual(80);
  });
});

describe("history", () => {
  test("a fact's chain, oldest first, with what was said, when it was replaced and when it was archived", async () => {
    const dir = tempDir();
    const ids = await seedHarness(dir);
    const history = await readHistory(reader(dir), `facts~bot~-~${ids.right}`);
    expect(history.map((h) => [h.what, h.id, h.body ?? h.reason ?? ""])).toEqual([
      ["created", `facts~bot~-~${ids.wrong}`, "The office opens at 8"],
      ["superseded", `facts~bot~-~${ids.wrong}`, "checked the door"],
      ["archived", `facts~bot~-~${ids.wrong}`, ""],
      ["corrected", `facts~bot~-~${ids.right}`, "The office opens at 9"],
    ]);
  });

  test("an article's versions, with their authors", async () => {
    const dir = tempDir();
    await seedHarness(dir);
    const history = await readHistory(reader(dir), "wiki~bot~-~billing-faq");
    expect(history.map((h) => [h.version, h.author?.kind, h.body])).toEqual([
      [1, "agent", "Refund windows are thirty days long."],
      [2, "operator", "Refund windows are forty days long."],
    ]);
  });

  test("a reader who may not read content gets none of it", async () => {
    const dir = tempDir();
    const ids = await seedHarness(dir);
    for (const id of [`facts~bot~-~${ids.right}`, "wiki~bot~-~billing-faq"]) {
      expect((await readHistory(reader(dir), id)).length).toBeGreaterThan(1);
      expect(await readHistory({ ...reader(dir), canReadContent: false }, id)).toEqual([]);
    }
  });

  test("a personal fact has none: not by its own id, its handle or its correction's id", async () => {
    const dir = tempDir();
    const planted = marker("chain");
    const facts = memories(dir);
    const { id: first } = await facts.remember(`${planted} likes mornings`);
    const { successor } = await facts.supersede(first, `${planted} likes evenings`, {
      reason: "asked",
    });
    const { id: other } = await facts.remember("The office opens at 9");
    // The mark is on the correction alone; what it corrected says the same of the same person.
    await facts.annotate(successor.id, { category: "person" });
    await ensureDigestKey(dir);
    const handles = (await foldItems(readOf(dir))).items
      .filter(({ item }) => item.category === "person")
      .map(({ item }) => item.id);
    expect(handles.length).toBe(2);
    for (const id of [first, successor.id].map((raw) => `facts~bot~-~${raw}`)) {
      expect(await readHistory(reader(dir), id)).toEqual([]);
    }
    for (const id of handles) expect(await readHistory(reader(dir), id)).toEqual([]);
    expect((await readHistory(reader(dir), `facts~bot~-~${other}`)).length).toBe(1);
  });

  test("what was written in a conversation that used a person's profile is left out of it", async () => {
    const dir = tempDir();
    const planted = marker("profile");
    const facts = memories(dir);
    const { id: first } = await facts.remember(`${planted} pays late`, [], {
      provenance: { sessionId: SESS },
    });
    const { successor } = await facts.supersede(first, "Invoices are due in thirty days", {
      reason: "kept general",
      author: { kind: "operator", via: "cli" },
    });
    const articles = wiki(dir);
    await articles.write({
      slug: "terms",
      title: "Terms",
      body: `${planted} pays late`,
      createdBy: { sessionId: SESS },
    });
    await articles.write({
      slug: "terms",
      title: "Terms",
      body: "Thirty days.",
      expectedVersion: 1,
      author: { kind: "operator", via: "cli" },
    });
    const ids = [`facts~bot~-~${successor.id}`, "wiki~bot~-~terms"];
    for (const id of ids) {
      expect(JSON.stringify(await readHistory(reader(dir), id))).toContain(planted);
    }
    await touchedSession(dir, SESS);
    for (const id of ids) {
      const history = await readHistory(reader(dir), id);
      expect(history.length).toBe(1);
      expect(JSON.stringify(history)).not.toContain(planted);
    }
  });

  test("a fact of a conversation that only its saved summary ties to one that used a profile is listed without its words", async () => {
    const dir = tempDir();
    await ensureDigestKey(dir);
    const planted = marker("summary");
    const [run, kid] = [mintRunId(), mintRunId()];
    const provenance = { sessionId: OTHER_SESS };
    await memories(dir).remember(`${planted} pays late`, [], { provenance });
    /** Whether the row of each fact shows its words. */
    const facts = async () => {
      const { items } = await readItems({ ...reader(dir), limit: 50 });
      return items
        .filter(({ ref }) => ref.store === "facts")
        .map((item) => JSON.stringify(item).includes(planted));
    };
    const why = { slot: "asker", purpose: "support", domains: ["work"], claims: 1 };
    const row = { at: NOW.toISOString(), session: SESS, run, grant: mintId("pgr"), rev: 1 };
    const places = { sessionRoot: join(dir, ".crewhaus", "sessions") };
    expect(await appendTouchedRow(dir, { ...row, ...why }, places)).toBe(true);
    expect(await facts()).toEqual([true]);
    writeJson(dir, join(".crewhaus", "sessions-index", `${OTHER_SESS}.json`), {
      sessionId: OTHER_SESS,
      runs: [{ run: kid, parent: run }],
    });
    expect(await facts()).toEqual([false]);
  });

  test("a conversation started by a later run of a touched one's sub-agent is one, by the log that says who ran there", async () => {
    const dir = tempDir();
    const [later, next] = [mintRunId(), mintRunId()];
    const started = (childRunId: string) => ({
      kind: "sub_agent_start",
      payload: { childSessionId: GONE_SESS, childRunId },
    });
    const STARTER = "sess_00000000000001ab";
    const log = (session: string, line: unknown) =>
      write(dir, `.crewhaus/sessions/${session}.jsonl`, `${JSON.stringify(line)}\n`);
    log(SESS, started(mintRunId()));
    log(STARTER, started(later));
    log(OTHER_SESS, { kind: "run_stamp", payload: { run: next, parent: later } });
    const planted = marker("later");
    await ensureDigestKey(dir);
    await memories(dir).remember(`${planted} pays late`, [], {
      provenance: { sessionId: OTHER_SESS },
    });
    const listed = async () => JSON.stringify(await readItems({ ...reader(dir), limit: 50 }));
    expect(await listed()).toContain(planted);
    await touchedSession(dir, SESS);
    const { has } = readOf(dir).touchedSessions();
    expect([SESS, GONE_SESS, OTHER_SESS, STARTER].map(has)).toEqual([true, true, true, false]);
    expect(await listed()).not.toContain(planted);
  });

  test("which conversations used a profile is read where the harness keeps its session logs", async () => {
    const start = (child: string) =>
      `${JSON.stringify({ kind: "sub_agent_start", payload: { childSessionId: child } })}\n`;
    const answers = (dir: string) => {
      const { has, any } = readOf(dir).touchedSessions();
      return [[SESS, OTHER_SESS, GONE_SESS].map(has), any];
    };
    const dir = tempDir();
    write(dir, ".env", "CREWHAUS_SESSION_DIR=data/sessions\n");
    write(dir, `data/sessions/${SESS}.jsonl`, start(OTHER_SESS));
    expect(answers(dir)).toEqual([[false, false, false], false]);
    await touchedSession(dir, SESS);
    expect(answers(dir)).toEqual([[true, true, false], true]);
    // The logs a harness left in the usual folder are its own as well.
    write(dir, `.crewhaus/sessions/${SESS}.jsonl`, start(GONE_SESS));
    expect(answers(dir)).toEqual([[true, true, true], true]);
    // One left there that leads outside the harness, or can't be opened, may say anything.
    const usual = join(dir, ".crewhaus", "sessions");
    const away = join(tempDir(), "sessions");
    write(dir, `.crewhaus/sessions/${SESS}.jsonl`, "");
    expect(answers(dir)).toEqual([[true, true, false], true]);
    renameSync(usual, away);
    expect(answers(dir)).toEqual([[true, true, false], true]);
    symlinkSync(away, usual);
    expect(answers(dir)).toEqual([[true, true, true], true]);
    rmSync(usual);
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      mkdirSync(usual, { mode: 0o000 });
      expect(answers(dir)).toEqual([[true, true, true], true]);
      chmodSync(usual, 0o700);
    }
    // A folder outside the harness is not read: then any conversation may have used one. A
    // harness whose files name one marks its usual folder too, and that one is asked; behind
    // a link nothing is.
    const outside = tempDir();
    for (const how of ["linked", "named"] as const) {
      const far = tempDir();
      if (how === "linked") {
        mkdirSync(join(far, ".crewhaus"), { recursive: true });
        symlinkSync(outside, join(far, ".crewhaus", "sessions"));
      } else write(far, ".env", `CREWHAUS_SESSION_DIR=${outside}\n`);
      write(outside, `${OTHER_SESS}.jsonl`, '{"kind":"people_projected","payload":{}}\n');
      const untold = how === "linked";
      expect([how, answers(far)]).toEqual([how, [[untold, untold, untold], untold]]);
      await touchedSession(far, SESS);
      expect([how, answers(far)]).toEqual([how, [[true, true, true], true]]);
    }
  });

  test("a rollback is offered to the newest version that was not written with a profile", async () => {
    const dir = tempDir();
    const articles = wiki(dir);
    const id = "wiki~bot~-~terms";
    const write = (body: string, expectedVersion: number, session?: string) =>
      articles.write({
        slug: "terms",
        title: "Terms",
        body,
        ...(expectedVersion > 0 ? { expectedVersion } : {}),
        ...(session !== undefined
          ? { createdBy: { sessionId: session } }
          : { author: { kind: "operator" as const, via: "cli" as const } }),
      });
    await write("Ten days.", 0);
    await write("Twenty days.", 1);
    await write("Pat pays late.", 2, SESS);
    await write("Thirty days.", 3);
    const offer = async () => {
      const item = (await readItem(reader(dir), id))?.item;
      return item?.operations.find(({ op }) => op === "rollback");
    };
    expect((await offer())?.cliTwin).toContain("--to 3 ");
    await touchedSession(dir, SESS);
    expect((await offer())?.cliTwin).toContain("--to 2 ");
  });

  test("a version that names no conversation that wrote it counts as written with one, where one was used", async () => {
    for (const writer of [
      "createdBy:\n  sessionId: 7",
      "createdBy:",
      "createdBy:\n  sessionId: x",
    ]) {
      const dir = tempDir();
      const articles = wiki(dir);
      const id = "wiki~bot~-~terms";
      const planted = marker("lost");
      await articles.write({
        slug: "terms",
        title: "Terms",
        body: `${planted} pays late`,
        createdBy: { sessionId: SESS },
      });
      const current = join(articles.path(), "articles", "terms.md");
      const text = readFileSync(current, "utf8");
      writeFileSync(current, text.replace(`createdBy:\n  sessionId: ${SESS}`, writer));
      expect(readFileSync(current, "utf8")).not.toBe(text);
      const seen = async () => JSON.stringify(await readItem(reader(dir), id));
      expect([writer, (await seen()).includes(planted)]).toEqual([writer, true]);
      // Written over once: the version before still says that a conversation wrote it.
      const later = async () => {
        await articles.write({
          slug: "terms",
          title: "Terms",
          body: "Thirty days.",
          expectedVersion: 1,
          author: { kind: "operator", via: "cli" },
        });
      };
      const look = async () => {
        const item = (await readItem(reader(dir), id))?.item;
        const offered = item?.operations.find(({ op }) => op === "rollback")?.supported;
        return [offered, (await readHistory(reader(dir), id)).map(({ version }) => version)];
      };
      const other = tempDir();
      cpSync(dir, other, { recursive: true });
      await touchedSession(other, OTHER_SESS);
      const there = JSON.stringify(await readItems({ ...reader(other), limit: 50 }));
      expect([writer, there.includes(planted)]).toEqual([writer, false]);
      await later();
      expect([writer, await look()]).toEqual([writer, [true, [1, 2]]]);
      await touchedSession(dir, OTHER_SESS);
      expect([writer, await look()]).toEqual([writer, [false, [2]]]);
    }
  });

  test("a store that keeps none answers none", async () => {
    const dir = tempDir();
    await seedHarness(dir);
    for (const id of ["goals~bot~-~goal-0001", `sessions~-~-~${SESS}`, "not an id"]) {
      expect(await readHistory(reader(dir), id)).toEqual([]);
    }
  });
});

describe("a row of personal data answers by its handle only", () => {
  test("its own id is an id nothing here has, and its handle shows no text to anyone", async () => {
    const dir = tempDir();
    const planted = marker("person");
    const { id } = await memories(dir).remember(`${planted} likes calls at noon`, [planted], {
      provenance: { sessionId: SESS },
    });
    const raw = `facts~bot~-~${id}`;
    expect((await readItem(reader(dir), raw))?.body).toContain(planted);
    await memories(dir).annotate(id, { category: "person" });
    await ensureDigestKey(dir);
    const [row] = (await foldItems(readOf(dir))).items;
    const handle = row?.item.id ?? "";
    expect(handle).not.toBe(raw);
    for (const canReadContent of [true, false]) {
      const read = { ...reader(dir), canReadContent };
      expect(await readItem(read, raw)).toBeUndefined();
      expect(await readItem(read, "facts~bot~-~mem_ffffffffffffffff")).toBeUndefined();
      const item = await readItem(read, handle);
      expect(item?.item).toMatchObject({ id: handle, title: "Personal data", tags: [] });
      expect(item?.item.operations.map((op) => op.op)).toEqual(["erase"]);
      expect(whyOf(item as ReadItem).why).toBe(
        "This is personal data, so where it came from isn't shown.",
      );
      const text = JSON.stringify(item);
      for (const said of [planted, id, SESS]) expect(text).not.toContain(said);
    }
    expect([...(await currentItems(readOf(dir), [raw, handle])).keys()]).toEqual([handle]);
  });

  test("what a caller may not read by its id or its conversation has no text, history or list entry", async () => {
    const dir = tempDir();
    await seedHarness(dir);
    const asked: AskedItem[] = [];
    const id = "requirements~bot~-~REQ-001";
    const withheld = {
      ...reader(dir),
      allowItem: (item: AskedItem) => {
        asked.push(item);
        return item.session === undefined;
      },
    };
    expect((await readItem(reader(dir), id))?.text).toContain("every Friday");
    expect(await readItem(withheld, id)).toBeUndefined();
    expect(await readHistory(withheld, id)).toEqual([]);
    // The check is given the conversation that asked for it, which its id does not name.
    expect(asked).toEqual([
      { id, session: SESS },
      { id, session: SESS },
    ]);
    const article = "wiki~bot~-~billing-faq";
    expect((await readHistory(reader(dir), article)).length).toBeGreaterThan(0);
    const none = { ...reader(dir), allowItem: () => false };
    expect(await readHistory(none, article)).toEqual([]);
    expect(await readItem(none, article)).toBeUndefined();
  });

  test("without content permission an item has its name and no text, and a fact is not there", async () => {
    const dir = tempDir();
    const ids = await seedHarness(dir);
    const named = { ...reader(dir), canReadContent: false };
    const article = await readItem(named, "wiki~bot~-~billing-faq");
    expect(article?.item.title).toBe("Billing FAQ");
    expect([article?.text, article?.body, article?.item.preview]).toEqual([
      "",
      undefined,
      undefined,
    ]);
    expect(JSON.stringify(article)).not.toContain("forty days");
    expect(await readItem(named, `facts~bot~-~${ids.refunds}`)).toBeUndefined();
  });
});

describe("a changed store is noticed by its own adapter alone", () => {
  test("Thredz by the stamp its rows were read at, and only by a reader that has one", () => {
    const dir = tempDir();
    const source = (mark?: string): ThredzSource => ({
      state: "cached",
      ...(mark !== undefined ? { mark } : {}),
      list: async () => ({}),
    });
    const before = sourceMarks(readOf(dir, { thredz: source("one") }));
    const changed = (over: Parameters<typeof readOf>[1]) => [
      ...changedAdapters(before, readOf(dir, over)),
    ];
    expect(changed({ thredz: source("one") })).toEqual([]);
    expect(changed({ thredz: source("two") })).toEqual(["thredz"]);
    expect(changed({ thredz: source() })).toEqual([]);
    expect(changed({})).toEqual([]);
  });

  const edits: readonly (readonly [
    string,
    (dir: string, ids: Awaited<ReturnType<typeof seedHarness>>) => Promise<unknown> | unknown,
  ])[] = [
    ["facts", (dir) => memories(dir).remember("one more")],
    ["wiki", (dir) => wiki(dir).setSignals("old-news", { verified: true })],
    ["working", (dir) => state(dir).writeGoal({ title: "another" })],
    ["working", (dir) => state(dir, { session: OTHER_SESS }).writeFocus("changed")],
    [
      "sessions",
      (dir) => writeJson(dir, join(".crewhaus", "sessions-index", `${GONE_SESS}.json`), {}),
    ],
    ["lessons", (dir) => write(dir, "LESSONS.md", "# changed\n")],
    [
      "suggestions",
      (dir) => write(dir, join(".crewhaus", "watchme", "synthesized", "b.yaml"), "x"),
    ],
    [
      "documents",
      (dir) => writeJson(dir, join(".crewhaus", "run", "knowledge", "corpus.json"), {}),
    ],
    ["datasets", (dir) => writeJson(dir, join(".crewhaus", "datasets", "golden", "v11.json"), {})],
  ];
  for (const [adapter, edit] of edits) {
    test(adapter, async () => {
      const dir = tempDir();
      const ids = await seedHarness(dir);
      const before = sourceMarks(readOf(dir));
      expect([...changedAdapters(before, readOf(dir))]).toEqual([]);
      await edit(dir, ids);
      expect([...changedAdapters(before, readOf(dir))]).toEqual([adapter]);
    });
  }
});
