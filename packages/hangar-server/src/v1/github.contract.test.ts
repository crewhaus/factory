/**
 * A harness bound through a GitHub App, over the API: what `github.status` says of its
 * access, and that binding again, unbinding and retiring each end the token Home issued.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { IDEMPOTENCY_HEADER } from "@crewhaus/control-contract";
import { controlPaths } from "@crewhaus/control-records";
import type { KeychainPort } from "@crewhaus/secrets-manager";
import { leasePathOf } from "@crewhaus/tool-codehost/credentials";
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
      expect(read.body).toMatchObject({ present: true, store: "file", note: null });
      expect((read.body["bound"] as unknown[]).length).toBe(1);
      expect(keychainWrites).toEqual([]);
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
