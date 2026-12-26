/**
 * The Quality area's contract: what a change may be proposed from, and that the rows taken
 * from a harness's files name every field they may hold.
 */
import { describe, expect, test } from "bun:test";
import { ALL_EXAMPLES } from "../__test__/schema-examples.js";
import { OPERATIONS } from "../index.js";
import { SCHEMAS } from "../schemas/index.js";

describe("what a change is proposed from", () => {
  const takes = (from: string) =>
    SCHEMAS["qualityChangeCreate"]?.safeParse({ source: "manual", from })?.success;

  test.each([
    "opt_ab12",
    "proposed.yaml",
    "eval/graders.yaml",
    "a/b.yml",
    "a..b.yaml",
    ".crewhaus/distilled/graders.yaml",
  ])("%p is taken", (from) => {
    expect(takes(from)).toBe(true);
  });

  test.each([
    "config/.env.production",
    "notes.txt",
    ".env",
    "x.env",
    ".env.yaml",
    "a/.env.yaml",
    "prod.env/x.yaml",
    "prod.ENV/x.yaml",
    ".crewhaus/x.yaml",
    ".crewhaus/distilled/spec.yaml",
    ".crewhaus/distilled/graders.yml",
    "./.crewhaus/distilled/graders.yaml",
    ".crewhaus//distilled/graders.yaml",
    "a/../b.yaml",
    "/etc/x.yaml",
    "a//b.yaml",
    ".yaml",
    "-x.yaml",
    "a\\b.yaml",
    "a.yaml\n",
    `${"a".repeat(252)}.yaml`,
  ])("%p is refused", (from) => {
    expect(takes(from)).toBe(false);
  });

  test("a path is taken up to 256 characters", () => {
    expect(takes(`${"a".repeat(251)}.yaml`)).toBe(true);
  });
});

describe("rows taken from a harness's files", () => {
  const example = (id: "qualityAgreement" | "qualityHoldoutUses") =>
    ALL_EXAMPLES[id] as Record<string, unknown>;

  test("an agreement report names every field it may hold, its counts too", () => {
    const answer = example("qualityAgreement");
    const report = answer["report"] as Record<string, unknown>;
    const parses = (next: Record<string, unknown>) =>
      SCHEMAS["qualityAgreement"]?.safeParse({ ...answer, report: next })?.success;
    expect(parses(report)).toBe(true);
    expect(parses({ ...report, extra: 1 })).toBe(false);
    for (const nested of ["errors", "scoreMae", "agreementInterval"]) {
      expect(parses({ ...report, [nested]: { ...(report[nested] as object), extra: 1 } })).toBe(
        false,
      );
    }
    expect(SCHEMAS["qualityAgreement"]?.safeParse({ ...answer, report: null })?.success).toBe(true);
  });

  test("a held-out use names every field it may hold, and its version always", () => {
    const answer = example("qualityHoldoutUses");
    const use = (answer["uses"] as Record<string, unknown>[])[0] as Record<string, unknown>;
    const parses = (next: Record<string, unknown>) =>
      SCHEMAS["qualityHoldoutUses"]?.safeParse({ ...answer, uses: [next] })?.success;
    expect(parses(use)).toBe(true);
    expect(parses({ version: "v1" })).toBe(true);
    expect(parses({ ...use, extra: 1 })).toBe(false);
    expect(parses({ at: use["at"] })).toBe(false);
  });
});

test("a criteria preview says why it writes no receipt", () => {
  const row = OPERATIONS.find((op) => op.id === "quality.criteria.preview");
  expect(row?.noReceiptReason).toBe(
    "A preview compares the edited criteria in memory and writes nothing.",
  );
});
