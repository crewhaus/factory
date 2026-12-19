/**
 * What Home knows of the names kept in a harness's Thredz workspace: its articles and its
 * records, each by id, name, version and state. Search and the item lists read them from here,
 * and only Home's own sweep asks Thredz for them.
 *
 * - Kept in memory only, and never a body: a name, an id, its tags and when it changed.
 * - One key is asked for at most {@link NAMES_MAX} rows in {@link NAMES_EVERY_MS}, however many
 *   harnesses, roles and spaces use it.
 * - When Thredz says to wait, Home waits as long as it says. What was read before stays, said
 *   to be `cached`. A workspace that never answered is an error for whoever lists it, never an
 *   empty list.
 * - With `knowledge.thredzIndex` off, nothing is asked and nothing is kept.
 */
import { createHash } from "node:crypto";
import { canonicalJson } from "@crewhaus/control-contract";
import type { ThredzRow, ThredzSource } from "@crewhaus/knowledge-index";
import {
  type SessionContext,
  type ThredzIdentity,
  type ThredzSession,
  type UpstreamResult,
  arrayFrom,
  asRecord,
  callThredz,
  stringField,
  thredzIdentities,
} from "./thredz";

/** How many rows one key is asked for in one reading. */
export const NAMES_MAX = 250;
/** How long a reading stands. */
export const NAMES_EVERY_MS = 15 * 60_000;
/** How long a workspace that did not answer is left alone, when it did not say. */
export const NAMES_RETRY_MS = 2 * 60_000;
/** How many articles are read before records have their turn. */
const ARTICLES_MAX = 200;
/** The most rows Thredz gives in one page. */
const PAGE = 100;

export type NamedHarness = { readonly id: string; readonly dir: string };

export type ThredzNames = {
  /** What was read last. Asks nothing of the network. `undefined`: no Thredz, or turned off. */
  of(harness: NamedHarness): ThredzSource | undefined;
  /** Whether a harness's names are here, and since when. */
  state(harness: NamedHarness): {
    readonly state: "live" | "cached" | "off";
    readonly asOf?: string;
  };
  /**
   * Ask Thredz for what is due, for these harnesses and no other. Never throws, and never
   * asks twice at once.
   */
  refresh(harnesses: readonly NamedHarness[]): Promise<void>;
  /**
   * One article or record as Thredz answered it after Home changed it, or `undefined` for one
   * that is in the trash now: search shows the change without asking again. `false` when this
   * key's names are not here.
   */
  wrote(
    session: ThredzSession,
    what: {
      readonly store: "wiki" | "records";
      /** The space an article is in. Absent: none. */
      readonly space?: string;
      readonly id: string;
    },
    now: unknown,
  ): boolean;
};

/** A harness's Thredz workspace, as Home's own operations reach it. */
export type ThredzPort = {
  /** What a harness's keys are resolved from. */
  readonly contextOf: (harness: NamedHarness) => SessionContext;
  readonly names: ThredzNames;
  /** Home's setting: whether the names kept in Thredz are in search. */
  readonly indexed: () => boolean;
  readonly setIndexed: (on: boolean) => void;
};

export type ThredzNamesDeps = {
  /** Home's setting, asked on every call. */
  readonly enabled: () => boolean;
  /** A harness's files, contained, and its environment. */
  readonly contextOf: (harness: NamedHarness) => SessionContext;
  readonly now: () => number;
  readonly call?: typeof callThredz;
};

type Rows = { readonly wiki: readonly ThredzRow[]; readonly records: readonly ThredzRow[] };

/** One reading with one key: its articles by space asked for, and its records. */
type Reading = {
  readonly spaces: Map<string, readonly ThredzRow[]>;
  records: readonly ThredzRow[];
  /** When it was read. Absent until Thredz answered once. */
  asOf?: number;
  /** The last attempt did not read everything it asked for. */
  failed: boolean;
  /** Not asked again before this. */
  next: number;
};

type Used = { readonly reading: Reading; readonly space: string; readonly role?: string };

const NO_SPACE = "";

/** One key at one address, without the key. */
function credentialOf(session: ThredzSession): string {
  return createHash("sha256").update(`${session.baseUrl}\n${session.key}`).digest("hex");
}

function articleRow(raw: unknown): ThredzRow | undefined {
  const row = asRecord(raw);
  const id = stringField(row["slug"]);
  // Thredz's own public pages are not this harness's knowledge.
  if (id === null || row["visibility"] === "public") return undefined;
  return { ...rowOf(row, id), ...spaceOf(row), ...versionOf(row) };
}

const spaceOf = (row: Record<string, unknown>): { readonly space?: string } => {
  const space = stringField(row["spaceSlug"]);
  return space === null ? {} : { space };
};

const versionOf = (row: Record<string, unknown>): { readonly version?: number } =>
  typeof row["version"] === "number" ? { version: row["version"] } : {};

function recordRow(raw: unknown): ThredzRow | undefined {
  const row = asRecord(raw);
  const id = stringField(row["_id"]) ?? stringField(row["id"]);
  return id === null ? undefined : rowOf(row, id);
}

function rowOf(row: Record<string, unknown>, id: string): ThredzRow {
  const updatedAt = stringField(row["updatedAt"]);
  const status = stringField(row["status"]);
  const tags = Array.isArray(row["tags"])
    ? row["tags"].filter((tag): tag is string => typeof tag === "string")
    : [];
  return {
    id,
    title: stringField(row["title"]) ?? id,
    ...(updatedAt !== null ? { updatedAt } : {}),
    ...(status !== null ? { status } : {}),
    ...(tags.length > 0 ? { tags } : {}),
  };
}

/** How long Thredz asked to be left alone, from a `Retry-After` in seconds or as a date. */
function waitOf(result: UpstreamResult, now: number): number {
  const said = result.retryAfter;
  if (result.status !== 429 || said === null) return NAMES_RETRY_MS;
  const seconds = Number(said);
  const until = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(said) - now;
  return Number.isFinite(until) && until > 0 ? until : NAMES_RETRY_MS;
}

export function createThredzNames(deps: ThredzNamesDeps): ThredzNames {
  const call = deps.call ?? callThredz;
  const readings = new Map<string, Reading>();
  const harnesses = new Map<string, { readonly dir: string; readonly uses: readonly Used[] }>();
  let asking: Promise<void> | undefined;

  /** Read one list to its end, or to `max` rows. `undefined` when Thredz did not answer it. */
  async function pages(
    session: ThredzSession,
    max: number,
    page: (
      limit: number,
      cursor: string | undefined,
      n: number,
    ) => { path: string; query: Record<string, unknown> },
    rowsIn: (data: unknown) => readonly unknown[],
  ): Promise<readonly unknown[] | UpstreamResult> {
    const rows: unknown[] = [];
    let cursor: string | undefined;
    for (let n = 1; rows.length < max; n += 1) {
      const limit = Math.min(PAGE, max - rows.length);
      const { path, query } = page(limit, cursor, n);
      const result = await call(session, "GET", path, { query });
      if (!result.ok) return result;
      const got = rowsIn(result.data).slice(0, limit);
      rows.push(...got);
      const body = asRecord(result.data);
      cursor = stringField(body["cursor"]) ?? undefined;
      const pageCount = asRecord(body["pagination"])["pages"];
      const more = cursor !== undefined || (typeof pageCount === "number" && pageCount > n);
      if (got.length === 0 || !more) break;
    }
    return rows;
  }

  /** One reading with one key: the articles of each space it is used for, then its records. */
  async function read(
    session: ThredzSession,
    reading: Reading,
    spaces: readonly string[],
  ): Promise<void> {
    const at = deps.now();
    let left = NAMES_MAX;
    const refused = (result: UpstreamResult): void => {
      reading.failed = true;
      reading.next = deps.now() + waitOf(result, deps.now());
    };
    const wiki = new Map<string, readonly ThredzRow[]>();
    for (const space of spaces) {
      const max = Math.min(left, ARTICLES_MAX - (NAMES_MAX - left));
      if (max <= 0) break;
      const rows = await pages(
        session,
        max,
        (limit, cursor) => ({
          path: "/wiki/articles",
          query: {
            fields: "slug,title,tags,status,visibility,spaceSlug,updatedAt,version",
            status: "all",
            limit,
            cursor,
            space,
          },
        }),
        (data) => arrayFrom(data, "articles"),
      );
      if (!Array.isArray(rows)) return refused(rows as UpstreamResult);
      left -= rows.length;
      wiki.set(
        space,
        rows.flatMap((row) => articleRow(row) ?? []),
      );
    }
    const records =
      left <= 0
        ? []
        : await pages(
            session,
            left,
            (limit, _cursor, page) => ({ path: "/records", query: { limit, page } }),
            (data) => arrayFrom(data, "records"),
          );
    if (!Array.isArray(records)) return refused(records as UpstreamResult);
    reading.spaces.clear();
    for (const [space, rows] of wiki) reading.spaces.set(space, rows);
    reading.records = records.flatMap((row) => recordRow(row) ?? []);
    reading.asOf = at;
    reading.failed = false;
    reading.next = at + NAMES_EVERY_MS;
  }

  const usesOf = (harness: NamedHarness): readonly Used[] | undefined => {
    const kept = harnesses.get(harness.id);
    return deps.enabled() && kept?.dir === harness.dir ? kept.uses : undefined;
  };

  const stateOf = (uses: readonly Used[]): { readonly state: "live" | "cached"; asOf?: string } => {
    const read = uses.map(({ reading }) => reading);
    const oldest = read.reduce<number | undefined>(
      (least, { asOf }) =>
        asOf === undefined ? least : least === undefined ? asOf : Math.min(least, asOf),
      undefined,
    );
    const whole = uses.every(({ reading, space }) => !reading.failed && reading.spaces.has(space));
    return {
      state: whole ? "live" : "cached",
      ...(oldest !== undefined ? { asOf: new Date(oldest).toISOString() } : {}),
    };
  };

  /** The rows of every key a harness uses. Throws while one of them never answered. */
  const rowsOf = (uses: readonly Used[]): Rows => {
    const wiki: ThredzRow[] = [];
    const records: ThredzRow[] = [];
    // A role that uses the crew's key sees what the crew sees: each thing is the crew's, once.
    const seen = new Map<Reading, Set<string>>();
    for (const { reading, space, role } of uses) {
      if (reading.asOf === undefined) throw new Error("Thredz did not answer yet");
      const own = role !== undefined ? { role } : {};
      const before = seen.get(reading);
      const articles = before ?? new Set<string>();
      seen.set(reading, articles);
      for (const row of reading.spaces.get(space) ?? []) {
        const at = `${row.space ?? NO_SPACE}/${row.id}`;
        if (articles.has(at)) continue;
        articles.add(at);
        wiki.push({ ...row, ...own });
      }
      if (before !== undefined) continue;
      for (const row of reading.records) records.push({ ...row, ...own });
    }
    return { wiki, records };
  };

  async function ask(live: readonly NamedHarness[]): Promise<void> {
    if (!deps.enabled()) {
      harnesses.clear();
      readings.clear();
      return;
    }
    const due = new Map<Reading, { readonly session: ThredzSession; readonly spaces: string[] }>();
    const used = new Set<string>();
    const ids = new Set(live.map(({ id }) => id));
    for (const id of harnesses.keys()) if (!ids.has(id)) harnesses.delete(id);
    for (const harness of live) {
      let identities: readonly ThredzIdentity[] = [];
      try {
        const found = thredzIdentities(deps.contextOf(harness));
        if (found.declared) identities = found.identities;
      } catch {
        // A harness that cannot be read has no names here.
      }
      const uses: Used[] = [];
      for (const { session, space = NO_SPACE, role } of identities) {
        if (session === null) continue;
        const credential = credentialOf(session);
        used.add(credential);
        let reading = readings.get(credential);
        if (reading === undefined) {
          reading = { spaces: new Map(), records: [], failed: false, next: 0 };
          readings.set(credential, reading);
        }
        uses.push({ reading, space, ...(role !== undefined ? { role } : {}) });
        const asked = due.get(reading) ?? { session, spaces: [] };
        if (!asked.spaces.includes(space)) asked.spaces.push(space);
        due.set(reading, asked);
      }
      if (uses.length > 0) harnesses.set(harness.id, { dir: harness.dir, uses });
      else harnesses.delete(harness.id);
    }
    for (const credential of readings.keys()) {
      if (!used.has(credential)) readings.delete(credential);
    }
    await Promise.all(
      [...due].map(async ([reading, { session, spaces }]) => {
        // A space named since the last reading waits for the next one: the bound is per key.
        if (deps.now() < reading.next) return;
        try {
          await read(session, reading, spaces);
        } catch {
          reading.failed = true;
          reading.next = deps.now() + NAMES_RETRY_MS;
        }
      }),
    );
  }

  return {
    of(harness) {
      const uses = usesOf(harness);
      if (uses === undefined) return undefined;
      const { state } = stateOf(uses);
      let rows: Rows | undefined;
      try {
        rows = rowsOf(uses);
      } catch {
        rows = undefined;
      }
      const mark = createHash("sha256")
        .update(canonicalJson([state, rows ?? null]))
        .digest("hex")
        .slice(0, 16);
      return {
        state,
        mark,
        list: async () => {
          if (rows === undefined) throw new Error("Thredz could not be reached.");
          return rows;
        },
      };
    },

    state(harness) {
      const uses = usesOf(harness);
      return uses === undefined ? { state: "off" } : stateOf(uses);
    },

    wrote(session, { store, space, id }, now) {
      const reading = readings.get(credentialOf(session));
      if (!deps.enabled() || reading?.asOf === undefined) return false;
      const put = (rows: readonly ThredzRow[], row: ThredzRow | undefined, here: boolean) => {
        const its = row?.space ?? space ?? NO_SPACE;
        const same = (each: ThredzRow) =>
          each.id === id && (store === "records" || (each.space ?? NO_SPACE) === its);
        const rest = rows.filter((each) => !same(each));
        return row !== undefined && (here || rest.length < rows.length) ? [row, ...rest] : rest;
      };
      if (store === "records") {
        const row = now === undefined ? undefined : recordRow(now);
        reading.records = put(reading.records, row, true);
        return true;
      }
      const row = now === undefined ? undefined : articleRow(now);
      for (const [asked, rows] of reading.spaces) {
        reading.spaces.set(asked, put(rows, row, asked === (space ?? NO_SPACE)));
      }
      return true;
    },

    refresh(live) {
      asking ??= ask(live)
        .catch(() => undefined)
        .finally(() => {
          asking = undefined;
        });
      return asking;
    },
  };
}
