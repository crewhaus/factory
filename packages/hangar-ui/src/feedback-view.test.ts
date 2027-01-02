/**
 * The Feedback tab's advice card, clicked over just enough DOM: a confirm goes with both
 * revisions its preview answered, a suggestion that is another one by then is said on the
 * card with focus on "Preview diff", and an answer that applied nothing is never reported
 * as applied. The same holds for the confirm the conflict view repeats.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { renderFeedback } from "../assets/js/views/feedback.js";
import {
  FakeNode,
  clearFakeDom,
  fakeBody,
  fakeDocument,
  installFakeDom,
  settled,
  under,
} from "./__test__/fake-dom";

const CHANGED =
  "This suggestion changed after you previewed it. Nothing was written. Preview it again.";
const APPLIED = "Applied to crewhaus.yaml";
const PREVIEW: Record<string, unknown> = {
  present: true,
  applied: false,
  change: { path: ["agent", "instructions"], op: "replace", value: "b" },
  diff: [{ path: "agent.instructions", before: "a", after: "b" }],
  rev: "sha256:aa",
  proposalRev: "sha256:bb",
};

type Answer = { readonly status: number; readonly body: Record<string, unknown> };
const answers: Answer[] = [];
/** What a preview answers. */
let previewed: Answer = { status: 200, body: PREVIEW };
const confirms: Record<string, unknown>[] = [];

const serve = async (url: string, init?: { body?: string }): Promise<Response> => {
  const path = String(url);
  if (path.endsWith("/apply")) {
    const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
    if (body["confirm"] !== true) {
      return Response.json(previewed.body, { status: previewed.status });
    }
    confirms.push(body);
    const next = answers.shift();
    if (next === undefined) throw new Error("a confirm nobody expected");
    return Response.json(next.body, { status: next.status });
  }
  if (path.endsWith("/feedback/advice")) {
    return Response.json({
      present: true,
      note: "",
      proposals: [
        {
          adviceId: "adv_one",
          tier: "auto-tunable",
          path: ["agent", "instructions"],
          summary: "shorter answers",
        },
      ],
    });
  }
  return Response.json({ present: false, note: "nothing here", verb: null });
};

let restore: () => void;
beforeAll(() => {
  restore = installFakeDom({ fetch: serve });
});
afterAll(() => restore());
beforeEach(() => {
  clearFakeDom();
  answers.length = 0;
  previewed = { status: 200, body: PREVIEW };
  confirms.length = 0;
});

const button = (text: string): FakeNode | undefined =>
  under(fakeBody).find((n) => n.tag === "button" && n.textContent === text);
const press = async (text: string): Promise<void> => {
  const found = button(text);
  if (found === undefined) throw new Error(`no button "${text}"`);
  found.click();
  await settled();
};
const cards = (): string[] =>
  under(fakeBody)
    .filter((n) => n.className === "gated-why")
    .map((n) => n.textContent);
const toasts = (): string[] =>
  under(fakeBody)
    .filter((n) => n.className === "toast-text")
    .map((n) => n.textContent);
const dialogs = (): number => under(fakeBody).filter((n) => n.tag === "dialog").length;

/** The advice card with its preview open. */
async function preview(answer: Answer = previewed): Promise<FakeNode[]> {
  previewed = answer;
  const root = fakeBody.appendChild(new FakeNode("main"));
  await renderFeedback(root, { id: "hrn_1" });
  await press("Preview diff");
  return under(fakeBody);
}

/** The card as it is once "Apply to the spec" was pressed and answered with `first`. */
async function applied(first: Answer): Promise<void> {
  await preview();
  answers.push(first);
  await press("Apply to the spec");
}

const moved: Answer = {
  status: 412,
  body: { error: "the spec moved", current: { rev: "sha256:cc", diff: "~ agent", draft: "d" } },
};
const changed: Answer = {
  status: 412,
  body: { error: CHANGED, ok: false, code: "proposal_changed", reason: CHANGED, applied: false },
};
const gone: Answer = {
  status: 200,
  body: { present: false, note: "no advice proposal on this harness", applied: false },
};

/** Press the conflict view's own repeat, answered with `next`. */
async function repeat(next: Answer): Promise<void> {
  const again = under(fakeBody).find(
    (n) => n.tag === "button" && /re-?apply|apply .*again|on top/i.test(n.textContent),
  );
  if (again === undefined) throw new Error("the conflict view offers no repeat");
  answers.push(next);
  again.click();
  await settled();
}

const change = (value?: unknown): Answer => ({
  status: 200,
  body: {
    ...PREVIEW,
    change: { path: ["agent", "instructions"], op: value === undefined ? "remove" : "set", value },
  },
});

describe("what a preview shows before it offers to apply", () => {
  const pres = (nodes: readonly FakeNode[]): string[] =>
    nodes.filter((n) => n.tag === "pre").map((n) => n.textContent);

  test("the whole new value, to its last word, above the button", async () => {
    const value = `${"Answer briefly and cite your sources. ".repeat(12)}\nThe last words.`;
    expect(value.length).toBeGreaterThan(400);
    const nodes = await preview(change(value));
    expect(pres(nodes)).toEqual([value]);
    const at = (test: (n: FakeNode) => boolean): number => nodes.findIndex(test);
    const shown = at((n) => n.tag === "pre");
    const apply = at((n) => n.tag === "button" && n.textContent === "Apply to the spec");
    expect([shown > -1, apply > shown]).toEqual([true, true]);
  });

  test("a value that is no text, as JSON, and one that takes the setting out, in words", async () => {
    const value = [{ class: "slow-answer", pattern: "x".repeat(200) }];
    expect(pres(await preview(change(value)))).toEqual([JSON.stringify(value, null, 2)]);
    clearFakeDom();
    const nodes = await preview(change());
    expect(pres(nodes)).toEqual([]);
    expect(nodes.some((n) => /takes agent\.instructions out/.test(n.textContent))).toBe(true);
    expect(button("Apply to the spec")).toBeDefined();
  });

  test("a character nobody sees is written out", async () => {
    const tag = String.fromCodePoint(0xe0041);
    expect(pres(await preview(change(`a\u200Bb${tag}c\u202Ed\n\te \u2764\uFE0F`)))).toEqual([
      "a\\u{200b}b\\u{e0041}c\\u{202e}d\n\te \u2764\uFE0F",
    ]);
  });

  test("a variation selector is shown as it is only where it is part of an emoji or a keycap", async () => {
    const run = "\uFE00\uFE01\uFE0F";
    const written = "\\u{fe00}\\u{fe01}\\u{fe0f}";
    for (const [value, shown] of [
      [`a${run}b`, `a${written}b`],
      [run, written],
      // An emoji has one; what stands behind that one is no part of it.
      [`\u2764\uFE0F${run}`, `\u2764\uFE0F${written}`],
      [`\u{1F600}\uFE0F${run} x`, `\u{1F600}\uFE0F${written} x`],
      ["1\uFE0F\u20E3 #\uFE0F\u20E3", "1\uFE0F\u20E3 #\uFE0F\u20E3"],
      // Two of the selectors say how an emoji is drawn, one makes a keycap, and no other does.
      [
        "\u2764\uFE0E \u2764\uFE00 \u{1F600}\uFE01",
        "\u2764\uFE0E \u2764\\u{fe00} \u{1F600}\\u{fe01}",
      ],
      ["1\uFE0E\u20E3 1\uFE05\u20E3", "1\\u{fe0e}\u20E3 1\\u{fe05}\u20E3"],
      ["a\uFE0F\u20E3", "a\\u{fe0f}\u20E3"],
    ] as const) {
      clearFakeDom();
      expect(pres(await preview(change(value)))).toEqual([shown]);
    }
  });

  test("a change that is refused is said, and nothing is offered to apply", async () => {
    const reason = "the schema refuses this";
    await preview({ status: 200, body: { present: true, ok: false, applied: false, reason } });
    expect(cards()).toContain(reason);
    expect(button("Apply to the spec")).toBeUndefined();
  });

  test("a human-owned path shows what it would change and names the way", async () => {
    const error = "this proposal touches a human-owned path";
    const nodes = await preview({
      status: 409,
      body: { error, code: "human_owned", route: "crewhaus propose", diff: PREVIEW["diff"] },
    });
    expect(cards()).toContain(error);
    expect(nodes.some((n) => n.tag === "code" && n.textContent === "crewhaus propose")).toBe(true);
    expect(nodes.some((n) => n.tag === "li" && n.textContent.includes("a → b"))).toBe(true);
    expect(button("Apply to the spec")).toBeUndefined();
    expect(toasts()).toEqual([]);
  });
});

describe("applying a suggestion", () => {
  test("a confirm sends both revisions of its preview, and so does the conflict view's repeat", async () => {
    await applied(moved);
    expect(dialogs()).toBe(1);
    await repeat({ status: 200, body: { present: true, applied: true, note: "applied" } });
    expect(confirms).toEqual([
      { confirm: true, expectedRev: "sha256:aa", proposalRev: "sha256:bb" },
      { confirm: true, expectedRev: "sha256:cc", proposalRev: "sha256:bb" },
    ]);
    expect(toasts()).toEqual([APPLIED]);
  });

  test("a suggestion that changed since is said on the card, with focus on Preview diff", async () => {
    await applied(changed);
    expect(cards()).toContain(CHANGED);
    expect(button("Apply to the spec")).toBeUndefined();
    expect(dialogs()).toBe(0);
    expect(fakeDocument.activeElement).toBe(button("Preview diff") as FakeNode);
    expect(toasts()).toEqual([CHANGED]);
  });

  test("the same from the conflict view: its dialog closes and the card says it", async () => {
    await applied(moved);
    await repeat(changed);
    expect(dialogs()).toBe(0);
    expect(cards()).toContain(CHANGED);
    expect(button("Apply to the spec")).toBeUndefined();
    expect(fakeDocument.activeElement).toBe(button("Preview diff") as FakeNode);
    expect(toasts()).toEqual([CHANGED]);
  });

  test("an answer that applied nothing is reported in its own words", async () => {
    for (const body of [
      { present: true, applied: false, note: "the spec holds this change already" },
      { present: true, ok: false, applied: false, note: "refused", reason: "the schema refuses" },
      gone.body,
    ]) {
      clearFakeDom();
      await applied({ status: 200, body });
      expect(toasts()).toEqual([String(body["reason"] ?? body["note"])]);
    }
  });

  test("so is one that the conflict view's repeat gets", async () => {
    for (const body of [
      gone.body,
      { present: true, applied: false, note: "the spec holds this change already" },
    ]) {
      clearFakeDom();
      await applied(moved);
      await repeat({ status: 200, body });
      expect(toasts().join()).toContain(String(body["note"]));
      expect(toasts().join()).not.toContain(APPLIED);
    }
  });
});
