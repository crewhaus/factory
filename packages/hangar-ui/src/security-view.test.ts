/**
 * The Justification card of the Security page, rendered against just enough DOM: a record
 * whose text is sealed reads "sealed" in its row, and the card says how many are and why.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { renderSecurity } from "../assets/js/views/security.js";

class FakeNode {
  readonly children: FakeNode[] = [];
  readonly dataset: Record<string, string> = {};
  readonly style = { setProperty: (): void => undefined };
  className = "";
  ownText = "";
  constructor(readonly tag: string) {}
  get textContent(): string {
    return this.ownText + this.children.map((child) => child.textContent).join("");
  }
  set textContent(value: string) {
    this.children.length = 0;
    this.ownText = value;
  }
  get firstChild(): FakeNode | null {
    return this.children[0] ?? null;
  }
  setAttribute(): void {}
  addEventListener(): void {}
  appendChild(child: FakeNode): FakeNode {
    this.children.push(child);
    return child;
  }
  removeChild(child: FakeNode): void {
    this.children.splice(this.children.indexOf(child), 1);
  }
  replaceChildren(...nodes: FakeNode[]): void {
    this.textContent = "";
    this.children.push(...nodes);
  }
}

const walk = (node: FakeNode): FakeNode[] =>
  node.children.flatMap((child) => [child, ...walk(child)]);

describe("the Justification card", () => {
  const g = globalThis as Record<string, unknown>;
  const saved = { document: g["document"], Node: g["Node"], fetch: g["fetch"] };
  let answer: Record<string, unknown> = {};
  beforeAll(() => {
    g["Node"] = FakeNode;
    g["document"] = {
      createElement: (tag: string) => new FakeNode(tag),
      createTextNode: (value: string) => {
        const node = new FakeNode("#text");
        node.ownText = value;
        return node;
      },
    };
    g["fetch"] = async (url: string) =>
      String(url).endsWith("/security/justification")
        ? Response.json(answer)
        : Response.json({ error: "not built yet" }, { status: 501 });
  });
  afterAll(() => {
    Object.assign(g, saved);
  });

  const plain = {
    toolName: "Post",
    verdict: "allow",
    justification: "the diary asks for it",
    reason: "it fits",
  };
  const sealed = { ...plain, justification: "sealed", reason: "sealed", sealed: true };
  /** The card's rows, and its paragraphs. */
  const shown = async (records: readonly object[], sealedRecords: number) => {
    answer = { present: true, records, byTool: [], sealedRecords };
    const root = new FakeNode("div");
    await renderSecurity(root, { id: "hrn_1" });
    const card = root.children.find((node) => node.children[0]?.textContent === "Justification");
    if (card === undefined) throw new Error("no card");
    const texts = (tag: string) =>
      walk(card)
        .filter((node) => node.tag === tag)
        .map((node) => node.textContent);
    return { rows: texts("li"), paragraphs: texts("p") };
  };
  const SEALED =
    "1 sealed: the conversation used private profile notes, so the text can't be shown.";

  test("a sealed record reads sealed in its row, and the card says how many are", async () => {
    const { rows, paragraphs } = await shown([plain, sealed], 1);
    // The newest first.
    expect(rows).toEqual(["allowPostsealedsealed", "allowPostthe diary asks for itit fits"]);
    expect(paragraphs).toContain(SEALED);
  });

  test("with none sealed, the card has no such line", async () => {
    const { rows, paragraphs } = await shown([plain], 0);
    expect(rows).toHaveLength(1);
    expect(paragraphs.filter((text) => text.includes("sealed"))).toEqual([]);
  });
});
