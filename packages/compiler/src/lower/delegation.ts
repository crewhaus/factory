import type { IrDelegationCeiling, IrDelegationMerge } from "@crewhaus/ir";

/** The ceiling's `max_days` when the spec names none. */
export const DEFAULT_CEILING_DAYS = 30;

/** A merge's watch when the spec names none: a day. */
const DEFAULT_WATCH_MS = 24 * 60 * 60 * 1000;
/** A binding's size limits when it names none (the repositories block's defaults). */
const DEFAULT_MAX_FILES = 20;
const DEFAULT_MAX_LINES = 800;

/**
 * The paths a delegated merge never touches, whatever the spec adds: CI definitions,
 * ownership files and CrewHaus's own files. A change to any of them waits for a person.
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

/** A path glob as a protected path holds it: relative, plain, never climbing out. */
const PATH_GLOB_RE = /^[A-Za-z0-9._*?{}[\],!@+=-][A-Za-z0-9._*?/{}[\],!@+=-]{0,199}$/;

/**
 * The repository path an argv word names, or `undefined`: a word that is not an option and
 * holds a `/` or ends in a file extension (`scripts/ci.sh`, `test/unit.test.ts`, `Makefile`
 * is not one). A leading `./` is dropped. A check that names a file makes that file part of
 * how a change is judged, so a change to it waits for a person.
 */
export function checkPathOf(word: string): string | undefined {
  if (word.startsWith("-") || word.includes("=") || word.includes(":")) return undefined;
  const plain = word.replace(/^(?:\.\/)+/, "");
  if (plain === "" || plain.startsWith("/")) return undefined;
  if (!plain.includes("/") && !/\.[A-Za-z0-9]{1,8}$/.test(plain)) return undefined;
  if (plain.split("/").includes("..") || !PATH_GLOB_RE.test(plain)) return undefined;
  return plain;
}

type RepositoryBlock = Readonly<
  Record<
    string,
    {
      readonly checks?: readonly (readonly string[])[];
      readonly pull_requests?: { readonly max_files?: number; readonly max_lines?: number };
    }
  >
>;

type MergeBlock = {
  readonly repositories: readonly string[];
  readonly method?: "merge" | "squash" | "rebase";
  readonly max_files?: number;
  readonly max_lines?: number;
  readonly protected_paths?: readonly string[];
  readonly held_out_checks?: readonly (readonly string[])[];
  readonly watch?: string;
};

const UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

function durationMs(value: string | undefined): number | undefined {
  const m = /^(\d{1,9})(ms|s|m|h|d)$/.exec(value ?? "");
  if (m === null) return undefined;
  return Number.parseInt(m[1] as string, 10) * UNIT_MS[m[2] as keyof typeof UNIT_MS];
}

/** The merge member, keys sorted; its limits default to the smallest of its bindings'. */
function lowerMerge(
  merge: MergeBlock,
  repositories: RepositoryBlock | undefined,
): IrDelegationMerge {
  const names = [...merge.repositories].sort();
  const bindings = names.map((name) => repositories?.[name]);
  const bindingFiles = Math.min(
    ...bindings.map((b) => b?.pull_requests?.max_files ?? DEFAULT_MAX_FILES),
  );
  const bindingLines = Math.min(
    ...bindings.map((b) => b?.pull_requests?.max_lines ?? DEFAULT_MAX_LINES),
  );
  const heldOutChecks = (merge.held_out_checks ?? []).map((argv) => [...argv]);
  const named = [...bindings.flatMap((b) => b?.checks ?? []), ...heldOutChecks].flatMap((argv) =>
    argv.map(checkPathOf).filter((p): p is string => p !== undefined),
  );
  const protectedPaths = [
    ...new Set([...BUILTIN_PROTECTED_PATHS, ...named, ...(merge.protected_paths ?? [])]),
  ];
  return {
    heldOutChecks,
    maxFiles: merge.max_files ?? (Number.isFinite(bindingFiles) ? bindingFiles : DEFAULT_MAX_FILES),
    maxLines: merge.max_lines ?? (Number.isFinite(bindingLines) ? bindingLines : DEFAULT_MAX_LINES),
    method: merge.method ?? "squash",
    protectedPaths,
    repositories: names,
    watchMs: durationMs(merge.watch) ?? DEFAULT_WATCH_MS,
  };
}

/**
 * Lower `permissions.delegation` (#514): `{}` when the spec does not declare it, so a
 * spec without it lowers to the same IR, else `{delegation: {maxDays, merge?}}`. The merge
 * member reads the spec's `repositories` for its default limits and for the paths its
 * bindings' checks name. It lowers in the one place every shape's permissions lower; no
 * emitter reads it.
 */
export function lowerDelegation(
  permissions:
    | {
        readonly delegation?:
          | { readonly max_days?: number; readonly merge?: MergeBlock | undefined }
          | undefined;
      }
    | undefined,
  repositories?: RepositoryBlock,
): { readonly delegation?: IrDelegationCeiling } {
  const block = permissions?.delegation;
  if (block === undefined) return {};
  return {
    delegation: {
      maxDays: block.max_days ?? DEFAULT_CEILING_DAYS,
      ...(block.merge !== undefined ? { merge: lowerMerge(block.merge, repositories) } : {}),
    },
  };
}
