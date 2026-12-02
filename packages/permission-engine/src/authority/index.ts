/**
 * `@crewhaus/permission-engine/authority` — the agreement in `permissions.authority` turned
 * into ordinary permission rules, and its decision policy as a bundle carries it (#514,
 * #517).
 *
 * Every tool has an action class ({@link actionClassOf}): research, draft, publish, ship or
 * govern. A preset ({@link PRESETS}) and the agreement's classes give each class a policy;
 * {@link expandAuthority} writes the rules after the spec's own, in this order, the first
 * match winning:
 *
 *   1. the spec's own `rules`, as written;
 *   2. `alwaysAsk` for every `ship` and `govern` tool the spec carries, and for the fixed
 *      ship commands on `Bash` and `RunCommand` ({@link SHIP_COMMANDS});
 *   3. `alwaysAllow` for each class that runs on its own, scoped by its limits: research
 *      `sources`, draft `commands`, publish `destinations` ({@link DESTINATION_TOOLS});
 *   4. `alwaysAsk` for the rest of each class that asks, and for every publishing tool when
 *      publishing runs on its own (anything not named asks).
 *
 * A preset never makes `ship` run on its own or `govern` anyone's but the owner's, and the
 * sandbox floor still refuses a sandboxed tool with no sandbox: a generated allow lifts no
 * floor. Rules are written only for tools the spec carries; an MCP server's tools publish
 * and ask unless the agreement places them.
 *
 * Pure data and functions: no filesystem, no runtime.
 */
import type {
  IrActionClass,
  IrClassPolicy,
  IrDecisionPolicy,
  IrPermissionRule,
  IrPermissions,
} from "@crewhaus/ir";
import { policyRevision } from "@crewhaus/ir/policy";
import { BUILTIN_TOOLS, shipCommandFamilyOf } from "@crewhaus/tool-categories";
import {
  compilePattern,
  escapeGlobLiteral,
  matchesToolName,
} from "@crewhaus/tool-permission-matcher";
import { TOOL_FLAGS, TOOL_FLAGS_BY_NAME } from "@crewhaus/tool-registry-manifest/flags";
import type { PermissionRule } from "../index";
import {
  ACTION_CLASSES,
  type ActionClass,
  type DecisionPolicyLiteral,
  actionClassOf,
  resolveActionClass,
} from "./classes";
import { guardsOverridden } from "./override";

export * from "./classes";
export { SHIP_COMMAND_FAMILIES, shipCommandFamilyOf } from "@crewhaus/tool-categories";
export { type ProposedAllow, guardsOverridden, overrideNote } from "./override";

export type Preset = "observe" | "prepare" | "operate";
export type ClassPolicy = IrClassPolicy;

/** The five rows a person reads, in order, with what each class covers. */
export const CLASS_ROWS: Readonly<
  Record<ActionClass, { readonly label: string; readonly covers: string }>
> = Object.freeze({
  research: { label: "Research and read", covers: "Reads files and sources, and reports." },
  draft: {
    label: "Draft and build",
    covers: "Writes in the workspace and runs the commands you list.",
  },
  publish: {
    label: "Open pull requests and post updates",
    covers: "Sends something outside: pull requests, messages, requests.",
  },
  ship: { label: "Merge, deploy or spend more", covers: "Merges, deploys, releases and pays." },
  govern: {
    label: "Change purpose, permissions or protected checks",
    covers: "Changes what the harness is for and what it may do.",
  },
});

/** The three presets: each class's policy, and what the preset says it does. */
export const PRESETS: Readonly<
  Record<
    Preset,
    {
      readonly label: string;
      readonly describe: string;
      readonly classes: Readonly<Record<ActionClass, ClassPolicy>>;
    }
  >
> = Object.freeze({
  observe: {
    label: "Observe",
    describe: "Reads and reports; asks before changing anything.",
    classes: { research: "auto", draft: "ask", publish: "ask", ship: "ask", govern: "owner" },
  },
  prepare: {
    label: "Prepare",
    describe:
      "Also drafts, and runs your project's checks in a sandbox or, if you allow it, on this computer. Publishes on its own only to the places this agreement names.",
    classes: { research: "auto", draft: "auto", publish: "ask", ship: "ask", govern: "owner" },
  },
  operate: {
    label: "Operate",
    describe: "Also opens pull requests and posts to the places you name.",
    classes: { research: "auto", draft: "auto", publish: "auto", ship: "ask", govern: "owner" },
  },
});

/** The agreement line that lets a project's checks run without a sandbox. */
export const LOCAL_CHECKS_LINE = "Runs your project's checks on this computer";

/** The ship row's copy: merging and deploying can be delegated; spending more never is. */
export const SHIP_ROW = Object.freeze({
  merge: "Merge or deploy — Asks a person, unless the owner delegates it",
  spend: "Spend more — Always asks",
});

/** Commands that merge, force-push, release, publish or promote: they always ask. */
export const SHIP_COMMANDS: readonly string[] = Object.freeze([
  "gh pr merge",
  "gh pr merge *",
  "git push --force",
  "git push --force *",
  "git push * --force",
  "git push * --force *",
  "git push --force-with-lease*",
  "git push * --force-with-lease*",
  "git push -f",
  "git push -f *",
  "git push * -f",
  "git push * -f *",
  "gh release create",
  "gh release create *",
  "npm publish",
  "npm publish *",
  "crewhaus deploy promote",
  "crewhaus deploy promote *",
  "crewhaus work merge",
  "crewhaus work merge *",
  "crewhaus work revert",
  "crewhaus work revert *",
]);

/** The tools whose command is a command line: only listed command prefixes run on their own. */
const COMMAND_TOOLS: ReadonlySet<string> = new Set(["Bash", "RunCommand"]);

/**
 * Where a destination lets the publish class run on its own: for each kind, the tools that
 * publish there and the pattern that names the place in their operative field.
 */
export const DESTINATION_TOOLS: Readonly<
  Record<
    "github" | "slack" | "email" | "url",
    { readonly tools: readonly string[]; readonly pattern: (place: string) => string }
  >
> = Object.freeze({
  github: {
    tools: [
      "IssueComment",
      "IssueCreate",
      "IssueUpdate",
      "PrComment",
      "PrCreate",
      "PrReviewSubmit",
      "PrUpdate",
    ],
    pattern: (repo) => `https://api.github.com/${escapeGlobLiteral(repo)}`,
  },
  slack: {
    tools: ["ChatPost", "ChatUpdate"],
    pattern: (channel) => `https://slack.com/${escapeGlobLiteral(channel)}`,
  },
  email: { tools: ["EmailSend"], pattern: (domain) => `*${escapeGlobLiteral(domain)}` },
  url: { tools: ["HttpRequest", "WebhookPost"], pattern: (glob) => glob },
});

/** A destination, split into its kind and its place; `undefined` for one that is not one. */
export function destinationOf(
  value: string,
): { readonly kind: keyof typeof DESTINATION_TOOLS; readonly place: string } | undefined {
  if (value.startsWith("github:")) return { kind: "github", place: value.slice(7) };
  if (value.startsWith("slack:")) return { kind: "slack", place: value.slice(6) };
  if (value.startsWith("email:")) return { kind: "email", place: value.slice(6) };
  if (value.startsWith("https://")) return { kind: "url", place: value };
  return undefined;
}

/** `permissions.authority` as the spec holds it. */
export type AuthorityBlock = {
  readonly preset?: Preset;
  readonly classes?: {
    readonly research?: { readonly policy?: "auto" | "ask"; readonly sources?: readonly string[] };
    readonly draft?: {
      readonly policy?: "auto" | "ask";
      readonly commands?: readonly string[];
      readonly checks_on?: "sandbox" | "this-computer";
    };
    readonly publish?: {
      readonly policy?: "auto" | "ask";
      readonly destinations?: readonly string[];
    };
    readonly ship?: { readonly policy?: "ask"; readonly decided_by?: "maintainer" | "owner" };
    readonly govern?: { readonly policy?: "owner" };
  };
  readonly tools?: Readonly<Record<string, ActionClass>>;
};

/** What the spec carries that the agreement writes rules for. */
export type CarriedTools = {
  /** Builtin spec keys (`workspacePublish`) or registered names, every site's. */
  readonly tools: readonly string[];
  /** The MCP servers the spec declares, by name. */
  readonly mcpServers?: readonly string[];
  /** The `owner/name` of each `repositories:` binding on GitHub. */
  readonly githubRepositories?: readonly string[];
  /** Whether a `repositories:` binding is on another host. */
  readonly otherHostRepositories?: boolean;
};

/** One generated rule, its class and what it does, for a person reading the preview. */
export type GeneratedRule = IrPermissionRule & {
  readonly class: ActionClass;
  readonly allows: string;
};

export type ExpandedAuthority = {
  readonly rules: readonly GeneratedRule[];
  readonly policy: Pick<
    IrDecisionPolicy,
    "preset" | "classOf" | "raises" | "classPolicy" | "allow" | "ask" | "limits" | "localChecks"
  >;
  /** Why a destination-scoped tool asks anyway (WorkspacePublish's bindings), for the preview. */
  readonly notes: readonly string[];
};

/** A tool the spec carries: its registered name and flags, when it is a builtin. */
type Carried = {
  readonly name: string;
  readonly readOnly: boolean;
  readonly scope?: string;
  readonly kinds: ReadonlySet<string>;
  readonly hasArgs: boolean;
  readonly explicit?: ActionClass;
  readonly mcp: boolean;
};

function builtinByKeyOrName(tool: string): { readonly key: string; readonly name: string } {
  const row = (BUILTIN_TOOLS as Readonly<Record<string, { readonly name: string }>>)[tool];
  if (row !== undefined) return { key: tool, name: row.name };
  const flags = TOOL_FLAGS_BY_NAME.get(tool);
  return flags !== undefined ? { key: flags.key, name: flags.name } : { key: tool, name: tool };
}

function carriedOf(tool: string): Carried {
  const { key, name } = builtinByKeyOrName(tool);
  const flags = TOOL_FLAGS[key];
  const row = (BUILTIN_TOOLS as Readonly<Record<string, { readonly actionClass?: ActionClass }>>)[
    key
  ];
  const args = flags?.operativeArgs ?? [];
  return {
    name,
    readOnly: flags?.readOnly ?? false,
    ...(flags?.scope !== undefined ? { scope: flags.scope } : {}),
    kinds: new Set(args.map((a) => a.kind)),
    hasArgs: args.length > 0,
    ...(row?.actionClass !== undefined ? { explicit: row.actionClass } : {}),
    mcp: name.startsWith("mcp__"),
  };
}

/** Each class's policy: the agreement's own, over the preset's, with ship and govern fixed. */
export function classPoliciesOf(
  block: AuthorityBlock,
): Readonly<Partial<Record<ActionClass, ClassPolicy>>> {
  const preset = block.preset === undefined ? undefined : PRESETS[block.preset].classes;
  const out: Partial<Record<ActionClass, ClassPolicy>> = {};
  for (const cls of ACTION_CLASSES) {
    if (cls === "ship") out.ship = "ask";
    else if (cls === "govern") out.govern = "owner";
    else {
      const own = block.classes?.[cls]?.policy;
      const policy = own ?? preset?.[cls];
      if (policy !== undefined) out[cls] = policy;
    }
  }
  return out;
}

const isUrl = (value: string): boolean =>
  value.startsWith("https://") || value.startsWith("http://");

const scopedAll = (tool: Carried): string => (tool.hasArgs ? `${tool.name}(**)` : tool.name);

/**
 * The rules an agreement writes for the tools a spec carries, in the order of the module
 * docblock, and the decision policy's parts the classes decide. Deterministic: the same
 * agreement and tools give the same rules in the same order.
 */
export function expandAuthority(block: AuthorityBlock, carried: CarriedTools): ExpandedAuthority {
  const classPolicy = classPoliciesOf(block);
  const placements = new Map<string, ActionClass>();
  for (const [tool, cls] of Object.entries(block.tools ?? {})) {
    placements.set(tool.startsWith("mcp__") ? tool : builtinByKeyOrName(tool).name, cls);
  }
  const seen = new Set<string>();
  const tools: Carried[] = [];
  for (const key of carried.tools) {
    const tool = carriedOf(key);
    if (seen.has(tool.name)) continue;
    seen.add(tool.name);
    tools.push(tool);
  }
  // An MCP tool the agreement places by name, then the server's own pattern.
  for (const server of [...new Set(carried.mcpServers ?? [])].sort()) {
    const prefix = `mcp__${server}__`;
    for (const placed of [...placements.keys()].sort()) {
      if (placed.startsWith(prefix) && placed !== `${prefix}*` && !seen.has(placed)) {
        seen.add(placed);
        tools.push({ name: placed, readOnly: false, kinds: new Set(), hasArgs: false, mcp: true });
      }
    }
    tools.push({
      name: `${prefix}*`,
      readOnly: false,
      kinds: new Set(),
      hasArgs: false,
      mcp: true,
    });
  }
  const classOf = new Map<string, ActionClass>();
  const classFor = (tool: Carried): ActionClass => {
    // A builtin's own ship or govern class is a floor no placement lowers.
    if (tool.explicit === "ship" || tool.explicit === "govern") return tool.explicit;
    const placed = placements.get(tool.name);
    if (placed !== undefined) return placed;
    if (tool.mcp) return "publish";
    return actionClassOf({
      readOnly: tool.readOnly,
      ...(tool.scope !== undefined ? { scope: tool.scope } : {}),
      ...(tool.explicit !== undefined ? { actionClass: tool.explicit } : {}),
    });
  };
  for (const tool of tools) {
    if (placements.has(tool.name) || tool.explicit !== undefined) {
      classOf.set(tool.name, classFor(tool));
    }
  }
  for (const [placed, cls] of placements) {
    if (placed.startsWith("mcp__") && placed.endsWith("__*")) classOf.set(placed, cls);
  }

  const shipAsks: GeneratedRule[] = [];
  const allows: GeneratedRule[] = [];
  const asks: GeneratedRule[] = [];
  const notes: string[] = [];
  const ask = (into: GeneratedRule[], pattern: string, cls: ActionClass, allowsText: string) =>
    into.push({ type: "alwaysAsk", pattern, class: cls, allows: allowsText });
  const allow = (pattern: string, cls: ActionClass, allowsText: string) =>
    allows.push({ type: "alwaysAllow", pattern, class: cls, allows: allowsText });

  const sources = block.classes?.research?.sources ?? [];
  const urlSources = sources.filter(isUrl);
  const pathSources = sources.filter((s) => !isUrl(s));
  const commands = block.classes?.draft?.commands ?? [];
  const destinations = (block.classes?.publish?.destinations ?? []).flatMap((d) => {
    const parsed = destinationOf(d);
    return parsed === undefined ? [] : [parsed];
  });
  const githubAllowed = new Set(
    destinations.filter((d) => d.kind === "github").map((d) => d.place),
  );

  const commandAllows = (tool: Carried): void => {
    if (classPolicy.draft !== "auto") return;
    for (const prefix of commands) {
      // The spec refuses such a prefix; a literal built by hand still gets no allow for it.
      if (shipCommandFamilyOf(prefix) !== undefined) continue;
      const literal = escapeGlobLiteral(prefix);
      allow(`${tool.name}(${literal})`, "draft", `Runs ${prefix} on its own`);
      allow(`${tool.name}(${literal} *)`, "draft", `Runs ${prefix} on its own`);
    }
  };

  for (const tool of tools) {
    const cls = classFor(tool);
    const policy = classPolicy[cls];
    // 2. Ship and govern always ask.
    if (cls === "ship" || cls === "govern") {
      ask(shipAsks, tool.name, cls, cls === "ship" ? "Asks a person first" : "Asks the owner");
      continue;
    }
    // A command line drafts only for the commands the agreement lists; a ship command asks.
    if (COMMAND_TOOLS.has(tool.name)) {
      for (const shipCommand of SHIP_COMMANDS) {
        ask(shipAsks, `${tool.name}(${shipCommand})`, "ship", "Asks a person first");
      }
      commandAllows(tool);
      if (policy !== undefined) ask(asks, tool.name, cls, "Asks first");
      continue;
    }
    // 3. What a class that runs on its own allows, within its limits.
    if (policy === "auto") {
      if (cls === "research") {
        if (tool.kinds.has("url")) {
          for (const src of urlSources)
            allow(`${tool.name}(${src})`, cls, `Reads ${src} on its own`);
        } else if (tool.kinds.has("path")) {
          const globs = pathSources.length > 0 ? pathSources : ["**"];
          for (const glob of globs) {
            allow(
              `${tool.name}(${glob})`,
              cls,
              glob === "**" ? "Reads the workspace on its own" : `Reads ${glob} on its own`,
            );
          }
        } else if (tool.mcp) {
          allow(tool.name, cls, "Runs on its own");
        } else if (tool.scope !== "external") {
          allow(scopedAll(tool), cls, "Runs on its own");
        }
      } else if (cls === "draft") {
        allow(tool.mcp ? tool.name : scopedAll(tool), cls, "Changes the workspace on its own");
      } else if (cls === "publish") {
        if (tool.name === "WorkspacePublish") {
          const repos = carried.githubRepositories ?? [];
          const every =
            repos.length > 0 &&
            carried.otherHostRepositories !== true &&
            repos.every((r) => githubAllowed.has(r));
          if (every) {
            allow(tool.name, cls, "Opens pull requests on its own to the repositories named");
          } else {
            notes.push(
              "WorkspacePublish asks: a repository it delivers to is not among the places this agreement names.",
            );
          }
        }
        for (const d of destinations) {
          const table = DESTINATION_TOOLS[d.kind];
          if (!table.tools.includes(tool.name)) continue;
          allow(
            `${tool.name}(${table.pattern(d.place)})`,
            cls,
            `Publishes to ${d.kind === "url" ? d.place : `${d.kind}:${d.place}`} on its own`,
          );
        }
      }
    }
    // 4. The rest of a class that asks, anything a publishing class does not name, and
    // anything outside the sources a research class is limited to.
    const limitedResearch =
      cls === "research" &&
      policy === "auto" &&
      sources.length > 0 &&
      (tool.kinds.has("url") || tool.kinds.has("path"));
    if (policy === "ask" || (cls === "publish" && policy === "auto") || limitedResearch) {
      ask(asks, tool.name, cls, "Asks first");
    }
  }
  const raises: Partial<Record<IrActionClass, "maintainer" | "owner">> = {
    ship: block.classes?.ship?.decided_by ?? "maintainer",
    govern: "owner",
  };
  const rules = dedupe([...shipAsks, ...allows, ...asks]);
  return {
    rules,
    policy: {
      ...(block.preset !== undefined ? { preset: block.preset } : {}),
      classOf: Object.fromEntries([...classOf].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
      raises,
      classPolicy,
      allow: rules.filter((r) => r.type === "alwaysAllow").map((r) => r.pattern),
      ask: rules.filter((r) => r.type === "alwaysAsk").map((r) => r.pattern),
      ...(sources.length > 0 ||
      commands.length > 0 ||
      (block.classes?.publish?.destinations ?? []).length > 0
        ? {
            limits: {
              ...(sources.length > 0 ? { sources: [...sources] } : {}),
              ...(commands.length > 0 ? { commands: [...commands] } : {}),
              ...((block.classes?.publish?.destinations ?? []).length > 0
                ? { destinations: [...(block.classes?.publish?.destinations ?? [])] }
                : {}),
            },
          }
        : {}),
      ...(block.classes?.draft?.checks_on === "this-computer"
        ? { localChecks: true as const }
        : {}),
    },
    notes,
  };
}

/** The first of each (type, pattern): a later copy can never match first. */
function dedupe(rules: readonly GeneratedRule[]): GeneratedRule[] {
  const seen = new Set<string>();
  const out: GeneratedRule[] = [];
  for (const rule of rules) {
    const key = `${rule.type}\u0000${rule.pattern}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(rule);
  }
  return out;
}

/** The tool a pattern names, and its argument when it has one. */
function partsOf(pattern: string): { readonly tool: string; readonly arg?: string } {
  const open = pattern.indexOf("(");
  if (open < 0 || !pattern.endsWith(")")) return { tool: pattern };
  return { tool: pattern.slice(0, open), arg: pattern.slice(open + 1, -1) };
}

/** A rule's allow as {@link guardsOverridden} reads it. */
function proposedOf(rule: Pick<PermissionRule, "pattern">) {
  const { tool, arg } = partsOf(rule.pattern);
  const kind = TOOL_FLAGS_BY_NAME.get(tool)?.operativeArgs?.[0]?.kind;
  return {
    toolName: tool,
    ...(arg !== undefined ? { scopedValue: arg } : {}),
    ...(arg !== undefined && kind !== undefined ? { valueKind: kind as never } : {}),
  };
}

/**
 * The class an agreement's generated rule belongs to, read back from its pattern alone (a
 * deployment record keeps the patterns): a fixed ship command on a command tool is `ship`,
 * anything else its tool's class under the agreement.
 *
 * First consumers: the active agreement's read and the attention producers' snapshot.
 */
export function generatedRuleClass(
  pattern: string,
  policy?: Pick<DecisionPolicyLiteral, "classOf">,
): ActionClass {
  const { tool, arg } = partsOf(pattern);
  if (COMMAND_TOOLS.has(tool) && arg !== undefined && SHIP_COMMANDS.includes(arg)) return "ship";
  const flags = TOOL_FLAGS_BY_NAME.get(tool);
  return resolveActionClass(
    tool,
    {
      readOnly: flags?.readOnly ?? false,
      ...(flags?.scope !== undefined ? { scope: flags.scope } : {}),
    },
    policy,
  );
}

/** A settings-layer allow that decides calls an agreement's ask covers, before it is read. */
export type AuthorityConflict = {
  readonly setting: PermissionRule;
  readonly agreement: GeneratedRule;
};

/**
 * The settings-layer allows that outrank an agreement ask: the settings file is read before
 * the spec, so its allow would decide a call the agreement says asks first. One entry per
 * setting and class, naming the first of that class's asks it outranks; never a silent
 * first match.
 */
export function conflictsWith(
  settingsRules: readonly PermissionRule[],
  generated: readonly GeneratedRule[],
  cwd = ".",
): AuthorityConflict[] {
  const out: AuthorityConflict[] = [];
  for (const setting of settingsRules) {
    if (setting.type !== "alwaysAllow") continue;
    const proposed = proposedOf(setting);
    const classes = new Set<ActionClass>();
    for (const rule of generated) {
      if (rule.type !== "alwaysAsk" || classes.has(rule.class)) continue;
      const asRule: PermissionRule = { type: rule.type, pattern: rule.pattern, source: "yaml" };
      if (guardsOverridden(proposed, [asRule], cwd).length > 0) {
        classes.add(rule.class);
        out.push({ setting, agreement: rule });
      }
    }
  }
  return out;
}

/** One row of the preview: a generated rule, what it allows, and what outranks what. */
export type PreviewRow = {
  readonly rule: IrPermissionRule;
  readonly class: ActionClass;
  readonly source: "agreement";
  readonly allows: string;
  /** Lower rules (hooks, builtin) this allow decides ahead of. */
  readonly overrides?: readonly string[];
  /** Rules read before it (flags, settings, the spec's own) that decide some of its calls first. */
  readonly overriddenBy?: readonly string[];
};

/**
 * The rules an agreement writes, each with which existing rule it overrides or is overridden
 * by. `existing` is every other rule the harness has, by source. Computes; writes nothing.
 */
export function previewAuthority(
  block: AuthorityBlock,
  carried: CarriedTools,
  existing: readonly PermissionRule[],
  cwd = ".",
): {
  readonly rows: readonly PreviewRow[];
  readonly conflicts: readonly AuthorityConflict[];
  readonly notes: readonly string[];
} {
  const expanded = expandAuthority(block, carried);
  const earlier = existing.filter(
    (r) => r.source === "flag" || r.source === "settings" || r.source === "yaml",
  );
  const lower = existing.filter((r) => r.source === "hook" || r.source === "builtin");
  const rows = expanded.rules.map((rule): PreviewRow => {
    const asRule: PermissionRule = { type: rule.type, pattern: rule.pattern, source: "yaml" };
    const overrides =
      rule.type === "alwaysAllow"
        ? guardsOverridden(proposedOf(rule), lower, cwd).map((g) => `${g.type} ${g.pattern}`)
        : [];
    const overriddenBy = earlier
      .filter((other) => {
        if (other.type === rule.type) return false;
        let compiled: ReturnType<typeof compilePattern>;
        try {
          compiled = compilePattern(other.pattern);
        } catch {
          return other.type !== "alwaysAllow";
        }
        if (!matchesToolName(compiled, partsOf(rule.pattern).tool)) return false;
        return other.type === "alwaysAllow"
          ? guardsOverridden(proposedOf(other), [asRule], cwd).length > 0
          : guardsOverridden(proposedOf(rule), [other], cwd).length > 0;
      })
      .map((other) => `${other.type} ${other.pattern} (${other.source})`);
    return {
      rule: { type: rule.type, pattern: rule.pattern },
      class: rule.class,
      source: "agreement",
      allows: rule.allows,
      ...(overrides.length > 0 ? { overrides } : {}),
      ...(overriddenBy.length > 0 ? { overriddenBy } : {}),
    };
  });
  const settings = existing.filter((r) => r.source === "settings" || r.source === "flag");
  return { rows, conflicts: conflictsWith(settings, expanded.rules, cwd), notes: expanded.notes };
}

/** The IR an emitter renders the policy from: its permissions, and the rest of the IR for the revision. */
export type PolicyIr = { readonly permissions?: IrPermissions };

/**
 * The decision policy a compiled bundle carries, built from the IR: `undefined` when the
 * spec declares neither key. `revision` is `policyRevision(ir)`, exactly as the deployment
 * record holds it.
 */
export function decisionPolicyLiteral(ir: PolicyIr): DecisionPolicyLiteral | undefined {
  const policy = ir.permissions?.decisionPolicy;
  if (policy === undefined) return undefined;
  return {
    revision: policyRevision(ir),
    classOf: policy.classOf,
    raises: policy.raises,
    allow: policy.allow,
    ...(policy.deadlineMs !== undefined ? { deadlineMs: policy.deadlineMs } : {}),
    ...(policy.ifUnanswered !== undefined ? { ifUnanswered: policy.ifUnanswered } : {}),
    ...(policy.escalate !== undefined ? { escalate: policy.escalate } : {}),
    ...(policy.perClass !== undefined ? { perClass: policy.perClass } : {}),
  };
}

/**
 * The codegen twin every approvals-wiring emitter renders inside its `approvals: {…}`
 * literal: `""` when the spec declares neither key (so a spec without them compiles to the
 * same bytes), else `, policy: <JSON literal>`. No import is emitted: the literal is data.
 */
export function renderDecisionPolicyField(ir: PolicyIr): string {
  const literal = decisionPolicyLiteral(ir);
  return literal === undefined ? "" : `, policy: ${JSON.stringify(literal)}`;
}

/** One class as a person reads it: its policy, its limits and what happens otherwise. */
export type AuthorityClassRow = {
  readonly class: ActionClass;
  readonly label: string;
  /** `auto`, `ask` or `owner`; absent when neither the preset nor the agreement sets it. */
  readonly policy?: ClassPolicy;
  /** The policy in words: "Runs on its own", "Asks first", "Always asks", "Owner only". */
  readonly policyText: string;
  readonly limits: readonly string[];
  /** What a call outside the limits does. */
  readonly otherwise: string;
};

/** One class's deadline, in words from closed templates. */
export type AuthorityDecisionRow = {
  readonly class: ActionClass;
  readonly text: string;
};

const FALLBACK_TEXT: Readonly<Record<string, string>> = {
  deny: "refuse it",
  "continue-independent": "skip it and keep working",
  defer: "put it off once, for the same time again",
  "pause-lane": "pause new work until someone decides",
};

/** A duration in the largest whole unit a person reads. */
function durationText(ms: number): string {
  const units: ReadonlyArray<readonly [number, string]> = [
    [86_400_000, "day"],
    [3_600_000, "hour"],
    [60_000, "minute"],
    [1000, "second"],
  ];
  for (const [size, name] of units) {
    if (ms >= size && ms % size === 0) {
      const n = ms / size;
      return `${n} ${name}${n === 1 ? "" : "s"}`;
    }
  }
  return `${ms} ms`;
}

/** "Decide within 24 hours. If no one does: skip it and keep working." */
export function decisionText(level: {
  readonly deadlineMs?: number;
  readonly ifUnanswered?: string;
  readonly escalate?: { readonly afterMs: number; readonly toClass: string };
}): string {
  if (level.deadlineMs === undefined) return "No deadline: it waits for a person.";
  const parts = [`Decide within ${durationText(level.deadlineMs)}.`];
  const fallback = level.ifUnanswered === undefined ? undefined : FALLBACK_TEXT[level.ifUnanswered];
  parts.push(
    fallback === undefined ? "If no one does: it keeps waiting." : `If no one does: ${fallback}.`,
  );
  if (level.escalate !== undefined) {
    parts.push(
      `After ${durationText(level.escalate.afterMs)} it goes to ${level.escalate.toClass === "owner" ? "the owner" : "a maintainer"}.`,
    );
  }
  return parts.join(" ");
}

/** What a class row says when no agreement is in force. */
export const NO_AGREEMENT_ROW = "No agreement: the harness's own rules decide";

/**
 * The five rows, the preset and the decisions an agreement's policy shows a person. With no
 * policy, every row says only that the harness's own rules decide: no limit is in force.
 */
export function authorityView(
  policy: IrDecisionPolicy | undefined,
  limits: {
    readonly sources?: readonly string[];
    readonly commands?: readonly string[];
    readonly destinations?: readonly string[];
  } = {},
): {
  readonly preset?: { readonly id: Preset; readonly label: string; readonly describe: string };
  readonly rows: readonly AuthorityClassRow[];
  readonly decisions: readonly AuthorityDecisionRow[];
  readonly checksOnThisComputer: boolean;
} {
  if (policy === undefined) {
    return {
      rows: ACTION_CLASSES.map((cls) => ({
        class: cls,
        label: CLASS_ROWS[cls].label,
        policyText: NO_AGREEMENT_ROW,
        limits: [],
        otherwise: "",
      })),
      decisions: [],
      checksOnThisComputer: false,
    };
  }
  const classPolicy = policy.classPolicy ?? {};
  const words = (p: ClassPolicy | undefined): string =>
    p === "auto"
      ? "Runs on its own"
      : p === "ask"
        ? "Asks first"
        : p === "owner"
          ? "Owner only"
          : "Not set: the harness's rules decide";
  // What a class that is not set, or runs on its own past its limits, leaves to the rest.
  const unset = "The harness's own rules decide";
  const rows: AuthorityClassRow[] = ACTION_CLASSES.map((cls) => {
    const p = classPolicy[cls];
    const label = CLASS_ROWS[cls].label;
    switch (cls) {
      case "research": {
        const sources = limits.sources ?? [];
        const paths = sources.filter((s) => !isUrl(s));
        return {
          class: cls,
          label,
          ...(p !== undefined ? { policy: p } : {}),
          policyText: words(p),
          limits:
            p !== "auto"
              ? []
              : sources.length === 0
                ? ["Reads this workspace on its own"]
                : paths.length === 0
                  ? [`Reads this workspace and these sources on its own: ${sources.join(", ")}`]
                  : [`Only these sources: ${sources.join(", ")}`],
          otherwise:
            p === "ask" || (p === "auto" && sources.length > 0) ? "Anything else asks" : unset,
        };
      }
      case "draft":
        return {
          class: cls,
          label,
          ...(p !== undefined ? { policy: p } : {}),
          policyText: words(p),
          limits: [
            ...(p === "auto"
              ? [
                  "Writes in the workspace on its own",
                  (limits.commands ?? []).length > 0
                    ? `Only these commands run on their own: ${(limits.commands ?? []).join(", ")}`
                    : "No command runs on its own",
                ]
              : []),
            ...(policy.localChecks === true
              ? ["Your project's checks may run on this computer when there is no sandbox"]
              : []),
          ],
          otherwise: p === undefined ? unset : "Any other command asks",
        };
      case "publish":
        return {
          class: cls,
          label,
          ...(p !== undefined ? { policy: p } : {}),
          policyText: words(p),
          limits:
            (limits.destinations ?? []).length > 0
              ? [`Only to: ${(limits.destinations ?? []).join(", ")}`]
              : ["Nowhere on its own"],
          otherwise: p === undefined ? unset : "Anything else asks",
        };
      case "ship":
        return {
          class: cls,
          label,
          policy: "ask",
          policyText: "Always asks",
          limits: [
            SHIP_ROW.merge,
            SHIP_ROW.spend,
            `Who decides: ${policy.raises?.ship === "owner" ? "the owner" : "a maintainer"}`,
          ],
          otherwise: "Asks a person",
        };
      case "govern":
        return {
          class: cls,
          label,
          policy: "owner",
          policyText: "Owner only",
          limits: ["Only the owner changes these"],
          otherwise: "Asks the owner",
        };
    }
  });
  const decisions: AuthorityDecisionRow[] = ACTION_CLASSES.map((cls) => ({
    class: cls,
    text: decisionText(levelForPolicy(policy, cls)),
  }));
  return {
    ...(policy.preset !== undefined
      ? {
          preset: {
            id: policy.preset,
            label: PRESETS[policy.preset].label,
            describe: PRESETS[policy.preset].describe,
          },
        }
      : {}),
    rows,
    decisions,
    checksOnThisComputer: policy.localChecks === true,
  };
}

function levelForPolicy(policy: IrDecisionPolicy, cls: ActionClass) {
  const own = policy.perClass?.[cls] ?? {};
  return {
    ...((own.deadlineMs ?? policy.deadlineMs) !== undefined
      ? { deadlineMs: (own.deadlineMs ?? policy.deadlineMs) as number }
      : {}),
    ...((own.ifUnanswered ?? policy.ifUnanswered) !== undefined
      ? { ifUnanswered: (own.ifUnanswered ?? policy.ifUnanswered) as string }
      : {}),
    ...((own.escalate ?? policy.escalate) !== undefined
      ? { escalate: (own.escalate ?? policy.escalate) as { afterMs: number; toClass: string } }
      : {}),
  };
}

const isPlainRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The decision policy a deployment record holds (`decisionPolicy`, copied there when the
 * build was compiled), with its policy revision and the record's id; `undefined` for a
 * record that holds none. Tolerant: a field of the wrong shape reads as empty.
 *
 * First consumers: the control service's active agreement and the attention producers.
 */
export function agreementOfRecord(record: unknown):
  | {
      readonly policy: IrDecisionPolicy;
      readonly policyRevision: string;
      readonly deploymentId: string;
    }
  | undefined {
  if (!isPlainRecord(record)) return undefined;
  const policy = record["decisionPolicy"];
  const policyRevision = record["policyRevision"];
  const id = record["id"];
  if (!isPlainRecord(policy) || typeof policyRevision !== "string" || typeof id !== "string") {
    return undefined;
  }
  const strings = (v: unknown): string[] =>
    Array.isArray(v) ? (v as unknown[]).filter((p): p is string => typeof p === "string") : [];
  return {
    policy: {
      ...(policy as object),
      classOf: isPlainRecord(policy["classOf"]) ? policy["classOf"] : {},
      raises: isPlainRecord(policy["raises"]) ? policy["raises"] : {},
      classPolicy: isPlainRecord(policy["classPolicy"]) ? policy["classPolicy"] : {},
      allow: strings(policy["allow"]),
      ask: strings(policy["ask"]),
    } as IrDecisionPolicy,
    policyRevision,
    deploymentId: id,
  };
}

/** The copy Setup › Authority and `crewhaus permissions classes` show about fallbacks. */
export const FALLBACK_NOTE =
  "Fallbacks apply while Home is running, and whenever someone acts on the request after its deadline.";
