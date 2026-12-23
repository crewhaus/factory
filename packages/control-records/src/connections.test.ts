import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONNECTION_KINDS, MACHINES, mintId } from "@crewhaus/control-contract";
import { isCredentialKey } from "@crewhaus/spec-patch";
import {
  CONNECTION_BINDING_RE,
  type ConnectionBinding,
  type ConnectionLine,
  appendConnection,
  changeConnections,
  connectionBindingsFileOf,
  connectionLineFrom,
  connectionStanding,
  connectionSubjectDigest,
  connectionsWouldChange,
  foldConnections,
  holdsConnectionGrant,
  readConnectionBindings,
  readConnectionGrants,
  readHomeInstallationBindings,
  readSubjects,
  writeConnectionBindings,
  writeConnectionGrants,
  writeHomeInstallationBinding,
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

  test("without a rev the file is changed as it is, and taking out what is not there writes nothing", async () => {
    const root = tempDir();
    for (const name of ["one", "two"]) {
      expect((await writeConnectionBindings(root, { set: name, binding: binding() })).ok).toBe(
        true,
      );
    }
    const names = () => {
      const read = readConnectionBindings(root);
      return read.state === "present" ? [read.file.rev, Object.keys(read.file.bindings)] : read;
    };
    expect((await writeConnectionBindings(root, { remove: "one" })).ok).toBe(true);
    expect(names()).toEqual([3, ["two"]]);
    expect((await writeConnectionBindings(root, { remove: "one" })).ok).toBe(true);
    expect(names()).toEqual([3, ["two"]]);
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
    expect(MACHINES.connection.entry).toEqual(["pending", "creating"]);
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
      "appId",
      "accountId",
      "accountType",
      "access",
      "issuesWrite",
      "webhooks",
      "app",
      "installationId",
      "selection",
      "permissions",
      "installation",
      "repoId",
      "connection",
      "host",
      "slug",
      "login",
      "grants",
    ];
    expect(names.filter((n) => isCredentialKey(n))).toEqual([]);
  });
});

describe("connection kinds", () => {
  const app = (root: string, over: Partial<ConnectionLine> & Pick<ConnectionLine, "id">) =>
    line(root, {
      kind: "github-app",
      state: "creating",
      access: "propose",
      issuesWrite: false,
      webhooks: false,
      ...over,
    });

  test("an app's first line is creating, and a repository's may not be", async () => {
    const root = tempDir();
    const id = mintId("con");
    expect((await appendConnection(root, await line(root, { id, state: "creating" }))).ok).toBe(
      false,
    );
    const appId = mintId("con");
    expect(
      (await appendConnection(root, await app(root, { id: appId, state: "pending" }))).ok,
    ).toBe(false);
    expect((await appendConnection(root, await app(root, { id: appId }))).ok).toBe(true);
    const fold = foldConnections(root, { kinds: ["github-app"] });
    if (!fold.ok) throw new Error(fold.reason);
    const record = fold.connections[0];
    if (record === undefined) throw new Error("no app");
    expect(record.kind).toBe("github-app");
    const connected = connectionLineFrom(record, {
      event: "state",
      state: "connected",
      at: AT,
      patch: { appId: 41, accountId: 7, accountType: "organization" },
    });
    expect(await appendConnection(root, connected)).toEqual({ ok: true });
    const after = foldConnections(root, { kinds: ["github-app"] });
    if (!after.ok) throw new Error(after.reason);
    expect(after.connections[0]).toMatchObject({
      state: "connected",
      appId: 41,
      access: "propose",
    });
  });

  test("each kind moves only between its own states, though the machine has the move for another", async () => {
    const root = tempDir();
    const app = mintId("con");
    const installation = mintId("con");
    const own = {
      repository: { id: mintId("con"), kind: "repository", state: "pending" },
      "github-app": {
        id: app,
        kind: "github-app",
        state: "creating",
        access: "read",
        issuesWrite: false,
        webhooks: false,
      },
      "github-installation": {
        id: installation,
        kind: "github-installation",
        state: "pending",
        app,
        selection: "all",
        permissions: {},
        installationId: 7,
      },
    } as const;
    for (const first of Object.values(own)) {
      expect(await appendConnection(root, await line(root, first))).toEqual({ ok: true });
    }
    const connected = { event: "state", state: "connected" } as const;
    for (const first of Object.values(own)) {
      const moved = { ...first, ...connected, ...(first.id === app ? { appId: 42 } : {}) };
      expect(await appendConnection(root, await line(root, moved))).toEqual({ ok: true });
    }
    const kindOf = { ...own, "github-app": { ...own["github-app"], appId: 42 } };
    for (const [kind, state] of [
      ["repository", "suspended"],
      ["repository", "needs-permissions"],
      ["github-app", "unreachable"],
      ["github-app", "suspended"],
      ["github-installation", "unreachable"],
    ] as const) {
      // The machine alone has this move: another kind makes it.
      expect(MACHINES.connection.transitions.connected as readonly string[]).toContain(state);
      const answer = await appendConnection(
        root,
        await line(root, { ...kindOf[kind], event: "state", state }),
      );
      expect(answer).toMatchObject({ ok: false, code: "conflict" });
    }
    const fold = foldConnections(root, { kinds: CONNECTION_KINDS });
    expect(fold.ok && fold.connections.map((c) => c.state)).toEqual([
      "connected",
      "connected",
      "connected",
    ]);
  });

  test("a created app names its number, and an installation its app", async () => {
    const root = tempDir();
    const appId = mintId("con");
    expect(
      (
        await appendConnection(
          root,
          await app(root, { id: appId, event: "added", state: "creating" }),
        )
      ).ok,
    ).toBe(true);
    const bare = await appendConnection(
      root,
      await app(root, { id: appId, event: "state", state: "connected" }),
    );
    expect(bare).toMatchObject({ ok: false });
    const inst = mintId("con");
    const noApp = await line(root, {
      id: inst,
      kind: "github-installation",
      installationId: 9,
      selection: "all",
      permissions: {},
    });
    expect((await appendConnection(root, noApp)).ok).toBe(false);
    const ok = {
      ...noApp,
      app: appId,
      permissions: { contents: "write" as const, metadata: "read" as const },
    };
    expect((await appendConnection(root, ok)).ok).toBe(true);
    const wide = { ...ok, id: mintId("con"), permissions: { administration: "write" as const } };
    expect((await appendConnection(root, wide)).ok).toBe(false);
  });

  test("a waiting installation cannot be suspended, and a kind never changes", async () => {
    const root = tempDir();
    const inst = mintId("con");
    const first = await line(root, {
      id: inst,
      kind: "github-installation",
      app: mintId("con"),
      installationId: 9,
      selection: "selected",
      permissions: { metadata: "read" },
    });
    expect((await appendConnection(root, first)).ok).toBe(true);
    expect((await appendConnection(root, { ...first, event: "state", state: "waiting" })).ok).toBe(
      true,
    );
    const refused = await appendConnection(root, { ...first, event: "state", state: "suspended" });
    expect(refused).toMatchObject({ ok: false, code: "conflict" });
    const asRepo = await line(root, { id: inst, event: "state", state: "connected" });
    expect((await appendConnection(root, asRepo)).ok).toBe(false);
  });

  test("a repository an installation reaches is credentialed by it, and only by it", async () => {
    const root = tempDir();
    const inst = mintId("con");
    const ok = await line(root, {
      id: mintId("con"),
      installation: inst,
      repoId: 77,
      credentialRef: { kind: "installation", connection: inst, repoId: 77 },
    });
    expect((await appendConnection(root, ok)).ok).toBe(true);
    const other = await line(root, {
      id: mintId("con"),
      installation: inst,
      repoId: 77,
      credentialRef: { kind: "installation", connection: mintId("con"), repoId: 77 },
    });
    expect((await appendConnection(root, other)).ok).toBe(false);
  });

  test("the list answers repositories unless asked for more", async () => {
    const root = tempDir();
    await appendConnection(root, await line(root, { id: mintId("con") }));
    await appendConnection(root, await app(root, { id: mintId("con") }));
    const fold = foldConnections(root);
    if (!fold.ok) throw new Error(fold.reason);
    expect(fold.connections.map((c) => c.kind)).toEqual(["repository"]);
    const all = foldConnections(root, { kinds: ["repository", "github-app"] });
    if (!all.ok) throw new Error(all.reason);
    expect(all.connections.map((c) => c.kind).sort()).toEqual(["github-app", "repository"]);
  });

  test("a subject's server, slug and login survive a write and a read", async () => {
    const root = tempDir();
    const id = mintId("con");
    const written = await writeSubjects(
      root,
      {
        con: id,
        subject: {
          label: "CrewHaus for acme",
          host: "ghe.example.com",
          slug: "crewhaus-for-acme",
          login: "acme",
        },
      },
      0,
    );
    expect(written.ok).toBe(true);
    const read = readSubjects(root);
    if (read.state !== "present") throw new Error(read.state);
    expect(read.subjects[id]).toEqual({
      label: "CrewHaus for acme",
      host: "ghe.example.com",
      slug: "crewhaus-for-acme",
      login: "acme",
    });
  });

  test("where a connection stands: live, removed, unknown, unreadable", async () => {
    const root = tempDir();
    const id = mintId("con");
    expect(connectionStanding(root, id)).toBe("unknown");
    const first = await line(root, { id });
    await appendConnection(root, first);
    expect(connectionStanding(root, id)).toBe("live");
    await appendConnection(root, { ...first, event: "removed", state: "removed" });
    expect(connectionStanding(root, id)).toBe("removed");
    // A segment the log names that cannot be opened as a file.
    const segment = readdirSync(join(root, "connections")).find((name) => name.endsWith(".jsonl"));
    if (segment === undefined) throw new Error("no segment");
    const broken = tempDir();
    mkdirSync(join(broken, "connections", segment), { recursive: true });
    expect(connectionStanding(broken, id)).toBe("unreadable");
  });
});

describe("use-grants", () => {
  test("a grant is kept by id, rev-guarded, 0600, and taken back", async () => {
    const root = tempDir();
    const con = mintId("con");
    const member = mintId("prn");
    expect(readConnectionGrants(root)).toEqual({ state: "absent" });
    expect(holdsConnectionGrant(root, con, member)).toBe(false);
    expect(await writeConnectionGrants(root, { con, member, granted: true }, 0)).toEqual({
      ok: true,
      rev: 1,
    });
    expect(holdsConnectionGrant(root, con, member)).toBe(true);
    const file = join(root, "connections", "grants.json");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    const stale = await writeConnectionGrants(root, { con, member, granted: false }, 0);
    expect(stale).toMatchObject({ ok: false, code: "conflict", current: 1 });
    expect(await writeConnectionGrants(root, { con, member, granted: false }, 1)).toEqual({
      ok: true,
      rev: 2,
    });
    expect(holdsConnectionGrant(root, con, member)).toBe(false);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ v: 1, rev: 2, grants: {} });
  });

  test("an unreadable grants file grants nothing and is never written", async () => {
    const root = tempDir();
    mkdirSync(join(root, "connections"), { recursive: true });
    const file = join(root, "connections", "grants.json");
    writeFileSync(file, "{broken");
    const con = mintId("con");
    const member = mintId("prn");
    expect(holdsConnectionGrant(root, con, member)).toBe(false);
    const write = await writeConnectionGrants(root, { con, member, granted: true }, 0);
    expect(write.ok).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("{broken");
  });
});

describe("several changes in one step", () => {
  test("each line sees the one before it, and the names are written once, first", async () => {
    const root = tempDir();
    const ids = [mintId("con"), mintId("con"), mintId("con")];
    const lines = await Promise.all(ids.map((id) => line(root, { id })));
    const done = await changeConnections(root, (held) => {
      const answers = lines.map((l) => {
        held.name(l.id, { label: SLUG, repo: SLUG });
        return held.append(l).ok && held.append({ ...l, event: "state", state: "connected" }).ok;
      });
      const twice = held.append(lines[0] as ConnectionLine);
      return { answers, twice: twice.ok, states: ids.map((id) => held.records.get(id)?.state) };
    });
    expect(done).toEqual({
      ok: true,
      value: {
        answers: [true, true, true],
        twice: false,
        states: ["connected", "connected", "connected"],
      },
    });
    expect(readSubjects(root)).toMatchObject({ state: "present", rev: 1 });
    const fold = foldConnections(root);
    expect(fold.ok && fold.connections.map((c) => c.id).toSorted()).toEqual(ids.toSorted());
  });

  test("what a change would write is told without writing it", async () => {
    const root = tempDir();
    const added = await line(root, { id: mintId("con") });
    expect(connectionsWouldChange(root, (held) => held.append(added))).toBe(true);
    expect(connectionsWouldChange(root, (held) => held.name(added.id, { label: SLUG }))).toBe(true);
    expect(foldConnections(root)).toMatchObject({ ok: true, connections: [] });
    expect(readSubjects(root)).toMatchObject({ state: "absent" });
    await appendConnection(root, added);
    // A line the records do not take is not a change.
    expect(connectionsWouldChange(root, (held) => held.append(added))).toBe(false);
    expect(connectionsWouldChange(root, () => undefined)).toBe(false);
  });

  test("the change that removes a connection removes its name, though the names cannot be read", async () => {
    const root = tempDir();
    const [gone, kept] = [mintId("con"), mintId("con")];
    for (const id of [gone, kept]) {
      const added = await line(root, { id });
      await changeConnections(root, (held) => {
        held.append(added);
        held.name(id, { label: SLUG, repo: SLUG });
      });
    }
    const remove = async (id: string) => {
      const record = foldConnections(root);
      const found = record.ok ? record.connections.find((c) => c.id === id) : undefined;
      if (found === undefined) throw new Error("not recorded");
      return appendConnection(
        root,
        connectionLineFrom(found, { event: "removed", state: "removed", at: AT }),
      );
    };
    expect(await remove(gone)).toEqual({ ok: true });
    const names = readSubjects(root);
    expect(names.state === "present" && Object.keys(names.subjects)).toEqual([kept]);
    writeFileSync(join(root, "connections", "subjects.json"), "{");
    expect(await remove(kept)).toEqual({ ok: true });
    expect(foldConnections(root)).toMatchObject({ ok: true, connections: [] });
  });

  test("ten thousand names are read back, and names past the limit are refused with the file as it was", async () => {
    const root = tempDir();
    const long = `${"o".repeat(39)}/${"r".repeat(99)}`;
    const many = Array.from({ length: 10_000 }, () => mintId("con"));
    const named = await changeConnections(root, (held) => {
      for (const id of many) held.name(id, { label: long, repo: long, host: "github.com" });
    });
    expect(named).toMatchObject({ ok: true });
    const read = readSubjects(root);
    expect(read.state === "present" && Object.keys(read.subjects)).toHaveLength(10_000);
    const path = join(root, "connections", "subjects.json");
    const before = readFileSync(path, "utf8");
    const more = await changeConnections(root, (held) => {
      for (let i = 0; i < 30_000; i += 1) {
        held.name(mintId("con"), { label: long, repo: long, host: "github.com" });
      }
    });
    expect(more).toMatchObject({ ok: false, reason: expect.stringContaining("left as it is") });
    expect(readFileSync(path, "utf8") === before).toBe(true);
  }, 20_000); // Forty thousand names are made and written out.

  test("Home's record of a binding is put back, byte for byte, when the step beside it fails", async () => {
    const root = tempDir();
    const at = { harness: "hrn_0123456789abcdef", name: "app" };
    const bound = { connection: mintId("con"), repoId: 7, repo: SLUG, scope: "read" } as const;
    const fails = async () => ({ ok: false as const });
    const first = await writeHomeInstallationBinding(root, { ...at, binding: bound }, fails);
    expect(first).toMatchObject({ ok: false, code: "undone" });
    expect(readHomeInstallationBindings(root).state).toBe("absent");
    expect((await writeHomeInstallationBinding(root, { ...at, binding: bound })).ok).toBe(true);
    const file = join(root, "connections", "installation-bindings.json");
    const before = readFileSync(file, "utf8");
    for (const binding of [null, { ...bound, scope: "propose" as const }]) {
      const undone = await writeHomeInstallationBinding(root, { ...at, binding }, fails);
      expect(undone).toMatchObject({ ok: false, code: "undone" });
      expect(readFileSync(file, "utf8")).toBe(before);
    }
  });

  test("a change decided from a record that moved on since is a conflict, and writes nothing", async () => {
    const root = tempDir();
    const at = { harness: "hrn_0123456789abcdef", name: "app" };
    const wide = { connection: mintId("con"), repoId: 7, repo: SLUG, scope: "propose" } as const;
    const narrow = { ...wide, scope: "read" as const };
    const write = (
      binding: typeof wide | typeof narrow | null,
      expected?: typeof wide | typeof narrow | null,
    ) =>
      writeHomeInstallationBinding(root, {
        ...at,
        binding,
        ...(expected !== undefined ? { expected } : {}),
      });
    expect(await write(wide, null)).toMatchObject({ ok: true });
    expect(await write(wide, null)).toMatchObject({ ok: false, code: "conflict", current: 1 });
    expect(await write(narrow, wide)).toMatchObject({ ok: true });
    expect(await write(null, wide)).toMatchObject({ ok: false, code: "conflict" });
    expect(await write(null)).toMatchObject({ ok: true });
    // It is gone: what was to narrow it does not bring it back.
    let ran = false;
    const late = await writeHomeInstallationBinding(
      root,
      { ...at, binding: narrow, expected: wide },
      async () => {
        ran = true;
        return { ok: true };
      },
    );
    expect(late).toMatchObject({ ok: false, code: "conflict" });
    expect(ran).toBe(false);
    expect(readHomeInstallationBindings(root)).toMatchObject({ state: "present", bindings: {} });
  });
});
