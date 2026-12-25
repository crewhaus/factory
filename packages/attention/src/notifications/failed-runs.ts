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
import { msOf } from "../items";
import type { GroupRun, HarnessAttention } from "../types";
import { FAILURE_KINDS, type NotificationEvent, type NotificationKind } from "./legacy";

/**
 * How long an exit no group holds waits before it is told by itself: the supervisor records
 * the exit just before the run's own last row, and a run can end between two of Home's reads.
 */
export const EXIT_SETTLES_MS = 30_000;

/** The rule kind a failed run falls under, for a class that has one. */
const kindOf = (run: GroupRun): NotificationKind | undefined =>
  run.failureClass !== undefined && Object.hasOwn(FAILURE_KINDS, run.failureClass)
    ? FAILURE_KINDS[run.failureClass]
    : undefined;

/**
 * Whether an exit's run is in a group of its harness, as the kind the exit is: in any group,
 * open or cleared, and whoever may hear of it. Such a run is told with its group or not at all.
 */
export function groupedExits(
  attention: readonly HarnessAttention[],
): (event: NotificationEvent) => boolean {
  const grouped = new Set<string>();
  for (const { groups } of attention) {
    for (const run of groups.flatMap((g) => [...g.runs, ...(g.earlier ?? [])])) {
      const kind = kindOf(run);
      if (kind === undefined) continue;
      for (const id of [run.id, run.execution]) {
        if (id !== undefined) grouped.add(`${kind}|${run.harness}|${id}`);
      }
    }
  }
  return ({ exit, kind, harnessId }) =>
    exit !== undefined && grouped.has(`${kind}|${harnessId}|${exit.runId}`);
}

/** Whether an exit is so recent that its run's group may not hold it yet. */
export function justEnded({ exit }: NotificationEvent, now: number): boolean {
  const ended = msOf(exit?.endedAt ?? undefined);
  return ended !== undefined && Math.abs(now - ended) <= EXIT_SETTLES_MS;
}

/**
 * The rule kinds of the open runs behind a group's item, the newest run's first; none for an
 * item that is no such group. The item lists only some of its runs, so they are taken from
 * the groups its harnesses drafted.
 */
export function causeKinds(
  item: Pick<AttentionItem, "source" | "cause">,
  harnesses: readonly string[],
  attention: ReadonlyMap<string, HarnessAttention>,
): NotificationKind[] {
  const cause = item.source.kind === "runs" ? item.cause?.id : undefined;
  if (cause === undefined) return [];
  const runs = harnesses
    .flatMap((h) => attention.get(h)?.groups ?? [])
    .filter((g) => g.cause.id === cause && g.clearedAt === undefined)
    .flatMap((g) => g.runs)
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return [...new Set(runs.flatMap((run) => kindOf(run) ?? []))];
}
