/**
 * Which source a stored excerpt belongs to: the one answer that discovery, the claims, the
 * reflection prompt, the session view and the background files all use.
 *
 * Sources can overlap: a folder inside another one, a folder inside a local repository, one
 * repository under two names. An excerpt belongs to the most specific source that contains
 * it, whichever source it was read through, and it is used only while that source is
 * included. So a folder left out inside an included one stays out, and a folder included
 * inside one that is left out is still read.
 */
import { join, relative, sep } from "node:path";
import { isUnder } from "./contained";
import type { SourceRow } from "./session/store";

/** What deciding needs of a source in the tray. */
export type TraySource = Pick<SourceRow, "id" | "ref" | "kind" | "included" | "target" | "name">;

/** Whether a source is a folder on Home's computer: one added as a folder, or a local repository. */
export function isFolder(source: Pick<SourceRow, "kind" | "name">): boolean {
  return source.kind === "path" || (source.kind === "repo" && source.name === "local");
}

/** Whether this ref names the source, or a file read through it. */
function readThrough(source: TraySource, ref: string): boolean {
  if (ref === source.ref) return true;
  const holdsFiles = source.kind === "path" || source.kind === "repo";
  return holdsFiles && ref.startsWith(`${source.ref}/`);
}

/** What a source that is no folder is, however it was added: two of them can be the same one. */
function identity(source: TraySource): string {
  if (source.kind === "repo") return `repo:${source.target.toLowerCase()}`;
  if (source.kind === "url") return `url:${source.target.replace(/#.*$/, "")}`;
  return `${source.kind}:${source.target}`;
}

type Located<S> = {
  readonly source: S;
  /** Where the excerpt is inside the source, with `/` between names; `""` for the whole of it. */
  readonly inner: string;
};

function locate<S extends TraySource>(ref: string, sources: readonly S[]): Located<S> | undefined {
  const reader = sources.find((s) => readThrough(s, ref));
  if (reader === undefined) return undefined;
  const inner = ref.slice(reader.ref.length + 1);
  const path = isFolder(reader) ? join(reader.target, inner) : undefined;
  let holding: readonly S[];
  if (path !== undefined) {
    const around = sources.filter((s) => isFolder(s) && isUnder(s.target, path));
    // The folders around one path are nested in each other, so the longest is the nearest.
    const nearest = Math.max(...around.map((s) => s.target.length));
    holding = around.filter((s) => s.target.length === nearest);
  } else {
    holding = sources.filter((s) => !isFolder(s) && identity(s) === identity(reader));
  }
  // One thing added twice and left out once is left out.
  const source =
    holding.find((s) => !s.included) ?? holding.find((s) => readThrough(s, ref)) ?? holding[0];
  if (source === undefined) return undefined;
  return {
    source,
    inner: path === undefined ? inner : relative(source.target, path).split(sep).join("/"),
  };
}

/** The source an excerpt belongs to, or `undefined` when the tray holds none. */
export function sourceOf<S extends TraySource>(
  excerpt: { readonly ref: string },
  sources: readonly S[],
): S | undefined {
  return locate(excerpt.ref, sources)?.source;
}

/** The excerpts a person kept: each belongs to a source that is included. */
export function keptExcerpts<E extends { readonly ref: string }>(
  excerpts: readonly E[],
  sources: readonly TraySource[],
): E[] {
  return excerpts.filter((e) => sourceOf(e, sources)?.included === true);
}

/**
 * An excerpt's name outside Home: its source's id and the path inside that source. It holds no
 * folder of Home's computer, no link and no upload's name.
 */
export function shortRef(
  excerpt: { readonly ref: string },
  sources: readonly TraySource[],
): string | undefined {
  const at = locate(excerpt.ref, sources);
  if (at === undefined) return undefined;
  return at.inner === "" ? at.source.id : `${at.source.id}/${at.inner}`;
}
