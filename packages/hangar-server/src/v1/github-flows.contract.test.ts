/**
 * The three operations that send a person to GitHub, over a whole Home: each answers a path
 * on Home, the page there takes the browser that started it to GitHub, and the callback
 * finishes with the cookie the answer set. No answer, receipt or file holds a flow's state.
 * Started from another address than Home's own, each is refused before anything is written.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadAccessSnapshot, openAccess } from "@crewhaus/access-control";
import { IDEMPOTENCY_HEADER, mintId } from "@crewhaus/control-contract";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import {
  appendConnection,
  changeConnections,
  connectionSubjectDigest,
  foldStates,
} from "@crewhaus/control-records";
import { workspaceCommandsLedger } from "@crewhaus/control-service";
import { connectionsById } from "@crewhaus/github-app";
import { type FakeGitHub, fakeGitHub } from "service-fakes";
import { acceptInvite, signInFromBootLink } from "../__test__/browser";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { type TestServer, bootTestServer } from "../testkit";

const SLOW = 60_000; // a whole Home boots, and each flow asks a loopback GitHub

const APPS = "/api/v1/connections/github/apps";
const LINK = "/api/v1/me/links/github";
const APP_BODY = { account: "personal", access: "read", issuesWrite: false };

let keys = 0;
const key = () => ({ [IDEMPOTENCY_HEADER]: `flow-${++keys}` });

function receiptsOf(root: string): Record<string, unknown>[] {
  const fold = foldStates(workspaceCommandsLedger(root));
  if (!fold.ok) throw new Error(fold.reason);
  return [...fold.objects.values()].map((o) => o.record as Record<string, unknown>);
}

function everything(dir: string): string {
  return (readdirSync(dir, { recursive: true }) as string[])
    .map((name) => {
      try {
        return readFileSync(join(dir, name), "utf8");
      } catch {
        return "";
      }
    })
    .join("\n");
}

/** Follow a start answer as the browser that asked would, to the address on GitHub. */
async function follow(
  t: Pick<TestServer, "fetchRaw">,
  answer: { readonly body: Record<string, unknown>; readonly headers: Headers },
  field: "formUrl" | "url",
) {
  const path = answer.body[field] as string;
  expect(path).toMatch(
    field === "formUrl"
      ? /^\/oauth\/github\/form\/[0-9a-f]{48}$/
      : /^\/oauth\/github\/go\/[0-9a-f]{48}$/,
  );
  const set = answer.headers.get("set-cookie") ?? "";
  expect(set).toMatch(
    /^crewhaus_github_flow_[0-9a-f]{16}=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Lax; Path=\/oauth\/github\/; Max-Age=3600$/,
  );
  const cookie = set.split(";")[0] as string;
  // Another browser is refused, and does not use the page up.
  const elsewhere = await t.fetchRaw(path, { redirect: "manual" });
  expect(elsewhere.status).toBe(400);
  const page = await t.fetchRaw(path, { headers: { cookie }, redirect: "manual" });
  let target: string;
  let name = "";
  if (field === "formUrl") {
    expect(page.status).toBe(200);
    const doc = await page.text();
    const action = /<form method="post" action="([^"]+)">/.exec(doc)?.[1] ?? "";
    name = /&quot;name&quot;:&quot;([^&]*)&quot;/.exec(doc)?.[1] ?? "";
    target = action.replace(/&amp;/g, "&");
  } else {
    expect(page.status).toBe(302);
    target = page.headers.get("location") ?? "";
  }
  const state = new URL(target).searchParams.get("state") ?? "";
  expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(JSON.stringify(answer.body)).not.toContain(state);
  const back = (purpose: string, query: Record<string, string>, headers = {}) =>
    t.fetchRaw(`/oauth/github/${purpose}?${new URLSearchParams({ ...query, state })}`, {
      headers: { cookie, ...headers },
      redirect: "manual",
    });
  return { target, state, name, back };
}

const AT_PAGE = /^\/#\/connections\/github\?flow=(cmd_[0-9a-hjkmnp-tv-z]{26})&outcome=([a-z-]+)$/;

/** Where a way back sent a browser that is signed in: the receipt and the outcome it names. */
function arrived(answer: Response): { readonly ref: string; readonly outcome: string } {
  expect(answer.status).toBe(302);
  expect(answer.headers.get("cache-control")).toBe("no-store");
  expect(answer.headers.get("referrer-policy")).toBe("no-referrer");
  expect(answer.headers.get("set-cookie")).toMatch(
    /^crewhaus_github_flow_[0-9a-f]{16}=; .*Max-Age=0/,
  );
  const [, ref, outcome] = AT_PAGE.exec(answer.headers.get("location") ?? "") ?? [];
  if (ref === undefined || outcome === undefined) {
    throw new Error(`went to ${answer.headers.get("location")}`);
  }
  return { ref, outcome };
}

const STATUS = "/api/v1/connections/github";
type Told = { readonly heading: string; readonly next: string } & Record<string, unknown>;
/** What Home says of one way back, to whoever asks. */
const toldOf = async (home: V1Home, ref: string, secret?: string) => {
  const read = await home.call("GET", `${STATUS}?flow=${ref}`, {
    ...(secret !== undefined ? { secret } : {}),
  });
  expect(read.status).toBe(200);
  expect(SCHEMAS["githubStatus"]?.safeParse(read.body).success).toBe(true);
  return read.body["flow"] as Told | null;
};

describe("connecting GitHub from a browser", () => {
  let home: V1Home;
  let fake: FakeGitHub;
  beforeAll(async () => {
    fake = fakeGitHub();
    const server = { web: fake.url, api: fake.url };
    home = await v1Home({ github: { ports: { allowLoopback: true, serverFor: () => server } } });
  }, SLOW);
  afterAll(async () => {
    await home?.t.stop();
    await fake?.stop();
  });

  test(
    "an app, its installation and the owner's account are each connected through the answered address",
    async () => {
      const states: string[] = [];
      const start = await home.call("POST", APPS, { body: APP_BODY, headers: key() });
      expect(start.status).toBe(200);
      expect(SCHEMAS["githubAppStartAnswer"]?.safeParse(start.body).success).toBe(true);
      const con = start.body["connection"] as string;
      const create = await follow(home.t, start, "formUrl");
      states.push(create.state);
      expect(create.target).toStartWith("https://github.com/settings/apps/new?state=");
      const code = fake.submitManifest(
        { name: "CrewHaus for sam", default_permissions: { metadata: "read" } },
        { login: "sam", type: "User" },
      );
      const created = arrived(await create.back("manifest", { code }));
      expect(created.outcome).toBe("app-created");
      expect(await toldOf(home, created.ref)).toEqual({
        ref: created.ref,
        outcome: "app-created",
        connection: con,
        heading: "Your GitHub App is created",
        next: "Choose the repositories it may use.",
      });

      const install = await home.call("POST", `${APPS}/${con}/installations`, {
        body: {},
        headers: key(),
      });
      expect(install.status).toBe(200);
      expect(SCHEMAS["githubUrlAnswer"]?.safeParse(install.body).success).toBe(true);
      const pick = await follow(home.t, install, "url");
      states.push(pick.state);
      expect(pick.target).toContain("/installations/new?state=");
      const app = fake.apps().at(-1);
      if (app === undefined) throw new Error("no app");
      fake.install(app.id, { account: "sam", repos: ["sam/notes"] });
      const installed = arrived(await pick.back("setup", { setup_action: "install" }));
      expect(installed.outcome).toBe("installed");
      expect((await toldOf(home, installed.ref))?.heading).toBe("GitHub is connected");

      const link = await home.call("POST", LINK, { body: {}, headers: key() });
      expect(link.status).toBe(200);
      const sign = await follow(home.t, link, "url");
      states.push(sign.state);
      expect(sign.target).toContain("/login/oauth/authorize?");
      const signedIn = await sign.back("user", {
        code: fake.authorizeUser(app.clientId, { id: 4242, login: "sam" }),
      });
      const linkedAt = arrived(signedIn);
      expect(linkedAt.outcome).toBe("linked");
      expect((await toldOf(home, linkedAt.ref))?.heading).toBe("Your GitHub account is linked");
      const list = await home.call("GET", "/api/v1/access/links");
      expect(
        (list.body["items"] as Record<string, unknown>[]).filter((l) => l["login"] !== undefined),
      ).toMatchObject([{ principal: home.owner, provider: "github", login: "sam" }]);
      const read = loadAccessSnapshot(home.t.hangarRoot);
      const links = read.state === "present" ? read.snapshot.links : [];
      expect(links.filter((link) => link.provider !== "local")).toMatchObject([
        { principal: home.owner, provider: "github", verifiedVia: "github", state: "active" },
      ]);

      // Each way back is one command of the person who started it.
      const callbacks = receiptsOf(home.t.hangarRoot).filter(
        (r) => r["kind"] === "github.callback",
      );
      expect(callbacks.map((r) => [r["actor"], r["state"]])).toEqual([
        [home.owner, "succeeded"],
        [home.owner, "succeeded"],
        [home.owner, "succeeded"],
      ]);
      expect(callbacks.map((r) => r["id"])).toEqual([created.ref, installed.ref, linkedAt.ref]);
      const kept = everything(home.t.hangarRoot);
      for (const state of states) expect(kept).not.toContain(state);
      // What a way back came to is in Home's memory alone.
      for (const words of ["Choose the repositories", "Your harnesses can be given"]) {
        expect(kept).not.toContain(words);
      }
      // The link works once.
      expect((await sign.back("user", { code: "x" })).status).toBe(400);

      // Home's own answer to an account that is linked already, by whose it is.
      const signIn = async (id: number) => {
        const again = await home.call("POST", LINK, { body: {}, headers: key() });
        const flow = await follow(home.t, again, "url");
        const { ref, outcome } = arrived(
          await flow.back("user", {
            code: fake.authorizeUser(app.clientId, { id, login: "sam" }),
          }),
        );
        return { outcome, ...(await toldOf(home, ref)) };
      };
      expect(await signIn(4242)).toMatchObject({
        outcome: "already-linked",
        heading: "Your GitHub account was already linked to you",
        next: "There is nothing else to do here.",
      });
      const ana = await home.member("Ana", "viewer");
      const linked = await home.call("POST", "/api/v1/access/links", {
        body: { subject: "github:5151", principal: ana.principal },
        headers: key(),
      });
      expect(linked.status).toBe(200);
      const theirs = await signIn(5151);
      expect(theirs.outcome).toBe("link-failed");
      expect(theirs.next).toContain("github:5151 is already linked to Ana.");
      expect(theirs.next).toContain("owner can change who an account is linked to.");
    },
    SLOW,
  );

  test(
    "a flow's result is told to who started it, as often as they ask, and to no one else",
    async () => {
      const start = await home.call("POST", LINK, { body: {}, headers: key() });
      const flow = await follow(home.t, start, "url");
      const { ref } = arrived(await flow.back("user", { code: "never-issued" }));
      const mine = await toldOf(home, ref);
      expect(mine).toMatchObject({
        outcome: "link-failed",
        next: expect.stringContaining("Choose Link GitHub to try again."),
      });
      expect(await toldOf(home, ref)).toEqual(mine);
      expect(await toldOf(home, ref, await home.ownToken())).toEqual(mine);
      const invite = await openAccess(home.t.hangarRoot).createInvite(
        { principal: home.owner },
        { role: "maintainer", scope: "home" },
      );
      if (!invite.ok) throw new Error(invite.reason);
      const olu = await acceptInvite(home.t.fetchRaw, invite.result.code, "Olu");
      expect(await toldOf(home, ref, olu.session)).toBeNull();
      // Home's own key speaks for the owner: it reads the owner's flows, and no other member's.
      expect(await toldOf(home, ref, home.t.token)).toEqual(mine);
      const started = await home.call("POST", LINK, {
        body: {},
        headers: key(),
        secret: olu.session,
      });
      const { back } = await follow(home.t, started, "url");
      const olus = arrived(await back("user", { code: "never-issued" })).ref;
      expect(await toldOf(home, olus, olu.session)).toMatchObject({ outcome: "link-failed" });
      expect(await toldOf(home, olus, home.t.token)).toBeNull();
      expect(await toldOf(home, mintId("cmd"))).toBeNull();
      // Its receipt says how it ended, in the control service's own words.
      const receipt = await home.call("GET", `/api/v1/commands/${ref}`);
      expect(JSON.stringify(receipt.body)).not.toContain("to try again.");
      const wrong = await home.call("GET", `${STATUS}?flow=installed`);
      expect(wrong.status).toBe(400);
      expect((await home.call("GET", STATUS)).body).not.toHaveProperty("flow");
    },
    SLOW,
  );

  test(
    "a flow started with a personal token, or in a session that has ended, comes back to the plain page",
    async () => {
      const con = ((await home.call("GET", STATUS)).body["apps"] as { connection: string }[])[0]
        ?.connection;
      const [app] = fake.apps();
      if (app === undefined || con === undefined) throw new Error("no app");
      const signIn = async (secret: string, before = async () => {}) => {
        const start = await home.call("POST", LINK, {
          body: { app: con },
          headers: key(),
          secret,
        });
        expect(start.status).toBe(200);
        const flow = await follow(home.t, start, "url");
        await before();
        return flow.back("user", {
          code: fake.authorizeUser(app.clientId, { id: 4242, login: "sam" }),
        });
      };
      const heading = "<h1>Your GitHub account was already linked to you</h1>";
      const page = async (answer: Response) => {
        expect([answer.status, answer.headers.get("location")]).toEqual([200, null]);
        const text = await answer.text();
        expect(text).toContain(heading);
        expect(text).toContain('<a href="/">Back to Home</a>');
      };
      await page(await signIn(await home.ownToken()));
      // The same way for the app and its installation, started with Home's own key.
      const secret = home.t.token;
      const made = await home.call("POST", APPS, { body: APP_BODY, headers: key(), secret });
      expect([made.status, made.body["error"]]).toEqual([200, undefined]);
      const create = await follow(home.t, made, "formUrl");
      const code = fake.submitManifest(
        { name: create.name, default_permissions: { metadata: "read" } },
        { login: "sam", type: "User" },
      );
      const created = await create.back("manifest", { code });
      expect([created.status, await created.text()]).toEqual([
        200,
        expect.stringContaining("Open Home to choose the repositories it may use."),
      ]);
      const other = made.body["connection"] as string;
      const picked = await home.call("POST", `${APPS}/${other}/installations`, {
        body: {},
        headers: key(),
        secret,
      });
      const pick = await follow(home.t, picked, "url");
      const asked = await pick.back("setup", { setup_action: "request" });
      expect([asked.status, await asked.text()]).toEqual([
        200,
        expect.stringContaining("asked the organization's owners"),
      ]);
      // In a second browser of the owner's, signed out while GitHub was open.
      const minted = await home.t.api("/api/boot-ticket", { method: "POST" });
      const second = await signInFromBootLink(
        home.t.fetchRaw,
        (minted.body as { bootPath: string }).bootPath,
      );
      const out = async () => {
        const done = await home.call("POST", "/api/v1/auth/sign-out", {
          body: {},
          secret: second.session,
        });
        expect(done.status).toBe(200);
      };
      arrived(await signIn(second.session));
      await page(await signIn(second.session, out));
    },
    SLOW,
  );

  test(
    "the app is installed and linked from the address it was created at, or the one its owner moves it to",
    async () => {
      const app = fake.apps().at(-1);
      const status = await home.call("GET", "/api/v1/connections/github");
      const [view] = status.body["apps"] as { connection: string; settingsUrl: string }[];
      if (app === undefined || view === undefined) throw new Error("no app");
      const created = new URL(home.t.server.url);
      const other = `localhost:${created.port}`;
      const starts = [`${APPS}/${view.connection}/installations`, LINK];
      const from = (host: string, path: string) =>
        home.call("POST", path, {
          body: {},
          headers: { ...key(), host, origin: `http://${host}` },
        });
      const before = receiptsOf(home.t.hangarRoot).length;
      for (const path of starts) {
        const refused = await from(other, path);
        expect(`${path} ${refused.status}`).toBe(`${path} 412`);
        const error = refused.body["error"] as Record<string, unknown>;
        expect(error["reason"]).toBe("other_address");
        expect(error["message"]).toContain("Open Home there to do this");
        expect(error["message"]).toContain(created.origin);
        expect(error["message"]).toContain(`(${view.settingsUrl})`);
        expect(refused.headers.get("set-cookie")).toBeNull();
      }
      expect(receiptsOf(home.t.hangarRoot)).toHaveLength(before);

      // Its owner changes the app's addresses on GitHub: both start here now, under a
      // receipt that says the app's record changed, and no longer at the first address.
      fake.setHomepage(app.id, `http://${other}/`);
      const moved = await from(other, starts[0] as string);
      expect(moved.status).toBe(200);
      expect(moved.body["receipt"]).toMatchObject({
        effects: [
          { kind: "connection", ref: `home/connection/${view.connection}`, status: "done" },
        ],
      });
      const linked = await from(other, LINK);
      expect(linked.status).toBe(200);
      expect(linked.body["receipt"]).toMatchObject({ effects: [] });
      const left = await from(created.host, LINK);
      expect((left.body["error"] as Record<string, unknown>)["message"]).toContain(
        `to Home at http://${other}.`,
      );
    },
    SLOW,
  );

  test(
    "a browser on another address than Home takes for its own starts nothing, and is told what to set",
    async () => {
      const before = receiptsOf(home.t.hangarRoot).length;
      // What a proxy that serves Home over https passes on: the Host it was asked for.
      const host = new URL(home.t.server.url).host;
      const asked = async (origin: string) => {
        const refused = await home.call("POST", APPS, {
          body: APP_BODY,
          headers: { ...key(), origin },
        });
        expect(`${origin} ${refused.status}`).toBe(`${origin} 412`);
        expect(refused.headers.get("set-cookie")).toBeNull();
        return (refused.body["error"] as Record<string, unknown>)["message"] as string;
      };
      expect(await asked(`https://${host}`)).toContain(`Set links.baseUrl to https://${host} in`);
      // Home takes no such address as its own, so it does not say to set one.
      for (const origin of ["http://home.example.test", "null"]) {
        const says = await asked(origin);
        expect(says).not.toContain("links.baseUrl");
        expect(says).toContain("Open Home there");
      }
      expect(receiptsOf(home.t.hangarRoot)).toHaveLength(before);
    },
    SLOW,
  );

  test(
    "an app's address is answered whole or not at all, whatever its organization is called",
    async () => {
      const create = async (org: string, name?: string) => {
        const start = await home.call("POST", APPS, {
          body: { account: "organization", org, access: "read", issuesWrite: false },
          headers: key(),
        });
        const { name: proposed, back } = await follow(home.t, start, "formUrl");
        const code = fake.submitManifest(
          { name: name ?? proposed, default_permissions: { metadata: "read" } },
          { login: org },
        );
        expect(arrived(await back("manifest", { code })).outcome).toBe("app-created");
        const con = start.body["connection"] as string;
        const status = await home.call("GET", "/api/v1/connections/github");
        const view = (status.body["apps"] as Record<string, unknown>[]).find(
          (a) => a["connection"] === con,
        );
        const gone = await home.call("POST", `${APPS}/${con}/disconnect`, {
          body: { confirmName: view?.["name"] },
          headers: key(),
        });
        expect(gone.body["receipt"]).toMatchObject({ state: "succeeded" });
        return { proposed, url: view?.["settingsUrl"], next: gone.body["next"] as string };
      };
      const long = await create("widgets-and-gadgets-inc");
      expect(long.proposed).toBe("CrewHaus for widgets-and-gadget");
      const url =
        "https://github.com/organizations/widgets-and-gadgets-inc/settings/apps/crewhaus-for-widgets-and-gadget";
      expect(long.url).toBe(url);
      expect(long.next).toBe(`Remove the app on GitHub too: ${url}`);
      for (const unshown of [
        // Its owner gave it a longer name on GitHub.
        await create("acme", "CrewHaus for everyone at acme inc"),
        // The organization's own name is part of the address.
        await create(`acme-${"x".repeat(30)}`),
        // One that reads as a credential is covered wherever Home answers it.
        await create(["sk", "widgets-and-gadgets"].join("-")),
      ]) {
        expect(unshown.url).toBeNull();
        expect(unshown.next).toStartWith("Remove the app on GitHub too: ");
        expect(unshown.next).not.toContain("***");
        expect(unshown.next).not.toContain("https://");
      }
    },
    SLOW,
  );
});

describe("a Home with sign-in turned off", () => {
  test(
    "creates its app and records a request to install it, as this computer's own user",
    async () => {
      const fake = fakeGitHub();
      const server = { web: fake.url, api: fake.url };
      const t = bootTestServer({
        noAuth: true,
        github: { ports: { allowLoopback: true, serverFor: () => server } },
      });
      try {
        const post = async (path: string, body: unknown) => {
          const res = await t.fetchRaw(path, {
            method: "POST",
            headers: { "content-type": "application/json", ...key() },
            body: JSON.stringify(body),
          });
          const text = await res.text();
          expect(`${path} ${res.status} ${text}`).toStartWith(`${path} 200 `);
          return { body: JSON.parse(text) as Record<string, unknown>, headers: res.headers };
        };
        const start = await post(APPS, APP_BODY);
        const { name, back } = await follow(t, start, "formUrl");
        const code = fake.submitManifest(
          { name, default_permissions: { metadata: "read" } },
          { login: "sam", type: "User" },
        );
        const created = arrived(await back("manifest", { code }));
        const con = start.body["connection"] as string;
        // Nobody signs in here, so Home tells whoever asks.
        const read = await t.fetchRaw(`${STATUS}?flow=${created.ref}`);
        expect((await read.json()).flow).toMatchObject({ outcome: "app-created", connection: con });
        const pick = await follow(t, await post(`${APPS}/${con}/installations`, {}), "url");
        expect(arrived(await pick.back("setup", { setup_action: "request" })).outcome).toBe(
          "waiting",
        );
        const byId = connectionsById(t.hangarRoot);
        if (typeof byId === "string") throw new Error(byId);
        expect([...byId.values()].map((c) => [c.kind, c.state]).sort()).toEqual([
          ["github-app", "connected"],
          ["github-installation", "waiting"],
        ]);
        const owners = new Set([
          ...[...byId.values()].map((c) => c.owner),
          ...receiptsOf(t.hangarRoot).map((r) => r["actor"] as string),
        ]);
        expect([...owners]).toEqual([expect.stringMatching(/^local:#/)]);
        // An account is linked to someone who signs in: here nobody does, and nothing starts.
        const receipts = receiptsOf(t.hangarRoot).length;
        const link = await t.fetchRaw(LINK, {
          method: "POST",
          headers: { "content-type": "application/json", ...key() },
          body: "{}",
        });
        expect(link.status).toBe(412);
        expect(await link.text()).toContain("this Home has sign-in turned off");
        expect(link.headers.get("set-cookie")).toBeNull();
        expect(receiptsOf(t.hangarRoot)).toHaveLength(receipts);
      } finally {
        await t.stop();
        await fake.stop();
      }
    },
    SLOW,
  );
});

describe("a Home behind a trusted proxy", () => {
  test(
    "the person who started it is sent on to the page; another one the proxy names, or none, gets the plain one",
    async () => {
      const proof = ["proxy", "proof", "for", "github"].join("-");
      const fake = fakeGitHub();
      const server = { web: fake.url, api: fake.url };
      const home = await v1Home({
        github: { ports: { allowLoopback: true, serverFor: () => server } },
        prepare: ({ hangarRoot }) =>
          writeFileSync(
            join(hangarRoot, "settings.json"),
            JSON.stringify({
              access: {
                trustedProxy: {
                  header: "X-Auth-User",
                  hosts: [],
                  peers: ["127.0.0.0/8"],
                  secretDigest: new Bun.CryptoHasher("sha256").update(proof).digest("hex"),
                },
              },
            }),
          ),
      });
      try {
        const linked = await openAccess(home.t.hangarRoot).link(
          { principal: home.owner },
          { subject: "proxy:x-auth-user:ana@example.test", member: "Ana", create: true },
        );
        if (!linked.ok) throw new Error(linked.reason);
        const granted = await openAccess(home.t.hangarRoot).grant(
          { principal: home.owner },
          { member: "Ana", role: "owner", scope: "home" },
        );
        expect(granted.ok).toBe(true);
        const ben = await openAccess(home.t.hangarRoot).link(
          { principal: home.owner },
          { subject: "proxy:x-auth-user:ben@example.test", member: "Ben", create: true },
        );
        expect(ben.ok).toBe(true);
        const benIs = await openAccess(home.t.hangarRoot).grant(
          { principal: home.owner },
          { member: "Ben", role: "owner", scope: "home" },
        );
        expect(benIs.ok).toBe(true);
        const ana = { "x-auth-user": "ana@example.test", "crewhaus-proxy-secret": proof };
        for (const [headers, goesOn] of [
          [ana, true],
          // Another member the proxy names, in the browser that holds the flow's cookie.
          [{ ...ana, "x-auth-user": "ben@example.test" }, false],
          [{}, false],
          [{ "x-auth-user": "ana@example.test" }, false],
        ] as const) {
          const start = await home.call("POST", APPS, {
            body: APP_BODY,
            headers: { ...key(), ...ana },
            secret: null,
          });
          expect(start.status).toBe(200);
          const flow = await follow(home.t, start, "formUrl");
          const code = fake.submitManifest(
            { name: flow.name, default_permissions: { metadata: "read" } },
            { login: "ana", type: "User" },
          );
          const answer = await flow.back("manifest", { code }, headers);
          if (goesOn) expect(arrived(answer).outcome).toBe("app-created");
          else expect([answer.status, answer.headers.get("location")]).toEqual([200, null]);
        }
      } finally {
        await home.t.stop();
        await fake.stop();
      }
    },
    SLOW,
  );
});

describe("a Home whose own address is another one", () => {
  const OWN = "home.example.test";
  let home: V1Home;
  beforeAll(async () => {
    home = await v1Home({
      prepare: ({ hangarRoot }) =>
        writeFileSync(
          join(hangarRoot, "settings.json"),
          `${JSON.stringify({ links: { baseUrl: `https://${OWN}` } })}\n`,
        ),
    });
  }, SLOW);
  afterAll(async () => {
    await home?.t.stop();
  });

  test(
    "all three refuse to start there, name the address to open, and write nothing",
    async () => {
      const con = `con_${"0".repeat(26)}`;
      for (const [path, body] of [
        [APPS, APP_BODY],
        [`${APPS}/${con}/installations`, {}],
        [LINK, {}],
      ] as const) {
        for (const headers of [
          {},
          // The right Host, from a page at another origin.
          { host: OWN, origin: home.t.server.url },
        ] as Record<string, string>[]) {
          const refused = await home.call("POST", path, {
            body,
            headers: { ...key(), ...headers },
          });
          expect(`${path} ${refused.status}`).toBe(`${path} 412`);
          const error = refused.body["error"] as Record<string, unknown>;
          expect(error["code"]).toBe("precondition_failed");
          expect(error["message"]).toContain(`https://${OWN}`);
          expect(refused.headers.get("set-cookie")).toBeNull();
        }
      }
      // Home is open at the right address, and the proxy asks Home for another.
      const proxied = await home.call("POST", APPS, {
        body: APP_BODY,
        headers: { ...key(), origin: `https://${OWN}` },
      });
      expect(proxied.status).toBe(412);
      const says = (proxied.body["error"] as Record<string, unknown>)["message"];
      expect(says).toContain("Have the proxy pass on the Host it was asked for");
      expect(says).not.toContain("Open Home there");
      expect(receiptsOf(home.t.hangarRoot)).toEqual([]);
      expect(existsSync(join(home.t.hangarRoot, "connections"))).toBe(false);

      const there = await home.call("POST", APPS, {
        body: APP_BODY,
        headers: { ...key(), host: OWN, origin: `https://${OWN}` },
      });
      expect(there.status).toBe(200);
      expect(there.headers.get("set-cookie")).toContain("; Secure;");
    },
    SLOW,
  );

  test(
    "an app created at another address is refused there, and the person is not sent to open Home at it",
    async () => {
      const root = home.t.hangarRoot;
      const con = mintId("con");
      const line = {
        v: 1 as const,
        at: new Date().toISOString(),
        id: con,
        event: "added" as const,
        state: "creating" as const,
        kind: "github-app" as const,
        provider: "github" as const,
        owner: mintId("prn"),
        subjectDigest: await connectionSubjectDigest(root, "github", `app:${con}`),
        access: "read" as const,
        issuesWrite: false,
        webhooks: false,
      };
      expect((await appendConnection(root, line)).ok).toBe(true);
      const connected = { ...line, event: "state" as const, state: "connected" as const, appId: 7 };
      expect((await appendConnection(root, connected)).ok).toBe(true);
      const was = "http://127.0.0.1:7777";
      const named = await changeConnections(root, (held) =>
        held.name(con, { label: "x", host: "github.com", slug: "x", homeOrigin: was }),
      );
      expect(named.ok).toBe(true);
      const refused = await home.call("POST", `${APPS}/${con}/installations`, {
        body: {},
        headers: { ...key(), host: OWN, origin: `https://${OWN}` },
      });
      expect(refused.status).toBe(412);
      const says = (refused.body["error"] as Record<string, unknown>)["message"];
      expect(says).toContain(`GitHub sends people back from this app to Home at ${was}.`);
      expect(says).toContain(`change ${was} to https://${OWN}`);
      expect(says).not.toContain("Open Home there");
    },
    SLOW,
  );
});
