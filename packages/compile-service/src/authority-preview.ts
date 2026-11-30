/**
 * What an agreement would write, before anyone saves it (#517): the rules `permissions.
 * authority` lowers to for the tools a spec carries, which existing rule each overrides or
 * is overridden by, and the settings-layer allows that would outrank its asks. The spec is
 * lowered in memory; nothing is written, compiled to disk or registered.
 *
 * First consumers: `crewhaus permissions preview` and Home's `authority.preview`.
 */
import { lower, toolSitesOf } from "@crewhaus/compiler";
import type { IrNode } from "@crewhaus/ir";
import type { PermissionRule } from "@crewhaus/permission-engine";
import {
  type AuthorityBlock,
  type Preset,
  type PreviewRow,
  previewAuthority,
} from "@crewhaus/permission-engine/authority";
import { parseSpec } from "@crewhaus/spec";

export type AuthorityPreview = {
  readonly rows: readonly PreviewRow[];
  readonly conflicts: ReadonlyArray<{ readonly setting: string; readonly agreement: string }>;
  readonly notes: readonly string[];
  /** The preset the preview used: the one asked for, else the spec's own. */
  readonly preset?: Preset;
};

/** The spec's own block, with `preset` in place of its preset when one is given. */
function blockOf(spec: unknown, preset: Preset | undefined): AuthorityBlock {
  const own = ((spec as { permissions?: { authority?: AuthorityBlock } }).permissions?.authority ??
    {}) as AuthorityBlock;
  return preset === undefined ? own : { ...own, preset };
}

/**
 * Preview the agreement in `yamlText` (with `preset` in place of its own), against
 * `existing` rules (the harness's settings file, the spec's own rules). Throws the spec's
 * own parse error for a spec that does not parse.
 */
export function previewAgreement(
  yamlText: string,
  options: { readonly preset?: Preset; readonly existing?: readonly PermissionRule[] } = {},
): AuthorityPreview {
  const spec = parseSpec(yamlText);
  const block = blockOf(spec, options.preset);
  const ir = lower(spec) as IrNode & {
    readonly mcp_servers?: Readonly<Record<string, unknown>>;
    readonly repositories?: ReadonlyArray<{ repo: string; server: { api: string } }>;
    readonly permissions?: { readonly rules?: ReadonlyArray<{ type: string; pattern: string }> };
  };
  const tools = toolSitesOf(ir).flatMap((site) => site.tools);
  const repositories = ir.repositories ?? [];
  const own: PermissionRule[] = (
    ((spec as { permissions?: { rules?: Array<{ type: string; pattern: string }> } }).permissions
      ?.rules ?? []) as Array<{ type: PermissionRule["type"]; pattern: string }>
  ).map((r) => ({ type: r.type, pattern: r.pattern, source: "yaml" }));
  const preview = previewAuthority(
    block,
    {
      tools,
      mcpServers: Object.keys(ir.mcp_servers ?? {}),
      githubRepositories: repositories
        .filter((r) => r.server.api === "https://api.github.com")
        .map((r) => r.repo),
      otherHostRepositories: repositories.some((r) => r.server.api !== "https://api.github.com"),
    },
    [...(options.existing ?? []), ...own],
  );
  return {
    rows: preview.rows,
    conflicts: preview.conflicts.map((c) => ({
      setting: `${c.setting.type} ${c.setting.pattern}`,
      agreement: `${c.agreement.type} ${c.agreement.pattern}`,
    })),
    notes: preview.notes,
    ...(block.preset !== undefined ? { preset: block.preset } : {}),
  };
}
