/**
 * Loop contract 0.4 (Batch C, G11) — the file-backed pending-approval store:
 * persist/get/resolve/list, cross-session (toolName, inputHash) keying,
 * one-shot grant consumption, TTL eviction, id validation, and the stable
 * input hash both runtime-core and the approval verbs derive.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeError } from "@crewhaus/errors";
import { LOG_MAX_BYTES } from "@crewhaus/tool-safety/regular-file";
import {
  DEFAULT_APPROVALS_FILENAME,
  DEFAULT_ROOT_DIR,
  type PendingApproval,
  createPendingApprovalStore,
  evictExpiredApprovals,
  foldReadOnly,
  generateApprovalId,
  hashApprovalInput,
} from "./index";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "crewhaus-approvals-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function pending(overrides: Partial<PendingApproval> = {}): PendingApproval {
  return {
    id: generateApprovalId(),
    toolName: "write_file",
    inputHash: hashApprovalInput("write_file", { path: "/etc/x" }),
    input: { path: "/etc/x" },
    runId: "run_abcd1234",
    sessionId: "sess_00000000000000aa",
    surface: "single-turn",
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("hashApprovalInput", () => {
  test("is stable regardless of key order", () => {
    const a = hashApprovalInput("t", { a: 1, b: 2, nested: { x: 1, y: 2 } });
    const b = hashApprovalInput("t", { nested: { y: 2, x: 1 }, b: 2, a: 1 });
    expect(a).toBe(b);
  });

  test("differs by tool name and by input", () => {
    const base = hashApprovalInput("t", { a: 1 });
    expect(hashApprovalInput("u", { a: 1 })).not.toBe(base);
    expect(hashApprovalInput("t", { a: 2 })).not.toBe(base);
  });

  test("is a 64-char sha256 hex digest", () => {
    expect(hashApprovalInput("t", { a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("createPendingApprovalStore", () => {
  test("persist then get returns the pending record", async () => {
    const store = createPendingApprovalStore({ rootDir: root });
    const p = pending();
    await store.persist(p);
    const got = await store.get(p.toolName, p.inputHash);
    expect(got?.id).toBe(p.id);
    expect(got?.decision).toBeUndefined();
    // The file lives beside the sessions.
    expect(existsSync(join(root, DEFAULT_APPROVALS_FILENAME))).toBe(true);
  });

  test("get returns null for an unknown key", async () => {
    const store = createPendingApprovalStore({ rootDir: root });
    expect(await store.get("nope", hashApprovalInput("nope", {}))).toBeNull();
  });

  test("resolve records a grant that get then returns", async () => {
    const store = createPendingApprovalStore({ rootDir: root });
    const p = pending();
    await store.persist(p);
    const resolved = await store.resolve(p.id, "grant", "max");
    expect(resolved?.decision).toBe("grant");
    expect(resolved?.decidedBy).toBe("max");
    const got = await store.get(p.toolName, p.inputHash);
    expect(got?.decision).toBe("grant");
  });

  test("resolve of an unknown id returns null and persists nothing", async () => {
    const store = createPendingApprovalStore({ rootDir: root });
    expect(await store.resolve(generateApprovalId(), "grant", "max")).toBeNull();
  });

  test("a consumed grant is filtered out of get (one-shot)", async () => {
    const store = createPendingApprovalStore({ rootDir: root });
    const p = pending();
    await store.persist(p);
    await store.resolve(p.id, "grant", "max");
    // Simulate the runtime consuming the one-shot grant.
    const granted = await store.get(p.toolName, p.inputHash);
    if (granted === null) throw new Error("expected a grant to consume");
    await store.persist({ ...granted, consumedAt: new Date().toISOString() });
    expect(await store.get(p.toolName, p.inputHash)).toBeNull();
  });

  test("resolve deny is returned by get so the runtime denies pre-decided", async () => {
    const store = createPendingApprovalStore({ rootDir: root });
    const p = pending();
    await store.persist(p);
    await store.resolve(p.id, "deny", "cli");
    const got = await store.get(p.toolName, p.inputHash);
    expect(got?.decision).toBe("deny");
  });

  test("get keys on (toolName, inputHash) across sessions", async () => {
    const store = createPendingApprovalStore({ rootDir: root });
    // Run 1 parks; a fresh run (different session) re-issues the same call.
    const run1 = pending({ sessionId: "sess_1111111111111111" });
    await store.persist(run1);
    await store.resolve(run1.id, "grant", "max");
    // Run 2 looks up by the SAME toolName + inputHash, different session.
    const got = await store.get(run1.toolName, run1.inputHash);
    expect(got?.id).toBe(run1.id);
    expect(got?.decision).toBe("grant");
  });

  test("TTL: an expired record is invisible to get and list; only the sweep drops it", async () => {
    let clockMs = Date.parse("2026-01-01T00:00:00.000Z");
    const now = () => new Date(clockMs);
    const store = createPendingApprovalStore({ rootDir: root, ttlDays: 1, now });
    const p = pending({ createdAt: new Date(clockMs).toISOString() });
    await store.persist(p);
    // Advance the clock two days — past the 1-day TTL.
    clockMs += 2 * 86_400_000;
    const before = readFileSync(join(root, DEFAULT_APPROVALS_FILENAME), "utf8");
    expect(await store.get(p.toolName, p.inputHash)).toBeNull();
    expect(await store.list()).toEqual([]);
    // list() is a read: the expired line is still on disk…
    expect(readFileSync(join(root, DEFAULT_APPROVALS_FILENAME), "utf8")).toBe(before);
    // …until the sweep drops it.
    expect((await evictExpiredApprovals({ rootDir: root, ttlDays: 1, now })).evictedIds).toEqual([
      p.id,
    ]);
    expect(readFileSync(join(root, DEFAULT_APPROVALS_FILENAME), "utf8").trim()).toBe("");
  });

  test("list returns live approvals newest-first and never rewrites the file", async () => {
    let clockMs = Date.parse("2026-11-01T00:00:00.000Z");
    const store = createPendingApprovalStore({ rootDir: root, now: () => new Date(clockMs) });
    const a = pending({
      inputHash: hashApprovalInput("t", { n: 1 }),
      createdAt: new Date(clockMs).toISOString(),
    });
    clockMs += 1000;
    const b = pending({
      inputHash: hashApprovalInput("t", { n: 2 }),
      createdAt: new Date(clockMs).toISOString(),
    });
    await store.persist(a);
    await store.persist(b);
    clockMs += 1000;
    await store.resolve(a.id, "grant", "max"); // appends a decided line for a
    const before = readFileSync(join(root, DEFAULT_APPROVALS_FILENAME), "utf8");
    const live = await store.list();
    // Newest-touched first: a's decision is newer than b's park.
    expect(live.map((r) => r.id)).toEqual([a.id, b.id]);
    // Three lines (two parks, one decision), untouched by the read.
    expect(readFileSync(join(root, DEFAULT_APPROVALS_FILENAME), "utf8")).toBe(before);
    expect(before.trim().split("\n")).toHaveLength(3);
  });

  test("rejects a malformed approval id on persist and resolve", async () => {
    const store = createPendingApprovalStore({ rootDir: root });
    await expect(store.persist(pending({ id: "bad-id" }))).rejects.toBeInstanceOf(RuntimeError);
    await expect(store.resolve("bad-id", "grant", "x")).rejects.toBeInstanceOf(RuntimeError);
  });

  test("generateApprovalId mints the appr_<16 hex> shape", () => {
    expect(generateApprovalId()).toMatch(/^appr_[0-9a-f]{16}$/);
  });

  test("tolerates a malformed JSONL line without aborting the fold", async () => {
    const store = createPendingApprovalStore({ rootDir: root });
    const p = pending();
    await store.persist(p);
    // Corrupt the log with a junk line, then a valid resolve afterwards.
    const { appendFileSync } = await import("node:fs");
    appendFileSync(join(root, DEFAULT_APPROVALS_FILENAME), "not json\n");
    await store.resolve(p.id, "grant", "max");
    expect((await store.get(p.toolName, p.inputHash))?.decision).toBe("grant");
  });
});

/**
 * The approvals counterpart to `evictExpiredSessions`. Before it existed,
 * `list()` was the only pruner and its only production callers were the
 * human-invoked `crewhaus approvals` verbs — so an unattended harness never
 * compacted this file at all, and every record embeds a raw tool input.
 */
describe("evictExpiredApprovals", () => {
  const DAY = 86_400_000;

  test("drops records past the TTL and rewrites the log without them", async () => {
    const store = createPendingApprovalStore({ rootDir: root });
    const old = pending({ createdAt: new Date(Date.now() - 40 * DAY).toISOString() });
    const fresh = pending({ toolName: "bash", inputHash: hashApprovalInput("bash", { c: "ls" }) });
    await store.persist(old);
    await store.persist(fresh);

    const { evictedIds } = await evictExpiredApprovals({ rootDir: root });
    expect(evictedIds).toEqual([old.id]);

    // Gone from DISK — the whole point. A TTL check that only filtered the
    // return value (which `get` already does) leaves the input on the
    // filesystem, which is what made this leak invisible.
    const raw = readFileSync(join(root, DEFAULT_APPROVALS_FILENAME), "utf-8");
    expect(raw).not.toContain(old.id);
    expect(raw).toContain(fresh.id);
  });

  test("sweeps without any store instance, and tolerates a missing file", async () => {
    // The unattended caller (runtime-core boot) holds no store, and may run
    // against a root that has never parked anything.
    await expect(evictExpiredApprovals({ rootDir: join(root, "nope") })).resolves.toEqual({
      evictedIds: [],
    });
  });

  test("a record with an unparseable createdAt is evicted, not immortal", async () => {
    const store = createPendingApprovalStore({ rootDir: root });
    await store.persist(pending({ createdAt: "sometime last tuesday" }));
    const { evictedIds } = await evictExpiredApprovals({ rootDir: root });
    expect(evictedIds).toHaveLength(1);
    // The shape guard only demands a string, so a corrupted or hand-edited
    // line would otherwise survive every compaction forever, still carrying
    // its tool input.
    expect(readFileSync(join(root, DEFAULT_APPROVALS_FILENAME), "utf-8").trim()).toBe("");
  });

  test("honours a custom ttlDays", async () => {
    const store = createPendingApprovalStore({ rootDir: root });
    const p = pending({ createdAt: new Date(Date.now() - 2 * DAY).toISOString() });
    await store.persist(p);
    expect((await evictExpiredApprovals({ rootDir: root, ttlDays: 30 })).evictedIds).toEqual([]);
    expect((await evictExpiredApprovals({ rootDir: root, ttlDays: 1 })).evictedIds).toEqual([p.id]);
  });

  test("list() hides what the sweep drops, and leaves the dropping to it", async () => {
    const store = createPendingApprovalStore({ rootDir: root });
    const old = pending({ createdAt: new Date(Date.now() - 40 * DAY).toISOString() });
    await store.persist(old);
    await store.persist(pending({ toolName: "b", inputHash: hashApprovalInput("b", {}) }));
    const listed = await store.list();
    expect(listed.map((a) => a.id)).not.toContain(old.id);
    // list() wrote nothing, so the sweep still has the old record to drop.
    expect((await evictExpiredApprovals({ rootDir: root })).evictedIds).toEqual([old.id]);
    expect((await evictExpiredApprovals({ rootDir: root })).evictedIds).toEqual([]);
  });
});

describe("#383 — standing (always) grants", () => {
  test("resolve with { always: true } records always on a grant", async () => {
    const store = createPendingApprovalStore({ rootDir: root });
    const p = pending();
    await store.persist(p);
    const resolved = await store.resolve(p.id, "grant", "max", { always: true });
    expect(resolved?.decision).toBe("grant");
    expect(resolved?.always).toBe(true);
    const found = await store.get(p.toolName, p.inputHash);
    expect(found?.always).toBe(true);
  });

  test("always is ignored on a deny", async () => {
    const store = createPendingApprovalStore({ rootDir: root });
    const p = pending();
    await store.persist(p);
    const resolved = await store.resolve(p.id, "deny", "max", { always: true });
    expect(resolved?.decision).toBe("deny");
    expect(resolved?.always).toBeUndefined();
  });

  test("a plain grant stays always-less (wire back-compat)", async () => {
    const store = createPendingApprovalStore({ rootDir: root });
    const p = pending();
    await store.persist(p);
    const resolved = await store.resolve(p.id, "grant", "max");
    expect(resolved?.always).toBeUndefined();
    // The on-disk line carries no always key at all.
    const raw = readFileSync(join(root, DEFAULT_APPROVALS_FILENAME), "utf8");
    const lines = raw.trim().split("\n");
    const lastLine = lines[lines.length - 1] ?? "";
    expect(lastLine).not.toContain("always");
  });

  test("an always grant survives the sweep's compaction", async () => {
    const store = createPendingApprovalStore({ rootDir: root });
    const p = pending();
    await store.persist(p);
    await store.resolve(p.id, "grant", "max", { always: true });
    const listed = await store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.always).toBe(true);
    // And re-reads from the compacted file, not just the in-memory fold.
    await evictExpiredApprovals({ rootDir: root });
    expect(
      readFileSync(join(root, DEFAULT_APPROVALS_FILENAME), "utf8").trim().split("\n"),
    ).toHaveLength(1);
    const again = await store.list();
    expect(again[0]?.always).toBe(true);
  });
});

describe("an approvals file past the size that is read of it", () => {
  const TOLD = "is larger than the 256 MiB that are read of it";

  /** A store with one parked approval, whose file holds nothing more up to `size` bytes. */
  async function grownTo(size: number) {
    const store = createPendingApprovalStore({ rootDir: root });
    const parked = pending();
    await store.persist(parked);
    const file = join(root, DEFAULT_APPROVALS_FILENAME);
    truncateSync(file, size);
    return { store, parked, file };
  }

  test("nothing is answered or decided from it, and it is left as it is", async () => {
    const { store, parked, file } = await grownTo(LOG_MAX_BYTES + 1);
    expect(foldReadOnly(root)).toMatchObject({
      state: "unreadable",
      records: [],
      reason: `${file} ${TOLD}`,
    });
    await expect(store.list()).rejects.toThrow(TOLD);
    await expect(store.get(parked.toolName, parked.inputHash)).rejects.toThrow(TOLD);
    await expect(store.resolve(parked.id, "grant", "max")).rejects.toThrow(TOLD);
    await expect(store.persist(pending())).rejects.toThrow(TOLD);
    await expect(evictExpiredApprovals({ rootDir: root })).rejects.toThrow(TOLD);
    expect(statSync(file).size).toBe(LOG_MAX_BYTES + 1);
  });

  test("a file at the limit is read, and one byte more is not", async () => {
    const { parked, file } = await grownTo(LOG_MAX_BYTES);
    expect(foldReadOnly(root).records.map((record) => record.id)).toEqual([parked.id]);
    truncateSync(file, LOG_MAX_BYTES + 1);
    expect(foldReadOnly(root).state).toBe("unreadable");
  }, 20_000); // reads a whole file of the largest size
});

describe("the store names its session root", () => {
  test("the root it was given, else the default, so a surface decides on the same root", () => {
    const dir = mkdtempSync(join(tmpdir(), "approvals-root-"));
    try {
      expect(createPendingApprovalStore({ rootDir: dir }).rootDir).toBe(dir);
      expect(createPendingApprovalStore().rootDir).toBe(DEFAULT_ROOT_DIR);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
