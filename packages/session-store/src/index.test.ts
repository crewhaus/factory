import { afterAll, afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _setIoTapForTest, summaryRunsOf } from "@crewhaus/control-records";
import { TenancyError, buildTenant, withTenant } from "@crewhaus/tenancy";
import {
  SUMMARY_RUNS_MAX,
  createSessionStore,
  evictExpiredSessions,
  isSessionTarget,
  summarizeSession,
  summarizeSessionIntoIndex,
  touchedAmong,
  touchedSummaries,
} from "./index";

// Snapshot the genuine node:fs/promises implementation ONCE, before any test
// installs a mock. Bun's `mock.module` mutates the live module namespace in
// place, so we copy the concrete function *values* into plain locals here —
// these references stay genuine even after the namespace is later mocked,
// which lets mocked stat/unlink pass through without recursing into themselves.
const REAL_FS_PROMISES = { ...(await import("node:fs/promises")) };
const realStat = REAL_FS_PROMISES.stat;
const realUnlink = REAL_FS_PROMISES.unlink;
// `mock.module` registrations accumulate and `mock.restore()` does not reliably
// undo them, so suites that mock fs restore the real module via this snapshot
// in their own afterEach.
const restoreRealFsPromises = () => {
  mock.module("node:fs/promises", () => ({ ...REAL_FS_PROMISES }));
};

const TMP_ROOTS: string[] = [];
function newTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "crewhaus-session-store-"));
  TMP_ROOTS.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of TMP_ROOTS) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("session-store — create / get", () => {
  test("create generates a sess_<16hex> id and persists the file", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    const session = await store.create({ name: "test", target: "cli", model: "claude-x" });
    expect(session.id).toMatch(/^sess_[0-9a-f]{16}$/);
    expect(session.name).toBe("test");
    expect(session.target).toBe("cli");
    expect(session.model).toBe("claude-x");
    expect(session.lastTurnIndex).toBe(0);
    expect(session.createdAt).toBe(session.updatedAt);
    expect(existsSync(join(rootDir, `${session.id}.json`))).toBe(true);
  });

  test("get returns the persisted session", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    const created = await store.create({ name: "x", target: "cli", model: "m" });
    const got = await store.get(created.id);
    expect(got).toEqual(created);
  });

  test("get returns null for a missing session", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    const got = await store.get("sess_0000000000000000");
    expect(got).toBeNull();
  });

  test("create honours an explicit id", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    const session = await store.create({
      id: "sess_deadbeefcafebabe",
      name: "x",
      target: "cli",
      model: "m",
    });
    expect(session.id).toBe("sess_deadbeefcafebabe");
  });
});

describe("session-store — malformed-file parsing (parseSession)", () => {
  test("get throws RuntimeError on malformed JSON", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    const id = "sess_0123456789abcdef";
    writeFileSync(join(rootDir, `${id}.json`), "{ this is not valid json");
    await expect(store.get(id)).rejects.toThrow(/malformed JSON for "sess_0123456789abcdef"/);
  });

  test("get throws RuntimeError on an unexpected JSON shape", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    const id = "sess_fedcba9876543210";
    // Valid JSON, but missing the required Session fields.
    writeFileSync(join(rootDir, `${id}.json`), JSON.stringify({ id, notASession: true }));
    await expect(store.get(id)).rejects.toThrow(
      /unexpected JSON shape for "sess_fedcba9876543210"/,
    );
  });
});

describe("session-store — id validation", () => {
  test("rejects path-traversal attempts", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    await expect(store.get("../escape")).rejects.toThrow(/invalid sessionId/);
    await expect(store.delete("etc/passwd")).rejects.toThrow(/invalid sessionId/);
    await expect(
      store.create({ id: "../escape", name: "x", target: "cli", model: "m" }),
    ).rejects.toThrow(/invalid sessionId/);
  });

  test("rejects ids missing the prefix or with the wrong hex length", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    await expect(store.get("notasession")).rejects.toThrow(/invalid sessionId/);
    await expect(store.get("sess_short")).rejects.toThrow(/invalid sessionId/);
    await expect(store.get("sess_xxxxxxxxxxxxxxxx")).rejects.toThrow(/invalid sessionId/);
  });
});

describe("session-store — update / delete", () => {
  test("update merges the patch and bumps updatedAt", async () => {
    const rootDir = newTempRoot();
    let clock = new Date("2026-05-06T12:00:00Z").getTime();
    const store = createSessionStore({
      rootDir,
      now: () => new Date(clock),
    });
    const created = await store.create({ name: "n", target: "cli", model: "m" });
    clock += 1000;
    const updated = await store.update(created.id, { lastTurnIndex: 7, name: "n2" });
    expect(updated.lastTurnIndex).toBe(7);
    expect(updated.name).toBe("n2");
    expect(updated.target).toBe("cli");
    expect(updated.createdAt).toBe(created.createdAt);
    expect(updated.updatedAt).not.toBe(created.updatedAt);

    const reread = await store.get(created.id);
    expect(reread).toEqual(updated);
  });

  test("update rejects a missing session", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    await expect(store.update("sess_0000000000000000", { lastTurnIndex: 1 })).rejects.toThrow(
      /cannot update missing session/,
    );
  });

  test("delete unlinks the session file, the event log, and the watchme trace sibling", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    const created = await store.create({ name: "x", target: "cli", model: "m" });
    const log = join(rootDir, `${created.id}.jsonl`);
    const events = join(rootDir, `${created.id}.events.jsonl`);
    writeFileSync(log, '{"kind":"user_message","payload":{}}\n');
    writeFileSync(events, '{"kind":"model_request"}\n');
    await store.delete(created.id);
    expect(existsSync(join(rootDir, `${created.id}.json`))).toBe(false);
    expect(existsSync(log)).toBe(false);
    // Without the .json the sweep can never re-match this id, so delete() is
    // the only reclaim path for the trace sibling — it must remove it too.
    expect(existsSync(events)).toBe(false);
  });

  test("delete on a missing session is a no-op", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    await store.delete("sess_0000000000000000");
  });
});

describe("session-store — list and TTL eviction", () => {
  test("list returns surviving sessions sorted by updatedAt desc", async () => {
    const rootDir = newTempRoot();
    let clock = new Date("2026-05-06T12:00:00Z").getTime();
    const store = createSessionStore({
      rootDir,
      now: () => new Date(clock),
    });
    const a = await store.create({ name: "a", target: "cli", model: "m" });
    clock += 1000;
    const b = await store.create({ name: "b", target: "cli", model: "m" });
    clock += 1000;
    const c = await store.create({ name: "c", target: "cli", model: "m" });

    const listed = await store.list();
    expect(listed.map((s) => s.id)).toEqual([c.id, b.id, a.id]);
  });

  test("T3 — backdating an mtime to >30 days evicts the file and its event log", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    const a = await store.create({ name: "a", target: "cli", model: "m" });
    const b = await store.create({ name: "b", target: "cli", model: "m" });
    const c = await store.create({ name: "c", target: "cli", model: "m" });

    // Sibling event log for `a` so we can confirm it gets evicted too.
    const aLog = join(rootDir, `${a.id}.jsonl`);
    writeFileSync(aLog, '{"version":1,"ts":1,"kind":"user_message","payload":{}}\n');
    expect(existsSync(aLog)).toBe(true);

    // Backdate `a`'s session file mtime to 35 days ago.
    const old = new Date(Date.now() - 35 * 86_400_000);
    utimesSync(join(rootDir, `${a.id}.json`), old, old);
    expect(statSync(join(rootDir, `${a.id}.json`)).mtimeMs).toBeLessThan(
      Date.now() - 30 * 86_400_000,
    );

    const survivors = await store.list();
    const ids = survivors.map((s) => s.id);
    expect(ids).toContain(b.id);
    expect(ids).toContain(c.id);
    expect(ids).not.toContain(a.id);
    expect(survivors.length).toBe(2);

    expect(existsSync(join(rootDir, `${a.id}.json`))).toBe(false);
    expect(existsSync(aLog)).toBe(false);
    expect(existsSync(join(rootDir, `${b.id}.json`))).toBe(true);
  });

  test("list()-time eviction also unlinks the .events.jsonl watchme trace sibling", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    const a = await store.create({ name: "a", target: "cli", model: "m" });
    const aLog = join(rootDir, `${a.id}.jsonl`);
    const aEvents = join(rootDir, `${a.id}.events.jsonl`);
    writeFileSync(aLog, '{"kind":"user_message","payload":{}}\n');
    writeFileSync(aEvents, '{"kind":"model_request","turnNumber":1}\n');

    const old = new Date(Date.now() - 35 * 86_400_000);
    utimesSync(join(rootDir, `${a.id}.json`), old, old);

    expect(await store.list()).toEqual([]);
    expect(existsSync(join(rootDir, `${a.id}.json`))).toBe(false);
    expect(existsSync(aLog)).toBe(false);
    expect(existsSync(aEvents)).toBe(false);
  });

  test("list returns [] when the root dir does not exist yet", async () => {
    const rootDir = join(newTempRoot(), "subdir-not-created");
    const store = createSessionStore({ rootDir });
    expect(await store.list()).toEqual([]);
  });

  test("list skips files that do not match the sess_ id format", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    const a = await store.create({ name: "a", target: "cli", model: "m" });
    writeFileSync(join(rootDir, "stray.json"), "{}");
    writeFileSync(join(rootDir, "sess_short.json"), "{}");
    const listed = await store.list();
    expect(listed.length).toBe(1);
    expect(listed[0]?.id).toBe(a.id);
  });

  test("list is best-effort: a malformed surviving file is skipped, not fatal", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    const good = await store.create({ name: "good", target: "cli", model: "m" });
    // A well-named, recently-mtimed file that survives the regex + TTL + stat
    // checks but throws inside readSession() when its JSON is parsed.
    const badId = "sess_badbadbadbad0000";
    writeFileSync(join(rootDir, `${badId}.json`), "{ not valid json");

    const errSpy = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const listed = await store.list();
      // The malformed file is logged-and-skipped; the good session survives.
      expect(listed.map((s) => s.id)).toEqual([good.id]);
      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(errSpy.mock.calls[0]?.[0]).toContain(`skipping session "${badId}"`);
      // 0.7.1: the line says why, instead of calling every skip "malformed".
      expect(errSpy.mock.calls[0]?.[0]).toContain("malformed JSON");
    } finally {
      errSpy.mockRestore();
    }
  });

  test("custom ttlDays is honoured", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir, ttlDays: 1 });
    const a = await store.create({ name: "a", target: "cli", model: "m" });
    const old = new Date(Date.now() - 2 * 86_400_000);
    utimesSync(join(rootDir, `${a.id}.json`), old, old);
    const listed = await store.list();
    expect(listed).toEqual([]);
  });
});

describe("session-store — evictExpiredSessions (standalone TTL pass)", () => {
  test("evicts expired sessions (file + sibling log) and returns their ids", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    const old = await store.create({ name: "old", target: "cli", model: "m" });
    const fresh = await store.create({ name: "fresh", target: "cli", model: "m" });
    const oldLog = join(rootDir, `${old.id}.jsonl`);
    writeFileSync(oldLog, '{"version":1,"ts":1,"kind":"user_message","payload":{}}\n');
    const backdated = new Date(Date.now() - 35 * 86_400_000);
    utimesSync(join(rootDir, `${old.id}.json`), backdated, backdated);

    const { evictedIds } = await evictExpiredSessions({ rootDir });
    expect(evictedIds).toEqual([old.id]);
    expect(existsSync(join(rootDir, `${old.id}.json`))).toBe(false);
    expect(existsSync(oldLog)).toBe(false);
    expect(existsSync(join(rootDir, `${fresh.id}.json`))).toBe(true);
  });

  test("does not read or parse survivors (malformed survivor is untouched)", async () => {
    const rootDir = newTempRoot();
    // A malformed-but-fresh session file would make list() log an error;
    // the standalone eviction pass must skip reading it entirely.
    writeFileSync(join(rootDir, "sess_badbadbadbad0000.json"), "{ not valid json");
    const { evictedIds } = await evictExpiredSessions({ rootDir });
    expect(evictedIds).toEqual([]);
    expect(existsSync(join(rootDir, "sess_badbadbadbad0000.json"))).toBe(true);
  });

  test("honours custom ttlDays and the now seam", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    const a = await store.create({ name: "a", target: "cli", model: "m" });
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
    utimesSync(join(rootDir, `${a.id}.json`), twoDaysAgo, twoDaysAgo);

    // ttl 3 days → survives; ttl 1 day → evicted.
    expect((await evictExpiredSessions({ rootDir, ttlDays: 3 })).evictedIds).toEqual([]);
    expect((await evictExpiredSessions({ rootDir, ttlDays: 1 })).evictedIds).toEqual([a.id]);
  });

  test("pinnedIds survive eviction even when expired (retention.json pins)", async () => {
    // Ops-review F2 regression: the daemon janitor threads the config's pins
    // through here — a pinned session must never be evicted, however old.
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    const pinned = await store.create({ name: "pinned", target: "cli", model: "m" });
    const doomed = await store.create({ name: "doomed", target: "cli", model: "m" });
    const pinnedLog = join(rootDir, `${pinned.id}.jsonl`);
    writeFileSync(pinnedLog, '{"version":1,"ts":1,"kind":"user_message","payload":{}}\n');
    const backdated = new Date(Date.now() - 90 * 86_400_000);
    for (const id of [pinned.id, doomed.id]) {
      utimesSync(join(rootDir, `${id}.json`), backdated, backdated);
    }

    const { evictedIds } = await evictExpiredSessions({ rootDir, pinnedIds: [pinned.id] });
    expect(evictedIds).toEqual([doomed.id]);
    expect(existsSync(join(rootDir, `${pinned.id}.json`))).toBe(true);
    expect(existsSync(pinnedLog)).toBe(true);
    expect(existsSync(join(rootDir, `${doomed.id}.json`))).toBe(false);
  });

  test("evicts the .events.jsonl trace sibling; pinned sessions keep all three files", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    const pinned = await store.create({ name: "pinned", target: "cli", model: "m" });
    const doomed = await store.create({ name: "doomed", target: "cli", model: "m" });
    const filesOf = (id: string) =>
      [`${id}.json`, `${id}.jsonl`, `${id}.events.jsonl`].map((f) => join(rootDir, f));
    const backdated = new Date(Date.now() - 90 * 86_400_000);
    for (const id of [pinned.id, doomed.id]) {
      writeFileSync(join(rootDir, `${id}.jsonl`), '{"kind":"user_message","payload":{}}\n');
      writeFileSync(join(rootDir, `${id}.events.jsonl`), '{"kind":"model_request"}\n');
      utimesSync(join(rootDir, `${id}.json`), backdated, backdated);
    }

    const { evictedIds } = await evictExpiredSessions({ rootDir, pinnedIds: [pinned.id] });
    expect(evictedIds).toEqual([doomed.id]);
    for (const path of filesOf(doomed.id)) expect(existsSync(path)).toBe(false);
    for (const path of filesOf(pinned.id)) expect(existsSync(path)).toBe(true);
  });

  test("missing root dir returns no evictions", async () => {
    const rootDir = join(newTempRoot(), "never-created");
    expect((await evictExpiredSessions({ rootDir })).evictedIds).toEqual([]);
  });

  test("skips files that do not match the sess_ id format", async () => {
    const rootDir = newTempRoot();
    writeFileSync(join(rootDir, "stray.json"), "{}");
    const backdated = new Date(Date.now() - 90 * 86_400_000);
    utimesSync(join(rootDir, "stray.json"), backdated, backdated);
    expect((await evictExpiredSessions({ rootDir })).evictedIds).toEqual([]);
    expect(existsSync(join(rootDir, "stray.json"))).toBe(true);
  });
});

describe("session-store — list stat() TOCTOU race (ENOENT skip)", () => {
  afterEach(() => {
    restoreRealFsPromises();
  });

  test("a file vanishing between readdir and stat is skipped, not fatal", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    const present = await store.create({ name: "present", target: "cli", model: "m" });
    const racedId = "sess_aaaaaaaaaaaaaaaa";
    // Create a real file so readdir() returns it, but stat() will report it gone.
    writeFileSync(join(rootDir, `${racedId}.json`), "{}");

    const racedPath = join(rootDir, `${racedId}.json`);
    mock.module("node:fs/promises", () => ({
      ...REAL_FS_PROMISES,
      stat: async (p: string) => {
        if (typeof p === "string" && p === racedPath) {
          const err = new Error("ENOENT: no such file") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        return realStat(p);
      },
    }));

    const listed = await store.list();
    // The raced file is silently skipped; the present session survives.
    expect(listed.map((s) => s.id)).toEqual([present.id]);
  });

  test("eviction swallows unlink rejections (best-effort .catch arrows)", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    const a = await store.create({ name: "a", target: "cli", model: "m" });
    // Backdate so `a` is evicted on the next list().
    const old = new Date(Date.now() - 35 * 86_400_000);
    utimesSync(join(rootDir, `${a.id}.json`), old, old);

    // Make BOTH unlink calls (session file + sibling log) reject so the
    // `.catch(() => undefined)` callback bodies at the eviction site execute.
    mock.module("node:fs/promises", () => ({
      ...REAL_FS_PROMISES,
      unlink: async () => {
        throw new Error("EPERM: operation not permitted");
      },
    }));

    // Eviction must not throw even though every unlink rejects.
    const listed = await store.list();
    expect(listed).toEqual([]);
  });

  test("delete swallows a sibling-log unlink rejection", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    const a = await store.create({ name: "a", target: "cli", model: "m" });

    const logPath = join(rootDir, `${a.id}.jsonl`);
    // Session-file unlink succeeds; the sibling-log unlink rejects, which the
    // trailing `.catch(() => undefined)` in delete() must swallow.
    mock.module("node:fs/promises", () => ({
      ...REAL_FS_PROMISES,
      unlink: async (p: string) => {
        if (typeof p === "string" && p === logPath) {
          throw new Error("EPERM: operation not permitted");
        }
        return realUnlink(p);
      },
    }));

    await store.delete(a.id);
    expect(existsSync(join(rootDir, `${a.id}.json`))).toBe(false);
  });

  test("a non-ENOENT stat error aborts the listing", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    const present = await store.create({ name: "present", target: "cli", model: "m" });
    const targetPath = join(rootDir, `${present.id}.json`);
    mock.module("node:fs/promises", () => ({
      ...REAL_FS_PROMISES,
      stat: async (p: string) => {
        if (typeof p === "string" && p === targetPath) {
          const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
          err.code = "EACCES";
          throw err;
        }
        return realStat(p);
      },
    }));

    await expect(store.list()).rejects.toThrow(/EACCES/);
  });
});

describe("session-store — cross-tenant fencing (CWE-1230)", () => {
  test("inside tenantA, a store rooted under tenantB fails closed", async () => {
    const tenantsRoot = newTempRoot();
    const tenantA = buildTenant("tenant-a", { tenantsRoot });
    const tenantB = buildTenant("tenant-b", { tenantsRoot });
    // Store rooted under tenantB while the active context is tenantA — every
    // resolved file path escapes tenantA's sessionRoot, so reads/writes throw.
    const store = createSessionStore({ rootDir: tenantB.sessionRoot });
    await withTenant(tenantA, async () => {
      await expect(
        store.create({ id: "sess_aaaaaaaaaaaaaaaa", name: "x", target: "cli", model: "m" }),
      ).rejects.toThrow(TenancyError);
      await expect(store.get("sess_aaaaaaaaaaaaaaaa")).rejects.toThrow(
        /cross-tenant access denied/,
      );
    });
  });

  test("inside tenantA, a store rooted under tenantA succeeds", async () => {
    const tenantsRoot = newTempRoot();
    const tenantA = buildTenant("tenant-a", { tenantsRoot });
    const store = createSessionStore({ rootDir: tenantA.sessionRoot });
    await withTenant(tenantA, async () => {
      const created = await store.create({ name: "ok", target: "cli", model: "m" });
      const got = await store.get(created.id);
      expect(got?.id).toBe(created.id);
    });
  });

  test("no active tenant — behaviour is unchanged (no fencing)", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    const created = await store.create({ name: "ok", target: "cli", model: "m" });
    expect(await store.get(created.id)).toEqual(created);
  });
});

describe("summarizeSession (#57)", () => {
  test("counts turns, tools, ratings, and captures the outcome", () => {
    const events = [
      { kind: "user_message", payload: { content: "list the files" } },
      {
        kind: "assistant_message",
        payload: {
          content: [
            { type: "tool_use", name: "Bash" },
            { type: "text", text: "Here are the files." },
          ],
        },
      },
      { kind: "user_message", payload: { content: "and delete one" } },
      { kind: "assistant_message", payload: { content: [{ type: "text", text: "Deleted foo." }] } },
      {
        kind: "user_feedback",
        payload: { rating: { thumbs: "up" } },
      },
      {
        kind: "user_feedback",
        payload: { rating: { thumbs: "down" } },
      },
    ];
    const s = summarizeSession("sess_00000000000000a0", events, {
      now: () => new Date("2026-07-02T00:00:00.000Z"),
    });
    expect(s.turnCount).toBe(2);
    expect(s.toolsUsed).toEqual(["Bash"]);
    expect(s.ratings).toEqual({ positive: 1, negative: 1 });
    expect(s.outcome).toBe("Deleted foo.");
    expect(s.keyFacts).toEqual(["Here are the files.", "Deleted foo."]);
    expect(s.hadError).toBe(false);
    expect(s.summarizedAt).toBe("2026-07-02T00:00:00.000Z");
  });

  test("flags a runtime error and ignores synthetic/tool-result messages", () => {
    const events = [
      { kind: "user_message", payload: { synthetic: true, content: "continue" } },
      { kind: "user_message", payload: { content: [{ type: "tool_result", content: "x" }] } },
      { kind: "user_message", payload: { content: "real question" } },
      { kind: "assistant_message", payload: { content: [{ type: "text", text: "answer" }] } },
      { kind: "error", payload: { message: "boom" } },
    ];
    const s = summarizeSession("sess_00000000000000a1", events);
    expect(s.turnCount).toBe(1);
    expect(s.hadError).toBe(true);
  });

  describe("the runs of the conversation", () => {
    const now = () => new Date("2026-07-02T00:00:00.000Z");
    const run = (n: number) => `run_${n.toString(16).padStart(16, "0")}`;
    const stamp = (payload: unknown) => ({ kind: "run_stamp", payload });
    const runsOf = (...stamps: readonly unknown[]) =>
      summarizeSession("sess_00000000000000a2", stamps.map(stamp), { now }).runs;

    test("a log with no stamp gives a summary with no word of them", () => {
      const events = [
        { kind: "user_message", payload: { content: "hello" } },
        { kind: "assistant_message", payload: { content: [{ type: "text", text: "Hi." }] } },
      ];
      expect(JSON.stringify(summarizeSession("sess_00000000000000a2", events, { now }))).toBe(
        '{"schemaVersion":1,"sessionId":"sess_00000000000000a2","turnCount":1,"toolsUsed":[],"ratings":{"positive":0,"negative":0},"outcome":"Hi.","keyFacts":["Hi."],"hadError":false,"summarizedAt":"2026-07-02T00:00:00.000Z"}',
      );
    });

    test("each run once with each start its stamps name, in the log's order", () => {
      expect(
        runsOf(
          { run: run(1), parent: run(9) },
          { run: run(2) },
          { run: run(1), parent: run(9) },
          { run: run(2) },
          { run: run(1), parent: run(8) },
        ),
      ).toEqual([
        { run: run(1), parent: run(9) },
        { run: run(2) },
        { run: run(1), parent: run(8) },
      ]);
    });

    test("a stamp that names no run is left out, and a start that is no run's id is one that can't be told", () => {
      expect(runsOf({ run: "nope" }, { run: 7 }, null, {})).toBeUndefined();
      expect(
        runsOf({ run: run(1), parent: "nope" }, { run: run(2), parent: null }, { run: run(3) }),
      ).toEqual([{ run: run(1), parent: "" }, { run: run(2), parent: "" }, { run: run(3) }]);
    });

    test("the newest of those that name no start are kept, and every one that does", () => {
      const many = Array.from({ length: 300 }, (_, n) => ({ run: run(n + 1) }));
      const kept = runsOf({ run: run(900), parent: run(901) }, ...many) ?? [];
      expect(kept).toHaveLength(SUMMARY_RUNS_MAX + 1);
      expect(kept[0]).toEqual({ run: run(900), parent: run(901) });
      expect(kept.slice(1)).toEqual(many.slice(-SUMMARY_RUNS_MAX));
    });

    test("a stamp of the log that can't be read is said, and nothing else that can't be", () => {
      const rootDir = newTempRoot();
      const line = (payload: unknown, kind = "run_stamp") => JSON.stringify({ kind, payload });
      const said = `${line({ content: "hello" }, "user_message")}\n`;
      const torn = line({ run: run(1), parent: run(9) }).slice(0, -4);
      const id = "sess_00000000000000a2";
      const summarized = (text: string) => {
        writeFileSync(join(rootDir, `${id}.jsonl`), text);
        const index = join(rootDir, "sessions-index");
        const log = join(rootDir, `${id}.jsonl`);
        const summary = summarizeSessionIntoIndex(id, log, index, now);
        expect(JSON.parse(readFileSync(join(index, `${id}.json`), "utf8"))).toEqual(
          JSON.parse(JSON.stringify(summary)),
        );
        return summary;
      };
      const plain = JSON.stringify(summarized(said));
      expect(plain).not.toContain('"runs"');
      const lost = summarized(`${torn}\n${said}`);
      expect(lost?.runs).toEqual([{ run: "" }]);
      expect(summaryRunsOf(lost).whole).toBe(false);
      const both = summarized(`${line({ run: run(2) })}\n${torn}\n${said}`);
      expect(both?.runs).toEqual([{ run: run(2) }, { run: "" }]);
      // Another line that can't be read, and a last one never ended, say nothing of a run.
      for (const text of [`${said}{"kind":"assist\n`, `${said}${torn}`]) {
        rmSync(join(rootDir, "sessions-index"), { recursive: true });
        expect(JSON.stringify(summarized(text))).toBe(plain);
      }
    });

    describe("a session summarized again", () => {
      const id = "sess_00000000000000a2";
      const line = (kind: string, payload: unknown) => `${JSON.stringify({ kind, payload })}\n`;
      const said = line("user_message", { content: "hello" });
      const stamps = (...runs: readonly unknown[]) =>
        runs.map((each) => line("run_stamp", each)).join("");
      /** Its runs after its log said each of `texts` in turn, `between` run before the last. */
      const runsAfter = (texts: readonly string[], between?: (index: string) => void) => {
        const rootDir = newTempRoot();
        const [log, index] = [join(rootDir, `${id}.jsonl`), join(rootDir, "sessions-index")];
        let runs: unknown;
        for (const [i, text] of texts.entries()) {
          if (i === texts.length - 1) between?.(join(index, `${id}.json`));
          writeFileSync(log, text);
          runs = summarizeSessionIntoIndex(id, log, index, now)?.runs;
        }
        return runs;
      };
      const child = { run: run(1), parent: run(9) };

      test("keeps the runs its summary named, whatever a log begun again says", () => {
        const rating = line("user_feedback", { rating: { thumbs: "up" } });
        expect(runsAfter([stamps(child), rating])).toEqual([child]);
        expect(runsAfter([stamps(child), stamps({ run: run(2) })])).toEqual([
          child,
          { run: run(2) },
        ]);
        // The same log with more in it gives what it gives by itself.
        const more = stamps(child, { run: run(2) }, { run: run(1), parent: run(8) });
        expect(runsAfter([stamps(child), more])).toEqual(runsAfter([more]));
        const many = Array.from({ length: 300 }, (_, n) => ({ run: run(n + 1) }));
        expect(runsAfter([stamps(...many.slice(0, 290)), stamps(...many)])).toEqual(
          many.slice(-SUMMARY_RUNS_MAX),
        );
      });

      test("says so when what its summary named can't be read whole", () => {
        const planted = (value: string) => (path: string) => writeFileSync(path, value);
        const lost = { run: "" };
        expect(runsAfter([said, said], planted("{"))).toEqual([lost]);
        expect(runsAfter([said, said], planted('{"runs":"x"}'))).toEqual([lost]);
        const partly = planted(JSON.stringify({ runs: [child, lost] }));
        expect(runsAfter([said, said], partly)).toEqual([child, lost]);
        expect(runsAfter([said, stamps({ run: run(2) })], partly)).toEqual([
          child,
          { run: run(2) },
          lost,
        ]);
        const long = (path: string) => truncateSync(path, 1024 * 1024 + 1);
        expect(runsAfter([said, said], long)).toEqual([lost]);
        expect(runsAfter([said, said], rmSync)).toBeUndefined();
        expect(runsAfter([said, said], planted('{"outcome":"x"}'))).toBeUndefined();
      });
    });
  });

  describe("which conversations count as one that used notes", () => {
    const run = (n: number) => `run_${n.toString(16).padStart(16, "0")}`;
    const [USED, NOTED] = ["sess_00000000000000a1", run(1)];
    const touched = { has: (id: string) => id === USED, ran: (id: string) => id === NOTED };
    type Said = readonly [string, ...unknown[]];
    /** The names of those that count, of summaries each named and with these runs. */
    const counted = (...all: readonly Said[]): string[] => {
      const saved = all.map(([name, ...runs]) => ({
        sessions: name.split("+"),
        summary: runs[0] === null ? undefined : { runs },
      }));
      const among = touchedAmong(touched, saved);
      return saved.flatMap((each) => (among.has(each) ? [each.sessions.join("+")] : []));
    };
    const by = (n: number, parent?: number | string) => ({
      run: run(n),
      ...(parent !== undefined
        ? { parent: typeof parent === "number" ? run(parent) : parent }
        : {}),
    });

    test("goes by the summaries the reader holds, and opens none", () => {
      const state = newTempRoot();
      const index = join(state, "sessions-index");
      const child = "sess_00000000000000c1";
      const people = join(state, "run", "control", "people");
      for (const dir of [index, people]) mkdirSync(dir, { recursive: true });
      const used = { v: 1, at: "2026-07-02T00:00:00.000Z", session: USED, run: NOTED };
      writeFileSync(join(people, "touched.jsonl"), `${JSON.stringify(used)}\n`);
      const summary = { runs: [by(2, 1)] };
      writeFileSync(join(index, `${child}.json`), JSON.stringify(summary));
      const held = { sessions: [child], summary };
      const opened: string[] = [];
      _setIoTapForTest({ open: (given) => void opened.push(given) });
      try {
        expect(touchedSummaries(index, join(state, "sessions"), [held]).leftOut(held)).toBe(true);
      } finally {
        _setIoTapForTest(undefined);
      }
      expect(opened.some((given) => given.endsWith("touched.jsonl"))).toBe(true);
      expect(opened.filter((given) => given.includes(child))).toEqual([]);
    });

    test("it, one its run is in, and what each started, over any number of steps", () => {
      expect(
        counted(
          // The last link first, and two runs that name each other.
          ["fifth", by(5, 4)],
          ["fourth", by(4, 3), by(3, 4)],
          ["second", by(2, 1)],
          ["third", by(3, 2)],
          [USED, by(6)],
          ["of the first", by(7, 6)],
          ["carried on", by(1)],
          // What started one that counts is none, nor is another it started.
          ["the starter", by(10)],
          ["used by name", by(1, 10)],
          ["beside it", by(11, 10)],
          ["alone", by(12)],
        ),
      ).toEqual([
        "fifth",
        "fourth",
        "second",
        "third",
        USED,
        "of the first",
        "carried on",
        "used by name",
      ]);
    });

    test("one run of it is enough: what its other runs started counts too", () => {
      const others: readonly Said[] = [
        ["plain", by(20)],
        ["of the other", by(4, 3)],
        ["of that one", by(5, 4)],
        ["of plain", by(21, 20)],
      ];
      const all = ["of the other", "of that one"];
      // Started by a run that used notes, holding one, and with a start that can't be told.
      expect(counted(["two", by(2, 1), by(3, 20)], ...others)).toEqual(["two", ...all]);
      expect(counted(["two", by(1), by(3)], ...others)).toEqual(["two", ...all]);
      expect(counted(["two", by(2, ""), by(3)], ...others)).toEqual(["two", ...all]);
      expect(counted(["two", by(2, "fedrun_abc1"), by(3)], ...others)).toEqual(["two", ...all]);
      // Two summaries of one conversation, and two that hold one run.
      expect(counted(["two", by(2, 1)], ["two", by(3)], ...others)).toEqual(["two", "two", ...all]);
      expect(counted(["two", by(2, 1), by(6)], ["again", by(6), by(3)], ...others)).toEqual([
        "two",
        "again",
        ...all,
      ]);
      expect(counted([`file+${USED}`], ["file", by(3)], ...others)).toEqual([
        `file+${USED}`,
        "file",
        ...all,
      ]);
      expect(counted(["two", by(2, 20), by(3)], ...others)).toEqual([]);
    });

    test("beside one that can't be read, so does one started by a run that none has", () => {
      const others: readonly Said[] = [
        ["unplaced", by(4, 3)],
        ["plain", by(20)],
        ["of plain", by(21, 20)],
      ];
      expect(counted(["whole", by(2)], ...others)).toEqual([]);
      expect(counted(["torn", by(20), { run: "" }], ["of its run", by(5, 20)])).toEqual([
        "torn",
        "of its run",
      ]);
      expect(counted(["torn", { run: "" }], ...others)).toEqual(["torn", "unplaced"]);
      expect(counted(["not there", null], ...others)).toEqual(["not there", "unplaced"]);
    });
  });
});

test("the kinds of session are a closed list", () => {
  expect(["cli", "channel", "subagent", "init"].every(isSessionTarget)).toBe(true);
  expect(["", "Channel", "a talk", undefined, 1].some(isSessionTarget)).toBe(false);
});

describe("evictExpiredSessions onBeforeEvict hook (#57)", () => {
  test("fires the hook for each evicted session BEFORE unlinking", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    const doomed = await store.create({ name: "doomed", target: "cli", model: "m" });
    const log = join(rootDir, `${doomed.id}.jsonl`);
    writeFileSync(
      log,
      `${[
        JSON.stringify({ kind: "user_message", payload: { content: "hi" } }),
        JSON.stringify({
          kind: "assistant_message",
          payload: { content: [{ type: "text", text: "hello" }] },
        }),
      ].join("\n")}\n`,
    );
    const backdated = new Date(Date.now() - 35 * 86_400_000);
    utimesSync(join(rootDir, `${doomed.id}.json`), backdated, backdated);

    const seen: Array<{ id: string; logExisted: boolean; summary: unknown }> = [];
    const { evictedIds } = await evictExpiredSessions({
      rootDir,
      onBeforeEvict: async (id, dir) => {
        const logPath = join(dir, `${id}.jsonl`);
        const events = readFileSync(logPath, "utf-8")
          .split("\n")
          .filter((l) => l.trim() !== "")
          .map((l) => JSON.parse(l));
        seen.push({ id, logExisted: existsSync(logPath), summary: summarizeSession(id, events) });
      },
    });
    expect(evictedIds).toEqual([doomed.id]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.id).toBe(doomed.id);
    // The hook ran while the log still existed (before unlink).
    expect(seen[0]?.logExisted).toBe(true);
    // The session is actually gone afterward.
    expect(existsSync(join(rootDir, `${doomed.id}.json`))).toBe(false);
    expect(existsSync(log)).toBe(false);
  });

  test("a throwing hook never blocks eviction", async () => {
    const rootDir = newTempRoot();
    const store = createSessionStore({ rootDir });
    const doomed = await store.create({ name: "doomed", target: "cli", model: "m" });
    const backdated = new Date(Date.now() - 35 * 86_400_000);
    utimesSync(join(rootDir, `${doomed.id}.json`), backdated, backdated);
    const { evictedIds } = await evictExpiredSessions({
      rootDir,
      onBeforeEvict: async () => {
        throw new Error("summarizer blew up");
      },
    });
    expect(evictedIds).toEqual([doomed.id]);
    expect(existsSync(join(rootDir, `${doomed.id}.json`))).toBe(false);
  });
});
