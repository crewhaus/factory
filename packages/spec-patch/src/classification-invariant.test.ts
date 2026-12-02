/**
 * 0.6.0 plan §10.3 — the verdict table's CLOSING INVARIANT, as a test:
 * "every key introduced in §11.1 appears in exactly one row".
 *
 * The test does not trust a hand-written list of new keys. It walks the zod
 * `Spec` union (every one of the 14 shapes), enumerates every LEAF path under
 * the blocks the 0.6.0 spec delta touched (`models`, `model_pool`,
 * `temperature`, the judge gates, `evaluation.grader` / `on_fail` /
 * `allow_self_judge`, `budget`, `sub_agents`, `mcp_servers.*.tool_flags`, the
 * crew `routing.model`, `observability.slo`), and requires each leaf to be
 * classified EXACTLY ONCE — admitted by `isOptimizable` (the whitelist, with
 * its wildcard and structural rules) XOR matched by a `HUMAN_OWNED_PATHS`
 * row. A leaf that is neither is UNCLASSIFIED (the table drifted behind the
 * schema); a leaf that is both is CLAIMED TWICE (the table contradicts
 * itself). Either fails here, not in a user's optimize run.
 *
 * Anchors deliberately over-approximate the delta: pre-0.6.0 keys inside the
 * same blocks (`model_pool.policy`, `budget.usd`, `evaluation.grader.criteria`)
 * are classified too, which is exactly the 0.3.0 discipline — explicit
 * verdicts rather than the whitelist's default-deny.
 */
import { describe, expect, test } from "bun:test";
import { Spec } from "@crewhaus/spec";
import type { ZodTypeAny } from "zod";
import {
  DELTA_090_KEYS,
  OPTIMIZER_REFUSED_LEAVES,
  WILDCARD_SEGMENT,
  admitBlockPatch,
  humanOwnedReason,
  isOptimizable,
  leafReachable,
} from "./index";

type Path = ReadonlyArray<string>;

/** Unwrap the zod wrappers that carry no path segment of their own. */
function unwrap(schema: ZodTypeAny): ZodTypeAny {
  let cur: ZodTypeAny = schema;
  while (true) {
    const def = cur._def as {
      typeName?: string;
      innerType?: ZodTypeAny;
      schema?: ZodTypeAny;
      type?: ZodTypeAny;
    };
    switch (def.typeName) {
      case "ZodOptional":
      case "ZodNullable":
      case "ZodDefault":
      case "ZodCatch":
      case "ZodReadonly":
        cur = def.innerType as ZodTypeAny;
        continue;
      case "ZodBranded":
        cur = def.type as ZodTypeAny;
        continue;
      case "ZodEffects":
        cur = def.schema as ZodTypeAny;
        continue;
      case "ZodLazy":
        cur = (cur._def as { getter: () => ZodTypeAny }).getter();
        continue;
      case "ZodPipeline":
        cur = (cur._def as { in: ZodTypeAny }).in;
        continue;
      default:
        return cur;
    }
  }
}

/** Every leaf path of a schema, `"*"` standing for an array index or a record key. */
function leaves(schema: ZodTypeAny, prefix: Path, out: Set<string>, depth = 0): void {
  if (depth > 40) throw new Error(`schema recursion too deep at ${prefix.join(".")}`);
  const s = unwrap(schema);
  const def = s._def as {
    typeName: string;
    shape?: () => Record<string, ZodTypeAny>;
    type?: ZodTypeAny;
    valueType?: ZodTypeAny;
    options?: ZodTypeAny[] | Map<unknown, ZodTypeAny>;
    left?: ZodTypeAny;
    right?: ZodTypeAny;
    items?: ZodTypeAny[];
  };
  switch (def.typeName) {
    case "ZodObject": {
      const shape = (def.shape as () => Record<string, ZodTypeAny>)();
      for (const [key, child] of Object.entries(shape)) {
        leaves(child, [...prefix, key], out, depth + 1);
      }
      return;
    }
    case "ZodArray":
      leaves(def.type as ZodTypeAny, [...prefix, WILDCARD_SEGMENT], out, depth + 1);
      return;
    case "ZodRecord":
      leaves(def.valueType as ZodTypeAny, [...prefix, WILDCARD_SEGMENT], out, depth + 1);
      return;
    case "ZodTuple":
      for (const item of def.items ?? []) {
        leaves(item, [...prefix, WILDCARD_SEGMENT], out, depth + 1);
      }
      return;
    case "ZodUnion":
    case "ZodDiscriminatedUnion": {
      const options = def.options instanceof Map ? [...def.options.values()] : (def.options ?? []);
      // A union of a scalar and an object (e.g. `use: tag | { requires }`)
      // is a leaf AND a subtree — record both.
      for (const option of options) leaves(option, prefix, out, depth + 1);
      return;
    }
    case "ZodIntersection":
      leaves(def.left as ZodTypeAny, prefix, out, depth + 1);
      leaves(def.right as ZodTypeAny, prefix, out, depth + 1);
      return;
    default:
      if (prefix.length > 0) out.add(prefix.join(" "));
  }
}

/** A leaf is in the 0.6.0 delta when it sits under one of these anchors. */
const ANCHORS: ReadonlyArray<{ readonly at: "root" | "anywhere"; readonly segments: Path }> = [
  { at: "root", segments: ["models"] },
  { at: "anywhere", segments: ["model_pool"] },
  { at: "anywhere", segments: ["temperature"] },
  { at: "root", segments: ["steps", WILDCARD_SEGMENT, "judge"] },
  { at: "root", segments: ["nodes", WILDCARD_SEGMENT, "judge"] },
  { at: "root", segments: ["evaluation", "grader"] },
  { at: "root", segments: ["evaluation", "on_fail"] },
  { at: "root", segments: ["evaluation", "allow_self_judge"] },
  { at: "root", segments: ["budget"] },
  { at: "anywhere", segments: ["sub_agents"] },
  // §11.1 "graph nodes NEW": the pre-pool routing blocks land on `nodes.<n>`
  // (and `sub_agents.<n>`) in 0.6.0. Anchored ANYWHERE so the same verdict is
  // stated once for every positional host (`steps[i]`, `roles.<r>`) and for
  // `agent` — the `["nodes"]` / `["steps"]` / `["roles"]` whole-block entries
  // reached these by prefix until the structural rule named them.
  { at: "anywhere", segments: ["model_tiers"] },
  { at: "anywhere", segments: ["model_fallbacks"] },
  { at: "anywhere", segments: ["circuit_breaker"] },
  { at: "root", segments: ["mcp_servers", WILDCARD_SEGMENT, "tool_flags"] },
  { at: "root", segments: ["routing", "model"] },
  { at: "root", segments: ["observability", "slo"] },
];

function matchesAt(path: Path, segments: Path, start: number): boolean {
  if (start + segments.length > path.length) return false;
  return segments.every((seg, i) => seg === WILDCARD_SEGMENT || seg === path[start + i]);
}

function inDelta(path: Path): boolean {
  return ANCHORS.some((anchor) =>
    anchor.at === "root"
      ? matchesAt(path, anchor.segments, 0)
      : path.some((_, i) => matchesAt(path, anchor.segments, i)),
  );
}

/** Substitute a concrete key for every wildcard so the matcher sees a real patch path. */
function concrete(path: Path): string[] {
  return path.map((seg, i) => (seg === WILDCARD_SEGMENT ? `k${i}` : seg));
}

/**
 * A LEAF is optimizer-reachable when the optimizer can write it: either the
 * leaf path itself is admitted, or a whitelisted ANCESTOR block can be
 * replaced wholesale and the tail from that ancestor to the leaf crosses no
 * structural segment. The rule is spec-patch's own `leafReachable` (#514), the
 * one the whole-block gate runs, so the invariant and the gate are one
 * definition; here it takes the schema path with its wildcards made concrete.
 */
function reachable(target: Spec["target"], path: Path): boolean {
  return leafReachable(target, concrete(path));
}

function targetOf(shape: ZodTypeAny): Spec["target"] {
  const fields = (unwrap(shape)._def as { shape: () => Record<string, ZodTypeAny> }).shape();
  const literal = unwrap(fields["target"] as ZodTypeAny);
  return (literal._def as { value: Spec["target"] }).value;
}

describe("§10.3 closing invariant — every 0.6.0 spec leaf is classified exactly once", () => {
  const shapes = Spec.options as ReadonlyArray<ZodTypeAny>;

  test("the walk sees all 14 shapes and a healthy number of delta leaves", () => {
    expect(shapes.length).toBe(14);
    const all = new Set<string>();
    for (const shape of shapes) leaves(shape, [], all);
    const delta = [...all].map((k) => k.split(" ")).filter(inDelta);
    // The delta is large (every profile field on every host); a collapse here
    // means the walker stopped descending, which would make the invariant vacuous.
    expect(delta.length).toBeGreaterThan(300);
    const joined = new Set(delta.map((p) => p.join(".")));
    expect(joined.has("models.*.max_tokens")).toBe(true);
    expect(joined.has("agent.model_pool.rules.*.enabled")).toBe(true);
    expect(joined.has("steps.*.judge.escalate_to")).toBe(true);
    expect(joined.has("observability.slo.floor_block_rate")).toBe(true);
    expect(joined.has("nodes.*.circuit_breaker.failureThreshold")).toBe(true);
    expect(joined.has("nodes.*.model_tiers.fast")).toBe(true);
    expect(joined.has("nodes.*.model_fallbacks.*")).toBe(true);
  });

  for (const shape of shapes) {
    const target = targetOf(shape);
    test(`${target}: no delta leaf is unclassified, none is claimed twice`, () => {
      const all = new Set<string>();
      leaves(shape, [], all);
      const unclassified: string[] = [];
      const twice: string[] = [];
      for (const key of all) {
        const path = key.split(" ");
        if (!inDelta(path)) continue;
        const optimizable = reachable(target, path);
        const excluded = humanOwnedReason(concrete(path)) !== undefined;
        if (optimizable && excluded) twice.push(path.join("."));
        if (!optimizable && !excluded) unclassified.push(path.join("."));
      }
      expect(unclassified, "UNCLASSIFIED — add a whitelist entry or an exclusion row").toEqual([]);
      expect(twice, "CLAIMED TWICE — a whitelist entry and an exclusion row both match").toEqual(
        [],
      );
    });
  }

  test("the anchors are real: each names at least one leaf on some shape", () => {
    const all = new Set<string>();
    for (const shape of shapes) leaves(shape, [], all);
    const paths = [...all].map((k) => k.split(" "));
    for (const anchor of ANCHORS) {
      const hit = paths.some((path) =>
        anchor.at === "root"
          ? matchesAt(path, anchor.segments, 0)
          : path.some((_, i) => matchesAt(path, anchor.segments, i)),
      );
      expect(hit, `anchor [${anchor.segments.join(", ")}] names no leaf — stale`).toBe(true);
    }
  });
});

/**
 * 0.8.0 §9.2 — the same closing invariant for the `provability:` block, the
 * knob-by-knob exclusion made enforceable: every leaf under `provability.*`
 * (the bare shorthand string excepted — it IS the floor, and no entry admits
 * `["provability"]`) is admitted XOR excluded with a reason. The one
 * sanctioned "neither" is a whitelisted dial on a shape whose gate does not
 * run it — research's report gate never retries (`max_retries`), and crew
 * carries the block unwired — where the dial is deliberately absent rather
 * than human-owned.
 */
describe("§9.2 closing invariant — every provability leaf is classified exactly once", () => {
  const shapes = Spec.options as ReadonlyArray<ZodTypeAny>;
  const DIALS = new Set([
    "provability.threshold",
    "provability.max_retries",
    "provability.grounded.coverage",
    "provability.grounded.window_tokens",
  ]);
  const DIAL_GAPS: Readonly<Record<string, ReadonlySet<string>>> = {
    research: new Set(["provability.max_retries"]),
    crew: DIALS,
  };

  const carrying = shapes.filter((shape) => {
    const all = new Set<string>();
    leaves(shape, [], all);
    return [...all].some((k) => k.startsWith("provability "));
  });

  test("the block is carried by exactly the five design §8 shapes", () => {
    expect(carrying.map(targetOf).sort()).toEqual([
      "channel",
      "cli",
      "crew",
      "managed",
      "research",
    ]);
  });

  for (const shape of carrying) {
    const target = targetOf(shape);
    test(`${target}: no provability leaf is unclassified, none is claimed twice`, () => {
      const all = new Set<string>();
      leaves(shape, [], all);
      const unclassified: string[] = [];
      const twice: string[] = [];
      let seen = 0;
      for (const key of all) {
        const path = key.split(" ");
        if (path[0] !== "provability" || path.length < 2) continue;
        seen += 1;
        const joined = path.join(".");
        const optimizable = reachable(target, path);
        const excluded = humanOwnedReason(concrete(path)) !== undefined;
        if (optimizable && excluded) twice.push(joined);
        if (!optimizable && !excluded && !(DIAL_GAPS[target]?.has(joined) ?? false)) {
          unclassified.push(joined);
        }
      }
      // level, on_fail, …, judge.allow_self_judge — the walker reached them all.
      expect(seen).toBeGreaterThan(20);
      expect(unclassified, "UNCLASSIFIED — whitelist the dial or add an exclusion row").toEqual([]);
      expect(twice, "CLAIMED TWICE").toEqual([]);
    });
  }
});

/**
 * #514 — every leaf under an owner-keys row, on every shape that carries it, is
 * out of the optimizer's reach and reads as human-owned with the row's reason.
 * A row that names no leaf on any shape is stale, and fails.
 */
describe("the owner-keys table — every leaf under a row is human-owned", () => {
  const shapes = Spec.options as ReadonlyArray<ZodTypeAny>;

  /** A row matches by its own rule: from the document root, or as a contiguous run anywhere. */
  const underRow = (path: Path, row: (typeof DELTA_090_KEYS)[number]): boolean =>
    row.root === true
      ? matchesAt(path, row.pattern, 0)
      : path.some((_, i) => matchesAt(path, row.pattern, i));

  /** The leaves a row names on one shape. */
  const leavesUnder = (shape: ZodTypeAny, row: (typeof DELTA_090_KEYS)[number]): Path[] => {
    const all = new Set<string>();
    leaves(shape, [], all);
    return [...all].map((key) => key.split(" ")).filter((path) => underRow(path, row));
  };

  for (const row of DELTA_090_KEYS) {
    const name = row.pattern.join(".");

    test(`${name} names at least one leaf on some shape`, () => {
      expect(shapes.some((shape) => leavesUnder(shape, row).length > 0)).toBe(true);
    });

    for (const shape of shapes) {
      const target = targetOf(shape);
      test(`${name} on ${target}: no leaf is reachable, and each carries the row's reason`, () => {
        const reachableLeaves: string[] = [];
        const wrongReason: string[] = [];
        for (const path of leavesUnder(shape, row)) {
          if (reachable(target, path)) reachableLeaves.push(path.join("."));
          if (humanOwnedReason(concrete(path)) !== row.reason) wrongReason.push(path.join("."));
        }
        expect(reachableLeaves).toEqual([]);
        expect(wrongReason).toEqual([]);
      });
    }
  }

  test("the protection keys yield leaves where their blocks exist", () => {
    const carrying = (name: string): string[] => {
      const row = DELTA_090_KEYS.find((r) => r.pattern.join(".") === name);
      expect(row).toBeDefined();
      return shapes
        .filter((shape) => leavesUnder(shape, row as (typeof DELTA_090_KEYS)[number]).length > 0)
        .map(targetOf)
        .sort();
    };
    expect(carrying("evaluation.protected")).toEqual(["channel", "cli", "managed"]);
    expect(carrying("judge.protected")).toEqual(["graph", "workflow"]);
    expect(carrying("provability.protected").length).toBeGreaterThanOrEqual(4);
  });

  test("intent yields leaves on all fourteen shapes", () => {
    const intent = DELTA_090_KEYS.find((row) => row.pattern.join(".") === "intent");
    expect(intent).toBeDefined();
    const carrying = shapes.filter(
      (shape) => leavesUnder(shape, intent as (typeof DELTA_090_KEYS)[number]).length > 0,
    );
    expect(carrying.length).toBe(14);
    expect(
      leavesUnder(shapes[0] as ZodTypeAny, intent as (typeof DELTA_090_KEYS)[number]).length,
    ).toBe(4);
  });

  test("schedule yields leaves on exactly channel, managed and batch, in both forms", () => {
    const schedule = DELTA_090_KEYS.find((row) => row.pattern.join(".") === "schedule");
    expect(schedule).toBeDefined();
    const row = schedule as (typeof DELTA_090_KEYS)[number];
    const carrying = shapes.filter((shape) => leavesUnder(shape, row).length > 0);
    expect(carrying.map(targetOf).sort()).toEqual(["batch", "channel", "managed"]);
    for (const shape of carrying) {
      const paths = leavesUnder(shape, row).map((path) => path.join("."));
      // The object form's leaves, and the list form's (under an array index).
      expect(paths.some((path) => path === "schedule.cron")).toBe(true);
      expect(paths.some((path) => path !== "schedule.name" && path.endsWith(".name"))).toBe(true);
      // catch_up is the schedule row's, so a human owns it in both forms.
      expect(paths.some((path) => path === "schedule.catch_up")).toBe(true);
      expect(paths.some((path) => path !== "schedule.catch_up" && path.endsWith(".catch_up"))).toBe(
        true,
      );
    }
  });

  test("plugins yields leaves on exactly cli and channel, in both forms", () => {
    const plugins = DELTA_090_KEYS.find((row) => row.pattern.join(".") === "plugins");
    expect(plugins).toBeDefined();
    const row = plugins as (typeof DELTA_090_KEYS)[number];
    const carrying = shapes.filter((shape) => leavesUnder(shape, row).length > 0);
    expect(carrying.map(targetOf).sort()).toEqual(["channel", "cli"]);
    for (const shape of carrying) {
      const paths = leavesUnder(shape, row).map((path) => path.join("."));
      // The name form's leaf, and the object form's two.
      expect(paths).toContain("plugins.*");
      expect(paths).toContain("plugins.*.name");
      expect(paths).toContain("plugins.*.tools.*");
    }
  });
});

/**
 * #514 — a refused row is refused inside a whole-block value too. For every
 * OPTIMIZER_REFUSED_LEAVES row and every shape, each schema leaf under the row
 * that has an admitted ancestor is refused by `admitBlockPatch` at that
 * ancestor when a value there changes it.
 */
describe("through a whole-block entry — a refused leaf stays refused inside a block value", () => {
  const shapes = Spec.options as ReadonlyArray<ZodTypeAny>;

  const underRow = (path: Path, row: ReadonlyArray<string>): boolean =>
    path.some((_, i) => matchesAt(path, row, i));

  /** A document holding `value` at `path`. */
  const docWith = (path: Path, value: unknown): unknown => {
    const root: Record<string, unknown> = {};
    let cur = root;
    for (const seg of path.slice(0, -1)) {
      const next: Record<string, unknown> = {};
      cur[seg] = next;
      cur = next;
    }
    cur[path[path.length - 1] as string] = value;
    return root;
  };

  test("every refused leaf under an admitted ancestor is refused at that ancestor", () => {
    let cases = 0;
    const admitted: string[] = [];
    for (const shape of shapes) {
      const target = targetOf(shape);
      const all = new Set<string>();
      leaves(shape, [], all);
      for (const key of all) {
        const path = key.split(" ");
        if (!OPTIMIZER_REFUSED_LEAVES.some((row) => underRow(path, row))) continue;
        const real = concrete(path);
        // The longest admitted proper ancestor, if any.
        let at: string[] | undefined;
        for (let len = real.length - 1; len >= 1 && at === undefined; len--) {
          if (isOptimizable(target, real.slice(0, len))) at = real.slice(0, len);
        }
        if (at === undefined) continue;
        cases += 1;
        const refusal = admitBlockPatch(target, docWith(real, "a"), docWith(real, "b"), at);
        if (refusal?.rule !== "refused-leaf" || refusal.leaf !== real.join(".")) {
          admitted.push(`${target}: ${real.join(".")} at ${at.join(".")}`);
        }
      }
    }
    expect(admitted).toEqual([]);
    // model_pool.candidates and model_pool.learning.seed under steps, nodes and roles.
    expect(cases).toBeGreaterThan(0);
  });
});
