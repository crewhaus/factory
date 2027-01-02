/**
 * Failed runs told by their cause: while runs keep failing for one reason, the group they
 * fold into is one notice, not one for each run. A run's exit is told by itself only when no
 * group holds the run.
 *
 * An exit is named by the execution the supervisor started, a group's runs by the ids their
 * own ledger gave them; the row a run writes when it starts names its execution, and that is
 * what joins the two. Which rule a run falls under comes from its failure class, not from
 * its group's cause: one credential can fail with either of two. Pure.
 */
import type { AttentionItem } from "@crewhaus/control-contract";
import { msOf, timeOf } from "../items";
import type { GroupRun, HarnessAttention } from "../types";
import { FAILURE_KINDS, type NotificationEvent, type NotificationKind } from "./legacy";

/**
 * How long an exit no group holds waits before it is told by itself: the supervisor records
 * the exit just before the run's own last row, and a run can end between two of Home's reads.
 */
export const EXIT_SETTLES_MS = 30_000;

/**
 * How many causes one harness is told of one by one: those it is told of already, then those
 * with its newest failures. What else it fails for is one notice for the harness, so while it
 * keeps failing its own records cannot make any number, however many ticks that lasts.
 */
export const CAUSES_PER_HARNESS = 20;

/** The rule kind a failed run falls under, for a class that has one. */
const kindOf = (run: GroupRun): NotificationKind | undefined =>
  run.failureClass !== undefined && Object.hasOwn(FAILURE_KINDS, run.failureClass)
    ? FAILURE_KINDS[run.failureClass]
    : undefined;

/** The open runs of one cause in one harness that a rule is about, by when they failed. */
export type CauseRuns = {
  /** The newest failure's time, however it is stamped. */
  readonly latest: number;
  /**
   * The oldest one's: when it is later than a failure that was told, that one is over. It is
   * ahead of the clock only when they all are.
   */
  readonly since: number;
  /** The newest that is not ahead of the clock, when there is one. */
  readonly newest?: number;
  /** The oldest that is ahead of the clock, when there is one. */
  readonly ahead?: number;
  /** When a person set the cause aside in this harness, if it failed for it again since. */
  readonly setAside?: number;
};

/** The runs of several causes in one harness, as those of one. */
export function together(all: readonly CauseRuns[]): CauseRuns {
  const times = (of: "newest" | "ahead" | "setAside") =>
    all.flatMap((runs) => (runs[of] === undefined ? [] : [runs[of]]));
  const [newest, ahead, setAside] = [times("newest"), times("ahead"), times("setAside")];
  return {
    latest: Math.max(...all.map((runs) => runs.latest)),
    since: Math.min(...all.map((runs) => runs.since)),
    ...(newest.length > 0 ? { newest: Math.max(...newest) } : {}),
    ...(ahead.length > 0 ? { ahead: Math.min(...ahead) } : {}),
    ...(setAside.length > 0 ? { setAside: Math.max(...setAside) } : {}),
  };
}

/** The failed runs of some harnesses, looked through once. */
export type FailedRuns = {
  /**
   * Whether an exit's run is in a group of its harness, as the kind the exit is: in any group,
   * open or cleared, and whoever may hear of it. Such a run is told with its group or not at all.
   */
  covers(event: NotificationEvent): boolean;
  /**
   * The rule kinds of the open runs behind a group's item in these harnesses, the newest run's
   * first; none for an item that is no such group. The item lists only some of its runs, so
   * they are taken from the groups its harnesses drafted.
   */
  kinds(
    item: Pick<AttentionItem, "source" | "cause">,
    harnesses: readonly string[],
  ): NotificationKind[];
  /** The open runs behind a group's item in one harness, when a rule is about any. */
  open(item: Pick<AttentionItem, "source" | "cause">, harness: string): CauseRuns | undefined;
};

export function failedRunsOf(attention: readonly HarnessAttention[], now: number): FailedRuns {
  const grouped = new Set<string>();
  const open = new Map<string, CauseRuns & { readonly kinds: Map<NotificationKind, number> }>();
  for (const { harness, groups } of attention) {
    for (const group of groups) {
      for (const run of [...group.runs, ...(group.earlier ?? [])]) {
        const kind = kindOf(run);
        if (kind === undefined) continue;
        for (const id of [run.id, run.execution]) {
          if (id !== undefined) grouped.add(`${kind}|${harness}|${id}`);
        }
      }
      if (group.clearedAt !== undefined) continue;
      const key = `${harness}|${group.cause.id}`;
      const before = open.get(key);
      const kinds = before?.kinds ?? new Map<NotificationKind, number>();
      const found: CauseRuns[] = before === undefined ? [] : [before];
      for (const run of group.runs) {
        const kind = kindOf(run);
        if (kind === undefined) continue;
        const at = msOf(run.at) ?? 0;
        kinds.set(kind, Math.max(at, kinds.get(kind) ?? at));
        found.push({ latest: at, since: at, ...(at <= now ? { newest: at } : { ahead: at }) });
      }
      if (found.length > 0) open.set(key, { ...together(found), kinds });
    }
  }
  const runsOf = (item: Pick<AttentionItem, "source" | "cause">, harness: string) =>
    item.source.kind === "runs" && item.cause !== undefined
      ? open.get(`${harness}|${item.cause.id}`)
      : undefined;
  return {
    covers: ({ exit, kind, harnessId }) =>
      exit !== undefined && grouped.has(`${kind}|${harnessId}|${exit.runId}`),
    kinds: (item, harnesses) => {
      const newest = new Map<NotificationKind, number>();
      for (const harness of harnesses) {
        for (const [kind, at] of runsOf(item, harness)?.kinds ?? []) {
          newest.set(kind, Math.max(at, newest.get(kind) ?? at));
        }
      }
      return [...newest].sort(([, a], [, b]) => b - a).map(([kind]) => kind);
    },
    open: (item, harness) => {
      const runs = runsOf(item, harness);
      if (runs === undefined) return undefined;
      const { kinds: _kinds, ...times } = runs;
      return times;
    },
  };
}

/** Whether an exit is so recent that its run's group may not hold it yet. */
export function justEnded({ exit }: NotificationEvent, now: number): boolean {
  // The harness writes this record, so what stands there is a time only when it reads as one.
  const ended = msOf(timeOf(exit?.endedAt));
  return ended !== undefined && Math.abs(now - ended) <= EXIT_SETTLES_MS;
}
