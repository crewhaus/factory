/**
 * Two things a harness knows that disagree: finding them in one harness, and setting one side
 * aside once a person chose (#520; `crewhaus/docs` `module-briefs/335-knowledge-index.md`).
 * Home and `crewhaus inbox` use the same code over the same files; a change made from a
 * terminal leaves word for Home's search index, which Home takes on its next tick.
 *
 * - What is compared, and what never is, is `@crewhaus/knowledge-index`'s rule. This lends it
 *   the project sources that say when they happened, and says whether the harness reads its
 *   own wiki: an article of a harness that keeps its wiki in Thredz is never compared.
 * - Nothing is deleted. The losing fact is superseded and stays in history; the losing article
 *   is archived at the version it is at, and can be brought back. A project source is a record
 *   of what was read, so neither is touched: a fact here that says the losing value is
 *   corrected to the winning one, and where there is none only the choice is recorded.
 * - The conflict is looked for again before anything is written. One that is not there as the
 *   item names it, or a side that moved meanwhile, is refused as `stale`.
 * - Text from a project source becomes a fact only because a person chose it, one line, and
 *   only when the check of text from a source passes it again.
 */
import type { PreferRequest, StartAnswer } from "@crewhaus/attention/act";
import { classifyBoundary } from "@crewhaus/boundary-classifier";
import { type ReceiptEffect, parseRef } from "@crewhaus/control-contract";
import { projectDirOf, writeNudgeMarker } from "@crewhaus/control-records";
import {
  type ConflictOptions,
  type ConflictSource,
  type ConflictText,
  type FoundConflict,
  HarnessRead,
  type HarnessReadOptions,
  KNOWLEDGE_PROJECTION,
  type Statement,
  articlePlace,
  conflictMarks,
  conflictText,
  factPlace,
  factsSaying,
  knowledgeIndexEffect,
  readConflicts,
} from "@crewhaus/knowledge-index";
import {
  MemoryNotFoundError,
  MemoryNotLiveError,
  type MemoryStore,
  createMemoryStore,
} from "@crewhaus/memory-store";
import { projectStore } from "@crewhaus/tool-project/repo-discovery";
import { WikiVersionConflictError, createWikiStore } from "@crewhaus/wiki-store";
import { wikiAuthorityOf } from "./store-layout";

/** At most this many of the newest project sources are compared. */
export const CONFLICT_SOURCES_MAX = 5_000;

export type ConflictHarness = {
  readonly id: string;
  readonly dir: string;
};

/** The project sources a harness keeps that say when they happened. Reads only. */
function* sourcesOf(dir: string): Generator<ConflictSource> {
  const store = projectStore(dir);
  for (const row of store.sources({ state: "included", cap: CONFLICT_SOURCES_MAX }).rows) {
    // A file says no date, so nothing about it is older or newer.
    if (row.happenedAt === undefined) continue;
    const body = store.body(row.id);
    if (body === undefined) continue;
    yield {
      id: row.id,
      happenedAt: row.happenedAt,
      chunks: body.chunks.map(({ text, verdict }) => ({ text, verdict })),
    };
  }
}

const readOptionsOf = (harness: ConflictHarness, now: () => number): HarnessReadOptions => ({
  harnessDir: harness.dir,
  hrn: harness.id,
  now: () => new Date(now()),
});

const optionsOf = (dir: string): ConflictOptions => ({
  sources: () => sourcesOf(dir),
  localWiki: wikiAuthorityOf(dir) === "local",
});

/** Every conflict in what one harness knows, as it is now. Reads only. */
export function conflictsOf(
  harness: ConflictHarness,
  now: () => number,
): ReturnType<typeof readConflicts> {
  return readConflicts(new HarnessRead(readOptionsOf(harness, now)), optionsOf(harness.dir));
}

/** What one conflict is about and what its sides say now; `undefined` once it is gone. */
export function conflictTextOf(
  harness: ConflictHarness,
  rev: string,
  now: () => number,
): Promise<ConflictText | undefined> {
  return conflictText(new HarnessRead(readOptionsOf(harness, now)), optionsOf(harness.dir), rev);
}

/** What the files it is all compared from look like now: the same, and so are its conflicts. */
export function conflictMarksOf(harness: ConflictHarness, now: () => number): string {
  const read = new HarnessRead(readOptionsOf(harness, now));
  const sources = `${projectDirOf(harness.dir)}/sources`;
  return JSON.stringify([
    harness.dir,
    wikiAuthorityOf(harness.dir),
    conflictMarks(read),
    read.names(sources, "files").map((name) => [name, read.sourceMark(`${sources}/${name}`)]),
  ]);
}

// ---------------------------------------------------------------------------
// Keeping one side
// ---------------------------------------------------------------------------

/** What was asked about is not what is there now. Nothing was written. */
const STALE: StartAnswer = {
  ok: false,
  code: "conflict",
  reason: "stale",
  message: "One of them changed since this was asked. Nothing was changed. Look at them again.",
};

class Moved extends Error {}

const DONE: readonly ReceiptEffect[] = [{ kind: "knowledge", status: "done" }];

const itemIdOf = (ref: string): string => {
  const parsed = parseRef(ref);
  if ("error" in parsed) throw new Moved();
  return parsed.id;
};

type Writing = {
  readonly request: PreferRequest;
  readonly harness: ConflictHarness;
  readonly now: () => number;
  readonly read: HarnessReadOptions;
};

/** What each tombstone and successor says of the choice. */
const namedBy = ({ request }: Writing) => ({
  by: request.by,
  ...(request.cmd !== undefined ? { cmd: request.cmd } : {}),
});

type Held = { readonly store: MemoryStore; readonly factId: string; readonly storeId: string };

/** The store a fact is in, and its own id there. */
async function factAt(at: Writing, ref: string): Promise<Held> {
  const place = await factPlace(at.read, itemIdOf(ref));
  if (place === undefined || place.personal) throw new Moved();
  return {
    store: createMemoryStore({
      specName: place.specName,
      rootDir: place.rootDir,
      now: () => new Date(at.now()),
    }),
    factId: place.factId,
    storeId: `${place.rootDir}\0${place.specName}`,
  };
}

async function keepFact(at: Writing, winner: Statement, loser: Statement): Promise<void> {
  const [kept, gone] = [await factAt(at, winner.side.ref), await factAt(at, loser.side.ref)];
  if (kept.storeId !== gone.storeId) throw new Moved();
  const forgotten = await gone.store.forget(gone.factId, {
    supersededBy: kept.factId,
    reason: "conflict",
    ...namedBy(at),
  });
  if (forgotten.length === 0) throw new Moved();
}

async function keepArticle(at: Writing, loser: Statement): Promise<void> {
  const place = articlePlace(at.read, itemIdOf(loser.side.ref));
  if (place === undefined || loser.side.version === undefined) throw new Moved();
  const store = createWikiStore({
    specName: place.specName,
    rootDir: place.rootDir,
    now: () => new Date(at.now()),
  });
  await store.setStatus(place.slug, "archived", { expectedVersion: loser.side.version });
}

const CORRECTED = "A fact that said the other value now says this one.";
const NO_FACT = "No fact here said the other value, so only your choice is recorded.";

/**
 * Two project sources: the facts here under the same subject that say the losing value are
 * corrected to the winning statement. In each store at most one new fact is written.
 */
async function keepSource(
  at: Writing,
  { about }: FoundConflict,
  winner: Statement,
  loser: Statement,
): Promise<StartAnswer> {
  const read = () => new HarnessRead(at.read);
  const wrong = await factsSaying(read(), about, loser.value);
  if (wrong.length === 0) {
    return {
      ok: true,
      detail: NO_FACT,
      effects: [{ kind: "knowledge", status: "skipped", note: "no fact said the other value" }],
    };
  }
  const checked = await classifyBoundary(winner.text, { origin: "source" });
  if (checked.action === "redact") {
    return {
      ok: false,
      code: "conflict",
      reason: "unsafe_text",
      message: "The check of text from a source stopped this line, so no fact was changed to it.",
    };
  }
  // Where a fact already says the winning value, the wrong one is replaced by it.
  const right = new Map<string, string>();
  for (const each of await factsSaying(read(), about, winner.value)) {
    const { storeId, factId } = await factAt(at, each.side.ref);
    if (!right.has(storeId)) right.set(storeId, factId);
  }
  const reason = `conflict ${winner.side.ref}`;
  let changed = 0;
  for (const each of wrong) {
    try {
      const { store, storeId, factId } = await factAt(at, each.side.ref);
      const already = right.get(storeId);
      if (already === undefined) {
        const { successor } = await store.supersede(factId, winner.text, {
          reason,
          author: {
            kind: "operator",
            via: at.request.via === "cli" ? "cli" : "hangar",
            ...(at.request.cmd !== undefined ? { cmd: at.request.cmd } : {}),
          },
          ...namedBy(at),
        });
        right.set(storeId, successor.id);
      } else {
        const gone = await store.forget(factId, { supersededBy: already, reason, ...namedBy(at) });
        if (gone.length === 0) throw new Moved();
      }
      changed += 1;
    } catch (err) {
      // One that moved after another was corrected needs nothing more: it is not live.
      if (changed === 0 || !isMoved(err)) throw err;
    }
  }
  return { ok: true, detail: CORRECTED, effects: DONE };
}

const isMoved = (err: unknown): boolean =>
  err instanceof Moved ||
  err instanceof MemoryNotLiveError ||
  err instanceof MemoryNotFoundError ||
  err instanceof WikiVersionConflictError;

/**
 * Keep one side of a conflict and set the other aside, in the store that holds it. Refuses
 * with nothing written unless the conflict is there now, between the same two, as the item
 * names it. The stores lend no lock to a caller, so each write is also its own guard.
 */
export async function preferSide(
  request: PreferRequest,
  opts: { readonly harness: ConflictHarness; readonly now: () => number },
): Promise<StartAnswer> {
  const { harness, now } = opts;
  const { rev, a, b } = request.conflict;
  const found = (await conflictsOf(harness, now)).conflicts.find(
    ({ conflict }) => conflict.rev === rev && conflict.a.ref === a && conflict.b.ref === b,
  );
  if (found === undefined) return STALE;
  const at: Writing = { request, harness, now, read: readOptionsOf(harness, now) };
  const [winner, loser] = request.side === "a" ? [found.a, found.b] : [found.b, found.a];
  try {
    if (found.conflict.kind === "source") return await keepSource(at, found, winner, loser);
    if (found.conflict.kind === "wiki") await keepArticle(at, loser);
    else await keepFact(at, winner, loser);
    return { ok: true, effects: DONE };
  } catch (err) {
    if (isMoved(err)) return STALE;
    throw err;
  }
}

/**
 * {@link preferSide} from a process that is not Home: word is left that this harness's search
 * index is out of date, and the receipt says the index is renewed when Home next runs.
 */
export async function preferSideFromHere(
  request: PreferRequest,
  opts: {
    readonly harness: ConflictHarness;
    readonly hangarRoot: string;
    readonly now: () => number;
  },
): Promise<StartAnswer> {
  const { harness, hangarRoot } = opts;
  const done = await preferSide(request, opts);
  if (!done.ok || !done.effects?.some((each) => each.status === "done")) return done;
  writeNudgeMarker(hangarRoot, KNOWLEDGE_PROJECTION, harness.id);
  const index = knowledgeIndexEffect({ hangarRoot, hrn: harness.id, harnessDir: harness.dir });
  return { ...done, effects: [...done.effects, index] };
}
