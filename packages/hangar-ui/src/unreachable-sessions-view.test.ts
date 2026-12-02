/**
 * A harness whose sessions folder sits outside it: Sessions, Costs and the Overview's
 * Spend card each say why nothing is shown and what to move, and never read as $0.
 * Rendered against just enough DOM (`createElement` + `textContent`), with `fetch`
 * stubbed to answer the two reads.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

class FakeNode {
  readonly children: FakeNode[] = [];
  readonly attrs: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  readonly style = { setProperty: (): void => undefined } as Record<string, unknown>;
  className = "";
  ownText = "";
  parentNode: FakeNode | null = null;
  constructor(readonly tag: string) {}
  get textContent(): string {
    return this.ownText + this.children.map((c) => c.textContent).join("");
  }
  set textContent(value: string) {
    for (const child of this.children) child.parentNode = null;
    this.children.length = 0;
    this.ownText = value;
  }
  get firstChild(): FakeNode | null {
    return this.children[0] ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }
  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }
  addEventListener(): void {}
  appendChild<T extends FakeNode>(child: T): T {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child: FakeNode): void {
    this.children.splice(this.children.indexOf(child), 1);
    child.parentNode = null;
  }
  find(test: (node: FakeNode) => boolean): FakeNode | undefined {
    for (const child of this.children) {
      if (test(child)) return child;
      const deeper = child.find(test);
      if (deeper !== undefined) return deeper;
    }
    return undefined;
  }
}

const HARNESS = "hrn_000000000000000a";
const SERVER_NOTE = "the sessions folder resolves outside the harness";
const MESSAGE = "Sessions can't be shown. The sessions folder is outside this harness.";
const ACTION = "Move .crewhaus/sessions inside the harness folder, or unset CREWHAUS_SESSION_DIR.";
const UNREACHABLE_COSTS = {
  totalUsdMicros: 0,
  calls: 0,
  unpricedCalls: 0,
  spend7dUsdMicros: 0,
  byModel: [],
  byRole: [],
  byProfile: [],
  rollups: 0,
  days: [{ day: "2026-11-30", usdMicros: 0, calls: 0 }],
  truncatedFiles: 0,
  unknown: SERVER_NOTE,
};

const g = globalThis as Record<string, unknown>;
const saved = { document: g["document"], Node: g["Node"], fetch: globalThis.fetch };
beforeAll(() => {
  g["Node"] = FakeNode;
  g["document"] = {
    addEventListener: () => {},
    hidden: false,
    createElement: (tag: string) => new FakeNode(tag),
    createTextNode: (value: string) => {
      const node = new FakeNode("#text");
      node.ownText = value;
      return node;
    },
  };
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    const body = url.endsWith("/sessions")
      ? { sessions: [], pins: [], note: SERVER_NOTE }
      : url.endsWith("/costs")
        ? { id: HARNESS, costs: UNREACHABLE_COSTS }
        : null;
    return body === null
      ? new Response("", { status: 404 })
      : new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
});
afterAll(() => {
  g["document"] = saved.document;
  g["Node"] = saved.Node;
  globalThis.fetch = saved.fetch;
});

/** The one empty state drawn, checked for its cause, its words and no $0. */
function expectUnreachable(root: FakeNode): void {
  const empty = root.find((n) => n.className === "empty");
  expect(empty?.attrs["data-cause"]).toBe("unreachable");
  const text = root.textContent;
  expect(text).toContain(MESSAGE);
  expect(text).toContain(ACTION);
  expect(text).not.toContain("$0");
  // The raw server note is not shown: the view says it in its own words.
  expect(text).not.toContain(SERVER_NOTE);
}

describe("an unreachable sessions folder", () => {
  test("Sessions says why the list is empty and what to move", async () => {
    // @ts-expect-error — hand-written browser JS, typed as text for the embed map
    const { renderSessions } = await import("../assets/js/views/sessions.js");
    const root = new FakeNode("div");
    await renderSessions(root, { id: HARNESS, route: {} });
    expectUnreachable(root);
    expect(root.textContent).not.toContain("No sessions yet");
  });

  test("Costs says its cost is unknown, why, and what to move", async () => {
    // @ts-expect-error — hand-written browser JS, typed as text for the embed map
    const { renderCosts } = await import("../assets/js/views/costs.js");
    const root = new FakeNode("div");
    await renderCosts(root, { id: HARNESS });
    expectUnreachable(root);
    expect(root.textContent).toContain("Its cost is unknown.");
  });

  test("the Overview's Spend card says the same, in its card", async () => {
    // @ts-expect-error — hand-written browser JS, typed as text for the embed map
    const { costCard } = await import("../assets/js/views/overview.js");
    const card = costCard({ id: HARNESS, costs: UNREACHABLE_COSTS }) as FakeNode;
    expect(card.tag).toBe("section");
    expect(card.textContent).toContain("Spend (7d)");
    expectUnreachable(card);
  });
});
