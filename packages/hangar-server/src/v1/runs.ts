/**
 * Runs through the API (#507, #513): a harness's runs and one run, read from its run
 * ledger (content-free), how a run ended, and the run commands, each carried out by the
 * control service's run adapter for the harness's shape. A command is planned first, so
 * every refusal (an operator record, an old build, a daemon that is not there, a run that
 * ended) is answered before anything is written; its effect runs once the receipt is.
 *
 * The service credential that started a run may read, list and cancel that run without
 * reading the whole harness (`creating-service`); no other credential of the service may.
 * A run whose records name a person's records answers its result with `hidden: ["people"]`
 * and no content unless the people domain releases it.
 *
 * A run is served with the fields control-contract's `run` schema declares and nothing
 * else (`RUN_SERVED_FIELDS`): never a sensitivity mark, never the ledger's bookkeeping,
 * never a field the schema does not name, and its open objects with their declared keys
 * only. Its state is its newest row's that has one; the fields its start set come from the
 * newest row that carries each. A run marked `people` is served without its `session` and
 * `resumeScope` unless the people domain releases it.
 *
 * A run's mark is sticky and is read from all of its rows: from the rows a lookup read
 * when they reach the start of its ledger, else from the runs read model, which keeps
 * every mark a run's rows carried. When neither can vouch for every row (a model behind
 * its records, or one past its cap), the run is read as marked `people`.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  CANONICAL_RUN_ID_RE,
  type CommandReceipt,
  type CursorPosition,
  ERROR_CODES,
  EXECUTION_RUN_ID_RE,
  type ErrorCode,
  type EventSensitivity,
  QUEUE_FOR_DEFAULT,
  RUN_SENSITIVITY_FIELDS,
  RUN_SERVED_FIELDS,
  RUN_SERVED_SUBFIELDS,
  RUN_START_FIELDS,
  type WorkCreateSpec,
  isId,
  mintRunId,
  moreSensitive,
  parseRef,
  queueForMs,
  runSensitivityOf,
} from "@crewhaus/control-contract";
import {
  type LedgerRecord,
  RUN_MARK_REFS_MAX,
  type RecordSource,
  type RunSensitivityMarks,
  readPage,
  runsLedger,
} from "@crewhaus/control-records";
import {
  API_RUN_NOT_ALLOWED_MESSAGE,
  type ModelRead,
  RUNS_PROJECTION,
  type RunEntry,
  type RunHome,
  type RunPlan,
  type RunRefusal,
  type RunsState,
  START_PERMISSION,
  caughtUpModel,
  harnessesOfRun,
  isRunLedgerId,
  ownOf,
  planRerun,
  planRetry,
  readModel,
  runAdapterFor,
  runMarksOf,
  runRefOf,
} from "@crewhaus/control-service";
import type { HangarHarnessEntry } from "@crewhaus/harness-registry";
import { RUN_LEDGER_NAME, readPrunedRuns, runEventsPath } from "@crewhaus/harness-supervisor";
import { readHarnessEnvFiles } from "../env-file";
import type { V1Context, V1Handler } from "./context";
import { V1Error } from "./errors";
import { emptyOf, nextCursor, pagingOf, snapshotCursor } from "./lists";
import { entryOf, harnessOf, liveDirOf, liveDirOr409 } from "./resolve";
import { type Submitted, acceptedAnswer, replayedCommand, submitCommand } from "./submit";

const TERMINAL = new Set(["interrupted", "succeeded", "failed", "cancelled"]);

/** How many of a harness's newest run ledger lines a run's harness is looked for in. */
export const RUN_LOOKUP_LINES = 1000;

/** What a run is served from: its newest stateful row, its start's fields, its marks. */
export type ServedFrom = {
  readonly row: LedgerRecord;
  readonly start?: Readonly<Record<string, unknown>>;
  readonly marked?: "people" | "restricted";
};

/** An object's own value under `key`, never an inherited one. */
const own = (value: Readonly<Record<string, unknown>>, key: string): unknown =>
  Object.hasOwn(value, key) ? value[key] : undefined;

const isPlain = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** An open object with its declared keys only; `undefined` when it is not an object. */
function declared(
  value: unknown,
  keys: readonly string[],
  nested?: Readonly<Record<string, readonly string[]>>,
): Record<string, unknown> | undefined {
  if (!isPlain(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const item = own(value, key);
    if (item === undefined) continue;
    const inner = nested?.[key];
    if (inner !== undefined) {
      const kept = declared(item, inner);
      if (kept !== undefined) out[key] = kept;
    } else out[key] = item;
  }
  return out;
}

/** A run's rows (newest first) as what it is served from; a retry's link rides on every row. */
export function servedFromRows(rows: readonly LedgerRecord[]): ServedFrom | undefined {
  const newest = rows.find((r) => typeof r["state"] === "string");
  if (newest === undefined) return undefined;
  // A retry's link (`attemptOf`) is written on its queued row only: it is served on every
  // later row of that run.
  const link = rows.find((r) => typeof own(r, "attemptOf") === "string");
  const row =
    link !== undefined && own(newest, "attemptOf") === undefined
      ? { ...newest, attemptOf: own(link, "attemptOf") }
      : newest;
  const start: Record<string, unknown> = {};
  for (const field of RUN_START_FIELDS) {
    const holder = rows.find((r) => typeof r["state"] === "string" && own(r, field) !== undefined);
    if (holder !== undefined) start[field] = own(holder, field);
  }
  const marked = runSensitivityOf(rows);
  return { row, start, ...(marked !== "internal" ? { marked } : {}) };
}

/**
 * A run as the API serves it: the `run` schema's declared fields of its newest stateful
 * row, each start field from the newest row that set it when that row leaves it out, its
 * open objects with their declared keys, a `parent` only when it is a run id, and the
 * harness it was found in. A run marked `people` drops `session` and `resumeScope` unless
 * `peopleReleased`.
 */
export function servedRun(
  from: ServedFrom,
  harness: string,
  peopleReleased: boolean,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const startOf = from.start ?? {};
  for (const field of RUN_SERVED_FIELDS) {
    let value = own(from.row, field);
    if (value === undefined && (RUN_START_FIELDS as readonly string[]).includes(field)) {
      value = own(startOf, field);
    }
    if (value === undefined) continue;
    switch (field) {
      case "trigger": {
        const kept = declared(value, RUN_SERVED_SUBFIELDS.trigger, {
          source: RUN_SERVED_SUBFIELDS["trigger.source"],
          catchUp: RUN_SERVED_SUBFIELDS["trigger.catchUp"],
        });
        if (kept !== undefined) out[field] = kept;
        break;
      }
      case "cost":
      case "cause": {
        const kept = declared(value, RUN_SERVED_SUBFIELDS[field]);
        if (kept !== undefined) out[field] = kept;
        break;
      }
      case "parent":
        if (typeof value === "string" && CANONICAL_RUN_ID_RE.test(value)) out[field] = value;
        break;
      default:
        out[field] = value;
    }
  }
  if (from.marked === "people" && !peopleReleased) {
    Reflect.deleteProperty(out, "session");
    Reflect.deleteProperty(out, "resumeScope");
  }
  return { ...out, harness };
}

/** Whether the people domain releases a people-marked run's own fields to this caller. */
function peopleReleasedFor(ctx: V1Context, harness: string, run: string): boolean {
  return ctx.access.peopleAllowed({ ref: runRefOf(harness, run), sensitivity: "people" });
}

/** A run served to this caller, people rule applied. */
function servedFor(ctx: V1Context, from: ServedFrom, harness: string): Record<string, unknown> {
  const id = String(own(from.row, "id"));
  const released = from.marked === "people" ? peopleReleasedFor(ctx, harness, id) : true;
  return servedRun(from, harness, released);
}

/** What a run is served from, its mark raised to `mark`. */
function markedAs(from: ServedFrom, mark: EventSensitivity): ServedFrom {
  const marked = moreSensitive(from.marked ?? "internal", mark);
  return marked === "internal" ? from : { ...from, marked };
}

/** One run's rows among a harness's newest lines, newest first, and who started it. */
export type RunFound = {
  readonly entry: HangarHarnessEntry;
  readonly dir: string;
  readonly rows: readonly LedgerRecord[];
  /** The lines read reach the start of the ledger: `rows` are every row the run has. */
  readonly whole: boolean;
  readonly by?: string;
  readonly byCredential?: string;
};

/** A run's rows in one harness's newest lines, newest first, and whether they are all. */
export function rowsWindow(
  dir: string,
  runId: string,
): { readonly rows: LedgerRecord[]; readonly whole: boolean } {
  try {
    const page = readPage(runsLedger(dir), { limit: RUN_LOOKUP_LINES });
    return {
      rows: page.items.map((item) => item.record).filter((record) => record["id"] === runId),
      whole: page.next === undefined,
    };
  } catch {
    return { rows: [], whole: false };
  }
}

/** A run's rows in one harness's newest lines, newest first; empty when none is there. */
export function rowsIn(dir: string, runId: string): LedgerRecord[] {
  return rowsWindow(dir, runId).rows;
}

/**
 * The marks a harness's runs read model vouches for, read once: a run's class, or
 * `undefined` when the model cannot say (read as `people` by every caller).
 */
export function modelMarksOf(
  deps: Pick<V1Context["deps"], "hangarRoot" | "now">,
  hrn: string,
  dir: string,
  read?: ModelRead<RunsState>,
): (id: string) => EventSensitivity | undefined {
  if (read !== undefined) return runMarksOf(read);
  try {
    return runMarksOf(readModel<RunsState>(deps.hangarRoot, hrn, dir, RUNS_PROJECTION, deps.now()));
  } catch {
    return () => undefined;
  }
}

/**
 * A found run's sensitivity from all of its rows: its rows' own marks when the lookup read
 * the whole ledger, else those raised by the runs read model's sticky mark; `people` when
 * the model cannot vouch for every row.
 */
export function runMarkOf(
  deps: V1Context["deps"],
  found: RunFound,
  runId: string,
): EventSensitivity {
  const rows = runSensitivityOf(found.rows);
  if (rows === "people" || found.whole) return rows;
  return moreSensitive(rows, modelMarksOf(deps, found.entry.id, found.dir)(runId) ?? "people");
}

/** Whether a found run is marked `people` and the people domain keeps it from this caller. */
export function peopleWithheld(ctx: V1Context, found: RunFound, runId: string): boolean {
  if (runMarkOf(ctx.deps, found, runId) !== "people") return false;
  return !peopleReleasedFor(ctx, found.entry.id, runId);
}

/** The refusal for a run whose records name a person's, to a caller they are not released to. */
export function peopleRefused(): V1Error {
  return new V1Error({
    status: 403,
    code: "forbidden",
    reason: "people_withheld",
    message: "This run read a person's records, and they are not released to you.",
    details: { hidden: ["people"] },
  });
}

/**
 * The marks a run started again from `source` carries from its first row on: the refs of
 * every mark the source's rows carry when they are read whole. When they are not, and the
 * runs read model says the source is marked, or cannot vouch for it, the new run is marked
 * `people` with the source run's own ref beside the refs that were read (a ref that names
 * the run it was inherited from). `undefined` when the source carries no mark.
 *
 * First consumers: `runs.create` with `from`, `runs.retry`, and Home's automatic retry.
 */
export function inheritedMarksOf(
  deps: Pick<V1Context["deps"], "hangarRoot" | "now">,
  harness: string,
  dir: string,
  source: string,
  read: { readonly rows: readonly LedgerRecord[]; readonly whole: boolean },
): RunSensitivityMarks | undefined {
  const refs: Record<string, Set<string>> = {};
  for (const row of read.rows) {
    for (const field of Object.keys(RUN_SENSITIVITY_FIELDS)) {
      const value = row[field];
      if (!Array.isArray(value)) continue;
      const set = refs[field] ?? new Set<string>();
      for (const ref of value) if (typeof ref === "string") set.add(ref);
      refs[field] = set;
    }
  }
  if (!read.whole) {
    const mark = modelMarksOf(deps, harness, dir)(source);
    // The field that carries a class, as the contract's table names it.
    const fieldOf = (sensitivity: string): string | undefined =>
      Object.entries(RUN_SENSITIVITY_FIELDS).find(([, of]) => of === sensitivity)?.[0];
    const carried = mark === undefined || mark === "people" ? "people" : mark;
    const field = fieldOf(carried);
    if (field !== undefined && (carried === "people" || refs[field] === undefined)) {
      const set = refs[field] ?? new Set<string>();
      set.add(runRefOf(harness, source));
      refs[field] = set;
    }
  }
  const out: Record<string, string[]> = {};
  for (const [field, set] of Object.entries(refs)) {
    const sorted = [...set].sort();
    // More refs than a row holds: the run's own ref stands for the rest.
    out[field] =
      sorted.length <= RUN_MARK_REFS_MAX
        ? sorted
        : [...sorted.slice(0, RUN_MARK_REFS_MAX - 1), runRefOf(harness, source)];
  }
  return Object.keys(out).length > 0 ? (out as RunSensitivityMarks) : undefined;
}

/**
 * {@link inheritedMarksOf} for a run about to be started again, from the rows a rerun plan
 * read when they reach the start of the ledger, else from the run's rows among the
 * ledger's newest lines.
 */
export function marksToInherit(
  deps: Pick<V1Context["deps"], "hangarRoot" | "now">,
  harness: string,
  dir: string,
  source: string,
  planned?: { readonly rows: readonly LedgerRecord[]; readonly whole: boolean },
): RunSensitivityMarks | undefined {
  const read = planned?.whole === true ? planned : rowsWindow(dir, source);
  return inheritedMarksOf(deps, harness, dir, source, read);
}

/** Who asked for a run, and with which credential: both from the row it entered with. */
function byOf(rows: readonly LedgerRecord[]): { by?: string; byCredential?: string } {
  const entry = [...rows]
    .reverse()
    .find((row) => row["state"] === "queued" || row["state"] === "running");
  const by = entry?.["by"];
  const byCredential = entry?.["byCredential"];
  return {
    ...(typeof by === "string" ? { by } : {}),
    ...(typeof byCredential === "string" ? { byCredential } : {}),
  };
}

/**
 * The registered harness whose run ledger holds `runId`: the `?harness=` hint's, else the
 * one harness among the registered ones whose newest lines name it. Two that both do, or
 * none, is `undefined`. Reads only.
 */
export function findRun(
  deps: V1Context["deps"],
  runId: string,
  hint: string | undefined,
): RunFound | undefined {
  // A canonical run's rows only: an execution id is never looked up in a run ledger.
  if (!CANONICAL_RUN_ID_RE.test(runId)) return undefined;
  const at = (entry: HangarHarnessEntry): RunFound | undefined => {
    const dir = liveDirOf(entry);
    if (dir === undefined) return undefined;
    const { rows, whole } = rowsWindow(dir, runId);
    if (rows.length === 0) return undefined;
    return { entry, dir, rows, whole, ...byOf(rows) };
  };
  if (hint !== undefined) {
    const hinted = entryOf(deps, hint);
    return hinted === undefined ? undefined : at(hinted);
  }
  // The read models' index first; the scan below when it does not settle it.
  const indexed = harnessesOfRun(deps.hangarRoot, runId);
  if (indexed !== undefined) {
    const hits = indexed
      .map((id) => deps.registry.get(id))
      .filter(
        (entry): entry is HangarHarnessEntry => entry !== undefined && entry.archived === undefined,
      )
      .map(at)
      .filter((hit): hit is RunFound => hit !== undefined);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return undefined;
  }
  const found: RunFound[] = [];
  for (const entry of deps.registry.list()) {
    if (entry.archived !== undefined) continue;
    const here = at(entry);
    if (here !== undefined) found.push(here);
    if (found.length > 1) return undefined;
  }
  return found[0];
}

/** A supervisor execution found in one harness: its ledger names it, or its prune does. */
export type ExecutionFound = {
  readonly entry: HangarHarnessEntry;
  readonly dir: string;
  /** Retention removed its files, and its prune is on record. */
  readonly pruned: boolean;
  /** Its supervisor ledger lines among the newest ones, newest first. */
  readonly rows: readonly LedgerRecord[];
};

/** The supervisor ledger, `.crewhaus/run/runs.jsonl`, as one record file. */
export function supervisorLedgerOf(dir: string): RecordSource {
  return { root: dir, records: { file: join(".crewhaus", "run", RUN_LEDGER_NAME) } };
}

/**
 * Execution `id`'s lines among a harness's newest supervisor ledger lines, newest first.
 * The ledger is read as one contained record file (a regular file inside the harness,
 * never through a link) and bounded to {@link RUN_LOOKUP_LINES} lines; a ledger that
 * cannot be read that way answers `[]`.
 */
export function executionRowsIn(dir: string, id: string): LedgerRecord[] {
  try {
    return readPage(supervisorLedgerOf(dir), { limit: RUN_LOOKUP_LINES })
      .items.map((item) => item.record)
      .filter((record) => record["runId"] === id);
  } catch {
    return [];
  }
}

/**
 * The registered harness whose supervisor ledger (or prune record) names execution `id`
 * among its newest lines: the `?harness=` hint's, else the one harness that does. Two, or
 * none, is `undefined`. Each record is read contained and bounded. Reads only.
 */
export function findExecution(
  deps: V1Context["deps"],
  id: string,
  hint: string | undefined,
): ExecutionFound | undefined {
  if (!EXECUTION_RUN_ID_RE.test(id)) return undefined;
  const at = (entry: HangarHarnessEntry): ExecutionFound | undefined => {
    const dir = liveDirOf(entry);
    if (dir === undefined) return undefined;
    const rows = executionRowsIn(dir, id);
    const pruned = readPrunedRuns(dir).has(id) && !existsSync(runEventsPath(dir, id));
    if (pruned || rows.length > 0) return { entry, dir, pruned, rows };
    return undefined;
  };
  if (hint !== undefined) {
    const hinted = entryOf(deps, hint);
    return hinted === undefined ? undefined : at(hinted);
  }
  const found: ExecutionFound[] = [];
  for (const entry of deps.registry.list()) {
    if (entry.archived !== undefined) continue;
    const here = at(entry);
    if (here !== undefined) found.push(here);
    if (found.length > 1) return undefined;
  }
  return found[0];
}

/**
 * Whether `by` started a run recorded among a harness's newest run-ledger lines with the
 * credential `credential`: what lets that credential list the harness's runs (its own
 * only) without reading the harness. Reads only.
 */
export function startedRunIn(entry: HangarHarnessEntry, by: string, credential: string): boolean {
  const dir = liveDirOf(entry);
  if (dir === undefined) return false;
  try {
    return readPage(runsLedger(dir), { limit: RUN_LOOKUP_LINES }).items.some(
      (item) => item.record["by"] === by && item.record["byCredential"] === credential,
    );
  } catch {
    return false;
  }
}

/** The 404 for a run this Home has not, or the caller may not see. */
export function notFound(): V1Error {
  return new V1Error({
    status: 404,
    code: "not_found",
    reason: "run_unknown",
    message: "This Home has no run by that id.",
    remedy: "Name its harness with `?harness=`, or run `crewhaus runs list --harness <h>`.",
  });
}

/** The run the request's `{run}` names, or 404. An execution id names no run here. */
export function runOf(ctx: V1Context): RunFound & { readonly runId: string } {
  const runId = String(ctx.params["run"]);
  if (EXECUTION_RUN_ID_RE.test(runId)) throw notFound();
  const found = findRun(ctx.deps, runId, ctx.query["harness"]);
  if (found === undefined) throw notFound();
  return { ...found, runId };
}

/** Whether the caller may see the whole harness, or only the runs it started itself. */
function ownOnly(ctx: V1Context, harness: string): boolean {
  if (ctx.access.canRead(harness)) return false;
  return ctx.access.caller.via === "service";
}

/** A plan's refusal as the API's error. */
function refusalError(refusal: RunRefusal): V1Error {
  const status = (ERROR_CODES as Readonly<Record<string, { statuses: readonly number[] }>>)[
    refusal.code
  ]?.statuses[0];
  return new V1Error({
    status: status ?? 500,
    code: refusal.code as ErrorCode,
    reason: refusal.reason,
    message: refusal.message,
    ...(refusal.verb !== undefined ? { verb: refusal.verb } : {}),
    ...(refusal.remedy !== undefined ? { remedy: refusal.remedy } : {}),
    ...(refusal.retryAfterMs !== undefined ? { retryAfterMs: refusal.retryAfterMs } : {}),
    ...(refusal.current !== undefined ? { details: { current: refusal.current } } : {}),
  });
}

/** What Home lends a run command for one harness. */
export async function homeFor(ctx: V1Context, entry: HangarHarnessEntry): Promise<RunHome> {
  const deps = ctx.deps;
  const target = deps.controlTarget === undefined ? undefined : await deps.controlTarget(entry);
  const startRunJob = deps.startRunJob;
  const stopRunJob = deps.stopRunJob;
  const apiRunCapacity = deps.apiRunCapacity;
  return {
    ...(startRunJob !== undefined
      ? { startRunJob: (_dir, apiRun, mayStart) => startRunJob(entry, apiRun, mayStart) }
      : {}),
    ...(stopRunJob !== undefined
      ? { stopRunJob: (_dir: string, runId: string) => stopRunJob(entry, runId) }
      : {}),
    ...(apiRunCapacity !== undefined ? { apiRunCapacity: () => apiRunCapacity(entry) } : {}),
    ...(deps.controlClient !== undefined ? { controlClient: deps.controlClient } : {}),
    ...(target !== undefined ? { controlTarget: () => target } : {}),
    now: deps.now,
  };
}

/** The run a receipt's run effect names, for a replay. */
function runOfReceipt(receipt: CommandReceipt): string | undefined {
  for (const effect of receipt.effects) {
    if (effect.kind !== "run" || typeof effect.ref !== "string") continue;
    const parsed = parseRef(effect.ref);
    if (!("error" in parsed) && parsed.kind === "run") return parsed.id;
  }
  const target = parseRef(receipt.target);
  return !("error" in target) && target.kind === "run" ? target.id : undefined;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

const list: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOf(entry);
  const paging = pagingOf(ctx.query, "runs");
  if (dir === undefined) {
    return {
      status: 200,
      body: {
        items: [],
        snapshotAt: snapshotCursor("runs", []),
        empty: { reason: "unreachable", remedy: "The harness folder is missing." },
      },
    };
  }
  // A service lists only the runs its own credential started; one with none lists nothing.
  const own = ownOnly(ctx, entry.id) ? (ctx.credentialRef ?? "") : undefined;
  const ledger = runsLedger(dir);
  // Newest first, each run once, at the line it entered with.
  const entries: Array<{
    readonly id: string;
    readonly record: LedgerRecord;
    readonly at: CursorPosition;
  }> = [];
  let snapshotAt: readonly CursorPosition[] | undefined;
  let gaps = 0;
  let before = paging.before;
  let next: CursorPosition | undefined;
  const seen = new Set<string>();
  const links = new Map<string, string>();
  outer: for (;;) {
    const page = readPage(ledger, {
      limit: Math.max(paging.limit, 64),
      ...(before !== undefined ? { before } : {}),
    });
    snapshotAt ??= page.snapshotAt;
    gaps += page.gaps.length;
    for (const item of page.items) {
      const id = item.record["id"];
      // Only an id a run ledger records is a run: any other line is read past.
      if (!isRunLedgerId(id)) continue;
      const link = item.record["attemptOf"];
      if (typeof link === "string" && !links.has(id)) links.set(id, link);
      const state = String(item.record["state"]);
      if (seen.has(id) || (state !== "queued" && state !== "running")) continue;
      if (own !== undefined && (own === "" || item.record["byCredential"] !== own)) continue;
      seen.add(id);
      entries.push({ id, record: item.record, at: item.at });
      if (entries.length === paging.limit) {
        next = item.at;
        break outer;
      }
    }
    if (page.next === undefined) break;
    before = page.next;
  }
  // Each listed run as it stands now, from the run read model or the whole ledger: never
  // from this page's lines alone.
  const newest = newestRowsOf(ctx, entry.id, dir, entries);
  // A retry's link (`attemptOf`) is written on its queued row only: every listed run
  // carries it whatever row it stands at now, from whichever row read names it.
  const items = entries.map((e) => {
    const from =
      newest.rows.get(e.id) ??
      markedAs(servedFromRows([e.record]) ?? { row: e.record }, newest.markOf(e.id));
    const link = links.get(e.id);
    return servedFor(
      ctx,
      typeof link === "string" && from.row["attemptOf"] === undefined
        ? { ...from, row: { ...from.row, attemptOf: link } }
        : from,
      entry.id,
    );
  });
  const verb = `crewhaus runs list --harness ${entry.id}`;
  return {
    status: 200,
    body: {
      items,
      ...(next !== undefined ? { next: nextCursor("runs", next) } : {}),
      snapshotAt: snapshotCursor("runs", snapshotAt ?? []),
      asOf: new Date(ctx.deps.now()).toISOString(),
      stale: newest.stale,
      freshness: newest.freshness,
      ...(gaps > 0
        ? { truncated: { reason: "unreadable_lines", verb } }
        : newest.capped
          ? { truncated: { reason: "fold_capped", verb } }
          : {}),
      ...emptyOf(
        items,
        own !== undefined ? "filtered" : "no-data",
        own !== undefined
          ? "This service has started no run here that is still recorded."
          : "No run is recorded here yet. Start one with `crewhaus runs create <harness> --input-file <path>`.",
      ),
    },
    scrubDir: dir,
  };
};

/** How many ledger lines the fold from the end reads before it stops short. */
export const NEWEST_FOLD_LINES = 20_000;

/** The ledger position `a` is older than or at `b`. */
function atOrBefore(a: CursorPosition, b: CursorPosition): boolean {
  return a.seg < b.seg || (a.seg === b.seg && a.off <= b.off);
}

/**
 * The newest row of each listed run: from the harness's run read model, caught up; for an
 * id it does not hold (or with no model), from the ledger read from its end, newest first,
 * down to the oldest listed entry or {@link NEWEST_FOLD_LINES} lines (`capped`).
 */
function newestRowsOf(
  ctx: V1Context,
  hrn: string,
  dir: string,
  entries: ReadonlyArray<{ readonly id: string; readonly at: CursorPosition }>,
): {
  readonly rows: ReadonlyMap<string, ServedFrom>;
  readonly capped: boolean;
  readonly freshness: "projection" | "direct-fold";
  /** The read model's own catch-up stopped at its caps. */
  readonly stale: boolean;
  /** A run's mark as a model that has seen all of its rows says it; else `people`. */
  readonly markOf: (id: string) => EventSensitivity;
} {
  const rows = new Map<string, ServedFrom>();
  const model = caughtUpModel(ctx.deps.hangarRoot, hrn, dir, RUNS_PROJECTION, ctx.deps.now());
  // Each run's mark from a model that has seen all of its rows; `people` when none can say.
  const marks = modelMarksOf(ctx.deps, hrn, dir, model);
  const marked = (id: string, from: ServedFrom): ServedFrom =>
    markedAs(from, marks(id) ?? "people");
  const wanted = new Set<string>();
  for (const { id } of entries) {
    const kept: RunEntry | undefined =
      model === undefined ? undefined : ownOf(model.state.runs ?? {}, id);
    if (kept !== undefined) rows.set(id, marked(id, kept as ServedFrom));
    else wanted.add(id);
  }
  const freshness = model === undefined ? ("direct-fold" as const) : ("projection" as const);
  const stale = model?.stale ?? false;
  const oldest = entries.at(-1)?.at;
  // The rows the walk saw of each wanted run, newest first.
  const seen = new Map<string, LedgerRecord[]>();
  const settle = (capped: boolean) => {
    for (const [id, list] of seen) {
      const from = servedFromRows(list);
      if (from !== undefined) rows.set(id, marked(id, from));
    }
    return { rows, capped, freshness, stale, markOf: (id: string) => marks(id) ?? "people" };
  };
  if (wanted.size === 0 || oldest === undefined) return settle(false);
  const ledger = runsLedger(dir);
  let before: CursorPosition | undefined;
  let walked = 0;
  for (;;) {
    const page = readPage(ledger, { limit: 512, ...(before !== undefined ? { before } : {}) });
    for (const item of page.items) {
      // The oldest listed entry's own line is read too: its start fields are on it.
      if (
        atOrBefore(item.at, oldest) &&
        !(item.at.seg === oldest.seg && item.at.off === oldest.off)
      ) {
        return settle(false);
      }
      walked += 1;
      const id = item.record["id"];
      if (typeof id === "string" && wanted.has(id)) {
        const list = seen.get(id) ?? [];
        list.push(item.record);
        seen.set(id, list);
      }
      if (walked >= NEWEST_FOLD_LINES) return settle(true);
    }
    if (page.next === undefined) return settle(false);
    before = page.next;
  }
}

const get: V1Handler = async (ctx) => {
  const found = runOf(ctx);
  const from = servedFromRows(found.rows);
  if (from === undefined) throw notFound();
  const served = markedAs(from, runMarkOf(ctx.deps, found, found.runId));
  return { status: 200, body: servedFor(ctx, served, found.entry.id), scrubDir: found.dir };
};

/** Where a run opens in Home, absolute: the owner's address, else the request's own origin. */
function inspectionUrlOf(ctx: V1Context, ref: string): string {
  const base = ctx.deps.baseUrl ?? ctx.url.origin;
  return `${base.replace(/\/+$/, "")}/#/i/${ref}`;
}

const result: V1Handler = async (ctx) => {
  const found = runOf(ctx);
  const newest = found.rows.find((row) => typeof row["state"] === "string");
  if (newest === undefined) throw notFound();
  const state = String(newest["state"]);
  const ref = runRefOf(found.entry.id, found.runId);
  const sensitivity = runMarkOf(ctx.deps, found, found.runId);
  const base = { run: found.runId, state, sensitivity, inspectionUrl: inspectionUrlOf(ctx, ref) };
  if (!TERMINAL.has(state)) return { status: 200, body: base, scrubDir: found.dir };
  if (sensitivity === "people" && !ctx.access.peopleAllowed({ ref, sensitivity })) {
    return { status: 200, body: { ...base, hidden: ["people"] }, scrubDir: found.dir };
  }
  const session = found.rows
    .map((row) => row["session"])
    .find((value) => typeof value === "string");
  // A cost only when a row carries one: an unpriced run is never `$0`.
  const cost = found.rows
    .map((row) => row["cost"])
    .find((value) => typeof value === "object" && value !== null);
  return {
    status: 200,
    body: {
      ...base,
      ...(typeof session === "string" ? { outputRef: `${found.entry.id}/session/${session}` } : {}),
      ...(cost !== undefined ? { cost } : {}),
    },
    scrubDir: found.dir,
  };
};

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** Starting a run again reads the recorded one's request: that needs `h.read.content`. */
function requireContentForFrom(ctx: V1Context, entry: HangarHarnessEntry): void {
  if (typeof ctx.body["from"] !== "string") return;
  if (ctx.access.authorize("h.read.content", { harness: entry.id }).allow) return;
  throw new V1Error({
    status: 403,
    code: "forbidden",
    reason: "permission",
    needs: "h.read.content",
    message: "Starting a run again from a recorded one needs h.read.content on this harness.",
  });
}

/**
 * `runs.create`'s input: the body's, or, with `from`, the recorded request of that run of
 * this harness (its input file, else its seed message), which needs `h.read.content` too.
 * Another harness's run, or one this harness does not record, is 404.
 */
function createInputOf(
  ctx: V1Context,
  entry: HangarHarnessEntry,
  dir: string,
): {
  readonly input: string;
  readonly attemptOf?: string;
  readonly marks?: RunSensitivityMarks;
} {
  const from = ctx.body["from"];
  if (typeof from !== "string") return { input: String(ctx.body["input"]) };
  requireContentForFrom(ctx, entry);
  // A run that read a person's records is started again only by whom it is released to.
  const source = findRun(ctx.deps, from, entry.id);
  if (source !== undefined && peopleWithheld(ctx, source, from)) throw peopleRefused();
  const rerun = planRerun(dir, from, {
    mode: "create-from",
    harness: entry.id,
    envVars: readHarnessEnvFiles(dir).vars,
    now: ctx.deps.now(),
  });
  if (!rerun.ok)
    throw rerun.refusal.code === "not_found" ? notFound() : refusalError(rerun.refusal);
  // Decided again from the rows the plan read, which reach further back: nothing is
  // written yet.
  const planned = { entry, dir, rows: rerun.rows, whole: rerun.whole };
  if (source === undefined && peopleWithheld(ctx, planned, from)) throw peopleRefused();
  const marks = marksToInherit(ctx.deps, entry.id, dir, from, rerun);
  return { input: rerun.input, attemptOf: from, ...(marks !== undefined ? { marks } : {}) };
}

/** The queued row's `queuedUntil` for a queued run: `queueFor` (24h by default) from now. */
function queuedUntilOf(ctx: V1Context, admission: "reject" | "queue"): string | undefined {
  if (admission !== "queue") return undefined;
  const queueFor =
    typeof ctx.body["queueFor"] === "string" ? ctx.body["queueFor"] : QUEUE_FOR_DEFAULT;
  const ms = queueForMs(queueFor);
  return Number.isFinite(ms) ? new Date(ctx.deps.now() + ms).toISOString() : undefined;
}

/**
 * A start its own check refused, or a repeat of one: 403, naming the permission it needed
 * and the receipt. Any other receipt passes.
 */
function requireStartAllowed(receipt: CommandReceipt): void {
  if (receipt.state !== "rejected" || receipt.outcome?.code !== "forbidden") return;
  throw new V1Error({
    status: 403,
    code: "forbidden",
    reason: "permission",
    needs: START_PERMISSION,
    message: API_RUN_NOT_ALLOWED_MESSAGE,
    details: { receipt: receipt.id },
  });
}

const create: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOr409(entry);
  const subject = typeof ctx.body["subject"] === "string" ? ctx.body["subject"] : undefined;
  const admission = ctx.body["admission"] === "queue" ? "queue" : "reject";
  if (
    subject !== undefined &&
    !ctx.access.authorize("h.subject.assert", { harness: entry.id }).allow
  ) {
    throw new V1Error({
      status: 403,
      code: "forbidden",
      reason: "permission",
      needs: "h.subject.assert",
      message: "Naming who a run serves needs h.subject.assert on this harness.",
    });
  }
  requireContentForFrom(ctx, entry);
  // A work item of this harness, by its id or a ref that names this harness by id or slug.
  const work = workOfBody(ctx, entry);
  // The harness is the target: a repeat under the same key fingerprints alike.
  const command = { target: `home/harness/${entry.id}`, ledger: { harness: dir } } as const;
  // A retry is answered with the run it started, whatever would be refused now.
  const replay = await replayedCommand(ctx, command);
  if (replay !== undefined) {
    requireStartAllowed(replay.receipt);
    return createdReplay(replay, entry, dir);
  }
  const { input, attemptOf, marks } = createInputOf(ctx, entry, dir);
  const runId = mintRunId();
  const onInterrupt = ctx.body["onInterrupt"] === "retry-once" ? "retry-once" : undefined;
  const queuedUntil = queuedUntilOf(ctx, admission);
  const plan = await runAdapterFor(entry.target).createRun({
    harnessDir: dir,
    harness: entry.id,
    target: entry.target,
    runId,
    input,
    ...(subject !== undefined ? { subject } : {}),
    admission,
    ...(work !== undefined ? { work } : {}),
    ...(attemptOf !== undefined ? { attemptOf } : {}),
    ...(onInterrupt !== undefined ? { onInterrupt } : {}),
    ...(queuedUntil !== undefined ? { queuedUntil } : {}),
    ...(marks !== undefined ? { marks } : {}),
    home: await homeFor(ctx, entry),
  });
  if (!plan.ok) throw refusalError(plan.refusal);
  const submitted = await submitCommand(ctx, {
    ...command,
    effect: async (receipt, check) => plan.effect(receipt, check),
  });
  requireStartAllowed(submitted.receipt);
  if (submitted.replayed) return createdReplay(submitted, entry, dir);
  const value = submitted.value;
  if (value?.run === undefined) {
    throw new V1Error({
      status: 503,
      code: "unavailable",
      reason: "not_started",
      message: `The run was not started: ${value?.problem ?? "it could not be recorded"}.`,
      details: { receipt: submitted.receipt.id },
    });
  }
  return {
    status: 202,
    body: {
      run: servedFor(ctx, { row: value.run as LedgerRecord }, entry.id),
      receipt: submitted.receipt,
      ...(value.warnings.length > 0 ? { warnings: value.warnings } : {}),
    },
    scrubDir: dir,
  };
};

/**
 * The work item a `runs.create` body names, as the run adapter takes it: a ref that names
 * this harness by its slug is named by its id; anything else is passed as it came, and the
 * adapter refuses another harness's item.
 */
function workOfBody(
  ctx: V1Context,
  entry: HangarHarnessEntry,
): string | WorkCreateSpec | undefined {
  const raw = ctx.body["work"];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") return raw as WorkCreateSpec;
  if (isId("wi", raw)) return raw;
  const parsed = parseRef(raw);
  if (
    !("error" in parsed) &&
    parsed.kind === "work" &&
    entryOf(ctx.deps, parsed.scope)?.id === entry.id
  ) {
    return parsed.id;
  }
  return raw;
}

/** A replayed `runs.create`: 202 with the first run, as it is recorded now. */
function createdReplay(
  submitted: Submitted<unknown>,
  entry: HangarHarnessEntry,
  dir: string,
): ReturnType<typeof acceptedAnswer> {
  const first = runOfReceipt(submitted.receipt);
  const rows = first === undefined ? [] : rowsIn(dir, first);
  // Newest first: the row it was queued with, as the first answer served it.
  const run = rows.at(-1);
  return {
    ...acceptedAnswer(
      submitted,
      run !== undefined ? { run: servedRun({ row: run }, entry.id, false) } : {},
      dir,
    ),
    status: 202,
  };
}

function runCommand(kind: "runs.cancel" | "runs.resume"): V1Handler {
  return async (ctx) => {
    const found = runOf(ctx);
    const dir = liveDirOr409(found.entry);
    const command = {
      target: runRefOf(found.entry.id, found.runId),
      ledger: { harness: dir },
    } as const;
    // A retry is answered with the receipt it repeats: a cancel that succeeded is not
    // refused because the run it cancelled has ended.
    const replay = await replayedCommand(ctx, command);
    if (replay !== undefined) return acceptedAnswer(replay, {}, dir);
    const request = {
      harnessDir: dir,
      harness: found.entry.id,
      target: found.entry.target,
      runId: found.runId,
      home: await homeFor(ctx, found.entry),
    };
    const adapter = runAdapterFor(found.entry.target);
    const plan: RunPlan<unknown> =
      kind === "runs.cancel" ? await adapter.cancelRun(request) : await adapter.resumeRun(request);
    if (!plan.ok) throw refusalError(plan.refusal);
    const submitted = await submitCommand(ctx, {
      ...command,
      effect: async (receipt, check) => plan.effect(receipt, check),
    });
    return acceptedAnswer(submitted, {}, dir);
  };
}

/**
 * `runs.retry`: start an interrupted or failed run again with its recorded request, once.
 * Reading that request needs `h.read.content` too. The new run's `queued` row carries
 * `attemptOf`; a second retry of the same run starts nothing and answers 409 naming the
 * attempt already started.
 */
export const retryHandler: V1Handler = async (ctx) => {
  const found = runOf(ctx);
  const dir = liveDirOr409(found.entry);
  if (!ctx.access.authorize("h.read.content", { harness: found.entry.id }).allow) {
    throw new V1Error({
      status: 403,
      code: "forbidden",
      reason: "permission",
      needs: "h.read.content",
      message: "Retrying a run reads its recorded request: that needs h.read.content.",
    });
  }
  const command = {
    target: runRefOf(found.entry.id, found.runId),
    ledger: { harness: dir },
  } as const;
  const replay = await replayedCommand(ctx, command);
  if (replay !== undefined) {
    requireStartAllowed(replay.receipt);
    return createdReplay(replay, found.entry, dir);
  }
  // A run that read a person's records is retried only by whom it is released to.
  if (peopleWithheld(ctx, found, found.runId)) throw peopleRefused();
  const marks = marksToInherit(ctx.deps, found.entry.id, dir, found.runId, found);
  const expect = typeof ctx.body["expect"] === "string" ? ctx.body["expect"] : undefined;
  const runId = mintRunId();
  const plan = await planRetry({
    harnessDir: dir,
    harness: found.entry.id,
    target: found.entry.target,
    runId: found.runId,
    newRunId: runId,
    envVars: readHarnessEnvFiles(dir).vars,
    now: ctx.deps.now(),
    home: await homeFor(ctx, found.entry),
    ...(expect !== undefined ? { expect } : {}),
    ...(marks !== undefined ? { marks } : {}),
  });
  if (!plan.ok) {
    throw plan.refusal.code === "not_found" ? notFound() : refusalError(plan.refusal);
  }
  const submitted = await submitCommand(ctx, {
    ...command,
    effect: async (receipt, check) => plan.effect(receipt, check),
  });
  // Before the claim's own refusal below: this run was not retried by anyone.
  requireStartAllowed(submitted.receipt);
  if (submitted.replayed) return createdReplay(submitted, found.entry, dir);
  const value = submitted.value;
  if (value?.attempt !== undefined || submitted.receipt.state === "rejected") {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "retry_claimed",
      message: "This run was already retried.",
      ...(value?.attempt !== undefined ? { details: { current: value.attempt } } : {}),
      verb: `crewhaus runs show ${value?.attempt ?? found.runId} --harness ${found.entry.id}`,
    });
  }
  if (value?.run === undefined) {
    throw new V1Error({
      status: 503,
      code: "unavailable",
      reason: "not_started",
      message: `The run was not started: ${value?.problem ?? "it could not be recorded"}.`,
      details: { receipt: submitted.receipt.id },
    });
  }
  return {
    status: 202,
    body: {
      run: servedFor(ctx, { row: value.run as LedgerRecord }, found.entry.id),
      receipt: submitted.receipt,
      ...(value.warnings.length > 0 ? { warnings: value.warnings } : {}),
    },
    scrubDir: dir,
  };
};

export const RUN_HANDLERS: Readonly<Record<string, V1Handler>> = {
  "runs.list": list,
  "runs.get": get,
  "runs.create": create,
  "runs.result": result,
  "runs.cancel": runCommand("runs.cancel"),
  "runs.resume": runCommand("runs.resume"),
};
