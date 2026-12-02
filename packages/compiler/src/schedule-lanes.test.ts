/**
 * `schedule:` (#514): the object form compiles to the bytes it always did, and
 * the list form lowers to `scheduleLanes`, sorted by name, with no control-plane
 * id in anything it compiles to.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseSpec } from "@crewhaus/spec";
import { CORPUS_TODAY, corpusFileDigests } from "./__fixtures__/delta-090/regenerate";
import { compile, lower } from "./index";
import {
  SCHEDULE_CATCHUP_CORPUS,
  SCHEDULE_LANES_CORPUS,
  SCHEDULE_OBJECT_CORPUS,
} from "./schedule-corpus";
import { CONTROL_PLANE_ID_RE, compiledExits, exitHits } from "./sentinel";

function digestsOf(name: string): Record<string, Record<string, string>> {
  return JSON.parse(
    readFileSync(new URL(`./__fixtures__/delta-090/${name}`, import.meta.url), "utf8"),
  ) as Record<string, Record<string, string>>;
}

describe("the object form", () => {
  const pinned = digestsOf("schedule-object.digests.json");

  test("the digest file covers exactly the six specs", () => {
    expect(Object.keys(pinned).sort()).toEqual(Object.keys(SCHEDULE_OBJECT_CORPUS).sort());
    expect(Object.keys(pinned).length).toBe(6);
  });

  for (const [name, yaml] of Object.entries(SCHEDULE_OBJECT_CORPUS)) {
    test(`${name}: every file matches its digest`, () => {
      expect(
        corpusFileDigests(yaml),
        "the object form's compiled bytes moved: the list form reached a spec that does not use it",
      ).toEqual(pinned[name] as Record<string, string>);
    });

    test(`${name}: lowers to schedule and no scheduleLanes key`, () => {
      const ir = lower(parseSpec(yaml), { today: CORPUS_TODAY }) as unknown as Record<
        string,
        unknown
      >;
      expect(ir["schedule"]).toBeDefined();
      expect("scheduleLanes" in ir).toBe(false);
    });
  }
});

describe("the list form", () => {
  const present = digestsOf("schedule-lanes.present.digests.json");

  test("the present golden covers exactly the three shapes", () => {
    expect(Object.keys(present).sort()).toEqual(["batch-lanes", "channel-lanes", "managed-lanes"]);
    expect(Object.keys(SCHEDULE_LANES_CORPUS).sort()).toEqual(Object.keys(present).sort());
  });

  for (const [name, yaml] of Object.entries(SCHEDULE_LANES_CORPUS)) {
    test(`${name}: lowers to scheduleLanes sorted by name, and no schedule key`, () => {
      const ir = lower(parseSpec(yaml), { today: CORPUS_TODAY }) as unknown as Record<
        string,
        unknown
      >;
      expect("schedule" in ir).toBe(false);
      expect(ir["scheduleLanes"]).toEqual([
        { name: "discovery", kind: "interval", everyMs: 7_200_000 },
        {
          name: "weekly-report",
          kind: "cron",
          cron: "0 17 * * 5",
          timezone: "Europe/Berlin",
          jitterMs: 60_000,
          instructions: 'Write the "weekly" report: `totals` for ${x}\nthen stop.',
        },
      ]);
    });

    test(`${name}: --emit-ir writes each lane's keys in order`, () => {
      const emitIr = compiledExits(yaml).find((e) => e.exit === "emit-ir")?.text ?? "";
      const lanes = (JSON.parse(emitIr) as { scheduleLanes: Array<Record<string, unknown>> })
        .scheduleLanes;
      expect(lanes.map((lane) => Object.keys(lane))).toEqual([
        ["name", "kind", "everyMs"],
        ["name", "kind", "cron", "timezone", "jitterMs", "instructions"],
      ]);
      // The serialized text, not just the parsed object: discovery comes first.
      const discovery = emitIr.indexOf('"name": "discovery"');
      const weekly = emitIr.indexOf('"name": "weekly-report"');
      expect(discovery).toBeGreaterThan(-1);
      expect(weekly).toBeGreaterThan(discovery);
    });

    test(`${name}: every file matches the present golden`, () => {
      expect(corpusFileDigests(yaml)).toEqual(present[name] as Record<string, string>);
    });

    test(`${name}: no control-plane id reaches any compile exit`, () => {
      expect(exitHits(yaml, CONTROL_PLANE_ID_RE).map((e) => e.exit)).toEqual([]);
    });
  }

  test("the lane order in the spec does not change the IR", () => {
    const yaml = SCHEDULE_LANES_CORPUS["channel-lanes"] as string;
    const [head, lanes] = yaml.split("schedule:\n") as [string, string];
    const items = lanes.split(/(?=^ {2}- )/m);
    const swapped = `${head}schedule:\n${[...items].reverse().join("")}`;
    expect(swapped).not.toBe(yaml);
    const a = lower(parseSpec(yaml), { today: CORPUS_TODAY }) as unknown as Record<string, unknown>;
    const b = lower(parseSpec(swapped), { today: CORPUS_TODAY }) as unknown as Record<
      string,
      unknown
    >;
    expect(JSON.stringify(b["scheduleLanes"])).toBe(JSON.stringify(a["scheduleLanes"]));
  });
});

describe("catch_up", () => {
  const present = digestsOf("schedule-catchup.present.digests.json");

  test("the present golden covers both forms on the three shapes", () => {
    expect(Object.keys(present).sort()).toEqual(Object.keys(SCHEDULE_CATCHUP_CORPUS).sort());
    expect(Object.keys(present).length).toBe(6);
  });

  for (const [name, yaml] of Object.entries(SCHEDULE_CATCHUP_CORPUS)) {
    test(`${name}: every file matches its digest`, () => {
      expect(corpusFileDigests(yaml)).toEqual(present[name] as Record<string, string>);
    });
  }

  test("the object form lowers catchUp after jitterMs and before instructions", () => {
    const ir = lower(parseSpec(SCHEDULE_CATCHUP_CORPUS["channel-catchup-object"] as string), {
      today: CORPUS_TODAY,
    }) as unknown as { schedule: Record<string, unknown> };
    expect(Object.keys(ir.schedule)).toEqual([
      "kind",
      "cron",
      "timezone",
      "jitterMs",
      "catchUp",
      "instructions",
    ]);
    expect(ir.schedule["catchUp"]).toBe("once");
  });

  test("each lane lowers its own catchUp", () => {
    const ir = lower(parseSpec(SCHEDULE_CATCHUP_CORPUS["managed-catchup-lanes"] as string), {
      today: CORPUS_TODAY,
    }) as unknown as { scheduleLanes: Array<Record<string, unknown>> };
    expect(ir.scheduleLanes).toEqual([
      { name: "digest", kind: "cron", cron: "0 14 * * *", catchUp: "once" },
      { name: "sweep", kind: "interval", everyMs: 21_600_000, catchUp: "skip" },
    ]);
  });

  test("the daemon carries catchUp in the wake literal and reads its last tick only when declared", () => {
    for (const shape of ["channel", "managed", "batch"]) {
      const files = compile(SCHEDULE_CATCHUP_CORPUS[`${shape}-catchup-object`] as string, {
        today: CORPUS_TODAY,
      }).files;
      const text = files.map((f) => f.content).join("\n");
      expect([shape, text.includes('"catchUp":"once"')]).toEqual([shape, true]);
      expect([shape, text.includes('lastWakeAt: () => __control.lastTickAt("schedule"),')]).toEqual(
        [shape, true],
      );
      const plain = compile(SCHEDULE_OBJECT_CORPUS[`${shape}-cron`] as string, {
        today: CORPUS_TODAY,
      }).files;
      const plainText = plain.map((f) => f.content).join("\n");
      expect([shape, plainText.includes("lastWakeAt")]).toEqual([shape, false]);
      expect([shape, plainText.includes("catchUp")]).toEqual([shape, false]);
    }
  });

  test("catch_up takes once or skip, on the object and on a lane", () => {
    const base = SCHEDULE_OBJECT_CORPUS["channel-interval"] as string;
    expect(() => parseSpec(`${base}  catch_up: always\n`)).toThrow("catch_up");
    expect(() => parseSpec(`${base}  catch_up: skip\n`)).not.toThrow();
    const lanes = SCHEDULE_CATCHUP_CORPUS["batch-catchup-lanes"] as string;
    expect(() => parseSpec(lanes.replace("catch_up: skip", "catch_up: later"))).toThrow("catch_up");
  });
});
