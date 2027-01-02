/**
 * The dialogs that change what a harness knows, over a page double and a Home double: a refusal
 * loses nothing that was typed, pressing again asks about the same change, a receipt that failed
 * is a failure in words, and nothing is sent against a version or a list the reader has not
 * been shown.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { keepDraftsFor, waitForPerson } from "../assets/js/ui/draft.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { resetDiscovery } from "../assets/js/v1.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import * as dialogs from "../assets/js/views/knowledge-dialogs.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { actionOf } from "../assets/js/views/knowledge-models.js";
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
const FACT = "facts~bot~-~mem_0123456789abcdef";
type Over = Record<string, unknown>;

const fact = (over: Over = {}) => ({
  id: FACT,
  ref: { store: "facts", backend: "local", spec: "bot", localId: "mem_0123456789abcdef" },
  title: "Refunds over $500 need a seco…",
  scope: { kind: "spec" },
  lifecycle: "live",
  tags: [],
  ...over,
});
const article = (over: Over = {}) => ({
  id: "wiki~bot~-~billing-faq",
  ref: { store: "wiki", backend: "local", spec: "bot", localId: "billing-faq" },
  title: "Billing FAQ",
  lifecycle: "live",
  status: "published",
  version: 3,
  scope: { kind: "spec" },
  tags: [],
  ...over,
});
const hosted = (over: Over = {}) =>
  article({
    id: "wiki~-~c~billing-faq",
    ref: { store: "wiki", backend: "thredz", spec: "-", partition: "c", localId: "billing-faq" },
    ...over,
  });

let restoreDom: () => void;
let home: ReturnType<typeof installFakeHome>;
let opener: FakeNode;
let ended: { made: boolean; item?: string | null }[];
const memory = new Map<string, string>();
const draftsKept = () => [...memory.keys()].filter((key) => key.startsWith("hangar.draft.")).length;

beforeAll(() => {
  restoreDom = installFakeDom({
    sessionStorage: {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => void memory.set(key, value),
      removeItem: (key: string) => void memory.delete(key),
      get length() {
        return memory.size;
      },
      key: (i: number) => [...memory.keys()][i] ?? null,
    },
  });
});
afterAll(() => restoreDom());
beforeEach(() => {
  clearFakeDom();
  memory.clear();
  keepDraftsFor("prn_1");
  resetDiscovery();
  ended = [];
  opener = fakeBody.appendChild(new FakeNode("button"));
  opener.focus();
  home = installFakeHome({});
});
afterEach(() => home.restore());

const all = (tag: string) => under(fakeBody).filter((n) => n.tag === tag);
const dialog = () => all("dialog")[0];
const shownButtons = () =>
  all("button").filter(
    (n) => n !== opener && !n.hidden && n.textContent !== "copy" && dialog()?.contains(n) === true,
  );
const button = (words: string) => {
  const found = shownButtons().find((n) => n.textContent === words);
  if (found === undefined) {
    throw new Error(
      `no "${words}" among: ${shownButtons()
        .map((n) => n.textContent)
        .join(" | ")}`,
    );
  }
  return found;
};
const press = async (words: string) => {
  const node = button(words);
  node.focus();
  node.click();
  await settled();
};
const fields = (tag: string) => all(tag).filter((n) => dialog()?.contains(n) === true);
const status = () =>
  under(dialog() as FakeNode)
    .filter((n) => n.attrs["role"] === "status" && n.attrs["data-live"] === undefined)
    .map((n) => n.textContent)
    .join("");
const type = (node: FakeNode | undefined, value: string) => {
  if (node === undefined) throw new Error("no such field");
  node.value = value;
  node.fire("input");
  node.fire("change");
};
const heard = async (words: string) => {
  for (let i = 0; i < 200 && !said.some((line) => line.includes(words)); i++) await Bun.sleep(5);
  expect(said.join(" | ")).toContain(words);
};

async function open(op: string, item: Over | null, more: Over = {}, cliTwin: string | null = null) {
  const offer = { op, supported: true, cliTwin };
  const action = item === null ? dialogs.CLEAR_ALL : actionOf(item, offer, HRN);
  const host = {
    opener,
    ended: (outcome: { made: boolean; item?: string | null }) => void ended.push(outcome),
  };
  dialogs.openChange({ action, item, harness: HRN, host, ...more });
  await settled();
}

describe("a correction", () => {
  const start = (text: string | undefined = "Refunds over $500 need a second approval, always.") =>
    open("correct", fact(), { detail: { item: fact(), text } }, "crewhaus memory correct mem_1");
  const SAVE = "Save the correction";
  const fill = (why = "Policy") => {
    type(fields("textarea")[0], "Two hundred dollars, always.");
    type(fields("input")[0], why);
  };

  test("starts from the whole fact and never from its cut title, and shows its command", async () => {
    await start();
    expect(fields("textarea")[0]?.value).toBe("Refunds over $500 need a second approval, always.");
    expect(fakeDocument.activeElement).toBe(fields("textarea")[0] as FakeNode);
    expect(dialog()?.textContent).toContain("Earlier runs keep showing what they saw.");
    expect(dialog()?.textContent).toContain("crewhaus memory correct mem_1");
  });

  test("a fact with a hidden part starts empty, and says to write the whole of it", async () => {
    await start("The key is *** for now");
    expect(fields("textarea")[0]?.value).toBe("");
    expect(dialog()?.textContent).toContain("Part of this fact is hidden here");
  });

  test("what is missing is asked for where it is missing, and nothing is sent", async () => {
    await start();
    await press(SAVE);
    expect(status()).toContain("This is what the fact says already.");
    expect(fakeDocument.activeElement).toBe(fields("textarea")[0] as FakeNode);
    type(fields("textarea")[0], "Two days.");
    await press(SAVE);
    expect(status()).toBe("Say why. It is kept with the history.");
    expect(fakeDocument.activeElement).toBe(fields("input")[0] as FakeNode);
    expect(fields("input")[0]?.attrs["aria-invalid"]).toBe("true");
    expect(home.calls).toEqual([]);
  });

  test("a refusal keeps the dialog and the text; the same answers ask about the same change", async () => {
    await start();
    let answer = () => refused(409, "thredz_busy", "Try again in a moment.") as never;
    home.answers["knowledge.facts.correct"] = () => answer();
    type(fields("textarea")[0], "Two days' notice");
    type(fields("input")[0], "Policy changed");
    await press(SAVE);
    expect(status()).toBe("Try again in a moment.");
    expect(fields("textarea")[0]?.value).toBe("Two days' notice");
    expect(fakeDocument.activeElement.textContent).toBe(SAVE);
    await press(SAVE);
    type(fields("input")[0], "Policy changed in May");
    answer = () => changed({ item: "facts~bot~-~mem_fedcba9876543210" }) as never;
    await press(SAVE);
    const keys = home.of("knowledge.facts.correct").map((call) => call.key);
    expect(keys[0]).toMatch(/^act-/);
    expect([keys[1] === keys[0], keys[2] === keys[0]]).toEqual([true, false]);
    expect(home.of("knowledge.facts.correct")[2]).toMatchObject({
      params: { h: HRN, item: FACT },
      body: { text: "Two days' notice", reason: "Policy changed in May" },
    });
    // It closes, the page hears which item to show now, and focus is back on what opened it.
    expect(dialog()).toBeUndefined();
    expect(ended).toEqual([{ made: true, item: "facts~bot~-~mem_fedcba9876543210" }]);
    expect(fakeDocument.activeElement).toBe(opener);
    await heard("Correction saved.");
  });

  test("a receipt that failed over HTTP 200 is a failure in words", async () => {
    await start();
    home.answers["knowledge.facts.correct"] = () => changed({}, { state: "failed" });
    fill();
    await press(SAVE);
    expect(status()).toBe("It was not saved.");
    expect(dialog()).toBeDefined();
    expect(said.join(" ")).not.toContain("saved.");
  });

  test("a change nobody saw land is not called saved, and can be asked about again", async () => {
    await start();
    home.answers["knowledge.facts.correct"] = () => changed({}, { state: "unknown" });
    fill();
    await press(SAVE);
    expect(status()).toBe(dialogs.UNSEEN);
    await press(SAVE);
    const [one, two] = home.of("knowledge.facts.correct");
    expect(one?.key).toBe(two?.key as string);
    await press("Cancel");
    // It may be there, so the page is read again.
    expect(ended[0]?.made).toBe(true);
  });

  test("a fact that was replaced meanwhile links the one that replaced it", async () => {
    await start();
    const next = "facts~bot~-~mem_fedcba9876543210";
    home.answers["knowledge.facts.correct"] = () =>
      refused(409, "not_live", "This fact was already replaced.", { supersededBy: next });
    fill();
    await press(SAVE);
    expect(status()).toContain("This fact was already replaced.");
    const link = all("a").find((n) => n.textContent === "Open the one that replaced it");
    expect(link?.attrs["href"]).toContain(encodeURIComponent(next));
  });

  test("search that shows it later says so", async () => {
    await start();
    home.answers["knowledge.facts.correct"] = () =>
      changed({}, { effects: [{ kind: "index", status: "unknown" }] });
    fill();
    await press(SAVE);
    await heard("Correction saved. Search shows it soon.");
  });

  test("nothing closes it while the change is on its way", async () => {
    await start();
    let go: (answer: unknown) => void = () => undefined;
    home.answers["knowledge.facts.correct"] = () =>
      new Promise((done) => {
        go = done as never;
      });
    fill();
    await press(SAVE);
    await press("Cancel");
    expect(dialog()).toBeDefined();
    let held = false;
    dialog()?.fire("cancel", {
      preventDefault: () => {
        held = true;
      },
    });
    expect(held).toBe(true);
    await press(SAVE);
    expect(home.of("knowledge.facts.correct")).toHaveLength(1);
    go(changed());
    await settled();
    expect(dialog()).toBeUndefined();
  });
});

describe("an article's text", () => {
  const BODY = "We answer in a day.";
  const at = (version: number, body: string, title = "Billing FAQ") => ({
    body: { item: article({ version, title }), body },
  });
  const revised = () => home.of("knowledge.wiki.revise").map((call) => call.body);

  test("is read whole, and only a title that was changed is sent", async () => {
    home.answers["knowledge.items.get"] = () => at(4, BODY);
    home.answers["knowledge.wiki.revise"] = () => changed({ version: 5 });
    // The row it was opened from is a version behind: what is sent is what was read.
    await open("revise", article({ version: 3 }));
    expect(fields("textarea")[0]?.value).toBe(BODY);
    type(fields("textarea")[0], "We answer in two days.");
    await press("Save");
    expect(revised()).toEqual([{ body: "We answer in two days.", expectVersion: 4 }]);
    expect(draftsKept()).toBe(0);
  });

  test("a title that was cut is shown, and never sent", async () => {
    home.answers["knowledge.items.get"] = () => at(4, BODY, "A very long title that…");
    home.answers["knowledge.wiki.revise"] = () => changed();
    await open("revise", article());
    expect(fields("input")).toEqual([]);
    expect(dialog()?.textContent).toContain("A very long title that…");
    type(fields("textarea")[0], "New");
    await press("Save");
    expect(Object.keys(revised()[0] as object).sort()).toEqual(["body", "expectVersion"]);
  });

  test("nothing is sent while nothing was changed; a changed title goes with the text as it is", async () => {
    home.answers["knowledge.items.get"] = () => at(4, BODY);
    home.answers["knowledge.wiki.revise"] = () => changed();
    await open("revise", article());
    await press("Save");
    expect(status()).toBe("Nothing was changed yet.");
    expect(revised()).toEqual([]);
    type(fields("input")[0], "Billing");
    await press("Save");
    expect(revised()).toEqual([{ title: "Billing", body: BODY, expectVersion: 4 }]);
  });

  test("a title nobody changed follows the newer version, and is not sent", async () => {
    let now = at(4, BODY);
    home.answers["knowledge.items.get"] = () => now;
    home.answers["knowledge.wiki.revise"] = (call: HomeCall) =>
      (call.body as { expectVersion: number }).expectVersion === 5
        ? changed()
        : refused(412, "stale_version", "It changed.");
    await open("revise", article());
    type(fields("textarea")[0], "Mine");
    now = at(5, "Theirs", "Their title");
    await press("Save");
    expect(fields("input")[0]?.value).toBe("Their title");
    await press("Save mine as the next version");
    expect(revised()[1]).toEqual({ body: "Mine", expectVersion: 5 });
  });

  test("a text nobody changed follows it too; the changed title is kept beside the new one", async () => {
    let now = at(4, BODY);
    home.answers["knowledge.items.get"] = () => now;
    home.answers["knowledge.wiki.revise"] = (call: HomeCall) =>
      (call.body as { expectVersion: number }).expectVersion === 5
        ? changed()
        : refused(412, "stale_version", "It changed.");
    await open("revise", article());
    type(fields("input")[0], "Mine");
    now = at(5, "Theirs", "Their title");
    await press("Save");
    expect(fields("textarea")[0]?.value).toBe("Theirs");
    expect(dialog()?.textContent).toContain("There now: Their title");
    await press("Save");
    expect(revised()[1]).toEqual({ title: "Mine", body: "Theirs", expectVersion: 5 });
  });

  test("a newer version with a hidden part can't be saved over, and what was typed stays", async () => {
    let now = at(4, BODY);
    home.answers["knowledge.items.get"] = () => now;
    home.answers["knowledge.wiki.revise"] = () => refused(412, "stale_version", "It changed.");
    await open("revise", article());
    type(fields("textarea")[0], "Mine");
    now = at(5, "The key is ***.");
    await press("Save");
    expect(dialog()?.textContent).toContain("it is read-only here");
    expect(fields("textarea")[0]?.value).toBe("Mine");
    expect(shownButtons().map((n) => n.textContent)).toEqual(["Close"]);
    expect(revised()).toHaveLength(1);
  });

  test("with a hidden part it is read only, and says why", async () => {
    home.answers["knowledge.items.get"] = () => at(4, "The key is ***.");
    await open("revise", article());
    expect(fields("textarea")).toEqual([]);
    expect(dialog()?.textContent).toContain("it is read-only here");
    expect(shownButtons().map((n) => n.textContent)).toEqual(["Close"]);
  });

  test("one that moved shows both texts, and is saved only in front of them", async () => {
    let now = at(4, BODY);
    home.answers["knowledge.items.get"] = () => now;
    home.answers["knowledge.wiki.revise"] = (call: HomeCall) =>
      (call.body as { expectVersion: number }).expectVersion === 5
        ? changed({ version: 6 })
        : refused(412, "stale_version", "This article changed since you opened it.", {
            version: 5,
          });
    await open("revise", article());
    type(fields("textarea")[0], "Mine");
    now = at(5, "Theirs, saved meanwhile");
    await press("Save");
    expect(revised()).toHaveLength(1);
    const words = dialog()?.textContent ?? "";
    expect(words).toContain("This article changed since you opened it.");
    expect(words).toContain("Version 5, which is there now");
    expect(words).toContain("Theirs, saved meanwhile");
    expect(fields("textarea")[0]?.value).toBe("Mine");
    await press("Save mine as the next version");
    expect(revised()[1]).toEqual({ body: "Mine", expectVersion: 5 });
    expect(dialog()).toBeUndefined();
  });

  test("or the one that is there is taken, and nothing of it was sent", async () => {
    let now = at(4, BODY);
    home.answers["knowledge.items.get"] = () => now;
    home.answers["knowledge.wiki.revise"] = () => refused(412, "stale_version", "It changed.");
    await open("revise", article());
    type(fields("textarea")[0], "Mine");
    now = at(5, "Theirs");
    await press("Save");
    await press("Use the version that is there");
    expect(fields("textarea")[0]?.value).toBe("Theirs");
    expect(draftsKept()).toBe(0);
  });

  test("a version that could not be read again is never saved over", async () => {
    let fails = false;
    home.answers["knowledge.items.get"] = () =>
      fails ? refused(503, "unavailable", "Away.") : at(4, BODY);
    home.answers["knowledge.wiki.revise"] = () => refused(412, "stale_version", "It changed.");
    await open("revise", article());
    type(fields("textarea")[0], "Mine");
    fails = true;
    await press("Save");
    expect(status()).toContain("Home could not read it again");
    expect(shownButtons().some((n) => n.textContent === "Save mine as the next version")).toBe(
      false,
    );
    expect(fields("textarea")[0]?.value).toBe("Mine");
  });

  test("a draft comes back; one of an older version is shown beside the one that is there", async () => {
    home.answers["knowledge.items.get"] = () => at(4, BODY);
    await open("revise", article());
    type(fields("textarea")[0], "Half a thought");
    await press("Cancel");
    await open("revise", article());
    expect(fields("textarea")[0]?.value).toBe("Half a thought");
    expect(dialog()?.textContent).toContain("It isn't saved yet.");
    await press("Cancel");
    home.answers["knowledge.items.get"] = () => at(6, "Six");
    await open("revise", article());
    expect(dialog()?.textContent).toContain("Version 6, which is there now");
    expect(fields("textarea")[0]?.value).toBe("Half a thought");
    expect(revised()).toEqual([]);
  });

  test("a draft waits until it is known who is here, and comes back only to who typed it", async () => {
    home.answers["knowledge.items.get"] = () => at(4, BODY);
    await open("revise", article());
    type(fields("textarea")[0], "Half a thought");
    await press("Cancel");
    for (const [who, text, kept] of [
      ["prn_1", "Half a thought", 1],
      ["prn_2", BODY, 0],
    ] as const) {
      // A sign-in was asked for while this was opened.
      waitForPerson();
      await open("revise", article());
      expect([who, fields("textarea")[0]?.value]).toEqual([who, BODY]);
      keepDraftsFor(who);
      expect([who, fields("textarea")[0]?.value, draftsKept()]).toEqual([who, text, kept]);
      await press("Cancel");
    }
  });

  test("a text Home does not take keeps the reader in it", async () => {
    home.answers["knowledge.items.get"] = () => at(4, BODY);
    home.answers["knowledge.wiki.revise"] = () =>
      refused(400, "no_sources", "This harness's wiki needs a `## Sources` section.");
    await open("revise", article());
    type(fields("textarea")[0], "No sources");
    await press("Save");
    expect(status()).toContain("## Sources");
    expect(fakeDocument.activeElement).toBe(fields("textarea")[0] as FakeNode);
    expect(draftsKept()).toBe(1);
  });
});

describe("rolling back", () => {
  test("offers the versions there are, and sends the chosen one against the one on screen", async () => {
    home.answers["knowledge.items.history"] = () => ({
      body: {
        rows: [1, 2, 3].map((version) => ({ what: "version", version, body: `Text ${version}` })),
      },
    });
    home.answers["knowledge.wiki.rollback"] = () => changed({ version: 4 });
    await open("rollback", article());
    const pick = fields("select")[0];
    expect(pick?.children.map((n) => n.textContent)).toEqual(["Version 2", "Version 1"]);
    expect(dialog()?.textContent).toContain("Text 2");
    type(pick, "1");
    expect(dialog()?.textContent).toContain("Text 1");
    await press("Roll back");
    expect(home.of("knowledge.wiki.rollback")[0]?.body).toEqual({ toVersion: 1, expectVersion: 3 });
  });

  test("an article in Thredz can go to any version below its own", async () => {
    home.answers["knowledge.items.history"] = () => ({ body: { rows: [] } });
    await open("rollback", hosted({ version: 4 }));
    expect(fields("select")[0]?.children.map((n) => n.attrs["value"])).toEqual(["3", "2", "1"]);
  });

  test("a version that moved is not written over: the way on is to look", async () => {
    home.answers["knowledge.items.history"] = () => ({ body: { rows: [{ version: 1 }] } });
    home.answers["knowledge.wiki.rollback"] = () =>
      refused(412, "stale_version", "It is at version 4 now.", { version: 4 });
    await open("rollback", article());
    await press("Roll back");
    expect(shownButtons().map((n) => n.textContent)).toEqual(["See it as it is now", "Cancel"]);
    await press("See it as it is now");
    expect(ended).toEqual([{ made: true }]);
  });
});

describe("sending an article to Thredz", () => {
  test("one that is there already is replaced only by a second press", async () => {
    home.answers["knowledge.thredz.save"] = (call: HomeCall) =>
      (call.body as Over)["expectThredzVersion"] === 7
        ? changed({ item: "wiki~-~c~billing-faq" })
        : refused(412, "stale_version", "Thredz has this article already.", { thredzVersion: 7 });
    await open("save-to-thredz", article());
    await press("Save to Thredz");
    expect(status()).toContain("Thredz has version 7 of this article already.");
    const link = all("a").find((n) => n.textContent === "Read it in Thredz");
    expect(link?.attrs["href"]).toBe(`#/h/${HRN}/knowledge/thredz/wiki/billing-faq`);
    expect(home.of("knowledge.thredz.save")).toHaveLength(1);
    await press("Replace version 7");
    expect(home.of("knowledge.thredz.save").map((call) => call.body)).toEqual([
      { expectVersion: 3 },
      { expectVersion: 3, expectThredzVersion: 7 },
    ]);
  });

  test("one that went to Thredz's trash can be put back from right there", async () => {
    home.answers["knowledge.thredz.trash"] = () => changed({ item: "wiki~-~c~billing-faq" });
    home.answers["knowledge.thredz.untrash"] = () => changed({ item: "wiki~-~c~billing-faq" });
    await open("trash", hosted());
    await press("Move it to the trash");
    expect(dialog()?.textContent).toContain("Thredz keeps it for 30 days.");
    await heard("Moved to Thredz's trash.");
    await press("Put it back");
    expect(home.of("knowledge.thredz.untrash")[0]?.params).toEqual({
      h: HRN,
      item: "wiki~-~c~billing-faq",
    });
    expect(ended).toEqual([{ made: true, item: undefined }]);
    await heard("It is back in the wiki.");
  });

  test("left in the trash, it is gone from the page", async () => {
    home.answers["knowledge.thredz.trash"] = () => changed({ item: "wiki~-~c~billing-faq" });
    await open("trash", hosted());
    await press("Move it to the trash");
    await press("Done");
    expect(ended).toEqual([{ made: true, item: null }]);
  });
});

describe("a record's fields", () => {
  const record = {
    id: "records~-~c~rec1",
    ref: { store: "records", backend: "thredz", spec: "-", partition: "c", localId: "rec1" },
    title: "Acme",
  };
  const PATH = `/api/h/${HRN}/thredz/records/rec1`;
  const held = (fields: Over, updatedAt = "2026-12-01T00:00:00.000Z") => ({
    ok: true,
    record: { record: { title: "Acme", status: "open", updatedAt, customFields: fields } },
  });

  const sent = () => home.of("knowledge.records.revise").map((call) => call.body);
  const AT2 = "2026-12-02T00:00:00.000Z";
  let now: unknown;
  const start = async (fieldsNow: Over) => {
    home.restore();
    now = held(fieldsNow);
    home = installFakeHome(
      {
        "knowledge.records.revise": (call: HomeCall) =>
          (call.body as Over)["expectUpdatedAt"] ===
          (now as ReturnType<typeof held>).record.record.updatedAt
            ? changed()
            : refused(412, "stale_version", "This record changed since you opened it."),
      },
      {
        get [PATH]() {
          return now;
        },
      },
    );
    await open("revise-fields", record);
  };
  /** One field's control, by its label. */
  const control = (name: string) => {
    const label = under(dialog() as FakeNode).find(
      (n) => n.tag === "label" && n.textContent === name,
    );
    return under(dialog() as FakeNode).find((n) => n.id === label?.attrs["for"]);
  };
  const GO = "Save the fields";

  test("only what was changed is sent, with that read's time; a hidden one is read only", async () => {
    await start({ seats: 4, active: true, note: "***", tags: ["a"] });
    const words = dialog()?.textContent ?? "";
    expect(words).toContain("note: ***. Part of this is hidden here");
    expect(words).toContain("tags: Home can't change this one.");
    expect([control("note"), control("tags")]).toEqual([undefined, undefined]);
    await press(GO);
    expect(status()).toBe("Nothing was changed yet.");
    type(control("seats"), "5");
    await press(GO);
    expect(sent()).toEqual([{ fields: { seats: 5 }, expectUpdatedAt: "2026-12-01T00:00:00.000Z" }]);
  });

  test("after the record moved, an untouched field follows it, whatever its kind, and is not sent", async () => {
    await start({ seats: 4, active: false, plan: "basic" });
    type(control("plan"), "pro");
    now = held({ seats: 9, active: true, plan: "team" }, AT2);
    await press(GO);
    expect([control("seats")?.value, control("active")?.checked]).toEqual(["9", true]);
    // What was typed is kept, with what is there now beside it.
    expect(control("plan")?.value).toBe("pro");
    expect(dialog()?.textContent).toContain("There now: team");
    await press(GO);
    expect(sent()[1]).toEqual({ fields: { plan: "pro" }, expectUpdatedAt: AT2 });
  });

  test("a changed checkbox is sent as it was set, and a field that is gone is not", async () => {
    await start({ active: false, old: "x" });
    const box = control("active") as FakeNode;
    box.checked = true;
    now = held({ active: false }, AT2);
    await press(GO);
    expect(control("old")).toBeUndefined();
    expect(dialog()?.textContent).toContain("old: This is not there any more.");
    await press(GO);
    expect(sent()[1]).toEqual({ fields: { active: true }, expectUpdatedAt: AT2 });
  });

  test("a value that comes back hidden is read only from then on, also where somebody typed", async () => {
    await start({ note: "call first", plan: "basic" });
    type(control("note"), "call twice");
    type(control("plan"), "pro");
    now = held({ note: "call ***", plan: "basic" }, AT2);
    await press(GO);
    expect(control("note")).toBeUndefined();
    expect(dialog()?.textContent).toContain("note: call ***. Part of this is hidden here");
    await press(GO);
    expect(sent()[1]).toEqual({ fields: { plan: "pro" }, expectUpdatedAt: AT2 });
  });

  test("one function says what a field may hold", () => {
    const kindOf = (value: unknown, opts?: object) => dialogs.fieldOf(value, opts).kind ?? "none";
    for (const [value, kind] of [
      [true, "check"],
      [3, "number"],
      ["a", "line"],
      ["a\nb", "lines"],
      [null, "line"],
      ["***", "none"],
      ["«ACME_HOST»", "none"],
      [["a"], "none"],
      [{ a: 1 }, "none"],
      [undefined, "none"],
    ] as const) {
      expect([value, kindOf(value)]).toEqual([value, kind]);
    }
    expect([kindOf("Long…"), kindOf("Long…", { mayBeCut: true })]).toEqual(["line", "none"]);
  });
});

describe("clearing working memory", () => {
  const plan = (fingerprint: string, files: number) => ({
    scope: "all",
    files: Array.from({ length: files }, (_, n) => ({ path: `plans/plan-000${n}.md`, size: 2048 })),
    fingerprint,
    restorableDays: 7,
  });
  const LOOK = "See what would move";
  const MOVE = "Move to the trash";

  test("nothing can move before it was listed, and a new choice drops the list", async () => {
    home.answers["knowledge.working.plan"] = () => ({ body: plan("f1", 1) });
    await open("clear", null);
    expect(shownButtons().map((n) => n.textContent)).toEqual([LOOK, "Cancel"]);
    await press(LOOK);
    expect(home.of("knowledge.working.plan")[0]?.body).toEqual({ scope: "all" });
    expect(dialog()?.textContent).toContain("plans/plan-0000.md 2 KB");
    expect(dialog()?.textContent).toContain("You can restore them for 7 days.");
    expect(shownButtons().map((n) => n.textContent)).toEqual([MOVE, "Cancel"]);
    type(fields("select")[0], "plans");
    expect(shownButtons().map((n) => n.textContent)).toEqual([LOOK, "Cancel"]);
    expect(dialog()?.textContent).toContain("crewhaus state clear --scope plans");
  });

  test("a list that changed is shown again, and moved only by a second press", async () => {
    home.answers["knowledge.working.plan"] = () => ({ body: plan("f1", 1) });
    home.answers["knowledge.working.clear"] = (call: HomeCall) =>
      (call.body as Over)["fingerprint"] === "f2"
        ? changed({ stamp: "2026-12-20T12-00-00-1" })
        : refused(412, "stale_plan", "The working memory changed.", plan("f2", 2));
    home.answers["knowledge.working.restore"] = () => changed();
    await open("clear", null);
    await press(LOOK);
    await press(MOVE);
    expect(home.of("knowledge.working.clear")).toHaveLength(1);
    expect(status()).toContain("Something changed since you looked.");
    expect(dialog()?.textContent).toContain("plans/plan-0001.md");
    await press(MOVE);
    expect(home.of("knowledge.working.clear")[1]?.body).toMatchObject({ fingerprint: "f2" });
    expect(dialog()?.textContent).toContain("You can restore it until");
    await press("Restore");
    expect(home.of("knowledge.working.restore")[0]?.body).toEqual({
      stamp: "2026-12-20T12-00-00-1",
    });
  });

  test("from an item it names that item's spec and its conversation", async () => {
    home.answers["knowledge.working.plan"] = () => ({ body: plan("f1", 0) });
    const session = "sess_0123456789abcdef";
    await open("clear", {
      id: `plans~bot~s.${session}~plan-0001`,
      ref: { store: "plans", backend: "local", spec: "bot", localId: "plan-0001" },
      scope: { kind: "session", id: session },
      title: "Plan",
    });
    await press(LOOK);
    expect(home.of("knowledge.working.plan")[0]?.body).toEqual({
      scope: "plans",
      session,
      spec: "bot",
    });
    expect(dialog()?.textContent).toContain("There is nothing here to clear.");
    expect(shownButtons().map((n) => n.textContent)).toEqual([LOOK, "Cancel"]);
  });

  test("where more than one spec has some, Home's sentence names them and a field asks which", async () => {
    home.answers["knowledge.working.plan"] = (call: HomeCall) =>
      (call.body as Over)["spec"] === "bot"
        ? { body: plan("f1", 1) }
        : refused(400, "which_spec", "More than one spec has working memory here: bot, helper.");
    await open("clear", null);
    expect(fields("input")[0]?.parentNode?.hidden).toBe(true);
    await press(LOOK);
    expect(status()).toContain("bot, helper");
    expect(fakeDocument.activeElement).toBe(fields("input")[0] as FakeNode);
    type(fields("input")[0], "bot");
    await press(LOOK);
    expect(shownButtons().map((n) => n.textContent)).toEqual([MOVE, "Cancel"]);
  });
});

describe("deleting personal data", () => {
  const LOOK = "See what it would delete";
  const GO = "Delete it";
  const plan = (over: Over = {}) => ({
    targets: [{ store: "facts", count: 1 }],
    residue: [{ code: "backups" }],
    refusals: [],
    digest: "d1",
    ...over,
  });
  const start = () => open("erase", fact({ category: "person" }), { registryName: "bot" });
  const can = () => shownButtons().some((n) => n.textContent === GO);
  const typed = () => fields("input").find((n) => n.attrs["type"] === "text");

  test("the button is there only with a clean dry run and the right name", async () => {
    home.answers["knowledge.erase.plan"] = () => ({ body: plan() });
    await start();
    expect(can()).toBe(false);
    await press(LOOK);
    expect(dialog()?.textContent).toContain("1 line about it in the fact file");
    expect(dialog()?.textContent).toContain("Backups you made.");
    expect(can()).toBe(false);
    type(typed(), "bto");
    expect(can()).toBe(false);
    type(typed(), "bot");
    expect(can()).toBe(true);
    // Another choice is another dry run.
    const also = fields("input").find((n) => n.attrs["type"] === "checkbox") as FakeNode;
    also.checked = true;
    also.fire("change");
    expect(can()).toBe(false);
    await press(LOOK);
    expect(home.of("knowledge.erase.plan")[1]?.body).toEqual({
      items: [FACT],
      includeSources: true,
    });
  });

  test("a refusal in the dry run, or nothing to delete, keeps it away whatever is typed", async () => {
    for (const over of [
      { refusals: [{ item: FACT, reason: "It is not marked." }] },
      { targets: [] },
    ]) {
      home.answers["knowledge.erase.plan"] = () => ({ body: plan(over) });
      await start();
      await press(LOOK);
      type(typed(), "bot");
      expect(can()).toBe(false);
      await press("Cancel");
    }
    expect(ended.every((outcome) => !outcome.made)).toBe(true);
  });

  test("a dry run that changed is drawn again and the name is typed again", async () => {
    home.answers["knowledge.erase.plan"] = () => ({ body: plan() });
    home.answers["knowledge.erase"] = (call: HomeCall) =>
      (call.body as Over)["digest"] === "d2"
        ? changed({ removed: { facts: 2 } })
        : refused(412, "stale_plan", "This changed since the dry run.", {
            ...plan(),
            targets: [{ store: "facts", count: 2 }],
            digest: "d2",
          });
    await start();
    await press(LOOK);
    type(typed(), "bot");
    await press(GO);
    expect(dialog()?.textContent).toContain("2 lines about it in the fact file");
    expect([typed()?.value, can()]).toEqual(["", false]);
    type(typed(), "bot");
    await press(GO);
    expect(home.of("knowledge.erase")[1]?.body).toEqual({
      items: [FACT],
      includeSources: false,
      digest: "d2",
      confirmName: "bot",
    });
    expect(dialog()?.textContent).toContain("Still there");
    await heard("Deleted.");
    await press("Close");
    expect(ended).toEqual([{ made: true, item: null }]);
  });

  test("one that did not finish names what is left, and never says Deleted", async () => {
    home.answers["knowledge.erase.plan"] = () => ({ body: plan() });
    home.answers["knowledge.erase"] = () =>
      changed(
        {},
        {
          state: "failed",
          effects: [{ kind: "trash", status: "failed", note: "could not be read" }],
        },
      );
    await start();
    await press(LOOK);
    type(typed(), "bot");
    await press(GO);
    expect(dialog()?.textContent).toContain("Not everything was deleted.");
    expect(dialog()?.textContent).toContain("Not deleted: trash snapshots. Could not be read.");
    expect(dialog()?.textContent).not.toContain("Deleted.");
    await heard("Not everything was deleted.");
    await press("Close");
    // It may still be there, so the page shows it as it is now.
    expect(ended).toEqual([{ made: true }]);
  });

  test("a copy in a harness this person does not manage is Home's sentence, and no button", async () => {
    home.answers["knowledge.erase.plan"] = () =>
      refused(403, "reaches_another_harness", "Another harness holds a copy of this.");
    await start();
    await press(LOOK);
    expect(status()).toBe("Another harness holds a copy of this.");
    expect(can()).toBe(false);
  });
});

describe("what an item offers, as a list", () => {
  const offers = (item: Over) =>
    dialogs.offersNode(item, { harness: HRN, hostOf: () => ({ opener }) }) as FakeNode | null;

  test("each button names its item and has its command; one reason is said once", () => {
    const node = offers(
      fact({
        operations: [
          { op: "mark", supported: true, cliTwin: "crewhaus memory mark mem_1 --personal" },
          { op: "correct", supported: false, reason: "It was replaced.", cliTwin: null },
          { op: "forget", supported: false, reason: "It was replaced.", cliTwin: null },
          { op: "verify", supported: true, cliTwin: "crewhaus datasets verify x" },
        ],
      }),
    ) as FakeNode;
    const buttons = under(node).filter(
      (n) => n.tag === "button" && !n.textContent.startsWith("copy"),
    );
    expect(buttons.map((n) => n.textContent)).toEqual([
      "Mark as personal data…: Refunds over $500 need a seco…",
    ]);
    expect(node.textContent).toContain("Correct, Forget: It was replaced.");
    expect(node.textContent).toContain("crewhaus memory mark mem_1 --personal");
    expect(node.textContent).toContain("crewhaus datasets verify x");
    expect(buttons.some((n) => n.disabled)).toBe(false);
  });

  test("one with no command names the request that does the same", () => {
    const node = offers(
      hosted({ operations: [{ op: "signals", supported: true, cliTwin: null }] }),
    );
    expect(node?.textContent).toContain("crewhaus api knowledge.wiki.signals --body-file <file>");
    expect(offers(fact({ operations: [] }))).toBeNull();
  });
});
