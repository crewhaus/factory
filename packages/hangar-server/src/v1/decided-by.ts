/**
 * Who decided a request, in the words every surface shows (`decidedByText` from
 * control-contract), read once per request: a delegated decision names its rule, its
 * revision and the owner who turned it on, and never a person; a fallback is the
 * agreement's outcome; anything else names the person who decided, by the display name
 * Home's access records give them, when a live grant on that harness (home, group or
 * harness scope) covers them; anyone else reads as "a person". A stored local actor
 * (`local:#…`), a system actor and free text are never shown as a name.
 */
import { type AccessSnapshotRead, effectiveRole } from "@crewhaus/access-control";
import { isId } from "@crewhaus/control-contract";
import { decidedByText, ruleLabelOf } from "@crewhaus/control-contract/delegation";
import { readDelegations } from "@crewhaus/control-records";
import { type HangarHarnessEntry, slugOf } from "@crewhaus/harness-registry";
import type { V1Context } from "./context";

/** What a decided row says about who decided it, as the stores keep it. */
export type DecidedFields = {
  readonly decision?: unknown;
  readonly resolvedBy?: unknown;
  readonly delegation?: { readonly rule?: unknown; readonly revision?: unknown };
  readonly decidedByPrincipal?: unknown;
  readonly decidedBy?: unknown;
};

type RuleFacts = {
  readonly label: string;
  readonly ownerLabel?: string;
  readonly enabledAt?: string;
};

export type DecidedByReader = {
  /** The text for one row, or `undefined` while it waits for a decision. */
  textOf(entry: HangarHarnessEntry, dir: string, row: DecidedFields): string | undefined;
  /**
   * The display name of a stored actor on this harness, or `undefined` when Home has none
   * to show there: only a principal a live grant covering the harness names.
   */
  labelOf(actor: unknown, entry: NamedOn): string | undefined;
};

/** A harness as a name is scoped to it. */
export type NamedOn = { readonly id: string; readonly groups: readonly string[] };

/**
 * The display name Home's access records give `principal`, only while a live grant covering
 * `harness` (home, group or harness scope) is theirs; `undefined` otherwise, and for anything
 * that is not a principal id. Records that cannot be read name nobody.
 *
 * First consumers: who decided a request, a harness's owner, and search's owner chip.
 */
export function scopedNamer(
  read: AccessSnapshotRead,
  now: number,
): (principal: unknown, harness: NamedOn) => string | undefined {
  return (principal, harness) => {
    if (read.state !== "present" || typeof principal !== "string" || !isId("prn", principal)) {
      return undefined;
    }
    const { snapshot } = read;
    if (!Object.hasOwn(snapshot.subjects.principals, principal)) return undefined;
    const name = (snapshot.subjects.principals[principal] as { readonly displayName?: unknown })
      .displayName;
    if (typeof name !== "string" || name.trim() === "") return undefined;
    const target = { scope: "harness", harness: harness.id, groups: harness.groups } as const;
    return effectiveRole(snapshot, principal, target, now) !== null ? name : undefined;
  };
}

/**
 * One request's reader. The access snapshot is read once, each harness's delegation
 * rules once, and each rule's first revision once, however many rows name them.
 */
export function decidedByReader(ctx: V1Context): DecidedByReader {
  let namer: ((principal: unknown, harness: NamedOn) => string | undefined) | undefined;
  const namerOf = () => {
    if (namer !== undefined) return namer;
    let read: AccessSnapshotRead;
    try {
      read = ctx.deps.home.signIn.snapshot();
    } catch {
      // Unreadable access records name nobody: the text says "a person".
      read = { state: "unreadable", reason: "the access records cannot be read" };
    }
    namer = scopedNamer(read, ctx.deps.now());
    return namer;
  };
  const labelOf = (actor: unknown, entry: NamedOn): string | undefined => namerOf()(actor, entry);

  const rules = new Map<string, Map<string, RuleFacts | null>>();
  const ruleFacts = (entry: HangarHarnessEntry, dir: string, rule: string): RuleFacts | null => {
    let byRule = rules.get(entry.id);
    if (byRule === undefined) {
      byRule = new Map();
      rules.set(entry.id, byRule);
    }
    const known = byRule.get(rule);
    if (known !== undefined) return known;
    let facts: RuleFacts | null = null;
    try {
      const read = readDelegations(dir);
      const row = read.state === "present" ? read.rows.find((r) => r.id === rule) : undefined;
      if (row !== undefined) {
        const detail = ctx.deps.control.delegations.get(
          { dir, id: entry.id, name: entry.slug ?? slugOf(entry.specName) },
          rule,
        );
        const enabledAt = detail.ok ? detail.detail.revisions[0]?.at : undefined;
        const ownerLabel = labelOf(row.owner, entry);
        facts = {
          label: ruleLabelOf(row.action),
          ...(ownerLabel !== undefined ? { ownerLabel } : {}),
          ...(enabledAt !== undefined ? { enabledAt } : {}),
        };
      }
    } catch {
      facts = null;
    }
    byRule.set(rule, facts);
    return facts;
  };

  return {
    labelOf,
    textOf(entry, dir, row) {
      const decided = row.decision === "grant" || row.decision === "deny";
      if (!decided && row.resolvedBy === undefined) return undefined;
      if (row.resolvedBy === "delegation") {
        const rule = row.delegation?.rule;
        const facts = typeof rule === "string" ? ruleFacts(entry, dir, rule) : null;
        // Never a decider label: a delegated decision is the rule's.
        return decidedByText({
          resolvedBy: "delegation",
          delegation: { rule, revision: row.delegation?.revision },
          ...(facts !== null ? { ruleLabel: facts.label } : {}),
          ...(facts?.ownerLabel !== undefined ? { ownerLabel: facts.ownerLabel } : {}),
          ...(facts?.enabledAt !== undefined ? { enabledAt: facts.enabledAt } : {}),
        });
      }
      if (row.resolvedBy === "policy") return decidedByText({ resolvedBy: "policy" });
      const named =
        labelOf(row.decidedByPrincipal, entry) ?? legacyLabel(row.decidedBy, entry, labelOf);
      return decidedByText(named !== undefined ? { deciderLabel: named } : {});
    },
  };
}

/**
 * The `decidedBy` an older record carries, as a name: only a principal id that the scoped
 * `labelOf` names. Free text is never shown as a name.
 */
function legacyLabel(
  value: unknown,
  entry: NamedOn,
  labelOf: (actor: unknown, entry: NamedOn) => string | undefined,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return isId("prn", trimmed) ? labelOf(trimmed, entry) : undefined;
}
