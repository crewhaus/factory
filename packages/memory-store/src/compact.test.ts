/**
 * Archiving compaction: every line `compact()` removes from the live file is
 * kept in `archive/<spec>/`, and a line written while it runs survives, whether
 * the writer took the fact lock or went round it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ErasureGrant } from "@crewhaus/control-contract/knowledge";
import { purge } from "./erasure";
import { MEMORY_FILE_MAX_BYTES, _setCompactSeamsForTest, createMemoryStore } from "./index";

let tmp: string;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "memory-compact-")));
});

afterEach(() => {
  _setCompactSeamsForTest(undefined);
  rmSync(tmp, { recursive: true, force: true });
});

function liveLines(path: string): string[] {
  return readFileSync(path, "utf-8")
    .split("\n")
    .filter((l) => l !== "");
}

test("a memory file larger than is read of it is not compacted, and the refusal says so", async () => {
  const store = createMemoryStore({ specName: "large", rootDir: tmp });
  await store.remember("a fact");
  truncateSync(store.path(), MEMORY_FILE_MAX_BYTES + 1);
  await expect(store.compact()).rejects.toThrow("so it was not read");
  expect(statSync(store.path()).size).toBe(MEMORY_FILE_MAX_BYTES + 1);
});

describe("compaction under concurrency", () => {
  test("a remember made after the snapshot, before the lock, survives", async () => {
    const store = createMemoryStore({ specName: "race", rootDir: tmp });
    const dead = await store.remember("stale fact");
    await store.forget(dead.id);
    let late: string | undefined;
    _setCompactSeamsForTest({
      afterSnapshot: async () => {
        late = (await store.remember("remembered during compaction")).id;
      },
    });
    const result = await store.compact();
    expect(result.dropped).toBe(2);
    const raw = readFileSync(store.path(), "utf-8");
    expect(raw).toContain("remembered during compaction");
    expect(raw).not.toContain("stale fact");
    expect((await store.list()).map((i) => i.entry.id)).toEqual([late as string]);
  });

  test("archiving holds no fact lock: a remember and a forget made while lines are archived land", async () => {
    const store = createMemoryStore({ specName: "busy", rootDir: tmp });
    const dead: string[] = [];
    for (let i = 0; i < 3; i++) {
      const e = await store.remember(`stale fact ${i}`);
      await store.forget(e.id);
      dead.push(e.id);
    }
    const doomed = await store.remember("forgotten while archiving");
    const during: string[] = [];
    let archivedLines = 0;
    _setCompactSeamsForTest({
      afterArchiveLine: async () => {
        archivedLines += 1;
        // A fact write from here would wait on the fact lock (and fail when
        // it cannot be taken) if the archive were written under it.
        if (archivedLines === 1) {
          during.push((await store.remember("remembered while archiving")).id);
          await store.forget(doomed.id, { reason: "wrong" });
        }
      },
    });
    const result = await store.compact();
    expect(archivedLines).toBe(6);
    expect(result).toEqual({ kept: 3, dropped: 6, archived: 6 });
    const live = await store.list();
    expect(live.filter((i) => i.status === "live").map((i) => i.entry.id)).toEqual(during);
    // The fact forgotten mid-archive is still in the file, dead, for the next compaction.
    expect(live.find((i) => i.entry.id === doomed.id)?.status).toBe("superseded");
    expect(liveLines(store.path()).some((l) => l.includes("stale fact"))).toBe(false);
    expect((await store.compact()).archived).toBe(2);
    expect((await store.history()).length).toBe(8);
  });

  test("a fact that dies after the snapshot stays in the file until a compaction archives it", async () => {
    const t = { ms: Date.parse("2026-11-01T00:00:00.000Z") };
    const store = createMemoryStore({ specName: "ttl", rootDir: tmp, now: () => new Date(t.ms) });
    const dead = await store.remember("already dead");
    await store.forget(dead.id);
    const lapsing = await store.remember("lapses mid-compaction", [], { ttlMs: 10 });
    _setCompactSeamsForTest({
      afterArchiveLine: () => {
        t.ms += 1000;
      },
    });
    await store.compact();
    expect(liveLines(store.path()).some((l) => l.includes(lapsing.id))).toBe(true);
    expect((await store.history()).some((h) => JSON.stringify(h.line).includes(lapsing.id))).toBe(
      false,
    );
    _setCompactSeamsForTest(undefined);
    await store.compact();
    expect(liveLines(store.path())).toEqual([]);
    expect((await store.history()).some((h) => JSON.stringify(h.line).includes(lapsing.id))).toBe(
      true,
    );
  });

  test("a raw append that went round the lock, made before the last stat, survives", async () => {
    const store = createMemoryStore({ specName: "bypass", rootDir: tmp });
    const keep = await store.remember("kept fact");
    const dead = await store.remember("dead fact");
    await store.forget(dead.id);
    const rogue = JSON.stringify({
      id: "mem_00000000000000ee",
      text: "written without the lock",
      tags: [],
      createdAt: "2026-11-01T00:00:00.000Z",
    });
    _setCompactSeamsForTest({
      beforeFinalStat: () => appendFileSync(store.path(), `${rogue}\n`),
    });
    await store.compact();
    const lines = liveLines(store.path());
    expect(lines).toContain(rogue);
    expect(lines.some((l) => l.includes(keep.id))).toBe(true);
    expect(lines.some((l) => l.includes("dead fact"))).toBe(false);
    expect((await store.list()).map((i) => i.entry.text).sort()).toEqual([
      "kept fact",
      "written without the lock",
    ]);
  });

  test("a partial final line at the snapshot is re-read whole under the lock", async () => {
    const store = createMemoryStore({ specName: "frag", rootDir: tmp });
    const dead = await store.remember("gone");
    await store.forget(dead.id);
    const entry = JSON.stringify({
      id: "mem_00000000000000ef",
      text: "half then whole",
      tags: [],
      createdAt: "2026-11-01T00:00:00.000Z",
    });
    appendFileSync(store.path(), entry.slice(0, 20));
    _setCompactSeamsForTest({
      afterSnapshot: () => appendFileSync(store.path(), `${entry.slice(20)}\n`),
    });
    await store.compact();
    expect(liveLines(store.path())).toEqual([entry]);
  });
});

describe("the archive", () => {
  test("two compactions roll a second segment, and every dropped line is there once", async () => {
    const store = createMemoryStore({ specName: "roll", rootDir: tmp });
    const droppedTexts: string[] = [];
    for (const round of [1, 2]) {
      for (let i = 0; i < 12; i++) {
        const text = `round ${round} fact ${i} ${"x".repeat(60)}`;
        const e = await store.remember(text);
        droppedTexts.push(text);
        await store.forget(e.id, { reason: `cleanup ${round}.${i}` });
      }
      await store.remember(`survivor ${round}`);
      await store.compact();
      if (round === 1) {
        // control-records rolls a segment once it is past 8 MiB. A sparse tail
        // takes the first one past it without writing 8 MiB of lines; history()
        // skips the tail as the unparseable line it is.
        const first = join(tmp, "archive", "roll", "000001.jsonl");
        truncateSync(first, statSync(first).size + 8 * 1024 * 1024);
      }
    }
    const segs = readdirSync(join(tmp, "archive", "roll")).filter((n) => /^\d{6}\.jsonl$/.test(n));
    expect(segs.length).toBeGreaterThanOrEqual(2);
    const history = await store.history();
    // 24 entries and their 24 tombstones.
    expect(history).toHaveLength(48);
    const entryTexts = history
      .map((h) => (h.line as { text?: unknown }).text)
      .filter((t): t is string => typeof t === "string");
    expect(entryTexts.sort()).toEqual([...droppedTexts].sort());
    // Each one exactly once across the segments, by raw content.
    const rawAll = segs.map((s) => readFileSync(join(tmp, "archive", "roll", s), "utf-8")).join("");
    for (const text of droppedTexts) {
      expect(rawAll.split(text).length - 1).toBe(1);
    }
    expect(liveLines(store.path()).map((l) => JSON.parse(l).text)).toEqual([
      "survivor 1",
      "survivor 2",
    ]);
    // Reads an 8 MiB segment back: slow by construction on a loaded runner.
  }, 20_000);

  test("a line archived twice (a crash before the rename) is read once", async () => {
    const store = createMemoryStore({ specName: "dup", rootDir: tmp });
    const e = await store.remember("duplicated in the archive");
    await store.forget(e.id);
    await store.compact();
    const seg = join(tmp, "archive", "dup", "000001.jsonl");
    const text = readFileSync(seg, "utf-8");
    // The same lines again, as a second archive pass before the rename leaves them,
    // with a later archivedAt.
    writeFileSync(
      seg,
      text + text.replaceAll(/"archivedAt":"[^"]*"/g, '"archivedAt":"2099-01-01T00:00:00.000Z"'),
    );
    expect(text.trim().split("\n")).toHaveLength(2);
    expect(await store.history()).toHaveLength(2);
  });

  test("the forget reason survives in the archive", async () => {
    const store = createMemoryStore({ specName: "why", rootDir: tmp });
    const e = await store.remember("the wifi password is on the fridge");
    await store.forget(e.id, { reason: "a person asked to drop it" });
    await store.compact();
    expect(readFileSync(store.path(), "utf-8")).toBe("");
    const tombstone = (await store.history())
      .map((h) => h.line as Record<string, unknown>)
      .find((l) => l["tombstone"] === "superseded");
    expect(tombstone?.["reason"]).toBe("a person asked to drop it");
  });

  test("recall, list and size never read the archive", async () => {
    const store = createMemoryStore({ specName: "quiet", rootDir: tmp });
    const e = await store.remember("archived banana");
    await store.forget(e.id);
    await store.compact();
    expect(await store.recall("banana", 5)).toEqual([]);
    expect(await store.list()).toEqual([]);
    expect(await store.size()).toBe(0);
  });
});

describe("a compaction never writes an erased fact back", () => {
  const grantFor = (spec: string, targets: readonly string[]): ErasureGrant => ({
    nonce: "n",
    digest: "d",
    scopes: [{ store: "memory", root: tmp, spec, targets }],
  });

  /**
   * After the snapshot: erase `ids`, then put the erased bytes into the snapshot's own inode
   * under the live name, so the device and inode match the snapshot and only the bytes differ.
   */
  const eraseInPlace = (path: string, spec: string, ids: readonly string[]) => async () => {
    const held = `${path}.held`;
    linkSync(path, held);
    await purge({ rootDir: tmp, specName: spec }, ids, grantFor(spec, ids));
    writeFileSync(held, readFileSync(path));
    renameSync(held, path);
  };

  test("a fact the compaction keeps stays erased from the live file", async () => {
    const store = createMemoryStore({ specName: "kept", rootDir: tmp });
    const erased = await store.remember("erased while compacting");
    const other = await store.remember("an ordinary fact");
    _setCompactSeamsForTest({ afterSnapshot: eraseInPlace(store.path(), "kept", [erased.id]) });
    await store.compact();
    const lines = liveLines(store.path());
    expect(lines.some((l) => l.includes(other.id))).toBe(true);
    expect(lines.some((l) => l.includes(erased.id))).toBe(false);
    expect(JSON.stringify(await store.history())).not.toContain(erased.id);
  });

  test("a fact the compaction drops is never archived after its erasure", async () => {
    const store = createMemoryStore({ specName: "dropped", rootDir: tmp });
    const erased = await store.remember("erased while compacting");
    await store.forget(erased.id);
    const other = await store.remember("an ordinary fact");
    let snapshots = 0;
    const erase = eraseInPlace(store.path(), "dropped", [erased.id]);
    _setCompactSeamsForTest({
      afterSnapshot: async () => {
        snapshots += 1;
        await erase();
      },
    });
    await store.compact();
    expect(snapshots).toBe(1);
    const lines = liveLines(store.path());
    expect(lines.some((l) => l.includes(other.id))).toBe(true);
    expect(lines.some((l) => l.includes(erased.id))).toBe(false);
    expect(JSON.stringify(await store.history())).not.toContain(erased.id);
  });
});
