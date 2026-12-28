/**
 * GitHub's callbacks against `fakeGitHub`: a flow completes only in the browser that
 * started it, a person's GitHub token is revoked whatever happens and kept nowhere, a
 * conversion stores the app's secrets before its record moves and trades its code once,
 * every change to Home's records is made under a receipt of the person who started the flow
 * (or the scheduler's, for a sweep), and the callbacks are served on Home's own door, never on the webhook door.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type GithubFlowOutcome,
  type ReceiptEffect,
  mintId,
  parseLinkSubject,
} from "@crewhaus/control-contract";
import * as records from "@crewhaus/control-records";
import {
  appendConnection,
  changeConnections,
  connectionLineFrom,
  foldStates,
  writeHomeInstallationBinding,
} from "@crewhaus/control-records";
import { unfinishedLines, wireControl, workspaceCommandsLedger } from "@crewhaus/control-service";
import * as githubApp from "@crewhaus/github-app";
import {
  type Flow,
  type FlowBinding,
  type FlowPurpose,
  LIST_LIMIT,
  PRESETS,
  configuredOf,
  connectionsById,
  convertManifest,
  createAppRecord,
  flowCookieName,
  noClient,
  noHost,
  noKey,
  noServer,
  noteFlow,
  pendingConversions,
  readClient,
  recordWaiting,
  refreshLeases,
  startFlow,
  storeConverted,
  takeFlow,
} from "@crewhaus/github-app";
import type { HomeSecrets } from "@crewhaus/secrets-manager";
import { readLease } from "@crewhaus/tool-codehost/credentials";
import { type FakeGitHub, fakeGitHub } from "service-fakes";
import {
  HARNESS_ID,
  REVOKE,
  type TestHome,
  interrupting,
  rebindAt,
  removeRoots,
  seedHome,
  shownOn,
  timeOf,
  twoServers,
} from "../../github-app/src/test-helpers";
import {
  type GithubReturn,
  type GithubServing,
  type KeptResult,
  type SelfLinked,
  flowResults,
  githubCallback,
  githubInstallationsSweep,
  githubLeaseSweep,
  githubReceiver,
} from "./github";
import { createIngress } from "./ingress";

afterAll(removeRoots);

const HOST = "127.0.0.1:7777";

type Linked = { principal: string; subject: string };

/** Home's own control service, writing receipts under this Home's root. */
const controlOf = (hangarRoot: string) =>
  wireControl(
    {
      hangarRoot,
      supervisorFor: () => undefined,
      drainRequest: () => async () => undefined,
      identity: { username: "sam", hostname: "laptop" },
      now: Date.now,
      hostBootedAt: () => Date.now() - 86_400_000,
      probe: { isAlive: () => true, startTimeMs: () => undefined },
    },
    { mode: "server" },
  );

/** Home's workspace receipts, oldest first. */
function receiptsOf(home: TestHome): readonly Record<string, unknown>[] {
  const fold = foldStates(workspaceCommandsLedger(home.hangarRoot));
  if (!fold.ok) throw new Error(fold.reason);
  return [...fold.objects.values()].map((o) => o.record as Record<string, unknown>);
}

function servingOf(
  home: TestHome,
  linkSelf: GithubServing["linkSelf"],
  secrets: HomeSecrets = home.secrets,
): GithubServing {
  const control = controlOf(home.hangarRoot);
  return {
    submit: (request, effect) => control.commands.submit(request, effect),
    hangarRoot: home.hangarRoot,
    secrets: async () => secrets,
    ports: home.ports,
    now: Date.now,
    ...(linkSelf !== undefined ? { linkSelf } : {}),
  };
}

function back(purpose: string, query: Record<string, string>, flow?: FlowBinding): Request {
  return new Request(`http://${HOST}/oauth/github/${purpose}?${new URLSearchParams(query)}`, {
    headers: {
      host: HOST,
      ...(flow !== undefined ? { cookie: `${flowCookieName(flow.digest)}=${flow.browser}` } : {}),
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

/** Run the installations sweep once; answers what it warned. */
async function sweep(serving: GithubServing, now = Date.now()): Promise<readonly string[]> {
  const warned: string[] = [];
  await githubInstallationsSweep(serving).run({
    now,
    jobs: {} as never,
    home: {} as never,
    warn: (m) => warned.push(m),
  });
  return warned;
}

/** Home's connection log as it is on disk: each line names the command it was written under. */
const recordedUnder = (home: TestHome): string => everything(join(home.hangarRoot, "connections"));

/** Home's record of `con` loses the server it is on. */
const forgetServer = (home: TestHome, con: string) =>
  changeConnections(home.hangarRoot, (held) => {
    const { host: _host, ...rest } = held.subjects.get(con) ?? { label: "x" };
    held.name(con, rest);
  });

/** Give the app another name: one with quotes in it is escaped on a page, and in a command. */
const nameWith = (home: TestHome, label: string) =>
  changeConnections(home.hangarRoot, (held) =>
    held.name(home.app.con, { ...held.subjects.get(home.app.con), label }),
  );

/** What a person reads on the page a callback answered with. */
const shown = async (answer: Response | undefined) => shownOn((await answer?.text()) ?? "");

const userCalls = (fake: FakeGitHub) =>
  fake.requests().filter((r) => r.includes("/login/oauth/access_token") || / \/user\b/.test(r));

async function userFlow(fake: FakeGitHub, home: TestHome, principal: string) {
  const flow = startFlow(home.hangarRoot, {
    purpose: "user",
    principal,
    host: HOST,
    connection: home.app.con,
  });
  const client = await readClient(home.secrets, home.app.con);
  const code = fake.authorizeUser(client?.clientId ?? "", { id: 9001, login: "someone" });
  return { ...flow, code };
}

describe("a person linking their GitHub account", () => {
  test("where Home cannot read the app's server, GitHub is not asked and the page says why", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const flow = await userFlow(fake, home, mintId("prn"));
      await forgetServer(home, home.app.con);
      const linked: Linked[] = [];
      const answer = await githubCallback(
        back("user", { state: flow.state, code: flow.code }, flow),
        servingOf(home, async (principal, subject) => {
          linked.push({ principal, subject });
          return { ok: true };
        }),
      );
      expect(answer?.status).toBe(502);
      expect(await shown(answer)).toContain(noHost(home.hangarRoot, home.app.con));
      expect(userCalls(fake)).toEqual([]);
      expect(linked).toEqual([]);
    } finally {
      await fake.stop();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.

  test("on two servers that number apps and people alike, each is signed in to and linked as its own", async () => {
    const fakes = [fakeGitHub(), fakeGitHub()] as const;
    try {
      const { home, one, two } = await twoServers(fakes);
      const links: Linked[] = [];
      for (const app of [one, two]) {
        const principal = mintId("prn");
        const flow = startFlow(home.hangarRoot, {
          purpose: "user",
          principal,
          host: HOST,
          connection: app.con,
        });
        const { clientId } = app.fake.apps()[0] as { clientId: string };
        const code = app.fake.authorizeUser(clientId, { id: 9001, login: "someone" });
        const answer = await githubCallback(back("user", { state: flow.state, code }, flow), {
          ...servingOf(home as unknown as TestHome, async (p, subject) => {
            links.push({ principal: p, subject });
            return { ok: true };
          }),
        });
        expect(answer?.status).toBe(200);
        expect(app.fake.revokedUserTokens()).toHaveLength(1);
        expect(links.at(-1)).toEqual({ principal, subject: `github:${app.host}:9001` });
        expect(parseLinkSubject(links.at(-1)?.subject)).toBe("github");
      }
    } finally {
      for (const fake of fakes) await fake.stop();
    }
  }, 60_000); // Two apps are made, each with an RSA key, slow on a busy machine.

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
      for (const cookie of [undefined, other, { ...mine, browser: other.browser }]) {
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
        back("user", { state: flow.state, code: flow.code }, flow),
        serving,
      );
      expect(answer?.status).toBe(200);
      const page = (await answer?.text()) ?? "";
      expect(page).toContain("<h1>Your GitHub account is linked</h1>");
      expect(page).toContain('<html lang="en">');
      expect(page).not.toContain("<script");
      // Only this flow's cookie is cleared: another flow of this browser's goes on.
      expect(answer?.headers.get("set-cookie")).toStartWith(`${flowCookieName(flow.digest)}=;`);
      expect(answer?.headers.get("set-cookie")).toContain("Max-Age=0");
      expect(receiptsOf(home)).toMatchObject([
        {
          kind: "github.callback",
          actor: principal,
          state: "succeeded",
          effects: [{ kind: "link", status: "done" }],
        },
      ]);
      expect(links).toEqual([{ principal, subject: "github:9001" }]);
      const revoked = fake.revokedUserTokens();
      expect(revoked).toHaveLength(1);
      const token = revoked[0] as string;
      expect(page).not.toContain(token);
      expect(everything(home.hangarRoot)).not.toContain(token);
      expect(everything(home.harnessDir)).not.toContain(token);
      // The state works once.
      const again = await githubCallback(
        back("user", { state: flow.state, code: flow.code }, flow),
        serving,
      );
      expect(again?.status).toBe(400);
    } finally {
      await fake.stop();
    }
  });

  const OWNER_CAN = "Home's owner can change who an account is linked to.";
  const AGAIN = "Open Home and start again.";
  for (const [what, answered, status, says, not] of [
    [
      "to someone else",
      { reason: "github:9001 is already linked to Ana.", holder: "other" },
      502,
      `github:9001 is already linked to Ana. ${OWNER_CAN}`,
      AGAIN,
    ],
    [
      "to the person already",
      { reason: "github:9001 is already linked to Sam.", holder: "self" },
      200,
      "There is nothing else to do here.",
      OWNER_CAN,
    ],
    [
      "to no one, for another reason",
      { reason: "Home's access log could not be written." },
      502,
      `Home's access log could not be written. ${AGAIN}`,
      OWNER_CAN,
    ],
  ] as const) {
    test(`a link Home refuses, the account linked ${what}, says what to do; the token is revoked once`, async () => {
      const fake = fakeGitHub();
      try {
        const home = await seedHome(fake);
        const flow = await userFlow(fake, home, mintId("prn"));
        const answer = await githubCallback(
          back("user", { state: flow.state, code: flow.code }, flow),
          servingOf(home, async () => ({ ok: false, ...answered })),
        );
        expect(answer?.status).toBe(status);
        const page = await answer?.text();
        expect(page).toContain(says);
        expect(page).not.toContain(not);
        expect(page?.includes("<h1>Your GitHub account was already linked to you</h1>")).toBe(
          status === 200,
        );
        expect(fake.revokedUserTokens()).toHaveLength(1);
      } finally {
        await fake.stop();
      }
    }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.
  }

  test("with no client secret, or no app, GitHub is not asked and the page says the way out", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const none = await userFlow(fake, home, mintId("prn"));
      const unlinked = await githubCallback(
        back("user", { state: none.state, code: none.code }, none),
        servingOf(home, undefined),
      );
      expect(await unlinked?.text()).toContain("Connect GitHub in Home first.");
      const flow = await userFlow(fake, home, mintId("prn"));
      await home.secrets.delete(`github-app.${home.app.con}.client`);
      const answer = await githubCallback(
        back("user", { state: flow.state, code: flow.code }, flow),
        servingOf(home, async () => ({ ok: true })),
      );
      expect(answer?.status).toBe(502);
      const says = noClient(home.hangarRoot, home.app.con);
      expect(says).toContain(`crewhaus github disconnect ${home.app.con} --confirm `);
      expect(await shown(answer)).toContain(says);
      expect(userCalls(fake)).toEqual([]);
    } finally {
      await fake.stop();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.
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
          homeOrigin: `http://${HOST}`,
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
      const principal = mintId("prn");
      const flow = startFlow(home.hangarRoot, {
        purpose: "manifest",
        principal,
        host: HOST,
        connection: created.con,
      });
      const code = fake.submitManifest(
        { name: created.name, default_permissions: PRESETS.read },
        { login: "acme" },
      );
      const answer = await githubCallback(
        back("manifest", { state: flow.state, code }, flow),
        serving,
      );
      expect(answer?.status).toBe(200);
      expect(await answer?.text()).toContain("<h1>Your GitHub App is created</h1>");
      expect(statesAtStore.length).toBeGreaterThan(0);
      expect(statesAtStore.every((s) => s === "creating")).toBe(true);
      const byId = connectionsById(home.hangarRoot);
      const app = typeof byId === "string" ? undefined : byId.get(created.con);
      expect(app?.state).toBe("connected");
      const [receipt] = receiptsOf(home);
      expect(receipt).toMatchObject({
        kind: "github.callback",
        actor: principal,
        target: `home/connection/${created.con}`,
        state: "succeeded",
      });
      expect(recordedUnder(home)).toContain(receipt?.["id"] as string);
      expect(await configuredOf(home.secrets, created.con)).toMatchObject({ pem: true });
      const replay = await githubCallback(
        back("manifest", { state: flow.state, code }, flow),
        serving,
      );
      expect(replay?.status).toBe(400);
      expect(conversions() - before).toBe(1);
    } finally {
      await fake.stop();
    }
  });

  /** An app's record as `github.apps.start` leaves it, and its flow. */
  async function started(home: TestHome, fake: FakeGitHub) {
    const created = await createAppRecord(
      { hangarRoot: home.hangarRoot, secrets: home.secrets, ports: home.ports },
      {
        owner: mintId("prn"),
        host: "github.com",
        access: "read",
        issuesWrite: false,
        webhooks: true,
        homeOrigin: `http://${HOST}`,
      },
    );
    if (!created.ok) throw new Error(created.reason);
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
    return { con: created.con, flow, code };
  }
  const recordOf = (home: TestHome, con: string) => {
    const byId = connectionsById(home.hangarRoot);
    if (typeof byId === "string") throw new Error(byId);
    return byId.get(con);
  };

  test("when GitHub hands over no app, or its key cannot be stored, the app's record ends and nothing is kept", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const refused = await started(home, fake);
      const answer = await githubCallback(
        back("manifest", { state: refused.flow.state, code: "not-a-code" }, refused.flow),
        servingOf(home, undefined),
      );
      expect(answer?.status).toBe(502);
      const page = (await answer?.text()) ?? "";
      expect(page).toContain("<h1>GitHub did not hand over the app</h1>");
      expect(page).toContain("delete it there first");
      expect(recordOf(home, refused.con)?.state).toBe("removed");

      const unkept = await started(home, fake);
      const locked = {
        ...home.secrets,
        rotate: (name: string, opts?: { newValue?: string }) =>
          name.endsWith(".pem")
            ? home.secrets.rotate(name, opts)
            : Promise.reject(new Error("the store is locked")),
      };
      const apps = fake.apps().length;
      const second = await githubCallback(
        back("manifest", { state: unkept.flow.state, code: unkept.code }, unkept.flow),
        servingOf(home, undefined, locked),
      );
      expect(second?.status).toBe(502);
      expect(await second?.text()).toContain("<h1>Home could not store the app's key</h1>");
      expect(recordOf(home, unkept.con)?.state).toBe("removed");
      expect(fake.apps()).toHaveLength(apps + 1);
      expect(await configuredOf(home.secrets, unkept.con)).toMatchObject({ pem: false });
      expect(pendingConversions(home.hangarRoot)).toEqual([]);
      expect(readdirSync(join(home.hangarRoot, "connections", "flows"))).toEqual([]);
      expect(receiptsOf(home).map((r) => [r["kind"], r["state"]])).toEqual([
        ["github.callback", "failed"],
        ["github.callback", "failed"],
      ]);
    } finally {
      await fake.stop();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.

  test("where Home cannot read the new app's server, its code is not traded and its record ends", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const { con, flow, code } = await started(home, fake);
      await forgetServer(home, con);
      const before = fake.requests().length;
      const answer = await githubCallback(
        back("manifest", { state: flow.state, code }, flow),
        servingOf(home, undefined),
      );
      expect(answer?.status).toBe(502);
      expect(await answer?.text()).toContain(
        `${noServer(home.hangarRoot)} Delete the app on GitHub, then open Home and start again.`,
      );
      expect(fake.requests()).toHaveLength(before);
      expect(recordOf(home, con)?.state).toBe("removed");
    } finally {
      await fake.stop();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.

  test("a secret the store kept after a conversion failed is named, and the next sweep deletes it", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const { con, flow, code } = await started(home, fake);
      const locked = {
        ...home.secrets,
        rotate: (name: string, opts?: { newValue?: string }) =>
          name.endsWith(".pem")
            ? home.secrets.rotate(name, opts)
            : Promise.reject(new Error("the store is locked")),
        delete: (name: string) =>
          name.endsWith(".pem")
            ? Promise.reject(new Error("the store is locked"))
            : home.secrets.delete(name),
      };
      const answer = await githubCallback(
        back("manifest", { state: flow.state, code }, flow),
        servingOf(home, undefined, locked),
      );
      expect(answer?.status).toBe(502);
      expect(await answer?.text()).toContain(
        "Home's secret store did not delete the app's key. Delete the app on GitHub",
      );
      expect(await configuredOf(home.secrets, con)).toMatchObject({ pem: true });
      expect(recordOf(home, con)?.state).toBe("removed");
      expect(await sweep(servingOf(home, undefined))).toEqual([]);
      expect(await configuredOf(home.secrets, con)).toMatchObject({ pem: false });
      expect(pendingConversions(home.hangarRoot)).toEqual([]);
    } finally {
      await fake.stop();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.

  test("the page after picking repositories says when GitHub lists more than Home reads", async () => {
    const fake = fakeGitHub();
    try {
      const seeded = await seedHome(fake);
      const { home } = interrupting(seeded, {
        match: (_method, path) => path === "/installation/repositories",
        answer: () => Response.json({ total_count: LIST_LIMIT + 1, repositories: [] }),
      });
      const flow = startFlow(home.hangarRoot, {
        purpose: "setup",
        principal: mintId("prn"),
        host: HOST,
        connection: home.app.con,
      });
      const answer = await githubCallback(
        back("setup", { state: flow.state, setup_action: "install" }, flow),
        servingOf(home, undefined),
      );
      expect(answer?.status).toBe(200);
      const page = (await answer?.text()) ?? "";
      expect(page).toContain("<h1>GitHub is connected</h1>");
      expect(page).toContain(`GitHub lists more than ${LIST_LIMIT} repositories for this app`);
    } finally {
      await fake.stop();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.

  test("when what is left to do cannot be noted, the key is not kept and the page says to start again", async () => {
    const fake = fakeGitHub();
    const note = spyOn(githubApp, "noteFlow").mockImplementation(() => false);
    try {
      const home = await seedHome(fake);
      const { con, flow, code } = await started(home, fake);
      const answer = await githubCallback(
        back("manifest", { state: flow.state, code }, flow),
        servingOf(home, undefined),
      );
      expect(note).toHaveBeenCalledTimes(1);
      expect(answer?.status).toBe(502);
      const page = (await answer?.text()) ?? "";
      expect(page).toContain("<h1>Home could not store the app's key</h1>");
      expect(page).toContain("Delete the app on GitHub, then open Home and start again.");
      expect(await configuredOf(home.secrets, con)).toEqual({
        pem: false,
        webhook: false,
        client: false,
      });
      expect(recordOf(home, con)?.state).toBe("removed");
    } finally {
      note.mockRestore();
      await fake.stop();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.

  test("a record that could not be written is completed by the next sweep, and the code is traded once", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const { con, flow, code } = await started(home, fake);
      // The write of the app's record fails once: after its key is stored, before its line.
      const realAppend = records.changeConnections;
      let failures = 0;
      const failing = spyOn(records, "changeConnections").mockImplementation((async (
        ...args: Parameters<typeof realAppend>
      ) => {
        if (failures === 0) {
          failures += 1;
          return { ok: false, code: "unavailable", reason: "the disk is full" };
        }
        return realAppend(...args);
      }) as typeof realAppend);
      const conversions = () => fake.requests().filter((r) => r.includes("/conversions")).length;
      const before = conversions();
      const serving = servingOf(home, undefined);
      try {
        const answer = await githubCallback(
          back("manifest", { state: flow.state, code }, flow),
          serving,
        );
        expect(failures).toBe(1);
        expect(answer?.status).toBe(502);
        const page = (await answer?.text()) ?? "";
        expect(page).toContain("Home has not recorded it yet");
        expect(page).not.toContain("the disk is full");
      } finally {
        failing.mockRestore();
      }
      expect(recordOf(home, con)?.state).toBe("creating");
      expect(pendingConversions(home.hangarRoot)).toHaveLength(1);
      await sweep(serving);
      expect(recordOf(home, con)?.state).toBe("connected");
      expect(pendingConversions(home.hangarRoot)).toEqual([]);
      expect(conversions() - before).toBe(1);
      expect(receiptsOf(home).map((r) => [r["actor"], r["state"]])).toEqual([
        [expect.any(String), "failed"],
        ["sys:scheduler", "succeeded"],
      ]);
      expect(recordedUnder(home)).toContain(receiptsOf(home)[1]?.["id"] as string);
    } finally {
      await fake.stop();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.

  test("when no receipt can be written nothing is done, and the same link works again", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const { con, flow, code } = await started(home, fake);
      const serving = servingOf(home, undefined);
      const asked = fake.requests().length;
      const request = () => back("manifest", { state: flow.state, code }, flow);
      const busy = await githubCallback(request(), {
        ...serving,
        submit: async () => ({
          ok: false,
          refusal: { code: "unavailable", message: "the log is busy" },
        }),
      });
      expect(busy?.status).toBe(503);
      expect(await busy?.text()).toContain("Reload this page");
      expect(busy?.headers.get("set-cookie")).toBeNull();
      expect(fake.requests().length).toBe(asked);
      expect((await githubCallback(request(), serving))?.status).toBe(200);
      expect(recordOf(home, con)?.state).toBe("connected");
    } finally {
      await fake.stop();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.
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
        back("setup", { state: installed.state, setup_action: "install" }, installed),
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
        back("setup", { state: requested.state, setup_action: "request" }, requested),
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
      const receipts = receiptsOf(home);
      expect(receipts.map((r) => [r["kind"], r["state"]])).toEqual([
        ["github.callback", "succeeded"],
        ["github.callback", "succeeded"],
      ]);
      expect(recordedUnder(home)).toContain(receipts[1]?.["id"] as string);
    } finally {
      await fake.stop();
    }
  });
});

describe("the page after picking repositories, for an app Home cannot sync", () => {
  for (const [what, spoil, says] of [
    ["with no readable server", (home: TestHome) => forgetServer(home, home.app.con), noHost],
    [
      "with no key",
      (home: TestHome) => home.secrets.delete(`github-app.${home.app.con}.pem`),
      noKey,
    ],
  ] as const) {
    test(`${what} it says the way out, and not to sync again`, async () => {
      const fake = fakeGitHub();
      try {
        const home = await seedHome(fake);
        await nameWith(home, 'Bob\'s "tools" & <co>');
        await spoil(home);
        const flow = startFlow(home.hangarRoot, {
          purpose: "setup",
          principal: mintId("prn"),
          host: HOST,
          connection: home.app.con,
        });
        const before = fake.requests().length;
        const answer = await githubCallback(
          back("setup", { state: flow.state, setup_action: "install" }, flow),
          servingOf(home, undefined),
        );
        const raw = (await answer?.text()) ?? "";
        // Escaped on every platform, whichever quotes its command takes.
        expect(raw).toContain("&lt;co&gt;");
        expect(raw).not.toContain("<co>");
        const page = shownOn(raw);
        expect(page).toContain(says(home.hangarRoot, home.app.con));
        expect(page).not.toContain("sync GitHub again");
        expect(fake.requests()).toHaveLength(before);
      } finally {
        await fake.stop();
      }
    }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.
  }
});

/** A Home whose only installation is gone, and where GitHub does not confirm a token over. */
async function uninstalled(fake: FakeGitHub) {
  const seeded = await seedHome(fake);
  const listed = [{ id: HARNESS_ID, dir: seeded.harnessDir }];
  await refreshLeases({ ...seeded, harnesses: listed });
  fake.uninstall(seeded.installation.id);
  const { home } = interrupting(seeded, {
    match: REVOKE,
    answer: () => new Response(null, { status: 503 }),
  });
  return { home, serving: { ...servingOf(home, undefined), registered: () => listed } };
}
const STILL_VALID = [
  expect.stringMatching(/^GitHub did not confirm that app's token is over\. It is valid until /),
];

describe("a token GitHub did not confirm is over", () => {
  test("is named in the receipt of the way back from picking repositories", async () => {
    const fake = fakeGitHub();
    try {
      const { home, serving } = await uninstalled(fake);
      const flow = startFlow(home.hangarRoot, {
        purpose: "setup",
        principal: mintId("prn"),
        host: HOST,
        connection: home.app.con,
      });
      const answer = await githubCallback(
        back("setup", { state: flow.state, setup_action: "install" }, flow),
        serving,
      );
      expect(answer?.status).toBe(200);
      const [receipt] = receiptsOf(home);
      expect(unfinishedLines(receipt?.["effects"] as ReceiptEffect[])).toEqual(STILL_VALID);
    } finally {
      await fake.stop();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.

  test("is named in what a delivery's receipt is settled with", async () => {
    const fake = fakeGitHub();
    try {
      const { home, serving } = await uninstalled(fake);
      const settled = await githubReceiver(serving).handle(
        {
          provider: "github",
          origin: "source",
          receivedAt: new Date().toISOString(),
          path: `/hooks/github/${home.app.con}`,
          deliveryDigest: "0".repeat(32),
          headers: new Headers({ "x-github-event": "installation", "x-github-delivery": "d-1" }),
          body: JSON.stringify({ action: "deleted", installation: { id: home.installation.id } }),
          receipt: { id: mintId("cmd") } as never,
          classified: {} as never,
        },
        {} as never,
      );
      expect(settled.state).toBe("succeeded");
      expect(unfinishedLines(settled.effects)).toEqual(STILL_VALID);
    } finally {
      await fake.stop();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.
});

describe("a way back in a browser that is signed in to Home", () => {
  /** Home's own part, and what it was given to hold. */
  const returning = (signedIn: boolean | Error) => {
    const kept: KeptResult[] = [];
    const asked: Flow[] = [];
    const back: GithubReturn = {
      signedIn: async (flow) => {
        asked.push(flow);
        if (signedIn instanceof Error) throw signedIn;
        return signedIn;
      },
      keep: (result) => kept.push(result),
    };
    return { back, kept, asked };
  };

  test("each way it can end goes on to Home's page under its own word, and the words are Home's to tell", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const principal = mintId("prn");
      const session = mintId("crd");
      const linkAs = (linked: SelfLinked) => servingOf(home, async () => linked);
      const plain = servingOf(home, undefined);
      const creating = async () => {
        const made = await createAppRecord(
          { hangarRoot: home.hangarRoot, secrets: home.secrets, ports: home.ports },
          {
            owner: principal,
            host: "github.com",
            access: "read",
            issuesWrite: false,
            webhooks: false,
            homeOrigin: `http://${HOST}`,
          },
        );
        if (!made.ok) throw new Error(made.reason);
        return made.con;
      };
      const submitted = () =>
        fake.submitManifest(
          { name: "CrewHaus for sam", default_permissions: { metadata: "read" } },
          { login: "sam", type: "User" },
        );
      const { clientId } = (await readClient(home.secrets, home.app.con)) ?? { clientId: "" };
      const signIn = () => fake.authorizeUser(clientId, { id: 9001, login: "someone" });
      const cases: ReadonlyArray<{
        readonly outcome: GithubFlowOutcome;
        readonly purpose: FlowPurpose;
        readonly con: string;
        readonly query: () => Record<string, string>;
        readonly serving: GithubServing;
        readonly before?: () => unknown;
      }> = [
        {
          outcome: "app-created",
          purpose: "manifest",
          con: await creating(),
          query: () => ({ code: submitted() }),
          serving: plain,
        },
        {
          outcome: "app-failed",
          purpose: "manifest",
          con: await creating(),
          query: () => ({ code: "never-issued" }),
          serving: plain,
        },
        {
          outcome: "installed",
          purpose: "setup",
          con: home.app.con,
          query: () => ({ setup_action: "install" }),
          serving: plain,
        },
        {
          outcome: "waiting",
          purpose: "setup",
          con: home.app.con,
          query: () => ({ setup_action: "request" }),
          serving: plain,
        },
        {
          outcome: "linked",
          purpose: "user",
          con: home.app.con,
          query: () => ({ code: signIn() }),
          serving: linkAs({ ok: true }),
        },
        {
          outcome: "already-linked",
          purpose: "user",
          con: home.app.con,
          query: () => ({ code: signIn() }),
          serving: linkAs({ ok: false, holder: "self" }),
        },
        {
          outcome: "link-failed",
          purpose: "user",
          con: home.app.con,
          query: () => ({ code: signIn() }),
          serving: linkAs({ ok: false, holder: "other", reason: "It is Ana's." }),
        },
        {
          outcome: "install-failed",
          purpose: "setup",
          con: home.app.con,
          query: () => ({ setup_action: "install" }),
          serving: plain,
          before: () => home.secrets.delete(`github-app.${home.app.con}.pem`),
        },
      ];
      for (const { outcome, purpose, con, query, serving, before } of cases) {
        await before?.();
        const flow = startFlow(home.hangarRoot, {
          purpose,
          principal,
          host: HOST,
          connection: con,
          session,
        });
        const { back: page, kept, asked } = returning(true);
        const answer = await githubCallback(
          back(purpose, { state: flow.state, ...query() }, flow),
          serving,
          page,
        );
        const [result] = kept;
        if (answer === undefined || result === undefined) throw new Error(outcome);
        expect([outcome, answer.status, answer.headers.get("location")]).toEqual([
          outcome,
          302,
          `/#/connections/github?flow=${result.ref}&outcome=${outcome}`,
        ]);
        expect(answer.headers.get("cache-control")).toBe("no-store");
        expect(answer.headers.get("referrer-policy")).toBe("no-referrer");
        expect(answer.headers.get("set-cookie")).toContain(`${flowCookieName(flow.digest)}=;`);
        expect(await answer.text()).toBe("");
        expect(kept).toHaveLength(1);
        expect(result).toMatchObject({ principal, outcome, connection: con });
        expect([result.heading, result.next].join(" ")).not.toContain("Open Home");
        expect(receiptsOf(home).at(-1)?.["id"]).toBe(result.ref);
        // Home is asked about the flow as it was started, with its session.
        expect(asked).toMatchObject([{ principal, session, connection: con }]);
      }
    } finally {
      await fake.stop();
    }
  }, 60_000); // Two apps are made, each with an RSA key, slow on a busy machine.

  test("what to press to try again is a button Home's page has there, or where it is when its name varies", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      for (const [purpose, next] of [
        ["manifest", "Choose Continue to GitHub to try again."],
        // The card calls it Continue to GitHub, or Install it again once the app was removed.
        ["setup", "To try again, use the button under Repositories."],
        ["user", "Choose Link GitHub to try again."],
      ] as const) {
        // A flow with no app on record: nothing can be done with it.
        const flow = startFlow(home.hangarRoot, { purpose, principal: mintId("prn"), host: HOST });
        const { back: page, kept } = returning(true);
        await githubCallback(
          back(purpose, { state: flow.state }, flow),
          servingOf(home, async () => ({ ok: true })),
          page,
        );
        expect([purpose, kept[0]?.next]).toEqual([purpose, `Nothing was connected. ${next}`]);
      }
    } finally {
      await fake.stop();
    }
  });

  test("where Home says it is not, or cannot say, the plain page answers and nothing is held", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      for (const signedIn of [false, new Error("unreadable")]) {
        const flow = await userFlow(fake, home, mintId("prn"));
        const { back: page, kept } = returning(signedIn);
        const answer = await githubCallback(
          back("user", { state: flow.state, code: flow.code }, flow),
          servingOf(home, async () => ({ ok: true })),
          page,
        );
        expect([answer?.status, answer?.headers.get("location")]).toEqual([200, null]);
        expect(await shown(answer)).toContain("<h1>Your GitHub account is linked</h1>");
        expect(kept).toEqual([]);
      }
      // No flow was taken: there is nothing to go on to, whoever is signed in.
      const { back: page, kept, asked } = returning(true);
      const spent = await githubCallback(
        back("user", { state: "A".repeat(43), code: "x" }),
        servingOf(home, undefined),
        page,
      );
      const posted = await githubCallback(
        new Request(`http://${HOST}/oauth/github/user`, { method: "POST" }),
        servingOf(home, undefined),
        page,
      );
      const flow = await userFlow(fake, home, mintId("prn"));
      const closed = await githubCallback(
        back("user", { state: flow.state, code: flow.code }, flow),
        {
          ...servingOf(home, undefined),
          submit: () => Promise.reject(new Error("no receipt")),
        },
        page,
      );
      expect([spent?.status, posted?.status, closed?.status]).toEqual([400, 405, 503]);
      expect([kept, asked]).toEqual([[], []]);
    } finally {
      await fake.stop();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.

  test("a result is held for an hour, for two hundred ways back at most, the oldest going first", () => {
    let now = 1_000_000;
    const results = flowResults(() => now);
    const principal = mintId("prn");
    const of = (ref: string): KeptResult => ({
      ref,
      principal,
      outcome: "linked",
      connection: null,
      heading: "Linked",
      next: "Nothing.",
    });
    const refs = Array.from({ length: 201 }, () => mintId("cmd"));
    const [first, second, last] = [refs[0], refs[1], refs[200]] as [string, string, string];
    for (const ref of refs.slice(0, 200)) results.keep(of(ref));
    const { principal: _principal, ...told } = of(first);
    expect(results.read(first, principal)).toEqual(told);
    expect(results.read(first, principal)).toEqual(told);
    expect(results.read(first, mintId("prn"))).toBeUndefined();
    expect(results.read(first, undefined)).toEqual(told);
    results.keep(of(last));
    expect(results.read(first, principal)).toBeUndefined();
    expect(results.read(second, principal)?.ref).toBe(second);
    now += 60 * 60_000 - 1;
    expect(results.read(last, principal)?.ref).toBe(last);
    now += 1;
    expect(results.read(last, principal)).toBeUndefined();
  });
});

describe("the webhook door", () => {
  test("serves no browser callback", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const serving = servingOf(home, async () => ({ ok: true }));
      const flow = await userFlow(fake, home, mintId("prn"));
      const control = controlOf(home.hangarRoot);
      const ingress = createIngress({
        hangarRoot: home.hangarRoot,
        receivers: [githubReceiver(serving)],
        control,
        now: Date.now,
        onWarn: () => undefined,
      });
      const answer = await ingress.fetch(
        back("user", { state: flow.state, code: flow.code }, flow),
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
        homeOrigin: `http://${HOST}`,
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
      await storeConverted(githubHome, created.con, app);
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
      const listsBefore = fake.requests().filter((r) => r.includes("/app/installations")).length;
      expect(await sweep(servingOf(home, undefined))).toEqual([]);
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
      // Each change is one command of the scheduler's, on the app it is about.
      expect(receiptsOf(home).map((r) => [r["kind"], r["actor"], r["target"], r["state"]])).toEqual(
        [
          ["github.callback", "sys:scheduler", `home/connection/${created.con}`, "succeeded"],
          [
            "github.installations.sync",
            "sys:scheduler",
            `home/connection/${home.app.con}`,
            "succeeded",
          ],
        ],
      );
    } finally {
      await fake.stop();
    }
  });

  test("ends an app that was never created, and writes no receipt when GitHub's answer changes nothing", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const githubHome = { hangarRoot: home.hangarRoot, secrets: home.secrets, ports: home.ports };
      const serving = servingOf(home, undefined);
      // An app with no webhooks, so each sweep asks GitHub about it.
      const polled = await createAppRecord(githubHome, {
        owner: mintId("prn"),
        host: "github.com",
        access: "read",
        issuesWrite: false,
        webhooks: false,
        homeOrigin: `http://${HOST}`,
      });
      if (!polled.ok) throw new Error(polled.reason);
      const stateOf = (con: string) => {
        const byId = connectionsById(home.hangarRoot);
        return typeof byId === "string" ? byId : byId.get(con)?.state;
      };
      const HOURS = 60 * 60 * 1000;
      expect(await sweep(serving, Date.now() + HOURS)).toEqual([]);
      expect(stateOf(polled.con)).toBe("creating");
      expect(receiptsOf(home)).toEqual([]);
      expect(await sweep(serving, Date.now() + 3 * HOURS)).toEqual([]);
      expect(stateOf(polled.con)).toBe("removed");
      expect(receiptsOf(home)).toMatchObject([
        { kind: "github.disconnect", actor: "sys:scheduler", state: "succeeded" },
      ]);

      await recordWaiting(githubHome, home.app.con, mintId("prn"));
      const asked = () => fake.requests().filter((r) => r.includes("/app/installations")).length;
      const before = asked();
      await sweep(serving);
      const settled = receiptsOf(home).length;
      const once = asked();
      expect(once).toBeGreaterThan(before);
      await sweep(serving);
      expect(asked()).toBeGreaterThan(once);
      expect(receiptsOf(home)).toHaveLength(settled);
    } finally {
      await fake.stop();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.

  test("deletes the secrets of a removed app until the store confirms it, and then opens it for nothing", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const record = (() => {
        const byId = connectionsById(home.hangarRoot);
        return typeof byId === "string" ? undefined : byId.get(home.app.con);
      })();
      if (record === undefined) throw new Error("not recorded");
      // A disconnect that stopped once the record was removed.
      const removed = { event: "removed", state: "removed", at: new Date().toISOString() } as const;
      await appendConnection(home.hangarRoot, connectionLineFrom(record, removed));
      const locked = {
        ...home.secrets,
        delete: () => Promise.reject(new Error("the store is locked")),
      };
      expect(await sweep(servingOf(home, undefined, locked))).toEqual([
        `github app ${home.app.con}: Home's secret store did not delete the app's key, webhook secret, client secret.`,
      ]);
      let opened = 0;
      const serving = {
        ...servingOf(home, undefined),
        secrets: async () => {
          opened += 1;
          return home.secrets;
        },
      };
      expect(await sweep(serving)).toEqual([]);
      expect(await configuredOf(home.secrets, home.app.con)).toEqual({
        pem: false,
        webhook: false,
        client: false,
      });
      expect(opened).toBe(1);
      expect(await sweep(serving)).toEqual([]);
      expect(opened).toBe(1);
      expect(receiptsOf(home)).toEqual([]);
    } finally {
      await fake.stop();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.

  test("warns of what GitHub did not answer, and writes no receipt for it", async () => {
    const fake = fakeGitHub();
    try {
      const seeded = await seedHome(fake);
      // An installation that waits has the app asked about on every sweep.
      await recordWaiting(seeded, seeded.app.con, mintId("prn"));
      const failing = (path: string) =>
        servingOf(
          interrupting(seeded, {
            match: (_method, asked) => asked === path,
            answer: () => new Response(null, { status: 503 }),
          }).home,
          undefined,
        );
      expect(await sweep(failing("/app/installations"))).toEqual([
        `github app ${seeded.app.con}: GitHub refused the installations list (503).`,
      ]);
      expect(await sweep(failing("/installation/repositories"))).toEqual([
        expect.stringContaining("GitHub did not list the repositories of acme:"),
      ]);
      expect(receiptsOf(seeded)).toEqual([]);
    } finally {
      await fake.stop();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.

  test("names in its receipt a token GitHub did not confirm is over, when an installation is gone", async () => {
    const fake = fakeGitHub();
    try {
      const seeded = await seedHome(fake);
      const listed = [{ id: HARNESS_ID, dir: seeded.harnessDir }];
      await refreshLeases({ ...seeded, harnesses: listed });
      await recordWaiting(seeded, seeded.app.con, mintId("prn"));
      fake.uninstall(seeded.installation.id);
      const { home } = interrupting(seeded, {
        match: REVOKE,
        answer: () => new Response(null, { status: 503 }),
      });
      await sweep({ ...servingOf(home, undefined), registered: () => listed });
      const [receipt] = receiptsOf(home);
      expect(receipt).toMatchObject({ kind: "github.installations.sync", state: "succeeded" });
      const effects = receipt?.["effects"] as ReceiptEffect[];
      expect(effects[0]).toMatchObject({ kind: "sync", status: "done" });
      expect(unfinishedLines(effects)).toHaveLength(1);
    } finally {
      await fake.stop();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.
});

describe("the leases sweep", () => {
  test("warns of the tokens it could decide nothing about, and of a refresh that had a problem", async () => {
    const fake = fakeGitHub();
    const refreshed = spyOn(githubApp, "refreshLeases");
    try {
      const home = await seedHome(fake);
      const listed = [{ id: HARNESS_ID, dir: home.harnessDir }];
      await refreshLeases({ ...home, harnesses: listed });
      writeFileSync(join(home.hangarRoot, "connections", "installation-bindings.json"), "{");
      refreshed.mockImplementation(async () => ({
        minted: 0,
        fresh: 0,
        failed: [],
        left: [],
        problem: "Home's record of its GitHub tokens cannot be written.",
      }));
      const warned: string[] = [];
      await githubLeaseSweep({ ...servingOf(home, undefined), registered: () => listed }).run({
        now: Date.now(),
        jobs: {} as never,
        home: { liveHarnesses: () => listed } as never,
        warn: (m) => warned.push(m),
      });
      expect(warned).toEqual([
        expect.stringMatching(
          new RegExp(
            `^github leases: 1 token\\(s\\) were passed over and stay valid, the last until ${timeOf(fake.issuedTokens()[0])}: .+`,
          ),
        ),
        "github leases: Home's record of its GitHub tokens cannot be written.",
      ]);
      expect(fake.revokedTokens()).toEqual([]);
    } finally {
      refreshed.mockRestore();
      await fake.stop();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.

  test("ends the token of a harness that is listed and no longer live", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const listed = [{ id: HARNESS_ID, dir: home.harnessDir }];
      await refreshLeases({ ...home, harnesses: listed });
      await writeHomeInstallationBinding(home.hangarRoot, { harness: HARNESS_ID, binding: null });
      const warned: string[] = [];
      await githubLeaseSweep({ ...servingOf(home, undefined), registered: () => listed }).run({
        now: Date.now(),
        jobs: {} as never,
        home: { liveHarnesses: () => [] } as never,
        warn: (m) => warned.push(m),
      });
      expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
      expect(readLease(home.harnessDir, "app").state).toBe("absent");
      expect(warned).toEqual([]);
      // Nobody asked for it, so there is no receipt.
      expect(receiptsOf(home)).toEqual([]);
    } finally {
      await fake.stop();
    }
  }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.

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
