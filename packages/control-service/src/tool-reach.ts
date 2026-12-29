/**
 * What a build's tool lists really let it reach: every list a spec holds, expanded as a
 * compile expands it, the tools a shape brings with no list, and each tool's own flags. A tool
 * of one shape only counts like any other, and a list that cannot be expanded says so: nothing is passed over.
 *
 * Pure: it reads the two tables every release ships and calls nothing.
 */
import { BUILTIN_TOOLS, builtinKeyForName, expandToolSelectors } from "@crewhaus/tool-categories";
import { TOOL_FLAGS } from "@crewhaus/tool-registry-manifest/flags";
import { roleOfList, toolListsIn, valueAt } from "./spec-places";

export type GrantedTool = {
  /** Its spec key, and the name a permission rule matches. */
  readonly key: string;
  readonly name: string;
  /** Whether it changes something outside the harness: external, and not one that only reads. */
  readonly reachesOut: boolean;
  /**
   * What kinds of value say where it acts (`url`, `id`, `command`, …), without the ones that
   * only say where it takes something from. Empty when none does.
   */
  readonly kinds: readonly string[];
};

export type ToolReach = {
  readonly tools: readonly GrantedTool[];
  /** What could not be told, in words: a selector or a tool nobody knows. */
  readonly unknown: readonly string[];
};

/**
 * The tools one shape has and no table of every tool holds, by what decides where they act.
 * One that starts no change is here with `false`. A test holds each to the tool itself.
 */
export const SHAPE_TOOLS: Readonly<
  Record<string, { readonly reachesOut: boolean; readonly kinds: readonly string[] }>
> = Object.freeze({
  sendMessage: { reachesOut: true, kinds: ["id"] },
  evmSendTransaction: { reachesOut: true, kinds: ["recipient"] },
  evmCall: { reachesOut: false, kinds: [] },
  evmGetLogs: { reachesOut: false, kinds: [] },
  evmGetTransaction: { reachesOut: false, kinds: [] },
  evmGetTransactionReceipt: { reachesOut: false, kinds: [] },
  evmGetBalance: { reachesOut: false, kinds: [] },
  evmBlockNumber: { reachesOut: false, kinds: [] },
  evmSimulate: { reachesOut: false, kinds: [] },
});

const brought = (name: string, reachesOut: boolean, kinds: readonly string[]): GrantedTool => ({
  key: name,
  name,
  reachesOut,
  kinds,
});

/**
 * The tools a build of a shape has whatever its lists say, and that act on something: no
 * `tools:` list names one. A test holds each to the tool itself, and the table to what a
 * compile writes.
 */
export const TOOLS_OF_A_SHAPE: Readonly<Record<string, readonly GrantedTool[]>> = Object.freeze({
  browser: [
    brought("Navigate", true, ["url"]),
    brought("Click", true, []),
    brought("Type", true, []),
    brought("Key", true, []),
    brought("Scroll", false, []),
  ],
});

/** One tool by its spec key, or `undefined` for one nobody knows. */
export function toolByKey(key: string): GrantedTool | undefined {
  const flags = Object.hasOwn(TOOL_FLAGS, key) ? TOOL_FLAGS[key] : undefined;
  if (flags !== undefined) {
    const args = flags.operativeArgs ?? [];
    const acts = args.filter((arg) => arg.source !== true && arg.relocates !== true);
    return {
      key,
      name: flags.name,
      reachesOut: flags.scope === "external" && !flags.readOnly,
      kinds: [...new Set((acts.length > 0 ? acts : args).map((arg) => arg.kind))],
    };
  }
  const row = Object.hasOwn(BUILTIN_TOOLS, key) ? BUILTIN_TOOLS[key] : undefined;
  if (row === undefined) return undefined;
  const own = Object.hasOwn(SHAPE_TOOLS, key) ? SHAPE_TOOLS[key] : undefined;
  // One this table does not know yet counts as far-reaching.
  return { key, name: row.name, ...(own ?? { reachesOut: true, kinds: [] }) };
}

/** What one `tools:` list grants, a category spelled out and an exclusion applied. */
export function reachOfList(list: readonly string[]): ToolReach {
  let keys: readonly string[];
  try {
    keys = expandToolSelectors(list).tools;
  } catch (err) {
    return { tools: [], unknown: [err instanceof Error ? err.message : String(err)] };
  }
  const tools: GrantedTool[] = [];
  const unknown: string[] = [];
  for (const name of new Set(keys.map((key) => builtinKeyForName(key) ?? key))) {
    // An MCP server's tool is that server's to describe.
    if (name.startsWith("mcp__")) continue;
    const tool = toolByKey(name);
    if (tool === undefined) unknown.push(`tools names ${name}, which is no tool of this CrewHaus`);
    else tools.push(tool);
  }
  return { tools, unknown };
}

/**
 * What every tool list of a spec grants together, and the tools its shape brings with no list
 * ({@link TOOLS_OF_A_SHAPE}). A list that only narrows another is not one of them, and a name
 * nobody knows in a sub-agent's list adds nothing ({@link roleOfList}).
 *
 * First consumer: the check of a build before it is activated.
 */
export function toolReach(spec: Readonly<Record<string, unknown>>): ToolReach {
  const reaches = toolListsIn({ ...spec })
    .filter((path) => roleOfList(path) !== "narrows")
    .map((path): ToolReach => {
      const list = valueAt(spec, path) as readonly unknown[];
      const names = list.filter((name): name is string => typeof name === "string");
      if (names.length !== list.length) {
        return { tools: [], unknown: [`${path.join(".")} is no list of tools`] };
      }
      const reach = reachOfList(names);
      return roleOfList(path) === "sub-agent" ? { ...reach, unknown: [] } : reach;
    });
  const target = String(spec["target"]);
  const own = Object.hasOwn(TOOLS_OF_A_SHAPE, target) ? (TOOLS_OF_A_SHAPE[target] ?? []) : [];
  const tools = new Map(
    [...own, ...reaches.flatMap((reach) => reach.tools)].map((tool) => [tool.key, tool]),
  );
  return {
    tools: [...tools.values()],
    unknown: [...new Set(reaches.flatMap((reach) => reach.unknown))],
  };
}
