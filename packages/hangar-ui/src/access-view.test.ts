/**
 * The Access page, rendered against just enough DOM: [Remove] is offered only when every
 * list it reads was read whole. With a list that failed or was cut, the row shows the
 * command that removes the member instead, and the page never says anyone is signed out.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { resetDiscovery } from "../assets/js/v1.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { renderAccess, renderYourAccess } from "../assets/js/views/access.js";
import {
  FakeNode,
  clearFakeDom,
  fakeBody,
  fakeDocument,
  installFakeDom,
  settled,
  under,
} from "./__test__/fake-dom";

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
  let lists: Record<string, () => Response>;
  let restore: () => void;
  const home = async (url: string) => {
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
  beforeAll(() => {
    restore = installFakeDom({ fetch: home });
  });
  afterAll(() => restore());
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
    const nodes = under(root);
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

describe("Your account's linked accounts", () => {
  const operations = [
    ...TABLE.operations,
    { id: "github.status", method: "GET", path: "/api/v1/connections/github" },
    {
      id: "me.links.github.start",
      method: "POST",
      path: "/api/v1/me/links/github",
      noTwinReason: "Linking needs a browser sign-in to GitHub.",
    },
    { id: "access.links.revoke", method: "POST", path: "/api/v1/access/links/{lnk}/revoke" },
  ];
  const LNK = "lnk_01jc0000000000000000000009";
  const github = (login?: string) => ({
    id: LNK,
    provider: "github",
    principal: ANA,
    state: "active",
    ...(login !== undefined ? { login } : {}),
  });
  let restore: () => void;
  let apps: object[];
  let links: object[];
  let may: Record<string, boolean>;
  let posted: string[];
  let asked: string[];
  let left: string[];
  beforeAll(() => {
    restore = installFakeDom({
      window: { location: { assign: (path: string) => left.push(path) } },
      fetch: async (url: string, init: RequestInit = {}) => {
        const path = String(url).split("?")[0] as string;
        if (path === "/api/v1") return Response.json({ protocol: TABLE.protocol, operations });
        if (path === "/api/v1/me") {
          return Response.json({ principal: { id: ANA }, grants: [], can: may });
        }
        asked.push(path);
        if (path === "/api/v1/connections/github") {
          return Response.json({ present: apps.length > 0, apps });
        }
        if (init.method === "POST") {
          posted.push(path);
          if (path.endsWith("/revoke")) links = [];
          return Response.json({
            receipt: { state: "succeeded" },
            url: `/oauth/github/go/${"0c".repeat(24)}`,
          });
        }
        return Response.json({ items: path === "/api/v1/access/links" ? links : [] });
      },
    });
  });
  afterAll(() => restore());
  beforeEach(() => {
    resetDiscovery();
    clearFakeDom();
    [apps, links, posted, asked, left] = [[{ state: "connected" }], [], [], [], []];
    may = { "home.read": true, "self.preferences": true };
  });
  const drawn = async () => {
    const root = new FakeNode("div");
    fakeBody.appendChild(root);
    await renderYourAccess(root);
    return root;
  };
  const press = async (label: string) => {
    under(fakeBody)
      .find((n) => n.tag === "button" && n.textContent === label)
      ?.click();
    await settled(30);
  };

  test("a member links their own GitHub account, and is told why no command does it", async () => {
    const root = await drawn();
    expect(root.textContent).toContain("Linked accounts");
    expect(root.textContent).toContain("Linking needs a browser sign-in to GitHub.");
    expect(root.textContent).toContain("Ask the owner of this Home to revoke a device or token.");
    await press("Link GitHub");
    expect(posted).toEqual(["/api/v1/me/links/github"]);
    expect(left).toEqual([`/oauth/github/go/${"0c".repeat(24)}`]);
  });

  test("a linked one says as whom, with its login or without, and is unlinked by its own member", async () => {
    links = [github()];
    expect((await drawn()).textContent).toContain("Linked to a GitHub account");
    clearFakeDom();
    links = [github("ana-codes")];
    const root = await drawn();
    expect(root.textContent).toContain("Linked as @ana-codes on GitHub");
    expect(root.textContent).toContain(`crewhaus access unlink ${LNK}`);
    await press("Unlink");
    expect(posted).toEqual([`/api/v1/access/links/${LNK}/revoke`]);
    expect(root.textContent).not.toContain("ana-codes");
    expect(fakeDocument.activeElement.id).toBe("your-linked-accounts");
    // Someone who has gone on to another part of the console meanwhile is left there.
    clearFakeDom();
    links = [github("ana-codes")];
    await drawn();
    const elsewhere = new FakeNode("a");
    fakeBody.appendChild(elsewhere);
    const unlink = under(fakeBody).find((n) => n.textContent === "Unlink");
    unlink?.focus();
    unlink?.click();
    elsewhere.focus();
    await settled(30);
    expect(posted).toHaveLength(2);
    expect(fakeDocument.activeElement).toBe(elsewhere);
  });

  test("one who may not read Home's apps is offered the link, and Home is not asked for them", async () => {
    may = { "self.preferences": true };
    const root = await drawn();
    expect(under(root).some((n) => n.textContent === "Link GitHub")).toBe(true);
    expect(asked).not.toContain("/api/v1/connections/github");
  });

  test("with no app connected, the owner is sent to the page and a member to the owner", async () => {
    apps = [];
    expect((await drawn()).textContent).toContain("Ask Home's owner to connect GitHub.");
    clearFakeDom();
    may = { ...may, "home.settings.manage": true, "home.access.manage": true };
    const slack = { id: "lnk_2", provider: "slack", principal: ANA, state: "active" };
    links = [slack];
    const root = await drawn();
    const link = under(root).find((n) => n.tag === "a");
    expect([link?.textContent, link?.attrs["href"]]).toEqual([
      "Connect GitHub first.",
      "#/connections/github",
    ]);
    // Another provider's link is listed beside it.
    expect(root.textContent).toContain("slackRevoke");
  });
});
