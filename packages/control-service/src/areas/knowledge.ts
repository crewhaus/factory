/**
 * The knowledge area's running code (#520; `crewhaus/docs`
 * `module-briefs/335-knowledge-index.md`): what each change to what a harness knows left
 * behind, for a command whose outcome nobody saw. Home makes every one of these changes
 * itself, so no kind has an executor and recovery runs none of them again: it asks the store.
 *
 * - The stores name the command that changed them: a fact's and an article's author, a
 *   retired lesson, an erasure's record. Where a store keeps no name, the state it is in now
 *   is compared with what was asked for.
 * - A receipt holds no part of a request but a keyed digest, so what was asked for is found by
 *   making the digest again from each request it can have been ({@link asked}).
 * - What only Home can see (Thredz, the search index) is asked through the port the head
 *   lends, `observeExternal`. Without one the answer is `unknown`.
 *
 * Nothing here answers `done` or `not-done` from a store it could not read.
 */
import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  type ClearPlanEntry,
  type ContinuityScope,
  type TrashSnapshot,
  createContinuityStore,
  listTrash,
  parseTrashTimestamp,
  restoredBy,
} from "@crewhaus/continuity-store";
import { type CommandReceipt, SESSION_ID_PATTERN, parseRef } from "@crewhaus/control-contract";
import { type KnowledgeIdParts, parseKnowledgeId } from "@crewhaus/control-contract/knowledge";
import {
  controlPaths,
  harnessLedger,
  personalItemDigest,
  readDigestKey,
} from "@crewhaus/control-records";
import { openHangarRegistry, slugOf } from "@crewhaus/harness-registry";
import { resolveInside } from "@crewhaus/harness-supervisor";
import { type MemoryListItem, type MemoryStore, createMemoryStore } from "@crewhaus/memory-store";
import { openForReadSync } from "@crewhaus/tool-safety/fs";
import { type WikiArticle, type WikiStore, createWikiStore } from "@crewhaus/wiki-store";
import { askedRequest, harnessNames } from "../asked";
import type { AreaRuntime, ReconcileContext, Reconciler, Reconciliation } from "../executor";
import { ledgerNames } from "./delegation";

/** How many of an article's newest versions are looked at for the command's name. */
const VERSIONS = 200;
const RECORDS_MAX_BYTES = 8 * 1024 * 1024;

type Subject = {
  readonly dir: string;
  /** `hrn_…`. */
  readonly harness: string;
  readonly id: string;
  readonly parts: KnowledgeIdParts;
};

/** The item a receipt names, when it names one of this harness's. */
function subjectOf(receipt: CommandReceipt, ctx: ReconcileContext): Subject | undefined {
  const ref = parseRef(receipt.target);
  if ("error" in ref || ref.kind !== "knowledge" || ctx.harnessDir === undefined) return undefined;
  const parts = parseKnowledgeId(ref.id);
  return parts === undefined
    ? undefined
    : { dir: ctx.harnessDir, harness: ref.scope, id: ref.id, parts };
}

const external: Reconciler = async (receipt, ctx) =>
  (await ctx.observeExternal?.(receipt)) ?? "unknown";

/** A reconciler of one item. An article kept in Thredz is Home's to ask about. */
const ofItem =
  (
    observe: (
      at: Subject,
      receipt: CommandReceipt,
      ctx: ReconcileContext,
    ) => Promise<Reconciliation>,
  ): Reconciler =>
  async (receipt, ctx) => {
    const at = subjectOf(receipt, ctx);
    if (at === undefined) return "unknown";
    return at.parts.partition === undefined
      ? await observe(at, receipt, ctx)
      : await external(receipt, ctx);
  };

// ---------------------------------------------------------------------------
// What was asked for
// ---------------------------------------------------------------------------

type Request = {
  readonly item?: readonly string[];
  readonly body: Readonly<Record<string, unknown>>;
};

/** The first of these requests that is the one a receipt of this harness stands for. */
async function asked<T extends Request>(
  receipt: CommandReceipt,
  ctx: ReconcileContext,
  harness: string,
  requests: Iterable<T>,
): Promise<T | undefined> {
  const { harnessDir, hangarRoot } = ctx;
  if (harnessDir === undefined || hangarRoot === undefined) return undefined;
  const entry = openHangarRegistry({ root: hangarRoot }).get(harness);
  const names = harnessNames(
    harness,
    entry === undefined ? undefined : (entry.slug ?? slugOf(entry.specName)),
  );
  const every = function* () {
    for (const request of requests) {
      for (const h of names) {
        for (const item of request.item ?? [undefined]) {
          const params = { h, ...(item !== undefined ? { item } : {}) };
          yield { request, params, body: request.body };
        }
      }
    }
  };
  const found = await askedRequest(
    receipt,
    { ledger: { harness: harnessDir }, hangarRoot },
    every(),
  );
  return found?.request;
}

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------

/** A store of this harness, its folder really inside the harness. */
function rootOf(dir: string, name: "memories" | "wiki"): string | undefined {
  const root = resolveInside(dir, [".crewhaus", name]);
  if (root === undefined) return undefined;
  try {
    return lstatSync(root).isDirectory() ? root : undefined;
  } catch {
    return undefined;
  }
}

function factsOf({ dir, parts }: Subject): MemoryStore | undefined {
  const rootDir = parts.store === "facts" ? rootOf(dir, "memories") : undefined;
  return rootDir === undefined ? undefined : createMemoryStore({ specName: parts.spec, rootDir });
}

/** The fact a receipt's item id stands for: by its own id, or by its handle. */
async function factOf(
  at: Subject,
  items: readonly MemoryListItem[],
): Promise<MemoryListItem | undefined> {
  const named = items.find((each) => each.entry.id === at.parts.localId);
  if (named !== undefined) return named;
  const key = await readDigestKey(at.dir);
  if (key.state !== "present") return undefined;
  for (const each of items) {
    const handle = `mem_${await personalItemDigest(key.hmac, each.entry.id)}`;
    if (handle === at.parts.localId) return each;
  }
  return undefined;
}

const corrected = ofItem(async (at, receipt) => {
  const store = factsOf(at);
  if (store === undefined) return "unknown";
  const items = await store.list();
  const successor = items.find((each) => each.entry.provenance?.author?.cmd === receipt.id);
  if (successor === undefined) {
    // One corrected again and compacted since is in the archive only.
    for (const { line } of await store.history()) {
      const entry = line as { provenance?: { author?: { cmd?: unknown } } } | undefined;
      if (entry?.provenance?.author?.cmd === receipt.id) return "done";
    }
    return "not-done";
  }
  const before = successor.entry.provenance?.correctionOf;
  const old = items.find((each) => each.entry.id === before);
  if (old?.status === "live" && successor.status === "live") {
    // It stopped between the new fact and the old one's end. Writing the same correction
    // again finds the new fact and adds only what is missing.
    await store.supersede(old.entry.id, successor.entry.text, {
      reason: "Finished a correction that was interrupted.",
      by: receipt.actor,
      cmd: receipt.id,
    });
  }
  return "done";
});

const forgotten = ofItem(async (at) => {
  const items = await factsOf(at)?.list();
  const fact = items === undefined ? undefined : await factOf(at, items);
  if (fact === undefined) return "unknown";
  return fact.status === "live" ? "not-done" : "done";
});

const marked = ofItem(async (at, receipt, ctx) => {
  const items = await factsOf(at)?.list();
  const fact = items === undefined ? undefined : await factOf(at, items);
  if (fact === undefined) return "unknown";
  // It was asked for by the fact's own id, or by the handle its receipt names.
  const item = [at.id, at.id.replace(at.parts.localId, fact.entry.id)];
  const request = await asked(receipt, ctx, at.harness, [
    { item, body: { category: "person" } },
    { item, body: { category: null } },
  ]);
  if (request === undefined) return "unknown";
  return (fact.category ?? null) === request.body["category"] ? "done" : "not-done";
});

// ---------------------------------------------------------------------------
// Articles kept here
// ---------------------------------------------------------------------------

type Article = { readonly store: WikiStore; readonly current: WikiArticle };

async function articleOf({ dir, parts }: Subject): Promise<Article | undefined> {
  const rootDir = parts.store === "wiki" ? rootOf(dir, "wiki") : undefined;
  if (rootDir === undefined) return undefined;
  const store = createWikiStore({ specName: parts.spec, rootDir });
  const current = await store.get(parts.localId);
  return current === null ? undefined : { store, current };
}

/** A new version of an article names the command that wrote it. */
const versioned = ofItem(async (at, receipt) => {
  const article = await articleOf(at);
  if (article === undefined) return "unknown";
  const { store, current } = article;
  if (current.author?.cmd === receipt.id) return "done";
  for (let n = current.version - 1; n >= 1; n -= 1) {
    if (current.version - n > VERSIONS) return "unknown";
    if ((await store.getVersion(at.parts.localId, n))?.author?.cmd === receipt.id) return "done";
  }
  return "not-done";
});

/** Every version an article had, newest first: the one a request expected is among them. */
function* versionsOf({ current }: Article): Iterable<number> {
  for (let n = current.version; n >= 1 && current.version - n < VERSIONS; n -= 1) yield n;
}

const archived = ofItem(async (at, receipt, ctx) => {
  const article = await articleOf(at);
  if (article === undefined) return "unknown";
  const requests = function* () {
    for (const expectVersion of versionsOf(article)) {
      for (const archived of [true, false]) {
        yield { item: [at.id], body: { archived, expectVersion } };
      }
    }
  };
  const request = await asked(receipt, ctx, at.harness, requests());
  if (request === undefined) return "unknown";
  return (article.current.status === "archived") === request.body.archived ? "done" : "not-done";
});

const signalled = ofItem(async (at, receipt, ctx) => {
  const article = await articleOf(at);
  if (article === undefined) return "unknown";
  const { verified, confidence } = article.current;
  const requests = function* () {
    for (const expectVersion of versionsOf(article)) {
      for (const now of [{ verified, confidence }, { verified }, { confidence }]) {
        yield { item: [at.id], body: { ...now, expectVersion } };
      }
    }
  };
  // What was asked for, when it is what the article says now. Anything else may have been
  // changed since, or never happened.
  return (await asked(receipt, ctx, at.harness, requests())) !== undefined ? "done" : "unknown";
});

// ---------------------------------------------------------------------------
// Lessons, pins and erasures: records that name what was done
// ---------------------------------------------------------------------------

function recordsOf(dir: string, rel: string): readonly Record<string, unknown>[] | undefined {
  const read = openForReadSync(dir, rel, { maxBytes: RECORDS_MAX_BYTES, followLeafSymlink: false });
  if (!read.ok) return read.code === "not-found" ? [] : undefined;
  if (read.truncated) return undefined;
  return read.text.split("\n").flatMap((line) => {
    try {
      const row = JSON.parse(line) as unknown;
      return typeof row === "object" && row !== null ? [row as Record<string, unknown>] : [];
    } catch {
      return []; // a blank line, or one still landing
    }
  });
}

const retired = ofItem(async (at, receipt) => {
  const rows = recordsOf(at.dir, join(".crewhaus", "lessons", "retired.jsonl"));
  return rows?.some((row) => row["cmd"] === receipt.id || row["lesson"] === at.parts.localId)
    ? "done"
    : "unknown";
});

const kept = ofItem(async (at) => {
  let session: string | undefined;
  if (at.parts.store === "sessions") session = at.parts.localId;
  else if (at.parts.store === "wiki") session = (await articleOf(at))?.current.createdBy?.sessionId;
  else {
    const items = await factsOf(at)?.list();
    const fact = items === undefined ? undefined : await factOf(at, items);
    session = fact?.entry.provenance?.sessionId;
  }
  if (session === undefined) return "unknown";
  const read = openForReadSync(at.dir, join(".crewhaus", "retention.json"), {
    maxBytes: RECORDS_MAX_BYTES,
    followLeafSymlink: false,
  });
  if (!read.ok) return read.code === "not-found" ? "not-done" : "unknown";
  try {
    const { pins } = JSON.parse(read.text) as { pins?: unknown };
    return Array.isArray(pins) && pins.includes(session) ? "done" : "not-done";
  } catch {
    return "unknown";
  }
});

/** The erasure's own record names the command. Without one, some of it may have happened. */
const erased: Reconciler = (receipt, { harnessDir }) => {
  if (harnessDir === undefined) return "unknown";
  const dir = controlPaths(harnessDir).knowledgeErasuresDir;
  return ledgerNames(harnessLedger(harnessDir, { dir }), receipt.id) ? "done" : "unknown";
};

// ---------------------------------------------------------------------------
// Working memory
// ---------------------------------------------------------------------------

/**
 * The fingerprint `planClear` gives these files: a move to the trash keeps each file's place,
 * size and time, so a snapshot's files have the one the clear was asked with.
 */
function fingerprintOfFiles(files: readonly ClearPlanEntry[]): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return createHash("sha256")
    .update(JSON.stringify(sorted.map((file) => [file.path, file.size, file.mtimeMs])))
    .digest("hex");
}

function filesOf(trash: string, { ts, files }: TrashSnapshot): readonly ClearPlanEntry[] {
  return files.map((file) => {
    const { size, mtimeMs } = lstatSync(join(trash, ts, file));
    return { path: file.split("\\").join("/"), size, mtimeMs };
  });
}

const CLEARED_SCOPES = ["focus", "plans", "goals", "all"] as const;

/** Every clear that would find this working memory as it is now, each as its request. */
async function* clearsNow(root: string): AsyncGenerator<Request> {
  const rootDir = join(root, "state");
  const specs = readdirSync(rootDir, { withFileTypes: true }).filter((entry) =>
    entry.isDirectory(),
  );
  for (const { name: specName } of specs) {
    const scopes: ContinuityScope[] = [{ kind: "spec" }];
    const { sessions } = await createContinuityStore({ specName, rootDir }).listScopes();
    for (const sessionId of sessions) scopes.push({ kind: "session", sessionId });
    for (const scope of scopes) {
      const store = createContinuityStore({ specName, rootDir, scope });
      for (const each of CLEARED_SCOPES) {
        const { entries, fingerprint } = await store.planClear(each);
        if (entries.length === 0) continue;
        yield* clearRequests(
          specName,
          scope.kind === "session" ? scope.sessionId : undefined,
          [each],
          fingerprint,
        );
      }
    }
  }
}

/** The requests that ask for one clear: with its spec named, or left to the only one there is. */
function clearRequests(
  spec: string,
  session: string | undefined,
  scopes: readonly (typeof CLEARED_SCOPES)[number][],
  fingerprint: string,
): Request[] {
  return scopes.flatMap((scope) =>
    [{}, { spec }].map((named) => ({
      body: { scope, ...named, ...(session !== undefined ? { session } : {}), fingerprint },
    })),
  );
}

const STATE_FILE_RE = new RegExp(`^state/([^/]+)/(?:sessions/(${SESSION_ID_PATTERN})/)?`);

const cleared: Reconciler = async (receipt, ctx) => {
  const { harnessDir } = ctx;
  const root = harnessDir === undefined ? undefined : resolveInside(harnessDir, [".crewhaus"]);
  const target = parseRef(receipt.target);
  if (root === undefined || "error" in target) return "unknown";
  const accepted = Math.floor(Date.parse(receipt.acceptedAt) / 1000) * 1000;
  const snapshots = (await listTrash(root)).filter(
    ({ ts }) => (parseTrashTimestamp(ts) ?? 0) >= accepted,
  );
  for (const snapshot of snapshots) {
    const files = filesOf(join(root, "trash"), snapshot);
    const [, spec, session] = STATE_FILE_RE.exec(files[0]?.path ?? "") ?? [];
    if (spec === undefined) continue;
    const requests = clearRequests(spec, session, CLEARED_SCOPES, fingerprintOfFiles(files));
    if ((await asked(receipt, ctx, target.id, requests)) !== undefined) return "done";
  }
  // What was asked to go is still there, as it was. Anything else can be a clear whose
  // snapshot has left the trash since, or one that moved a part.
  const now: Request[] = [];
  try {
    for await (const request of clearsNow(root)) now.push(request);
  } catch {
    return "unknown";
  }
  return (await asked(receipt, ctx, target.id, now)) !== undefined ? "not-done" : "unknown";
};

const restored: Reconciler = async (receipt, ctx) => {
  const { harnessDir } = ctx;
  const root = harnessDir === undefined ? undefined : resolveInside(harnessDir, [".crewhaus"]);
  if (root === undefined) return "unknown";
  // A snapshot leaves the trash when it is put back, and when it is purged: only the record a
  // restore makes of its command tells the two apart.
  return (await restoredBy(receipt.id, root)) ? "done" : "unknown";
};

/** The knowledge area's entry. */
export const KNOWLEDGE_RUNTIME: AreaRuntime = {
  area: "knowledge",
  reconcilers: {
    "knowledge.facts.correct": corrected,
    "knowledge.facts.forget": forgotten,
    "knowledge.facts.mark": marked,
    "knowledge.wiki.revise": versioned,
    "knowledge.wiki.rollback": versioned,
    "knowledge.wiki.archive": archived,
    "knowledge.wiki.signals": signalled,
    "knowledge.lessons.retire": retired,
    "knowledge.evidence.keep": kept,
    "knowledge.working.clear": cleared,
    "knowledge.working.restore": restored,
    "knowledge.erase": erased,
    "knowledge.thredz.trash": external,
    "knowledge.thredz.untrash": external,
    "knowledge.thredz.save": external,
    "knowledge.thredz.index": external,
    "knowledge.records.revise": external,
    "knowledge.reindex": external,
  },
};
