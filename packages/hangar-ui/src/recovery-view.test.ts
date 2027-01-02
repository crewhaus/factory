/**
 * Runs › Stopped short: an interrupted or failed run offers Retry with its CLI twin, a run
 * Home retried on its own says so, that retry offers Retry itself when it stopped short too,
 * a queued run past its limit offers Start again, a run
 * already started again offers nothing more, and the list is built by `createElement` only.
 * Rendered, a button sends one request however often it is pressed, and what happened is
 * said where the console says things, with focus on the list's heading after it redraws.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { resetDiscovery } from "../assets/js/v1.js";
import {
  RECOVERY_COPY,
  recoveryItems,
  recoveryRequest,
  recoverySay,
  renderRecovery,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/views/recovery.js";
import { hangarAssets as ASSETS } from "./index";

const SOURCE = readFileSync(
  join(import.meta.dir, "..", "assets", "js", "views", "recovery.js"),
  "utf8",
);
const RUN = (n: number) => `run_${String(n).padStart(26, "0")}`;

const HRN = "hrn_0123456789abcdef";

describe("the recovery list's rows", () => {
  test("each run that stopped short gets its words, its action and its twin", () => {
    const items = recoveryItems(
      [
        { id: RUN(1), state: "interrupted", trigger: { kind: "api" } },
        { id: RUN(2), state: "failed", trigger: { kind: "api" } },
        { id: RUN(3), state: "queued", trigger: { kind: "retry" }, attemptOf: RUN(4) },
        { id: RUN(4), state: "interrupted", trigger: { kind: "api" } },
        { id: RUN(5), state: "cancelled", reason: "queue_expired", trigger: { kind: "api" } },
        { id: RUN(6), state: "succeeded", trigger: { kind: "api" } },
        { id: RUN(7), state: "cancelled", trigger: { kind: "api" } },
      ],
      HRN,
    );
    expect(items).toEqual([
      {
        runId: RUN(1),
        kind: "interrupted",
        words: RECOVERY_COPY.interrupted,
        action: "retry",
        target: RUN(1),
        twin: `crewhaus runs retry ${RUN(1)} --harness ${HRN}`,
      },
      {
        runId: RUN(2),
        kind: "failed",
        words: RECOVERY_COPY.failed,
        action: "retry",
        target: RUN(2),
        twin: `crewhaus runs retry ${RUN(2)} --harness ${HRN}`,
      },
      // Home's own retry is said on the run it retried, and Inspect opens the attempt.
      {
        runId: RUN(4),
        kind: "retried",
        words: RECOVERY_COPY.retried,
        action: "inspect",
        target: RUN(3),
        twin: `crewhaus runs inspect ${RUN(3)} --harness ${HRN}`,
      },
      {
        runId: RUN(5),
        kind: "expired",
        words: RECOVERY_COPY.expired,
        action: "start-again",
        target: RUN(5),
        twin: `crewhaus runs create ${HRN} --from ${RUN(5)} --admission queue`,
      },
    ]);
    expect(RECOVERY_COPY.interrupted).toBe(
      "Interrupted when the daemon stopped. Nothing ran twice.",
    );
  });

  test("a run whose attempt has started or finished is not offered Retry again", () => {
    for (const state of ["running", "succeeded"]) {
      // A person's retry: the attempt's newest row carries the link and no retry trigger.
      const byPerson = recoveryItems(
        [
          { id: RUN(2), state, trigger: { kind: "api" }, attemptOf: RUN(1) },
          { id: RUN(1), state: "interrupted", trigger: { kind: "api" } },
        ],
        HRN,
      );
      expect([state, byPerson]).toEqual([state, []]);
      // Home's own: said once, on the run it retried.
      const byHome = recoveryItems(
        [
          { id: RUN(2), state, trigger: { kind: "retry" }, attemptOf: RUN(1) },
          { id: RUN(1), state: "interrupted", trigger: { kind: "api" } },
        ],
        HRN,
      );
      expect(
        byHome.map((i: { runId: string; action: string; target: string }) => [
          i.runId,
          i.action,
          i.target,
        ]),
      ).toEqual([[RUN(1), "inspect", RUN(2)]]);
    }
    // Started again from a run that waited too long: nothing more to offer for it.
    expect(
      recoveryItems(
        [
          { id: RUN(2), state: "succeeded", trigger: { kind: "api" }, attemptOf: RUN(1) },
          { id: RUN(1), state: "cancelled", reason: "queue_expired", trigger: { kind: "api" } },
        ],
        HRN,
      ),
    ).toEqual([]);
  });

  /** Home's own attempt at run 1. */
  const auto = (state: string) => ({
    id: RUN(2),
    state,
    trigger: { kind: "retry" },
    attemptOf: RUN(1),
  });
  const original = { id: RUN(1), state: "interrupted", trigger: { kind: "api" } };
  const retryRow = (kind: string) => ({
    runId: RUN(2),
    kind,
    words: "Started automatically after an earlier run was interrupted, and it stopped short too.",
    action: "retry",
    target: RUN(2),
    twin: `crewhaus runs retry ${RUN(2)} --harness ${HRN}`,
  });
  const actions = (runs: unknown[]) =>
    recoveryItems(runs, HRN).map((i: { runId: string; action: string; target: string }) => [
      i.runId,
      i.action,
      i.target,
    ]);

  test("an automatic retry that stopped short offers Retry itself, in one row for both runs", () => {
    for (const state of ["failed", "interrupted"]) {
      expect(recoveryItems([auto(state), original], HRN)).toEqual([retryRow(state)]);
      // The run it retried is on an older page.
      expect(recoveryItems([auto(state)], HRN)).toEqual([retryRow(state)]);
    }
    expect(recoveryRequest(recoveryItems([auto("failed"), original], HRN)[0], HRN)).toEqual({
      id: "runs.retry",
      opts: { params: { run: RUN(2) }, query: { harness: HRN } },
    });
  });

  test("a stopped automatic retry adds no row once the work was started again, from either run", () => {
    for (const state of ["failed", "interrupted"]) {
      for (const now of ["queued", "running", "succeeded"]) {
        // Somebody retried the attempt.
        const again = { id: RUN(3), state: now, trigger: { kind: "api" }, attemptOf: RUN(2) };
        expect(actions([again, auto(state), original])).toEqual([]);
        expect(actions([again, auto(state)])).toEqual([]);
        // Somebody started the first run again, after the attempt or before it.
        const beside = { ...again, attemptOf: RUN(1) };
        expect(actions([beside, auto(state), original])).toEqual([]);
        expect(actions([auto(state), beside, original])).toEqual([]);
        expect(actions([beside, auto(state)])).toEqual([]);
      }
      // That run has its own row when it stops short: one, for the run that stopped last.
      const third = { id: RUN(3), state: "failed", trigger: { kind: "api" }, attemptOf: RUN(2) };
      expect(actions([third, auto(state), original])).toEqual([[RUN(3), "retry", RUN(3)]]);
    }
  });

  test("an automatic retry that has not stopped short is opened, and offered no Retry", () => {
    for (const state of ["queued", "running", "succeeded", "cancelled"]) {
      expect(actions([auto(state), original])).toEqual([[RUN(1), "inspect", RUN(2)]]);
      expect(actions([auto(state)])).toEqual([[RUN(2), "inspect", RUN(2)]]);
    }
  });

  test("each button sends the request its twin runs", () => {
    const [retry, again] = recoveryItems(
      [
        { id: RUN(1), state: "failed", trigger: { kind: "api" } },
        { id: RUN(2), state: "cancelled", reason: "queue_expired", trigger: { kind: "api" } },
      ],
      HRN,
    );
    expect(recoveryRequest(retry, HRN)).toEqual({
      id: "runs.retry",
      opts: { params: { run: RUN(1) }, query: { harness: HRN } },
    });
    expect(retry.twin).toBe(`crewhaus runs retry ${RUN(1)} --harness ${HRN}`);
    // The CLI's admission defaults to reject: the twin names the queue the button asks for.
    expect(recoveryRequest(again, HRN)).toEqual({
      id: "runs.create",
      opts: { params: { h: HRN }, body: { from: RUN(2), admission: "queue" } },
    });
    expect(again.twin).toBe(`crewhaus runs create ${HRN} --from ${RUN(2)} --admission queue`);
  });

  test("nothing malformed reaches a row", () => {
    expect(recoveryItems(undefined, "h")).toEqual([]);
    expect(recoveryItems([null, 3, { state: "failed" }], "h")).toEqual([]);
  });

  test("built with createElement and textContent only, labelled, and embedded", () => {
    for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write"]) {
      expect(SOURCE.includes(banned)).toBe(false);
    }
    // Each accessible name begins with the words the button shows.
    expect(SOURCE).toContain('"aria-label": `${label}: run ${item.runId}`');
    expect(SOURCE).toContain('item.action === "retry" ? "Retry" : "Start again"');
    expect(Object.keys(ASSETS)).toContain("/assets/js/views/recovery.js");
  });
});

// ---------------------------------------------------------------------------
// The list, rendered against just enough DOM to follow focus and live regions
// ---------------------------------------------------------------------------

class FakeNode {
  readonly children: FakeNode[] = [];
  readonly attrs: Record<string, string> = {};
  readonly listeners: Record<string, Array<(event: unknown) => unknown>> = {};
  readonly dataset: Record<string, string> = {};
  readonly classList = { add: (): void => undefined, remove: (): void => undefined };
  readonly style = { setProperty: (): void => undefined } as Record<string, unknown>;
  className = "";
  ownText = "";
  parentNode: FakeNode | null = null;
  #disabled = false;
  constructor(readonly tag: string) {}
  get disabled(): boolean {
    return this.#disabled;
  }
  set disabled(on: boolean) {
    this.#disabled = on;
    if (on && fakeDocument.activeElement === this) fakeDocument.activeElement = fakeBody;
  }
  within(node: FakeNode): boolean {
    for (let at: FakeNode | null = this; at !== null; at = at.parentNode)
      if (at === node) return true;
    return false;
  }
  get isConnected(): boolean {
    return this.within(fakeBody);
  }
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
  removeAttribute(name: string): void {
    delete this.attrs[name];
  }
  addEventListener(name: string, fn: (event: unknown) => unknown): void {
    this.listeners[name] = [...(this.listeners[name] ?? []), fn];
  }
  appendChild<T extends FakeNode>(child: T): T {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child: FakeNode): void {
    this.children.splice(this.children.indexOf(child), 1);
    child.parentNode = null;
    if (fakeDocument.activeElement?.within(child)) fakeDocument.activeElement = fakeBody;
  }
  focus(): void {
    if (!this.#disabled && this.isConnected) fakeDocument.activeElement = this;
  }
  find(test: (node: FakeNode) => boolean): FakeNode | undefined {
    for (const child of this.children) {
      if (test(child)) return child;
      const deeper = child.find(test);
      if (deeper !== undefined) return deeper;
    }
    return undefined;
  }
  fire(name: string): Promise<unknown[]> {
    const event = { preventDefault: (): void => undefined };
    return Promise.all((this.listeners[name] ?? []).map((fn) => fn(event)));
  }
}

const fakeBody = new FakeNode("body");
const fakeDocument: {
  activeElement: FakeNode | null;
  body: FakeNode;
  createElement(tag: string): FakeNode;
  createTextNode(value: string): FakeNode;
  querySelectorAll(): FakeNode[];
} = {
  activeElement: fakeBody,
  body: fakeBody,
  createElement: (tag) => new FakeNode(tag),
  createTextNode: (value) => {
    const node = new FakeNode("#text");
    node.ownText = value;
    return node;
  },
  querySelectorAll: () => [],
};

describe("the recovery list, rendered", () => {
  const g = globalThis as Record<string, unknown>;
  const saved = { document: g["document"], Node: g["Node"], fetch: g["fetch"] };
  let answers: (url: string, init: RequestInit) => Promise<Response>;
  /** What the list handed the console's live region, in order. */
  const said: string[] = [];
  const realAnnounce = recoverySay.announce;
  beforeAll(() => {
    g["document"] = fakeDocument;
    g["Node"] = FakeNode;
    g["fetch"] = (url: string, init: RequestInit) => answers(url, init);
    recoverySay.announce = (text: string) => said.push(text);
  });
  afterAll(() => {
    g["document"] = saved.document;
    g["Node"] = saved.Node;
    g["fetch"] = saved.fetch;
    recoverySay.announce = realAnnounce;
  });
  beforeEach(() => {
    said.length = 0;
    resetDiscovery();
    fakeBody.textContent = "";
    fakeDocument.activeElement = fakeBody;
  });

  const TABLE = {
    protocol: "crewhaus.hangar.v1",
    operations: [
      { id: "runs.list", method: "GET", path: "/api/v1/harnesses/{h}/runs" },
      { id: "runs.retry", method: "POST", path: "/api/v1/runs/{run}/retry" },
      { id: "runs.create", method: "POST", path: "/api/v1/harnesses/{h}/runs" },
    ],
  };

  /** Mount the list over these runs; `retried` is what the list reads after a retry. */
  async function mount(
    onRetry: (key: string | null) => Promise<Response>,
    first: unknown[] = [{ id: RUN(1), state: "interrupted", trigger: { kind: "api" } }],
  ) {
    let runs = first;
    const sent: Array<string | null> = [];
    answers = async (url, init) => {
      if (url === "/api/v1") return Response.json(TABLE);
      if (url.startsWith(`/api/v1/harnesses/${HRN}/runs`) && init.method === "GET") {
        return Response.json({ items: runs });
      }
      const key = new Headers(init.headers).get("Idempotency-Key");
      sent.push(key);
      const res = await onRetry(key);
      if (res.ok) {
        runs = [
          { id: RUN(2), state: "queued", trigger: { kind: "api" }, attemptOf: RUN(1) },
          { id: RUN(1), state: "interrupted", trigger: { kind: "api" } },
        ];
      }
      return res;
    };
    const root = new FakeNode("div");
    fakeBody.appendChild(root);
    let reloads = 0;
    const reload = () => {
      reloads += 1;
      // The runs view clears its root before it draws again.
      root.textContent = "";
      return renderRecovery(root, { id: HRN }, reload);
    };
    await renderRecovery(root, { id: HRN }, reload);
    const button = () =>
      root.find((n) => n.tag === "button" && n.textContent === "Retry") as FakeNode;
    return { root, button, sent, reloads: () => reloads };
  }

  test("an automatic retry that failed is drawn once, with its state in words and a button that names it", async () => {
    const page = await mount(
      async () => Response.json({}),
      [
        { id: RUN(2), state: "failed", trigger: { kind: "retry" }, attemptOf: RUN(1) },
        { id: RUN(1), state: "interrupted", trigger: { kind: "api" } },
      ],
    );
    expect(page.button().getAttribute("aria-label")).toBe(`Retry: run ${RUN(2)}`);
    const rows = page.root.find((n) => n.tag === "ul")?.children ?? [];
    expect(rows).toHaveLength(1);
    const what = rows[0]?.find((n) => n.className === "recovery-what")?.textContent;
    expect(what).toBe(`failed ${RUN(2)} ${RECOVERY_COPY.retryStopped}`);
    expect(rows[0]?.textContent).toContain(`crewhaus runs retry ${RUN(2)} --harness ${HRN}`);
  });

  test("two presses while the first is in flight send one request", async () => {
    let release: (res: Response) => void = () => undefined;
    const page = await mount(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    const first = page.button().fire("click");
    await Bun.sleep(10);
    expect(page.button().disabled).toBe(true);
    expect(page.button().getAttribute("aria-busy")).toBe("true");
    const second = page.button().fire("click");
    release(Response.json({ error: { code: "unavailable", message: "Busy." } }, { status: 503 }));
    await Promise.all([first, second]);
    expect(page.sent).toHaveLength(1);
    // Given back after a refusal; the next press is the same action, with the same key.
    expect(page.button().disabled).toBe(false);
    const again = page.button().fire("click");
    await Bun.sleep(10);
    release(Response.json({ error: { code: "unavailable", message: "Busy." } }, { status: 503 }));
    await again;
    expect(page.sent).toHaveLength(2);
    expect(page.sent[1]).toBe(page.sent[0]);
    expect(page.sent[0]).not.toBeNull();
  });

  test("a retry that starts is said in the console's live region, and focus lands on the list's heading", async () => {
    const page = await mount(async () =>
      Response.json({ run: { id: RUN(2), state: "queued" } }, { status: 202 }),
    );
    page.button().focus();
    await page.button().fire("click");
    await Bun.sleep(20);
    expect(page.reloads()).toBe(1);
    expect(said).toEqual([RECOVERY_COPY.started]);
    // The console's region lives outside the list, so the redraw cannot take the words away.
    expect(SOURCE).toContain('import { announce } from "../ui/live.js";');
    expect(realAnnounce.name).toBe("announce");
    const heading = page.root.find((n) => n.tag === "h3") as FakeNode;
    expect(heading.textContent).toBe("Stopped short");
    expect(fakeDocument.activeElement).toBe(heading);
    expect(page.root.textContent).toContain(RECOVERY_COPY.nothingLeft);
    // The retried run is no longer offered again.
    expect(page.root.find((n) => n.tag === "button" && n.textContent === "Retry")).toBeUndefined();
  });
});
