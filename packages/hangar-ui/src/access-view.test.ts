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
import { renderAccess, renderHarnessAccess, renderYourAccess } from "../assets/js/views/access.js";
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
  let lists: Record<string, () => Response>;
  /** Every request that is not a read, in order. */
  let sent: { path: string; body: unknown }[];
  let manages: boolean;
  let restore: () => void;
  const home = async (url: string, init?: { method?: string; body?: string }) => {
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
  beforeAll(() => {
    restore = installFakeDom({ fetch: home });
  });
  afterAll(() => restore());
  beforeEach(() => {
    resetDiscovery();
    sent = [];
    manages = true;
    clearFakeDom();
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

  /** An empty main element on the page, where a button can take focus. */
  const onPage = (): FakeNode => {
    clearFakeDom();
    return fakeBody.appendChild(new FakeNode("main"));
  };
  /** Press a button, and wait for all it does. */
  const press = async (button: FakeNode): Promise<void> => {
    if (button.disabled) return;
    await Promise.all((button.listeners["click"] ?? []).map((fn) => fn({ target: button })));
  };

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
    under(root).filter((n) => n.tag === "button" && n.textContent === words);
  const only = (root: FakeNode, words: string): FakeNode => {
    const found = buttons(root, words);
    expect(`${words}: ${found.length}`).toBe(`${words}: 1`);
    return found[0] as FakeNode;
  };
  const box = (root: FakeNode): FakeNode =>
    under(root).find((n) => n.attrs["type"] === "checkbox") as FakeNode;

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
        const root = onPage();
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
        const root = onPage();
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
        await press(only(root, flow.open));
        expect(sent).toEqual([{ path: PREVIEW, body: { target: flow.target } }]);
        const said = root.textContent;
        expect(said).toContain(flow.question);
        expect(said).toContain("2 queued runs are cancelled.");
        expect(said).toContain("1 waiting command is refused.");
        expect(said).toContain("1 run is still running.");
        expect(said).toContain(flow.extra);
        expect(
          under(root)
            .filter((n) => n.tag === "code")
            .map((n) => n.textContent),
        ).toContain(flow.twin);
        expect(fakeDocument.activeElement).toBe(only(root, flow.confirm));
      });

      test("the button that takes focus is named, and described by the question and what it settles", async () => {
        const root = await flow.page();
        await press(only(root, flow.open));
        const byId = (id: string | undefined) =>
          under(root).find((n) => id !== undefined && n.attrs["id"] === id);
        const yes = fakeDocument.activeElement as FakeNode;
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
        const presses = [press(ask), press(ask)];
        while (sent.length === 0) await Bun.sleep(0);
        answer();
        await Promise.all(presses);
        expect(sent.map((s) => s.path)).toEqual([PREVIEW]);
      });

      test("confirming with the box ticked sends one revoke that stops running runs too", async () => {
        const root = await flow.page();
        await press(only(root, flow.open));
        box(root).checked = true;
        const yes = only(root, flow.confirm);
        await Promise.all([press(yes), press(yes)]);
        expect(sent.slice(1)).toEqual([{ path: flow.path, body: { stopRunning: true } }]);
      });

      test("confirming with the box clear sends one revoke that leaves runs alone", async () => {
        const root = await flow.page();
        await press(only(root, flow.open));
        await press(only(root, flow.confirm));
        expect(sent.slice(1)).toEqual([{ path: flow.path, body: {} }]);
      });

      test("Cancel sends nothing, and puts the button back with the focus on it", async () => {
        const root = await flow.page();
        const ask = only(root, flow.open);
        await press(ask);
        await press(only(root, "Cancel"));
        expect(sent).toHaveLength(1);
        expect(only(root, flow.open)).toBe(ask);
        expect(fakeDocument.activeElement).toBe(ask);
        expect(root.textContent).not.toContain(flow.question);
      });

      test("a preview that fails says so, and the question can still be confirmed", async () => {
        lists[PREVIEW] = refused;
        const root = await flow.page();
        await press(only(root, flow.open));
        expect(root.textContent).toContain("What else this settles couldn't be read.");
        await press(only(root, flow.confirm));
        expect(sent.map((s) => s.path)).toEqual([PREVIEW, flow.path]);
      });

      test("a revoke that fails says why beside the question, which stays open", async () => {
        lists[flow.path] = refused;
        const root = await flow.page();
        await press(only(root, flow.open));
        const yes = only(root, flow.confirm);
        await press(yes);
        expect(root.textContent).toContain(flow.question);
        expect(root.textContent).toContain("Another change to access is being made.");
        expect(yes.attrs["aria-disabled"]).toBe("false");
        // Never `disabled`, which would drop the focus it holds.
        expect(yes.disabled).toBe(false);
        expect(fakeDocument.activeElement).toBe(yes);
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
    const root = onPage();
    await renderHarnessAccess(root, { id: HARNESS });
    only(root, "Remove operator access");
    await press(only(root, "Remove viewer access"));
    expect(root.textContent).toContain(`Remove Ana's viewer access to ${HARNESS}?`);
    expect(root.textContent).toContain("Ana can still use it as: operator (on this harness).");
  });

  test("a grant's standing rules link to where they are reviewed", async () => {
    const grant = flows[1] as (typeof flows)[number];
    lists[PREVIEW] = () =>
      Response.json(preview({ standingRules: [{ harness: HARNESS, rule: "r1" }] }));
    const root = await grant.page();
    await press(only(root, "Remove"));
    expect(root.textContent).toContain(
      "1 standing rule they made stays. Review them in Setup › Authority.",
    );
    const link = under(root).find((n) => n.tag === "a" && n.textContent === "Setup › Authority");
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
