/**
 * GitHub's callbacks against `fakeGitHub`: a flow completes only in the browser that
 * started it, a person's GitHub token is revoked whatever happens and kept nowhere, a
 * conversion stores the app's secrets before its record moves and trades its code once,
 * and the callbacks are served on Home's own door, never on the webhook door.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { writeHomeInstallationBinding } from "@crewhaus/control-records";
import { wireControl } from "@crewhaus/control-service";
import {
  FLOW_COOKIE,
  PRESETS,
  configuredOf,
  connectionsById,
  convertManifest,
  createAppRecord,
  noteFlow,
  pendingConversions,
  readClient,
  recordWaiting,
  startFlow,
  storeConverted,
  takeFlow,
} from "@crewhaus/github-app";
import type { Secrets } from "@crewhaus/secrets-manager";
import { type FakeGitHub, fakeGitHub } from "service-fakes";
import {
  HARNESS_ID,
  type TestHome,
  rebindAt,
  removeRoots,
  seedHome,
} from "../../github-app/src/test-helpers";
import {
  type GithubServing,
  githubCallback,
  githubInstallationsSweep,
  githubLeaseSweep,
  githubReceiver,
} from "./github";
import { createIngress } from "./ingress";

afterAll(removeRoots);

const HOST = "127.0.0.1:7777";

type Linked = { principal: string; subject: string };

function servingOf(
  home: TestHome,
  linkSelf: GithubServing["linkSelf"],
  secrets: Secrets = home.secrets,
): GithubServing {
  return {
    hangarRoot: home.hangarRoot,
    secrets: async () => secrets,
    ports: home.ports,
    now: Date.now,
    ...(linkSelf !== undefined ? { linkSelf } : {}),
  };
}

function back(purpose: string, query: Record<string, string>, cookie?: string): Request {
  return new Request(`http://${HOST}/oauth/github/${purpose}?${new URLSearchParams(query)}`, {
    headers: {
      host: HOST,
      ...(cookie !== undefined ? { cookie: `${FLOW_COOKIE}=${cookie}` } : {}),
    },
  });
}

/** Every file under `dir`, read as text, joined. */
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

const userCalls = (fake: FakeGitHub) =>
  fake.requests().filter((r) => r.includes("/login/oauth/access_token") || / \/user\b/.test(r));

async function userFlow(fake: FakeGitHub, home: TestHome, principal: string) {
  const flow = startFlow(home.hangarRoot, {
    purpose: "user",
    principal,
    host: HOST,
    connection: home.app.con,
  });
  const client = await readClient(home.secrets, home.app.appId);
  const code = fake.authorizeUser(client?.clientId ?? "", { id: 9001, login: "someone" });
  return { ...flow, code };
}

describe("a person linking their GitHub account", () => {
  test("without the starting browser's cookie, or with another flow's, nothing is traded, linked or kept", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const links: Linked[] = [];
      const serving = servingOf(home, async (principal, subject) => {
        links.push({ principal, subject });
        return { ok: true };
      });
      const mine = await userFlow(fake, home, mintId("prn"));
      const other = startFlow(home.hangarRoot, {
        purpose: "user",
        principal: mintId("prn"),
        host: HOST,
        connection: home.app.con,
      });
      for (const cookie of [undefined, other.browser]) {
        const answer = await githubCallback(
          back("user", { state: mine.state, code: mine.code }, cookie),
          serving,
        );
        expect(answer?.status).toBe(400);
      }
      expect(userCalls(fake)).toEqual([]);
      expect(fake.revokedUserTokens()).toEqual([]);
      expect(links).toEqual([]);
    } finally {
      await fake.stop();
    }
  });

  test("with it, the flow's own person is linked, and the token is revoked once and kept nowhere", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const principal = mintId("prn");
      const links: Linked[] = [];
      const serving = servingOf(home, async (p, subject) => {
        links.push({ principal: p, subject });
        return { ok: true };
      });
      const flow = await userFlow(fake, home, principal);
      const answer = await githubCallback(
        back("user", { state: flow.state, code: flow.code }, flow.browser),
        serving,
      );
      expect(answer?.status).toBe(200);
      const page = (await answer?.text()) ?? "";
      expect(page).toContain("<h1>Your GitHub account is linked</h1>");
      expect(page).toContain('<html lang="en">');
      expect(page).not.toContain("<script");
      expect(answer?.headers.get("set-cookie")).toContain("Max-Age=0");
      expect(links).toEqual([{ principal, subject: "github:9001" }]);
      const revoked = fake.revokedUserTokens();
      expect(revoked).toHaveLength(1);
      const token = revoked[0] as string;
      expect(page).not.toContain(token);
      expect(everything(home.hangarRoot)).not.toContain(token);
      expect(everything(home.harnessDir)).not.toContain(token);
      // The state works once.
      const again = await githubCallback(
        back("user", { state: flow.state, code: flow.code }, flow.browser),
        serving,
      );
      expect(again?.status).toBe(400);
    } finally {
      await fake.stop();
    }
  });

  test("a link Home refuses still revokes the token, once, and says so", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const serving = servingOf(home, async () => ({
        ok: false,
        reason: "that GitHub account is linked to someone else.",
      }));
      const flow = await userFlow(fake, home, mintId("prn"));
      const answer = await githubCallback(
        back("user", { state: flow.state, code: flow.code }, flow.browser),
        serving,
      );
      expect(answer?.status).toBe(502);
      expect(await answer?.text()).toContain(
        "GitHub did not finish: that GitHub account is linked to someone else.",
      );
      expect(fake.revokedUserTokens()).toHaveLength(1);
    } finally {
      await fake.stop();
    }
  });
});

describe("registering the app", () => {
  test("the app's secrets are stored before its record moves, and its code is traded once", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const created = await createAppRecord(
        { hangarRoot: home.hangarRoot, secrets: home.secrets, ports: home.ports },
        {
          owner: mintId("prn"),
          host: "github.com",
          access: "read",
          issuesWrite: false,
          webhooks: false,
        },
      );
      if (!created.ok) throw new Error(created.reason);
      const statesAtStore: string[] = [];
      const watched = new Proxy(home.secrets, {
        get(target, prop, receiver) {
          const real = Reflect.get(target, prop, receiver);
          if (prop !== "rotate" || typeof real !== "function") return real;
          return (...args: unknown[]) => {
            const byId = connectionsById(home.hangarRoot);
            statesAtStore.push(
              typeof byId === "string" ? byId : (byId.get(created.con)?.state ?? ""),
            );
            return real.apply(target, args);
          };
        },
      });
      const serving = servingOf(home, undefined, watched);
      const conversions = () => fake.requests().filter((r) => r.includes("/conversions")).length;
      const before = conversions();
      const flow = startFlow(home.hangarRoot, {
        purpose: "manifest",
        principal: mintId("prn"),
        host: HOST,
        connection: created.con,
      });
      const code = fake.submitManifest(
        { name: created.name, default_permissions: PRESETS.read },
        { login: "acme" },
      );
      const answer = await githubCallback(
        back("manifest", { state: flow.state, code }, flow.browser),
        serving,
      );
      expect(answer?.status).toBe(200);
      expect(await answer?.text()).toContain("<h1>GitHub is connected</h1>");
      expect(statesAtStore.length).toBeGreaterThan(0);
      expect(statesAtStore.every((s) => s === "creating")).toBe(true);
      const byId = connectionsById(home.hangarRoot);
      const app = typeof byId === "string" ? undefined : byId.get(created.con);
      expect(app?.state).toBe("connected");
      expect(await configuredOf(home.secrets, app?.appId as number)).toMatchObject({ pem: true });
      const replay = await githubCallback(
        back("manifest", { state: flow.state, code }, flow.browser),
        serving,
      );
      expect(replay?.status).toBe(400);
      expect(conversions() - before).toBe(1);
    } finally {
      await fake.stop();
    }
  });
});

describe("installing the app", () => {
  test("an install syncs the app; a request to the organization's owners is recorded as waiting", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const serving = servingOf(home, undefined);
      const installed = startFlow(home.hangarRoot, {
        purpose: "setup",
        principal: mintId("prn"),
        host: HOST,
        connection: home.app.con,
      });
      const answer = await githubCallback(
        back("setup", { state: installed.state, setup_action: "install" }, installed.browser),
        serving,
      );
      expect(answer?.status).toBe(200);
      expect(await answer?.text()).toContain("<h1>GitHub is connected</h1>");

      const requested = startFlow(home.hangarRoot, {
        purpose: "setup",
        principal: mintId("prn"),
        host: HOST,
        connection: home.app.con,
      });
      const asked = await githubCallback(
        back("setup", { state: requested.state, setup_action: "request" }, requested.browser),
        serving,
      );
      expect(asked?.status).toBe(200);
      const byId = connectionsById(home.hangarRoot);
      const waiting =
        typeof byId === "string"
          ? []
          : [...byId.values()].filter(
              (c) => c.kind === "github-installation" && c.state === "waiting",
            );
      expect(waiting).toHaveLength(1);
    } finally {
      await fake.stop();
    }
  });
});

describe("the webhook door", () => {
  test("serves no browser callback", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const serving = servingOf(home, async () => ({ ok: true }));
      const flow = await userFlow(fake, home, mintId("prn"));
      const control = wireControl(
        {
          hangarRoot: home.hangarRoot,
          supervisorFor: () => undefined,
          drainRequest: () => async () => undefined,
          identity: { username: "sam", hostname: "laptop" },
          now: Date.now,
          hostBootedAt: () => Date.now() - 86_400_000,
          probe: { isAlive: () => true, startTimeMs: () => undefined },
        },
        { mode: "server" },
      );
      const ingress = createIngress({
        hangarRoot: home.hangarRoot,
        receivers: [githubReceiver(serving)],
        control,
        now: Date.now,
        onWarn: () => undefined,
      });
      const answer = await ingress.fetch(
        back("user", { state: flow.state, code: flow.code }, flow.browser),
      );
      expect(answer.status).toBe(404);
      expect(userCalls(fake)).toEqual([]);
    } finally {
      await fake.stop();
    }
  });
});

describe("the installations sweep", () => {
  test("completes a conversion whose key was stored, and syncs an app with an installation waiting", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const githubHome = { hangarRoot: home.hangarRoot, secrets: home.secrets, ports: home.ports };
      // A conversion that stored its key and stopped there.
      const created = await createAppRecord(githubHome, {
        owner: mintId("prn"),
        host: "github.com",
        access: "read",
        issuesWrite: false,
        webhooks: true,
      });
      if (!created.ok) throw new Error(created.reason);
      const flow = startFlow(home.hangarRoot, {
        purpose: "manifest",
        principal: mintId("prn"),
        host: HOST,
        connection: created.con,
      });
      const taken = takeFlow(home.hangarRoot, flow.state, {
        purpose: "manifest",
        host: HOST,
        browser: flow.browser,
        now: Date.now,
      });
      if (taken === undefined) throw new Error("not taken");
      const code = fake.submitManifest(
        { name: created.name, default_permissions: PRESETS.read },
        { login: "acme" },
      );
      const app = await convertManifest(home.ports, home.ports.serverFor("github.com"), code);
      await storeConverted(githubHome, app);
      noteFlow(home.hangarRoot, taken.digest, {
        ...taken.flow,
        converted: {
          id: app.id,
          slug: app.slug,
          ownerId: app.owner.id,
          ownerLogin: app.owner.login,
          ownerType: app.owner.type,
        },
      });
      expect(pendingConversions(home.hangarRoot)).toHaveLength(1);
      // An installation an owner approved since it was requested.
      expect(await recordWaiting(githubHome, home.app.con, mintId("prn"))).toBeDefined();
      fake.install(home.app.appId, { account: "acme-two", repos: ["acme-two/tools"] });
      const warned: string[] = [];
      const listsBefore = fake.requests().filter((r) => r.includes("/app/installations")).length;
      await githubInstallationsSweep(servingOf(home, undefined)).run({
        now: Date.now(),
        jobs: {} as never,
        home: {} as never,
        warn: (m) => warned.push(m),
      });
      expect(warned).toEqual([]);
      const byId = connectionsById(home.hangarRoot);
      if (typeof byId === "string") throw new Error(byId);
      expect(byId.get(created.con)?.state).toBe("connected");
      expect(pendingConversions(home.hangarRoot)).toEqual([]);
      expect(
        [...byId.values()].filter((c) => c.kind === "github-installation" && c.state === "waiting"),
      ).toEqual([]);
      expect(
        fake.requests().filter((r) => r.includes("/app/installations")).length,
      ).toBeGreaterThan(listsBefore);
    } finally {
      await fake.stop();
    }
  });
});

describe("the leases sweep", () => {
  test("mints what a binding may have, ends what it may not, and opens no secret store for nothing", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const listed = [{ id: HARNESS_ID, dir: home.harnessDir }];
      let opened = 0;
      const serving: GithubServing = {
        ...servingOf(home, undefined),
        secrets: async () => {
          opened += 1;
          return home.secrets;
        },
        registered: () => listed,
      };
      const warned: string[] = [];
      const run = () =>
        githubLeaseSweep(serving).run({
          now: Date.now(),
          jobs: {} as never,
          home: { liveHarnesses: () => listed } as never,
          warn: (m) => warned.push(m),
        });
      await run();
      expect(fake.issuedTokens()).toHaveLength(1);
      await run();
      expect(fake.issuedTokens()).toHaveLength(1);
      // Bound to read since: the token that could write ends, and the next cannot.
      await rebindAt(home, "read");
      await run();
      const [wrote, reads] = fake.issuedTokens();
      expect(fake.revokedTokens()).toEqual([wrote?.token as string]);
      expect(Object.values(reads?.permissions ?? {})).not.toContain("write");
      expect(warned).toEqual([]);
      // Nothing is bound any more: the last token ends, and then there is nothing to open.
      await writeHomeInstallationBinding(home.hangarRoot, {
        harness: HARNESS_ID,
        name: "app",
        binding: null,
      });
      await run();
      expect(fake.revokedTokens()).toHaveLength(2);
      const before = opened;
      await run();
      expect(opened).toBe(before);
      // The harness's own file still names the binding, and is told what to do.
      expect(warned.every((m) => m.includes("Home has no record of this binding"))).toBe(true);
    } finally {
      await fake.stop();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.
});
