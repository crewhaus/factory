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
import { type DelegationRuleRow, isId } from "@crewhaus/control-contract";
import { decidedByText, ruleLabelOf } from "@crewhaus/control-contract/delegation";
import {
  delegationRuleOf,
  delegationsLedger,
  readDelegations,
  readPage,
} from "@crewhaus/control-records";
import type { HangarHarnessEntry } from "@crewhaus/harness-registry";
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

/** What a reader reads, as a seam: a test counts the reads. */
export type DecidedByReads = {
  readonly readDelegations: typeof readDelegations;
  /** The harness's rule rows, oldest to newest, every revision. */
  readonly history: (dir: string) => readonly DelegationRuleRow[];
};

/** The most rule rows a reader folds for when rules were turned on. */
const HISTORY_ROWS = 1000;

const DEFAULT_READS: DecidedByReads = {
  readDelegations,
  history: (dir) =>
    readPage(delegationsLedger(dir), { limit: HISTORY_ROWS })
      .items.map((item) => delegationRuleOf(item.record))
      .filter((row): row is DelegationRuleRow => row !== undefined),
};

/**
 * One request's reader. The access snapshot is read once, and each harness's delegation
 * rules and their history once, however many rows name them.
 */
export function decidedByReader(
  ctx: V1Context,
  reads: DecidedByReads = DEFAULT_READS,
): DecidedByReader {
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

  /**
   * Each harness's rules, folded once per request: the current rows, and the time each
   * rule's first row was written (when it was turned on), from one read of its history.
   */
  const folded = new Map<
    string,
    {
      readonly rows: ReadonlyMap<string, DelegationRuleRow>;
      readonly firstAt: ReadonlyMap<string, string>;
    }
  >();
  const harnessRules = (entry: HangarHarnessEntry, dir: string) => {
    const known = folded.get(entry.id);
    if (known !== undefined) return known;
    const rows = new Map<string, DelegationRuleRow>();
    const firstAt = new Map<string, string>();
    try {
      const read = reads.readDelegations(dir);
      if (read.state === "present") for (const row of read.rows) rows.set(row.id, row);
      for (const row of reads.history(dir)) {
        const seen = firstAt.get(row.id);
        if (seen === undefined || row.at < seen) firstAt.set(row.id, row.at);
      }
    } catch {
      // Unreadable rules name nothing: the text says which rule, by id.
    }
    const answer = { rows, firstAt };
    folded.set(entry.id, answer);
    return answer;
  };
  const ruleFacts = (entry: HangarHarnessEntry, dir: string, rule: string): RuleFacts | null => {
    const { rows, firstAt } = harnessRules(entry, dir);
    const row = rows.get(rule);
    if (row === undefined) return null;
    const ownerLabel = labelOf(row.owner, entry);
    const enabledAt = firstAt.get(rule);
    return {
      label: ruleLabelOf(row.action),
      ...(ownerLabel !== undefined ? { ownerLabel } : {}),
      ...(enabledAt !== undefined ? { enabledAt } : {}),
    };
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
