/**
 * Why a declined pull request was declined, as a person said it, once.
 *
 * The pull request tracker closes an item when its pull request is closed without merging,
 * and records only that. The reason is an `updated` line after that close, with a
 * `reasonCode`: the item stays closed, its outcome stays the tracker's, and nothing the
 * tracker reads changes. One question per close: an item that reopens and closes again is
 * asked about again.
 */
import {
  DECLINE_REASONS,
  type DeclineReason,
  type WorkDeclineReasonView,
} from "@crewhaus/control-contract";
import { OUTCOME_ACTOR, PR_CLOSED_REASON } from "./actors";
import type { FoldedWorkItem } from "./fold";

/** The code a skipped question is recorded under. */
export const DECLINE_REASON_SKIPPED = "skipped";

/** Whether `reason` is one of the answers this question takes. */
export function isDeclineAnswer(
  reason: unknown,
): reason is DeclineReason | typeof DECLINE_REASON_SKIPPED {
  return (
    reason === DECLINE_REASON_SKIPPED || (DECLINE_REASONS as readonly unknown[]).includes(reason)
  );
}

/**
 * Where the question stands for one item: `null` when there is nothing to ask, since the
 * item is open, or a person, not its pull request, closed it.
 */
export function declineReasonOf(item: FoldedWorkItem): WorkDeclineReasonView | null {
  if (item.state !== "closed") return null;
  const closedAt = item.history.findLastIndex(
    (line) => line.event === "closed" || line.event === "declined",
  );
  const close = item.history[closedAt];
  if (
    close?.event !== "closed" ||
    close.by !== OUTCOME_ACTOR ||
    close.reasonCode !== PR_CLOSED_REASON
  ) {
    return null;
  }
  const answer = item.history
    .slice(closedAt + 1)
    .find((line) => line.event === "updated" && isDeclineAnswer(line.reasonCode))?.reasonCode;
  if (answer === undefined) return { state: "ask" };
  return answer === DECLINE_REASON_SKIPPED
    ? { state: "skipped" }
    : { state: "answered", reason: answer as DeclineReason };
}
