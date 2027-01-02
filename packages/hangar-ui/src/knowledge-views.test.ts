/**
 * The Knowledge pages and the inspector's views of an item, over a page double and a Home that
 * answers by the contract's own paths: what each asks for and with what, that a search is in no
 * address, that a filter Home does not know is never sent, that a next page is added and not
 * put in the place of the first, and that nothing is redrawn under a reader.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import * as router from "../assets/js/router.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { resetDiscovery } from "../assets/js/v1.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { UNSEEN, tellChange } from "../assets/js/views/knowledge-dialogs.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { mountKnowledgeTab } from "../assets/js/views/knowledge-inspect.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { knowledgeKey, renderKnowledgeItems } from "../assets/js/views/knowledge-items.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { forgetSearches, renderKnowledgeSearch } from "../assets/js/views/knowledge-search.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { renderKnowledgeSummary } from "../assets/js/views/knowledge-summary.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { renderKnowledgeUsage } from "../assets/js/views/knowledge-usage.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { renderKnowledgeWiki } from "../assets/js/views/knowledge-wiki.js";
import {
  FakeNode,
  clearFakeDom,
  fakeBody,
  fakeDocument,
  installFakeDom,
  said,
  settled,
  under,
} from "./__test__/fake-dom";
import { type HomeCall, changed, installFakeHome, refused } from "./__test__/fake-home";

const HRN = "hrn_0123456789abcdef";
const BASE = `#/h/${HRN}/knowledge`;
type Over = Record<string, unknown>;

const mem = (n: number) => `facts~bot~-~mem_${String(n).padStart(16, "0")}`;
const fact = (n: number, over: Over = {}) => ({
  id: mem(n),
  ref: { store: "facts", backend: "local", spec: "bot", localId: mem(n).split("~")[3] },
  title: `Fact ${n}`,
  scope: { kind: "spec" },
  lifecycle: "live",
  author: { kind: "extractor" },
  origin: { kind: "conversation", session: "sess_0123456789abcdef" },
  evidence: { status: "available" },
  tags: [],
  usage: { runs: 0, recorded: false },
  operations: [],
  freshness: { asOf: "2026-12-20T00:00:00.000Z", stale: false },
  ...over,
});
const article = (slug: string, over: Over = {}) =>
  fact(0, {
    id: `wiki~bot~-~${slug}`,
    ref: { store: "wiki", backend: "local", spec: "bot", localId: slug },
    title: `Article ${slug}`,
    status: "published",
    version: 2,
    ...over,
  });
const list = (items: unknown[], over: Over = {}) => ({
  body: {
    items,
    snapshotAt: "one",
    total: items.length,
    stores: { facts: items.length },
    freshness: { asOf: new Date().toISOString(), from: "index" },
    notes: [],
    ...over,
  },
});
const ME = {
  body: { principal: { id: "prn_1" }, can: { "h.read.content": true, "h.memory.write": true } },
};

let restoreDom: () => void;
let home: ReturnType<typeof installFakeHome>;
let location: { hash: string; origin: string };
const stored: string[] = [];

beforeAll(() => {
  const storage = {
    getItem: () => null,
    setItem: (key: string, value: string) => void stored.push(`${key}=${value}`),
    removeItem: () => undefined,
  };
  location = { hash: "#/", origin: "http://home.test" };
  restoreDom = installFakeDom({
    window: { location, innerHeight: 800 },
    sessionStorage: storage,
    localStorage: storage,
  });
});
afterAll(() => restoreDom());
let leaving: AbortController;
beforeEach(() => {
  clearFakeDom();
  stored.length = 0;
  resetDiscovery();
  forgetSearches();
  leaving = new AbortController();
  home = installFakeHome({ "me.get": () => ME });
});
afterEach(() => {
  leaving.abort();
  home.restore();
});

/** Draw a page at an address, as the shell does; `setQuery` writes the address as it does. */
async function open(render: (root: unknown, ctx: unknown) => Promise<unknown>, hash: string) {
  location.hash = hash;
  const root = fakeBody.appendChild(new FakeNode("div"));
  const moves: string[] = [];
  await render(root, {
    id: HRN,
    route: router.parseRoute(hash),
    detail: { entry: { specName: "registered" }, inventory: { specName: "bot" } },
    signal: leaving.signal,
    setQuery: (pairs: [string, string][]) => {
      location.hash = router.withQuery(location.hash, pairs);
      moves.push(location.hash);
    },
  });
  await settled();
  const all = (tag: string) => under(root).filter((n) => n.tag === tag);
  return {
    root,
    moves,
    all,
    text: () => root.textContent,
    links: () => all("a").map((n) => [n.textContent, n.attrs["href"]]),
    link: (words: string) => all("a").find((n) => n.textContent === words),
    button: (words: string) => {
      const found = all("button").find((n) => n.textContent.startsWith(words));
      if (found === undefined) {
        throw new Error(`no "${words}" among ${all("button").map((n) => n.textContent)}`);
      }
      return found;
    },
  };
}
const press = async (node: FakeNode) => {
  node.focus();
  node.click();
  await settled();
};
const heard = async (words: string) => {
  for (let i = 0; i < 200 && !said.some((line) => line.includes(words)); i++) await Bun.sleep(5);
  expect(said.join(" | ")).toContain(words);
};

const STARTS_AGAIN = "The list changed, so it starts again.";
const NOT_UPDATED = "This page could not be updated. Reload it to see what changed.";

describe("Memory", () => {
  const items = () =>
    home.of("knowledge.items.list").filter((call) => call.query["status"] !== "deleted-restorable");
  const rows = (page: Awaited<ReturnType<typeof open>>) =>
    page.all("li").filter((n) => n.dataset["item"] !== undefined);

  test("asks for what the address says, and never sends a filter no list has", async () => {
    home.answers["knowledge.items.list"] = () => list([fact(1)]);
    await open(renderKnowledgeItems, `${BASE}/memory?type=wiki&status=archived&tag=billing`);
    expect(items()[0]).toMatchObject({
      params: { h: HRN },
      query: { type: "wiki", status: "archived", tag: "billing", limit: "50" },
    });
    home.calls.length = 0;
    await open(renderKnowledgeItems, `${BASE}/memory?type=nonsense&scope=moon&extra=1`);
    expect(items()[0]?.query).toEqual({ status: "live", limit: "50" });
  });

  test("a row says what it is, its state, where it came from, and that its use is not recorded", async () => {
    home.answers["knowledge.items.list"] = () =>
      list([
        fact(1, { supersededBy: mem(2), lifecycle: "superseded" }),
        fact(3, { category: "person", confidence: 0.7 }),
      ]);
    const page = await open(renderKnowledgeItems, `${BASE}/memory?status=all`);
    const [first, second] = rows(page).map((n) => n.textContent);
    expect(first).toContain("Fact");
    expect(first).toContain("Replaced");
    expect(first).toContain("from a conversation · use not recorded");
    expect(second).toContain("Personal data");
    expect(second).not.toContain("confidence");
    expect(page.link("Fact 1")?.attrs["href"]).toBe(
      `${BASE}/memory?status=all&inspect=${encodeURIComponent(`${HRN}/knowledge/${mem(1)}`)}`,
    );
    expect(page.link("Replaced by another fact")?.attrs["href"]).toContain(
      encodeURIComponent(mem(2)),
    );
  });

  test("a next page is added under the first, with focus on its first row, and counted once", async () => {
    home.answers["knowledge.items.list"] = (call: HomeCall) =>
      call.query["status"] === "deleted-restorable"
        ? list([])
        : call.query["cursor"] === "c1"
          ? list([fact(3)], { total: 3 })
          : list([fact(1), fact(2)], { total: 3, next: "c1" });
    const page = await open(renderKnowledgeItems, `${BASE}/memory`);
    expect(rows(page)).toHaveLength(2);
    await press(page.button("Show more"));
    expect(rows(page).map((n) => n.dataset["item"])).toEqual([mem(1), mem(2), mem(3)]);
    expect(items()[1]?.query).toEqual({ status: "live", limit: "50", cursor: "c1" });
    expect(fakeDocument.activeElement.textContent).toBe("Fact 3");
    await heard("3 of 3 shown.");
    expect(page.all("button").some((n) => n.textContent === "Show more")).toBe(false);
  });

  test("a next page of a list that changed starts it again, and repeats no row", async () => {
    let changedSince = false;
    home.answers["knowledge.items.list"] = (call: HomeCall) =>
      call.query["status"] === "deleted-restorable"
        ? list([])
        : changedSince
          ? list([fact(9), fact(1)], { total: 2, snapshotAt: "two" })
          : list([fact(1), fact(2)], { total: 3, next: "c1" });
    const page = await open(renderKnowledgeItems, `${BASE}/memory`);
    changedSince = true;
    await press(page.button("Show more"));
    expect(rows(page).map((n) => n.dataset["item"])).toEqual([mem(9), mem(1)]);
    await heard("The list changed, so it starts again.");
  });

  test("and when it can't be read again it says so, and not that it started again", async () => {
    let gone = false;
    home.answers["knowledge.items.list"] = (call: HomeCall) =>
      call.query["status"] === "deleted-restorable"
        ? list([])
        : call.query["cursor"] === "c1"
          ? list([fact(9)], { snapshotAt: "two" })
          : gone
            ? refused(503, "unavailable", "Home is busy.")
            : list([fact(1)], { total: 2, next: "c1" });
    const page = await open(renderKnowledgeItems, `${BASE}/memory`);
    gone = true;
    await press(page.button("Show more"));
    expect(rows(page).map((n) => n.dataset["item"])).toEqual([mem(1)]);
    expect(page.text()).toContain(`The list changed. ${NOT_UPDATED}`);
    await Bun.sleep(100);
    expect(said).not.toContain(STARTS_AGAIN);
  });

  test("read again after a change, it is read as far as it was shown", async () => {
    home.answers["knowledge.items.list"] = (call: HomeCall) =>
      call.query["status"] === "deleted-restorable"
        ? list([])
        : call.query["cursor"] === "c1"
          ? list([fact(2)], { total: 2 })
          : list([fact(1)], { total: 2, next: "c1" });
    const page = await open(renderKnowledgeItems, `${BASE}/memory`);
    await press(page.button("Show more"));
    home.event("command.succeeded");
    await settled(30);
    expect(items().at(-1)?.query).toEqual({ status: "live", limit: "51" });
  });

  test("a row opens the inspector, an article's too", async () => {
    home.answers["knowledge.items.list"] = () => list([article("hours")]);
    const page = await open(renderKnowledgeItems, `${BASE}/memory`);
    expect(page.link("Article hours")?.attrs["href"]).toBe(
      `${BASE}/memory?inspect=${encodeURIComponent(`${HRN}/knowledge/wiki~bot~-~hours`)}`,
    );
  });

  test("a filter writes the address, draws the list once, and keeps the reader on it", async () => {
    home.answers["knowledge.items.list"] = (call: HomeCall) =>
      call.query["type"] === "plans" ? list([]) : list([fact(1)], { stores: { facts: 1 } });
    const page = await open(renderKnowledgeItems, `${BASE}/memory`);
    const type = page.all("select")[0] as FakeNode;
    expect(type.children.map((n) => n.textContent)).toContain("Facts (1)");
    home.calls.length = 0;
    type.focus();
    type.value = "facts";
    type.fire("change");
    await settled();
    expect(page.moves).toEqual([`${BASE}/memory?type=facts`]);
    expect(items()).toHaveLength(1);
    expect(fakeDocument.activeElement).toBe(type);
    await heard("1 item.");
    // Rows link over the page at its new address, so opening one redraws nothing.
    expect(page.link("Fact 1")?.attrs["href"]).toContain("memory?type=facts&inspect=");
  });

  test("a list its filters empty offers to clear them", async () => {
    home.answers["knowledge.items.list"] = (call: HomeCall) =>
      call.query["tag"] === "none"
        ? list([], { empty: { reason: "filtered", remedy: "Remove a filter to see more." } })
        : list([fact(1)]);
    const page = await open(renderKnowledgeItems, `${BASE}/memory?tag=none`);
    expect(page.text()).toContain("Your filters hide everything here.");
    await press(page.button("Clear filters"));
    expect(page.moves.at(-1)).toBe(`${BASE}/memory?status=all`);
    expect(rows(page)).toHaveLength(1);
  });

  test("a read that is newer and says the same draws nothing; a change is offered to a reader", async () => {
    let n = 1;
    home.answers["knowledge.items.list"] = (call: HomeCall) =>
      call.query["status"] === "deleted-restorable"
        ? list([])
        : list([fact(n)], { snapshotAt: `s${n}` });
    const page = await open(renderKnowledgeItems, `${BASE}/memory`);
    const row = rows(page)[0];
    home.calls.length = 0;
    home.event("run.trace");
    await settled();
    expect(home.calls).toEqual([]);
    // Another `asOf` alone is not a change.
    home.event("command.succeeded");
    await settled(30);
    expect(items()).toHaveLength(1);
    expect(rows(page)[0]).toBe(row as FakeNode);
    n = 2;
    page.link("Fact 1")?.focus();
    home.event("run.succeeded");
    await settled(30);
    expect(rows(page)[0]).toBe(row as FakeNode);
    expect(page.text()).toContain("Memory changed.");
    await press(page.button("Show what changed"));
    expect(rows(page)[0]?.dataset["item"]).toBe(mem(2));
    expect(knowledgeKey({ a: 1, asOf: 1, snapshotAt: 2, next: 3 })).toBe('{"a":1}');
  });

  test("what was cleared can be put back, and a customer's memory has no such group", async () => {
    const cleared = fact(0, {
      id: "plans~bot~-~plan-0001@0123456789ab",
      ref: { store: "plans", backend: "local", spec: "bot", localId: "plan-0001" },
      title: "Cleared plan plan-0001",
      lifecycle: "deleted-restorable",
      expiresAt: "2099-01-02T00:00:00.000Z",
      operations: [
        {
          op: "restore",
          supported: true,
          cliTwin: "crewhaus state restore --trash 2026-07-13T19-04-12-1",
        },
      ],
    });
    home.answers["knowledge.items.list"] = (call: HomeCall) =>
      list(call.query["status"] === "deleted-restorable" ? [cleared] : [fact(1)]);
    home.answers["knowledge.working.restore"] = () => changed();
    const page = await open(renderKnowledgeItems, `${BASE}/memory`);
    expect(page.text()).toContain("gone for good on 2 January 2099");
    expect(page.button("Clear working memory…")).toBeDefined();
    expect(page.button("copy").attrs["aria-label"]).toBe(
      "Copy the Restore Cleared plan plan-0001 command",
    );
    await press(page.button("Restore"));
    const dialog = under(fakeBody).find((n) => n.tag === "dialog") as FakeNode;
    const back = under(dialog).find((n) => n.textContent === "Put it back") as FakeNode;
    await press(back);
    expect(home.of("knowledge.working.restore")[0]?.body).toEqual({
      stamp: "2026-07-13T19-04-12-1",
    });
    const customer = await open(renderKnowledgeItems, `${BASE}/memory?scope=tenant`);
    expect(customer.text()).not.toContain("Working memory");
  });

  test("a redraw says the page changed, and not over what a person was just told", async () => {
    let n = 1;
    home.answers["knowledge.items.list"] = (call: HomeCall) =>
      call.query["status"] === "deleted-restorable" ? list([]) : list([fact(n)]);
    const page = await open(renderKnowledgeItems, `${BASE}/memory`);
    fakeBody.focus();
    tellChange("Correction saved.");
    await heard("Correction saved.");
    n = 2;
    home.event("command.succeeded");
    await settled(30);
    expect(rows(page)[0]?.dataset["item"]).toBe(mem(2));
    await Bun.sleep(150);
    expect(said.at(-1)).toBe("Correction saved.");
    const later = spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    n = 3;
    home.event("command.succeeded");
    await settled(30);
    later.mockRestore();
    await heard("Memory updated.");
  });

  test("a list that can't be read after a change says so, and keeps what it showed", async () => {
    const offered = [{ op: "forget", supported: true, cliTwin: "crewhaus memory forget mem_1" }];
    const cleared = fact(0, {
      id: "plans~bot~-~plan-0001@0123456789ab",
      ref: { store: "plans", backend: "local", spec: "bot", localId: "plan-0001" },
      lifecycle: "deleted-restorable",
      operations: [
        {
          op: "restore",
          supported: true,
          cliTwin: "crewhaus state restore --trash 2026-07-13T19-04-12",
        },
      ],
    });
    let gone = false;
    home.answers["knowledge.items.list"] = (call: HomeCall) =>
      gone
        ? refused(503, "unavailable", "Home is busy.")
        : list(
            call.query["status"] === "deleted-restorable"
              ? [cleared]
              : [fact(1, { operations: offered })],
          );
    home.answers["knowledge.working.restore"] = () => {
      gone = true;
      return changed();
    };
    const page = await open(renderKnowledgeItems, `${BASE}/memory`);
    await press(page.button("Restore"));
    await press(under(fakeBody).find((n) => n.textContent === "Put it back") as FakeNode);
    expect(page.text()).toContain(`Put back. ${NOT_UPDATED}`);
    await heard(`Put back. ${NOT_UPDATED}`);
    // Once it can be read, the page says nothing of that any more.
    gone = false;
    home.event("command.succeeded");
    await settled(30);
    expect(page.text()).not.toContain(NOT_UPDATED);
  });

  test("what could not be read is not said to be a no", async () => {
    home.answers["me.get"] = () => refused(503, "unavailable", "Home is busy.");
    home.answers["knowledge.items.list"] = (call: HomeCall) =>
      call.query["status"] === "deleted-restorable"
        ? refused(503, "unavailable", "Home is busy.")
        : list([fact(1)]);
    const page = await open(renderKnowledgeItems, `${BASE}/memory`);
    expect(page.text()).not.toContain("Facts are hidden");
    expect(page.button("Clear working memory…")).toBeDefined();
    expect(page.text()).toContain("Home could not read what was cleared and can be restored.");
  });

  test("a reader who may not read content is told that facts are hidden", async () => {
    home.answers["me.get"] = () => ({ body: { principal: { id: "prn_2" }, can: {} } });
    home.answers["knowledge.items.list"] = () => list([fact(1)]);
    const page = await open(renderKnowledgeItems, `${BASE}/memory`);
    expect(page.text()).toContain("Facts are hidden: you can see names here, not what they say.");
    expect(page.text()).not.toContain("Clear working memory…");
  });

  test("a harness Home can't read says why, and can be tried again", async () => {
    home.answers["knowledge.items.list"] = () => refused(503, "unavailable", "Home is busy.");
    const page = await open(renderKnowledgeItems, `${BASE}/memory`);
    expect(page.text()).toContain("Can't reach Home right now.");
    home.answers["knowledge.items.list"] = () => list([fact(1)]);
    await press(page.button("Retry"));
    expect(rows(page)).toHaveLength(1);
  });
});

describe("the page's own query", () => {
  test("replaces its keys, and keeps the inspector that is open over it", () => {
    const ref = `${HRN}/knowledge/${mem(1)}`;
    const over = router.withInspect(`${BASE}/memory?type=wiki&tag=x`, ref, { tab: "why" });
    const next = router.withQuery(over, [
      ["type", "facts"],
      ["tag", "a b&c"],
    ]);
    expect(router.withoutInspect(next)).toBe(`${BASE}/memory?type=facts&tag=a%20b%26c`);
    expect(router.parseRoute(next).query).toEqual({
      type: "facts",
      tag: "a b&c",
      inspect: ref,
      "inspect-tab": "why",
    });
    expect(router.withQuery(`${BASE}/memory?type=wiki`, [])).toBe(`${BASE}/memory`);
  });
});

describe("Summary", () => {
  const summary = (over: Over = {}) => ({
    body: {
      harness: HRN,
      total: 3,
      stores: { facts: 3 },
      backends: [{ tier: "facts", backend: "local", message: "Facts are kept in this harness." }],
      freshness: { from: "index", asOf: new Date().toISOString() },
      usageRecorded: false,
      thredz: "off",
      notes: [],
      ...over,
    },
  });

  test("is one read, and says that use is not recorded with what records it", async () => {
    home.answers["knowledge.summary"] = () => summary();
    const page = await open(renderKnowledgeSummary, BASE);
    expect([...new Set(home.calls.map((call) => call.op))]).toEqual(["knowledge.summary"]);
    expect(page.link("3 facts")?.attrs["href"]).toBe(`${BASE}/memory?type=facts&status=all`);
    expect(page.text()).toContain("Facts are kept in this harness.");
    expect(page.text()).toContain("Which runs used what isn't recorded yet.");
    expect(page.text()).toContain("crewhaus compile");
    expect(page.text()).not.toContain("Needs a look");
  });

  test("a harness that keeps its memory in Thredz is never said to have kept nothing", async () => {
    const none = (backend: string) =>
      summary({ total: 0, stores: {}, backends: [{ tier: "wiki", backend, message: "." }] });
    home.answers["knowledge.summary"] = () => none("local");
    expect((await open(renderKnowledgeSummary, BASE)).text()).toContain(
      "This harness hasn't kept anything yet.",
    );
    home.answers["knowledge.summary"] = () => none("thredz");
    const page = await open(renderKnowledgeSummary, BASE);
    expect(page.text()).not.toContain("hasn't kept anything");
    expect(page.text()).toContain("once Home has looked there");
  });

  test("an article saved here goes to Thredz against the version on screen", async () => {
    const offer = [{ op: "save-to-thredz", supported: true, cliTwin: null }];
    const items = [article("billing", { version: 4, operations: offer })];
    home.answers["knowledge.summary"] = () =>
      summary({
        usageRecorded: true,
        savedHere: { since: "2026-12-18T00:00:00.000Z", items },
        notes: [{ message: "One article is damaged." }],
      });
    home.answers["knowledge.thredz.save"] = () => changed();
    const page = await open(renderKnowledgeSummary, BASE);
    expect(page.text()).toContain("Needs a look");
    expect(page.text()).toContain("One article is damaged.");
    expect(page.all("button").map((n) => n.attrs["aria-label"])).toContain(
      "Copy the Save Article billing to Thredz command",
    );
    await press(page.button("Save to Thredz…"));
    const go = under(fakeBody).find((n) => n.textContent === "Save to Thredz") as FakeNode;
    const reads = home.of("knowledge.summary").length;
    await press(go);
    expect(home.of("knowledge.thredz.save")[0]).toMatchObject({
      params: { h: HRN, item: "wiki~bot~-~billing" },
      body: { expectVersion: 4 },
    });
    // The page is read again, and focus is back on the button, which is a new node by now.
    expect(home.of("knowledge.summary").length).toBe(reads + 1);
    expect(fakeDocument.activeElement.textContent).toStartWith("Save to Thredz…");
  });
});

describe("Wiki", () => {
  const summaryWith = (backend: string) => () => ({
    body: { backends: [{ tier: "wiki", backend, message: "." }] },
  });

  test("lists live and archived together, each with its version, its author and its page", async () => {
    home.answers["knowledge.summary"] = summaryWith("local");
    home.answers["knowledge.items.list"] = () =>
      list([
        article("hours", { author: { kind: "operator", via: "cli" }, verified: true }),
        article("old", { lifecycle: "archived", status: "archived" }),
      ]);
    const page = await open(renderKnowledgeWiki, `${BASE}/wiki`);
    expect(home.of("knowledge.items.list")[0]?.query).toEqual({ type: "wiki", limit: "50" });
    expect(page.link("Article hours")?.attrs["href"]).toBe(`${BASE}/wiki/hours`);
    expect(page.text()).toContain("version 2 · by a person, in a terminal");
    expect(page.text()).toContain("Checked");
    expect(page.text()).toContain("Archived");
  });

  test("where the harness reads Thredz, the copies here stand apart as not read", async () => {
    home.answers["knowledge.summary"] = summaryWith("thredz");
    const there = article("x", {
      id: "wiki~-~c~hours",
      ref: { store: "wiki", backend: "thredz", spec: "-", partition: "c", localId: "hours" },
      title: "Hours in Thredz",
    });
    home.answers["knowledge.items.list"] = () => list([there, article("hours")]);
    const page = await open(renderKnowledgeWiki, `${BASE}/wiki`);
    expect(page.text()).toContain("This harness keeps its wiki in Thredz.");
    const part = page
      .all("section")
      .find((n) => n.attrs["aria-label"] === "Kept here, not read by this harness");
    expect(part?.textContent).toContain("Article hours");
    expect(part?.textContent).not.toContain("Hours in Thredz");
  });

  test("a next page of a list that changed starts it again, as far as it was shown", async () => {
    home.answers["knowledge.summary"] = summaryWith("local");
    let since = false;
    home.answers["knowledge.items.list"] = (call: HomeCall) =>
      since
        ? list([article("new")], { snapshotAt: "two" })
        : call.query["cursor"] === "c1"
          ? list([article("two")], { total: 3, next: "c2" })
          : list([article("one")], { total: 3, next: "c1" });
    const page = await open(renderKnowledgeWiki, `${BASE}/wiki`);
    await press(page.button("Show more"));
    expect(page.link("Article two")).toBeDefined();
    since = true;
    await press(page.button("Show more"));
    expect([page.link("Article new") !== undefined, page.link("Article one")]).toEqual([
      true,
      undefined,
    ]);
    expect(home.of("knowledge.items.list").at(-1)?.query).toEqual({ type: "wiki", limit: "51" });
    await heard(STARTS_AGAIN);
  });

  test("an empty list of a wiki in Thredz never says that there are no articles", async () => {
    const filtered = { empty: { reason: "filtered", remedy: "Remove a filter." } };
    home.answers["knowledge.items.list"] = () => list([], filtered);
    home.answers["knowledge.summary"] = summaryWith("thredz");
    const there = await open(renderKnowledgeWiki, `${BASE}/wiki`);
    expect(there.text()).toContain("Home has no article names from Thredz.");
    expect(there.text()).toContain("looking is turned off in Connections, Thredz.");
    expect(there.text()).not.toMatch(/No articles yet|add one|crewhaus wiki write/);
    home.answers["knowledge.summary"] = summaryWith("local");
    const here = await open(renderKnowledgeWiki, `${BASE}/wiki`);
    expect(here.text()).toContain("No articles yet.");
    expect(here.text()).toContain("crewhaus wiki write");
  });

  test("where Home can't say where the wiki is kept, the page claims neither and offers no writing", async () => {
    home.answers["knowledge.summary"] = () => refused(503, "unavailable", "Home is busy.");
    home.answers["knowledge.items.list"] = () => list([article("hours")]);
    const page = await open(renderKnowledgeWiki, `${BASE}/wiki`);
    expect(page.text()).toContain("Home could not tell where this harness keeps its wiki.");
    expect(page.link("Article hours")).toBeDefined();
    expect(page.link("Write an article")).toBeUndefined();
    home.answers["knowledge.items.list"] = () => list([]);
    expect((await open(renderKnowledgeWiki, `${BASE}/wiki`)).text()).not.toMatch(
      /No articles yet|add one/,
    );
  });

  test("one about a person has no page to link to, and its page says why it has no text", async () => {
    const personal = article("p4c31b58877d7cdd2", { category: "person", title: "Personal data" });
    home.answers["knowledge.summary"] = summaryWith("local");
    home.answers["knowledge.items.list"] = () => list([personal]);
    const wiki = await open(renderKnowledgeWiki, `${BASE}/wiki`);
    expect(wiki.link("Personal data")?.attrs["href"]).toContain("?inspect=");
    home.answers["knowledge.items.get"] = () => ({ body: { item: personal } });
    const page = await open(renderKnowledgeWiki, `${BASE}/wiki/p4c31b58877d7cdd2`);
    expect(page.all("article")).toEqual([]);
    expect(page.text()).toContain("This is personal data, so what it says isn't shown.");
  });

  test("an article that could not be read is not read another way", async () => {
    home.restore();
    home = installFakeHome(
      { "knowledge.items.get": () => refused(503, "unavailable", "Home is busy.") },
      { [`/api/h/${HRN}/memory/wiki/hours`]: { title: "Hours", body: "Nine to five." } },
    );
    const page = await open(renderKnowledgeWiki, `${BASE}/wiki/hours`);
    expect(page.text()).not.toContain("Nine to five.");
    expect(page.text()).toContain("Home is busy.");
  });

  test("there is no article by a name only when Home says that there is none", async () => {
    home.answers["knowledge.items.get"] = () => refused(404, "item_unknown", "No item.");
    const none = "there is no article by that name";
    expect((await open(renderKnowledgeWiki, `${BASE}/wiki/hours`)).text()).toContain(none);
    const given = globalThis.fetch;
    globalThis.fetch = (async (path: string, init?: RequestInit) =>
      String(path).includes("/memory/wiki/")
        ? new Response("{}", { status: 503 })
        : given(path, init)) as typeof fetch;
    try {
      const page = await open(renderKnowledgeWiki, `${BASE}/wiki/hours`);
      expect(page.text()).not.toContain(none);
      expect(page.text()).toContain("Can't reach Home right now.");
    } finally {
      globalThis.fetch = given;
    }
  });

  test("the name typed before a deletion is the one it is registered under", async () => {
    const operations = [{ op: "erase", supported: true, cliTwin: null }];
    home.answers["knowledge.items.get"] = () => ({
      body: { item: article("hours", { operations }), body: "Nine." },
    });
    const page = await open(renderKnowledgeWiki, `${BASE}/wiki/hours`);
    await press(page.button("Delete personal data…"));
    expect(fakeBody.textContent).toContain("Type registered to confirm");
  });

  test("an article is asked for by the harness's spec and its name; what it offers is drawn", async () => {
    const operations = [
      { op: "revise", supported: true, cliTwin: "crewhaus wiki write hours" },
      { op: "rollback", supported: false, reason: "There is no earlier version.", cliTwin: null },
    ];
    home.answers["knowledge.items.get"] = () => ({
      body: {
        item: article("hours", { operations, lifecycle: "archived" }),
        body: "# Hours\n\nNine.",
      },
    });
    const page = await open(renderKnowledgeWiki, `${BASE}/wiki/hours`);
    expect(home.of("knowledge.items.get")[0]?.params).toEqual({
      h: HRN,
      item: "wiki~bot~-~hours",
    });
    expect(page.all("h2")[0]?.textContent).toBe("Article hours");
    expect(page.text()).toContain("This article is archived.");
    expect(page.text()).toContain("Nine.");
    expect(page.button("Edit")).toBeDefined();
    expect(page.text()).toContain("Roll back: There is no earlier version.");
  });

  test("while a dialog is being read for, a change is not drawn under the button that opens it", async () => {
    const operations = [{ op: "revise", supported: true, cliTwin: "crewhaus wiki write hours" }];
    let text = "Nine.";
    let given: (() => void) | undefined;
    const now = () => ({ body: { item: article("hours", { operations }), body: text } });
    home.answers["knowledge.items.get"] = now;
    const page = await open(renderKnowledgeWiki, `${BASE}/wiki/hours`);
    const edit = page.button("Edit");
    home.answers["knowledge.items.get"] = () =>
      new Promise((done) => {
        given = () => done(now());
      });
    await press(edit);
    const reads = home.of("knowledge.items.get").length;
    text = "Ten.";
    // Nobody is in the page, so what changed would be drawn at once.
    fakeBody.focus();
    home.answers["knowledge.items.get"] = now;
    home.event("command.succeeded");
    await settled(30);
    expect([home.of("knowledge.items.get").length, page.button("Edit")]).toEqual([reads, edit]);
    given?.();
    await settled();
    const dialog = under(fakeBody).find((n) => n.tag === "dialog") as FakeNode;
    await press(under(dialog).find((n) => n.textContent === "Cancel") as FakeNode);
  });

  test("one Home has no item for is still read, with nothing that changes it", async () => {
    home.restore();
    home = installFakeHome(
      {
        "me.get": () => ME,
        "knowledge.items.get": () => refused(404, "item_unknown", "No item."),
      },
      { [`/api/h/${HRN}/memory/wiki/hours`]: { title: "Hours", body: "Nine to five." } },
    );
    const page = await open(renderKnowledgeWiki, `${BASE}/wiki/hours`);
    expect(page.text()).toContain("Nine to five.");
    expect(page.text()).not.toContain("What you can do");
  });
});

describe("Search", () => {
  const WORDS = "severance package";
  const answer = (items: unknown[], over: Over = {}) => ({
    body: {
      items,
      total: items.length,
      facets: { kind: { facts: items.length }, harness: {}, status: {} },
      coverage: { kinds: ["facts"], namesOnly: [], thredz: "off" },
      ...over,
    },
  });
  const hit = (title: string, over: Over = {}) => ({
    kind: "facts",
    ref: `${HRN}/knowledge/${mem(1)}`,
    title,
    snippet: { text: "a severance package", highlights: [[2, 11]] },
    source: { harness: HRN, harnessName: "bot" },
    freshness: { asOf: "", stale: false },
    href: `/#/i/${HRN}/knowledge/${mem(1)}`,
    ...over,
  });
  const ask = async (page: Awaited<ReturnType<typeof open>>, words: string) => {
    const field = page.all("input")[0] as FakeNode;
    field.value = words;
    page.all("form")[0]?.fire("submit");
    await settled();
  };

  test("sends the words in a body, for this harness; they are in no address and no storage", async () => {
    home.answers["search.query"] = () => answer([hit("Terms")]);
    const page = await open(renderKnowledgeSearch, `${BASE}/search`);
    expect(home.of("search.query")).toEqual([]);
    await ask(page, WORDS);
    expect(home.of("search.query")[0]?.body).toEqual({ q: WORDS, harness: HRN, limit: 20 });
    expect(page.moves).toEqual([]);
    expect(location.hash).toBe(`${BASE}/search`);
    expect(JSON.stringify([stored, page.links()])).not.toContain("severance");
    expect(page.all("mark").map((n) => n.textContent)).toEqual(["severance"]);
    expect(page.link("Terms")?.attrs["href"]).toBe(`#/i/${HRN}/knowledge/${mem(1)}`);
    await heard("1 result.");
  });

  test("going back to the page finds the search again, for the person who made it", async () => {
    home.answers["search.query"] = () => answer([hit("Terms")]);
    await ask(await open(renderKnowledgeSearch, `${BASE}/search`), WORDS);
    const again = await open(renderKnowledgeSearch, `${BASE}/search`);
    expect(again.all("input")[0]?.value).toBe(WORDS);
    expect(again.text()).toContain("Terms");
    home.answers["me.get"] = () => ({ body: { principal: { id: "prn_2" }, can: {} } });
    const other = await open(renderKnowledgeSearch, `${BASE}/search`);
    expect(other.all("input")[0]?.value).toBe("");
    expect(other.text()).not.toContain("Terms");
  });

  test("and finds it narrowed as it was, with the kind it is narrowed to in sight", async () => {
    home.answers["search.query"] = () => answer([hit("Terms")]);
    const first = await open(renderKnowledgeSearch, `${BASE}/search`);
    await ask(first, WORDS);
    const kindOf = (page: typeof first) => {
      const node = page.all("select")[0] as FakeNode;
      return {
        value: node.value,
        hidden: node.parentNode?.hidden,
        rows: node.children.map((n) => n.textContent),
      };
    };
    const narrow = async (page: typeof first, to: string) => {
      const node = page.all("select")[0] as FakeNode;
      node.value = to;
      node.fire("change");
      await settled();
    };
    await narrow(first, "facts");
    const again = await open(renderKnowledgeSearch, `${BASE}/search`);
    expect(home.of("search.query").at(-1)?.body).toMatchObject({ q: WORDS, kinds: ["facts"] });
    const shown = { value: "facts", hidden: false, rows: ["Every kind", "Facts (1)"] };
    expect(kindOf(again)).toEqual(shown);
    // It can be widened from there, and a reader who comes back finds that too.
    await narrow(again, "");
    expect(home.of("search.query").at(-1)?.body).toEqual({ q: WORDS, harness: HRN, limit: 20 });
    expect(kindOf(await open(renderKnowledgeSearch, `${BASE}/search`))).toEqual({
      ...shown,
      value: "",
    });
  });

  test("a kind that was chosen has an option also when no other is known", async () => {
    let fails = false;
    home.answers["search.query"] = () =>
      fails ? refused(503, "unavailable", "Away.") : answer([hit("Terms")]);
    const first = await open(renderKnowledgeSearch, `${BASE}/search`);
    await ask(first, WORDS);
    // Other words, whose search fails: which kinds they have is not known.
    fails = true;
    await ask(first, "other words");
    fails = false;
    const chosen = first.all("select")[0] as FakeNode;
    chosen.value = "facts";
    chosen.fire("change");
    await settled();
    const again = await open(renderKnowledgeSearch, `${BASE}/search`);
    const node = again.all("select")[0] as FakeNode;
    expect(node.children.map((n) => n.attrs["value"])).toEqual(["", "facts"]);
    expect([node.value, node.parentNode?.hidden]).toEqual(["facts", false]);
  });

  test("says what is kept of what is typed, for somebody it is kept for", async () => {
    const hint = (page: Awaited<ReturnType<typeof open>>) =>
      page.all("p").find((n) => n.id === "know-search-kept")?.textContent ?? "";
    const known = hint(await open(renderKnowledgeSearch, `${BASE}/search`));
    expect(known).toBe(
      "What you type is sent to Home only. This tab remembers your last search until you close or reload it.",
    );
    home.answers["me.get"] = () => refused(503, "unavailable", "Home is busy.");
    const unknown = hint(await open(renderKnowledgeSearch, `${BASE}/search`));
    expect(unknown).toBe("What you type is sent to Home only.");
  });

  test("a next page of an answer that changed starts it again, and repeats no result", async () => {
    const two = [hit("One"), hit("Two", { ref: `${HRN}/knowledge/${mem(2)}` })];
    for (const [what, second] of [
      ["the first page again", answer(two, { total: 3, next: "n1" })],
      ["another number of results", answer([hit("New", { ref: "x/knowledge/y" })], { total: 9 })],
    ] as const) {
      said.length = 0;
      home.answers["search.query"] = (call: HomeCall) =>
        (call.body as Over)["cursor"] === undefined
          ? answer(two, { total: 3, next: "n1" })
          : second;
      const page = await open(renderKnowledgeSearch, `${BASE}/search`);
      await ask(page, "terms");
      await press(page.button("Show more"));
      const titles = page.links().map(([words]) => words);
      expect([what, titles]).toEqual([what, ["One", "Two"]]);
      await heard(STARTS_AGAIN);
      expect(said.join(" ")).not.toMatch(/\d of \d shown/);
    }
  });

  test("a search that failed says whose results are on the page, and why in Home's words", async () => {
    home.answers["search.query"] = () => refused(503, "unavailable", "Home is busy.");
    const page = await open(renderKnowledgeSearch, `${BASE}/search`);
    await ask(page, "terms");
    expect(page.text()).toContain(
      "Home could not search now: Home is busy. Try again in a moment.",
    );
    home.answers["search.query"] = (call: HomeCall) =>
      (call.body as Over)["cursor"] === undefined
        ? answer([hit("One")], { total: 2, next: "n1" })
        : answer([hit("Two", { ref: `${HRN}/knowledge/${mem(2)}` })], { total: 2 });
    await ask(page, "terms");
    expect(page.text()).not.toContain("could not search");
    const found = home.answers["search.query"];
    home.answers["search.query"] = () => refused(503, "unavailable", "Home is busy.");
    await ask(page, "others");
    expect(page.link("One")).toBeDefined();
    expect(page.text()).toContain("These are the results of the search before.");
    // More of them is more of that search.
    home.answers["search.query"] = found;
    await press(page.button("Show more"));
    expect(home.of("search.query").at(-1)?.body).toMatchObject({ q: "terms", cursor: "n1" });
  });

  test("a kind narrows it, a next page is added, and nothing found says so", async () => {
    home.answers["search.query"] = (call: HomeCall) => {
      const body = call.body as Over;
      if (body["cursor"] === "n1") {
        return answer([hit("Two", { ref: `${HRN}/knowledge/${mem(2)}` })], { total: 2 });
      }
      return answer([hit("One")], { total: 2, next: "n1" });
    };
    const page = await open(renderKnowledgeSearch, `${BASE}/search`);
    await ask(page, "terms");
    await press(page.button("Show more"));
    expect([page.link("One") !== undefined, page.link("Two") !== undefined]).toEqual([true, true]);
    const kind = page.all("select")[0] as FakeNode;
    kind.value = "facts";
    kind.fire("change");
    await settled();
    expect(home.of("search.query").at(-1)?.body).toMatchObject({ q: "terms", kinds: ["facts"] });
    home.answers["search.query"] = () => answer([], { empty: { reason: "no-data" } });
    await ask(page, "nothing");
    expect(home.of("search.query").at(-1)?.body).toEqual({ q: "nothing", harness: HRN, limit: 20 });
    expect(page.text()).toContain("Nothing here matches.");
    await ask(page, "  ");
    expect(page.text()).toContain("Type a word to search for.");
  });
});

describe("Usage", () => {
  test("a harness that records none says Not recorded, and asks for no list", async () => {
    home.answers["knowledge.summary"] = () => ({ body: { usageRecorded: false } });
    const page = await open(renderKnowledgeUsage, `${BASE}/usage`);
    expect(home.of("knowledge.items.list")).toEqual([]);
    expect(page.text()).toContain("Not recorded.");
    expect(page.text()).toContain("crewhaus compile");
    expect(page.text()).toContain("only what a run recalled on its own is counted");
    expect(page.text()).not.toMatch(/Used most|never used/i);
  });

  test("its three lists are asked for by use, and each row opens where it was used", async () => {
    home.answers["knowledge.summary"] = () => ({ body: { usageRecorded: true } });
    home.answers["knowledge.items.list"] = (call: HomeCall) => {
      const { used, cursor } = call.query;
      if (used === "older") return list([]);
      if (used === "idle") return list([fact(5, { usage: { runs: 0, recorded: true } })]);
      const usage = { runs: 4, recorded: true, lastUsedAt: new Date().toISOString() };
      return cursor === undefined
        ? list([fact(1, { usage })], { total: 2, next: "u1" })
        : list([fact(2, { usage })], { total: 2 });
    };
    const page = await open(renderKnowledgeUsage, `${BASE}/usage`);
    expect(home.of("knowledge.items.list").map((call) => call.query)).toEqual([
      { used: "most", limit: "20" },
      { used: "idle", limit: "20" },
      { used: "older", limit: "20" },
    ]);
    expect(page.link("Fact 1")?.attrs["href"]).toEndWith("&inspect-tab=used");
    expect(page.text()).toContain("No use on record");
    expect(page.text()).toContain("Only articles record which version a run saw.");
    await press(page.button("Show more: used most"));
    expect([page.link("Fact 1") !== undefined, page.link("Fact 2") !== undefined]).toEqual([
      true,
      true,
    ]);
  });
});

describe("Usage, when it changed", () => {
  test("a next page starts all three again, as far as each was shown", async () => {
    let since = false;
    home.answers["knowledge.summary"] = () => ({ body: { usageRecorded: true } });
    home.answers["knowledge.items.list"] = (call: HomeCall) => {
      if (call.query["used"] !== "most") return list([]);
      if (since) return list([fact(7)], { snapshotAt: "two" });
      return call.query["cursor"] === undefined
        ? list([fact(1)], { total: 3, next: "u1" })
        : list([fact(2)], { total: 3, next: "u2" });
    };
    const page = await open(renderKnowledgeUsage, `${BASE}/usage`);
    await press(page.button("Show more: used most"));
    since = true;
    await press(page.button("Show more: used most"));
    expect([page.link("Fact 7") !== undefined, page.link("Fact 1")]).toEqual([true, undefined]);
    const limits = home.of("knowledge.items.list").slice(-3);
    expect(limits.map((call) => [call.query["used"], call.query["limit"]])).toEqual([
      ["most", "21"],
      ["idle", "20"],
      ["older", "20"],
    ]);
    await heard(STARTS_AGAIN);
  });
});

describe("the inspector's views", () => {
  const reopened: [string | null, unknown][] = [];
  async function tab(name: string, item: string) {
    const content = fakeBody.appendChild(new FakeNode("div"));
    reopened.length = 0;
    await mountKnowledgeTab(content, name, {
      harness: HRN,
      item,
      signal: leaving.signal,
      page: `${BASE}/memory`,
      reopen: (next: string | null, to: unknown) => void reopened.push([next, to]),
      toTab: () => undefined,
    });
    await settled();
    return content;
  }
  const buttons = (node: FakeNode) =>
    under(node).filter(
      (n) => n.tag === "button" && !["copy", "Copy CLI equivalent"].includes(n.textContent),
    );

  test("after a mark it shows the item under the id it has now", async () => {
    const handle = "facts~bot~-~mem_aaaaaaaaaaaaaaaa";
    const operations = [{ op: "mark", supported: true, cliTwin: "crewhaus memory mark mem_1" }];
    home.answers["knowledge.items.get"] = () => ({
      body: { item: fact(1, { operations }), text: "Whole text" },
    });
    home.answers["knowledge.facts.mark"] = () => changed({ item: handle });
    const content = await tab("summary", mem(1));
    expect(content.textContent).toContain("Whole text");
    await press(buttons(content)[0] as FakeNode);
    await press(under(fakeBody).find((n) => n.textContent === "Mark it") as FakeNode);
    expect(home.of("knowledge.facts.mark")[0]?.body).toEqual({ category: "person" });
    expect(reopened).toEqual([[`${HRN}/knowledge/${handle}`, undefined]]);
  });

  test("what is put back from the trash has another id there, so the panel closes", async () => {
    const id = "plans~bot~-~plan-0001@0123456789ab";
    const operations = [
      {
        op: "restore",
        supported: true,
        cliTwin: "crewhaus state restore --trash 2026-07-13T19-04-12",
      },
    ];
    const ref = { store: "plans", backend: "local", spec: "bot", localId: "plan-0001" };
    const item = fact(1, { id, ref, operations, lifecycle: "deleted-restorable" });
    home.answers["knowledge.items.get"] = () => ({ body: { item } });
    home.answers["knowledge.working.restore"] = () => changed({ item: id });
    const content = await tab("summary", id);
    await press(buttons(content)[0] as FakeNode);
    await press(under(fakeBody).find((n) => n.textContent === "Put it back") as FakeNode);
    expect(reopened).toEqual([[null, undefined]]);
  });

  test("the name typed before a deletion is the one it is registered under", async () => {
    home.restore();
    const operations = [{ op: "erase", supported: true, cliTwin: null }];
    home = installFakeHome(
      {
        "knowledge.items.get": () => ({
          body: { item: fact(1, { operations, category: "person" }) },
        }),
      },
      {
        [`/api/h/${HRN}`]: {
          entry: { specName: "registered" },
          inventory: { specName: "bot" },
        },
      },
    );
    const content = await tab("summary", mem(1));
    await press(buttons(content)[0] as FakeNode);
    expect(fakeBody.textContent).toContain("Type registered to confirm");
  });

  test("something in a space or of a role says whose it is, and never links the Thredz page", async () => {
    const there = (partition: string) =>
      article("hours", {
        id: `wiki~-~${partition}~hours`,
        ref: { store: "wiki", backend: "thredz", spec: "-", partition, localId: "hours" },
        operations: [{ op: "revise", supported: true, cliTwin: null }],
      });
    for (const [partition, words, linked] of [
      ["c", "The crew's own.", true],
      ["c.docs", "The crew's own, in the space docs.", false],
      ["r.researcher", "The role researcher's own.", false],
    ] as const) {
      const item = there(partition);
      home.answers["knowledge.items.get"] = () => ({ body: { item } });
      const content = await tab("summary", item.id);
      expect(content.textContent).toContain(words);
      expect(content.textContent).toContain("Its text is kept in Thredz.");
      const links = under(content).filter((n) => n.attrs["href"]?.includes("/knowledge/thredz"));
      expect([partition, links.length]).toEqual([partition, linked ? 1 : 0]);
    }
  });

  test("why it believes it leads to the conversation, and keeps it when asked", async () => {
    let kept = false;
    home.answers["knowledge.items.why"] = () => ({
      body: {
        item: mem(1),
        why: "From a conversation (sess_0123456789abcdef), kept until 2099-01-02.",
        author: { kind: "extractor" },
        origin: { kind: "conversation", session: "sess_0123456789abcdef", toolUseIds: ["toolu_7"] },
        evidence: {
          status: "available",
          ...(kept ? {} : { evictsAt: "2099-01-02T00:00:00.000Z" }),
        },
      },
    });
    home.answers["knowledge.evidence.keep"] = () => {
      kept = true;
      return changed();
    };
    const content = await tab("why", mem(1));
    expect(content.textContent).toContain("This conversation is removed on 2 January 2099.");
    const link = under(content).find(
      (n) => n.tag === "a" && n.textContent === "Open the conversation",
    );
    expect(link?.attrs["href"]).toContain(encodeURIComponent("/session/sess_0123456789abcdef"));
    await press(buttons(content).find((n) => n.textContent === "Keep it") as FakeNode);
    expect(home.of("knowledge.evidence.keep")[0]?.params).toEqual({ h: HRN, item: mem(1) });
    expect(content.textContent).toContain("This conversation is kept.");
    await heard("The conversation is kept.");
  });

  test("a conversation nobody saw kept is not called kept; a right nobody could read hides nothing", async () => {
    home.answers["me.get"] = () => refused(503, "unavailable", "Home is busy.");
    home.answers["knowledge.items.why"] = () => ({
      body: {
        item: mem(1),
        why: "From a conversation.",
        origin: { kind: "conversation", session: "sess_0123456789abcdef" },
        evidence: { status: "available", evictsAt: "2099-01-02T00:00:00.000Z" },
      },
    });
    home.answers["knowledge.evidence.keep"] = () => changed({}, { state: "unknown" });
    const content = await tab("why", mem(1));
    await press(buttons(content).find((n) => n.textContent === "Keep it") as FakeNode);
    expect(content.textContent).toContain(UNSEEN);
    await Bun.sleep(100);
    expect(said.join(" | ")).not.toContain("is kept");
  });

  test("a use that is not on record is said with its reason, and no footnote about runs", async () => {
    home.answers["knowledge.items.usage"] = () => ({
      body: { item: mem(1), recorded: false, runs: [], note: "That doesn't mean none did." },
    });
    const content = await tab("used", mem(1));
    expect(content.textContent).toContain("Not recorded.");
    expect(content.textContent).toContain("That doesn't mean none did.");
    expect(content.textContent).not.toMatch(/\b0\b|not used|no use on record/i);
  });

  test("an older version can be read, and rolled back to from its own line", async () => {
    const operations = [
      { op: "rollback", supported: true, cliTwin: "crewhaus wiki rollback hours" },
    ];
    home.answers["knowledge.items.get"] = () => ({
      body: { item: article("hours", { version: 3, operations }), body: "Three" },
    });
    home.answers["knowledge.items.history"] = () => ({
      body: {
        rows: [1, 2, 3].map((version) => ({ what: "version", version, body: `Text ${version}` })),
      },
    });
    home.answers["knowledge.wiki.rollback"] = () => changed({ version: 4 });
    const content = await tab("history", "wiki~bot~-~hours");
    expect(content.textContent).toContain("Version 3, the current one");
    const back = buttons(content).filter((n) => n.textContent.startsWith("Roll back to this"));
    expect(back.map((n) => n.textContent)).toEqual([
      "Roll back to this: version 2",
      "Roll back to this: version 1",
    ]);
    await press(back[1] as FakeNode);
    await press(under(fakeBody).find((n) => n.textContent === "Roll back") as FakeNode);
    expect(home.of("knowledge.wiki.rollback")[0]?.body).toEqual({ toVersion: 1, expectVersion: 3 });
  });

  test("a history whose item could not be read says why it offers no way back", async () => {
    const why = "Home could not read this item, so it can't offer to roll it back. Try again.";
    const rows = [1, 2].map((version) => ({ what: "version", version, body: `Text ${version}` }));
    home.answers["knowledge.items.history"] = () => ({ body: { rows } });
    home.answers["knowledge.items.get"] = () => refused(503, "unavailable", "Away.");
    const content = await tab("history", "wiki~bot~-~hours");
    expect(content.textContent).toContain(why);
    expect(content.textContent).toContain("Text 1");
    expect(buttons(content)).toEqual([]);
    // Nothing rolls a fact back, so nothing is missing there.
    home.answers["knowledge.items.history"] = () => ({ body: { rows: [{ what: "captured" }] } });
    expect((await tab("history", mem(1))).textContent).not.toContain(why);
    home.answers["knowledge.items.history"] = () => ({ body: { rows } });
    home.answers["knowledge.items.get"] = () => ({ body: { item: article("hours") } });
    expect((await tab("history", "wiki~bot~-~hours")).textContent).not.toContain(why);
  });

  test("a reader without content sees that it exists, and not what it says", async () => {
    home.answers["knowledge.items.get"] = () => refused(403, "forbidden", "Ask an owner.");
    const content = await tab("summary", mem(1));
    expect(content.textContent).toContain("You can see that this exists, not what it says.");
    home.answers["knowledge.items.get"] = () => refused(404, "item_unknown", "No item.");
    expect((await tab("summary", mem(1))).textContent).toContain(
      "Nothing here, or you cannot see it",
    );
  });
});
