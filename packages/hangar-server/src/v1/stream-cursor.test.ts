/**
 * Sealed stream cursors: a sealed cursor opens only on its own stream and only as sealed,
 * the key is made once and read back the same, and a stream with no key refuses to open
 * rather than send a plain cursor.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeCursor, encodeCursor } from "@crewhaus/control-contract";
import type { V1Context } from "./context";
import { V1Error } from "./errors";
import { EVENT_HANDLERS } from "./events";
import {
  cursorSealer,
  ensureStreamCursorKey,
  readStreamCursorKey,
  runStreamAad,
  streamCursorKeyFile,
} from "./stream-cursor";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "stream-cursor-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const AT = { rows: [{ seg: 1, off: 128, tail: "0123abcd" }] };

describe("sealed stream cursors", () => {
  test("a cursor opens on its own stream only, and an altered one opens nowhere", async () => {
    expect(await readStreamCursorKey(root)).toBeUndefined();
    const key = await ensureStreamCursorKey(root);
    if (key === undefined) throw new Error("no key");
    expect(await readStreamCursorKey(root)).toEqual(key);
    const mine = cursorSealer(key, runStreamAad("hrn_00000000000000a1", "run_a"));
    const theirs = cursorSealer(key, runStreamAad("hrn_00000000000000a1", "run_b"));
    const sealed = mine.seal(AT);
    expect(mine.open(sealed)).toEqual(AT);
    expect(theirs.open(sealed)).toBeUndefined();
    expect(decodeCursor(sealed).ok).toBe(false);
    // No offset reads through the seal.
    expect(sealed).not.toContain(encodeCursor({ v: 1, kind: "vector", sources: AT }));
    for (let at = 4; at < sealed.length; at += 7) {
      const flipped = `${sealed.slice(0, at)}${sealed[at] === "a" ? "b" : "a"}${sealed.slice(at + 1)}`;
      expect(mine.open(flipped)).toBeUndefined();
    }
    expect(mine.open(encodeCursor({ v: 1, kind: "vector", sources: AT }))).toBeUndefined();
  });

  test("a key file that cannot be read is refused, never replaced", async () => {
    mkdirSync(join(root, "access", "keys"), { recursive: true });
    writeFileSync(join(root, streamCursorKeyFile()), "not a key\n");
    expect(await ensureStreamCursorKey(root)).toBeUndefined();
  });

  test("a stream with no key refuses to open with 503, never with a plain cursor", async () => {
    const dir = join(root, "h");
    mkdirSync(dir);
    const entry = { id: "hrn_00000000000000a1", dir, missingSince: null };
    const ctx = {
      req: new Request("http://home.test/api/v1/harnesses/x/events"),
      params: { h: entry.id },
      query: {},
      deps: {
        hangarRoot: root,
        registry: { get: () => entry, list: () => [entry] },
        streamCursorKey: async () => undefined,
      },
    } as unknown as V1Context;
    const handler = EVENT_HANDLERS["events.harness"] as (c: V1Context) => Promise<unknown>;
    const refused = await handler(ctx).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(V1Error);
    expect((refused as V1Error).input).toMatchObject({
      status: 503,
      reason: "stream_cursor_key",
    });
  });
});
