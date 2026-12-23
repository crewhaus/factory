const DOT = 0x2e;
const SLASH = 0x2f;
const COLON = 0x3a;
const BACKSLASH = 0x5c;
const SPACE = 0x20;

/** A path that starts with a drive: `C:` on its own or before a separator. */
const LEADING_DRIVE = /^[A-Za-z]:(?:[\\/]|$)/;

/**
 * `path` with each of its names as the plain name Windows opens for it: cut
 * at its first `:` (what follows names a stream of the file), and without the
 * dots and spaces at its end. A name that starts with `:` is not cut, and one
 * with nothing left (`.`, `..`, a lone space) stays as written, so the result
 * never climbs. A leading drive (`C:/`) and every separator stay too. A path
 * this leaves alone comes back as the same string. One pass: a path can be
 * model-written and long.
 *
 * The cut and the trim are those of tool-safety's `foldedName`, restated here
 * because this package depends on no tool package.
 */
export function plainNames(path: string): string {
  let out = "";
  /** Everything before this position is already in `out`. */
  let copied = 0;
  let nameAt = LEADING_DRIVE.test(path) ? 2 : 0;
  let colon = -1;
  for (let at = nameAt; at <= path.length; at++) {
    const c = at < path.length ? path.charCodeAt(at) : SLASH;
    if (c === COLON && colon === -1) colon = at;
    if (c !== SLASH && c !== BACKSLASH) continue;
    let end = colon > nameAt ? colon : at;
    while (end > nameAt && (path.charCodeAt(end - 1) === DOT || path.charCodeAt(end - 1) === SPACE))
      end--;
    if (end > nameAt && end < at) {
      out += path.slice(copied, end);
      copied = at;
    }
    nameAt = at + 1;
    colon = -1;
  }
  return copied === 0 ? path : out + path.slice(copied);
}
