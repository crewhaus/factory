/**
 * A file of a harness, or of Home, named by its place in it. For the words a page or a command
 * shows: they say which file, not where on this computer the harness is.
 */
import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { Ledger } from "./paths";

/**
 * `text`, with every file of `rootDir` named by its path inside it, written with `/` on
 * every system.
 *
 * First consumers: harness-supervisor, for all of Home's answers, and {@link lockProblem}.
 */
export function namedFromInside(rootDir: string, text: string): string {
  const root = resolve(rootDir);
  let real = root;
  try {
    real = realpathSync(root);
  } catch {
    // Not there, or not readable: only the given path can be in the text.
  }
  // The longer first: the one may end in the other (`/private/var/…`, `/var/…`).
  const roots = [root, real].sort((a, b) => b.length - a.length);
  return roots.reduce((named, dir) => cutRoot(dir, named, sep), text);
}

/**
 * {@link namedFromInside} for one spelling of the root, on a system whose paths are written
 * with `separator`. A Windows path in a message may also be quoted, each `\\` written twice.
 */
export function cutRoot(dir: string, text: string, separator: string): string {
  if (separator === "/") return text.replaceAll(`${dir}/`, () => "");
  const quoted = (path: string): string => path.replaceAll("\\", () => "\\\\");
  return [quoted(`${dir}\\`), `${dir}\\`].reduce((named, root) => {
    const [before, ...inside] = named.split(root);
    // The rest of the path ends, at the latest, at a character no Windows name can have.
    const places = inside.map((rest) =>
      rest.replace(/^[^:*?"<>|\r\n]+/, (path) => path.replace(/\\+/g, "/")),
    );
    return [before, ...places].join("");
  }, text);
}

/**
 * What an error of taking a ledger's lock says, with the lock named by its place in the
 * ledger's root.
 *
 * First consumers: `casAppendForLine`, what the control service applies before an act, and a
 * deployment's votes.
 */
export const lockProblem = (ledger: Ledger, err: unknown): string =>
  namedFromInside(ledger.root, err instanceof Error ? err.message : String(err));
