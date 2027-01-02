/**
 * `@crewhaus/knowledge-index/erasure`: the one door through which CrewHaus's own commands
 * delete what a harness knows about a person.
 *
 * Everything else a harness knows keeps its history, so the door acts only on facts marked
 * personal, or, for a person's erasure, on everything the conversations that used their
 * profile left; anything else is refused. It works in three steps, and each can stop it:
 *
 * 1. {@link planErasure} lists what would go and what would stay, and writes nothing.
 * 2. {@link authorizeErasure} asks that the caller may manage every harness the plan reaches
 *    (one refusal refuses the whole call) and that they typed the harness's name. It answers a
 *    grant: what each store may erase, by name.
 * 3. {@link executeErasure} plans again, refuses when anything moved since, runs each store's
 *    purge with the grant, removes the affected search indexes, and appends one receipt that
 *    holds counts and codes: no id, no hash, no text.
 *
 * A fact's target is its whole correction chain, live and archived; its copies in the shared
 * store and in the other registered harnesses; and, with its sources, what the conversation it
 * came from left behind: its summary, the wiki versions and working state written in it, and
 * the facts captured from it. A copy is a line or a fact that says what the erased fact says,
 * matched by the hash of its text (as it is, masked, and as a push's redactor wrote it): a
 * hash any record states about itself is never taken on its word. A shared line is removed
 * only for a harness the erasure reaches; one another harness shared is left and named.
 * Shared stores are looked for where `knowledge sync` keeps them, or where a person names
 * them, and a link at one of those names is not followed. What cannot be reached is named as
 * residue before anyone confirms; a part of this harness's own stores that cannot be looked in
 * also fails the erasure, since what it holds is still there.
 *
 * {@link leaveOutConversations} is no erasure: it takes what the conversations that used a
 * profile saved out of a copy of a state directory, by the same purges, and a live harness is
 * never handed to it.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  constants,
  accessSync,
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { UNNAMED_SESSION, WRITERS_FILE } from "@crewhaus/continuity-store";
import {
  type ContinuityErasure,
  purgeSessions,
  purgeTrashSnapshot,
  purgeWrittenState,
  stateConversations,
  stateFromSessions,
  stateUnread,
  trashHolding,
} from "@crewhaus/continuity-store/erasure";
import { HARNESS_ID_RE, type ReceiptEffect, SESSION_ID_RE } from "@crewhaus/control-contract";
import {
  type ErasureGrant,
  type ErasureScope,
  formatKnowledgeId,
  parseKnowledgeId,
} from "@crewhaus/control-contract/knowledge";
import {
  type TouchedAnswer,
  append,
  controlPaths,
  ensureDigestKey,
  harnessLedger,
  isLeftBehind,
  mayHaveLostRecords,
  storedLocalActor,
  writeNudgeMarker,
} from "@crewhaus/control-records";
import { eraseShared } from "@crewhaus/harness-lifecycle/erasure";
import {
  KNOWLEDGE_MARKER_RELPATH,
  type Redactor,
  SHARED_DIR_DEFAULT,
  maskKnowledgeSecrets,
  memoryContentHash,
} from "@crewhaus/harness-lifecycle/knowledge-sync";
import {
  type MemoryEntry,
  createMemoryStore,
  isMemoryAnnotation,
  isMemoryEntry,
  isMemorySpecName,
  isMemoryTombstone,
} from "@crewhaus/memory-store";
import { purge, purgeWhere } from "@crewhaus/memory-store/erasure";
import { purgeSummaries, summariesHeld } from "@crewhaus/session-store/erasure";
import { lstatEntry, openForReadSync, writeFileSafe } from "@crewhaus/tool-safety/fs";
import {
  withoutEvidenceQuotes,
  withoutReasonCode,
  withoutTitleWords,
  withoutWordsOf,
} from "@crewhaus/tool-work/work-items";
import {
  eraseVersions,
  renewIndex,
  versionsWrittenIn,
  wikiConversations,
} from "@crewhaus/wiki-store/erasure";
import {
  LEGACY_SHARED_FILE,
  NOT_PERSONAL,
  type SpecStore,
  loadSpecFacts,
  specStores,
} from "./adapters/facts";
import { sessionEvidence, storePlaces, storeRoots } from "./adapters/types";
import { HarnessRead, UNREGISTERED_HRN, relOf } from "./context";
import { knowledgeIndexEffect } from "./effect";
import { factByHandle } from "./places";
import { KNOWLEDGE_PROJECTION, Shard, deleteShard } from "./shard";

// ---------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------

/** A harness the door may look in for copies. */
export type ErasureHarness = {
  readonly dir: string;
  readonly hrn?: string;
  readonly name?: string;
};

/**
 * Why the door may act on an item at all: it is marked personal, or it is what a person's
 * erasure removes, everything these conversations left, the facts captured in them
 * included, marked or not.
 */
export type ErasureBasis =
  | { readonly kind: "marked" }
  | {
      readonly kind: "person";
      /** The profile, `psn_…`. */
      readonly person: string;
      /** The conversations that used it, `sess_…`. */
      readonly sessions: readonly string[];
    };

export type ErasureRequest = {
  readonly harnessDir: string;
  readonly hrn?: string;
  readonly harnessName?: string;
  /** Home's root, where the search indexes are. */
  readonly hangarRoot?: string;
  /** Item ids. */
  readonly items: readonly string[];
  /** Also what the conversations the facts came from left behind. */
  readonly includeSources: boolean;
  readonly basis: ErasureBasis;
  /** The other registered harnesses, for the copies they pulled. */
  readonly harnesses?: readonly ErasureHarness[];
  /**
   * The shared stores, as a person named them (`--shared`). Without them: `CREWHAUS_SHARED_DIR`
   * and the `.crewhaus-shared` of each folder above the harness that `knowledge sync` could
   * have run from; a link at one of those names is not followed.
   */
  readonly sharedDirs?: readonly string[];
  /**
   * The redactor `knowledge sync --push` writes shared facts through, so a copy a push
   * rewrote is found by the hash the push gave it, computed again from the text.
   */
  readonly redact?: Redactor;
  readonly now?: () => Date;
};

/** Where copies would go from: the words a dry run shows, and how many. */
export type ErasureTargetLine = {
  readonly store: ErasureTargetStore;
  readonly copies: number;
  /** The harness it is in, when that is not the one asked about. */
  readonly harness?: string;
  /** Where a shared store is, as its real path. */
  readonly dir?: string;
};

export type ErasureTargetStore =
  | "facts"
  | "fact-archive"
  | "session-summaries"
  | "wiki-versions"
  | "working-memory"
  | "trash"
  | "shared-store"
  | "pulled-copies"
  | "search-index";

/** What cannot be reached, by code; `until` when it goes by itself. */
export type ErasureResidue = {
  readonly code:
    | "session-logs"
    | "usage-lines"
    | "backups"
    | "thredz"
    | "shared-retraction"
    | "origin-harness"
    | "dream-reports"
    | "unread-stores"
    | "unread-here"
    | "unnamed-writers"
    | "shared-elsewhere"
    | "shared-unconfirmed"
    | "pulled-unconfirmed"
    | "shared-other-harness";
  readonly until?: string;
  /** The other harness it is in, or names, by name: never a path. */
  readonly harness?: string;
  /**
   * The articles of this harness with a version that says a conversation wrote it and not which,
   * by slug. Said to who asks, and in no receipt: an article may be named for a person.
   */
  readonly articles?: readonly string[];
};

export type ErasureRefusal = { readonly item: string; readonly reason: string };

export type ErasurePlan = {
  readonly nonce: string;
  /** What the plan would do, as one digest: a store that changes since moves it. */
  readonly digest: string;
  readonly targets: readonly ErasureTargetLine[];
  readonly residue: readonly ErasureResidue[];
  readonly refusals: readonly ErasureRefusal[];
  /** Every harness the plan reaches: the one asked about first. */
  readonly harnesses: readonly string[];
  /** What each store may erase. */
  readonly scopes: readonly ErasureScope[];
};

const ITEM_MISSING = "There is no such item here.";
const ITEM_UNREAD =
  "The facts this is kept with can't be read here, so it can't be erased. Fix that, then try again.";
const SHARED_MAX_BYTES = 512 * 1024 * 1024;

/** One harness's part of a plan. */
type Part = {
  readonly dir: string;
  readonly hrn: string | undefined;
  readonly name: string;
  /** Facts to purge, by spec store. */
  readonly facts: Map<string, { readonly at: SpecStore; readonly root: string; ids: Set<string> }>;
};

type Inventory = {
  readonly lines: ErasureTargetLine[];
  readonly residue: ErasureResidue[];
  readonly refusals: ErasureRefusal[];
  readonly scopes: ErasureScope[];
  readonly harnesses: string[];
  readonly steps: Step[];
  /** This harness's own stores that may hold a copy and could not be looked in whole. */
  readonly unseen: readonly ErasureTargetStore[];
  /** What the digest covers. */
  readonly facts: unknown[];
};

/** One purge the executor runs. */
type Step = {
  readonly store: ErasureTargetStore;
  readonly run: (grant: ErasureGrant) => Promise<number>;
};

/** Where `path` really is, as the disk spells it: only `native` gives that on Windows. */
function realOr(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function readOf(harness: ErasureHarness, now?: () => Date): HarnessRead {
  return new HarnessRead({
    harnessDir: harness.dir,
    hrn: harness.hrn ?? "hrn_0000000000000000",
    ...(harness.name !== undefined ? { harnessName: harness.name } : {}),
    ...(now !== undefined ? { now } : {}),
  });
}

/** A part's facts of one spec, by the store's place. */
function factsIn(part: Part, at: SpecStore, read: HarnessRead): Set<string> {
  const place = `${at.rel}/${at.spec}`;
  const held = part.facts.get(place);
  if (held !== undefined) return held.ids;
  const root = read.directory(at.rel, "facts") ?? join(part.dir, at.rel);
  const entry = { at, root, ids: new Set<string>() };
  part.facts.set(place, entry);
  return entry.ids;
}

/**
 * The content hashes a fact may be shared under: as it is, masked, and as it was pulled. Each
 * is computed from what the fact says; a hash a record states about itself is never taken on
 * its word, so no record can name what else the door removes.
 */
async function hashesOf(
  entry: Pick<MemoryEntry, "text" | "tags">,
  redact?: Redactor,
): Promise<string[]> {
  const own = entry.tags.filter((tag) => !tag.startsWith("shared:"));
  return [
    memoryContentHash(entry.text, own),
    memoryContentHash(entry.text, entry.tags),
    memoryContentHash(maskKnowledgeSecrets(entry.text), own),
    // What a push through the PII pass wrote: still computed from the text.
    ...(redact !== undefined ? [memoryContentHash((await redact(entry.text)).text, own)] : []),
  ];
}

type SharedLine = {
  /** The hash of what the line says, or `undefined` for a line that says nothing. */
  readonly hash: string | undefined;
  readonly origin: string;
  /** The harness the line says shared it, when it names one. */
  readonly harness: string | undefined;
};

/**
 * A shared store's lines, read without loading what they say into an answer; `unread` when
 * one is there and cannot be read whole.
 */
function sharedLines(dir: string): SharedLine[] | "unread" {
  const read = openForReadSync(dir, "memories.jsonl", {
    maxBytes: SHARED_MAX_BYTES,
    followLeafSymlink: false,
  });
  if (!read.ok) return read.code === "not-found" ? [] : "unread";
  if (read.truncated) return "unread";
  const out: SharedLine[] = [];
  for (const text of read.text.split("\n")) {
    if (text.trim() === "") continue;
    try {
      const line = JSON.parse(text) as Record<string, unknown>;
      const tags = Array.isArray(line["tags"])
        ? line["tags"].filter((tag): tag is string => typeof tag === "string")
        : [];
      const origin = line["origin"] as { harness?: unknown; fact?: unknown } | null | undefined;
      out.push({
        hash: typeof line["text"] === "string" ? memoryContentHash(line["text"], tags) : undefined,
        origin: `${String(origin?.harness)}\n${String(origin?.fact)}`,
        harness:
          typeof origin?.harness === "string" && origin.harness !== "" ? origin.harness : undefined,
      });
    } catch {
      // A line that is not one of ours.
    }
  }
  return out;
}

/** How many folders above a harness `knowledge sync` can run from: as deep as it finds harnesses. */
export const SHARED_SEARCH_DEPTH = 6;

/** The shared stores a plan looks in, and how many places one may be could not be looked at. */
type SharedPlaces = {
  readonly dirs: readonly string[];
  readonly unread: number;
  /** Whether a person named them. */
  readonly named: boolean;
};

function sharedPlacesOf(request: ErasureRequest): SharedPlaces {
  if (request.sharedDirs !== undefined) {
    return {
      dirs: [...new Set(request.sharedDirs.map((dir) => realOr(dir)))],
      unread: 0,
      named: true,
    };
  }
  const env = process.env["CREWHAUS_SHARED_DIR"];
  const candidates = env !== undefined && env !== "" ? [resolve(env)] : [];
  // Each folder above the harness, never the harness's own: `knowledge sync` keeps the
  // shared store at the root it discovers harnesses under.
  let at = realOr(request.harnessDir);
  for (let depth = 0; depth < SHARED_SEARCH_DEPTH; depth += 1) {
    const up = dirname(at);
    if (up === at) break;
    at = up;
    candidates.push(join(at, SHARED_DIR_DEFAULT));
  }
  const dirs: string[] = [];
  let unread = 0;
  for (const candidate of candidates) {
    let stats: ReturnType<typeof lstatSync>;
    try {
      stats = lstatSync(candidate);
    } catch {
      continue;
    }
    // A link at the name is not followed: the store it points at is named, not written.
    if (stats.isSymbolicLink()) unread += 1;
    else if (stats.isDirectory()) dirs.push(realOr(candidate));
  }
  return { dirs: [...new Set(dirs)], unread, named: false };
}

async function inventory(request: ErasureRequest): Promise<Inventory> {
  const home: Part = {
    dir: request.harnessDir,
    hrn: request.hrn,
    name: request.harnessName ?? basename(resolve(request.harnessDir)),
    facts: new Map(),
  };
  const read = readOf(
    {
      dir: request.harnessDir,
      ...(request.hrn !== undefined ? { hrn: request.hrn } : {}),
      ...(request.harnessName !== undefined ? { name: request.harnessName } : {}),
    },
    request.now,
  );
  const refusals: ErasureRefusal[] = [];
  const stores = specStores(read);
  const loaded = new Map<SpecStore, Awaited<ReturnType<typeof loadSpecFacts>>>();
  const unseen = new Map<ErasureTargetStore, number>();
  const couldNotLook = (store: ErasureTargetStore, places: number): void => {
    if (places > 0) unseen.set(store, (unseen.get(store) ?? 0) + places);
  };
  for (const at of stores) {
    try {
      loaded.set(at, await loadSpecFacts(at));
    } catch {
      couldNotLook("facts", 1);
    }
  }

  // 1. The facts asked for, each with its whole chain.
  const entries = new Map<string, MemoryEntry>();
  const noteEntries = (at: SpecStore, ids: Iterable<string>): void => {
    const facts = loaded.get(at);
    if (facts === undefined) return;
    const wanted = new Set(ids);
    for (const { entry } of facts.live) {
      if (wanted.has(entry.id)) entries.set(`${at.rel}/${at.spec}/${entry.id}`, entry);
    }
    for (const entry of facts.archived) {
      if (wanted.has(entry.id)) entries.set(`${at.rel}/${at.spec}/${entry.id}`, entry);
    }
  };
  const bases = new Set<string>();
  for (const item of request.items) {
    const parts = parseKnowledgeId(item);
    const at =
      parts?.store !== "facts"
        ? undefined
        : stores.find(
            (s) => s.spec === parts.spec && (s.root.partition ?? "-") === (parts.partition ?? "-"),
          );
    const facts = at === undefined ? undefined : loaded.get(at);
    // A row of personal data is named by its handle: the fact it stands for is found here.
    const localId =
      parts === undefined || facts === undefined
        ? undefined
        : facts.chainOf.has(parts.localId)
          ? parts.localId
          : await factByHandle(read, facts, parts.localId);
    const chain = localId === undefined ? undefined : facts?.chainOf.get(localId);
    if (parts !== undefined && parts.store !== "facts") {
      refusals.push({ item, reason: NOT_PERSONAL });
    } else if (at !== undefined && facts === undefined) {
      refusals.push({ item, reason: ITEM_UNREAD });
    } else if (at === undefined || facts === undefined || chain === undefined) {
      refusals.push({ item, reason: ITEM_MISSING });
    } else if (!facts.personal.has(localId ?? "")) {
      refusals.push({ item, reason: NOT_PERSONAL });
    } else {
      for (const id of chain) factsIn(home, at, read).add(id);
      noteEntries(at, chain);
      bases.add(at.root.base);
    }
  }

  // 2. What the conversations they came from left behind. A person's erasure names the
  //    conversations itself, and reaches every store root of the harness.
  const person = request.basis.kind === "person" ? request.basis : undefined;
  const sources = new Set<string>();
  for (const entry of entries.values()) {
    const session = entry.provenance?.sessionId;
    if (session !== undefined) sources.add(session);
  }
  if (person !== undefined) {
    for (const root of storeRoots(read)) bases.add(root.base);
  }
  const sessions =
    person !== undefined
      ? [...new Set(person.sessions.filter((id) => SESSION_ID_RE.test(id)))].sort()
      : request.includeSources
        ? [...sources].sort()
        : [];
  const lines: ErasureTargetLine[] = [];
  const scopes: ErasureScope[] = [];
  const steps: Step[] = [];
  const covered: unknown[] = [];
  /** The articles with a version nobody can name the writer of. */
  const unnamed = new Set<string>();
  /** One line per store and harness, however many places they keep it in. */
  const line = (
    store: ErasureTargetStore,
    copies: number,
    harness?: string,
    dir?: string,
  ): void => {
    if (copies === 0) return;
    const at = lines.findIndex((l) => l.store === store && l.harness === harness && l.dir === dir);
    const before = lines[at];
    if (before === undefined) {
      lines.push({
        store,
        copies,
        ...(harness !== undefined ? { harness } : {}),
        ...(dir !== undefined ? { dir } : {}),
      });
    } else {
      lines[at] = { ...before, copies: before.copies + copies };
    }
  };
  if (sessions.length > 0) {
    for (const at of stores) {
      if (!bases.has(at.root.base)) continue;
      const facts = loaded.get(at);
      const captured = [
        ...(facts?.live.map(({ entry }) => entry) ?? []),
        ...(facts?.archived ?? []),
      ]
        .filter((entry) => sessions.includes(entry.provenance?.sessionId ?? ""))
        .flatMap((entry) => facts?.chainOf.get(entry.id) ?? [entry.id]);
      if (captured.length === 0) continue;
      for (const id of captured) factsIn(home, at, read).add(id);
      noteEntries(at, captured);
    }
    for (const base of [...bases].sort()) {
      for (const left of leftBehind(read, base, sessions, couldNotLook, unnamed)) {
        line(left.store, left.copies);
        covered.push([left.store, base, left.covers]);
        scopes.push(left.scope);
        steps.push({ store: left.store, run: left.run });
      }
    }
  }

  // 3. The copies other harnesses pulled, and shared copies: each matched by what it says.
  const hashSet = new Set<string>();
  for (const entry of entries.values()) {
    for (const hash of await hashesOf(entry, request.redact)) hashSet.add(hash);
  }
  const hashes: ReadonlySet<string> = hashSet;
  const homeName = basename(resolve(request.harnessDir));
  const erasedIds = new Set([...home.facts.values()].flatMap(({ ids }) => [...ids]));
  const origins = new Set([...erasedIds].map((id) => `${homeName}\n${id}`));
  const places = sharedPlacesOf(request);
  // Stores that may hold a copy and could not be read: named, never passed over.
  let unread = places.unread;
  const parts: Part[] = [home];
  /** Pulled copies that say they came from these facts and match none of them, by harness. */
  const pulledUnconfirmed = new Set<string>();
  const here = realOr(request.harnessDir);
  for (const harness of request.harnesses ?? []) {
    if (realOr(harness.dir) === here) continue;
    const pulled = await pulledInto(harness, hashes, request.now, { homeName, erasedIds });
    unread += pulled.unread;
    if (pulled.part !== undefined) parts.push(pulled.part);
    if (pulled.unconfirmed > 0)
      pulledUnconfirmed.add(harness.name ?? basename(resolve(harness.dir)));
  }
  legacyShared(home, read, hashes);
  // After everything that reads a store here, so each thing it passed over is known.
  ownUnread(read, sessions.length > 0, couldNotLook);
  if (unnamed.size > 0) covered.push(["unnamed", [...unnamed].sort()]);
  covered.push(["unread", [...unseen].sort(([a], [b]) => (a < b ? -1 : 1))]);
  // A shared line is removed only for a harness this erasure reaches, whose owner's check
  // applies: the one asked about, and each that pulled a copy. A line names its harness by
  // folder name, so a name counts only when exactly one registered harness has it: a line
  // under a name two harnesses share is left, and named, as is any other line, so no
  // retraction is written in another harness's name.
  const reached = reachedNames(request, parts);
  let shared = 0;
  /** Lines that say they came from these facts and match none of them: left, and named. */
  let unconfirmed = 0;
  const otherHarnesses = new Set<string>();
  for (const dir of places.dirs) {
    const lines = sharedLines(dir);
    if (lines === "unread") {
      unread += 1;
      continue;
    }
    const found = lines.filter((l) => l.hash !== undefined && hashes.has(l.hash));
    const mine = found.filter((l) => l.harness !== undefined && reached.has(l.harness));
    for (const l of found) {
      if (l.harness === undefined || !reached.has(l.harness)) otherHarnesses.add(l.harness ?? "");
    }
    unconfirmed += lines.filter(
      (l) => origins.has(l.origin) && (l.hash === undefined || !hashes.has(l.hash)),
    ).length;
    if (mine.length === 0) continue;
    const targets = [
      ...new Set(mine.flatMap((l) => (l.hash !== undefined ? [l.hash] : []))),
    ].sort();
    shared += mine.length;
    line("shared-store", mine.length, undefined, dir);
    covered.push(["shared", dir, targets, [...reached].sort()]);
    scopes.push({ store: "shared", root: dir, targets });
    const harnesses = [...reached];
    steps.push({
      store: "shared-store",
      run: async (grant) =>
        (await eraseShared(dir, targets, grant, request.now, { harnesses })).removed,
    });
  }

  // 4. The fact purges themselves, each store once.
  for (const part of parts) {
    for (const { at, root, ids } of part.facts.values()) {
      if (ids.size === 0) continue;
      const targets = [...ids].sort();
      const place = { rootDir: root, specName: at.spec };
      const elsewhere = part === home ? undefined : part.name;
      const counted = await countsOf(at, ids, root);
      covered.push(["facts", part.dir, at.rel, at.spec, targets, counted]);
      scopes.push({ store: "memory", root, spec: at.spec, targets });
      if (elsewhere === undefined) {
        line("facts", counted.live);
        line("fact-archive", counted.archived);
      } else {
        line("pulled-copies", counted.live + counted.archived, elsewhere);
      }
      steps.push({
        store: elsewhere === undefined ? "facts" : "pulled-copies",
        run: async (grant) => {
          // What the source conversations left first, by the conversation itself; then every
          // fact by name, whole chains included.
          const captured =
            sessions.length > 0 && elsewhere === undefined
              ? await purgeWhere(
                  place,
                  (entry) => sessions.includes(entry.provenance?.sessionId ?? ""),
                  grant,
                )
              : { live: 0, archived: 0 };
          const named = await purge(place, targets, grant);
          return captured.live + captured.archived + named.live + named.archived;
        },
      });
    }
  }

  // 5. The search indexes.
  for (const part of parts) {
    if (request.hangarRoot === undefined || !hasIds(part)) continue;
    if (part.hrn === undefined || !HARNESS_ID_RE.test(part.hrn)) continue;
    if (Shard.open(request.hangarRoot, part.hrn, part.dir) !== undefined) {
      line("search-index", 1, part === home ? undefined : part.name);
    }
  }

  // Taking part in sharing, and no store named: a store `--shared` or `CREWHAUS_SHARED_DIR`
  // named at sync time is not known here, whether or not one was found. Say so, and how to
  // name it.
  const elsewhere = !places.named && read.text(KNOWLEDGE_MARKER_RELPATH, "shared") !== undefined;
  const residue = residueOf({
    read,
    entries: [...entries.values()],
    bases,
    sources,
    shared,
    unread,
    unseen: unseen.size > 0,
    unnamed: [...unnamed].sort(),
    elsewhere,
    unconfirmed,
    person: person !== undefined && sessions.length > 0,
    pulledUnconfirmed: [...pulledUnconfirmed].sort(),
    otherHarnesses: [...otherHarnesses].sort(),
  });
  return {
    lines,
    residue,
    refusals,
    scopes,
    harnesses: parts.filter((part) => part === home || hasIds(part)).map((part) => part.dir),
    steps,
    unseen: [...unseen.keys()].sort(),
    facts: covered,
  };
}

/** One store's share of what the source conversations left behind. */
type LeftBehind = {
  readonly store: ErasureTargetStore;
  readonly copies: number;
  readonly covers: unknown;
  readonly scope: ErasureScope;
  readonly run: Step["run"];
};

/** Told of a store, and of how many places in it could not be looked in. */
type CouldNotLook = (store: ErasureTargetStore, places: number) => void;

/**
 * The entries of a folder that are links, or anything else but a file or a folder, by name:
 * every reader here passes over one, so what it leads to was never looked at. None for a
 * folder that is not there; `undefined` for one that can't be looked in.
 */
function notFollowed(read: HarnessRead, rel: string): readonly string[] | undefined {
  const at = read.directory(rel);
  if (at === undefined) return [];
  try {
    accessSync(at, constants.R_OK | constants.X_OK);
    return readdirSync(at, { withFileTypes: true })
      .filter((entry) => !entry.isFile() && !entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return undefined;
  }
}

/** How many of them: a folder that can't be looked in is one place nobody did. */
function passedOver(read: HarnessRead, rel: string): number {
  return notFollowed(read, rel)?.length ?? 1;
}

/**
 * How many places of a harness's facts are there and no reader here follows: the live files,
 * each spec's archive and its segments, for the harness and for each customer.
 */
function factsUnread(read: HarnessRead): number {
  let places = passedOver(read, read.tenantsRoot);
  for (const { base } of storeRoots(read)) {
    const archive = relOf(base, "memories", "archive");
    places += passedOver(read, relOf(base, "memories")) + passedOver(read, archive);
    for (const spec of read.names(archive, "dirs", "facts")) {
      places += passedOver(read, relOf(archive, spec));
    }
  }
  for (const { code, store, count } of read.notes()) {
    if (code !== "outside-harness" && code !== "unreadable") continue;
    if (store === "facts" || store === "shared" || store === "customers") places += count;
  }
  return places;
}

/**
 * The stores of this harness that are kept where no reader here follows: outside its folder,
 * or behind a link in the folder that holds them. Every erasure looks in the facts; the rest
 * are looked in only for what conversations left.
 */
function ownUnread(read: HarnessRead, ofConversations: boolean, couldNotLook: CouldNotLook): void {
  couldNotLook("facts", factsUnread(read));
  if (!ofConversations) return;
  for (const { base } of storeRoots(read)) {
    couldNotLook("wiki-versions", passedOver(read, relOf(base, "wiki")));
    couldNotLook("working-memory", passedOver(read, relOf(base, "state")));
  }
  for (const { code, store, count } of read.notes()) {
    if (code !== "outside-harness" && code !== "unreadable") continue;
    if (store === "wiki") couldNotLook("wiki-versions", count);
    else if (store === "plans") couldNotLook("working-memory", count);
  }
}

/**
 * The summaries, wiki versions, working state and trash these conversations left in one
 * place. What is there and could not be looked in is told apart from what is not there, and the
 * articles with a version nobody can name the writer of are added to `unnamed`.
 */
function leftBehind(
  read: HarnessRead,
  base: string,
  sessions: readonly string[],
  couldNotLook: CouldNotLook,
  unnamed: Set<string>,
): LeftBehind[] {
  const root = read.directory(base, "harness");
  if (root === undefined) return [];
  const out: LeftBehind[] = [];
  /** What a store holds, or `none` when it could not be looked in: never an error out of here. */
  const held = <T>(store: ErasureTargetStore, look: () => T, none: T): T => {
    try {
      return look();
    } catch {
      couldNotLook(store, 1);
      return none;
    }
  };
  const { ids: summaries, unread: unreadSummaries } = summariesHeld(root, sessions);
  couldNotLook("session-summaries", unreadSummaries);
  if (summaries.length > 0) {
    out.push({
      store: "session-summaries",
      copies: summaries.length,
      covers: summaries,
      scope: { store: "summaries", root, targets: [...summaries] },
      run: (grant) => purgeSummaries(root, summaries, grant),
    });
  }
  for (const place of storePlaces(read, "wiki").filter((p) => p.root.base === base)) {
    const at = { rootDir: place.rootDir, specName: place.name };
    // Nobody can say that a version is theirs which doesn't name its writer: it stays, and the
    // article is named, also where the version another is rolled back to is such a one.
    const theirs = { unnamed: false } as const;
    const versions = held("wiki-versions", () => versionsWrittenIn(at, sessions, theirs), []);
    for (const slug of held("wiki-versions", () => wikiConversations(at).unnamed, [])) {
      unnamed.add(slug);
    }
    for (const rel of [
      relOf(place.rel, "articles"),
      relOf(place.rel, "versions"),
      ...read
        .names(relOf(place.rel, "versions"), "dirs", "wiki")
        .map((slug) => relOf(place.rel, "versions", slug)),
    ]) {
      couldNotLook("wiki-versions", passedOver(read, rel));
    }
    if (versions.length === 0) continue;
    out.push({
      store: "wiki-versions",
      copies: versions.length,
      covers: [place.rel, versions],
      scope: { store: "wiki", root: at.rootDir, spec: at.specName, targets: sessions },
      run: async (grant) => (await eraseVersions(at, { sessions, ...theirs }, grant)).versions,
    });
  }
  for (const place of storePlaces(read, "state").filter((p) => p.root.base === base)) {
    const at = { rootDir: place.rootDir, specName: place.name };
    const left = held("working-memory", () => stateFromSessions(at, sessions), NO_STATE);
    couldNotLook(
      "working-memory",
      held("working-memory", () => stateUnread(at, sessions), 0),
    );
    if (sumOf(left) === 0) continue;
    out.push({
      store: "working-memory",
      copies: sumOf(left),
      covers: [place.rel, left],
      scope: { store: "continuity", root: at.rootDir, spec: at.specName, targets: sessions },
      run: async (grant) => sumOf(await purgeSessions(at, sessions, grant)),
    });
  }
  const { stamps, unread } = trashHolding(root, sessions);
  couldNotLook("trash", unread);
  if (stamps.length > 0) {
    out.push({
      store: "trash",
      copies: stamps.length,
      covers: stamps,
      scope: { store: "trash", root, targets: [...stamps] },
      run: async (grant) => {
        let gone = 0;
        for (const stamp of stamps) if (await purgeTrashSnapshot(root, stamp, grant)) gone += 1;
        return gone;
      },
    });
  }
  return out;
}

const hasIds = (part: Part): boolean => [...part.facts.values()].some(({ ids }) => ids.size > 0);

const NO_STATE: ContinuityErasure = { sessions: 0, requirements: 0, proofs: 0 };
const sumOf = (left: ContinuityErasure): number => left.sessions + left.requirements + left.proofs;

/** How many lines of a store are about these facts, live and archived. */
async function countsOf(
  at: SpecStore,
  ids: ReadonlySet<string>,
  root: string,
): Promise<{ readonly live: number; readonly archived: number }> {
  const read = openForReadSync(root, `${at.spec}.jsonl`, {
    maxBytes: SHARED_MAX_BYTES,
    followLeafSymlink: false,
  });
  const about = (value: unknown): boolean => {
    if (typeof value !== "object" || value === null) return false;
    const record = value as Record<string, unknown>;
    return ids.has(record["id"] as string) || ids.has(record["target"] as string);
  };
  let live = 0;
  for (const text of read.ok ? read.text.split("\n") : []) {
    try {
      if (text.trim() !== "" && about(JSON.parse(text))) live += 1;
    } catch {
      if ([...ids].some((id) => text.includes(id))) live += 1;
    }
  }
  const archived = (await at.store.history()).filter(({ line }) => about(line)).length;
  return { live, archived };
}

/**
 * The folder names whose shared lines this erasure may remove: each that exactly one
 * registered harness has (the one asked about counted among them), when that harness is
 * one the erasure reaches. A name two harnesses share names neither.
 */
function reachedNames(request: ErasureRequest, parts: readonly Part[]): Set<string> {
  const byName = new Map<string, Set<string>>();
  const add = (dir: string): void => {
    const name = basename(resolve(dir));
    const dirs = byName.get(name) ?? new Set<string>();
    dirs.add(realOr(dir));
    byName.set(name, dirs);
  };
  add(request.harnessDir);
  for (const harness of request.harnesses ?? []) add(harness.dir);
  const reachedDirs = new Set(parts.map((part) => realOr(part.dir)));
  const out = new Set<string>();
  for (const [name, dirs] of byName) {
    const only = dirs.size === 1 ? [...dirs][0] : undefined;
    if (only !== undefined && reachedDirs.has(only)) out.add(name);
  }
  return out;
}

/**
 * The copies of these memories another harness pulled (`part` is `undefined` when it has
 * none), and how many of its fact stores could not be read.
 */
async function pulledInto(
  harness: ErasureHarness,
  hashes: ReadonlySet<string>,
  now: (() => Date) | undefined,
  erased: { readonly homeName: string; readonly erasedIds: ReadonlySet<string> },
): Promise<{
  readonly part: Part | undefined;
  readonly unread: number;
  readonly unconfirmed: number;
}> {
  if (!existsSync(harness.dir)) return { part: undefined, unread: 1, unconfirmed: 0 };
  const read = readOf(harness, now);
  const part: Part = {
    dir: harness.dir,
    hrn: harness.hrn,
    name: harness.name ?? basename(resolve(harness.dir)),
    facts: new Map(),
  };
  let unread = 0;
  let unconfirmed = 0;
  for (const at of specStores(read)) {
    let facts: Awaited<ReturnType<typeof loadSpecFacts>>;
    try {
      facts = await loadSpecFacts(at);
    } catch {
      unread += 1;
      continue;
    }
    for (const entry of [...facts.live.map((item) => item.entry), ...facts.archived]) {
      // A pulled copy, matched by what it says: never by the hash it states it was pulled as.
      const origin = entry.provenance?.origin;
      if (origin === undefined) continue;
      if (!(await hashesOf(entry)).some((hash) => hashes.has(hash))) {
        // It says it came from an erased fact and matches none of its hashes: left, and named.
        if (
          origin.harness === erased.homeName &&
          typeof origin.fact === "string" &&
          erased.erasedIds.has(origin.fact)
        ) {
          unconfirmed += 1;
        }
        continue;
      }
      for (const id of facts.chainOf.get(entry.id) ?? [entry.id]) factsIn(part, at, read).add(id);
    }
  }
  legacyShared(part, read, hashes);
  // A fact store kept outside that harness's folder or behind a link, or one that is there and
  // cannot be read.
  unread += factsUnread(read);
  return { part: hasIds(part) ? part : undefined, unread, unconfirmed };
}

/** The legacy `shared.jsonl` an older sync pulled into: its lines have ids of their own. */
function legacyShared(part: Part, read: HarnessRead, hashes: ReadonlySet<string>): void {
  for (const root of storeRoots(read)) {
    const rel = relOf(root.base, "memories");
    const dir = read.directory(rel, "facts");
    if (dir === undefined) continue;
    for (const record of read.records(relOf(rel, "shared.jsonl"), "shared")) {
      const { id, text, tags } = record;
      if (typeof id !== "string" || typeof text !== "string" || !Array.isArray(tags)) continue;
      const own = tags.filter(
        (t): t is string => typeof t === "string" && !t.startsWith("shared:"),
      );
      if (!hashes.has(memoryContentHash(text, own))) continue;
      const at: SpecStore = {
        root,
        rel,
        spec: "shared",
        store: createMemoryStore({ specName: "shared", rootDir: dir }),
      };
      factsIn(part, at, read).add(id);
    }
  }
}

/** What stays after an erasure, and until when. */
function residueOf(at: {
  readonly read: HarnessRead;
  readonly entries: readonly MemoryEntry[];
  readonly bases: ReadonlySet<string>;
  readonly sources: ReadonlySet<string>;
  readonly shared: number;
  readonly unread: number;
  /** Whether a store of this harness could not be looked in whole. */
  readonly unseen: boolean;
  /** The articles with a version that doesn't say which conversation wrote it. */
  readonly unnamed: readonly string[];
  readonly elsewhere: boolean;
  readonly unconfirmed: number;
  /** A person's erasure, whose conversations it removes itself: computed from them. */
  readonly person: boolean;
  readonly pulledUnconfirmed: readonly string[];
  readonly otherHarnesses: readonly string[];
}): ErasureResidue[] {
  const { read } = at;
  if (at.entries.length === 0 && !at.person) return [];
  const out: ErasureResidue[] = [];
  if (!at.person) {
    // Conversations keep what was said in them until they expire; the last of these to go
    // says when.
    let until: string | undefined;
    for (const base of at.bases) {
      for (const session of at.sources) {
        const { evictsAt } = sessionEvidence(read, base, session);
        if (evictsAt !== undefined && (until === undefined || evictsAt > until)) until = evictsAt;
      }
    }
    out.push({ code: "session-logs", ...(until !== undefined ? { until } : {}) });
  }
  if (read.directory(controlPaths(read.dir).knowledgeUsageDir, "harness") !== undefined) {
    out.push({ code: "usage-lines" });
  }
  out.push({ code: "backups" });
  const spec = read.text("crewhaus.yaml") ?? read.text("crewhaus.yml") ?? "";
  if (/^thredz:/m.test(spec)) out.push({ code: "thredz" });
  if (at.shared > 0) out.push({ code: "shared-retraction" });
  // A fact this harness pulled: the harness that shared it keeps its own.
  if (at.entries.some((entry) => entry.provenance?.origin !== undefined)) {
    out.push({ code: "origin-harness" });
  }
  // Each store root keeps its own consolidation reports: the harness's, and a customer's.
  const quoted = [...at.bases].sort().some((base) =>
    read.names(relOf(base, "dream"), "dirs", "suggestions").some((name) => {
      const report = read.text(relOf(base, "dream", name, "idempotency.json"), "suggestions");
      // A report is JSON, so what it quotes is spelled as JSON spells it.
      return at.entries.some(({ text }) => {
        const spelled = JSON.stringify(text.replace(/\s+/g, " ").trim()).slice(1, -1);
        return report?.includes(spelled.slice(0, 100)) === true;
      });
    }),
  );
  if (quoted) out.push({ code: "dream-reports" });
  if (at.unseen) out.push({ code: "unread-here" });
  if (at.unnamed.length > 0) out.push({ code: "unnamed-writers", articles: at.unnamed });
  if (at.unread > 0) out.push({ code: "unread-stores" });
  if (at.elsewhere) out.push({ code: "shared-elsewhere" });
  if (at.unconfirmed > 0) out.push({ code: "shared-unconfirmed" });
  for (const harness of at.pulledUnconfirmed) out.push({ code: "pulled-unconfirmed", harness });
  for (const harness of at.otherHarnesses) {
    out.push({ code: "shared-other-harness", ...(harness !== "" ? { harness } : {}) });
  }
  return out;
}

function digestOf(inv: Inventory): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        inv.facts,
        inv.lines,
        inv.refusals,
        inv.scopes,
        inv.harnesses,
        inv.residue.map((r) => (r.harness !== undefined ? [r.code, r.harness] : r.code)),
      ]),
    )
    .digest("hex");
}

/** List what an erasure would remove and what would stay. Writes nothing. */
export async function planErasure(request: ErasureRequest): Promise<ErasurePlan> {
  const inv = await inventory(request);
  const plan: ErasurePlan = {
    nonce: randomBytes(16).toString("hex"),
    digest: digestOf(inv),
    targets: inv.lines,
    residue: inv.residue,
    refusals: inv.refusals,
    harnesses: inv.harnesses,
    scopes: inv.scopes,
  };
  planned.set(plan, request);
  return plan;
}

/** The request behind a plan made in this process. */
const planned = new WeakMap<ErasurePlan, ErasureRequest>();
/** The request behind a grant minted in this process, until it is run. */
const granted = new WeakMap<ErasureGrant, ErasureRequest>();

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

export type ErasureAuthority = {
  /** Whether the caller may manage what this harness keeps. */
  readonly mayManage: (harnessDir: string) => boolean;
  /** What the person typed. */
  readonly confirmName: string;
  /** The name they had to type. */
  readonly harnessName: string;
};

export type ErasureAuthorization =
  | { readonly ok: true; readonly grant: ErasureGrant }
  | {
      readonly ok: false;
      readonly code: "refused-items" | "nothing" | "not-allowed" | "wrong-name" | "unknown-plan";
      readonly reason: string;
    };

/** Turn a plan into a grant, or say why not. One harness refused refuses the whole call. */
export function authorizeErasure(
  plan: ErasurePlan,
  authority: ErasureAuthority,
): ErasureAuthorization {
  const request = planned.get(plan);
  if (request === undefined) {
    return { ok: false, code: "unknown-plan", reason: "This plan was not made here. Plan again." };
  }
  const refused = plan.refusals[0];
  if (refused !== undefined) {
    return { ok: false, code: "refused-items", reason: refused.reason };
  }
  if (plan.scopes.length === 0) {
    return { ok: false, code: "nothing", reason: "There is nothing here to delete." };
  }
  for (const dir of plan.harnesses) {
    if (!authority.mayManage(dir)) {
      return {
        ok: false,
        code: "not-allowed",
        reason: `You don't manage every harness this reaches (${basename(resolve(dir))}), so nothing was deleted.`,
      };
    }
  }
  if (authority.confirmName !== authority.harnessName) {
    return {
      ok: false,
      code: "wrong-name",
      reason: `Type the harness's name (${authority.harnessName}) to confirm. Nothing was deleted.`,
    };
  }
  const grant: ErasureGrant = { nonce: plan.nonce, digest: plan.digest, scopes: plan.scopes };
  granted.set(grant, request);
  return { ok: true, grant };
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

/** One harness whose index an erasure removed. */
export type ErasedHarness = {
  readonly dir: string;
  readonly hrn: string;
  /** Whether it had an index. */
  readonly hadIndex: boolean;
};

export type ExecuteErasureOptions = {
  /**
   * Rebuild a harness's index: the projector's pass, when it runs now. What it answers for the
   * harness asked about is the receipt's word on search; without one, the index itself is asked.
   */
  readonly refreshIndex?: (harness: ErasedHarness) => Promise<ReceiptEffect | undefined>;
  /** Who did it: a principal, else the local user, stored as a keyed digest. */
  readonly actor?: { readonly principal?: string; readonly local?: string };
  /** The command (`cmd_…`) this carries out, which the record names. */
  readonly cmd?: string;
};

/** The content-free record of one erasure. */
export type ErasureReceipt = {
  readonly v: 1;
  readonly id: string;
  readonly at: string;
  readonly by?: string;
  readonly cmd?: string;
  readonly counts: Readonly<Record<string, number>>;
  readonly residue: readonly ErasureResidue[];
  readonly effects: readonly ReceiptEffect[];
};

export type ErasureAnswer =
  | {
      readonly ok: true;
      readonly receipt: ErasureReceipt;
      /** What stays, with the articles by name that the receipt only says there are. */
      readonly residue: readonly ErasureResidue[];
      readonly failed: readonly string[];
    }
  | {
      readonly ok: false;
      readonly code: "unknown-grant" | "changed" | "receipt";
      readonly reason: string;
    };

const CHANGED = "This changed since the dry run. Review it again.";
const NOT_ERASED = "could not be deleted; run it again";
const NOT_LOOKED_IN = "part of it could not be looked in, so a copy may still be there";

/**
 * Run an erasure. It plans once more and refuses when anything moved since the dry run; then
 * each store's purge runs under the grant, and one that fails leaves the others done and says
 * so. A store that could not be looked in whole counts as failed: what may be left in it is not
 * erased. The facts go last, and stay when a copy made of them that was found could not be
 * deleted: nothing else leads to it. A grant runs once.
 */
export async function executeErasure(
  grant: ErasureGrant,
  opts: ExecuteErasureOptions = {},
): Promise<ErasureAnswer> {
  const request = granted.get(grant);
  if (request === undefined) {
    return {
      ok: false,
      code: "unknown-grant",
      reason: "This confirmation was used already, or was not made here. Plan again.",
    };
  }
  granted.delete(grant);
  const inv = await inventory(request);
  if (digestOf(inv) !== grant.digest) return { ok: false, code: "changed", reason: CHANGED };

  const counts: Record<string, number> = {};
  /** Each store's outcome: what is wrong, or `undefined` when it was erased. */
  const outcome = new Map<string, string | undefined>();
  const isFacts = ({ store }: { readonly store: string }): boolean => store === "facts";
  const copiesLeft = (): boolean =>
    ["pulled-copies", "shared-store"].some((store) => outcome.get(store) !== undefined);
  for (const step of [...inv.steps.filter((s) => !isFacts(s)), ...inv.steps.filter(isFacts)]) {
    if (isFacts(step) && copiesLeft()) {
      outcome.set(step.store, NOT_ERASED);
      continue;
    }
    try {
      counts[step.store] = (counts[step.store] ?? 0) + (await step.run(grant));
      if (!outcome.has(step.store)) outcome.set(step.store, undefined);
    } catch {
      outcome.set(step.store, NOT_ERASED);
    }
  }
  // Whatever its purge answered: running it again would not look in it either.
  for (const store of inv.unseen) outcome.set(store, NOT_LOOKED_IN);
  const failed = [...outcome].flatMap(([store, wrong]) => (wrong !== undefined ? [store] : []));

  // The indexes after the stores, so nothing builds one from what is going.
  const named = [
    { dir: request.harnessDir, hrn: request.hrn },
    ...(request.harnesses ?? []).map(({ dir, hrn }) => ({ dir, hrn })),
  ];
  const reached = inv.harnesses.flatMap((dir) => {
    const hrn = named.find((harness) => harness.dir === dir)?.hrn;
    return hrn !== undefined && HARNESS_ID_RE.test(hrn) ? [{ dir, hrn }] : [];
  });
  let indexed: ReceiptEffect | undefined;
  if (request.hangarRoot !== undefined) {
    let removed = 0;
    for (const { dir, hrn } of reached) {
      const hadIndex = deleteShard(request.hangarRoot, hrn);
      if (hadIndex) removed += 1;
      writeNudgeMarker(request.hangarRoot, KNOWLEDGE_PROJECTION, hrn);
      if (opts.refreshIndex !== undefined) {
        try {
          const effect = await opts.refreshIndex({ dir, hrn, hadIndex });
          if (hrn === request.hrn) indexed = effect;
        } catch {
          // The effect below says what the index reflects.
        }
      }
    }
    if (removed > 0) counts["search-index"] = removed;
  }

  const effects: ReceiptEffect[] = [...outcome].map(([kind, wrong]) =>
    wrong === undefined ? { kind, status: "done" } : { kind, status: "failed", note: wrong },
  );
  effects.push(
    indexed ??
      (request.hangarRoot !== undefined &&
      request.hrn !== undefined &&
      HARNESS_ID_RE.test(request.hrn)
        ? knowledgeIndexEffect({
            hangarRoot: request.hangarRoot,
            hrn: request.hrn,
            harnessDir: request.harnessDir,
          })
        : { kind: "index", status: "skipped", note: "this harness has no search index" }),
  );
  const by = await storedActor(request.harnessDir, opts.actor);
  const receipt: ErasureReceipt = {
    v: 1,
    id: `erasure_${randomBytes(16).toString("hex")}`,
    at: (request.now?.() ?? new Date()).toISOString(),
    ...(by !== undefined ? { by } : {}),
    ...(opts.cmd !== undefined ? { cmd: opts.cmd } : {}),
    counts,
    residue: inv.residue.map(({ articles: _, ...left }) => left),
    effects,
  };
  const ledger = harnessLedger(request.harnessDir, {
    dir: controlPaths(request.harnessDir).knowledgeErasuresDir,
  });
  const written = append(ledger, receipt);
  if (!written.ok) {
    return {
      ok: false,
      code: "receipt",
      reason: "The data was deleted, but the record of it could not be written.",
    };
  }
  return {
    ok: true,
    receipt,
    residue: inv.residue,
    failed,
  };
}

/** Who did it, as a record may hold it: a principal's id, or the local user's keyed digest. */
async function storedActor(
  harnessDir: string,
  actor: ExecuteErasureOptions["actor"],
): Promise<string | undefined> {
  if (actor?.principal !== undefined) return actor.principal;
  if (actor?.local === undefined) return undefined;
  const key = await ensureDigestKey(harnessDir);
  return key.state === "present" ? storedLocalActor(key.hmac, actor.local) : undefined;
}

export type { ErasureGrant, ErasureScope };

/** The item id of a fact named by its own id, when exactly one fact store here holds it. */
export async function factItemId(
  harness: ErasureHarness,
  factId: string,
): Promise<string | undefined> {
  const read = readOf(harness);
  const found: string[] = [];
  for (const at of specStores(read)) {
    const facts = await loadSpecFacts(at);
    // A fact by its own id, or a row of personal data by its handle.
    const own = facts.chainOf.has(factId)
      ? factId
      : (await factByHandle(read, facts, factId)) !== undefined
        ? factId
        : undefined;
    if (own === undefined) continue;
    const id = formatKnowledgeId({
      store: "facts",
      spec: at.spec,
      ...(at.root.partition !== undefined ? { partition: at.root.partition } : {}),
      localId: own,
    });
    if (id !== undefined) found.push(id);
  }
  return found.length === 1 ? found[0] : undefined;
}

// ---------------------------------------------------------------------------
// Copies of a state directory
// ---------------------------------------------------------------------------

export type { TouchedAnswer };

/** Which conversations leave a copy, and, where that is known, the runs that were theirs. */
export type TouchedInCopy = TouchedAnswer & { readonly runs?: readonly string[] };

/** What {@link leaveOutConversations} took out of a copy. */
export type LeftOutCounts = {
  /** Facts, each with the whole of its correction chain. */
  readonly facts: number;
  /** The reasons they gave for forgetting a fact; the fact stays forgotten. */
  readonly forgetReasons: number;
  readonly wikiVersions: number;
  /**
   * Conversations' own working state, the files of a shared one that they wrote, the
   * requirements they asked for, and frozen proofs.
   */
  readonly workingMemory: number;
  /** Trash snapshots. */
  readonly trash: number;
  readonly evidenceQuotes: number;
  /** The work items that lost words such a conversation wrote, by id, sorted. */
  readonly workItems: readonly string[];
  /** Stores, and parts of one, that could not be read: each is left out whole. */
  readonly unread: number;
  /** Where those were, relative to the copy, sorted. */
  readonly unreadPlaces: readonly string[];
};

/** Remove what is at `path` in a copy, whatever its folders' modes: a link itself, never what it leads to. */
function removeWhole(path: string): void {
  if (!lstatSync(path).isDirectory()) {
    rmSync(path, { force: true });
    return;
  }
  chmodSync(path, 0o700);
  for (const name of readdirSync(path)) removeWhole(join(path, name));
  rmdirSync(path);
}

/**
 * Remove the locks in a folder of a copy, and what a system left there: no writer of the live
 * store is here, and none of it is a record.
 */
function removeLeftBehind(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile() && isLeftBehind(entry.name)) rmSync(join(dir, entry.name));
  }
}

/** A line of a fact file as the store writes it, and an older sync did: a fact, or ids. */
function isFactLine(line: unknown): boolean {
  if (isMemoryEntry(line) || isMemoryTombstone(line) || isMemoryAnnotation(line)) return true;
  const { v, archivedAt, line: kept } = (line ?? {}) as Readonly<Record<string, unknown>>;
  // A compaction keeps one it could not read as it was, in `raw`.
  return v === 1 && typeof archivedAt === "string" && kept !== undefined && isFactLine(kept);
}

/** A line of the trash's own record: which command put which snapshot back, and when. */
function isRestoredLine(line: unknown): boolean {
  const row = (line ?? {}) as Readonly<Record<string, unknown>>;
  const { v, at, snapshot, cmd } = row;
  return (
    v === 1 &&
    Object.keys(row).length === 4 &&
    typeof at === "string" &&
    typeof snapshot === "string" &&
    typeof cmd === "string" &&
    [at, snapshot, cmd].every((value) => /^[\w:.-]{1,128}$/.test(value))
  );
}

/**
 * What is done with a part nobody could read: a copy is thinner without it (`leave-out`); the
 * only one left may not lose it, so nothing goes on (`refuse`); or it is only named, and
 * nothing is written at all (`look`).
 */
type UnreadPart = "leave-out" | "refuse" | "look";

/** One copy as it is filtered. */
class StateCopy {
  readonly counts = {
    facts: 0,
    forgetReasons: 0,
    wikiVersions: 0,
    workingMemory: 0,
    trash: 0,
    evidenceQuotes: 0,
  };
  readonly workItems = new Set<string>();
  readonly unread = new Set<string>();
  readonly read: HarnessRead;
  /** The conversations that go, when they could be told. */
  private readonly named: readonly string[];

  constructor(
    private readonly dir: string,
    private readonly touched: TouchedInCopy,
    private readonly unreadPart: UnreadPart,
  ) {
    // The copy is the whole of what is read: nothing in the folder around it is looked at.
    this.read = new HarnessRead({
      harnessDir: dir,
      stateDirName: ".",
      hrn: UNREGISTERED_HRN,
      harnessName: "copy",
      sessionMaxAgeDays: 1,
    });
    this.named = [...touched.sessions].filter((id) => SESSION_ID_RE.test(id)).sort();
  }

  /** Whether what `session` left goes. */
  private goes(session: string | undefined): boolean {
    if (session === undefined) return false;
    return this.touched.undetermined || this.touched.sessions.has(session);
  }

  /** What is at `rel`, a link itself; `undefined` for nothing. Throws when that can't be told. */
  private at(rel: string): ReturnType<typeof lstatEntry> | undefined {
    try {
      return lstatEntry(join(this.dir, rel));
    } catch (cause) {
      const code = (cause as { code?: unknown } | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return undefined;
      throw cause;
    }
  }

  /** Whether anything is written: a look changes nothing. */
  private get writes(): boolean {
    return this.unreadPart !== "look";
  }

  /** Name a part nobody could read. Throws where nothing may be lost because of it. */
  private notRead(rel: string): void {
    if (this.unreadPart === "refuse") throw new Error(`${rel} could not be read`);
    this.unread.add(rel);
  }

  /** Take a part nobody could look in out of the copy whole. */
  private drop(rel: string): void {
    this.notRead(rel);
    if (this.writes) removeWhole(join(this.dir, rel));
  }

  /** Remove the locks in a folder of the copy, and what a system left there. */
  private unlock(dir: string): void {
    if (this.writes) removeLeftBehind(dir);
  }

  /**
   * Whether a folder of the copy's own is at `rel` and can be looked in. Anything else there
   * goes, and so does each link in it.
   */
  private isOpen(rel: string): boolean {
    const stats = this.at(rel);
    if (stats === undefined) return false;
    const links = stats.isDirectory() ? notFollowed(this.read, rel) : undefined;
    if (links === undefined) {
      this.drop(rel);
      return false;
    }
    for (const name of links) this.drop(relOf(rel, name));
    return true;
  }

  /** What a store's purge may take, inside this copy and nowhere else. */
  private grantFor(scope: ErasureScope): ErasureGrant {
    const rel = relative(realOr(this.dir), realOr(scope.root));
    if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) {
      throw new Error("knowledge-index: a store of this copy is kept outside it");
    }
    return { nonce: randomBytes(8).toString("hex"), digest: "copy", scopes: [scope] };
  }

  /** Filter one store by `filter`; what it can't answer for (`false`, a throw) goes whole. */
  private async store(places: readonly string[], filter: () => Promise<boolean>): Promise<void> {
    let whole = false;
    try {
      whole = await filter();
    } catch {
      // Not read whole.
    }
    if (whole) return;
    for (const rel of places) {
      if (this.at(rel) !== undefined) this.drop(rel);
    }
  }

  async filter(): Promise<void> {
    accessSync(this.dir, constants.R_OK | constants.X_OK);
    const customers = this.read.tenantsRoot;
    const roots = this.isOpen(customers) ? storeRoots(this.read) : [{ base: "." }];
    const known = new Set(roots.map(({ base }) => base));
    for (const name of this.read.names(customers, "dirs")) {
      // A name no customer has: no reader looks in it.
      if (!known.has(relOf(customers, name))) this.drop(relOf(customers, name));
    }
    for (const root of roots) {
      if (root.base !== "." && !this.isOpen(root.base)) continue;
      await this.facts(root);
      await this.wiki(root.base);
      await this.state(root.base);
      await this.trash(root.base);
    }
    await this.work();
  }

  private async facts(root: SpecStore["root"]): Promise<void> {
    const rel = relOf(root.base, "memories");
    if (!this.isOpen(rel)) return;
    const archive = relOf(rel, "archive");
    const archived = this.isOpen(archive) ? this.read.names(archive, "dirs", "facts") : [];
    const live = specStores(this.read)
      .filter((at) => at.rel === rel)
      .map(({ spec }) => spec);
    const rootDir = join(this.dir, rel);
    for (const name of this.read.names(rel, "files")) {
      if (!name.endsWith(".jsonl") || isLeftBehind(name)) continue;
      const file = relOf(rel, name);
      if (name === LEGACY_SHARED_FILE) {
        await this.store([file], async () => {
          this.factLines(file);
          return true;
        });
      }
      // A name no store has: no reader looks in it.
      else if (!isMemorySpecName(name)) this.drop(file);
    }
    for (const spec of new Set([...live, ...archived])) {
      if (isLeftBehind(`${spec}.jsonl`)) continue;
      const segments = relOf(archive, spec);
      await this.store([relOf(rel, `${spec}.jsonl`), segments], async () => {
        if (!isMemorySpecName(spec) || passedOver(this.read, segments) > 0) return false;
        this.unlock(rootDir);
        const store = createMemoryStore({ specName: spec, rootDir, now: () => new Date(0) });
        const facts = await loadSpecFacts({ root, rel, spec, store });
        const ids = new Set<string>();
        const entries = [...facts.live.map((item) => item.entry), ...facts.archived];
        const there = new Set(entries.map(({ id }) => id));
        for (const entry of entries) {
          const { sessionId, correctionOf } = entry.provenance ?? {};
          // What a correction whose first wording is not here was made of can't be told.
          const isLoose = correctionOf !== undefined && !there.has(correctionOf);
          if (!isLoose && !this.goes(sessionId)) continue;
          for (const id of facts.chainOf.get(entry.id) ?? [entry.id]) ids.add(id);
        }
        if (this.writes && ids.size > 0) {
          const targets = [...ids].sort();
          const scope = { store: "memory" as const, root: rootDir, spec, targets };
          await purge({ rootDir, specName: spec }, targets, this.grantFor(scope));
        }
        this.counts.facts += ids.size;
        for (const file of [
          relOf(rel, `${spec}.jsonl`),
          ...this.read.names(segments, "files").map((name) => relOf(segments, name)),
        ]) {
          if (file.endsWith(".jsonl")) this.factLines(file);
        }
        return true;
      });
    }
  }

  /** Take the lines that are none out of a file of facts, and the reasons that go. */
  private factLines(rel: string): void {
    this.editLines(rel, isFactLine, (line) => this.withoutReason(line as object));
  }

  /**
   * A line of a fact file without the reason a fact was forgotten for, when a conversation
   * that goes gave it, or nobody is named for it: no conversation, person or command. That a
   * conversation which goes forgot it is not said either.
   */
  private withoutReason(line: object): object {
    const { line: archived } = line as { readonly line?: object };
    if (archived !== undefined) {
      const left = this.withoutReason(archived);
      return left === archived ? line : { ...line, line: left };
    }
    if (!isMemoryTombstone(line)) return line;
    const { reason, session, by, cmd } = line;
    if (reason === undefined && session === undefined) return line;
    const goes =
      session !== undefined
        ? session === UNNAMED_SESSION || this.goes(session)
        : by === undefined && cmd === undefined;
    if (!goes) return line;
    if (reason !== undefined) this.counts.forgetReasons += 1;
    const { reason: _reason, session: _session, ...rest } = line;
    return rest;
  }

  /**
   * Take the lines out of a record file that are not `own`, the kinds its writer has: a torn
   * one, or another writer's, says no conversation. `edit` is asked of each that stays. What is
   * left ends its last line, so the next record is one of its own.
   */
  private editLines(
    rel: string,
    own: (line: unknown) => boolean,
    edit: (line: unknown) => unknown = (line) => line,
  ): void {
    if (this.read.sourceMark(rel) === "-") return;
    const text = this.read.text(rel, "facts");
    if (text === undefined) throw new Error(`${rel} could not be read`);
    const lines = text.split("\n");
    const kept = lines.flatMap((line) => {
      if (line.trim() === "") return [line];
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        return [];
      }
      if (!own(value)) return [];
      const left = edit(value);
      return [left === value ? line : JSON.stringify(left)];
    });
    const isShorter = kept.length < lines.length;
    if (isShorter) this.notRead(rel);
    const left = kept.join("\n");
    const next = isShorter && left !== "" && !left.endsWith("\n") ? `${left}\n` : left;
    if (this.writes && next !== text) this.write(rel, next);
  }

  private write(rel: string, text: string): void {
    const written = writeFileSafe(this.dir, rel, text, { overwrite: true, mode: 0o600 });
    if (!written.ok) throw new Error(`${rel} could not be written: ${written.reason}`);
  }

  /**
   * The stores of one area under `base`, once every folder there is one that can be looked in.
   * Each folder there is asked as one, also when none of a store's own files says that it is.
   */
  private places(
    base: string,
    area: "wiki" | "state",
  ): readonly { readonly rel: string; readonly rootDir: string; readonly name: string }[] {
    const rel = relOf(base, area);
    if (!this.isOpen(rel)) return [];
    for (const name of this.read.names(rel, "dirs")) {
      if (notFollowed(this.read, relOf(rel, name)) === undefined) this.drop(relOf(rel, name));
    }
    const stores = storePlaces(this.read, area).filter((place) => place.root.base === base);
    // An older tree has the one store's files right here.
    if (stores.some(({ spec }) => spec === "-")) return stores;
    const known = new Set(stores.map(({ name }) => name));
    const rest = this.read.names(rel, "dirs").filter((name) => !known.has(name));
    const rootDir = join(this.dir, rel);
    return [...stores, ...rest.map((name) => ({ rel: relOf(rel, name), rootDir, name }))];
  }

  private async wiki(base: string): Promise<void> {
    for (const { rel, rootDir, name } of this.places(base, "wiki")) {
      await this.store([rel], async () => {
        const versions = relOf(rel, "versions");
        const slugs = this.read.names(versions, "dirs").map((slug) => relOf(versions, slug));
        const folders = [rel, relOf(rel, "articles"), versions, ...slugs];
        if (folders.some((folder) => passedOver(this.read, folder) > 0)) return false;
        this.unlock(join(this.dir, rel));
        const at = { rootDir, specName: name };
        const { sessions, unread, orphans } = wikiConversations(at);
        if (unread > 0) return false;
        // Versions whose article is gone are a part of their own, and the rest is read.
        for (const slug of orphans) this.drop(relOf(versions, slug));
        const from = this.touched.undetermined ? sessions : this.named;
        // A version whose writer nobody can name goes with theirs.
        const written = versionsWrittenIn(at, from, { unnamed: true }).length;
        if (this.writes && written > 0) {
          const scope = { store: "wiki" as const, root: rootDir, spec: name, targets: from };
          await eraseVersions(at, { sessions: from, unnamed: true }, this.grantFor(scope));
        }
        if (this.writes) await renewIndex(at);
        this.counts.wikiVersions += written;
        return true;
      });
    }
  }

  private async state(base: string): Promise<void> {
    for (const { rel, rootDir, name } of this.places(base, "state")) {
      await this.store([rel], async () => {
        const at = { rootDir, specName: name };
        const { sessions, unread, isUnrecorded } = stateConversations(at);
        if (isUnrecorded && mayHaveLostRecords(this.touched)) return false;
        const from = this.touched.undetermined ? sessions : this.named;
        if (unread > 0 || passedOver(this.read, rel) > 0 || stateUnread(at, from) > 0) return false;
        for (const each of this.scopesOf(rel)) this.unlock(join(this.dir, each));
        const scope = { store: "continuity" as const, root: rootDir, spec: name, targets: from };
        if (!this.writes) return true;
        const grant = this.grantFor(scope);
        // A file whose writer nobody can name goes with theirs.
        const written = await purgeWrittenState(at, from, grant, { unnamed: true });
        this.counts.workingMemory += written + sumOf(await purgeSessions(at, from, grant));
        this.forgetWriters(rel);
        return true;
      });
    }
  }

  /** The scopes of the spec whose working state is at `rel`: its own, and each conversation's. */
  private scopesOf(rel: string): readonly string[] {
    const own = relOf(rel, "sessions");
    return [rel, ...this.read.names(own, "dirs").map((id) => relOf(own, id))];
  }

  /** Take out who wrote what is left of it: that goes like the people records of a copy. */
  private forgetWriters(rel: string): void {
    for (const scope of this.scopesOf(rel)) {
      const record = relOf(scope, WRITERS_FILE);
      if (this.at(record) !== undefined) rmSync(join(this.dir, record));
    }
  }

  private async trash(base: string): Promise<void> {
    const rel = relOf(base, "trash");
    if (!this.isOpen(rel)) return;
    const root = join(this.dir, base);
    if (this.touched.undetermined) {
      this.counts.trash += this.read.names(rel, "dirs").length;
      if (this.writes) removeWhole(join(this.dir, rel));
      return;
    }
    await this.store([rel], async () => {
      this.unlock(join(this.dir, rel));
      const { stamps, unread } = trashHolding(root, [...this.named, UNNAMED_SESSION], isLeftBehind);
      if (unread > 0) return false;
      this.editLines(relOf(rel, "restored.jsonl"), isRestoredLine);
      if (!this.writes) return true;
      const scope = { store: "trash" as const, root, targets: stamps };
      for (const stamp of stamps) await purgeTrashSnapshot(root, stamp, this.grantFor(scope));
      this.counts.trash += stamps.length;
      for (const stamp of this.read.names(rel, "dirs")) {
        const specs = relOf(rel, stamp, "state");
        for (const spec of this.read.names(specs, "dirs")) this.forgetWriters(relOf(specs, spec));
      }
      return true;
    });
  }

  /** The words of work items that these conversations wrote, or that are quoted from them. */
  private async work(): Promise<void> {
    const work = relOf("run", "control", "work");
    for (const folder of [relOf("run"), relOf("run", "control"), work]) {
      // Through a link nothing is a file of this copy.
      if (this.at(folder)?.isDirectory() !== true) return;
    }
    const titles = this.items(relOf(work, "items"));
    // A branch may have words of its item's title, and how a run closed an item is its own word.
    for (const records of ["workspaces", "publish"].map((name) => relOf(work, name))) {
      if (this.isOpen(records)) {
        await this.ledger(records, (line) => withoutTitleWords(line, (wi) => titles.has(wi)));
      }
    }
    await this.ledger(work, (line) => {
      const left = withoutReasonCode(line, (run) => this.runGoes(run));
      const { id } = line as { readonly id?: unknown };
      if (left !== line && typeof id === "string") this.workItems.add(id);
      return left;
    });
  }

  /**
   * Whether what `run` said goes: it is one of a conversation that goes, the line names no run,
   * or which runs are theirs was not said. A run that is named and that no record places with
   * them counts as another conversation's, and what it said stays.
   */
  private runGoes(run: string | undefined): boolean {
    const { undetermined, runs } = this.touched;
    return undetermined || run === undefined || runs === undefined || runs.includes(run);
  }

  /** Every line of the record segments right in `folder`, through `edit`. */
  private async ledger(folder: string, edit: (line: object) => object): Promise<void> {
    for (const name of this.read.names(folder, "files")) {
      if (!/^\d{6}\.jsonl$/.test(name)) continue;
      const rel = relOf(folder, name);
      const isRecord = (line: unknown) =>
        typeof line === "object" && line !== null && !Array.isArray(line);
      await this.store([rel], async () => {
        this.editLines(rel, isRecord, (line) => edit(line as object));
        return true;
      });
    }
  }

  /** Each revision of each item; answers the items whose title stays in all of them. */
  private items(items: string): ReadonlySet<string> {
    const titles = new Set<string>();
    if (!this.isOpen(items)) return titles;
    for (const wi of this.read.names(items, "dirs")) {
      const item = relOf(items, wi);
      if (!this.isOpen(item)) continue;
      this.unlock(join(this.dir, item));
      const names = this.read.names(item, "files").filter((each) => !isLeftBehind(each));
      // With no revision here, as where a copy was asked to leave them out, it can't be told.
      let keepsTitle = names.length > 0;
      for (const name of names) {
        const rel = relOf(item, name);
        // Each revision has its number for a name; another file is none.
        const revision = /^\d+\.json$/.test(name) ? this.read.json(rel) : undefined;
        if (revision === undefined) {
          keepsTitle = false;
          this.drop(rel);
          continue;
        }
        const own = withoutWordsOf(
          revision,
          (session) => session === UNNAMED_SESSION || this.goes(session),
        );
        keepsTitle &&= own.revision["title"] === revision["title"];
        const left = withoutEvidenceQuotes(own.revision, (session) => this.goes(session));
        if (!own.removed && left.removed === 0) continue;
        if (this.writes) this.write(rel, `${JSON.stringify(left.revision)}\n`);
        if (own.removed) this.workItems.add(wi);
        this.counts.evidenceQuotes += left.removed;
      }
      if (keepsTitle) titles.add(wi);
    }
    return titles;
  }
}

/**
 * Take what conversations that used a person's profile saved out of a state directory that is
 * a copy: the facts captured in them, each with its whole correction chain, live and archived;
 * the reasons they gave for forgetting one; the wiki versions they wrote, an article rolling
 * back to its newest version left; their working state, and each file of a shared one that
 * they wrote; the trash snapshots that hold any of it; and the words of a work item that they
 * wrote or that its evidence quotes from them, with what a branch's name has of its title.
 * What a run wrote without saying which conversation it was goes too, and so does the record
 * of who wrote the working state. In the harness's own stores and in each customer's. When
 * which ones used a profile can't be told (`undetermined`), everything in those stores that names a conversation
 * goes, the whole trash, and a spec's working state with a shared focus, plan or goals that
 * nobody is on record for, which counts as one that can't be read. A store that can't be read whole goes whole, counted in `unread`
 * and named in `unreadPlaces`. With `unreadPart: "refuse"`, for a copy that is the only one
 * left, it throws instead, before it takes anything. What such conversations left
 * in files of their own is `@crewhaus/harness-lifecycle`'s `peopleArtifactsIn` to name.
 *
 * It uses the erasure's own purges, each on a grant made here for a store inside `stateCopy`;
 * no other erasure is granted, no receipt is written, and nothing outside the copy is read.
 * Never for a live harness. With no such conversation it writes nothing. Throws when
 * `stateCopy` is a link, or no directory, and when a part of it could not be taken out: such
 * a copy is not one to keep.
 *
 * First consumers: `crewhaus state backup` on its staged files, and `crewhaus retire` on the
 * state it archived.
 */
export async function leaveOutConversations(
  stateCopy: string,
  touched: TouchedInCopy,
  options: { readonly unreadPart?: "leave-out" | "refuse" } = {},
): Promise<LeftOutCounts> {
  if (options.unreadPart === "refuse") {
    // Asked of all of it first: a purge writes a file again without a line it can't read.
    const [first] = await unreadForConversations(stateCopy, touched);
    if (first !== undefined) throw new Error(`knowledge-index: ${first} could not be read`);
  }
  return filterCopy(stateCopy, touched, options.unreadPart ?? "leave-out");
}

/**
 * The parts of a state directory's stores that {@link leaveOutConversations} could not read
 * whole, sorted: what it would leave out of a copy whole, or refuse. Where it is empty, only
 * what these conversations saved would go. Of the live directory or a copy: it writes nothing.
 *
 * First consumer: `crewhaus retire`, before it moves the state.
 */
export async function unreadForConversations(
  stateDir: string,
  touched: TouchedInCopy,
): Promise<readonly string[]> {
  return (await filterCopy(stateDir, touched, "look")).unreadPlaces;
}

async function filterCopy(
  stateDir: string,
  touched: TouchedInCopy,
  unreadPart: UnreadPart,
): Promise<LeftOutCounts> {
  const dir = resolve(stateDir);
  if (!lstatEntry(dir).isDirectory()) {
    throw new Error(`knowledge-index: ${stateDir} is not a directory of its own`);
  }
  const copy = new StateCopy(dir, touched, unreadPart);
  if (touched.undetermined || touched.sessions.size > 0) await copy.filter();
  const unreadPlaces = [...copy.unread].sort();
  const workItems = [...copy.workItems].sort();
  return { ...copy.counts, workItems, unread: unreadPlaces.length, unreadPlaces };
}
