/**
 * The delegation ceiling (#514, #517): how long an owner's delegation rules on this
 * harness may last, and the most each action's rule may cover, lowered from
 * `permissions.delegation`. Carried on `IrPermissions` only when the spec declares it, so
 * it moves the policy revision and nothing an emitter prints. The control plane reads it
 * from the active deployment's record.
 */
export type IrDelegationCeiling = {
  /** 1 to 90; 30 when the spec names none. */
  readonly maxDays: number;
  /** Merging pull requests this harness opened; absent when the spec allows none. */
  readonly merge?: IrDelegationMerge;
};

/** The most a merge rule may cover. Keys sorted. */
export type IrDelegationMerge = {
  /**
   * Checks Home runs on the merge result, each an argv: in a fresh export of their own, after
   * the bindings' own ran in theirs.
   */
  readonly heldOutChecks: readonly (readonly string[])[];
  readonly maxFiles: number;
  readonly maxLines: number;
  /**
   * The files a merge may add, change, rename or remove, as `mergeWaits` (./merge-list.ts) reads
   * them: in NFC, in the order written. A change to any other file waits for a person.
   */
  readonly mayChange: readonly string[];
  readonly method: "merge" | "squash" | "rebase";
  /**
   * Files and folders that wait for a person although `mayChange` covers them: the built-in ones
   * first, then the spec's own; no repeats.
   */
  readonly protectedPaths: readonly string[];
  /** Binding names, sorted. */
  readonly repositories: readonly string[];
  readonly watchMs: number;
};

export {
  BUILTIN_PROTECTED_PATHS,
  MERGE_LIST_ENTRY_RE,
  type MergeFile,
  type MergeList,
  type MergeListNotes,
  type MergeListProblem,
  type MergeWait,
  type MergeWaitCause,
  type MergeWaitReason,
  foldProtectedPath,
  mayChangeProblem,
  mergeListNotes,
  mergeListProblems,
  mergeWaits,
  protectedPathProblem,
} from "./merge-list";
