/**
 * ONE rendering of "which env files does this harness read", shared by
 * `crewhaus daemon status` and `crewhaus harness show`.
 *
 * The chain only became worth printing when it stopped being obvious: a
 * fleet that keeps its credentials in a shared `../.env` (declared under
 * `manager.envFiles` in `.crewhaus/settings.json`) resolves keys from a file
 * that is nowhere near the harness, and until something names it the only
 * way to find out was to read the daemon's environment. Shared entries are
 * printed with the path they RESOLVED to — a relative declaration means
 * nothing without the root it resolved against — and a declared file that
 * is not there is printed as an absence rather than omitted. A file that was not
 * read says so, with what an env file must be: it supplies nothing to a start.
 *
 * Never prints a VALUE. The chain is a list of files; the keys inside them
 * are the credentials panel's business, and this view is rendered in places
 * (a screen-shared console, a piped `status`) where a value must not appear.
 */
import {
  ENV_FILE_MAX_BYTES,
  type EnvFileRef,
  SHARED_ENV_BYTES_MAX,
  SHARED_ENV_FILES_MAX,
} from "@crewhaus/harness-supervisor";

const mib = (bytes: number): string => `${bytes / (1024 * 1024)} MiB`;
const USED = `only a regular, readable file of at most ${mib(ENV_FILE_MAX_BYTES)} is used`;

/**
 * Indented lines describing the chain, lowest precedence first. Empty when
 * the harness has no env files at all — a harness whose keys all come from
 * `process.env` should not grow a section that says nothing.
 */
export function envChainLines(refs: readonly EnvFileRef[], indent = "  "): string[] {
  if (refs.length === 0) return [];
  const lines = [`${indent}env files (lowest precedence first, all UNDER process.env):`];
  for (const ref of refs) {
    if (ref.scope === "harness") {
      lines.push(`${indent}  ${ref.declaredAs}${ref.present ? "" : `  [NOT READ: ${USED}]`}`);
      continue;
    }
    if (ref.pastLimit === true) continue;
    lines.push(
      ref.present
        ? `${indent}  ${ref.declaredAs} → ${ref.path}  [shared]`
        : `${indent}  ${ref.declaredAs} → ${ref.path}  [shared, NOT READ: it is missing, or not a file a start reads; ${USED}]`,
    );
  }
  const past = refs.filter((ref) => ref.pastLimit === true).length;
  if (past > 0) {
    lines.push(
      `${indent}  ${past} shared ${past === 1 ? "entry" : "entries"} NOT READ: a start reads the first ${SHARED_ENV_FILES_MAX}, holding at most ${mib(SHARED_ENV_BYTES_MAX)} together`,
    );
  }
  return lines;
}

/**
 * What a supervised start leaves out, by name. `unread` says an env file that could assign
 * a loader setting is there and was not read; then setting one in the manager's environment
 * changes nothing until that file can be read, and the line says that instead.
 */
export function droppedEnvLine(dropped: readonly string[], unread: boolean): string {
  const names = dropped.join(", ");
  return unread
    ? `left out of a supervised start: ${names} (an env file in the harness or in this directory can't be read, so every loader setting except PATH is left out until it can; ${USED})`
    : `left out of a supervised start (taken only from the manager's own environment): ${names}`;
}
