/**
 * The harness's own setup: the spec it compiles from, its `.crewhaus/` directory, its
 * skills and the project memory files the runtime loads. Under an agreement, a tool that
 * changes one of them asks the owner first, whatever class the agreement gives the tool:
 * the agreement writes `alwaysAsk <Tool>(<path>)` ahead of its allows for every writer
 * that runs on its own ({@link HARNESS_SETUP_PATHS}), and the park of such a call names
 * the owner as the one who decides ({@link touchesHarnessSetup}).
 *
 * Small and data-free, so the runtime reads it in every bundle.
 */
import {
  type OperativeValue,
  compilePattern,
  matchesPattern,
} from "@crewhaus/tool-permission-matcher";

/**
 * The project memory files the runtime loads at the working directory. Mirrors
 * `CANONICAL_MEMORY_FILES` in `@crewhaus/runtime-core`, which this package cannot import;
 * a runtime-core test holds the two equal.
 */
export const HARNESS_MEMORY_FILES: readonly string[] = Object.freeze([
  "AGENTS.md",
  "CLAUDE.md",
  "CODE-COMPANION.md",
  "AGENT.md",
  "LESSONS.md",
]);

/**
 * The paths a writer that names a single path asks the owner before changing under an
 * agreement, as permission globs: the spec (`crewhaus.yaml`, `crewhaus.yml`, at the root or
 * in a directory below: a leading `**\/` also names the root), every `.crewhaus` directory
 * and what it holds, the skills directory, and the memory files at the root. A path outside
 * the workspace satisfies every ask, so a spec kept outside it is covered at its own path.
 */
export const HARNESS_SETUP_PATHS: readonly string[] = Object.freeze([
  "**/crewhaus.yaml",
  "**/crewhaus.yml",
  "**/.crewhaus/**",
  "skills/**",
  ...HARNESS_MEMORY_FILES,
]);

/**
 * The same setup at the workspace root alone, for a writer that acts on everything beneath
 * a directory it names (`beneath`): a deny or ask reads such a directory with anything after
 * it, so these name the setup a walk of the root, of `.crewhaus` or of `skills` reaches, and
 * a walk of any other directory (`build`, `src`) names none of it.
 */
export const HARNESS_SETUP_ROOT_PATHS: readonly string[] = Object.freeze([
  "crewhaus.yaml",
  "crewhaus.yml",
  ".crewhaus/**",
  "skills/**",
  ...HARNESS_MEMORY_FILES,
]);

/**
 * The work items' checkouts under `.crewhaus/` (`.crewhaus/workspaces/<binding>/wt/<item>`):
 * each is a checkout of the repository the item is for, where the agent edits the item's
 * files, and none of it is the harness's own setup.
 */
export const WORK_ITEM_CHECKOUTS = ".crewhaus/workspaces/*/wt/**";

/** What a protected-setup ask says it does, for a person reading the rules. */
export const HARNESS_SETUP_ASK = "The owner decides changes to the harness's own setup";

/** The places the setup covers, as a person reads them. */
export const HARNESS_SETUP_TEXT = "crewhaus.yaml, .crewhaus/, skills/, memory files";

/** Whether `value` alone meets one of `globs` as an ask on `toolName` reads it. */
function meets(
  globs: readonly string[],
  call: { readonly toolName: string; readonly input: unknown },
  value: OperativeValue,
  polarity: "restrict" | "allow",
): boolean {
  for (const glob of globs) {
    let compiled: ReturnType<typeof compilePattern>;
    try {
      compiled = compilePattern(`${call.toolName}(${glob})`);
    } catch {
      continue;
    }
    if (
      matchesPattern(compiled, call.toolName, call.input, { operativeValues: [value], polarity })
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a call of a tool that is not read-only writes one of the harness's own setup
 * paths, read as the agreement's asks read it. Only what the call writes counts: the
 * values of the fields it writes (`writtenValues`, which the runtime reads without a store
 * the tool keeps through its own layout, `relocates`, or a field it only reads from),
 * else its path values without such a store or a value only a deny or ask reads (a
 * field's default, a source it reads from). A directory the call acts beneath is
 * read against {@link HARNESS_SETUP_ROOT_PATHS}, any other path against
 * {@link HARNESS_SETUP_PATHS}, and a path in a work item's checkout
 * ({@link WORK_ITEM_CHECKOUTS}) is not the setup. A call with no such value names none.
 */
export function touchesHarnessSetup(call: {
  readonly toolName: string;
  readonly input: unknown;
  readonly readOnly: boolean;
  readonly operativeValues?: ReadonlyArray<OperativeValue>;
  readonly writtenValues?: ReadonlyArray<OperativeValue>;
}): boolean {
  if (call.readOnly) return false;
  const written = (call.writtenValues ?? call.operativeValues ?? []).filter(
    (v) => v.kind === "path" && v.relocates !== true && v.restrictOnly !== true,
  );
  for (const value of written) {
    const globs = value.beneath !== undefined ? HARNESS_SETUP_ROOT_PATHS : HARNESS_SETUP_PATHS;
    if (!meets(globs, call, value, "restrict")) continue;
    if (meets([WORK_ITEM_CHECKOUTS], call, value, "allow")) continue;
    return true;
  }
  return false;
}
