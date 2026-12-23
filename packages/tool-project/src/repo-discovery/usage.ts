/**
 * The usage feed: one file of event counts a person connected to this harness, read for how
 * often things happened and for nothing about who did them.
 *
 * - **Four fields are kept**: `event`, `count` (absent is 1), `date` and, optionally,
 *   `version`. Every other field is dropped as the row is parsed, before a record, a body,
 *   a log line or an error message exists, and is listed by its name and a count, never by
 *   a value. A name that is not plain words is not shown either.
 * - **An event name or a version that reads like an identifier is not kept**: an email or
 *   IPv4 address, a UUID, six digits in a row, sixteen hex digits in a row, a 26-character
 *   time-ordered id, or a prefixed random one (`cus_…`, and not `app_ButtonClickedV2`, which
 *   splits into words). An event name is also not kept for seven digits with spaces or
 *   punctuation between them, as a phone or card number is written; a version may have those,
 *   as a dated one does, and four short numbers whose first is under 10 are a version. The
 *   event name drops its row; without the version the row is still counted. A value of any
 *   other kind is not recognized and is kept.
 * - **The file is read only at the path that was connected**, and never through a link:
 *   without waiting on it, and at most {@link USAGE_CAPS}. It is never inside the harness,
 *   whose own tools can write there.
 * - **Each event name is one source**, classified at `source` like any other text. The file
 *   is a full export: what one read finds takes the place of what the last one found.
 */
import { basename, dirname } from "node:path";
import type {
  ProjectOmissionReason,
  ProjectUsageFormat,
  ProjectUsageNote,
  ProjectUsageOmission,
  ProjectUsageRead,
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
import { turn, withinSignal } from "./deadline";
import { type Place, askedWithin, fileAt } from "./identity";
import { OMISSION_WORDS, REPOSITORY_CAPS, USAGE_CAPS, type UsageCaps, WHY, lowered } from "./rules";

const DAY_MS = 86_400_000;
const EVENT_RE = /^[A-Za-z][A-Za-z0-9_.:/ -]{0,79}$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/;
const COUNT_RE = /^[1-9][0-9]{0,9}$/;
const COUNT_MAX = 1_000_000_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/;
const PLAIN_FIELD_RE = /^[A-Za-z_]{1,40}$/;
/** What an identifier looks like in either field. */
const IDENTIFIER_RES: readonly RegExp[] = [
  /@/,
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
  /\d{6}/,
  /[0-9a-f]{16}/i,
  /(?<![0-9a-z])[0-7][0-9a-hjkmnp-tv-z]{25}(?![0-9a-z])/i,
];
/** An IPv4 address. */
const ADDRESS_RE = /(?<!\d)\d{1,3}(?:\.\d{1,3}){3}(?!\d)/;
/** The same in a version, where four numbers starting under 10 are the version itself. */
const VERSION_ADDRESS_RE = /(?<!\d)[1-9]\d{1,2}(?:\.\d{1,3}){3}(?!\d)/;
/** A short prefix and a run of capitals, small letters and digits: a random id, or words. */
const PREFIXED_RE =
  /(?<![A-Za-z0-9])[a-z]{2,10}_(?=[A-Za-z]*\d)(?=[A-Z0-9]*[a-z])(?=[a-z0-9]*[A-Z])([A-Za-z0-9]{12,})/g;
/** A run that splits into capitalized words and short numbers, such as `CheckoutStep2Done`. */
const WORDS_RE =
  /^(?:[a-z]{2,}\d{0,4})?(?:(?:[A-Z]{1,4}(?=[A-Z][a-z]{2})|[A-Z][a-z]{2,}|(?:Up|On|In|To|Of|Go|No|By)(?![a-z])|[A-Z](?=\d))\d{0,4})*$/;
/** Seven digits written apart: a phone or a card number. A dated version reads the same. */
const SPACED_NUMBER_RE = /\d(?:[ ().:/_-]{0,3}\d){6}/;
/** The most of a value the patterns read: a longer one is no event name or version anyway. */
const LOOKED_AT_CHARS = 256;
const FIELDS: ReadonlySet<string> = new Set(["event", "count", "date", "version"]);

/** One row's values, by the accepted field's lowercase name. Nothing else is in it. */
type Row = ReadonlyMap<string, string>;

/** Counts of what was left out: fields by their shown name, and rows by why. */
class Omissions {
  private readonly counts = new Map<
    string,
    { of: "field" | "row" | "version"; reason: ProjectOmissionReason; name?: string; count: number }
  >();
  private names = 0;

  constructor(private readonly maxNames: number) {}

  private add(
    of: "field" | "row" | "version",
    reason: ProjectOmissionReason,
    name: string | undefined,
    count: number,
  ): void {
    const key = `${of}\0${reason}\0${name ?? ""}`;
    const line = this.counts.get(key) ?? {
      of,
      reason,
      ...(name !== undefined ? { name } : {}),
      count: 0,
    };
    line.count += count;
    this.counts.set(key, line);
  }

  /** One field of one row. Its name is kept only when it is plain words, and up to a cap. */
  field(name: string): void {
    let shown = PLAIN_FIELD_RE.test(name) ? name : undefined;
    if (shown !== undefined && !this.counts.has(`field\0private-field\0${shown}`)) {
      if (this.names >= this.maxNames) shown = undefined;
      else this.names += 1;
    }
    this.add("field", "private-field", shown, 1);
  }

  /** Whole rows, and, where their event name is why, that. */
  row(reason: ProjectOmissionReason, name?: "event", count = 1): void {
    this.add("row", reason, name, count);
  }

  /** The version of one row that was counted without it. */
  version(): void {
    this.add("version", "private-field", undefined, 1);
  }

  list(): ProjectUsageOmission[] {
    return [...this.counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, line]) => line);
  }
}

function looksLikeIdentifier(text: string, field: "event" | "version"): boolean {
  const head = text.slice(0, LOOKED_AT_CHARS);
  if (IDENTIFIER_RES.some((re) => re.test(head))) return true;
  for (const [, run = ""] of head.matchAll(PREFIXED_RE)) if (!WORDS_RE.test(run)) return true;
  return field === "version"
    ? VERSION_ADDRESS_RE.test(head)
    : ADDRESS_RE.test(head) || SPACED_NUMBER_RE.test(head);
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

/**
 * The accepted fields of one JSON line; `row` is absent when it is no row, and `named` says
 * whether it names an event and a date at all.
 */
function jsonRow(
  line: string,
  omitted: Omissions,
): { readonly row?: Row; readonly named: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { named: false };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { named: false };
  }
  const row = new Map<string, string>();
  const names = new Set(Object.keys(parsed).map((name) => name.toLowerCase()));
  const named = names.has("event") && names.has("date");
  let usable = true;
  for (const [name, value] of Object.entries(parsed)) {
    const field = name.toLowerCase();
    if (!FIELDS.has(field)) {
      omitted.field(name);
      continue;
    }
    if (value === null) continue;
    const text = scalar(value);
    if (text === undefined || row.has(field)) usable = false;
    else row.set(field, text);
  }
  return usable ? { row, named } : { named };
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
  /** The text has rows, and none of them names an event and a date: it is no usage file. */
  readonly unusable?: string;
};

/** What stands for the end of a file that is larger than one read takes. */
const CUT: ProjectUsageOmission = Object.freeze({ of: "file", reason: "cap-reached" });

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
  }
  const answer = (): UsageParse => ({
    events,
    omitted: [...(options.cut === true ? [CUT] : []), ...omitted.list()],
  });

  /** Count one row, or say why it is left out. */
  const count = (
    row: Row | undefined,
  ): readonly [reason: ProjectOmissionReason, name?: "event"] | undefined => {
    if (row === undefined) return ["unreadable"];
    const event = row.get("event")?.trim() ?? "";
    const named = row.get("version")?.trim() ?? "";
    if (looksLikeIdentifier(event, "event")) return ["private-field", "event"];
    // The event happened all the same: only what may name somebody is left out.
    const nameless = looksLikeIdentifier(named, "version");
    const version = nameless ? "" : named;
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
    if (nameless) omitted.version();
    return undefined;
  };
  const take = (row: Row | undefined): void => {
    const left = count(row);
    if (left !== undefined) omitted.row(left[0], left[1]);
  };

  if (format === "jsonl") {
    const lines = whole
      .replace(/^\uFEFF/, "")
      .split("\n")
      .filter((l) => l.trim() !== "");
    let named = lines.length === 0;
    for (const line of lines.slice(0, caps.rows)) {
      const read = jsonRow(line, omitted);
      named ||= read.named;
      take(read.row);
    }
    if (!named) {
      return { events, omitted: [], unusable: "The file has no row with an event and a date" };
    }
    if (lines.length > caps.rows) omitted.row("cap-reached", undefined, lines.length - caps.rows);
    return answer();
  }

  // A file with nothing in it has no header either, and no events.
  if (whole.trim() === "") return answer();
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
      else if (cell !== "") omitted.field(names[i] ?? "");
    }
    take(cells.length === header.length ? row : undefined);
  }
  if (rows.length > caps.rows) omitted.row("cap-reached", undefined, rows.length - caps.rows);
  return answer();
}

const counted = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const eventsWord = (n: number): string => counted(n, "event", "events");

/**
 * What a read of the usage file left out, a sentence each: names and counts, never a value.
 * Home says the same from the same list.
 */
export function usageLeftOut(omitted: readonly ProjectUsageOmission[]): string[] {
  const out: string[] = [];
  const fields = omitted.filter((l) => l.of === "field");
  if (fields.length > 0) {
    const what = counted(
      fields.length,
      "field that is not an event name, count, date or version",
      "fields that are not event names, counts, dates or versions",
    );
    const names = fields.map((l) => l.name ?? "a field with an unusual name");
    out.push(`Left out: ${what} (${names.join(", ")})`);
  }
  for (const line of omitted) {
    const n = line.count ?? 1;
    if (line.of === "file") {
      out.push("The file is larger than Home reads, so its last part was not counted");
    } else if (line.of === "version") {
      const rows = counted(n, "row", "rows");
      out.push(
        `Left out: the version of ${rows}, which looks like an identifier. The events are counted`,
      );
    } else if (line.of === "row" && line.reason === "private-field") {
      out.push(`Left out: ${counted(n, "row", "rows")} whose event name looks like an identifier`);
    } else if (line.of !== "field") {
      const [one, many] = line.of === "event" ? ["event name", "event names"] : ["row", "rows"];
      const what = counted(n, `${one}: it`, `${many}: each`);
      out.push(`Left out: ${what} ${OMISSION_WORDS[line.reason]}`);
    }
  }
  return out;
}

/** Why a file that was read gave no event, or `undefined` when there was nothing in it. */
function nothingKept(read: ProjectUsageRead): string | undefined {
  const lost = read.omitted.filter((l) => l.of !== "field" && l.of !== "version");
  if (lost.length === 0) return undefined;
  if (lost.every((l) => l.reason === "excluded")) {
    return "a person excluded every event name in the usage file";
  }
  const total = (of: ProjectUsageOmission["of"]): number =>
    lost.reduce((sum, l) => sum + (l.of === of ? (l.count ?? 0) : 0), 0);
  const [rows, names] = [total("row"), total("event")];
  const left = [
    ...(rows > 0 ? [counted(rows, "row", "rows")] : []),
    ...(names > 0 ? [counted(names, "event name", "event names")] : []),
  ];
  return `no row of the usage file could be read${
    left.length > 0 ? `. Left out: ${left.join(" and ")}` : ""
  }`;
}

/**
 * Whether usage is known for this harness, in one sentence. Home, the CLI and a report all
 * say it with this. A count is a count of events, and is never worded as anything else. "No
 * events" is said only of a file that holds none: where every row was left out, usage is not
 * known.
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
  if (read.events > 0 && read.newest !== null) {
    return {
      present: true,
      note: `Observed: ${eventsWord(read.events)}, newest ${read.newest}`,
    };
  }
  const why = nothingKept(read);
  return why === undefined
    ? { present: true, note: "Observed: no events in the file" }
    : { present: false, note: `Usage unknown: ${why}` };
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
    line.of === "field"
      ? `(${line.name ?? "a field with an unusual name"})`
      : line.of === "file"
        ? "(the end of the usage file)"
        : line.of === "version"
          ? "(versions in the usage file)"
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
  const notHere = (place: Exclude<Place, "same">): UsageCollected =>
    place === "other"
      ? failed(WHY.otherFile, "outside-root")
      : failed(WHY.closedFile, "unreadable");
  const before = await askedWithin(policy.signal, file.path, fileAt);
  if (before === undefined) return failed(WHY.late, "timed-out");
  if (before !== "same") return notHere(before);
  const read = openForReadSync(dirname(file.path), basename(file.path), {
    maxBytes: USAGE_CAPS.fileBytes,
    followLeafSymlink: false,
  });
  // Asked again now that it was read: what was read of any other file is not kept.
  const after = fileAt(file.path);
  if (after !== "same") return notHere(after);
  if (!read.ok) return notHere("closed");
  if (read.real !== file.path) return notHere("other");
  const text = read.text;
  const parsed = parseUsage(text, file.format, { now: policy.now(), cut: read.truncated });
  if (parsed.unusable !== undefined) return failed(parsed.unusable, "unsupported");

  const included: ManifestEntry[] = [];
  const left: ManifestEntry[] = [];
  const excerpts: Excerpt[] = [];
  /** The event names left out whole, by why. */
  const names = new Map<ProjectOmissionReason, number>();
  const leave = (reason: ProjectOmissionReason) => names.set(reason, (names.get(reason) ?? 0) + 1);
  let events = 0;
  let newest: string | null = null;
  for (const [event, totals] of [...parsed.events].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const where = { kind: "usage" as const, ref: event };
    await turn();
    if ((await policy.excluded?.("usage", event)) === true) {
      left.push(omission(where, "excluded"));
      leave("excluded");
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
    if (made === undefined) return failed(WHY.late, "timed-out");
    (made.entry.reason === undefined ? included : left).push(made.entry);
    if (made.excerpt !== undefined) excerpts.push(made.excerpt);
    if (made.entry.reason !== undefined) {
      leave(made.entry.reason);
      continue;
    }
    events += totals.count;
    if (newest === null || last > newest) newest = last;
  }
  const omitted: ProjectUsageOmission[] = [
    ...parsed.omitted,
    ...[...names].map(([reason, count]) => ({ of: "event" as const, reason, count })),
  ];
  return {
    collected: { included, omitted: [...left, ...parsed.omitted.map(manifestLine)], excerpts },
    keep: () => keep({ state: "ok", events, newest, omitted }),
  };
}
