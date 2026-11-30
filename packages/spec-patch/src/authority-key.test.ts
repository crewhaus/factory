/**
 * `permissions.authority` and `permissions.decisions` (#514, #517): what a harness may do
 * without asking, and what happens when nobody answers in time, are the owner's decisions.
 * The optimizer is refused both on every shape that has `permissions:`, as a leaf and as a
 * block patch, and the spec editor treats both as a security surface.
 */
import { describe, expect, test } from "bun:test";
import { type Spec, parseSpec } from "@crewhaus/spec";
import {
  DELTA_090_KEYS,
  HUMAN_OWNED_PATHS,
  OPTIMIZER_REFUSED_LEAVES,
  SECURITY_SURFACES,
  surfaceFor,
  validatePatch,
} from "./index";

const SPEC = `name: authority-fixture
target: cli
agent:
  model: claude-opus-4-7
  instructions: Help.
tools: [read, bash]
permissions:
  mode: default
  authority:
    preset: prepare
    classes:
      draft:
        commands: [bun test]
  decisions:
    deadline: 24h
    if_unanswered: continue-independent
`;

function refusal(spec: Spec, path: string[], value: unknown) {
  try {
    validatePatch(spec, { target: spec.target, path, op: "replace", value });
  } catch (err) {
    return (err as Error).message;
  }
  return "";
}

for (const key of ["authority", "decisions"] as const) {
  const dotted = `permissions.${key}`;
  const row = DELTA_090_KEYS.find((k) => k.pattern.join(".") === dotted);
  describe(`the ${dotted} owner row`, () => {
    test("is refused, human-owned and a security surface", () => {
      expect(row).toMatchObject({ pattern: ["permissions", key], refused: true, security: true });
      expect(row?.reason).toContain("owner's decision");
      const named = (rows: ReadonlyArray<ReadonlyArray<string>>): number =>
        rows.filter((pattern) => pattern.join(".") === dotted).length;
      expect(named(OPTIMIZER_REFUSED_LEAVES)).toBe(1);
      expect(named(HUMAN_OWNED_PATHS.map((r) => r.pattern))).toBe(1);
      expect(named(SECURITY_SURFACES.map((r) => r.prefix))).toBe(1);
      expect(surfaceFor(["permissions", key, "preset"])).toBeDefined();
    });

    test("the optimizer is refused a leaf, the block, and the whole of permissions", () => {
      const spec = parseSpec(SPEC);
      const leaf =
        key === "authority"
          ? refusal(spec, ["permissions", "authority", "preset"], "operate")
          : refusal(spec, ["permissions", "decisions", "if_unanswered"], "deny");
      expect(leaf).toContain(row?.reason as string);
      expect(refusal(spec, ["permissions", key], {})).toContain(row?.reason as string);
      for (const target of ["cli", "channel", "managed", "workflow"] as const) {
        expect(
          refusal({ ...spec, target } as Spec, ["permissions"], { mode: "default" }),
        ).toContain("is not listed in OPTIMIZABLE_PATHS");
      }
    });
  });
}
