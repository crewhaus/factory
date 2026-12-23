import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  EVENT_ID_RE,
  EVENT_TAXONOMY,
  RUN_STREAM_VIEWS,
  SEALED_CURSOR_RE,
  TRACE_KIND_SENSITIVITY,
  audienceOf,
  encodeCursor,
  eventIdFromDigest,
  eventIdKey,
  isStreamCursor,
  moreSensitive,
  sensitivityOf,
} from "./index.js";
import { SCHEMAS } from "./schemas/index.js";

const INPUTS = {
  scope: "hrn_0123456789abcdef",
  source: ".crewhaus/run/control/runs",
  segment: 1,
  offset: 128,
  lineDigest: "0123456789abcdef",
} as const;

const idOf = (key: string) =>
  eventIdFromDigest(new Uint8Array(createHash("sha256").update(key).digest()));

describe("event ids", () => {
  test("an id from a digest is evt_ and 26 base32 characters", () => {
    const id = idOf(eventIdKey(INPUTS));
    expect(EVENT_ID_RE.test(id)).toBe(true);
    expect(id.length).toBe(30);
    expect(() => eventIdFromDigest(new Uint8Array(16))).toThrow(RangeError);
  });

  test("the key changes with each of its five inputs", () => {
    const base = eventIdKey(INPUTS);
    const changed = [
      { ...INPUTS, scope: "home" },
      { ...INPUTS, source: ".crewhaus/run/control/decisions" },
      { ...INPUTS, segment: 2 },
      { ...INPUTS, offset: 129 },
      { ...INPUTS, lineDigest: "fedcba9876543210" },
    ].map(eventIdKey);
    expect(new Set([base, ...changed]).size).toBe(6);
    expect(base.startsWith("crewhaus.eid.v1\n")).toBe(true);
  });

  test("an envelope's eid must be an event id; a frame id may be sealed or plain", () => {
    const envelope = SCHEMAS["eventEnvelope"] as unknown as {
      safeParse(v: unknown): { success: boolean };
    };
    const plain = encodeCursor({ v: 1, kind: "fleet", epoch: 1, seq: 1 });
    const base = {
      v: 1,
      id: plain,
      type: "run.started",
      at: "2026-11-14T00:00:00.000Z",
      ingestedAt: "2026-11-14T00:00:00.000Z",
      sensitivity: "internal",
    };
    expect(envelope.safeParse({ ...base, eid: idOf("x") }).success).toBe(true);
    expect(envelope.safeParse({ ...base, eid: "evt_short" }).success).toBe(false);
    const sealed = `vc1_${"a".repeat(80)}`;
    expect(SEALED_CURSOR_RE.test(sealed)).toBe(true);
    expect(isStreamCursor(sealed)).toBe(true);
    expect(isStreamCursor(plain)).toBe(true);
    expect(isStreamCursor("vc1_short")).toBe(false);
    expect(envelope.safeParse({ ...base, id: sealed }).success).toBe(true);
    expect(envelope.safeParse({ ...base, id: "nope" }).success).toBe(false);
  });
});

/** The trace bus's types, beside this package in the repo (absent in a copy of this package). */
const TRACE_TYPES = join(import.meta.dir, "..", "..", "trace-event-bus", "src", "types.ts");

/** The `kind` literal of each member of the `TraceEvent` union, read from its source. */
function traceKindsInSource(): string[] {
  const text = readFileSync(TRACE_TYPES, "utf8");
  const start = text.indexOf("export type TraceEvent =");
  if (start === -1) throw new Error("no TraceEvent union");
  const union = text.slice(start, text.indexOf(";", start));
  const members = [...union.matchAll(/\|\s*(\w+)/g)].map((m) => m[1] as string);
  const kinds: string[] = [];
  for (const member of members) {
    const decl = new RegExp(`export (?:type|interface) ${member}\\b[\\s\\S]*?kind: "([a-z_0-9]+)"`);
    const found = decl.exec(text);
    if (found === null) throw new Error(`no kind for ${member}`);
    kinds.push(found[1] as string);
  }
  return kinds;
}

describe("sensitivity per event type and per trace kind", () => {
  test.skipIf(!existsSync(TRACE_TYPES))(
    "the table lists exactly the TraceEvent union's kinds",
    () => {
      const kinds = traceKindsInSource();
      // The union's own count: a docblock mentioning a kind is not a member.
      expect(kinds.length).toBe(48);
      expect(new Set(kinds).size).toBe(48);
      expect(Object.keys(TRACE_KIND_SENSITIVITY).sort()).toEqual([...kinds].sort());
      // A kind the source does not declare is not in the table.
      expect([...kinds, "fake_kind"].sort()).not.toEqual(
        Object.keys(TRACE_KIND_SENSITIVITY).sort(),
      );
    },
  );

  test("a kind with free text is restricted; an unlisted or ungrammatical kind is restricted", () => {
    for (const kind of ["run_failed", "handoff", "judge_verdict"]) {
      expect(sensitivityOf("run.trace", kind)).toBe("restricted");
    }
    expect(sensitivityOf("run.trace", "tool_call_start")).toBe("internal");
    expect(sensitivityOf("run.trace", "not_a_kind")).toBe("restricted");
    expect(sensitivityOf("run.trace", "rm -rf now")).toBe("restricted");
    expect(sensitivityOf("run.trace", undefined)).toBe("restricted");
    expect(sensitivityOf("run.trace", "constructor")).toBe("restricted");
    expect(sensitivityOf("run.started")).toBe(EVENT_TAXONOMY["run.started"].sensitivity);
    expect(moreSensitive("internal", "people")).toBe("people");
    expect(moreSensitive("restricted", "internal")).toBe("restricted");
  });

  test("the plugin and connection families are for home.read holders; the run and project families need no more", () => {
    expect(audienceOf("connection.added")).toBe("home.read");
    expect(audienceOf("connection.synced")).toBe("home.read");
    expect(audienceOf("project.discovered")).toBeUndefined();
    expect(audienceOf("plugin.granted")).toBe("home.read");
    expect(audienceOf("plugin.installed")).toBe("home.read");
    expect(audienceOf("run.started")).toBeUndefined();
  });

  test("a run's stream has a lifecycle and a trace view", () => {
    expect(RUN_STREAM_VIEWS.map((v) => [v.name, v.permission, [...v.hides]])).toEqual([
      ["lifecycle", "h.read", ["restricted"]],
      ["trace", "h.read.content", []],
    ]);
    const query = SCHEMAS["runStreamQuery"] as unknown as {
      safeParse(v: unknown): { success: boolean };
    };
    expect(query.safeParse({ view: "lifecycle" }).success).toBe(true);
    expect(query.safeParse({ view: "nope" }).success).toBe(false);
  });
});
