/**
 * A row the server left words out of says why in their place: in the sessions list, beside a
 * rating, on a mined case and under a failed run. A conversation kept from the reader has no link to its page.
 * Rendered against just enough DOM (`createElement` + `textContent`), with `fetch` stubbed.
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
const NOTE = "Which conversations used private profile notes couldn't be checked.";
const USED = "Used private profile notes";
const MAY_HAVE = "May have used private profile notes";
const CONTENT = "Hidden: you can't read this harness's content.";
const [LIVE, GONE, PLAIN, CHANNEL] = ["1", "2", "3", "4"].map((n) => `sess_000000000000000${n}`);

const live = (id: string | undefined, more: Record<string, unknown>) => ({
  id,
  name: "",
  model: "",
  target: "cli",
  updatedAt: "2026-11-20T00:00:00.000Z",
  lastTurnIndex: 3,
  ageDays: 1,
  evicted: false,
  ...more,
});
const PEOPLE = { hidden: ["people"] };
const SESSIONS = [
  live(LIVE, PEOPLE),
  { id: GONE, evicted: true, summary: {}, summarizedAt: "2026-11-20T00:00:00.000Z", ...PEOPLE },
  live(PLAIN, { name: "a plain talk" }),
  live(CHANNEL, { target: "channel", hidden: ["content"] }),
];

const g = globalThis as Record<string, unknown>;
const saved = { document: g["document"], Node: g["Node"], fetch: globalThis.fetch };
let answers: Record<string, unknown> = {};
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
    const path = Object.keys(answers).find((tail) => url.endsWith(tail));
    return path === undefined
      ? new Response("", { status: 404 })
      : new Response(JSON.stringify(answers[path]), { status: 200 });
  }) as typeof fetch;
});
afterAll(() => {
  g["document"] = saved.document;
  g["Node"] = saved.Node;
  globalThis.fetch = saved.fetch;
});

/** The table row that names `word`, as its cells' text, and whether it links anywhere. */
function rowNaming(root: FakeNode, word: string | undefined): { cells: string[]; link: boolean } {
  const row = root.find((n) => n.tag === "tr" && n.textContent.includes(String(word)));
  if (row === undefined) throw new Error(`no row names ${String(word)}`);
  return {
    cells: row.children.map((cell) => cell.textContent),
    link: row.find((n) => n.tag === "a") !== undefined,
  };
}

async function sessionsPage(note: string | null): Promise<FakeNode> {
  answers = { "/sessions": { sessions: SESSIONS, pins: [], note } };
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
  const { renderSessions } = await import("../assets/js/views/sessions.js");
  const root = new FakeNode("div");
  await renderSessions(root, { id: HARNESS, route: {} });
  return root;
}

describe("a row that something was left out of", () => {
  test("in Sessions, says why where its name would be, and is linked only when it opens", async () => {
    const root = await sessionsPage(null);
    for (const id of [LIVE, GONE]) {
      const { cells, link } = rowNaming(root, id);
      expect([id, cells[1], link]).toEqual([id, USED, false]);
      expect(cells[0]).toContain(String(id));
    }
    const plain = rowNaming(root, PLAIN);
    expect([plain.cells[1], plain.link]).toEqual(["a plain talk", true]);
    const channel = rowNaming(root, CHANNEL);
    expect([channel.cells[1], channel.link]).toEqual([CONTENT, true]);
    // The pin stays on each.
    const pins = (node: FakeNode): number =>
      (node.attrs["aria-label"]?.startsWith("pin sess_") ? 1 : 0) +
      node.children.reduce((sum, child) => sum + pins(child), 0);
    expect(pins(root)).toBe(SESSIONS.length);
  });

  test("in Sessions, with a note that this couldn't be checked, claims no more", async () => {
    const root = await sessionsPage(NOTE);
    expect(root.textContent.indexOf(NOTE)).toBeGreaterThan(-1);
    expect(root.textContent.indexOf(NOTE)).toBeLessThan(root.textContent.indexOf(String(LIVE)));
    expect(rowNaming(root, LIVE).cells[1]).toBe(MAY_HAVE);
  });

  test("beside a rating, says why there are no words", async () => {
    const item = { sessionId: PLAIN, score: 1, comment: "", correction: "", source: "cli" };
    const items = [
      { ...item, turnNumber: 1, ...PEOPLE },
      { ...item, turnNumber: 2, source: null, ts: null, hidden: ["content"] },
      { ...item, turnNumber: 3, comment: "well done" },
      { ...item, turnNumber: 4 },
    ];
    // @ts-expect-error — hand-written browser JS, typed as text for the embed map
    const { renderFeedback } = await import("../assets/js/views/feedback.js");
    const page = async (more: Record<string, unknown>) => {
      const answer = { present: true, items, watermark: {}, balance: {}, sinks: [], ...more };
      answers = { "/feedback": answer };
      const root = new FakeNode("div");
      await renderFeedback(root, { id: HARNESS, route: {} });
      return root;
    };
    const root = await page({ note: "read up to the caps", unsure: false });
    const words = [1, 2, 3, 4].map((n) => rowNaming(root, `${String(PLAIN)} · ${n}`).cells[3]);
    expect(words).toEqual([USED, CONTENT, "well done", ""]);
    const from = [1, 2].map((n) => rowNaming(root, `${String(PLAIN)} · ${n}`).cells[4]);
    expect(from).toEqual(["cli", "—"]);
    const unsure = await page({ note: NOTE, unsure: true });
    expect(unsure.textContent).toContain(NOTE);
    const first = [1, 2].map((n) => rowNaming(unsure, `${String(PLAIN)} · ${n}`).cells[3]);
    expect(first).toEqual([MAY_HAVE, CONTENT]);
  });

  test("on a mined case, shows the signal and why the rest is not there", async () => {
    const entry = { file: "mined.jsonl", input: "", reason: "", source: "production_log" };
    const metadata = { signal: "tool-error" };
    const entries = [
      { ...entry, id: "case_1", metadata, ...PEOPLE },
      { ...entry, id: "case_2", metadata: {}, hidden: ["content"] },
      { ...entry, id: "case_3", metadata, reason: "the tool said no" },
    ];
    // @ts-expect-error — hand-written browser JS, typed as text for the embed map
    const { renderData } = await import("../assets/js/views/data.js");
    const why = async (more: Record<string, unknown>) => {
      const answer = { present: true, entries, files: [], truncated: false, ...more };
      answers = { "/data/quarantine": answer };
      const root = new FakeNode("div");
      await renderData(root, { id: HARNESS, route: {} });
      return [1, 2, 3].map((n) => rowNaming(root, `case_${n}`).cells[2]);
    };
    const rest = [CONTENT, "the tool said no"];
    expect(await why({})).toEqual([`tool-error · ${USED}`, ...rest]);
    expect(await why({ note: NOTE, unsure: true })).toEqual([`tool-error · ${MAY_HAVE}`, ...rest]);
  });

  test("in the process view, a failed run says what is left out, and never that nothing was captured", async () => {
    // @ts-expect-error — hand-written browser JS, typed as text for the embed map
    const { procCard } = await import("../assets/js/views/proc.js");
    const shown = (forensics: Record<string, unknown>): string =>
      (
        procCard(
          { state: "crashed", forensics: { runId: "run_1", exitCode: 1, tail: [], ...forensics } },
          { id: HARNESS, dir: "/h" },
          () => {},
        ) as FakeNode
      ).textContent;
    for (const [kept, words] of [
      [{ hidden: ["content"] }, CONTENT],
      [PEOPLE, USED],
    ] as const) {
      expect(shown(kept)).toContain(words);
      expect(shown(kept)).not.toContain("no captured tail");
    }
    expect(shown({})).toContain("no captured tail");
    const printed = shown({ tail: ["it stopped"] });
    expect(printed).toContain("it stopped");
    expect(printed).not.toContain(CONTENT);
    // One of the two is kept from the reader: the other stands, and the rest is said.
    for (const [part, text] of [
      [{ tail: ["it stopped"] }, "it stopped"],
      [{ lastRunFailed: { error: "no more credit" } }, "no more credit"],
    ] as const) {
      const shownPart = shown({ ...part, ...PEOPLE });
      expect(shownPart).toContain(text);
      expect(shownPart).toContain(USED);
      expect(shownPart).not.toContain("no captured tail");
    }
  });
});
