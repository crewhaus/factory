/**
 * Settings › Notifications: both cards render from the one poll payload; a reader who
 * cannot change Home's rules sees Home's card with every control disabled and no Save; a
 * sink that cannot reach the person is disabled with its reason in words; and Save sends
 * the person's own preferences under `mine`, never Home's block. This computer's box shows
 * what applies now; a test is offered and reported in words; what quiet hours hold is
 * listed apart from what was not sent; clearing your list empties it and the badge at once,
 * and keeps focus, the status line and every unsaved choice; each change to this computer's
 * box is sent, measured against what Home has stored; and Home's webhook URL is sent only
 * when it was edited. Built by `createElement` only.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
// @ts-expect-error — hand-written browser JS
import { notifications } from "../assets/js/notify.js";
// @ts-expect-error — hand-written browser JS
import { resetDiscovery } from "../assets/js/v1.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { notificationCards } from "../assets/js/views/settings.js";

const SOURCE = readFileSync(
  join(import.meta.dir, "..", "assets", "js", "views", "settings.js"),
  "utf8",
);

class FakeNode {
  tag: string;
  className = "";
  ownText = "";
  children: FakeNode[] = [];
  attrs: Record<string, string> = {};
  listeners: Record<string, Array<(event: unknown) => unknown>> = {};
  parentNode: FakeNode | null = null;
  checked = false;
  disabled = false;
  value = "";
  placeholder = "";
  id = "";
  hidden = false;
  constructor(tag: string) {
    this.tag = tag;
  }
  get textContent(): string {
    return this.ownText + this.children.map((c) => c.textContent).join("");
  }
  set textContent(value: string) {
    this.children.length = 0;
    this.ownText = value;
  }
  get firstChild(): FakeNode | null {
    return this.children[0] ?? null;
  }
  get classList() {
    return { add: (): void => undefined, remove: (): void => undefined };
  }
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
    if (name === "value") this.value = value;
    if (name === "placeholder") this.placeholder = value;
  }
  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }
  addEventListener(name: string, fn: (event: unknown) => unknown): void {
    this.listeners[name] = [...(this.listeners[name] ?? []), fn];
  }
  appendChild<T extends FakeNode>(child: T): T {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child: FakeNode): void {
    this.children.splice(this.children.indexOf(child), 1);
  }
  replaceChildren(...nodes: FakeNode[]): void {
    this.children.length = 0;
    this.ownText = "";
    for (const node of nodes) this.appendChild(node);
  }
  focus(): void {
    focused = this;
  }
  all(): FakeNode[] {
    return this.children.flatMap((child) => [child, ...child.all()]);
  }
  async fire(name: string): Promise<void> {
    const event = { currentTarget: this, preventDefault: (): void => undefined };
    await Promise.all((this.listeners[name] ?? []).map((fn) => fn(event)));
  }
}

let focused: FakeNode | null = null;

const fakeDocument = {
  createElement: (tag: string) => new FakeNode(tag),
  createTextNode: (value: string) => {
    const node = new FakeNode("#text");
    node.ownText = value;
    return node;
  },
};

const OWNER_ONLY = "This computer: only the owner of the machine running Home";

function payload(over: Record<string, unknown> = {}) {
  return {
    rules: [
      { kind: "approval-parked", enabled: true, sinks: ["in-app"], mutedGroups: [] },
      { kind: "crash-looping", enabled: false, sinks: ["in-app"], mutedGroups: [] },
    ],
    quietHours: { enabled: false, startHour: 22, endHour: 7, utcOffsetMinutes: 0 },
    mutedGroups: [],
    webhookUrl: null,
    webhookSet: true,
    sinkAvailability: [
      { sink: "in-app", available: true, reason: null },
      { sink: "os", available: false, reason: OWNER_ONLY },
      { sink: "webhook", available: true, reason: null },
      { sink: "email", available: false, reason: "add your email address first" },
      { sink: "slack", available: false, reason: "Connect Slack in Home first" },
    ],
    delivered: [],
    suppressed: [],
    inApp: [],
    badge: 0,
    mine: {},
    you: { manage: false, owner: false },
    service: { present: true, state: "running", note: "", verb: null },
    cliTwin: "crewhaus notify status",
    ...over,
  };
}

const FLEET = { harnesses: [{ id: "hrn_00000000000000a1", specName: "alpha" }] };

describe("Settings › Notifications, rendered", () => {
  const g = globalThis as Record<string, unknown>;
  const saved = { document: g["document"], Node: g["Node"], fetch: g["fetch"] };
  const sent: Array<{ url: string; method: string; body: unknown }> = [];
  /** A test's own answer to a call on `/api/notifications`, before the usual ones. */
  let answer:
    | ((call: { path: string; method: string; body: unknown }) => Promise<Response> | undefined)
    | undefined;
  afterEach(() => {
    answer = undefined;
  });
  beforeAll(() => {
    g["document"] = fakeDocument;
    g["Node"] = FakeNode;
    g["fetch"] = async (url: string, init: RequestInit = {}) => {
      sent.push({
        url: String(url),
        method: String(init.method ?? "GET"),
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });
      const at = String(url);
      const own = at.includes("/api/notifications")
        ? answer?.({ path: at, method: String(init.method ?? "GET"), body: sent.at(-1)?.body })
        : undefined;
      if (own !== undefined) return await own;
      if (at.includes("twin-notes")) return Response.json({ notes: {} });
      if (at === "/api/v1") {
        return Response.json({
          operations: [
            {
              id: "notifications.test",
              method: "POST",
              path: "/api/v1/me/notifications/test",
              idempotency: "required",
            },
          ],
        });
      }
      if (at.includes("/api/v1/me/notifications/test")) {
        return Response.json({ sink: "in-app", sent: true });
      }
      return Response.json(at.includes("/clear") ? { ok: true, badge: 0 } : payload());
    };
  });
  afterAll(() => {
    resetDiscovery();
    g["document"] = saved.document;
    g["Node"] = saved.Node;
    g["fetch"] = saved.fetch;
  });

  const render = (state: unknown) => {
    const [yours, homes] = notificationCards(state, { groups: [] }, FLEET, () => undefined) as [
      FakeNode,
      FakeNode,
    ];
    return { yours, homes };
  };
  const withTag = (node: FakeNode, tag: string) => node.all().filter((n) => n.tag === tag);
  const button = (node: FakeNode, words: string) =>
    withTag(node, "button").find((b) => b.textContent === words);

  test("both cards render from one poll payload, yours first", () => {
    const { yours, homes } = render(payload());
    expect(withTag(yours, "h3")[0]?.textContent).toBe("Your notifications");
    expect(withTag(homes, "h3")[0]?.textContent).toBe("Home's notifications");
    expect(withTag(yours, "legend").map((n) => n.textContent)).toEqual([
      "Tell me right away when",
      "A decision needs me",
      "Something breaks",
      "Daily summary",
      "Quiet hours",
      "Days they start on (none ticked: every day)",
      "Where",
    ]);
    // A new summary is set in this browser's own time zone.
    const zone = withTag(yours, "input").find(
      (n) => n.attrs["aria-label"] === "Daily summary time zone",
    );
    expect(zone?.value).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
    // Every input has a name: its own label, or the label it sits in.
    for (const input of [...withTag(yours, "input"), ...withTag(yours, "select")]) {
      const named =
        typeof input.attrs["aria-label"] === "string" || input.parentNode?.tag === "label";
      expect(named).toBe(true);
    }
  });

  test("a reader who cannot change Home's rules sees them disabled, with no Save", () => {
    const { homes } = render(payload());
    const inputs = withTag(homes, "input");
    expect(inputs.length).toBeGreaterThan(0);
    expect(inputs.every((n) => n.disabled)).toBe(true);
    expect(button(homes, "Save rules")).toBeUndefined();
    expect(homes.textContent).toContain("Only whoever manages Home's settings changes these.");
    const managed = render(payload({ you: { manage: true, owner: true } })).homes;
    expect(withTag(managed, "input").some((n) => n.disabled)).toBe(false);
    expect(button(managed, "Save rules")).toBeDefined();
  });

  test("a sink that cannot reach you is disabled, with its reason in words", () => {
    const { yours } = render(payload());
    const computer = withTag(yours, "label").find((n) => n.textContent.includes("This computer"));
    const box = computer?.children.find((n) => n.tag === "input");
    expect(box?.disabled).toBe(true);
    expect(computer?.parentNode?.textContent).toContain(OWNER_ONLY);
    expect(yours.textContent).toContain("Connect Slack in Home first");
    // A test notice is offered only where one can go.
    const where = withTag(yours, "select").find(
      (n) => n.attrs["aria-label"] === "Where to send a test notice",
    );
    expect(where?.children.map((o) => o.textContent)).toEqual([
      "In Home",
      "Home's webhook (shared)",
    ]);
    expect(where?.children.map((o) => o.attrs["value"])).toEqual(["in-app", "webhook"]);
  });

  test("Save sends your own preferences under mine, and nothing of Home's", async () => {
    const { yours } = render(payload({ mine: { mutedGroups: ["ops"] } }));
    const crash = withTag(yours, "label").find((n) =>
      n.textContent.includes("a daemon is crash-looping"),
    );
    const box = crash?.children.find((n) => n.tag === "input") as FakeNode;
    box.checked = true;
    sent.length = 0;
    await button(yours, "Save my notifications")?.fire("click");
    const put = sent.find((s) => s.method === "PUT");
    expect(put?.url).toContain("/api/notifications");
    const body = put?.body as { mine: Record<string, unknown> };
    expect(Object.keys(body)).toEqual(["mine"]);
    expect(body.mine["rules"]).toEqual([{ kind: "crash-looping", enabled: true }]);
    expect(body.mine["mutedGroups"]).toEqual(["ops"]);
    expect(body.mine["harnesses"]).toEqual({});
    // Not the owner: this computer is not asked about at all.
    expect(Object.keys(body.mine["sinks"] as object)).toEqual(["email", "slack"]);
  });

  test("this computer's box shows what applies now: your choice, else Home's rules", async () => {
    const osRules = [
      { kind: "approval-parked", enabled: true, sinks: ["in-app", "os"], mutedGroups: [] },
    ];
    const asOwner = (mine: Record<string, unknown>) =>
      render(
        payload({
          rules: osRules,
          you: { manage: true, owner: true },
          mine,
          sinkAvailability: [
            { sink: "in-app", available: true, reason: null },
            { sink: "os", available: true, reason: null },
          ],
        }),
      ).yours;
    const boxOf = (card: FakeNode) =>
      withTag(card, "label")
        .find((n) => n.textContent.includes("This computer"))
        ?.children.find((n) => n.tag === "input") as FakeNode;
    expect(boxOf(asOwner({})).checked).toBe(true);
    expect(boxOf(asOwner({ sinks: { os: false } })).checked).toBe(false);
    // Unticking it says no, for you, even where Home's rule names it.
    const card = asOwner({});
    boxOf(card).checked = false;
    sent.length = 0;
    await button(card, "Save my notifications")?.fire("click");
    const body = sent.find((s) => s.method === "PUT")?.body as {
      mine: { sinks: Record<string, unknown> };
    };
    expect(body.mine.sinks["os"]).toBe(false);
    // Left as Home has it, nothing is said, so Home's later changes still reach you.
    const unchanged = asOwner({});
    sent.length = 0;
    await button(unchanged, "Save my notifications")?.fire("click");
    const kept = sent.find((s) => s.method === "PUT")?.body as {
      mine: { sinks: Record<string, unknown> };
    };
    expect(Object.hasOwn(kept.mine.sinks, "os")).toBe(false);
  });

  /** This computer's box on a card. */
  const osBoxOf = (card: FakeNode) =>
    withTag(card, "label")
      .find((n) => n.textContent.includes("This computer"))
      ?.children.find((n) => n.tag === "input") as FakeNode;

  /** An owner's card over a mock Home that stores what is saved and answers with it. */
  const ownersCard = (homeNamesOs: boolean, osAvailable = true) => {
    const mine: Record<string, unknown> & { sinks: Record<string, unknown> } = { sinks: {} };
    const rules = [
      {
        kind: "approval-parked",
        enabled: true,
        sinks: homeNamesOs ? ["in-app", "os"] : ["in-app"],
        mutedGroups: [],
      },
      { kind: "crash-looping", enabled: false, sinks: ["in-app"], mutedGroups: [] },
    ];
    const view = () =>
      payload({
        rules,
        you: { manage: true, owner: true },
        mine: structuredClone(mine),
        sinkAvailability: [
          { sink: "in-app", available: true, reason: null },
          { sink: "os", available: osAvailable, reason: osAvailable ? null : "no OS notifier" },
        ],
      });
    const saves: Array<Record<string, unknown>> = [];
    /** Runs while a save is on its way. */
    const during: Array<() => void> = [];
    answer = ({ method, body }) => {
      if (method !== "PUT") return undefined;
      const given = (body as { mine: typeof mine }).mine;
      saves.push(given);
      const { sinks, ...rest } = given;
      Object.assign(mine, rest);
      Object.assign(mine.sinks, sinks);
      during.shift()?.();
      return Promise.resolve(Response.json(view()));
    };
    const { yours } = render(view());
    const save = () => button(yours, "Save my notifications")?.fire("click");
    const osSent = () =>
      saves.map(({ sinks }) => {
        const said = (sinks ?? {}) as Record<string, unknown>;
        return Object.hasOwn(said, "os") ? said["os"] : "nothing";
      });
    return { yours, box: osBoxOf(yours), save, saves, osSent, during, rules, mine };
  };

  test("each change to this computer's box is sent, in one visit and with no reload", async () => {
    for (const [homeNamesOs, clicks] of [
      [false, [true, false]],
      [true, [false, true]],
    ] as const) {
      const { box, save, osSent } = ownersCard(homeNamesOs);
      expect(box.checked).toBe(homeNamesOs);
      for (const checked of clicks) {
        box.checked = checked;
        await save();
        expect(box.checked).toBe(checked);
      }
      expect([homeNamesOs, osSent()]).toEqual([homeNamesOs, [...clicks]]);
      // Saved again with nothing changed, it says nothing.
      await save();
      expect(osSent().at(-1)).toBe("nothing");
    }
  });

  test("a box nobody touched, or one this computer cannot use, is never sent", async () => {
    for (const homeNamesOs of [false, true]) {
      const untouched = ownersCard(homeNamesOs);
      await untouched.save();
      await untouched.save();
      expect(untouched.osSent()).toEqual(["nothing", "nothing"]);
      const disabled = ownersCard(homeNamesOs, false);
      expect([disabled.box.disabled, disabled.box.checked]).toEqual([true, false]);
      await disabled.save();
      expect(disabled.osSent()).toEqual(["nothing"]);
      expect(disabled.box.checked).toBe(false);
    }
  });

  test("after a save a box shows what is stored, unless it was changed meanwhile", async () => {
    const card = ownersCard(false);
    const crash = withTag(card.yours, "label")
      .find((n) => n.textContent.includes("a daemon is crash-looping"))
      ?.children.find((n) => n.tag === "input") as FakeNode;
    // Another manager's change to Home's rules arrives with the answer: both boxes follow it.
    card.during.push(() => {
      card.rules.push({
        kind: "exit-30",
        enabled: true,
        sinks: ["in-app", "os"],
        mutedGroups: [],
      });
      (card.rules[1] as { enabled: boolean }).enabled = true;
    });
    await card.save();
    expect([card.box.checked, crash.checked]).toEqual([true, true]);
    // A box that moved by itself is said in the status line, not only shown.
    expect(card.yours.textContent).toContain(
      "Your notifications are saved. Home's rules changed meanwhile, so some boxes above changed too.",
    );
    // Changed while the save was on its way, a box keeps the person's newer choice, and the
    // next save sends it.
    card.box.checked = false;
    card.during.push(() => {
      card.box.checked = true;
      crash.checked = false;
    });
    await card.save();
    expect([card.osSent().at(-1), card.box.checked, crash.checked]).toEqual([false, true, false]);
    await card.save();
    expect(card.yours.textContent).not.toContain("changed meanwhile");
    expect(card.osSent().at(-1)).toBe(true);
    expect(card.saves.at(-1)?.["rules"]).toEqual([{ kind: "crash-looping", enabled: false }]);
  });

  /** A rule's box on the person's own card, and on Home's card its box for a sink. */
  const ruleBoxOf = (card: FakeNode, words: string) =>
    withTag(card, "label")
      .find((n) => n.textContent.includes(words))
      ?.children.find((n) => n.tag === "input") as FakeNode;
  const homeBoxOf = (card: FakeNode, label: string) =>
    withTag(card, "input").find((n) => n.attrs["aria-label"] === label) as FakeNode;

  test("confirming an address shows what is stored now, and leaves the person's choices alone", async () => {
    for (const touched of [false, true]) {
      const card = ownersCard(false);
      // Set from another window since this card was drawn; the confirming answer says so.
      const fields = { ...card.mine, sinks: { email: ["sam", "example.test"].join("@") } };
      const { yours } = render(
        payload({
          rules: card.rules,
          you: { manage: true, owner: true },
          mine: { ...fields, emailConfirmed: false },
          sinkAvailability: [{ sink: "os", available: true, reason: null }],
        }),
      );
      const [box, crash] = [osBoxOf(yours), ruleBoxOf(yours, "a daemon is crash-looping")];
      const approval = ruleBoxOf(yours, "an approval is parked");
      if (touched) approval.checked = false;
      card.during.push(() => {
        card.mine.sinks["os"] = true;
        (card.rules[1] as { enabled: boolean }).enabled = true;
      });
      await button(yours, "Confirm address")?.fire("click");
      expect(card.saves.at(-1)).toHaveProperty("emailCode");
      expect([box.checked, crash.checked, approval.checked]).toEqual([true, true, !touched]);
      expect(yours.textContent).toContain("Your address is confirmed. Home's rules changed");
      // Saved then, the boxes nobody touched say nothing.
      await button(yours, "Save my notifications")?.fire("click");
      expect(card.osSent().at(-1)).toBe("nothing");
      expect(card.saves.at(-1)?.["rules"]).toEqual(
        touched ? [{ kind: "approval-parked", enabled: false }] : [],
      );
      expect(yours.textContent).toContain("Your notifications are saved.");
    }
  });

  test("Home's rules saved below reach your boxes at once, but not one you changed", async () => {
    for (const on of [true, false]) {
      // Home's rule for a crash loop, and this computer on it, turned the other way.
      const state = {
        rules: [
          { kind: "approval-parked", enabled: false, sinks: ["in-app"], mutedGroups: [] },
          {
            kind: "crash-looping",
            enabled: !on,
            sinks: on ? ["in-app"] : ["in-app", "os"],
            mutedGroups: [],
          },
        ],
        mine: { sinks: {} as Record<string, unknown> },
      };
      const view = () =>
        payload({
          ...structuredClone(state),
          you: { manage: true, owner: true },
          sinkAvailability: [{ sink: "os", available: true, reason: null }],
        });
      const saves: Array<Record<string, unknown>> = [];
      answer = ({ method, body }) => {
        if (method !== "PUT") return undefined;
        const { mine, ...home } = body as { mine?: { sinks: Record<string, unknown> } };
        Object.assign(state, home);
        if (mine !== undefined) {
          saves.push(mine);
          Object.assign(state.mine.sinks, mine.sinks);
        }
        return Promise.resolve(Response.json(view()));
      };
      const { yours, homes } = render(view());
      const [box, crash] = [osBoxOf(yours), ruleBoxOf(yours, "a daemon is crash-looping")];
      const approval = ruleBoxOf(yours, "an approval is parked");
      expect([box.checked, crash.checked]).toEqual([!on, !on]);
      approval.checked = true;
      for (const label of ["enable crash-looping", "os for crash-looping"]) {
        const control = homeBoxOf(homes, label);
        control.checked = on;
        await control.fire("change");
      }
      await button(homes, "Save rules")?.fire("click");
      expect([on, box.checked, crash.checked, approval.checked]).toEqual([on, on, on, true]);
      expect(homes.textContent).toContain("Home's rules are saved. Your own boxes above follow");
      // What the person sees is what a save keeps: nothing said for what they left alone.
      await button(yours, "Save my notifications")?.fire("click");
      expect(Object.hasOwn(saves[0]?.["sinks"] as object, "os")).toBe(false);
      expect(saves[0]?.["rules"]).toEqual([{ kind: "approval-parked", enabled: true }]);
      expect([box.checked, crash.checked]).toEqual([on, on]);
      // And a change from there is sent.
      box.checked = !on;
      await button(yours, "Save my notifications")?.fire("click");
      expect((saves[1]?.["sinks"] as Record<string, unknown>)["os"]).toBe(!on);
    }
  });

  test("Home's webhook URL is sent only when it was edited, and why it is not used is shown", async () => {
    // The server's own words for a URL on Home's network.
    const reason =
      "Home does not use the webhook URL it has stored. The webhook URL must name a host on the internet, not this computer or its network.";
    const rowOf = (over: Record<string, unknown>) => ({
      sinkAvailability: [{ sink: "webhook", available: false, reason, ...over }],
    });
    const { homes } = render(payload({ you: { manage: true, owner: true }, ...rowOf({}) }));
    const field = withTag(homes, "input").find(
      (n) => n.attrs["aria-label"] === "webhook URL",
    ) as FakeNode;
    const why = homes.all().find((n) => n.attrs["id"] === field.attrs["aria-describedby"]);
    expect([why?.textContent, why?.hidden]).toEqual([
      `${reason} Enter a new URL to replace it, or remove it.`,
      false,
    ]);

    const bodies: Array<Record<string, unknown>> = [];
    let next: Record<string, unknown> = rowOf({});
    answer = ({ method, body }) => {
      if (method !== "PUT") return undefined;
      bodies.push(body as Record<string, unknown>);
      return Promise.resolve(Response.json(payload(next)));
    };
    const save = async (edited?: string) => {
      if (edited !== undefined) {
        field.value = edited;
        await field.fire("input");
      }
      await button(homes, "Save rules")?.fire("click");
      return bodies.at(-1) as Record<string, unknown>;
    };
    expect(await save()).not.toHaveProperty("webhookUrl");
    next = rowOf({ available: true, reason: null });
    expect((await save(" https://hooks.example.test/x "))["webhookUrl"]).toBe(
      "https://hooks.example.test/x",
    );
    expect(why?.hidden).toBe(true);
    // Saved, it is not sent again until it is edited again; edited to empty, it is removed.
    expect(await save()).not.toHaveProperty("webhookUrl");
    expect((await save(""))["webhookUrl"]).toBeNull();
    // A reader who cannot change it is not told about it here.
    const { homes: readers } = render(payload(rowOf({})));
    expect(readers.textContent).not.toContain(reason);
  });

  test("a stored URL Home does not use can be removed without editing the field", async () => {
    const kept = {
      you: { manage: true, owner: true },
      sinkAvailability: [{ sink: "webhook", available: false, reason: "Home does not use it." }],
    };
    const { homes } = render(payload({ ...kept, webhookSet: true, webhookUrl: null }));
    const field = homeBoxOf(homes, "webhook URL");
    const remove = button(homes, "Remove the stored URL") as FakeNode;
    expect(remove.hidden).toBe(false);
    const bodies: unknown[] = [];
    let failing = true;
    answer = ({ method, body }) => {
      if (method !== "PUT") return undefined;
      bodies.push(body);
      return Promise.resolve(
        failing
          ? Response.json({ error: "Home could not write it" }, { status: 500 })
          : Response.json(
              payload({
                you: kept.you,
                webhookSet: false,
                sinkAvailability: [
                  { sink: "webhook", available: false, reason: "no webhook URL is configured" },
                ],
              }),
            ),
      );
    };
    const status = () => homes.all().filter((n) => n.attrs["role"] === "status");
    await remove.fire("click");
    expect(status().map((n) => n.textContent)).toEqual([
      expect.stringContaining("Home could not write it"),
    ]);
    expect([remove.hidden, remove.disabled]).toEqual([false, false]);
    failing = false;
    await remove.fire("click");
    expect(bodies).toEqual([{ webhookUrl: null }, { webhookUrl: null }]);
    expect(status().map((n) => n.textContent)).toEqual(["The stored webhook URL is removed."]);
    expect(remove.hidden).toBe(true);
    expect(focused).toBe(field);
    expect(homes.textContent).toContain("no webhook URL is configured");
    expect(homes.textContent).not.toContain("remove it.");
    // Offered only while there is one Home does not use, and only to who may change it.
    for (const over of [
      { you: kept.you, webhookSet: false },
      { you: kept.you, webhookSet: true, webhookUrl: "https://hooks.example.test/x" },
      { you: { manage: false, owner: false }, webhookSet: true },
    ]) {
      const { homes: other } = render(payload(over));
      expect(button(other, "Remove the stored URL")?.hidden ?? true).toBe(true);
    }
  });

  test("a test is reported in words, naming where it went", async () => {
    // Another file may have left an operations table read: this one reads the mock's.
    resetDiscovery();
    const { yours } = render(payload());
    const where = withTag(yours, "select").find(
      (n) => n.attrs["aria-label"] === "Where to send a test notice",
    ) as FakeNode;
    where.value = "in-app";
    await button(yours, "Send a test")?.fire("click");
    expect(yours.textContent).toContain("Sent a test to your list in Home.");
    expect(yours.textContent).not.toContain("on in-app");
  });

  test("what quiet hours hold is listed apart, with when it goes", () => {
    const nextAllowed = "2026-11-10T07:00:00.000Z";
    const { yours } = render(
      payload({
        suppressed: [
          {
            key: "k1",
            kind: "approval-parked",
            harnessId: "hrn_00000000000000a1",
            reason: "quiet-hours",
            held: true,
            nextAllowed,
          },
          { key: "2026-11-09", kind: "digest", harnessId: "", reason: "quiet-hours", held: true },
          { key: "k3", kind: "run-failures", harnessId: "", reason: "quiet-hours", held: true },
          { key: "k4", kind: "runs-unreadable", harnessId: "", reason: "quiet-hours", held: true },
          { key: "k2", kind: "crash-looping", harnessId: "", reason: "rule-off" },
        ],
      }),
    );
    const held = yours.all().find((n) => n.className === "notif-held");
    const time = new Date(Date.parse(nextAllowed)).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });
    expect(held?.textContent).toContain("Held for quiet hours");
    expect(held?.textContent).toContain(`held until ${time}, then sent`);
    expect(held?.textContent).toContain("your daily summary — held until quiet hours end");
    expect(held?.textContent).toContain("an item that needs you — held until quiet hours end");
    expect(held?.textContent).toContain(
      "a harness's run records or spec cannot be read — held until",
    );
    for (const slug of ["digest", "run-failures", "runs-unreadable"])
      expect(held?.textContent).not.toContain(slug);
    const unsent = yours.all().find((n) => n.className === "notif-suppressed");
    expect(unsent?.textContent).toContain("rule-off");
    expect(unsent?.textContent).not.toContain("quiet-hours");
    expect(yours.textContent).not.toContain("silenced");
  });

  test("clearing your list keeps focus, its confirmation and your unsaved choices", async () => {
    const { yours } = render(
      payload({
        inApp: [
          {
            key: "k",
            kind: "approval-parked",
            harnessId: "hrn_00000000000000a1",
            specName: "alpha",
            label: "alpha: a decision is waiting for you",
            ref: null,
            sinks: ["in-app"],
            at: new Date().toISOString(),
          },
        ],
        badge: 1,
      }),
    );
    const muted = withTag(yours, "input").find(
      (n) => n.attrs["aria-label"] === "Groups you hear nothing from",
    ) as FakeNode;
    muted.value = "draft-group";
    const clearButton = button(yours, "Clear my list") as FakeNode;
    const before = yours.all().length;
    await clearButton.fire("click");
    expect(
      sent.some((s) => s.method === "POST" && s.url.includes("/api/notifications/clear")),
    ).toBe(true);
    // The same card, the same controls: only the lists were swapped.
    expect(yours.all()).toContain(muted);
    expect(muted.value).toBe("draft-group");
    expect(focused).toBe(clearButton);
    expect(yours.textContent).toContain("Your list is cleared.");
    expect(yours.all().length).toBeGreaterThan(before / 2);
  });

  const ENTRY = "alpha: a decision is waiting for you";
  const listed = (over: Record<string, unknown> = {}) =>
    payload({
      inApp: [
        {
          key: "k",
          kind: "approval-parked",
          harnessId: "hrn_00000000000000a1",
          specName: "alpha",
          label: ENTRY,
          ref: null,
          sinks: ["in-app"],
          at: new Date().toISOString(),
        },
      ],
      badge: 1,
      inAppTruncated: true,
      ...over,
    });
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
  /** An answer the test gives when it is ready. */
  const held = () => {
    let give: (response: Response) => void = () => {};
    const waiting = new Promise<Response>((resolve) => {
      give = resolve;
    });
    return { waiting, give };
  };

  for (const [how, second] of [
    ["answers", () => Response.json(payload({ mutedGroups: ["read-after"] }))],
    ["fails", () => Response.json({ error: "Home is busy" }, { status: 500 })],
  ] as const) {
    test(`a cleared list is empty at once and stays so, whatever an older read says; the next read ${how}`, async () => {
      const old = held();
      const after = held();
      const reads = [old, after];
      answer = ({ path, method }) =>
        method === "GET" && !path.includes("/clear") ? reads.shift()?.waiting : undefined;
      const { yours } = render(listed());
      expect(yours.textContent).toContain(ENTRY);
      notifications.accept(listed());
      // A poll is on its way when the list is cleared.
      const poll = notifications.refresh();
      await settle();
      const clearButton = button(yours, "Clear my list") as FakeNode;
      const clicked = clearButton.fire("click");
      await settle();
      const isEmpty = (): void => {
        expect(yours.textContent).not.toContain(ENTRY);
        expect(yours.textContent).not.toContain("Older notices are not shown.");
        expect((notifications.snapshot() as { badge: number }).badge).toBe(0);
        expect(yours.textContent).toContain("Your list is cleared.");
      };
      // Neither read has answered yet.
      isEmpty();
      expect([focused, clearButton.disabled]).toEqual([clearButton, false]);
      // The person moves on; the read that follows does not take focus back.
      const elsewhere = new FakeNode("button");
      elsewhere.focus();
      old.give(Response.json(listed()));
      await poll;
      isEmpty();
      after.give(second());
      await clicked;
      isEmpty();
      expect(focused).toBe(elsewhere);
      expect(reads).toHaveLength(0);
      const groups = (notifications.snapshot() as { mutedGroups: string[] }).mutedGroups;
      expect(groups).toEqual(how === "answers" ? ["read-after"] : []);
    });
  }

  test("when the clear fails the entry stays, and the status gives the reason", async () => {
    answer = ({ path }) =>
      path.includes("/clear")
        ? Promise.resolve(Response.json({ error: "Home could not write it" }, { status: 500 }))
        : undefined;
    const { yours } = render(listed());
    notifications.accept(listed());
    sent.length = 0;
    const clearButton = button(yours, "Clear my list") as FakeNode;
    await clearButton.fire("click");
    expect(yours.textContent).toContain(ENTRY);
    expect((notifications.snapshot() as { badge: number }).badge).toBe(1);
    expect(yours.textContent).toContain("Home could not write it");
    expect(yours.textContent).not.toContain("Your list is cleared.");
    expect([focused, clearButton.disabled]).toEqual([clearButton, false]);
    expect(sent.filter((s) => s.method === "GET" && s.url.endsWith("/api/notifications"))).toEqual(
      [],
    );
  });

  test("a suppressed notice already sent says so, and the source sets no markup", () => {
    expect(SOURCE).toContain('"already-delivered": "already sent to you"');
    expect(SOURCE).toContain('"harness-off"');
    for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write"]) {
      expect(SOURCE.includes(banned)).toBe(false);
    }
  });
});
