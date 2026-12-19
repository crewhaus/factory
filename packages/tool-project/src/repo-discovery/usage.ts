/**
 * The usage feed: one file of event counts a person connected to this harness, read for how
 * often things happened and for nothing about who did them.
 *
 * - **Four fields are kept**: `event`, `count` (absent is 1), `date` and, optionally,
 *   `version`. Every other field is dropped as the row is parsed, before a record, a body,
 *   a log line or an error message exists, and is listed by its name and a count, never by
 *   a value. A name that is not plain words is not shown either.
 * - **An event name or a version that reads like an identifier** (an address, a UUID, a long
 *   number, a long hex string) drops its row the same way.
 * - **The file is read only while it is the file that was connected**: by its real path,
 *   never through a link, without waiting on it, and at most {@link USAGE_CAPS}. It is never
 *   inside the harness, whose own tools can write there.
 * - **Each event name is one source**, classified at `source` like any other text. The file
 *   is a full export: what one read finds takes the place of what the last one found.
 */
import { basename, dirname } from "node:path";
import type {
  ProjectOmissionReason,
  ProjectUsageFormat,
  ProjectUsageNote,
  ProjectUsageOmission,
} from "@crewhaus/control-contract";
import { readProjectUsage, recordProjectUsageRead } from "@crewhaus/control-records";
import { openForReadSync } from "@crewhaus/tool-safety/fs";
import {
  type CollectPolicy,
  type Collected,
  type Excerpt,
  type ManifestEntry,
  omission,
  sourceOf,
} from "./collect";
import { csvRows } from "./csv";
import { withinSignal } from "./deadline";
import { sameFile } from "./identity";
import { REPOSITORY_CAPS, USAGE_CAPS, type UsageCaps, lowered } from "./rules";

const DAY_MS = 86_400_000;
const EVENT_RE = /^[A-Za-z][A-Za-z0-9_.:/ -]{0,79}$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/;
const COUNT_RE = /^[1-9][0-9]{0,9}$/;
const COUNT_MAX = 1_000_000_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/;
const PLAIN_FIELD_RE = /^[A-Za-z_]{1,40}$/;
const IDENTIFIER_RES: readonly RegExp[] = [
  /@/,
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
  /\d{6}/,
  /[0-9a-f]{16}/i,
];
const FIELDS: ReadonlySet<string> = new Set(["event", "count", "date", "version"]);

const NOT_THE_FILE = "The file is not the one that was connected";
const NOT_READ = "The file could not be read";
const TOOK_TOO_LONG = "The check took too long";

/** One row's values, by the accepted field's lowercase name. Nothing else is in it. */
type Row = ReadonlyMap<string, string>;

/** Counts of what was left out, by reason and, for a field, its shown name. */
class Omissions {
  private readonly counts = new Map<
    string,
    { reason: ProjectOmissionReason; name?: string; count: number }
  >();
  private names = 0;

  constructor(private readonly maxNames: number) {}

  add(reason: ProjectOmissionReason, name?: string, count = 1): void {
    let shown = name !== undefined && PLAIN_FIELD_RE.test(name) ? name : undefined;
    let key = `${reason}\0${shown ?? ""}`;
    if (shown !== undefined && !this.counts.has(key)) {
      if (this.names >= this.maxNames) {
        shown = undefined;
        key = `${reason}\0`;
      } else this.names += 1;
    }
    const line = this.counts.get(key) ?? {
      reason,
      ...(shown !== undefined ? { name: shown } : {}),
      count: 0,
    };
    line.count += count;
    this.counts.set(key, line);
  }

  list(): ProjectUsageOmission[] {
    return [...this.counts.values()].sort((a, b) =>
      `${a.reason}\0${a.name ?? ""}` < `${b.reason}\0${b.name ?? ""}` ? -1 : 1,
    );
  }
}

function looksLikeIdentifier(text: string): boolean {
  return IDENTIFIER_RES.some((re) => re.test(text));
}

/** A day or an instant as its UTC day, or `undefined`. */
function dayOf(text: string, nowMs: number): string | undefined {
  if (!DAY_RE.test(text) && !INSTANT_RE.test(text)) return undefined;
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) return undefined;
  const day = new Date(ms).toISOString().slice(0, 10);
  // A day the calendar does not have reads as another one.
  if (DAY_RE.test(text) && day !== text) return undefined;
  return day > new Date(nowMs + DAY_MS).toISOString().slice(0, 10) ? undefined : day;
}

/** A scalar as text; `undefined` for anything else, so no nested value is ever held. */
function scalar(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  return typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;
}

/** The accepted fields of one JSON line, or `undefined` when it is no row. */
function jsonRow(line: string, omitted: Omissions): Row | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const row = new Map<string, string>();
  let usable = true;
  for (const [name, value] of Object.entries(parsed)) {
    const field = name.toLowerCase();
    if (!FIELDS.has(field)) {
      omitted.add("private-field", name);
      continue;
    }
    if (value === null) continue;
    const text = scalar(value);
    if (text === undefined || row.has(field)) usable = false;
    else row.set(field, text);
  }
  return usable ? row : undefined;
}

/** One event name's counts: a day's total, and how it splits by version. */
type Totals = {
  readonly days: Map<string, Map<string, number>>;
  readonly versions: Set<string>;
  count: number;
};

export type UsageParse = {
  readonly events: ReadonlyMap<string, Totals>;
  readonly omitted: readonly ProjectUsageOmission[];
  /** The text has no row a usage file could be read from: it names no event and no date. */
  readonly unusable?: string;
};

/**
 * Read one usage file's text. Only event names, counts, UTC days and versions come back;
 * everything else is a count under a reason. `cut` says the text stops where the cap did, so
 * its last line is not a whole row.
 */
export function parseUsage(
  text: string,
  format: ProjectUsageFormat,
  options: { readonly now: number; readonly caps?: Partial<UsageCaps>; readonly cut?: boolean },
): UsageParse {
  const caps = lowered(USAGE_CAPS, options.caps);
  const omitted = new Omissions(caps.fieldNames);
  const events = new Map<string, Totals>();
  let whole = text;
  if (options.cut === true) {
    whole = text.slice(0, text.lastIndexOf("\n") + 1);
    omitted.add("cap-reached");
  }

  /** Count one row, or say why it is left out. */
  const count = (
    row: Row | undefined,
  ): readonly [reason: ProjectOmissionReason, name?: string] | undefined => {
    if (row === undefined) return ["unreadable"];
    const event = row.get("event")?.trim() ?? "";
    const version = row.get("version")?.trim() ?? "";
    if (looksLikeIdentifier(event)) return ["private-field", "event"];
    if (looksLikeIdentifier(version)) return ["private-field", "version"];
    const given = row.get("count")?.trim() ?? "";
    const day = dayOf(row.get("date")?.trim() ?? "", options.now);
    if (
      !EVENT_RE.test(event) ||
      day === undefined ||
      (version !== "" && !VERSION_RE.test(version)) ||
      (given !== "" && !COUNT_RE.test(given)) ||
      Number(given) > COUNT_MAX
    ) {
      return ["unreadable"];
    }
    let totals = events.get(event);
    if (totals === undefined) {
      if (events.size >= caps.events) return ["cap-reached"];
      totals = { days: new Map(), versions: new Set(), count: 0 };
      events.set(event, totals);
    }
    if (version !== "" && !totals.versions.has(version)) {
      if (totals.versions.size >= caps.versionsPerEvent) return ["cap-reached"];
      totals.versions.add(version);
    }
    const n = given === "" ? 1 : Number(given);
    const byVersion = totals.days.get(day) ?? new Map<string, number>();
    byVersion.set(version, (byVersion.get(version) ?? 0) + n);
    totals.days.set(day, byVersion);
    totals.count += n;
    return undefined;
  };
  const take = (row: Row | undefined): void => {
    const left = count(row);
    if (left !== undefined) omitted.add(left[0], left[1]);
  };

  if (format === "jsonl") {
    const lines = whole
      .replace(/^\uFEFF/, "")
      .split("\n")
      .filter((l) => l.trim() !== "");
    for (const line of lines.slice(0, caps.rows)) take(jsonRow(line, omitted));
    if (lines.length > caps.rows) {
      omitted.add("cap-reached", undefined, lines.length - caps.rows);
    }
    return { events, omitted: omitted.list() };
  }

  const [header = [], ...rows] = csvRows(whole);
  const names = header.map((name) => name.trim());
  const fields = names.map((name) => name.toLowerCase());
  const accepted = fields.map((field, i) => FIELDS.has(field) && fields.indexOf(field) === i);
  if (!fields.includes("event") || !fields.includes("date")) {
    return {
      events,
      omitted: [],
      unusable: "The file has no event and date columns",
    };
  }
  for (const cells of rows.slice(0, caps.rows)) {
    const row = new Map<string, string>();
    for (const [i, cell] of cells.entries()) {
      if (accepted[i] === true) row.set(fields[i] as string, cell);
      else if (cell !== "") omitted.add("private-field", names[i] ?? "");
    }
    take(cells.length === header.length ? row : undefined);
  }
  if (rows.length > caps.rows) omitted.add("cap-reached", undefined, rows.length - caps.rows);
  return { events, omitted: omitted.list() };
}

const eventsWord = (n: number): string => (n === 1 ? "1 event" : `${n} events`);

/**
 * Whether usage is known for this harness, in one sentence. Home, the CLI and a report all
 * say it with this. A count is a count of events, and is never worded as anything else.
 */
export function usageNote(harnessDir: string): ProjectUsageNote {
  const record = readProjectUsage(harnessDir);
  if (record.state === "absent") {
    return { present: false, note: "Usage unknown: no usage data is connected" };
  }
  const read = record.state === "present" ? record.file.read : undefined;
  if (read?.state !== "ok") {
    const why = read?.why !== undefined ? `. ${read.why}` : "";
    return { present: false, note: `Usage unknown: the usage file has not been read${why}` };
  }
  return {
    present: true,
    note:
      read.events > 0 && read.newest !== null
        ? `Observed: ${eventsWord(read.events)}, newest ${read.newest}`
        : "Observed: no events in the file",
  };
}

/** One event name's text: its name, then each day's total, newest first, by version. */
function textOf(event: string, totals: Totals): string {
  const lines = [...totals.days]
    .sort(([a], [b]) => (a < b ? 1 : -1))
    .map(([day, byVersion]) => {
      const total = [...byVersion.values()].reduce((sum, n) => sum + n, 0);
      const split = [...byVersion]
        .filter(([version]) => version !== "")
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([version, n]) => `${version}: ${n}`);
      return `${day}: ${total}${split.length > 0 ? ` (${split.join(", ")})` : ""}`;
    });
  return [event, ...lines].join("\n");
}

/** What one read of the usage file found, and the write that keeps it on the file's record. */
export type UsageCollected = {
  readonly collected: Collected;
  /** Keep what was read on the usage record. Called after the sources are recorded. */
  keep(): Promise<void>;
};

/** A left-out line in the manifest: never a source, since it names none. */
function manifestLine(line: ProjectUsageOmission): ManifestEntry {
  const ref =
    line.reason === "private-field"
      ? `(${line.name ?? "a field with an unusual name"})`
      : "(rows of the usage file)";
  return omission({ kind: "usage", ref }, line.reason, line.count);
}

/**
 * Read the connected usage file, once, as sources; `undefined` when none is connected. A
 * file that cannot be read keeps every source an earlier read recorded, and says why.
 */
export async function collectUsage(
  harnessDir: string,
  policy: CollectPolicy & { readonly now: () => number },
): Promise<UsageCollected | undefined> {
  const record = readProjectUsage(harnessDir);
  if (record.state === "absent") return undefined;
  const whole = { kind: "usage", ref: "(the usage file)" } as const;
  if (record.state === "unreadable") {
    return {
      collected: { included: [], omitted: [omission(whole, "unreadable")], excerpts: [] },
      keep: async () => undefined,
    };
  }
  const { file } = record;
  const at = new Date(policy.now()).toISOString();
  const keep = async (read: {
    readonly state: "ok" | "failed";
    readonly why?: string;
    readonly events: number;
    readonly newest: string | null;
    readonly omitted: readonly ProjectUsageOmission[];
  }): Promise<void> => {
    await recordProjectUsageRead(harnessDir, file, { at, ...read });
  };
  const failed = (why: string, reason: ProjectOmissionReason): UsageCollected => ({
    collected: { included: [], omitted: [omission(whole, reason)], excerpts: [] },
    keep: () => keep({ state: "failed", why, events: 0, newest: null, omitted: [] }),
  });
  if (policy.signal?.aborted === true) return failed(TOOK_TOO_LONG, "timed-out");
  if (!sameFile(file.path)) return failed(NOT_THE_FILE, "outside-root");
  const read = openForReadSync(dirname(file.path), basename(file.path), {
    maxBytes: USAGE_CAPS.fileBytes,
    followLeafSymlink: false,
  });
  if (!read.ok) return failed(NOT_READ, "unreadable");
  const text = read.text;
  // Asked again now that it was read: what was read of any other file is not kept.
  if (read.real !== file.path || !sameFile(file.path)) return failed(NOT_THE_FILE, "outside-root");
  const parsed = parseUsage(text, file.format, { now: policy.now(), cut: read.truncated });
  if (parsed.unusable !== undefined) return failed(parsed.unusable, "unsupported");

  const included: ManifestEntry[] = [];
  const left: ManifestEntry[] = [];
  const excerpts: Excerpt[] = [];
  const omitted = [...parsed.omitted];
  let events = 0;
  let newest: string | null = null;
  for (const [event, totals] of [...parsed.events].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const where = { kind: "usage" as const, ref: event };
    if ((await policy.excluded?.("usage", event)) === true) {
      left.push(omission(where, "excluded"));
      continue;
    }
    const last = [...totals.days.keys()].sort().at(-1) as string;
    const made = await withinSignal(
      policy.signal,
      () =>
        sourceOf(
          {
            ...where,
            title: `${event}: ${eventsWord(totals.count)}`,
            happenedAt: `${last}T00:00:00.000Z`,
            rule: "usage file",
          },
          textOf(event, totals),
          REPOSITORY_CAPS,
          policy,
        ),
      () => undefined,
    );
    if (made === undefined) return failed(TOOK_TOO_LONG, "timed-out");
    (made.entry.reason === undefined ? included : left).push(made.entry);
    if (made.excerpt !== undefined) excerpts.push(made.excerpt);
    if (made.entry.reason !== undefined) {
      omitted.push({ reason: made.entry.reason, count: 1 });
      continue;
    }
    events += totals.count;
    if (newest === null || last > newest) newest = last;
  }
  return {
    collected: { included, omitted: [...left, ...parsed.omitted.map(manifestLine)], excerpts },
    keep: () => keep({ state: "ok", events, newest, omitted }),
  };
}
