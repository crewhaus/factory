/**
 * What the watch after activation reads, gathered once for a harness, and the commands
 * that move a change on. Both the CLI's writer pass and Home's writers and sweep build
 * their `observeChanges` inputs here, so every writer records the same thing, and every
 * reader shows the same next commands.
 *
 * `observeInputs` reads; it never writes. Each watched change's base is the base run its
 * check recorded (read from under that change's own `runs/`, checked against the row's
 * evidence digest); its runs are the newest live, complete and measured run of the
 * lineage its check was run on (`.crewhaus/evals`, every file contained and read only
 * when it is a regular file). The watch only ever compares the latest run after
 * activation, so one run per lineage is all it reads.
 */
import { closeSync, existsSync, readSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { openAuditLog } from "@crewhaus/audit-log";
import { latestRunIndexEntries, parseRunIndex } from "@crewhaus/eval-report";
import type { EvalRunSummary } from "@crewhaus/eval-runner";
import { openForReadFd, openForReadSync } from "@crewhaus/tool-safety/fs";
import { underRuns, verifiedEvidence } from "./content";
import { type AuditView, type WatchRun, type WatchSignal, watchOf } from "./lifecycle";
import { type ChangeRow, readChanges } from "./store";

/** The audit log's day files. */
const AUDIT_DAY_RE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

/** The largest run summary or index the watch reads. */
const MAX_RUN_BYTES = 32 * 1024 * 1024;

const EVAL_RUN_ID_RE = /^run_[0-9a-f]{16}$/;

/**
 * The SLO mitigation records the run path's SLO sink wrote to the harness's audit log
 * since `sinceMs`: what the watch after activation reads for an SLO rollback. A log
 * that cannot be read is `"unreadable"`, never an empty tail.
 */
export async function sloAuditSince(
  harnessDir: string,
  sinceMs: number,
): Promise<AuditView[] | "unreadable"> {
  const dir = join(harnessDir, ".crewhaus", "audit");
  if (!existsSync(dir)) return [];
  try {
    // A day before, so a day file named in another zone than the record's time is read.
    const sinceDay = new Date(sinceMs - 86_400_000).toISOString().slice(0, 10);
    const days = readdirSync(dir)
      .filter((name) => AUDIT_DAY_RE.test(name))
      .map((name) => name.slice(0, 10))
      .filter((day) => day >= sinceDay)
      .sort();
    if (days.length === 0) return [];
    const log = await openAuditLog({ rootDir: dir });
    const out: AuditView[] = [];
    for (const day of days) {
      for await (const record of log.read({ day })) {
        if (record.kind === "slo_mitigation" && record.ts >= sinceMs) {
          out.push({ kind: record.kind, ts: record.ts, payload: record.payload });
        }
      }
    }
    return out;
  } catch {
    return "unreadable";
  }
}

/** A run summary, or `undefined` when the text is not one. */
function summaryOf(text: string): EvalRunSummary | undefined {
  try {
    const v = JSON.parse(text) as Partial<EvalRunSummary>;
    return typeof v === "object" &&
      v !== null &&
      typeof v.runId === "string" &&
      Array.isArray(v.samples) &&
      typeof v.config === "object" &&
      v.config !== null
      ? (v as EvalRunSummary)
      : undefined;
  } catch {
    return undefined;
  }
}

/** A `results.json` under `root`, contained, a regular file, whole; else `undefined`. */
function readSummary(root: string, rel: string): EvalRunSummary | undefined {
  const read = openForReadSync(root, rel, { maxBytes: MAX_RUN_BYTES, followLeafSymlink: false });
  if (!read.ok || read.truncated) return undefined;
  return summaryOf(read.text);
}

/**
 * What one watched change's check recorded about where it was measured. `undecided`
 * says why the watch cannot be decided for it: evidence that does not verify, or a base
 * run the evidence names that cannot be read whole or is not the run it names.
 */
type WatchedEvidence = {
  readonly lineage?: string;
  readonly base?: EvalRunSummary;
  readonly undecided?: string;
};

async function watchedEvidenceOf(harnessDir: string, row: ChangeRow): Promise<WatchedEvidence> {
  const verified = await verifiedEvidence(harnessDir, row);
  if (!verified.ok) return { undecided: "its check's evidence cannot be verified" };
  const evidence = verified.evidence as {
    lineage?: { dataset?: unknown };
    base?: { dir?: unknown; runId?: unknown };
  };
  const lineage =
    typeof evidence.lineage?.dataset === "string" ? evidence.lineage.dataset : undefined;
  const named = { ...(lineage !== undefined ? { lineage } : {}) };
  // A dataset change's check has no base run, by design: its watch only ends.
  if (evidence.base === undefined || evidence.base === null) return named;
  const dir = evidence.base.dir;
  if (typeof dir !== "string" || !underRuns(harnessDir, row, dir)) {
    return { ...named, undecided: "its base run is not where its check recorded it" };
  }
  const base = readSummary(harnessDir, join(dir, "results.json"));
  if (base === undefined) return { ...named, undecided: "its base run cannot be read" };
  if (typeof evidence.base.runId === "string" && base.runId !== evidence.base.runId) {
    return { ...named, undecided: "its base run is not the run its check recorded" };
  }
  return { ...named, base };
}

/**
 * The newest lines of the harness's eval index (its tail: the newest rows are the ones
 * the watch needs), contained, a regular file, never waiting. `undefined` when there is
 * no index; `"unreadable"` when there is one that cannot be read.
 */
function readIndexTail(harnessDir: string): string | undefined | "unreadable" {
  const opened = openForReadFd(harnessDir, join(".crewhaus", "evals", "index.jsonl"), {
    maxBytes: "in-parts",
    followLeafSymlink: false,
  });
  if (!opened.ok) return opened.code === "not-found" ? undefined : "unreadable";
  try {
    const size = opened.stats.size;
    const take = Math.min(size, MAX_RUN_BYTES);
    const start = size - take;
    const buf = Buffer.alloc(take);
    let read = 0;
    while (read < take) {
      const got = readSync(opened.fd, buf, read, take - read, start + read);
      if (got === 0) break;
      read += got;
    }
    const text = buf.subarray(0, read).toString("utf8");
    // A cut read drops its first, partial line: every line kept is whole.
    return start === 0 ? text : text.slice(text.indexOf("\n") + 1);
  } catch {
    return "unreadable";
  } finally {
    closeSync(opened.fd);
  }
}

/**
 * What the watch reads of each lineage: its newest live, complete, measured run after
 * `sinceMs`, or why it cannot say (`undecided`). A newest run whose results cannot be
 * read whole, or whose results name another run, decides nothing; an index that cannot
 * be read decides nothing for any lineage.
 */
type LineageRuns = {
  readonly newest: Map<string, WatchRun>;
  readonly undecided: Map<string, string>;
};

function newestRunsOf(
  harnessDir: string,
  lineages: ReadonlySet<string>,
  sinceMs: number,
): LineageRuns {
  const newest = new Map<string, WatchRun>();
  const undecided = new Map<string, string>();
  if (lineages.size === 0) return { newest, undecided };
  const evals = join(harnessDir, ".crewhaus", "evals");
  const text = readIndexTail(harnessDir);
  if (text === undefined) return { newest, undecided };
  let parsed: ReturnType<typeof parseRunIndex> | undefined;
  if (text !== "unreadable") {
    try {
      parsed = parseRunIndex(text);
    } catch {
      parsed = undefined;
    }
  }
  if (parsed === undefined) {
    for (const lineage of lineages) undecided.set(lineage, "the eval history cannot be read");
    return { newest, undecided };
  }
  const entries = latestRunIndexEntries(parsed)
    .filter(
      (e) =>
        lineages.has(e.datasetName) &&
        e.purpose === undefined &&
        e.partial !== true &&
        e.measuredCount !== 0 &&
        e.sampleCount !== 0 &&
        Date.parse(e.ts) >= sinceMs,
    )
    .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  for (const entry of entries) {
    if (newest.has(entry.datasetName) || undecided.has(entry.datasetName)) continue;
    // Only the newest run says what the watch says; one that cannot be read decides nothing.
    if (!EVAL_RUN_ID_RE.test(entry.runId)) {
      undecided.set(entry.datasetName, "its newest run is not named as a run");
      continue;
    }
    const summary = readSummary(evals, join(entry.runId, "results.json"));
    if (summary === undefined) {
      undecided.set(entry.datasetName, `run ${entry.runId}'s results cannot be read`);
    } else if (summary.runId !== entry.runId) {
      undecided.set(entry.datasetName, `run ${entry.runId}'s results name another run`);
    } else {
      newest.set(entry.datasetName, { ts: entry.ts, summary });
    }
  }
  return { newest, undecided };
}

export type ObserveInputs = {
  /** A watched change's base run, or `undefined` (no signal for it). */
  readonly baseOf: (row: ChangeRow) => EvalRunSummary | undefined;
  /** A watched change's lineage's newest run, as the watch reads runs. */
  readonly runsOf: (row: ChangeRow) => ReadonlyArray<WatchRun>;
  /** The SLO audit tail since the oldest watched change; `[]` when none is watched. */
  readonly audit: ReadonlyArray<AuditView> | "unreadable";
  /**
   * Why a watched change's watch cannot be decided now (its evidence, its base run or
   * its lineage's newest run cannot be read), or `undefined` when it can. A writer never
   * records such a change kept.
   */
  readonly undecided: (row: ChangeRow) => string | undefined;
};

export type ObserveInputsOptions = {
  /** Read the SLO audit too (a writer's pass); a read leaves it out. Default true. */
  readonly audit?: boolean;
};

const NOTHING: ObserveInputs = {
  baseOf: () => undefined,
  runsOf: () => [],
  audit: [],
  undecided: () => undefined,
};

/**
 * Everything `observeChanges` reads for the watch, for every `monitoring` change of a
 * harness: each one's base run, its lineage's newest run, and the SLO audit since the
 * oldest of them was activated. Writes nothing.
 */
export async function observeInputs(
  harnessDir: string,
  opts: ObserveInputsOptions = {},
): Promise<ObserveInputs> {
  const read = readChanges(harnessDir);
  if (read.state !== "present") return NOTHING;
  const watched = read.rows.filter((r) => r.state === "monitoring");
  if (watched.length === 0) return NOTHING;
  const since = Math.min(
    ...watched.map((r) => Date.parse(r.at)).filter((ms) => Number.isFinite(ms)),
  );
  const sinceMs = Number.isFinite(since) ? since : 0;
  const bases = new Map<string, EvalRunSummary>();
  const lineageOf = new Map<string, string>();
  const why = new Map<string, string>();
  for (const row of watched) {
    const evidence = await watchedEvidenceOf(harnessDir, row);
    if (evidence.lineage !== undefined) lineageOf.set(row.id, evidence.lineage);
    if (evidence.base !== undefined) bases.set(row.id, evidence.base);
    if (evidence.undecided !== undefined) why.set(row.id, evidence.undecided);
  }
  const runs = newestRunsOf(harnessDir, new Set(lineageOf.values()), sinceMs);
  const audit = opts.audit === false ? [] : await sloAuditSince(harnessDir, sinceMs);
  return {
    baseOf: (row) => bases.get(row.id),
    runsOf: (row) => {
      const lineage = lineageOf.get(row.id);
      const run = lineage === undefined ? undefined : runs.newest.get(lineage);
      return run === undefined ? [] : [run];
    },
    audit,
    undecided: (row) => {
      const own = why.get(row.id);
      if (own !== undefined) return own;
      const lineage = lineageOf.get(row.id);
      return lineage === undefined ? undefined : runs.undecided.get(lineage);
    },
  };
}

/**
 * The watch's signal for each `monitoring` change, as a reader shows it before any
 * writer recorded it (`effectiveChangeState`'s `signals`). Pure over its inputs.
 */
export function watchSignals(
  rows: ReadonlyArray<ChangeRow>,
  inputs: ObserveInputs,
  now: number,
): Map<string, WatchSignal> {
  const out = new Map<string, WatchSignal>();
  for (const row of rows) {
    if (row.state !== "monitoring") continue;
    const base = inputs.baseOf(row);
    out.set(
      row.id,
      watchOf(row, {
        ...(base !== undefined ? { base } : {}),
        runs: inputs.runsOf(row),
        audit: inputs.audit === "unreadable" ? [] : inputs.audit,
        activatedAt: row.at,
        now,
      }),
    );
  }
  return out;
}

/** The flag an adopt line carries when the change had no held-out check. */
export const WITHOUT_HOLDOUT_FLAG = "--without-holdout";

/**
 * The commands that move a change on from where it is, each runnable as printed: an
 * adopt line for a change whose check found no holdout to read carries
 * `--without-holdout`, which adoption asks for. A regressed change is rolled back with
 * its adoption's revision. `decisionState` is the adoption decision's state, when it
 * has one.
 */
export function nextCommandsOf(row: ChangeRow, decisionState: string | undefined): string[] {
  const id = row.id;
  switch (row.state) {
    case "proposed":
    case "failed":
      return [`crewhaus changes check ${id}`, `crewhaus changes withdraw ${id}`];
    case "checked":
      return [
        `crewhaus changes decline ${id} --reason not-worth-it`,
        `crewhaus changes withdraw ${id}`,
      ];
    case "awaiting-decision":
      if (row.decision === undefined) return [];
      return decisionState === "granted"
        ? [adoptCommandOf(row)]
        : [`crewhaus approvals grant ${row.decision}`, `crewhaus approvals deny ${row.decision}`];
    case "adopted":
      return [
        "crewhaus deploy activate",
        ...(row.adoption !== undefined
          ? [`crewhaus changes rollback ${id} --expect ${row.adoption.revision}`]
          : []),
      ];
    case "monitoring":
    case "regressed":
      return row.adoption !== undefined
        ? [`crewhaus changes rollback ${id} --expect ${row.adoption.revision}`]
        : [];
    default:
      return [];
  }
}

/** The adopt line for a change, as `nextCommandsOf` prints it. */
export function adoptCommandOf(row: Pick<ChangeRow, "id" | "base" | "verdict">): string {
  return `crewhaus changes adopt ${row.id} --expect ${row.base.revision}${
    row.verdict?.holdout === "absent" ? ` ${WITHOUT_HOLDOUT_FLAG}` : ""
  }`;
}
