/**
 * The GitHub page: what each state of an app, an installation and a harness's access is
 * called, that every command shown is the operation's own, that the page goes only to a path
 * of Home's, and, over just enough DOM, where focus is and what is said after each act and
 * each way back. What happened is taken from Home, never from the address.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as destinations from "../assets/js/destinations.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { resetDiscovery } from "../assets/js/v1.js";
import {
  EMPTY_CHOICES,
  HOST_RE,
  LOGIN_RE,
  OUTCOME_STEP,
  accountModel,
  appModel,
  askedOf,
  backModel,
  boundModel,
  connectBody,
  githubTwin,
  hostOf,
  installationModel,
  lacksWords,
  leftOpen,
  pathToGithub,
  renderGithub,
  safeHref,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/views/github.js";
import {
  FakeNode,
  clearFakeDom,
  fakeBody,
  fakeDocument,
  installFakeDom,
  said,
  settled,
  under,
} from "./__test__/fake-dom";
import { integrationsAssets } from "./embed/integrations";

type Operation = {
  readonly id: string;
  readonly method: string;
  readonly path: string;
  readonly cliTwin: { readonly argv: readonly string[] } | null;
  readonly noTwinReason?: string;
};
// Read by path: a console package depends on no other, and its tests hold it to the contract.
const { GITHUB_FLOW_OUTCOMES, GITHUB_HOST_RE, GITHUB_LOGIN_RE, OPERATIONS, renderTwin } =
  (await import(join(import.meta.dir, "..", "..", "control-contract", "src", "index.ts"))) as {
    GITHUB_FLOW_OUTCOMES: readonly string[];
    GITHUB_HOST_RE: RegExp;
    GITHUB_LOGIN_RE: RegExp;
    OPERATIONS: readonly Operation[];
    renderTwin(
      twin: Operation["cliTwin"],
      params: Record<string, string>,
    ): { readonly argv: readonly string[] } | { readonly invalid: readonly string[] };
  };

const FILE = join(import.meta.dir, "..", "assets", "js", "views", "github.js");
const SOURCE = readFileSync(FILE, "utf8");

const CON = `con_${"1".repeat(26)}`;
const OTHER = `con_${"2".repeat(26)}`;
const INST = `con_${"3".repeat(26)}`;
const HRN = "hrn_00000000000000a1";
const CMD = `cmd_${"4".repeat(26)}`;
const LNK = `lnk_${"5".repeat(26)}`;
const ME = `prn_${"6".repeat(26)}`;
const NAME = "CrewHaus for acme";

const installation = (over = {}) => ({
  connection: INST,
  state: "connected",
  account: "acme",
  selection: "selected",
  repositories: 2,
  permissions: {},
  lacks: [],
  settingsUrl: "https://github.com/organizations/acme/settings/installations/7",
  ...over,
});
const app = (over = {}) => ({
  connection: CON,
  state: "connected",
  name: NAME,
  host: "github.com",
  account: "acme",
  accountType: "organization",
  access: "propose",
  issuesWrite: false,
  updates: "polling",
  configured: { pem: true, webhook: true, client: true },
  settingsUrl: "https://github.com/organizations/acme/settings/apps/crewhaus-for-acme",
  uninstalled: false,
  installations: [installation()],
  ...over,
});
const statusOf = (over = {}) => ({
  present: true,
  note: null,
  verb: null,
  store: "file",
  apps: [app()],
  bound: [],
  truncated: false,
  ...over,
});
const EMPTY = statusOf({
  present: false,
  note: "GitHub is not connected yet. Connect it on Home's GitHub page (Connections, GitHub).",
  verb: "crewhaus github connect",
  store: null,
  apps: [],
});

describe("what the page says", () => {
  test("each state of an app has its word, and its own way on", () => {
    const of = (over: object, store = "file") => appModel(app(over), store);
    for (const [over, word] of [
      [{}, "Connected"],
      [{ state: "creating", installations: [] }, "Not created yet"],
      [{ state: "failed", installations: [] }, "Not created"],
      [{ installations: [] }, "Needs repositories"],
      [{ installations: [], uninstalled: true }, "Removed on GitHub"],
      [{ installations: [installation({ state: "waiting" })] }, "Waiting for approval"],
      [{ installations: [installation({ state: "suspended" })] }, "Suspended"],
      [{ installations: [installation({ lacks: ["issues:write"] })] }, "Needs permission"],
      [{ configured: { pem: false } }, "Key missing"],
    ] as const) {
      expect([word, of(over).state.word]).toEqual([word, word]);
    }
    expect(of({}).lines).toEqual([
      "acme, on github.com.",
      "Read and open pull requests.",
      "Home checks GitHub for changes every 15 minutes, because it has no public address.",
      "Its key is kept in a private file on this computer.",
    ]);
    const hears = of({ updates: "webhooks", access: "read", issuesWrite: true }, "keychain").lines;
    expect(hears).toContain("Read only, and comment on issues.");
    expect(hears).toContain(
      "Home hears at once when the app or its repositories change on GitHub.",
    );
    expect(hears).toContain("Its key is kept in this computer's keychain.");
    expect(of({ installations: [] }).repositories).toMatchObject({ go: "Continue to GitHub" });
    expect(of({ installations: [], uninstalled: true }).repositories).toMatchObject({
      line: "The app was removed from acme on GitHub.",
      go: "Install it again",
    });
    expect(of({ host: null }).lines[0]).toBe("acme, on a GitHub server Home cannot read.");
    expect(of({ configured: { pem: false } })).toMatchObject({ keyMissing: true });
  });

  test("an app that was not created starts again with what was chosen, and says when Home removes it", () => {
    const started = appModel(
      app({ state: "creating", host: "ghe.example.com", issuesWrite: true, installations: [] }),
      null,
    );
    expect(started.again).toEqual({
      line: "Not created on GitHub yet. Home removes this by itself.",
      choices: {
        where: "organization",
        org: "acme",
        elsewhere: true,
        host: "ghe.example.com",
        access: "propose",
        issues: true,
      },
    });
    expect(connectBody(started.again.choices).body).toEqual({
      account: "organization",
      org: "acme",
      host: "ghe.example.com",
      access: "propose",
      issuesWrite: true,
    });
    const own = appModel(app({ state: "failed", account: "", access: "read" }), null);
    expect(own.again.line).toBe("Not created on GitHub yet.");
    expect(own.again.choices).toEqual({ ...EMPTY_CHOICES });
    expect([started.repositories, own.made]).toEqual([null, false]);
  });

  test("an installation says who has to do what, and links only to an https page", () => {
    const line = (over: object, of = app()) => installationModel(installation(over), of);
    expect(line({}).line).toBe("2 repositories of acme.");
    expect(line({ repositories: 1 }).line).toBe("1 repository of acme.");
    expect(line({ selection: "all" }).line).toBe("Every repository of acme: 2 repositories.");
    expect(line({ repositories: 0 })).toEqual({
      line: "No repositories yet. Choose some on GitHub.",
      on: "pick",
      page: null,
    });
    expect(line({ state: "waiting" }).line).toBe(
      "Waiting for approval from acme's owners. Home notices when it is approved.",
    );
    expect(line({ state: "suspended" }).line).toBe(
      "Suspended on GitHub for acme. An owner of acme has to end the suspension there.",
    );
    const asks = line({ lacks: ["contents:write", "pull_requests:write", "issues:write"] });
    expect(asks).toMatchObject({
      line: "The app can't open pull requests or comment on issues in acme. An owner of acme has to accept its new permissions on GitHub.",
      on: "open",
    });
    const mine = app({ accountType: "personal", account: "sam" });
    expect(line({ account: "sam", lacks: ["checks:read"] }, mine).line).toBe(
      "The app can't read check results in sam. You have to accept its new permissions on GitHub.",
    );
    expect(lacksWords(["issues:write", "actions:read", "checks:read"])).toBe(
      "comment on issues, read workflow runs or read check results",
    );
    for (const settingsUrl of [null, "http://github.com/x", "javascript:alert(1)", "x"]) {
      expect(line({ state: "suspended", settingsUrl })).toMatchObject({ on: null, page: null });
      expect(safeHref(settingsUrl)).toBeNull();
    }
  });

  test("a harness's line says until when, or why not now", () => {
    const names = new Map([[HRN, "steward"]]);
    const row = { harness: HRN, binding: "app", repo: "acme/app" };
    const until = "2026-12-09T14:32:00.000Z";
    expect(boundModel({ ...row, leaseUntil: until, why: null }, names)).toEqual({
      harness: HRN,
      binding: "app",
      name: "steward",
      repo: "acme/app",
      until,
      why: null,
    });
    for (const [why, says] of [
      ["absent", "GitHub access has not been issued yet."],
      ["expired", "GitHub access has expired."],
      ["unreadable", "GitHub access can't be read."],
      ["another", "It has no GitHub access now."],
    ] as const) {
      // An access that ran out has a time too, and it is no promise.
      const model = boundModel({ ...row, leaseUntil: until, why }, new Map());
      expect([model.until, model.why, model.name]).toEqual([null, says, HRN]);
    }
  });

  test("every command shown is the operation's own twin, filled in and quoted", () => {
    const params = { con: CON, hrn: HRN, lnk: LNK, appName: NAME };
    for (const id of [
      "github.apps.start",
      "github.installations.start",
      "github.installations.sync",
      "github.leases.refresh",
      "github.disconnect",
      "access.links.revoke",
    ]) {
      const row = OPERATIONS.find((op) => op.id === id);
      const twin = renderTwin(row?.cliTwin ?? null, params);
      if (!("argv" in twin)) throw new Error(id);
      const words = twin.argv.map((word) => (/^[\w./:@-]+$/.test(word) ? word : `'${word}'`));
      expect(githubTwin(id, params)).toBe(["crewhaus", ...words].join(" "));
    }
    // The two that have none say why, in the contract's words.
    for (const id of ["me.links.github.start", "github.apps.key.replace"]) {
      expect(githubTwin(id, params)).toBeNull();
      const row = OPERATIONS.find((op) => op.id === id);
      expect(row?.noTwinReason).toBeString();
    }
  });

  test("the page goes only to a path of Home's that leads to GitHub", () => {
    const hex = "0a".repeat(24);
    const to = (body: object) => pathToGithub({ ok: true, body });
    expect(to({ formUrl: `/oauth/github/form/${hex}` })).toBe(`/oauth/github/form/${hex}`);
    expect(to({ url: `/oauth/github/go/${hex}` })).toBe(`/oauth/github/go/${hex}`);
    for (const url of [
      `https://evil.example/oauth/github/go/${hex}`,
      `//evil.example/oauth/github/go/${hex}`,
      `/oauth/github/go/${hex}/../../x`,
      `/oauth/github/go/${hex}?next=x`,
      `/oauth/github/user/${hex}`,
      `/oauth/github/go/${hex}\n`,
      undefined,
    ]) {
      expect(to({ url })).toBeNull();
    }
  });

  test("the outcomes are the contract's, and only Home's own result says what happened", () => {
    expect(Object.keys(OUTCOME_STEP).sort()).toEqual([...GITHUB_FLOW_OUTCOMES].sort());
    for (const outcome of GITHUB_FLOW_OUTCOMES) {
      const asked = askedOf({ flow: CMD, outcome });
      expect(asked).toEqual({ back: { ref: CMD, step: OUTCOME_STEP[outcome] }, app: null });
      const unknown = backModel(asked.back, null);
      expect(unknown).toMatchObject({ known: false, step: OUTCOME_STEP[outcome] });
      expect([unknown.heading, ...unknown.lines].join(". ")).toBe(
        "You're back from GitHub. This is how it stands.",
      );
      const result = { ref: CMD, outcome, connection: CON, heading: "Said", next: "By Home." };
      // Home's outcome decides, whatever the address says.
      expect(backModel({ ref: CMD, step: null }, result)).toEqual({
        known: true,
        step: OUTCOME_STEP[outcome],
        connection: CON,
        heading: "Said",
        lines: ["By Home."],
      });
    }
    expect(askedOf({ flow: "x", outcome: "constructor" }).back).toEqual({ ref: null, step: null });
    expect(askedOf({ app: CON })).toEqual({ back: null, app: CON });
    expect(askedOf(undefined)).toEqual({ back: null, app: null });
  });

  test("the choices make one request, and what is missing is tied to its field", () => {
    const body = (over: object) => connectBody({ ...EMPTY_CHOICES, ...over });
    expect(body({})).toEqual({
      body: { account: "personal", access: "read", issuesWrite: false },
    });
    expect(body({ where: "organization", org: " " })).toMatchObject({ field: "org" });
    expect(body({ where: "organization", org: "-x" })).toMatchObject({ field: "org" });
    expect(body({ elsewhere: true, host: "nowhere" })).toMatchObject({ field: "host" });
    expect(body({ elsewhere: true, host: " https://GHE.example.com/ " }).body).toMatchObject({
      host: "ghe.example.com",
    });
    // GitHub's own address is no other one, and a name typed before it was changed back is left.
    expect(body({ elsewhere: true, host: "github.com", org: "acme" }).body).toEqual({
      account: "personal",
      access: "read",
      issuesWrite: false,
    });
    expect(hostOf(undefined)).toBe("");
    expect([LOGIN_RE.source, HOST_RE.source]).toEqual([
      GITHUB_LOGIN_RE.source,
      GITHUB_HOST_RE.source,
    ]);
  });

  test("an account is linked as its login, without one, or says what linking needs", () => {
    const links = (...items: object[]) => ({ ok: true, body: { items } });
    const row = { id: LNK, provider: "github", principal: ME, state: "active" };
    const of = (over: object) =>
      accountModel({ self: ME, links: links(), apps: [app()], mayConnect: false, ...over });
    expect(of({ links: links({ ...row, login: "sam" }) }).links).toEqual([
      { id: LNK, line: "Linked as @sam on GitHub" },
    ]);
    expect(of({ links: links(row) }).links[0].line).toBe("Linked to a GitHub account");
    expect(of({}).state).toBe("ready");
    for (const other of [
      { ...row, principal: "prn_x" },
      { ...row, state: "revoked" },
      { ...row, provider: "slack" },
    ]) {
      expect(of({ links: links(other) }).state).toBe("ready");
    }
    const none = { apps: [app({ state: "creating" })] };
    expect(of(none).line).toBe("Ask Home's owner to connect GitHub.");
    expect(of({ ...none, mayConnect: true })).toEqual({
      state: "connect-first",
      line: "Connect GitHub first.",
    });
    expect(of({ links: { ok: false } }).line).toBe("Your linked accounts couldn't be read.");
    // Whoever may not read Home's apps is not told there is none.
    expect(of({ apps: null }).state).toBe("ready");
  });

  test("the page is a kind of connection, its module is embedded, and it assigns no markup", () => {
    const row = (destinations.CONNECTION_KINDS as Array<{ id: string; title: string }>).find(
      (kind) => kind.id === "github",
    );
    expect(row).toMatchObject({
      title: "GitHub",
      describe: "Which repositories your harnesses may use, through your own GitHub App.",
    });
    expect(integrationsAssets["/assets/js/views/github.js"]?.body).toBe(SOURCE);
    for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write"]) {
      expect(SOURCE.includes(banned)).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// The page itself
// ---------------------------------------------------------------------------

type Answer = { readonly status: number; readonly body: object };
type Sent = { readonly id: string; readonly path: string; readonly key: string | null } & {
  readonly body: Record<string, unknown>;
};

describe("the page, used", () => {
  let restore: () => void;
  let status: object;
  let flow: object | null;
  let links: object[];
  let may: Record<string, boolean>;
  let on: Record<string, () => Answer>;
  let sent: Sent[];
  let left: string[];
  let address: string[];
  let shown: AbortController;

  const receipt = (state = "succeeded", effects: object[] = []) => ({
    receipt: { id: CMD, state, effects },
  });
  const home = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const [path, query] = String(url).split("?") as [string, string?];
    if (path === "/api/v1") {
      return Response.json({ protocol: "crewhaus.hangar.v1", operations: OPERATIONS });
    }
    if (path === "/api/harnesses") {
      return Response.json({ harnesses: [{ id: HRN, specName: "steward" }] });
    }
    if (path === "/api/v1/me") {
      return Response.json({ principal: { id: ME }, grants: [], can: may });
    }
    if (path === "/api/v1/access/links") return Response.json({ items: links });
    if (path === "/api/v1/connections/github") {
      const asked = new URLSearchParams(query).get("flow");
      return Response.json({ ...status, ...(asked === null ? {} : { flow }) });
    }
    const op = OPERATIONS.find((row) => {
      const shape = row.path.replace(/\{\w+\}/g, "[^/]+");
      return row.method === init.method && new RegExp(`^${shape}$`).test(path);
    });
    if (op === undefined) throw new Error(`${init.method} ${path}`);
    sent.push({
      id: op.id,
      path,
      key: new Headers(init.headers).get("idempotency-key"),
      body: JSON.parse(String(init.body ?? "{}")),
    });
    const answer = on[op.id]?.() ?? { status: 200, body: receipt() };
    return Response.json(answer.body, { status: answer.status });
  };

  beforeAll(() => {
    restore = installFakeDom({
      fetch: home,
      window: {
        location: { assign: (path: string) => left.push(path) },
        history: {
          state: null,
          replaceState: (_s: unknown, _t: string, url: string) => address.push(url),
        },
      },
    });
  });
  afterAll(() => restore());
  beforeEach(() => {
    resetDiscovery();
    clearFakeDom();
    [status, flow, links, on, sent, left, address] = [statusOf(), null, [], {}, [], [], []];
    may = {
      "home.settings.manage": true,
      "home.registry.manage": true,
      "h.connection.manage": true,
      "self.preferences": true,
    };
    shown = new AbortController();
  });
  afterEach(() => shown.abort());

  const open = async (query: Record<string, string> = {}) => {
    const root = new FakeNode("main");
    fakeBody.appendChild(root);
    await renderGithub(root, { route: { query }, signal: shown.signal });
    await spoken();
    return root;
  };
  /** Let what is said be said: a region speaks a moment after it was cleared. */
  const spoken = async () => {
    await settled();
    await new Promise((done) => setTimeout(done, 90));
  };
  const all = (tag: string) => under(fakeBody).filter((n) => n.tag === tag);
  const press = async (label: string) => {
    const [control] = all("button").filter((n) => n.textContent === label);
    if (control === undefined) throw new Error(`no ${label}: ${fakeBody.textContent}`);
    control.focus();
    control.click();
    await spoken();
    return control;
  };
  const buttons = () => all("button").map((n) => n.textContent);
  const byId = (id: string) => fakeDocument.getElementById(id) as FakeNode;
  const focused = () => fakeDocument.activeElement.id;
  const hex = "0b".repeat(24);

  test("with no app it asks four things in order, and going on is one fresh command per press", async () => {
    status = EMPTY;
    on["github.apps.start"] = () => ({
      status: 200,
      body: { ...receipt(), connection: CON, formUrl: `/oauth/github/form/${hex}` },
    });
    const root = await open();
    expect(all("h3").map((n) => n.textContent)).toEqual([
      "Where are your repositories?",
      "What may harnesses do?",
      "Create the app on GitHub",
      "Choose repositories",
    ]);
    expect(root.textContent).toContain("It never merges. You review every change.");
    expect(root.textContent).toContain("Same as crewhaus github connect");
    // An organization needs its name: said at the field, which has focus, and nothing is sent.
    byId("github-where-organization").fire("change");
    await press("Continue to GitHub");
    expect([focused(), sent.length]).toEqual(["github-org", 0]);
    expect(byId("github-org").attrs["aria-describedby"]).toBe("github-org-error");
    expect(said.at(-1)).toBe("Type the organization's name on GitHub.");
    byId("github-org").value = "acme";
    byId("github-org").fire("input");
    byId("github-access-propose").fire("change");
    await press("Continue to GitHub");
    await press("Continue to GitHub");
    expect(left).toEqual([`/oauth/github/form/${hex}`, `/oauth/github/form/${hex}`]);
    expect(sent.map((s) => s.body)).toEqual([
      { account: "organization", org: "acme", access: "propose", issuesWrite: false },
      { account: "organization", org: "acme", access: "propose", issuesWrite: false },
    ]);
    expect(new Set(sent.map((s) => s.key)).size).toBe(2);
  });

  test("a refusal is said in Home's words where the button is, and what was typed stays", async () => {
    status = EMPTY;
    const message = "This browser has Home open at another address.";
    on["github.apps.start"] = () => ({
      status: 412,
      body: { error: { code: "precondition_failed", reason: "other_address", message } },
    });
    await open();
    byId("github-where-organization").fire("change");
    byId("github-org").value = "acme";
    byId("github-org").fire("input");
    const pressed = await press("Continue to GitHub");
    expect([focused(), said.at(-1), left]).toEqual(["github-go", message, []]);
    expect(pressed.parentNode?.textContent).toContain(message);
    expect(byId("github-org").value).toBe("acme");
    // An answer that names no page of Home's is not followed.
    on["github.apps.start"] = () => ({
      status: 200,
      body: { ...receipt(), connection: CON, formUrl: "https://evil.example/" },
    });
    await press("Continue to GitHub");
    expect(left).toEqual([]);
    expect(said.at(-1)).toContain("Home did not answer with a page to go to");
  });

  test("back from GitHub, Home's result is in the step it changed, which has focus, and is said", async () => {
    const result = (outcome: string, over = {}) => ({
      ref: CMD,
      outcome,
      connection: CON,
      heading: `Heading of ${outcome}`,
      next: "What is next.",
      ...over,
    });
    for (const [outcome, focus, apps] of [
      ["app-created", `github-app-${CON}`, [app({ installations: [] })]],
      ["app-pending", `github-app-${CON}`, [app({ state: "creating", installations: [] })]],
      // No card any more: the step of Connect it came from.
      ["app-failed", "github-step-create", [app({ connection: OTHER })]],
      ["installed", `github-repositories-${CON}`, [app({ connection: OTHER }), app()]],
      ["waiting", `github-repositories-${CON}`, [app()]],
      // No card to tie it to: at the top of the page.
      ["install-failed", "github-result", [app({ connection: OTHER })]],
      ["linked", "github-account", [app()]],
      ["already-linked", "github-account", [app()]],
      ["link-failed", "github-account", [app()]],
    ] as const) {
      clearFakeDom();
      address = [];
      flow = result(outcome);
      status = statusOf({ apps });
      await open({ flow: CMD, outcome });
      expect([outcome, focused()]).toEqual([outcome, focus]);
      expect(fakeDocument.activeElement.attrs["tabindex"]).toBe("-1");
      const texts = fakeDocument.activeElement.parentNode?.parentNode?.textContent ?? "";
      expect(texts).toContain(`Heading of ${outcome}`);
      expect(said.at(-1)).toBe(`Heading of ${outcome}. What is next.`);
      expect(address).toEqual(["#/connections/github"]);
    }
  });

  test("an address Home knows nothing of claims nothing, whatever outcome it names", async () => {
    for (const outcome of [...GITHUB_FLOW_OUTCOMES, "installed-for-sure", ""]) {
      for (const query of [
        { flow: CMD, outcome },
        { flow: "cmd_x", outcome },
      ] as const) {
        clearFakeDom();
        status = EMPTY;
        const root = await open(query);
        const words = `${root.textContent} ${said.join(" ")}`;
        expect(words).toContain("You're back from GitHub");
        expect(said.at(-1)).toBe("You're back from GitHub. This is how it stands.");
        expect(words).not.toMatch(/is created|is connected|is linked|was linked|approve|fail/i);
        expect(fakeDocument.activeElement).not.toBe(fakeBody);
        expect(address.at(-1)).toBe("#/connections/github");
      }
    }
  });

  test("Check now reads the page again, and focus is on its button with the result said", async () => {
    const root = await open();
    status = statusOf({ apps: [app({ installations: [], uninstalled: true })] });
    const note = "GitHub did not confirm that app's token is over.";
    on["github.installations.sync"] = () => ({
      status: 200,
      body: receipt("succeeded", [
        { kind: "sync", status: "done" },
        { kind: "lease", status: "failed", note },
      ]),
    });
    await press("Check now");
    expect(sent).toMatchObject([
      {
        id: "github.installations.sync",
        path: `/api/v1/connections/github/installations/${CON}/sync`,
      },
    ]);
    expect(focused()).toBe(`github-check-${CON}`);
    expect(buttons()).toContain("Install it again");
    expect(said.at(-1)).toBe(`Home has read this app on GitHub again. ${note}`);
    // A receipt that failed is no success, though the request was one.
    on["github.installations.sync"] = () => ({
      status: 200,
      body: { ...receipt("failed"), problem: "GitHub refused." },
    });
    await press("Check now");
    expect(said.at(-1)).toBe("Home could not read this app on GitHub. GitHub refused.");
    expect(root.textContent).not.toContain("Home has read this app on GitHub again");
  });

  test("Refresh now is offered where there is no access, and focus goes to the harness's line", async () => {
    const row = { harness: HRN, binding: "app", repo: "acme/app", verb: null };
    status = statusOf({ bound: [{ ...row, leaseUntil: null, why: "absent" }], truncated: true });
    const root = await open();
    expect(root.textContent).toContain("steward: acme/app. GitHub access has not been issued yet.");
    expect(root.textContent).toContain(`crewhaus github refresh --harness ${HRN}`);
    expect(root.textContent).toContain("There are more harnesses than this page shows.");
    on["github.leases.refresh"] = () => ({
      status: 200,
      body: { ...receipt("failed"), problem: "app: GitHub refused the access token (403)." },
    });
    await press("Refresh now");
    expect(focused()).toBe(`github-bound-${HRN}-app-refresh`);
    expect(said.at(-1)).toContain("steward did not get GitHub access. app: GitHub refused");
    on = {};
    status = statusOf({ bound: [{ ...row, leaseUntil: "2026-12-09T14:32:00.000Z", why: null }] });
    await press("Refresh now");
    expect(focused()).toBe(`github-bound-${HRN}-app`);
    expect(fakeDocument.activeElement.textContent).toMatch(
      /^steward: acme\/app\. GitHub access until .+; Home renews it while it runs\.$/,
    );
    expect(buttons()).not.toContain("Refresh now");
    expect(said.at(-1)).toBe("steward has GitHub access.");
  });

  test("Disconnect waits for the name, then names all that was left and where to go", async () => {
    await open();
    await press("Disconnect");
    const typed = all("input").find((n) => n.attrs["placeholder"] === NAME) as FakeNode;
    const go = all("button")
      .filter((n) => n.textContent === "Disconnect")
      .at(-1) as FakeNode;
    expect([go.disabled, sent.length]).toEqual([true, 0]);
    typed.value = NAME;
    typed.fire("input");
    expect(go.disabled).toBe(false);
    const settings = "https://github.com/settings/apps/crewhaus-for-acme";
    const notes = ["GitHub did not confirm that app's token is over.", "Its key is still kept."];
    on["github.disconnect"] = () => ({
      status: 200,
      body: {
        ...receipt("succeeded", [
          { kind: "connection", status: "done" },
          { kind: "lease", status: "failed", note: notes[0] },
          { kind: "secret", status: "failed", note: notes[1] },
        ]),
        next: `Remove the app on GitHub too: ${settings}.`,
      },
    });
    status = EMPTY;
    go.click();
    await spoken();
    expect(sent.at(-1)).toMatchObject({ id: "github.disconnect", body: { confirmName: NAME } });
    expect(focused()).toBe("github-result");
    expect(fakeDocument.activeElement.textContent).toBe(`${NAME} is disconnected`);
    const card = fakeDocument.activeElement.parentNode as FakeNode;
    for (const note of notes) expect(card.textContent).toContain(note);
    expect(under(card).find((n) => n.tag === "a")?.attrs).toMatchObject({
      href: settings,
      rel: "noopener noreferrer",
    });
  });

  test("a missing key is replaced from its file, and nothing of the file stays", async () => {
    status = statusOf({ apps: [app({ configured: { pem: false } })] });
    const root = await open();
    expect(root.textContent).toContain("Home does not have this app's key.");
    expect(root.textContent).toContain("a key never goes in argv");
    const input = all("input").find((n) => n.attrs["type"] === "file") as FakeNode;
    await press("Give Home this key");
    expect([focused(), sent.length]).toEqual([input.id, 0]);
    input.files = [{ name: "app.pem", text: async () => "the text of a key" }];
    input.value = "app.pem";
    on["github.apps.key.replace"] = () => ({
      status: 400,
      body: { error: { code: "invalid", message: "That is not an RSA private key." } },
    });
    await press("Give Home this key");
    expect(sent.at(-1)?.body).toEqual({ privateKey: "the text of a key" });
    expect([input.value, focused(), said.at(-1)]).toEqual([
      "",
      input.id,
      "That is not an RSA private key.",
    ]);
    expect(input.attrs["aria-invalid"]).toBe("true");
    expect(fakeBody.textContent).not.toContain("the text of a key");
  });

  test("a reader is offered nothing they may not do, and told who can", async () => {
    may = { "home.read": true };
    status = statusOf({
      note: "You need permission to manage Home's registry to see which harnesses use this.",
      apps: [app({ configured: { pem: false } }), app({ connection: OTHER, installations: [] })],
    });
    const root = await open();
    // Their own account is theirs to link, whoever they are.
    expect(buttons()).toEqual(["Link GitHub"]);
    expect(root.textContent).toContain("An owner of this Home can connect GitHub");
    expect(root.textContent).toContain("You need permission to manage Home's registry");
    expect(root.textContent).toContain(NAME);
    clearFakeDom();
    status = EMPTY;
    const bare = await open();
    expect(buttons()).toEqual([]);
    expect(bare.textContent).toContain("Ask Home's owner to connect GitHub.");
  });

  test("another account is behind a button that says whether it is open; an app's card is found by its id", async () => {
    await open({ app: CON });
    expect(focused()).toBe(`github-app-${CON}`);
    expect(all("li").some((n) => n.textContent.startsWith("Where are"))).toBe(false);
    const closed = byId("github-another");
    expect(closed.attrs["aria-expanded"]).toBe("false");
    await press("Connect another account");
    expect(byId("github-another").attrs["aria-expanded"]).toBe("true");
    expect(focused()).toBe("github-step-where");
    await press("Connect another account");
    expect(focused()).toBe("github-another");
    clearFakeDom();
    expect((await open({ app: OTHER })).textContent).toContain(
      "This Home has no GitHub App with that id.",
    );
  });

  test("a restarted app opens the steps with the same choices, on the one that starts it", async () => {
    status = statusOf({ apps: [app({ state: "creating", installations: [] })] });
    const root = await open();
    expect(root.textContent).toContain("Home removes this by itself.");
    await press("Start again");
    expect(focused()).toBe("github-step-create");
    expect(byId("github-org").value).toBe("acme");
    expect(byId("github-access-propose").checked).toBe(true);
    on["github.apps.start"] = () => ({
      status: 200,
      body: { ...receipt(), connection: OTHER, formUrl: `/oauth/github/form/${hex}` },
    });
    await press("Continue to GitHub");
    expect(sent.at(-1)?.body).toMatchObject({ org: "acme", access: "propose" });
  });

  test("a page that was left draws and says nothing more", async () => {
    const root = new FakeNode("main");
    fakeBody.appendChild(root);
    const drawing = renderGithub(root, {
      route: { query: { flow: CMD, outcome: "installed" } },
      signal: shown.signal,
    });
    shown.abort();
    await drawing;
    await spoken();
    expect([all("h2").length, said, address]).toEqual([0, [], []]);
  });
});
