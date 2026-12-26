import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { z } from "zod";
import {
  type DecisionRecordView,
  RUN_SENSITIVITY_FIELDS,
  RUN_SERVED_FIELDS,
  RUN_SERVED_SUBFIELDS,
  RUN_START_FIELDS,
  effectiveRunState,
  runSensitivityOf,
} from "./index.js";
import { SCHEMAS } from "./schemas/index.js";

const NOW = Date.parse("2026-11-07T12:00:00.000Z");
const RECORD: DecisionRecordView = {
  id: "appr_0123456789abcdef",
  createdAt: "2026-11-01T00:00:00.000Z",
};
const EXPIRED: DecisionRecordView = { ...RECORD, expiresAt: "2026-11-07T11:00:00.000Z" };

describe("effectiveRunState", () => {
  test("a stored state stands, not computed", () => {
    expect(effectiveRunState({ state: "running" }, { now: NOW })).toEqual({
      state: "running",
      computed: false,
    });
    expect(
      effectiveRunState({ state: "failed", failureClass: "tool_error" }, { now: NOW }),
    ).toEqual({ state: "failed", failureClass: "tool_error", computed: false });
  });

  test("a terminal row ignores an expired decision and a continuation", () => {
    expect(
      effectiveRunState(
        { state: "succeeded" },
        {
          decision: EXPIRED,
          continuation: { id: "run_b", state: "failed" },
          now: NOW,
        },
      ),
    ).toEqual({ state: "succeeded", computed: false });
  });

  test("a waiting run takes its continuation's terminal state and names it", () => {
    expect(
      effectiveRunState(
        { state: "waiting-for-approval" },
        { continuation: { id: "run_b", state: "failed", failureClass: "x" }, now: NOW },
      ),
    ).toEqual({ state: "failed", failureClass: "x", continuedIn: "run_b", computed: true });
    expect(
      effectiveRunState(
        { state: "waiting-for-approval" },
        { continuation: { id: "run_b", state: "succeeded" }, now: NOW },
      ),
    ).toEqual({ state: "succeeded", continuedIn: "run_b", computed: true });
  });

  test("while the continuation goes on, it reads as it is and names it", () => {
    expect(
      effectiveRunState(
        { state: "waiting-for-approval" },
        { continuation: { id: "run_b", state: "running" }, now: NOW },
      ),
    ).toEqual({ state: "waiting-for-approval", continuedIn: "run_b", computed: false });
  });

  test("a continuation outranks an expired decision: the grant was spent", () => {
    expect(
      effectiveRunState(
        { state: "waiting-for-approval" },
        {
          decision: EXPIRED,
          continuation: { id: "run_b", state: "succeeded" },
          now: NOW,
        },
      ).state,
    ).toBe("succeeded");
  });

  test("an effectively expired decision reads failed, approval_expired, computed", () => {
    expect(
      effectiveRunState({ state: "waiting-for-approval" }, { decision: EXPIRED, now: NOW }),
    ).toEqual({ state: "failed", failureClass: "approval_expired", computed: true });
  });

  test("a live decision, or one past due with a fallback, keeps it waiting", () => {
    expect(
      effectiveRunState({ state: "waiting-for-approval" }, { decision: RECORD, now: NOW }).state,
    ).toBe("waiting-for-approval");
    expect(
      effectiveRunState(
        { state: "waiting-for-approval" },
        { decision: { ...EXPIRED, ifUnanswered: "deny" }, now: NOW },
      ).state,
    ).toBe("waiting-for-approval");
  });

  test("only a parked run is computed from its decision", () => {
    expect(effectiveRunState({ state: "running" }, { decision: EXPIRED, now: NOW }).state).toBe(
      "running",
    );
  });

  test("a stored continuedIn is kept", () => {
    expect(
      effectiveRunState({ state: "succeeded", continuedIn: "run_b" }, { now: NOW }).continuedIn,
    ).toBe("run_b");
  });

  test("a record that cannot be read fails closed", () => {
    for (const bad of [null, {}, { state: "nope" }, { state: 7 }]) {
      expect(effectiveRunState(bad as never, { now: NOW })).toEqual({
        state: "failed",
        failureClass: "unreadable_run_record",
        computed: true,
      });
    }
    expect(effectiveRunState({ state: "waiting-for-approval" }, null as never).computed).toBe(
      false,
    );
  });
});

describe("a run's sensitivity marks and served fields", () => {
  const shapeOf = (id: string): Record<string, unknown> =>
    (SCHEMAS[id] as unknown as z.AnyZodObject).shape;

  test("the served fields are the run schema's keys but the marks", () => {
    const marks = Object.keys(RUN_SENSITIVITY_FIELDS);
    expect(marks).toEqual(["peopleProjection", "restrictedEvidence"]);
    const keys = Object.keys(shapeOf("run"));
    for (const mark of marks) expect(keys).toContain(mark);
    expect([...RUN_SERVED_FIELDS].sort()).toEqual(keys.filter((k) => !marks.includes(k)).sort());
    for (const bookkeeping of ["byCredential", "bySession", "claim", "gen", "repaired"]) {
      expect(RUN_SERVED_FIELDS).not.toContain(bookkeeping);
    }
    for (const field of RUN_START_FIELDS) expect(RUN_SERVED_FIELDS).toContain(field);
  });

  test("the open objects' served fields are their schema's keys", () => {
    expect([...RUN_SERVED_SUBFIELDS.trigger].sort()).toEqual(
      Object.keys(shapeOf("trigger")).sort(),
    );
    expect([...RUN_SERVED_SUBFIELDS["trigger.source"]].sort()).toEqual(
      Object.keys(shapeOf("triggerSource")).sort(),
    );
    expect([...RUN_SERVED_SUBFIELDS["trigger.catchUp"]]).toEqual(
      Object.keys(
        (shapeOf("trigger")["catchUp"] as unknown as { unwrap(): { shape: object } }).unwrap()
          .shape,
      ),
    );
    expect([...RUN_SERVED_SUBFIELDS.cost].sort()).toEqual(Object.keys(shapeOf("runCost")).sort());
    expect([...RUN_SERVED_SUBFIELDS.cause].sort()).toEqual(Object.keys(shapeOf("runCause")).sort());
  });

  test("the most sensitive mark wins; no mark is internal", () => {
    expect(runSensitivityOf([{ id: "r" }])).toBe("internal");
    expect(runSensitivityOf([{ restrictedEvidence: ["home/harness/x"] }])).toBe("restricted");
    expect(
      runSensitivityOf([{ restrictedEvidence: ["a"] }, { peopleProjection: ["home/person/p"] }]),
    ).toBe("people");
  });

  test("runSensitivityOf reads a row only through RUN_SENSITIVITY_FIELDS", () => {
    const read: string[] = [];
    const watched = (row: Record<string, unknown>) =>
      new Proxy(row, {
        get(target, key, receiver) {
          if (typeof key === "string") read.push(key);
          return Reflect.get(target, key, receiver);
        },
      });
    runSensitivityOf([watched({ id: "r", note: "x" }), watched({ peopleProjection: ["p"] })]);
    expect(read.length).toBeGreaterThan(0);
    for (const key of read) expect(Object.keys(RUN_SENSITIVITY_FIELDS)).toContain(key);
  });

  // Home's packages sit beside this one in the repo; a copy of this package alone has none.
  const HOME_SOURCES = join(import.meta.dir, "..", "..", "hangar-server", "src");
  test.skipIf(!existsSync(HOME_SOURCES))(
    "no Home code outside the contract reads a mark field by its name",
    () => {
      const root = join(import.meta.dir, "..", "..");
      const files: string[] = [];
      const walk = (dir: string): void => {
        for (const name of readdirSync(dir)) {
          const path = join(dir, name);
          if (statSync(path).isDirectory()) {
            if (name !== "__test__" && name !== "node_modules") walk(path);
          } else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) files.push(path);
        }
      };
      for (const pkg of ["hangar-server", "control-service"]) walk(join(root, pkg, "src"));
      const hits: string[] = [];
      for (const file of files) {
        const text = readFileSync(file, "utf8");
        for (const mark of Object.keys(RUN_SENSITIVITY_FIELDS)) {
          if (text.includes(`["${mark}"]`) || text.includes(`.${mark}`))
            hits.push(`${file}:${mark}`);
        }
      }
      // The scan read both packages' sources: a scan of nothing would pass.
      expect(files.length).toBeGreaterThan(100);
      expect(hits).toEqual([]);
    },
  );
});
