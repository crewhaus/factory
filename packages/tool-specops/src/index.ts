/**
 * @crewhaus/tool-specops - changing a harness spec safely, as deterministic
 * tools.
 *
 * A spec is a file a human maintains. Four questions about changing one have
 * right answers and need no model turn: which edits may be applied and which
 * are refused and WHY (`SpecPatchApply`), what a release expects this spec's
 * author to know (`SpecUpgrade`), what the harness's own logs say to change
 * (`SpecAdvise`), and which of `doctor`'s findings have a mechanical repair
 * (`DoctorFix`).
 *
 * THESE TOOLS ARE THIN, AND THAT IS THE POINT. The CST edit, the
 * OPTIMIZABLE_PATHS allow-list, the advice rules, the upgrade-note detectors
 * and the four doctor fixers all live in `@crewhaus/spec-patch`,
 * `@crewhaus/harness-advice` and `@crewhaus/spec-changelog` - lifted out of
 * `apps/cli` (factory#468) precisely so a tool could reach them. Nothing here
 * re-derives a rule from those packages. What this package adds is the part a
 * library cannot: the schema a model is handed, the validation and refusals
 * in front of it, the containment boundary around every path, and a result
 * shape that can say "I could not tell" instead of guessing.
 *
 * THE SEAM THAT MATTERS. `SpecPatchApply` enforces the optimizer's
 * OPTIMIZABLE_PATHS allow-list - it is the surface an autonomous manager
 * patches, and a path outside the list comes back with the reason it is
 * human-owned rather than a bare "no". `DoctorFix` deliberately does NOT go
 * through that allow-list: its spec edit is one fixed repair
 * (`tool_config.<tool>.scope: external`) which the allow-list does not admit
 * by design, and it is gated instead by being a closed set of four fixers
 * whose every write is re-validated through `parseSpec`. Two different gates,
 * for two different threat models, neither of them a bypass of the other.
 *
 * WHAT THESE TOOLS DO NOT DO. They never run a harness, never reach a
 * provider, and never invent a value: every number in a result came from a
 * file that was read, and every file that could not be read is named in the
 * result rather than counted as empty.
 */

import { basename, relative } from "node:path";
import { isBesideLogs, leavesConversation, touchedForLogsIn } from "@crewhaus/control-records";
import { saysPeopleUse } from "@crewhaus/event-log";
import {
  type AdviceFinding,
  type SessionEvents,
  buildAdviceContext,
  buildSuggestionsFile,
  parseJsonlObjects,
  runAdviceRules,
  withProvabilityBundles,
} from "@crewhaus/harness-advice/advise-rules";
import {
  type FixAction,
  formatFixPlan,
  planCrewhausDirs,
  planEnvStubs,
  planScaffoldSpec,
  planScopeFix,
} from "@crewhaus/harness-advice/doctor-fix";
import { type Spec, parseSpec, parseSpecIssues } from "@crewhaus/spec";
import { UPGRADE_NOTES_TABLE, collectUpgradeNotes } from "@crewhaus/spec-changelog/upgrade";
import {
  type ChangedLeaf,
  OPTIMIZABLE_PATHS,
  OPTIMIZER_REFUSED_LEAVES,
  RESERVED_PATH_SEGMENTS,
  type SpecPatch,
  WILDCARD_SEGMENT,
  admitBlockPatch,
  applySpecPatch,
  diffSpecYaml,
  humanOwnedReason,
  isOptimizable,
  protectedBarChange,
  specHasPath,
  validatePatch,
  withPatchApplied,
} from "@crewhaus/spec-patch";
import { commitSpec, specRev } from "@crewhaus/spec-patch/commit";
import { buildTool } from "@crewhaus/tool-builder";
import type { RegisteredTool } from "@crewhaus/tool-catalog";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { type CapturedWrite, commitWrites, createOverlayFs } from "./lib/overlay-fs";
import {
  MAX_LOG_BYTES,
  compareStrings,
  json,
  loadSpecText,
  readContained,
  readJsonlDirectory,
  renderPath,
  resolveInput,
  specSourceFields,
} from "./lib/sources";
import { toPosix, workspaceRoot } from "./paths";

/** A batch past this is not a review a human is going to do. */
const MAX_PATCHES = 64;
/** Session/audit directories are mined whole; this bounds one call's work. */
const DEFAULT_MAX_FILES = 200;
/**
 * Bytes one mining pass will read across a directory. A per-file cap bounds
 * one file; this bounds the pass, and a harness with more log than this gets
 * told it was truncated rather than quietly mined in part.
 */
const DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
/** Findings returned in one call, before the caller has to narrow. */
const DEFAULT_FINDING_LIMIT = 50;
/**
 * Characters of a captured write echoed back in a dry run. Measured in
 * characters because it bounds a string that goes into a transcript; the
 * `bytes` field beside it is the real UTF-8 size of what would land.
 */
const MAX_PREVIEW_CHARS = 8 * 1024;

const DEFAULT_SESSIONS_DIR = ".crewhaus/sessions";
const DEFAULT_AUDIT_DIR = ".crewhaus/audit";
const DEFAULT_SPEC_FILE = "crewhaus.yaml";
const DEFAULT_CREWHAUS_DIR = ".crewhaus";
const DEFAULT_ENV_FILE = ".env";

// ---------------------------------------------------------------------------
// shared
// ---------------------------------------------------------------------------

/**
 * Parse a spec, or explain why it will not parse.
 *
 * The YAML-syntax issue is separated from schema issues because the two mean
 * different things to every tool here: a schema-invalid spec can still be
 * mined, diffed and read for upgrade notes, while an unparseable one cannot
 * be read at all - and `collectUpgradeNotes` answers "no notes apply" for
 * both, which is the empty-versus-unreadable confusion this package refuses
 * to pass on.
 */
type ParsedSpec = {
  readonly spec?: Spec;
  /** The YAML syntax error, when the text is not YAML at all. */
  readonly yamlError?: string;
  /** The first schema/cross-field issue, when it is YAML but not a spec. */
  readonly schemaError?: string;
  /**
   * The document is well-formed YAML whose ROOT is not a mapping - a
   * sequence, a scalar, or empty.
   *
   * This is its own answer because it is the exact condition under which
   * every reader that walks a spec as an OBJECT gives up and returns nothing:
   * `@crewhaus/spec-changelog`'s note detectors bail at their
   * `parseSpecObject` and hand back `[]`, which is byte-identical to "no note
   * applies". A schema-INVALID mapping is a different case entirely - the
   * detectors read it fine, which is the whole reason `SpecUpgrade` accepts
   * one - so the two must not share a branch.
   *
   * The zod issue is the discriminator: the Spec union is a
   * `discriminatedUnion`, so a non-mapping root is the only way to get an
   * `invalid_type` issue at the ROOT path. A mapping with a missing or wrong
   * `target` reports `invalid_union_discriminator` at `["target"]`, and any
   * deeper problem reports a non-empty path. Pinned by tests over all four
   * root shapes plus a schema-invalid mapping.
   */
  readonly rootIsNotAMapping?: boolean;
};

function inspectSpec(text: string): ParsedSpec {
  try {
    return { spec: parseSpec(text) };
  } catch {
    const issues = parseSpecIssues(text);
    const syntax = issues.find((i) => i.code === "yaml_syntax");
    if (syntax !== undefined) return { yamlError: syntax.message };
    const first = issues[0];
    const where = first === undefined ? "" : `${renderIssuePath(first.path)}: `;
    const rootTypeIssue =
      first !== undefined && first.code === "invalid_type" && first.path.length === 0;
    return {
      ...(rootTypeIssue ? { rootIsNotAMapping: true } : {}),
      schemaError:
        first === undefined
          ? "the spec did not parse, and the issue list was empty"
          : `${where}${first.message}`,
    };
  }
}

function renderIssuePath(segments: ReadonlyArray<string | number>): string {
  return segments.length > 0 ? segments.join(".") : "<root>";
}

/**
 * Whitelisted paths that share the refused path's first segment.
 *
 * A bare rejection sends an autonomous caller into a retry loop; the entries
 * come straight out of `OPTIMIZABLE_PATHS`, so this hint cannot drift from
 * what the applier will actually accept.
 */
function admissibleNear(target: Spec["target"], path: ReadonlyArray<string>): string[] {
  const entries = OPTIMIZABLE_PATHS[target] ?? [];
  const head = path[0];
  if (head === undefined) return [];
  const near = entries
    // Never point a model at a path this tool refuses anyway.
    .filter((entry) => modelTurnRefusal(entry) === undefined)
    .filter((entry) => entry[0] === head || entry[0] === "*")
    .map((entry) => entry.join("."));
  return [...new Set(near)].sort(compareStrings).slice(0, 8);
}

/**
 * Paths a MODEL TURN may never patch, although `OPTIMIZABLE_PATHS` admits
 * some of them (C126).
 *
 * `OPTIMIZABLE_PATHS` is the eval-gated optimizer's surface: `crewhaus
 * optimize` writes `transaction_policy`, `chains`, `security.justification`
 * and `agent.instructions` only as the outcome of an eval that scored the
 * change. SpecPatchApply is one model turn, with no eval behind it, and its
 * description promises that prompts, permissions, credentials and the
 * security surfaces are human-owned. So these are refused here, before the
 * allow-list is consulted — the order hangar-server's `classifyPath` uses
 * for the same reason. A patch at an ANCESTOR of a row (a whole `agent`
 * block) is refused too, so a parent cannot carry a child past the row.
 *
 * Only rows the allow-list admits somewhere are listed: permissions, wallets,
 * contracts, credentials and the model roster are never in it, and keep the
 * allow-list's own, more specific refusal.
 */
const MODEL_TURN_REFUSED: ReadonlyArray<{
  readonly prefix: readonly string[];
  readonly reason: string;
}> = [
  {
    prefix: ["agent", "instructions"],
    reason:
      "the agent's instructions are its prompt: a model turn rewriting the prompt it runs under would make a steered turn permanent",
  },
  {
    prefix: ["transaction_policy"],
    reason:
      "the transaction policy is the on-chain spend limit (value ceiling, simulation, approvals)",
  },
  {
    prefix: ["chains"],
    reason: "chain bindings decide which network is written to, and through which RPC",
  },
  {
    prefix: ["security"],
    reason: "the security block is the harness's own defence configuration",
  },
];

/**
 * Keys that are human-owned WHEREVER they sit (C126, second half). The rows
 * above name the cli-shaped `agent.instructions`; a workflow step, a graph
 * node and a crew role carry the same things one level down — its prompt,
 * its tool grant, its model — and `OPTIMIZABLE_PATHS` admits the whole
 * `steps` / `nodes` / `roles` block wholesale. So a path through one of these
 * keys is refused at any depth, and a patch at an ANCESTOR (a whole step,
 * `steps` itself) may not change what sits under one (`ownedLeafChange`).
 */
const HUMAN_OWNED_KEYS: ReadonlyMap<string, string> = new Map([
  [
    "instructions",
    "instructions are a prompt: a model turn rewriting the prompt an agent, step, node or role runs under would make a steered turn permanent",
  ],
  ["tools", "a tools list is a grant of what an agent, step, node or role may call"],
  ["tool_config", "tool_config holds the allow-lists and credential names the tools read"],
  ["permissions", "permissions decide what runs without asking"],
  ["mcp_servers", "an MCP server is a program the harness starts and a tool surface it grants"],
  ["sub_agents", "a sub-agent is a tool surface and an identity of its own"],
  ["hitl", "a hitl block is a human approval gate"],
  ["model", "the model is part of the roster a human chose"],
  ["model_tiers", "model tiers are part of the model roster"],
  ["model_fallbacks", "the fallback chain is part of the model roster"],
  ["wallets", "wallets are the on-chain spend surface"],
  ["contracts", "contract bindings are the on-chain spend surface"],
]);

/** Leaves rooted at the document's top that are human-owned (onchain-game). */
const ROOTED_OWNED: ReadonlyArray<{ readonly path: readonly string[]; readonly reason: string }> = [
  { path: ["game", "contract"], reason: "the game contract is the on-chain spend surface" },
  {
    path: ["game", "actionsContract"],
    reason: "the actions contract is where moves are sent: the on-chain spend surface",
  },
  { path: ["game", "objective"], reason: "the game objective is part of the agent's prompt" },
];

function startsWith(path: ReadonlyArray<string>, prefix: ReadonlyArray<string>): boolean {
  return prefix.length <= path.length && prefix.every((seg, i) => path[i] === seg);
}

/** True when an allow-list entry of `target` (wildcards honoured) is a prefix of `path`. */
function underAllowedEntry(target: Spec["target"], path: ReadonlyArray<string>): boolean {
  return (OPTIMIZABLE_PATHS[target] ?? []).some(
    (entry) =>
      entry.length <= path.length &&
      entry.every((seg, i) => seg === WILDCARD_SEGMENT || seg === path[i]),
  );
}

/**
 * Why a model turn may not patch `path`, or undefined when this layer admits
 * it. Given a `target`, the per-key rules apply only to a path under a block
 * the allow-list names (a whole `steps`, `nodes`, `roles` or `game` entry, or
 * any other entry that is a prefix of it): such a path is refused here with
 * the key's own reason, even where the allow-list's structural rule refuses
 * it too (`steps.0.model`, `nodes.a.hitl`). A path under no entry at all (a
 * top-level `permissions`, `agent.model`) keeps the allow-list's own, more
 * specific refusal.
 */
export function modelTurnRefusal(
  path: ReadonlyArray<string>,
  target?: Spec["target"],
): string | undefined {
  for (const row of MODEL_TURN_REFUSED) {
    const n = Math.min(row.prefix.length, path.length);
    let same = n > 0;
    for (let i = 0; i < n && same; i++) same = row.prefix[i] === path[i];
    if (same) return row.reason;
  }
  if (target !== undefined && !underAllowedEntry(target, path)) return undefined;
  for (const segment of path) {
    const owned = HUMAN_OWNED_KEYS.get(segment);
    if (owned !== undefined) return owned;
  }
  for (const row of ROOTED_OWNED) if (startsWith(path, row.path)) return row.reason;
  return undefined;
}

/**
 * The model-turn layer of the whole-block rule: a changed leaf under a
 * human-owned key (at any depth), a rooted owned row, or a path a model turn
 * may never patch. The shared rule (`admitBlockPatch`) has already refused
 * every leaf the optimizer itself may not change.
 */
function modelTurnLeafRule(leaf: ChangedLeaf): string | undefined {
  for (const segment of leaf.path) {
    const owned = HUMAN_OWNED_KEYS.get(segment);
    if (owned !== undefined) return owned;
  }
  for (const row of ROOTED_OWNED) if (startsWith(leaf.path, row.path)) return row.reason;
  for (const row of MODEL_TURN_REFUSED) if (startsWith(leaf.path, row.prefix)) return row.reason;
  return undefined;
}

/**
 * The name a refusal gives a refused leaf: its shortest prefix below the
 * patched path `at` that ends in a human-owned key, `model_pool` or `judge`,
 * or equals a rooted owned row or a refused prefix — the setting a person
 * recognises (`steps.2.judge`, not `steps.2.judge.criteria`). Else the leaf
 * itself.
 */
function ownedName(leaf: ReadonlyArray<string>, at: ReadonlyArray<string>): string {
  for (let len = at.length + 1; len <= leaf.length; len++) {
    const head = leaf.slice(0, len);
    const last = head[len - 1] as string;
    if (HUMAN_OWNED_KEYS.has(last) || last === "model_pool" || last === "judge") {
      return head.join(".");
    }
    const same = (row: ReadonlyArray<string>): boolean =>
      row.length === len && startsWith(head, row);
    if (ROOTED_OWNED.some((row) => same(row.path))) return head.join(".");
    if (MODEL_TURN_REFUSED.some((row) => same(row.prefix))) return head.join(".");
  }
  return leaf.join(".");
}

/**
 * The human-owned leaf a patch at `path` would add, remove or change, if
 * any: the document before and after the patch, compared leaf by leaf under
 * `path` by spec-patch's `admitBlockPatch` with this tool's model-turn rule on
 * top. A whole-step, whole-node or whole-`steps` value that carries every
 * prompt, grant, model and gate unchanged passes; one that rewrites, drops,
 * adds or reorders any of them does not.
 */
export function ownedLeafChange(
  document: unknown,
  target: Spec["target"],
  path: ReadonlyArray<string>,
  op: SpecPatch["op"],
  value: unknown,
): OwnedLeaf | undefined {
  const after = withPatchApplied(document, path, op, value);
  const refusal = admitBlockPatch(target, document, after, path, { leafRule: modelTurnLeafRule });
  if (refusal !== undefined) {
    return { leaf: ownedName(refusal.path, path), reason: refusal.reason, rule: refusal.rule };
  }
  return protectedLoosening(document, after);
}

/**
 * The human-owned leaf two whole documents differ on, if any, and a protected
 * bar the second loosens: a batch of patches that each pass on their own may
 * not lower a protected bar together.
 */
export function ownedLeafDrift(
  before: unknown,
  after: unknown,
  target: Spec["target"],
): OwnedLeaf | undefined {
  const refusal = admitBlockPatch(target, before, after, [], { leafRule: modelTurnLeafRule });
  if (refusal !== undefined) {
    return { leaf: ownedName(refusal.path, []), reason: refusal.reason, rule: refusal.rule };
  }
  return protectedLoosening(before, after);
}

/** A protected bar `after` loosens, as the setting a refusal names. */
function protectedLoosening(before: unknown, after: unknown): OwnedLeaf | undefined {
  const loosened = protectedBarChange(before, after);
  return loosened === undefined
    ? undefined
    : { leaf: loosened.key, reason: loosened.reason, rule: "refused-leaf" };
}

/** What a model-turn patch would move: the setting it names, why, and which rule refused it. */
export type OwnedLeaf = {
  readonly leaf: string;
  readonly reason: string;
  /** `refused-leaf`: a row no allow-list entry can admit; else human-owned. */
  readonly rule?: "refused-leaf" | "not-tunable" | "caller";
};

/** The document as plain data, or undefined when it does not parse. */
function plainDocument(yamlText: string): unknown {
  try {
    return parseYaml(yamlText);
  } catch {
    return undefined;
  }
}

/**
 * The refused leaf that a `remove` at `path` would delete, if any.
 *
 * SAME EDIT, TWO SPELLINGS, ONE GATE. `validatePatch`'s block-level guard
 * asked what a patch's VALUE would change, so it returned at its first line
 * for a `remove`, whose value is `undefined` by definition. The consequence
 * was a hole with the shape this repository keeps shipping: `replace`-ing
 * `agent.model_pool.learning` with a block that DROPS `seed` was refused with
 * §6.1's reason, and `remove`-ing that same block - which deletes the same
 * pinned seed - sailed through. A routed eval pins that seed; either spelling
 * unpins it.
 *
 * This is the tool's refusal layer, not a second rule: the table below is
 * `OPTIMIZER_REFUSED_LEAVES` itself, imported, so a row added upstream is
 * enforced here on the day it lands. The suffix match mirrors the one the
 * value-side guard uses, because both are asking about the same patterns.
 * Since 0.8.0 (review I62) `validatePatch` itself refuses a remove that drops
 * a refused leaf (`refusedLeafChange`), so this runs behind it as a second
 * reading — of the YAML text the caller sent rather than the parsed spec.
 */
function refusedLeafRemovedBy(
  yamlText: string,
  path: ReadonlyArray<string>,
): { readonly leaf: string; readonly pattern: string } | undefined {
  for (const pattern of OPTIMIZER_REFUSED_LEAVES) {
    const parent = pattern.slice(0, -1);
    const leafKey = pattern[pattern.length - 1];
    if (leafKey === undefined) continue;
    const endsWithParent =
      path.length >= parent.length &&
      parent.every((p, i) => path[path.length - parent.length + i] === p);
    if (!endsWithParent) continue;
    // Only when the document ACTUALLY carries the leaf: removing a block that
    // never held a seed unpins nothing, and refusing it would be a guess.
    const full = [...path, leafKey];
    if (specHasPath(yamlText, full)) {
      return { leaf: full.join("."), pattern: pattern.join(".") };
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// SpecPatchApply
// ---------------------------------------------------------------------------

const patchInputSchema = z.object({
  path: z
    .array(
      z
        .string()
        .min(1)
        .refine((seg) => !RESERVED_PATH_SEGMENTS.includes(seg), {
          message: `a path segment may not be ${RESERVED_PATH_SEGMENTS.join(", ")}`,
        }),
    )
    .min(1)
    .max(12)
    .describe('the field to change, as a key chain: ["agent","max_tokens"]'),
  op: z
    .enum(["replace", "add", "remove"])
    .optional()
    .describe(
      "omitted, the op is chosen from whether the key is already in the FILE (replace) or not (add) - the distinction the CST enforces and a defaulted field hides",
    ),
  value: z.unknown().optional().describe("the new value; required for replace and add"),
  rationale: z
    .string()
    .max(2000)
    .optional()
    .describe("why, carried into the result for the human reviewing the change"),
});

type PreparedPatch = {
  readonly index: number;
  readonly path: ReadonlyArray<string>;
  /** The op as validated; recomputed against the running text at apply time. */
  readonly op: SpecPatch["op"];
  readonly explicitOp: boolean;
  readonly patch: SpecPatch;
};

export const specPatchApply: RegisteredTool = buildTool({
  name: "SpecPatchApply",
  operativeArgs: [{ field: "path", kind: "path" }],
  description:
    "Apply structured patches to a CrewHaus spec as a comment-preserving CST edit, refusing any path the optimizer allow-list does not admit and naming the reason per path. Use to change a tunable field - a token cap, a threshold, a pool policy - in a spec a human maintains, without reformatting their file. Defaults to a DRY RUN: it returns the patched YAML and the field-level diff and writes nothing until you pass dryRun: false with a path. The batch is applied in memory and re-validated after every patch, so a batch that breaks the schema never reaches the file. Human-owned fields are refused with the reason, at any depth: every prompt (the agent's, and each step's, node's and role's instructions), tool grants and tool_config, permissions, MCP servers, sub-agents, hitl gates, the model roster, the security block, credentials, and the on-chain spend surface (transaction_policy, chains, wallets, contracts). A whole steps, nodes, roles or game patch that would change one is refused too.",
  inputSchema: z.object({
    ...specSourceFields,
    patches: z
      .array(patchInputSchema)
      .min(1)
      .max(MAX_PATCHES)
      .describe("applied in order, atomically: either every patch lands or the file is untouched"),
    dryRun: z
      .boolean()
      .optional()
      .describe(
        "default TRUE. A dry run returns the patched text from the same applier the write uses; only dryRun: false writes, and only when a path was given",
      ),
  }),
  destructive: true,
  execute: async (input) => {
    const toolName = "SpecPatchApply";
    const loaded = loadSpecText(toolName, input);
    if (!loaded.ok) return loaded.message;
    const original = loaded.value;
    const inspected = inspectSpec(original);
    if (inspected.spec === undefined) {
      return json({
        ok: false,
        applied: 0,
        wrote: false,
        error:
          inspected.yamlError !== undefined
            ? `the spec is not parseable YAML: ${inspected.yamlError}`
            : `the spec does not satisfy the schema, so a patch cannot be validated against it: ${inspected.schemaError}`,
      });
    }
    const spec = inspected.spec;
    const originalDocument = plainDocument(original);

    const prepared: PreparedPatch[] = input.patches.map((p, index) => {
      const explicitOp = p.op !== undefined;
      const op: SpecPatch["op"] = p.op ?? (specHasPath(original, p.path) ? "replace" : "add");
      return {
        index,
        path: p.path,
        op,
        explicitOp,
        patch: {
          target: spec.target,
          path: p.path,
          op,
          ...(p.value !== undefined ? { value: p.value } : {}),
          ...(p.rationale !== undefined ? { rationale: p.rationale } : {}),
        },
      };
    });

    // Every patch is judged before any is applied, and ALL refusals come back
    // at once: a caller that learns one refusal per round trip is a caller in
    // a retry loop.
    const refused: Array<Record<string, unknown>> = [];
    for (const item of prepared) {
      const dotted = item.path.join(".");
      if (item.op !== "remove" && item.patch.value === undefined) {
        refused.push({
          index: item.index,
          path: dotted,
          reason: `op "${item.op}" needs a value`,
        });
        continue;
      }
      const surface = modelTurnRefusal(item.path, spec.target);
      if (surface !== undefined) {
        refused.push({
          index: item.index,
          path: dotted,
          reason: `${dotted} is human-owned: a model turn cannot write it. Edit crewhaus.yaml by hand, or run crewhaus optimize, which changes it only as the outcome of an eval.`,
          humanOwned: surface,
          admissibleNearby: admissibleNear(spec.target, item.path),
        });
        continue;
      }
      // A whole block (`steps`, a node, `game`) is admitted by prefix; what
      // it may not do is change a human-owned leaf inside it. A path the
      // allow-list does not admit keeps the allow-list's own refusal below.
      const moved = isOptimizable(spec.target, item.path)
        ? ownedLeafChange(originalDocument, spec.target, item.path, item.op, item.patch.value)
        : undefined;
      if (moved !== undefined) {
        refused.push({
          index: item.index,
          path: dotted,
          reason: `${item.op === "remove" ? "removing" : "this value at"} ${dotted} would change ${moved.leaf}, which is ${moved.rule === "refused-leaf" ? "not optimizable" : "human-owned"}: a model turn cannot write it (${moved.reason}). Carry ${moved.leaf} over exactly as the spec has it (patch the tunable fields beside it), or edit crewhaus.yaml by hand.`,
          humanOwned: moved.reason,
          admissibleNearby: admissibleNear(spec.target, item.path),
        });
        continue;
      }
      try {
        validatePatch(spec, item.patch);
      } catch (err) {
        const owned = humanOwnedReason(item.path);
        refused.push({
          index: item.index,
          path: dotted,
          reason: (err as Error).message,
          ...(owned !== undefined ? { humanOwned: owned } : {}),
          admissibleNearby: admissibleNear(spec.target, item.path),
        });
        continue;
      }
      // The removal half of the block guard, read off the YAML text (behind
      // `validatePatch`'s own, since review I62). See `refusedLeafRemovedBy`.
      if (item.op === "remove") {
        const unpinned = refusedLeafRemovedBy(original, item.path);
        if (unpinned !== undefined) {
          refused.push({
            index: item.index,
            path: dotted,
            reason: `removing ${dotted} would delete "${unpinned.leaf}", which is not optimizable: a routed eval PINS ${unpinned.pattern}, so unpinning it makes every later measured delta incomparable. Replace the block carrying the spec's existing seed instead, or remove the seed by hand.`,
            admissibleNearby: admissibleNear(spec.target, item.path),
          });
        }
      }
    }
    if (refused.length > 0) {
      return json({
        ok: false,
        target: spec.target,
        applied: 0,
        wrote: false,
        refused,
        note: "nothing was applied - a batch is all or nothing, so one refused path leaves the file untouched",
      });
    }

    let current = original;
    const applied: Array<Record<string, unknown>> = [];
    for (const item of prepared) {
      // Recomputed against the RUNNING text, not the original: an earlier
      // patch in the same batch can create the key this one addresses, and an
      // "add" onto a key that now exists is refused by the CST.
      const op: SpecPatch["op"] = item.explicitOp
        ? item.op
        : specHasPath(current, item.path)
          ? "replace"
          : "add";
      const patch: SpecPatch = { ...item.patch, op };
      try {
        current = applySpecPatch(current, patch).yaml;
      } catch (err) {
        return json({
          ok: false,
          target: spec.target,
          applied: 0,
          wrote: false,
          failedAt: {
            index: item.index,
            path: item.path.join("."),
            op,
            reason: (err as Error).message,
          },
          note: "nothing was written: the batch is applied to an in-memory document that is re-validated after every patch, and only a batch that survives all of them reaches the file",
        });
      }
      applied.push({ index: item.index, path: item.path.join("."), op });
    }
    // Each patch was judged against the file; the batch as a whole must not
    // move a human-owned leaf either (two patches that each look safe).
    const drift = ownedLeafDrift(originalDocument, plainDocument(current), spec.target);
    if (drift !== undefined) {
      return json({
        ok: false,
        target: spec.target,
        applied: 0,
        wrote: false,
        refused: [
          {
            path: drift.leaf,
            reason: `the batch as a whole would change ${drift.leaf}, which is ${drift.rule === "refused-leaf" ? "not optimizable" : "human-owned"}: a model turn cannot write it (${drift.reason}).`,
            humanOwned: drift.reason,
          },
        ],
        note: "nothing was applied - a batch is all or nothing, so one refused path leaves the file untouched",
      });
    }

    const diff = diffSpecYaml(original, current).map((d) => ({
      kind: d.kind,
      path: d.path,
      ...(d.before !== undefined ? { before: d.before } : {}),
      ...(d.after !== undefined ? { after: d.after } : {}),
    }));
    const unchanged = current === original;
    const dryRun = input.dryRun ?? true;

    if (input.path === undefined) {
      return json({
        ok: true,
        target: spec.target,
        applied: applied.length,
        patches: applied,
        changed: !unchanged,
        diff,
        wrote: false,
        wroteReason:
          'the spec was passed inline as "spec", so there is no file to write - the patched text is returned here',
        yaml: current,
      });
    }
    if (dryRun) {
      return json({
        ok: true,
        target: spec.target,
        applied: applied.length,
        patches: applied,
        changed: !unchanged,
        diff,
        wrote: false,
        wroteReason: "dryRun (the default) - pass dryRun: false to write this same text",
        yaml: current,
      });
    }

    if (unchanged) {
      // A no-op write is not free: `BundleFreshness` and the CLI's staleness
      // checks compare the spec's mtime against the compiled bundle's, so
      // rewriting byte-identical content would make every bundle in the fleet
      // look stale. A patch that changed nothing changes nothing on disk.
      return json({
        ok: true,
        target: spec.target,
        applied: applied.length,
        patches: applied,
        changed: false,
        diff,
        wrote: false,
        wroteReason:
          "the patched document is byte-identical to the file, so it was not rewritten - an mtime bump would make the compiled bundle look stale",
      });
    }

    // Contained exactly as every read here is, then committed through the
    // spec commit helper against the revision of the text this call read: a
    // spec changed meanwhile is left as it is and the result kept as a draft.
    const safe = resolveInput(toolName, input.path);
    if (!safe.ok) {
      return json({
        ok: false,
        target: spec.target,
        applied: applied.length,
        patches: applied,
        diff,
        wrote: false,
        error: safe.message,
        note: "the patched document is valid; only the write failed. Re-run with dryRun to recover the text",
      });
    }
    const committed = await commitSpec(
      { specPath: safe.value.real },
      { kind: "text", text: current },
      { expectedRev: specRev(original), writer: "tool.SpecPatchApply", actor: { kind: "agent" } },
    );
    if (!committed.ok) {
      const draft =
        committed.draft !== undefined
          ? toPosix(relative(workspaceRoot(), committed.draft.path))
          : undefined;
      return json({
        ok: false,
        target: spec.target,
        applied: applied.length,
        patches: applied,
        diff,
        wrote: false,
        code: committed.code,
        error:
          committed.code === "conflict"
            ? `"${renderPath(input.path)}" changed after this call read it, so nothing was written`
            : `"${renderPath(input.path)}" was not written: ${committed.reason}`,
        ...(draft !== undefined ? { draft } : {}),
        note:
          committed.code === "conflict"
            ? "the patched document is kept as a draft; re-read the spec and apply the patches again"
            : "the patched document is valid; only the write failed. Re-run with dryRun to recover the text",
      });
    }
    return json({
      ok: true,
      target: spec.target,
      applied: applied.length,
      patches: applied,
      changed: !unchanged,
      diff,
      wrote: { path: renderPath(input.path), bytes: Buffer.byteLength(current, "utf8") },
    });
  },
});

// ---------------------------------------------------------------------------
// SpecUpgrade
// ---------------------------------------------------------------------------

export const specUpgrade: RegisteredTool = buildTool({
  name: "SpecUpgrade",
  description:
    "Report the post-release upgrade notes that actually apply to one spec, and whether every note that applies has been acknowledged (notesCleared). Use after a CLI release to find out what a release changed FOR THIS SPEC - each note's detector runs against the file, so a spec that is unaffected gets an empty list and the releases that were checked. It is read-only and writes nothing. notesCleared is the NOTE gate only, never a go-ahead: it does NOT run the schema migration chain, because the migration engine is not a dependency of this package, so the schema-version drift comes back as undetermined rather than guessed - run `crewhaus upgrade` for that verdict and for the migration itself. A spec no detector could read - unparseable YAML, or a top level that is not a mapping - is a refusal, never the empty note list that would read as a clean bill of health.",
  inputSchema: z.object({
    ...specSourceFields,
    acknowledgedNoteIds: z
      .array(z.string().min(1).max(200))
      .max(64)
      .optional()
      .describe(
        "note ids the caller has already handled. Any applicable note NOT listed here lands in blockedBy and holds `notesCleared` at false - an unknown note fails closed",
      ),
  }),
  readOnly: true,
  concurrencySafe: true,
  execute: async (input) => {
    const loaded = loadSpecText("SpecUpgrade", input);
    if (!loaded.ok) return loaded.message;
    const text = loaded.value;
    const inspected = inspectSpec(text);
    // `collectUpgradeNotes` answers "[]" for unparseable YAML, which reads
    // exactly like "no notes apply". Refusing here is what keeps the two
    // apart - the caller must not learn "you are up to date" from a file the
    // detectors could not read.
    if (inspected.yamlError !== undefined) {
      return json({
        ok: false,
        error: `the spec is not parseable YAML, so no note detector could run against it: ${inspected.yamlError}`,
      });
    }
    // The SECOND way `collectUpgradeNotes` answers "[]" without looking: every
    // detector starts by reading the document as an object and gives up when
    // the root is a sequence, a scalar, or empty. That is YAML, so the syntax
    // guard above does not catch it, and the empty note list it produces is
    // indistinguishable from a clean bill of health - which an unattended
    // upgrade driver reads as "go". A schema-invalid MAPPING is deliberately
    // still accepted: the detectors read it, and a spec written for an older
    // schema is the main reason to ask for notes at all.
    if (inspected.rootIsNotAMapping === true) {
      return json({
        ok: false,
        error: `the spec's top level is not a mapping (${inspected.schemaError}), so every release-note detector gave up before reading it. The empty note list that produces is NOT "no notes apply" - nothing was checked.`,
      });
    }

    const notes = collectUpgradeNotes(text);
    const acknowledged = new Set(input.acknowledgedNoteIds ?? []);
    const blockedBy = notes.filter((n) => !acknowledged.has(n.id)).map((n) => n.id);
    const specVersion = inspected.spec?.version;

    return json({
      ok: true,
      // The NOTE gate, and ONLY that. Deliberately not a bare `ready`: the
      // go/no-go for an unattended upgrade also needs the schema-migration
      // verdict below, which this package cannot compute, and a boolean
      // called `ready` sitting beside `determined: false` is exactly the
      // "could not tell, answered yes" shape this package exists to refuse.
      notesCleared: blockedBy.length === 0,
      blockedBy,
      // Which releases were CHECKED, so an empty note list is "these
      // detectors ran and none fired", not "nothing looked".
      releasesChecked: UPGRADE_NOTES_TABLE.map((r) => r.release),
      noteCount: notes.length,
      notes: notes.map((n) => ({
        id: n.id,
        release: n.release,
        title: n.title,
        body: n.body,
        acknowledged: acknowledged.has(n.id),
      })),
      specVersion:
        specVersion !== undefined
          ? { known: true, version: specVersion }
          : {
              known: false,
              reason:
                inspected.spec !== undefined
                  ? "the spec carries no `version:` stamp (an unversioned spec reads as v0)"
                  : `the spec does not satisfy the schema, so its version stamp was not read: ${inspected.schemaError}`,
            },
      schemaMigration: {
        determined: false,
        reason:
          "the migration chain and the current schema version live in @crewhaus/migration-engine, which this package does not depend on. Whether this spec is behind, level with, or ahead of the CLI's schema was NOT determined here - run `crewhaus upgrade` (dry-run) for that verdict; it also applies the migration.",
      },
    });
  },
});

// ---------------------------------------------------------------------------
// SpecAdvise
// ---------------------------------------------------------------------------

export const specAdvise: RegisteredTool = buildTool({
  name: "SpecAdvise",
  operativeArgs: [
    { field: "path", kind: "path" },
    {
      field: "sessionsDir",
      kind: "path",
      default: DEFAULT_SESSIONS_DIR,
      relocates: true,
      beneath: "all",
    },
    {
      field: "auditDir",
      kind: "path",
      default: DEFAULT_AUDIT_DIR,
      relocates: true,
      beneath: "all",
    },
  ],
  description:
    "Mine a harness's own session logs with the shipped advice rules and return ranked findings, each with the counts it fired on and either an applyable spec patch or advice text. Use to answer 'what should this spec change' from evidence rather than opinion: every finding carries its thresholds and evidence, and every emitted patch is pre-validated against the same allow-list SpecPatchApply enforces, so a patch here is one that applies. It reports what it could NOT read - unreadable logs, a missing directory, a spec that would not parse - because a clean bill of health from an empty read is the one answer worth nothing. The model_pool reward-scoreboard rules cannot fire here: that store is not a dependency of this package, and the result says so rather than reporting no routing findings.",
  inputSchema: z.object({
    spec: z
      .string()
      .optional()
      .describe("the spec YAML text, inline; without a spec every finding is advice text"),
    path: z.string().optional().describe("path to the spec file instead"),
    sessionsDir: z
      .string()
      .optional()
      .describe(`directory of session .jsonl logs (default ${DEFAULT_SESSIONS_DIR})`),
    auditDir: z
      .string()
      .optional()
      .describe(`directory of audit .jsonl records (default ${DEFAULT_AUDIT_DIR})`),
    maxFiles: z
      .number()
      .int()
      .positive()
      .max(5000)
      .optional()
      .describe(`.jsonl files read per directory (default ${DEFAULT_MAX_FILES})`),
    limit: z
      .number()
      .int()
      .positive()
      .max(500)
      .optional()
      .describe(`findings returned (default ${DEFAULT_FINDING_LIMIT}, ranked worst first)`),
    generatedAt: z
      .string()
      .max(64)
      .optional()
      .describe(
        "timestamp stamped into the suggestions payload. Omitted, the payload carries none - this tool has no clock of its own",
      ),
  }),
  readOnly: true,
  concurrencySafe: true,
  execute: async (input) => {
    const toolName = "SpecAdvise";
    const maxFiles = input.maxFiles ?? DEFAULT_MAX_FILES;

    const sessionsRel = input.sessionsDir ?? DEFAULT_SESSIONS_DIR;
    const everySession = readJsonlDirectory(
      toolName,
      sessionsRel,
      parseJsonlObjects,
      MAX_LOG_BYTES,
      maxFiles,
      DEFAULT_MAX_TOTAL_BYTES,
    );
    const auditRel = input.auditDir ?? DEFAULT_AUDIT_DIR;
    const auditDir = readJsonlDirectory(
      toolName,
      auditRel,
      parseJsonlObjects,
      MAX_LOG_BYTES,
      maxFiles,
      DEFAULT_MAX_TOTAL_BYTES,
    );

    // Nothing is learned from a conversation that used a person's profile, nor from one it
    // started; when which ones did can't be told, from none.
    const people = touchedForLogsIn(sessionsRel, process.cwd(), process.env);
    const conversationOf = (name: string): string => name.replace(/(?:\.events)?\.jsonl$/, "");
    const logs = everySession.files.filter(({ name }) => !isBesideLogs(name));
    // A conversation is its log and the trace beside it: when either says it, both go, also
    // where a cap stopped the read between the two.
    const said = new Map(everySession.files.map(({ name, usedProfile }) => [name, usedProfile]));
    const saysUse = (name: string): boolean => {
      const known = said.get(name);
      if (known !== undefined || everySession.truncated === undefined) return known === true;
      const read = readContained(toolName, `${sessionsRel}/${name}`, MAX_LOG_BYTES);
      return read.ok && saysPeopleUse(read.value);
    };
    const gone = new Set(
      [...new Set(logs.map(({ name }) => conversationOf(name)))].filter(
        (id) =>
          leavesConversation(people, id) || saysUse(`${id}.jsonl`) || saysUse(`${id}.events.jsonl`),
      ),
    );
    const learned = logs.filter(({ name }) => !gone.has(conversationOf(name)));
    const conversationsLeftOut = logs.length - learned.length;
    const sessionDir = { ...everySession, files: learned };

    const sessions: SessionEvents[] = sessionDir.files.map((f) => ({
      sessionId: f.name.replace(/\.jsonl$/, ""),
      objects: f.lines,
    }));
    const auditObjects = auditDir.files.flatMap((f) => [...f.lines]);

    // The spec is optional: mining must not block on it, exactly as the CLI's
    // advise does. But a spec that was GIVEN and did not parse is reported -
    // silently downgrading every patch to advice would look like a healthy run.
    let spec: Spec | undefined;
    let specText: string | undefined;
    let specNote: string | undefined;
    if (input.spec !== undefined || input.path !== undefined) {
      const loaded = loadSpecText(toolName, { spec: input.spec, path: input.path });
      if (!loaded.ok) {
        specNote = `${loaded.message} - every finding is advice text, and no patch was proposed`;
      } else {
        const inspected = inspectSpec(loaded.value);
        if (inspected.spec === undefined) {
          specNote = `the spec did not parse (${inspected.yamlError ?? inspected.schemaError}) - every finding is advice text, and no patch was proposed`;
        } else {
          spec = inspected.spec;
          specText = loaded.value;
        }
      }
    }

    // 0.8.0 §9.3 (review I63) — the provability gate's unmet REASONS live in
    // the proof bundles its failing `provability_graded` lines point at (the
    // lines carry counts only), so the pressure finding can name the dominant
    // reason and key its advice to it only once those are read — exactly as
    // `crewhaus advise` does. Each is read through the same containment as
    // every other path, and one that could not be read is NAMED: a bundle
    // nobody read is not a bundle with no unmet claims.
    const baseCtx = buildAdviceContext(sessions, auditObjects);
    const bundlePaths = baseCtx.provability?.failingBundlePaths ?? [];
    const bundles: unknown[] = [];
    const unreadableBundles: Array<{ path: string; reason: string }> = [];
    for (const bundlePath of bundlePaths.slice(0, maxFiles)) {
      const read = readContained(toolName, bundlePath, MAX_LOG_BYTES);
      if (!read.ok) {
        unreadableBundles.push({ path: renderPath(bundlePath), reason: read.message });
        continue;
      }
      try {
        bundles.push(JSON.parse(read.value));
      } catch {
        unreadableBundles.push({ path: renderPath(bundlePath), reason: "not parseable JSON" });
      }
    }
    const bundlesPastCap = Math.max(0, bundlePaths.length - maxFiles);
    const ctx = withProvabilityBundles(baseCtx, bundles);
    const specTextForOps = specText;
    const findings: AdviceFinding[] = runAdviceRules(ctx, {
      ...(spec !== undefined ? { spec } : {}),
      ...(spec !== undefined && specTextForOps !== undefined
        ? { specHasPath: (p: readonly string[]) => specHasPath(specTextForOps, p) }
        : {}),
    });
    const limit = input.limit ?? DEFAULT_FINDING_LIMIT;
    const shown = findings.slice(0, limit);
    const suggestions = buildSuggestionsFile(
      findings,
      ctx.sessionIds,
      input.generatedAt ?? "",
    ).suggestions;

    const malformedLines = sessionDir.files.reduce((sum, f) => sum + f.malformed, 0);
    const auditMalformedLines = auditDir.files.reduce((sum, f) => sum + f.malformed, 0);
    const incomplete: string[] = [];
    if (sessionDir.unavailable !== undefined)
      incomplete.push(`sessions: ${sessionDir.unavailable}`);
    if (sessionDir.truncated !== undefined) incomplete.push(`sessions: ${sessionDir.truncated}`);
    // The audit directory is optional context - no shipped rule fires on it,
    // and most harnesses have none - so its ABSENCE is reported under
    // `sources` but only counts against `complete` when the caller named a
    // directory and therefore expected one. A default that is merely absent is
    // not an incomplete read.
    //
    // That exemption covers absence and NOTHING ELSE. A directory that existed
    // and was read in PART is a partial read whoever named it, and it used to
    // ride the same field and the same `input.auditDir !== undefined` gate - so
    // a default `.crewhaus/audit` truncated at maxFiles came back with
    // `complete: true` and an `auditRecords` count of the fraction that was
    // read. Same for lines inside a file that was read: an audit log with
    // corrupt records is not an audit log with fewer records.
    if (auditDir.unavailable !== undefined && input.auditDir !== undefined) {
      incomplete.push(`audit: ${auditDir.unavailable}`);
    }
    if (auditDir.truncated !== undefined) incomplete.push(`audit: ${auditDir.truncated}`);
    if (conversationsLeftOut > 0) {
      incomplete.push(
        `${conversationsLeftOut} session log(s) were left out: their conversations used a person's profile, or may have`,
      );
    }
    for (const u of sessionDir.unreadable) incomplete.push(`sessions/${u.name}: ${u.reason}`);
    for (const u of auditDir.unreadable) incomplete.push(`audit/${u.name}: ${u.reason}`);
    if (malformedLines > 0) {
      incomplete.push(`${malformedLines} session line(s) were not parseable JSON and were skipped`);
    }
    if (auditMalformedLines > 0) {
      incomplete.push(
        `${auditMalformedLines} audit line(s) were not parseable JSON and were skipped`,
      );
    }
    for (const u of unreadableBundles) incomplete.push(`proof bundle ${u.path}: ${u.reason}`);
    if (bundlesPastCap > 0) {
      incomplete.push(
        `proof bundles: only the first ${maxFiles} of ${bundlePaths.length} failing turns' bundles were read (maxFiles)`,
      );
    }
    if (specNote !== undefined) incomplete.push(specNote);
    if (findings.length > shown.length) {
      incomplete.push(`${findings.length - shown.length} finding(s) past limit ${limit}`);
    }

    return json({
      ok: true,
      // False whenever anything the rules would have mined was not mined. A
      // caller must never read "0 findings" as "healthy" without this.
      complete: incomplete.length === 0,
      incomplete,
      sessionsMined: sessions.length,
      sessionIds: ctx.sessionIds,
      auditRecords: auditObjects.length,
      findingCount: findings.length,
      patchCount: suggestions.length,
      findings: shown.map((f) => ({
        id: f.id,
        severity: f.severity,
        summary: f.summary,
        evidence: f.evidence,
        counts: f.counts,
        suggestion:
          f.suggestion.kind === "spec-patch"
            ? {
                kind: "spec-patch",
                patch: {
                  target: f.suggestion.patch.target,
                  path: f.suggestion.patch.path,
                  op: f.suggestion.patch.op,
                  value: f.suggestion.patch.value,
                  ...(f.suggestion.patch.rationale !== undefined
                    ? { rationale: f.suggestion.patch.rationale }
                    : {}),
                },
              }
            : { kind: "advice", text: f.suggestion.text },
      })),
      ...(input.generatedAt !== undefined ? { generatedAt: input.generatedAt } : {}),
      sources: {
        sessions: {
          dir: sessionDir.dir,
          files: sessionDir.files.length,
          ...(conversationsLeftOut > 0 ? { leftOut: conversationsLeftOut } : {}),
          malformedLines,
          unreadable: sessionDir.unreadable,
          ...(sessionDir.unavailable !== undefined ? { unavailable: sessionDir.unavailable } : {}),
          ...(sessionDir.truncated !== undefined ? { truncated: sessionDir.truncated } : {}),
        },
        audit: {
          dir: auditDir.dir,
          files: auditDir.files.length,
          malformedLines: auditMalformedLines,
          unreadable: auditDir.unreadable,
          ...(auditDir.unavailable !== undefined ? { unavailable: auditDir.unavailable } : {}),
          ...(auditDir.truncated !== undefined ? { truncated: auditDir.truncated } : {}),
        },
        spec: {
          given: input.spec !== undefined || input.path !== undefined,
          parsed: spec !== undefined,
          ...(specNote !== undefined ? { reason: specNote } : {}),
        },
        // The persisted proof bundles of the gate's failing turns: where the
        // provability-pressure finding's unmet reasons come from.
        proofBundles: {
          failing: bundlePaths.length,
          read: bundles.length,
          unreadable: unreadableBundles,
          ...(bundlesPastCap > 0 ? { notRead: bundlesPastCap } : {}),
        },
        routingScoreboard: {
          read: false,
          reason:
            "the model_pool reward scoreboard lives in @crewhaus/routing-store, which this package does not depend on. The pool rules (policy upgrade, candidate demotion, stale exploitation) mine that store and therefore did NOT run - their silence here is not evidence that routing is healthy. Run `crewhaus advise` for those.",
        },
      },
    });
  },
});

// ---------------------------------------------------------------------------
// DoctorFix
// ---------------------------------------------------------------------------

/** The four mechanical repairs, as ids a caller selects. */
const FIX_IDS = ["scaffold-spec", "crewhaus-dirs", "tool-scope", "env-stubs"] as const;
type FixId = (typeof FIX_IDS)[number];

/**
 * An env var NAME, and nothing else.
 *
 * `planEnvStubs` writes `# ${name}=` verbatim, so a name carrying a newline
 * would append arbitrary lines to the operator's `.env` - including a line
 * that is not commented out. The name is therefore parsed to a shape before
 * it is handed over, and the value side does not exist in this schema at all:
 * there is nowhere to pass a secret to this tool.
 */
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;
/** A spec name is interpolated into `name: ${x}` in scaffolded YAML. */
const SPEC_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const doctorFix: RegisteredTool = buildTool({
  name: "DoctorFix",
  operativeArgs: [
    { field: "specPath", kind: "path", default: DEFAULT_SPEC_FILE },
    { field: "crewhausDir", kind: "path", default: DEFAULT_CREWHAUS_DIR },
    { field: "envPath", kind: "path", default: DEFAULT_ENV_FILE },
  ],
  description:
    "Apply the mechanical repairs `crewhaus doctor` only prints: scaffold a missing spec, create the state directory, mark an outward-reaching tool `scope: external` in the spec, and append COMMENTED env stubs for missing provider credentials. Use when doctor reported a finding that has a deterministic fix and you want it made rather than described. Defaults to a DRY RUN that reports the exact bytes each change would write, produced by running the real fixer against an in-memory overlay - the preview is the write, not a rendering of it. It never writes a credential VALUE (stubs are commented out and there is no field to pass one), never touches a tool it cannot name safely, and applies nothing at all if any selected fix fails.",
  inputSchema: z.object({
    fixes: z
      .array(z.enum(FIX_IDS))
      .min(1)
      .describe(
        "which repairs to run. Order is fixed regardless of how they are listed, so a scaffolded spec exists before a scope fix patches it",
      ),
    specPath: z.string().optional().describe(`the spec file (default ${DEFAULT_SPEC_FILE})`),
    specName: z
      .string()
      .max(64)
      .optional()
      .describe("name for a scaffolded spec (default: the working directory's name)"),
    crewhausDir: z
      .string()
      .optional()
      .describe(`the state directory (default ${DEFAULT_CREWHAUS_DIR})`),
    envPath: z.string().optional().describe(`the env file (default ${DEFAULT_ENV_FILE})`),
    toolNames: z
      .array(z.string().min(1).max(128))
      .max(64)
      .optional()
      .describe("tools to mark scope: external - required by the tool-scope fix"),
    envVars: z
      .array(z.string().min(1).max(128))
      .max(64)
      .optional()
      .describe(
        "env var NAMES to stub, commented out - required by the env-stubs fix. Names only: this tool has no field for a value",
      ),
    dryRun: z
      .boolean()
      .optional()
      .describe(
        "default TRUE. The dry run executes the same fixers against an in-memory overlay and reports what they wrote; dryRun: false commits those exact bytes",
      ),
  }),
  destructive: true,
  execute: async (input) => {
    const toolName = "DoctorFix";
    const selected = new Set<FixId>(input.fixes);
    const specPath = input.specPath ?? DEFAULT_SPEC_FILE;
    const crewhausDir = input.crewhausDir ?? DEFAULT_CREWHAUS_DIR;
    const envPath = input.envPath ?? DEFAULT_ENV_FILE;
    const specName = input.specName ?? basename(process.cwd());

    // -- input validation, all of it before any planner runs --
    const problems: string[] = [];
    for (const rel of [specPath, crewhausDir, envPath]) {
      const safe = resolveInput(toolName, rel);
      if (!safe.ok) problems.push(safe.message);
    }
    if (selected.has("scaffold-spec") && !SPEC_NAME_RE.test(specName)) {
      problems.push(
        `specName ${JSON.stringify(renderPath(specName))}${input.specName === undefined ? " (defaulted from the working directory's name)" : ""} is not a plain name - it is interpolated into the scaffolded YAML, so it must match ${SPEC_NAME_RE.source}`,
      );
    }
    if (selected.has("tool-scope") && (input.toolNames ?? []).length === 0) {
      problems.push('the "tool-scope" fix needs toolNames');
    }
    if (selected.has("env-stubs") && (input.envVars ?? []).length === 0) {
      problems.push('the "env-stubs" fix needs envVars');
    }
    for (const name of input.envVars ?? []) {
      if (!ENV_NAME_RE.test(name)) {
        problems.push(
          `envVars entry ${JSON.stringify(renderPath(name))} is not an env var name (${ENV_NAME_RE.source}) - a name is written into .env verbatim, so anything else could inject a line`,
        );
      }
    }
    if (problems.length > 0) {
      return json({ ok: false, wrote: false, problems });
    }

    // The only files a fixer reads are a spec and a `.env`; the default cap is
    // the spec cap, which is the larger of the two.
    const fs = createOverlayFs(toolName);
    const actions: FixAction[] = [];
    const skipped: Array<{ readonly fix: FixId; readonly reason: string }> = [];

    /**
     * Plan a fix and RUN it immediately, against the overlay.
     *
     * Planning the whole batch first and applying afterwards was the obvious
     * shape and the wrong one: the scope fixer asks the seam whether the spec
     * exists, and a scaffold planned-but-not-yet-applied has not created it,
     * so a two-phase batch skipped the scope fix with "the spec does not
     * exist" while writing that very spec. Each fix therefore lands in the
     * overlay before the next one is planned - in dry-run and real mode
     * alike, since the overlay is where both of them run.
     */
    const runFix = (action: FixAction | undefined, onSkip: string, fix: FixId): void => {
      if (action === undefined) {
        skipped.push({ fix, reason: onSkip });
        return;
      }
      try {
        action.apply();
      } catch (err) {
        throw new Error(`[${action.check}] ${action.summary} failed: ${(err as Error).message}`);
      }
      actions.push(action);
    };

    // Fixed order, independent of how the caller listed them: the scaffolded
    // spec has to exist before a scope fix reads it, and the overlay is what
    // lets the second see the first.
    try {
      if (selected.has("scaffold-spec")) {
        runFix(
          planScaffoldSpec({ fs, specPath, specName }),
          `"${renderPath(specPath)}" already exists`,
          "scaffold-spec",
        );
      }
      if (selected.has("crewhaus-dirs")) {
        runFix(
          planCrewhausDirs({ fs, crewhausDir }),
          `"${renderPath(crewhausDir)}" already exists`,
          "crewhaus-dirs",
        );
      }
      if (selected.has("tool-scope")) {
        // The spec has to be there to patch. Without this the fixer's apply()
        // throws mid-batch, which is a refusal dressed as a crash.
        if (!fs.exists(specPath)) {
          skipped.push({
            fix: "tool-scope",
            reason: `"${renderPath(specPath)}" does not exist - scaffold it first, or point specPath at the spec`,
          });
        } else {
          const inspected = inspectSpec(fs.read(specPath));
          if (inspected.spec === undefined) {
            skipped.push({
              fix: "tool-scope",
              reason: `"${renderPath(specPath)}" does not parse (${inspected.yamlError ?? inspected.schemaError}), so its target is unknown and no patch can be validated`,
            });
          } else {
            for (const raw of input.toolNames ?? []) {
              runFix(
                planScopeFix({
                  fs,
                  specPath,
                  specTarget: inspected.spec.target,
                  toolName: raw,
                }),
                `${JSON.stringify(renderPath(raw))} is not a plain tool identifier, or is a dynamic mcp__ sink - those are definitionally external and need a human's vetting, not a mechanical stamp`,
                "tool-scope",
              );
            }
          }
        }
      }
      if (selected.has("env-stubs")) {
        runFix(
          planEnvStubs({ fs, envPath, neededVars: input.envVars ?? [] }),
          `every name is already present in "${renderPath(envPath)}", set or commented`,
          "env-stubs",
        );
      }
    } catch (err) {
      return json({
        ok: false,
        wrote: false,
        error: (err as Error).message,
        note: "nothing was written: every fix runs against an in-memory overlay first, and a batch with a failing fix is never committed",
      });
    }

    const captured = fs.captured();

    // THE INVARIANT THIS PACKAGE CLAIMS, ENFORCED WHERE IT BELONGS. DoctorFix
    // is gated not by OPTIMIZABLE_PATHS but by being a closed set of fixers
    // "whose every write is re-validated through parseSpec" - and that was only
    // true of `planScopeFix`, which re-validates inside `applySpecPatch`.
    // `planScaffoldSpec` writes raw text, so a `specName` that is a YAML scalar
    // of the wrong TYPE - `123`, `true`, `1.5`, `0x10`, and above all the
    // DEFAULT, which is the working directory's basename - produced `name: 123`
    // and a spec that does not parse, reported as ok:true and committed.
    // Charset validation could not have caught it: the name passed
    // SPEC_NAME_RE, the DOCUMENT is what failed. So the document is what gets
    // checked, through the same `parseSpec` that is the authority everywhere
    // else - never a second list of names YAML happens to type oddly.
    const specKey = resolveInput(toolName, specPath);
    const specRel = specKey.ok ? specKey.value.rel : specPath;
    for (const w of captured) {
      if (w.kind !== "file" || w.path !== specRel) continue;
      const written = inspectSpec(w.content);
      if (written.spec === undefined) {
        return json({
          ok: false,
          wrote: false,
          error: `the spec these fixes produced does not parse (${written.yamlError ?? written.schemaError}), so it was not written${
            input.specName === undefined
              ? ' - specName defaulted to the working directory\'s name, and YAML does not read every name as a string (a directory called "2026" scaffolds a NUMBER). Pass specName explicitly.'
              : " - pass a specName YAML reads as a string"
          }`,
          note: "nothing was written: every fix runs against an in-memory overlay first, and a batch whose spec would not parse is never committed",
        });
      }
    }

    const changes = captured.map((w: CapturedWrite) =>
      w.kind === "dir"
        ? { kind: "dir" as const, path: w.path }
        : {
            kind: "file" as const,
            path: w.path,
            bytes: Buffer.byteLength(w.content, "utf8"),
            content:
              w.content.length > MAX_PREVIEW_CHARS
                ? `${w.content.slice(0, MAX_PREVIEW_CHARS)}...`
                : w.content,
            ...(w.content.length > MAX_PREVIEW_CHARS ? { contentTruncated: true } : {}),
          },
    );
    const plan = {
      fixes: actions.map((a) => ({ check: a.check, summary: a.summary, diff: a.diff })),
      skipped,
      changes,
    };
    // `formatFixPlan`'s boolean is "these were APPLIED", which is only known
    // AFTER the commit. Building the report beside the plan meant a batch whose
    // commit failed still carried the line "doctor --fix: applied 2 fix(es)"
    // next to `committed: []` - the prose half of the result asserting an
    // outcome the machine half denied, and the half a human reads first.
    const report = (appliedForReal: boolean): string => formatFixPlan(actions, appliedForReal);

    const dryRun = input.dryRun ?? true;
    if (dryRun) {
      return json({
        ok: true,
        dryRun: true,
        wrote: false,
        ...plan,
        report: report(false),
        note: "these are the exact bytes the fixers produced; dryRun: false commits them unchanged",
      });
    }
    if (captured.length === 0) {
      return json({
        ok: true,
        dryRun: false,
        wrote: false,
        ...plan,
        report: report(true),
        note: "nothing to fix",
      });
    }
    const commit = await commitWrites(
      toolName,
      captured,
      specKey.ok ? { path: specRel, baseRev: fs.baseRev(specRel) } : undefined,
    );
    const fullyCommitted = commit.error === undefined;
    return json({
      ok: fullyCommitted,
      dryRun: false,
      wrote: commit.committed.length > 0,
      committed: commit.committed,
      ...(commit.error !== undefined ? { error: commit.error } : {}),
      ...(commit.conflict !== undefined
        ? {
            code: "conflict",
            ...(commit.conflict.draft !== undefined ? { draft: commit.conflict.draft } : {}),
          }
        : {}),
      ...plan,
      // A failed commit renders the PLAN, not an applied report: the committed
      // list above is the record of what actually landed.
      report: report(fullyCommitted),
      ...(fullyCommitted
        ? {}
        : {
            note: "the commit did not finish, so `report` is the PLAN, not a record of what was applied - `committed` is that record",
          }),
    });
  },
});

/** Every tool this package registers, in the order a catalog should list them. */
export const SPECOPS_TOOLS: ReadonlyArray<RegisteredTool> = Object.freeze([
  doctorFix,
  specAdvise,
  specPatchApply,
  specUpgrade,
]);
