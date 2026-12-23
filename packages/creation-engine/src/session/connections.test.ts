/**
 * Which connected repositories a setup can read: one on GitHub's own server, by its id or its
 * name, whichever connection was added last. One on another server, or reached through a
 * GitHub App, is refused in words, and nothing of the session changes.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ConnectionCredentialRef, mintId } from "@crewhaus/control-contract";
import {
  type ConnectionSubject,
  appendConnection,
  connectionSubjectDigest,
  readSubjects,
  writeSubjects,
} from "@crewhaus/control-records";
import { connectionSource, connectionTo } from "./connections";

const ROOTS: string[] = [];
afterAll(() => {
  for (const dir of ROOTS) rmSync(dir, { recursive: true, force: true });
});

const REPO = "acme/widgets";
const GHE = "https://ghe.example.com";
const APP_WORDS =
  "A setup cannot read a repository connected through the GitHub App yet. You can still name it as the repository to work on.";
const serverWords = (server: string) =>
  `${REPO} is on ${server}. For now, a setup makes harnesses for GitHub's own server only. The repository stays connected for the harnesses that use it.`;
/** The same, when Home has no connection to the one on GitHub. */
const onlyThere = (server: string) =>
  `${serverWords(server)} If you mean the one on GitHub, connect it first, with: crewhaus repo add ${REPO}`;

/** Connections of one Home, each added after the ones before it. */
function home() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "creation-connections-")));
  ROOTS.push(root);
  let added = 0;
  const add = async (
    named: Partial<ConnectionSubject> = {},
    { byApp = false }: { readonly byApp?: boolean } = {},
  ): Promise<string> => {
    added += 1;
    const con = mintId("con", { now: Date.parse("2026-12-01T00:00:00.000Z") + added });
    const installation = mintId("con");
    const credentialRef: ConnectionCredentialRef = byApp
      ? { kind: "installation", connection: installation, repoId: 7 }
      : { kind: "env", name: "WIDGETS_HOST" };
    const wrote = await appendConnection(root, {
      v: 1,
      id: con,
      event: "added",
      kind: "repository",
      state: "pending",
      owner: mintId("prn"),
      at: "2026-12-01T00:00:00.000Z",
      provider: "github",
      subjectDigest: await connectionSubjectDigest(root, "github", con),
      credentialRef,
      ...(byApp ? { installation, repoId: 7 } : {}),
    });
    expect(wrote).toMatchObject({ ok: true });
    const read = readSubjects(root);
    const subject = { label: REPO, repo: REPO, ...named };
    const rev = read.state === "present" ? read.rev : 0;
    expect(await writeSubjects(root, { con, subject }, rev)).toMatchObject({ ok: true });
    return con;
  };
  return { root, add };
}

/** The refusal of adding `con`, or the source it is. */
const said = (root: string, con: string | undefined) => {
  try {
    return connectionSource(root, con ?? "none");
  } catch (err) {
    const { code, message } = err as { code?: string; message: string };
    return { code, message };
  }
};

describe("a connected repository a setup reads", () => {
  test("is on GitHub's own server, however its connection names that", async () => {
    const { root, add } = home();
    for (const named of [
      {},
      { apiOrigin: "https://api.github.com" },
      { apiOrigin: "https://github.com" },
    ]) {
      const con = await add(named);
      expect(said(root, con)).toMatchObject({ kind: "repo", connection: con, target: REPO });
      expect(connectionTo(root, REPO)).toBe(con);
    }
  });

  test("is refused on any other server, named by its web address", async () => {
    for (const [named, server] of [
      [{ apiOrigin: GHE }, GHE],
      [{ apiOrigin: "https://api.acme.ghe.com" }, "https://acme.ghe.com"],
      [{ apiOrigin: "https://github.com.example.com" }, "https://github.com.example.com"],
      [{ apiOrigin: "not an address" }, "not an address"],
    ] as const) {
      const { root, add } = home();
      const con = await add(named);
      const words = { code: "invalid", message: onlyThere(server) };
      expect(said(root, con)).toEqual(words);
      expect(said(root, connectionTo(root, REPO))).toEqual(words);
    }
  });

  test("is refused when a GitHub App reaches it; on another server that is the reason", async () => {
    for (const [host, message] of [
      ["github.com", APP_WORDS],
      ["ghe.example.com", onlyThere(GHE)],
    ] as const) {
      const { root, add } = home();
      const con = await add({ host }, { byApp: true });
      expect(said(root, con)).toEqual({ code: "invalid", message });
      expect(said(root, connectionTo(root, REPO))).toEqual({ code: "invalid", message });
    }
  });

  test("on another server is refused without that advice once the one on GitHub is connected", async () => {
    for (const byApp of [false, true]) {
      const { root, add } = home();
      const other = await add({ apiOrigin: GHE });
      expect(said(root, other)).toEqual({ code: "invalid", message: onlyThere(GHE) });
      await add(byApp ? { host: "github.com" } : { repo: "Acme/Widgets" }, { byApp });
      expect(said(root, other)).toEqual({ code: "invalid", message: serverWords(GHE) });
    }
  });

  test("by its name is the one on GitHub's own server, whichever was added last", async () => {
    for (const order of [
      ["own", "other"],
      ["other", "own"],
      ["other", "own", "other"],
    ]) {
      const { root, add } = home();
      let own = "";
      for (const which of order) {
        if (which === "own") own = await add();
        else await add({ apiOrigin: which === order[0] ? GHE : "https://acme.ghe.com" });
      }
      for (const name of [REPO, "Acme/Widgets"]) expect(connectionTo(root, name)).toBe(own);
    }
    const { root, add } = home();
    const byApp = await add({ host: "github.com" }, { byApp: true });
    await add({ apiOrigin: GHE });
    expect(connectionTo(root, REPO)).toBe(byApp);
    const own = await add({ repo: "Acme/Widgets" });
    await add({ host: "github.com" }, { byApp: true });
    expect(connectionTo(root, REPO)).toBe(own);
    expect(connectionTo(root, "acme/other")).toBeUndefined();
  });

  test("is one Home holds", () => {
    expect(said(home().root, mintId("con"))).toEqual({
      code: "not_found",
      message: "No connection has that id.",
    });
  });
});
