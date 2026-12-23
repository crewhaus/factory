/**
 * Where a person's change to one item goes: the store that owns its bytes, found by the item's
 * id, on a harness's own stores only. A customer's memory is changed by the deployment that
 * serves the customer, so nothing here names a customer's store.
 *
 * A row of personal data is named by its handle. {@link factPlace} finds the fact behind one,
 * and answers nothing for a personal fact asked for by its own id, the same as for a fact that
 * is not here: so a change can never tell that an id is somebody's.
 */
import {
  type KnowledgeIdParts,
  formatKnowledgeId,
  parseKnowledgeId,
} from "@crewhaus/control-contract/knowledge";
import type { MemoryEntry } from "@crewhaus/memory-store";
import { isWikiSlug } from "@crewhaus/wiki-store";
import { type SpecFacts, loadSpecFacts, specStores } from "./adapters/facts";
import { storePlaces } from "./adapters/types";
import { HarnessRead, type HarnessReadOptions } from "./context";

/** A store library's own address: what its constructor takes. */
export type StoreAddress = { readonly specName: string; readonly rootDir: string };

export type FactPlace = StoreAddress & {
  /** The fact's own id in its store. Never part of an answer when it is personal. */
  readonly factId: string;
  readonly entry: MemoryEntry;
  /** Marked personal, as one of its correction chain, or captured with a person's profile. */
  readonly personal: boolean;
  /** Every fact of its chain that carries a mark of its own. Empty for one only captured so. */
  readonly marked: readonly string[];
  /** The item id another fact of this store has for a reader: its handle while `personal`. */
  itemIdOf(factId: string, personal: boolean): Promise<string | undefined>;
};

/** A personal fact's handle, as an item id names one. */
const HANDLE_RE = /^mem_[0-9a-f]{16}$/;

/** The fact a personal row's handle stands for among this store's facts; none when no key. */
export async function factByHandle(
  read: HarnessRead,
  facts: Pick<SpecFacts, "chainOf">,
  handle: string,
): Promise<string | undefined> {
  if (!HANDLE_RE.test(handle)) return undefined;
  for (const id of facts.chainOf.keys()) {
    if ((await read.personalHandle(id, "mem_")) === handle) return id;
  }
  return undefined;
}

function ownPartsOf(id: string, store: KnowledgeIdParts["store"]): KnowledgeIdParts | undefined {
  const parts = parseKnowledgeId(id);
  if (parts === undefined || parts.store !== store) return undefined;
  // A customer's, and an article kept in Thredz, have a partition.
  return parts.partition === undefined ? parts : undefined;
}

/** Where a change to this fact goes, or `undefined` when no fact here has that id. */
export async function factPlace(
  opts: HarnessReadOptions,
  id: string,
): Promise<FactPlace | undefined> {
  const parts = ownPartsOf(id, "facts");
  if (parts === undefined) return undefined;
  const read = new HarnessRead(opts);
  const at = specStores(read).find(
    (store) => store.root.partition === undefined && store.spec === parts.spec,
  );
  const rootDir = at === undefined ? undefined : read.directory(at.rel, "facts");
  if (at === undefined || rootDir === undefined) return undefined;
  const facts = await loadSpecFacts(at);
  const all = [...facts.live.map((item) => item.entry), ...facts.archived];
  const touched = read.touchedSessions();
  const isPersonal = (entry: MemoryEntry): boolean =>
    facts.personal.has(entry.id) ||
    (entry.provenance?.sessionId !== undefined && touched.has(entry.provenance.sessionId));

  const named = all.find((entry) => entry.id === parts.localId);
  let factId: string | undefined;
  if (named !== undefined) factId = isPersonal(named) ? undefined : named.id;
  else factId = await factByHandle(read, facts, parts.localId);
  const entry = all.find((each) => each.id === factId);
  if (factId === undefined || entry === undefined) return undefined;
  const personal = isPersonal(entry);
  // A fact that is not personal any more has no handle.
  if (named === undefined && !personal) return undefined;
  const chain = new Set(facts.chainOf.get(factId) ?? [factId]);
  return {
    specName: at.spec,
    rootDir,
    factId,
    entry,
    personal,
    marked: facts.live
      .filter((item) => item.category === "person" && chain.has(item.entry.id))
      .map((item) => item.entry.id),
    itemIdOf: async (other, isPerson) => {
      const localId = isPerson ? await read.personalHandle(other, "mem_") : other;
      return localId === undefined
        ? undefined
        : formatKnowledgeId({ store: "facts", spec: at.spec, localId });
    },
  };
}

/**
 * The item id a lasting record of a change to this fact may hold: the fact's handle where the
 * harness has a key to make one, whatever the fact is marked today, so a record made before a
 * mark never names the id of a fact that became personal. Any other id is its own.
 */
export async function recordedFactId(opts: HarnessReadOptions, id: string): Promise<string> {
  const parts = ownPartsOf(id, "facts");
  if (parts === undefined) return id;
  const read = new HarnessRead(opts);
  const at = specStores(read).find(
    (store) => store.root.partition === undefined && store.spec === parts.spec,
  );
  if (at === undefined) return id;
  const facts = await loadSpecFacts(at);
  const known =
    facts.chainOf.has(parts.localId) || facts.archived.some((entry) => entry.id === parts.localId);
  if (!known) return id;
  const localId = await read.personalHandle(parts.localId, "mem_");
  return localId === undefined
    ? id
    : (formatKnowledgeId({ store: "facts", spec: at.spec, localId }) ?? id);
}

/** Where a change to this article goes: a local one, in a wiki kept by spec. */
export function articlePlace(
  opts: HarnessReadOptions,
  id: string,
): (StoreAddress & { readonly slug: string }) | undefined {
  const parts = ownPartsOf(id, "wiki");
  if (parts === undefined || !isWikiSlug(parts.localId)) return undefined;
  const place = storePlaces(new HarnessRead(opts), "wiki").find(
    (at) => at.root.partition === undefined && at.spec === parts.spec && at.spec !== "-",
  );
  return place === undefined
    ? undefined
    : { specName: place.name, rootDir: place.rootDir, slug: parts.localId };
}

/** The specs of this harness that keep working memory, sorted by name. */
export function workingPlaces(opts: HarnessReadOptions): readonly StoreAddress[] {
  return storePlaces(new HarnessRead(opts), "state")
    .filter((at) => at.root.partition === undefined && at.spec !== "-")
    .map((at) => ({ specName: at.name, rootDir: at.rootDir }))
    .sort((a, b) => (a.specName < b.specName ? -1 : 1));
}
