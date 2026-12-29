/**
 * What `github.status` says of an app and its installations beyond their names, which harness
 * reaches which repository and until when, what it says before there is any app, and
 * `codehost.installation`: whether a harness reaches its repositories through a GitHub App
 * right now. Who has access, to what and until when is read from Home's own records; a
 * harness's files only add why it cannot use it, or that they say otherwise.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IDEMPOTENCY_HEADER } from "@crewhaus/control-contract";
import {
  changeConnections,
  connectionBindingsFileOf,
  writeHomeInstallationBinding,
} from "@crewhaus/control-records";
import { deleteLease, noteFlow, startFlow, takeFlow } from "@crewhaus/github-app";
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
const seed = (h: { readonly id: string; readonly dir: string }, extraRepos: string[] = []) =>
  seedHome(fake, {
    at: { hangarRoot: home.t.hangarRoot, harnessDir: h.dir, harness: h.id },
    extraRepos,
  });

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
        address: null,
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

describe("the repositories of an installation", () => {
  test(
    "are counted as GitHub covers them now: one taken off is not, and one put back is",
    async () => {
      const seeded = await seed(await home.harness("counted"), ["acme/docs", "acme/site"]);
      const counted = async () => (await appOf(seeded)).installations[0]?.["repositories"];
      await sync(seeded);
      expect(await counted()).toBe(3);
      for (const covered of [["acme/widgets"], [], ["acme/widgets", "acme/docs"]]) {
        fake.coverRepositories(seeded.installation.id, covered);
        await sync(seeded);
        expect([covered, await counted()]).toEqual([covered, covered.length]);
      }
    },
    SLOW,
  );
});

describe("the repositories of an installation, beside one harness's own sync", () => {
  test(
    "stay counted when that sync fails, as it does before its access is issued",
    async () => {
      const h = await home.harness("sync-fails");
      const seeded = await seed(h, ["acme/docs"]);
      const counted = async () => (await appOf(seeded)).installations[0]?.["repositories"];
      expect(await counted()).toBe(2);
      // No access is issued yet, so there is nothing to sync with.
      const done = await post(`/api/v1/harnesses/${h.id}/connections/app/sync`);
      expect(done.body["receipt"]).toMatchObject({ state: "failed" });
      expect(await counted()).toBe(2);
    },
    SLOW,
  );
});

describe("an app GitHub made whose record is not finished", () => {
  test(
    "is told apart from one GitHub never made",
    async () => {
      const start = async () => {
        const started = await home.call("POST", `${STATUS}/apps`, {
          body: { account: "personal", access: "read", issuesWrite: false },
          headers: { [IDEMPOTENCY_HEADER]: `status-${++keys}` },
        });
        return started.body["connection"] as string;
      };
      const [made, never] = [await start(), await start()];
      const root = home.t.hangarRoot;
      const [host, purpose] = ["127.0.0.1", "manifest"] as const;
      const flow = startFlow(root, {
        purpose,
        principal: home.owner,
        host,
        connection: made,
        session: "crd_kept_nowhere",
      });
      const taken = takeFlow(root, flow.state, {
        purpose,
        host,
        browser: flow.browser,
        now: Date.now,
      });
      if (taken === undefined) throw new Error("not taken");
      expect(taken.flow.session).toBe("crd_kept_nowhere");
      noteFlow(root, taken.digest, { ...taken.flow, converted: { id: 4242 } });
      const record = join(root, "connections", "flows", `${taken.digest}.taken`);
      // It may stay longer than the flow's hour, and holds no session.
      expect(readFileSync(record, "utf8")).toContain("4242");
      expect(readFileSync(record, "utf8")).not.toContain("crd_");
      const apps = (await get(STATUS)).body["apps"] as Row[];
      for (const [con, recording] of [
        [made, true],
        [never, false],
      ] as const) {
        expect(apps.find((a) => a["connection"] === con)).toMatchObject({
          state: "creating",
          recording,
        });
      }
      rmSync(record);
    },
    SLOW,
  );
});

describe("which harness reaches which repository", () => {
  const boundTo = async (id: string) => {
    const read = await get(STATUS);
    expect(read.status).toBe(200);
    const rows = (read.body["bound"] as Row[]).filter((r) => r["harness"] === id);
    return { rows, note: read.body["note"] };
  };
  const refresh = (id: string) => post(`/api/v1/harnesses/${id}/github/refresh`);

  test(
    "is Home's own record, whatever the harness writes in its folder, which only adds a note",
    async () => {
      const h = await home.harness("writes-its-own");
      await seed(h);
      expect((await refresh(h.id)).body["receipt"]).toMatchObject({ state: "succeeded" });
      const issued = fake.issuedTokens().at(-1);
      const until = new Date(issued?.expiresAt ?? 0).toISOString();
      const row = {
        harness: h.id,
        binding: "app",
        repo: "acme/widgets",
        leaseUntil: until,
        why: null,
        note: null,
        verb: null,
      };
      expect(await boundTo(h.id)).toEqual({ rows: [row], note: null });
      const file = join(h.dir, connectionBindingsFileOf(h.dir));
      const text = readFileSync(file, "utf8");
      const says = "The harness's own list of its repositories";
      for (const [wrote, note] of [
        [text.replaceAll("acme/widgets", "acme/docs"), `${says} names another one.`],
        [JSON.stringify({ ...JSON.parse(text), bindings: {} }), `${says} does not name it.`],
        ["{", `${says} can't be read.`],
      ] as const) {
        writeFileSync(file, wrote);
        expect(await boundTo(h.id)).toEqual({ rows: [{ ...row, note }], note: null });
      }
      writeFileSync(file, text);
      // Its copy of the token gone, what Home issued stands all the same.
      deleteLease(h.dir, "app");
      const verb = `crewhaus github refresh --harness ${h.id}`;
      expect((await boundTo(h.id)).rows).toEqual([{ ...row, why: "absent", verb }]);
    },
    SLOW,
  );

  test(
    "holds a harness whose folder is gone, one off the list, and a token whose binding has ended",
    async () => {
      const [gone, off, ended] = [
        await home.harness("folder-gone"),
        await home.harness("off-the-list"),
        await home.harness("ended"),
      ];
      for (const h of [gone, off, ended]) {
        await seed(h);
        await refresh(h.id);
      }
      const away = `${gone.dir}-away`;
      renameSync(gone.dir, away);
      const list = join(home.t.registryRoot, "harnesses.json");
      const whole = readFileSync(list, "utf8");
      const doc = JSON.parse(whole) as { harnesses: { id: string }[] };
      const harnesses = doc.harnesses.filter((e) => e.id !== off.id);
      writeFileSync(list, JSON.stringify({ ...doc, harnesses }));
      await writeHomeInstallationBinding(home.t.hangarRoot, {
        harness: ended.id,
        name: "app",
        binding: null,
      });
      const one = async (id: string) => (await boundTo(id)).rows;
      const live = { repo: "acme/widgets", leaseUntil: expect.any(String), why: "absent" };
      expect(await one(gone.id)).toMatchObject([
        {
          ...live,
          note: "This harness's folder is missing.",
          verb: `crewhaus repo unbind app --harness ${gone.id}`,
        },
      ]);
      expect(await one(off.id)).toMatchObject([
        {
          ...live,
          note: "It is not on Home's list of harnesses.",
          verb: `crewhaus repo unbind app --harness ${off.id}`,
        },
      ]);
      expect(await one(ended.id)).toMatchObject([
        { ...live, note: expect.stringContaining("no longer bound"), why: null, verb: null },
      ]);
      // It may be on the part of a list Home cannot read: no command ends its access then.
      const lost = { id: off.id, specName: "off-the-list" };
      writeFileSync(list, JSON.stringify({ ...doc, harnesses: [...harnesses, lost] }));
      expect(await one(off.id)).toMatchObject([
        { note: expect.stringContaining("may be a harness that is there"), verb: null },
      ]);
      writeFileSync(list, whole);
      renameSync(away, gone.dir);
    },
    SLOW,
  );

  /** Change Home's record of the tokens it issued, as only Home does. */
  const issuedRecord = (change: (tokens: Row[]) => Row[]) => {
    const file = join(home.t.hangarRoot, "connections", "github-tokens.json");
    const doc = JSON.parse(readFileSync(file, "utf8")) as { tokens: Row[] };
    writeFileSync(file, JSON.stringify({ ...doc, tokens: change(doc.tokens) }));
  };

  test(
    "is only what Home issued and GitHub still takes: not a file's word, a token run out or one that is over",
    async () => {
      const h = await home.harness("not-issued");
      await seed(h);
      await refresh(h.id);
      const has = (await boundTo(h.id)).rows[0];
      expect(has).toMatchObject({ leaseUntil: expect.any(String), why: null });
      const mine = (t: Row) => t["harness"] === h.id;
      const file = join(home.t.hangarRoot, "connections", "github-tokens.json");
      const whole = readFileSync(file, "utf8");
      const past = new Date(clock - 1000).toISOString();
      const none = { ...has, leaseUntil: null, why: "absent" };
      for (const [what, change] of [
        ["over", (t: Row) => [{ ...t, ending: true, over: true }]],
        ["run out", (t: Row) => [{ ...t, expiresAt: past }]],
        // Its lease file is there still, and is the harness's own word.
        ["not on record", () => []],
      ] as const) {
        issuedRecord((all) => all.flatMap((t) => (mine(t) ? change(t) : [t])));
        const verb = `crewhaus github refresh --harness ${h.id}`;
        expect([what, await boundTo(h.id)]).toEqual([
          what,
          { rows: [{ ...none, verb }], note: null },
        ]);
        writeFileSync(file, whole);
      }
    },
    SLOW,
  );

  test(
    "keeps a token for the repository bound before apart, one with the same number on another server too",
    async () => {
      const h = await home.harness("bound-again");
      const seeded = await seed(h, ["acme/docs"]);
      await refresh(h.id);
      const until = (await boundTo(h.id)).rows[0]?.["leaseUntil"];
      expect(until).toEqual(expect.any(String));
      const [other] = seeded.extraRepos;
      if (other === undefined) throw new Error("no other repository");
      // Each GitHub server numbers its own: the second row has the first one's number.
      for (const [connection, repoId] of [
        [other.con, other.id],
        [other.con, seeded.repo.id],
        [seeded.repo.con, other.id],
      ] as const) {
        await writeHomeInstallationBinding(home.t.hangarRoot, {
          harness: h.id,
          name: "app",
          binding: { connection, repoId, repo: other.fullName, scope: "read" },
        });
        const { rows } = await boundTo(h.id);
        expect([repoId, rows]).toMatchObject([
          repoId,
          [
            { repo: "acme/docs", leaseUntil: null },
            {
              repo: "acme/widgets",
              leaseUntil: until,
              note: expect.stringContaining("no longer bound"),
              verb: null,
            },
          ],
        ]);
      }
    },
    SLOW,
  );

  test(
    "says a retired harness is retired, with the command that ends its access",
    async () => {
      const h = await home.harness("retired-one");
      await seed(h);
      await refresh(h.id);
      const list = join(home.t.registryRoot, "harnesses.json");
      const whole = readFileSync(list, "utf8");
      const doc = JSON.parse(whole) as { harnesses: Row[] };
      const archived = { at: new Date(clock).toISOString(), by: "prn_a", cmd: "cmd_a" };
      const harnesses = doc.harnesses.map((e) => (e["id"] === h.id ? { ...e, archived } : e));
      writeFileSync(list, JSON.stringify({ ...doc, harnesses }));
      expect((await boundTo(h.id)).rows).toMatchObject([
        {
          leaseUntil: expect.any(String),
          note: "This harness is retired.",
          verb: `crewhaus repo unbind app --harness ${h.id}`,
        },
      ]);
      writeFileSync(list, whole);
    },
    SLOW,
  );

  test(
    "is listed to two hundred, and says when there are more",
    async () => {
      const file = join(home.t.hangarRoot, "connections", "installation-bindings.json");
      const whole = readFileSync(file, "utf8");
      const doc = JSON.parse(whole) as { bindings: Record<string, Record<string, unknown>> };
      const [one] = Object.values(doc.bindings).flatMap((named) => Object.values(named));
      const of = (n: number) => ({
        [`hrn_${"0".repeat(16)}`]: Object.fromEntries(
          Array.from({ length: n }, (_, i) => [`repo-${i}`, one]),
        ),
      });
      const tokens = join(home.t.hangarRoot, "connections", "github-tokens.json");
      const issued = readFileSync(tokens, "utf8");
      issuedRecord(() => []);
      for (const [n, rows, truncated] of [
        [200, 200, false],
        [201, 200, true],
      ] as const) {
        writeFileSync(file, JSON.stringify({ ...doc, bindings: of(n) }));
        const { body } = await get(STATUS);
        expect([(body["bound"] as Row[]).length, body["truncated"]]).toEqual([rows, truncated]);
      }
      writeFileSync(file, whole);
      writeFileSync(tokens, issued);
    },
    SLOW,
  );

  test(
    "is not said to be nobody when Home's own records cannot be read",
    async () => {
      const h = await home.harness("record-damaged");
      await seed(h);
      await refresh(h.id);
      const folder = join(home.t.hangarRoot, "connections");
      for (const [name, note, leaseUntil] of [
        // The token it issued is on record still, and nothing says its binding has ended.
        ["installation-bindings.json", "which harnesses use a GitHub App", expect.any(String)],
        ["github-tokens.json", "the GitHub access it issued", null],
      ] as const) {
        const file = join(folder, name);
        const text = readFileSync(file, "utf8");
        writeFileSync(file, "{");
        const read = await boundTo(h.id);
        expect(read.note).toContain(`Home cannot read its record of ${note}`);
        expect(read.rows).toMatchObject([
          { repo: "acme/widgets", leaseUntil, why: null, note: null, verb: null },
        ]);
        writeFileSync(file, text);
      }
    },
    SLOW,
  );
});

describe("with no app connected any more", () => {
  test(
    "access that still stands is listed, and a record Home cannot read is said beside how to connect",
    async () => {
      const own = await v1Home({
        github: {
          ports: { allowLoopback: true, serverFor: () => ({ web: fake.url, api: fake.url }) },
        },
      });
      try {
        const h = await own.harness("outlives-its-app");
        await seedHome(fake, {
          at: { hangarRoot: own.t.hangarRoot, harnessDir: h.dir, harness: h.id },
        });
        const refreshed = await own.call("POST", `/api/v1/harnesses/${h.id}/github/refresh`, {
          body: {},
          headers: { [IDEMPOTENCY_HEADER]: "outlives" },
        });
        expect(refreshed.body["receipt"]).toMatchObject({ state: "succeeded" });
        const folder = join(own.t.hangarRoot, "connections");
        // Every connection is off Home's log, and what it bound and issued is on record still.
        const logs = readdirSync(folder).filter((name) => name.endsWith(".jsonl"));
        expect(logs.length).toBeGreaterThan(0);
        for (const name of logs) rmSync(join(folder, name));
        const read = async () => (await own.call("GET", STATUS)).body;
        const connect =
          "GitHub is not connected yet. Connect it on Home's GitHub page (Connections, GitHub).";
        const stands = await read();
        expect(stands).toMatchObject({
          present: false,
          note: connect,
          apps: [],
          bound: [{ harness: h.id, repo: "acme/widgets", leaseUntil: expect.any(String) }],
        });
        expect(stands).not.toHaveProperty("boundNote");
        for (const [name, what] of [
          ["installation-bindings.json", "which harnesses use a GitHub App"],
          ["github-tokens.json", "the GitHub access it issued"],
        ] as const) {
          const file = join(folder, name);
          const text = readFileSync(file, "utf8");
          writeFileSync(file, "{");
          expect(await read()).toMatchObject({
            present: false,
            note: connect,
            boundNote: expect.stringContaining(`Home cannot read its record of ${what}`),
          });
          writeFileSync(file, text);
        }
        // Whoever may not see harnesses is told of neither.
        writeFileSync(join(folder, "github-tokens.json"), "{");
        const rae = await own.member("Rae", "viewer");
        const seen = (await own.call("GET", STATUS, { secret: rae.secret })).body;
        expect(seen["bound"]).toEqual([]);
        expect(seen).not.toHaveProperty("boundNote");
      } finally {
        await own.t.stop();
      }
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
