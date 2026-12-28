/**
 * Every pin path refuses the same runs because there is one of them. A new caller
 * of `setBaseline` skips the refusal without a word, so this reads the tree and
 * holds the list.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { Glob } from "bun";
import { isTestOnly } from "../../../scripts/test-only";

const ROOT = join(import.meta.dir, "..", "..", "..");

test("no non-test code outside eval-report writes a pin, one clears it, and four known paths pin a run", () => {
  const setters: string[] = [];
  const clearers: string[] = [];
  const writers: string[] = [];
  const pinners: string[] = [];
  let scanned = 0;
  for (const raw of new Glob("{packages,apps}/*/src/**/*.ts").scanSync({ cwd: ROOT })) {
    // The scan answers in the platform's separator; the list below is not.
    const rel = raw.split(sep).join("/");
    if (rel.endsWith(".test.ts") || rel.endsWith(".d.ts") || isTestOnly(rel)) continue;
    scanned += 1;
    const text = readFileSync(join(ROOT, rel), "utf8");
    // Every change of baselines.json goes through the one function that compares first.
    if (text.includes("changeBaselines(")) writers.push(rel);
    if (rel.startsWith("packages/eval-report/")) continue;
    if (text.includes("clearBaseline(")) clearers.push(rel);
    if (text.includes("setBaseline(")) setters.push(rel);
    if (text.includes("pinRun(")) pinners.push(rel);
  }
  expect(scanned).toBeGreaterThan(100);
  expect(setters).toEqual([]);
  expect(writers).toEqual(["packages/eval-report/src/history.ts"]);
  expect(clearers).toEqual(["packages/tool-evalops/src/lib/pin.ts"]);
  expect(pinners.sort()).toEqual([
    "apps/cli/src/index.ts",
    "packages/eval-ops/src/eval-history.ts",
    "packages/hangar-server/src/actions.ts",
    "packages/tool-evalops/src/lib/pin.ts",
  ]);
}, 20_000); // reads every package's source
