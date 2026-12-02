/**
 * The criteria rows of a harness, as `crewhaus criteria list` and Home's Criteria view
 * show them: one fold, so the two never disagree. Pure over the parsed graders file,
 * the spec document and the criteria history.
 */
import {
  type GraderKind,
  type GraderSpec,
  type GradersConfig,
  boundSpecsOf,
  criterionDigest,
  graderSpecDigest,
  kindOfGraderSpec,
  stableDigest,
} from "@crewhaus/eval-grader";
import { builtinGraderMeta } from "@crewhaus/eval-runner";
import type { CriteriaHistoryLine } from "./criteria-history";

/** `r<n>`: the digest's place among the criterion's recorded revisions, or "edited outside Home". */
export function revisionOf(
  history: ReadonlyArray<CriteriaHistoryLine>,
  id: string,
  digest: string,
): string {
  const digests: string[] = [];
  for (const line of history) {
    if (line.criterion === id && !digests.includes(line.digest)) digests.push(line.digest);
  }
  const at = digests.indexOf(digest);
  return at >= 0 ? `r${at + 1}` : "edited outside Home";
}

const BUILTIN_NAMESPACES = [
  "provability.",
  "continuity.",
  "twelve.",
  "nlg.",
  "semantic.",
  "multimodal.",
  "safety.",
  "calibration.",
  "consistency.",
];

/** A grader spec's kind; a registry entry's from its built-in pack, else `custom`. */
export function graderKindOf(spec: GraderSpec): GraderKind {
  const kind = kindOfGraderSpec(spec);
  if (kind !== undefined) return kind;
  if (spec.type === "registry" && BUILTIN_NAMESPACES.some((ns) => spec.grader.startsWith(ns))) {
    return builtinGraderMeta(spec.grader).kind ?? "custom";
  }
  return "custom";
}

export type CriterionRow = {
  readonly id: string;
  readonly title?: string;
  readonly source: "graders" | "implicit" | "spec";
  readonly mode: "enforce" | "observe" | "observing";
  readonly protected: boolean;
  readonly kinds: readonly GraderKind[];
  readonly digest: string;
  readonly revision: string;
};

/**
 * Every criterion a harness has, by where it is declared: the explicit criteria in
 * `graders.yaml`, a grader no criterion binds (implicit), and the bars the spec sets
 * itself (in-loop). Pure: the CLI's `criteria list` and Home's Criteria view read it.
 */
export function criteriaRowsOf(
  config: GradersConfig,
  specDoc: Record<string, unknown> | undefined,
  history: ReadonlyArray<CriteriaHistoryLine>,
): CriterionRow[] {
  const rows: CriterionRow[] = [];
  const bound = new Set<string>();
  for (const c of config.criteria ?? []) {
    const specs = boundSpecsOf(config, c);
    for (const s of specs) bound.add(s.name);
    const digest = criterionDigest(c, specs);
    rows.push({
      id: c.id,
      ...(c.title !== undefined ? { title: c.title } : {}),
      source: "graders",
      mode: c.mode ?? "enforce",
      protected: c.protected === true,
      kinds: [...new Set(specs.map(graderKindOf))],
      digest,
      revision: revisionOf(history, c.id, digest),
    });
  }
  for (const g of config.graders) {
    if (bound.has(g.name)) continue;
    rows.push({
      id: `grader:${g.name}`,
      source: "implicit",
      mode: "enforce",
      protected: false,
      kinds: [graderKindOf(g)],
      digest: graderSpecDigest(g),
      revision: "—",
    });
  }
  rows.push(...inLoopRows(specDoc));
  return rows;
}

const plain = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/** The bars the spec sets itself: its evaluation, its judge gates and its provability block. */
function inLoopRows(doc: Record<string, unknown> | undefined): CriterionRow[] {
  if (doc === undefined) return [];
  const rows: CriterionRow[] = [];
  const row = (
    id: string,
    block: Record<string, unknown>,
    kind: GraderKind,
    observingWhen: readonly string[],
  ): CriterionRow => ({
    id,
    source: "spec",
    mode: observingWhen.includes(String(block["on_fail"])) ? "observing" : "enforce",
    protected: block["protected"] === true,
    kinds: [kind],
    digest: stableDigest(block),
    revision: "in the spec",
  });
  const evaluation = plain(doc["evaluation"]);
  if (evaluation !== undefined) {
    const grader = plain(evaluation["grader"]);
    rows.push(
      row(
        "spec:evaluation",
        evaluation,
        grader?.["type"] === "llm_judge" ? "model" : "deterministic",
        ["note"],
      ),
    );
  }
  const steps = Array.isArray(doc["steps"]) ? (doc["steps"] as unknown[]) : [];
  for (const step of steps) {
    const s = plain(step);
    const judge = plain(s?.["judge"]);
    if (s === undefined || judge === undefined) continue;
    rows.push(row(`spec:judge:${String(s["name"])}`, judge, "model", ["continue"]));
  }
  for (const [name, node] of Object.entries(plain(doc["nodes"]) ?? {})) {
    const judge = plain(plain(node)?.["judge"]);
    if (judge !== undefined) rows.push(row(`spec:judge:${name}`, judge, "model", ["continue"]));
  }
  const provability = plain(doc["provability"]);
  if (provability !== undefined) rows.push(row("spec:provability", provability, "proof", ["note"]));
  return rows;
}
