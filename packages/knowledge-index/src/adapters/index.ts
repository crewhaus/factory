/** Every store adapter, in the order a list shows them, and one fold over all of them. */
import {
  type KnowledgeIdParts,
  type KnowledgeStore,
  formatKnowledgeId,
  parseKnowledgeId,
} from "@crewhaus/control-contract/knowledge";
import type { CoverageNote, HarnessRead } from "../context";
import { type FoldedItem, can, cannot, shellArg } from "../model";
import { factsAdapter } from "./facts";
import {
  datasetsAdapter,
  documentsAdapter,
  lessonsAdapter,
  sessionsAdapter,
  suggestionsAdapter,
  thredzAdapter,
} from "./sources";
import type { KnowledgeAdapter, KnowledgeHistoryEntry, StoreRoot } from "./types";
import { wikiAdapter } from "./wiki";
import { workingAdapter } from "./working";

/** The facts of one spec and root that are personal: their promotion findings are left out. */
async function personalFacts(
  read: HarnessRead,
  root: StoreRoot,
  spec: string,
): Promise<ReadonlySet<string>> {
  const facts = await factsAdapter.list(read);
  const partition = root.partition ?? "-";
  return new Set(
    facts
      .filter(
        ({ item }) =>
          item.ref.spec === spec &&
          (item.ref.partition ?? "-") === partition &&
          item.category === "person",
      )
      .map(({ item }) => item.ref.localId),
  );
}

export const ADAPTERS: readonly KnowledgeAdapter[] = [
  factsAdapter,
  wikiAdapter,
  workingAdapter,
  sessionsAdapter,
  lessonsAdapter,
  suggestionsAdapter(personalFacts),
  documentsAdapter,
  datasetsAdapter,
  thredzAdapter,
];

/** The adapter an item's store is read by. */
export function adapterOf(id: KnowledgeIdParts): KnowledgeAdapter | undefined {
  const thredz = id.partition !== undefined && /^[cr](?:\.|$)/.test(id.partition);
  if (thredz) return thredzAdapter;
  return ADAPTERS.find((adapter) => adapter.stores.includes(id.store));
}

export type HarnessFold = {
  readonly items: readonly FoldedItem[];
  readonly notes: readonly CoverageNote[];
};

/** The shape of a personal row's handle, by store: the store's own id grammar. */
const HANDLE_SHAPES: Partial<Record<KnowledgeStore, "mem_" | "h" | "p">> = {
  facts: "mem_",
  shared: "h",
  wiki: "p",
};

/**
 * A row of personal data under its handle ({@link HarnessRead.personalHandle}): its id
 * names no part of what it says, and erasing is the one thing it offers. `undefined`, with a
 * note, when the harness has no key to make one: the row is left out, never shown by its
 * own id.
 */
async function handled(read: HarnessRead, folded: FoldedItem): Promise<FoldedItem | undefined> {
  const { item } = folded;
  const shape = HANDLE_SHAPES[item.ref.store];
  if (item.category !== "person" || shape === undefined) return folded;
  const localId = await read.personalHandle(item.ref.localId, shape);
  const id =
    localId === undefined
      ? undefined
      : formatKnowledgeId({
          store: item.ref.store,
          spec: item.ref.spec,
          ...(item.ref.partition !== undefined ? { partition: item.ref.partition } : {}),
          localId,
        });
  if (localId === undefined || id === undefined) {
    read.note(
      "personal-unkeyed",
      item.ref.store,
      "Personal data here is left out of the list until the harness has its digest key (crewhaus memory mark makes it).",
    );
    return undefined;
  }
  const { supersedes: _s, supersededBy: _b, correctionOf: _c, ...rest } = item;
  return {
    ...folded,
    item: {
      ...rest,
      id,
      ref: { ...item.ref, localId },
      // A row marked personal is erased by the knowledge erasure. One that is personal only
      // because a conversation that used a person's profile wrote it goes with that person.
      operations: [
        folded.contained === true || item.ref.store === "wiki"
          ? cannot(
              "erase",
              "This came from a conversation that used a person's profile. It is erased with that person: crewhaus people erase <psn_…>",
            )
          : can("erase", `crewhaus knowledge erase ${shellArg(id)}`),
      ],
    },
  };
}

/** Each item, personal rows under their handles. */
async function withHandles(read: HarnessRead, items: readonly FoldedItem[]): Promise<FoldedItem[]> {
  const out: FoldedItem[] = [];
  for (const folded of items) {
    const item = await handled(read, folded);
    if (item !== undefined) out.push(item);
  }
  return out;
}

/**
 * Everything one harness knows, sorted by id, or only what the adapters named in `only` read.
 * Reads only.
 */
export async function foldItems(
  read: HarnessRead,
  only?: ReadonlySet<string>,
): Promise<HarnessFold> {
  const items: FoldedItem[] = [];
  // One item at a time: a store can hold more items than a call takes arguments.
  for (const adapter of ADAPTERS) {
    if (only !== undefined && !only.has(adapter.name)) continue;
    for (const item of await withHandles(read, await adapter.list(read))) items.push(item);
  }
  items.sort((a, b) => (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0));
  return { items, notes: read.notes() };
}

/** The marks of every store, by adapter: what a shard was built from. */
export function sourceMarks(read: HarnessRead): Record<string, Readonly<Record<string, string>>> {
  const out: Record<string, Readonly<Record<string, string>>> = {};
  for (const adapter of ADAPTERS) {
    const marks = adapter.marks(read);
    out[adapter.name] = Object.fromEntries(
      Object.keys(marks)
        .sort()
        .map((rel) => [rel, marks[rel] as string]),
    );
  }
  return out;
}

/**
 * The adapters whose stores are not what they were. A read that was given no Thredz stamp
 * cannot say whether Thredz changed, so it never says it did.
 */
export function changedAdapters(
  before: Readonly<Record<string, Readonly<Record<string, string>> | undefined>>,
  read: HarnessRead,
  now: ReturnType<typeof sourceMarks> = sourceMarks(read),
): ReadonlySet<string> {
  const out = new Set<string>();
  for (const [name, marks] of Object.entries(now)) {
    if (name === thredzAdapter.name && read.thredz?.mark === undefined) continue;
    if (JSON.stringify(before[name] ?? {}) !== JSON.stringify(marks)) out.add(name);
  }
  return out;
}

/**
 * The adapters to read again when these changed. A consolidation finding quotes a fact, so it
 * is judged with the facts: a fact marked personal takes its findings out with it.
 */
export function readAgainWith(changed: ReadonlySet<string>): ReadonlySet<string> {
  return changed.has(factsAdapter.name) ? new Set([...changed, "suggestions"]) : changed;
}

/**
 * Items as they are now, each from its own store. A row of personal data is found by its
 * handle and by nothing else: its own id answers as an id nothing has.
 */
export async function currentItems(
  read: HarnessRead,
  ids: readonly string[],
): Promise<Map<string, FoldedItem>> {
  const byAdapter = new Map<KnowledgeAdapter, KnowledgeIdParts[]>();
  for (const id of ids) {
    const parts = parseKnowledgeId(id);
    const adapter = parts === undefined ? undefined : adapterOf(parts);
    if (parts === undefined || adapter === undefined) continue;
    const asked = byAdapter.get(adapter);
    if (asked === undefined) byAdapter.set(adapter, [parts]);
    else asked.push(parts);
  }
  const out = new Map<string, FoldedItem>();
  for (const [adapter, parts] of byAdapter) {
    for (const raw of await adapter.current(read, parts)) {
      const item = await handled(read, raw);
      if (item !== undefined && item.item.id === raw.item.id) out.set(item.item.id, item);
    }
    // A handle names a row of personal data: it is found among this store's rows.
    const missing = parts.filter(
      (p) => HANDLE_SHAPES[p.store] !== undefined && !out.has(formatKnowledgeId(p) ?? ""),
    );
    if (missing.length > 0) {
      const wanted = new Set(missing.map((p) => formatKnowledgeId(p)));
      for (const item of await withHandles(read, await adapter.list(read))) {
        if (item.item.category === "person" && wanted.has(item.item.id))
          out.set(item.item.id, item);
      }
    }
  }
  return out;
}

/**
 * What an item was before, oldest first; empty for a store that keeps no history, for an item
 * that is not here and for one of personal data. An earlier fact that is personal now, and
 * anything written in a conversation that used a person's profile, is left out of it.
 */
export async function itemHistory(
  read: HarnessRead,
  id: string,
): Promise<readonly KnowledgeHistoryEntry[]> {
  const parts = parseKnowledgeId(id);
  const adapter = parts === undefined ? undefined : adapterOf(parts);
  if (parts === undefined || adapter?.history === undefined) return [];
  const item = (await currentItems(read, [id])).get(id);
  if (item === undefined || item.item.category === "person") return [];
  const entries = await adapter.history(read, parts);
  const named = [
    ...new Set(entries.flatMap((entry) => (entry.id !== undefined ? [entry.id] : []))),
  ];
  const now = await currentItems(read, named);
  const touched = read.touchedSessions();
  return entries.filter((entry) => {
    const session = entry.author?.session;
    if (session !== undefined && touched.has(session)) return false;
    if (entry.id === undefined) return true;
    const its = now.get(entry.id);
    return its !== undefined && its.item.category !== "person";
  });
}

export type { KnowledgeAdapter, KnowledgeHistoryEntry };
