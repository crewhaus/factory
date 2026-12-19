import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MACHINES, mintId } from "@crewhaus/control-contract";
import { isCredentialKey } from "@crewhaus/spec-patch";
import {
  CONNECTION_BINDING_RE,
  type ConnectionBinding,
  type ConnectionLine,
  appendConnection,
  connectionBindingsFileOf,
  connectionSubjectDigest,
  foldConnections,
  readConnectionBindings,
  readSubjects,
  writeConnectionBindings,
  writeSubjects,
} from "./connections";
import { removeTempDirs, tempDir } from "./test-helpers";

afterAll(removeTempDirs);

const AT = "2026-11-28T00:00:00.000Z";
const OWNER = mintId("prn");
const SLUG = "acme-secretive/widgets-internal";

async function line(
  root: string,
  over: Partial<ConnectionLine> & Pick<ConnectionLine, "id">,
): Promise<ConnectionLine> {
  return {
    v: 1,
    at: AT,
    event: "added",
    state: "pending",
    kind: "repository",
    provider: "github",
    owner: OWNER,
    subjectDigest: await connectionSubjectDigest(root, "github", SLUG),
    ...over,
  };
}

function binding(over: Partial<ConnectionBinding> = {}): ConnectionBinding {
  return {
    connection: mintId("con"),
    kind: "repository",
    provider: "github",
    scope: "read",
    repo: "acme/widgets",
    boundAt: AT,
    boundBy: OWNER,
    ...over,
  };
}

describe("the connection log", () => {
  test("added, then state, then removed folds to each state in turn", async () => {
    const root = tempDir();
    const id = mintId("con");
    expect(await appendConnection(root, await line(root, { id }))).toEqual({ ok: true });
    let fold = foldConnections(root);
    expect(fold.ok && fold.connections.map((c) => [c.id, c.state])).toEqual([[id, "pending"]]);
    expect(
      await appendConnection(root, await line(root, { id, event: "state", state: "connected" })),
    ).toEqual({ ok: true });
    fold = foldConnections(root);
    expect(fold.ok && fold.connections[0]?.state).toBe("connected");
    expect(
      await appendConnection(root, await line(root, { id, event: "removed", state: "removed" })),
    ).toEqual({ ok: true });
    fold = foldConnections(root);
    expect(fold.ok && fold.connections).toEqual([]);
    const all = foldConnections(root, { withRemoved: true });
    expect(all.ok && all.connections[0]?.state).toBe("removed");
  });

  test("a move the machine does not allow is refused and writes nothing", async () => {
    const root = tempDir();
    const id = mintId("con");
    // Nothing is there yet: only an `added` line at `pending` starts one.
    const early = await appendConnection(
      root,
      await line(root, { id, event: "state", state: "connected" }),
    );
    expect(early).toMatchObject({ ok: false, code: "conflict" });
    await appendConnection(root, await line(root, { id }));
    await appendConnection(root, await line(root, { id, event: "removed", state: "removed" }));
    const again = await appendConnection(
      root,
      await line(root, { id, event: "state", state: "connected" }),
    );
    expect(again).toMatchObject({ ok: false, code: "conflict" });
    const raw = readFileSync(join(root, "connections", "000001.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(raw).toHaveLength(2);
  });

  test("a line written around the check is an anomaly, counted and never applied", async () => {
    const root = tempDir();
    const id = mintId("con");
    await appendConnection(root, await line(root, { id }));
    const bad = { ...(await line(root, { id })), event: "state", state: "bogus" };
    const file = join(root, "connections", "000001.jsonl");
    writeFileSync(file, `${readFileSync(file, "utf8")}${JSON.stringify(bad)}\nnot json\n`);
    const fold = foldConnections(root);
    expect(fold.ok && fold.connections[0]?.state).toBe("pending");
    expect(fold.ok && fold.anomalies).toBe(1);
    expect(fold.ok && fold.gaps).toBe(1);
  });

  test("a line holds no repository name and no path", async () => {
    const root = tempDir();
    const id = mintId("con");
    await appendConnection(root, await line(root, { id }));
    const stray = { ...(await line(root, { id: mintId("con") })), repo: SLUG } as ConnectionLine;
    expect(await appendConnection(root, stray)).toMatchObject({ ok: false, code: "invalid" });
    for (const name of readdirSync(join(root, "connections"))) {
      if (!name.endsWith(".jsonl")) continue;
      const text = readFileSync(join(root, "connections", name), "utf8");
      expect(text).not.toContain("widgets-internal");
      expect(text).not.toContain(root);
    }
  });

  test("the subjects file is 0600, and a stale rev answers the current one", async () => {
    const root = tempDir();
    const con = mintId("con");
    expect(await writeSubjects(root, { con, subject: { label: SLUG, repo: SLUG } }, 0)).toEqual({
      ok: true,
      rev: 1,
    });
    if (process.platform !== "win32") {
      expect(statSync(join(root, "connections", "subjects.json")).mode & 0o777).toBe(0o600);
    }
    const stale = await writeSubjects(root, { con, subject: null }, 0);
    expect(stale).toMatchObject({ ok: false, code: "conflict", current: 1 });
    const read = readSubjects(root);
    expect(read.state === "present" && read.subjects[con]?.repo).toBe(SLUG);
    expect(await writeSubjects(root, { con, subject: null }, 1)).toEqual({ ok: true, rev: 2 });
    const after = readSubjects(root);
    expect(after.state === "present" && Object.keys(after.subjects)).toEqual([]);
  });

  test("a subjects file that cannot be read is never written", async () => {
    const root = tempDir();
    mkdirSync(join(root, "connections"), { recursive: true });
    writeFileSync(join(root, "connections", "subjects.json"), "{torn");
    const answer = await writeSubjects(root, { con: mintId("con"), subject: { label: "x" } }, 0);
    expect(answer).toMatchObject({ ok: false, code: "unavailable" });
    expect(readFileSync(join(root, "connections", "subjects.json"), "utf8")).toBe("{torn");
  });
});

describe("the binding file", () => {
  test("absent, then written at rev 1 and 0600, then a stale rev is a conflict and the file is unchanged", async () => {
    const root = tempDir();
    expect(readConnectionBindings(root)).toEqual({ state: "absent" });
    const first = await writeConnectionBindings(
      root,
      { set: "widgets", binding: binding() },
      { expectedRev: 0 },
    );
    expect(first.ok && first.file.rev).toBe(1);
    const file = join(root, connectionBindingsFileOf(root));
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    const before = readFileSync(file, "utf8");
    const stale = await writeConnectionBindings(root, { remove: "widgets" }, { expectedRev: 0 });
    expect(stale).toMatchObject({ ok: false, code: "conflict", current: 1 });
    expect(readFileSync(file, "utf8")).toBe(before);
    const removed = await writeConnectionBindings(root, { remove: "widgets" }, { expectedRev: 1 });
    expect(removed.ok && removed.file).toEqual({ v: 1, rev: 2, bindings: {} });
  });

  test("an unreadable file is never written", async () => {
    const root = tempDir();
    const file = join(root, connectionBindingsFileOf(root));
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, '{"v":1,"rev":1,"bindings":{"Bad Name":{}}}');
    expect(readConnectionBindings(root).state).toBe("unreadable");
    const answer = await writeConnectionBindings(
      root,
      { set: "widgets", binding: binding() },
      { expectedRev: 1 },
    );
    expect(answer).toMatchObject({ ok: false, code: "unavailable" });
    expect(readFileSync(file, "utf8")).toBe('{"v":1,"rev":1,"bindings":{"Bad Name":{}}}');
  });

  test("when a sync was last good is kept as written, and a file without it has none", async () => {
    const root = tempDir();
    const failed = {
      syncedAt: "2026-11-21T00:00:00.000Z",
      sync: "failed" as const,
      why: "The code host did not answer",
    };
    const wrote = await writeConnectionBindings(
      root,
      { set: "widgets", binding: binding({ ...failed, okAt: AT }) },
      { expectedRev: 0 },
    );
    expect(wrote.ok && wrote.file.bindings["widgets"]).toMatchObject({ ...failed, okAt: AT });
    const before = await writeConnectionBindings(
      root,
      { set: "older", binding: binding(failed) },
      { expectedRev: 1 },
    );
    expect(before.ok && before.file.bindings["older"]?.okAt).toBeUndefined();
    const bad = await writeConnectionBindings(
      root,
      { set: "widgets", binding: binding({ ...failed, okAt: 5 as never }) },
      { expectedRev: 2 },
    );
    expect(bad).toMatchObject({ ok: false, code: "invalid" });
  });

  test("a name outside the binding grammar is refused, and a local folder is read only", async () => {
    const root = tempDir();
    for (const name of ["Widgets", "1app", "-app", "a".repeat(41)]) {
      expect(CONNECTION_BINDING_RE.test(name)).toBe(false);
      const answer = await writeConnectionBindings(
        root,
        { set: name, binding: binding() },
        { expectedRev: 0 },
      );
      expect(answer).toMatchObject({ ok: false, code: "invalid" });
    }
    const local = await writeConnectionBindings(
      root,
      {
        set: "notes",
        binding: binding({ provider: "local", repo: undefined, path: root, scope: "propose" }),
      },
      { expectedRev: 0 },
    );
    expect(local).toMatchObject({ ok: false, code: "invalid" });
    expect(readConnectionBindings(root)).toEqual({ state: "absent" });
  });
});

describe("the connection machine and its fields", () => {
  test("the machine is the creation area's, with removed terminal", () => {
    expect(MACHINES.connection.entry).toEqual(["pending"]);
    expect(MACHINES.connection.terminal).toEqual(["removed"]);
    expect(MACHINES.connection.transitions.removed).toEqual([]);
  });

  test("no field name here reads as a credential to the masker", () => {
    const names = [
      ...Object.keys({ ...binding(), credentialRef: { kind: "env", name: "X" } }),
      "syncedAt",
      "headSha",
      "sync",
      "why",
      "syncCmd",
      "clone",
      "base",
      "subjectDigest",
      "owner",
      "provider",
      "label",
      "subjects",
      "bindings",
    ];
    expect(names.filter((n) => isCredentialKey(n))).toEqual([]);
  });
});
