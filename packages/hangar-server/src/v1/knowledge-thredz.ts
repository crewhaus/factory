/**
 * A person's changes to what a harness keeps in Thredz (#520; `crewhaus/docs`
 * `module-briefs/335-knowledge-index.md`), each with the key the item's own id names: the
 * crew's, or a role's, in the item's space.
 *
 * - **What moved since it was read is never written over.** The version a person read is
 *   compared with Thredz's own first, and again by Thredz on an article's write. A record has
 *   the first check only: Thredz takes no version for one.
 * - **A write whose answer never came is not said to have failed.** Its receipt is `unknown`,
 *   and the new version's edit message names the command, so Home can look for it later.
 * - **A masked view is never saved as the text**, and nothing is deleted for good: the trash
 *   is Thredz's own, and it can be restored from there.
 * - No answer holds a key, or the words Thredz refused with.
 */
import type {
  CommandReceipt,
  KnowledgeRecordReviseRequest,
  KnowledgeReviseRequest,
  KnowledgeSignalsRequest,
  KnowledgeThredzSaveRequest,
  KnowledgeThredzStatus,
  ReceiptEffect,
} from "@crewhaus/control-contract";
import { canonicalJson } from "@crewhaus/control-contract";
import {
  type KnowledgeStore,
  parseKnowledgeId,
  unversionedKnowledgeId,
} from "@crewhaus/control-contract/knowledge";
import { ensureDigestKey } from "@crewhaus/control-records";
import { INDEX_PENDING, articlePlace } from "@crewhaus/knowledge-index";
import { createWikiStore } from "@crewhaus/wiki-store";
import { versionedAnswer } from "../mask";
import { addedMark } from "../masked-values";
import { wikiAuthorityOf } from "../store-layout";
import {
  DELETED_AT_FIELD,
  DELETED_STATUS,
  RESTORE_FIELD,
  type ThredzIdentity,
  type ThredzSession,
  type UpstreamResult,
  callThredz,
  classifyThredzFailure,
  redirectRemedy,
  resolveThredzIdentity,
  stringField,
  thredzIdentities,
} from "../thredz";
import { type ThredzProbe, capabilitiesOf } from "../thredz-capabilities";
import type { ThredzPort } from "../thredz-index";
import {
  type ThredzArticle,
  type ThredzPlace,
  articleIn,
  fieldDigest,
  keylessNote,
  oneOf,
  placeIn,
  placeOf,
  readArticle,
  thredzItemId,
  thredzWhichOf,
} from "../thredz-items";
import type { V1Context, V1Handler } from "./context";
import { V1Error } from "./errors";
import { nudgeKnowledge } from "./knowledge-index-sweep";
import { type KnowledgeAt, itemNotFound, knowledgeAt, readOptions } from "./knowledge-shared";
import {
  type Changed,
  change,
  indexEffectOf,
  itemOf,
  moved,
  refuseMaskedArticle,
  staleArticle,
  targetOf,
} from "./knowledge-writes";
import { acceptedAnswer, replayedCommand, submitCommand } from "./submit";

/** How long a probe of a key waits, how much of an answer it reads, and how many run at once. */
const PROBE_MS = 5_000;
export const PROBE_MAX_BYTES = 256 * 1024;
export const PROBES_AT_ONCE = 8;

const DONE: ReceiptEffect = { kind: "thredz", status: "done" };
const NOT_SEEN: ReceiptEffect = {
  kind: "thredz",
  status: "unknown",
  note: "Thredz did not answer. Home looks for the change later.",
};
const NOT_INDEXED: ReceiptEffect = {
  kind: "index",
  status: "skipped",
  note: "Names kept in Thredz are left out of Home's search.",
};

const bodyOf = <T>(ctx: V1Context): T => ctx.body as unknown as T;
const itemIdOf = (ctx: V1Context): string => unversionedKnowledgeId(ctx.params["item"] ?? "");

function refusal(
  status: number,
  code: string,
  reason: string,
  message: string,
  current?: unknown,
): V1Error {
  return new V1Error({
    status,
    code,
    reason,
    message,
    ...(current !== undefined ? { current } : {}),
  });
}

/** Whether what names the item is kept in Thredz. */
export function isThredzItem(ctx: V1Context): boolean {
  const parts = parseKnowledgeId(ctx.params["item"] ?? "");
  return parts !== undefined && thredzWhichOf(parts) !== undefined;
}

function portOf(ctx: V1Context): ThredzPort {
  const port = ctx.deps.thredz;
  if (port !== undefined) return port;
  throw refusal(503, "unavailable", "no_thredz", "This Home can't reach Thredz.");
}

const harnessOf = (at: KnowledgeAt) => ({ id: at.entry.id, dir: at.dir });

/** No key to use: `why` says what is in the way, and what to do. */
function noCredential(why: string): V1Error {
  return refusal(409, "conflict", "no_thredz_access", why);
}

/** Where the item the path names is in Thredz, or 404. */
function thereOf(
  ctx: V1Context,
  at: KnowledgeAt,
  store: KnowledgeStore,
  what: string,
): ThredzPlace {
  const parts = parseKnowledgeId(ctx.params["item"] ?? "");
  if (parts === undefined || thredzWhichOf(parts) === undefined) {
    throw refusal(400, "invalid", "wrong_kind", `This changes ${what} in Thredz.`);
  }
  if (parts.store !== store) {
    throw refusal(400, "invalid", "wrong_kind", `This changes ${what}, and that item is not one.`);
  }
  const place = placeOf(portOf(ctx).contextOf(harnessOf(at)), parts);
  if (place === "no-such-item") throw itemNotFound();
  if ("keyless" in place) throw noCredential(place.keyless);
  return place;
}

/**
 * What to do about a redirect, as the pages say it, or `undefined` when there was none. The
 * setting it names is the one this session's address is from: the crew's, or the role's own.
 */
function redirectSentence(
  result: Pick<UpstreamResult, "status">,
  { addressIn }: ThredzSession,
): string | undefined {
  const remedy = redirectRemedy(result, addressIn);
  return remedy && `${remedy.charAt(0).toUpperCase()}${remedy.slice(1)}.`;
}

/** Thredz's refusal, in this module's own words: what it said may quote a request. */
function refusedBy(result: UpstreamResult, session: ThredzSession): V1Error {
  const redirected = redirectSentence(result, session);
  if (redirected !== undefined) return refusal(409, "conflict", "thredz_redirected", redirected);
  const { failureClass } = classifyThredzFailure(result);
  switch (failureClass) {
    case "not-found":
      return itemNotFound();
    case "conflict":
      return refusal(
        409,
        "conflict",
        "thredz_conflict",
        "Thredz has another item by this name. Open Thredz to tell them apart.",
      );
    case "auth":
    case "billing":
      return refusal(
        409,
        "conflict",
        "no_thredz_access",
        "Thredz did not accept this harness's key.",
      );
    case "forbidden":
      return refusal(
        409,
        "conflict",
        "thredz_key_too_narrow",
        "This harness's Thredz key is not allowed to do this.",
      );
    case "quota":
      return refusal(
        409,
        "conflict",
        "thredz_plan_limit",
        "The Thredz plan has no room for this. Nothing was saved.",
      );
    case "validation":
      return refusal(400, "invalid", "not_saved", "Thredz did not take this. Nothing was saved.");
    case "rate-limit": {
      const seconds = Number(result.retryAfter);
      return new V1Error({
        status: 503,
        code: "unavailable",
        reason: "thredz_busy",
        message: "Thredz asked Home to wait. Try again in a moment.",
        ...(result.retryAfter !== null && Number.isFinite(seconds) && seconds > 0
          ? { retryAfterMs: seconds * 1000 }
          : {}),
      });
    }
    case "unreachable":
    case "upstream-error":
      return refusal(503, "unavailable", "thredz_unreachable", "Thredz could not be reached.");
  }
}

/** Whether a write landed. `false` when nobody can tell; a refusal is thrown. */
function landed(result: UpstreamResult, session: ThredzSession): boolean {
  if (result.ok) return true;
  if (result.status === 0 || result.status >= 500) return false;
  throw refusedBy(result, session);
}

/** The edit message a new version carries: what an observer looks for. */
const editMessage = (receipt: CommandReceipt): string => `Changed in CrewHaus Home (${receipt.id})`;

/** What a write that reached Thredz says of search, once Home's names hold what it did. */
async function indexedAfter(
  ctx: V1Context,
  at: KnowledgeAt,
  place: ThredzPlace,
  now: unknown,
): Promise<ReceiptEffect> {
  const port = portOf(ctx);
  const { session, store, id, space } = place;
  // Another harness may use the same key, so the names learn of it whoever made the change.
  const held = port.names.wrote(
    session,
    { store, id, ...(space !== undefined ? { space } : {}) },
    now,
  );
  return held ? await indexEffectOf(ctx, at) : await notYetIndexed(ctx, at);
}

/** What a receipt says of search while Home's names do not hold the change. */
async function notYetIndexed(ctx: V1Context, at: KnowledgeAt): Promise<ReceiptEffect> {
  // A retired harness is in no search, now or later.
  if (at.entry.archived !== undefined) return await indexEffectOf(ctx, at);
  return portOf(ctx).indexed()
    ? { kind: "index", status: "unknown", note: INDEX_PENDING }
    : NOT_INDEXED;
}

/** A write nobody saw land. */
const unseen = async (
  ctx: V1Context,
  at: KnowledgeAt,
  effects: readonly ReceiptEffect[] = [NOT_SEEN],
): Promise<Changed> => ({
  unknown: true,
  effects: [...effects, await notYetIndexed(ctx, at)],
});

// ---------------------------------------------------------------------------
// Articles
// ---------------------------------------------------------------------------

async function articleAt(place: ThredzPlace): Promise<ThredzArticle> {
  const read = await readArticle(place);
  if ("refused" in read) throw refusedBy(read.refused, place.session);
  if (read.article === undefined) throw itemNotFound();
  return read.article;
}

async function articleAtVersion(place: ThredzPlace, expectVersion: number): Promise<ThredzArticle> {
  const article = await articleAt(place);
  if (article.version !== expectVersion) throw staleArticle(article.version);
  return article;
}

/** Write one article's new version, or say what became of it. */
async function write(
  ctx: V1Context,
  at: KnowledgeAt,
  place: ThredzPlace,
  call: {
    readonly method: "PATCH" | "POST";
    readonly path?: string;
    readonly body: Readonly<Record<string, unknown>>;
  },
  itemOfArticle: (article: ThredzArticle | undefined) => string,
): Promise<Changed> {
  const result = await callThredz(place.session, call.method, call.path ?? place.path, {
    query: place.query,
    body: call.body,
  });
  if (result.status === 409 && classifyThredzFailure(result).code === "stale_article_version") {
    const now = await readArticle(place);
    throw staleArticle("article" in now ? now.article?.version : undefined);
  }
  if (!landed(result, place.session)) return unseen(ctx, at);
  const article = articleIn(result.data);
  return {
    effects: [DONE, await indexedAfter(ctx, at, place, article?.raw)],
    answer: {
      item: itemOfArticle(article),
      ...(article !== undefined ? { version: article.version } : {}),
    },
  };
}

/** A change to one article, after its version is compared with what the person read. */
const articleChange =
  (
    plan: (
      ctx: V1Context,
      place: ThredzPlace,
      current: ThredzArticle,
      at: KnowledgeAt,
    ) => Promise<(receipt: CommandReceipt) => Parameters<typeof write>[3]>,
  ): V1Handler =>
  async (ctx) => {
    const at = knowledgeAt(ctx);
    const item = itemIdOf(ctx);
    return change(ctx, at, {
      target: targetOf(at, item),
      indexed: false,
      plan: async () => {
        const place = thereOf(ctx, at, "wiki", "an article");
        const current = await articleAtVersion(place, Number(ctx.body["expectVersion"]));
        const call = await plan(ctx, place, current, at);
        return (receipt) => write(ctx, at, place, call(receipt), () => item);
      },
    });
  };

const revise = articleChange(async (ctx, _place, current, at) => {
  const { title, body, tags } = bodyOf<KnowledgeReviseRequest>(ctx);
  if (title?.trim() === "" || body.trim() === "") {
    throw refusal(400, "invalid", "empty_text", "An article needs a title and a text.");
  }
  refuseMaskedArticle(ctx, at, bodyOf<KnowledgeReviseRequest>(ctx), current);
  return (receipt) => ({
    method: "PATCH",
    body: {
      ...(title !== undefined ? { title: title.trim() } : {}),
      body,
      ...(tags !== undefined ? { tags } : {}),
      version: current.version,
      editMessage: editMessage(receipt),
    },
  });
});

const archive = articleChange(async (ctx, _place, current) => (receipt) => ({
  method: "PATCH",
  body: {
    status: ctx.body["archived"] === true ? "archived" : "published",
    version: current.version,
    editMessage: editMessage(receipt),
  },
}));

const rollback = articleChange(async (ctx, place, current) => {
  const to = Number(ctx.body["toVersion"]);
  if (to === current.version) {
    throw refusal(400, "invalid", "same_version", `This article is at version ${to} already.`);
  }
  const read = await callThredz(place.session, "GET", `${place.path}/versions/${to}`, {
    query: place.query,
  });
  if (!read.ok && read.status !== 404) throw refusedBy(read, place.session);
  const older = read.ok ? articleIn(read.data) : undefined;
  if (older === undefined) {
    throw refusal(
      409,
      "conflict",
      "version_unknown",
      `There is no version ${to} of this article in Thredz.`,
    );
  }
  const summary = older.raw["summary"];
  return (receipt) => ({
    method: "PATCH",
    body: {
      title: older.title,
      body: older.body,
      tags: older.tags,
      ...(typeof summary === "string" ? { summary } : {}),
      version: current.version,
      editMessage: editMessage(receipt),
    },
  });
});

const signals: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  const item = itemIdOf(ctx);
  const { verified, confidence, expectVersion } = bodyOf<KnowledgeSignalsRequest>(ctx);
  return change(ctx, at, {
    target: targetOf(at, item),
    indexed: false,
    plan: async () => {
      const place = thereOf(ctx, at, "wiki", "an article");
      const current = await articleAtVersion(place, expectVersion);
      return async () => {
        const result = await callThredz(place.session, "PATCH", `${place.path}/signals`, {
          query: place.query,
          body: {
            ...(verified !== undefined ? { verified } : {}),
            ...(confidence !== undefined ? { confidenceScore: confidence } : {}),
          },
        });
        if (!landed(result, place.session)) return unseen(ctx, at);
        // A checked mark is no part of a name, so there is nothing for search to learn.
        return {
          effects: [DONE, await indexedAfter(ctx, at, place, current.raw)],
          answer: { item, version: current.version },
        };
      };
    },
  });
};

/** Move an article to Thredz's trash, or back out of it. */
const trashing =
  (out: boolean): V1Handler =>
  async (ctx) => {
    const at = knowledgeAt(ctx);
    const item = itemIdOf(ctx);
    return change(ctx, at, {
      target: targetOf(at, item),
      indexed: false,
      plan: async () => {
        const place = thereOf(ctx, at, "wiki", "an article");
        const read = await readArticle(place);
        if ("refused" in read) throw refusedBy(read.refused, place.session);
        if (!out && read.article === undefined) throw itemNotFound();
        if (out && read.article !== undefined) {
          throw refusal(409, "conflict", "not_in_trash", "This article is not in the trash.");
        }
        return async () => {
          const result = await callThredz(
            place.session,
            out ? "POST" : "DELETE",
            out ? `${place.path}/restore` : place.path,
            { query: place.query },
          );
          if (!landed(result, place.session)) return unseen(ctx, at);
          const back = out ? articleIn(result.data)?.raw : undefined;
          return {
            effects: [DONE, await indexedAfter(ctx, at, place, back)],
            answer: { item },
          };
        };
      },
    });
  };

// ---------------------------------------------------------------------------
// Sending a local article there
// ---------------------------------------------------------------------------

/** What Thredz has where the article would go is not what the person saw. */
function thereAlready(version: number | null): V1Error {
  return moved(
    "stale_version",
    version === null
      ? "Thredz does not have this article any more. Send it without a version to add it."
      : `Thredz has this article already, at version ${version}. Read it first, then say which version to replace.`,
    { thredzVersion: version },
  );
}

const save: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  const item = itemIdOf(ctx);
  const { expectVersion, expectThredzVersion } = bodyOf<KnowledgeThredzSaveRequest>(ctx);
  return change(ctx, at, {
    target: targetOf(at, item),
    indexed: false,
    plan: async () => {
      const found = await itemOf(ctx, at, ["wiki"], "an article");
      if (wikiAuthorityOf(at.dir) !== "thredz") {
        throw refusal(
          409,
          "conflict",
          "not_kept_in_thredz",
          "This harness does not keep its wiki in Thredz.",
        );
      }
      if (found.item.category === "person") {
        throw refusal(
          409,
          "conflict",
          "personal",
          "This is personal data, so it stays on this computer.",
        );
      }
      const local = articlePlace(readOptions(ctx, at), found.item.id);
      if (found.item.ref.backend !== "local" || local === undefined) {
        throw refusal(409, "conflict", "not_offered", "This article is not one Home can send.");
      }
      const article = await createWikiStore(local).get(local.slug);
      if (article === null) throw itemNotFound();
      if (article.version !== expectVersion) throw staleArticle(article.version);
      const { title, body, tags } = article;
      const scrub = ctx.deps.harnessScrub(at.dir);
      const given = { title, body, tags: [...tags] };
      if (canonicalJson(versionedAnswer(given, scrub)) !== canonicalJson(given)) {
        throw refusal(
          409,
          "conflict",
          "holds_a_secret",
          "This article seems to hold a key or a password. Take it out, then send it.",
        );
      }
      const identity = resolveThredzIdentity(portOf(ctx).contextOf(harnessOf(at)));
      if (identity === undefined || identity.session === null)
        throw noCredential(keylessNote(identity));
      const { session } = identity;
      const place = placeIn({ ...identity, session }, "wiki", local.slug);
      const read = await readArticle(place);
      if ("refused" in read) throw refusedBy(read.refused, place.session);
      const there = read.article?.version ?? null;
      if (there !== (expectThredzVersion ?? null)) throw thereAlready(there);
      const landing = (sent: ThredzArticle | undefined): string => {
        const space = stringField(sent?.raw["spaceSlug"]) ?? identity.space ?? null;
        return thredzItemId("wiki", { space }, local.slug) ?? item;
      };
      return (receipt) =>
        write(
          ctx,
          at,
          place,
          there === null
            ? {
                method: "POST",
                path: "/wiki/articles",
                body: {
                  slug: local.slug,
                  ...given,
                  status: article.status,
                  ...(identity.space !== undefined
                    ? { space: identity.space }
                    : { visibility: session.defaultVisibility }),
                  editMessage: editMessage(receipt),
                },
              }
            : {
                method: "PATCH",
                body: { ...given, version: there, editMessage: editMessage(receipt) },
              },
          landing,
        );
    },
  });
};

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

/** A record's own fields, beside the ones its schema gives it. */
const OWN_FIELDS: ReadonlySet<string> = new Set(["title", "status"]);
/** What Home keeps on a record it put in the trash. */
const HOME_FIELDS: ReadonlySet<string> = new Set([RESTORE_FIELD, DELETED_AT_FIELD]);

const reviseRecord: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  const item = itemIdOf(ctx);
  const { fields, expectUpdatedAt } = bodyOf<KnowledgeRecordReviseRequest>(ctx);
  const named = Object.entries(fields);
  return change(ctx, at, {
    target: targetOf(at, item),
    indexed: false,
    plan: async () => {
      const place = thereOf(ctx, at, "records", "a record");
      if (named.some(([name]) => HOME_FIELDS.has(name)) || fields["status"] === DELETED_STATUS) {
        throw refusal(400, "invalid", "not_a_field", "That is not a field a person sets.");
      }
      if (typeof fields["title"] === "string" ? fields["title"].trim() === "" : "title" in fields) {
        throw refusal(400, "invalid", "empty_text", "A record needs a title.");
      }
      const read = await callThredz(place.session, "GET", place.path);
      if (!read.ok) throw refusedBy(read, place.session);
      const record = oneOf(read.data, "record");
      if (record["status"] === DELETED_STATUS) throw itemNotFound();
      const updatedAt = stringField(record["updatedAt"]);
      if (updatedAt === null || Date.parse(updatedAt) !== Date.parse(expectUpdatedAt)) {
        throw moved("stale_version", "This record changed since you opened it.", { updatedAt });
      }
      const held = record["customFields"];
      const custom: Readonly<Record<string, unknown>> =
        typeof held === "object" && held !== null && !Array.isArray(held)
          ? (held as Record<string, unknown>)
          : {};
      // As Home shows it, names and all: a field can be hidden for its name alone.
      const shown = canonicalJson(
        versionedAnswer({ ...custom, ...record }, ctx.deps.harnessScrub(at.dir)),
      );
      for (const [name, value] of named) {
        const before = OWN_FIELDS.has(name) ? record[name] : own(custom, name);
        const mark = addedMark(String(value ?? ""), textOf(before), shown);
        if (mark !== undefined) {
          throw refusal(
            400,
            "invalid",
            "masked_text",
            `A field has a hidden part (${mark}) that what is stored does not. Saving it would lose what was hidden.`,
          );
        }
      }
      const top = named.filter(([name]) => OWN_FIELDS.has(name));
      const rest = named.filter(([name]) => !OWN_FIELDS.has(name));
      return async () => {
        const result = await callThredz(place.session, "PUT", place.path, {
          body: {
            ...Object.fromEntries(top),
            // Thredz replaces the whole map, so what was not named goes back as it was.
            ...(rest.length > 0
              ? { customFields: Object.fromEntries([...Object.entries(custom), ...rest]) }
              : {}),
          },
        });
        if (!landed(result, place.session)) {
          return unseen(ctx, at, [NOT_SEEN, ...(await digestsOf(at.dir, named))]);
        }
        const now = oneOf(result.data, "record");
        const stamp = stringField(now["updatedAt"]);
        return {
          effects: [DONE, await indexedAfter(ctx, at, place, now)],
          answer: { item, ...(stamp !== null ? { stamp } : {}) },
        };
      };
    },
  });
};

const own = (map: Readonly<Record<string, unknown>>, name: string): unknown =>
  Object.hasOwn(map, name) ? map[name] : undefined;

const textOf = (value: unknown): string =>
  typeof value === "string"
    ? value
    : value === undefined || value === null
      ? ""
      : canonicalJson(value);

/**
 * One effect for each field that may have been set: a keyed digest of its name and value, so
 * an observer can tell later and the receipt holds neither.
 */
async function digestsOf(
  dir: string,
  fields: readonly (readonly [string, unknown])[],
): Promise<readonly ReceiptEffect[]> {
  const key = await ensureDigestKey(dir);
  if (key.state !== "present") return [];
  return await Promise.all(
    fields.map(async ([name, value]) => ({
      kind: "field",
      status: "unknown" as const,
      observed: await fieldDigest(key.hmac, name, value),
    })),
  );
}

// ---------------------------------------------------------------------------
// What each key can do, and the setting
// ---------------------------------------------------------------------------

const KEY_FROM: Readonly<Record<string, string>> = {
  "harness-env": "The harness's .env",
  "spec-literal": "The spec",
};

/** What asking about one key answered, before it is said of the identities that use it. */
type Asked = {
  readonly can: ThredzProbe;
  readonly wiki: Pick<UpstreamResult, "status">;
  readonly admin: Pick<UpstreamResult, "status">;
};

async function askAbout({ session }: ThredzIdentity): Promise<Asked | undefined> {
  if (session === null) return undefined;
  const ask = (path: string) =>
    callThredz(session, "GET", path, { timeoutMs: PROBE_MS, maxBytes: PROBE_MAX_BYTES });
  const [wiki, admin] = await Promise.all([ask("/wiki/stats"), ask("/keys")]);
  const { failureClass } = wiki.ok ? { failureClass: undefined } : classifyThredzFailure(wiki);
  return {
    can: {
      reachable: wiki.status !== 0,
      accepted: failureClass !== "auth" && failureClass !== "billing",
      wiki: wiki.ok,
      admin: admin.ok,
    },
    wiki: { status: wiki.status },
    admin: { status: admin.status },
  };
}

/** What a key can do, said of one identity that uses it: its own setting is the one to change. */
function probeOf({ session }: ThredzIdentity, asked: Asked | undefined): ThredzProbe | undefined {
  if (session === null || asked === undefined) return undefined;
  const noWiki = redirectSentence(asked.wiki, session);
  const noAdmin = redirectSentence(asked.admin, session);
  return {
    ...asked.can,
    redirected: {
      ...(noWiki !== undefined ? { wiki: noWiki } : {}),
      ...(noAdmin !== undefined ? { admin: noAdmin } : {}),
    },
  };
}

/**
 * What each of these keys can do, in order. Roles often share the crew's key: each key is
 * asked about once, {@link PROBES_AT_ONCE} of them at a time.
 */
async function probesOf(
  identities: readonly ThredzIdentity[],
): Promise<readonly (ThredzProbe | undefined)[]> {
  const keyOf = ({ session }: ThredzIdentity): string =>
    session === null ? "" : `${session.baseUrl}\n${session.key}`;
  const distinct = [...new Map(identities.map((each) => [keyOf(each), each]))];
  const found = new Map<string, Asked | undefined>();
  const next = async (): Promise<void> => {
    for (let one = distinct.pop(); one !== undefined; one = distinct.pop()) {
      found.set(one[0], await askAbout(one[1]));
    }
  };
  await Promise.all(Array.from({ length: PROBES_AT_ONCE }, next));
  return identities.map((each) => probeOf(each, found.get(keyOf(each))));
}

const status: V1Handler = async (ctx) => {
  const at = knowledgeAt(ctx);
  const port = ctx.deps.thredz;
  const found =
    port === undefined
      ? ({ declared: false, note: "This Home can't reach Thredz." } as const)
      : thredzIdentities(port.contextOf(harnessOf(at)));
  const identities = found.declared ? found.identities : [];
  const leftOut = found.declared ? found.leftOut : 0;
  const probes = await probesOf(identities);
  const names = port?.names.state(harnessOf(at));
  const body: KnowledgeThredzStatus = {
    harness: at.entry.id,
    declared: found.declared,
    ...(found.declared ? {} : { note: found.note }),
    identities: identities.map(({ role, space, keySource, note }, i) => {
      const can = probes[i];
      const from = keySource === null ? undefined : KEY_FROM[keySource];
      const why = note ?? can?.redirected?.wiki;
      return {
        identity: role !== undefined ? `role:${role}` : "crew",
        ...(space !== undefined ? { space } : {}),
        ...(from !== undefined ? { source: from } : {}),
        reachable: can?.reachable === true,
        ...(why !== undefined ? { note: why } : {}),
        objects: capabilitiesOf(can),
      };
    }),
    ...(leftOut > 0 ? { leftOut } : {}),
    index: { enabled: port?.indexed() ?? false, ...(names ?? { state: "off" }) },
  };
  return { status: 200, body, scrubDir: at.dir };
};

const index: V1Handler = async (ctx) => {
  const port = portOf(ctx);
  const replay = await replayedCommand(ctx, { ledger: "workspace" });
  if (replay !== undefined) return acceptedAnswer(replay);
  const on = ctx.body["enabled"] === true;
  const submitted = await submitCommand<undefined>(ctx, {
    ledger: "workspace",
    effect: async () => {
      port.setIndexed(on);
      // Every harness's index holds these names or must not: each is looked at next.
      for (const { id } of ctx.deps.registry.list()) nudgeKnowledge(id);
      return {
        settle: {
          state: "succeeded",
          effects: [
            { kind: "setting", status: "done" },
            { kind: "index", status: "unknown", note: INDEX_PENDING },
          ],
        },
        value: undefined,
      };
    },
  });
  return acceptedAnswer(submitted);
};

/** One operation that changes an article wherever it is kept: here, or in Thredz. */
const whereKept =
  (here: V1Handler | undefined, there: V1Handler): V1Handler =>
  (ctx) =>
    (here === undefined || isThredzItem(ctx) ? there : here)(ctx);

/** The operations that reach Thredz, beside the local ones for an article kept here. */
export function thredzHandlers(
  here: Readonly<Record<string, V1Handler>>,
): Readonly<Record<string, V1Handler>> {
  return {
    "knowledge.wiki.revise": whereKept(here["knowledge.wiki.revise"], revise),
    "knowledge.wiki.archive": whereKept(here["knowledge.wiki.archive"], archive),
    "knowledge.wiki.rollback": whereKept(here["knowledge.wiki.rollback"], rollback),
    "knowledge.wiki.signals": whereKept(here["knowledge.wiki.signals"], signals),
    "knowledge.thredz.status": status,
    "knowledge.thredz.index": index,
    "knowledge.thredz.trash": trashing(false),
    "knowledge.thredz.untrash": trashing(true),
    "knowledge.thredz.save": save,
    "knowledge.records.revise": reviseRecord,
  };
}
