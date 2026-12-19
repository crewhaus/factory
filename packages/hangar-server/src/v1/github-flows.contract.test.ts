/**
 * The three operations that send a person to GitHub, over a whole Home: each answers a path
 * on Home, the page there takes the browser that started it to GitHub, and the callback
 * finishes with the cookie the answer set. No answer, receipt or file holds a flow's state.
 * Started from another address than Home's own, each is refused before anything is written.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadAccessSnapshot } from "@crewhaus/access-control";
import { IDEMPOTENCY_HEADER } from "@crewhaus/control-contract";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import { foldStates } from "@crewhaus/control-records";
import { workspaceCommandsLedger } from "@crewhaus/control-service";
import { type FakeGitHub, fakeGitHub } from "service-fakes";
import { type V1Home, v1Home } from "../__test__/v1-home";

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

  /** Follow a start answer as the browser that asked would, to the address on GitHub. */
  async function follow(answer: Awaited<ReturnType<V1Home["call"]>>, field: "formUrl" | "url") {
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
    const elsewhere = await home.t.fetchRaw(path, { redirect: "manual" });
    expect(elsewhere.status).toBe(400);
    const page = await home.t.fetchRaw(path, { headers: { cookie }, redirect: "manual" });
    let target: string;
    if (field === "formUrl") {
      expect(page.status).toBe(200);
      const action = /<form method="post" action="([^"]+)">/.exec(await page.text())?.[1] ?? "";
      target = action.replace(/&amp;/g, "&");
    } else {
      expect(page.status).toBe(302);
      target = page.headers.get("location") ?? "";
    }
    const state = new URL(target).searchParams.get("state") ?? "";
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(answer.body)).not.toContain(state);
    const back = (purpose: string, query: Record<string, string>) =>
      home.t.fetchRaw(`/oauth/github/${purpose}?${new URLSearchParams({ ...query, state })}`, {
        headers: { cookie },
      });
    return { target, state, back };
  }

  test(
    "an app, its installation and the owner's account are each connected through the answered address",
    async () => {
      const states: string[] = [];
      const start = await home.call("POST", APPS, { body: APP_BODY, headers: key() });
      expect(start.status).toBe(200);
      expect(SCHEMAS["githubAppStartAnswer"]?.safeParse(start.body).success).toBe(true);
      const con = start.body["connection"] as string;
      const create = await follow(start, "formUrl");
      states.push(create.state);
      expect(create.target).toStartWith("https://github.com/settings/apps/new?state=");
      const code = fake.submitManifest(
        { name: "CrewHaus for sam", default_permissions: { metadata: "read" } },
        { login: "sam", type: "User" },
      );
      const created = await create.back("manifest", { code });
      expect(await created.text()).toContain("<h1>Your GitHub App is created</h1>");
      expect(created.status).toBe(200);

      const install = await home.call("POST", `${APPS}/${con}/installations`, {
        body: {},
        headers: key(),
      });
      expect(install.status).toBe(200);
      expect(SCHEMAS["githubUrlAnswer"]?.safeParse(install.body).success).toBe(true);
      const pick = await follow(install, "url");
      states.push(pick.state);
      expect(pick.target).toContain("/installations/new?state=");
      const app = fake.apps().at(-1);
      if (app === undefined) throw new Error("no app");
      fake.install(app.id, { account: "sam", repos: ["sam/notes"] });
      const installed = await pick.back("setup", { setup_action: "install" });
      expect(await installed.text()).toContain("<h1>GitHub is connected</h1>");

      const link = await home.call("POST", LINK, { body: {}, headers: key() });
      expect(link.status).toBe(200);
      const sign = await follow(link, "url");
      states.push(sign.state);
      expect(sign.target).toContain("/login/oauth/authorize?");
      const signedIn = await sign.back("user", {
        code: fake.authorizeUser(app.clientId, { id: 4242, login: "sam" }),
      });
      expect(await signedIn.text()).toContain("<h1>Your GitHub account is linked</h1>");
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
      const kept = everything(home.t.hangarRoot);
      for (const state of states) expect(kept).not.toContain(state);
      // The link works once.
      expect((await sign.back("user", { code: "x" })).status).toBe(400);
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
          expect(`${path} ${refused.status}`).toBe(`${path} 409`);
          const error = refused.body["error"] as Record<string, unknown>;
          expect(error["code"]).toBe("precondition_failed");
          expect(error["message"]).toContain(`https://${OWN}`);
          expect(refused.headers.get("set-cookie")).toBeNull();
        }
      }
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
});
