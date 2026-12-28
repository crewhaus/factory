/**
 * What `github.status` says of an app and its installations beyond their names, what it says
 * before there is any, and `codehost.installation`: whether a harness reaches its repositories
 * through a GitHub App right now. All of it is read from Home's own records.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IDEMPOTENCY_HEADER } from "@crewhaus/control-contract";
import { changeConnections } from "@crewhaus/control-records";
import { deleteLease } from "@crewhaus/github-app";
import { type FakeGitHub, fakeGitHub } from "service-fakes";
import { type TestHome, removeRoots, seedHome } from "../../../github-app/src/test-helpers";
import { type V1Home, v1Home } from "../__test__/v1-home";

const SLOW = 60_000; // a whole Home boots, and GitHub is a loopback server
const STATUS = "/api/v1/connections/github";

let home: V1Home;
let fake: FakeGitHub;
let clock = Date.now();
let keys = 0;

beforeAll(async () => {
  fake = fakeGitHub();
  const server = { web: fake.url, api: fake.url };
  home = await v1Home({
    now: () => clock,
    github: { ports: { allowLoopback: true, serverFor: () => server } },
  });
  secret = await home.ownToken();
}, SLOW);
afterAll(async () => {
  await home?.t.stop();
  await fake?.stop();
  removeRoots();
});

/** A personal token: a browser's session ends within the hour this file's clock skips. */
let secret = "";
const get = (path: string) => home.call("GET", path, { secret });
const post = (path: string) =>
  home.call("POST", path, {
    body: {},
    secret,
    headers: { [IDEMPOTENCY_HEADER]: `status-${++keys}` },
  });
const sync = async (seeded: TestHome) => {
  const done = await post(`${STATUS}/installations/${seeded.app.con}/sync`);
  expect(done.body["receipt"]).toMatchObject({ state: "succeeded" });
};
const seed = (h: { readonly id: string; readonly dir: string }) =>
  seedHome(fake, { at: { hangarRoot: home.t.hangarRoot, harnessDir: h.dir, harness: h.id } });

type Row = Readonly<Record<string, unknown>>;
async function appOf(seeded: TestHome): Promise<Row & { readonly installations: readonly Row[] }> {
  const read = await get(STATUS);
  const app = (read.body["apps"] as Row[]).find((a) => a["connection"] === seeded.app.con);
  if (app === undefined) throw new Error("no app");
  return app as Row & { readonly installations: readonly Row[] };
}

describe("github.status", () => {
  test(
    "before any app is connected it names Home's page and the command that opens it",
    async () => {
      expect((await get(STATUS)).body).toEqual({
        present: false,
        note: "GitHub is not connected yet. Connect it on Home's GitHub page (Connections, GitHub).",
        verb: "crewhaus github connect",
        store: null,
        apps: [],
        bound: [],
        truncated: false,
      });
    },
    SLOW,
  );

  test(
    "an installation says what its app asks for and it has not granted, and where that is accepted",
    async () => {
      const seeded = await seed(await home.harness("asks-more"));
      const page = (login: string, id: number) =>
        `https://github.com/organizations/${login}/settings/installations/${id}`;
      const healthy = await appOf(seeded);
      expect(healthy).toMatchObject({
        uninstalled: false,
        installations: [
          { account: "acme", lacks: [], settingsUrl: page("acme", seeded.installation.id) },
        ],
      });
      // Its owner installed it again, and accepted less than it asks for.
      fake.uninstall(seeded.installation.id);
      const id = fake.install(seeded.app.appId, {
        account: "acme",
        repos: ["acme/widgets"],
        permissions: { metadata: "read", contents: "write", issues: "write", actions: "read" },
      });
      await sync(seeded);
      const asks = await appOf(seeded);
      expect(asks.installations).toMatchObject([
        // A right to write covers the right to read that the app asks for.
        { lacks: ["pull_requests:write", "checks:read"], settingsUrl: page("acme", id) },
      ]);
      // An address with a part Home's answers would cover leads nowhere, so there is none.
      const con = asks.installations[0]?.["connection"] as string;
      await changeConnections(home.t.hangarRoot, (held) => {
        const was = held.subjects.get(con);
        if (was !== undefined) held.name(con, { ...was, login: `acme-${"x".repeat(30)}` });
      });
      expect((await appOf(seeded)).installations[0]?.["settingsUrl"]).toBeNull();
    },
    SLOW,
  );

  test(
    "an app that was removed on GitHub says so, and one that was never installed does not",
    async () => {
      const seeded = await seed(await home.harness("uninstalled"));
      fake.uninstall(seeded.installation.id);
      expect((await appOf(seeded))["uninstalled"]).toBe(false);
      await sync(seeded);
      expect(await appOf(seeded)).toMatchObject({ uninstalled: true, installations: [] });
      const started = await home.call("POST", `${STATUS}/apps`, {
        body: { account: "personal", access: "read", issuesWrite: false },
        headers: { [IDEMPOTENCY_HEADER]: `status-${++keys}` },
      });
      const read = await get(STATUS);
      const fresh = (read.body["apps"] as Row[]).find(
        (a) => a["connection"] === started.body["connection"],
      );
      expect(fresh).toMatchObject({ state: "creating", uninstalled: false, installations: [] });
    },
    SLOW,
  );
});

describe("codehost.installation", () => {
  const stamp = (dir: string, compiledWith: string) => {
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", "daemon.ts"), "// bundle\n");
    writeFileSync(
      join(dir, "dist", "package.json"),
      JSON.stringify({
        name: "crewhaus-compiled-bundle",
        crewhaus: { specHash: "x", compiledWith },
      }),
    );
  };
  const answerOf = async (id: string) => {
    const read = await get(`/api/v1/harnesses/${id}/capabilities`);
    expect(read.status).toBe(200);
    const all = (read.body["capabilities"] ?? read.body) as Record<string, unknown>;
    return all["codehost.installation"];
  };
  const refresh = (id: string) => post(`/api/v1/harnesses/${id}/github/refresh`);

  test(
    "is true for a build of 0.9 with fresh access, and otherwise says why not with the command that helps",
    async () => {
      const h = await home.harness("built", { target: "managed" });
      const seeded = await seed(h);
      const renew = `crewhaus github refresh --harness ${h.id}`;
      const none = {
        supported: false,
        reason: "GitHub access has run out or was not issued yet.",
        verb: renew,
      };
      expect(await answerOf(h.id)).toMatchObject({ supported: "unknown" });
      stamp(h.dir, "0.8.3");
      expect(await answerOf(h.id)).toEqual({
        supported: false,
        reason: "This build is older than GitHub App access. Compile it again to use it.",
        verb: "crewhaus compile",
      });
      stamp(h.dir, "0.9.0");
      expect(await answerOf(h.id)).toEqual(none);
      expect((await refresh(h.id)).body["receipt"]).toMatchObject({ state: "succeeded" });
      const asked = fake.requests().length;
      expect(await answerOf(h.id)).toEqual({ supported: true });
      // By Home's own clock, the hour is over.
      const at = clock;
      clock += 61 * 60_000;
      expect(await answerOf(h.id)).toEqual(none);
      clock = at;
      expect(await answerOf(h.id)).toEqual({ supported: true });
      deleteLease(h.dir, "app");
      expect(await answerOf(h.id)).toEqual(none);
      // Home's record of who uses the app cannot be read: that is not "none".
      const record = join(home.t.hangarRoot, "connections", "installation-bindings.json");
      const text = readFileSync(record, "utf8");
      writeFileSync(record, "{");
      expect(await answerOf(h.id)).toEqual({
        supported: "unknown",
        reason: "Home cannot read its record of which harnesses use a GitHub App.",
      });
      writeFileSync(record, text);
      const said = JSON.stringify([none, await answerOf(h.id)]);
      expect(said).not.toContain(seeded.repo.fullName);
      const gone = `${h.dir}-away`;
      renameSync(h.dir, gone);
      expect(await answerOf(h.id)).toEqual({
        supported: "unknown",
        reason: "This harness's folder is missing.",
      });
      renameSync(gone, h.dir);
      // Asking about it is asking Home alone.
      expect(fake.requests()).toHaveLength(asked);
    },
    SLOW,
  );

  test(
    "a harness with no binding names the bind, and one that runs from its spec needs no build",
    async () => {
      const h = await home.harness("from-its-spec");
      expect(await answerOf(h.id)).toEqual({
        supported: false,
        reason: "No repository of this harness is bound through a GitHub App.",
        verb: "crewhaus repo bind",
      });
      await seed(h);
      expect(await answerOf(h.id)).toMatchObject({ supported: false });
      await refresh(h.id);
      expect(await answerOf(h.id)).toEqual({ supported: true });
    },
    SLOW,
  );
});
