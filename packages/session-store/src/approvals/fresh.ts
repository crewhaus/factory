/**
 * The request asked in the place of one that was superseded: what every reader makes of the
 * supersede claim, and what the writer parks.
 */
import type { RunStarter } from "@crewhaus/control-contract";
import type { ApprovalPlace, ApprovalToPersist, PendingApproval } from "../index";

/** What a spend that retired a grant knows now, so the request asked in its place is bound to it. */
export type Rebind = {
  readonly runId: string;
  readonly starter?: RunStarter;
  readonly deploymentId?: string;
  readonly specHash?: string;
  readonly resourceRevision?: string;
  readonly places: ReadonlyArray<ApprovalPlace>;
};

/** The binding of a request asked in place of one whose grant was refused at the spend. */
function reboundBinding(record: PendingApproval, rebind: Rebind): ApprovalToPersist["binding"] {
  const old: unknown = record.binding;
  if (typeof old !== "object" || old === null) return undefined;
  const { resumeScope, sessionId, workItem } = old as Partial<Record<string, unknown>>;
  if (typeof resumeScope !== "string" || typeof sessionId !== "string") return undefined;
  const bound = typeof rebind.resourceRevision === "string" && rebind.resourceRevision !== "";
  return {
    runId: rebind.runId,
    resumeScope,
    sessionId,
    ...(typeof workItem === "string" ? { workItem } : {}),
    ...(rebind.starter !== undefined ? { starter: rebind.starter } : {}),
    ...(rebind.deploymentId !== undefined ? { deploymentId: rebind.deploymentId } : {}),
    ...(rebind.specHash !== undefined ? { specHash: rebind.specHash } : {}),
    ...(bound ? { resourceRevision: rebind.resourceRevision } : {}),
    resourceRevisionBound: bound,
  };
}

/**
 * The fresh request a supersede parks in place of `record`. It keeps the record's
 * class and its binding, so a request asked again is never easier to grant, nor
 * bound to less, than the one it replaces. With `rebind` (a grant refused at the
 * spend) it is bound to what the spend found instead: the spending run, the
 * revisions it runs under and where the call lands now, since a copy of the old
 * revisions would be refused again on every grant of the replacement. A mark that it is
 * about people goes with it. The caller seals the binding.
 */
export function freshRequest(
  record: PendingApproval,
  id: string,
  at: string,
  rebind?: Rebind,
): ApprovalToPersist {
  const places = rebind !== undefined ? rebind.places : record.places;
  const binding = rebind !== undefined ? reboundBinding(record, rebind) : record.binding;
  return {
    id,
    toolName: record.toolName,
    inputHash: record.inputHash,
    ...(record.input !== undefined ? { input: record.input } : {}),
    ...(places !== undefined ? { places } : {}),
    supersedes: {
      id: record.id,
      ...(record.decision !== undefined ? { decision: record.decision } : {}),
      ...(record.places !== undefined ? { places: record.places } : {}),
    },
    runId: rebind !== undefined ? rebind.runId : record.runId,
    sessionId: record.sessionId,
    surface: record.surface,
    createdAt: at,
    ...(record.requiredClass !== undefined ? { requiredClass: record.requiredClass } : {}),
    ...(binding !== undefined ? { binding } : {}),
    ...(record.sensitivity === "people" ? { sensitivity: "people" as const } : {}),
  };
}
