/**
 * What Home remembers between ticks: of a condition while it holds, one episode for each time
 * it holds and within it how its count moved; and which daily summaries quiet hours hold.
 * Kept as claims on the delivery ledger, so a restart keeps them and two processes share
 * them, and read whole at the start of a tick.
 *
 * - `state/<hash of the condition's key>`, published before the first notice of the episode is
 *   sent: `{id, key, count?}`. `id` is 16 random hex digits, not a time, because a condition
 *   can clear and hold again within a millisecond. The condition's notices carry the id in
 *   their key, so each episode's are its own and a retry keeps its id. The claim goes once
 *   the condition no longer holds.
 * - `level/<episode>-<n>`, `n` from 2, one for each change of a counted condition's count:
 *   `{id: <episode>, count, rise}`. `rise` is `n` when the count went up, else what it was
 *   before, so a notice goes when the count rises and a fall only moves what the next rise is
 *   measured from. The newest `n` holds and the older ones are removed.
 * - `held/<notice>`, made when quiet hours hold a daily summary: `{member, sink, date}`, the
 *   date it was due. It is what tells a summary that was held from one that was never due, so
 *   it can still go after midnight. It goes once the planner finds it over.
 *
 * Every claim is made exclusively: whoever comes second reads the winner's and uses it.
 * Everything that reads or writes these claims is here; the tick only calls it.
 */
import { randomBytes } from "node:crypto";
import {
  type Ledger,
  expireClaim,
  expireClaimHeldBy,
  listClaims,
  publishClaim,
  readClaim,
} from "@crewhaus/control-records";
import type { HeldSummary, Plan, PlannedNotice, Remembered } from "./plan";
import { NOTICE_SINKS, noticeIdOf, stateClaimOf } from "./records";

const EPISODE_RE = /^[0-9a-f]{16}$/;
const LEVEL_RE = /^level\/([0-9a-f]{16})-([1-9][0-9]{0,8})$/;

const DATE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

const heldClaimOf = ({ member, sink, date }: HeldSummary): string =>
  `held/${noticeIdOf("digest", date, member, sink)}`;
const levelClaimOf = (episode: string, n: number): string => `level/${episode}-${n}`;

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);

/** One condition that is being told, as its claims have it. */
type Episode = {
  readonly id: string;
  /** The count last seen, for a condition that has one. */
  readonly count?: number;
  /** Which rise its notices are of; the first notice's is 1. */
  readonly rise: number;
  /** The newest level claimed; 1 is the state claim itself. */
  readonly level: number;
};

export type Memory = {
  /** What the claims say now, for the planner. */
  remembered(): Remembered;
  /**
   * Bring the claims up to `plan`: an episode for each condition it is about to tell of that
   * has none (`carried` says whether a notice's sink can carry it), and a level for each open
   * episode whose count changed, told or not. True when a plan made now would differ.
   */
  advance(plan: Plan, carried: (planned: PlannedNotice) => boolean): Promise<boolean>;
  /**
   * Forget the episodes of conditions that `plan` no longer finds, except those `kept` says
   * this tick could not judge, and every level that no longer counts.
   */
  forget(plan: Plan, kept: (key: string) => boolean): Promise<void>;
  /** Remember each daily summary `plan` finds held, and forget those it finds over. */
  keepSummaries(plan: Plan): Promise<void>;
};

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

  // Levels before states: a level is made only after its episode's state claim, so a level
  // listed here whose state claim is not listed after it belongs to an episode that ended.
  const levels = list("level", "changes of counts").names.flatMap((claim) => {
    const [, episode, n] = LEVEL_RE.exec(claim) ?? [];
    return episode === undefined ? [] : [{ claim, episode, n: Number(n) }];
  });
  const states = list("state", "conditions");
  /** Whether every state claim was listed and read, so that what is missing has ended. */
  let whole = states.whole;
  const open = new Map<string, Episode>();
  /** State claims with no episode, made by a Home from before there were any. */
  const outdated = new Set<string>();

  const levelOf = (claim: string, episode: string): Pick<Episode, "count" | "rise"> | undefined => {
    const read = readClaim(ledger, claim);
    if (!read.ok) return undefined;
    const { id, count, rise } = read.content.record;
    return id === episode && isCount(count) && isCount(rise) ? { count, rise } : undefined;
  };

  const readState = (
    claim: string,
  ): { readonly key: string; readonly episode: Episode } | "outdated" | "gone" | undefined => {
    const read = readClaim(ledger, claim);
    if (!read.ok) return read.code === "not-found" ? "gone" : undefined;
    const { id, key, count } = read.content.record;
    if (id === undefined) return "outdated";
    if (typeof id !== "string" || !EPISODE_RE.test(id) || typeof key !== "string") return undefined;
    const newest = levels.filter((l) => l.episode === id).sort((a, b) => b.n - a.n);
    const held = newest.map((l) => levelOf(l.claim, id)).find((l) => l !== undefined);
    return {
      key,
      episode: {
        id,
        rise: 1,
        ...(isCount(count) ? { count } : {}),
        ...held,
        level: newest[0]?.n ?? 1,
      },
    };
  };

  for (const claim of states.names) {
    const read = readState(claim);
    if (read === undefined) whole = false;
    else if (read === "outdated") outdated.add(claim);
    else if (read !== "gone") open.set(read.key, read.episode);
  }

  const summaries = new Map<string, HeldSummary>();
  for (const claim of list("held", "held summaries").names) {
    const read = readClaim(ledger, claim);
    if (!read.ok) continue;
    const { member, sink: named, date } = read.content.record;
    const sink = NOTICE_SINKS.find((s) => s === named);
    if (typeof member !== "string" || sink === undefined) continue;
    if (typeof date !== "string" || !DATE_RE.test(date)) continue;
    summaries.set(claim, { member, sink, date });
  }

  /** The episode of `key`, made now, or the one another process made first. */
  const begin = async (key: string, count: number | undefined): Promise<Episode | string> => {
    const claim = stateClaimOf(key);
    if (outdated.has(claim)) {
      const removed = await expireClaim(ledger, claim, Number.MAX_SAFE_INTEGER);
      if (!removed.ok) return removed.reason;
      outdated.delete(claim);
    }
    const counted = count !== undefined ? { count } : {};
    const id = randomBytes(8).toString("hex");
    const published = publishClaim(ledger, claim, { id, key, ...counted });
    if (published.ok) return { id, ...counted, rise: 1, level: 1 };
    if (published.code !== "exists") return published.reason;
    const winner = readState(claim);
    return typeof winner === "object" ? winner.episode : "its claim cannot be read";
  };

  /** `episode` once its count is `count`: the next level, or the one another process made. */
  const moved = (episode: Episode, count: number): Episode | string => {
    const level = episode.level + 1;
    const rise = episode.count !== undefined && count > episode.count ? level : episode.rise;
    const claim = levelClaimOf(episode.id, level);
    const published = publishClaim(ledger, claim, { id: episode.id, count, rise });
    if (published.ok) {
      levels.push({ claim, episode: episode.id, n: level });
      return { ...episode, count, rise, level };
    }
    if (published.code !== "exists") return published.reason;
    const winner = levelOf(claim, episode.id);
    return winner === undefined ? "its claim cannot be read" : { ...episode, ...winner, level };
  };

  return {
    remembered: () => {
      const heldSummaries = new Map<string, HeldSummary[]>();
      for (const summary of summaries.values()) {
        const theirs = heldSummaries.get(summary.member) ?? [];
        heldSummaries.set(summary.member, [...theirs, summary]);
      }
      return {
        episodes: new Map([...open].map(([key, { id, rise }]) => [key, { id, rise }])),
        heldSummaries,
      };
    },

    advance: async (plan, carried) => {
      const counts = new Map(plan.conditions.map(({ key, count }) => [key, count]));
      let changed = false;
      let problem: string | undefined;
      const starting = new Set<string>();
      for (const planned of plan.notices) {
        const { stateKey } = planned;
        if (stateKey === undefined || open.has(stateKey) || starting.has(stateKey)) continue;
        if (carried(planned)) starting.add(stateKey);
      }
      for (const key of starting) {
        let begun: Episode | string;
        try {
          begun = await begin(key, counts.get(key));
        } catch (err) {
          begun = err instanceof Error ? err.message : String(err);
        }
        if (typeof begun === "string") {
          problem ??= begun;
          continue;
        }
        open.set(key, begun);
        changed = true;
      }
      for (const [key, count] of counts) {
        const episode = open.get(key);
        if (episode === undefined || count === undefined || episode.count === count) continue;
        const now = moved(episode, count);
        if (typeof now === "string") {
          problem ??= now;
          continue;
        }
        open.set(key, now);
        if (now.rise !== episode.rise) changed = true;
      }
      if (problem !== undefined) {
        warn(
          `notifications: a condition could not be remembered, so its notice waits (${problem})`,
        );
      }
      return changed;
    },

    forget: async (plan, kept) => {
      const present = new Set(plan.conditions.map(({ key }) => key));
      for (const claim of outdated) await expireClaim(ledger, claim, Number.MAX_SAFE_INTEGER);
      for (const [key, { id }] of [...open]) {
        if (present.has(key) || kept(key)) continue;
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
    },

    keepSummaries: async (plan) => {
      for (const { reason, member, sink, key: date } of plan.held) {
        if (reason !== "digest") continue;
        const claim = heldClaimOf({ member, sink, date });
        if (summaries.has(claim)) continue;
        const kept = publishClaim(ledger, claim, { member, sink, date });
        if (!kept.ok && kept.code !== "exists") {
          warn(`notifications: a held summary could not be remembered (${kept.reason})`);
        }
      }
      for (const over of plan.overSummaries) {
        await expireClaim(ledger, heldClaimOf(over), Number.MAX_SAFE_INTEGER);
      }
    },
  };
}
