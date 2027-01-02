/**
 * A run's Timeline, rendered against just enough DOM: a step that holds others has a
 * button whose spoken name starts with the words it shows, whether it is open or closed.
 * The live stream is opened for a run that goes on and for no other, and once the run has
 * ended it is not opened again.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { LIVE_STOPPED, mountRunTab } from "../assets/js/inspect/run/timeline.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { resetDiscovery } from "../assets/js/v1.js";
import {
  FakeNode,
  clearFakeDom,
  fakeBody,
  installFakeDom,
  settled,
  under,
} from "./__test__/fake-dom";

const RUN = `run_${"0".repeat(25)}1`;
const HARNESS = "hrn_0123456789abcdef";
const TABLE = {
  protocol: "crewhaus.hangar.v1",
  operations: [
    { id: "inspect.timeline", method: "GET", path: "/api/v1/runs/{run}/timeline" },
    { id: "inspect.summary", method: "GET", path: "/api/v1/runs/{run}/summary" },
  ],
};
const SUMMARY = `/api/v1/runs/${RUN}/summary`;
const TIMELINE = `/api/v1/runs/${RUN}/timeline`;
const EVENTS = `/api/v1/runs/${RUN}/events`;
const status = (state: string) => () =>
  Response.json({ status: { state: "recorded", value: { state, word: state } } });
/** An entry, and the span it is or the span that holds it. */
const entry = (id: string, title: string, at: { span?: string; parent?: string } = {}) => ({
  id,
  at: "2026-11-30T12:00:00.000Z",
  kind: "tool",
  group: "tools",
  importance: "key",
  title,
  ...at,
});

describe("a run's Timeline, rendered", () => {
  let restore: () => void;
  /** Every path asked for after the operations table, in order. */
  let asked: string[];
  /** What each read of the run's summary answers, in order; the last one stays. */
  let summaries: Array<() => Response>;
  beforeAll(() => {
    restore = installFakeDom({
      fetch: async (input: string | URL | Request) => {
        const path = String(input).split("?")[0] as string;
        if (path === "/api/v1") return Response.json(TABLE);
        asked.push(path);
        if (path === SUMMARY) {
          const next = summaries.length > 1 ? summaries.shift() : summaries[0];
          return next?.() ?? Response.json({}, { status: 404 });
        }
        // A stream with no entry in it that ends by itself.
        if (path === EVENTS) return new Response(": nothing yet\n\n");
        return Response.json({
          entries: [
            entry("s:5", "Called Read"),
            entry("s:4", "Third check", { parent: "write" }),
            entry("s:3", "Second check", { parent: "write" }),
            entry("s:2", "First check", { parent: "write" }),
            entry("s:1", "Called Write", { span: "write" }),
          ],
          gaps: [],
          truncated: false,
          view: "key",
        });
      },
    });
  });
  afterAll(() => restore());
  beforeEach(() => {
    asked = [];
    summaries = [status("succeeded")];
    resetDiscovery();
    clearFakeDom();
  });

  async function mounted() {
    const content = fakeBody.appendChild(new FakeNode("section"));
    const closed = new AbortController();
    await mountRunTab(content, {
      harness: HARNESS,
      run: RUN,
      refText: `${HARNESS}/run/${RUN}`,
      signal: closed.signal,
      select: () => undefined,
      pageHash: () => "#/home",
      homeUrl: "http://127.0.0.1:4242",
    });
    await settled();
    // Nothing of this page goes on into the next test.
    closed.abort();
    const disclosureOf = (id: string): FakeNode => {
      const row = under(content).find((n) => n.dataset["entry"] === id) as FakeNode;
      return under(row).find((n) => n.className.includes("it-disclose")) as FakeNode;
    };
    const said = under(content).find((n) => n.className.includes("it-status"))?.textContent;
    return { content, disclosureOf, said };
  }

  test("a step that holds others is named by the words its button shows, then its title", async () => {
    const { content, disclosureOf } = await mounted();
    const button = disclosureOf("s:1");
    /** What a sighted reader sees: its text without the part only a screen reader hears. */
    const shown = () =>
      button.children
        .filter((n) => n.className !== "sr-only")
        .map((n) => n.textContent)
        .join("");
    const check = (open: string) => {
      // With no aria-label, a button's name is its content.
      expect(button.tag).toBe("button");
      expect(button.getAttribute("aria-label")).toBeNull();
      expect(button.getAttribute("aria-labelledby")).toBeNull();
      expect(button.textContent).toBe("3 events inside Called Write");
      expect(shown()).toBe("3 events inside");
      expect(button.hidden).toBe(false);
      expect(button.getAttribute("aria-expanded")).toBe(open);
    };
    check("false");
    const inside = () => under(content).filter((n) => n.dataset["entry"] === "s:3").length;
    expect(inside()).toBe(0);
    button.click();
    check("true");
    expect(inside()).toBe(1);
    button.click();
    check("false");
    expect(inside()).toBe(0);
  });

  test("a step that holds nothing has no button to open it", async () => {
    const { disclosureOf } = await mounted();
    expect(disclosureOf("s:5").hidden).toBe(true);
  });

  test("a run that has ended opens no stream", async () => {
    await mounted();
    expect(asked).toEqual([TIMELINE, SUMMARY]);
  });

  test("a stream that ends with the run: the run is asked for, its entries are read once more, nothing is said", async () => {
    summaries = [status("running"), status("succeeded")];
    const { said } = await mounted();
    expect(asked).toEqual([TIMELINE, SUMMARY, EVENTS, SUMMARY, TIMELINE]);
    expect(said).toBe("");
  });

  test("a run that may no longer be read: the status line says that live updates stopped", async () => {
    summaries = [
      status("running"),
      () => Response.json({ error: { code: "forbidden", message: "No." } }, { status: 403 }),
    ];
    const { said } = await mounted();
    expect(asked).toEqual([TIMELINE, SUMMARY, EVENTS, SUMMARY]);
    expect(said).toBe(LIVE_STOPPED.refused);
  });
});
