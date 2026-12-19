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
import { connectionCredential, harnessHangarRoot, removedConnectionMessage } from "./reader";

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
      tokenEnv: "BUILD_HOST",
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
      "http://127.0.0.1:9",
    ]) {
      const answer = await chosen.provider({ origins: [origin], repo: REPO });
      expect(answer).toEqual({ ok: true, token: build });
    }
  });

  test("with no build variable, another server is refused and never offered the connection's", async () => {
    const harnessDir = temp("credential-none-");
    await bindApp(harnessDir);
    const own = secret();
    const { env, reads } = countingEnv({ [VARIABLE]: own });
    const chosen = connectionCredential(harnessDir, "app", {
      tokenEnv: undefined,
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
      tokenEnv: undefined,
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
    const build = secret();
    const ask = (...origins: string[]) =>
      connectionCredential(harnessDir, "app", {
        tokenEnv: "BUILD_HOST",
        env: { [VARIABLE]: own, BUILD_HOST: build },
        repo: REPO,
        purpose: "propose",
      }).provider({ origins, repo: REPO });
    expect(await ask("https://api.github.com", "https://github.com")).toEqual({
      ok: true,
      token: own,
    });
    for (const mixed of [
      ["https://api.github.com", "https://ghe.example.com"],
      ["https://ghe.example.com", "https://github.com"],
    ]) {
      expect(await ask(...mixed)).toEqual({ ok: true, token: build });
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
        tokenEnv: "BUILD_HOST",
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
      tokenEnv: undefined,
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
