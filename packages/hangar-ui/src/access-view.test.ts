/**
 * The Access page, rendered against just enough DOM: [Remove] is offered only when every
 * list it reads was read whole. With a list that failed or was cut, the row shows the
 * command that removes the member instead, and the page never says anyone is signed out.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { resetDiscovery } from "../assets/js/v1.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { renderAccess } from "../assets/js/views/access.js";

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
  replaceChildren(...nodes: FakeNode[]): void {
    this.textContent = "";
    for (const node of nodes) this.appendChild(node);
  }
  focus(): void {}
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
  ].map(([id, method, path]) => ({ id, method, path })),
};

const OWNER = "prn_01jc0000000000000000000001";
const ANA = "prn_01jc0000000000000000000002";
const list = (items: unknown[], extra: Record<string, unknown> = {}) => ({ items, ...extra });

describe("the Access page, rendered", () => {
  const g = globalThis as Record<string, unknown>;
  const saved = { document: g["document"], Node: g["Node"], fetch: g["fetch"] };
  let lists: Record<string, () => Response>;
  beforeAll(() => {
    g["document"] = fakeDocument;
    g["Node"] = FakeNode;
    g["fetch"] = async (url: string) => {
      const path = String(url).split("?")[0] as string;
      if (path === "/api/v1") return Response.json(TABLE);
      if (path === "/api/v1/me") {
        return Response.json({
          principal: { id: OWNER, kind: "member" },
          grants: [{ role: "owner", scope: "home" }],
          can: { "home.access.manage": true },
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
});
