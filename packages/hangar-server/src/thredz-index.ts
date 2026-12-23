/**
 * What Home knows of the names kept in a harness's Thredz workspace: its articles and its
 * records, each by id, name, version and state. Search and the item lists read them from here,
 * and only Home's own sweep asks Thredz for them.
 *
 * - Asked for only with a key the harness's own `.env` holds ({@link thredzIdentities}).
 * - Kept in memory only, and never a body: a name, an id, its tags and when it changed, each
 *   cut to a length. A row whose id no item can have is left out, and counted.
 * - One key is asked for at most {@link NAMES_MAX} rows in {@link NAMES_EVERY_MS}, however many
 *   harnesses, roles and spaces use it. A page past {@link PAGE_MAX_BYTES} is a reading that
 *   failed.
 * - Each key is asked on its own: a workspace that is slow, or down, holds up no other.
 * - When Thredz says to wait, Home waits as long as it says. What was read before stays, said
 *   to be `cached`. A workspace that never answered is an error for whoever lists it, never an
 *   empty list.
 * - With `knowledge.thredzIndex` off, nothing is asked and nothing is kept.
 */
import { createHash } from "node:crypto";
import { canonicalJson } from "@crewhaus/control-contract";
import type { ThredzRow, ThredzSource } from "@crewhaus/knowledge-index";
import {
  IDENTITIES_MAX,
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
import { thredzItemId } from "./thredz-items";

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
/** The most pages one list is read in, however few rows each one has. */
const PAGES_MAX = 10;
/** The most bytes of one page. */
export const PAGE_MAX_BYTES = 2 * 1024 * 1024;
/** The longest name, state, tag and date kept of a row, and how many tags. */
export const TITLE_MAX = 300;
const WORD_MAX = 64;
const TAGS_MAX = 32;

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
   * asks with one key twice at once: it ends when every reading due, begun now or before, has.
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
  /** A harness's files, contained. */
  readonly contextOf: (harness: NamedHarness) => SessionContext;
  readonly now: () => number;
  readonly call?: typeof callThredz;
};

type Rows = {
  readonly wiki: readonly ThredzRow[];
  readonly records: readonly ThredzRow[];
  readonly unaddressable: number;
};

/**
 * The rows of one list, how many more have an id no item can have, and a digest of both, made
 * once when they land.
 */
type Listed = {
  readonly rows: readonly ThredzRow[];
  readonly unaddressable: number;
  readonly mark: string;
};

const markOf = (value: unknown): string =>
  createHash("sha256").update(canonicalJson(value)).digest("hex").slice(0, 16);
const listedOf = (rows: readonly ThredzRow[], unaddressable: number): Listed => ({
  rows,
  unaddressable,
  mark: markOf([rows, unaddressable]),
});
const NOTHING_LISTED = listedOf([], 0);

/** One reading with one key: its articles by space asked for, and its records. */
type Reading = {
  readonly spaces: Map<string, Listed>;
  records: Listed;
  /** When it was read. Absent until Thredz answered once. */
  asOf?: number;
  /** The last attempt did not read everything it asked for. */
  failed: boolean;
  /** Not asked again before this. */
  next: number;
  /** The reading under way. */
  asking?: Promise<void>;
};

type Used = { readonly reading: Reading; readonly space: string; readonly role?: string };
/** `whole`: every identity the harness has is in `uses`. */
type Kept = { readonly dir: string; readonly uses: readonly Used[]; readonly whole: boolean };

const NO_SPACE = "";

/** One key at one address, without the key. */
function credentialOf(session: ThredzSession): string {
  return createHash("sha256").update(`${session.baseUrl}\n${session.key}`).digest("hex");
}

/** A text as long as it may be kept, and a copy of its own: a piece of a page holds the page. */
const clip = (text: string, max: number): string =>
  text.length <= max ? text : Buffer.from(text.slice(0, max)).toString("utf8");

const wordIn = (value: unknown): string | null => {
  const word = stringField(value);
  return word === null ? null : clip(word, WORD_MAX);
};

/** A row of one list; `undefined` for one that is not this harness's. */
type RowIn = (raw: unknown) => ThredzRow | "unaddressable" | undefined;

const articleRow: RowIn = (raw) => {
  const row = asRecord(raw);
  const id = stringField(row["slug"]);
  // Thredz's own public pages are not this harness's knowledge.
  if (id === null || row["visibility"] === "public") return undefined;
  const space = stringField(row["spaceSlug"]);
  if (thredzItemId("wiki", { space }, id) === undefined) return "unaddressable";
  return { ...rowOf(row, id), ...(space !== null ? { space } : {}), ...versionOf(row) };
};

const versionOf = (row: Record<string, unknown>): { readonly version?: number } =>
  typeof row["version"] === "number" ? { version: row["version"] } : {};

const recordRow: RowIn = (raw) => {
  const row = asRecord(raw);
  const id = stringField(row["_id"]) ?? stringField(row["id"]);
  if (id === null) return undefined;
  return thredzItemId("records", {}, id) === undefined ? "unaddressable" : rowOf(row, id);
};

function rowOf(row: Record<string, unknown>, id: string): ThredzRow {
  const updatedAt = wordIn(row["updatedAt"]);
  const status = wordIn(row["status"]);
  const tags = Array.isArray(row["tags"])
    ? row["tags"].slice(0, TAGS_MAX).flatMap((tag) => wordIn(tag) ?? [])
    : [];
  return {
    id,
    title: clip(stringField(row["title"]) ?? id, TITLE_MAX),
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
  const harnesses = new Map<string, Kept>();

  /**
   * Read one list to its end, or to `max` rows, keeping of each row only its name. The
   * refusal when Thredz did not answer a page.
   */
  async function pages(
    session: ThredzSession,
    max: number,
    page: (
      limit: number,
      cursor: string | undefined,
      n: number,
    ) => { path: string; query: Record<string, unknown> },
    list: string,
    rowIn: RowIn,
  ): Promise<{ readonly listed: Listed; readonly count: number } | UpstreamResult> {
    const rows: ThredzRow[] = [];
    let unaddressable = 0;
    let count = 0;
    let cursor: string | undefined;
    for (let n = 1; count < max && n <= PAGES_MAX; n += 1) {
      const limit = Math.min(PAGE, max - count);
      const { path, query } = page(limit, cursor, n);
      const result = await call(session, "GET", path, { query, maxBytes: PAGE_MAX_BYTES });
      if (!result.ok) return result;
      const got = arrayFrom(result.data, list).slice(0, limit);
      count += got.length;
      for (const raw of got) {
        const row = rowIn(raw);
        if (row === "unaddressable") unaddressable += 1;
        else if (row !== undefined) rows.push(row);
      }
      const body = asRecord(result.data);
      cursor = stringField(body["cursor"]) ?? undefined;
      const pageCount = asRecord(body["pagination"])["pages"];
      const more = cursor !== undefined || (typeof pageCount === "number" && pageCount > n);
      if (got.length === 0 || !more) break;
    }
    return { listed: listedOf(rows, unaddressable), count };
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
    const wiki = new Map<string, Listed>();
    for (const space of spaces) {
      const max = Math.min(left, ARTICLES_MAX - (NAMES_MAX - left));
      if (max <= 0) break;
      const read = await pages(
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
        "articles",
        articleRow,
      );
      if (!("listed" in read)) return refused(read);
      left -= read.count;
      wiki.set(space, read.listed);
    }
    const records =
      left <= 0
        ? { listed: NOTHING_LISTED }
        : await pages(
            session,
            left,
            (limit, _cursor, page) => ({ path: "/records", query: { limit, page } }),
            "records",
            recordRow,
          );
    if (!("listed" in records)) return refused(records);
    reading.spaces.clear();
    for (const [space, listed] of wiki) reading.spaces.set(space, listed);
    reading.records = records.listed;
    reading.asOf = at;
    reading.failed = false;
    reading.next = at + NAMES_EVERY_MS;
  }

  const keptOf = (harness: NamedHarness): Kept | undefined => {
    const kept = harnesses.get(harness.id);
    return deps.enabled() && kept?.dir === harness.dir ? kept : undefined;
  };

  const stateOf = ({
    uses,
    whole: all,
  }: Kept): { readonly state: "live" | "cached"; asOf?: string } => {
    const read = uses.map(({ reading }) => reading);
    const oldest = read.reduce<number | undefined>(
      (least, { asOf }) =>
        asOf === undefined ? least : least === undefined ? asOf : Math.min(least, asOf),
      undefined,
    );
    const whole =
      all && uses.every(({ reading, space }) => !reading.failed && reading.spaces.has(space));
    return {
      state: whole ? "live" : "cached",
      ...(oldest !== undefined ? { asOf: new Date(oldest).toISOString() } : {}),
    };
  };

  /** The rows of every key a harness uses. Throws while one of them never answered. */
  const rowsOf = (uses: readonly Used[]): Rows => {
    const wiki: ThredzRow[] = [];
    const records: ThredzRow[] = [];
    const counted = new Set<Listed>();
    const count = (listed: Listed | undefined): void => {
      if (listed !== undefined) counted.add(listed);
    };
    // A role that uses the crew's key sees what the crew sees: each thing is the crew's, once.
    const seen = new Map<Reading, Set<string>>();
    for (const { reading, space, role } of uses) {
      if (reading.asOf === undefined) throw new Error("Thredz could not be reached.");
      const own = role !== undefined ? { role } : {};
      const before = seen.get(reading);
      const articles = before ?? new Set<string>();
      seen.set(reading, articles);
      count(reading.spaces.get(space));
      for (const row of reading.spaces.get(space)?.rows ?? []) {
        const at = `${row.space ?? NO_SPACE}/${row.id}`;
        if (articles.has(at)) continue;
        articles.add(at);
        wiki.push({ ...row, ...own });
      }
      if (before !== undefined) continue;
      count(reading.records);
      for (const row of reading.records.rows) records.push({ ...row, ...own });
    }
    const unaddressable = [...counted].reduce((sum, listed) => sum + listed.unaddressable, 0);
    return { wiki, records, unaddressable };
  };

  /** Read with one key now, unless a reading with it is under way or none is due. */
  const begin = (
    reading: Reading,
    { session, spaces }: { readonly session: ThredzSession; readonly spaces: readonly string[] },
  ): Promise<void> | undefined => {
    // A space named since the last reading waits for the next one: the bound is per key.
    if (reading.asking !== undefined || deps.now() < reading.next) return reading.asking;
    reading.asking = read(session, reading, spaces)
      .catch(() => {
        reading.failed = true;
        reading.next = deps.now() + NAMES_RETRY_MS;
      })
      .finally(() => Reflect.deleteProperty(reading, "asking"));
    return reading.asking;
  };

  /** The readings due for these harnesses, begun; what is kept of any other is dropped. */
  function ask(live: readonly NamedHarness[]): readonly (Promise<void> | undefined)[] {
    if (!deps.enabled()) {
      harnesses.clear();
      readings.clear();
      return [];
    }
    const due = new Map<Reading, { readonly session: ThredzSession; readonly spaces: string[] }>();
    const used = new Set<string>();
    const ids = new Set(live.map(({ id }) => id));
    for (const id of harnesses.keys()) if (!ids.has(id)) harnesses.delete(id);
    for (const harness of live) {
      let identities: readonly ThredzIdentity[] = [];
      let leftOut = 0;
      try {
        const found = thredzIdentities(deps.contextOf(harness));
        if (found.declared) ({ identities, leftOut } = found);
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
          reading = { spaces: new Map(), records: NOTHING_LISTED, failed: false, next: 0 };
          readings.set(credential, reading);
        }
        uses.push({ reading, space, ...(role !== undefined ? { role } : {}) });
        const asked = due.get(reading) ?? { session, spaces: [] };
        if (!asked.spaces.includes(space)) asked.spaces.push(space);
        due.set(reading, asked);
      }
      if (uses.length > 0) {
        harnesses.set(harness.id, { dir: harness.dir, uses, whole: leftOut === 0 });
      } else harnesses.delete(harness.id);
    }
    for (const credential of readings.keys()) {
      if (!used.has(credential)) readings.delete(credential);
    }
    return [...due].map(([reading, how]) => begin(reading, how));
  }

  return {
    of(harness) {
      const kept = keptOf(harness);
      if (kept === undefined) return undefined;
      const { state } = stateOf(kept);
      const seen = [...new Set(kept.uses.map(({ reading }) => reading))];
      // Asked for on every pass of the index: the rows themselves are not gone through here.
      const mark = markOf([
        state,
        kept.uses.map(({ reading, space, role }) => [
          role ?? null,
          seen.indexOf(reading),
          reading.asOf !== undefined,
          reading.spaces.get(space)?.mark ?? null,
          reading.records.mark,
        ]),
      ]);
      return { state, mark, list: async () => rowsOf(kept.uses) };
    },

    state(harness) {
      const kept = keptOf(harness);
      return kept === undefined ? { state: "off" } : stateOf(kept);
    },

    wrote(session, { store, space, id }, now) {
      const reading = readings.get(credentialOf(session));
      const rowOfNow = (rowIn: RowIn): ThredzRow | undefined => {
        const row = now === undefined ? undefined : rowIn(now);
        return row === "unaddressable" ? undefined : row;
      };
      if (!deps.enabled() || reading?.asOf === undefined) return false;
      const put = (rows: readonly ThredzRow[], row: ThredzRow | undefined, here: boolean) => {
        const its = row?.space ?? space ?? NO_SPACE;
        const same = (each: ThredzRow) =>
          each.id === id && (store === "records" || (each.space ?? NO_SPACE) === its);
        const rest = rows.filter((each) => !same(each));
        return row !== undefined && (here || rest.length < rows.length) ? [row, ...rest] : rest;
      };
      if (store === "records") {
        const { rows, unaddressable } = reading.records;
        reading.records = listedOf(put(rows, rowOfNow(recordRow), true), unaddressable);
        return true;
      }
      const row = rowOfNow(articleRow);
      for (const [asked, { rows, unaddressable }] of reading.spaces) {
        const next = put(rows, row, asked === (space ?? NO_SPACE));
        reading.spaces.set(asked, listedOf(next, unaddressable));
      }
      return true;
    },

    async refresh(live) {
      await Promise.all(ask(live));
    },
  };
}
