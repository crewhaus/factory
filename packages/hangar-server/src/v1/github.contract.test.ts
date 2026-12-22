/**
 * A harness bound through a GitHub App, over the API: what `github.status` says of its
 * access, and that binding again, unbinding and retiring each end the token Home issued.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { IDEMPOTENCY_HEADER } from "@crewhaus/control-contract";
import {
  changeConnections,
  connectionBindingsFileOf,
  controlPaths,
  foldStates,
  readHomeInstallationBindings,
} from "@crewhaus/control-records";
import { workspaceCommandsLedger } from "@crewhaus/control-service";
import { connectionsById } from "@crewhaus/github-app";
import type { KeychainPort } from "@crewhaus/secrets-manager";
import { leasePathOf, readLease } from "@crewhaus/tool-codehost/credentials";
import { type FakeGitHub, fakeGitHub } from "service-fakes";
import { type TestHome, removeRoots, seedHome } from "../../../github-app/src/test-helpers";
import { type V1Home, v1Home } from "../__test__/v1-home";

const SLOW = 60_000; // a whole Home boots, and each step asks a loopback GitHub

let home: V1Home;
let fake: FakeGitHub;
let h: { id: string; dir: string };
let seeded: TestHome;

beforeAll(async () => {
  fake = fakeGitHub();
  const server = { web: fake.url, api: fake.url };
  home = await v1Home({
    github: { ports: { allowLoopback: true, serverFor: () => server } },
    keychain,
  });
  h = await home.harness("through-an-app");
  seeded = await seedHome(fake, {
    at: { hangarRoot: home.t.hangarRoot, harnessDir: h.dir, harness: h.id },
  });
}, SLOW);

afterAll(async () => {
  await home?.t.stop();
  await fake?.stop();
  removeRoots();
});

/** This computer's keychain, for the test: what it holds, and each call that writes to it. */
const held = new Map<string, string>();
const keychainWrites: string[] = [];
const keychain: KeychainPort = {
  get: async ({ name }) => held.get(name) ?? null,
  set: async ({ name, value }) => {
    keychainWrites.push(`set ${name}`);
    held.set(name, value);
  },
  delete: async ({ name }) => {
    keychainWrites.push(`delete ${name}`);
    return held.delete(name);
  },
};

let keys = 0;
const post = (path: string, body: unknown = {}) =>
  home.call("POST", path, { body, headers: { [IDEMPOTENCY_HEADER]: `github-${++keys}` } });
const refresh = async (): Promise<string> => {
  const done = await post(`/api/v1/harnesses/${h.id}/github/refresh`);
  expect(done.body["receipt"]).toMatchObject({ state: "succeeded" });
  return fake.issuedTokens().at(-1)?.token as string;
};
const access = async () => {
  const status = await home.call("GET", "/api/v1/connections/github");
  return (status.body["bound"] as Array<Record<string, unknown>>)[0];
};
const file = () => join(h.dir, leasePathOf("app"));

describe("a harness bound through a GitHub App", () => {
  test(
    "reading the status writes nothing to the keychain, and says where the app's key is",
    async () => {
      const read = await home.call("GET", "/api/v1/connections/github");
      expect(read.body).toMatchObject({
        present: true,
        store: "file",
        note: null,
        apps: [{ configured: { pem: true, webhook: true, client: true } }],
      });
      expect((read.body["bound"] as unknown[]).length).toBe(1);
      expect(keychainWrites).toEqual([]);
      // Open, Home is on the list of the Homes whose records count for this list.
      const list = JSON.parse(readFileSync(join(home.t.registryRoot, "harnesses.json"), "utf8"));
      expect(list.homeRoots).toEqual([home.t.hangarRoot]);
    },
    SLOW,
  );

  test(
    "a member who cannot manage the registry is told why no harness is listed",
    async () => {
      const viewer = await home.member("Viv", "viewer");
      const read = await home.call("GET", "/api/v1/connections/github", { secret: viewer.secret });
      expect(read.body).toMatchObject({
        present: true,
        note: "You need permission to manage Home's registry to see which harnesses use this.",
        bound: [],
      });
    },
    SLOW,
  );

  test(
    "status says why it has no access: absent, unreadable or expired; then that it has",
    async () => {
      const verb = `crewhaus github refresh --harness ${h.id}`;
      expect(await access()).toMatchObject({ leaseUntil: null, why: "absent", verb });
      mkdirSync(dirname(file()), { recursive: true });
      writeFileSync(file(), "{");
      expect(await access()).toMatchObject({ leaseUntil: null, why: "unreadable", verb });
      await refresh();
      const now = await access();
      expect(now).toMatchObject({ why: null, verb: null });
      const lease = await Bun.file(file()).json();
      expect(now?.["leaseUntil"]).toBe(lease.expiresAt);
      writeFileSync(file(), JSON.stringify({ ...lease, expiresAt: lease.issuedAt }));
      expect(await access()).toMatchObject({ leaseUntil: lease.issuedAt, why: "expired", verb });
      rmSync(file());
    },
    SLOW,
  );

  test(
    "a harness that holds its own lock keeps no access: an unbind ends it, its receipt in Home's ledger",
    async () => {
      const token = await refresh();
      const lock = join(h.dir, controlPaths(h.dir).lockFile);
      mkdirSync(lock);
      try {
        const unbound = await home.call("DELETE", `/api/v1/harnesses/${h.id}/connections/app`, {
          headers: { [IDEMPOTENCY_HEADER]: `github-${++keys}` },
        });
        expect(unbound.body["receipt"]).toMatchObject({
          state: "succeeded",
          target: `home/harness/${h.id}`,
        });
        expect(fake.revokedTokens()).toContain(token);
        expect(JSON.stringify(unbound.body)).toContain("the harness's own file could not follow");
        const id = (unbound.body["receipt"] as { id: string }).id;
        const read = await home.call("GET", `/api/v1/refs/home/cmd/${id}`);
        expect(read.status).toBe(200);
      } finally {
        rmSync(lock, { recursive: true });
      }
      const bound = await post(`/api/v1/harnesses/${h.id}/connections`, {
        name: "app",
        connection: seeded.repo.con,
        scope: "propose",
      });
      expect(bound.body["receipt"]).toMatchObject({ state: "succeeded" });
    },
    SLOW,
  );

  const unbind = () =>
    home.call("DELETE", `/api/v1/harnesses/${h.id}/connections/app`, {
      headers: { [IDEMPOTENCY_HEADER]: `github-${++keys}` },
    });
  const bindAt = (scope: string) =>
    post(`/api/v1/harnesses/${h.id}/connections`, {
      name: "app",
      connection: seeded.repo.con,
      scope,
    });
  const bindingOf = () => {
    const read = readHomeInstallationBindings(home.t.hangarRoot);
    return read.state === "present" ? read.bindings[h.id]?.["app"] : undefined;
  };
  for (const [what, hide] of [
    ["spec file", () => join(h.dir, "crewhaus.yaml")],
    ["folder", () => h.dir],
  ] as const) {
    test(
      `a harness whose ${what} is gone is narrowed and unbound all the same`,
      async () => {
        const token = await refresh();
        const path = hide();
        renameSync(path, `${path}-away`);
        try {
          const narrowed = await bindAt("read");
          expect(narrowed.body["receipt"]).toMatchObject({ state: "succeeded" });
          expect(bindingOf()).toMatchObject({ scope: "read" });
          expect(fake.revokedTokens()).toContain(token);
          const unbound = await unbind();
          expect(unbound.body["receipt"]).toMatchObject({ state: "succeeded" });
          expect(bindingOf()).toBeUndefined();
          expect(JSON.stringify(unbound.body).includes("own file could not follow")).toBe(
            what === "folder",
          );
          // Giving access needs the folder, and makes none.
          if (what === "folder") {
            const bound = await bindAt("read");
            expect(bound.status).toBe(409);
            expect(bound.body["error"]).toMatchObject({ reason: "harness_missing" });
            expect(existsSync(h.dir)).toBe(false);
          }
        } finally {
          renameSync(`${path}-away`, path);
        }
        if (what === "folder") await unbind();
        expect((await bindAt("propose")).body["receipt"]).toMatchObject({ state: "succeeded" });
      },
      SLOW,
    );
  }

  test(
    "with access on record, the harness keeps its id and its row, whatever its own file names",
    async () => {
      await refresh();
      const own = join(h.dir, controlPaths(h.dir).harnessIdentityFile);
      const copy = join(h.dir, connectionBindingsFileOf(h.dir));
      const bindings = readFileSync(copy, "utf8");
      const name = (id: string) => writeFileSync(own, JSON.stringify({ v: 1, id, createdAt: "t" }));
      const register = async () => {
        const res = await home.call("POST", "/api/harnesses", { body: { dir: h.dir } });
        return (res.body["entry"] as { id: string }).id;
      };
      const drop = () => home.call("DELETE", `/api/h/${h.id}`);
      mkdirSync(dirname(own), { recursive: true });
      name("hrn_00000000000000c7");
      expect(await register()).toBe(h.id);
      const held = await drop();
      expect(held.status).toBe(409);
      expect(held.body["error"]).toContain("(app)");
      expect(held.body["error"]).toContain(`crewhaus repo unbind app --harness ${h.id}`);

      const token = fake.issuedTokens().at(-1)?.token as string;
      expect((await unbind()).body["receipt"]).toMatchObject({ state: "succeeded" });
      expect(bindingOf()).toBeUndefined();
      expect(fake.revokedTokens()).toContain(token);
      // Then the next registration takes the id its file names, and back; nothing is issued.
      expect(await register()).toBe("hrn_00000000000000c7");
      name(h.id);
      writeFileSync(copy, bindings);
      expect(await register()).toBe(h.id);
      const issued = fake.issuedTokens().length;
      await post(`/api/v1/harnesses/${h.id}/github/refresh`);
      expect(fake.issuedTokens()).toHaveLength(issued);
      expect((await drop()).body).toMatchObject({ removed: true });
      expect(await register()).toBe(h.id);
      expect((await bindAt("propose")).body["receipt"]).toMatchObject({ state: "succeeded" });
    },
    SLOW,
  );

  test(
    "whoever may read the harness may read the receipt of a change to its bindings, and no one else",
    async () => {
      const bound = await bindAt("propose");
      const { id } = bound.body["receipt"] as { id: string };
      const other = await home.harness("another-one");
      const reader = await home.member("Rae", "viewer", { scope: `harness:${h.id}` });
      const stranger = await home.member("Sol", "viewer", { scope: `harness:${other.id}` });
      const read = (secret: string) => home.call("GET", `/api/v1/refs/home/cmd/${id}`, { secret });
      expect((await read(reader.secret)).status).toBe(200);
      expect((await read(stranger.secret)).status).toBe(404);
      // A receipt on a connection is Home's own, whoever asks.
      const synced = await post(`/api/v1/connections/github/installations/${seeded.app.con}/sync`);
      const own = (synced.body["receipt"] as { id: string } | undefined)?.id;
      if (own === undefined) throw new Error(JSON.stringify(synced.body));
      const asked = await home.call("GET", `/api/v1/refs/home/cmd/${own}`, {
        secret: reader.secret,
      });
      expect(asked.status).toBe(404);
    },
    SLOW,
  );

  test(
    "access on record for a harness off the list is ended by its id, by whoever manages the list",
    async () => {
      await bindAt("read");
      const token = await refresh();
      const list = join(home.t.registryRoot, "harnesses.json");
      const text = readFileSync(list, "utf8");
      const doc = JSON.parse(text);
      doc.harnesses = doc.harnesses.filter((row: { id: string }) => row.id !== h.id);
      writeFileSync(list, JSON.stringify(doc));
      try {
        // Its own maintainer may change its bindings while it is listed, and does not manage the list.
        const own = await home.member("Vic", "maintainer", { scope: `harness:${h.id}` });
        const path = `/api/v1/harnesses/${h.id}/connections/app`;
        const asked = await home.call("DELETE", path, {
          secret: own.secret,
          headers: { [IDEMPOTENCY_HEADER]: `github-${++keys}` },
        });
        expect(asked.status).toBe(403);
        expect(bindingOf()).toBeDefined();
        const ended = await unbind();
        expect(ended.body).toMatchObject({
          receipt: { state: "succeeded" },
          did: expect.stringContaining("Home lists no folder for that harness"),
        });
        expect(bindingOf()).toBeUndefined();
        expect(fake.revokedTokens()).toContain(token);
        // Nothing is on record under it any more: it is an id Home does not know.
        expect((await unbind()).status).toBe(404);
      } finally {
        writeFileSync(list, text);
      }
      expect((await bindAt("propose")).body["receipt"]).toMatchObject({ state: "succeeded" });
    },
    SLOW,
  );

  test(
    "an app whose server Home cannot read is shown with none",
    async () => {
      const hosts = async () => {
        const status = await home.call("GET", "/api/v1/connections/github");
        return (status.body["apps"] as { host: unknown }[]).map((a) => a.host);
      };
      expect(await hosts()).toEqual(["github.com"]);
      const put = (host?: string) =>
        changeConnections(home.t.hangarRoot, (held) => {
          const { host: _host, ...rest } = held.subjects.get(seeded.app.con) ?? { label: "x" };
          held.name(seeded.app.con, { ...rest, ...(host !== undefined ? { host } : {}) });
        });
      await put();
      expect(await hosts()).toEqual([null]);
      await put("github.com");
    },
    SLOW,
  );

  test(
    "binding it to read, unbinding it and retiring the harness each end the token it had",
    async () => {
      const bind = (scope: string) =>
        post(`/api/v1/harnesses/${h.id}/connections`, {
          name: "app",
          connection: seeded.repo.con,
          scope,
        });
      const first = await refresh();
      expect((await bind("read")).body["receipt"]).toMatchObject({ state: "succeeded" });
      expect(fake.revokedTokens()).toContain(first);
      const second = await refresh();
      const unbound = await home.call("DELETE", `/api/v1/harnesses/${h.id}/connections/app`, {
        headers: { [IDEMPOTENCY_HEADER]: `github-${++keys}` },
      });
      expect(unbound.body["receipt"]).toMatchObject({ state: "succeeded" });
      expect(fake.revokedTokens()).toContain(second);
      expect((await bind("propose")).body["receipt"]).toMatchObject({ state: "succeeded" });
      const third = await refresh();
      const path = `/api/v1/harnesses/${h.id}/controls/retire`;
      const plan = await home.call("POST", path, { body: {} });
      const retired = await home.call("POST", path, {
        body: { dryRun: false, confirmName: "through-an-app", nonce: plan.body["nonce"] },
      });
      expect(JSON.stringify(retired.body)).toContain("retire.github-lease");
      expect(fake.revokedTokens()).toContain(third);
      expect(await Bun.file(file()).exists()).toBe(false);
    },
    SLOW,
  );
});

describe("a running Home", () => {
  /** A Home with a bound harness, its GitHub at `at`; its owner's webhook address when `open`. */
  async function running(at: FakeGitHub, open: boolean) {
    const server = { web: at.url, api: at.url };
    const own = await v1Home({
      github: { ports: { allowLoopback: true, serverFor: () => server } },
      ingress: { port: 0 },
      ...(open
        ? {
            prepare: ({ hangarRoot }) =>
              writeFileSync(
                join(hangarRoot, "settings.json"),
                JSON.stringify({
                  ingress: { publicUrl: "https://hooks.example.test", port: 7788 },
                }),
              ),
          }
        : {}),
    });
    const harness = await own.harness("in-the-background");
    const made = await seedHome(at, {
      at: { hangarRoot: own.t.hangarRoot, harnessDir: harness.dir, harness: harness.id },
    });
    return { own, harness, made };
  }

  test(
    "takes a signed delivery at its ingress and syncs the app, and its tick mints the harness's token",
    async () => {
      const at = fakeGitHub();
      const { own, harness, made } = await running(at, true);
      try {
        const ingress = own.t.server.ingress;
        if (ingress === undefined) throw new Error("no ingress");
        at.install(made.app.appId, { account: "acme-two", repos: ["acme-two/tools"] });
        const to = `${ingress.url}/hooks/github/${made.app.con}`;
        const event = { action: "created", installation: { id: 1 } };
        const forged = await at.deliverWebhook(to, "installation", event, "another secret");
        expect(forged.status).toBe(401);
        const sent = await at.deliverWebhook(to, "installation", event, made.app.webhookSecret);
        expect(sent.status).toBe(200);
        // Stopping the ingress is how a Home waits for it; here the receipt says it is done.
        const deliveries = () => {
          const fold = foldStates(workspaceCommandsLedger(own.t.hangarRoot));
          if (!fold.ok) throw new Error(fold.reason);
          return [...fold.objects.values()]
            .map((o) => o.record as Record<string, unknown>)
            .filter((r) => r["kind"] === "github.delivery");
        };
        while (!["succeeded", "failed"].includes(String(deliveries()[0]?.["state"]))) {
          await Bun.sleep(10);
        }
        expect(deliveries()).toMatchObject([{ state: "succeeded" }]);
        const byId = connectionsById(own.t.hangarRoot);
        if (typeof byId === "string") throw new Error(byId);
        expect(
          [...byId.values()].filter((c) => c.kind === "github-installation").map((c) => c.state),
        ).toEqual(["connected", "connected"]);

        expect(readLease(harness.dir, "app").state).toBe("absent");
        const tick = await own.t.server.scheduler.tick();
        expect(tick.ran).toEqual(expect.arrayContaining(["github-leases", "github-installations"]));
        expect(tick.failed).toEqual([]);
        expect(readLease(harness.dir, "app").state).toBe("present");
      } finally {
        await own.t.stop();
        await at.stop();
      }
    },
    SLOW,
  );

  test(
    "with no public address set, serves no webhook and still keeps the harness's token",
    async () => {
      const at = fakeGitHub();
      const { own, harness } = await running(at, false);
      try {
        expect(own.t.server.ingress).toBeUndefined();
        await own.t.server.scheduler.tick();
        expect(readLease(harness.dir, "app").state).toBe("present");
      } finally {
        await own.t.stop();
        await at.stop();
      }
    },
    SLOW,
  );
});
