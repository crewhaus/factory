/**
 * The credential a binding is reached with: a connection's variable goes only to the server
 * the connection was added for, chosen per query; a binding whose connection Home's log holds
 * as removed, or never held, lends nothing; and the Home a harness answers to is found only
 * when that Home keeps connection records and lists the harness.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import {
  type ConnectionBinding,
  appendConnection,
  connectionLineFrom,
  connectionSubjectDigest,
  foldConnections,
  writeConnectionBindings,
} from "@crewhaus/control-records";
import {
  type BuildBindings,
  connectionCredential,
  harnessHangarRoot,
  removedConnectionMessage,
} from "./reader";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

const REPO = "acme/widgets";
const AT = "2026-12-09T12:00:00.000Z";
const VARIABLE = "ACME_CONNECTION_HOST";
const secret = () => ["conn", "ection", Math.random().toString(36).slice(2), "value"].join("-");

/** A build with one repository, on the server at `api` and `git`, and a token of its own. */
const buildOn = (api: string, git = api): BuildBindings => ({
  tokenEnv: "BUILD_HOST",
  repositories: [
    {
      name: "app",
      host: "github",
      repo: REPO,
      base: "main",
      branchPrefix: "crewhaus/",
      checks: [],
      checkTimeoutMs: 1000,
      server: { api, git },
      pullRequests: { draft: true, maxFiles: 1, maxLines: 1, revalidate: "rebase", require: [] },
    },
  ],
});

async function bindApp(
  harnessDir: string,
  over: Partial<ConnectionBinding> = {},
): Promise<ConnectionBinding> {
  const binding: ConnectionBinding = {
    connection: mintId("con"),
    kind: "repository",
    provider: "github",
    scope: "propose",
    repo: REPO,
    credentialRef: { kind: "env", name: VARIABLE },
    boundAt: AT,
    boundBy: mintId("prn"),
    ...over,
  };
  const wrote = await writeConnectionBindings(
    harnessDir,
    { set: "app", binding },
    { expectedRev: 0 },
  );
  if (!wrote.ok) throw new Error(wrote.reason);
  return binding;
}

/** A Home whose log holds `con`: live, or added and then removed. */
async function homeHolding(con: string, removed: boolean): Promise<string> {
  const root = temp("credential-home-");
  const wrote = await appendConnection(root, {
    v: 1,
    at: AT,
    id: con,
    event: "added",
    state: "pending",
    kind: "repository",
    provider: "github",
    owner: mintId("prn"),
    credentialRef: { kind: "env", name: VARIABLE },
    subjectDigest: await connectionSubjectDigest(root, "github", REPO),
  });
  if (!wrote.ok) throw new Error(wrote.reason);
  if (removed) {
    const fold = foldConnections(root, { cap: 10 });
    const record = fold.ok ? fold.connections.find((c) => c.id === con) : undefined;
    if (record === undefined) throw new Error("the connection was not recorded");
    const gone = await appendConnection(
      root,
      connectionLineFrom(record, { event: "removed", state: "removed", at: AT }),
    );
    if (!gone.ok) throw new Error(gone.reason);
  }
  return root;
}

/** An environment that counts every read of each name. */
function countingEnv(values: Record<string, string>) {
  const reads = new Map<string, number>();
  const env = new Proxy(values, {
    get(target, name) {
      if (typeof name === "string") reads.set(name, (reads.get(name) ?? 0) + 1);
      return Reflect.get(target, name);
    },
  });
  return { env, reads: (name: string) => reads.get(name) ?? 0 };
}

describe("a connection's credential goes only to its own server", () => {
  test("GitHub's own server gets the connection's variable; another gets the build's, chosen per query", async () => {
    const harnessDir = temp("credential-own-");
    await bindApp(harnessDir);
    const own = secret();
    const build = secret();
    const chosen = connectionCredential(harnessDir, "app", {
      build: buildOn("https://ghe.example.com"),
      env: { [VARIABLE]: own, BUILD_HOST: build },
      repo: REPO,
      purpose: "propose",
    });
    // The git context drops the connection's variable from children whichever server is asked.
    expect(chosen.credentialEnv).toBe(VARIABLE);
    expect(await chosen.provider({ origins: ["https://api.github.com"], repo: REPO })).toEqual({
      ok: true,
      token: own,
    });
    for (const origin of [
      "https://ghe.example.com",
      // Discovery queries with the API base whole, a path included on GitHub Enterprise.
      "https://ghe.example.com/api/v3",
    ]) {
      const answer = await chosen.provider({ origins: [origin], repo: REPO });
      expect(answer).toEqual({ ok: true, token: build });
    }
    // A server neither of them names gets neither.
    const nobodys = await chosen.provider({ origins: ["http://127.0.0.1:9"], repo: REPO });
    expect(nobodys).toMatchObject({ ok: false, why: "other_server" });
    expect(JSON.stringify(nobodys)).not.toContain(build);
  });

  test("with no build variable, another server is refused and never offered the connection's", async () => {
    const harnessDir = temp("credential-none-");
    await bindApp(harnessDir);
    const own = secret();
    const { env, reads } = countingEnv({ [VARIABLE]: own });
    const chosen = connectionCredential(harnessDir, "app", {
      build: undefined,
      env,
      repo: REPO,
      purpose: "propose",
    });
    const answer = await chosen.provider({
      origins: ["https://ghe.example.com/api/v3"],
      repo: REPO,
    });
    expect(answer).toMatchObject({ ok: false, code: "credential_unavailable" });
    expect(JSON.stringify(answer)).not.toContain(own);
    expect(reads(VARIABLE)).toBe(0);
  });

  test("a connection added for another server lends its variable there, path or not, and nowhere else", async () => {
    const harnessDir = temp("credential-ghe-");
    await bindApp(harnessDir, { apiOrigin: "https://ghe.example.com" });
    const own = secret();
    const chosen = connectionCredential(harnessDir, "app", {
      build: undefined,
      env: { [VARIABLE]: own },
      repo: REPO,
      purpose: "read",
    });
    expect(
      await chosen.provider({ origins: ["https://ghe.example.com/api/v3"], repo: REPO }),
    ).toEqual({ ok: true, token: own });
    const github = await chosen.provider({ origins: ["https://api.github.com"], repo: REPO });
    expect(github.ok).toBe(false);
  });
});

describe("a step that sends one credential to two origins names both", () => {
  test("an API of the connection's server and a git origin of another is another server, both ways round", async () => {
    const harnessDir = temp("credential-pair-");
    await bindApp(harnessDir);
    const own = secret();
    const token = secret();
    const ask = (build: BuildBindings, ...origins: string[]) =>
      connectionCredential(harnessDir, "app", {
        build,
        env: { [VARIABLE]: own, BUILD_HOST: token },
        repo: REPO,
        purpose: "propose",
      }).provider({ origins, repo: REPO });
    expect(
      await ask(
        buildOn("https://api.github.com", "https://github.com"),
        "https://api.github.com",
        "https://github.com",
      ),
    ).toEqual({
      ok: true,
      token: own,
    });
    for (const mixed of [
      ["https://api.github.com", "https://ghe.example.com"],
      ["https://ghe.example.com", "https://github.com"],
    ] as const) {
      // The build's goes to the two only where one of its repositories names them together.
      expect(await ask(buildOn(...mixed), ...mixed)).toEqual({ ok: true, token });
      const apart = {
        ...buildOn("https://api.github.com", "https://github.com"),
        repositories: [
          ...buildOn("https://api.github.com", "https://github.com").repositories,
          ...buildOn("https://ghe.example.com").repositories,
        ],
      };
      expect(await ask(apart, ...mixed)).toMatchObject({ ok: false, why: "other_server" });
    }
  });
});

describe("the build's token goes only to the servers the build names", () => {
  const GHE = "https://ghe.example.com";
  const ask = async (
    over: Partial<ConnectionBinding>,
    build: BuildBindings | undefined,
    origin: string,
    purpose: "read" | "propose" = "read",
  ) => {
    const harnessDir = temp("credential-build-");
    await bindApp(harnessDir, over);
    const { env, reads } = countingEnv({ BUILD_HOST: "the build's" });
    const answer = await connectionCredential(harnessDir, "app", {
      build,
      env,
      repo: REPO,
      purpose,
    }).provider({ origins: [origin], repo: REPO });
    return { answer, reads: reads("BUILD_HOST") };
  };
  const none = { credentialRef: undefined };
  const lent = { ok: true, token: "the build's" } as const;

  test("a connection with no credential gets it on a server the build names, and on no other", async () => {
    const onGithub = buildOn("https://api.github.com", "https://github.com");
    const there = { ...none, apiOrigin: GHE };
    expect((await ask(there, buildOn(GHE), `${GHE}/api/v3`)).answer).toEqual(lent);
    expect((await ask(none, onGithub, "https://api.github.com")).answer).toEqual(lent);
    for (const [over, build, origin, again] of [
      [there, onGithub, GHE, "apiOrigin and credentialRef"],
      [there, { ...onGithub, repositories: [] }, GHE, "apiOrigin and credentialRef"],
      [there, undefined, GHE, "apiOrigin and credentialRef"],
      [none, buildOn(GHE), "https://api.github.com", `crewhaus repo add ${REPO} --credential-env`],
    ] as const) {
      const { answer, reads } = await ask(over, build, origin);
      expect(answer).toMatchObject({
        ok: false,
        code: "credential_unavailable",
        why: "other_server",
      });
      const message = answer.ok ? "" : answer.message;
      expect(message).toContain("This connection has no credential for https://");
      expect(message).toContain(again);
      // A binding keeps the first 300 characters of why its sync failed.
      expect(message.length).toBeLessThan(300);
      expect(reads).toBe(0);
    }
  });

  test("while what the build declares can't be used, that is why it has none, and a connection's own still goes out", async () => {
    const problem = "The settings are another build's.";
    const ask = (dir: string, env: Record<string, string>, ...origins: string[]) =>
      connectionCredential(dir, "app", {
        build: { problem },
        env,
        repo: REPO,
        purpose: "read",
      }).provider({ origins, repo: REPO });
    const bare = temp("credential-problem-");
    await bindApp(bare, { credentialRef: undefined });
    const own = temp("credential-problem-own-");
    await bindApp(own);
    const why = { ok: false, code: "credential_unavailable", message: problem } as const;
    expect(await ask(bare, {}, "https://api.github.com")).toEqual(why);
    expect(await ask(bare, {}, "https://ghe.example.com")).toEqual(why);
    expect(await ask(own, {}, "https://ghe.example.com")).toEqual(why);
    const token = secret();
    expect(await ask(own, { [VARIABLE]: token }, "https://api.github.com")).toEqual({
      ok: true,
      token,
    });
    // The connection's own variable is missing: that is its reason.
    expect(await ask(own, {}, "https://api.github.com")).toMatchObject({
      ok: false,
      message: expect.stringContaining(VARIABLE),
    });
  });

  test("a build that names no repository lends it to GitHub's own server", async () => {
    const build = { repositories: [], tokenEnv: "BUILD_HOST" };
    expect((await ask(none, build, "https://api.github.com")).answer).toEqual(lent);
  });

  test("nor does it go elsewhere after a variable's credential, or for a proposal on a read-only connection", async () => {
    const onGithub = buildOn("https://api.github.com", "https://github.com");
    for (const purpose of ["read", "propose"] as const) {
      const over = { apiOrigin: "https://other.example.com", scope: "read" } as const;
      const { answer, reads } = await ask(over, onGithub, GHE, purpose);
      expect(answer).toMatchObject({ ok: false, code: "credential_unavailable" });
      expect(reads).toBe(0);
    }
  });
});

describe("a removed connection lends no credential", () => {
  for (const [what, removed] of [
    ["removed", true],
    ["never recorded", false],
  ] as const) {
    test(`a binding whose connection Home holds as ${what} is refused before its variable is read`, async () => {
      const harnessDir = temp("credential-removed-");
      const binding = await bindApp(harnessDir);
      // A never-recorded connection: Home's log holds another one only.
      const hangarRoot = await homeHolding(removed ? binding.connection : mintId("con"), removed);
      const { env, reads } = countingEnv({ [VARIABLE]: secret(), BUILD_HOST: secret() });
      const chosen = connectionCredential(harnessDir, "app", {
        build: buildOn("https://ghe.example.com"),
        env,
        repo: REPO,
        purpose: "read",
        hangarRoot,
      });
      const answer = await chosen.provider({ origins: ["https://api.github.com"], repo: REPO });
      expect(answer).toEqual({
        ok: false,
        code: "credential_unavailable",
        message: removedConnectionMessage("app"),
      });
      expect(removedConnectionMessage("app")).toContain("crewhaus repo bind app");
      expect(reads(VARIABLE)).toBe(0);
      expect(reads("BUILD_HOST")).toBe(0);
    });
  }

  test("a live connection still lends", async () => {
    const harnessDir = temp("credential-live-");
    const binding = await bindApp(harnessDir);
    const hangarRoot = await homeHolding(binding.connection, false);
    const own = secret();
    const chosen = connectionCredential(harnessDir, "app", {
      build: undefined,
      env: { [VARIABLE]: own },
      repo: REPO,
      purpose: "read",
      hangarRoot,
    });
    expect(await chosen.provider({ origins: ["https://api.github.com"], repo: REPO })).toEqual({
      ok: true,
      token: own,
    });
  });
});

describe("the Home a harness answers to", () => {
  test("found only when it keeps connection records and its registry lists the harness's real folder", async () => {
    const registryRoot = temp("credential-registry-");
    const hangarRoot = join(registryRoot, "hangar");
    const harnessDir = temp("credential-harness-");
    const env = { CREWHAUS_REGISTRY_ROOT: registryRoot };
    const registry = (dir: string) =>
      writeFileSync(
        join(registryRoot, "harnesses.json"),
        JSON.stringify({ v: 1, harnesses: [{ id: "hrn_0123456789abcdef", dir }] }),
      );
    registry(harnessDir);
    // No connections directory: no Home is named.
    expect(harnessHangarRoot(harnessDir, env)).toBeUndefined();
    mkdirSync(join(hangarRoot, "connections"), { recursive: true });
    expect(harnessHangarRoot(harnessDir, env)).toBe(hangarRoot);
    // A registry that lists another folder names no Home for this one.
    registry(temp("credential-other-"));
    expect(harnessHangarRoot(harnessDir, env)).toBeUndefined();
    // No registry at all.
    rmSync(join(registryRoot, "harnesses.json"));
    expect(harnessHangarRoot(harnessDir, env)).toBeUndefined();
  });
});
