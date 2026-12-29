/**
 * The rehearsals of a harness's builds, as rows on control-contract's `rehearsal` machine:
 * `running`, then once how it ended. Every row restates the whole record. A row holds ids, a
 * digest, closed codes, counts, a cost and times: never what was asked, answered or written,
 * no path and no name. What a rehearsal showed is beside it, in its own directory
 * (`controlPaths().rehearsalsDir`).
 */
import {
  REHEARSAL_CODE,
  REHEARSAL_REASONS,
  type RehearsalCode,
  type RehearsalReason,
  SPEC_REVISION_RE,
  isId,
} from "@crewhaus/control-contract";
import type { LeaseHead } from "./lease";
import { type LedgerRecord, foldStates } from "./ledger";
import { type Ledger, controlPaths, harnessLedger } from "./paths";

export type RehearsalState = "running" | "completed" | "failed" | "skipped" | "cancelled";

/** The process that runs a rehearsal, so a later one can tell it is gone. */
export type RehearsalHolder = {
  readonly pid: number;
  readonly host: string;
  readonly startedAt: string;
  readonly head: LeaseHead;
};

export type RehearsalRow = {
  readonly id: string;
  readonly state: RehearsalState;
  readonly deployment: string;
  /** The build it ran: it stands for no other. */
  readonly artifactDigest: string;
  readonly specHash?: string;
  readonly compiledWith?: string;
  /** Its root run. */
  readonly run?: string;
  /** What it was asked: one of the harness's own cases, or a person's text, by digest only. */
  readonly input: {
    readonly kind: "case" | "text";
    readonly ref?: string;
    readonly inputDigest: string;
  };
  /** Calls recorded instead of done, and calls that changed the copy only. */
  readonly effects: { readonly captured: number; readonly local: number };
  /** How often it would have asked a person. */
  readonly asks: number;
  readonly code: RehearsalCode;
  /** What it cost; `null` when a model it used has no price. */
  readonly cost: { readonly usdMicros: number | null; readonly unpriced: boolean };
  /** The receipt it ran under. */
  readonly cmd?: string;
  readonly holder: RehearsalHolder;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly reason?: RehearsalReason;
};

/**
 * The rehearsal ledger of a harness, every move checked.
 *
 * First consumers: `crewhaus rehearse` and the checks of an activation.
 */
export function rehearsalsLedger(harnessDir: string): Ledger {
  return harnessLedger(
    harnessDir,
    { file: controlPaths(harnessDir).rehearsalsFile },
    { machine: "rehearsal" },
  );
}

const STATES: ReadonlySet<unknown> = new Set([
  "running",
  "completed",
  "failed",
  "skipped",
  "cancelled",
]);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const count = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;

/**
 * A ledger row as a rehearsal, or `undefined` when a field a reader decides by is not one.
 *
 * First consumers: {@link readRehearsals}, and `crewhaus rehearse` finding one still running.
 */
export function rehearsalOf(record: LedgerRecord): RehearsalRow | undefined {
  const { id, state, deployment, artifactDigest, input, effects, asks, code, cost, reason } =
    record;
  if (!isId("rh", id) || !STATES.has(state) || !isId("dep", deployment)) return undefined;
  if (typeof artifactDigest !== "string" || !SPEC_REVISION_RE.test(artifactDigest)) {
    return undefined;
  }
  if (!isObject(input) || (input["kind"] !== "case" && input["kind"] !== "text")) return undefined;
  if (!isObject(effects) || !count(effects["captured"]) || !count(effects["local"])) {
    return undefined;
  }
  if (!count(asks) || !(REHEARSAL_CODE as readonly unknown[]).includes(code)) return undefined;
  if (!isObject(cost) || !(cost["usdMicros"] === null || count(cost["usdMicros"]))) {
    return undefined;
  }
  if (reason !== undefined && !(REHEARSAL_REASONS as readonly unknown[]).includes(reason)) {
    return undefined;
  }
  if (!isObject(record["holder"]) || typeof record["startedAt"] !== "string") return undefined;
  const { gen: _gen, claim: _claim, ...row } = record;
  return row as unknown as RehearsalRow;
}

export type RehearsalsRead =
  | { readonly state: "absent" }
  | { readonly state: "unreadable"; readonly reason: string }
  /** Oldest first. A row that is not a rehearsal is left out and counted. */
  | { readonly state: "present"; readonly rows: readonly RehearsalRow[]; readonly unread: number };

/**
 * Every rehearsal as it stands, read-only: no lock, no repair, nothing created.
 *
 * First consumers: `crewhaus rehearse list`, the checks of an activation, and what is kept
 * of the builds.
 */
export function readRehearsals(harnessDir: string): RehearsalsRead {
  const fold = foldStates(rehearsalsLedger(harnessDir));
  if (!fold.ok) {
    return fold.code === "not-found"
      ? { state: "absent" }
      : { state: "unreadable", reason: fold.reason };
  }
  if (fold.records === 0 && fold.gaps.length === 0) return { state: "absent" };
  const rows: RehearsalRow[] = [];
  let unread = fold.gaps.length;
  for (const object of fold.objects.values()) {
    const row = rehearsalOf({ ...object.record, state: object.state });
    if (row === undefined) unread += 1;
    else rows.push(row);
  }
  return { state: "present", rows, unread };
}
