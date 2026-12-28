/** What the inbox's read models keep of a long record: the newest, listed once for many lines. */
import { describe, expect, test } from "bun:test";
import { NOW, iso } from "./__test__/fleet";
import { foldRunLine } from "./adapters/runs";
import { emptyModel } from "./fold";
import { foldActionLine } from "./overlays";
import { OVERLAYS_KEPT, RUNS_KEPT } from "./types";

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
/** Ids in order, in the form a run's and an item's have. */
const id = (kind: string, i: number): string => {
  let tail = "";
  for (let k = 0, v = i; k < 8; k += 1, v = Math.floor(v / 32)) tail = ALPHABET[v % 32] + tail;
  return `${kind}_01m9d71tf97bs80000${tail}`;
};

/** How many ids `Object.keys` answered for `map` while `run` ran. */
function listed(map: object, run: () => void): number {
  const list = Object.keys;
  let count = 0;
  Object.keys = (of: object) => {
    const ids = list(of);
    if (of === map) count += ids.length;
    return ids;
  };
  try {
    run();
  } finally {
    Object.keys = list;
  }
  return count;
}

describe("a model past its limit", () => {
  test("keeps the newest runs, and lists them once for as many as it keeps", () => {
    const model = emptyModel();
    const lines = 4 * RUNS_KEPT;
    const count = listed(model.runs, () => {
      for (let i = 0; i < lines; i += 1) {
        foldRunLine(model, { id: id("run", i), state: "running", at: iso(NOW + i) });
      }
    });
    const ids = Array.from({ length: RUNS_KEPT }, (_, i) => id("run", lines - RUNS_KEPT + i));
    expect(Object.keys(model.runs)).toEqual(ids);
    expect(model.runsTruncated).toBe(true);
    expect(count).toBeLessThanOrEqual(lines + RUNS_KEPT);
    // A run it keeps is changed in its place.
    foldRunLine(model, { id: ids[3], state: "failed", at: iso(NOW + lines) });
    expect(Object.keys(model.runs)).toEqual(ids);
    expect(model.runs[ids[3] as string]?.state).toBe("failed");
  });

  test("keeps the newest items people acted on, listed as seldom", () => {
    const model = emptyModel();
    const lines = 3 * OVERLAYS_KEPT;
    const count = listed(model.overlays, () => {
      for (let i = 0; i < lines; i += 1) {
        foldActionLine(model, {
          id: id("att", i),
          event: "resolved",
          state: "resolved",
          at: iso(NOW + i),
          evidenceRev: "0123456789abcdef",
        });
      }
    });
    expect(Object.keys(model.overlays)).toEqual(
      Array.from({ length: OVERLAYS_KEPT }, (_, i) => id("att", lines - OVERLAYS_KEPT + i)),
    );
    expect(count).toBeLessThanOrEqual(lines + OVERLAYS_KEPT);
  });
});
