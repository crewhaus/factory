/**
 * What only Home can see of a knowledge command whose outcome nobody saw: its own search
 * index. The control service asks through `ControlDeps.observeExternal`; it reads nothing
 * here itself.
 */
import type { CommandReceipt } from "@crewhaus/control-contract";
import { type Reconciliation, harnessOfTarget } from "@crewhaus/control-service";
import { Shard } from "@crewhaus/knowledge-index";

export type ObserverDeps = {
  readonly hangarRoot: string;
  /** The live directory of a registered harness. */
  readonly harnessDirOf: (hrn: string) => string | undefined;
};

/** An index built since the command was accepted is what it asked for. */
function reindexed(receipt: CommandReceipt, deps: ObserverDeps): Reconciliation {
  const hrn = harnessOfTarget(receipt.target);
  const dir = hrn === undefined ? undefined : deps.harnessDirOf(hrn);
  if (hrn === undefined || dir === undefined) return "unknown";
  const asOf = Shard.open(deps.hangarRoot, hrn, dir)?.meta.asOf;
  return asOf !== undefined && Date.parse(asOf) >= Date.parse(receipt.acceptedAt)
    ? "done"
    : "unknown";
}

/** Home's answer for the kinds whose effect it alone can see. */
export function homeObserver(
  deps: ObserverDeps,
): (receipt: CommandReceipt) => Promise<Reconciliation> {
  return async (receipt) => {
    if (receipt.kind === "knowledge.reindex") return reindexed(receipt, deps);
    return "unknown";
  };
}
