/**
 * The rollup cache's freshness rule: a cached rollup is served while its digest is the
 * sources' own and it carries the 7-day call counts. A file without the counts is
 * recomputed, so a row never reads a spend without knowing which of its calls had a price.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logLine, makeFixtureHarness } from "./fixture";
import { openRollupCache } from "./rollups";

const NOW = Date.parse("2026-08-03T00:00:00.000Z");
const HOUR = 3_600_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const HRN = "hrn_0123456789abcdef";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hangar-rollups-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("the rollup cache", () => {
  const accrual = (fields: Record<string, unknown>): unknown =>
    logLine("cost_accrual", { provider: "openai", modelId: "m", ...fields }, iso(NOW - HOUR));

  /** A harness with one priced and one unpriced call, and its rollup already in the cache. */
  function cachedHarness() {
    const dir = makeFixtureHarness(join(root, "h"), {
      specName: "rollup-fixture",
      sessions: [
        {
          id: "sess_00000000000000aa",
          updatedAt: iso(NOW - HOUR),
          log: [accrual({ costUsdMicros: 300 }), accrual({ costUsdMicros: 0, unpriced: true })],
        },
      ],
    });
    const hangarRoot = join(root, "hangar");
    const cache = openRollupCache(hangarRoot);
    const first = cache.get(HRN, dir, NOW);
    const file = join(hangarRoot, "cache", `${HRN}.json`);
    const stored = () => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    return { dir, cache, first, file, stored };
  }

  test("a rollup carries the calls its 7-day spend adds up, and is served as it was cached", () => {
    const { dir, cache, first } = cachedHarness();
    expect([first.spend7d, first.calls7d, first.unpricedCalls7d]).toEqual([300, 2, 1]);
    expect(cache.peek(HRN, dir).rollup).toEqual(first);
    // Later, with nothing changed on disk, the cached one is still the answer.
    expect(cache.get(HRN, dir, NOW + HOUR).cachedAt).toBe(iso(NOW));
  });

  test("a cached rollup without either count is not fresh: peek says when it is from, get computes it again", () => {
    for (const missing of ["calls7d", "unpricedCalls7d"]) {
      const { dir, cache, file, stored } = cachedHarness();
      const { [missing]: _gone, ...without } = stored();
      expect(Object.keys(without)).not.toContain(missing);
      writeFileSync(file, JSON.stringify(without));
      // The digest still matches: only the missing count makes it stale.
      expect(cache.peek(HRN, dir)).toEqual({ rollup: null, staleCachedAt: iso(NOW) });
      const again = cache.get(HRN, dir, NOW + HOUR);
      expect([again.cachedAt, again.calls7d, again.unpricedCalls7d]).toEqual([
        iso(NOW + HOUR),
        2,
        1,
      ]);
      expect(again.digest).toBe(without["digest"] as string);
      expect(stored()[missing]).toBe(again[missing as "calls7d"]);
      rmSync(join(root, "h"), { recursive: true, force: true });
      rmSync(join(root, "hangar"), { recursive: true, force: true });
    }
  });
});
