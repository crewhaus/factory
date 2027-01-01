import { describe, expect, test } from "bun:test";
import { joinRow, keepNewest, takeOut } from "./rows";

describe("joinRow", () => {
  test("sets every field of the row, the later one winning, in place", () => {
    const onto = Object.create(null) as Record<string, unknown>;
    joinRow(onto, { a: 1, b: 2 });
    joinRow(onto, { b: 3, c: null });
    expect({ ...onto }).toEqual({ a: 1, b: 3, c: null });
  });

  test("a field named __proto__ is a field like any other", () => {
    const onto = Object.create(null) as Record<string, unknown>;
    joinRow(onto, JSON.parse('{"__proto__":{"admin":true},"a":1}') as object);
    expect(onto["admin"]).toBeUndefined();
    expect(JSON.stringify(onto)).toBe('{"__proto__":{"admin":true},"a":1}');
  });
});

describe("keepNewest and takeOut", () => {
  /** The same, by listing the ids each time. */
  function keepByListing(
    map: Record<string, number>,
    id: string,
    value: number,
    max: number,
  ): { id: string; value: number } | undefined {
    let dropped: { id: string; value: number } | undefined;
    const ids = Object.keys(map);
    if (!Object.hasOwn(map, id) && ids.length > 0 && ids.length >= max) {
      const oldest = ids[0] as string;
      dropped = { id: oldest, value: map[oldest] as number };
      delete map[oldest];
    }
    Object.defineProperty(map, id, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    return dropped;
  }

  test("keep what listing the ids each time keeps, over many mixed steps", () => {
    let state = 7;
    const below = (n: number): number => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return Math.floor((state / 2147483648) * n);
    };
    const ids = [...Array.from({ length: 12 }, (_, i) => `run_${i}`), "__proto__", "constructor"];
    let dropped = 0;
    for (let game = 0; game < 300; game += 1) {
      const max = 1 + below(6);
      let map: Record<string, number> = {};
      let plain: Record<string, number> = {};
      // A map that came with ids in it, more of them than the limit at times.
      for (let i = below(9); i > 0; i -= 1) {
        const id = `run_${below(12)}`;
        map[id] = plain[id] = i;
      }
      for (let step = 0; step < 60; step += 1) {
        const id = ids[below(ids.length)] as string;
        if (below(4) === 0) {
          takeOut(map, id);
          delete plain[id];
        } else {
          const out = keepNewest(map, id, step, max);
          expect(out).toEqual(keepByListing(plain, id, step, max));
          if (out !== undefined) dropped += 1;
        }
        // Written down and read again, as a read model is.
        if (below(25) === 0) {
          map = JSON.parse(JSON.stringify(map)) as Record<string, number>;
          plain = JSON.parse(JSON.stringify(plain)) as Record<string, number>;
        }
        expect(Object.entries(map)).toEqual(Object.entries(plain));
      }
    }
    expect(dropped).toBeGreaterThan(1_000);
  });

  test("the ids are listed once per `max` steps, not for each one and not once for all", () => {
    const max = 500;
    const map: Record<string, number> = {};
    const list = Object.keys;
    let listed = 0;
    Object.keys = (of: object) => {
      const ids = list(of);
      if (of === map) listed += ids.length;
      return ids;
    };
    try {
      for (let i = 0; i < 20_000; i += 1) keepNewest(map, `run_${i}`, i, max);
    } finally {
      Object.keys = list;
    }
    expect(list(map).length).toBe(max);
    expect(list(map)[0]).toBe("run_19500");
    expect(listed).toBeLessThanOrEqual(20_000 + max);
    // And listed again from time to time, so the places of ids it let go of go too.
    expect(listed).toBeGreaterThanOrEqual(20_000 - 2 * max);
  }, 20_000);
});
