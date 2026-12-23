import { afterAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import {
  type ConnectionSubject,
  appendConnection,
  changeConnections,
  connectionBindingsFileOf,
  connectionLineFrom,
  readHomeInstallationBindings,
  readSubjects,
  writeHomeInstallationBinding,
} from "@crewhaus/control-records";
import { leasePathOf, readLease, shellWord } from "@crewhaus/tool-codehost/credentials";
import { fakeGitHub } from "service-fakes";
import { LIST_LIMIT, convertManifest } from "./api";
import { noteFlow, startFlow, sweepFlows, takeFlow } from "./flows";
import {
  appNameFor,
  clearRemovedApps,
  completeConversion,
  connectionsById,
  createAppRecord,
  disconnectApp,
  endUncreatedApp,
  recordApp,
  recordWaiting,
  recordWayBack,
  replaceAppKey,
  seeApp,
  settingsPageOf,
  settleConversions,
  storeConverted,
  subjectOfCon,
  syncApp,
  uncreatedApps,
  wayBackOf,
  whatIsNew,
} from "./home";
import { disconnectVerb, noClient, noHost, noKey, refreshLeases } from "./leases";
import { PRESETS, buildManifest } from "./manifest";
import { appHasRemains, unclearedApps } from "./remains";
import { configuredOf, readAppSecret, storeAppSecrets } from "./secrets";
import {
  HARNESS_ID,
  OWNER,
  REVOKE,
  type TestHome,
  interrupting,
  removeRoots,
  seedHome,
  timeOf,
  twoServers,
} from "./test-helpers";

afterAll(removeRoots);

/** A test that makes a whole Home, an app's key included, and asks a loopback GitHub. */
const slow = (name: string, body: () => Promise<void>): void => test(name, body, 20_000);

/** The address Home is open at. */
const HERE = "http://127.0.0.1:7777";

const T0 = Date.parse("2026-12-09T12:00:00.000Z");

describe("Home's side of its GitHub App", () => {
  slow(
    "an app record starts creating and becomes connected once its conversion is stored, twice safely",
    async () => {
      const fake = fakeGitHub({ now: () => T0 });
      try {
        const seeded = await seedHome(fake, { now: () => T0 });
        const home = {
          hangarRoot: seeded.hangarRoot,
          secrets: seeded.secrets,
          ports: seeded.ports,
        };
        const made = await createAppRecord(home, {
          owner: OWNER,
          host: "github.com",
          org: "widgets-inc",
          access: "read",
          issuesWrite: false,
          webhooks: false,
          homeOrigin: HERE,
        });
        expect(made.ok).toBe(true);
        if (!made.ok) return;
        expect(made.name).toBe("CrewHaus for widgets-inc");
        const before = connectionsById(home.hangarRoot);
        expect(typeof before !== "string" && before.get(made.con)?.state).toBe("creating");
        const code = fake.submitManifest(
          { name: made.name, default_permissions: PRESETS.read },
          { login: "widgets-inc", type: "Organization" },
        );
        const app = await convertManifest(home.ports, home.ports.serverFor("github.com"), code);
        await storeConverted(home, made.con, app);
        expect(await configuredOf(home.secrets, made.con)).toEqual({
          pem: true,
          webhook: true,
          client: true,
        });
        const answer = {
          id: app.id,
          slug: app.slug,
          ownerId: app.owner.id,
          ownerLogin: app.owner.login,
          ownerType: app.owner.type,
        };
        expect(await completeConversion(home, made.con, answer)).toEqual({ ok: true });
        expect(await completeConversion(home, made.con, answer)).toEqual({ ok: true });
        const after = connectionsById(home.hangarRoot);
        const record = typeof after === "string" ? undefined : after.get(made.con);
        expect(record?.state).toBe("connected");
        expect(record?.appId).toBe(app.id);
        expect(record?.accountType).toBe("organization");
        expect(subjectOfCon(home.hangarRoot, made.con)?.slug).toBe(app.slug);
      } finally {
        await fake.stop();
      }
    },
  );

  slow(
    "a sync records a new installation's repositories, and an uninstall removes the installation",
    async () => {
      const fake = fakeGitHub({ now: () => T0 });
      try {
        const seeded = await seedHome(fake, { now: () => T0 });
        const home = {
          hangarRoot: seeded.hangarRoot,
          secrets: seeded.secrets,
          ports: seeded.ports,
        };
        const second = fake.install(seeded.app.appId, { account: "acme", repos: ["acme/gears"] });
        const first = await syncApp(home, seeded.app.con);
        expect(first.problem).toBeUndefined();
        expect(first.installations).toBe(2);
        const byId = connectionsById(home.hangarRoot);
        const all = typeof byId === "string" ? [] : [...byId.values()];
        const inst = all.find(
          (c) => c.kind === "github-installation" && c.installationId === second,
        );
        expect(inst?.state).toBe("connected");
        expect(all.some((c) => c.kind === "repository" && c.installation === inst?.id)).toBe(true);
        fake.uninstall(second);
        expect((await syncApp(home, seeded.app.con)).problem).toBeUndefined();
        const again = connectionsById(home.hangarRoot);
        const gone = typeof again === "string" ? undefined : again.get(inst?.id ?? "");
        expect(gone?.state).toBe("removed");
      } finally {
        await fake.stop();
      }
    },
  );

  slow(
    "a disconnect revokes and deletes every lease, removes the records and forgets the secrets",
    async () => {
      const fake = fakeGitHub({ now: () => T0 });
      try {
        const seeded = await seedHome(fake, { now: () => T0 });
        const home = {
          hangarRoot: seeded.hangarRoot,
          secrets: seeded.secrets,
          ports: seeded.ports,
        };
        const harnesses = [{ id: "hrn_0123456789abcdef", dir: seeded.harnessDir }];
        const minted = await refreshLeases({ ...home, harnesses });
        expect(minted.minted).toBe(1);
        const lease = join(seeded.harnessDir, leasePathOf("app"));
        expect(existsSync(lease)).toBe(true);
        const done = await disconnectApp(home, seeded.app.con, harnesses);
        expect(done.ok).toBe(true);
        expect(done.leases.left).toEqual([]);
        expect(done.leases.ended.map((t) => t.binding)).toEqual(["app"]);
        expect(done.secretsLeft).toBeUndefined();
        expect(existsSync(lease)).toBe(false);
        expect(fake.revokedTokens().length).toBeGreaterThanOrEqual(1);
        const byId = connectionsById(home.hangarRoot);
        const records = typeof byId === "string" ? [] : [...byId.values()];
        expect(records.every((c) => c.state === "removed")).toBe(true);
        expect(await configuredOf(home.secrets, seeded.app.con)).toEqual({
          pem: false,
          webhook: false,
          client: false,
        });
      } finally {
        await fake.stop();
      }
    },
  );
});

describe("Home's records follow GitHub, once", () => {
  async function on(
    body: (home: TestHome, fake: ReturnType<typeof fakeGitHub>) => Promise<void>,
    extraRepos: readonly string[] = [],
  ): Promise<void> {
    const fake = fakeGitHub();
    try {
      await body(await seedHome(fake, { extraRepos }), fake);
    } finally {
      await fake.stop();
    }
  }
  const folders = (home: TestHome) => [{ id: HARNESS_ID, dir: home.harnessDir }];
  const refresh = (home: TestHome, force = false) =>
    refreshLeases({ ...home, harnesses: folders(home), force });
  const records = (home: TestHome) => {
    const byId = connectionsById(home.hangarRoot);
    if (typeof byId === "string") throw new Error(byId);
    return byId;
  };

  slow("a repository whose sync failed still mints", () =>
    on(async (home) => {
      const record = records(home).get(home.repo.con);
      if (record === undefined) throw new Error("not recorded");
      const moved = await appendConnection(
        home.hangarRoot,
        connectionLineFrom(record, {
          event: "state",
          state: "unreachable",
          at: new Date().toISOString(),
        }),
      );
      expect(moved).toEqual({ ok: true });
      expect(await refresh(home)).toMatchObject({ minted: 1, failed: [] });
    }),
  );

  slow(
    "a repository taken out of the installation and put back is connected again, and mints",
    () =>
      on(async (home, fake) => {
        const state = () => records(home).get(home.repo.con)?.state;
        fake.coverRepositories(home.installation.id, ["acme/other"]);
        await syncApp(home, home.app.con);
        expect(state()).toBe("unreachable");
        // GitHub itself refuses a repository the installation does not cover.
        expect((await refresh(home)).failed[0]?.why).toContain("GitHub refused a token");
        fake.coverRepositories(home.installation.id, ["acme/other", home.repo.fullName]);
        await syncApp(home, home.app.con);
        expect(state()).toBe("connected");
        expect(await refresh(home)).toMatchObject({ minted: 1, failed: [] });
      }),
  );

  slow(
    "a renamed repository keeps its connection and takes its new name; what was bound is bound again first",
    () =>
      on(async (home, fake) => {
        fake.renameRepository(home.repo.fullName, "acme/renamed");
        await syncApp(home, home.app.con);
        expect(subjectOfCon(home.hangarRoot, home.repo.con)).toMatchObject({
          label: "acme/renamed",
          repo: "acme/renamed",
        });
        const mine = [...records(home).values()].filter((c) => c.repoId === home.repo.id);
        expect(mine.map((c) => c.id)).toEqual([home.repo.con]);
        expect((await refresh(home)).failed[0]?.why).toContain(
          `crewhaus repo bind app ${home.repo.con}`,
        );
      }),
  );

  slow("two syncs at once record a new installation and its repositories once", () =>
    on(async (home, fake) => {
      const added = fake.install(home.app.appId, {
        account: "acme",
        repos: ["acme/gears", "acme/cogs"],
      });
      const answers = await Promise.all([
        syncApp(home, home.app.con),
        syncApp(home, home.app.con),
        syncApp(home, home.app.con),
      ]);
      expect(answers.map((a) => a.problem)).toEqual([undefined, undefined, undefined]);
      const all = [...records(home).values()];
      const installs = all.filter((c) => c.installationId === added);
      expect(installs.map((c) => c.state)).toEqual(["connected"]);
      const names = all
        .filter((c) => c.kind === "repository" && c.installation === installs[0]?.id)
        .map((c) => subjectOfCon(home.hangarRoot, c.id)?.repo);
      expect(names.sort()).toEqual(["acme/cogs", "acme/gears"]);
    }),
  );

  slow("however many repositories are new, one sync writes their names once", () =>
    on(async (home, fake) => {
      const revOf = () => {
        const subjects = readSubjects(home.hangarRoot);
        return subjects.state === "present" ? subjects.rev : 0;
      };
      const before = revOf();
      const many = Array.from({ length: 12 }, (_, i) => `acme/part-${i}`);
      fake.coverRepositories(home.installation.id, [home.repo.fullName, ...many]);
      expect(await syncApp(home, home.app.con)).toMatchObject({ repositories: 13 });
      expect(revOf()).toBe(before + 1);
      const names = [...records(home).values()]
        .filter((c) => c.kind === "repository")
        .map((c) => subjectOfCon(home.hangarRoot, c.id)?.repo);
      expect(names.sort()).toEqual([home.repo.fullName, ...many].sort());
    }),
  );

  slow("two requests for an owner's approval at once record one waiting installation", () =>
    on(async (home) => {
      const [a, b] = await Promise.all([
        recordWaiting(home, home.app.con, OWNER),
        recordWaiting(home, home.app.con, OWNER),
      ]);
      expect(a).toBe(b as string);
      expect([...records(home).values()].filter((c) => c.state === "waiting")).toHaveLength(1);
    }),
  );

  slow("an uninstall ends the tokens under the installation", () =>
    on(async (home, fake) => {
      await refresh(home);
      const token = fake.issuedTokens()[0]?.token as string;
      fake.uninstall(home.installation.id);
      const answer = await syncApp(home, home.app.con, undefined, folders(home));
      expect(answer).toMatchObject({ left: [] });
      expect(records(home).get(home.repo.con)?.state).toBe("removed");
      expect(fake.revokedTokens()).toContain(token);
      expect(readLease(home.harnessDir, "app")).toEqual({ state: "absent" });
    }),
  );

  slow("a disconnect works from Home's record when the harness's own files name nothing", () =>
    on(async (home, fake) => {
      await refresh(home);
      writeFileSync(join(home.harnessDir, connectionBindingsFileOf(home.harnessDir)), "");
      const done = await disconnectApp(home, home.app.con, folders(home));
      expect(done.leases.ended.map((t) => t.binding)).toEqual(["app"]);
      expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
      expect(existsSync(join(home.harnessDir, leasePathOf("app")))).toBe(false);
    }),
  );

  slow("a disconnect names each token GitHub did not confirm, and each secret the store kept", () =>
    on(async (seeded, fake) => {
      await refresh(seeded);
      const { home } = interrupting(seeded, {
        match: REVOKE,
        answer: () => new Response(null, { status: 500 }),
      });
      const secrets = {
        ...home.secrets,
        delete: (name: string) =>
          name.endsWith(".pem")
            ? Promise.reject(new Error("the store is locked"))
            : home.secrets.delete(name),
      };
      const done = await disconnectApp({ ...home, secrets }, home.app.con, folders(home));
      expect(done.ok).toBe(true);
      expect(done.leases.ended).toEqual([]);
      expect(done.leases.left.map((t) => [t.binding, t.until])).toEqual([
        ["app", timeOf(fake.issuedTokens()[0])],
      ]);
      expect(done.secretsLeft).toBe("Home's secret store did not delete the app's key.");
    }),
  );

  slow(
    "what a disconnect left is ended by running it again, and its secrets by the sweep too",
    () =>
      on(async (home, fake) => {
        const { con } = home.app;
        const left = () => unclearedApps(home.hangarRoot, records(home)).map((app) => app.id);
        for (const finish of ["again", "sweep"] as const) {
          if (finish === "sweep") rmSync(file(home, "github-cleared.json"));
          else await refresh(home);
          await storeAppSecrets(home.secrets, con, {
            pem: "p",
            webhook: "w",
            clientId: "c",
            clientSecret: "s",
          });
          if (finish === "again") {
            // Stopped once its record was removed, before anything else.
            const record = records(home).get(con);
            if (record === undefined) throw new Error("not recorded");
            await appendConnection(
              home.hangarRoot,
              connectionLineFrom(record, {
                event: "removed",
                state: "removed",
                at: new Date().toISOString(),
              }),
            );
            expect(left()).toEqual([con]);
            const done = await disconnectApp(home, con, folders(home));
            expect(done).toMatchObject({ ok: true, onGithub: true });
            expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
            expect([...records(home).values()].every((c) => c.state === "removed")).toBe(true);
          } else {
            const locked = {
              ...home.secrets,
              delete: () => Promise.reject(new Error("the store is locked")),
            };
            expect(await clearRemovedApps({ ...home, secrets: locked })).toEqual([
              {
                connection: con,
                why: "Home's secret store did not delete the app's key, webhook secret, client secret.",
              },
            ]);
            expect(left()).toEqual([con]);
            expect(await clearRemovedApps(home)).toEqual([]);
          }
          expect(await configuredOf(home.secrets, con)).toEqual(NONE);
          expect(left()).toEqual([]);
        }
        // Nothing is left: there is no app to disconnect, and no secret to ask the store about.
        expect(appHasRemains(home.hangarRoot, records(home), con)).toBe(false);
        expect((await disconnectApp(home, con, folders(home))).ok).toBe(false);
        const unopened = { ...home, secrets: new Proxy(home.secrets, { get: () => undefined }) };
        expect(await clearRemovedApps(unopened)).toEqual([]);
        // A list that cannot be read confirms nothing.
        writeFileSync(file(home, "github-cleared.json"), "{");
        expect(left()).toEqual([con]);
      }),
  );

  slow("an app's secrets are deleted before GitHub is asked to end its tokens", () =>
    on(async (seeded) => {
      await refresh(seeded);
      const during: unknown[] = [];
      const { home } = interrupting(seeded, {
        match: REVOKE,
        after: async () => {
          during.push(await configuredOf(seeded.secrets, seeded.app.con));
        },
      });
      await disconnectApp(home, home.app.con, folders(home));
      expect(during).toEqual([NONE]);
    }),
  );

  slow("a token GitHub would not end is ended when the disconnect is run again", () =>
    on(async (seeded, fake) => {
      await refresh(seeded);
      const { con } = seeded.app;
      const { home, stop } = interrupting(seeded, {
        match: REVOKE,
        answer: () => new Response(null, { status: 500 }),
      });
      const first = await disconnectApp(home, con, folders(home));
      expect(first.leases.left.map((t) => t.binding)).toEqual(["app"]);
      // Its secrets and its records are gone; the token alone is left.
      expect(first.secretsLeft).toBeUndefined();
      expect(unclearedApps(home.hangarRoot, records(home))).toEqual([]);
      expect(appHasRemains(home.hangarRoot, records(home), con)).toBe(true);
      expect(fake.revokedTokens()).toEqual([]);
      stop();
      const again = await disconnectApp(home, con, folders(home));
      expect(again).toMatchObject({ ok: true, leases: { left: [] } });
      expect(again.leases.ended.map((t) => t.binding)).toEqual(["app"]);
      expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
      expect(appHasRemains(home.hangarRoot, records(home), con)).toBe(false);
    }),
  );

  slow("a key that arrives for an app that was disconnected is not kept", () =>
    on(async (home) => {
      const { con } = home.app;
      const pem = () => configuredOf(home.secrets, con).then((has) => has.pem);
      expect(await replaceAppKey(home, con, "a new key")).toEqual({ ok: true });
      expect(await readAppSecret(home.secrets, con, "pem")).toBe("a new key");
      await disconnectApp(home, con, folders(home));
      expect(await replaceAppKey(home, con, "a late key")).toEqual({
        ok: false,
        reason:
          "This app was disconnected before its key was replaced, so Home keeps no key for it.",
      });
      expect(await pem()).toBe(false);
      expect(appHasRemains(home.hangarRoot, records(home), con)).toBe(false);
      // Where the store does not let it go, the app has something left, and the sweep ends it.
      const locked = {
        ...home.secrets,
        delete: () => Promise.reject(new Error("the store is locked")),
      };
      const kept = await replaceAppKey({ ...home, secrets: locked }, con, "a late key");
      expect(!kept.ok && kept.reason).toContain("Home's secret store did not delete the app's key");
      expect(await pem()).toBe(true);
      expect(appHasRemains(home.hangarRoot, records(home), con)).toBe(true);
      expect(await clearRemovedApps(home)).toEqual([]);
      expect(await pem()).toBe(false);
      // So it is where the records cannot say whether the app is gone.
      const log = file(home, "000001.jsonl");
      renameSync(log, `${log}.aside`);
      mkdirSync(log);
      const unsaid = await replaceAppKey(home, con, "a late key");
      rmSync(log, { recursive: true });
      renameSync(`${log}.aside`, log);
      expect(!unsaid.ok && unsaid.reason).toContain("could not read whether the app is still");
      expect(await clearRemovedApps(home)).toEqual([]);
      expect(await pem()).toBe(false);
    }),
  );

  /** An app still `creating` whose conversion stored its secrets and got no further. */
  async function halfConverted(home: TestHome, id: number): Promise<string> {
    const made = await createAppRecord(home, {
      owner: OWNER,
      host: "github.com",
      access: "read",
      issuesWrite: false,
      webhooks: false,
      homeOrigin: HERE,
    });
    if (!made.ok) throw new Error(made.reason);
    const host = "127.0.0.1:7777";
    const { state, browser } = startFlow(home.hangarRoot, {
      purpose: "manifest",
      principal: OWNER,
      host,
      connection: made.con,
    });
    const taken = takeFlow(home.hangarRoot, state, {
      purpose: "manifest",
      host,
      browser,
      now: Date.now,
    });
    if (taken === undefined) throw new Error("not taken");
    await storeAppSecrets(home.secrets, made.con, {
      pem: "p",
      webhook: "w",
      clientId: "c",
      clientSecret: "s",
    });
    noteFlow(home.hangarRoot, taken.digest, { ...taken.flow, converted: { id } });
    return made.con;
  }
  const NONE = { pem: false, webhook: false, client: false };
  const flows = (home: TestHome) => readdirSync(join(home.hangarRoot, "connections", "flows"));

  slow("disconnecting an app whose conversion did not finish deletes the secrets it stored", () =>
    on(async (home) => {
      const con = await halfConverted(home, 4242);
      expect(await configuredOf(home.secrets, con)).toMatchObject({ pem: true });
      expect((await disconnectApp(home, con, [])).ok).toBe(true);
      expect(await configuredOf(home.secrets, con)).toEqual(NONE);
      expect(flows(home)).toEqual([]);
      // Another app's secrets are its own.
      expect(await configuredOf(home.secrets, home.app.con)).toMatchObject({ pem: true });
    }),
  );

  slow("disconnecting an app still being created deletes secrets no conversion was noted for", () =>
    on(async (home) => {
      const made = await createAppRecord(home, {
        owner: OWNER,
        host: "github.com",
        access: "read",
        issuesWrite: false,
        webhooks: false,
        homeOrigin: HERE,
      });
      if (!made.ok) throw new Error(made.reason);
      await storeAppSecrets(home.secrets, made.con, {
        pem: "p",
        webhook: "w",
        clientId: "c",
        clientSecret: "s",
      });
      expect(records(home).get(made.con)?.appId).toBeUndefined();
      expect((await disconnectApp(home, made.con, [])).ok).toBe(true);
      expect(await configuredOf(home.secrets, made.con)).toEqual(NONE);
      expect(unclearedApps(home.hangarRoot, records(home))).toEqual([]);
    }),
  );

  slow("Home's bindings to what a disconnect or an uninstall removed go with it", () =>
    on(
      async (home, fake) => {
        const bound = () => {
          const read = readHomeInstallationBindings(home.hangarRoot);
          return read.state === "present" ? read.bindings[HARNESS_ID] : read.state;
        };
        const [other] = home.extraRepos;
        const record = records(home).get(home.repo.con);
        if (record === undefined || other === undefined) throw new Error("not recorded");
        await writeHomeInstallationBinding(home.hangarRoot, {
          harness: HARNESS_ID,
          name: "gears",
          binding: { connection: other.con, repoId: other.id, repo: other.fullName, scope: "read" },
        });
        const at = new Date().toISOString();
        const move = (state: "unreachable" | "removed") =>
          appendConnection(
            home.hangarRoot,
            connectionLineFrom(record, {
              event: state === "removed" ? "removed" : "state",
              state,
              at,
            }),
          );
        // One Home could not reach still has its binding: it is the way back to it.
        expect(await move("unreachable")).toEqual({ ok: true });
        expect(Object.keys(bound() ?? {}).sort()).toEqual(["app", "gears"]);
        expect(await move("removed")).toEqual({ ok: true });
        expect(Object.keys(bound() ?? {})).toEqual(["gears"]);
        fake.uninstall(home.installation.id);
        await syncApp(home, home.app.con, undefined, folders(home));
        expect(bound()).toBeUndefined();
      },
      ["acme/gears"],
    ),
  );

  slow(
    "a binding a disconnect could not take off Home's record is said, and is something left",
    () =>
      on(async (home) => {
        const file = join(home.hangarRoot, "connections", "installation-bindings.json");
        const text = readFileSync(file, "utf8");
        writeFileSync(file, "{");
        const done = await disconnectApp(home, home.app.con, folders(home));
        expect(done.ok).toBe(true);
        expect(done.reason).toContain("Home may still have bindings to what was removed");
        writeFileSync(file, text);
        expect(appHasRemains(home.hangarRoot, records(home), home.app.con)).toBe(true);
        // Running it again finishes it.
        expect((await disconnectApp(home, home.app.con, folders(home))).reason).toBeUndefined();
        expect(appHasRemains(home.hangarRoot, records(home), home.app.con)).toBe(false);
      }),
  );

  slow("where the store will not delete them, the disconnect says so and the sweep does it", () =>
    on(async (home) => {
      const con = await halfConverted(home, 4343);
      const locked = {
        ...home.secrets,
        delete: () => Promise.reject(new Error("the store is locked")),
      };
      const done = await disconnectApp({ ...home, secrets: locked }, con, []);
      expect(done.secretsLeft).toBe(
        "Home's secret store did not delete the app's key, webhook secret, client secret.",
      );
      expect(records(home).get(con)?.appId).toBeUndefined();
      expect(await configuredOf(home.secrets, con)).toMatchObject({ pem: true });
      const left = () => unclearedApps(home.hangarRoot, records(home)).map((app) => app.id);
      expect(left()).toEqual([con]);
      expect(appHasRemains(home.hangarRoot, records(home), con)).toBe(true);
      expect(await clearRemovedApps(home)).toEqual([]);
      expect(await configuredOf(home.secrets, con)).toEqual(NONE);
      expect(left()).toEqual([]);
    }),
  );

  slow("a key stored for an app that was cleared before puts it back on the sweep's list", () =>
    on(async (home, fake) => {
      const { con } = home.app;
      await disconnectApp(home, con, folders(home));
      const left = () => unclearedApps(home.hangarRoot, records(home)).map((app) => app.id);
      expect(left()).toEqual([]);
      const code = fake.submitManifest(
        { name: "CrewHaus for acme", default_permissions: PRESETS.read },
        { login: "acme" },
      );
      const server = { web: fake.url, api: fake.url };
      await storeConverted(home, con, await convertManifest(home.ports, server, code));
      expect(left()).toEqual([con]);
      expect(await clearRemovedApps(home)).toEqual([]);
      expect(await configuredOf(home.secrets, con)).toEqual(NONE);
    }),
  );

  slow(
    "the sweep completes a conversion left open, and deletes one's secrets when its app is gone",
    () =>
      on(async (home) => {
        const live = await halfConverted(home, 5151);
        const gone = await halfConverted(home, 6161);
        const record = records(home).get(gone);
        if (record === undefined) throw new Error("not recorded");
        await appendConnection(
          home.hangarRoot,
          connectionLineFrom(record, {
            event: "removed",
            state: "removed",
            at: new Date().toISOString(),
          }),
        );
        expect(await settleConversions(home)).toEqual([]);
        expect(records(home).get(live)).toMatchObject({ state: "connected", appId: 5151 });
        expect(await configuredOf(home.secrets, live)).toMatchObject({ pem: true });
        expect(await configuredOf(home.secrets, gone)).toEqual(NONE);
        expect(flows(home)).toEqual([]);
      }),
  );

  slow(
    "a taken flow past its hour goes when it stored nothing, and stays when it stored secrets",
    () =>
      on(async (home) => {
        await halfConverted(home, 7171);
        const host = "127.0.0.1:7777";
        const { state, browser } = startFlow(home.hangarRoot, {
          purpose: "manifest",
          principal: OWNER,
          host,
          connection: mintId("con"),
        });
        takeFlow(home.hangarRoot, state, { purpose: "manifest", host, browser, now: Date.now });
        expect(flows(home)).toHaveLength(2);
        expect(sweepFlows(home.hangarRoot, Date.now())).toBe(0);
        expect(sweepFlows(home.hangarRoot, Date.now() + 2 * 60 * 60 * 1000)).toBe(1);
        expect(flows(home)).toHaveLength(1);
      }),
  );

  slow("an app no flow can create any more is ended; one that stored its secrets is not", () =>
    on(async (home) => {
      const made = await createAppRecord(home, {
        owner: OWNER,
        host: "github.com",
        access: "read",
        issuesWrite: false,
        webhooks: false,
        homeOrigin: HERE,
      });
      if (!made.ok) throw new Error(made.reason);
      const stored = await halfConverted(home, 8181);
      const hour = 60 * 60 * 1000;
      // Its flow may still be open, or its callback at work.
      expect(uncreatedApps(home.hangarRoot, Date.now() + hour)).toEqual([]);
      expect(uncreatedApps(home.hangarRoot, Date.now() + 3 * hour)).toEqual([made.con]);
      const cmd = mintId("cmd");
      expect(await endUncreatedApp(home, made.con, cmd)).toEqual({ ok: true });
      expect(records(home).get(made.con)).toMatchObject({ state: "removed" });
      const log = readFileSync(join(home.hangarRoot, "connections", "000001.jsonl"), "utf8");
      expect(log).toContain(`"cmd":"${cmd}"`);
      expect(records(home).get(stored)?.state).toBe("creating");
      // An app that is connected is never ended this way.
      expect(await endUncreatedApp(home, home.app.con)).toEqual({ ok: true });
      expect(records(home).get(home.app.con)?.state).toBe("connected");
    }),
  );

  slow("what GitHub answers is new only when recording it would change Home's records", () =>
    on(async (home, fake) => {
      await syncApp(home, home.app.con);
      const see = async () => {
        const asked = await seeApp(home, home.app.con);
        if ("problem" in asked) throw new Error(asked.problem);
        return asked.seen;
      };
      expect(whatIsNew(home, await see())).toEqual({ changes: false });
      fake.coverRepositories(home.installation.id, [home.repo.fullName, "acme/more"]);
      const seen = await see();
      expect(whatIsNew(home, seen)).toEqual({ changes: true });
      const count = records(home).size;
      expect(await recordApp(home, seen)).toMatchObject({ repositories: 2, left: [] });
      expect(records(home).size).toBe(count + 1);
      expect(whatIsNew(home, seen)).toEqual({ changes: false });
    }),
  );

  const file = (home: TestHome, name: string) => join(home.hangarRoot, "connections", name);
  for (const name of ["installation-bindings.json", "subjects.json"]) {
    slow(`a disconnect ends every token under the app though ${name} cannot be read`, () =>
      on(async (home, fake) => {
        await refresh(home);
        writeFileSync(file(home, name), "{");
        const done = await disconnectApp(home, home.app.con, folders(home));
        expect(done).toMatchObject({ ok: true, leases: { left: [] } });
        expect(done.leases.ended.map((t) => t.binding)).toEqual(["app"]);
        expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
        expect(readLease(home.harnessDir, "app")).toEqual({ state: "absent" });
      }),
    );
  }

  slow(
    "an uninstall ends the tokens under the installation though the bindings cannot be read",
    () =>
      on(async (home, fake) => {
        await refresh(home);
        fake.uninstall(home.installation.id);
        writeFileSync(file(home, "installation-bindings.json"), "{");
        expect(await syncApp(home, home.app.con, undefined, folders(home))).toMatchObject({
          left: [],
        });
        expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
        expect(readSubjects(home.hangarRoot)).toMatchObject({ state: "present" });
        expect(subjectOfCon(home.hangarRoot, home.repo.con)).toBeUndefined();
      }),
  );

  const seen = async (home: TestHome) => {
    const asked = await seeApp(home, home.app.con);
    if ("problem" in asked) throw new Error(asked.problem);
    return asked.seen;
  };

  slow("an app disconnected while GitHub was asked takes nothing of the answer", () =>
    on(async (home, fake) => {
      fake.install(home.app.appId, { account: "acme", repos: ["acme/late"] });
      const answer = await seen(home);
      expect((await disconnectApp(home, home.app.con, folders(home))).ok).toBe(true);
      const count = records(home).size;
      expect((await recordApp(home, answer)).problem).toBeDefined();
      expect(records(home).size).toBe(count);
      expect([...records(home).values()].map((c) => c.state)).not.toContain("connected");
    }),
  );

  slow("what was added while GitHub was asked is not judged gone by an answer from before it", () =>
    on(async (home, fake) => {
      const before = await seen(home);
      fake.coverRepositories(home.installation.id, [home.repo.fullName, "acme/late"]);
      const added = fake.install(home.app.appId, { account: "acme", repos: ["acme/gears"] });
      expect((await syncApp(home, home.app.con)).problem).toBeUndefined();
      expect((await recordApp(home, before)).problem).toBeUndefined();
      const all = [...records(home).values()];
      expect(all.find((c) => c.installationId === added)?.state).toBe("connected");
      const stateOf = (repo: string) =>
        all.find((c) => subjectOfCon(home.hangarRoot, c.id)?.repo === repo)?.state;
      expect([stateOf("acme/late"), stateOf("acme/gears")]).toEqual(["pending", "pending"]);
    }),
  );

  /** GitHub says it lists `total` of something, and gives the rows `rows` makes. */
  const listing = (home: TestHome, path: string, body: (page: unknown) => unknown) => {
    const ports = {
      ...home.ports,
      fetch: async (input: string, init: RequestInit): Promise<Response> => {
        const answered = await fetch(input, init);
        if (new URL(input).pathname !== path) return answered;
        return Response.json(body(await answered.json()));
      },
    };
    return { ...home, ports } as TestHome;
  };

  slow(
    "when GitHub lists more repositories than Home reads, the sync says so and marks none unreachable",
    () =>
      on(async (seeded, fake) => {
        await syncApp(seeded, seeded.app.con);
        fake.coverRepositories(seeded.installation.id, ["acme/other"]);
        const home = listing(seeded, "/installation/repositories", (page) => ({
          ...(page as object),
          total_count: LIST_LIMIT + 1,
        }));
        const answer = await syncApp(home, home.app.con);
        expect(answer.problem).toBeUndefined();
        expect(answer.cut).toBe(
          `GitHub lists more than ${LIST_LIMIT} repositories for this app, and Home reads the first ${LIST_LIMIT}. None is marked unreachable. On GitHub, let the app see only the repositories you need.`,
        );
        expect(records(home).get(home.repo.con)?.state).toBe("pending");
        // A whole list that leaves it out does.
        expect((await syncApp(seeded, home.app.con)).cut).toBeUndefined();
        expect(records(home).get(home.repo.con)?.state).toBe("unreachable");
      }),
  );

  slow("a cut list of installations takes none for uninstalled, and the sync says so", () =>
    on(async (seeded, fake) => {
      await syncApp(seeded, seeded.app.con);
      // Every page is full of other accounts, whichever page is asked for.
      const full = (per: number) =>
        Array.from({ length: per }, (_, i) => ({
          id: 900_000 + i,
          account: { id: 7, login: "acme-other" },
          repository_selection: "selected",
          permissions: {},
          suspended_at: "2026-12-01T00:00:00Z",
        }));
      const cut = {
        ...seeded,
        ports: {
          ...seeded.ports,
          fetch: async (input: string, init: RequestInit): Promise<Response> => {
            const url = new URL(input);
            if (url.pathname !== "/app/installations") return fetch(input, init);
            return Response.json(full(Number(url.searchParams.get("per_page"))));
          },
        },
      } as TestHome;
      const answer = await syncApp(cut, cut.app.con);
      expect(answer.cut).toContain(
        `GitHub lists more than ${LIST_LIMIT} installations of this app, and Home reads the first ${LIST_LIMIT}. None is taken for uninstalled.`,
      );
      expect(records(cut).get(cut.installation.con)?.state).toBe("connected");
      // A whole list that leaves it out does.
      fake.uninstall(seeded.installation.id);
      expect((await syncApp(seeded, seeded.app.con)).cut).toBeUndefined();
      expect(records(seeded).get(seeded.installation.con)?.state).toBe("removed");
    }),
  );

  slow(
    "an installation whose repositories GitHub did not list is named in the sync's problem",
    () =>
      on(async (seeded, fake) => {
        fake.install(seeded.app.appId, { account: "acme-two", repos: ["acme-two/tools"] });
        const { home, stop } = interrupting(seeded, {
          match: (_method, path) => path === "/installation/repositories",
          answer: () => new Response(null, { status: 503 }),
        });
        const asked = await seen(home);
        expect([...asked.unread.values()]).toEqual([
          expect.stringMatching(
            /^GitHub did not list the repositories of acme: .+ Run the sync again\.$/,
          ),
          expect.stringMatching(/^GitHub did not list the repositories of acme-two: /),
        ]);
        expect(whatIsNew(home, asked).problem).toContain("the repositories of acme:");
        const answer = await recordApp(home, asked);
        expect(answer.problem).toContain("the repositories of acme-two:");
        // What is recorded of them stays, and the next sync reads them.
        expect(records(home).get(home.repo.con)?.state).toBe("pending");
        stop();
        expect((await syncApp(home, home.app.con)).problem).toBeUndefined();
      }),
  );

  slow("an app whose name Home lost is completed with no server, and none is guessed", () =>
    on(async (home) => {
      const con = await halfConverted(home, 8181);
      const read = readSubjects(home.hangarRoot);
      if (read.state !== "present") throw new Error("no subjects");
      const { [con]: _lost, ...subjects } = read.subjects;
      writeFileSync(
        file(home, "subjects.json"),
        JSON.stringify({ v: 1, rev: read.rev + 1, subjects }),
      );
      expect(await completeConversion(home, con, { id: 8181, slug: "x" })).toEqual({ ok: true });
      expect(records(home).get(con)?.state).toBe("connected");
      expect(subjectOfCon(home.hangarRoot, con)).toEqual({ label: "CrewHaus Home", slug: "x" });
    }),
  );

  slow("only the permissions Home knows are recorded, so one GitHub adds holds nothing up", () =>
    on(async (seeded) => {
      const home = listing(seeded, "/app/installations", (page) =>
        (page as { permissions: object }[]).map((i) => ({
          ...i,
          permissions: { ...i.permissions, a_permission_of_tomorrow: "write" },
        })),
      );
      expect((await syncApp(home, home.app.con)).problem).toBeUndefined();
      const held = records(home).get(home.installation.con)?.permissions;
      expect(held).toMatchObject({ contents: "write" });
      expect(held).not.toHaveProperty("a_permission_of_tomorrow");
      expect(whatIsNew(home, await seen(home))).toEqual({ changes: false });
    }),
  );

  slow("a line Home's records refuse is the sync's problem, and the rest is recorded", () =>
    on(async (home, fake) => {
      fake.coverRepositories(home.installation.id, [home.repo.fullName, "acme/more"]);
      const answer = await seen(home);
      const [info] = answer.installed;
      const spoiled = {
        ...answer,
        installed: [{ ...(info as NonNullable<typeof info>), selection: "some" as "selected" }],
      };
      expect(whatIsNew(home, spoiled)).toMatchObject({
        problem: expect.stringContaining(`Home did not record installation ${info?.id}:`),
      });
      const done = await recordApp(home, spoiled);
      expect(done.problem).toContain(`Home did not record installation ${info?.id}:`);
      const names = [...records(home).keys()].map((c) => subjectOfCon(home.hangarRoot, c)?.repo);
      expect(names).toContain("acme/more");
    }),
  );

  slow("an app whose server cannot be read is asked nothing", () =>
    on(async (home, fake) => {
      writeFileSync(file(home, "subjects.json"), "{");
      const before = fake.requests().length;
      expect(await syncApp(home, home.app.con)).toMatchObject({
        problem: noHost(home.hangarRoot, home.app.con),
        stuck: true,
      });
      expect(fake.requests()).toHaveLength(before);
    }),
  );

  slow("an app with no key in Home's store is asked nothing, and says how it gets one", () =>
    on(async (home, fake) => {
      await home.secrets.delete(`github-app.${home.app.con}.pem`);
      const before = fake.requests().length;
      const synced = await syncApp(home, home.app.con);
      expect(synced.stuck).toBe(true);
      expect(synced.problem).toContain("Make a new one in the app's settings on GitHub");
      expect(synced.problem).toEndWith(
        `crewhaus github disconnect ${home.app.con} --confirm ${shellWord("CrewHaus for acme")}`,
      );
      const minted = await refresh(home);
      expect(minted.failed.map((f) => f.why)).toEqual([synced.problem as string]);
      expect(fake.requests()).toHaveLength(before);
      // With no name on record either, its id is what the command types.
      const names = file(home, "subjects.json");
      const body = JSON.parse(readFileSync(names, "utf8"));
      Reflect.deleteProperty(body.subjects, home.app.con);
      writeFileSync(names, JSON.stringify(body));
      expect(disconnectVerb(home.hangarRoot, home.app.con)).toBe(
        `crewhaus github disconnect ${home.app.con} --confirm ${home.app.con}`,
      );
      // While the names cannot be read, the file is what is repaired: no app is given up for it.
      writeFileSync(names, "{");
      for (const says of [
        noKey(home.hangarRoot, home.app.con),
        noClient(home.hangarRoot, home.app.con),
      ]) {
        expect(says).toMatch(/^The app's (key|client secret) is not in Home's secret store\./);
        expect(says).toContain("Home cannot read the names of its connections");
        expect(says).toContain("Repair that file");
        expect(says).not.toContain("disconnect");
      }
    }),
  );
});

describe("apps on two GitHub servers that gave out the same numbers", () => {
  test("each works with its own secrets, and disconnecting one leaves the other working", async () => {
    const fakes = [fakeGitHub(), fakeGitHub()] as const;
    try {
      const { home, harnessDir, one, two } = await twoServers(fakes);
      expect(one.appId).toBe(two.appId);
      expect(one.repoCon).not.toBe(two.repoCon);
      // GitHub numbered both installations alike too: each is recorded as its own server's.
      const installs = [
        ...(
          connectionsById(home.hangarRoot) as Exclude<ReturnType<typeof connectionsById>, string>
        ).values(),
      ].filter((c) => c.kind === "github-installation");
      expect(installs.map((c) => c.installationId)).toEqual([
        installs[0]?.installationId,
        installs[0]?.installationId,
      ]);
      expect(new Set(installs.map((c) => c.subjectDigest)).size).toBe(2);
      const harnesses = [{ id: HARNESS_ID, dir: harnessDir }];
      const refresh = () => refreshLeases({ ...home, harnesses, force: true });
      const tokens = () => fakes.map((f) => f.issuedTokens().length);
      const before = tokens();
      expect(await refresh()).toMatchObject({ minted: 2, failed: [] });
      expect(tokens()).toEqual(before.map((n) => n + 1));
      const secretsOf = (con: string) =>
        Promise.all(
          (["pem", "webhook", "client"] as const).map((k) => readAppSecret(home.secrets, con, k)),
        );
      const [first, second] = [await secretsOf(one.con), await secretsOf(two.con)];
      expect(new Set([...first, ...second]).size).toBe(6);

      // A key GitHub does not know stops the app it was given to, and no other.
      const key = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs1", format: "pem" },
      }).privateKey;
      expect(await replaceAppKey(home, one.con, key)).toEqual({ ok: true });
      expect(await secretsOf(two.con)).toEqual(second);
      expect((await syncApp(home, one.con)).problem).toBeDefined();
      expect((await syncApp(home, two.con)).problem).toBeUndefined();
      expect(await replaceAppKey(home, one.con, first[0] as string)).toEqual({ ok: true });
      expect((await syncApp(home, one.con)).problem).toBeUndefined();

      const done = await disconnectApp(home, one.con, harnesses);
      expect(done).toMatchObject({ ok: true, leases: { left: [] } });
      expect(await secretsOf(one.con)).toEqual([undefined, undefined, undefined]);
      expect(await secretsOf(two.con)).toEqual(second);
      expect(await clearRemovedApps(home)).toEqual([]);
      // The harness still names the removed one, and only that is refused a token.
      expect(await refresh()).toMatchObject({ minted: 1, failed: [{ binding: one.binding }] });
      expect((await syncApp(home, two.con)).problem).toBeUndefined();
    } finally {
      for (const fake of fakes) await fake.stop();
    }
  }, 60_000); // Two apps are made, and a key more; each is an RSA key, slow on a busy machine.
});

describe("where GitHub sends people back to from an app", () => {
  const THERE = "https://home.example.test";

  slow("is the address it was created at, until its owner moves it on GitHub", async () => {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      const made = await createAppRecord(home, {
        owner: OWNER,
        host: "github.com",
        access: "read",
        issuesWrite: false,
        webhooks: false,
        homeOrigin: `${HERE}/`,
      });
      if (!made.ok) throw new Error(made.reason);
      const manifest = buildManifest({
        name: made.name,
        access: "read",
        issuesWrite: false,
        homeOrigin: HERE,
        con: made.con,
      });
      const code = fake.submitManifest(manifest, { login: "acme" });
      const app = await convertManifest(home.ports, home.ports.serverFor("github.com"), code);
      await storeConverted(home, made.con, app);
      expect(
        await completeConversion(home, made.con, {
          id: app.id,
          slug: app.slug,
          ownerLogin: app.owner.login,
          ownerType: app.owner.type,
        }),
      ).toEqual({ ok: true });
      const recordNow = () => {
        const byId = connectionsById(home.hangarRoot);
        const record = typeof byId === "string" ? undefined : byId.get(made.con);
        if (record === undefined) throw new Error("no record");
        return record;
      };
      const asked = () => fake.requests().filter((r) => r === "GET /app").length;
      expect(await wayBackOf(home, recordNow(), HERE)).toEqual({ here: true, moved: false });
      expect(asked()).toBe(0);
      const settings = "https://github.com/organizations/acme/settings/apps/crewhaus-home";
      expect(await wayBackOf(home, recordNow(), THERE)).toEqual({
        here: false,
        address: HERE,
        settings,
      });
      fake.setHomepage(app.id, `${THERE}/welcome`);
      expect(await wayBackOf(home, recordNow(), THERE)).toEqual({ here: true, moved: true });
      expect(await recordWayBack(home, made.con, THERE)).toEqual({ ok: true });
      expect(await wayBackOf(home, recordNow(), THERE)).toEqual({ here: true, moved: false });
      // A homepage that is neither address is nobody's way back here.
      fake.setHomepage(app.id, "https://acme.example.test");
      expect(await wayBackOf(home, recordNow(), HERE)).toEqual({
        here: false,
        address: THERE,
        settings,
      });
      // With no address on record and GitHub out of reach, nothing is guessed.
      const {
        slug: _slug,
        homeOrigin: _origin,
        ...bare
      } = subjectOfCon(home.hangarRoot, made.con) as ConnectionSubject;
      await changeConnections(home.hangarRoot, (held) => held.name(made.con, bare));
      const { home: cut } = interrupting(home, {
        match: (_method, path) => path === "/app",
        answer: () => new Response(null, { status: 503 }),
      });
      expect(await wayBackOf(cut, recordNow(), HERE)).toEqual({ here: false });
    } finally {
      await fake.stop();
    }
  });

  test("a proposed name and a settings page are short enough to be answered whole", () => {
    expect(appNameFor("acme")).toBe("CrewHaus for acme");
    for (const account of [
      "a".repeat(39),
      "widgets-and-gadgets-incorporated",
      `${"a".repeat(17)}-b`,
    ]) {
      const name = appNameFor(account);
      expect(name.length).toBeLessThan(32);
      expect(name).not.toEndWith("-");
    }
    const at = { label: "x", host: "github.com", login: "acme" };
    const org = { accountType: "organization" } as const;
    const longest = "s".repeat(31);
    expect(settingsPageOf(org, { ...at, slug: longest })).toBe(
      `https://github.com/organizations/acme/settings/apps/${longest}`,
    );
    expect(settingsPageOf(org, { ...at, slug: `${longest}s` })).toBeUndefined();
    expect(settingsPageOf(org, { ...at, login: `a${longest}`, slug: "x" })).toBeUndefined();
    // One that reads as a credential is covered, so no address is built from it.
    const reads = ["sk", "widgets-and-gadgets"].join("-");
    expect(settingsPageOf(org, { ...at, login: reads, slug: "x" })).toBeUndefined();
    expect(appNameFor(reads)).toBe("CrewHaus Home");
    // Nothing is guessed for a server, a slug or an organization Home does not know.
    expect(settingsPageOf({ accountType: "personal" }, { label: "x", slug: "x" })).toBeUndefined();
    expect(settingsPageOf(org, { label: "x", host: "github.com", slug: "x" })).toBeUndefined();
    expect(settingsPageOf({ accountType: "personal" }, { ...at, slug: "x" })).toBe(
      "https://github.com/settings/apps/x",
    );
  });
});
