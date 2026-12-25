/** What Home's read model of a long work log keeps: the newest items, counted by their state. */
import { describe, expect, test } from "bun:test";
import type { ResumeItem } from "@crewhaus/control-records";
import { WORK_MODEL_MAX, WORK_PROJECTION, type WorkModelState } from "./work";

const id = (i: number): string => `wi_${i.toString().padStart(26, "0")}`;

function fold(rows: readonly object[]): WorkModelState {
  let state = WORK_PROJECTION.empty();
  for (const record of rows) {
    state = WORK_PROJECTION.fold(
      state,
      { kind: "line", record } as unknown as ResumeItem,
      {
        name: "work",
      } as never,
    );
  }
  return state;
}
const opened = (i: number) => ({ id: id(i), event: "opened", state: "open" });

describe("the work model past its limit", () => {
  test("lets go of its oldest items, their count too, and says so", () => {
    const rows = Array.from({ length: WORK_MODEL_MAX }, (_, i) => opened(i));
    const closed = { id: id(0), event: "closed", state: "closed" };
    const full = fold([...rows, closed]);
    expect(full.counts).toEqual({ proposed: 0, open: WORK_MODEL_MAX - 1, closed: 1 });
    expect(full.truncated).toBeUndefined();
    const past = fold([...rows, closed, opened(WORK_MODEL_MAX), opened(WORK_MODEL_MAX + 1)]);
    expect(past.counts).toEqual({ proposed: 0, open: WORK_MODEL_MAX, closed: 0 });
    expect(past.truncated).toBe(true);
    const kept = Object.keys(past.states);
    expect([kept.length, kept[0], kept.at(-1)]).toEqual([
      WORK_MODEL_MAX,
      id(2),
      id(WORK_MODEL_MAX + 1),
    ]);
    // A line of an item it let go of is no anomaly.
    expect(fold([...rows, opened(WORK_MODEL_MAX), closed]).anomalies).toBe(0);
  });

  test("lists its items once for as many as it keeps", () => {
    const list = Object.keys;
    let listed = 0;
    Object.keys = (of: object) => {
      const ids = list(of);
      if (ids.length >= WORK_MODEL_MAX) listed += ids.length;
      return ids;
    };
    try {
      fold(Array.from({ length: 3 * WORK_MODEL_MAX }, (_, i) => opened(i)));
    } finally {
      Object.keys = list;
    }
    expect(listed).toBeLessThanOrEqual(4 * WORK_MODEL_MAX);
  });
});
