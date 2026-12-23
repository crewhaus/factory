/**
 * The search index of what each harness knows, kept up while Home runs (#520;
 * `crewhaus/docs` `module-briefs/335-knowledge-index.md`).
 *
 * One pass compares each harness's stores with what its index was built from, by a few
 * `stat`s, and builds again the index of a harness whose stores moved. A write moves its
 * harness to the front ({@link nudgeKnowledge}; another process leaves a marker), and runs a
 * pass for that harness itself ({@link indexedNow}), so its receipt says whether search
 * already shows the change.
 *
 * - **An index holds no words of something that is personal now.** A harness whose stores moved
 *   and whose index a pass does not build again has its index removed in that pass, and is
 *   first in the next one. Until then it is searched by names, and the answer says so.
 * - A harness that is retired or no longer registered has no index. One whose folder is only
 *   missing keeps it.
 * - A pass builds at most {@link PASS_BUILDS} indexes. One harness that cannot be read is
 *   warned about, by its id, and stops nothing: a build that failed was its turn, so it waits
 *   behind every harness that has not had one since.
 * - Runs, decisions and conversations change all the time, so a harness whose stores did not
 *   move is built again for them at most once a minute.
 *
 * Nothing here runs on a read, and it writes only under Home's `cache/`.
 */
import { HARNESS_ID_RE, type ReceiptEffect } from "@crewhaus/control-contract";
import { takeNudgeMarkers } from "@crewhaus/control-records";
import {
  type BuildAnswer,
  HarnessRead,
  type HarnessReadOptions,
  INDEX_PENDING,
  KNOWLEDGE_PROJECTION,
  Shard,
  type ThredzSource,
  buildShard,
  deleteShard,
  indexedHarnesses,
  knowledgeIndexEffect,
  searchedKinds,
} from "@crewhaus/knowledge-index";
import type { Sweep } from "../scheduler-host";
import { registerHomeSearchProviders, runCounts } from "../search-providers";
import { type HomePorts, knownHarnesses } from "../sweeps";
import { recheckConflictsOf } from "./knowledge-conflict-sweep";

/** How many indexes one pass builds. */
export const PASS_BUILDS = 4;
/** How long an index whose stores did not move stands before runs and conversations renew it. */
export const PROVIDERS_EVERY_MS = 60_000;
/** How long a write waits for its harness's index. The pass carries on past it. */
export const WRITE_WAIT_MS = 2_000;

export type IndexedHarness = { readonly id: string; readonly dir: string };

export type KnowledgePassOptions = {
  readonly hangarRoot: string;
  /** Every harness whose folder is there. One that is not in `registered` is passed over. */
  readonly harnesses: readonly IndexedHarness[];
  /**
   * Every harness that may have an index: registered and not retired, its folder there or
   * not. Absent: no index is removed for a harness that is not listed.
   */
  readonly registered?: readonly string[];
  readonly now: number;
  /** What Home last read of a harness's Thredz names. Absent: nothing of Thredz is indexed. */
  readonly thredzOf?: (harness: IndexedHarness) => ThredzSource | undefined;
  /** This harness and no other. */
  readonly only?: string;
  /** How many indexes to build. Default {@link PASS_BUILDS}. */
  readonly budget?: number;
  /** Build every index the pass looks at, moved or not. */
  readonly force?: boolean;
  readonly warn: (message: string) => void;
  /** Test seam: what builds an index. */
  readonly build?: typeof buildShard;
};

export type KnowledgePassReport = {
  readonly built: readonly string[];
  /** Harnesses left without an index: what it held could not be brought up to date now. */
  readonly dropped: readonly string[];
  readonly failed: readonly string[];
};

/**
 * Stores whose rows never become personal: a document or dataset is named by its file, and a
 * Thredz row by its name there. Every other store can leave out, or blank, a row it listed.
 */
const NEVER_PERSONAL: ReadonlySet<string> = new Set(["documents", "datasets", "thredz"]);

const nudged = new Set<string>();

/** What this process knows of the indexes it keeps, by Home's root and harness. */
const building = new Map<string, Promise<BuildAnswer>>();
/** Harnesses owed an index, in the order they came to be owed one. */
const owed = new Set<string>();
/** Harnesses whose last build failed: they wait their turn, owed an index or not. */
const failing = new Set<string>();
/** When each harness last had its turn. */
const turns = new Map<string, number>();
let turn = 0;

const keyOf = (hangarRoot: string, hrn: string): string => `${hangarRoot}\0${hrn}`;

/** Look at this harness first on the next pass, in this process. */
export function nudgeKnowledge(hrn: string): void {
  if (HARNESS_ID_RE.test(hrn)) nudged.add(hrn);
}

/** Test seam: forget every turn, nudge and debt. */
export function _resetKnowledgePassesForTest(): void {
  nudged.clear();
  building.clear();
  owed.clear();
  failing.clear();
  turns.clear();
  turn = 0;
}

function orderOf(opts: KnowledgePassOptions): readonly IndexedHarness[] {
  const live = new Map(opts.harnesses.map((harness) => [harness.id, harness]));
  if (opts.only !== undefined) {
    nudged.delete(opts.only);
    const one = live.get(opts.only);
    return one === undefined ? [] : [one];
  }
  const first = new Set<string>();
  for (const { id } of opts.harnesses) if (owed.has(keyOf(opts.hangarRoot, id))) first.add(id);
  for (const id of nudged) first.add(id);
  nudged.clear();
  for (const id of takeNudgeMarkers(opts.hangarRoot, [KNOWLEDGE_PROJECTION])) first.add(id);
  for (const id of [...first]) if (failing.has(keyOf(opts.hangarRoot, id))) first.delete(id);
  const turnOf = ({ id }: IndexedHarness): number => turns.get(keyOf(opts.hangarRoot, id)) ?? -1;
  const rest = opts.harnesses
    .filter(({ id }) => !first.has(id))
    .sort((a, b) => turnOf(a) - turnOf(b));
  return [...[...first].flatMap((id) => live.get(id) ?? []), ...rest];
}

/** What a harness's index needs now. */
type Need = {
  readonly build: boolean;
  /** What it holds may name something personal now: it does not stand another pass. */
  readonly drop: boolean;
};

function needOf(opts: KnowledgePassOptions, read: HarnessRead, dir: string): Need {
  const shard = Shard.open(opts.hangarRoot, read.hrn, dir);
  // One that is not there, or was built from another folder or is torn: none of it is kept.
  if (shard === undefined) return { build: true, drop: true };
  const changed = shard.changed(read);
  if (changed.size > 0) {
    return { build: true, drop: [...changed].some((name) => !NEVER_PERSONAL.has(name)) };
  }
  if (read.thredz === undefined && shard.meta.thredz !== "off") return { build: true, drop: false };
  const others =
    shard.changedProviders(read).size > 0 ||
    JSON.stringify(shard.meta.kinds) !== JSON.stringify(searchedKinds());
  const age = opts.now - Date.parse(shard.meta.asOf);
  return { build: others && !(age >= 0 && age < PROVIDERS_EVERY_MS), drop: false };
}

/** Build one index; a second build of the same one while it runs is that one. */
function buildOnce(
  opts: KnowledgePassOptions,
  key: string,
  read: HarnessReadOptions,
): Promise<BuildAnswer> {
  const running = building.get(key);
  if (running !== undefined) return running;
  const build = (opts.build ?? buildShard)({ ...read, hangarRoot: opts.hangarRoot }).finally(() =>
    building.delete(key),
  );
  building.set(key, build);
  return build;
}

/**
 * One pass over the harnesses, or over the one `only` names. It never throws: a harness that
 * cannot be indexed is warned about, and the rest are looked at.
 */
export async function knowledgePass(given: KnowledgePassOptions): Promise<KnowledgePassReport> {
  registerHomeSearchProviders();
  const kept = given.registered === undefined ? undefined : new Set(given.registered);
  const opts =
    kept === undefined
      ? given
      : { ...given, harnesses: given.harnesses.filter(({ id }) => kept.has(id)) };
  const built: string[] = [];
  const dropped: string[] = [];
  const failed: string[] = [];
  let budget = opts.budget ?? PASS_BUILDS;
  // One that has no index yet is looked at before the rest anyway: it never had its turn.
  const drop = (harness: IndexedHarness): void => {
    if (!deleteShard(opts.hangarRoot, harness.id)) return;
    owed.add(keyOf(opts.hangarRoot, harness.id));
    dropped.push(harness.id);
  };

  for (const harness of orderOf(opts)) {
    const key = keyOf(opts.hangarRoot, harness.id);
    let need: Need = { build: true, drop: true };
    let rechecked = false;
    const recheck = async (): Promise<void> => {
      if (rechecked || !need.drop) return;
      rechecked = true;
      await recheckConflictsOf(opts.hangarRoot, harness, opts.now);
    };
    try {
      // A build that began before this pass may not have seen what changed: it is waited
      // for, then looked at like any other index.
      await building.get(key)?.catch(() => undefined);
      const thredz = opts.thredzOf?.(harness);
      const options: HarnessReadOptions = {
        harnessDir: harness.dir,
        hrn: harness.id,
        now: () => new Date(opts.now),
        hangarRoot: opts.hangarRoot,
        countsRun: runCounts(opts.hangarRoot, harness, opts.now),
        ...(thredz !== undefined ? { thredz } : {}),
      };
      need = needOf(opts, new HarnessRead(options), harness.dir);
      await recheck();
      if (opts.force === true) need = { ...need, build: true };
      if (need.build) {
        if (budget <= 0) {
          if (need.drop) drop(harness);
          continue;
        }
        budget -= 1;
        const answer = await buildOnce(opts, key, options);
        if (!answer.ok) throw new Error(answer.code);
        built.push(harness.id);
      }
      owed.delete(key);
      failing.delete(key);
      turns.set(key, ++turn);
    } catch {
      // Its id and nothing else: a reason can hold a path.
      failed.push(harness.id);
      failing.add(key);
      turns.set(key, ++turn);
      opts.warn(`the search index of ${harness.id} could not be built`);
      try {
        if (need.drop) drop(harness);
        await recheck();
      } catch {
        opts.warn(`the search index of ${harness.id} could not be removed`);
      }
    }
  }

  if (opts.only === undefined && kept !== undefined) {
    for (const id of indexedHarnesses(opts.hangarRoot)) {
      if (kept.has(id)) continue;
      try {
        if (deleteShard(opts.hangarRoot, id)) dropped.push(id);
      } catch {
        opts.warn(`the search index of ${id} could not be removed`);
      }
    }
  }
  return { built, dropped, failed };
}

/** What a receipt says of search for a harness that is retired. */
const RETIRED: ReceiptEffect = {
  kind: "index",
  status: "skipped",
  note: "A retired harness is not in Home's search.",
};

/**
 * After a write to one harness's stores: bring its index up to date, waiting no longer than
 * `waitMs`, and answer what the write's receipt says of search. A build that fails, or takes
 * longer, leaves the write as it is. A retired harness has no index, so none is built.
 */
export async function indexedNow(
  opts: Omit<KnowledgePassOptions, "only" | "budget" | "harnesses"> & {
    readonly harness: IndexedHarness;
    readonly retired: boolean;
    readonly waitMs?: number;
    /** Test seam: the wait itself. */
    readonly timeUp?: () => Promise<void>;
  },
): Promise<ReceiptEffect> {
  const { harness, retired, waitMs = WRITE_WAIT_MS, timeUp, ...rest } = opts;
  if (retired) {
    try {
      deleteShard(rest.hangarRoot, harness.id);
    } catch {
      rest.warn(`the search index of ${harness.id} could not be removed`);
    }
    return RETIRED;
  }
  nudgeKnowledge(harness.id);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait =
    timeUp?.() ??
    new Promise<void>((done) => {
      timer = setTimeout(done, waitMs);
      (timer as { unref?: () => void }).unref?.();
    });
  try {
    await Promise.race([
      knowledgePass({ ...rest, harnesses: [harness], only: harness.id, budget: 1 }),
      wait,
    ]);
    return knowledgeIndexEffect({
      hangarRoot: rest.hangarRoot,
      hrn: harness.id,
      harnessDir: harness.dir,
    });
  } catch {
    return { kind: "index", status: "unknown", note: INDEX_PENDING };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Home's own sweep: one pass every two seconds. */
export const KNOWLEDGE_INDEX_SWEEP: Sweep<HomePorts> = {
  name: "knowledge-index",
  everyMs: 2_000,
  run: async ({ home, now, warn }) => {
    await knowledgePass({
      hangarRoot: home.hangarRoot,
      harnesses: home.liveHarnesses(),
      ...(home.registeredHarnesses !== undefined ? { registered: home.registeredHarnesses() } : {}),
      now,
      warn,
      ...(home.knowledgeThredz !== undefined ? { thredzOf: home.knowledgeThredz } : {}),
    });
  },
};

/**
 * The names kept in harnesses' Thredz workspaces: looked at every half minute, and asked for
 * when they are due. The asking is started and not waited for, so a workspace that does not
 * answer holds up no other sweep; the next pass of the index finds what came back.
 */
export const THREDZ_NAMES_SWEEP: Sweep<HomePorts> = {
  name: "knowledge-thredz-names",
  everyMs: 30_000,
  run: ({ home }) => {
    void home.refreshThredzNames?.(knownHarnesses(home));
  },
};
