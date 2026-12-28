/**
 * The Access page, rendered against just enough DOM: [Remove] is offered only when every
 * list it reads was read whole. With a list that failed or was cut, the row shows the
 * command that removes the member instead, and the page never says anyone is signed out.
 * Revoking a service's token and removing a harness's grant first show what they settle,
 * and only the confirming button sends anything.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { resetDiscovery } from "../assets/js/v1.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { renderAccess, renderHarnessAccess } from "../assets/js/views/access.js";

class FakeNode {
  readonly children: FakeNode[] = [];
  readonly attrs: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  readonly style = { setProperty: (): void => undefined } as Record<string, unknown>;
  readonly classList = { add: (): void => undefined, remove: (): void => undefined };
  className = "";
  ownText = "";
  value = "";
  hidden = false;
  checked = false;
  disabled = false;
  readonly listeners: Record<string, (event: unknown) => unknown> = {};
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
  removeAttribute(name: string): void {
    Reflect.deleteProperty(this.attrs, name);
  }
  addEventListener(name: string, listener: (event: unknown) => unknown): void {
    this.listeners[name] = listener;
  }
  async click(): Promise<void> {
    if (!this.disabled) await this.listeners["click"]?.({ target: this });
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
  }
  replaceChildren(...nodes: FakeNode[]): void {
    this.textContent = "";
    for (const node of nodes) this.appendChild(node);
  }
  focus(): void {
    FakeNode.focused = this;
  }
  static focused: FakeNode | null = null;
}

const fakeDocument = {
  createElement: (tag: string) => new FakeNode(tag),
  createTextNode: (value: string) => {
    const node = new FakeNode("#text");
    node.ownText = value;
    return node;
  },
  getElementById: (): null => null,
  querySelectorAll: (): FakeNode[] => [],
};

const walk = (node: FakeNode): FakeNode[] =>
  node.children.flatMap((child) => [child, ...walk(child)]);

const TABLE = {
  protocol: "crewhaus.hangar.v1",
  operations: [
    ["me.get", "GET", "/api/v1/me"],
    ["access.members.list", "GET", "/api/v1/access/members"],
    ["access.grants.list", "GET", "/api/v1/access/grants"],
    ["access.links.list", "GET", "/api/v1/access/links"],
    ["access.devices.list", "GET", "/api/v1/access/devices"],
    ["access.tokens.list", "GET", "/api/v1/access/tokens"],
    ["access.revocations.preview", "POST", "/api/v1/access/revocations/preview"],
    ["access.members.remove", "POST", "/api/v1/access/members/{prn}/remove"],
    ["access.tokens.revoke", "POST", "/api/v1/access/tokens/{crd}/revoke"],
    ["access.grants.revoke", "POST", "/api/v1/access/grants/{grt}/revoke"],
    ["home.harnessAccess", "GET", "/api/v1/harnesses/{h}/access"],
  ].map(([id, method, path]) => ({ id, method, path })),
};

const OWNER = "prn_01jc0000000000000000000001";
const ANA = "prn_01jc0000000000000000000002";
const DEPLOYER = "prn_01jc0000000000000000000003";
const TOKEN = "crd_01jc0000000000000000000004";
const GRANT = "grt_01jc0000000000000000000005";
const HARNESS = "hrn_00000000000000a1";
const list = (items: unknown[], extra: Record<string, unknown> = {}) => ({ items, ...extra });

describe("the Access page, rendered", () => {
  const g = globalThis as Record<string, unknown>;
  const saved = { document: g["document"], Node: g["Node"], fetch: g["fetch"] };
  let lists: Record<string, () => Response>;
  /** Every request that is not a read, in order. */
  let sent: { path: string; body: unknown }[];
  let manages: boolean;
  beforeAll(() => {
    g["document"] = fakeDocument;
    g["Node"] = FakeNode;
    g["fetch"] = async (url: string, init?: { method?: string; body?: string }) => {
      const path = String(url).split("?")[0] as string;
      if (init?.method === "POST") sent.push({ path, body: JSON.parse(init.body ?? "null") });
      if (path === "/api/v1") return Response.json(TABLE);
      if (path === "/api/v1/me") {
        return Response.json({
          principal: { id: OWNER, kind: "member" },
          grants: [{ role: "owner", scope: "home" }],
          can: { "home.access.manage": manages },
        });
      }
      const answer = lists[path];
      return answer === undefined ? Response.json({}, { status: 404 }) : answer();
    };
  });
  afterAll(() => {
    g["document"] = saved.document;
    g["Node"] = saved.Node;
    g["fetch"] = saved.fetch;
  });
  beforeEach(() => {
    resetDiscovery();
    sent = [];
    manages = true;
    FakeNode.focused = null;
    lists = {
      "/api/v1/access/members": () =>
        Response.json(
          list([
            { id: OWNER, kind: "member", displayName: "Max" },
            { id: ANA, kind: "member", displayName: "Ana" },
          ]),
        ),
      "/api/v1/access/grants": () =>
        Response.json(
          list([{ id: "grt_1", principal: ANA, role: "operator", scope: "home", live: true }]),
        ),
      "/api/v1/access/links": () => Response.json(list([])),
      "/api/v1/access/devices": () => Response.json(list([{ id: "dev_1", principal: ANA }])),
      "/api/v1/access/tokens": () => Response.json(list([])),
    };
  });

  async function rendered() {
    const root = new FakeNode("main");
    await renderAccess(root, {});
    const nodes = walk(root);
    return {
      text: root.textContent,
      removes: nodes.filter((n) => n.tag === "button" && n.textContent === "Remove"),
      twins: nodes.filter((n) => n.tag === "code").map((n) => n.textContent),
    };
  }

  test("with every list read whole, Remove is offered", async () => {
    const page = await rendered();
    expect(page.removes).toHaveLength(1);
  });

  test("with the devices list failing, no Remove, no signed-out claim, and the command instead", async () => {
    lists["/api/v1/access/devices"] = () =>
      Response.json(
        {
          error: {
            code: "unavailable",
            reason: "sign_in_unreadable",
            message: "Home's sign-in records cannot be read.",
            retryable: true,
          },
        },
        { status: 503 },
      );
    const page = await rendered();
    expect(page.removes).toHaveLength(0);
    expect(page.text).not.toContain("signed out everywhere");
    expect(page.twins).toContain(`crewhaus access revoke --member ${ANA}`);
  });

  test("with the tokens list cut short, no Remove, and the command instead", async () => {
    lists["/api/v1/access/tokens"] = () =>
      Response.json(list([], { truncated: { reason: "page_limit" } }));
    const page = await rendered();
    expect(page.removes).toHaveLength(0);
    expect(page.text).not.toContain("signed out everywhere");
    expect(page.twins).toContain(`crewhaus access revoke --member ${ANA}`);
  });

  const PREVIEW = "/api/v1/access/revocations/preview";
  const preview = (extra: Record<string, unknown> = {}) => ({
    queuedRuns: 2,
    acceptedCommands: 1,
    unusedGrants: 0,
    deviceRequests: 0,
    runningRuns: [{ harness: HARNESS, run: "run_1" }],
    standingRules: [],
    unknown: [],
    ...extra,
  });
  const accepted = () => Response.json({ receipt: { state: "succeeded", effects: [] } });
  const refused = () =>
    Response.json(
      { error: { code: "unavailable", message: "Another change to access is being made." } },
      { status: 503 },
    );
  const buttons = (root: FakeNode, words: string): FakeNode[] =>
    walk(root).filter((n) => n.tag === "button" && n.textContent === words);
  const only = (root: FakeNode, words: string): FakeNode => {
    const found = buttons(root, words);
    expect(`${words}: ${found.length}`).toBe(`${words}: 1`);
    return found[0] as FakeNode;
  };
  const box = (root: FakeNode): FakeNode =>
    walk(root).find((n) => n.attrs["type"] === "checkbox") as FakeNode;

  const flows = [
    {
      what: "revoking a service's token",
      target: TOKEN,
      path: `/api/v1/access/tokens/${TOKEN}/revoke`,
      open: "Revoke",
      confirm: "Revoke deployer",
      question: "Revoke deployer?",
      extra: "Apps using it stop working at once.",
      twin: `crewhaus access revoke ${TOKEN}`,
      page: async (): Promise<FakeNode> => {
        lists["/api/v1/access/members"] = () =>
          Response.json(
            list([
              { id: OWNER, kind: "member", displayName: "Max" },
              { id: DEPLOYER, kind: "service", displayName: "deployer" },
            ]),
          );
        lists["/api/v1/access/tokens"] = () =>
          Response.json(list([{ id: TOKEN, principal: DEPLOYER, prefixHint: "chs_ab12" }]));
        const root = new FakeNode("main");
        await renderAccess(root, {});
        return root;
      },
    },
    {
      what: "removing someone's access to one harness",
      target: GRANT,
      path: `/api/v1/access/grants/${GRANT}/revoke`,
      open: "Remove",
      confirm: "Remove Ana's operator access",
      question: "Remove Ana's operator access to support-bot?",
      extra: "Ana can still use it as: viewer (through a group).",
      twin: `crewhaus access revoke ${GRANT}`,
      page: async (): Promise<FakeNode> => {
        lists[`/api/v1/harnesses/${HARNESS}/access`] = () =>
          Response.json({
            harness: HARNESS,
            members: [
              {
                principal: OWNER,
                name: "Max",
                kind: "member",
                grants: [{ role: "owner", scope: "home" }],
              },
              {
                principal: ANA,
                name: "Ana",
                kind: "member",
                grants: [
                  { id: GRANT, role: "operator", scope: "harness" },
                  { role: "viewer", scope: "group" },
                ],
              },
            ],
            note: "",
          });
        const root = new FakeNode("main");
        await renderHarnessAccess(root, {
          id: HARNESS,
          detail: { inventory: { specName: "support-bot" } },
        });
        return root;
      },
    },
  ];

  for (const flow of flows) {
    describe(flow.what, () => {
      beforeEach(() => {
        lists[PREVIEW] = () => Response.json(preview());
        lists[flow.path] = accepted;
      });

      test("a click asks what it settles, shows the counts and the question, and revokes nothing", async () => {
        const root = await flow.page();
        await only(root, flow.open).click();
        expect(sent).toEqual([{ path: PREVIEW, body: { target: flow.target } }]);
        const said = root.textContent;
        expect(said).toContain(flow.question);
        expect(said).toContain("2 queued runs are cancelled.");
        expect(said).toContain("1 waiting command is refused.");
        expect(said).toContain("1 run is still running.");
        expect(said).toContain(flow.extra);
        expect(
          walk(root)
            .filter((n) => n.tag === "code")
            .map((n) => n.textContent),
        ).toContain(flow.twin);
        expect(FakeNode.focused).toBe(only(root, flow.confirm));
      });

      test("the button that takes focus is named, and described by the question and what it settles", async () => {
        const root = await flow.page();
        await only(root, flow.open).click();
        const byId = (id: string | undefined) =>
          walk(root).find((n) => id !== undefined && n.attrs["id"] === id);
        const yes = FakeNode.focused as FakeNode;
        expect(yes.textContent).toBe(flow.confirm);
        const about = byId(yes.attrs["aria-describedby"])?.textContent;
        expect(about).toContain("2 queued runs are cancelled.");
        expect(about).toContain(flow.extra);
        expect(about).toContain("There is a checkbox before this: Also stop");
        let group: FakeNode | null = yes.parentNode;
        while (group !== null && group.attrs["role"] !== "group") group = group.parentNode;
        expect(byId(group?.attrs["aria-labelledby"])?.textContent).toBe(flow.question);
      });

      test("a second press while the question loads asks nothing more, and clears no tick", async () => {
        let answer = (): void => undefined;
        const held = new Promise<void>((resolve) => {
          answer = resolve;
        });
        lists[PREVIEW] = (() => held.then(() => Response.json(preview()))) as never;
        const root = await flow.page();
        const ask = only(root, flow.open);
        const presses = [ask.click(), ask.click()];
        while (sent.length === 0) await Bun.sleep(0);
        answer();
        await Promise.all(presses);
        expect(sent.map((s) => s.path)).toEqual([PREVIEW]);
      });

      test("confirming with the box ticked sends one revoke that stops running runs too", async () => {
        const root = await flow.page();
        await only(root, flow.open).click();
        box(root).checked = true;
        const yes = only(root, flow.confirm);
        await Promise.all([yes.click(), yes.click()]);
        expect(sent.slice(1)).toEqual([{ path: flow.path, body: { stopRunning: true } }]);
      });

      test("confirming with the box clear sends one revoke that leaves runs alone", async () => {
        const root = await flow.page();
        await only(root, flow.open).click();
        await only(root, flow.confirm).click();
        expect(sent.slice(1)).toEqual([{ path: flow.path, body: {} }]);
      });

      test("Cancel sends nothing, and puts the button back with the focus on it", async () => {
        const root = await flow.page();
        const ask = only(root, flow.open);
        await ask.click();
        await only(root, "Cancel").click();
        expect(sent).toHaveLength(1);
        expect(only(root, flow.open)).toBe(ask);
        expect(FakeNode.focused).toBe(ask);
        expect(root.textContent).not.toContain(flow.question);
      });

      test("a preview that fails says so, and the question can still be confirmed", async () => {
        lists[PREVIEW] = refused;
        const root = await flow.page();
        await only(root, flow.open).click();
        expect(root.textContent).toContain("What else this settles couldn't be read.");
        await only(root, flow.confirm).click();
        expect(sent.map((s) => s.path)).toEqual([PREVIEW, flow.path]);
      });

      test("a revoke that fails says why beside the question, which stays open", async () => {
        lists[flow.path] = refused;
        const root = await flow.page();
        await only(root, flow.open).click();
        const yes = only(root, flow.confirm);
        await yes.click();
        expect(root.textContent).toContain(flow.question);
        expect(root.textContent).toContain("Another change to access is being made.");
        expect(yes.attrs["aria-disabled"]).toBe("false");
        // Never `disabled`, which would drop the focus it holds.
        expect(yes.disabled).toBe(false);
        expect(FakeNode.focused).toBe(yes);
      });
    });
  }

  test("two grants on one harness: each button and question says which", async () => {
    const grant = flows[1] as (typeof flows)[number];
    await grant.page();
    const path = `/api/v1/harnesses/${HARNESS}/access`;
    lists[path] = () =>
      Response.json({
        harness: HARNESS,
        members: [
          {
            principal: ANA,
            name: "Ana",
            kind: "member",
            grants: [
              { id: GRANT, role: "operator", scope: "harness" },
              { id: "grt_01jc0000000000000000000006", role: "viewer", scope: "harness" },
            ],
          },
        ],
        note: "",
      });
    lists[PREVIEW] = () => Response.json(preview());
    const root = new FakeNode("main");
    await renderHarnessAccess(root, { id: HARNESS });
    only(root, "Remove operator access");
    await only(root, "Remove viewer access").click();
    expect(root.textContent).toContain(`Remove Ana's viewer access to ${HARNESS}?`);
    expect(root.textContent).toContain("Ana can still use it as: operator (on this harness).");
  });

  test("a grant's standing rules link to where they are reviewed", async () => {
    const grant = flows[1] as (typeof flows)[number];
    lists[PREVIEW] = () =>
      Response.json(preview({ standingRules: [{ harness: HARNESS, rule: "r1" }] }));
    const root = await grant.page();
    await only(root, "Remove").click();
    expect(root.textContent).toContain(
      "1 standing rule they made stays. Review them in Setup › Authority.",
    );
    const link = walk(root).find((n) => n.tag === "a" && n.textContent === "Setup › Authority");
    expect(link?.attrs["href"]).toBe(`#/h/${HARNESS}/setup/authority`);
  });

  test("Remove is drawn on a grant for this harness alone, and only for someone who manages access", async () => {
    const grant = flows[1] as (typeof flows)[number];
    // Ana also holds a group's grant and Max one over the whole Home: neither has a Remove.
    expect(buttons(await grant.page(), "Remove")).toHaveLength(1);
    manages = false;
    resetDiscovery();
    expect(buttons(await grant.page(), "Remove")).toHaveLength(0);
  });
});
