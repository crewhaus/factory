/**
 * One article or record kept in a harness's Thredz workspace, by its item id: which key and
 * space the id names, and reading it as Thredz has it now.
 *
 * First consumers: the knowledge writes that reach Thredz, and Home's observer of those whose
 * outcome nobody saw.
 */
import { canonicalJson } from "@crewhaus/control-contract";
import { type KnowledgeIdParts, formatKnowledgeId } from "@crewhaus/control-contract/knowledge";
import { keyedDigest } from "@crewhaus/control-records";
import {
  type SessionContext,
  type ThredzIdentity,
  type ThredzSession,
  type ThredzWhich,
  type UpstreamResult,
  asRecord,
  callThredz,
  resolveThredzIdentity,
  stringField,
} from "./thredz";

/** `c[.<space>]` for the crew's own key, `r.<role>[.<space>]` for a role's. */
const PARTITION_RE = /^(?:c|r\.([A-Za-z0-9_-]{1,64}))(?:\.([A-Za-z0-9_-]{1,64}))?$/;

/** Whether an item id names something kept in Thredz, and with which key and space. */
export function thredzWhichOf(parts: KnowledgeIdParts): ThredzWhich | undefined {
  const match = PARTITION_RE.exec(parts.partition ?? "");
  if (match === null) return undefined;
  const [, role, space] = match;
  return { ...(role !== undefined ? { role } : {}), space: space ?? null };
}

/** The item id of an article or record kept in Thredz. */
export function thredzItemId(
  store: "wiki" | "records",
  { role, space }: ThredzWhich,
  localId: string,
): string | undefined {
  const who = role !== undefined ? `r.${role}` : "c";
  const partition = typeof space === "string" ? `${who}.${space}` : who;
  return formatKnowledgeId({ store, spec: "-", partition, localId });
}

/** One thing in Thredz: the key that reaches it, its address, and the space it is in. */
export type ThredzPlace = {
  readonly session: ThredzSession;
  readonly store: "wiki" | "records";
  readonly id: string;
  readonly space?: string;
  readonly path: string;
  /** An article is selected, and stays, in its space by this. A record has none. */
  readonly query: Readonly<Record<string, string>>;
};

export function placeIn(
  identity: ThredzIdentity & { readonly session: ThredzSession },
  store: "wiki" | "records",
  id: string,
): ThredzPlace {
  const space = store === "wiki" ? identity.space : undefined;
  return {
    session: identity.session,
    store,
    id,
    ...(space !== undefined ? { space } : {}),
    path: `${store === "wiki" ? "/wiki/articles" : "/records"}/${encodeURIComponent(id)}`,
    query: space !== undefined ? { space } : {},
  };
}

/** Why there is no session: the identity's own reason, or that the harness has no such identity. */
export const keylessNote = (identity: ThredzIdentity | undefined): string =>
  identity?.note ?? "This harness doesn't use Thredz, or its spec can't be read.";

/** The place an item id names, or in a sentence why the harness has no key for it. */
export function placeOf(
  ctx: SessionContext,
  parts: KnowledgeIdParts,
): ThredzPlace | "no-such-item" | { readonly keyless: string } {
  const which = thredzWhichOf(parts);
  if (which === undefined || (parts.store !== "wiki" && parts.store !== "records")) {
    return "no-such-item";
  }
  const identity = resolveThredzIdentity(ctx, which);
  if (identity === undefined) return "no-such-item";
  if (identity.session === null) return { keyless: keylessNote(identity) };
  return placeIn({ ...identity, session: identity.session }, parts.store, parts.localId);
}

export type ThredzArticle = {
  readonly title: string;
  readonly body: string;
  readonly tags: readonly string[];
  readonly version: number;
  readonly status: string | null;
  readonly verified: boolean;
  readonly confidence: number | null;
  readonly raw: Readonly<Record<string, unknown>>;
};

/** An answer's one object: some routes wrap it in its name. */
export function oneOf(data: unknown, name: string): Readonly<Record<string, unknown>> {
  const body = asRecord(data);
  const inner = asRecord(body[name]);
  return Object.keys(inner).length > 0 ? inner : body;
}

export function articleIn(data: unknown): ThredzArticle | undefined {
  const raw = oneOf(data, "article");
  const version = raw["version"];
  if (typeof version !== "number") return undefined;
  return {
    title: stringField(raw["title"]) ?? "",
    body: stringField(raw["body"]) ?? "",
    tags: Array.isArray(raw["tags"])
      ? raw["tags"].filter((tag): tag is string => typeof tag === "string")
      : [],
    version,
    status: stringField(raw["status"]),
    verified: raw["verified"] === true,
    confidence: typeof raw["confidenceScore"] === "number" ? raw["confidenceScore"] : null,
    raw,
  };
}

/** The label of one record field's digest on a receipt. Stored digests join forever: a pin. */
const FIELD_LABEL = "thredz-record-field";

/** What stands on a receipt for one field a write may have set, and the value it was given. */
export function fieldDigest(key: CryptoKey, name: string, value: unknown): Promise<string> {
  return keyedDigest(key, FIELD_LABEL, [name, canonicalJson(value)]);
}

/** Whether an article is in this space, named by its short name or its id, or in none. */
function isIn(article: Readonly<Record<string, unknown>>, space: string | undefined): boolean {
  if (article["visibility"] === "public") return false;
  const names = [stringField(article["spaceSlug"]), stringField(article["spaceId"])];
  return space === undefined ? names.every((name) => name === null) : names.includes(space);
}

/**
 * An article as Thredz has it now. Without a space, Thredz may answer with another space's
 * article, or with one of its own public pages, by the same name: neither is this one.
 */
export async function readArticle(
  place: ThredzPlace,
): Promise<{ readonly article: ThredzArticle | undefined } | { readonly refused: UpstreamResult }> {
  const result = await callThredz(place.session, "GET", place.path, { query: place.query });
  if (result.status === 404) return { article: undefined };
  if (!result.ok) return { refused: result };
  const article = articleIn(result.data);
  return { article: article !== undefined && isIn(article.raw, place.space) ? article : undefined };
}
