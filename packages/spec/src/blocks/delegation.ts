import { BUILTIN_PROTECTED_PATHS, judgePathsOf } from "@crewhaus/ir/delegation";
import { z } from "zod";
import type { Spec } from "../index";
import type { SpecAddIssue } from "./delta-090";
import { REPOSITORY_BINDING_RE, REPOSITORY_DEFAULTS, checkArgv, durationMs } from "./repositories";

/** The merge methods GitHub offers. */
export const MERGE_METHODS = ["merge", "squash", "rebase"] as const;

/** The shortest and the longest a merge's watch may be, and its default. */
export const MERGE_WATCH_MIN_MS = 60 * 60 * 1000;
export const MERGE_WATCH_MAX_MS = 7 * 24 * 60 * 60 * 1000;
export const MERGE_WATCH_DEFAULT_MS = 24 * 60 * 60 * 1000;

const PROTECTED_PATHS_MAX = 32;
const HELD_OUT_CHECKS_MAX = 8;
const HELD_OUT_WORDS_MAX = 16;

/**
 * A path glob relative to the repository root: `*`, `**`, `?`, `{a,b}` and `[...]` are
 * globs, and nothing else a shell or a URL reads. No leading `/` and no `..` part.
 */
export const PROTECTED_PATH_RE = /^[A-Za-z0-9._*?{}[\],!@+=-][A-Za-z0-9._*?/{}[\],!@+=-]{0,199}$/;

const protectedPath = z
  .string()
  .regex(
    PROTECTED_PATH_RE,
    "permissions.delegation.merge.protected_paths holds path globs relative to the repository, such as test/**",
  )
  .refine(
    (glob) => !glob.split("/").includes(".."),
    "permissions.delegation.merge.protected_paths never climbs out of the repository (..)",
  );

const heldOutCheck = checkArgv.refine(
  (argv) => argv.length <= HELD_OUT_WORDS_MAX,
  `permissions.delegation.merge.held_out_checks: a check has at most ${HELD_OUT_WORDS_MAX} words`,
);

/**
 * `permissions.delegation.merge:` — the most a rule that merges this harness's own pull
 * requests may cover (#514, #517): the repositories (bindings that open pull requests ready
 * for review), the merge method, the size limits, the paths a merged change may never touch
 * (added to the built-in list of CI, ownership and CrewHaus files), the checks Home runs
 * itself on the merge result before it merges, and how long the base's checks are watched
 * afterwards.
 */
const mergeMember = z
  .object({
    repositories: z
      .array(
        z
          .string()
          .regex(
            REPOSITORY_BINDING_RE,
            "permissions.delegation.merge.repositories names repositories bindings",
          ),
      )
      .min(1, "permissions.delegation.merge.repositories names at least one binding")
      .max(8, "permissions.delegation.merge.repositories names at most 8 bindings")
      .refine(
        (list) => new Set(list).size === list.length,
        "permissions.delegation.merge.repositories names each binding once",
      ),
    method: z
      .enum(MERGE_METHODS, {
        errorMap: () => ({
          message: "permissions.delegation.merge.method is merge, squash or rebase",
        }),
      })
      .optional()
      .describe("how a pull request is merged (default squash)"),
    max_files: z
      .number()
      .int("permissions.delegation.merge.max_files is a whole number")
      .min(1, "permissions.delegation.merge.max_files is at least 1")
      .optional()
      .describe("the most files a merged change may touch (default: the binding's)"),
    max_lines: z
      .number()
      .int("permissions.delegation.merge.max_lines is a whole number")
      .min(1, "permissions.delegation.merge.max_lines is at least 1")
      .optional()
      .describe("the most changed lines a merged change may have (default: the binding's)"),
    protected_paths: z
      .array(protectedPath)
      .max(
        PROTECTED_PATHS_MAX,
        `permissions.delegation.merge.protected_paths lists at most ${PROTECTED_PATHS_MAX} globs`,
      )
      .optional()
      .describe("paths a merged change never touches, added to the built-in list"),
    held_out_checks: z
      .array(heldOutCheck)
      .max(
        HELD_OUT_CHECKS_MAX,
        `permissions.delegation.merge.held_out_checks lists at most ${HELD_OUT_CHECKS_MAX} commands`,
      )
      .optional()
      .describe("commands Home runs on the merge result before it merges, each an argv"),
    watch: z
      .string()
      .refine((v) => {
        const ms = durationMs(v);
        return ms !== undefined && ms >= MERGE_WATCH_MIN_MS && ms <= MERGE_WATCH_MAX_MS;
      }, 'permissions.delegation.merge.watch is a duration from "1h" to "7d", such as "24h"')
      .optional()
      .describe("how long the base's checks are watched after a merge (default 24h)"),
  })
  .strict()
  .optional()
  .describe("merging pull requests this harness opened, under an owner's rule");

/**
 * `permissions.delegation:` — the ceiling an owner's delegation rules live under (#514,
 * #517). It names how long any rule on this harness may last (`max_days`, 1 to 90, 30
 * when unset) and, per action, the most a rule may cover (`merge`). It is policy, so
 * it is part of the policy revision; it is read only from the active deployment's record,
 * never from the saved spec, so an edit allows nothing until a person activates it; and
 * only the owner changes it: the optimizer refuses it on every shape and the spec editor
 * treats it as a security surface (`packages/spec-patch/src/owner-keys.ts`). No bundle
 * reads it: a spec that sets it compiles to the same files.
 */
export const delegationBlock = z
  .object({
    max_days: z
      .number()
      .int("permissions.delegation.max_days is a whole number of days")
      .min(1, "permissions.delegation.max_days is at least 1")
      .max(90, "permissions.delegation.max_days is at most 90")
      .optional(),
    merge: mergeMember,
  })
  .strict()
  .optional()
  .describe("how long an owner's delegation rules may last; only the owner edits it");

type MergeMember = NonNullable<z.infer<typeof mergeMember>>;

/** The spec's `permissions.delegation.merge`, when it declares one. */
function mergeOf(data: Spec): MergeMember | undefined {
  const p = (data as { permissions?: unknown }).permissions;
  if (typeof p !== "object" || p === null) return undefined;
  const delegation = (p as { delegation?: { merge?: MergeMember } }).delegation;
  return delegation?.merge;
}

/**
 * The cross-field checks of `permissions.delegation.merge`: each repository it names is a
 * declared binding on a code host, whose pull requests open ready for review, and its
 * limits are within that binding's. Held-out checks run under each binding's own
 * `check_timeout`, so they have no timeout of their own. A held-out check whose program Home
 * cannot tell the definition files of (`judgePathsOf`) needs `protected_paths` to name
 * them: the owner names them, and this check only sees that a glob of their own is there.
 */
export function delegationIssues(data: Spec, custom: SpecAddIssue): void {
  const merge = mergeOf(data);
  if (merge === undefined) return;
  const at = ["permissions", "delegation", "merge"];
  const bindings =
    "repositories" in data
      ? (data.repositories as
          | Readonly<
              Record<
                string,
                {
                  readonly host?: string;
                  readonly checks?: readonly unknown[];
                  readonly pull_requests?: {
                    readonly draft?: boolean;
                    readonly max_files?: number;
                    readonly max_lines?: number;
                  };
                }
              >
            >
          | undefined)
      : undefined;
  merge.repositories.forEach((name, i) => {
    const binding = bindings?.[name];
    if (binding === undefined || binding.host !== "github") {
      custom(
        [...at, "repositories", i],
        `permissions.delegation.merge.repositories names ${name}, which repositories does not declare: a delegated merge needs a hosted repository.`,
      );
      return;
    }
    if (binding.pull_requests?.draft !== false) {
      custom(
        [...at, "repositories", i],
        `repositories.${name}.pull_requests.draft is not false: delegated merges need pull requests opened ready for review. Set repositories.${name}.pull_requests.draft: false.`,
      );
    }
    if ((binding.checks ?? []).length === 0 && (merge.held_out_checks ?? []).length === 0) {
      custom(
        [...at, "held_out_checks"],
        `repositories.${name} declares no checks and permissions.delegation.merge.held_out_checks is empty: a delegated merge needs at least one check to run on the merge result.`,
      );
    }
    const maxFiles = binding.pull_requests?.max_files ?? REPOSITORY_DEFAULTS.maxFiles;
    if (merge.max_files !== undefined && merge.max_files > maxFiles) {
      custom(
        [...at, "max_files"],
        `permissions.delegation.merge.max_files is more than repositories.${name}.pull_requests.max_files (${maxFiles}): a merge rule never allows more than the binding does.`,
      );
    }
    const maxLines = binding.pull_requests?.max_lines ?? REPOSITORY_DEFAULTS.maxLines;
    if (merge.max_lines !== undefined && merge.max_lines > maxLines) {
      custom(
        [...at, "max_lines"],
        `permissions.delegation.merge.max_lines is more than repositories.${name}.pull_requests.max_lines (${maxLines}): a merge rule never allows more than the binding does.`,
      );
    }
  });
  const heldOut = merge.held_out_checks ?? [];
  const ownPaths = (merge.protected_paths ?? []).some(
    (glob) => !BUILTIN_PROTECTED_PATHS.includes(glob),
  );
  if (!ownPaths) {
    for (const i of judgePathsOf({ checks: [], heldOut }).unknown) {
      custom(
        [...at, "held_out_checks", i],
        `permissions.delegation.merge.held_out_checks[${i}] runs ${heldOut[i]?.[0] ?? ""}, and Home cannot tell which files define it. List them in permissions.delegation.merge.protected_paths, or run the check through make, just, a package script, pytest, cargo or go.`,
      );
    }
  }
}
