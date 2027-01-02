import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  DRAFT_CAP_BYTES,
  bindDraft,
  canStash,
  clearDraft,
  decodeVersioned,
  draftKey,
  encodeVersioned,
  keepDraftsFor,
  restore,
  somebodySignedIn,
  stash,
  waitForPerson,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/ui/draft.js";

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
    get length() {
      return data.size;
    },
    key: (i: number) => [...data.keys()][i] ?? null,
  };
}

const [ANA, BEN] = ["prn_ana", "prn_ben"];
/** A tab's storage with Ana signed in. */
function anas() {
  const storage = memoryStorage();
  keepDraftsFor(ANA, { storage });
  return storage;
}

describe("drafts", () => {
  test("a key names the route and the field", () => {
    expect(draftKey("h/hrn_1/advisor", "issue-title")).toBe(
      "hangar.draft.h/hrn_1/advisor.issue-title",
    );
  });

  test("a prose field is kept and read back, and an empty one clears", () => {
    const storage = anas();
    const key = draftKey("r", "f");
    expect(stash(key, "half a sentence", { storage, field: { type: "text" } })).toEqual({
      ok: true,
      reason: null,
    });
    expect(restore(key, { storage })).toBe("half a sentence");
    stash(key, "", { storage });
    expect(restore(key, { storage })).toBeNull();
    stash(key, "again", { storage });
    clearDraft(key, { storage });
    expect(storage.data.has(key)).toBe(false);
  });

  test.each([
    ["a password field", { type: "password" }],
    ["a field marked secret", { type: "text", dataset: { secret: "" } }],
    ["a current password", { type: "text", autocomplete: "current-password" }],
    ["a new password", { type: "text", autocomplete: "section-a new-password" }],
    ["a one-time code", { type: "text", autocomplete: "one-time-code" }],
    ["a card number", { type: "text", autocomplete: "cc-number" }],
    ["a card code", { type: "text", autocomplete: "billing cc-csc" }],
    ["nothing at all", null],
  ])("%s is never kept", (_what, field) => {
    expect(canStash(field)).toBe(false);
    const storage = anas();
    expect(stash("k", "sk-something-secret", { storage, field }).ok).toBe(false);
    expect(storage.data.has("k")).toBe(false);
  });

  test("an element's attributes are read too", () => {
    const element = (attrs: Record<string, string>) => ({
      getAttribute: (name: string) => attrs[name] ?? null,
    });
    expect(canStash(element({ type: "password" }))).toBe(false);
    expect(canStash(element({ "data-secret": "" }))).toBe(false);
    expect(canStash(element({ type: "text", autocomplete: "off" }))).toBe(true);
  });

  test("over the cap is refused rather than cut, and what was kept is cleared", () => {
    const storage = anas();
    stash("k", "short", { storage });
    expect(stash("k", "x".repeat(DRAFT_CAP_BYTES + 1), { storage })).toEqual({
      ok: false,
      reason: "too-large",
    });
    expect(storage.data.has("k")).toBe(false);
    // The cap is in bytes: four-byte characters reach it four times sooner.
    expect(stash("k", "😀".repeat(DRAFT_CAP_BYTES / 4 + 1), { storage }).reason).toBe("too-large");
  });

  test("a storage that throws loses the draft, never the page", () => {
    const throwing = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    };
    expect(stash("k", "text", { storage: throwing })).toEqual({
      ok: false,
      reason: "storage-failed",
    });
    expect(restore("k", { storage: throwing })).toBeNull();
    expect(() => clearDraft("k", { storage: throwing })).not.toThrow();
    expect(stash("k", "text", { storage: null }).reason).toBe("no-storage");
  });

  test("a versioned draft keeps the version it was typed against", () => {
    const text = encodeVersioned(3, "my edit");
    expect(decodeVersioned(text)).toEqual({ base: 3, body: "my edit" });
    // An empty body encodes as nothing, so stashing it clears the draft.
    expect(encodeVersioned(3, "")).toBe("");
    // A body that looks like a record is still just a body.
    expect(decodeVersioned(encodeVersioned(1, '{"v":1,"base":9}'))).toEqual({
      base: 1,
      body: '{"v":1,"base":9}',
    });
  });

  test.each([
    ["plain text with no version", "How this harness is run."],
    ["another format", JSON.stringify({ v: 2, base: 1, body: "x" })],
    ["a fractional version", JSON.stringify({ v: 1, base: 1.5, body: "x" })],
    ["a negative version", JSON.stringify({ v: 1, base: -1, body: "x" })],
    ["an empty body", JSON.stringify({ v: 1, base: 1, body: "" })],
    ["nothing", null],
  ])("%s is never adopted as a versioned draft", (_what, text) => {
    expect(decodeVersioned(text)).toBeNull();
  });
});

describe("bindDraft", () => {
  type Listener = () => void;
  function fakeField(value = "") {
    const listeners: Listener[] = [];
    return {
      type: "text",
      value,
      addEventListener: (_event: string, listener: Listener) => {
        listeners.push(listener);
      },
      typeIn(text: string) {
        this.value = text;
        for (const listener of listeners) listener();
      },
    };
  }
  const real = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  let storage = memoryStorage();
  beforeEach(() => {
    storage = anas();
    Object.defineProperty(globalThis, "sessionStorage", { value: storage, configurable: true });
  });
  afterEach(() => {
    if (real === undefined) Reflect.deleteProperty(globalThis, "sessionStorage");
    else Object.defineProperty(globalThis, "sessionStorage", real);
  });

  test("plain prose goes back into an empty field", () => {
    storage.setItem("k", "half a sentence");
    const field = fakeField();
    expect(bindDraft(field, "k").kept).toBe("half a sentence");
    expect(field.value).toBe("half a sentence");
  });

  test("a versioned draft is handed to the caller, never put back by itself", () => {
    storage.setItem("k", encodeVersioned(1, "typed against version 1"));
    const field = fakeField();
    let base = 2;
    const bound = bindDraft(field, "k", { base: () => base });
    expect(bound.kept).toEqual({ base: 1, body: "typed against version 1" });
    expect(field.value).toBe("");
    // Each keystroke is kept with the version being edited at that moment.
    field.typeIn("new words");
    expect(decodeVersioned(storage.getItem("k"))).toEqual({ base: 2, body: "new words" });
    base = 5;
    field.typeIn("more words");
    expect(decodeVersioned(storage.getItem("k"))).toEqual({ base: 5, body: "more words" });
    bound.clear();
    expect(storage.getItem("k")).toBeNull();
  });

  test("a plain-text draft is not adopted where a version is required", () => {
    storage.setItem("k", "no version here");
    expect(bindDraft(fakeField(), "k", { base: () => 1 }).kept).toBeNull();
  });
});

describe("whose a draft is", () => {
  const ADVICE = draftKey("h/hrn_1/advisor/a1", "comment");
  const ARTICLE = draftKey("hrn_1/knowledge", "wiki~bot~-~billing-faq");
  const typed = () => {
    const storage = memoryStorage();
    storage.setItem("hangar.session", "cha_1");
    keepDraftsFor(ANA, { storage });
    stash(ADVICE, "half a comment", { storage });
    stash(ARTICLE, encodeVersioned(3, "half an article"), { storage });
    return storage;
  };
  const left = (storage: ReturnType<typeof memoryStorage>) =>
    [ADVICE, ARTICLE].filter((key) => storage.data.has(key));

  test("the same person finds theirs, however often the tab is loaded", () => {
    const storage = typed();
    keepDraftsFor(ANA, { storage });
    keepDraftsFor(ANA, { storage });
    expect(left(storage)).toEqual([ADVICE, ARTICLE]);
  });

  test("another person, and nobody, find none, and the rest of the tab's storage stays", () => {
    for (const next of [BEN, null]) {
      const storage = typed();
      keepDraftsFor(next, { storage });
      expect([next, left(storage)]).toEqual([next, []]);
      expect(storage.data.get("hangar.session")).toBe("cha_1");
      // Ana's are gone for good: coming back does not bring them.
      keepDraftsFor(ANA, { storage });
      expect(left(storage)).toEqual([]);
    }
  });

  test("one nobody can say who typed goes too", () => {
    const storage = memoryStorage();
    stash(ADVICE, "whose?", { storage });
    keepDraftsFor(ANA, { storage });
    expect(left(storage)).toEqual([]);
  });

  test("a storage that throws is no reason to fail", () => {
    const broken = {
      getItem: () => {
        throw new Error("blocked");
      },
    };
    expect(() => keepDraftsFor(ANA, { storage: broken })).not.toThrow();
  });

  test("while nobody knows who is here, none is shown and none is deleted", () => {
    const storage = typed();
    waitForPerson();
    expect(restore(ADVICE, { storage })).toBeNull();
    expect(left(storage)).toEqual([ADVICE, ARTICLE]);
    keepDraftsFor(ANA, { storage });
    expect(restore(ADVICE, { storage })).toBe("half a comment");
  });

  test("a page that changes hands leaves the next person nothing, not what was typed meanwhile either", () => {
    const storage = typed();
    waitForPerson();
    stash(ADVICE, "half a comment, and more", { storage });
    keepDraftsFor(BEN, { storage });
    expect([restore(ADVICE, { storage }), left(storage)]).toEqual([null, []]);
  });

  test("what one tab's storage holds of another person is never shown, whoever asks", () => {
    const storage = typed();
    keepDraftsFor(BEN, { storage: memoryStorage() });
    expect(restore(ADVICE, { storage })).toBeNull();
  });
});

describe("while Home has not said who is here", () => {
  const KEY = draftKey("h/hrn_1/advisor/a1", "comment");
  /** A tab that was just loaded: nobody is known, and nobody was. */
  const loaded = (storage = memoryStorage()) => {
    keepDraftsFor(null, { storage: memoryStorage() });
    waitForPerson();
    return storage;
  };

  test("what is typed waits, and is in the storage once a later check says who it is", () => {
    const storage = loaded();
    expect(stash(KEY, "half a comment", { storage }).ok).toBe(true);
    expect(storage.data.size).toBe(0);
    // No sign-in was asked for in between, so it is theirs, and so is the page.
    expect(keepDraftsFor(ANA, { storage })).toBe(false);
    expect(restore(KEY, { storage })).toBe("half a comment");
  });

  test("and then a sign-in is asked for: it is nobody's, and the page is not for who comes", () => {
    for (const who of [BEN, ANA]) {
      const storage = loaded();
      stash(KEY, "half a comment", { storage });
      waitForPerson();
      // The field still holds it, and every key pressed in it would keep all of it.
      expect(stash(KEY, "half a comment, and more", { storage }).ok).toBe(false);
      somebodySignedIn();
      expect([who, keepDraftsFor(who, { storage })]).toEqual([who, true]);
      expect([restore(KEY, { storage }), storage.data.has(KEY)]).toEqual([null, false]);
      // From here on the page is theirs.
      stash(KEY, "my own", { storage });
      expect([keepDraftsFor(who, { storage }), restore(KEY, { storage })]).toEqual([
        false,
        "my own",
      ]);
    }
  });

  test("before the page is drawn there is nothing of nobody's on it: it is drawn for who comes", () => {
    const storage = loaded();
    waitForPerson({ drawn: false });
    expect(keepDraftsFor(ANA, { storage })).toBe(false);
    stash(KEY, "half a comment", { storage });
    expect(restore(KEY, { storage })).toBe("half a comment");
  });

  test("a second sign-in before Home said who came first: what is on the page is nobody's", () => {
    const storage = anas();
    waitForPerson();
    somebodySignedIn();
    stash(KEY, "by who came", { storage });
    waitForPerson();
    // Ana again, but the one in between may have been anybody.
    expect(keepDraftsFor(ANA, { storage })).toBe(true);
    expect([restore(KEY, { storage }), storage.data.has(KEY)]).toEqual([null, false]);
  });

  test("on a page that was somebody's until their session ended, it is theirs at once", () => {
    const storage = anas();
    waitForPerson();
    stash(KEY, "after it ended", { storage });
    expect([storage.data.get(KEY), restore(KEY, { storage })]).toEqual(["after it ended", null]);
    somebodySignedIn();
    // Whoever this is, it is not known to be Ana.
    stash(KEY, "by who came", { storage });
    expect(storage.data.get(KEY)).toBe("after it ended");
    expect(keepDraftsFor(BEN, { storage })).toBe(true);
    expect([restore(KEY, { storage }), storage.data.has(KEY)]).toEqual([null, false]);
  });

  test("the page says it is another's for everyone but who it was for", () => {
    const storage = anas();
    expect(keepDraftsFor(ANA, { storage })).toBe(false);
    waitForPerson();
    expect(keepDraftsFor(ANA, { storage })).toBe(false);
    expect(keepDraftsFor(BEN, { storage })).toBe(true);
    expect(keepDraftsFor(null, { storage })).toBe(false);
  });
});

describe("a field that is bound before it is known who is here", () => {
  const real = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  let storage = memoryStorage();
  const [A, V] = [draftKey("r", "comment"), draftKey("r", "article")];
  const field = () => {
    const listeners: (() => void)[] = [];
    return {
      type: "textarea",
      value: "",
      addEventListener: (_name: string, fn: () => void) => void listeners.push(fn),
      typeIn(text: string) {
        this.value = text;
        for (const fn of listeners) fn();
      },
    };
  };
  beforeEach(() => {
    storage = anas();
    Object.defineProperty(globalThis, "sessionStorage", { value: storage, configurable: true });
    stash(A, "Ana's comment");
    stash(V, encodeVersioned(2, "Ana's article"));
    // The tab is loaded again: nobody was here before.
    const kept = new Map(storage.data);
    keepDraftsFor(null);
    for (const [key, value] of kept) storage.setItem(key, value);
    waitForPerson();
  });
  afterEach(() => {
    if (real === undefined) Reflect.deleteProperty(globalThis, "sessionStorage");
    else Object.defineProperty(globalThis, "sessionStorage", real);
  });

  test("takes its draft once the same person is known, while it is still empty", () => {
    const [empty, started] = [field(), field()];
    expect(bindDraft(empty, A).kept).toBeNull();
    bindDraft(started, A);
    expect(empty.value).toBe("");
    started.typeIn("Something new");
    keepDraftsFor(ANA);
    // What was typed meanwhile is hers, and is kept in place of the older one.
    expect([empty.value, started.value]).toEqual(["Something new", "Something new"]);
    expect(restore(A)).toBe("Something new");
  });

  test("gives a versioned one to its caller, and a field of somebody else nothing", () => {
    const late: unknown[] = [];
    const opts = { base: () => 3, late: (kept: unknown) => void late.push(kept) };
    expect(bindDraft(field(), V, opts).kept).toBeNull();
    keepDraftsFor(ANA);
    expect(late).toEqual([{ base: 2, body: "Ana's article" }]);
    waitForPerson();
    const other = field();
    bindDraft(other, A);
    bindDraft(field(), V, opts);
    keepDraftsFor(BEN);
    expect([other.value, late.length]).toEqual(["", 1]);
  });

  test("does not give a versioned one over what somebody typed meanwhile", () => {
    const late: unknown[] = [];
    const started = field();
    bindDraft(started, V, { base: () => 3, late: (kept: unknown) => void late.push(kept) });
    started.typeIn("Something new");
    keepDraftsFor(ANA);
    expect(late).toEqual([]);
    expect(decodeVersioned(restore(V))).toEqual({ base: 3, body: "Something new" });
  });
});
