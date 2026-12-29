/**
 * A harness bound through a GitHub App, over the API: what `github.status` says of its
 * access, and that binding again, unbinding and retiring each end the token Home issued.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { writeOwnerBlock } from "@crewhaus/access-control";
import { IDEMPOTENCY_HEADER } from "@crewhaus/control-contract";
import {
  changeConnections,
  connectionBindingsFileOf,
  controlPaths,
  foldStates,
  readHomeInstallationBindings,
  writeHomeInstallationBinding,
} from "@crewhaus/control-records";
import { workspaceCommandsLedger } from "@crewhaus/control-service";
import { connectionsById } from "@crewhaus/github-app";
import { openHangarRegistry, unbindCommand } from "@crewhaus/harness-registry";
import type { KeychainPort } from "@crewhaus/secrets-manager";
import { leasePathOf, readLease } from "@crewhaus/tool-codehost/credentials";
import { type FakeGitHub, fakeGitHub } from "service-fakes";
import { type TestHome, inJson, removeRoots, seedHome } from "../../../github-app/src/test-helpers";
import { type V1Home, v1Home } from "../__test__/v1-home";
import type { BootOptions } from "../testkit";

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
const send = (own: V1Home, method: string, path: string, body?: unknown, secret?: string) =>
  own.call(method, path, {
    ...(body !== undefined ? { body } : {}),
    ...(secret !== undefined ? { secret } : {}),
    headers: { [IDEMPOTENCY_HEADER]: `reader-${++keys}` },
  });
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
        note: "Ask an owner of this Home to see which harnesses use these repositories.",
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
      // What Home issued stands until the time Home has for it, whatever the file says.
      const until = lease.expiresAt;
      expect(await access()).toMatchObject({ leaseUntil: until, why: "expired", verb });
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
        const headers = { [IDEMPOTENCY_HEADER]: `github-${++keys}` };
        const ended = await home.call("DELETE", path, { headers });
        expect(ended.body).toMatchObject({
          receipt: { state: "succeeded" },
          did: expect.stringContaining("Home lists no folder for that harness"),
        });
        // Asked again with the same key, Home answers the receipt of what it did.
        const repeated = await home.call("DELETE", path, { headers });
        expect([repeated.status, repeated.body["receipt"]]).toEqual([
          ended.status,
          ended.body["receipt"],
        ]);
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

describe("a harness another Home that serves the list has access on record for", () => {
  const B = "hrn_00000000000000b0";
  const COUNT = "1 record of GitHub access that may be this harness's still stands.";

  test(
    "each command and refusal says so; only one who manages Home is told where that Home is",
    async () => {
      const at = fakeGitHub();
      const server = { web: at.url, api: at.url };
      const own = await v1Home({
        github: { ports: { allowLoopback: true, serverFor: () => server } },
        keychain,
      });
      const other = realpathSync(mkdtempSync(join(tmpdir(), "hangar-other-home-")));
      try {
        const a = await own.harness("told");
        const made = await seedHome(at, {
          at: { hangarRoot: own.t.hangarRoot, harnessDir: a.dir, harness: a.id },
        });
        const kept = readHomeInstallationBindings(own.t.hangarRoot);
        if (kept.state !== "present") throw new Error("recorded");
        const binding = kept.bindings[a.id]?.["app"] ?? null;
        await writeHomeInstallationBinding(other, { harness: a.id, name: "app", binding });
        openHangarRegistry({ root: own.t.registryRoot, env: {} }).noteHome(other);
        const mae = await own.member("Mae", "maintainer", { scope: `harness:${a.id}` });
        const max = await own.member("Max", "owner", { scope: `harness:${a.id}` });
        const send = (method: string, path: string, body?: unknown, secret?: string) =>
          own.call(method, path, {
            ...(body !== undefined ? { body } : {}),
            ...(secret !== undefined ? { secret } : {}),
            headers: { [IDEMPOTENCY_HEADER]: `stands-${++keys}` },
          });
        const bindings = `/api/v1/harnesses/${a.id}/connections`;
        const through = (scope: string) => ({ name: "app", connection: made.repo.con, scope });
        const line = `Another Home that serves this list still has GitHub access on record as app, to propose changes, for ${a.id}. `;
        const ends = unbindCommand("app", a.id, other);
        const bare = "Someone who manages that Home can end it.";
        for (const [secret, says] of [
          [undefined, `To end it: ${ends}`],
          [mae.secret, bare],
        ] as const) {
          // A bind that narrows, and an unbind: the answer names it, and the receipt counts it.
          // Mae may unbind here; to bind this connection she would need its owner's grant.
          const narrows = ["POST", bindings, through("read")] as const;
          for (const [method, path, body] of [
            ...(secret === undefined ? [narrows] : []),
            ["DELETE", `${bindings}/app`, undefined] as const,
          ]) {
            const done = await send(method, path, body, secret);
            expect(done.body).toMatchObject({
              receipt: { state: "succeeded" },
              stands: [`${line}${says}`],
            });
            const receipt = JSON.stringify(done.body["receipt"]);
            expect(receipt).toContain(COUNT);
            expect(receipt).not.toContain(inJson(other));
            expect(receipt).not.toContain("crewhaus repo");
          }
          // Refused, with nothing bound any more: the same words.
          const refused = await send("DELETE", `${bindings}/app`, undefined, secret);
          expect(refused.status).toBe(404);
          expect(JSON.stringify(refused.body)).toContain(line);
          expect(JSON.stringify(refused.body).includes(inJson(other))).toBe(secret === undefined);
          expect(JSON.stringify(refused.body)).toContain(inJson(says));
          expect((await send("POST", bindings, through("propose"))).status).toBeLessThan(300);
        }
        // Taking the harness off the list is held by it, in the same way.
        for (const secret of [undefined, max.secret]) {
          const removed = await own.call("DELETE", `/api/h/${a.id}`, {
            ...(secret !== undefined ? { secret } : {}),
          });
          expect(removed.status).toBe(409);
          expect(JSON.stringify(removed.body)).toContain("keeps its id");
        }
        await send("DELETE", `${bindings}/app`);
        const held = await own.call("DELETE", `/api/h/${a.id}`);
        expect(JSON.stringify(held.body)).toContain(inJson(other));
        const asked = await own.call("DELETE", `/api/h/${a.id}`, { secret: max.secret });
        expect(asked.status).toBe(409);
        expect(JSON.stringify(asked.body)).toContain(bare);
        expect(JSON.stringify(asked.body)).not.toContain(inJson(other));
        // A retire and its dry run say it too.
        const retire = `/api/v1/harnesses/${a.id}/controls/retire`;
        const steps = (body: Record<string, unknown>) =>
          (body["steps"] as { note?: string }[]).map((step) => step.note);
        const asMax = async () => {
          const plan = await own.call("POST", retire, { body: {}, secret: max.secret });
          expect(plan.status).toBe(200);
          return steps(plan.body);
        };
        const record = join(other, "connections", "installation-bindings.json");
        const text = readFileSync(record, "utf8");
        for (const [holds, says] of [
          [text, `${line}${bare}`],
          ["{", "Another Home that serves this list cannot read its record of GitHub access"],
        ] as const) {
          writeFileSync(record, holds);
          const told = await asMax();
          expect(told.filter((note) => note?.includes(says))).toHaveLength(1);
          expect(JSON.stringify(told)).not.toContain(inJson(other));
        }
        writeFileSync(record, text);
        const plan = await own.call("POST", retire, { body: {} });
        expect(steps(plan.body)).toContain(`${line}To end it: ${ends}`);
        const retired = await own.call("POST", retire, {
          body: { dryRun: false, confirmName: "told", nonce: plan.body["nonce"] },
        });
        expect(steps(retired.body)).toContain(`${line}To end it: ${ends}`);
        const receipt = JSON.stringify(retired.body["receipt"]);
        expect(receipt).toContain(COUNT);
        expect(receipt).not.toContain(inJson(other));
      } finally {
        await own.t.stop();
        await at.stop();
        rmSync(other, { recursive: true, force: true });
      }
    },
    SLOW,
  );

  test(
    "a reader of one harness finds nothing of another in its receipts",
    async () => {
      const at = fakeGitHub();
      const server = { web: at.url, api: at.url };
      const own = await v1Home({
        github: { ports: { allowLoopback: true, serverFor: () => server } },
        keychain,
      });
      try {
        const a = await own.harness("read-by-many");
        await seedHome(at, {
          at: { hangarRoot: own.t.hangarRoot, harnessDir: a.dir, harness: B },
        });
        const done = await own.call("DELETE", `/api/v1/harnesses/${a.id}/connections/app`, {
          headers: { [IDEMPOTENCY_HEADER]: `reader-${++keys}` },
        });
        expect(done.body).toMatchObject({
          receipt: { state: "succeeded" },
          stands: [expect.stringContaining(`--harness ${B}`)],
        });
        const reader = await own.member("Rae", "viewer", { scope: `harness:${a.id}` });
        const id = (done.body["receipt"] as { id: string }).id;
        for (const path of [`/api/v1/commands/${id}`, `/api/v1/harnesses/${a.id}/commands`]) {
          const read = await own.call("GET", path, { secret: reader.secret });
          expect(read.status).toBe(200);
          const text = JSON.stringify(read.body);
          // The receipt is in Home's history: the harness's own says only where it is.
          expect(text.includes(COUNT)).toBe(path.endsWith(id));
          expect(text).not.toContain(B);
          expect(text).not.toContain("crewhaus repo");
        }
      } finally {
        await own.t.stop();
        await at.stop();
      }
    },
    SLOW,
  );
});

describe("what a reader is told of Home's own files", () => {
  test(
    "a change Home could not write down says why in its receipt, and its folder and the holder are in Home's log alone",
    async () => {
      const at = fakeGitHub();
      const server = { web: at.url, api: at.url };
      const warned: string[] = [];
      const own = await v1Home({
        github: { ports: { allowLoopback: true, serverFor: () => server } },
        keychain,
        onWarn: (line) => warned.push(line),
      });
      const folder = join(own.t.hangarRoot, "connections");
      const lock = join(folder, "lock");
      const busy = "Home's connections are in use. Try again.";
      const closed = "Home's connections folder cannot be written (EACCES).";
      const ways = [
        {
          says: busy,
          raw: "is held by pid 424242",
          on: () => writeFileSync(lock, JSON.stringify({ pid: 424242 })),
          off: () => rmSync(lock),
        },
        // Where the mode of a folder stops nobody, there is nothing to see.
        ...(process.platform === "win32" || process.getuid?.() === 0
          ? []
          : [
              {
                says: closed,
                raw: "permission denied",
                on: () => chmodSync(folder, 0o500),
                off: () => chmodSync(folder, 0o700),
              },
            ]),
      ];
      try {
        for (const [i, way] of ways.entries()) {
          const a = await own.harness(`kept-${i}`);
          await seedHome(at, {
            at: { hangarRoot: own.t.hangarRoot, harnessDir: a.dir, harness: a.id },
          });
          const reader = await own.member(`Rae ${i}`, "viewer", { scope: `harness:${a.id}` });
          const retire = `/api/v1/harnesses/${a.id}/controls/retire`;
          const plan = await own.call("POST", retire, { body: {} });
          for (const [method, path, body] of [
            ["DELETE", `/api/v1/harnesses/${a.id}/connections/app`, undefined],
            [
              "POST",
              retire,
              { dryRun: false, confirmName: `kept-${i}`, nonce: plan.body["nonce"] },
            ],
          ] as const) {
            warned.length = 0;
            way.on();
            const done = await send(own, method, path, body);
            way.off();
            expect(done.body["receipt"]).toMatchObject({ state: "failed" });
            const { id } = done.body["receipt"] as { id: string };
            const read = await own.call("GET", `/api/v1/commands/${id}`, { secret: reader.secret });
            expect(read.status).toBe(200);
            for (const text of [JSON.stringify(done.body), JSON.stringify(read.body)]) {
              expect(text).toContain(way.says);
              expect(text).not.toContain(inJson(own.t.hangarRoot));
              expect(text).not.toContain("424242");
              expect(text).not.toMatch(/held by|lock/);
            }
            const said = warned.filter((line) => line.includes(way.raw));
            expect(said.length).toBeGreaterThan(0);
            expect(said.join("\n")).toContain(folder);
          }
        }
      } finally {
        await own.t.stop();
        await at.stop();
      }
    },
    SLOW,
  );

  test(
    "a retire whose harness's records are in use says so, with no folder and no process",
    async () => {
      const warned: string[] = [];
      const own = await v1Home({ keychain, onWarn: (line) => warned.push(line) });
      try {
        const h = await own.harness("in-use");
        const max = await own.member("Max", "owner", { scope: `harness:${h.id}` });
        const retire = `/api/v1/harnesses/${h.id}/controls/retire`;
        const plan = await send(own, "POST", retire, {}, max.secret);
        const lock = join(h.dir, controlPaths(h.dir).lockFile);
        const body = { dryRun: false, confirmName: "in-use", nonce: plan.body["nonce"] };
        warned.length = 0;
        mkdirSync(dirname(lock), { recursive: true });
        writeFileSync(lock, JSON.stringify({ pid: 424242 }));
        const done = await send(own, "POST", retire, body, max.secret);
        rmSync(lock);
        expect(done.body["steps"]).toContainEqual({
          kind: "stopAndDisable",
          status: "failed",
          note: "Not changed: The harness's operator record is in use. Try again.",
        });
        const text = JSON.stringify(done.body);
        expect(text).not.toContain("424242");
        expect(text).not.toContain(inJson(own.t.workspace));
        // Home's own log has the folder and the holder.
        expect(warned.join("\n")).toContain(lock);
        expect(warned.join("\n")).toContain("424242");
      } finally {
        await own.t.stop();
      }
    },
    SLOW,
  );

  // Where the mode of a folder stops nobody, there is nothing to see.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a retire Home could not write down names no folder to who asked, and Home's log has it",
    async () => {
      const warned: string[] = [];
      const own = await v1Home({ keychain, onWarn: (line) => warned.push(line) });
      try {
        const h = await own.harness("written-down");
        const max = await own.member("Max", "owner", { scope: `harness:${h.id}` });
        const retire = `/api/v1/harnesses/${h.id}/controls/retire`;
        const plan = await send(own, "POST", retire, {}, max.secret);
        const body = { dryRun: false, confirmName: "written-down", nonce: plan.body["nonce"] };
        warned.length = 0;
        chmodSync(own.t.registryRoot, 0o500);
        const done = await send(own, "POST", retire, body, max.secret);
        chmodSync(own.t.registryRoot, 0o700);
        expect(done.body["steps"]).toContainEqual({
          kind: "archiveRegistryRow",
          status: "failed",
          note: "Home's list of harnesses cannot be written (EACCES).",
        });
        expect(warned.join("\n")).toContain(own.t.registryRoot);
        expect(JSON.stringify(done.body)).not.toContain(inJson(own.t.workspace));
      } finally {
        await own.t.stop();
      }
    },
    SLOW,
  );

  test(
    "one who may see a harness and no other is told of the rest by a count, with no name, id or folder",
    async () => {
      const at = fakeGitHub();
      const server = { web: at.url, api: at.url };
      const own = await v1Home({
        github: { ports: { allowLoopback: true, serverFor: () => server } },
        keychain,
      });
      try {
        const a = await own.harness("seen");
        const b = await own.harness("unseen");
        await seedHome(at, {
          at: { hangarRoot: own.t.hangarRoot, harnessDir: b.dir, harness: b.id },
        });
        const max = await own.member("Max", "owner", { scope: `harness:${a.id}` });
        const file = join(a.dir, connectionBindingsFileOf(a.dir));
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, "{");
        const retire = `/api/v1/harnesses/${a.id}/controls/retire`;
        const plan = await send(own, "POST", retire, {}, max.secret);
        const body = { dryRun: false, confirmName: "seen", nonce: plan.body["nonce"] };
        const retired = await send(own, "POST", retire, body, max.secret);
        for (const answer of [plan, retired]) {
          const steps = answer.body["steps"] as { kind: string; note?: string }[];
          const notes = steps.filter((s) => s.kind === "github-access").map((s) => s.note);
          expect(notes).toContain("Also on record, and left alone: 1 other harness.");
          const text = JSON.stringify(answer.body);
          expect(text).not.toContain(b.id);
          expect(text).not.toContain(inJson(b.dir));
          expect(JSON.stringify(notes)).not.toMatch(/\bapp\b/);
        }
      } finally {
        await own.t.stop();
        await at.stop();
      }
    },
    SLOW,
  );
});

describe("a Home whose list of harnesses is damaged", () => {
  test(
    "refuses to refresh a harness it cannot place, and names the list's file only to who manages Home",
    async () => {
      const own = await v1Home({ keychain });
      try {
        const h = await own.harness("retired-here");
        const list = join(own.t.registryRoot, "harnesses.json");
        const doc = JSON.parse(readFileSync(list, "utf8")) as { harnesses: object[] };
        const archived = { at: "2026-12-01T00:00:00.000Z", by: "local", cmd: "cmd" };
        const harnesses = [
          ...doc.harnesses.map((row) => ({ ...row, archived })),
          { specName: "lost" },
        ];
        writeFileSync(list, JSON.stringify({ ...doc, harnesses }));
        const max = await own.member("Max", "maintainer", { scope: `harness:${h.id}` });
        const refresh = `/api/v1/harnesses/${h.id}/github/refresh`;
        for (const [secret, named] of [
          [max.secret, false],
          [undefined, true],
        ] as const) {
          const refused = await send(own, "POST", refresh, {}, secret);
          const error = refused.body["error"] as Record<string, unknown>;
          expect([refused.status, error["reason"]]).toEqual([503, "registry_unreadable"]);
          expect(error["message"]).toStartWith("Home cannot read its list of harnesses");
          expect(String(error["message"]).includes(list)).toBe(named);
        }
      } finally {
        await own.t.stop();
      }
    },
    SLOW,
  );

  test(
    "starts, leaves the list as it is, and says where it is",
    async () => {
      let list = "";
      const warnings: string[] = [];
      const own = await v1Home({
        onWarn: (line) => warnings.push(line),
        prepare: ({ workspace }) => {
          list = join(workspace, "registry", "harnesses.json");
          mkdirSync(dirname(list), { recursive: true });
          writeFileSync(list, '{"schemaVersion": 2, "harnesses": [');
        },
      });
      try {
        expect(readFileSync(list, "utf8")).toBe('{"schemaVersion": 2, "harnesses": [');
        expect(warnings.filter((line) => line.includes("left as it is"))).toEqual([
          expect.stringContaining(list),
        ]);
      } finally {
        await own.t.stop();
      }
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

  /** The same Home with a clock the test moves, and the test answering for the public address. */
  async function moving(reach: { ok: boolean; elsewhere?: boolean }, over: BootOptions = {}) {
    let shift = 0;
    const now = () => Date.now() + shift;
    const at = fakeGitHub({ now });
    const server = { web: at.url, api: at.url };
    const own: V1Home = await v1Home({
      github: { ports: { allowLoopback: true, serverFor: () => server } },
      ingress: { port: 0 },
      now,
      // The tunnel: to this Home's own listener, to another Home's, or to nothing.
      ingressFetch: async (url, init) => {
        const { pathname, search, searchParams } = new URL(url);
        if (!reach.ok) return new Response(null, { status: 502 });
        if (reach.elsewhere === true) return Response.json({ n: searchParams.get("n") });
        return fetch(`${own.t.server.ingress?.url}${pathname}${search}`, init);
      },
      ...over,
    });
    const harness = await own.harness("follows-the-settings");
    const made = await seedHome(at, {
      at: { hangarRoot: own.t.hangarRoot, harnessDir: harness.dir, harness: harness.id },
    });
    const tickAfter = async (ms: number) => {
      shift += ms;
      const tick = await own.t.server.scheduler.tick();
      expect(tick.failed).toEqual([]);
      return tick;
    };
    const setAddress = (publicUrl: string | undefined) =>
      writeOwnerBlock(
        own.t.hangarRoot,
        "ingress",
        publicUrl === undefined ? undefined : { publicUrl, port: 7788 },
      );
    const status = async () => {
      const { body } = await own.call("GET", "/api/v1/connections/github");
      const [app] = body["apps"] as Array<Record<string, unknown>>;
      return { updates: app?.["updates"], address: body["address"] };
    };
    return { at, own, made, tickAfter, setAddress, status };
  }
  const HOOKS = "https://hooks.example.test";

  test(
    "opens its webhook listener when the owner sets an address, and closes it when they take it away",
    async () => {
      const { at, own, made, tickAfter, setAddress } = await moving({ ok: true });
      const { server } = own.t;
      const deliver = (url: string) =>
        at.deliverWebhook(
          `${url}/hooks/github/${made.app.con}`,
          "installation",
          { action: "created", installation: { id: 1 } },
          made.app.webhookSecret,
        );
      try {
        await tickAfter(0);
        expect(server.ingress).toBeUndefined();
        setAddress(HOOKS);
        await tickAfter(5_000);
        const open = server.ingress;
        if (open === undefined) throw new Error("no ingress");
        expect(open.hostname).toBe("127.0.0.1");
        expect((await deliver(open.url)).status).toBe(200);
        setAddress(undefined);
        await tickAfter(5_000);
        expect(server.ingress).toBeUndefined();
        await expect(deliver(open.url)).rejects.toThrow();
        // The delivery it took is still worked on to its end.
        const settled = () => {
          const fold = foldStates(workspaceCommandsLedger(own.t.hangarRoot));
          if (!fold.ok) throw new Error(fold.reason);
          return [...fold.objects.values()]
            .map((o) => o.record as Record<string, unknown>)
            .filter((r) => r["kind"] === "github.delivery")
            .map((r) => r["state"]);
        };
        while (settled().every((state) => state === "accepted")) await Bun.sleep(10);
        expect(settled()).toEqual(["succeeded"]);
        // An address Home cannot use counts as none.
        setAddress(HOOKS);
        await tickAfter(5_000);
        expect(server.ingress).toBeDefined();
        const before = own.t.warnings.length;
        setAddress("http://hooks.example.test");
        await tickAfter(5_000);
        await tickAfter(5_000);
        expect(server.ingress).toBeUndefined();
        // Why is said once, and by the status.
        const why = "ingress must name an https publicUrl and a port from 1 to 65535";
        expect(own.t.warnings.slice(before).filter((w) => w.includes(why))).toHaveLength(1);
        const { body } = await own.call("GET", "/api/v1/connections/github");
        expect(body).toMatchObject({ address: null, addressNote: expect.stringContaining(why) });
        // Set right again, and then Home stops: nothing answers there.
        setAddress(HOOKS);
        await tickAfter(5_000);
        const last = server.ingress;
        if (last === undefined) throw new Error("no ingress");
        expect((await fetch(`${last.url}/hooks/health?n=${"a".repeat(32)}`)).status).toBe(200);
        expect((await own.call("GET", "/api/v1/connections/github")).body).not.toHaveProperty(
          "addressNote",
        );
        await own.t.stop();
        await expect(fetch(`${last.url}/hooks/health?n=${"a".repeat(32)}`)).rejects.toThrow();
      } finally {
        await own.t.stop();
        await at.stop();
      }
    },
    SLOW,
  );

  test(
    "an app gets webhooks when an address is set as it is connected, with no restart",
    async () => {
      const { at, own, setAddress } = await moving({ ok: true });
      const connect = async () => {
        const answer = await send(own, "POST", "/api/v1/connections/github/apps", {
          account: "personal",
          access: "read",
          issuesWrite: false,
        });
        expect(answer.status).toBe(200);
        const byId = connectionsById(own.t.hangarRoot);
        if (typeof byId === "string") throw new Error(byId);
        const con = answer.body["connection"] as string;
        const cookie = (answer.headers.get("set-cookie") ?? "").split(";")[0] as string;
        const form = await own.t.fetchRaw(answer.body["formUrl"] as string, {
          headers: { cookie },
        });
        const sent = (await form.text()).includes(`${HOOKS}/hooks/github/${con}`);
        return [byId.get(con)?.webhooks, sent];
      };
      try {
        expect(await connect()).toEqual([false, false]);
        setAddress(HOOKS);
        expect(await connect()).toEqual([true, true]);
        setAddress(undefined);
        expect(await connect()).toEqual([false, false]);
      } finally {
        await own.t.stop();
        await at.stop();
      }
    },
    SLOW,
  );

  test(
    "does not count an address as its own when another Home answers there, or its port is taken",
    async () => {
      const reach = { ok: true, elsewhere: true };
      const { at, own, tickAfter, setAddress, status } = await moving(reach);
      try {
        setAddress(HOOKS);
        await tickAfter(10 * 60_000);
        expect(own.t.server.ingress).toBeDefined();
        const elsewhere = { updates: "polling", address: { url: HOOKS, reached: false } };
        expect(await status()).toMatchObject(elsewhere);
      } finally {
        await own.t.stop();
        await at.stop();
      }
      // Another program holds the port, and echoes what it is asked.
      const holder = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
      const taken = await moving(reach, { ingress: { port: holder.port as number } });
      try {
        taken.setAddress(HOOKS);
        await taken.tickAfter(10 * 60_000);
        expect(taken.own.t.server.ingress).toBeUndefined();
        expect(await taken.status()).toMatchObject({
          updates: "polling",
          address: { reached: false },
        });
      } finally {
        await holder.stop(true);
        await taken.own.t.stop();
        await taken.at.stop();
      }
    },
    SLOW,
  );

  test(
    "with a check in hand that nobody answers, an address taken away serves nothing, and Home stops at once",
    async () => {
      let asked: (signal: AbortSignal) => void = () => undefined;
      const inHand = new Promise<AbortSignal>((resolve) => {
        asked = resolve;
      });
      const { at, own, made, setAddress } = await moving(
        { ok: true },
        {
          ingressFetch: (_url, init) => {
            asked(init.signal as AbortSignal);
            return new Promise<Response>(() => undefined);
          },
        },
      );
      try {
        setAddress(HOOKS);
        const tick = own.t.server.scheduler.tick();
        const signal = await inHand;
        const open = own.t.server.ingress;
        if (open === undefined) throw new Error("no ingress");
        setAddress(undefined);
        const refused = await at
          .deliverWebhook(
            `${open.url}/hooks/github/${made.app.con}`,
            "installation",
            { action: "created", installation: { id: 1 } },
            made.app.webhookSecret,
          )
          .then(
            ({ status }) => status,
            () => 404,
          );
        expect(refused).toBe(404);
        setAddress(HOOKS);
        await own.t.server.stop();
        await tick;
        // Stopping ended the check, not its deadline, which would have left a result.
        expect((signal.reason as Error).name).toBe("AbortError");
        expect(existsSync(join(own.t.hangarRoot, "connections", "ingress-health.json"))).toBe(
          false,
        );
      } finally {
        await own.t.stop();
        await at.stop();
      }
    },
    SLOW,
  );

  test(
    "asks GitHub about an app with webhooks only while they cannot arrive, and says which it does",
    async () => {
      const reach = { ok: true };
      const { at, own, tickAfter, setAddress, status } = await moving(reach);
      /** Whether one more tick, a quarter of an hour on, asked GitHub about the app. */
      const polled = async () => {
        const before = at.requests().length;
        await tickAfter(15 * 60_000);
        return at.requests().slice(before).includes("GET /app/installations");
      };
      try {
        setAddress(HOOKS);
        expect(await status()).toEqual({
          updates: "webhooks",
          address: { url: HOOKS, checkedAt: null, reached: null },
        });
        expect(await polled()).toBe(false);
        expect(await status()).toMatchObject({ updates: "webhooks", address: { reached: true } });
        expect(await polled()).toBe(false);

        // The check of this tick fails, so the next one asks GitHub.
        reach.ok = false;
        await tickAfter(10 * 60_000);
        const down = await status();
        expect(down).toMatchObject({ updates: "polling", address: { url: HOOKS, reached: false } });
        expect(await polled()).toBe(true);

        // Reached again.
        reach.ok = true;
        await tickAfter(10 * 60_000);
        expect(await status()).toMatchObject({ updates: "webhooks" });

        // A failed check counts, also when Home cannot keep it and its record still says yes.
        // (Where the folder stays writable, as on Windows, the record is replaced.)
        const kept = join(own.t.hangarRoot, "connections");
        reach.ok = false;
        chmodSync(kept, 0o500);
        try {
          await tickAfter(10 * 60_000);
        } finally {
          chmodSync(kept, 0o700);
        }
        expect(await status()).toMatchObject({ updates: "polling", address: { reached: false } });
        expect(await polled()).toBe(true);

        // And again, then closed.
        reach.ok = true;
        await tickAfter(10 * 60_000);
        expect(await status()).toMatchObject({ updates: "webhooks" });
        setAddress(undefined);
        expect(await status()).toEqual({ updates: "polling", address: null });
        expect(await polled()).toBe(true);
      } finally {
        await own.t.stop();
        await at.stop();
      }
    },
    SLOW,
  );
});
