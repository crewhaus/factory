/**
 * What Home remembers between ticks: of a condition while it holds, one episode for each time
 * it holds and within it how its count moved, or which harnesses fail for it; which failures
 * it told of; and which daily summaries quiet hours hold. Kept as claims on the delivery
 * ledger, so a restart keeps them and two processes share them, and read whole at the start
 * of a tick.
 *
 * - `state/<hash of the condition's key>`, published before the first notice of the episode is
 *   sent: `{id, key, count?}`, or `{id, key, rise, harnesses}` for a cause of failed runs. `id`
 *   is 16 random hex digits, not a time, because a condition can clear and hold again within
 *   a millisecond. The condition's notices carry the id in their key, so each episode's are
 *   its own and a retry keeps its id. The claim goes once the condition no longer holds.
 * - `level/<episode>-<n>`, `n` from 2, one for each change within an episode. Of a count:
 *   `{id: <episode>, count, rise}`, where `rise` is `n` when the count went up, else what it
 *   was before, so a notice goes when the count rises and a fall only moves what the next
 *   rise is measured from. Of a cause: `{id: <episode>, rise, harnesses}`, where a harness that
 *   starts to fail for it takes the next rise, and one that recovers keeps its own until it
 *   fails again. One whose open failures are all newer than those that were told has recovered
 *   in between, whether a tick saw it or not, and one a person set aside that failed since has
 *   happened again. A failure stamped ahead of the clock is kept as told at the time it was
 *   told (`at`), beside its own stamp (`ahead`), so it hides nothing that fails before the
 *   clock gets there and is not told once more then. The newest `n` holds and the older ones
 *   are removed.
 * - `told/<harness>-<n>`, what a harness's failures were told as: `{id: <harness>, told}`, for
 *   each kind of cause the time of the newest failure a notice stood for and that notice's
 *   key. A cause gets another id when a person repairs what it names, with the same failures
 *   behind it: those keep the key they were told under, so they are not told again, and what
 *   could not be sent yet still goes. The newest `n` holds.
 * - `held/<notice>`, made when quiet hours hold a daily summary: `{member, sink, date}`, the
 *   date it was due. It is what tells a summary that was held from one that was never due, so
 *   it can still go after midnight. It goes once the summary was sent or the planner finds it
 *   over.
 *
 * Every claim is made exclusively: whoever comes second reads the winner's and uses it. One
 * that cannot be read now is waited for; one whose file holds no claim any more is removed,
 * so that what it stood for can be told again.
 *
 * Everything that reads or writes these claims is here; the tick only calls it.
 */
import { randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { HARNESS_ID_RE } from "@crewhaus/control-contract";
import {
  type Ledger,
  expireClaim,
  expireClaimHeldBy,
  listClaims,
  publishClaim,
  readClaim,
  readRecordFile,
  withLedgerLock,
} from "@crewhaus/control-records";
import { resolveContained } from "@crewhaus/tool-safety/fs";
import type {
  EpisodeSeen,
  HarnessTold,
  HeldNotice,
  HeldSummary,
  OpenCause,
  Plan,
  PlannedNotice,
  Remembered,
} from "./plan";
import { NOTICE_SINKS, noticeIdOf, stateClaimOf } from "./records";

const EPISODE_RE = /^[0-9a-f]{16}$/;
const LEVEL_RE = /^level\/([0-9a-f]{16})-([1-9][0-9]{0,8})$/;
const TOLD_RE = /^told\/(hrn_[0-9a-f]{16})-([1-9][0-9]{0,8})$/;
const HELD_RE = /^held\/([0-9a-f]{32})$/;

const DATE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

/** How many kinds of failure a harness's `told` claim keeps, the newest first. */
const TOLD_KEPT = 64;
/** More of a claim than this is not read: none written here is as long. */
const CLAIM_READ_BYTES = 1024 * 1024;

const heldClaimOf = ({ member, sink, date }: HeldSummary): string =>
  `held/${noticeIdOf("digest", date, member, sink)}`;
const levelClaimOf = (episode: string, n: number): string => `level/${episode}-${n}`;
const toldClaimOf = (harness: string, n: number): string => `told/${harness}-${n}`;

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** One condition that is being told, as its claims have it. */
type Episode = EpisodeSeen & {
  /** The count last seen, for a condition that has one. */
  readonly count?: number;
  /** The newest level claimed; 1 is the state claim itself. */
  readonly level: number;
};

/** What a harness's failures of one kind were told as. */
type Told = {
  /** The newest failure a notice stood for. */
  readonly at: number;
  readonly rise: number;
  readonly key: string;
};
type ToldOf = { readonly n: number; readonly told: ReadonlyMap<string, Told> };

export type Memory = {
  /** What the claims say now, for the planner. */
  remembered(): Remembered;
  /**
   * Bring the claims up to `plan`: an episode for each condition it is about to tell of that
   * has none (`carried` says whether a notice's sink can carry it), and a level for each open
   * episode whose count or harnesses changed, told or not. True when a plan made now would
   * differ.
   */
  advance(plan: Plan, carried: (planned: PlannedNotice) => boolean): Promise<boolean>;
  /** Forget the episodes of conditions that `plan` no longer finds, and what no longer counts. */
  forget(plan: Plan): Promise<void>;
  /**
   * Remember each daily summary among `held`, the notices quiet hours hold that are still to
   * be sent, and forget those `plan` finds over and those that are `done`.
   */
  keepSummaries(
    plan: Plan,
    held: readonly HeldNotice[],
    done: (notice: string) => boolean,
  ): Promise<void>;
};

/** The harnesses of a cause as a claim holds them; `undefined` when that is not what it holds. */
function harnessesIn(raw: unknown): ReadonlyMap<string, HarnessTold> | undefined {
  if (!isObject(raw)) return undefined;
  const out = new Map<string, HarnessTold>();
  for (const [harness, told] of Object.entries(raw)) {
    if (!HARNESS_ID_RE.test(harness) || !isObject(told)) return undefined;
    const { open, rise, key, at, ahead } = told;
    if (typeof open !== "boolean" || !isCount(rise) || typeof key !== "string") return undefined;
    if (!isCount(at)) return undefined;
    out.set(harness, { open, rise, key, at, ...(isCount(ahead) ? { ahead } : {}) });
  }
  return out;
}

/**
 * Where a cause's episode stands once `cause` is what fails for it now. A harness that starts
 * to fail takes the next rise, all that start in one tick the same, unless its failures were
 * told before (`before`): it then keeps the key they were told under, until it fails again.
 * It starts again once none of the failures that were told is open any more, also when it was
 * never seen to recover: Home was closed, or could not read it. So it does when a person set
 * the cause aside after what was told, and it failed since. While all its failures are stamped
 * ahead of the clock, none of them starts it again. One that recovered stays as it was told.
 * One of `unread` keeps what is known of it. What was told at a time the clock has not reached,
 * because it was set back since, was told by now, of a failure stamped ahead. Pure.
 */
function joined(
  episode: Pick<Episode, "id" | "rise" | "harnesses">,
  cause: OpenCause,
  before: (harness: string) => Told | undefined,
  unread: ReadonlySet<string>,
  now: number,
): Required<Pick<Episode, "rise" | "harnesses">> & { readonly changed: boolean } {
  const known = episode.harnesses ?? new Map<string, HarnessTold>();
  const failing = new Map(cause.harnesses.map((runs) => [runs.harness, runs]));
  const next = new Map<string, HarnessTold>();
  let changed = false;
  for (const [harness, told] of known) {
    const open = told.open && (failing.has(harness) || unread.has(harness));
    const back = told.at > now;
    if (open !== told.open || back) changed = true;
    const times = { at: now, ahead: failing.get(harness)?.ahead ?? told.at };
    next.set(harness, { ...told, open, ...(back ? times : {}) });
  }
  let rise = episode.rise;
  const starting = new Map<string, Pick<HarnessTold, "at" | "ahead">>();
  for (const { harness, latest, since, newest, ahead, setAside } of cause.harnesses) {
    const was = next.get(harness);
    const told = before(harness);
    const fresh = told === undefined || (newest ?? latest) > told.at;
    let again = false;
    if (was?.open === true) {
      const own = was.key.startsWith(`${cause.key}|${episode.id}|`);
      const same = own
        ? since <= Math.max(was.at, told?.at ?? was.at) || since === was.ahead
        : !fresh;
      again = setAside !== undefined && setAside > was.at;
      if (newest === undefined || (same && !again)) continue;
    }
    changed = true;
    if (fresh || again) {
      starting.set(harness, { at: newest ?? now, ...(ahead !== undefined ? { ahead } : {}) });
      continue;
    }
    next.set(harness, { open: true, rise: told.rise, key: told.key, at: told.at });
    rise = Math.max(rise, told.rise);
  }
  if (starting.size > 0) rise += 1;
  for (const [harness, times] of starting) {
    next.set(harness, { open: true, rise, key: `${cause.key}|${episode.id}|${rise}`, ...times });
  }
  return { rise, harnesses: next, changed };
}

/** Read what Home remembers. Writes nothing. */
export function openMemory(ledger: Ledger, warn: (message: string) => void): Memory {
  const list = (
    kind: string,
    what: string,
  ): { readonly names: readonly string[]; readonly whole: boolean } => {
    const listed = listClaims(ledger, kind);
    if (!listed.ok) return { names: [], whole: false };
    if (listed.truncated) warn(`notifications: Home keeps more ${what} than one tick reads`);
    return { names: listed.names, whole: !listed.truncated };
  };

  const fileOf = (claim: string): string => join(ledger.claims, `${claim}.json`);
  /** Claims whose files can be read and hold none, and those from before there were episodes. */
  const damaged = new Set<string>();
  const outdated = new Set<string>();
  /**
   * A claim's record, `gone` when there is none, or `undefined` when it cannot be read now.
   * A file that opens and holds no claim says nothing about any condition.
   */
  const recordOf = (claim: string): Record<string, unknown> | "gone" | undefined => {
    const read = readClaim(ledger, claim);
    if (read.ok) return read.content.record;
    if (read.code === "not-found") return "gone";
    if (!readRecordFile(ledger.root, fileOf(claim), CLAIM_READ_BYTES).ok) return undefined;
    damaged.add(claim);
    return "gone";
  };

  // Levels before states: a level is made only after its episode's state claim, so a level
  // listed here whose state claim is not listed after it belongs to an episode that ended.
  const levels = list("level", "changes of conditions").names.flatMap((claim) => {
    const [, episode, n] = LEVEL_RE.exec(claim) ?? [];
    return episode === undefined ? [] : [{ claim, episode, n: Number(n) }];
  });
  const states = list("state", "conditions");
  /** Whether every state claim was listed and read, so that what is missing has ended. */
  let whole = states.whole;
  const open = new Map<string, Episode>();

  type Level = Pick<Episode, "count" | "rise" | "harnesses">;
  const levelOf = (claim: string, episode: string): Level | undefined => {
    const record = recordOf(claim);
    if (record === undefined || record === "gone" || record["id"] !== episode) return undefined;
    const { count, rise } = record;
    const harnesses = harnessesIn(record["harnesses"]);
    if (!isCount(rise) || (!isCount(count) && harnesses === undefined)) return undefined;
    return {
      rise,
      ...(isCount(count) ? { count } : {}),
      ...(harnesses !== undefined ? { harnesses } : {}),
    };
  };

  const readState = (
    claim: string,
  ): { readonly key: string; readonly episode: Episode } | "gone" | undefined => {
    const record = recordOf(claim);
    if (record === undefined || record === "gone") return record;
    const { id, key, count, rise } = record;
    if (typeof id !== "string" || !EPISODE_RE.test(id) || typeof key !== "string") {
      outdated.add(claim);
      return "gone";
    }
    const harnesses = harnessesIn(record["harnesses"]);
    const newest = levels.filter((l) => l.episode === id).sort((a, b) => b.n - a.n);
    const held = newest.map((l) => levelOf(l.claim, id)).find((l) => l !== undefined);
    return {
      key,
      episode: {
        id,
        rise: isCount(rise) ? rise : 1,
        ...(isCount(count) ? { count } : {}),
        ...(harnesses !== undefined ? { harnesses } : {}),
        ...held,
        level: newest[0]?.n ?? 1,
      },
    };
  };

  for (const claim of states.names) {
    const read = readState(claim);
    if (read === undefined) whole = false;
    else if (read !== "gone") open.set(read.key, read.episode);
  }

  const toldClaims = list("told", "harnesses it told of").names.flatMap((claim) => {
    const [, harness, n] = TOLD_RE.exec(claim) ?? [];
    return harness === undefined ? [] : [{ claim, harness, n: Number(n) }];
  });
  const toldIn = (claim: string): ReadonlyMap<string, Told> => {
    const record = recordOf(claim);
    const raw = record === undefined || record === "gone" ? undefined : record["told"];
    const out = new Map<string, Told>();
    for (const [scope, one] of isObject(raw) ? Object.entries(raw) : []) {
      if (!isObject(one)) continue;
      const { at, rise, key } = one;
      if (isCount(at) && isCount(rise) && typeof key === "string")
        out.set(scope, { at, rise, key });
    }
    return out;
  };
  const told = new Map<string, ToldOf>();
  for (const { claim, harness, n } of toldClaims) {
    if ((told.get(harness)?.n ?? 0) < n) told.set(harness, { n, told: toldIn(claim) });
  }
  /**
   * What stands for a cause among a harness's failures: its credential, whichever that is now,
   * or the cause itself, whose id a repair does not change.
   */
  const scopeOf = ({ kind, key }: OpenCause): string => (kind === "credential" ? kind : key);

  const summaries = new Map<string, HeldSummary>();
  for (const claim of list("held", "held summaries").names) {
    const record = recordOf(claim);
    if (record === undefined || record === "gone") continue;
    const { member, sink: named, date } = record;
    const sink = NOTICE_SINKS.find((s) => s === named);
    if (typeof member !== "string" || sink === undefined) continue;
    if (typeof date !== "string" || !DATE_RE.test(date)) continue;
    summaries.set(claim, { member, sink, date });
  }

  /** Remove the claims that stand for nothing, each only while that is still what it is. */
  const mend = async (): Promise<void> => {
    for (const claim of outdated) await expireClaim(ledger, claim, Number.MAX_SAFE_INTEGER);
    outdated.clear();
    for (const claim of damaged) {
      const removed = await withLedgerLock(ledger, () => {
        if (readClaim(ledger, claim).ok) return true;
        const at = resolveContained(ledger.root, fileOf(claim), { followLeaf: false });
        if (at.ok) unlinkSync(at.real);
        return at.ok || at.code === "not-found";
      }).catch(() => false);
      if (removed !== true) warn(`notifications: ${fileOf(claim)} is damaged and stays`);
    }
    damaged.clear();
  };

  const unreadable = (claim: string): string => `its claim cannot be read: ${fileOf(claim)}`;

  /** What a level or a state claim holds of an episode, beside its id. */
  const contentOf = ({ count, rise, harnesses }: Level) => ({
    ...(count !== undefined ? { count } : {}),
    rise,
    ...(harnesses !== undefined ? { harnesses: Object.fromEntries(harnesses) } : {}),
  });

  /** The episode of `key`, made now, or the one another process made first. */
  const begin = (
    key: string,
    count: number | undefined,
    cause: OpenCause | undefined,
    unread: ReadonlySet<string>,
    now: number,
  ): Episode | string => {
    const claim = stateClaimOf(key);
    const id = randomBytes(8).toString("hex");
    const { changed: _new, ...first } =
      cause === undefined
        ? { rise: 1, changed: true, ...(count !== undefined ? { count } : {}) }
        : joined({ id, rise: 0 }, cause, (h) => toldOf(h, cause), unread, now);
    const record =
      cause === undefined ? { ...(count !== undefined ? { count } : {}) } : contentOf(first);
    const published = publishClaim(ledger, claim, { id, key, ...record });
    if (published.ok) return { id, ...first, level: 1 };
    if (published.code !== "exists") return published.reason;
    const winner = readState(claim);
    return typeof winner === "object" ? winner.episode : unreadable(claim);
  };
  const toldOf = (harness: string, cause: OpenCause): Told | undefined =>
    told.get(harness)?.told.get(scopeOf(cause));

  /** `episode` at its next level, or as the one another process made has it. */
  const moved = (episode: Episode, to: (level: number) => Level): Episode | string => {
    const level = episode.level + 1;
    const next = to(level);
    const claim = levelClaimOf(episode.id, level);
    const published = publishClaim(ledger, claim, { id: episode.id, ...contentOf(next) });
    if (published.ok) {
      levels.push({ claim, episode: episode.id, n: level });
      return { ...episode, ...next, level };
    }
    if (published.code !== "exists") return published.reason;
    const winner = levelOf(claim, episode.id);
    return winner === undefined ? unreadable(claim) : { ...episode, ...winner, level };
  };

  /** Write down what a harness's failures were told as, the newest first. */
  const toldNow = (harness: string, all: ReadonlyMap<string, Told>): string | undefined => {
    const kept = new Map([...all].sort(([, a], [, b]) => b.at - a.at).slice(0, TOLD_KEPT));
    const n = (told.get(harness)?.n ?? 0) + 1;
    const claim = toldClaimOf(harness, n);
    const record = { id: harness, told: Object.fromEntries(kept) };
    const published = publishClaim(ledger, claim, record);
    if (!published.ok && published.code !== "exists") return published.reason;
    toldClaims.push({ claim, harness, n });
    told.set(harness, { n, told: published.ok ? kept : toldIn(claim) });
    return undefined;
  };

  /** What was told at a time the clock was set back from was told by `now`: see {@link joined}. */
  const setBack = (now: number): string | undefined => {
    let problem: string | undefined;
    for (const [harness, { told: all }] of [...told]) {
      if (![...all.values()].some(({ at }) => at > now)) continue;
      const moved = [...all].map(
        ([scope, one]) => [scope, { ...one, at: Math.min(one.at, now) }] as const,
      );
      const failed = toldNow(harness, new Map(moved));
      problem ??= failed;
    }
    return problem;
  };

  /** Keep what each harness's failures were told as, once what is told of them moved. */
  const keepTold = (causes: readonly OpenCause[]): string | undefined => {
    const moves = new Map<string, Map<string, Told>>();
    for (const cause of causes) {
      const harnesses = open.get(cause.key)?.harnesses;
      if (harnesses === undefined) continue;
      for (const { harness, newest } of cause.harnesses) {
        const now = harnesses.get(harness);
        const was = toldOf(harness, cause);
        if (now?.open !== true || newest === undefined) continue;
        if (was !== undefined && newest <= was.at && was.key === now.key) continue;
        const move = moves.get(harness) ?? new Map(told.get(harness)?.told);
        const at = Math.max(newest, was?.at ?? newest);
        moves.set(harness, move.set(scopeOf(cause), { at, rise: now.rise, key: now.key }));
      }
    }
    let problem: string | undefined;
    for (const [harness, move] of moves) {
      const failed = toldNow(harness, move);
      problem ??= failed;
    }
    return problem;
  };

  return {
    remembered: () => {
      const heldSummaries = new Map<string, HeldSummary[]>();
      for (const summary of summaries.values()) {
        const theirs = heldSummaries.get(summary.member) ?? [];
        heldSummaries.set(summary.member, [...theirs, summary]);
      }
      return {
        episodes: new Map(
          [...open].map(([key, { id, rise, harnesses }]) => [
            key,
            { id, rise, ...(harnesses !== undefined ? { harnesses } : {}) },
          ]),
        ),
        heldSummaries,
      };
    },

    advance: async (plan, carried) => {
      await mend();
      const conditions = new Map(plan.conditions.map((condition) => [condition.key, condition]));
      const causes = new Map(plan.causes.map((cause) => [cause.key, cause]));
      const unread = new Set(plan.unread);
      let changed = false;
      let problem = setBack(plan.now);
      const starting = new Set<string>();
      for (const planned of plan.notices) {
        const { stateKey } = planned;
        if (stateKey === undefined || open.has(stateKey) || starting.has(stateKey)) continue;
        if (carried(planned)) starting.add(stateKey);
      }
      for (const key of starting) {
        const begun = begin(key, conditions.get(key)?.count, causes.get(key), unread, plan.now);
        if (typeof begun === "string") {
          problem ??= begun;
          continue;
        }
        open.set(key, begun);
        changed = true;
      }
      for (const [key, { count, partial }] of conditions) {
        const episode = open.get(key);
        if (episode === undefined || count === undefined || episode.count === count) continue;
        // What was not read whole is no fall: the rest of it is as it was.
        if (partial === true && episode.count !== undefined && count < episode.count) continue;
        const rises = episode.count !== undefined && count > episode.count;
        const now = moved(episode, (level) => ({ count, rise: rises ? level : episode.rise }));
        if (typeof now === "string") {
          problem ??= now;
          continue;
        }
        open.set(key, now);
        if (now.rise !== episode.rise) changed = true;
      }
      for (const cause of causes.values()) {
        const episode = open.get(cause.key);
        if (episode === undefined) continue;
        const before = (h: string) => toldOf(h, cause);
        const { changed: moves, ...next } = joined(episode, cause, before, unread, plan.now);
        if (!moves) continue;
        const now = moved(episode, () => next);
        if (typeof now === "string") {
          problem ??= now;
          continue;
        }
        open.set(cause.key, now);
        changed = true;
      }
      problem ??= keepTold(plan.causes);
      if (problem !== undefined) {
        warn(
          `notifications: a condition could not be remembered, so its notice waits (${problem})`,
        );
      }
      return changed;
    },

    forget: async (plan) => {
      const present = new Set(plan.conditions.map(({ key }) => key));
      for (const [key, { id }] of [...open]) {
        if (present.has(key)) continue;
        // Only this episode's own claim: one another process opened since is left alone.
        const ended = await expireClaimHeldBy(ledger, stateClaimOf(key), id);
        if (ended.ok) open.delete(key);
      }
      const newest = new Map([...open.values()].map(({ id, level }) => [id, level]));
      for (const { claim, episode, n } of levels) {
        const level = newest.get(episode);
        const over = level === undefined ? whole : n < level;
        if (over) await expireClaimHeldBy(ledger, claim, episode);
      }
      for (const { claim, harness, n } of toldClaims) {
        if (n < (told.get(harness)?.n ?? 0)) await expireClaimHeldBy(ledger, claim, harness);
      }
    },

    keepSummaries: async (plan, held, done) => {
      for (const { reason, member, sink, key: date } of held) {
        if (reason !== "digest") continue;
        const claim = heldClaimOf({ member, sink, date });
        if (summaries.has(claim)) continue;
        const kept = publishClaim(ledger, claim, { member, sink, date });
        if (!kept.ok && kept.code !== "exists") {
          warn(`notifications: a held summary could not be remembered (${kept.reason})`);
        }
      }
      const over = new Set(plan.overSummaries.map(heldClaimOf));
      for (const claim of summaries.keys()) {
        const [, notice] = HELD_RE.exec(claim) ?? [];
        if (notice !== undefined && done(notice)) over.add(claim);
      }
      for (const claim of over) await expireClaim(ledger, claim, Number.MAX_SAFE_INTEGER);
    },
  };
}
