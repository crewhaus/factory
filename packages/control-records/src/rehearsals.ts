import { hostname } from "node:os";
import { join } from "node:path";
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
import { parseObject, readRecordFile } from "./io";
import { type LeaseHead, type LeaseProbe, holderProvablyDead } from "./lease";
import { type LedgerRecord, foldStates } from "./ledger";
import { type Ledger, controlPaths, harnessLedger } from "./paths";
import { systemLeaseProbe } from "./process-start";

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

/**
 * A rehearsal as it stands now: one whose row says `running` while its process is provably gone
 * was interrupted, whether or not a later command has settled the row yet. Every reader that
 * waits for a rehearsal, shows one or keeps clear of one asks this. Pure.
 *
 * First consumers: `crewhaus rehearse`, a setup's steps and its cleanup, and Home's pages.
 */
export function standingRehearsal(
  row: RehearsalRow,
  probe: LeaseProbe = systemLeaseProbe,
  host: string = hostname(),
): RehearsalRow {
  if (row.state !== "running") return row;
  const { pid, host: on, startedAt } = row.holder;
  const at = Date.parse(startedAt);
  const holder = { pid, host: on, ...(Number.isFinite(at) ? { startedAtMs: at } : {}) };
  return holderProvablyDead(holder, probe, host)
    ? { ...row, state: "failed", reason: "interrupted" }
    : row;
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

/** The largest file of a rehearsal's folder a reader takes. */
const EVIDENCE_MAX_BYTES = 4 * 1024 * 1024;

/** One call as its line in a rehearsal's folder says it: the tool, and what it was given. */
export type RehearsedCall = {
  readonly tool: string;
  /** What it was given, masked and cut to a length when it was kept. */
  readonly preview: string;
  readonly why?: string;
};

/** What a rehearsal's folder still holds of what it showed. */
export type RehearsalEvidence = {
  /** How it ended, as it was written once: its answer, notes, cost and estimate. */
  readonly result?: Readonly<Record<string, unknown>>;
  /** The calls it recorded instead of doing, and the ones it would have asked about. */
  readonly effects: readonly RehearsedCall[];
  readonly asks: readonly RehearsedCall[];
  /** The change its pull request would have held. */
  readonly diff?: string;
};

/** The calls in one file of lines. A line that is no call is left out. */
function callsIn(text: string | undefined): RehearsedCall[] {
  return (text ?? "").split("\n").flatMap((line) => {
    const row = line.trim() === "" ? undefined : parseObject(line);
    if (row === undefined || typeof row["tool"] !== "string") return [];
    const { tool, preview, why } = row;
    return [
      {
        tool,
        preview: typeof preview === "string" ? preview : "",
        ...(typeof why === "string" ? { why } : {}),
      },
    ];
  });
}

/**
 * What one rehearsal showed, read-only and inside the harness's own folder. Every part that is
 * not there, or cannot be read, is left out: an older rehearsal keeps its row and not its folder.
 *
 * First consumers: Home's page of a rehearsal, and the example a person makes of one.
 */
export function readRehearsalEvidence(harnessDir: string, rh: string): RehearsalEvidence {
  if (!isId("rh", rh)) return { effects: [], asks: [] };
  const dir = join(controlPaths(harnessDir).rehearsalsDir, rh);
  const textOf = (name: string): string | undefined => {
    const read = readRecordFile(harnessDir, join(dir, name), EVIDENCE_MAX_BYTES);
    return read.ok ? read.text : undefined;
  };
  const written = textOf("result.json");
  const result = written === undefined ? undefined : parseObject(written);
  const diff = textOf("diff.patch");
  return {
    ...(result !== undefined ? { result } : {}),
    effects: callsIn(textOf("effects.jsonl")),
    asks: callsIn(textOf("asks.jsonl")),
    ...(diff !== undefined ? { diff } : {}),
  };
}
