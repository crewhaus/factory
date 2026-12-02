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
  /** Checks Home runs on the merge result, each an argv, after the bindings' own. */
  readonly heldOutChecks: readonly (readonly string[])[];
  readonly maxFiles: number;
  readonly maxLines: number;
  readonly method: "merge" | "squash" | "rebase";
  /** Built-ins first, then every path a check names, then the spec's own; no repeats. */
  readonly protectedPaths: readonly string[];
  /** Binding names, sorted. */
  readonly repositories: readonly string[];
  readonly watchMs: number;
};

/**
 * The paths a delegated merge never touches, whatever a spec or a rule adds: CI
 * definitions, ownership files and CrewHaus's own files. The compiler writes them first into
 * a ceiling's `protectedPaths`, and the control plane checks them again at its own gate, so
 * a record that lists fewer never narrows them. Matched without regard to case.
 */
export const BUILTIN_PROTECTED_PATHS: readonly string[] = Object.freeze([
  ".github/**",
  ".gitlab/**",
  ".gitlab-ci.yml",
  ".circleci/**",
  ".buildkite/**",
  "CODEOWNERS",
  "**/CODEOWNERS",
  ".crewhaus/**",
  "crewhaus.yaml",
  "crewhaus.yml",
]);
