import type {
  IrActionClass,
  IrDecisionLevel,
  IrDecisionPolicy,
  IrNode,
  IrPermissions,
} from "@crewhaus/ir";
import {
  type AuthorityBlock,
  expandAuthority,
  mcpServerFiles,
  setupFilePath,
} from "@crewhaus/permission-engine/authority";
import { escapeGlobLiteral } from "@crewhaus/tool-permission-matcher";
import { parseDurationToMs } from "./schedule";

/** `permissions.decisions` as the spec holds it. */
type DecisionsLevelBlock = {
  readonly deadline?: string;
  readonly if_unanswered?: IrDecisionLevel["ifUnanswered"];
  readonly escalate?: { readonly after: string; readonly to: "maintainer" | "owner" };
};
type DecisionsBlock = DecisionsLevelBlock & {
  readonly per_class?: Partial<Record<IrActionClass, DecisionsLevelBlock>>;
  readonly questions?: {
    readonly deadline?: string;
    readonly if_unanswered?: "continue-with-suggestion" | "stop";
  };
};

const CLASSES: readonly IrActionClass[] = ["research", "draft", "publish", "ship", "govern"];

function levelOf(block: DecisionsLevelBlock): IrDecisionLevel {
  return {
    ...(block.deadline !== undefined ? { deadlineMs: parseDurationToMs(block.deadline) } : {}),
    ...(block.if_unanswered !== undefined ? { ifUnanswered: block.if_unanswered } : {}),
    ...(block.escalate !== undefined
      ? {
          escalate: {
            afterMs: parseDurationToMs(block.escalate.after),
            toClass: block.escalate.to,
          },
        }
      : {}),
  };
}

/** `permissions.decisions`, lowered: deadlines in milliseconds, per class in class order. */
export function lowerDecisions(block: DecisionsBlock | undefined): Partial<IrDecisionPolicy> {
  if (block === undefined) return {};
  const perClass: Partial<Record<IrActionClass, IrDecisionLevel>> = {};
  for (const cls of CLASSES) {
    const own = block.per_class?.[cls];
    if (own !== undefined) perClass[cls] = levelOf(own);
  }
  const q = block.questions;
  return {
    ...levelOf(block),
    ...(Object.keys(perClass).length > 0 ? { perClass } : {}),
    ...(q !== undefined
      ? {
          questions: {
            ...(q.deadline !== undefined ? { deadlineMs: parseDurationToMs(q.deadline) } : {}),
            ...(q.if_unanswered !== undefined ? { ifUnanswered: q.if_unanswered } : {}),
          },
        }
      : {}),
  };
}

/** Every builtin key a lowered IR carries, at every site, in first-seen order. */
function carriedKeys(sites: ReadonlyArray<{ readonly tools: readonly string[] }>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const site of sites) {
    for (const key of site.tools) {
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

/** The files the IR's stdio MCP servers start from (`mcpServerFiles`), every server's. */
function stdioServerFiles(mcp: Readonly<Record<string, unknown>> | undefined): string[] {
  const out = new Set<string>();
  for (const server of Object.values(mcp ?? {})) {
    const s = server as { readonly transport?: string; command?: unknown; args?: unknown };
    if (s.transport !== "stdio" || typeof s.command !== "string") continue;
    const args = Array.isArray(s.args)
      ? s.args.filter((a): a is string => typeof a === "string")
      : [];
    for (const file of mcpServerFiles(s.command, args)) out.add(file);
  }
  return [...out].sort();
}

/** The spec file names the setup globs already name. */
const DEFAULT_SPEC_NAMES: ReadonlySet<string> = new Set(["crewhaus.yaml", "crewhaus.yml"]);

/**
 * The other files the spec names for itself, as permission globs relative to the spec's
 * directory, sorted: the IR's `learning.exam` dataset and graders, and the spec's own file
 * when its basename is not `crewhaus.yaml` or `crewhaus.yml`. A path that leaves the spec's
 * directory carries nothing: every ask already fires outside the workspace.
 */
function specSetupFiles(ir: IrNode, specFile: string | undefined): string[] {
  const out = new Set<string>();
  const add = (path: unknown): void => {
    if (typeof path !== "string") return;
    const file = setupFilePath(path);
    if (file !== undefined) out.add(escapeGlobLiteral(file));
  };
  const exam = (ir as { readonly learning?: { readonly exam?: Record<string, unknown> } }).learning
    ?.exam;
  if (exam !== undefined && exam !== null && typeof exam === "object") {
    add(exam["dataset"]);
    add(exam["graders"]);
  }
  if (specFile !== undefined) {
    const base = specFile.replace(/\\/g, "/").split("/").pop() ?? "";
    if (base !== "" && !DEFAULT_SPEC_NAMES.has(base)) add(base);
  }
  return [...out].sort();
}

type SpecPermissions = {
  readonly authority?: AuthorityBlock;
  readonly decisions?: DecisionsBlock;
};

/**
 * The IR with the agreement applied (#514, #517): `permissions.authority`'s generated rules
 * after the spec's own, and `permissions.decisionPolicy`. The same IR, untouched, when the
 * spec declares neither key, so a spec without them lowers to the same bytes. `sites` are
 * the IR's tool sites (`toolSitesOf`); `specFile` is the path the spec was read from, when
 * it was read from a file.
 */
export function withAuthority(
  ir: IrNode,
  spec: object,
  sites: ReadonlyArray<{ readonly tools: readonly string[] }>,
  specFile?: string,
): IrNode {
  const p = (spec as { readonly permissions?: SpecPermissions }).permissions;
  if (p?.authority === undefined && p?.decisions === undefined) return ir;
  if (!("permissions" in ir)) return ir;
  const permissions = (ir as { readonly permissions: IrPermissions }).permissions;
  const repositories =
    "repositories" in ir
      ? ((
          ir as { readonly repositories?: ReadonlyArray<{ repo: string; server: { api: string } }> }
        ).repositories ?? [])
      : [];
  const mcp = (ir as { readonly mcp_servers?: Readonly<Record<string, unknown>> }).mcp_servers;
  const setupFiles = specSetupFiles(ir, specFile);
  const expanded =
    p.authority === undefined
      ? undefined
      : expandAuthority(p.authority, {
          tools: carriedKeys(sites),
          mcpServers: Object.keys(mcp ?? {}),
          mcpServerFiles: stdioServerFiles(mcp),
          ...(setupFiles.length > 0 ? { setupFiles } : {}),
          githubRepositories: repositories
            .filter((r) => r.server.api === "https://api.github.com")
            .map((r) => r.repo),
          otherHostRepositories: repositories.some(
            (r) => r.server.api !== "https://api.github.com",
          ),
        });
  const decisionPolicy: IrDecisionPolicy = {
    ...(expanded?.policy.preset !== undefined ? { preset: expanded.policy.preset } : {}),
    classOf: expanded?.policy.classOf ?? {},
    raises: expanded?.policy.raises ?? {},
    classPolicy: expanded?.policy.classPolicy ?? {},
    allow: expanded?.policy.allow ?? [],
    ask: expanded?.policy.ask ?? [],
    ...(expanded?.policy.limits !== undefined ? { limits: expanded.policy.limits } : {}),
    ...lowerDecisions(p.decisions),
    ...(expanded?.policy.localChecks === true ? { localChecks: true as const } : {}),
    ...(expanded?.policy.setupFiles !== undefined
      ? { setupFiles: expanded.policy.setupFiles }
      : {}),
  };
  return {
    ...ir,
    permissions: {
      ...permissions,
      rules: [
        ...permissions.rules,
        ...(expanded?.rules ?? []).map((r) => ({ type: r.type, pattern: r.pattern })),
      ],
      decisionPolicy,
    },
  } as IrNode;
}
