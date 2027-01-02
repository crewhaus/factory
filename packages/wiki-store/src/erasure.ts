/**
 * `@crewhaus/wiki-store/erasure`: removing articles for good, driven only by the erasure
 * door. Every other edit keeps the version it replaces; these two do not, so they act only on
 * a grant the door minted: one whose scope is this store's own root and spec, and that names
 * the slug or the sessions.
 *
 * - {@link erase} removes one article: its file, every kept version and its index entry.
 * - {@link eraseVersions} removes the versions written in the named sessions. An article
 *   whose current version goes rolls back to the newest version left, or goes with it.
 *
 * A version can say that a conversation wrote it and not which (`writerLost`, or a `createdBy`
 * whose id is no session's). With `unnamed` it counts as written in one of the named sessions: a
 * copy of a state directory leaves it out. Without, it is nobody's: an erasure takes only what is
 * known to be one's, and names the article.
 *
 * {@link wikiConversations} says which conversations wrote a wiki, and removes nothing.
 * {@link renewIndex} brings `index.json` up to the articles that are there.
 *
 * The two purges hold the store's lock, resolve every path inside the store before anything is
 * unlinked, rebuild `index.json` from the articles left, and find nothing on a re-run.
 */
import {
  type Stats,
  lstatSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { SESSION_ID_RE } from "@crewhaus/control-contract";
import { type ErasureGrant, erasureTargets } from "@crewhaus/control-contract/knowledge";
import { openForReadSync, resolveContained, writeFileSafe } from "@crewhaus/tool-safety/fs";
import {
  ARTICLE_MAX_BYTES,
  INDEX_MAX_BYTES,
  type WikiArticle,
  WikiStoreError,
  extractWikilinks,
  isWikiSlug,
  parseArticle,
  withLock,
} from "./index";

/** The store a purge acts on. */
export type WikiErasureAt = { readonly rootDir: string; readonly specName: string };

export type WikiErasure = {
  /** Articles removed. */
  readonly articles: number;
  /** Versions removed, an article's current one included. */
  readonly versions: number;
  /** Articles whose current version is an earlier one now. */
  readonly rolledBack: number;
};

const NOTHING: WikiErasure = { articles: 0, versions: 0, rolledBack: 0 };
const SPEC_NAME_RE = /^[a-zA-Z0-9_\-.]+$/;
const VERSION_FILE_RE = /^([1-9]\d*)\.md$/;

function sameDir(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

function targetsOf(at: WikiErasureAt, grant: ErasureGrant): ReadonlySet<string> {
  if (!SPEC_NAME_RE.test(at.specName) || /^\.+$/.test(at.specName)) {
    throw new WikiStoreError(`invalid specName "${at.specName}"`);
  }
  const root = resolve(at.rootDir);
  const targets = erasureTargets(grant, {
    store: "wiki",
    spec: at.specName,
    sameRoot: (given) => sameDir(given, root),
  });
  if (targets === undefined) {
    throw new WikiStoreError(
      `this erasure does not cover the ${at.specName} wiki in ${at.rootDir}`,
    );
  }
  return targets;
}

/** The store's files, contained. */
function filesOf(at: WikiErasureAt) {
  const storeDir = resolve(at.rootDir, at.specName);

  /** What is at `rel`, inside the store; `undefined` when nothing is. */
  function found(rel: string): { readonly real: string; readonly stats: Stats } | undefined {
    const at = resolveContained(storeDir, rel, { followLeaf: false });
    if (!at.ok) {
      if (at.code === "not-found") return undefined;
      throw new WikiStoreError(`refusing to erase ${rel} in the wiki store: ${at.reason}`);
    }
    try {
      return { real: at.real, stats: lstatSync(at.real) };
    } catch (err) {
      if ((err as { code?: unknown }).code === "ENOENT") return undefined;
      throw err;
    }
  }

  /** Remove a file, or a link at its name; a directory there is refused. */
  function removeFile(rel: string): boolean {
    const at = found(rel);
    if (at === undefined) return false;
    if (at.stats.isDirectory()) {
      throw new WikiStoreError(`refusing to erase ${rel} in the wiki store: it is a directory`);
    }
    unlinkSync(at.real);
    return true;
  }

  /** A directory that is really one, or `undefined` when nothing is there. */
  function directory(rel: string): string | undefined {
    const at = found(rel);
    if (at === undefined) return undefined;
    if (!at.stats.isDirectory()) {
      throw new WikiStoreError(`refusing to erase ${rel} in the wiki store: not a directory`);
    }
    return at.real;
  }

  /** The files in a store directory; none when it is not there. */
  function names(rel: string, folders = false): string[] {
    const dir = directory(rel);
    if (dir === undefined) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => (folders ? entry.isDirectory() : entry.isFile()))
      .map((entry) => entry.name)
      .sort();
  }

  /** The folders in one. */
  const dirs = (rel: string): string[] => names(rel, true);

  function removeDir(rel: string): void {
    const dir = directory(rel);
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }

  function read(rel: string): string | undefined {
    const got = openForReadSync(storeDir, rel, {
      maxBytes: ARTICLE_MAX_BYTES,
      followLeafSymlink: false,
    });
    if (!got.ok) {
      if (got.code === "not-found") return undefined;
      throw new WikiStoreError(`refusing to read ${rel} in the wiki store: ${got.reason}`);
    }
    return got.truncated ? undefined : got.text;
  }

  function write(rel: string, text: string): void {
    const written = writeFileSafe(storeDir, rel, text, { overwrite: true, mode: 0o600 });
    if (!written.ok) {
      throw new WikiStoreError(`refusing to write ${rel} in the wiki store: ${written.reason}`);
    }
  }

  /** Remove a directory that holds nothing any more. */
  function removeEmptyDir(rel: string): void {
    const dir = directory(rel);
    if (dir === undefined) return;
    try {
      rmdirSync(dir);
    } catch {
      // Something is still in it.
    }
  }

  return { storeDir, found, removeFile, removeDir, removeEmptyDir, names, dirs, read, write };
}

type Files = ReturnType<typeof filesOf>;

const articleRel = (slug: string): string => join("articles", `${slug}.md`);
const versionsRel = (slug: string): string => join("versions", slug);

function slugsIn(files: Files): string[] {
  return files
    .names("articles")
    .filter((name) => name.endsWith(".md") && isWikiSlug(name.slice(0, -3)))
    .map((name) => name.slice(0, -3));
}

function tryParse(text: string | undefined): WikiArticle | undefined {
  if (text === undefined) return undefined;
  try {
    return parseArticle(text);
  } catch {
    return undefined;
  }
}

/** Whether a version says that a conversation wrote it, and not which one. */
const isUnnamed = ({ createdBy, writerLost }: WikiArticle): boolean =>
  createdBy === undefined ? writerLost === true : !SESSION_ID_RE.test(createdBy.sessionId);

/** Whether a version was written in one of `sessions`; with `unnamed`, or nobody can say which. */
const writtenIn =
  (sessions: ReadonlySet<string>, { unnamed }: { readonly unnamed: boolean }) =>
  (article: WikiArticle): boolean =>
    isUnnamed(article) ? unnamed : sessions.has(article.createdBy?.sessionId ?? "");

/** What `index.json` says of the articles that are there. */
function indexOf(files: Files): { readonly version: 1; readonly articles: object } {
  const articles: Record<string, unknown> = {};
  for (const slug of slugsIn(files)) {
    const article = tryParse(files.read(articleRel(slug)));
    if (article === undefined) continue;
    articles[slug] = {
      title: article.title,
      tags: [...article.tags],
      confidence: article.confidence,
      verified: article.verified,
      version: article.version,
      updatedAt: article.updatedAt,
      links: extractWikilinks(article.body, article.slug),
      status: article.status,
    };
  }
  return { version: 1, articles };
}

/** Write `index.json` from the articles that are left, replacing a link planted at its name. */
function rebuildIndex(files: Files): void {
  const index = join(files.storeDir, "index.json");
  try {
    if (lstatSync(index).isSymbolicLink()) unlinkSync(index);
  } catch {
    // Nothing there yet.
  }
  files.write("index.json", `${JSON.stringify(indexOf(files), null, 2)}\n`);
}

function locked<T>(files: Files, fn: () => T): Promise<T> {
  return withLock(join(files.storeDir, ".lock"), async () => fn());
}

/** Whether the store has anything of this article: its file, a version, or an index entry. */
function holds(files: Files, slug: string): boolean {
  if ([articleRel(slug), versionsRel(slug)].some((rel) => files.found(rel) !== undefined)) {
    return true;
  }
  if (files.found("index.json")?.stats.isFile() !== true) return false;
  return files.read("index.json")?.includes(`"${slug}"`) === true;
}

/** Remove one article, its kept versions and its index entry. */
export async function erase(
  at: WikiErasureAt,
  slug: string,
  grant: ErasureGrant,
): Promise<WikiErasure> {
  const targets = targetsOf(at, grant);
  if (!isWikiSlug(slug) || !targets.has(slug)) {
    throw new WikiStoreError("this erasure does not name the article it was given");
  }
  const files = filesOf(at);
  if (!holds(files, slug)) return NOTHING;
  return locked(files, () => {
    const kept = files.names(versionsRel(slug)).filter((name) => VERSION_FILE_RE.test(name));
    files.removeDir(versionsRel(slug));
    const gone = files.removeFile(articleRel(slug));
    rebuildIndex(files);
    return { articles: gone ? 1 : 0, versions: kept.length + (gone ? 1 : 0), rolledBack: 0 };
  });
}

/**
 * Remove the versions written in these sessions, and with `unnamed` those nobody can say the
 * conversation of, rolling an article back where it must be.
 */
export async function eraseVersions(
  at: WikiErasureAt,
  opts: { readonly sessions: readonly string[]; readonly unnamed: boolean },
  grant: ErasureGrant,
): Promise<WikiErasure> {
  const targets = targetsOf(at, grant);
  for (const session of opts.sessions) {
    if (!targets.has(session)) {
      throw new WikiStoreError("this erasure does not name every conversation it was given");
    }
  }
  const files = filesOf(at);
  const isTheirs = writtenIn(new Set(opts.sessions), opts);
  const written = (article: WikiArticle | undefined): boolean =>
    article !== undefined && isTheirs(article);
  if (versionsWrittenIn(at, opts.sessions, opts).length === 0) return NOTHING;
  return locked(files, () => {
    let articles = 0;
    let versions = 0;
    let rolledBack = 0;
    for (const slug of slugsIn(files)) {
      const dir = versionsRel(slug);
      const left: number[] = [];
      let removed = 0;
      for (const name of files.names(dir)) {
        const n = Number(VERSION_FILE_RE.exec(name)?.[1]);
        if (!Number.isSafeInteger(n)) continue;
        if (written(tryParse(files.read(join(dir, name))))) {
          if (files.removeFile(join(dir, name))) removed += 1;
        } else {
          left.push(n);
        }
      }
      if (written(tryParse(files.read(articleRel(slug))))) {
        removed += 1;
        const newest = left.length > 0 ? Math.max(...left) : undefined;
        const text = newest !== undefined ? files.read(join(dir, `${newest}.md`)) : undefined;
        if (text !== undefined && newest !== undefined) {
          files.write(articleRel(slug), text);
          files.removeFile(join(dir, `${newest}.md`));
          rolledBack += 1;
        } else {
          files.removeFile(articleRel(slug));
          articles += 1;
        }
      }
      versions += removed;
      if (removed > 0) files.removeEmptyDir(dir);
    }
    rebuildIndex(files);
    return { articles, versions, rolledBack };
  });
}

/**
 * Every version written in these sessions, the current ones included, and with `unnamed` those
 * nobody can say the conversation of. Reads only.
 */
export function versionsWrittenIn(
  at: WikiErasureAt,
  sessions: readonly string[],
  options: { readonly unnamed: boolean },
): readonly { readonly slug: string; readonly version: number; readonly current: boolean }[] {
  const isTheirs = writtenIn(new Set(sessions), options);
  const files = filesOf(at);
  const out: { slug: string; version: number; current: boolean }[] = [];
  const note = (slug: string, text: string | undefined, current: boolean): void => {
    const article = tryParse(text);
    if (article === undefined || !isTheirs(article)) return;
    out.push({ slug, version: article.version, current });
  };
  for (const slug of slugsIn(files)) {
    note(slug, files.read(articleRel(slug)), true);
    const dir = versionsRel(slug);
    for (const name of files.names(dir)) {
      if (VERSION_FILE_RE.test(name)) note(slug, files.read(join(dir, name)), false);
    }
  }
  return out;
}

/** What `index.json` holds: `"absent"`, or `undefined` for what is no index of any wiki. */
function indexIn(files: Files): object | "absent" | undefined {
  if (files.found("index.json") === undefined) return "absent";
  const got = openForReadSync(files.storeDir, "index.json", {
    maxBytes: INDEX_MAX_BYTES,
    followLeafSymlink: false,
  });
  if (!got.ok || got.truncated) return undefined;
  try {
    const index = JSON.parse(got.text) as Record<string, unknown>;
    const { version, articles } = index;
    if (version !== 1 || typeof articles !== "object" || articles === null) return undefined;
    return Object.keys(articles).every(isWikiSlug) ? index : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Write `index.json` again where it says anything else than the articles that are there do, as
 * the store does before it goes by one: an article a person removed by hand is still in it. One
 * that is right keeps its bytes. Answers whether it was written.
 *
 * First consumer: the erasure door's filter for a copy of a state directory.
 */
export function renewIndex(at: WikiErasureAt): Promise<boolean> {
  const files = filesOf(at);
  const held = indexIn(files);
  if (held === "absent" || isDeepStrictEqual(held, indexOf(files))) return Promise.resolve(false);
  return locked(files, () => {
    rebuildIndex(files);
    return true;
  });
}

/** The conversations a wiki's versions name, and what of it says nothing that can be read. */
export type WikiConversations = {
  /** Every conversation that wrote a version, current ones included, sorted. */
  readonly sessions: readonly string[];
  /** The articles with a version that says a conversation wrote it and not which, by slug, sorted. */
  readonly unnamed: readonly string[];
  /**
   * How many articles and versions are there and can't be told apart by who wrote them: one
   * that does not parse or is too large. An `index.json` that is no index is one too; one of
   * articles that are gone is not, since the store builds it again ({@link renewIndex}).
   */
  readonly unread: number;
  /** The folders of versions with no article, by name, sorted: nobody asks who wrote those. */
  readonly orphans: readonly string[];
};

/**
 * Which conversations wrote this wiki. Reads only, and throws what a file it may not open
 * throws. A link in the store's folders is not followed and not counted here.
 *
 * First consumers: the erasure door's filter for a copy of a state directory, which leaves out
 * what any conversation wrote when it can't be told which of them used a person's profile, and
 * the door itself, which names the articles nobody can say the writer of.
 */
export function wikiConversations(at: WikiErasureAt): WikiConversations {
  const files = filesOf(at);
  const sessions = new Set<string>();
  const unnamed = new Set<string>();
  let unread = 0;
  const note = (slug: string, rel: string): void => {
    const article = tryParse(files.read(rel));
    if (article === undefined) unread += 1;
    else if (isUnnamed(article)) unnamed.add(slug);
    else if (article.createdBy !== undefined) sessions.add(article.createdBy.sessionId);
  };
  const slugs = slugsIn(files);
  for (const slug of slugs) {
    note(slug, articleRel(slug));
    const dir = versionsRel(slug);
    for (const name of files.names(dir)) {
      if (VERSION_FILE_RE.test(name)) note(slug, join(dir, name));
    }
  }
  const known = new Set(slugs);
  const orphans = files.dirs("versions").filter((name) => !known.has(name));
  if (indexIn(files) === undefined) unread += 1;
  return { sessions: [...sessions].sort(), unnamed: [...unnamed].sort(), unread, orphans };
}
