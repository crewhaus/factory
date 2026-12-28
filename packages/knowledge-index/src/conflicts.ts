/**
 * Where two things a harness knows disagree about the same named subject (#520;
 * `crewhaus/docs` `module-briefs/335-knowledge-index.md`). A rule, not a judgement: no model
 * is asked, and the same stores always answer the same conflicts.
 *
 * The subject is named by whoever wrote the item, with a `key:<name>` tag, and by nothing
 * else: an untagged item is never compared, and no subject is guessed from words. Facts of one
 * spec are compared with each other, so are its articles, and so are project sources, which
 * carry the same tag at the start of a line. Two statements under one key conflict when they
 * say different things (`normalizeFactText`: case, spacing and punctuation alone are no
 * difference) and come from different places.
 *
 * Left out: personal data and whatever was captured in a conversation that used a person's
 * profile, customers' and sessions' memory, proposals, working memory, anything that holds
 * what looks like a credential, and the articles of a harness that keeps its wiki elsewhere.
 *
 * A {@link Conflict} names its sides by ref and holds no text and no key. Its `rev` is a
 * digest of every statement under the key (its ref, and its version or date), so it moves
 * when one of them does and at no other time: not when a store is compacted, the index is
 * rebuilt or the harness's digest key changes.
 */
import { createHash } from "node:crypto";
import { canonicalJson } from "@crewhaus/control-contract";
import { formatKnowledgeId } from "@crewhaus/control-contract/knowledge";
import { normalizeFactText } from "@crewhaus/dream-engine";
import type { MemoryEntry } from "@crewhaus/memory-store";
import { factsAdapter, loadSpecFacts, specStores } from "./adapters/facts";
import { wikiAdapter } from "./adapters/wiki";
import type { HarnessRead } from "./context";
import { maskedBody, previewOf } from "./text";

/** At most this many conflicts are answered for one harness, the newest first. */
export const CONFLICTS_MAX = 100;

export type ConflictKind = "fact" | "wiki" | "source";

/** One side of a conflict: what says it, never what it says. */
export type ConflictSide = {
  readonly ref: string;
  /** An article's version. */
  readonly version?: number;
  /** When it was first written, or when a source happened. */
  readonly at?: string;
  /** The line of a project source that says it, from 1. */
  readonly line?: number;
};

export type Conflict = {
  readonly kind: ConflictKind;
  /** The older of the two. */
  readonly a: ConflictSide;
  /** The newest that says something else. */
  readonly b: ConflictSide;
  /** How many more statements there are under the key. */
  readonly others: number;
  /** 16 hex characters over every statement under the key. */
  readonly rev: string;
};

/** A project source as the register keeps it: only one that says when it happened counts. */
export type ConflictSource = {
  /** `src_…`. */
  readonly id: string;
  readonly happenedAt: string;
  /** Its text, in contiguous pieces, each with the check's verdict on it. */
  readonly chunks: readonly { readonly text: string; readonly verdict: string }[];
};

export type ConflictOptions = {
  /** The project sources kept here. Absent: none is compared. */
  readonly sources?: () => Iterable<ConflictSource>;
  /** Whether this harness's own wiki is the one it reads. Otherwise no article is compared. */
  readonly localWiki: boolean;
};

/** A conflict with what it is about: for one reader who may read content, never kept. */
export type ConflictText = {
  readonly conflict: Conflict;
  /** The names of the keys it is under. */
  readonly about: readonly string[];
  /** What each side says, masked and cut to a preview. */
  readonly a: string;
  readonly b: string;
};

/** One thing said under a key. */
export type Statement = {
  readonly side: ConflictSide;
  /** Its words, whole: for a writer that replaces one by another. */
  readonly text: string;
  /** Its words with case, spacing and punctuation set aside. */
  readonly value: string;
  /** Where it came from: two statements of one source are no conflict. */
  readonly from: string;
  /** What the revision counts it as. */
  readonly state: string;
  readonly time: number;
};

/** A conflict with the two statements it is between, whole. */
export type FoundConflict = {
  readonly conflict: Conflict;
  readonly about: readonly string[];
  readonly a: Statement;
  readonly b: Statement;
};

const KEY_PREFIX = "key:";
const KEY_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** A statement in a source is one line of at most this many characters. */
const SOURCE_LINE_MAX = 200;

const nameOf = (text: string): string | undefined => {
  const name = text.normalize("NFKC").toLowerCase();
  return KEY_NAME_RE.test(name) ? name : undefined;
};

/** The subject a tag names, or `undefined` for any other tag. */
export function conflictKeyOf(tag: string): string | undefined {
  const text = tag.normalize("NFKC").toLowerCase();
  return text.startsWith(KEY_PREFIX) ? nameOf(text.slice(KEY_PREFIX.length)) : undefined;
}

function keysOf(tags: readonly string[]): string[] {
  return [...new Set(tags.flatMap((tag) => conflictKeyOf(tag) ?? []))];
}

const timeOf = (iso: string | undefined): number => {
  const at = iso === undefined ? Number.NaN : Date.parse(iso);
  return Number.isNaN(at) ? 0 : at;
};

/** Every statement of one kind and place, by the key it is under. */
type ByKey = Map<string, Statement[]>;

function add(to: ByKey, keys: readonly string[], statement: Statement): void {
  for (const key of keys) {
    const list = to.get(key);
    if (list === undefined) to.set(key, [statement]);
    else list.push(statement);
  }
}

/** Words that can be shown and compared as they are: the masker finds nothing in them. */
const isOpenText = (text: string): boolean => maskedBody(text) === text;

function factSource(entry: MemoryEntry, ref: string): string {
  const { origin, sessionId } = entry.provenance ?? {};
  if (origin !== undefined) {
    return canonicalJson(["sync", origin.harness, origin.fact ?? origin.contentHash]);
  }
  return sessionId !== undefined ? canonicalJson(["session", sessionId]) : ref;
}

/** Each spec's live facts under a key, spec by spec. A spec that cannot be read is left out. */
async function factGroups(read: HarnessRead): Promise<ByKey[]> {
  const out: ByKey[] = [];
  const now = read.now().getTime();
  const touched = read.touchedSessions();
  for (const at of specStores(read)) {
    if (at.root.partition !== undefined) continue;
    let facts: Awaited<ReturnType<typeof loadSpecFacts>>;
    try {
      facts = await loadSpecFacts(at);
    } catch {
      read.note("unreadable", "facts", "A file here could not be read, so it is left out.");
      continue;
    }
    const group: ByKey = new Map();
    for (const { entry, status } of facts.live) {
      const keys = keysOf(entry.tags);
      const session = entry.provenance?.sessionId;
      if (
        keys.length === 0 ||
        status !== "live" ||
        (entry.expiresAt !== undefined && entry.expiresAt <= now) ||
        facts.personal.has(entry.id) ||
        (session !== undefined && touched.has(session)) ||
        !isOpenText(entry.text)
      ) {
        continue;
      }
      const id = formatKnowledgeId({ store: "facts", spec: at.spec, localId: entry.id });
      if (id === undefined) continue;
      const ref = `${read.hrn}/knowledge/${id}`;
      add(group, keys, {
        side: { ref, at: entry.createdAt },
        text: entry.text,
        value: normalizeFactText(entry.text),
        from: factSource(entry, ref),
        // A fact's words never change under its id.
        state: "live",
        time: timeOf(entry.createdAt),
      });
    }
    out.push(group);
  }
  return out;
}

/** Each spec's published articles under a key, at the version they are at. */
async function articleGroups(read: HarnessRead): Promise<ByKey[]> {
  const bySpec = new Map<string, ByKey>();
  for (const { item, body } of await wikiAdapter.list(read)) {
    const { spec, partition } = item.ref;
    const keys = keysOf(item.tags);
    if (
      keys.length === 0 ||
      body === undefined ||
      partition !== undefined ||
      spec === undefined ||
      spec === "-" ||
      item.status !== "published" ||
      item.category === "person" ||
      typeof item.version !== "number" ||
      !isOpenText(body)
    ) {
      continue;
    }
    const ref = `${read.hrn}/knowledge/${item.id}`;
    let group = bySpec.get(spec);
    if (group === undefined) {
      group = new Map();
      bySpec.set(spec, group);
    }
    add(group, keys, {
      side: {
        ref,
        version: item.version,
        ...(item.createdAt !== undefined ? { at: item.createdAt } : {}),
      },
      text: body,
      value: normalizeFactText(body),
      from: ref,
      state: String(item.version),
      // When it was first written, which no later check or mark of it moves: which of two
      // articles is the first never changes while neither has a new version.
      time: timeOf(item.createdAt),
    });
  }
  return [...bySpec.values()];
}

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const STATEMENT_RE = /^[ \t]{0,16}(?:(?:[-*+]|\d{1,9}[.)])[ \t]{1,16})?key:(\S{1,64})[ \t](.*)$/i;

/** One line of a source that names a key and says something about it. */
type SourceLine = { readonly key: string; readonly line: number; readonly text: string };

/**
 * The statements in a source: a line that starts, after a list marker, with `key:<name>` and a
 * space, outside a code fence, every piece it lies in checked clean.
 */
export function sourceStatements(chunks: ConflictSource["chunks"]): readonly SourceLine[] {
  const out: SourceLine[] = [];
  let pending = "";
  let clean = true;
  let number = 0;
  let fence: string | undefined;
  const end = (): void => {
    number += 1;
    const line = pending.replace(/\r$/, "");
    const open = FENCE_RE.exec(line)?.[1];
    if (fence !== undefined) {
      const closes =
        open !== undefined &&
        open[0] === fence[0] &&
        open.length >= fence.length &&
        line.trim() === open;
      if (closes) fence = undefined;
    } else if (open !== undefined) fence = open;
    else if (clean) {
      const found = STATEMENT_RE.exec(line);
      const key = found?.[1] === undefined ? undefined : nameOf(found[1]);
      const text = (found?.[2] ?? "").trim();
      if (key !== undefined && text !== "" && [...text].length <= SOURCE_LINE_MAX) {
        out.push({ key, line: number, text });
      }
    }
    pending = "";
    clean = true;
  };
  for (const chunk of chunks) {
    const lines = chunk.text.split("\n");
    for (const [i, part] of lines.entries()) {
      if (i > 0) end();
      if (part !== "" && chunk.verdict !== "clean") clean = false;
      // A longer line is no statement: enough of it is kept to say so.
      if (pending.length <= 4 * SOURCE_LINE_MAX) pending += part;
    }
  }
  if (pending !== "") end();
  return out;
}

function sourceGroup(read: HarnessRead, sources: Iterable<ConflictSource>): ByKey {
  const group: ByKey = new Map();
  for (const source of sources) {
    const time = Date.parse(source.happenedAt);
    if (Number.isNaN(time)) continue;
    const ref = `${read.hrn}/source/${source.id}`;
    for (const { key, line, text } of sourceStatements(source.chunks)) {
      if (!isOpenText(text)) continue;
      add(group, [key], {
        side: { ref, at: source.happenedAt, line },
        text,
        value: normalizeFactText(text),
        from: ref,
        state: source.happenedAt,
        time,
      });
    }
  }
  return group;
}

/** The revision rule the inbox uses: ids with their states, sorted, as canonical JSON. */
function revOf(statements: readonly Statement[]): string {
  const parts = statements
    .map(({ side, state }) => ({ id: side.ref, state }))
    .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : x.state < y.state ? -1 : 1));
  return createHash("sha256").update(canonicalJson(parts), "utf8").digest("hex").slice(0, 16);
}

/** How many of the statements looked at so far say this, come from there, and do both. */
class Tally {
  private total = 0;
  private readonly seen = new Map<string, number>();

  private static keysOf({ value, from }: Statement): readonly [string, string, string] {
    return [`v${value}`, `f${from}`, `b${canonicalJson([value, from])}`];
  }

  add(statement: Statement): void {
    this.total += 1;
    for (const key of Tally.keysOf(statement)) this.seen.set(key, (this.seen.get(key) ?? 0) + 1);
  }

  /** Whether one of them says something else than `statement` and comes from elsewhere. */
  contradicts(statement: Statement): boolean {
    const [same, beside, both] = Tally.keysOf(statement).map((key) => this.seen.get(key) ?? 0);
    return this.total - (same ?? 0) - (beside ?? 0) + (both ?? 0) > 0;
  }
}

/**
 * The one conflict under a key, if there is any: the oldest statement that a later one
 * contradicts, and the newest that contradicts it. Two sources of one date have no later one.
 * Each statement is looked at a fixed number of times.
 */
function conflictOf(
  kind: ConflictKind,
  statements: readonly Statement[],
): Omit<FoundConflict, "about"> | undefined {
  const sorted = [...statements].sort(
    (x, y) =>
      x.time - y.time ||
      (x.side.ref < y.side.ref ? -1 : x.side.ref > y.side.ref ? 1 : 0) ||
      (x.side.line ?? 0) - (y.side.line ?? 0),
  );
  const sameTime = (x: Statement, y: Statement): boolean => kind === "source" && x.time === y.time;
  const later = new Tally();
  let a: Statement | undefined;
  for (let at = sorted.length - 1; at >= 0; ) {
    let from = at;
    while (from > 0 && sameTime(sorted[from - 1] as Statement, sorted[at] as Statement)) from -= 1;
    const together = sorted.slice(from, at + 1);
    a = together.find((each) => later.contradicts(each)) ?? a;
    for (const each of together) later.add(each);
    at = from - 1;
  }
  const first = a;
  if (first === undefined) return undefined;
  const b = sorted.findLast((each) => each.value !== first.value && each.from !== first.from);
  if (b === undefined) return undefined;
  return {
    conflict: {
      kind,
      a: first.side,
      b: b.side,
      others: sorted.length - 2,
      rev: revOf(sorted),
    },
    a: first,
    b,
  };
}

/** Every conflict here, the newest first, with the statements it is between. Reads only. */
export async function readConflicts(
  read: HarnessRead,
  opts: ConflictOptions,
): Promise<{ readonly conflicts: readonly FoundConflict[]; readonly truncated: boolean }> {
  const groups: [ConflictKind, ByKey][] = [
    ...(await factGroups(read)).map((group): [ConflictKind, ByKey] => ["fact", group]),
    ...(opts.localWiki ? await articleGroups(read) : []).map((group): [ConflictKind, ByKey] => [
      "wiki",
      group,
    ]),
    ["source", sourceGroup(read, opts.sources?.() ?? [])],
  ];
  // Two keys over the same statements are one conflict, so it is asked about once.
  const found = new Map<
    string,
    { readonly one: Omit<FoundConflict, "about">; readonly about: string[] }
  >();
  for (const [kind, group] of groups) {
    for (const [key, statements] of group) {
      const one = conflictOf(kind, statements);
      if (one === undefined) continue;
      const about = found.get(one.conflict.rev)?.about ?? [];
      about.push(key);
      found.set(one.conflict.rev, { one, about });
    }
  }
  const all = [...found.values()]
    .map(({ one, about }): FoundConflict => ({ ...one, about: about.sort() }))
    .sort((x, y) => y.b.time - x.b.time || (x.conflict.rev < y.conflict.rev ? -1 : 1));
  return { conflicts: all.slice(0, CONFLICTS_MAX), truncated: all.length > CONFLICTS_MAX };
}

/**
 * The live facts under one of these keys that say `value`, oldest first: the same facts, read
 * the same way, as the ones that are compared.
 */
export async function factsSaying(
  read: HarnessRead,
  keys: readonly string[],
  value: string,
): Promise<readonly Statement[]> {
  const out = new Map<string, Statement>();
  for (const group of await factGroups(read)) {
    for (const each of keys.flatMap((key) => group.get(key) ?? [])) {
      if (each.value === value) out.set(each.side.ref, each);
    }
  }
  return [...out.values()].sort((x, y) => x.time - y.time || (x.side.ref < y.side.ref ? -1 : 1));
}

/** Every conflict here, by ref and revision alone: what may be kept. Reads only. */
export async function findConflicts(
  read: HarnessRead,
  opts: ConflictOptions,
): Promise<{ readonly conflicts: readonly Conflict[]; readonly truncated: boolean }> {
  const { conflicts, truncated } = await readConflicts(read, opts);
  return { conflicts: conflicts.map((each) => each.conflict), truncated };
}

/** What one conflict is about and what its sides say, read now; `undefined` once it is gone. */
export async function conflictText(
  read: HarnessRead,
  opts: ConflictOptions,
  rev: string,
): Promise<ConflictText | undefined> {
  const found = (await readConflicts(read, opts)).conflicts.find(
    ({ conflict }) => conflict.rev === rev,
  );
  return found === undefined
    ? undefined
    : {
        conflict: found.conflict,
        about: found.about,
        a: previewOf(found.a.text),
        b: previewOf(found.b.text),
      };
}

/**
 * `path → size:mtime` of what facts and articles are compared from: the same marks, the same
 * conflicts among them, until a fact expires by its own time.
 */
export function conflictMarks(read: HarnessRead): Readonly<Record<string, string>> {
  return { ...factsAdapter.marks(read), ...wikiAdapter.marks(read) };
}
