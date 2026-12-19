/**
 * Settings › Notifications: both cards render from the one poll payload; a reader who
 * cannot change Home's rules sees Home's card with every control disabled and no Save; a
 * sink that cannot reach the person is disabled with its reason in words; and Save sends
 * the person's own preferences under `mine`, never Home's block. This computer's box shows
 * what applies now; a test is offered and reported in words; what quiet hours hold is
 * listed apart from what was not sent; and clearing your list keeps focus, the status line
 * and every unsaved choice. Built by `createElement` only.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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

  test("a suppressed notice already sent says so, and the source sets no markup", () => {
    expect(SOURCE).toContain('"already-delivered": "already sent to you"');
    expect(SOURCE).toContain('"harness-off"');
    for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write"]) {
      expect(SOURCE.includes(banned)).toBe(false);
    }
  });
});
