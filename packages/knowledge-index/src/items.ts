/**
 * Reading what one harness knows: a page of items, one item, its history, and what became of
 * the items a run used. An index that was built is read; a harness without one is folded in
 * memory. Nothing here writes, and nothing here builds an index.
 */
import type { KnowledgeUsed, ListTruncated } from "@crewhaus/control-contract";
import {
  type KnowledgeItem,
  type KnowledgeLifecycle,
  type KnowledgeStore,
  RECORD_STORE_OF,
  formatKnowledgeId,
  knowledgeStoreOf,
} from "@crewhaus/control-contract/knowledge";
import {
  type KnowledgeHistoryEntry,
  currentItems,
  foldItems,
  itemHistory,
  readAgainWith,
} from "./adapters";
import { type CoverageNote, HarnessRead, type HarnessReadOptions } from "./context";
import type { FoldedItem, RecordRef } from "./model";
import {
  type ItemRow,
  REINDEX_VERB,
  SHARD_ITEM_CAP,
  Shard,
  type ShardContent,
  adapterNameOf,
  contentFree,
  itemRow,
  revisionOf,
  shardContent,
} from "./shard";
import { foldUsage } from "./usage";

export type ItemFilter = {
  /** Stores to list; every store when absent. */
  readonly stores?: readonly KnowledgeStore[];
  readonly lifecycles?: readonly KnowledgeLifecycle[];
  /** The store's own word, or a lifecycle. */
  readonly status?: string;
  readonly scope?: KnowledgeItem["scope"]["kind"];
  readonly backend?: "local" | "thredz";
  readonly tag?: string;
  /** Only live items whose use can be on record, in the order the word names. */
  readonly used?: KnowledgeUsed;
};

export type ItemsRead = {
  readonly items: readonly KnowledgeItem[];
  readonly total: number;
  /** Where the next page starts, when there is one. */
  readonly next?: number;
  /** Counted over every item the filter keeps. */
  readonly stores: Readonly<Partial<Record<KnowledgeStore, number>>>;
  readonly freshness: { readonly asOf: string; readonly from: "index" | "direct-fold" };
  readonly truncated?: ListTruncated;
  readonly notes: readonly CoverageNote[];
  readonly usageRecorded: boolean;
  readonly thredz: "live" | "cached" | "off";
  /** Another one means other rows: a place in this list is a place in no other. */
  readonly epoch: string;
};

/** An item as a reader's own permissions are asked about it: its id, and where it came from. */
export type AskedItem = { readonly id: string; readonly session?: string };

/** Who reads: what of an item they may see, and which items are there for them at all. */
export type ItemReader = {
  readonly canReadContent: boolean;
  /**
   * Whether an item may be known to this reader. One that may not is in no list and no count,
   * and answers as one that is not there. Absent: every item may.
   */
  readonly allowItem?: (item: AskedItem) => boolean;
};

const allowed = (
  reader: ItemReader,
  { id, origin }: Pick<KnowledgeItem, "id" | "origin">,
): boolean =>
  reader.allowItem?.({
    id,
    ...(origin.session !== undefined ? { session: origin.session } : {}),
  }) !== false;

export type ReadItemsOptions = HarnessReadOptions &
  ItemReader & {
    /** Home's root; without one the harness is folded in memory. */
    readonly hangarRoot?: string;
    readonly filter?: ItemFilter;
    /** Where the page starts. */
    readonly offset?: number;
    readonly limit?: number;
    /** Test seam: how many items an index lists. */
    readonly cap?: number;
  };

export const ITEMS_LIMIT_DEFAULT = 50;

/** A past `expiresAt` says expired, whatever the files said when they were folded. */
function lifecycleAt(
  item: Pick<KnowledgeItem, "lifecycle" | "expiresAt">,
  now: Date,
): KnowledgeLifecycle {
  const expired = item.expiresAt !== undefined && Date.parse(item.expiresAt) <= now.getTime();
  return expired && item.lifecycle === "live" ? "expired" : item.lifecycle;
}

function matches(row: ItemRow, filter: ItemFilter, now: Date): boolean {
  const { item } = row;
  const lifecycle = lifecycleAt(item, now);
  if (filter.stores !== undefined && !filter.stores.includes(item.ref.store)) return false;
  if (filter.lifecycles !== undefined && !filter.lifecycles.includes(lifecycle)) return false;
  if (filter.status !== undefined) {
    if (filter.status !== lifecycle && filter.status !== item.status) return false;
  }
  if (filter.scope !== undefined && item.scope.kind !== filter.scope) return false;
  if (filter.backend !== undefined && item.ref.backend !== filter.backend) return false;
  if (filter.tag !== undefined && !item.tags.includes(filter.tag)) return false;
  return true;
}

/** The stores a run records the use of. */
const RECORDED_STORES: ReadonlySet<KnowledgeStore> = new Set(
  Object.keys(RECORD_STORE_OF) as KnowledgeStore[],
);

/** Whether a use of this row can be on record, in a harness that records use at all. */
function useCanBeRecorded({ item }: ItemRow): boolean {
  return (
    item.scope.kind !== "tenant" &&
    item.lifecycle !== "deleted-restorable" &&
    // A row of personal data holds no use of it, so it never says there was none.
    item.category !== "person" &&
    RECORDED_STORES.has(item.ref.store)
  );
}

/** How long without a use makes an item idle. */
const IDLE_MS = 30 * 86_400_000;

/** The rows one question about use keeps, in its order. Ties stand by id. */
function byUse(rows: readonly ItemRow[], used: KnowledgeUsed, now: Date): readonly ItemRow[] {
  const from = now.getTime() - IDLE_MS;
  const last = ({ use }: ItemRow): string => use?.lastUsedAt ?? "";
  const byId = (a: ItemRow, b: ItemRow): number => (a.item.id < b.item.id ? -1 : 1);
  const newest = (a: ItemRow, b: ItemRow): number =>
    last(a) === last(b) ? 0 : last(a) > last(b) ? -1 : 1;
  if (used === "idle") {
    return rows
      .filter(({ item, use }) => {
        // An item its store has no date for can't be called new, so it is not left out.
        const made = Date.parse(item.createdAt ?? item.updatedAt ?? "");
        const seen = Date.parse(use?.lastUsedAt ?? "");
        return !(made > from) && !(seen > from);
      })
      .sort((a, b) => newest(b, a) || byId(a, b));
  }
  const count = ({ use }: ItemRow): number => (used === "older" ? use?.older : use?.runs) ?? 0;
  return rows
    .filter((row) => count(row) > 0)
    .sort((a, b) => (b.use?.runs ?? 0) - (a.use?.runs ?? 0) || newest(a, b) || byId(a, b));
}

/** A row as one reader sees it: without content permission, no text of any kind. */
function shown(
  row: ItemRow,
  at: {
    readonly asOf: string;
    readonly stale: boolean;
    readonly now: Date;
    readonly canReadContent: boolean;
    readonly usageRecorded: boolean;
    /** Asked for by use: how many runs saw an earlier version is said too. */
    readonly byUse: boolean;
  },
): KnowledgeItem {
  const { preview, ...rest } = row.item;
  return {
    ...rest,
    ...(at.canReadContent && preview !== undefined ? { preview } : {}),
    lifecycle: lifecycleAt(row.item, at.now),
    usage: {
      runs: row.use?.runs ?? 0,
      ...(row.use?.lastUsedAt !== undefined ? { lastUsedAt: row.use.lastUsedAt } : {}),
      recorded: at.usageRecorded && useCanBeRecorded(row),
      ...(at.byUse && row.use?.older !== undefined ? { older: row.use.older } : {}),
    },
    freshness: { asOf: at.asOf, stale: at.stale },
  };
}

/** The rows of one harness, as its stores are now, and what is said of them. */
type CurrentRows = Pick<ShardContent, "truncated" | "notes" | "thredz"> & {
  readonly rows: readonly ItemRow[];
  readonly usageRecorded: boolean;
  readonly freshness: ItemsRead["freshness"];
  readonly epoch: string;
  /** Read from their stores since the index was built, so the index counts no use of them. */
  readonly folded: ReadonlyMap<string, FoldedItem>;
};

const NOT_FOLDED: ReadonlyMap<string, FoldedItem> = new Map();

/** Which rows these are, when no index names them: their ids, in order. */
const epochOf = (rows: readonly ItemRow[]): string =>
  revisionOf(rows.map((row) => row.item.id).join("\n"));

/**
 * Every row of one harness, never behind its stores: the index's rows for a store that is what
 * it was when the index was built, and the rows of a store that changed since read from it.
 */
async function currentRows(opts: ReadItemsOptions, read: HarnessRead): Promise<CurrentRows> {
  const now = read.now().toISOString();
  const shard =
    opts.hangarRoot !== undefined
      ? Shard.open(opts.hangarRoot, opts.hrn, opts.harnessDir)
      : undefined;
  const stored = shard?.items();
  if (shard === undefined || stored === undefined) {
    const { rows, usage, truncated, notes, thredz } = await shardContent(opts, opts.cap);
    return {
      rows,
      usageRecorded: usage.recorded,
      truncated,
      notes,
      thredz,
      freshness: { asOf: now, from: "direct-fold" },
      epoch: epochOf(rows),
      folded: NOT_FOLDED,
    };
  }
  const { truncated, notes, thredz, usageRecorded, asOf } = shard.meta;
  const changed = shard.changed(read);
  if (changed.size === 0) {
    return {
      rows: stored,
      usageRecorded,
      truncated,
      notes,
      thredz,
      freshness: { asOf, from: "index" },
      epoch: shard.epoch,
      folded: NOT_FOLDED,
    };
  }
  const again = readAgainWith(changed);
  const fold = await foldItems(read, again);
  const cap = opts.cap ?? SHARD_ITEM_CAP;
  const rows = [
    ...stored.filter((row) => !again.has(row.adapter)),
    ...fold.items.map((item) => itemRow(item)),
  ].sort((a, b) => (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0));
  const said = new Map(notes.map((note) => [`${note.code}\0${note.store}`, note]));
  for (const note of fold.notes) said.set(`${note.code}\0${note.store}`, note);
  return {
    rows: rows.slice(0, cap),
    usageRecorded,
    truncated: truncated || rows.length > cap,
    notes: [...said.values()],
    thredz,
    freshness: { asOf: now, from: "direct-fold" },
    epoch: epochOf(rows),
    folded: new Map(fold.items.map((item) => [item.item.id, item])),
  };
}

/**
 * A page of one harness's items, as its stores are now. From an index whose stores are what it
 * was built from, two files are opened; a store that changed since is read itself, so a page,
 * a count and a total are never behind it. Without an index the harness is folded in memory. A
 * reader who may not read content gets no item whose title is its text.
 */
export async function readItems(opts: ReadItemsOptions): Promise<ItemsRead> {
  const read = new HarnessRead(opts);
  const now = read.now();
  const filter = opts.filter ?? {};
  const limit = opts.limit ?? ITEMS_LIMIT_DEFAULT;
  const offset = opts.offset ?? 0;
  const { rows, folded, freshness, epoch, usageRecorded, truncated, notes, thredz } =
    await currentRows(opts, read);
  const matching = rows.filter(
    (row) =>
      (opts.canReadContent || !row.contentOnly) &&
      matches(row, filter, now) &&
      allowed(opts, row.item),
  );
  const { used } = filter;
  // A row read from its store again has no use yet, so each one gets its own before the choice.
  const kept =
    used === undefined
      ? matching
      : byUse(
          await withUse(
            matching.filter(
              (row) =>
                usageRecorded && useCanBeRecorded(row) && lifecycleAt(row.item, now) === "live",
            ),
            folded,
            read,
          ),
          used,
          now,
        );
  const stores: Partial<Record<KnowledgeStore, number>> = {};
  for (const { item } of kept) stores[item.ref.store] = (stores[item.ref.store] ?? 0) + 1;
  const asked = kept.slice(offset, offset + limit);
  const page = used === undefined ? await withUse(asked, folded, read) : asked;
  const at = {
    asOf: freshness.asOf,
    stale: false,
    now,
    canReadContent: opts.canReadContent,
    usageRecorded,
    byUse: used !== undefined,
  };
  return {
    items: page.map((row) => shown(row, at)),
    total: kept.length,
    ...(offset + limit < kept.length ? { next: offset + limit } : {}),
    stores,
    freshness,
    ...(truncated ? { truncated: truncatedNote(opts.cap) } : {}),
    notes,
    usageRecorded,
    thredz,
    // A use since the last page moves rows the stores still hold in the same order.
    epoch: used === undefined ? epoch : epochOf(kept),
  };
}

/** These rows with how often each one read since the index was built was used. */
async function withUse(
  page: readonly ItemRow[],
  folded: ReadonlyMap<string, FoldedItem>,
  read: HarnessRead,
): Promise<readonly ItemRow[]> {
  if (!page.some((row) => folded.has(row.item.id))) return page;
  const usage = await foldUsage(read.dir, read.countsRun);
  const out: ItemRow[] = [];
  for (const row of page) {
    const item = folded.get(row.item.id);
    out.push(item === undefined ? row : itemRow(item, await usage.storedUseOf(item)));
  }
  return out;
}

export function truncatedNote(cap: number = SHARD_ITEM_CAP): ListTruncated {
  return {
    reason: `This harness knows more than ${cap.toLocaleString("en-US")} things, and ${REINDEX_VERB} cannot list them all.`,
    verb: REINDEX_VERB,
  };
}

/** One item read from its store: what {@link readItem} answers. */
export type ReadItem = FoldedItem & { readonly freshness: KnowledgeItem["freshness"] };

/**
 * One item read from its own store, with what it says; `undefined` when it is not there. A
 * row of personal data is there by its handle only, and holds no text for anyone. Without
 * `canReadContent` an item has its name and no text, and one whose name is its text is not
 * there, as it is in no list for that reader.
 */
export async function readItem(
  opts: HarnessReadOptions & ItemReader,
  id: string,
): Promise<ReadItem | undefined> {
  const read = new HarnessRead(opts);
  const folded = (await currentItems(read, [id])).get(id);
  if (folded === undefined || !allowed(opts, folded.item)) return undefined;
  const now = read.now();
  const freshness = { asOf: now.toISOString(), stale: false };
  const { text, body, record, item, ...rest } = folded;
  const lifecycle = lifecycleAt(item, now);
  // Its run record's ref names its own id, so a personal row has none.
  if (item.category === "person") {
    return { ...rest, item: { ...contentFree(folded), lifecycle }, text: "", freshness };
  }
  const used = record !== undefined ? { record } : {};
  if (opts.canReadContent) {
    const said = body !== undefined ? { body } : {};
    return { ...rest, item: { ...item, lifecycle }, text, ...said, ...used, freshness };
  }
  if (folded.titleIsText) return undefined;
  const { preview: _preview, ...named } = item;
  return { ...rest, item: { ...named, lifecycle }, text: "", ...used, freshness };
}

/**
 * What an item was before, oldest first. Nothing for a reader who may not read content, for a
 * row of personal data, and for an id that is not here.
 */
export async function readHistory(
  opts: HarnessReadOptions & ItemReader,
  id: string,
): Promise<readonly KnowledgeHistoryEntry[]> {
  if (!opts.canReadContent) return [];
  const read = new HarnessRead(opts);
  const item = (await currentItems(read, [id])).get(id)?.item;
  return item !== undefined && allowed(opts, item) ? itemHistory(read, id) : [];
}

/** An item a run used, as it is now. */
export type LookedUp = {
  readonly ref: RecordRef;
  readonly id?: string;
  /** `unknown` when nothing here is that item any more, or its store keeps no such record. */
  readonly state: "found" | "unknown";
  readonly lifecycle?: KnowledgeLifecycle;
  readonly version?: number | string;
  /** The item is not what the run saw: another version, or one that is not live. */
  readonly changedSince?: boolean;
};

/** The item id a run record's ref names. */
export function idOfRecordRef(ref: RecordRef): string | undefined {
  const store = knowledgeStoreOf(ref.store);
  if (store === undefined) return undefined;
  const bare = store === "sessions" || store === "documents" ? "-" : ref.spec;
  return formatKnowledgeId({
    store,
    spec: bare ?? "-",
    ...(ref.partition !== undefined && ref.partition !== "-" ? { partition: ref.partition } : {}),
    localId: ref.localId,
  });
}

/**
 * What became of the items a run used: their lifecycle and version now, from the harness's
 * index when one is fresh, else from the stores. An item the index does not hold is read from
 * its store when that store changed since the index was built or the index does not list
 * everything, so the answers are the same with an index and without one.
 */
export async function lookup(
  opts: HarnessReadOptions & { readonly hangarRoot?: string },
  refs: readonly RecordRef[],
): Promise<readonly LookedUp[]> {
  const read = new HarnessRead(opts);
  const now = read.now();
  const ids = refs.map(idOfRecordRef);
  const found = new Map<string, Pick<KnowledgeItem, "lifecycle" | "version">>();
  const shard =
    opts.hangarRoot !== undefined
      ? Shard.open(opts.hangarRoot, opts.hrn, opts.harnessDir)
      : undefined;
  const rows = shard?.items();
  const changed = shard?.changed(read) ?? new Set<string>();
  const wanted = new Map<string, RecordRef>();
  for (const [i, id] of ids.entries()) {
    const ref = refs[i];
    if (id !== undefined && ref !== undefined && !wanted.has(id)) wanted.set(id, ref);
  }
  const ask: string[] = [];
  if (shard !== undefined && rows !== undefined) {
    const byId = new Map(rows.map((row) => [row.item.id, row]));
    for (const [id, ref] of wanted) {
      const row = byId.get(id);
      if (row === undefined) {
        // Written since the index was built, or past what it lists: only its store can say.
        const store = knowledgeStoreOf(ref.store);
        const adapter =
          store === undefined ? undefined : adapterNameOf({ store, backend: ref.backend });
        if (shard.meta.truncated || (adapter !== undefined && changed.has(adapter))) ask.push(id);
        continue;
      }
      if (changed.has(row.adapter)) ask.push(id);
      else found.set(id, { ...row.item, lifecycle: lifecycleAt(row.item, now) });
    }
  } else {
    for (const id of wanted.keys()) ask.push(id);
  }
  for (const [id, { item }] of await currentItems(read, ask)) {
    found.set(id, { ...item, lifecycle: lifecycleAt(item, now) });
  }
  return refs.map((ref, i) => {
    const id = ids[i];
    const item = id === undefined ? undefined : found.get(id);
    if (id === undefined || item === undefined) {
      return { ref, ...(id !== undefined ? { id } : {}), state: "unknown" };
    }
    const moved =
      ref.version !== undefined && item.version !== undefined && ref.version !== item.version;
    return {
      ref,
      id,
      state: "found",
      lifecycle: item.lifecycle,
      ...(item.version !== undefined ? { version: item.version } : {}),
      changedSince: moved || item.lifecycle !== "live",
    };
  });
}
