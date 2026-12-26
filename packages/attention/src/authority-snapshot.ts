/**
 * What the agreement's producers read for one harness (#517), as Home's sweep last
 * gathered it, kept in Home's index (`cache/index/<hrn>/attention-authority.json`) beside
 * the harness's read models, the way the Advisor's snapshot is. Home gathers it off the
 * request path; Home's reads and `crewhaus inbox` read it whole, capped, so no read opens
 * the harness's deployment record, settings file or approvals for it. A harness Home has
 * not checked yet has no such items.
 *
 * A snapshot keeps, per conflict, the setting's pattern, the agreement's ask it outranks,
 * that ask's class and the agreement's policy revision; per proposal, its class, tool,
 * limit, approval count, last approval time, patch and the patch's digest. No tool input,
 * no reason and no name is kept.
 */
import { realpathSync } from "node:fs";
import {
  type IndexRead,
  projectionRel,
  readDeployments,
  readIndexRecord,
} from "@crewhaus/control-records";
import { mineAuthorityGrowth } from "@crewhaus/harness-advice/authority-growth";
import { type PermissionRule, loadSettingsRules } from "@crewhaus/permission-engine";
import {
  type GeneratedRule,
  agreementOfRecord,
  conflictsWith,
  generatedRuleClass,
} from "@crewhaus/permission-engine/authority";
import { containedSessionRoot, foldReadOnly } from "@crewhaus/session-store";

/** The snapshot's name under each harness's folder in Home's index. */
export const AUTHORITY_SNAPSHOT_NAME = "attention-authority";

/** A snapshot larger than this is not read. */
export const AUTHORITY_SNAPSHOT_MAX_BYTES = 256 * 1024;

/** At most this many conflicts, and this many proposals, are kept for one harness. */
export const AUTHORITY_ENTRIES_MAX = 100;

/** A settings-layer allow that outranks one of the active agreement's asks. */
export type AuthorityConflictFact = {
  readonly setting: string;
  readonly agreement: string;
  readonly class: string;
  readonly policyRevision: string;
};

/** A narrow class limit the owner could add: a tool and scope approved often, never refused. */
export type AuthorityProposalFact = {
  readonly class: string;
  readonly toolName: string;
  readonly limit: { readonly kind: string; readonly value: string };
  readonly approvals: number;
  readonly lastAt: string;
  readonly patch: { readonly path: readonly string[]; readonly add: string };
  readonly patchDigest: string;
};

/** One harness's agreement facts, as one sweep gathered them. */
export type AuthoritySnapshot = {
  /** When they were gathered. */
  readonly at: string;
  readonly conflicts: readonly AuthorityConflictFact[];
  readonly proposals: readonly AuthorityProposalFact[];
};

/** Where one harness's snapshot is, relative to Home's index. */
export function authoritySnapshotRel(hrn: string): string {
  return projectionRel(hrn, AUTHORITY_SNAPSHOT_NAME);
}

/** The settings layer's allows; none when the file cannot be read. */
function settingsAllows(dir: string): PermissionRule[] {
  try {
    return loadSettingsRules(dir).filter((r) => r.type === "alwaysAllow");
  } catch {
    return [];
  }
}

/** The directory as the permission gate names it, its links followed. */
function realDirectory(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

/** The conflicts between the harness's settings and its ACTIVE agreement. Reads only. */
function conflictsOf(dir: string): AuthorityConflictFact[] {
  const read = readDeployments(dir);
  const active = read.state === "present" ? agreementOfRecord(read.active) : undefined;
  if (active === undefined) return [];
  const asks: GeneratedRule[] = active.policy.ask.map((pattern) => ({
    type: "alwaysAsk",
    pattern,
    class: generatedRuleClass(pattern, active.policy),
    allows: "Asks first",
  }));
  const found = conflictsWith(settingsAllows(dir), asks, realDirectory(dir));
  return found.map(({ setting, agreement }) => ({
    setting: setting.pattern,
    agreement: agreement.pattern,
    class: agreement.class,
    policyRevision: active.policyRevision,
  }));
}

/** The proposals the harness's own approvals support. Reads only. */
function proposalsOf(
  dir: string,
  env: Readonly<Record<string, string | undefined>>,
): AuthorityProposalFact[] {
  let root: string | undefined;
  try {
    root = containedSessionRoot(dir, env);
  } catch {
    return [];
  }
  if (root === undefined) return [];
  let records: ReturnType<typeof foldReadOnly>["records"];
  try {
    records = foldReadOnly(root).records;
  } catch {
    return [];
  }
  return mineAuthorityGrowth(records).map((p) => ({
    class: p.class,
    toolName: p.toolName,
    limit: { kind: p.limit.kind, value: p.limit.value },
    approvals: p.approvals,
    lastAt: p.lastAt,
    patch: { path: [...p.patch.path], add: p.patch.add },
    patchDigest: p.patchDigest,
  }));
}

/**
 * Gather one harness's agreement facts: the settings-layer allows that outrank its active
 * agreement's asks, and the narrow limits its approvals support. Reads the harness's
 * deployment record, settings file and approvals; writes nothing. `env` is the harness's
 * environment chain, which may relocate its session root.
 */
export function gatherAuthority(
  dir: string,
  env: Readonly<Record<string, string | undefined>> = {},
): Omit<AuthoritySnapshot, "at"> {
  return {
    conflicts: conflictsOf(dir).slice(0, AUTHORITY_ENTRIES_MAX),
    proposals: proposalsOf(dir, env).slice(0, AUTHORITY_ENTRIES_MAX),
  };
}

/** The record a sweep writes for one harness. */
export function authoritySnapshotRecord(
  at: string,
  gathered: Omit<AuthoritySnapshot, "at">,
): { readonly v: 1 } & AuthoritySnapshot {
  return {
    v: 1,
    at,
    conflicts: gathered.conflicts.slice(0, AUTHORITY_ENTRIES_MAX),
    proposals: gathered.proposals.slice(0, AUTHORITY_ENTRIES_MAX),
  };
}

const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function conflictOf(row: unknown): AuthorityConflictFact | undefined {
  if (!isRecord(row)) return undefined;
  const { setting, agreement, policyRevision } = row;
  const cls = row["class"];
  if (!str(setting) || !str(agreement) || !str(cls) || !str(policyRevision)) return undefined;
  return { setting, agreement, class: cls, policyRevision };
}

function proposalOf(row: unknown): AuthorityProposalFact | undefined {
  if (!isRecord(row)) return undefined;
  const { toolName, limit, approvals, lastAt, patch, patchDigest } = row;
  const cls = row["class"];
  if (!str(cls) || !str(toolName) || !str(lastAt) || !str(patchDigest)) return undefined;
  if (!isRecord(limit) || !str(limit["kind"]) || !str(limit["value"])) return undefined;
  if (!isRecord(patch) || !Array.isArray(patch["path"]) || !str(patch["add"])) return undefined;
  if (!(patch["path"] as unknown[]).every(str)) return undefined;
  if (!Number.isSafeInteger(approvals) || (approvals as number) < 1) return undefined;
  return {
    class: cls,
    toolName,
    limit: { kind: limit["kind"], value: limit["value"] },
    approvals: approvals as number,
    lastAt,
    patch: { path: [...(patch["path"] as string[])], add: patch["add"] },
    patchDigest,
  };
}

/** A snapshot record's body read back, or `undefined` for one that is not a snapshot. */
export function parseAuthoritySnapshot(
  body: Readonly<Record<string, unknown>>,
): AuthoritySnapshot | undefined {
  if (body["v"] !== 1 || !str(body["at"])) return undefined;
  if (!Array.isArray(body["conflicts"]) || !Array.isArray(body["proposals"])) return undefined;
  const keep = <T>(rows: unknown[], of: (row: unknown) => T | undefined): T[] => {
    const out: T[] = [];
    for (const row of rows.slice(0, AUTHORITY_ENTRIES_MAX)) {
      const parsed = of(row);
      if (parsed !== undefined) out.push(parsed);
    }
    return out;
  };
  return {
    at: body["at"],
    conflicts: keep(body["conflicts"], conflictOf),
    proposals: keep(body["proposals"], proposalOf),
  };
}

/**
 * One harness's snapshot from Home's index, read whole up to its cap; `undefined` when
 * Home has not checked the harness yet or the file is not a snapshot. Creates nothing.
 */
export function readAuthoritySnapshot(
  hangarRoot: string,
  hrn: string,
): AuthoritySnapshot | undefined {
  let read: IndexRead;
  try {
    read = readIndexRecord(hangarRoot, authoritySnapshotRel(hrn), AUTHORITY_SNAPSHOT_MAX_BYTES);
  } catch {
    return undefined;
  }
  return read.state === "present" ? parseAuthoritySnapshot(read.body) : undefined;
}
