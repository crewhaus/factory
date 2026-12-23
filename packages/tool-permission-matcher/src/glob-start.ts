/** Where a pattern stops being a plain path: a wildcard, a bracket of any kind, a `|` or a `!`. */
const FIRST_WILDCARD = /[*?[\]{}()|!]/;

/**
 * The fixed start of a path pattern: the directory part written before its first
 * wildcard, bracket, brace or parenthesis, with its trailing separator (`src/` of
 * `src/**`, `../` of `../**`), the pattern itself when it holds none, and `.` when no
 * name is left (`*` + `/x`). A tool that lists by the pattern opens that directory, and
 * lists paths at or beneath it unless the pattern leads elsewhere after it
 * ({@link globClimbs}). Read at `/` and `\` alike, as the floor reads a path. A
 * parenthesis with no mark before it ends it too, and so does a `!`: in some libraries
 * `../(a|b)/*` lists `../a/`, and `../!x/*` every directory but `../x/`.
 */
export function globFixedStart(pattern: string): string {
  const at = pattern.search(FIRST_WILDCARD);
  if (at < 0) return pattern;
  const cut = Math.max(pattern.lastIndexOf("/", at), pattern.lastIndexOf("\\", at));
  return cut < 0 ? "." : pattern.slice(0, cut + 1);
}

/** What one library or another leaves out of a pattern: quotes, and characters that print nothing. */
const LEFT_OUT = /["'`\u00a0]|\p{C}/gu;

/** One of those in a pattern, or a space at an end of it. */
const LEAVES_OUT = new RegExp(`${LEFT_OUT.source}|^\\s|\\s$`, "u");

/**
 * An escape that a library which hands the rest of a pattern to a regular expression reads as
 * another character, as any of several, or as none: `\w`, `\x68`, `\150`, `\b`.
 */
const SPELLS_ANOTHER = /\\(?:x[\da-f]{2}|u[\da-f]{4}|\d{1,3}|[bdswxu])/gi;

/** A name a library may match with what is in a directory, and not open as it is written. */
const MATCHED = new RegExp(`${FIRST_WILDCARD.source}|${SPELLS_ANOTHER.source}`, "i");

/** What may make a name stand for an entry of another name: a `\`, or what {@link LEAVES_OUT}. */
const NAMES_OTHERS = new RegExp(`\\\\|${LEAVES_OUT.source}`, "u");

/** What makes {@link globStarts} look a name up. */
const LOOKED_UP = new RegExp(`${FIRST_WILDCARD.source}|${NAMES_OTHERS.source}`, "u");

/** Every path below a directory, hidden names among them. */
const ALL_BELOW = "{**,.*}";

/** A directory a library may open for a pattern, and the rest of the pattern, matched from there. */
export type GlobStart = { readonly start: string; readonly rest: string };

/** The directories a pattern may be listed from, and whether these are all. */
export type GlobStarts = { readonly starts: ReadonlyArray<GlobStart>; readonly all: boolean };

/** What {@link globStarts} asks of the workspace. */
export type GlobLook = {
  /** May an entry have the very name `path` ends in? */
  readonly isThere: (path: string) => boolean;
  /**
   * The names in the directory `path` leads to, `undefined` where they cannot be told. Left
   * out, an entry is looked for by the very name a pattern writes alone.
   */
  readonly namesIn?: ((path: string) => ReadonlyArray<string> | undefined) | undefined;
};

/** The most directories a pattern is read from, and the most that a name is looked up in. */
export const MOST_GLOB_STARTS = 16;

/** The longest name, and the most places where a `\` may end one, that are looked up in a directory. */
const LONGEST_LOOKED_UP = 4096;
const MOST_CUTS = 64;

/**
 * Each directory a library may open for a pattern before it matches a name. The first is the
 * one in front of the first name with a wildcard, a bracket of any kind, a `|` or a `!`.
 * Libraries differ on which of these are part of a name: `(shop)` is a group to one and a
 * directory to another, and so are `{shop}` and `[shop`. So where an entry may have the very
 * name the pattern writes, the pattern is read on from that entry too, up to the next such
 * name. With none left the pattern is a path, its own last start, and no rest. Its first `fixed`
 * characters are read as they are.
 *
 * Libraries differ as well, name by name, on what a `\`, a quote, a character that prints nothing
 * and a space at an end of the pattern are. So the pattern is read on from every entry whose
 * name is the one it writes once these are left out of both ({@link entriesNamed}), up to a
 * `/` or a `\`, which one library reads as an escape and as a separator in the same pattern. A
 * name that no wildcard or bracket is in is read as text where no such entry is there. What
 * a rest with one of them other than a `\` lists cannot be told from its text, and it is given as
 * every path below.
 *
 * `all` is false where there may be others: the names in a directory cannot be told, or there
 * are more than {@link MOST_GLOB_STARTS}.
 */
export function globStarts(pattern: string, look: GlobLook, fixed = 0): GlobStarts {
  const byName = look.namesIn === undefined;
  const braced = pattern.includes("{");
  const starts: GlobStart[] = [];
  // Each directory the pattern is read on from: the path that leads to it,
  // and the place in the pattern.
  const open = [{ path: pattern.slice(0, fixed), at: fixed }];
  const readOn = (path: string, at: number): void => {
    if (!open.some((known) => known.at === at && known.path === path)) open.push({ path, at });
  };
  // The pattern from a name on, with the separator before it: a space next to one is part of the name.
  const separated = (from: number, to?: number): string =>
    `${from === 0 ? "" : "/"}${pattern.slice(from, to)}`;
  for (const { path, at } of open) {
    const read = separated(at);
    const next = read.search(byName ? FIRST_WILDCARD : LOOKED_UP) + pattern.length - read.length;
    if (next < at) {
      starts.push({ start: `${path}${pattern.slice(at)}` || ".", rest: "" });
      continue;
    }
    const from = Math.max(at, pattern.lastIndexOf("/", next) + 1);
    const slash = pattern.indexOf("/", next);
    const to = slash < 0 ? pattern.length : slash;
    const dir = `${path}${pattern.slice(at, from)}`;
    const name = pattern.slice(from, to);
    if (MATCHED.test(name)) {
      const told = byName || !LEAVES_OUT.test(separated(from));
      starts.push({ start: dir || ".", rest: told ? pattern.slice(from) : ALL_BELOW });
    }
    const separator = pattern.slice(to, to + 1);
    if (byName || !NAMES_OTHERS.test(separated(from, to + 1))) {
      if (look.isThere(`${dir}${name}`)) readOn(`${dir}${name}${separator}`, to + separator.length);
    } else {
      const names = look.namesIn?.(dir || ".");
      const cuts = [...name.matchAll(/(?<!^)\\+(?!$)/g)];
      if (names === undefined || name.length > LONGEST_LOOKED_UP || cuts.length > MOST_CUTS) {
        return { starts, all: false };
      }
      // Up to its end, or to a `\` that may be a separator; what follows is read on from there.
      const ends = [
        [name.length, separator] as const,
        ...cuts.map((cut) => [cut.index, cut[0]] as const),
      ];
      for (const [length, ended] of ends) {
        const after = from + length + ended.length;
        const slashed = ended === "" ? "" : "/";
        const entries = entriesNamed(name.slice(0, length), dir, names, look, braced);
        // To a library that reads a path as text, a `..` leads out of a name that is not there too.
        if (entries.length === 0 && length === name.length && !FIRST_WILDCARD.test(name)) {
          entries.push(name);
        }
        for (const entry of entries) {
          // A name with nothing left names no other directory, or, in front of all others, the root.
          if (entry === "" || entry === ".") readOn(dir, after);
          else readOn(`${dir}${entry}${slashed}`, after);
          if (entry === "" && dir === "") readOn(slashed, after);
        }
      }
    }
    if (open.length > MOST_GLOB_STARTS) return { starts, all: false };
  }
  return { starts, all: true };
}

/**
 * The names of the entries of `dir`, which holds `names`, that a library may open for `name`, a
 * name of a pattern: those {@link bareName} makes the same. Beside a brace, one library reads
 * every escaped character as a `.`. A name with nothing left, or a `.`, may be none: it is given
 * too. Where no entry is listed, one the system finds all the same is taken.
 */
function entriesNamed(
  name: string,
  dir: string,
  names: ReadonlyArray<string>,
  { isThere }: GlobLook,
  braced: boolean,
): string[] {
  // The system opens half a character pair as the mark for one it cannot read.
  const written = name.toWellFormed();
  const reads = [...new Set([name, written, ...(braced ? [written.replace(/\\./gsu, ".")] : [])])];
  const bare = [...new Set(reads.map(bareName))];
  const found = bare.flatMap((read) => [
    ...(byBareName(names).get(read) ?? []),
    ...(read === "" || read === "." ? [read] : []),
  ]);
  if (found.length > 0) return found;
  return [...new Set([name, ...reads.map(lettersOf)])].filter((read) => isThere(`${dir}${read}`));
}

/** A name without its escapes, and without what a library may leave out of it. */
function lettersOf(name: string): string {
  return name.replace(/\\/g, "").replace(LEFT_OUT, "").trim();
}

/**
 * {@link lettersOf} a name, whatever the case of its letters and the form of its accents, since
 * a volume may take two such names for one.
 */
function bareName(name: string): string {
  return lettersOf(name.normalize("NFD")).toLowerCase().toUpperCase();
}

/** The names of a directory by {@link bareName}, worked out once for each list of them. */
const BY_BARE_NAME = new WeakMap<ReadonlyArray<string>, Map<string, string[]>>();

function byBareName(names: ReadonlyArray<string>): Map<string, string[]> {
  let known = BY_BARE_NAME.get(names);
  if (known === undefined) {
    known = new Map();
    for (const name of names) {
      const bare = bareName(name);
      const alike = known.get(bare);
      if (alike === undefined) known.set(bare, [name]);
      else alike.push(name);
    }
    BY_BARE_NAME.set(names, known);
  }
  return known;
}

/** May a name of `pattern` stand for an entry of another name ({@link globStarts})? */
export function globNamesOthers(pattern: string): boolean {
  return NAMES_OTHERS.test(pattern);
}

/**
 * The other patterns a library may read a pattern as: without the spaces around it, without
 * the characters some leave out ({@link LEFT_OUT}), and with a `\` in it as a separator, as an
 * escape of the character after it (another `\` too), or as an escape that may stand for any
 * other ({@link SPELLS_ANOTHER}, written here as `?`). Beside a brace, one library reads every
 * escaped character as a `.`. Libraries differ on each, on any system, so a place one of them
 * names is a place the pattern may list. None for a pattern with nothing of the kind.
 */
export function globOtherReadings(pattern: string): string[] {
  const trimmed = pattern.trim();
  const reads = new Set<string>();
  for (const read of [trimmed, trimmed.replace(LEFT_OUT, "")]) {
    reads.add(read).add(read.replace(/\\+/g, "/")).add(read.replace(/\\/g, ""));
    reads.add(read.replace(/\\(.)/gsu, "$1"));
    reads.add(read.replace(SPELLS_ANOTHER, "?").replace(/\\/g, ""));
    if (read.includes("{")) reads.add(read.replace(/\\./gsu, "."));
  }
  reads.delete(pattern);
  return [...reads];
}

/**
 * Can a pattern lead out of its {@link globFixedStart}: name `..` at or after its first
 * wildcard, as a segment of its own or as a brace, a range, a group, a character class or
 * an escape spells it, or start with a brace one of whose alternatives is absolute
 * (`{/srv,src}/x`, `{C:/srv,src}/x`)? `**` may stand for no directory at all and each
 * alternative of a brace is a path of its own, so where such a pattern leads cannot be read
 * off its text with the `..` collapsed. A `..` written before the first wildcard is part of
 * the fixed start and does not count.
 *
 * Only a letter, a digit, `_` or `-` proves that a segment is a name. Any other character may
 * stand for nothing in some library, a `*` after a name's first character included, so a
 * segment that is `..` without it counts as one (`..*`, `'..'`), and so does a first name
 * that begins as one ({@link goesOnFromDots}). A pattern that stays can be said to lead out
 * for it, and for braces that do not pair up ({@link pairsAlike}); one that leads out is not
 * said to stay. Read once for each of {@link globOtherReadings} too, in one pass over the
 * pattern. It answers for a pattern listed alone: see {@link globTellsFirstName}.
 */
export function globClimbs(pattern: string): boolean {
  return goesOnFromDots(pattern) || [pattern, ...globOtherReadings(pattern)].some(climbs);
}

/** A name that begins with `..` and goes on with no character of a name. */
const DOTS_AND_MORE = /^\.\.(?=.)(?![\p{L}\p{N}_\\-])/su;

/**
 * Is a first name, or one after a `..`, one of {@link DOTS_AND_MORE}? One library lists from the
 * directory above for every pattern that begins with `..`, and what it matches by may read
 * what follows the dots as nothing (`..(x|)/a`).
 */
function goesOnFromDots(pattern: string): boolean {
  let first = true;
  for (const name of pattern.split("/")) {
    if (name === "" || name === ".") continue;
    if (first && DOTS_AND_MORE.test(name)) return true;
    first = name === "..";
  }
  return false;
}

/** A name told by its first character, and an alternative of a brace that starts with one. */
const NAMED = "\\.?[\\p{L}\\p{N}_-]";
const NAMED_ALTERNATIVE = `${NAMED}(?:(?!\\.\\.)[^{}()|,])*`;
const NAMED_BRACE = `\\{${NAMED_ALTERNATIVE}(?:,${NAMED_ALTERNATIVE})*\\}`;
/** Such a first name, or a `*` in its place; `./` and `**` + `/` add no name. */
const TELLS_FIRST_NAME = new RegExp(
  `^(?:(?:\\.|\\*\\*)/+)*(?:${NAMED}|\\*(?!\\(|\\*/)|${NAMED_BRACE})`,
  "u",
);

/** What may still let another name come first: a `..` that takes the first one back, a `|` or a parenthesis of no simple group. */
const TAKES_IT_BACK = /(?:^|\/)\.\.(?:\/|$)|[()|]/;

/** The `./` and `../` a pattern starts with, and an absolute one's `/` or drive. */
const LEADING_DOTS = /^(?:\.\.?\/+)+/;
const ABSOLUTE = /^(?:[A-Za-z]:)?\//;

/**
 * Does a pattern tell by its first characters that its first name is no `..`? A call that
 * lists by several patterns, one of which starts above the workspace, may read each of the
 * others from there too: one library does, and `??`, `(*)`, `!(x)` and `{a,*}` are `..` to
 * it. A name's own first character, a `*` in front, and a brace of such names are not, nor is
 * a pattern that leaves paths out (`!dist/**`) or holds no wildcard. The first name is the one
 * after the `../` it starts with; an absolute pattern may write the workspace's own
 * directories first, so there it is the first one with a wildcard.
 */
export function globTellsFirstName(pattern: string): boolean {
  return [pattern, ...globOtherReadings(pattern)].every((read) => {
    if (!FIRST_WILDCARD.test(read) || /^!(?!\()/.test(read)) return true;
    const names = ABSOLUTE.test(read)
      ? read.slice(globFixedStart(read).length)
      : read.replace(LEADING_DOTS, "");
    return TELLS_FIRST_NAME.test(names) && !TAKES_IT_BACK.test(names.replace(/\([^()]*\)/g, ""));
  });
}

/**
 * What the segment being read may be so far, one bit for each: `""`, `.` and `..`; `""` with
 * nothing of the whole path written before it, and one character with nothing before it, as
 * a drive's letter is. No bit: another name.
 */
const NOTHING = 1;
const DOT = 2;
const DOTS = 4;
const START = 8;
const LETTER = 16;

/** The segment states after one more literal `.`. */
function afterDot(states: number): number {
  return (states & NOTHING ? DOT : 0) | (states & DOT ? DOTS : 0);
}

/** A character that is part of a name in every library. */
const OF_A_NAME = /[\p{L}\p{N}_-]/uy;

/** The segment states after the character at `at`, read as itself. */
function afterCharacter(states: number, pattern: string, at: number): number {
  OF_A_NAME.lastIndex = at;
  if (!OF_A_NAME.test(pattern)) return states;
  return states & START ? LETTER : 0;
}

/** A range whose every value is a number or a letter of one case. */
const PLAIN_RANGE = /\{(?:-?\d+\.\.-?\d+|[a-z]\.\.[a-z]|[A-Z]\.\.[A-Z])(?:\.\.-?\d+)?\}/;
const PLAIN_RANGE_AT = new RegExp(PLAIN_RANGE, "y");

/** A closed class with nothing in it that is read as anything else: whether it is negated, and its characters. */
const PLAIN_CLASS = /\[([!^]?)([^\][\\/{}(),|"'`]+)\]/;
const PLAIN_CLASS_AT = new RegExp(PLAIN_CLASS, "y");

/** The segment states after one character of a {@link PLAIN_CLASS}. */
function afterClass(states: number, negated: boolean, characters: string): number {
  const name = states & START ? LETTER : 0;
  // A negated class is always a character of its own, and never one written out as a `.`.
  if (negated) return name;
  const dot = characters.includes(".") ? afterDot(states) : 0;
  return name | dot | (/[^\p{L}\p{N}_.-]/u.test(characters) ? states & ~START : 0);
}

/** What has no part in how braces pair: a plain class, an escaped character, a parenthesis. */
const BESIDE_BRACES = new RegExp(
  `${PLAIN_CLASS.source}|\\\\[^{},\\\\]|\\([^(){}[\\],\\\\"'\`]*\\)`,
  "g",
);

/**
 * Does every library pair the braces of a pattern alike: each one closed, with a comma of its
 * own or a {@link PLAIN_RANGE}, and no bracket, parenthesis, quote or `\` that could hide one?
 */
function pairsAlike(pattern: string): boolean {
  const rest = pattern.replace(BESIDE_BRACES, "").replace(new RegExp(PLAIN_RANGE, "g"), "");
  if (/[[\]()\\"'`]/.test(rest)) return false;
  const commas: boolean[] = [];
  for (const c of rest) {
    if (c === "{") commas.push(false);
    else if (c === "," && commas.length > 0) commas[commas.length - 1] = true;
    else if (c === "}" && commas.pop() !== true) return false;
  }
  return commas.length === 0;
}

/**
 * May the `..` at `at`, after a brace that opened, be a range that takes in a `.`, a separator
 * or a `\` (which some libraries drop): `{A..z}`, `{-..0}`, `{{A,b}..z}`? Such a range spells
 * characters the pattern does not write. A range of numbers, or a range's step, does not.
 */
function rangeSpellsAnything(pattern: string, at: number): boolean {
  const first = pattern[at - 1];
  const last = pattern[at + 2];
  if (first === undefined || first === "{" || first === ",") return false;
  if (last === undefined || last === ",") return false;
  // With no end written, one library still reads a range from what stands before and after a
  // brace inside this one: `{z{a,b}!..}`.
  if (last === "}") return pattern.lastIndexOf("}", at) > pattern.lastIndexOf("{", at);
  // An end that is a brace of its own may be any of its alternatives.
  if (first === "}" || last === "{") return true;
  if (first === "." && pattern[at - 2] !== "{") return false;
  // `[...slug]`: three dots are a name's own, unless the third one ends the range.
  if (last === "." && pattern[at + 3] !== "}" && !pattern.startsWith("..", at + 3)) return false;
  const digit = /\d/;
  if (digit.test(first) && last === "-" && digit.test(pattern[at + 3] ?? "")) return false;
  // The step of a range: what it steps through was read at its own `..`.
  if (at >= 4 && pattern.startsWith("..", at - 3)) return false;
  const [low, high] = [first.charCodeAt(0), last.charCodeAt(0)].sort((a, b) => a - b) as [
    number,
    number,
  ];
  return (low <= 0x2f && high >= 0x2e) || (low <= 0x5c && high >= 0x5c);
}

/** What an alternative of a brace or a group starts from, and what one of them may end as. */
type Alternatives = { from: number; ends: number };

/** {@link globClimbs} for one reading of a pattern, `\` read as an escape. */
function climbs(pattern: string): boolean {
  const paired = pairsAlike(pattern);
  const braced = pattern.includes("{");
  let states = NOTHING | START;
  let wild = false;
  // Every brace and group that is open, the innermost one last. Where braces do not pair alike
  // there is one for all of them, and it never closes: an alternative may start where any brace
  // before it opened, and a closing brace may end any alternative before it.
  const open: Alternatives[] = paired ? [] : [{ from: 0, ends: 0 }];
  const enter = (): Alternatives => {
    if (paired) open.push({ from: states, ends: 0 });
    const entered = open[open.length - 1] as Alternatives;
    entered.from |= states;
    return entered;
  };
  // Whether a `)` may close a group.
  let grouped = false;
  // The segment before the last `[` of no plain class, and whether a `.` followed it.
  let beforeClass = 0;
  let dotted = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] as string;
    const inside = open[open.length - 1];
    if (FIRST_WILDCARD.test(c)) wild = true;
    if (c === "/") {
      if (wild && (states & (DOTS | START)) !== 0) return true;
      states = NOTHING;
    } else if (c === ".") {
      if (!paired && braced && pattern[i + 1] === "." && rangeSpellsAnything(pattern, i)) {
        return true;
      }
      states = afterDot(states);
      dotted = true;
    } else if (c === ":" && wild && (states & LETTER) !== 0) {
      return true;
    } else if (c === "\\") {
      wild = true;
      i++;
      // Beside a brace, some libraries expand any escaped character to a `.`.
      const dot = pattern[i] === "." || braced;
      if (dot) dotted = true;
      const kept = (dot ? afterDot(states) : 0) | afterCharacter(states, pattern, i);
      if (pattern[i] === "/") {
        // A separator all the same for some, a character of the name for others.
        if ((states & (DOTS | START)) !== 0) return true;
        states = kept | NOTHING;
      } else states = kept;
    } else if (c === "(" || ("@+!?*".includes(c) && pattern[i + 1] === "(")) {
      wild = true;
      grouped = true;
      if (c !== "(") i++;
      states &= ~START;
      const entered = enter();
      // One with `!`, `?` or `*` in front may also match nothing.
      if ("!?*".includes(c)) entered.ends |= states;
    } else if (c === "{") {
      PLAIN_RANGE_AT.lastIndex = i;
      if (paired && PLAIN_RANGE_AT.test(pattern)) {
        i = PLAIN_RANGE_AT.lastIndex - 1;
        states = states & START ? LETTER : 0;
      } else enter();
    } else if (c === "|" && (inside === undefined || !paired)) {
      // Perhaps in no group, and then between two patterns.
      if ((states & DOTS) !== 0) return true;
      if (inside !== undefined) inside.ends |= states;
      states = NOTHING | START | (inside?.from ?? 0);
    } else if (inside !== undefined && (c === "," || c === "|")) {
      inside.ends |= states;
      states = inside.from;
    } else if (inside !== undefined && (c === "}" || (grouped && c === ")"))) {
      inside.ends |= states;
      states = c === "}" ? inside.ends : inside.ends & ~START;
      if (paired) {
        open.pop();
        if (c === ")") grouped = false;
      }
    } else if (c === "[") {
      PLAIN_CLASS_AT.lastIndex = i;
      const plain = PLAIN_CLASS_AT.exec(pattern);
      if (plain !== null) {
        i = PLAIN_CLASS_AT.lastIndex - 1;
        states = afterClass(states, plain[1] !== "", plain[2] as string);
        continue;
      }
      states &= ~START;
      beforeClass = states;
      dotted = false;
    } else if (c === "]") {
      // Any one character of the class, a `.` in it included.
      if (dotted) states |= afterDot(beforeClass);
    } else if (c === "*" || c === "?") {
      // No library lets one that starts a name stand for a `.`.
      states &= DOT | DOTS;
    } else states = afterCharacter(states, pattern, i);
  }
  return wild && (states & DOTS) !== 0;
}
