/**
 * The Thredz view's WRITE-SAFETY decisions.
 *
 * Everything this screen sends upstream lands in someone else's workspace,
 * so the two decisions that can destroy content there — whether a served
 * body may be written back at all, and which fields an edit actually carries
 * — are pure functions in `views/thredz.js` and are proven here. The exact
 * file the browser loads is the file under test.
 *
 * The rest is a source scan, the same technique `creds-views.test.ts` uses:
 * this package deliberately ships no headless-DOM machinery, and what has to
 * hold is structural (the editor applies the guard; it never echoes a value
 * it was seeded with; the restore button reports what the server DID).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { resetDiscovery } from "../assets/js/v1.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import {
  keyStanding,
  maskedEditGuard,
  proxyState,
  renderThredz,
  renderThredzGlobal,
  wikiEditBody,
  wiringCard,
} from "../assets/js/views/thredz.js";
import {
  FakeNode,
  clearFakeDom,
  fakeBody,
  installFakeDom,
  said,
  settled,
  under,
} from "./__test__/fake-dom";
import { type HomeCall, changed, installFakeHome, refused } from "./__test__/fake-home";

/** Wait until the live region has said something with these words in it. */
const heard = async (words: string) => {
  for (let i = 0; i < 200 && !said.some((line) => line.includes(words)); i++) await Bun.sleep(5);
  expect(said.join(" | ")).toContain(words);
};

const VIEW_PATH = join(import.meta.dir, "..", "assets", "js", "views", "thredz.js");

function viewSource(): string {
  return readFileSync(VIEW_PATH, "utf8");
}

/** One top-level function's source, so an assertion about the editor cannot
 *  be satisfied (or broken) by an unrelated part of the module. */
function functionSource(name: string): string {
  const src = viewSource();
  const start = src.indexOf(`function ${name}(`);
  expect(start).toBeGreaterThan(-1);
  const end = src.indexOf("\nfunction ", start + 1);
  return src.slice(start, end === -1 ? undefined : end);
}

describe("keyStanding", () => {
  test("a key that is missing and a key that may not go to the address read differently", () => {
    const of = (keyPresent: boolean, keySource: string | null) =>
      keyStanding({ keyPresent, keySource });
    expect(of(true, "harness-env")).toBe("resolved from harness-env");
    expect(of(false, "harness-env")).toBe("not sent to this address");
    expect(of(false, "spec-literal")).toBe("not set");
    expect(of(false, null)).toBe("not set");
  });

  test("the words beside the light say which of the two it is", () => {
    const of = (keySource: string | null) => proxyState({ unconfigured: true, keySource });
    expect(of("harness-env")).toEqual({ state: "off", label: "key not sent to this address" });
    expect(of(null)).toEqual({ state: "off", label: "no key in this harness" });
  });
});

/** Just enough DOM for a card: elements and text, and nothing else. */
class ShimNode {
  readonly children: ShimNode[] = [];
  className = "";
  textContent = "";
  setAttribute(): void {}
  appendChild(child: ShimNode): ShimNode {
    this.children.push(child);
    return child;
  }
}

/** Every text a card shows, in order. */
function textsOf(draw: () => ShimNode): string[] {
  const g = globalThis as Record<string, unknown>;
  const saved = { document: g["document"], Node: g["Node"] };
  g["Node"] = ShimNode;
  g["document"] = {
    createElement: () => new ShimNode(),
    createTextNode: (value: string) => Object.assign(new ShimNode(), { textContent: value }),
  };
  try {
    const walk = (node: ShimNode): string[] => [node.textContent, ...node.children.flatMap(walk)];
    return walk(draw()).filter((text) => text !== "");
  } finally {
    g["document"] = saved.document;
    g["Node"] = saved.Node;
  }
}

describe("wiringCard", () => {
  test("for a spec that names a workspace it shows the server's sentence, once, and nothing else", () => {
    const note = "THREDZ_API_KEY is not set. Add it there.";
    const spec = { declared: true, envName: "THREDZ_API_KEY", inlineKey: false };
    expect(textsOf(() => wiringCard({ note, spec }))).toEqual(["Not wired to a workspace", note]);
  });

  test("for a spec that names none it says how to add one", () => {
    const texts = textsOf(() => wiringCard({ note: "None.", spec: { declared: false } }));
    expect(texts.slice(0, 2)).toEqual(["Not wired to a workspace", "None."]);
    expect(texts).toContain("thredz:");
  });
});

describe("maskedEditGuard", () => {
  test("a body carrying the mask mark is read-only, and it says why", () => {
    // Served text is MASKED. Saving it back would persist `***` over the
    // real span — upstream, in a workspace other people read.
    for (const mark of ["***", "[redacted]", "«GITHUB_TOKEN»"]) {
      const guard = maskedEditGuard(`export GITHUB_TOKEN=${mark}\nrestart the worker`);
      expect([mark, guard.readOnly]).toEqual([mark, true]);
      expect(String(guard.reason)).toContain("persist the mask");
      expect(String(guard.reason)).toContain("Thredz workspace");
    }
  });

  test("an ordinary body is editable, and a missing one is not a crash", () => {
    expect(maskedEditGuard("step one\nstep two")).toEqual({ readOnly: false, reason: null });
    expect(maskedEditGuard(undefined).readOnly).toBe(false);
    expect(maskedEditGuard(null).readOnly).toBe(false);
  });
});

describe("wikiEditBody", () => {
  test("the title is NEVER sent — the served one is masked, and a default renames the article", () => {
    const edit = wikiEditBody("MY TEXT", 7, "(unchanged)", "");
    expect(edit).not.toHaveProperty("title");
    expect(edit).not.toHaveProperty("status");
    expect(edit).not.toHaveProperty("visibility");
    expect(edit["body"]).toBe("MY TEXT");
    expect(edit["expectedVersion"]).toBe(7);
  });

  test("visibility rides along only when the operator picked one", () => {
    expect(wikiEditBody("x", 1, "shared", "")["visibility"]).toBe("shared");
    expect(wikiEditBody("x", 1, "private", "")["visibility"]).toBe("private");
    expect(wikiEditBody("x", 1, "(unchanged)", "")).not.toHaveProperty("visibility");
  });

  test("an absent version is absent rather than invented — the server refuses that write", () => {
    expect(wikiEditBody("x", null, "(unchanged)", "")).not.toHaveProperty("expectedVersion");
    expect(wikiEditBody("x", 0, "(unchanged)", "")["expectedVersion"]).toBe(0);
  });

  test("an empty edit message is omitted, a typed one is trimmed", () => {
    expect(wikiEditBody("x", 1, "(unchanged)", "   ")).not.toHaveProperty("editMessage");
    expect(wikiEditBody("x", 1, "(unchanged)", "  fix typo ")["editMessage"]).toBe("fix typo");
  });
});

describe("the article editor", () => {
  test("it applies the mask guard and locks the form rather than saving a view", () => {
    const editor = functionSource("editorCard");
    expect(editor).toContain("maskedEditGuard(");
    expect(editor).toContain("save.disabled = true");
    expect(editor).toContain("body.readOnly = true");
  });

  test("it never echoes the article's own title back into the write", () => {
    // `maskArticle` masks the title too, so echoing it persists the mask;
    // and a defaulted title renames the article to its slug upstream.
    const editor = functionSource("editorCard");
    expect(editor).toContain("wikiEditBody(");
    expect(editor).not.toContain("article.title");
    expect(editor).not.toContain("title:");
  });
});

describe("the record restore button", () => {
  test("the toast reports what the server DID, not what the button hoped", () => {
    // Restore is a one-shot: the second click has nothing to put back and
    // the server answers `restored: false`. Asserting "Record restored" on
    // `ok === true` would have told the operator a no-op was a restore.
    const flat = viewSource().replace(/\s+/g, " ");
    expect(flat).toContain('if (res.restored === true) toast("Record restored"');
    expect(flat).not.toContain('api.thredzRecordRestore({ id: ctx.id, recordId }, {}), "Record');
  });

  test("the button leaves the flight while a restore is in the air", () => {
    const flat = viewSource().replace(/\s+/g, " ");
    expect(flat).toContain("button.disabled = true");
  });
});

describe("the Thredz page as Home answers it", () => {
  const HRN = "hrn_0123456789abcdef";
  const API = `/api/h/${HRN}/thredz`;
  const KEYS = {
    body: {
      harness: HRN,
      declared: true,
      identities: [
        {
          identity: "crew",
          source: "The harness's .env",
          reachable: true,
          objects: [
            { object: "article", read: true, write: true },
            { object: "credential", read: false, write: false, reason: "It needs an admin key." },
          ],
        },
        {
          identity: "role:researcher",
          space: "notes",
          reachable: false,
          note: "No key.",
          objects: [],
        },
      ],
      leftOut: 2,
      index: { enabled: false, state: "off" },
    },
  };
  let restoreDom: () => void;
  let home: ReturnType<typeof installFakeHome>;
  beforeAll(() => {
    restoreDom = installFakeDom();
  });
  afterAll(() => {
    home.restore();
    restoreDom();
  });
  beforeEach(() => {
    clearFakeDom();
    resetDiscovery();
    home?.restore();
  });
  const status = { ok: true, keyPresent: true, spec: { declared: true }, backend: "thredz" };

  async function open(rest: string[], legacy: Record<string, unknown> = {}) {
    home = installFakeHome(
      { "knowledge.thredz.status": () => KEYS },
      { [API]: status, [`${API}/wiki`]: { ok: true, articles: [] }, ...legacy },
    );
    const root = fakeBody.appendChild(new FakeNode("div"));
    await renderThredz(root, { id: HRN, route: { rest }, setSub: () => undefined });
    await settled();
    return root;
  }

  test("each key says whose it is, its space, where it comes from and what it reaches, in words", async () => {
    const root = await open([]);
    const words = root.textContent;
    expect(words).toContain("Keys and what they reach");
    expect(words).toContain("The crew's key");
    expect(words).toContain("Read from: The harness's .env");
    expect(words).toContain("Role researcher");
    expect(words).toContain("Space notes");
    expect(words).toContain("It needs an admin key.");
    expect(words).toContain("2 more keys are named in the spec and not looked at here.");
    // What a key can't do is text: no control of the card is a dead one.
    const card = under(root).find(
      (n) => n.tag === "section" && n.textContent.startsWith("Keys and what they reach"),
    ) as FakeNode;
    expect(under(card).filter((n) => ["button", "input", "select"].includes(n.tag))).toEqual([]);
  });

  test("an address with an article opens that article", async () => {
    const root = await open(["wiki", "billing-faq"], {
      [`${API}/wiki/billing-faq`]: {
        ok: true,
        article: { title: "Billing FAQ", slug: "billing-faq", body: "Nine to five." },
        version: 2,
      },
      [`${API}/wiki/billing-faq/versions`]: { ok: true, versions: [] },
    });
    expect(root.textContent).toContain("Nine to five.");
    expect((await open(["wiki"])).textContent).not.toContain("Nine to five.");
  });

  test("a record type's fields are a table; without them it is drawn as before", async () => {
    const fields = { owner: {}, seats: {} };
    const schemas = (readable: unknown) => ({
      [`${API}/records`]: { ok: true, records: [] },
      [`${API}/schemas`]: { ok: true, schemas: [{ type: "client", fields, readable }] },
    });
    const readable = [
      { field: "owner", type: "string", required: true, constraint: null },
      { field: "seats", type: "number", required: false, constraint: "at least 1" },
    ];
    const root = await open(["records"], schemas(readable));
    const region = under(root).find((n) => n.attrs["aria-label"] === "Fields of client");
    expect(region?.textContent).toContain("seatsnumberNoat least 1");
    const before = await open(["records"], schemas(undefined));
    expect(under(before).some((n) => n.attrs["aria-label"] === "Fields of client")).toBe(false);
    expect(
      under(before)
        .filter((n) => n.className === "chip")
        .map((n) => n.textContent),
    ).toEqual(expect.arrayContaining(["owner", "seats"]));
  });

  test("a traversal says what leads to what; without that it is counted as before", async () => {
    const walked = async (rows: unknown) => {
      const root = await open(["graph"], {
        [`${API}/traverse`]: {
          ok: true,
          nodes: [{ id: "a", title: "Acme" }],
          edges: [{ sourceId: "a", destinationId: "b" }],
          rows,
        },
      });
      const form = under(root).find((n) => n.tag === "form") as FakeNode;
      const first = under(form).find((n) => n.tag === "input") as FakeNode;
      first.value = "a";
      form.fire("submit");
      await settled();
      return root.textContent;
    };
    expect(await walked([{ from: "Acme", relation: "billed to", to: "Globex" }])).toContain(
      "Acme — billed to → Globex",
    );
    expect(await walked(undefined)).toContain("1 edges");
  });

  describe("Connections", () => {
    const fleet = {
      "/api/thredz": {
        keyPresent: false,
        wired: 1,
        harnesses: [
          { id: HRN, specName: "bot", declared: true },
          { id: "hrn_fedcba9876543210", specName: "other", declared: false },
        ],
      },
    };
    async function connections(can: Record<string, boolean>) {
      home = installFakeHome(
        {
          "knowledge.thredz.status": () => KEYS,
          "knowledge.thredz.index": () => changed(),
          "me.get": () => ({ body: { can } }),
        },
        fleet,
      );
      const root = fakeBody.appendChild(new FakeNode("div"));
      await renderThredzGlobal(root);
      await settled();
      const folds = under(root).filter((n) => n.tag === "details");
      const check = folds.find((n) => n.textContent.startsWith("Check keys")) as FakeNode;
      const open = async () => {
        check.open = true;
        check.fire("toggle");
        await settled();
      };
      const toggle = () =>
        under(root).find((n) => n.tag === "button" && n.attrs["aria-pressed"] !== undefined);
      return { root, folds, open, toggle };
    }

    test("a harness's keys are asked about only when its line is opened, and once", async () => {
      const { root, folds, open, toggle } = await connections({ "home.settings.manage": true });
      expect(home.of("knowledge.thredz.status")).toEqual([]);
      expect(folds.filter((n) => n.textContent.startsWith("Check keys"))).toHaveLength(1);
      expect(toggle()).toBeUndefined();
      await open();
      await open();
      expect(home.of("knowledge.thredz.status").map((call: HomeCall) => call.params["h"])).toEqual([
        HRN,
      ]);
      expect(root.textContent).toContain("The crew's key");
      expect(toggle()?.attrs["aria-pressed"]).toBe("false");
      // Whoever pressed it stays on that line, and hears what came of it.
      await heard("The crew's key: reachable.");
    });

    test("the wait and a failure are heard too", async () => {
      const { open } = await connections({ "home.settings.manage": true });
      let answer: (given: unknown) => void = () => undefined;
      home.answers["knowledge.thredz.status"] = () =>
        new Promise((done) => {
          answer = done;
        }) as never;
      await open();
      await heard("Asking Thredz what each key can do…");
      answer(refused(503, "unavailable", "Home is busy."));
      await heard("Home is busy.");
    });

    test("the switch says what Home did, and goes back when Home refused", async () => {
      const { root, open, toggle } = await connections({ "home.settings.manage": true });
      await open();
      toggle()?.click();
      await settled();
      expect(home.of("knowledge.thredz.index")[0]?.body).toEqual({ enabled: true });
      expect(toggle()?.attrs["aria-pressed"]).toBe("true");
      home.answers["knowledge.thredz.index"] = () => refused(403, "forbidden", "Ask an owner.");
      toggle()?.click();
      await settled();
      expect(toggle()?.attrs["aria-pressed"]).toBe("true");
      expect(root.textContent).toContain("Ask an owner.");
    });

    test("where Home could not say who may change it, nobody is told that they can't", async () => {
      const { root, open, toggle } = await connections({});
      home.answers["me.get"] = () => refused(503, "unavailable", "Home is busy.");
      await open();
      expect(toggle()).toBeDefined();
      expect(root.textContent).not.toContain("An owner can change this.");
    });

    test("a person who can't change it reads how it is set", async () => {
      const { root, open, toggle } = await connections({});
      await open();
      expect(toggle()).toBeUndefined();
      expect(root.textContent).toContain("Search leaves out article and record names");
    });
  });
});
