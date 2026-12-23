/**
 * `fakeThredz`: the Thredz REST API on loopback, attached through a harness's
 * `thredz.base_url` set to `${fake.url}/api`. It answers what a test registers
 * and 404s anything else the way the real API does. With `workspace` it also keeps
 * articles and records, and answers their routes from them.
 */
import { createHash } from "node:crypto";
import { maskBody, parseBody } from "./record";
import { type FakeService, jsonResponse, serveLoopback } from "./serve";

export type FakeThredzCall = {
  readonly method: string;
  /** The path with the `/api` prefix removed. */
  readonly path: string;
  readonly search: string;
  /** Whether each auth header was there. A recording never holds its value. */
  readonly authorization: "present" | "absent";
  readonly apiKeyHeader: "present" | "absent";
  /** The label a test gave the key that was used, by the key's digest; else `null`. */
  readonly keyLabel: string | null;
  readonly idempotencyKey: string | null;
  readonly body: unknown;
};

export type FakeThredzReply = {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
};
export type FakeThredzRoute = FakeThredzReply | ((call: FakeThredzCall) => FakeThredzReply);

export type FakeThredzOptions = {
  /** `"GET /wiki/stats"` → reply. These sit on top of the status defaults. */
  readonly routes?: Readonly<Record<string, FakeThredzRoute>>;
  /** Articles and records kept, read and changed as the real API does. */
  readonly workspace?: FakeThredzWorkspaceInput;
  /** Which key a call used, as `keyDigest(key)` → a label. A value is never recorded. */
  readonly keyLabels?: Readonly<Record<string, string>>;
};

/** An article as a test gives it: what it leaves out has the API's own default. */
export type FakeThredzArticleInput = {
  readonly slug: string;
  readonly title?: string;
  readonly body?: string;
  readonly tags?: readonly string[];
  readonly status?: string;
  /** The wiki space it is in. Absent: none. */
  readonly space?: string;
  readonly version?: number;
  readonly updatedAt?: string;
};

export type FakeThredzRecordInput = {
  readonly id: string;
  readonly title?: string;
  readonly status?: string | null;
  readonly customFields?: Readonly<Record<string, unknown>>;
  readonly updatedAt?: string;
};

export type FakeThredzWorkspaceInput = {
  readonly articles?: readonly FakeThredzArticleInput[];
  readonly records?: readonly FakeThredzRecordInput[];
  /** The spaces there are. An article's own space is one without being named here. */
  readonly spaces?: readonly string[];
};

/** An article the workspace holds. */
export type FakeThredzArticle = {
  readonly slug: string;
  readonly title: string;
  readonly body: string;
  readonly tags: readonly string[];
  readonly status: string;
  readonly visibility: string;
  readonly spaceSlug?: string;
  readonly version: number;
  readonly verified: boolean;
  readonly confidenceScore: number | null;
  readonly updatedAt: string;
  readonly deletedAt: string | null;
  /** Each version there was, oldest first, with the message it was written with. */
  readonly versions: readonly {
    readonly version: number;
    readonly title: string;
    readonly body: string;
    readonly tags: readonly string[];
    readonly editMessage: string | null;
  }[];
};

export type FakeThredz = FakeService & {
  /** `${url}/api`, the value for a harness's `thredz.base_url`. */
  readonly baseUrl: string;
  /** Register a reply, or take one away: the workspace answers again. */
  route(key: string, reply: FakeThredzRoute | undefined): void;
  calls(): readonly FakeThredzCall[];
  /** An article the workspace holds, one in its trash included. */
  article(slug: string, space?: string): FakeThredzArticle | undefined;
  record(id: string): Readonly<Record<string, unknown>> | undefined;
  /**
   * The next call that changes something lands, and its answer is lost on the way back: the
   * caller gets a gateway's 504.
   */
  loseNextAnswer(): void;
};

/** A key as `keyLabels` names it: its digest, so a test registers no value. */
export function keyDigest(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/** What the console's status probe asks for on every Thredz screen. */
const STATUS_DEFAULTS: Readonly<Record<string, FakeThredzReply>> = {
  "GET /wiki/stats": { status: 200, body: { articles: 0 } },
  "GET /keys": { status: 403, body: { message: "Admin permission required" } },
  "GET /listeners/usage": { status: 200, body: { used: 0, limit: 3, locked: false } },
};

const presence = (value: string | null): "present" | "absent" =>
  value === null ? "absent" : "present";

/** Start a fake Thredz. */
export function fakeThredz(opts: FakeThredzOptions = {}): FakeThredz {
  const routes = new Map<string, FakeThredzRoute>([
    ...Object.entries(STATUS_DEFAULTS),
    ...Object.entries(opts.routes ?? {}),
  ]);
  const calls: FakeThredzCall[] = [];
  const workspace = opts.workspace === undefined ? undefined : createWorkspace(opts.workspace);
  let loseNext = false;
  const notFound = (): Response => jsonResponse(404, { message: "Not found" });

  const server = serveLoopback(async (req) => {
    const url = new URL(req.url);
    if (url.pathname !== "/api" && !url.pathname.startsWith("/api/")) return notFound();
    const text = await req.text();
    const call: FakeThredzCall = {
      method: req.method,
      path: url.pathname.slice("/api".length),
      search: url.search,
      authorization: presence(req.headers.get("authorization")),
      apiKeyHeader: presence(req.headers.get("x-api-key")),
      keyLabel: opts.keyLabels?.[keyDigest(req.headers.get("x-api-key") ?? "")] ?? null,
      idempotencyKey: req.headers.get("idempotency-key"),
      body: maskBody(parseBody(req.headers.get("content-type"), text)),
    };
    calls.push(call);
    const handler = routes.get(`${req.method} ${call.path}`);
    // What is kept is what was sent; only the recording is masked.
    const sent = parseBody(req.headers.get("content-type"), text);
    const reply =
      typeof handler === "function"
        ? handler(call)
        : (handler ?? workspace?.answer(req.method, call.path, url.searchParams, sent));
    if (reply === undefined) return notFound();
    if (loseNext && req.method !== "GET") {
      loseNext = false;
      return jsonResponse(504, { message: "Gateway timeout" });
    }
    return jsonResponse(reply.status, reply.body, reply.headers);
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    port: server.port as number,
    baseUrl: `http://127.0.0.1:${server.port}/api`,
    route: (key, reply) => {
      if (reply === undefined) routes.delete(key);
      else routes.set(key, reply);
    },
    calls: () => [...calls],
    article: (slug, space) => workspace?.article(slug, space),
    record: (id) => workspace?.record(id),
    loseNextAnswer: () => {
      loseNext = true;
    },
    stop: async () => {
      await server.stop();
    },
  };
}

// ---------------------------------------------------------------------------
// The workspace
// ---------------------------------------------------------------------------

type Held = {
  readonly articles: readonly FakeThredzArticle[];
  readonly records: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
};

const FIRST = "2026-01-01T00:00:00.000Z";
const ok = (body: unknown, status = 200): FakeThredzReply => ({ status, body });
const refused = (status: number, code: string): FakeThredzReply => ({
  status,
  body: { error: code, code },
});
const text = (value: unknown, otherwise: string): string =>
  typeof value === "string" ? value : otherwise;
const strings = (value: unknown, otherwise: readonly string[]): readonly string[] =>
  Array.isArray(value) ? value.map(String) : otherwise;

function givenArticle(given: FakeThredzArticleInput): FakeThredzArticle {
  const { slug, title = slug, body = "", tags = [], space, version = 1 } = given;
  return {
    slug,
    title,
    body,
    tags,
    status: given.status ?? "published",
    visibility: "private",
    ...(space !== undefined ? { spaceSlug: space } : {}),
    version,
    verified: false,
    confidenceScore: null,
    updatedAt: given.updatedAt ?? FIRST,
    deletedAt: null,
    versions: Array.from({ length: version }, (_, n) => ({
      version: n + 1,
      title,
      body: n + 1 === version ? body : `${body} (v${n + 1})`,
      tags,
      editMessage: null,
    })),
  };
}

function createWorkspace(input: FakeThredzWorkspaceInput) {
  let held: Held = {
    articles: (input.articles ?? []).map(givenArticle),
    records: new Map(
      (input.records ?? []).map(
        ({ id, title = id, status = null, customFields = {}, updatedAt }) => [
          id,
          { _id: id, type: "note", title, status, customFields, updatedAt: updatedAt ?? FIRST },
        ],
      ),
    ),
  };
  const spaces = new Set([
    ...(input.spaces ?? []),
    ...held.articles.flatMap(({ spaceSlug }) => spaceSlug ?? []),
  ]);
  let stamps = 0;
  /** A new time for every change, so a stale read always shows. */
  const stamp = (): string => {
    stamps += 1;
    return new Date(Date.parse(FIRST) + stamps * 60_000).toISOString();
  };

  /** The article a name means: in the space asked for, else the only one by that name. */
  const find = (
    slug: string,
    space: string | null,
  ): FakeThredzArticle | "ambiguous" | undefined => {
    const named = held.articles.filter((each) => each.slug === slug);
    if (space !== null) return named.find((each) => each.spaceSlug === space);
    const live = named.filter((each) => each.deletedAt === null);
    return live.length > 1 ? "ambiguous" : (live[0] ?? named[0]);
  };
  const keep = (before: FakeThredzArticle, after: FakeThredzArticle): FakeThredzArticle => {
    held = { ...held, articles: held.articles.map((each) => (each === before ? after : each)) };
    return after;
  };
  const shown = ({ versions: _versions, ...article }: FakeThredzArticle) => article;

  const create = (
    sent: Readonly<Record<string, unknown>>,
    query: string | null,
  ): FakeThredzReply => {
    const slug = text(sent["slug"], "");
    const space = typeof sent["space"] === "string" ? sent["space"] : query;
    if (slug === "" || typeof sent["body"] !== "string") return refused(400, "invalid_article");
    if (space !== null && !spaces.has(space)) return refused(404, "wiki_space_not_found");
    if (held.articles.some((each) => each.slug === slug && (each.spaceSlug ?? null) === space)) {
      return refused(409, "slug_conflict");
    }
    const given = givenArticle({
      slug,
      title: text(sent["title"], slug),
      body: sent["body"],
      tags: strings(sent["tags"], []),
      status: text(sent["status"], "published"),
      ...(space !== null ? { space } : {}),
      updatedAt: stamp(),
    });
    const article: FakeThredzArticle = {
      ...given,
      visibility: text(sent["visibility"], "private"),
      versions: given.versions.map((each) => ({
        ...each,
        editMessage: text(sent["editMessage"], ""),
      })),
    };
    held = { ...held, articles: [...held.articles, article] };
    return ok(shown(article), 201);
  };

  const update = (
    article: FakeThredzArticle,
    sent: Readonly<Record<string, unknown>>,
  ): FakeThredzReply => {
    if (sent["version"] !== article.version) return refused(409, "stale_article_version");
    const title = text(sent["title"], article.title);
    const body = text(sent["body"], article.body);
    const tags = strings(sent["tags"], article.tags);
    const version = article.version + 1;
    const editMessage = typeof sent["editMessage"] === "string" ? sent["editMessage"] : null;
    return ok(
      shown(
        keep(article, {
          ...article,
          title,
          body,
          tags,
          status: text(sent["status"], article.status),
          version,
          updatedAt: stamp(),
          versions: [...article.versions, { version, title, body, tags, editMessage }],
        }),
      ),
    );
  };

  const wiki = (
    method: string,
    rest: readonly string[],
    query: URLSearchParams,
    sent: Readonly<Record<string, unknown>>,
  ): FakeThredzReply | undefined => {
    const space = query.get("space");
    const [slug, what, which] = rest;
    if (slug === undefined) {
      if (method === "POST") return create(sent, space);
      if (method !== "GET") return undefined;
      const limit = Number(query.get("limit") ?? 50);
      const from = Number(query.get("cursor") ?? 0);
      const rows = held.articles.filter(
        (each) => each.deletedAt === null && (space === null || each.spaceSlug === space),
      );
      const page = rows.slice(from, from + limit).map(shown);
      return ok({
        articles: page,
        cursor: from + limit < rows.length ? String(from + limit) : null,
        total: rows.length,
      });
    }
    const article = find(slug, space);
    if (article === "ambiguous") return refused(409, "ambiguous_article_slug");
    if (article === undefined) return refused(404, "article_not_found");
    if (what === "versions") {
      if (which === undefined) return ok({ versions: [...article.versions].reverse() });
      const older = article.versions.find((each) => String(each.version) === which);
      return older === undefined
        ? refused(404, "article_version_not_found")
        : ok({ ...shown(article), ...older });
    }
    if (method === "POST" && what === "restore") {
      if (article.deletedAt === null) return refused(400, "article_not_deleted");
      return ok(shown(keep(article, { ...article, deletedAt: null, updatedAt: stamp() })));
    }
    if (article.deletedAt !== null) return refused(404, "article_not_found");
    if (method === "GET") return ok(shown(article));
    if (method === "DELETE") {
      keep(article, { ...article, deletedAt: stamp() });
      return ok({ deleted: true });
    }
    if (method !== "PATCH") return undefined;
    if (what !== "signals") return update(article, sent);
    const { verified, confidenceScore } = sent;
    return ok(
      shown(
        keep(article, {
          ...article,
          verified: typeof verified === "boolean" ? verified : article.verified,
          confidenceScore:
            typeof confidenceScore === "number" ? confidenceScore : article.confidenceScore,
          updatedAt: stamp(),
        }),
      ),
    );
  };

  const records = (
    method: string,
    id: string | undefined,
    query: URLSearchParams,
    sent: Readonly<Record<string, unknown>>,
  ): FakeThredzReply | undefined => {
    if (id === undefined) {
      if (method !== "GET") return undefined;
      const limit = Number(query.get("limit") ?? 20);
      const page = Number(query.get("page") ?? 1);
      const rows = [...held.records.values()];
      return ok({
        records: rows.slice((page - 1) * limit, page * limit),
        pagination: { total: rows.length, page, limit, pages: Math.ceil(rows.length / limit) },
      });
    }
    const record = held.records.get(id);
    if (record === undefined) return { status: 404, body: { message: "Record not found" } };
    if (method === "GET") return ok(record);
    if (method !== "PUT") return undefined;
    const { _id: _, ...fields } = sent;
    const next = { ...record, ...fields, updatedAt: stamp() };
    held = { ...held, records: new Map(held.records).set(id, next) };
    return ok(next);
  };

  return {
    article: (slug: string, space?: string): FakeThredzArticle | undefined =>
      held.articles.find((each) => each.slug === slug && each.spaceSlug === space),
    record: (id: string) => held.records.get(id),
    answer(
      method: string,
      path: string,
      query: URLSearchParams,
      body: unknown,
    ): FakeThredzReply | undefined {
      const sent = (typeof body === "object" && body !== null ? body : {}) as Readonly<
        Record<string, unknown>
      >;
      const [, area, kind, ...rest] = path.split("/").map(decodeURIComponent);
      if (area === "wiki" && kind === "articles") return wiki(method, rest, query, sent);
      if (area === "records" && rest.length === 0) return records(method, kind, query, sent);
      return undefined;
    },
  };
}
