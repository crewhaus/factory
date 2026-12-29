/**
 * Settings › Home › Assistant actions, against just enough DOM: what a rule says of itself,
 * who may turn one on or off, and that nothing is turned on but from the page that was read.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  OPERATION_WORDS,
  assistantActionsCard,
  coversWords,
  harnessNames,
  rulesModel,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/views/assistant-actions.js";
import { FakeNode, fakeBody, fakeDocument, under } from "./__test__/fake-dom";

/** This package takes no dependency: the contract is read where it stands beside it. */
const { ASSISTANT_ELIGIBLE } = (await import(
  join(import.meta.dir, "..", "..", "control-contract", "src", "delegation.ts")
)) as { readonly ASSISTANT_ELIGIBLE: Readonly<Record<string, unknown>> };

const RULE = "rule_01jc0000000000000000000001";
const OLD = "rule_01jc0000000000000000000002";
const ALPHA = "hrn_00000000000000a1";
const BRAVO = "hrn_00000000000000b2";
const row = (over: Record<string, unknown> = {}) => ({
  id: RULE,
  action: "assistant",
  state: "active",
  revision: 1,
  label: "Carries out the actions you confirm",
  endsAt: "2027-01-11T12:00:00.000Z",
  uses: 2,
  ...over,
});
const listOf = (items: unknown[], manage = true) => ({
  items,
  ...(items.length === 0
    ? {
        empty: { reason: "no-data", remedy: "Whoever manages Home's settings can turn a rule on." },
      }
    : {}),
  you: { manage, propose: false, suspend: false },
  ceiling: { present: true, maxDays: 90 },
  offers: [],
  proposals: [],
  note: "",
});
const detail = {
  terms: { days: 14, scope: { operations: ["controls.pause"], harnesses: [ALPHA], daily: 20 } },
};
const page = (over: Record<string, unknown> = {}) => ({
  action: "assistant",
  title: "Let the assistant carry out the actions you confirm",
  sections: [{ id: "does", heading: "What it may carry out", lines: ["Pause new work."] }],
  text: "",
  consequencesDigest: "a".repeat(64),
  confirmName: "Home",
  verb: "crewhaus api home.delegations.enable --body-file rule.json",
  ...over,
});

const g = globalThis as Record<string, unknown>;
const NAMES = ["document", "Node", "HTMLElement"] as const;
const saved = Object.fromEntries(NAMES.map((name) => [name, g[name]]));
beforeAll(() => {
  g["document"] = fakeDocument;
  g["Node"] = FakeNode;
  g["HTMLElement"] = FakeNode;
});
beforeEach(() => fakeBody.replaceChildren());
afterAll(() => {
  for (const name of NAMES) {
    if (saved[name] === undefined) Reflect.deleteProperty(g, name);
    else g[name] = saved[name];
  }
});

const settle = async (): Promise<void> => {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
};
const only = (root: FakeNode, tag: string, words: string): FakeNode => {
  const found = under(root).filter((n) => n.tag === tag && n.textContent === words);
  expect(`${words}: ${found.length}`).toBe(`${words}: 1`);
  return found[0] as FakeNode;
};
const buttons = (root: FakeNode): string[] =>
  under(root)
    .filter((n) => n.tag === "button")
    .map((n) => n.textContent);

/** The card, over an API that keeps what it was sent. */
async function card(list: unknown, answers: Record<string, unknown[]> = {}) {
  const sent: { id: string; opts: Record<string, unknown>; key?: string }[] = [];
  const dialogs: { onConfirm: () => Promise<void> }[] = [];
  const stands: Record<string, unknown> = {
    "home.delegations.list": { ok: true, status: 200, body: list },
    "home.delegations.get": { ok: true, status: 200, body: detail },
    "harnesses.list": {
      ok: true,
      status: 200,
      body: {
        items: [
          { id: ALPHA, slug: "alpha" },
          { id: BRAVO, slug: "bravo" },
        ],
      },
    },
    "home.delegations.preview": { ok: true, status: 200, body: page() },
  };
  const answerTo = (id: string) => answers[id]?.shift() ?? stands[id];
  let made = 0;
  const node = (await assistantActionsCard({
    call: async (id: string, opts: Record<string, unknown> = {}) => {
      sent.push({ id, opts });
      return answerTo(id);
    },
    createAction: (id: string, opts: Record<string, unknown>) => {
      made += 1;
      const key = `key-${made}`;
      return {
        key,
        run: async () => {
          sent.push({ id, opts, key });
          return (
            answerTo(id) ?? { ok: true, status: 200, body: { receipt: { state: "succeeded" } } }
          );
        },
      };
    },
    confirmAction: (opts: never) => dialogs.push(opts),
  })) as FakeNode;
  fakeBody.appendChild(node);
  const writes = () =>
    sent.filter(({ id }) => ["home.delegations.enable", "home.delegations.revoke"].includes(id));
  return { node, sent, dialogs, writes };
}

const boxes = (root: FakeNode): FakeNode[] =>
  under(root).filter((n) => n.tag === "input" && n.attrs["type"] === "checkbox");
const pick = (root: FakeNode, value: string): void => {
  const box = boxes(root).find((n) => n.value === value) as FakeNode;
  box.checked = true;
  box.fire("change");
};
const submit = async (root: FakeNode): Promise<void> => {
  (under(root).find((n) => n.tag === "form") as FakeNode).fire("submit");
  await settle();
};
const status = (root: FakeNode): string =>
  under(root).find((n) => n.attrs["role"] === "status")?.textContent ?? "none";
/** Up to the page of a rule over alpha, with the name typed. */
async function reviewed(node: FakeNode): Promise<void> {
  only(node, "button", "Let the assistant carry out actions").click();
  pick(node, "controls.pause");
  pick(node, ALPHA);
  await submit(node);
}
const type = (node: FakeNode, words: string): void => {
  const field = under(node).find((n) => n.id === "assistant-rule-confirm") as FakeNode;
  field.value = words;
  field.fire("input");
};

describe("the rules", () => {
  test("each says its state, its end, its uses and what it covers; what ended comes last", async () => {
    const { node, sent } = await card(listOf([row({ id: OLD, state: "revoked", uses: 0 }), row()]));
    const items = under(node).filter((n) => n.className === "delegation-rule");
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain("Active");
    expect(items[0]?.textContent).toContain("Actions: Pause new work.");
    expect(items[0]?.textContent).toContain("Harnesses: alpha.");
    expect(items[0]?.textContent).toContain("Daily limit for each member: 20.");
    expect(items[0]?.textContent).toContain("Ends on 11 January 2027. Used 2 times.");
    expect(items[1]?.textContent).toContain("Turned off");
    // What a rule that ended covered is not asked for.
    expect(sent.filter(({ id }) => id === "home.delegations.get")).toEqual([
      { id: "home.delegations.get", opts: { params: { rule: RULE } } },
    ]);
    expect(buttons(items[1] as FakeNode)).toEqual([]);
  });

  test("a suspension says why, a hidden harness that there is one, and what can't be read", () => {
    const { rules, problems } = rulesModel({
      ...listOf([
        row({ state: "suspended", suspendedReason: "ceiling-changed" }),
        row({ id: OLD, state: "suspended", suspendedReason: "owner-authority-changed" }),
      ]),
      unreadable: ["Part of the rules cannot be read."],
    });
    expect(rules.map((rule: { word: string }) => rule.word)).toEqual([
      "Paused: it was turned on for another list of actions",
      "Paused: who turned it on no longer manages Home's settings",
    ]);
    expect(problems).toEqual(["Part of the rules cannot be read."]);
    // A cut the list names is said once.
    const cut = (reason: string) =>
      rulesModel({ ...listOf([row()]), unreadable: ["No."], truncated: { reason } }).problems;
    expect([cut("No."), cut("There are more.")]).toEqual([["No."], ["No.", "There are more."]]);
    const names = harnessNames({ items: [{ id: ALPHA, slug: "alpha" }] });
    const covers = (harnesses: string[], more: object = {}) =>
      coversWords({ terms: { scope: { harnesses } }, ...more }, names)[1];
    expect(covers([], { hidesHarnesses: true })).toBe("Harnesses: none you can see.");
    expect(covers([ALPHA], { hidesHarnesses: true })).toBe(
      "Harnesses: alpha. It also covers harnesses you can't see.",
    );
    // Lines that were left out say nothing about harnesses, and no id is read out.
    expect(covers([ALPHA], { truncated: { reason: "Older lines are not shown." } })).toBe(
      "Harnesses: alpha.",
    );
    expect(covers([ALPHA, BRAVO])).toBe("Harnesses: alpha, 1 more.");
    expect(covers([BRAVO])).toBe("Harnesses: 1 not named here.");
  });

  test("the words name every action a rule can, and no other", () => {
    expect(Object.keys(OPERATION_WORDS)).toEqual(Object.keys(ASSISTANT_ELIGIBLE));
  });

  test("who may not manage them reads them, with nothing to press", async () => {
    const { node } = await card(listOf([row()], false));
    expect(node.textContent).toContain("Actions: Pause new work.");
    expect(buttons(node)).toEqual([]);
    const { node: none } = await card(listOf([], false));
    expect(none.textContent).toContain(
      "No rule lets it carry anything out. Whoever manages Home's settings can turn a rule on.",
    );
    const { node: managed } = await card(listOf([]));
    expect(managed.textContent).not.toContain("Whoever manages");
  });

  test("that there is no rule is said only where Home knows it", async () => {
    const { node } = await card({
      ...listOf([]),
      empty: { reason: "unreadable" },
      unreadable: ["The rules cannot be read."],
    });
    expect(node.textContent).toContain("The rules cannot be read.");
    expect(node.textContent).not.toContain("No rule lets it");
  });

  test("rules that can't be read are not a change that failed, and can be read again", async () => {
    const { node } = await card(listOf([row()]), { "home.delegations.list": [LOST] });
    expect(node.textContent).toContain("The rules can't be shown now: Home could not be reached.");
    expect(node.textContent).not.toContain("Not done");
    expect(buttons(node)).toEqual(["Try again"]);
    only(node, "button", "Try again").click();
    await settle();
    expect(node.textContent).toContain("Harnesses: alpha.");
    expect(fakeDocument.activeElement?.textContent).toBe("Assistant actions");
  });

  test("a rule whose detail can't be read says so, and is named by its end, never its id", async () => {
    const { node } = await card(listOf([row()]), { "home.delegations.get": [LOST] });
    expect(node.textContent).toContain("What this rule covers can't be shown now.");
    expect(only(node, "button", "Turn off").attrs["aria-label"]).toBe(
      "Turn off the rule that ends on 11 January 2027",
    );
  });

  test("turning one off asks first, sends the revision that was read, and says so", async () => {
    const { node, dialogs, writes } = await card(listOf([row()]));
    only(node, "button", "Turn off").click();
    expect(writes()).toEqual([]);
    // It names the harnesses, and what the assistant stops doing there.
    expect(dialogs[0]).toMatchObject({
      lead: "On alpha, the assistant only suggests again.",
      detail: "It no longer carries out: Pause new work.",
    });
    await dialogs[0]?.onConfirm();
    expect(writes()).toMatchObject([
      {
        id: "home.delegations.revoke",
        opts: { params: { rule: RULE }, body: { expect: 1 } },
      },
    ]);
    expect(status(node)).toBe("Turned off.");
  });

  test("a refusal to turn one off reads the rules again; no answer leaves the button in focus", async () => {
    const list = listOf([row()]);
    const { node, sent, dialogs } = await card(list, {
      "home.delegations.revoke": [
        LOST,
        { ok: false, status: 409, error: { message: "This rule has already ended." } },
      ],
    });
    const reads = () => sent.filter(({ id }) => id === "home.delegations.list").length;
    const off = only(node, "button", "Turn off");
    off.click();
    await dialogs[0]?.onConfirm();
    expect([reads(), status(node)]).toEqual([1, "Not done: Home could not be reached."]);
    expect(fakeDocument.activeElement === off).toBe(true);
    list.items = [row({ state: "revoked" })];
    off.click();
    await dialogs[1]?.onConfirm();
    expect([reads(), status(node)]).toEqual([2, "Not done: This rule has already ended."]);
    expect(node.textContent).toContain("Turned off");
    expect(buttons(node)).not.toContain("Turn off");
    expect(fakeDocument.activeElement?.textContent).toBe("Assistant actions");
  });
});

const LOST = { ok: false, status: 0, error: { message: "Home could not be reached." } };

describe("turning one on", () => {
  test("harnesses that can't be loaded are not none: it says why, and offers to try again", async () => {
    const { node } = await card(listOf([]), { "harnesses.list": [LOST] });
    only(node, "button", "Let the assistant carry out actions").click();
    expect(node.textContent).toContain(
      "Your harnesses could not be loaded: Home could not be reached.",
    );
    expect(node.textContent).not.toContain("There is no harness");
    expect(buttons(node)).toEqual(["Try again", "Cancel"]);
    pick(node, "controls.pause");
    only(node, "button", "Try again").click();
    await settle();
    // What was chosen is kept, and now there is something to review.
    expect(boxes(node).filter((n) => n.checked)).toHaveLength(1);
    expect(boxes(node).map((n) => n.value)).toContain(ALPHA);
    expect(buttons(node)).toEqual(["Review", "Cancel"]);
  });

  test("no harness says what Home says helps; a list that was cut says that it was", async () => {
    const answered = (body: object) => ({ ok: true, status: 200, body });
    const remedy = "Ask an owner for access.";
    const { node } = await card(listOf([]), {
      "harnesses.list": [answered({ items: [], empty: { reason: "no-access", remedy } })],
    });
    only(node, "button", "Let the assistant carry out actions").click();
    expect(node.textContent).toContain(remedy);
    expect(buttons(node)).toEqual(["Cancel"]);
    const { node: some } = await card(listOf([]), {
      "harnesses.list": [
        answered({ items: [{ id: ALPHA, slug: "alpha" }], truncated: { reason: "limit" } }),
      ],
    });
    only(some, "button", "Let the assistant carry out actions").click();
    expect(some.textContent).toContain("Only some of your harnesses are shown here.");
  });

  test("focus goes to what replaced what was there: the choices, then the page", async () => {
    const { node } = await card(listOf([]));
    only(node, "button", "Let the assistant carry out actions").click();
    expect(fakeDocument.activeElement === only(node, "h3", "Choose what it may do")).toBe(true);
    pick(node, "controls.pause");
    pick(node, ALPHA);
    await submit(node);
    const title = only(node, "h3", "Let the assistant carry out the actions you confirm");
    expect([fakeDocument.activeElement === title, title.attrs["tabindex"]]).toEqual([true, "-1"]);
  });

  test("turned on, with a list that can't be read after it: both are said", async () => {
    const list = { ok: true, status: 200, body: listOf([]) };
    const { node } = await card(listOf([]), { "home.delegations.list": [list, LOST] });
    await reviewed(node);
    type(node, "Home");
    await submit(node);
    expect(status(node)).toBe("Turned on. The list could not be read again.");
    expect(node.textContent).not.toContain("Not done");
  });

  test("a Home that had no key yet: the page is the same one, and that is what is said", async () => {
    const text = "Let the assistant carry out the actions you confirm";
    const first = page({ text, note: "Turning it on sets up Home's key first." });
    Reflect.deleteProperty(first, "consequencesDigest");
    const { node, writes } = await card(listOf([]), {
      "home.delegations.preview": [{ ok: true, status: 200, body: first }],
      "home.delegations.enable": [
        {
          ok: false,
          status: 412,
          error: { message: "Changed.", details: { page: page({ text }) } },
        },
      ],
    });
    await reviewed(node);
    type(node, "Home");
    await submit(node);
    expect(status(node)).toBe("Home's key is set up now. Press Turn on again to confirm.");
    expect(writes()).toHaveLength(1);
    await submit(node);
    expect(writes()).toHaveLength(2);
    expect(status(node)).toBe("Turned on.");
  });

  test("the choices are named groups of labelled boxes, and none chosen asks for one", async () => {
    const { node, sent } = await card(listOf([]));
    only(node, "button", "Let the assistant carry out actions").click();
    expect(
      under(node)
        .filter((n) => n.tag === "legend")
        .map((n) => n.textContent),
    ).toEqual(["Actions", "Harnesses"]);
    for (const box of boxes(node)) expect(box.parentNode?.tag).toBe("label");
    expect(boxes(node)).toHaveLength(Object.keys(OPERATION_WORDS).length + 2);
    await submit(node);
    expect(status(node)).toBe("Choose at least one action and one harness.");
    expect(sent.some(({ id }) => id === "home.delegations.preview")).toBe(false);
  });

  test("Home's page is read, its name typed, and exactly what was read is sent, once", async () => {
    const { node, sent, writes } = await card(listOf([]));
    await reviewed(node);
    const terms = {
      days: 14,
      scope: { operations: ["controls.pause"], harnesses: [ALPHA], daily: 20 },
    };
    expect(sent.at(-1)).toEqual({ id: "home.delegations.preview", opts: { body: { terms } } });
    expect(node.textContent).toContain("What it may carry out");
    const go = only(node, "button", "Turn on");
    expect(go.disabled).toBe(true);
    type(node, "home");
    expect(go.disabled).toBe(true);
    await submit(node);
    expect(writes()).toEqual([]);
    type(node, "Home");
    expect(go.disabled).toBe(false);
    void submit(node);
    await submit(node);
    expect(writes()).toMatchObject([
      {
        id: "home.delegations.enable",
        opts: { body: { terms, consequencesDigest: "a".repeat(64), confirm: "Home" } },
      },
    ]);
    expect(status(node)).toBe("Turned on.");
  });

  test("a page that changed is drawn again, and waits for another click", async () => {
    const changed = page({
      consequencesDigest: "b".repeat(64),
      sections: [{ id: "does", heading: "What it may carry out", lines: ["Now another line."] }],
    });
    const { node, writes } = await card(listOf([]), {
      "home.delegations.enable": [
        { ok: false, status: 412, error: { message: "Changed.", details: { page: changed } } },
      ],
    });
    await reviewed(node);
    type(node, "Home");
    await submit(node);
    expect(writes()).toHaveLength(1);
    expect(node.textContent).toContain("Now another line.");
    expect(status(node)).toContain("Read the page again");
    // The name stays typed, and nothing is sent until it is pressed.
    expect(only(node, "button", "Turn on").disabled).toBe(false);
    await submit(node);
    expect(writes()[1]).toMatchObject({
      opts: { body: { consequencesDigest: "b".repeat(64) } },
    });
  });

  test("a refusal is a new request next time; one nobody answered is the same one", async () => {
    const { node, writes } = await card(listOf([]), {
      "home.delegations.enable": [
        { ok: false, status: 0, error: { message: "Home could not be reached." } },
        { ok: false, status: 409, error: { message: "Turn that rule off first." } },
      ],
    });
    await reviewed(node);
    type(node, "Home");
    await submit(node);
    expect(status(node)).toBe("Not done: Home could not be reached.");
    await submit(node);
    expect(status(node)).toBe("Not done: Turn that rule off first.");
    await submit(node);
    const keys = writes().map(({ key }) => key);
    expect(keys[0]).toBe(keys[1] as string);
    expect(keys[2]).not.toBe(keys[1] as string);
  });

  test("Back keeps what was chosen", async () => {
    const { node } = await card(listOf([]));
    await reviewed(node);
    only(node, "button", "Back").click();
    expect(
      boxes(node)
        .filter((n) => n.checked)
        .map((n) => n.value),
    ).toEqual(["controls.pause", ALPHA]);
  });
});
