/**
 * The knowledge area in Home: what a harness knows, read through the API (#520;
 * `crewhaus/docs` `module-briefs/335-knowledge-index.md`). Its writes are in
 * `knowledge-writes.ts`, its index in `knowledge-index-sweep.ts`, and search in `search.ts`.
 *
 * - A read answers what the stores hold now: an index that fell behind is never the answer.
 * - A reader without content gets names, counts and states. An item whose name is its text is
 *   in no list for them.
 * - Personal data answers by its handle only, with no text for anyone, and offers to be erased.
 * - A run a caller may not see is left out and said to be, by its class.
 *
 * Reads write nothing, and every answer is masked at the router's exit.
 */
import { createHash } from "node:crypto";
import {
  KNOWLEDGE_DECISIONS_MAX,
  KNOWLEDGE_USES_MAX,
  type KnowledgeItemUsage,
  type KnowledgeItemsQuery,
  type KnowledgeSummary,
  canonicalJson,
} from "@crewhaus/control-contract";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import {
  type ItemUse,
  type UsageFold,
  foldUsage,
  readHistory,
  readItem,
  readItems,
  whyOf,
} from "@crewhaus/knowledge-index";
import { backendsOf, fallbacksOf } from "../knowledge-backends";
import { peopleMarksOf } from "../people-marks";
import { liveSpecName, wikiAuthorityOf } from "../store-layout";
import type { HomeAreaRuntime } from "./areas";
import type { RefResolver, V1Context, V1Handler } from "./context";
import { V1Error } from "./errors";
import { KNOWLEDGE_CONFLICTS_SWEEP } from "./knowledge-conflict-sweep";
import { KNOWLEDGE_INDEX_SWEEP, THREDZ_NAMES_SWEEP } from "./knowledge-index-sweep";
import {
  type KnowledgeAt,
  atOf,
  itemAt,
  itemNotFound,
  knowledgeAt,
  offersFor,
  readOptions,
  revisionOfItem,
} from "./knowledge-shared";
import { thredzHandlers } from "./knowledge-thredz";
import { KNOWLEDGE_WRITE_HANDLERS } from "./knowledge-writes";
import { emptyOf, nextCursor, pagingOf, snapshotCursor } from "./lists";
import { hrefOf } from "./meta";
import { entryOf, harnessOf, liveDirOf } from "./resolve";
import { SEARCH_HANDLERS } from "./search";

const summary: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  const read = await readItems({ ...readOptions(ctx, at), limit: 0 });
  const body: KnowledgeSummary = {
    harness: at.entry.id,
    total: read.total,
    stores: read.stores,
    backends: backendsOf(at.dir),
    freshness: read.freshness,
    usageRecorded: read.usageRecorded,
    thredz: read.thredz,
    notes: read.notes,
    ...(read.truncated !== undefined ? { truncated: read.truncated } : {}),
    ...(await savedHere(ctx, at)),
  };
  return { status: 200, body, scrubDir: at.dir };
};

/** The most articles the summary lists as saved here. */
const SAVED_HERE_MAX = 100;

/**
 * On a harness that keeps its wiki in Thredz: the articles of its spec written here since a
 * run first could not reach Thredz. Personal ones are left out; they stay here.
 */
async function savedHere(
  ctx: V1Context,
  at: KnowledgeAt,
): Promise<Pick<KnowledgeSummary, "savedHere">> {
  if (wikiAuthorityOf(at.dir) !== "thredz") return {};
  const spec = liveSpecName(at.dir);
  const since = fallbacksOf(at.dir).find((row) => row.tier === "wiki" && row.spec === spec)?.at;
  if (since === undefined) return {};
  const { items } = await readItems({
    ...readOptions(ctx, at),
    filter: { stores: ["wiki"], backend: "local" },
    limit: Number.POSITIVE_INFINITY,
  });
  const offers = offersFor(ctx, at);
  const from = Date.parse(since);
  const kept = items.filter(
    (item) =>
      item.ref.spec === spec &&
      item.ref.partition === undefined &&
      item.category !== "person" &&
      Date.parse(item.updatedAt ?? "") >= from,
  );
  return { savedHere: { since, items: kept.slice(0, SAVED_HERE_MAX).map(offers) } };
}

/** Why a list of everything has nothing in it. What is kept in Thredz is no "nothing". */
const nothingKept = (dir: string): string =>
  backendsOf(dir).some(({ backend }) => backend === "thredz")
    ? "Home has nothing of this harness to list. What it keeps in Thredz is listed by name once Home has looked there."
    : "This harness hasn't kept anything yet.";

/** The query fields that choose which items a list holds. */
const FILTERS = ["type", "status", "scope", "backend", "tag", "used"] as const;

const itemsList: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const { limit, before } = pagingOf(ctx.query, "rows");
  const dir = liveDirOf(entry);
  if (dir === undefined) {
    return {
      status: 200,
      body: {
        items: [],
        snapshotAt: snapshotCursor("rows", []),
        total: 0,
        stores: {},
        freshness: { asOf: new Date(ctx.deps.now()).toISOString(), from: "direct-fold" },
        notes: [],
        empty: { reason: "unreachable", remedy: "The harness folder is missing." },
      },
    };
  }
  const at = atOf(ctx, entry, dir);
  const filter = SCHEMAS["knowledgeItemsQuery"]?.safeParse(ctx.query);
  if (filter?.success !== true) {
    const name = String(filter?.error.issues[0]?.path[0] ?? "");
    throw new V1Error({
      status: 400,
      code: "invalid",
      reason: "filter",
      message: `That is not a ${FILTERS.find((each) => each === name) ?? "filter"} this list knows.`,
    });
  }
  const { type, status, scope, backend, tag, used } = filter.data as KnowledgeItemsQuery;
  const asked = FILTERS.filter((name) => ctx.query[name] !== undefined);
  const page = (offset: number) =>
    readItems({
      ...readOptions(ctx, at),
      filter: {
        ...(type !== undefined ? { stores: [type] } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(backend !== undefined ? { backend } : {}),
        ...(tag !== undefined ? { tag } : {}),
        ...(used !== undefined ? { used } : {}),
      },
      offset,
      limit,
    });
  // The total is part of it: what this caller may see can change while the items do not.
  const tailOf = ({ epoch, total }: Awaited<ReturnType<typeof page>>): string =>
    createHash("sha256")
      .update(
        canonicalJson([
          epoch,
          total,
          at.content,
          asked.map((name) => [name, ctx.query[name] ?? ""]),
        ]),
      )
      .digest("hex")
      .slice(0, 8);
  const start = before?.off ?? 0;
  let read = await page(start);
  // A place in other rows is a place in none of these: start again.
  if (start > 0 && before?.tail !== tailOf(read)) read = await page(0);
  const tail = tailOf(read);
  return {
    status: 200,
    body: {
      items: read.items.map(offersFor(ctx, at)),
      snapshotAt: snapshotCursor("rows", read.total > 0 ? [{ seg: 0, off: read.total, tail }] : []),
      ...(read.next !== undefined
        ? { next: nextCursor("rows", { seg: 0, off: read.next, tail }) }
        : {}),
      total: read.total,
      stores: read.stores,
      freshness: read.freshness,
      notes: read.notes,
      ...(read.truncated !== undefined ? { truncated: read.truncated } : {}),
      ...(used !== undefined && !read.usageRecorded
        ? emptyOf(read.items, "unsupported", "Which runs used what isn't recorded here yet.")
        : asked.length > 0
          ? emptyOf(read.items, "filtered", "Nothing here matches. Remove a filter to see more.")
          : emptyOf(read.items, "no-data", nothingKept(dir))),
    },
    scrubDir: dir,
  };
};

const itemsGet: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  const { item, freshness, body } = await itemAt(ctx, at);
  // A fact, a plan or a lesson is its text; an article or a document has a title and a body.
  const said = item.ref.store === "wiki" || item.ref.store === "documents" ? "body" : "text";
  return {
    status: 200,
    body: {
      item: offersFor(ctx, at)({ ...item, freshness }),
      ...(body !== undefined && body !== "" ? { [said]: body } : {}),
    },
    scrubDir: at.dir,
  };
};

const itemsHistory: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  const { item } = await itemAt(ctx, at);
  const rows = await readHistory(readOptions(ctx, at), item.id);
  return { status: 200, body: { item: item.id, rows }, scrubDir: at.dir };
};

const itemsWhy: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  const found = await itemAt(ctx, at);
  return { status: 200, body: { item: found.item.id, ...whyOf(found) }, scrubDir: at.dir };
};

const NOT_RECORDED = "Which runs used this isn't recorded. That doesn't mean none did.";
const THREDZ_RECALL =
  "Only lines a run recalled from Thredz on its own are recorded, not what an agent looked up there.";

/**
 * What an answer names of the uses its caller may see: each one, the runs that saw an earlier
 * version, and the decisions made in those runs. Everything comes from `shown`, so a run left
 * out of it is in none of the three. A decision is named by its id, never by its tool.
 */
function namedUses(
  fold: UsageFold,
  shown: readonly ItemUse[],
  olderRuns: readonly string[],
): Pick<KnowledgeItemUsage, "uses" | "older" | "decisions" | "truncated"> {
  const runs = new Set(shown.map((use) => use.run));
  const decisions = fold.decisionsIn([...runs]);
  const cut = shown.length > KNOWLEDGE_USES_MAX || decisions.length > KNOWLEDGE_DECISIONS_MAX;
  return {
    uses: shown.slice(0, KNOWLEDGE_USES_MAX).map(({ run, at, via, status, version }) => ({
      run,
      at,
      via,
      status,
      ...(version !== undefined ? { version } : {}),
    })),
    older: olderRuns.filter((run) => runs.has(run)),
    decisions: decisions
      .slice(0, KNOWLEDGE_DECISIONS_MAX)
      .map(({ decision, run, at }) => ({ decision, run, at })),
    ...(cut ? { truncated: true } : {}),
  };
}

const itemsUsage: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  const found = await itemAt(ctx, at);
  const fold = await foldUsage(at.dir);
  const used = await fold.usageOf(found);
  const marks = peopleMarksOf(ctx.deps, ctx.access, at.entry.id, at.dir);
  const shown = used.uses.filter((use) => marks.listed(use.run));
  const last = shown[0]?.at;
  const thredz = found.item.ref.backend === "thredz";
  return {
    status: 200,
    body: {
      item: found.item.id,
      recorded: used.recorded,
      runs: [...new Set(shown.map((use) => use.run))],
      ...(last !== undefined ? { lastUsedAt: last } : {}),
      ...(used.recorded ? namedUses(fold, shown, used.olderRuns) : {}),
      // Which class was left out, never how many.
      ...(shown.length < used.uses.length ? { hidden: ["people"] } : {}),
      ...(!used.recorded ? { note: NOT_RECORDED } : thredz ? { note: THREDZ_RECALL } : {}),
    },
    scrubDir: at.dir,
  };
};

/**
 * An item's ref: what a reader of its class may know it by. One that does not exist, one this
 * caller may not read, and personal data under its own id answer the same 404.
 */
const resolveKnowledge: RefResolver = async (ctx, ref) => {
  const entry = entryOf(ctx.deps, ref.scope);
  const dir = entry === undefined ? undefined : liveDirOf(entry);
  if (entry === undefined || dir === undefined) throw itemNotFound();
  const at = atOf(ctx, entry, dir);
  const id = ref.id.includes("@") ? ref.id.slice(0, ref.id.lastIndexOf("@")) : ref.id;
  const found = await readItem(readOptions(ctx, at), id);
  if (found === undefined) throw itemNotFound();
  return {
    status: 200,
    body: {
      kind: "knowledge",
      ...hrefOf(ctx, `${entry.id}/knowledge/${ref.id}`),
      rev: revisionOfItem(found.item),
      summary: found.item.title,
    },
    scrubDir: dir,
  };
};

export const KNOWLEDGE_HANDLERS: Readonly<Record<string, V1Handler>> = {
  "knowledge.summary": summary,
  "knowledge.items.list": itemsList,
  "knowledge.items.get": itemsGet,
  "knowledge.items.history": itemsHistory,
  "knowledge.items.why": itemsWhy,
  "knowledge.items.usage": itemsUsage,
};

/** The knowledge area's entry. */
export const HOME_KNOWLEDGE: HomeAreaRuntime = {
  area: "knowledge",
  sweeps: [KNOWLEDGE_INDEX_SWEEP, THREDZ_NAMES_SWEEP, KNOWLEDGE_CONFLICTS_SWEEP],
  handlers: {
    ...KNOWLEDGE_HANDLERS,
    ...KNOWLEDGE_WRITE_HANDLERS,
    ...thredzHandlers(KNOWLEDGE_WRITE_HANDLERS),
    ...SEARCH_HANDLERS,
  },
  refResolvers: { knowledge: resolveKnowledge },
};
