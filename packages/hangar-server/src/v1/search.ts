/**
 * `search.query`: one search over the harnesses the caller may read (#520). Who is asking is
 * decided before anything is opened, and again before anything is ranked: a harness the caller
 * may not read, a row that is about a person they are not released to see, and an item's words
 * for a caller who may not read content have no part in a hit, a count, a facet or a cursor.
 *
 * A harness named in the request that the caller may not read answers as one that does not
 * exist. The query is in no log, no error and no cache, and no model reads it. Reads only.
 */
import type { SearchQueryRequest } from "@crewhaus/control-contract";
import type { SearchKind } from "@crewhaus/control-contract/search";
import { search } from "@crewhaus/knowledge-index";
import { searchGate } from "../search-gate";
import { registerHomeSearchProviders } from "../search-providers";
import type { V1Handler } from "./context";
import { entryOf, liveDirOf, visibleHarnesses } from "./resolve";

const query: V1Handler = async (ctx) => {
  registerHomeSearchProviders();
  const asked = ctx.body as unknown as SearchQueryRequest;
  const named = asked.harness === undefined ? undefined : entryOf(ctx.deps, asked.harness)?.id;
  const harnesses = visibleHarnesses(ctx.deps).flatMap((entry) => {
    const dir = liveDirOf(entry);
    if (dir === undefined || (asked.harness !== undefined && entry.id !== named)) return [];
    return [{ hrn: entry.id, dir, name: entry.specName, hidden: entry.hidden }];
  });
  const answer = await search({
    q: asked.q,
    harnesses,
    hangarRoot: ctx.deps.hangarRoot,
    canRead: (hrn) => ctx.access.canRead(hrn),
    canReadContent: (hrn) => ctx.access.canReadContent(hrn),
    allowDoc: searchGate(ctx.deps, ctx.access),
    ...(asked.kinds !== undefined ? { kinds: asked.kinds as readonly SearchKind[] } : {}),
    ...(asked.harness !== undefined ? { scope: "harness" as const } : {}),
    includeHidden: asked.includeHidden === true,
    foldMissing: false,
    ...(asked.cursor !== undefined ? { cursor: asked.cursor } : {}),
    ...(asked.limit !== undefined ? { limit: asked.limit } : {}),
    now: () => new Date(ctx.deps.now()),
  });
  return { status: 200, body: answer };
};

export const SEARCH_HANDLERS: Readonly<Record<string, V1Handler>> = { "search.query": query };
