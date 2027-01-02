/**
 * The assistant's panel, rendered against just enough DOM: an answer is text and nothing
 * else, a suggestion asks before it sends one action, a question can be stopped, and what
 * the tab keeps goes when it signs out.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  ask,
  askSlot,
  askableRef,
  offersAssistant,
  onAsk,
  readAssistant,
  refOfPage,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/assistant/ask.js";
import {
  ASKABLE_KINDS,
  QUESTION_DRAFT,
  TRANSCRIPT,
  aboutHeading,
  clearTranscript,
  costWords,
  endEarlierPlans,
  footerWords,
  forgetOthers,
  keepTranscript,
  needsWords,
  providerWords,
  readTranscript,
  stateWords,
  suggested,
  usedWords,
  withheldWords,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/assistant/model.js";
import {
  closeAssistant,
  keepAssistantFor,
  openAssistant,
  renderReply,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/assistant/panel.js";
import {
  PLAN_COPY,
  confirmed,
  endedWords,
  renderPlan,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/assistant/plan.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { renderSuggestion } from "../assets/js/assistant/suggestion.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { actionBar } from "../assets/js/inspect/actions.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { omniRows } from "../assets/js/omnibox.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { takeSide } from "../assets/js/ui/side.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { call, resetDiscovery } from "../assets/js/v1.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { assistantCard } from "../assets/js/views/settings.js";

type Listener = (event: Record<string, unknown>) => unknown;

/** Enough of an element for `el`, the dialogs and the panel. */
class FakeNode {
  children: FakeNode[] = [];
  readonly attrs: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly classList = { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false };
  readonly listeners: Record<string, Listener[]> = {};
  className = "";
  ownText = "";
  value = "";
  type = "";
  hidden = false;
  disabled = false;
  open = false;
  scrollTop = 0;
  scrollHeight = 100;
  clientHeight = 100;
  /** Where it is drawn, from the top of the window. */
  rect = { left: 0, right: 0, top: 0, bottom: 0 };
  parentNode: FakeNode | null = null;
  constructor(readonly tag: string) {}
  static focused: FakeNode | null = null;
  get textContent(): string {
    return this.ownText + this.children.map((c) => c.textContent).join("");
  }
  set textContent(value: string) {
    this.ownText = value;
    this.children = [];
  }
  get firstChild(): FakeNode | null {
    return this.children[0] ?? null;
  }
  get isConnected(): boolean {
    let at: FakeNode | null = this;
    while (at !== null && at !== body) at = at.parentNode;
    return at === body;
  }
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
    if (name === "disabled") this.disabled = true;
  }
  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }
  removeAttribute(name: string): void {
    Reflect.deleteProperty(this.attrs, name);
  }
  addEventListener(name: string, listener: Listener): void {
    const held = this.listeners[name] ?? [];
    held.push(listener);
    this.listeners[name] = held;
  }
  removeEventListener(): void {}
  dispatchEvent(event: { type: string }): boolean {
    void this.fire(event.type, event as never);
    return true;
  }
  async fire(name: string, event: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const seen: Record<string, unknown> = {
      target: this,
      currentTarget: this,
      prevented: false,
      stopPropagation: () => {},
      ...event,
    };
    seen["preventDefault"] = () => {
      seen["prevented"] = true;
    };
    for (const listener of this.listeners[name] ?? []) await listener(seen);
    return seen;
  }
  async click(): Promise<void> {
    if (!this.disabled) await this.fire("click");
  }
  appendChild<T extends FakeNode>(child: T): T {
    child.remove();
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  append(...nodes: (FakeNode | string)[]): void {
    for (const node of nodes) this.appendChild(typeof node === "string" ? text(node) : node);
  }
  removeChild(child: FakeNode): void {
    const at = this.children.indexOf(child);
    if (at !== -1) this.children.splice(at, 1);
    child.parentNode = null;
  }
  remove(): void {
    this.parentNode?.removeChild(this);
  }
  replaceChildren(...nodes: (FakeNode | string)[]): void {
    this.textContent = "";
    this.append(...nodes);
  }
  contains(node: FakeNode | null): boolean {
    return node !== null && walk(this).includes(node);
  }
  closest(): null {
    return null;
  }
  querySelector(selector: string): FakeNode | null {
    if (selector === ".modal-title") {
      return walk(this).find((n) => n.className === "modal-title") ?? null;
    }
    if (selector.startsWith("input")) {
      return walk(this).find((n) => ["input", "textarea", "select"].includes(n.tag)) ?? null;
    }
    return null;
  }
  querySelectorAll(): FakeNode[] {
    return [];
  }
  getBoundingClientRect() {
    return this.rect;
  }
  showModal(): void {
    this.open = true;
  }
  close(): void {
    this.open = false;
  }
  focus(): void {
    FakeNode.focused = this;
  }
}

const text = (value: string): FakeNode => {
  const node = new FakeNode("#text");
  node.ownText = value;
  return node;
};
function walk(node: FakeNode): FakeNode[] {
  return [node, ...node.children.flatMap(walk)];
}
const body = new FakeNode("body");
const fakeDocument = {
  body,
  documentElement: new FakeNode("html"),
  createElement: (tag: string) => new FakeNode(tag),
  createTextNode: text,
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  get activeElement(): FakeNode | null {
    return FakeNode.focused?.isConnected === true ? FakeNode.focused : body;
  },
};

function storage() {
  const held = new Map<string, string>();
  return {
    held,
    getItem: (key: string) => held.get(key) ?? null,
    setItem: (key: string, value: string) => void held.set(key, value),
    removeItem: (key: string) => void held.delete(key),
  };
}

const ANA = "prn_01jd000000000000000000000a";
const BEN = "prn_01jd000000000000000000000b";
/** Who is signed in now, as Home says it. */
let person: string | null = ANA;
/** What Home says of the assistant once a test changes it. */
let now: Record<string, unknown> | undefined;
const HARNESS = "hrn_00000000000000a1";
const RUN = `${HARNESS}/run/run_01jc0000000000000000000001`;
const ON = { state: "on", provider: "anthropic", model: "m", mayAsk: true, note: "" };
const answer = (over: Record<string, unknown> = {}) => ({
  conversation: "cnv_01jc0000000000000000000001",
  turn: 1,
  kind: "answer",
  text: "It failed.",
  used: [{ ref: RUN, operation: "inspect.summary", label: "a run's summary" }],
  withheld: [],
  warned: 0,
  suggestions: [],
  dropped: 0,
  usage: { in: 1, out: 1, costUsdMicros: 12_000, model: "m", provider: "anthropic" },
  usedToday: { costUsdMicros: 12_000, unpricedAnswers: 0 },
  ...over,
});

const g = globalThis as Record<string, unknown>;
const NAMES = ["document", "window", "Node", "HTMLElement", "sessionStorage", "fetch"] as const;
const saved = Object.fromEntries(NAMES.map((name) => [name, g[name]]));
let session = storage();
let narrow = false;
/** What the polite region was told, in order. */
let said: string[] = [];

beforeAll(() => {
  g["document"] = fakeDocument;
  g["Node"] = FakeNode;
  g["HTMLElement"] = FakeNode;
  g["window"] = {
    location: { hash: "#/", origin: "http://127.0.0.1" },
    matchMedia: () => ({ matches: narrow }),
    history: { replaceState: () => {} },
  };
});
beforeEach(() => {
  closeAssistant();
  body.replaceChildren();
  FakeNode.focused = null;
  said = [];
  session = storage();
  g["sessionStorage"] = session;
  clearTranscript();
  narrow = false;
  person = ANA;
  now = undefined;
  resetDiscovery();
});
afterAll(async () => {
  closeAssistant();
  // Module state another file's pages would read.
  onAsk(null);
  await readAssistant({ call: async () => ({ ok: false }) });
  for (const name of NAMES) {
    if (saved[name] === undefined) Reflect.deleteProperty(g, name);
    else g[name] = saved[name];
  }
});

/** The page loaded again: only what the tab's storage holds is left. */
function reload(): void {
  const held = [...session.held];
  clearTranscript();
  for (const [key, value] of held) session.held.set(key, value);
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await Bun.sleep(0);
};
const only = (root: FakeNode, tag: string, words: string): FakeNode => {
  const found = walk(root).filter((n) => n.tag === tag && n.textContent === words);
  expect(`${words}: ${found.length}`).toBe(`${words}: 1`);
  return found[0] as FakeNode;
};
const tagged = (root: FakeNode, tag: string): FakeNode[] => walk(root).filter((n) => n.tag === tag);

/** What is added to the conversation from here on is drawn at this place. */
function drawnAt(rect: Partial<FakeNode["rect"]>): void {
  const turns = walk(body).find((n) => n.className === "assistant-turns") as FakeNode;
  const append = FakeNode.prototype.appendChild.bind(turns);
  turns.appendChild = (node) => {
    node.rect = { ...node.rect, ...rect };
    return append(node);
  };
}

type Asked = { id: string; opts: { body: Record<string, unknown>; signal: AbortSignal } };

/** The panel, opened with these answers to its questions. */
async function panel(
  answers: ((asked: Asked) => unknown)[],
  over: Record<string, unknown> = {},
  status: Record<string, unknown> = ON,
  /** Runs once the panel is made, before it draws the conversation. */
  laidOut = (): void => undefined,
) {
  const asked: Asked[] = [];
  const me = openAssistant({
    ref: RUN,
    harnessName: "support-assistant",
    deps: {
      call: async (id: string, opts: Asked["opts"]) => {
        asked.push({ id, opts });
        return await answers.shift()?.({ id, opts });
      },
      readAssistant: async () => now ?? status,
      personNow: async () => person,
      announce: (words: string) => said.push(words),
    },
    ...over,
  });
  laidOut();
  await me.ready;
  const field = () => tagged(body, "textarea")[0] as FakeNode;
  const key = (name: string, more = {}) => field().fire("keydown", { key: name, ...more });
  return { asked, field, key };
}

describe("an answer", () => {
  test("is text: a link and markup in it make no element, and an address is read in full", () => {
    const wrote =
      'See [here](https://evil.example/x) or <a href="https://evil.example">this</a> <img src=x onerror=alert(1)>';
    const reply = renderReply(answer({ text: wrote, used: [] })) as FakeNode;
    for (const tag of ["a", "img", "script", "iframe", "strong", "em"]) {
      expect([tag, tagged(reply, tag).length]).toEqual([tag, 0]);
    }
    const said = walk(reply).find((n) => n.className === "assistant-text");
    expect(said?.children.map((n) => n.tag) ?? []).toEqual(said?.children.map(() => "#text") ?? []);
    expect(said?.textContent).toBe(wrote);
  });

  test("lists what it was made from by kind and id, and says why the rest was withheld", () => {
    const reply = renderReply(
      answer({
        withheld: [
          { ref: RUN, operation: "inspect.why", reason: "instructions" },
          { operation: "inspect.context", reason: "people" },
        ],
      }),
    ) as FakeNode;
    expect(only(reply, "summary", "Used 1 item · 2 withheld")).toBeDefined();
    const [link, ...others] = tagged(reply, "a");
    expect(others).toEqual([]);
    expect(link?.attrs["href"]).toBe(`#/i/${RUN}`);
    expect(link?.textContent).toBe("Run run_01jc0000000000000000000001");
    expect(reply.textContent).toContain("withheld: looked like instructions to the assistant");
    expect(reply.textContent).toContain("A record withheld: private people data");
    expect(reply.textContent).toContain("about $0.01");
    expect(walk(reply).some((n) => n.className === "assistant-label")).toBe(true);
  });
});

describe("a suggestion", () => {
  const pause = {
    operation: "controls.pause",
    params: { h: HARNESS },
    body: {},
    title: "Pause new work",
    consequence: "support-assistant starts nothing new.",
    rung: "confirm",
    details: [{ label: "Harness", text: "support-assistant" }] as Record<string, string>[],
    twin: `crewhaus daemon pause ${HARNESS}`,
    mayRun: true,
    reason: "It keeps failing.",
  };
  /** What the tab keeps of one suggestion: each call another one, unless it is numbered. */
  let cards = 9;
  const kept = (given?: number) => {
    cards += 1;
    const i = given ?? cards;
    readTranscript(RUN, ANA);
    return suggested(ANA, answer(), i);
  };
  /** The card, with a dialog a test confirms by hand and an API that keeps what it was sent. */
  function card(
    over: Record<string, unknown> = {},
    opts: Record<string, unknown> = {},
    answers: Record<string, unknown> = {},
  ) {
    const sent: unknown[] = [];
    const made: unknown[] = [];
    const keys: unknown[] = [];
    const dialogs: {
      onConfirm: () => void;
      title: string;
      level: string;
      detail: FakeNode;
    }[] = [];
    const node = renderSuggestion(
      { ...pause, ...over },
      {
        harnessName: "support-assistant",
        action: kept(),
        ...opts,
        deps: {
          confirmAction: (opts: never) => dialogs.push(opts),
          createAction: (id: string, opts: unknown, _fetch: unknown, key?: string) => {
            made.push([id, opts]);
            return {
              key: key ?? `act-${made.length}`,
              run: async () => {
                sent.push([id, opts]);
                keys.push(key);
                return answers["run"] ?? DONE;
              },
            };
          },
          call: async (id: string, opts: { params: { ref: string } }) => {
            sent.push([id, opts.params.ref]);
            return answers[id] ?? { ok: false, status: 404, error: { message: "Not here." } };
          },
        },
      },
    ) as FakeNode;
    return { node, sent, made, dialogs, keys };
  }
  const DONE = { ok: true, status: 200, body: { receipt: { state: "succeeded" } } };
  const press = async ({ node, dialogs }: ReturnType<typeof card>): Promise<void> => {
    await only(node, "button", "Pause new work").click();
    dialogs.at(-1)?.onConfirm();
    while (node.textContent.includes("Sending…")) await settle();
    await settle();
  };

  test("a click asks first; confirming sends one action, and says what came of it", async () => {
    const { node, sent, made, dialogs } = card();
    await only(node, "button", "Pause new work").click();
    expect(sent).toEqual([]);
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0]).toMatchObject({ level: "confirm", title: "Pause new work?" });
    dialogs[0]?.onConfirm();
    // The receipt's words load with the first answer.
    while (node.textContent.includes("Sending…") || sent.length === 0) await settle();
    const request = ["controls.pause", { params: { h: HARNESS }, body: {} }];
    expect(sent).toEqual([request]);
    expect(node.textContent).toContain("Done");
    // Done is done: pressed again it asks nothing and sends nothing.
    await only(node, "button", "Pause new work").click();
    expect(dialogs).toHaveLength(1);
    dialogs[0]?.onConfirm();
    await settle();
    expect(made).toEqual([request]);
  });

  test("the card and the question show every value that will be sent, a date as a date", async () => {
    const at = "2027-01-04T09:00:00.000Z";
    const { node, dialogs } = card({
      operation: "attention.snooze",
      title: "Snooze this for you",
      params: { ref: `home/attention/att_${"0".repeat(26)}` },
      body: { harness: HARNESS, until: at },
      details: [
        { label: "Inbox item", text: `att_${"0".repeat(26)}` },
        { label: "Harness", text: "support-assistant" },
        { label: "Until", text: "4 January 2027, 09:00 UTC", at },
      ],
    });
    await only(node, "button", "Snooze this for you").click();
    const local = new Date(at).toLocaleString(undefined, { dateStyle: "long", timeStyle: "short" });
    for (const shown of [node, dialogs[0]?.detail as FakeNode]) {
      expect(tagged(shown, "dt").map((n) => n.textContent)).toEqual([
        "Inbox item",
        "Harness",
        "Until",
      ]);
      expect(tagged(shown, "dd").map((n) => n.textContent)).toEqual([
        `att_${"0".repeat(26)}`,
        "support-assistant",
        local,
      ]);
      expect(tagged(shown, "time")[0]?.attrs["datetime"]).toBe(at);
    }
    // Named with what it acts on, so two cards for two objects are told apart.
    expect(only(node, "button", "Snooze this for you").attrs["aria-label"]).toBe(
      `Snooze this for you: att_${"0".repeat(26)}`,
    );
  });

  test("the button keeps the focus the question gives back, while it sends and after", async () => {
    const shown = card();
    const button = only(shown.node, "button", "Pause new work");
    body.appendChild(shown.node);
    button.focus();
    await press(shown);
    expect(button.disabled).toBe(false);
    expect(button.attrs["aria-disabled"]).toBe("true");
    expect(FakeNode.focused).toBe(button);
  });

  test("what came of it is kept: one that was taken is not offered again", async () => {
    await press(card({}, { action: kept(0) }));
    expect(kept(0).now()).toEqual({ key: "act-1", state: "made", words: "Done" });
    const again = card({}, { action: kept(0) });
    expect(again.node.textContent).toContain("Done");
    await only(again.node, "button", "Pause new work").click();
    expect(again.dialogs).toEqual([]);
    // Another suggestion of the same answer is its own.
    expect(kept(1).now()).toBeNull();
  });

  test("one whose end nobody saw is sent as the same action; one that was refused as a new one", async () => {
    const lost = { ok: false, status: 0, error: { message: "Home could not be reached." } };
    const first = card({}, { action: kept(0) }, { run: lost });
    await press(first);
    expect(first.node.textContent).toContain("Home could not be reached.");
    const again = card({}, { action: kept(0) }, { run: lost });
    await press(again);
    expect(again.keys).toEqual(["act-1"]);
    const refused = { ok: false, status: 409, error: { message: "It is paused already." } };
    const one = card({}, {}, { run: refused });
    await press(one);
    expect(one.node.textContent).toContain("It is paused already.");
    await press(one);
    expect(one.keys).toEqual([undefined, undefined]);
  });

  test("two cards of one suggestion say the same, whichever sends it, with nothing redrawn", async () => {
    for (const [end, words, over] of [
      [DONE, "Done", "true"],
      [{ ok: false, status: 409, error: { message: "It is paused already." } }, "It is", "false"],
      [{ ok: false, status: 0, error: { message: "Home could not" } }, "Home could not", "false"],
    ] as const) {
      const i = cards;
      const { promise, resolve: ends } = Promise.withResolvers<unknown>();
      const sent = card({}, { action: kept(i) }, { run: promise });
      const other = card({}, { action: kept(i) });
      body.appendChild(other.node);
      const button = only(other.node, "button", "Pause new work");
      const status = walk(other.node).find((n) => n.className === "suggestion-status");
      const drawn = walk(other.node);
      button.focus();
      await only(sent.node, "button", "Pause new work").click();
      sent.dialogs[0]?.onConfirm();
      expect([status?.textContent, button.attrs["aria-disabled"]]).toEqual(["Sending…", "true"]);
      // Nothing is asked or sent a second time while it runs.
      await button.click();
      expect([other.dialogs, other.made]).toEqual([[], []]);
      ends(end);
      while (status?.textContent === "Sending…") await settle();
      expect(status?.textContent).toContain(words);
      expect(button.attrs["aria-disabled"]).toBe(over);
      expect(walk(other.node)).toEqual(drawn);
      expect(FakeNode.focused).toBe(button);
      other.node.remove();
    }
  });

  test("a card that is gone hears nothing more", async () => {
    const gone = new AbortController();
    const old = card({}, { action: kept(0), signal: gone.signal });
    gone.abort();
    await press(card({}, { action: kept(0) }));
    expect(old.node.textContent).not.toContain("Done");
  });

  test("shows its command, its request and the assistant's reason, which may be wrong", () => {
    const { node } = card();
    expect(only(node, "code", `crewhaus daemon pause ${HARNESS}`)).toBeDefined();
    expect(only(node, "button", "View API request")).toBeDefined();
    expect(node.textContent).toContain("Why: It keeps failing. (may be wrong)");
  });

  test("one the reader may not take is there, with who may", async () => {
    const { node, dialogs } = card({ mayRun: false, needs: "maintainer" });
    const button = only(node, "button", "Pause new work");
    expect(button.disabled).toBe(true);
    await button.click();
    expect(dialogs).toEqual([]);
    expect(node.textContent).toContain("Needs a maintainer");
  });

  test("a decision has no button of its own: its card is read from the record", async () => {
    const ref = `${HARNESS}/decision/appr_0123456789abcdef`;
    const { node, sent } = card({ operation: "decisions.resolve", params: { ref }, twin: null });
    await settle();
    expect(tagged(node, "button")).toEqual([]);
    expect(sent).toEqual([["decisions.get", ref]]);
    expect(node.textContent).toContain("could not be read. Not here.");
  });

  test("an inbox item of a decision, whichever kind made it, draws the decision's own card", async () => {
    const item = `home/attention/att_${"0".repeat(26)}`;
    const id = "appr_0123456789abcdef";
    const decision = {
      ref: `${HARNESS}/decision/${id}`,
      id,
      kind: "approval",
      state: "pending",
      harness: HARNESS,
      asked: { tool: "SendMessage" },
      choices: [],
    };
    for (const kind of ["approval", "decision"]) {
      const { node, sent } = card(
        { operation: "attention.resolve", params: { h: HARNESS, ref: item }, twin: null },
        {},
        {
          "attention.get": { ok: true, status: 200, body: { source: { kind, id } } },
          "decisions.get": { ok: true, status: 200, body: decision },
        },
      );
      while (node.textContent.includes("Loading the decision…")) await settle();
      expect(sent).toEqual([
        ["attention.get", item],
        ["decisions.get", decision.ref],
      ]);
      expect([kind, walk(node).some((n) => n.className.includes("decision-card"))]).toEqual([
        kind,
        true,
      ]);
      expect(node.textContent).not.toContain("Open it in Needs you");
    }
    // Several requests in one item, or something else that waits: it is answered in the inbox.
    for (const source of [
      { kind: "approval", id: "grouped" },
      { kind: "checkpoint", id: "x" },
    ]) {
      const { node } = card(
        { operation: "attention.resolve", params: { h: HARNESS, ref: item }, twin: null },
        {},
        { "attention.get": { ok: true, status: 200, body: { source } } },
      );
      while (node.textContent.includes("Loading the decision…")) await settle();
      expect(only(node, "a", "Open it in Needs you").attrs["href"]).toContain(
        "needs-you?item=att_",
      );
    }
  });
});

describe("a plan", () => {
  const PLAN = {
    plan: 1,
    planDigest: "a".repeat(64),
    rule: "rule_01jc0000000000000000000001",
    revision: 1,
    operations: [
      {
        operation: "controls.pause",
        title: "Pause new work",
        consequence: "support-assistant starts nothing new.",
        details: [{ label: "Harness", text: "support-assistant" }],
        twin: `crewhaus daemon pause ${HARNESS}`,
      },
      {
        operation: "attention.snooze",
        title: "Snooze this for you",
        consequence: "It leaves your list until that time.",
        details: [{ label: "Until", text: "4 January 2027", at: "2027-01-04T09:00:00.000Z" }],
        twin: null,
      },
    ],
    cannot: [{ title: "Retry this run", needs: "maintainer" }],
  };
  const DONE = {
    ok: true,
    status: 200,
    body: {
      receipt: { state: "succeeded" },
      operations: [
        { operation: "controls.pause", title: "Pause new work", state: "recorded" },
        { operation: "attention.snooze", title: "Snooze this for you", state: "done" },
      ],
    },
  };
  const LOST = { ok: false, status: 0, error: { message: "Home could not be reached." } };
  const refusal = (status: number, reason: string, message = "This plan no longer stands.") => ({
    ok: false,
    status,
    error: { reason, message },
  });
  /** What Home answers next; none left means it is still thinking. */
  let next: unknown[] = [];
  let sent: { id: string; key: string; opts: unknown }[] = [];
  let made = 0;
  beforeEach(() => {
    next = [];
    sent = [];
    made = 0;
    readTranscript(RUN, ANA);
  });
  const deps = {
    createAction: (id: string, opts: unknown, _fetch: unknown, given?: string) => {
      made += 1;
      const key = given ?? `act-${made}`;
      return {
        key,
        run: async () => {
          sent.push({ id, key, opts });
          return await (next.length > 0 ? next.shift() : new Promise(() => {}));
        },
      };
    },
  };
  const card = (plan: unknown = PLAN, turn = 1, on: object = {}): FakeNode =>
    renderPlan(plan, {
      ...on,
      conversation: answer()["conversation"],
      action: suggested(ANA, answer({ turn }), "plan"),
      deps,
    }) as FakeNode;
  const status = (node: FakeNode): string =>
    walk(node).find((n) => n.className === "suggestion-status")?.textContent ?? "none";
  const held = (node: FakeNode): (string | null)[] =>
    ["Do it", "Cancel"].map((words) => only(node, "button", words).getAttribute("aria-disabled"));
  const press = async (node: FakeNode, words = "Do it"): Promise<void> => {
    await only(node, "button", words).click();
    await settle();
  };

  test("shows every operation in Home's words, and what the reader may not do", () => {
    const reply = renderReply(answer({ kind: "suggestion", plan: PLAN }), {
      person: ANA,
    }) as FakeNode;
    expect(only(reply, "h3", "This will:")).toBeDefined();
    expect(tagged(reply, "h4").map((n) => n.textContent)).toEqual([
      "Pause new work",
      "Snooze this for you",
    ]);
    expect(reply.textContent).toContain("support-assistant starts nothing new.");
    expect(reply.textContent).toContain(`crewhaus daemon pause ${HARNESS}`);
    expect(tagged(reply, "time").map((n) => n.attrs["datetime"])).toEqual([
      "2027-01-04T09:00:00.000Z",
    ]);
    expect(reply.textContent).toContain("Not in the plan: Retry this run. Needs a maintainer.");
    expect(held(reply)).toEqual(["false", "false"]);
    // With nothing the reader may do there is nothing to press.
    const none = card({ ...PLAN, operations: [] });
    expect(tagged(none, "button")).toEqual([]);
    expect(none.textContent).toBe("Not in the plan: Retry this run. Needs a maintainer.");
  });

  test("two clicks are one request, for this plan and nothing else; the end is said in words", async () => {
    const node = card();
    body.appendChild(node);
    const go = only(node, "button", "Do it");
    go.focus();
    void go.click();
    await go.click();
    await settle();
    expect(status(node)).toBe("Sending…");
    expect(held(node)).toEqual(["true", "true"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      id: "assistant.act",
      opts: {
        params: { cnv: "cnv_01jc0000000000000000000001" },
        body: { plan: 1, planDigest: "a".repeat(64) },
      },
    });

    const other = card(PLAN, 2);
    // Two cards of one plan say the same.
    const twin = card(PLAN, 2);
    next = [DONE];
    await press(other);
    const words = "Pause new work: recorded, not enforced. Snooze this for you: done.";
    expect([status(other), status(twin), status(card(PLAN, 2))]).toEqual([words, words, words]);
    expect(held(twin)).toEqual(["true", "true"]);
    await press(twin);
    expect(sent).toHaveLength(2);
    // The button that was pressed was never disabled, so it keeps the focus.
    expect(go.disabled).toBe(false);
    expect(FakeNode.focused).toBe(go);
  });

  test("an end nobody saw is asked for with the same key, and so is one that still runs", async () => {
    const node = card();
    next = [LOST, { ok: true, status: 202, body: { receipt: {}, operations: [] } }, DONE];
    await press(node);
    expect(status(node)).toBe(PLAN_COPY.unheard);
    // It may have been carried out: there is nothing to cancel.
    expect(held(node)).toEqual(["false", "true"]);
    await press(node, "Cancel");
    expect(status(node)).toBe(PLAN_COPY.unheard);
    await press(node);
    expect(status(node)).toBe(PLAN_COPY.running);
    await press(node);
    expect(status(node)).toContain("Pause new work: recorded");
    expect(sent.map((one) => one.key)).toEqual(["act-1", "act-1", "act-1"]);
  });

  test("a plan that no longer stands ends the card; one that is only in the way does not", async () => {
    const again = "This was refused. Send it again as new.";
    const ends: [object, string][] = [
      [refusal(409, "plan_changed"), "This plan no longer stands."],
      [refusal(404, "conversation_gone"), "This plan no longer stands."],
      // Nothing can be sent again from here: the card says what helps instead.
      [
        refusal(429, "daily_limit", "You've reached today's limit."),
        "Nothing was done. You've reached today's limit for actions the assistant carries out.",
      ],
      [refusal(503, "not_written", again), "Nothing was done. Ask again for a new plan."],
      [refusal(409, "command_rejected", again), "Nothing was done. Ask again for a new plan."],
    ];
    for (const [i, [end, words]] of ends.entries()) {
      const node = card(PLAN, 10 + i);
      next = [end];
      await press(node);
      expect([status(node), held(node)]).toEqual([words, ["true", "true"]]);
      await press(node);
    }
    expect(sent).toHaveLength(ends.length);
    const node = card(PLAN, 20);
    next = [refusal(409, "turn_running", "Still busy."), DONE];
    await press(node);
    expect([status(node), held(node)]).toEqual(["Still busy.", ["false", "false"]]);
    await press(node);
    expect(status(node)).toContain("done");
    // Known not to be made, it is a new request.
    expect(new Set(sent.slice(-2).map((one) => one.key)).size).toBe(2);
  });

  test("a Home that was started again since does not say that nothing was done", async () => {
    const node = card();
    next = [LOST, refusal(404, "conversation_gone", "This conversation has ended.")];
    await press(node);
    await press(node);
    expect(status(node)).toBe("What came of it is not known here. Look at the harness.");
    expect(held(node)[0]).toBe("false");
    // Refused now, the first one may still have run: it stays the same request.
    expect(confirmed(refusal(403, "permission", "Not yours."), true)).toEqual({
      state: "unheard",
      words: "Not yours.",
    });
  });

  test("Cancel sends nothing, and the plan is not offered again", async () => {
    const node = card();
    await press(node, "Cancel");
    expect(status(node)).toBe("Cancelled. Nothing was done.");
    await press(node);
    expect([sent, held(node), held(card())]).toEqual([[], ["true", "true"], ["true", "true"]]);
  });

  test("one that stopped on the way says where to look, and can't be pressed again", async () => {
    const ends = (...states: string[]) => ({
      ...DONE,
      body: { operations: states.map((state) => ({ title: "It", state })) },
    });
    const on = { harness: HARNESS, harnessName: "support-assistant" };
    for (const [i, last] of ["refused", "failed", "unknown"].entries()) {
      const node = card(PLAN, 30 + i, on);
      next = [ends(last, "not-run")];
      await press(node);
      expect(node.textContent).toContain(
        "Home stopped there. Look at support-assistant before you ask again.",
      );
      expect(only(node, "a", "support-assistant").attrs["href"]).toBe(`#/h/${HARNESS}`);
      expect(held(node)).toEqual(["true", "true"]);
      // Read again, it still says so.
      expect(card(PLAN, 30 + i, on).textContent).toContain("Home stopped there.");
    }
    const whole = card(PLAN, 40, on);
    next = [ends("done", "recorded", "started")];
    await press(whole);
    expect(whole.textContent).not.toContain("Home stopped there.");
  });

  test("each plan is named by what it does and where, and so are its buttons", () => {
    const names = (node: FakeNode) => [
      node.attrs["aria-label"],
      ...["Do it", "Cancel"].map((words) => only(node, "button", words).attrs["aria-label"]),
    ];
    const what = "Pause new work, Snooze this for you on support-assistant";
    expect(names(card(PLAN, 1, { harnessName: "support-assistant" }))).toEqual([
      `Plan: ${what}`,
      `Do it: ${what}`,
      `Cancel: ${what}`,
    ]);
    const [first] = PLAN.operations;
    expect(names(card({ ...PLAN, operations: [first] }))[0]).toBe("Plan: Pause new work");
  });

  test("a finished answer is announced with its plan, and asking again ends that plan", async () => {
    const withPlan = (turn: number) => ({
      ok: true,
      status: 200,
      body: answer({ turn, text: "Shall I?", kind: "suggestion", plan: PLAN }),
    });
    const { field, key } = await panel([
      () => withPlan(1),
      () => ({ ok: true, status: 200, body: answer({ turn: 2, actWithheld: true }) }),
    ]);
    const send = async (words: string): Promise<string | undefined> => {
      field().value = words;
      await key("Enter");
      await settle();
      return said.at(-1);
    };
    expect(await send("Please pause it.")).toEndWith(
      "Shall I? A plan with 2 actions waits for you above.",
    );
    const node = walk(body).find((n) => n.className.includes("plan")) as FakeNode;
    expect(held(node)).toEqual(["false", "false"]);
    expect(await send("Why?")).toEndWith(PLAN_COPY.withheld);
    expect(status(node)).toBe("You asked something else since, so this plan has ended.");
    expect(held(node)).toEqual(["true", "true"]);
  });

  test("drawn in the panel, one that stopped on the way links the harness it is about", async () => {
    const reply = answer({ turn: 1, kind: "suggestion", plan: PLAN });
    const { field, key } = await panel([() => ({ ok: true, status: 200, body: reply })]);
    field().value = "Please pause it.";
    await key("Enter");
    await settle();
    const node = walk(body).find((n) => n.className.includes("plan")) as FakeNode;
    expect(node.textContent).not.toContain("Home stopped there.");
    const action = suggested(ANA, reply, "plan");
    action.start("act-1");
    action.end("act-1", "stopped", "Pause new work: failed.");
    expect(node.textContent).toContain("Home stopped there.");
    expect(only(node, "a", "support-assistant").attrs["href"]).toBe(`#/h/${HARNESS}`);
  });

  test("asking again leaves what came of a plan that was sent, and another conversation's", async () => {
    const turns = [1, 2, 3].map((turn) => ({
      answer: answer({ turn, plan: PLAN, ...(turn === 3 ? { conversation: "cnv_other" } : {}) }),
    }));
    next = [LOST];
    const lost = card(PLAN, 1);
    await press(lost);
    endEarlierPlans(ANA, turns, answer({ turn: 4 }), PLAN_COPY.superseded);
    expect(status(lost)).toBe(PLAN_COPY.unheard);
    expect(status(card(PLAN, 2))).toBe(PLAN_COPY.superseded);
    expect(suggested(ANA, turns[2]?.answer, "plan").now()).toBeNull();
  });

  test("where something read as instructions, it says why there is none", () => {
    const reply = renderReply(answer({ actWithheld: true }), { person: ANA }) as FakeNode;
    expect(reply.textContent).toContain(
      "so the assistant can't carry anything out in this conversation. You still can.",
    );
    expect((renderReply(answer(), { person: ANA }) as FakeNode).textContent).not.toContain(
      "carry anything out",
    );
  });

  test("each end an operation can have, in words", () => {
    const states = ["done", "recorded", "started", "refused", "failed", "unknown", "not-run", "?"];
    expect(endedWords(states.map((state) => ({ title: "It", state })))).toBe(
      "It: done. It: recorded, not enforced. It: started. It: refused. It: failed. It: not known. It: not run. It: not known.",
    );
  });
});

describe("the panel", () => {
  test("names what it is about, says what it does, and puts focus in the labelled field", async () => {
    const { field } = await panel([]);
    expect(
      only(body, "h2", "About: run run_01jc0000000000000000000001 on support-assistant"),
    ).toBeDefined();
    expect(body.textContent).toContain("It can suggest actions; you decide.");
    expect(body.textContent).toContain("Sent to Anthropic. Not saved after you close this tab.");
    expect(only(body, "label", "Your question").attrs["for"]).toBe("assistant-question");
    expect(FakeNode.focused).toBe(field());
  });

  test("Enter sends and Shift+Enter does not; the conversation goes on under its id", async () => {
    const { asked, field, key } = await panel([
      () => ({ ok: true, status: 200, body: answer() }),
      () => ({ ok: true, status: 200, body: answer({ turn: 2, text: "Yes." }) }),
    ]);
    field().value = "Why did it stop?";
    expect((await key("Enter", { shiftKey: true }))["prevented"]).toBe(false);
    expect((await key("Enter", { isComposing: true }))["prevented"]).toBe(false);
    expect(asked).toHaveLength(0);
    expect((await key("Enter"))["prevented"]).toBe(true);
    await settle();
    expect(asked.map(({ id, opts }) => [id, opts.body])).toEqual([
      ["assistant.ask", { question: "Why did it stop?", about: RUN }],
    ]);
    expect(field().value).toBe("");
    expect(FakeNode.focused).toBe(field());
    // Said once, whole.
    expect(said).toEqual(["Answer: It failed."]);
    field().value = "Again?";
    await key("Enter");
    await settle();
    expect(asked[1]?.opts.body).toEqual({
      question: "Again?",
      about: RUN,
      conversation: "cnv_01jc0000000000000000000001",
    });
    expect(body.textContent).toContain("Yes.");
  });

  test("while it answers the button stops it, and the question is kept", async () => {
    let signal: AbortSignal | undefined;
    const { field, key } = await panel([
      ({ opts }) =>
        new Promise((resolve) => {
          signal = opts.signal;
          opts.signal.addEventListener("abort", () =>
            resolve({ ok: false, status: 0, error: { code: "stopped", message: "Stopped." } }),
          );
        }),
    ]);
    field().value = "Why?";
    await key("Enter");
    expect(body.textContent).toContain("Reading records…");
    const stop = only(body, "button", "Stop");
    // Enter does not stop it: only the button does.
    await key("Enter");
    expect(signal?.aborted).toBe(false);
    await (walk(body).find((n) => n.tag === "form") as FakeNode).fire("submit");
    await settle();
    expect(signal?.aborted).toBe(true);
    expect(stop.textContent).toBe("Ask");
    expect(field().value).toBe("Why?");
    expect(body.textContent).not.toContain("Reading records…");
  });

  test("a reader who scrolled up is left there; one at the end sees where the answer starts", async () => {
    const { field, key } = await panel([
      () => ({ ok: true, status: 200, body: answer() }),
      () => ({ ok: true, status: 200, body: answer() }),
    ]);
    const list = walk(body).find((n) => n.className === "assistant-list") as FakeNode;
    list.scrollHeight = 1_000;
    list.scrollTop = 200;
    field().value = "One?";
    await key("Enter");
    await settle();
    expect(list.scrollTop).toBe(200);
    list.scrollTop = 900;
    list.rect = { ...list.rect, top: 40 };
    drawnAt({ top: -160 });
    field().value = "Two?";
    await key("Enter");
    await settle();
    expect(list.scrollTop).toBe(700);
  });

  test("on a short screen the whole panel scrolls, and does the same", async () => {
    const reply = () => ({ ok: true, status: 200, body: answer() });
    const list = () => walk(body).find((n) => n.className === "assistant-list") as FakeNode;
    for (const inDialog of [false, true]) {
      closeAssistant();
      narrow = inDialog;
      const frame = () => tagged(body, inDialog ? "dialog" : "aside")[0] as FakeNode;
      const { field, key } = await panel([reply, reply], {}, ON, () => {
        frame().scrollHeight = 1_000;
        frame().rect = { ...frame().rect, top: 10, bottom: 110 };
        list().rect = { ...list().rect, bottom: 400 };
      });
      // It opens at the conversation's end.
      expect([inDialog, frame().scrollTop, list().scrollTop]).toEqual([inDialog, 290, 0]);
      list().scrollTop = 100;
      frame().scrollTop = 300;
      drawnAt({ top: 35 });
      // The conversation goes on below what is seen: the reader is further up.
      field().value = "One?";
      await key("Enter");
      await settle();
      expect([inDialog, frame().scrollTop, list().scrollTop]).toEqual([inDialog, 300, 100]);
      // At the field its end is in view: the new exchange is brought to the top.
      list().rect = { ...list().rect, bottom: 60 };
      field().value = "Two?";
      await key("Enter");
      await settle();
      expect([inDialog, frame().scrollTop, list().scrollTop]).toEqual([inDialog, 325, 100]);
    }
  });

  test("another provider since the panel opened: it says so, sends nothing, and then sends", async () => {
    const { asked, field, key } = await panel([() => ({ ok: true, status: 200, body: answer() })]);
    expect(body.textContent).toContain("Sent to Anthropic.");
    now = { ...ON, provider: "openai" };
    field().value = "Why?";
    await key("Enter");
    await settle();
    expect(asked).toEqual([]);
    expect(body.textContent).toContain("Sent to OpenAI.");
    expect(body.textContent).not.toContain("Sent to Anthropic.");
    const told = walk(body).find((n) => n.textContent.startsWith("Questions now go to OpenAI."));
    expect(told).toBeDefined();
    expect(field().value).toBe("Why?");
    expect(only(body, "button", "Ask")).toBeDefined();
    await key("Enter");
    await settle();
    expect(asked).toHaveLength(1);
    expect(body.textContent).not.toContain("Questions now go to");
  });

  test("turned off since the panel opened, or not known: nothing is sent, and it says why", async () => {
    const { asked, field, key } = await panel([]);
    field().value = "Why?";
    await field().fire("input");
    now = { ...ON, state: "off" };
    await key("Enter");
    await settle();
    expect(asked).toEqual([]);
    expect(body.textContent).toContain(
      "The assistant is off. An owner can turn it on in Settings.",
    );
    expect(tagged(body, "textarea")).toEqual([]);
    // What was being typed is there when it can be asked again.
    now = undefined;
    closeAssistant();
    const again = await panel([], {
      deps: {
        call: async () => asked.push(undefined as never),
        personNow: async () => person,
        announce: () => {},
        readAssistant: (() => {
          const says = [ON, null];
          return async () => says.shift() ?? null;
        })(),
      },
    });
    expect(again.field().value).toBe("Why?");
    await again.key("Enter");
    await settle();
    expect(asked).toEqual([]);
    expect(body.textContent).toContain("Home could not say whether the assistant can be asked.");
    expect(again.field().value).toBe("Why?");
  });

  test("a refusal says its words, and an ended conversation starts anew", async () => {
    const { asked, field, key } = await panel([
      () => ({ ok: true, status: 200, body: answer() }),
      () => ({
        ok: false,
        status: 404,
        error: {
          code: "not_found",
          reason: "conversation_gone",
          message: "This conversation has ended. Ask again to start a new one.",
        },
      }),
      () => ({ ok: true, status: 200, body: answer() }),
    ]);
    for (const question of ["One?", "Two?"]) {
      field().value = question;
      await key("Enter");
      await settle();
    }
    expect(body.textContent).toContain("This conversation has ended.");
    // Not answered: the question is still there to send again.
    expect(field().value).toBe("Two?");
    await key("Enter");
    await settle();
    expect(asked[2]?.opts.body).toEqual({ question: "Two?", about: RUN });
  });

  test("every way in is headed by the harness's name: the inspector, More and the menu", async () => {
    const looked: unknown[] = [];
    const deps = {
      call: async (id: string, opts: { params: { h: string } }) => {
        looked.push([id, opts.params.h]);
        return { ok: true, status: 200, body: { slug: "support-assistant" } };
      },
      readAssistant: async () => ON,
      personNow: async () => person,
      announce: () => {},
    };
    const item = `home/attention/att_${"0".repeat(26)}`;
    await readAssistant({ call: async () => ({ ok: true, body: ON }) });
    let opened: { ready: Promise<void> } | undefined;
    onAsk((opts: object) => {
      opened = openAssistant({ ...opts, deps });
    });
    const ways: [string, () => Promise<void>, string][] = [
      [
        "the inspector",
        async () => {
          const slot = askSlot(RUN) as FakeNode;
          await settle();
          await only(slot, "button", "Ask about this").click();
        },
        "About: run run_01jc0000000000000000000001 on support-assistant",
      ],
      [
        "More, on an inbox item",
        async () => {
          const bar = actionBar({ ref: item, label: "this", harness: HARNESS }) as FakeNode;
          await settle();
          await only(bar, "button", "Ask about this").click();
        },
        `About: inbox item att_${"0".repeat(26)} on support-assistant`,
      ],
      [
        "the menu, on a harness's page",
        async () => ask({ ref: refOfPage(`#/h/${HARNESS}`), question: "why" }),
        "About: support-assistant",
      ],
    ];
    for (const [way, comesIn, heading] of ways) {
      closeAssistant();
      await comesIn();
      await opened?.ready;
      expect([way, tagged(body, "h2")[0]?.textContent]).toEqual([way, heading]);
    }
    expect(looked).toEqual(Array(3).fill(["harnesses.get", HARNESS]));
  });

  test("words from the menu never replace a question being typed: they are offered beside it", async () => {
    for (const kept of ["open", "closed"]) {
      closeAssistant();
      session.held.clear();
      const first = await panel([]);
      first.field().value = "a long question I was still writing";
      await first.field().fire("input");
      if (kept === "closed") closeAssistant();
      const { field, asked } = await panel([], { question: "pause" });
      expect([kept, field().value]).toEqual([kept, "a long question I was still writing"]);
      expect(body.textContent).toContain("Replace it with “pause”?");
      expect(FakeNode.focused).toBe(field());
      await only(body, "button", "Keep mine").click();
      expect(field().value).toBe("a long question I was still writing");
      expect(body.textContent).not.toContain("Replace it with");
      openAssistant({ ref: RUN, question: "pause" });
      await only(body, "button", "Replace it").click();
      expect(field().value).toBe("pause");
      expect(asked).toEqual([]);
    }
  });

  test("words that come while the panel loads wait for it, and nobody's coming in closes it", async () => {
    let says = (_: unknown): void => undefined;
    const deps = {
      readAssistant: async () => ON,
      personNow: () =>
        new Promise((resolve) => {
          says = resolve;
        }),
    };
    const me = openAssistant({ ref: RUN, harnessName: "support-assistant", deps });
    openAssistant({ ref: RUN, question: "why is it slow" });
    keepAssistantFor(ANA);
    says(ANA);
    await me.ready;
    expect(tagged(body, "textarea")[0]?.value).toBe("why is it slow");
  });

  test("why nothing can be asked is written into a status that was there before", async () => {
    let answers = (_: unknown): void => undefined;
    const me = openAssistant({
      ref: RUN,
      harnessName: "support-assistant",
      deps: {
        readAssistant: () =>
          new Promise((resolve) => {
            answers = resolve;
          }),
        personNow: async () => person,
      },
    });
    const state = walk(body).find((n) => n.className === "assistant-state") as FakeNode;
    expect([state.attrs["role"], state.textContent]).toEqual(["status", ""]);
    answers({ ...ON, state: "off" });
    await me.ready;
    expect(state.isConnected).toBe(true);
    expect(state.textContent).toBe("The assistant is off. An owner can turn it on in Settings.");
  });

  test("someone else signed in meanwhile: the question is not sent, and the panel closes", async () => {
    const { asked, field, key } = await panel([]);
    field().value = "Why?";
    person = BEN;
    await key("Enter");
    await settle();
    expect(asked).toEqual([]);
    expect(tagged(body, "aside")).toEqual([]);
    // Open for one person, it stays for them and closes for anyone else, or nobody known.
    for (const [now, open] of [
      [BEN, 1],
      [ANA, 0],
      [null, 0],
    ] as const) {
      closeAssistant();
      await panel([]);
      keepAssistantFor(now);
      expect([now, tagged(body, "aside").length]).toEqual([now, open]);
    }
  });

  test("opened while Home does not say who is here, it stays, and is for who it says later", async () => {
    keepTranscript({
      principal: ANA,
      ref: RUN,
      conversation: null,
      turns: [{ question: "Mine?" }],
    });
    person = null;
    await panel([], { question: "pause" });
    expect(tagged(body, "aside")).toHaveLength(1);
    expect(body.textContent).not.toContain("Mine?");
    // Asked again meanwhile, with other words: they wait too.
    openAssistant({ ref: RUN, question: "why is it slow" });
    const before = FakeNode.focused;
    keepAssistantFor(ANA);
    await settle();
    expect(tagged(body, "aside")).toHaveLength(1);
    expect(body.textContent).toContain("Mine?");
    // The words it was opened with are in the field, and nobody was moved to it.
    expect(tagged(body, "textarea")[0]?.value).toBe("why is it slow");
    expect(FakeNode.focused).toBe(before);
    keepAssistantFor(BEN);
    expect(tagged(body, "aside")).toEqual([]);
    person = ANA;
  });

  test("Home does not say who is signed in: nothing kept is shown, and nothing is asked", async () => {
    keepTranscript({
      principal: ANA,
      ref: RUN,
      conversation: null,
      turns: [{ question: "Mine?" }],
    });
    person = null;
    await panel([]);
    expect(body.textContent).not.toContain("Mine?");
    expect(tagged(body, "textarea")).toEqual([]);
    person = ANA;
    closeAssistant();
    const { asked, field, key } = await panel([]);
    expect(body.textContent).toContain("Mine?");
    field().value = "Why?";
    person = null;
    await key("Enter");
    await settle();
    expect(asked).toEqual([]);
    expect(body.textContent).toContain("Home could not say who is signed in. Try again.");
    expect(field().value).toBe("Why?");
  });

  test("a suggestion that was taken is drawn as taken when the panel opens again", async () => {
    const pause = {
      operation: "controls.pause",
      params: { h: HARNESS },
      title: "Pause new work",
      details: [{ label: "Harness", text: "support-assistant" }],
      mayRun: true,
    };
    const turn = { question: "Pause it?", answer: answer({ suggestions: [pause] }) };
    keepTranscript({ principal: ANA, ref: RUN, conversation: null, turns: [turn] });
    readTranscript(RUN, ANA);
    const action = suggested(ANA, turn.answer, 0);
    action.start("act-1");
    action.end("act-1", "made", "Done");
    reload();
    await panel([]);
    expect(only(body, "button", "Pause new work").attrs["aria-disabled"]).toBe("true");
    expect(walk(body).find((n) => n.className === "suggestion-status")?.textContent).toBe("Done");
  });

  test("a question from the command menu waits in the field, and is not sent", async () => {
    const { asked, field } = await panel([], { question: "why is it slow" });
    await settle();
    expect(field().value).toBe("why is it slow");
    expect(asked).toEqual([]);
  });

  test("each state that answers nobody says what helps, and has no field", async () => {
    for (const [state, words] of [
      ["off", "The assistant is off. An owner can turn it on in Settings."],
      ["no-model", "Connect a model provider to use the assistant."],
      ["provider-changed", "Home's model provider changed."],
    ] as const) {
      closeAssistant();
      await panel([], {}, { state, mayAsk: true, note: "" });
      expect(body.textContent).toContain(words);
      expect(tagged(body, "textarea")).toEqual([]);
    }
  });

  test("Escape and the inspector close it; focus goes back to what opened it", async () => {
    const opener = body.appendChild(new FakeNode("button"));
    await panel([], { opener });
    const aside = walk(body).find((n) => n.tag === "aside") as FakeNode;
    await aside.fire("keydown", { key: "Escape" });
    expect(tagged(body, "aside")).toEqual([]);
    expect(FakeNode.focused).toBe(opener);
    await panel([], { opener });
    // The inspector takes the place beside the page.
    const release = takeSide("inspector", () => {});
    expect(tagged(body, "aside")).toEqual([]);
    release();
  });

  test("on a narrow screen it is a dialog of its own", async () => {
    narrow = true;
    await panel([]);
    expect(tagged(body, "aside")).toEqual([]);
    expect(tagged(body, "dialog")).toHaveLength(1);
    expect(only(body, "button", "Close")).toBeDefined();
  });
});

describe("what a tab keeps", () => {
  test("one conversation, about one object, under one key; gone on sign-out", async () => {
    const { field, key } = await panel([() => ({ ok: true, status: 200, body: answer() })]);
    field().value = "Why?";
    await key("Enter");
    await settle();
    expect([...session.held.keys()]).toEqual([TRANSCRIPT]);
    closeAssistant();
    body.replaceChildren();
    await panel([]);
    expect(body.textContent).toContain("Why?");
    expect(body.textContent).toContain("It failed.");
    expect(readTranscript(`home/harness/${HARNESS}`, ANA)).toEqual({
      principal: ANA,
      ref: `home/harness/${HARNESS}`,
      conversation: null,
      turns: [],
    });
    session.held.set(QUESTION_DRAFT, "half a question");
    clearTranscript();
    expect([...session.held.keys()]).toEqual([]);
  });

  test("what an action came to is kept with its conversation, for its person, and for nobody else", () => {
    const one = { question: "One?", answer: answer() };
    const two = { question: "Two?", answer: answer({ turn: 2 }) };
    const mine = { principal: ANA, ref: RUN, conversation: "cnv_01jc0000000000000000000001" };
    const stored = () => session.held.get(TRANSCRIPT);
    const now = (turn = one, i = 0, who = ANA) => suggested(who, turn.answer, i).now();
    const started = () => {
      clearTranscript();
      keepTranscript({ ...mine, turns: [one] });
      readTranscript(RUN, ANA);
      const action = suggested(ANA, one.answer, 0);
      action.start("act-1");
      return action;
    };
    // Asked on from a copy read before the action ended: it says what it came to all the same.
    const action = started();
    const copy = readTranscript(RUN, ANA);
    action.end("act-1", "made", "Done");
    copy.turns.push(two);
    keepTranscript(copy);
    const done = { key: "act-1", state: "made", words: "Done" };
    expect([now(), now(one, 1), now(two), now(one, 0, BEN)]).toEqual([done, null, null, null]);
    expect(readTranscript(RUN, ANA).turns).toEqual([one, two]);
    reload();
    readTranscript(RUN, ANA);
    expect(now()).toEqual(done);

    // Sent, and the page loaded again before an answer: sent, and not known what came of it.
    started();
    reload();
    readTranscript(RUN, ANA);
    expect(now()).toEqual({
      key: "act-1",
      state: "unheard",
      words: "Sent. What came of it is not known here.",
    });

    // Someone else's now, a conversation about another object, or none: nothing is written.
    for (const next of [
      () => {
        forgetOthers(BEN);
        expect(now()).toBeNull();
        keepTranscript({ ...mine, principal: BEN, turns: [two] });
        readTranscript(RUN, BEN);
      },
      () => keepTranscript({ ...mine, ref: `home/harness/${HARNESS}`, turns: [two] }),
      () => clearTranscript(),
    ]) {
      const late = started();
      next();
      const before = stored();
      late.end("act-1", "made", "Done");
      expect(stored()).toBe(before);
      expect(before ?? "").not.toContain("act-1");
      expect([now(), now(one, 0, BEN)]).toEqual([null, null]);
    }
  });

  test("a tab that can keep nothing still offers no action twice", () => {
    session.setItem = () => {
      throw new Error("full");
    };
    keepTranscript({ principal: ANA, ref: RUN, conversation: null, turns: [] });
    readTranscript(RUN, ANA);
    const action = suggested(ANA, answer(), 0);
    action.start("act-1");
    action.end("act-1", "made", "Done");
    expect(suggested(ANA, answer(), 0).now()).toMatchObject({ state: "made" });
  });

  test("so does the panel: a suggestion taken there, and answered once it is closed", async () => {
    const pause = {
      operation: "controls.pause",
      params: { h: HARNESS },
      title: "Pause new work",
      details: [{ label: "Harness", text: "support-assistant" }],
      mayRun: true,
    };
    const turn = { question: "Pause it?", answer: answer({ suggestions: [pause] }) };
    const mine = { principal: ANA, ref: RUN, conversation: "cnv_01jc0000000000000000000001" };
    keepTranscript({ ...mine, turns: [turn] });
    let ends = (_: Response): void => undefined;
    g["fetch"] = async (url: string) => {
      if (url === "/api/v1") {
        return Response.json({
          operations: [
            {
              id: "controls.pause",
              method: "POST",
              path: "/api/v1/harnesses/{h}/controls/pause",
              permission: "h.control",
            },
          ],
        });
      }
      return await new Promise<Response>((resolve) => {
        ends = resolve;
      });
    };
    await panel([]);
    await only(body, "button", "Pause new work").click();
    const confirm = tagged(body, "dialog").at(-1) as FakeNode;
    await only(confirm, "button", "Pause new work").click();
    for (let i = 0; i < 5; i += 1) await settle();
    const taken = () => suggested(ANA, turn.answer, 0).now()?.words;
    expect(taken()).toBe("Sending…");
    const closed = walk(body).find((n) => n.className === "suggestion-status");
    closeAssistant();
    // Questions asked in the panel that opened after it, before the action ends and after.
    const later = [2, 3].map((n) => ({ question: `And ${n}?`, answer: answer({ turn: n }) }));
    const { field, key } = await panel(
      later.map((one) => () => ({ ok: true, status: 200, body: one.answer })),
    );
    const ask = async (question = "") => {
      field().value = question;
      await key("Enter");
      await settle();
    };
    await ask(later[0]?.question);
    expect(taken()).toBe("Sending…");
    const button = only(body, "button", "Pause new work");
    const status = () => walk(body).find((n) => n.className === "suggestion-status")?.textContent;
    expect([status(), button.attrs["aria-disabled"]]).toEqual(["Sending…", "true"]);
    button.focus();
    ends(Response.json({ receipt: { state: "succeeded" } }));
    for (let i = 0; i < 50 && taken() === "Sending…"; i += 1) await settle();
    expect(taken()).toBe("Done");
    // The panel that is open says so too, on the card it had drawn; the closed one is done.
    expect(closed?.textContent).toBe("Sending…");
    expect([status(), button.attrs["aria-disabled"]]).toEqual(["Done", "true"]);
    expect(FakeNode.focused).toBe(button);
    expect(readTranscript(RUN, ANA).turns[1]).toEqual(later[0]);
    await ask(later[1]?.question);
    expect(readTranscript(RUN, ANA).turns.slice(1)).toEqual(later);
    expect(taken()).toBe("Done");
    g["fetch"] = saved["fetch"];
  });

  test("a damaged entry is a new conversation, and a full one keeps its newest", () => {
    session.held.set(TRANSCRIPT, "{not json");
    expect(readTranscript(RUN, ANA).turns).toEqual([]);
    const turns = Array.from({ length: 30 }, (_, i) => ({ question: String(i) }));
    keepTranscript({ principal: ANA, ref: RUN, conversation: null, turns });
    expect(readTranscript(RUN, ANA).turns.map((t: { question: string }) => t.question)).toEqual(
      turns.slice(10).map((t) => t.question),
    );
  });
});

describe("where it is offered", () => {
  test("an object of a harness, the harness, an inbox item about one; nothing else", () => {
    expect(askableRef(RUN)).toBe(RUN);
    expect(askableRef(`home/harness/${HARNESS}`)).toBe(`home/harness/${HARNESS}`);
    const item = `home/attention/att_${"0".repeat(26)}`;
    expect(askableRef(item)).toBeNull();
    expect(askableRef(item, HARNESS)).toBe(item);
    expect(askableRef("home/principal/prn_1", HARNESS)).toBeNull();
    expect(askableRef("run_1")).toBeNull();
    // A kind Home has no first look at: a command, an execution, a rule.
    for (const kind of ["cmd", "exec", "rule"]) {
      expect(askableRef(`${HARNESS}/${kind}/x_1`)).toBeNull();
    }
    expect(refOfPage(`#/h/${HARNESS}/work/runs`)).toBe(`home/harness/${HARNESS}`);
    expect(refOfPage(`#/h/${HARNESS}?inspect=${encodeURIComponent(RUN)}`)).toBe(RUN);
    expect(refOfPage("#/home/needs-you")).toBeNull();
  });

  test("the kinds it is offered for are the ones Home has a first look at", async () => {
    const at = new URL("../../hangar-server/src/assistant/scope.ts", import.meta.url).href;
    const { FIRST_READS } = (await import(at)) as { FIRST_READS: Record<string, unknown> };
    expect([...ASKABLE_KINDS].sort()).toEqual(Object.keys(FIRST_READS).sort());
  });

  test("only to someone who may ask, and never before a release has it", async () => {
    expect(offersAssistant(null)).toBe(false);
    expect(offersAssistant({ ...ON, state: "unavailable" })).toBe(false);
    expect(offersAssistant({ ...ON, mayAsk: false })).toBe(false);
    expect(offersAssistant({ ...ON, state: "off" })).toBe(true);
    const asked: unknown[] = [];
    onAsk((opts: unknown) => asked.push(opts));
    const bar = async (status: unknown, ref = RUN, harness?: string) => {
      await readAssistant({ call: async () => ({ ok: true, body: status }) });
      const node = actionBar({ ref, label: "this run", harness }) as FakeNode;
      await settle();
      return node;
    };
    expect((await bar({ ...ON, state: "unavailable" })).textContent).not.toContain(
      "Ask about this",
    );
    expect((await bar({ ...ON, mayAsk: false })).textContent).not.toContain("Ask about this");
    const item = `home/attention/att_${"0".repeat(26)}`;
    expect((await bar(ON, item)).textContent).not.toContain("Ask about this");
    expect((await bar(ON, item, HARNESS)).textContent).toContain("Ask about this");
    await only(await bar(ON), "button", "Ask about this").click();
    expect(asked).toMatchObject([{ ref: RUN }]);
  });

  test("in the command menu: last, unconfirmed, and only where the page shows an object", () => {
    const actions = [
      {
        id: "ask",
        label: "Ask the assistant: “x”",
        route: "assistant.ask",
        operation: "assistant.ask",
        confirm: false,
      },
      {
        id: "pause:h",
        label: "Pause",
        route: "controls.pause",
        operation: "controls.pause",
        confirm: false,
      },
    ];
    expect(omniRows({ actions }).map((r: { id: string }) => r.id)).toEqual(["pause:h"]);
    const rows = omniRows({ actions }, RUN) as { id: string; kind: string; confirm: boolean }[];
    expect(rows.map((r) => [r.id, r.kind, r.confirm])).toEqual([
      ["pause:h", "action", true],
      ["ask", "ask", false],
    ]);
  });
});

describe("Settings", () => {
  const off = { ...ON, state: "off", caps: { dailyCapUsd: 1, dailyCapAnswers: 20 } };
  /** The card, with an API that keeps what it was sent and then answers `next`. */
  function settings(status: unknown, manages: boolean, next: unknown = ON, ok = true) {
    const sent: unknown[] = [];
    const card = assistantCard(status, manages, {
      createAction: (id: string, { body }: { body: unknown }) => ({
        run: async () => {
          sent.push([id, body]);
          return ok
            ? { ok: true, status: 200, body: { receipt: { state: "succeeded" } } }
            : {
                ok: false,
                status: 409,
                error: { message: "Home's model provider is another one now." },
              };
        },
      }),
      readAssistant: async () => next,
    }) as FakeNode;
    return { sent, card };
  }

  test("turning it on sends the provider the card names, and the card then says it is on", async () => {
    const { sent, card } = settings(off, true, { ...ON, caps: off.caps });
    expect(card.textContent).toContain(
      "Questions and the records shown with them are sent to Anthropic. Nothing is sent to CrewHaus.",
    );
    expect(tagged(card, "input")).toEqual([]);
    await only(card, "button", "Turn the assistant on").click();
    await settle();
    expect(sent).toEqual([["assistant.settings.set", { enabled: true, provider: "anthropic" }]]);
    expect(card.textContent).toContain("The assistant is on.");
    expect(card.textContent).toContain("Saved.");
    const [usd, answers] = tagged(card, "input");
    (usd as FakeNode).value = "2.5";
    (answers as FakeNode).value = "9";
    await (walk(card).find((n) => n.tag === "form") as FakeNode).fire("submit");
    await settle();
    expect(sent[1]).toEqual(["assistant.settings.set", { dailyCapUsd: 2.5, dailyCapAnswers: 9 }]);
    await only(card, "button", "Turn the assistant off").click();
    await settle();
    expect(sent[2]).toEqual(["assistant.settings.set", { enabled: false }]);
  });

  test("a refusal says why, and nothing is said to be on", async () => {
    const { card } = settings(off, true, { ...off, provider: "openai" }, false);
    await only(card, "button", "Turn the assistant on").click();
    await settle();
    expect(card.textContent).toContain("Home's model provider is another one now.");
    expect(card.textContent).toContain("are sent to OpenAI.");
    expect(card.textContent).not.toContain("The assistant is on.");
  });

  test("limits that are refused stay as they were typed, and an empty one is never sent", async () => {
    const on = { ...ON, caps: off.caps };
    const { card } = settings(on, true, on, false);
    const [usd, answers] = tagged(card, "input") as [FakeNode, FakeNode];
    // The browser names an empty field before anything is sent.
    expect([usd.attrs["required"], answers.attrs["required"]]).toEqual(["", ""]);
    usd.value = "2.5";
    answers.value = "45";
    await (walk(card).find((n) => n.tag === "form") as FakeNode).fire("submit");
    await settle();
    expect(tagged(card, "input").map((n) => n.value)).toEqual(["2.5", "45"]);
    expect(card.textContent).toContain("Home's model provider is another one now.");
    expect(only(card, "button", "Save limits").disabled).toBe(false);
    expect(tagged(card, "label").map((n) => n.textContent)).toEqual([
      "Daily limit for each member (US dollars)",
      "Daily limit for each member, in answers, when the cost is unknown",
    ]);
  });

  test("who can turn it on is told to, and is not sent to an owner; it is a section of the page", () => {
    expect(tagged(settings(off, true).card, "h2").map((n) => n.textContent)).toEqual(["Assistant"]);
    expect(settings(off, true).card.textContent).toContain("The assistant is off.");
    expect(settings(off, true).card.textContent).not.toContain("An owner can");
    const changed = settings({ ...off, state: "provider-changed" }, true).card.textContent;
    expect(changed).toContain(
      "Home's model provider changed. Turn the assistant on again to use it.",
    );
  });

  test("everyone else reads its state, with nothing to press", () => {
    const { card } = settings(off, false);
    expect(card.textContent).toContain(
      "The assistant is off. An owner can turn it on in Settings.",
    );
    expect(tagged(card, "button")).toEqual([]);
  });
});

describe("the words", () => {
  test("a cost is about an amount or unknown, never $0", () => {
    expect(costWords(12_000)).toBe("about $0.01");
    expect(costWords(1_234_000)).toBe("about $1.23");
    expect(costWords(400)).toBe("less than $0.01");
    expect(costWords(0)).toBe("less than $0.01");
    expect(costWords(null)).toBe("cost unknown");
    expect(costWords(undefined)).toBe("cost unknown");
  });

  test("headings, counts, reasons and who may", () => {
    expect(aboutHeading(`home/harness/${HARNESS}`, "alpha")).toBe("About: alpha");
    expect(aboutHeading(RUN)).toBe("About: run run_01jc0000000000000000000001");
    expect(usedWords(answer({ used: [] }))).toBe("Used 0 items");
    expect(withheldWords("too-large")).toBe("too large to include");
    expect(withheldWords("constructor")).toBe("withheld");
    expect(needsWords("owner")).toBe("Needs an owner");
    expect(stateWords(ON)).toBeNull();
    expect(providerWords("a-new-one")).toBe("a-new-one");
    expect(footerWords({})).toBe(
      "Sent to Home's model provider. Not saved after you close this tab.",
    );
  });
});

describe("the request", () => {
  test("a call that is stopped answers so, and does not say Home is out of reach", async () => {
    const operations = [{ id: "assistant.ask", method: "POST", path: "/api/v1/assistant/turns" }];
    const stop = new AbortController();
    const fetchImpl = async (url: string, init: { signal?: AbortSignal }) => {
      if (url === "/api/v1") return Response.json({ operations });
      expect(init.signal).toBe(stop.signal);
      stop.abort();
      throw new DOMException("stopped", "AbortError");
    };
    expect(await call("assistant.ask", { body: {}, signal: stop.signal }, fetchImpl)).toEqual({
      ok: false,
      status: 0,
      error: { code: "stopped", message: "Stopped." },
    });
  });
});
