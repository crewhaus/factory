/**
 * What a harness knows that disagrees with itself (#520), as Home's sweep last found it, kept
 * in Home's index (`cache/index/<hrn>/knowledge-conflicts.json`) beside the harness's other
 * snapshots. Home finds it off the request path; Home's reads and `crewhaus inbox` read it
 * whole, capped, so listing the inbox never opens a memory store. A harness Home has not
 * checked yet has no such items.
 *
 * A snapshot names each side by its ref and holds when it was written, its version and its
 * line: never what it says, and never the name of the subject the two disagree on.
 */
import { isRef } from "@crewhaus/control-contract";
import { type IndexRead, projectionRel, readIndexRecord } from "@crewhaus/control-records";
import { timeOf } from "./items";

/** The snapshot's name under each harness's folder in Home's index. */
export const CONFLICT_SNAPSHOT_NAME = "knowledge-conflicts";

/** A snapshot larger than this is not read. */
export const CONFLICT_SNAPSHOT_MAX_BYTES = 256 * 1024;

/** At most this many conflicts are kept for one harness. */
export const CONFLICT_ENTRIES_MAX = 100;

/** One side: which item says it, and when that was first written or happened. */
export type ConflictSideFact = {
  readonly ref: string;
  readonly version?: number;
  readonly at?: string;
  readonly line?: number;
};

/** Two things a harness knows that disagree, and a digest of everything under their subject. */
export type KnowledgeConflictFact = {
  readonly kind: "fact" | "wiki" | "source";
  /** The older one. */
  readonly a: ConflictSideFact;
  /** The newer one. */
  readonly b: ConflictSideFact;
  readonly others: number;
  readonly rev: string;
};

/** One harness's conflicts, as one sweep found them. */
export type ConflictSnapshot = {
  /** When they were looked for. */
  readonly at: string;
  readonly conflicts: readonly KnowledgeConflictFact[];
  /** There were more than are kept. */
  readonly truncated: boolean;
};

/** Where one harness's snapshot is, relative to Home's index. */
export function conflictSnapshotRel(hrn: string): string {
  return projectionRel(hrn, CONFLICT_SNAPSHOT_NAME);
}

const REV_RE = /^[0-9a-f]{16}$/;
const KINDS: readonly unknown[] = ["fact", "wiki", "source"];
const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v: unknown, least: number): v is number =>
  Number.isSafeInteger(v) && (v as number) >= least;

/** A side with the fields it may have, or `undefined` for one that names nothing. */
function sideOf(row: unknown): ConflictSideFact | undefined {
  if (!isRecord(row) || typeof row["ref"] !== "string" || !isRef(row["ref"])) return undefined;
  const { ref, version, line } = row;
  const at = timeOf(row["at"]);
  return {
    ref,
    ...(isCount(version, 1) ? { version } : {}),
    ...(at !== undefined ? { at } : {}),
    ...(isCount(line, 1) ? { line } : {}),
  };
}

function conflictOf(row: unknown): KnowledgeConflictFact | undefined {
  if (!isRecord(row) || !KINDS.includes(row["kind"])) return undefined;
  const [a, b] = [sideOf(row["a"]), sideOf(row["b"])];
  const { rev, others } = row;
  if (a === undefined || b === undefined || typeof rev !== "string" || !REV_RE.test(rev)) {
    return undefined;
  }
  return {
    kind: row["kind"] as KnowledgeConflictFact["kind"],
    a,
    b,
    others: isCount(others, 0) ? others : 0,
    rev,
  };
}

const kept = (rows: readonly unknown[]): KnowledgeConflictFact[] =>
  rows.slice(0, CONFLICT_ENTRIES_MAX).flatMap((row) => conflictOf(row) ?? []);

/** The record a sweep writes for one harness. */
export function conflictSnapshotRecord(
  at: string,
  found: Omit<ConflictSnapshot, "at">,
): { readonly v: 1 } & ConflictSnapshot {
  return {
    v: 1,
    at,
    conflicts: kept(found.conflicts),
    truncated: found.truncated || found.conflicts.length > CONFLICT_ENTRIES_MAX,
  };
}

/** A snapshot record's body read back, or `undefined` for one that is not a snapshot. */
export function parseConflictSnapshot(
  body: Readonly<Record<string, unknown>>,
): ConflictSnapshot | undefined {
  const at = timeOf(body["at"]);
  if (body["v"] !== 1 || at === undefined || !Array.isArray(body["conflicts"])) return undefined;
  return { at, conflicts: kept(body["conflicts"]), truncated: body["truncated"] === true };
}

/**
 * One harness's snapshot from Home's index, read whole up to its cap; `undefined` when Home
 * has not checked the harness yet or the file is not a snapshot. Creates nothing.
 */
export function readConflictSnapshot(
  hangarRoot: string,
  hrn: string,
): ConflictSnapshot | undefined {
  let read: IndexRead;
  try {
    read = readIndexRecord(hangarRoot, conflictSnapshotRel(hrn), CONFLICT_SNAPSHOT_MAX_BYTES);
  } catch {
    return undefined;
  }
  return read.state === "present" ? parseConflictSnapshot(read.body) : undefined;
}
