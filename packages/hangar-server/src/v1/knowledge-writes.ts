/**
 * A person's changes to what a harness knows (#520; `crewhaus/docs`
 * `module-briefs/335-knowledge-index.md`). Each goes to the store that owns the item, through
 * that store's own library, and leaves one receipt that the store's own record names.
 *
 * - **What moved since it was read is never written over.** A version, a listing or a dry run
 *   that is no longer the present one answers 412 with what is there now. A fact that was
 *   replaced or forgotten answers 409 `not_live`.
 * - **Ordinary knowledge is never deleted.** A correction and a new version keep what they
 *   replaced, and clearing moves files to the trash. Only {@link erase} deletes, only what is
 *   marked personal, and only what its own dry run showed.
 * - **Personal data is changed by its handle.** No answer, receipt or refusal names the id
 *   behind one.
 * - **A masked view is never saved as the text.** Text with more mask marks than what is
 *   stored is refused.
 * - Every receipt ends with the `index` effect: whether search shows the change yet.
 */
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  ContinuityClearConflictError,
  type ContinuityStore,
  TRASH_PURGE_AFTER_MS,
  TrashError,
  createContinuityStore,
  planRestore,
  restoreFromTrash,
} from "@crewhaus/continuity-store";
import type {
  CommandReceipt,
  ErrorCode,
  KnowledgeCorrectRequest,
  KnowledgeErasePlan,
  KnowledgeErasePlanRequest,
  KnowledgeEraseRequest,
  KnowledgeMarkRequest,
  KnowledgeReviseRequest,
  KnowledgeSignalsRequest,
  KnowledgeWorkingPlan,
  KnowledgeWorkingPlanRequest,
  ReceiptEffect,
} from "@crewhaus/control-contract";
import {
  type KnowledgeStore,
  parseKnowledgeId,
  qualifiedKnowledgeId,
  unversionedKnowledgeId,
} from "@crewhaus/control-contract/knowledge";
import { ensureDigestKey } from "@crewhaus/control-records";
import { type LedgerChoice, outcomeOf } from "@crewhaus/control-service";
import {
  type FactPlace,
  HarnessRead,
  type ReadItem,
  type StoreAddress,
  articlePlace,
  deleteShard,
  factPlace,
  knowledgeIndexEffect,
  recordedFactId,
  retireLesson,
  workingPlaces,
  writtenWithProfile,
} from "@crewhaus/knowledge-index";
import {
  type ErasurePlan,
  authorizeErasure,
  executeErasure,
  planErasure,
} from "@crewhaus/knowledge-index/erasure";
import { buildProductionKnowledgeRedactor } from "@crewhaus/knowledge-index/push-redactor";
import { MemoryNotFoundError, MemoryNotLiveError, createMemoryStore } from "@crewhaus/memory-store";
import {
  type WikiArticle,
  WikiStoreError,
  WikiVersionConflictError,
  createWikiStore,
} from "@crewhaus/wiki-store";
import { pinSession } from "../actions";
import { THREDZ_WIKI_NOTE, UNKNOWN_WIKI_NOTE } from "../knowledge-backends";
import { versionedAnswer } from "../mask";
import { addedMark } from "../masked-values";
import { resolveInside } from "../safety";
import { mayPutBack } from "../search-gate";
import { liveSpecName, wikiAuthorityOf } from "../store-layout";
import { wikiSourcesRequired } from "../wiki-ops";
import type { V1BodyAnswer, V1Context, V1Handler } from "./context";
import { V1Error, type V1ErrorInput } from "./errors";
import { dropConflictsOf } from "./knowledge-conflict-sweep";
import { indexedNow, knowledgePass } from "./knowledge-index-sweep";
import {
  type KnowledgeAt,
  itemAt,
  itemNotFound,
  knowledgeAt,
  offersFor,
  readOptions,
  shownTo,
} from "./knowledge-shared";
import { liveDirOf } from "./resolve";
import { acceptedAnswer, replayedCommand, submitCommand } from "./submit";

// ---------------------------------------------------------------------------
// One change
// ---------------------------------------------------------------------------

/** What a change did: the store's own effects, and what its answer names beside the receipt. */
export type Changed = {
  readonly effects?: readonly ReceiptEffect[];
  readonly answer?: Readonly<Record<string, unknown>>;
  /** Something of it was not done. The effects say what. */
  readonly failed?: boolean;
  /** Whether it took effect cannot be told from here. */
  readonly unknown?: boolean;
};

/** A change whose every refusal the stores could decide was already given. */
export type PlannedChange = (receipt: CommandReceipt) => Promise<Changed>;

const DONE: ReceiptEffect = { kind: "knowledge", status: "done" };

function conflict(reason: string, message: string, more: Partial<V1ErrorInput> = {}): V1Error {
  return new V1Error({ status: 409, code: "conflict", reason, message, ...more });
}

function invalid(reason: string, message: string): V1Error {
  return new V1Error({ status: 400, code: "invalid", reason, message });
}

/** What was read is not what is there now. */
export function moved(reason: string, message: string, current: unknown): V1Error {
  return new V1Error({ status: 412, code: "precondition_failed", reason, message, current });
}

/** What every write to one harness brings up to date, and what its receipt says of search. */
export function indexEffectOf(
  ctx: V1Context,
  at: Pick<KnowledgeAt, "entry" | "dir">,
): Promise<ReceiptEffect> {
  return indexedNow({
    hangarRoot: ctx.deps.hangarRoot,
    harness: { id: at.entry.id, dir: at.dir },
    retired: at.entry.archived !== undefined,
    now: ctx.deps.now(),
    warn: ctx.deps.onWarn,
    ...(ctx.deps.knowledgeThredz !== undefined ? { thredzOf: ctx.deps.knowledgeThredz } : {}),
  });
}

type Refused = { readonly refused: V1Error };
type Did = { readonly did: Changed };

/**
 * One change, start to end: a repeated request answers its first receipt, then `plan` reads
 * the stores and refuses what they can already decide, then the command is written and carried
 * out. A store that moved between the two refuses the command, and the receipt says so.
 */
export async function change(
  ctx: V1Context,
  at: KnowledgeAt,
  opts: {
    /**
     * What the receipt names. A fact's name is made with the harness's digest key
     * ({@link factTarget}), so it is a function: asked once to look for a repeat, and again
     * once the key is there.
     */
    readonly target: string | (() => Promise<string>);
    readonly ledger?: LedgerChoice;
    readonly onHarness?: string;
    readonly plan: () => Promise<PlannedChange>;
    /** What the receipt says of search, when the change itself says it. */
    readonly indexed?: false;
  },
): Promise<V1BodyAnswer> {
  const { target: named, ledger = at.ledger, onHarness, plan, indexed } = opts;
  const targetNow = async (): Promise<string> => (typeof named === "string" ? named : named());
  const command = { ledger, ...(onHarness !== undefined ? { onHarness } : {}) };
  const replay = await replayedCommand(ctx, { ...command, target: await targetNow() });
  if (replay !== undefined) return acceptedAnswer(replay, {}, at.scrubDir);
  const act = await plan();
  // A harness's first command makes its key. It is made here, after every refusal and before
  // the receipt is named, so a repeat of that command finds the name it was given.
  if (typeof named !== "string") await ensureDigestKey(at.dir);
  const target = await targetNow();
  const submitted = await submitCommand<Refused | Did>(ctx, {
    ...command,
    target,
    effect: async (receipt) => {
      let did: Changed;
      try {
        did = await act(receipt);
      } catch (err) {
        if (!(err instanceof V1Error)) throw err;
        return {
          settle: { state: "rejected", outcome: outcomeOf(err.input.code as ErrorCode) },
          value: { refused: err },
        };
      }
      const effects = [...(did.effects ?? [DONE])];
      if (indexed !== false) effects.push(await indexEffectOf(ctx, at));
      const state = did.unknown === true ? "unknown" : did.failed === true ? "failed" : "succeeded";
      return {
        settle: {
          state,
          effects,
          ...(state === "failed" ? { outcome: outcomeOf("internal") } : {}),
        },
        value: { did },
      };
    },
  });
  const value = submitted.value;
  if (value !== undefined && "refused" in value) throw value.refused;
  return acceptedAnswer(submitted, value?.did.answer ?? {}, at.scrubDir);
}

/** What a receipt calls the item: its ref, or only the harness when it has none. */
export function targetOf(at: KnowledgeAt, id: string): string {
  return qualifiedKnowledgeId(at.entry.id, id) ?? at.target;
}

/** The item the path names, or 404; 400 when this change is for another kind of item. */
export async function itemOf(
  ctx: V1Context,
  at: KnowledgeAt,
  stores: readonly KnowledgeStore[],
  what: string,
): Promise<ReadItem> {
  const found = await itemAt(ctx, at);
  if (!stores.includes(found.item.ref.store)) {
    throw invalid("wrong_kind", `This changes ${what}, and that item is not one.`);
  }
  return found;
}

/** Refuse a change the item does not offer now, with the reason it gives. */
function requireOffer(ctx: V1Context, at: KnowledgeAt, found: ReadItem, op: string): void {
  const offer = offersFor(ctx, at)(found.item).operations.find((each) => each.op === op);
  if (offer?.supported === true) return;
  throw conflict("not_offered", offer?.reason ?? "This can't be changed here.");
}

/** What Home shows of an item's texts, as one text: every mark a reader of it can have. */
export const shownOf = (ctx: V1Context, at: KnowledgeAt, texts: readonly string[]): string =>
  texts.map((text) => versionedAnswer(text, ctx.deps.harnessScrub(at.dir))).join("\n");

/** Refuse text that holds a mark the stored text does not: a masked view, not the text. */
function refuseMasked(next: string, stored: string, shown: string, what: string): void {
  const mark = addedMark(next, stored, shown);
  if (mark === undefined) return;
  throw invalid(
    "masked_text",
    `This ${what} has a hidden part (${mark}) that what is stored does not. Saving it would lose what was hidden.`,
  );
}

const itemIdOf = (ctx: V1Context): string => unversionedKnowledgeId(ctx.params["item"] ?? "");
const bodyOf = <T>(ctx: V1Context): T => ctx.body as unknown as T;
const clock = (ctx: V1Context) => (): Date => new Date(ctx.deps.now());

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------

type Fact = { readonly found: ReadItem; readonly place: FactPlace };

/** A fact a person may change: this harness's own. A customer's, or a shared copy, says why not. */
async function factOf(ctx: V1Context, at: KnowledgeAt, op: string): Promise<Fact> {
  const found = await itemOf(ctx, at, ["facts", "shared"], "a fact");
  const place = await factPlace(readOptions(ctx, at), found.item.id);
  if (place === undefined) {
    requireOffer(ctx, at, found, op);
    throw itemNotFound();
  }
  return { found, place };
}

function notLive(status: string, supersededBy?: string): V1Error {
  return conflict(
    "not_live",
    supersededBy !== undefined
      ? "This fact was already replaced. Change the one that replaced it."
      : "This fact is not in use any more, so it can't be changed.",
    { current: { status, ...(supersededBy !== undefined ? { supersededBy } : {}) } },
  );
}

function requireLive({ found }: Fact): void {
  const { lifecycle, supersededBy } = found.item;
  if (lifecycle !== "live") throw notLive(lifecycle, supersededBy);
}

/** What the store answers for a fact that stopped being live after it was read. */
async function liveOnly<T>(place: FactPlace, act: () => Promise<T>): Promise<T> {
  try {
    return await act();
  } catch (err) {
    if (err instanceof MemoryNotFoundError) throw notLive("archived");
    if (!(err instanceof MemoryNotLiveError)) throw err;
    const next =
      err.supersededBy !== undefined
        ? await place.itemIdOf(err.supersededBy, place.personal)
        : undefined;
    throw notLive(err.status, next);
  }
}

const factStore = (ctx: V1Context, place: StoreAddress) =>
  createMemoryStore({ specName: place.specName, rootDir: place.rootDir, now: clock(ctx) });

/** A fact as a receipt names it: by its handle, which only the harness's digest key makes. */
const factTarget = (ctx: V1Context, at: KnowledgeAt) => async (): Promise<string> =>
  targetOf(at, await recordedFactId(readOptions(ctx, at), itemIdOf(ctx)));

const correct: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  return change(ctx, at, {
    target: factTarget(ctx, at),
    plan: async () => {
      const fact = await factOf(ctx, at, "correct");
      const { place } = fact;
      requireLive(fact);
      const { text: given, tags, reason } = bodyOf<KnowledgeCorrectRequest>(ctx);
      const text = given.trim();
      if (text === "") throw invalid("empty_text", "Say what the fact should be.");
      const held = place.entry.tags.join(" ");
      const shown = shownOf(ctx, at, [place.entry.text, held]);
      refuseMasked(text, place.entry.text, shown, "text");
      if (tags !== undefined) refuseMasked(tags.join(" "), held, shown, "tag");
      // A fact captured with a person's profile stays with that conversation's data.
      const session = place.personal ? place.entry.provenance?.sessionId : undefined;
      return (receipt) =>
        liveOnly(place, async () => {
          const { successor } = await factStore(ctx, place).supersede(place.factId, text, {
            reason,
            ...(tags !== undefined ? { tags } : {}),
            author: { kind: "operator", via: "hangar", cmd: receipt.id },
            ...(session !== undefined ? { provenance: { sessionId: session } } : {}),
            by: receipt.actor,
            cmd: receipt.id,
          });
          const item = await place.itemIdOf(successor.id, place.personal);
          return { answer: item !== undefined ? { item } : {} };
        });
    },
  });
};

const forget: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  return change(ctx, at, {
    target: factTarget(ctx, at),
    plan: async () => {
      const fact = await factOf(ctx, at, "forget");
      const { place } = fact;
      requireLive(fact);
      return async (receipt) => {
        const gone = await factStore(ctx, place).forget(place.factId, {
          reason: String(ctx.body["reason"]),
          by: receipt.actor,
          cmd: receipt.id,
        });
        if (gone.length === 0) throw notLive("superseded");
        return {};
      };
    },
  });
};

const mark: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  const personal = bodyOf<KnowledgeMarkRequest>(ctx).category === "person";
  return change(ctx, at, {
    target: factTarget(ctx, at),
    plan: async () => {
      const { place, found } = await factOf(ctx, at, "mark");
      if (found.item.lifecycle === "archived") {
        throw conflict("not_live", "This fact is in the archive, so its mark can't change.");
      }
      if (!personal && place.personal && place.marked.length === 0) {
        throw conflict(
          "from_a_profile",
          "This came from a conversation that used a person's profile. It is personal as long as that person's data is here.",
        );
      }
      // A row of personal data is listed under a handle keyed by the harness's digest key.
      // Made last: a mark that is refused leaves no key behind.
      if (personal && (await ensureDigestKey(at.dir)).state !== "present") {
        throw new V1Error({
          status: 503,
          code: "unavailable",
          reason: "no_digest_key",
          message: "This harness's digest key can't be read, so nothing was marked.",
        });
      }
      return () =>
        liveOnly(place, async () => {
          const store = factStore(ctx, place);
          if (personal) {
            // The index goes first: if this stops halfway there is none, never one that
            // still holds the words.
            deleteShard(ctx.deps.hangarRoot, at.entry.id);
            const raw = await place.itemIdOf(place.factId, false);
            if (raw !== undefined) {
              dropConflictsOf(ctx.deps.hangarRoot, at.entry.id, `${at.entry.id}/knowledge/${raw}`);
            }
            if (!place.marked.includes(place.factId)) {
              await store.annotate(place.factId, { category: "person" });
            }
          } else {
            // A correction inherits its mark, so every fact of the chain that has one loses it.
            for (const id of place.marked) await store.annotate(id, { category: null });
          }
          const handle = await place.itemIdOf(place.factId, true);
          const still =
            handle !== undefined && (await factPlace(readOptions(ctx, at), handle)) !== undefined;
          const item = still ? handle : await place.itemIdOf(place.factId, personal);
          return { answer: item !== undefined ? { item } : {} };
        });
    },
  });
};

// ---------------------------------------------------------------------------
// Articles kept here
// ---------------------------------------------------------------------------

type Article = {
  readonly store: ReturnType<typeof createWikiStore>;
  readonly slug: string;
  readonly current: WikiArticle;
};

export function staleArticle(version: number | undefined): V1Error {
  return moved(
    "stale_version",
    version === undefined
      ? "This article is not there any more."
      : `This article changed since you opened it: it is at version ${version} now.`,
    { version: version ?? null },
  );
}

/** Refuse to write a copy that the harness does not read. */
export function requireLocalWiki(at: KnowledgeAt): void {
  const authority = wikiAuthorityOf(at.dir);
  if (authority === "unknown") throw conflict("spec_unreadable", UNKNOWN_WIKI_NOTE);
  if (authority === "thredz") {
    throw conflict(
      "kept_in_thredz",
      `${THREDZ_WIKI_NOTE} Change the article there; this copy is not the one it reads.`,
    );
  }
}

async function articleOf(ctx: V1Context, at: KnowledgeAt, expectVersion: number): Promise<Article> {
  const found = await itemOf(ctx, at, ["wiki"], "an article");
  requireLocalWiki(at);
  const place = articlePlace(readOptions(ctx, at), found.item.id);
  if (place === undefined) {
    requireOffer(ctx, at, found, "revise");
    throw itemNotFound();
  }
  requireOffer(ctx, at, found, "revise");
  const store = createWikiStore({
    specName: place.specName,
    rootDir: place.rootDir,
    now: clock(ctx),
  });
  const current = await store.get(place.slug);
  if (current === null) throw itemNotFound();
  if (current.version !== expectVersion) throw staleArticle(current.version);
  return { store, slug: place.slug, current };
}

/** What the wiki answers for an article that changed, or a text it does not take. */
async function atVersion<T>(act: () => Promise<T>): Promise<T> {
  try {
    return await act();
  } catch (err) {
    if (err instanceof WikiVersionConflictError) throw staleArticle(err.currentVersion);
    if (err instanceof WikiStoreError) {
      throw invalid("not_saved", "The wiki did not take this article. Nothing was saved.");
    }
    throw err;
  }
}

const byPerson = (receipt: CommandReceipt) =>
  ({ kind: "operator", via: "hangar", cmd: receipt.id }) as const;

/** The `## Sources` heading the agent's own `wiki_write` asks for, where the spec asks for it. */
function requireSources(at: KnowledgeAt, body: string): void {
  if (wikiSourcesRequired(at.dir) && !/^##\s+Sources\s*$/m.test(body)) {
    throw invalid(
      "no_sources",
      "This harness's wiki needs a `## Sources` section in every article. Add one, then save.",
    );
  }
}

/** Refuse a new version that is a masked view of the stored one. */
export function refuseMaskedArticle(
  ctx: V1Context,
  at: KnowledgeAt,
  next: KnowledgeReviseRequest,
  stored: { readonly title: string; readonly body: string; readonly tags: readonly string[] },
): void {
  const tags = stored.tags.join(" ");
  const shown = shownOf(ctx, at, [stored.title, stored.body, tags]);
  refuseMasked(next.body, stored.body, shown, "article");
  if (next.title !== undefined) refuseMasked(next.title, stored.title, shown, "title");
  if (next.tags !== undefined) refuseMasked(next.tags.join(" "), tags, shown, "tag");
}

const revise: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  const body = bodyOf<KnowledgeReviseRequest>(ctx);
  return change(ctx, at, {
    target: targetOf(at, itemIdOf(ctx)),
    plan: async () => {
      const { store, slug, current } = await articleOf(ctx, at, body.expectVersion);
      const title = body.title?.trim() ?? current.title;
      if (title === "" || body.body.trim() === "") {
        throw invalid("empty_text", "An article needs a title and a text.");
      }
      refuseMaskedArticle(ctx, at, body, current);
      requireSources(at, body.body);
      return (receipt) =>
        atVersion(async () => {
          const { version } = await store.write({
            slug,
            title,
            body: body.body,
            ...(body.tags !== undefined ? { tags: body.tags } : {}),
            expectedVersion: current.version,
            author: byPerson(receipt),
          });
          return { answer: { item: itemIdOf(ctx), version } };
        });
    },
  });
};

const rollback: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  const to = Number(ctx.body["toVersion"]);
  return change(ctx, at, {
    target: targetOf(at, itemIdOf(ctx)),
    plan: async () => {
      const article = await articleOf(ctx, at, Number(ctx.body["expectVersion"]));
      const { store, slug, current } = article;
      if (to === current.version) {
        throw invalid("same_version", `This article is at version ${to} already.`);
      }
      const older = await store.getVersion(slug, to);
      const unknown = () =>
        conflict("version_unknown", `There is no version ${to} of this article here.`);
      if (older === null) throw unknown();
      // One written in a conversation that used a person's profile is personal: it is in no
      // history, and it is not taken back as a person's own text. Asked once more right before
      // the write, from the records as they are then.
      const mayTakeBack = (): void => {
        if (writtenWithProfile(new HarnessRead(readOptions(ctx, at)), older)) throw unknown();
      };
      mayTakeBack();
      requireSources(at, older.body);
      return (receipt) =>
        atVersion(async () => {
          mayTakeBack();
          const { version } = await store.write({
            slug,
            title: older.title,
            body: older.body,
            tags: older.tags,
            sources: older.sources,
            expectedVersion: current.version,
            author: byPerson(receipt),
          });
          return { answer: { item: itemIdOf(ctx), version } };
        });
    },
  });
};

const archive: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  const status = ctx.body["archived"] === true ? "archived" : "published";
  return change(ctx, at, {
    target: targetOf(at, itemIdOf(ctx)),
    plan: async () => {
      const article = await articleOf(ctx, at, Number(ctx.body["expectVersion"]));
      const { store, slug, current } = article;
      return () =>
        atVersion(async () => {
          await store.setStatus(slug, status, { expectedVersion: current.version });
          return { answer: { item: itemIdOf(ctx), version: current.version } };
        });
    },
  });
};

const signals: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  const { verified, confidence, expectVersion } = bodyOf<KnowledgeSignalsRequest>(ctx);
  const given = {
    ...(verified !== undefined ? { verified } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
  };
  return change(ctx, at, {
    target: targetOf(at, itemIdOf(ctx)),
    plan: async () => {
      const { store, slug, current } = await articleOf(ctx, at, expectVersion);
      return () =>
        atVersion(async () => {
          await store.setSignals(slug, given, { expectedVersion: current.version });
          return { answer: { item: itemIdOf(ctx), version: current.version } };
        });
    },
  });
};

// ---------------------------------------------------------------------------
// Lessons, and the conversation behind an item
// ---------------------------------------------------------------------------

const retire: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  return change(ctx, at, {
    target: targetOf(at, itemIdOf(ctx)),
    plan: async () => {
      const found = await itemOf(ctx, at, ["lessons"], "a lesson");
      requireOffer(ctx, at, found, "retire");
      const reason = typeof ctx.body["reason"] === "string" ? ctx.body["reason"] : undefined;
      return async (receipt) => {
        const retired = retireLesson(at.dir, found.item.ref.localId, {
          at: new Date(ctx.deps.now()).toISOString(),
          ...(reason !== undefined ? { reason } : {}),
          by: receipt.actor,
          cmd: receipt.id,
        });
        if (retired.ok) return {};
        if (retired.code === "not-found") {
          throw conflict("not_live", "This lesson is not in LESSONS.md any more.");
        }
        throw conflict("not_saved", "LESSONS.md could not be changed.");
      };
    },
  });
};

const keepEvidence: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  return change(ctx, at, {
    target: factTarget(ctx, at),
    plan: async () => {
      const { item } = await itemAt(ctx, at);
      const session = item.ref.store === "sessions" ? item.ref.localId : item.origin.session;
      if (session === undefined) {
        throw conflict(
          "no_evidence",
          "No conversation is on record behind this, so there is none to keep.",
        );
      }
      if (item.evidence.status === "evicted") {
        throw conflict("evidence_gone", "The conversation behind this was already removed.");
      }
      return async () => {
        const pinned = await pinSession({ harnessDir: at.dir, sessionId: session, pinned: true });
        if (pinned.outcome === "rejected") {
          throw conflict("not_kept", "This harness's retention settings can't be changed.");
        }
        return {
          effects: [
            { kind: "retention", ref: `${at.entry.id}/session/${session}`, status: "done" },
          ],
          answer: { item: item.id },
        };
      };
    },
  });
};

// ---------------------------------------------------------------------------
// Working memory
// ---------------------------------------------------------------------------

const noTrash = (): V1Error =>
  conflict(
    "no_trash",
    "This harness's trash or working memory is behind a link, so what is cleared could not be put back. Nothing was moved.",
  );

/** The working memory one request is about: the named spec's, or the only one there is. */
function workingOf(ctx: V1Context, at: KnowledgeAt): ContinuityStore {
  const { spec, session } = bodyOf<KnowledgeWorkingPlanRequest>(ctx);
  const places = workingPlaces(readOptions(ctx, at));
  const live = liveSpecName(at.dir);
  let place: StoreAddress | undefined;
  if (spec !== undefined) place = places.find((each) => each.specName === spec);
  else if (places.length === 1) place = places[0];
  else place = places.find((each) => each.specName === live);
  const nothing = () => conflict("nothing_to_clear", "There is no working memory here to clear.");
  if (place === undefined) {
    throw spec === undefined && places.length > 1
      ? invalid(
          "which_spec",
          `More than one spec has working memory here: ${places.map((each) => each.specName).join(", ")}. Say which.`,
        )
      : nothing();
  }
  // Its trash is the folder beside it, so working memory kept behind a link has none a
  // restore would find.
  const root = resolveInside(at.dir, [".crewhaus"]);
  if (root === undefined || realOf(place.rootDir) !== join(realOf(root), "state")) throw noTrash();
  // A plan's file is named after its title, so a conversation this caller may not read has none.
  if (session !== undefined && !shownTo(ctx, at).session(session, true)) throw nothing();
  return createContinuityStore({
    specName: place.specName,
    rootDir: place.rootDir,
    scope: session !== undefined ? { kind: "session", sessionId: session } : { kind: "spec" },
    now: clock(ctx),
  });
}

async function planOf(ctx: V1Context, store: ContinuityStore): Promise<KnowledgeWorkingPlan> {
  const { scope } = bodyOf<KnowledgeWorkingPlanRequest>(ctx);
  const plan = await store.planClear(scope);
  return {
    scope,
    files: plan.entries.map(({ path, size }) => ({ path, size })),
    fingerprint: plan.fingerprint,
    restorableDays: TRASH_PURGE_AFTER_MS / 86_400_000,
  };
}

const workingPlan: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  return { status: 200, body: await planOf(ctx, workingOf(ctx, at)), scrubDir: at.dir };
};

const changedSinceListed = (plan: KnowledgeWorkingPlan): V1Error =>
  moved(
    "stale_plan",
    "The working memory changed since that list. Nothing was moved. Look at what is there now.",
    plan,
  );

const workingClear: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  return change(ctx, at, {
    target: at.target,
    plan: async () => {
      const store = workingOf(ctx, at);
      const plan = await planOf(ctx, store);
      const expected = String(ctx.body["fingerprint"]);
      if (plan.fingerprint !== expected) throw changedSinceListed(plan);
      if (plan.files.length === 0) {
        throw conflict("nothing_to_clear", "There is nothing here to clear.");
      }
      return async () => {
        try {
          const { moved: files, ts } = await store.clear(plan.scope, {
            expectFingerprint: expected,
          });
          return {
            effects: [{ kind: "working-memory", status: "done", note: `${files.length} moved` }],
            answer: { stamp: ts },
          };
        } catch (err) {
          if (err instanceof ContinuityClearConflictError) {
            throw changedSinceListed(await planOf(ctx, store));
          }
          throw err instanceof TrashError ? noTrash() : err;
        }
      };
    },
  });
};

/** What the trash answers for a snapshot it does not put back. */
function notRestored({ reason }: TrashError): V1Error {
  switch (reason) {
    case "occupied":
      return conflict(
        "would_overwrite",
        "Something was written in its place since then. Clear that first, then restore this.",
      );
    case "unsafe":
      return conflict(
        "not_restorable",
        "This holds something besides working memory, or its place here is a link. Nothing was restored.",
      );
    case "unknown":
      return new V1Error({
        status: 404,
        code: "not_found",
        reason: "trash_unknown",
        message: "The trash has nothing by that stamp. What is cleared stays there for 7 days.",
      });
  }
}

/** What the trash does, its refusals in this module's words. */
async function fromTrash<T>(act: () => Promise<T>): Promise<T> {
  try {
    return await act();
  } catch (err) {
    throw err instanceof TrashError ? notRestored(err) : err;
  }
}

const workingRestore: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  const stamp = String(ctx.body["stamp"]);
  return change(ctx, at, {
    target: at.target,
    plan: async () => {
      const root = resolveInside(at.dir, [".crewhaus"]);
      if (root === undefined) throw notRestored(new TrashError("no trash here", "unknown"));
      // A conversation this caller may not read has no working memory here, so a snapshot that
      // holds some is not there for them, whatever else would refuse it. Asked once more right
      // before anything moves, from the records as they are then.
      const mayRestore = async (): Promise<void> => {
        if (await mayPutBack(shownTo(ctx, at), root, stamp)) return;
        throw notRestored(new TrashError("kept from this caller", "unknown"));
      };
      await mayRestore();
      await fromTrash(() => planRestore(stamp, root));
      return (receipt) =>
        fromTrash(async () => {
          await mayRestore();
          const { restored } = await restoreFromTrash(stamp, root, {
            cmd: receipt.id,
            now: clock(ctx),
          });
          return {
            effects: [
              { kind: "working-memory", status: "done", note: `${restored.length} restored` },
            ],
          };
        });
    },
  });
};

// ---------------------------------------------------------------------------
// Erasing personal data
// ---------------------------------------------------------------------------

const realOf = (dir: string): string => {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
};

/** What one erasure would do now, planned over every harness that may hold a copy. */
async function erasureOf(ctx: V1Context, at: KnowledgeAt): Promise<ErasurePlan> {
  const { items, includeSources } = bodyOf<KnowledgeErasePlanRequest>(ctx);
  const others = ctx.deps.registry.list().flatMap((entry) => {
    const dir = entry.id === at.entry.id ? undefined : liveDirOf(entry);
    return dir === undefined ? [] : [{ dir, hrn: entry.id, name: entry.specName }];
  });
  const plan = await planErasure({
    harnessDir: at.dir,
    hrn: at.entry.id,
    harnessName: at.entry.specName,
    hangarRoot: ctx.deps.hangarRoot,
    items: items.map(unversionedKnowledgeId),
    includeSources: includeSources === true,
    basis: { kind: "marked" },
    harnesses: others,
    redact: await buildProductionKnowledgeRedactor(),
    now: clock(ctx),
  });
  if (!plan.harnesses.every((dir) => managesErasure(ctx, dir))) throw notManaged();
  return plan;
}

/** Whether the caller manages what the harness in this folder keeps. A folder of none: no. */
function managesErasure(ctx: V1Context, dir: string): boolean {
  const real = realOf(dir);
  const entry = ctx.deps.registry.list().find((each) => {
    const live = liveDirOf(each);
    return live !== undefined && realOf(live) === real;
  });
  return (
    entry !== undefined &&
    ctx.access.authorize("h.retention.manage", { harness: entry.id }).allow === true
  );
}

/** Names nothing: the caller may not know the harness that holds the copy. */
function notManaged(): V1Error {
  return new V1Error({
    status: 403,
    code: "forbidden",
    reason: "reaches_another_harness",
    needs: "h.retention.manage",
    message:
      "Another harness holds a copy of this, and you don't manage it. Ask an owner to erase it.",
  });
}

/** The plan as a person sees it: stores, counts and codes. No text, no folder, no harness. */
function erasureView(plan: ErasurePlan): KnowledgeErasePlan {
  const targets = new Map<string, number>();
  for (const { store, copies } of plan.targets) {
    targets.set(store, (targets.get(store) ?? 0) + copies);
  }
  const residue = new Map<string, string | undefined>();
  for (const { code, until } of plan.residue) residue.set(code, until ?? residue.get(code));
  return {
    targets: [...targets].map(([store, count]) => ({ store, count })),
    residue: [...residue].map(([code, until]) => ({
      code,
      ...(until !== undefined ? { until } : {}),
    })),
    refusals: plan.refusals.map(({ item, reason }) => ({ item, reason })),
    digest: plan.digest,
  };
}

const erasePlan: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  return { status: 200, body: erasureView(await erasureOf(ctx, at)), scrubDir: at.dir };
};

const ERASURE_REFUSALS: Readonly<
  Record<"refused-items" | "nothing" | "unknown-plan", readonly [reason: string, message: string]>
> = {
  "refused-items": ["not_erasable", "One of these can't be erased. The dry run says why."],
  nothing: ["nothing_to_erase", "There is nothing here to erase."],
  "unknown-plan": ["not_erasable", "Run the dry run again."],
};

/** Delete data marked personal, after the dry run the request names. */
const erase: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  const { digest, confirmName } = bodyOf<KnowledgeEraseRequest>(ctx);
  return change(ctx, at, {
    target: at.target,
    // The erasure's own record says what the index shows now.
    indexed: false,
    plan: async () => {
      const plan = await erasureOf(ctx, at);
      const authorized = authorizeErasure(plan, {
        mayManage: (dir) => managesErasure(ctx, dir),
        confirmName,
        harnessName: at.entry.specName,
      });
      if (!authorized.ok) {
        if (authorized.code === "not-allowed") throw notManaged();
        if (authorized.code === "wrong-name") {
          throw invalid("wrong_name", "That is not this harness's name. Nothing was erased.");
        }
        const [reason, message] = ERASURE_REFUSALS[authorized.code];
        throw conflict(reason, message, { current: erasureView(plan) });
      }
      if (plan.digest !== digest) {
        throw moved(
          "stale_plan",
          "This changed since the dry run. Review it again.",
          erasureView(plan),
        );
      }
      return async (receipt) => {
        const done = await executeErasure(authorized.grant, {
          actor: { principal: receipt.actor },
          cmd: receipt.id,
          refreshIndex: async ({ dir, hrn }) =>
            await indexedNow({
              hangarRoot: ctx.deps.hangarRoot,
              harness: { id: hrn, dir },
              retired: ctx.deps.registry.get(hrn)?.archived !== undefined,
              now: ctx.deps.now(),
              warn: ctx.deps.onWarn,
              ...(ctx.deps.knowledgeThredz !== undefined
                ? { thredzOf: ctx.deps.knowledgeThredz }
                : {}),
            }),
        });
        if (!done.ok) {
          return {
            failed: true,
            effects: [{ kind: "erasure", status: "failed", note: done.reason }],
          };
        }
        return {
          effects: done.receipt.effects,
          failed: done.failed.length > 0,
          answer: { removed: done.receipt.counts },
        };
      };
    },
  });
};

// ---------------------------------------------------------------------------
// The index
// ---------------------------------------------------------------------------

const reindex: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  const harness = { id: at.entry.id, dir: at.dir };
  return change(ctx, at, {
    target: at.target,
    ledger: "workspace",
    onHarness: at.dir,
    indexed: false,
    plan: async () => {
      if (at.entry.archived !== undefined) {
        throw conflict("retired", "This harness is retired, so it is not in Home's search.");
      }
      return async () => {
        const { failed } = await knowledgePass({
          hangarRoot: ctx.deps.hangarRoot,
          harnesses: [harness],
          only: harness.id,
          budget: 1,
          force: true,
          now: ctx.deps.now(),
          warn: ctx.deps.onWarn,
          ...(ctx.deps.knowledgeThredz !== undefined ? { thredzOf: ctx.deps.knowledgeThredz } : {}),
        });
        return {
          failed: failed.length > 0,
          effects: [
            knowledgeIndexEffect({
              hangarRoot: ctx.deps.hangarRoot,
              hrn: harness.id,
              harnessDir: harness.dir,
            }),
          ],
        };
      };
    },
  });
};

export const KNOWLEDGE_WRITE_HANDLERS: Readonly<Record<string, V1Handler>> = {
  "knowledge.facts.correct": correct,
  "knowledge.facts.forget": forget,
  "knowledge.facts.mark": mark,
  "knowledge.wiki.revise": revise,
  "knowledge.wiki.archive": archive,
  "knowledge.wiki.rollback": rollback,
  "knowledge.wiki.signals": signals,
  "knowledge.lessons.retire": retire,
  "knowledge.evidence.keep": keepEvidence,
  "knowledge.working.plan": workingPlan,
  "knowledge.working.clear": workingClear,
  "knowledge.working.restore": workingRestore,
  "knowledge.erase.plan": erasePlan,
  "knowledge.erase": erase,
  "knowledge.reindex": reindex,
};
