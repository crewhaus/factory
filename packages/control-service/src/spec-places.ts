/**
 * Where each shape keeps its tools and its instructions: the one table the agreement, the
 * plan and the catalog read. Some shapes have one list beside `agent`, some under it, and a
 * workflow, a graph and a crew give each step, node or role its own.
 *
 * Pure data and functions. Creation sessions reach this module, so it imports no compiler.
 */
import type { Spec } from "@crewhaus/spec";

/** A path from the top of a spec: map keys, and a list's indexes as numbers. */
export type SpecPath = readonly (string | number)[];

type ShapeRow =
  /** One agent, and where its tool list is; `null` for a shape that takes no tools. */
  | { readonly agent: "agent"; readonly tools: SpecPath | null }
  /** A list or a map of them, each with instructions and tools of its own. */
  | { readonly each: "steps" | "nodes" | "roles" };

const BESIDE_AGENT: ShapeRow = { agent: "agent", tools: ["tools"] };
const UNDER_AGENT: ShapeRow = { agent: "agent", tools: ["agent", "tools"] };

/** One row per target the spec takes. */
export const SHAPE_PLACES: Readonly<Record<Spec["target"], ShapeRow>> = Object.freeze({
  cli: BESIDE_AGENT,
  research: BESIDE_AGENT,
  batch: BESIDE_AGENT,
  voice: BESIDE_AGENT,
  browser: BESIDE_AGENT,
  onchain: BESIDE_AGENT,
  "onchain-game": BESIDE_AGENT,
  channel: UNDER_AGENT,
  managed: UNDER_AGENT,
  eval: UNDER_AGENT,
  pipeline: { agent: "agent", tools: null },
  workflow: { each: "steps" },
  graph: { each: "nodes" },
  crew: { each: "roles" },
});

/** The places of one spec. */
export type ShapePlaces = {
  /** Every tool list the spec has a place for, the first agent's, step's, node's or role's first. */
  readonly tools: readonly SpecPath[];
  /** Every set of instructions, in the same order. */
  readonly instructions: readonly SpecPath[];
  /** Whether the shape has one tool list, which a person can set as a whole. */
  readonly oneList: boolean;
};

type Doc = Record<string, unknown>;
const isDoc = (v: unknown): v is Doc => v !== null && typeof v === "object" && !Array.isArray(v);

/** The value at `path`, or `undefined`. Own keys only. */
export function valueAt(doc: unknown, path: SpecPath): unknown {
  let node: unknown = doc;
  for (const key of path) {
    if (Array.isArray(node)) node = node[Number(key)];
    else if (isDoc(node) && Object.hasOwn(node, key)) node = node[key];
    else return undefined;
  }
  return node;
}

/** The tool lists of the sub-agents `host` declares. */
function subAgentTools(doc: Doc, host: SpecPath): SpecPath[] {
  const agents = valueAt(doc, [...host, "sub_agents"]);
  return Object.keys(isDoc(agents) ? agents : {})
    .map((name) => [...host, "sub_agents", name, "tools"])
    .filter((path) => valueAt(doc, path) !== undefined);
}

/** The steps, nodes or roles that run a turn, the one the spec enters by first. */
function hostsIn(doc: Doc, under: string): SpecPath[] {
  const group = doc[under];
  const keys: (string | number)[] = Array.isArray(group)
    ? group.map((_, i) => i)
    : Object.keys(isDoc(group) ? group : {});
  return (
    [...keys]
      // A list runs in its own order; a map is entered where `entry` says.
      .sort((a, b) => Number(b === doc["entry"]) - Number(a === doc["entry"]))
      .map((key): SpecPath => [under, key])
      // A judge step or node checks the one before it, and has neither instructions nor tools.
      .filter((host) => typeof valueAt(doc, [...host, "instructions"]) === "string")
  );
}

/** Where a spec keeps its tools and instructions; `undefined` for a target the table does not know. */
export function placesIn(doc: Doc): ShapePlaces | undefined {
  const target = doc["target"];
  if (typeof target !== "string" || !Object.hasOwn(SHAPE_PLACES, target)) return undefined;
  const row = SHAPE_PLACES[target as Spec["target"]];
  const hosts = "each" in row ? hostsIn(doc, row.each) : [[row.agent]];
  const own: SpecPath[] =
    "each" in row ? hosts.map((host) => [...host, "tools"]) : row.tools === null ? [] : [row.tools];
  const theirs = hosts.flatMap((host) => subAgentTools(doc, host));
  return {
    tools: [...own, ...theirs],
    instructions: hosts.map((host) => [...host, "instructions"]),
    oneList: !("each" in row) && own.length === 1 && theirs.length === 0,
  };
}

/** Every list named `tools` anywhere in a spec, for one whose target the table does not know. */
export function toolListsIn(doc: Doc): SpecPath[] {
  const found: SpecPath[] = [];
  const walk = (node: unknown, path: SpecPath): void => {
    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, [...path, i]));
      return;
    }
    if (!isDoc(node)) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "tools" && Array.isArray(value)) found.push([...path, key]);
      else walk(value, [...path, key]);
    }
  };
  walk(doc, []);
  return found;
}

/**
 * What a list named `tools` does, by where it is. An agent's own `grants` what it names. A
 * `sub-agent`'s is a choice of what its parent has, so a name there that is no tool of a
 * CrewHaus, such as one the runtime brings (`wiki_search`), adds nothing. A model profile's, a
 * pool candidate's and a plugin's only `narrows` what another list grants.
 *
 * First consumers: what a build can reach, and what an owner decides of it.
 */
export function roleOfList(path: SpecPath): "grants" | "sub-agent" | "narrows" {
  if (path[0] === "models" || path[0] === "plugins") return "narrows";
  if (path.at(-4) === "model_pool" && path.at(-3) === "candidates") return "narrows";
  return path.at(-3) === "sub_agents" ? "sub-agent" : "grants";
}
