import { CrewhausError } from "@crewhaus/errors";
import { IPV4_IN_IPV6, hostSpellings } from "./host";
import { isE164Number, normalizePhoneNumber } from "./phone";
import { plainNames } from "./plain-names";
import { type ShellChain, foldCase, readShellChain, shellRestrictReading } from "./shell";
import { withoutTrailingDots } from "./trim";

export {
  type GlobLook,
  type GlobStart,
  type GlobStarts,
  MOST_GLOB_STARTS,
  globClimbs,
  globFixedStart,
  globNamesOthers,
  globOtherReadings,
  globStarts,
  globTellsFirstName,
} from "./glob-start";
export { hostSpellings, ipv4Address } from "./host";
export { isE164Number, normalizePhoneNumber } from "./phone";

export class PatternParseError extends CrewhausError {
  override readonly name = "PatternParseError";
  constructor(message: string, cause?: unknown) {
    super("tool", message, cause);
  }
}

export type CompiledPattern = {
  readonly toolGlob: string;
  readonly argGlob: string | null;
  /** The compiled tool-name glob. Internal: use {@link matchesToolName}. */
  readonly _toolRe: GlobMatcher;
  /** The compiled argument glob, or null for a bare tool pattern. */
  readonly _argRe: GlobMatcher | null;
};

/**
 * The glob metacharacters the glob compiler treats specially — the ONLY characters
 * that widen a match beyond a literal (`*` = any run, `?` = one char). Every
 * other character (`. + ^ $ { } ( ) | [ ] \`) is regex-escaped and matched
 * literally. `\` is the escape lead-in: `\*`, `\?`, `\\` match the literal
 * character. Exported so callers that inject an observed literal value into a
 * pattern (e.g. permission-suggest) can neutralise widening via
 * `escapeGlobLiteral` and stay in sync with the grammar defined HERE.
 */
export const GLOB_METACHARS: readonly string[] = Object.freeze(["\\", "*", "?"]);

/**
 * Escape a raw string so it matches ONLY itself when spliced into a glob
 * pattern. Backslash-escapes every {@link GLOB_METACHARS} character (backslash
 * first, so we don't double-escape the escapes we add). Round-trips through
 * the glob compiler: `escapeGlobLiteral("a*b")` → `"a\\*b"` → matches only "a*b".
 */
export function escapeGlobLiteral(value: string): string {
  let out = "";
  for (const ch of value) {
    if (ch === "\\" || ch === "*" || ch === "?") out += `\\${ch}`;
    else out += ch;
  }
  return out;
}

/**
 * Where the tokenizer stands when it reads a `**`, which decides what the
 * `**` means at a path-segment boundary: `a/**` must also match `a`, and a
 * leading double-star segment must also match a bare `b`.
 *
 *   - `"start"` — nothing emitted yet, OR the previous token was a `**` group
 *     that already absorbed the separator after it, so a new path segment
 *     begins here.
 *   - `"sep"`   — the last token is the literal `/` of a glob `/`. A `**` in
 *     this position folds that separator into its own optional group.
 *   - `"other"` — anything else; a `**` here is mid-segment and just means
 *     "any run of characters".
 *
 * Tracking this explicitly (rather than guessing from what was emitted) is the
 * fix for issue #17: a bare `**` once compiled to something that matched only
 * the empty string or a string starting with `/`, so a catch-all `Bash(**)`
 * rule was dead.
 */
type GlobPos = "start" | "sep" | "other";

/**
 * One step of a compiled glob. The grammar is small, and every construct is
 * one of these:
 *
 *   - `lit`       — one literal UTF-16 code unit;
 *   - `qmark`     — `?`: one code unit that is not `/`;
 *   - `star`      — `*`: any run of code units without a `/`;
 *   - `any`       — `**` mid-segment: any run at all, newlines included;
 *   - `optPrefix` — a leading `**` + `/`: an optional "any run then `/`";
 *   - `mid`       — `/` + `**` + `/`: a `/`, optionally followed by
 *                   "any run then `/`";
 *   - `optSuffix` — a trailing `/` + `**`: an optional "`/` then any run".
 */
type GlobToken =
  | { readonly k: "lit"; readonly c: number }
  | { readonly k: "qmark" | "star" | "any" | "optPrefix" | "mid" | "optSuffix" };

const SLASH = 0x2f;
const DOT = 0x2e;

/**
 * Does `rest`, read after `prefix`, start a segment with `.` anywhere — a
 * name a walk that skips hidden entries never reaches?
 */
function startsHiddenSegment(prefix: string, rest: string): boolean {
  let atStart = prefix === "" || prefix.endsWith("/");
  for (let i = 0; i < rest.length; i++) {
    const c = rest.charCodeAt(i);
    if (atStart && c === DOT) return true;
    atStart = c === SLASH;
  }
  return false;
}

function tokenizeGlob(glob: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  let i = 0;
  let pos: GlobPos = "start";
  while (i < glob.length) {
    const ch = glob.charAt(i);
    if (ch === "\\" && i + 1 < glob.length) {
      // Escape lead-in: the next code unit is literal, never a metachar. Lets
      // `escapeGlobLiteral` emit `\*`/`\?`/`\\` that match the literal
      // character. An escaped `/` is still a separator, so a following `**`
      // folds it exactly as it would an unescaped one.
      const lit = glob.charCodeAt(i + 1);
      tokens.push({ k: "lit", c: lit });
      pos = lit === SLASH ? "sep" : "other";
      i += 2;
    } else if (ch === "*" && glob[i + 1] === "*") {
      const afterTwo = glob[i + 2];
      if (afterTwo === "/" && pos === "start") {
        tokens.push({ k: "optPrefix" });
        pos = "start";
        i += 3;
      } else if (afterTwo === "/" && pos === "sep") {
        tokens.pop(); // the `/` just emitted is part of this group
        tokens.push({ k: "mid" });
        pos = "start";
        i += 3;
      } else if (afterTwo === undefined && pos === "sep") {
        tokens.pop();
        tokens.push({ k: "optSuffix" });
        pos = "other";
        i += 2;
      } else {
        // A bare `**`, a `**` glued to a non-separator (`rm**`), or a
        // redundant `**` right after another `**` group: any run at all.
        tokens.push({ k: "any" });
        pos = "other";
        i += 2;
      }
    } else if (ch === "*") {
      tokens.push({ k: "star" });
      pos = "other";
      i++;
    } else if (ch === "?") {
      tokens.push({ k: "qmark" });
      pos = "other";
      i++;
    } else {
      tokens.push({ k: "lit", c: glob.charCodeAt(i) });
      pos = ch === "/" ? "sep" : "other";
      i++;
    }
  }
  return tokens;
}

/** A state of the glob automaton. Index 0 is always the accepting state. */
type GlobState =
  | {
      readonly t: "lit";
      readonly c: number;
      readonly out: number;
      /**
       * The literal is the first thing its segment of the glob writes (or
       * follows a bare `**`, which may end on a `/`): the only way a Glob
       * tool pattern reads a name that starts with `.`.
       */
      readonly lead?: true;
    }
  | { readonly t: "notSlash"; readonly out: number }
  | { readonly t: "anyChar"; readonly out: number }
  | { t: "split"; a: number; readonly b: number }
  | { readonly t: "accept" };

/**
 * The work a match does, counted as it goes, and how much it may do.
 *
 * `steps` is what the matches given this object have visited so far, one per
 * automaton state (a glob with no wildcard counts the value's length), plus
 * an MCP tool name's length where its older spelling is worked out (see
 * {@link matchesToolName}).
 *
 * With a `limit`, a match answers `false` as soon as `steps` reaches it. So a
 * `false` with `steps >= limit` proves nothing either way, and a caller that
 * sets a limit reads `steps` after the call. A match passes its limit by at
 * most the one set of states it was reading. With no `limit`, every answer is
 * the glob's.
 */
export type MatchWork = { steps: number; readonly limit?: number };

/**
 * A compiled glob: `test(value)` says whether the glob matches the whole of
 * `value`.
 *
 * This used to be a JavaScript RegExp, and a backtracking regex with several
 * `*` in it takes polynomial time — `Bash(*git*push*--force*)` against an
 * 18 KB command blocked the event loop for twelve seconds, and a rule with a
 * handful more wildcards did not finish at all. Every tool call is matched
 * against every rule, synchronously, with a model-supplied argument.
 *
 * So the glob is compiled to a small automaton and run by keeping the SET of
 * states it could be in (Thompson's construction). Each character is looked
 * at once, against each state once: the time is proportional to the length
 * of the value times the length of the glob, whatever the input looks like.
 * The language accepted is exactly the old regex's — the test suite checks
 * the two against each other.
 *
 * `work`, when passed, has the number of automaton states visited added to
 * `work.steps`: a count of the work done that does not depend on how busy
 * the machine is, so a test can check the cost grows linearly without
 * racing a clock. With a `work.limit`, the match also stops inside itself
 * (see {@link MatchWork}).
 */
export type GlobMatcher = {
  readonly test: (value: string, work?: MatchWork) => boolean;
  /**
   * Whether the glob matches `prefix` followed by SOME run of characters
   * without a `/` (possibly none): for a value that stands for every value
   * in its last segment (see `OperativeValue.standsForAny`). With `segments`
   * above 1, that many such runs joined by `/` — a value that stands for
   * every `<qualifier>/<value>` (see `OperativeValue.anyQualifier`).
   */
  readonly matchesSegmentAfter: (prefix: string, segments?: number) => boolean;
  /**
   * Whether the glob matches `prefix` followed by SOME continuation (possibly
   * none): a run without a `/` when `tail` is `"segment"`, any run at all
   * when it is `"run"`, and a run in which no segment starts with `.` when
   * it is `"visible"`.
   */
  readonly matchesSomeAfter: (prefix: string, tail: AnyValueTail) => boolean;
  /**
   * Whether the glob matches `prefix` followed by EVERY continuation of the
   * `tail` kind — what an allow must satisfy to grant a value that stands for
   * every value. With `segments` above 1 and a `"segment"` tail, every
   * continuation of up to that many segments joined by `/`: a value that
   * stands for every `<qualifier>/<value>` as well as every value (see
   * `OperativeValue.anyQualifier`). `false` when working that out would take
   * more than a bounded amount of work: an allow that cannot be shown to
   * cover every value grants nothing.
   */
  readonly matchesEveryAfter: (prefix: string, tail: AnyValueTail, segments?: number) => boolean;
  /** The glob has no wildcard: it matches one string, written with escapes resolved. */
  readonly isLiteral: boolean;
};

/**
 * What follows the prefix of a value that stands for every value: one path
 * segment (an address after `<chainId>/`), or any run of characters (a path,
 * a URL or a command, which may hold `/`). `"visible"` is a run in which no
 * segment starts with `.`: what a walk that skips hidden entries reaches
 * beneath a directory (see `OperativeValue.beneath`). {@link
 * GlobMatcher.matchesEveryAfter} reads it as `"run"`, which only asks more
 * of an allow.
 */
export type AnyValueTail = "segment" | "run" | "visible";

/**
 * How many sets of automaton states {@link GlobMatcher.matchesEveryAfter}
 * explores before it gives up and answers `false`. A glob a person writes
 * reaches a handful; the bound keeps a pathological one from stalling the
 * permission gate.
 */
const EVERY_AFTER_STATE_SETS = 4096;

/** A glob's automaton: its states (index 0 accepts) and where it starts. */
type Automaton = { readonly states: ReadonlyArray<GlobState>; readonly start: number };

/** Thompson's construction over the tokens: see {@link GlobMatcher}. */
function buildAutomaton(tokens: ReadonlyArray<GlobToken>): Automaton {
  const states: GlobState[] = [{ t: "accept" }];
  const push = (state: GlobState): number => states.push(state) - 1;
  const loop = (t: "notSlash" | "anyChar", exit: number): number => {
    const split: GlobState = { t: "split", a: -1, b: exit };
    const splitAt = push(split);
    split.a = push({ t, out: splitAt });
    return splitAt;
  };
  const optionalRunThenSlash = (next: number): number => {
    const slash = push({ t: "lit", c: SLASH, out: next });
    return push({ t: "split", a: loop("anyChar", slash), b: next });
  };

  // Build right to left, so each fragment knows where it continues.
  let next = 0;
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i] as GlobToken;
    switch (token.k) {
      case "lit": {
        const before = tokens[i - 1];
        const lead =
          before === undefined ||
          (before.k === "lit" ? before.c === SLASH : before.k !== "star" && before.k !== "qmark");
        next = push({ t: "lit", c: token.c, out: next, ...(lead ? { lead: true as const } : {}) });
        break;
      }
      case "qmark":
        next = push({ t: "notSlash", out: next });
        break;
      case "star":
        next = loop("notSlash", next);
        break;
      case "any":
        next = loop("anyChar", next);
        break;
      case "optPrefix":
        next = optionalRunThenSlash(next);
        break;
      case "mid":
        next = push({ t: "lit", c: SLASH, out: optionalRunThenSlash(next) });
        break;
      case "optSuffix": {
        const slash = push({ t: "lit", c: SLASH, out: loop("anyChar", next) });
        next = push({ t: "split", a: slash, b: next });
        break;
      }
    }
  }
  return { states, start: next };
}

/** The non-split states reachable from `from` without reading, sorted. */
function closureIn(automaton: Automaton, from: ReadonlyArray<number>): number[] {
  const { states } = automaton;
  const seen = new Uint8Array(states.length);
  const out: number[] = [];
  const stack = [...from];
  while (stack.length > 0) {
    const s = stack.pop() as number;
    if (seen[s] === 1) continue;
    seen[s] = 1;
    const st = states[s] as GlobState;
    if (st.t === "split") stack.push(st.b, st.a);
    else out.push(s);
  }
  return out.sort((a, b) => a - b);
}

/** Each state's closure, worked out once per automaton. */
const stateClosures = new WeakMap<Automaton, Array<number[] | undefined>>();

function closureOfState(automaton: Automaton, state: number): number[] {
  let cache = stateClosures.get(automaton);
  if (cache === undefined) {
    cache = [];
    stateClosures.set(automaton, cache);
  }
  let closure = cache[state];
  if (closure === undefined) {
    closure = closureIn(automaton, [state]);
    cache[state] = closure;
  }
  return closure;
}

/** Does a (non-split) state read the character `c`? */
function reads(st: GlobState, c: number): boolean {
  return (
    (st.t === "lit" && st.c === c) || (st.t === "notSlash" && c !== SLASH) || st.t === "anyChar"
  );
}

/** The states after reading `c` from the (closed) set `set`, closed again. */
function stepIn(automaton: Automaton, set: ReadonlyArray<number>, c: number): number[] {
  const next: number[] = [];
  for (const s of set) {
    const st = automaton.states[s] as GlobState;
    if (reads(st, c)) next.push((st as { out: number }).out);
  }
  return next.length === 0 ? next : closureIn(automaton, next);
}

/**
 * {@link closureIn} with its work charged to `budget`: one step per state it
 * visits. `scratch` is a zeroed array as long as the automaton's states,
 * reused across calls and left zeroed again, so the work follows the states
 * the closure reaches rather than the automaton's size.
 */
function closureWithin(
  automaton: Automaton,
  from: ReadonlyArray<number>,
  scratch: Uint8Array,
  budget: InclusionBudget,
): number[] {
  const { states } = automaton;
  const visited: number[] = [];
  const out: number[] = [];
  const stack = [...from];
  while (stack.length > 0) {
    const s = stack.pop() as number;
    if (scratch[s] === 1) continue;
    scratch[s] = 1;
    visited.push(s);
    const st = states[s] as GlobState;
    if (st.t === "split") stack.push(st.b, st.a);
    else out.push(s);
  }
  for (const s of visited) scratch[s] = 0;
  budget.steps -= visited.length;
  return out.sort((a, b) => a - b);
}

/** {@link stepIn} with its closure charged to `budget` ({@link closureWithin}). */
function stepWithin(
  automaton: Automaton,
  set: ReadonlyArray<number>,
  c: number,
  scratch: Uint8Array,
  budget: InclusionBudget,
): number[] {
  const next: number[] = [];
  for (const s of set) {
    const st = automaton.states[s] as GlobState;
    if (reads(st, c)) next.push((st as { out: number }).out);
  }
  return next.length === 0 ? next : closureWithin(automaton, next, scratch, budget);
}

/**
 * Does `st`, a state of a Glob tool pattern, read a `.` that starts a name?
 * Only a literal the pattern writes first in its segment does: the tool's
 * wildcards never read one (Bun.Glob with `dot: false`).
 */
function readsLeadingDot(st: GlobState): boolean {
  return st.t === "lit" && st.c === DOT && st.lead === true;
}

/**
 * Is there a path both automata accept? With `visible`, `a` is a Glob tool
 * pattern, and a path counts only when every `.` that starts one of its
 * segments is one `a` writes literally ({@link readsLeadingDot}): the tool
 * lists `.env` for the pattern `.env`, and `secrets/.key` for `*` + `/.key`,
 * never a hidden name for `**` + `/*`. That reads at least every path the
 * tool lists: Bun.Glob does not descend into a hidden directory a pattern
 * names literally part-way (`.secrets/key.txt` lists nothing), and reading
 * those as listed only fires more denies and asks. The search runs over
 * pairs of states, one from each, reading one character at a time: a
 * literal on either side decides it, and two wildcards read a character
 * that is neither `/` nor `.`, which leaves every choice open.
 */
function automataIntersect(
  a: Automaton,
  b: Automaton,
  visible: boolean,
  startsSegment = true,
): boolean {
  const width = b.states.length;
  // Sparse: a long pattern against a long rule visits few of the pairs.
  const seen = new Set<number>();
  const stack: Array<readonly [number, number, boolean]> = [];
  const pushPairs = (xs: ReadonlyArray<number>, ys: ReadonlyArray<number>, atStart: boolean) => {
    for (const x of xs) for (const y of ys) stack.push([x, y, atStart]);
  };
  pushPairs(closureIn(a, [a.start]), closureIn(b, [b.start]), startsSegment);
  while (stack.length > 0) {
    const [x, y, atStart] = stack.pop() as readonly [number, number, boolean];
    const key = (x * width + y) * 2 + (atStart ? 1 : 0);
    if (seen.has(key)) continue;
    seen.add(key);
    const sx = a.states[x] as GlobState;
    const sy = b.states[y] as GlobState;
    if (sx.t === "accept" && sy.t === "accept") return true;
    if (sx.t === "accept" || sy.t === "accept" || sx.t === "split" || sy.t === "split") continue;
    const c = sx.t === "lit" ? sx.c : sy.t === "lit" ? sy.c : OTHER;
    if (!reads(sx, c) || !reads(sy, c)) continue;
    if (visible && atStart && c === DOT && !readsLeadingDot(sx)) continue;
    pushPairs(closureOfState(a, sx.out), closureOfState(b, sy.out), c === SLASH);
  }
  return false;
}

/** A character no glob here names specially: neither `/` nor `.`. */
const OTHER = 0x61;

/**
 * Does `outer` accept every path `inner` accepts (with `visible`, `inner` is
 * a Glob tool pattern and every path it can list, as {@link
 * automataIntersect} reads it)? Both are determinised together,
 * one character class at a time, and a set of `inner`'s states that accepts
 * beside a set of `outer`'s that does not is a path `outer` misses. `false`
 * when working that out would take more than a bounded amount of work: an
 * allow that cannot be shown to cover every path grants nothing. With
 * `prepared` (the two globs as {@link globIncludedIn} built them under a
 * budget), the work is charged to that {@link InclusionBudget} as the type
 * counts it, and the answer is `false` once it is spent.
 */
function automatonIncludedIn(
  inner: Automaton,
  outer: Automaton,
  visible: boolean,
  startsSegment = true,
  prepared?: PreparedPair,
): boolean {
  const budget = prepared?.budget;
  const alphabet = new Set<number>([SLASH, DOT]);
  if (prepared === undefined) {
    for (const auto of [inner, outer]) {
      for (const st of auto.states) if (st.t === "lit") alphabet.add(st.c);
    }
  } else {
    // Each glob's letters were read once, when it was built. Joining them,
    // with the two added above and the one added below, is charged here.
    prepared.budget.steps -= prepared.inner.alphabet.length + prepared.outer.alphabet.length + 3;
    if (prepared.budget.steps <= 0) return false;
    for (const c of prepared.inner.alphabet) alphabet.add(c);
    for (const c of prepared.outer.alphabet) alphabet.add(c);
  }
  let other = OTHER;
  while (alphabet.has(other)) other++;
  alphabet.add(other);
  // With a budget, closures are worked out by `closureWithin`, which visits
  // only the states it reaches and charges each one to the budget, in each
  // glob's own working array.
  const counted =
    prepared === undefined
      ? undefined
      : {
          budget: prepared.budget,
          inner: prepared.inner.scratch,
          outer: prepared.outer.scratch,
        };
  const first: readonly [number[], number[], boolean] =
    counted === undefined
      ? [closureIn(inner, [inner.start]), closureIn(outer, [outer.start]), startsSegment]
      : [
          closureWithin(inner, [inner.start], counted.inner, counted.budget),
          closureWithin(outer, [outer.start], counted.outer, counted.budget),
          startsSegment,
        ];
  if (budget !== undefined && budget.steps <= 0) return false;
  if (first[0].includes(0) && !first[1].includes(0)) return false;
  const keyOf = (i: ReadonlyArray<number>, o: ReadonlyArray<number>, atStart: boolean) =>
    `${atStart ? 1 : 0}|${i.join(",")}|${o.join(",")}`;
  const seen = new Set<string>([keyOf(...first)]);
  const queue: Array<readonly [number[], number[], boolean]> = [first];
  while (queue.length > 0) {
    const [i, o, atStart] = queue.pop() as readonly [number[], number[], boolean];
    for (const c of alphabet) {
      // A `.` that starts a name is read only by a literal the pattern
      // writes there; its wildcards never list one.
      const from =
        visible && atStart && c === DOT
          ? i.filter((s) => readsLeadingDot(inner.states[s] as GlobState))
          : i;
      if (budget !== undefined) {
        budget.steps -= 1 + i.length + o.length;
        if (budget.steps <= 0) return false;
      }
      const ni =
        counted === undefined
          ? stepIn(inner, from, c)
          : stepWithin(inner, from, c, counted.inner, counted.budget);
      if (budget !== undefined && budget.steps <= 0) return false;
      if (ni.length === 0) continue;
      const no =
        counted === undefined
          ? stepIn(outer, o, c)
          : stepWithin(outer, o, c, counted.outer, counted.budget);
      if (budget !== undefined && budget.steps <= 0) return false;
      if (ni.includes(0) && !no.includes(0)) return false;
      const key = keyOf(ni, no, c === SLASH);
      if (seen.has(key)) continue;
      if (seen.size >= EVERY_AFTER_STATE_SETS) return false;
      seen.add(key);
      queue.push([ni, no, c === SLASH]);
    }
  }
  return true;
}

/**
 * Work a caller lets {@link globIncludedIn} do, shared across calls: each
 * call spends `steps` and leaves what is left. One step is one automaton
 * state touched once. A glob's automaton is built once per budget object,
 * and its build spends one step per state, once (which also pays for reading
 * its alphabet and for its working array); a later call with the same budget
 * and the same glob reuses it. When `inner` has no wildcard, a call reads
 * its one string through `outer`'s automaton: each character spends one step
 * plus one per state in the set it is read from, and each closure worked out
 * after it spends one step per state it visits. Otherwise a call
 * spends one step per letter of its two globs' alphabets, plus three, to
 * join them; each character read from a pair of state sets spends one step
 * plus one per state in either set, and each closure worked out after it
 * spends one step per state it visits. Every other part of a call is bounded
 * by what these charges count, so the work of the calls made with one budget
 * grows with the steps they spend.
 */
export type InclusionBudget = { steps: number };

/** A glob's automaton, built under a budget, with what each call reuses. */
type PreparedGlob = {
  readonly automaton: Automaton;
  /** The one string it matches, when it has no wildcard. */
  readonly literal: string | undefined;
  /** The characters its literals read, each once. */
  readonly alphabet: ReadonlyArray<number>;
  /**
   * Zeroed, as long as its states: {@link closureWithin}'s working array,
   * which it leaves zeroed again, so calls take turns with it.
   */
  readonly scratch: Uint8Array;
};

/** Two prepared globs and the budget a call charges, for {@link automatonIncludedIn}. */
type PreparedPair = {
  readonly budget: InclusionBudget;
  readonly inner: PreparedGlob;
  readonly outer: PreparedGlob;
};

/**
 * The globs built for each holder, by their text: the budget that paid for
 * them, or the `innerFor` a caller of {@link globIncludedIn} names. Every
 * entry was paid for by its budget, so a cache holds no more than was
 * charged, and it goes when its holder does.
 */
const preparedGlobs = new WeakMap<object, Map<string, PreparedGlob>>();

/**
 * `glob`'s automaton under `budget`: built and charged one step per state the
 * first time `holder` asks for it, reused after. Undefined when the build
 * spends the budget.
 */
function preparedWithin(
  glob: string,
  budget: InclusionBudget,
  holder: object,
): PreparedGlob | undefined {
  let built = preparedGlobs.get(holder);
  if (built === undefined) {
    built = new Map();
    preparedGlobs.set(holder, built);
  }
  const known = built.get(glob);
  if (known !== undefined) return known;
  const tokens = tokenizeGlob(glob);
  const automaton = buildAutomaton(tokens);
  budget.steps -= automaton.states.length;
  if (budget.steps <= 0) return undefined;
  const letters = new Set<number>();
  for (const st of automaton.states) if (st.t === "lit") letters.add(st.c);
  let literal: string | undefined = "";
  for (const t of tokens) {
    if (t.k !== "lit") {
      literal = undefined;
      break;
    }
    literal += String.fromCharCode(t.c);
  }
  const prepared: PreparedGlob = {
    automaton,
    literal,
    alphabet: [...letters],
    scratch: new Uint8Array(automaton.states.length),
  };
  built.set(glob, prepared);
  return prepared;
}

/**
 * Does `glob`'s automaton accept `text`? Each character read spends one step
 * plus one per state in the set it is read from, before it is read, and each
 * closure worked out after it spends one step per state it visits
 * ({@link closureWithin}). Reading stops at the first character no state
 * reads. `false` once `budget` is spent.
 */
function acceptsWithin(glob: PreparedGlob, text: string, budget: InclusionBudget): boolean {
  const { automaton, scratch } = glob;
  let set = closureWithin(automaton, [automaton.start], scratch, budget);
  for (let i = 0; i < text.length; i++) {
    if (budget.steps <= 0 || set.length === 0) return false;
    budget.steps -= 1 + set.length;
    if (budget.steps <= 0) return false;
    set = stepWithin(automaton, set, text.charCodeAt(i), scratch, budget);
  }
  return budget.steps > 0 && set.includes(0);
}

/**
 * Does `outer` match every string `inner` matches? Both are globs in this
 * module's grammar. `false` when that cannot be shown within a bounded
 * amount of work, so a caller that acts on `true` acts only on a proof.
 *
 * With a `budget`, the call also stops once the budget is spent, and builds
 * nothing when it starts spent. A `false` that leaves `budget.steps <= 0`
 * proves nothing either way, so a caller reads the budget after the call.
 * Calls made with one budget build each distinct glob once between them
 * (see {@link InclusionBudget}). `innerFor` is for an `inner` only a few
 * calls read: its automaton is built once for that object, and let go with
 * it, where one built for the budget is kept as long as the budget is.
 */
export function globIncludedIn(
  inner: string,
  outer: string,
  budget?: InclusionBudget,
  innerFor?: object,
): boolean {
  if (budget === undefined) {
    return automatonIncludedIn(
      buildAutomaton(tokenizeGlob(inner)),
      buildAutomaton(tokenizeGlob(outer)),
      false,
    );
  }
  if (budget.steps <= 0) return false;
  const innerGlob = preparedWithin(inner, budget, innerFor ?? budget);
  if (innerGlob === undefined) return false;
  const outerGlob = preparedWithin(outer, budget, budget);
  if (outerGlob === undefined) return false;
  // A glob with no wildcard matches one string: `outer` matches all of it
  // exactly when it matches that string.
  if (innerGlob.literal !== undefined) return acceptsWithin(outerGlob, innerGlob.literal, budget);
  return automatonIncludedIn(innerGlob.automaton, outerGlob.automaton, false, true, {
    budget,
    inner: innerGlob,
    outer: outerGlob,
  });
}

/** Is there a string both globs match? Both are globs in this module's grammar. */
export function globsMeet(a: string, b: string): boolean {
  return automataIntersect(buildAutomaton(tokenizeGlob(a)), buildAutomaton(tokenizeGlob(b)), false);
}

/**
 * The longest Glob pattern a rule is checked against as a pattern. A longer
 * one gets no allow and every deny: a person does not write one.
 */
export const MAX_GLOB_PATTERN_CHARS = 1024;

/** Characters the Glob tool's matcher reads specially and this grammar does not. */
const LISTING_ONLY = /[[\]{}!\\]/;

/**
 * Whether a pattern {@link listingGlob} rewrites may spell a name that starts
 * with `.`: a `.` at the start or after anything but a name character or a
 * wildcard (a separator, a brace, a comma, a class, a negation, an escape),
 * or a `.` inside a class. Bun.Glob lists such a name (`{a,b}` + `/.env`,
 * `[s]ecrets` + `/.key`), so the rewrite's reading must hold hidden names
 * too. After a letter, a digit or a wildcard (`*.ts`) a `.` starts no name.
 */
const SPELLS_HIDDEN = /(?:^|[^\p{L}\p{N}_~*?-])\.|\[[^\]]*\.[^\]]*\]/u;

/**
 * A Glob pattern in this module's glob grammar, reading at least every path
 * the Glob tool can list with it. `*`, `**` and `?` mean the same in both. A
 * pattern with a bracket class, a brace list, a negation or an escape is
 * read as everything under its literal directory part (`src/{a,b}/*.ts` as
 * `src/**`), which only ever reads more; hidden names included when it may
 * spell one ({@link SPELLS_HIDDEN}).
 */
function listingGlob(pattern: string): string {
  return LISTING_ONLY.test(pattern) ? underLiteralPart(pattern, /[*?[\]{}!\\]/) : pattern;
}

/** Everything under the directories a pattern writes before its first name with one of `stops`, which it has. */
function underLiteralPart(pattern: string, stops: RegExp): string {
  const names = pattern.split("/");
  const literal = names.slice(
    0,
    names.findIndex((name) => stops.test(name)),
  );
  return literal.length === 0 ? "**" : `${literal.join("/")}/**`;
}

/** A parenthesis or `|` that some libraries read as a group of names, and not as part of one name. */
const GROUPED = /[@+?*!]\(|\)[?*+]|\||\(\?/;

/**
 * Does a parenthesis open in `pattern` that nothing closes? One that is escaped or stands in a
 * class does neither. A `]` right at the start of a class is one of its characters. A class that
 * never ends is none, so a parenthesis that opens in it counts.
 */
function leavesOneOpen(pattern: string): boolean {
  let open = 0;
  let inClass = 0;
  let start = -1;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") i++;
    else if (start >= 0) {
      if (c === "(") inClass++;
      else if (c === "]" && !/^\[[!^]?$/.test(pattern.slice(start, Math.min(i, start + 3)))) {
        start = -1;
        inClass = 0;
      }
    } else if (c === "[") start = i;
    else if (c === "(") open++;
    else if (c === ")" && open > 0) open--;
  }
  return open + inClass > 0;
}

/**
 * May some library read a group in `pattern` ({@link GROUPED})? A parenthesis that never closes is
 * one beside a class, a brace list or a `**`: a library then lists paths with any part of the
 * pattern left out.
 */
function holdsGroup(pattern: string): boolean {
  if (GROUPED.test(pattern)) return true;
  if (!/[[{]|\*\*/.test(pattern)) return false;
  return leavesOneOpen(pattern);
}

/**
 * The glob an allow reads a pattern as. The Glob tool lists a name with parentheses as it is
 * written (`app/(shop)/[id]/page.tsx`); a library another tool hands its pattern to may read
 * them as a group. A group of several names, or one with a mark (`@(a|b)`, `(a|b)`, `(a)?`),
 * is read like a brace list, which holds the names as they are written too, and so is one that
 * never closes ({@link holdsGroup}).
 */
function allowedGlob(pattern: string): string {
  return holdsGroup(pattern) ? underLiteralPart(pattern, /[*?[\]{}()|!\\]/) : listingGlob(pattern);
}

/**
 * The globs a deny or ask reads a pattern as: as an allow does ({@link allowedGlob}), and one
 * plain name in parentheses also without them, where a name that is nothing else is none.
 */
function restrictedGlobs(pattern: string): string[] {
  if (holdsGroup(pattern)) return [allowedGlob(pattern)];
  const names = pattern.split("/").filter((name) => name === "" || /[^()]/.test(name));
  return [...new Set([pattern, names.join("/").replace(/[()]/g, "")])].map(listingGlob);
}

/** Whether `work` has reached its limit, when it has one: no answer after that proves anything. */
function limitReached(work: MatchWork | undefined): boolean {
  return work?.limit !== undefined && work.steps >= work.limit;
}

function compileGlob(glob: string): GlobMatcher {
  const tokens = tokenizeGlob(glob);
  // Fast path: a glob with no metacharacters is a string comparison. Most
  // tool-name halves (`Read`, `Bash`) are this.
  if (tokens.every((t) => t.k === "lit")) {
    let literal = "";
    for (const t of tokens) literal += String.fromCharCode((t as { c: number }).c);
    const someAfter = (prefix: string, tail: AnyValueTail): boolean => {
      if (!literal.startsWith(prefix)) return false;
      const rest = literal.slice(prefix.length);
      if (tail === "run") return true;
      if (tail === "segment") return !rest.includes("/");
      return !startsHiddenSegment(prefix, rest);
    };
    return {
      test: (value: string, work?: MatchWork) => {
        if (work !== undefined) {
          work.steps += value.length;
          if (limitReached(work)) return false;
        }
        return value === literal;
      },
      matchesSegmentAfter: (prefix: string, segments = 1) =>
        literal.startsWith(prefix) &&
        literal.slice(prefix.length).split("/").length === Math.max(1, segments),
      matchesSomeAfter: someAfter,
      // One string: never both the prefix alone and the prefix plus more.
      matchesEveryAfter: () => false,
      isLiteral: true,
    };
  }

  const automaton = buildAutomaton(tokens);
  const { states, start } = automaton;
  const count = states.length;
  const closureOf = (from: ReadonlyArray<number>): number[] => closureIn(automaton, from);
  const stepOn = (set: ReadonlyArray<number>, c: number): number[] => stepIn(automaton, set, c);

  /** The states after reading `prefix` from the start, like `test` does. */
  function afterPrefix(prefix: string): number[] {
    let current = closureOf([start]);
    for (let i = 0; i < prefix.length && current.length > 0; i++) {
      current = stepOn(current, prefix.charCodeAt(i));
    }
    return current;
  }

  /**
   * Whether the accepting state is reachable after the prefix reading a
   * `"visible"` run: the search carries whether the next character starts a
   * segment, where a `.` may not be read.
   */
  function someVisibleAfter(prefix: string): boolean {
    const startsSegment = prefix === "" || prefix.endsWith("/");
    const seen = new Uint8Array(count * 2);
    const stack: Array<readonly [number, boolean]> = afterPrefix(prefix).map(
      (s) => [s, startsSegment] as const,
    );
    while (stack.length > 0) {
      const [s, atStart] = stack.pop() as readonly [number, boolean];
      const key = s * 2 + (atStart ? 1 : 0);
      if (seen[key] === 1) continue;
      seen[key] = 1;
      const st = states[s] as GlobState;
      if (st.t === "accept") return true;
      if (st.t === "split") {
        stack.push([st.b, atStart], [st.a, atStart]);
      } else if (st.t === "lit") {
        if (st.c === SLASH) stack.push([st.out, true]);
        else if (!(atStart && st.c === DOT)) stack.push([st.out, false]);
      } else if (st.t === "notSlash" || st.t === "anyChar") {
        // Some character that is neither `/` nor `.` is allowed anywhere and
        // leaves the segment open. Reading `/` here would only restrict what
        // comes next, so it never reaches an accepting state this cannot.
        stack.push([st.out, false]);
      }
    }
    return false;
  }

  /** Whether the accepting state is reachable after the prefix, reading `tail` characters. */
  function someAfter(prefix: string, tail: AnyValueTail): boolean {
    if (tail === "visible") return someVisibleAfter(prefix);
    const seen = new Uint8Array(count);
    const stack = afterPrefix(prefix);
    while (stack.length > 0) {
      const s = stack.pop() as number;
      if (seen[s] === 1) continue;
      seen[s] = 1;
      const st = states[s] as GlobState;
      if (st.t === "accept") return true;
      if (st.t === "split") stack.push(st.b, st.a);
      else if (
        (st.t === "lit" && (tail === "run" || st.c !== SLASH)) ||
        st.t === "notSlash" ||
        st.t === "anyChar"
      ) {
        stack.push(st.out);
      }
    }
    return false;
  }

  return {
    test(value: string, work?: MatchWork): boolean {
      // `seen[s] === step` ⇔ state s is already in the set for this step.
      const seen = new Int32Array(count).fill(-1);
      let current: number[] = [];
      let following: number[] = [];
      const stack: number[] = [];
      const add = (into: number[], state: number, step: number): void => {
        stack.push(state);
        while (stack.length > 0) {
          const s = stack.pop() as number;
          if (seen[s] === step) continue;
          seen[s] = step;
          const st = states[s] as GlobState;
          if (st.t === "split") {
            stack.push(st.b, st.a);
          } else {
            into.push(s);
          }
        }
      };
      add(current, start, 0);
      let steps = 0;
      const allowed =
        work?.limit === undefined ? Number.POSITIVE_INFINITY : work.limit - work.steps;
      const done = (answer: boolean): boolean => {
        if (work !== undefined) work.steps += steps;
        return answer;
      };
      for (let i = 0; i < value.length; i++) {
        const c = value.charCodeAt(i);
        following.length = 0;
        steps += current.length;
        if (steps >= allowed) return done(false);
        for (const s of current) {
          const st = states[s] as GlobState;
          if (
            (st.t === "lit" && st.c === c) ||
            (st.t === "notSlash" && c !== SLASH) ||
            st.t === "anyChar"
          ) {
            add(following, st.out, i + 1);
          }
        }
        if (following.length === 0) return done(false);
        [current, following] = [following, current];
      }
      return done(current.includes(0));
    },
    matchesSegmentAfter(prefix: string, segments = 1): boolean {
      // Run the prefix like `test` does, then ask whether the accepting
      // state can be reached reading characters that are not `/`, with
      // exactly `segments - 1` slashes between them.
      let current = afterPrefix(prefix);
      if (current.length === 0) return false;
      const slashes = Math.max(1, segments) - 1;
      for (let level = 0; level <= slashes; level++) {
        // The states reachable at this level reading no `/`; a transition
        // that can read one leads to the next level.
        const seen = new Uint8Array(count);
        const stack = [...current];
        const next: number[] = [];
        while (stack.length > 0) {
          const s = stack.pop() as number;
          if (seen[s] === 1) continue;
          seen[s] = 1;
          const st = states[s] as GlobState;
          if (st.t === "accept") {
            if (level === slashes) return true;
            continue;
          }
          if (st.t === "split") {
            stack.push(st.b, st.a);
            continue;
          }
          if ((st.t === "lit" && st.c !== SLASH) || st.t === "notSlash" || st.t === "anyChar") {
            stack.push(st.out);
          }
          if ((st.t === "lit" && st.c === SLASH) || st.t === "anyChar") next.push(st.out);
        }
        if (next.length === 0) return false;
        current = next;
      }
      return false;
    },
    matchesSomeAfter: someAfter,
    isLiteral: false,
    matchesEveryAfter(prefix: string, tail: AnyValueTail, segments = 1): boolean {
      // The sets of states the automaton can be in after the prefix and any
      // continuation, built one character class at a time (the subset
      // construction). Every continuation is accepted exactly when every such
      // set holds the accepting state. Characters the glob never names act
      // alike, so one stands for all of them.
      const first = afterPrefix(prefix);
      if (first.length === 0) return false;
      // How many `/` a continuation may hold: any number in a run; in a
      // segment tail, one fewer than the segments it may have. Each set is
      // explored once per count of `/` read so far, so a glob that covers
      // `acme` but not `acme/app` is caught at the second segment.
      const run = tail !== "segment";
      const slashes = run ? 0 : Math.max(1, segments) - 1;
      const readsSlash = run || slashes > 0;
      const alphabet = new Set<number>();
      for (const st of states) {
        if (st.t === "lit" && (readsSlash || st.c !== SLASH)) alphabet.add(st.c);
      }
      if (readsSlash) alphabet.add(SLASH);
      let other = 0x61;
      while (alphabet.has(other) || other === SLASH) other++;
      alphabet.add(other);
      const keyOf = (level: number, set: ReadonlyArray<number>): string =>
        `${level}:${set.join(",")}`;
      const seenSets = new Set<string>([keyOf(0, first)]);
      const queue: Array<readonly [number, number[]]> = [[0, first]];
      while (queue.length > 0) {
        const [level, set] = queue.pop() as readonly [number, number[]];
        if (!set.includes(0)) return false;
        for (const c of alphabet) {
          let nextLevel = level;
          if (c === SLASH && tail === "segment") {
            if (level >= slashes) continue;
            nextLevel = level + 1;
          }
          const next = stepOn(set, c);
          if (next.length === 0) return false;
          const key = keyOf(nextLevel, next);
          if (seenSets.has(key)) continue;
          if (seenSets.size >= EVERY_AFTER_STATE_SETS) return false;
          seenSets.add(key);
          queue.push([nextLevel, next]);
        }
      }
      return true;
    },
  };
}

export function compilePattern(pattern: string): CompiledPattern {
  if (!pattern.trim()) throw new PatternParseError("pattern must not be empty");

  const parenIdx = pattern.indexOf("(");
  if (parenIdx === -1) {
    const toolGlob = pattern.trim();
    return { toolGlob, argGlob: null, _toolRe: compileGlob(toolGlob), _argRe: null };
  }

  if (!pattern.endsWith(")")) {
    throw new PatternParseError(`pattern "${pattern}" has unmatched parenthesis`);
  }

  const toolGlob = pattern.slice(0, parenIdx).trim();
  const argGlob = pattern.slice(parenIdx + 1, -1);

  if (!toolGlob) throw new PatternParseError("tool name portion must not be empty");

  return {
    toolGlob,
    argGlob,
    _toolRe: compileGlob(toolGlob),
    _argRe: compileGlob(argGlob),
  };
}

function stringValues(input: unknown): string[] {
  if (typeof input === "string") return [input];
  if (input === null || typeof input !== "object") return [];
  return Object.values(input as Record<string, unknown>).flatMap(stringValues);
}

/**
 * The operative argument field(s) per well-known tool NAME — the input a
 * permission arg-glob is meant to constrain.
 *
 * Since 0.7.1 this table is a FALLBACK. A tool says for itself which fields a
 * rule constrains (`operativeArgs` on its definition), and the runtime hands
 * the matcher those values, already canonicalised. The table only speaks for
 * a tool that declares nothing but carries one of these names — an MCP or
 * custom tool called `Write`, say — which is why it keeps the Claude-Code
 * style `file_path` alias next to `path`.
 *
 * Exported because `crewhaus permissions suggest` and the approvals tooling
 * read it to show an operator the field a rule would be checked against.
 */
export const OPERATIVE_ARG_FIELDS: Readonly<Record<string, readonly string[]>> = {
  Bash: ["command"],
  Read: ["file_path", "path"],
  Write: ["file_path", "path"],
  Edit: ["file_path", "path"],
  Glob: ["pattern"],
  Grep: ["pattern", "path"],
  Fetch: ["url"],
  WebFetch: ["url"],
  WebSearch: ["query"],
  Navigate: ["url"],
};

// ---------------------------------------------------------------------------
// MCP tool names
// ---------------------------------------------------------------------------

/**
 * The prefix of every tool an MCP server contributes:
 * `mcp__<server>__<tool>`.
 */
export const MCP_TOOL_NAME_PREFIX = "mcp__";

/**
 * The spelling an MCP tool name had before crewhaus 0.7.1, `<server>__<tool>`,
 * or `undefined` when `name` is not an MCP tool name. A rule written against
 * the old spelling keeps matching through it.
 */
export function legacyMcpToolName(name: string): string | undefined {
  if (!name.startsWith(MCP_TOOL_NAME_PREFIX)) return undefined;
  const rest = name.slice(MCP_TOOL_NAME_PREFIX.length);
  // The separator after a server of at least one character. An
  // `mcp_servers` key may itself contain `__` or start with `_` (0.7.0 ran
  // such keys), and the old spelling is still everything after `mcp__`.
  const sep = rest.indexOf("__", 1);
  if (sep < 1 || sep + 2 >= rest.length) return undefined;
  return rest;
}

/**
 * Does the pattern's tool half name `toolName`? An MCP tool also answers to
 * its pre-0.7.1 spelling, so a rule written `github__*` still governs
 * `mcp__github__create_issue`. The alias runs one way only: `mcp__x__y` never
 * matches a tool that is not an MCP tool.
 *
 * `work`, when passed, has the automaton states each match visits added to
 * `work.steps`, as {@link GlobMatcher}'s `test` counts them, and the length of
 * an MCP tool's name when its older spelling is read too. Once `work` reaches
 * its `limit`, no further spelling is tried and the answer is `false`, which
 * then proves nothing (see {@link MatchWork}).
 */
export function matchesToolName(
  compiled: CompiledPattern,
  toolName: string,
  work?: MatchWork,
): boolean {
  if (compiled._toolRe.test(toolName, work)) return true;
  if (limitReached(work) || !toolName.startsWith(MCP_TOOL_NAME_PREFIX)) return false;
  if (work !== undefined) work.steps += toolName.length;
  const legacy = limitReached(work) ? undefined : legacyMcpToolName(toolName);
  return legacy !== undefined && compiled._toolRe.test(legacy, work);
}

// ---------------------------------------------------------------------------
// Operative values
// ---------------------------------------------------------------------------

/** Which way a rule points. `allow` grants; `restrict` is a deny or an ask. */
export type RulePolarity = "allow" | "restrict";

/** Mirrors `OperativeArgKind` in `@crewhaus/tool-catalog`. */
export type OperativeValueKind = "path" | "url" | "command" | "recipient" | "text" | "id";

/**
 * One value a rule's argument glob is checked against, prepared by the
 * runtime from the tool's declared `operativeArgs` and its PARSED input.
 *
 * - `canonical` — the spelling(s) of what the tool will act on: for a path,
 *   the workspace-relative location with `..` collapsed and symlinks
 *   followed, plus the same location as an absolute path. An allow rule must
 *   match one of these. A `command` with none — run in another directory, or
 *   with an environment the call set, where its words may name another
 *   program; or naming a program whose place could not be worked out, or
 *   handing a shell a line whose program lands elsewhere than it reads — is
 *   granted only by a glob that matches every command (`RunCommand(**)`).
 * - `spellings` — other ways of writing the same value (what the model sent,
 *   the path before symlinks were followed). A deny or ask rule also fires on
 *   these, so a rule written against either form is not dodged.
 * - `outsideWorkspace` — the path lands outside the workspace, or where it
 *   lands could not be worked out. It never satisfies an allow rule and
 *   always satisfies a deny or ask rule — except that a command with no
 *   canonical value (its environment too large to read) is still granted by
 *   a glob that matches every command, as above: which program it runs is
 *   all that could not be worked out.
 * - `caseInsensitive` — the value names the same thing in any letter case: a
 *   path on a filesystem that does not tell names apart by case (macOS and
 *   Windows by default, or the runtime could not find out), or a `0x` hex id
 *   such as an address or a hash, whose EIP-55 mixed case is only a
 *   checksum. A deny or ask rule then compares it ignoring case, so
 *   `alwaysDeny Write(.crewhaus/settings.json)` also fires on
 *   `.crewhaus/Settings.json`, and `alwaysDeny EvmCall(1/0xdAC17F…)` on the
 *   same address written in lower case. The path of one file or folder is
 *   then also compared by its plain names: what comes before a name's first
 *   `:`, without dots and spaces at its end, which is the file Windows opens
 *   for it. So `alwaysDeny Write(AGENTS.md)` fires on
 *   `AGENTS.md::$DATA` and `AGENTS.md.` too.
 * - `standsForAny` — the value stands for EVERY value after each of these
 *   prefixes: a field left out whose declared default is `*` (an EvmGetLogs
 *   call with no `address` reads every contract's logs, and is matched as
 *   `<chainId>/*`). What follows a prefix is one segment for an id, a
 *   recipient or a text value, and any run of characters for a path, a URL
 *   or a command. A deny or ask rule fires when its glob matches one of the
 *   prefixes followed by some such continuation, in any form the kind is
 *   folded in (so `alwaysDeny EvmGetLogs(Base/0xdAC17F…)` catches the query
 *   on `base` that reads that contract among all the others, and
 *   `EvmGetLogs(137/…)` does not). A value that names the same thing in any
 *   letter case (an `id`, a `command`, a `recipient`, a URL, or a `0x` hex
 *   value) is compared ignoring case here too, so an owner-wide code search
 *   written `ACME/*` still meets `alwaysDeny SearchCode(acme/secret)`; a
 *   path only where its filesystem ignores case. Each `canonical` spelling
 *   is then `<prefix>*`, and an allow rule grants it only when its glob
 *   matches the prefix followed by EVERY continuation: `EvmGetLogs(1/*)`
 *   grants the every-contract read, while naming one contract,
 *   `EvmGetLogs(1/0x*)` or `EvmGetLogs(1/?)` does not.
 * - `anyQualifier` — with `standsForAny`: the field is declared `within`
 *   another that the call left out as well, so the value also stands for
 *   every `<qualifier>/<value>`. A code search that names no owner reaches
 *   every repository the token can read, and `alwaysDeny
 *   SearchCode(acme/secret)` fires on it. An allow grants it only when its
 *   glob covers every value AND every `<qualifier>/<value>`:
 *   `SearchCode(**)` does, `SearchCode(*)` does not (it covers no
 *   `acme/app`, which a search of one repository would need).
 * - `standsForAnyRun` — with `standsForAny`: what follows each prefix is
 *   any run of characters, `/` included, whatever the kind. A prefix filter
 *   over keys that may hold `/` (KvList's `prefix`): `secrets/api` stands
 *   for `secrets/api/v2` too, so an allow must cover that as well
 *   (`KvList(secrets/**)` does, `KvList(secrets/*)` does not).
 * - `beneath` — a path the tool walks when it names a directory (see
 *   `beneath` on `OperativeArg`): the directory's spellings as prefixes
 *   (`src/`, `/abs/ws/src/`; the workspace root is the empty prefix). A deny
 *   or ask also fires when its glob names anything after one of them —
 *   `alwaysDeny RemovePath(src/prod/**)` on `RemovePath src` — skipping
 *   names that start with `.` below the directory when `beneathSkipsHidden`
 *   is set (Grep's walk never opens them). An allow never reads it. The
 *   permission engine's floors read it too, against the roots that lie beneath
 *   each prefix; a value outside the workspace carries it, absolute, for them.
 * - `notDirectory` — the path names an existing entry that is not a
 *   directory (nor a link to one), so nothing lies beneath it: the runtime's
 *   canonicaliser sets it, and a `beneath` field then stands for itself.
 * - `globPattern` — each spelling is a Glob tool pattern, relative to the
 *   workspace root: the value stands for every path it can list. The Glob
 *   tool's wildcards never read a name that starts with `.`, but a name the
 *   pattern writes literally is listed (`.env`, `*` + `/.key`), so `alwaysDeny
 *   Glob(.env)` fires on `.env` and not on `**` + `/*`. A deny or ask fires
 *   when the pattern can list a path its glob names (`alwaysDeny
 *   Glob(secrets/**)` on `**` + `/*`), and an allow grants it only when every
 *   path it can list is one the allow names (`Glob(src/**)` grants
 *   `src/**` + `/*.ts`; `Glob(src/*)` does not grant `src/**`). A bracket, a
 *   brace, a negation or an escape is read as everything under the
 *   pattern's literal directory part, and so is a group of names
 *   (`@(a|b)`). The runtime-state floor reads the pattern as a walk
 *   of each directory a tool may list it from ({@link globStarts}). Other
 *   patterns a library may read it as are among its `spellings` ({@link
 *   globOtherReadings}).
 * - `anywhere` — with `outsideWorkspace`: a path that may lie anywhere, the
 *   workspace included: a pattern that leads out of its fixed start ({@link
 *   globClimbs}), or a path the runtime cannot place, for whatever reason (a
 *   loop of links, a name such as macOS's `/.vol`, a text longer than a path
 *   can be). The permission engine's floors read it as a walk of every root
 *   they hold; a rule reads the outside flag alone.
 * - `shell` — a `command` a shell will parse (`sh -c`): the Bash tool's
 *   `command`. It runs one program per simple command, and these are joined
 *   by `&&`, `||`, `;`, `|`, `&`, newlines and parentheses. An allow must
 *   match EVERY simple command (`Bash(git *)` does not grant `git status &&
 *   rm -rf build`), or be the exact line itself (a glob with no wildcard);
 *   a line whose commands cannot be read out of its text — a `$(…)`,
 *   backticks, a here-document, an unterminated quote and the like (see
 *   `readShellLine`) — is granted by no scoped allow. A glob that itself
 *   reads as a chain of commands joined the way the line's are is matched
 *   piece by piece: `Bash(cd ** && make *)` grants `cd build && make all`
 *   and not `cd build && rm -rf ~`. `Bash(**)` grants the whole line, and so
 *   does `Bash(*)` where no `/` is in it, unless the gate says that it could
 *   not follow the line to its end (`outsideWorkspace`), as with one that
 *   nests deeper than is read: only an allow for every command grants that.
 *   A deny or ask fires on the whole line and on any
 *   simple command, read as each shell `sh` may be reads the line: also
 *   from its program on, unquoted, with the text the line gives a variable
 *   put in (a redirection's target too), through wrappers (`env`, `sudo`,
 *   `xargs`, …) and inside an `eval`, a `sh -c` or a substitution; and
 *   every deny or ask fires on a line whose program cannot be told from its
 *   text (`$(…) -rf x`, `read x; $x`; see `shellRestrictReading`).
 * - `written` — with `shell`: the line as the shell is handed it, where
 *   `spellings` holds it with its words put another way (a `\` read as a
 *   separator, a path joined to the directory it runs in). A deny or ask is
 *   compared with each of them; how each shell reads what it is handed is
 *   asked of this one alone (`shellRestrictReading`).
 * - `restrictOnly` — a value only a deny or ask reads. The declared default
 *   of a field that only relocates the tool (a store directory, the
 *   repository a branch operation runs in), standing in for a field the
 *   call left out while it carries another operative value: a deny or ask
 *   rule reads it like any value, so `alwaysDeny
 *   KvDelete(.crewhaus/state/**)` fires on a call that omits `stateDir`; an
 *   allow rule skips it, because the grant is about the record the call
 *   names (`alwaysAllow KvSet(scratch/*)`). Also a prefix read without its
 *   qualifier, for a deny written that way (`alwaysDeny KvGet(apikey)`).
 * - `relocates` — a path of a field declared `relocates`: a store the tool
 *   writes beneath only through its own fixed subdirectories and suffixes, or
 *   the repository a branch operation runs in. A rule reads it like any value.
 *   The runtime-state floor's name check for a git directory leaves it out.
 *
 * For a `path` value, a glob that starts with `/` is compared with the
 * absolute spellings and any other glob with the relative ones, so
 * `**` + `/src/**` cannot reach into the directories ABOVE the workspace. A
 * deny or ask rule also compares a path in Unicode normal form C, so a name
 * spelled with a combining accent (`cafe` + U+0301) is the name spelled with
 * the precomposed one (`café`), as it is on macOS.
 *
 * A deny or ask rule is not dodged by another spelling of a URL, a
 * recipient, an id or a command either: it also compares them folded, as
 * the destination treats them (`restrictFolds`) — a URL without userinfo,
 * root dot, fragment or percent-escapes, with an IPv4-mapped IPv6 host as
 * its IPv4 address, and, for a rule that names a host, on any port and over
 * http and https (a rule that names a port or leaves the host a wildcard
 * keeps to the scheme and port it names); an address in lower case without
 * a `+tag`; a phone number as SmsSend reads it, separators taken out
 * wherever they are; a bare host as the tools that look it up or dial it
 * reach it (its IDNA form, an IPv4 address in any numeric form as its dotted
 * quad, `localhost` and `0.0.0.0` or `::` as loopback); and a number or a
 * host the rule writes another way the same; an
 * id or a program name in lower case. An allow rule reads only
 * `canonical`, and never grants a URL that carries userinfo or an escaped
 * `..`.
 */
export type OperativeValue = {
  readonly kind: OperativeValueKind;
  readonly canonical: ReadonlyArray<string>;
  readonly spellings?: ReadonlyArray<string>;
  readonly outsideWorkspace?: boolean;
  readonly caseInsensitive?: boolean;
  readonly standsForAny?: ReadonlyArray<string>;
  readonly anyQualifier?: boolean;
  readonly standsForAnyRun?: boolean;
  readonly beneath?: ReadonlyArray<string>;
  readonly beneathSkipsHidden?: boolean;
  readonly notDirectory?: boolean;
  readonly globPattern?: boolean;
  readonly anywhere?: boolean;
  readonly shell?: boolean;
  readonly written?: string;
  readonly restrictOnly?: boolean;
  readonly relocates?: boolean;
};

export type MatchOptions = {
  /** Default `"allow"`, the conservative reading for a grant. */
  readonly polarity?: RulePolarity;
  /**
   * The tool's declared operative values, canonicalised by the runtime.
   * Absent ⇒ the tool declared none (or declared `[]`: no argument decides
   * where it acts), and the matcher falls back to the
   * {@link OPERATIVE_ARG_FIELDS} name table, then to every string in `input`.
   * Present but empty ⇒ the tool declares operative fields and this call
   * carries none of them (and no default stands in): no argument-scoped
   * allow can match it, and a deny or ask fires when EVERY string value of
   * the call matches (0.7.0's reading of a tool it knew no field of): a
   * call that leaves out every field the tool declares still meets
   * `alwaysDeny T(**)`, and a link in its text does not set off
   * `alwaysDeny T(http://**)`.
   *
   * Present and not empty ⇒ an allow reads the values alone. A deny or ask
   * fires on any of them, and still also when every string value of the
   * call matches, as it did in 0.7.0: a rule naming what the tool now
   * reads as a filter or a label (`alwaysDeny RunTimeline(<session id>)`,
   * the call's only string) keeps firing.
   */
  readonly operativeValues?: ReadonlyArray<OperativeValue>;
};

function isAbsoluteSpelling(value: string): boolean {
  return value.startsWith("/") || value.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(value);
}

/** True when an argument glob is written as an absolute path. */
function globIsAbsolute(argGlob: string): boolean {
  return argGlob.startsWith("/") || argGlob.startsWith("\\/") || /^[A-Za-z]:[\\/]/.test(argGlob);
}

const DOT_DOT_SEGMENT = /(^|[\\/])\.\.([\\/]|$)/;

/**
 * Collapse `.` and `..` segments without touching the filesystem, and write
 * the result with `/` separators. `escapes` is true when a relative path
 * climbs above its starting point.
 *
 * Exported for the runtimes that canonicalise a path-kind operative value
 * where there is no filesystem to ask (the edge worker).
 */
export function normalizePathLexically(value: string): {
  readonly path: string;
  readonly escapes: boolean;
} {
  const absolute = value.startsWith("/");
  const out: string[] = [];
  let escapes = false;
  for (const segment of value.split(/[\\/]/)) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length > 0) out.pop();
      else if (!absolute) escapes = true;
      continue;
    }
    out.push(segment);
  }
  const joined = out.join("/");
  return { path: absolute ? `/${joined}` : joined === "" ? "." : joined, escapes };
}

/**
 * A string from an input the tool has not described. Nothing says it is a
 * path, but it may be one, so a `..` segment in it is read the careful way
 * round for each polarity: an allow never matches it (what it resolves to is
 * unknown), and a deny or ask sees it with the `..` collapsed — and fires
 * outright when it climbs out of wherever it starts.
 */
function undeclaredValue(value: string): OperativeValue {
  if (!DOT_DOT_SEGMENT.test(value)) return { kind: "text", canonical: [value] };
  const lexical = normalizePathLexically(value);
  return {
    kind: "text",
    canonical: [],
    spellings: [value, lexical.path],
    ...(lexical.escapes ? { outsideWorkspace: true } : {}),
  };
}

function fallbackValues(toolName: string, input: unknown): OperativeValue[] {
  // Own keys only: a tool may be named after an Object.prototype member
  // (`toString`, `constructor`), which is not in the table.
  const fields = Object.hasOwn(OPERATIVE_ARG_FIELDS, toolName)
    ? OPERATIVE_ARG_FIELDS[toolName]
    : undefined;
  if (fields !== undefined && input !== null && typeof input === "object") {
    const record = input as Record<string, unknown>;
    const present: string[] = [];
    for (const f of fields) {
      const v = record[f];
      if (typeof v === "string") present.push(v);
    }
    if (present.length > 0) {
      // A tool named Bash runs its command through a shell: read it as one.
      return toolName === "Bash"
        ? present.map((v) => ({ ...undeclaredValue(v), shell: true }))
        : present.map(undeclaredValue);
    }
    // operative field absent → every string in the input
  }
  return stringValues(input).map(undeclaredValue);
}

/** A path as a deny or ask rule compares it: NFC, and case-folded when the filesystem ignores case. */
function foldPath(value: string, ignoreCase: boolean): string {
  const nfc = value.normalize("NFC");
  return ignoreCase ? foldCase(nfc) : nfc;
}

/**
 * A path as a deny or ask rule's folded glob reads it: {@link foldPath}, and
 * where the filesystem ignores case, the same for its {@link plainNames}.
 */
function pathSpellings(path: string, ignoreCase: boolean): readonly string[] {
  const folded = foldPath(path, ignoreCase);
  if (!ignoreCase) return [folded];
  const plain = plainNames(path);
  return plain === path ? [folded] : [folded, foldPath(plain, true)];
}

/**
 * How a deny or ask rule's glob is folded before it is compared with a
 * value's folded spellings: `nfc` keeps letter case (a path on a filesystem
 * that tells case apart), `path` takes the full case fold of a filesystem
 * that does not, and `lower` lower-cases, for a value no filesystem compares
 * (a URL, a recipient, an id, a command, `0x` hex).
 */
type GlobFold = "nfc" | "path" | "lower";

/** A rule's argument glob in one of the folds a value is compared under. */
function foldedGlob(glob: string, fold: GlobFold): string {
  if (fold === "lower") return glob.normalize("NFC").toLowerCase();
  return foldPath(glob, fold === "path");
}

/** Argument globs compiled in folded form, per pattern, built on first use. */
const foldedArgGlobs = new WeakMap<CompiledPattern, Map<GlobFold, GlobMatcher>>();

function foldedArgMatcher(compiled: CompiledPattern, fold: GlobFold): GlobMatcher {
  let byMode = foldedArgGlobs.get(compiled);
  if (byMode === undefined) {
    byMode = new Map();
    foldedArgGlobs.set(compiled, byMode);
  }
  let matcher = byMode.get(fold);
  if (matcher === undefined) {
    matcher = compileGlob(foldedGlob(compiled.argGlob ?? "", fold));
    byMode.set(fold, matcher);
  }
  return matcher;
}

/** The escapes a server may decode into a path separator or a dot. */
const SEPARATOR_OR_DOT_ESCAPE = /%(2[eEfF]|5[cC])/g;
const UNRESERVED = /^[A-Za-z0-9\-._~]$/;

/**
 * The URL a request really goes to, spelled the one way: no userinfo, no
 * root dot on the host, no fragment (it is never sent), unreserved `%XX`
 * decoded, an escaped `/`, `\` or `.` decoded, repeated slashes collapsed and
 * dot segments resolved. `undefined` when the value is not a URL.
 */
function requestUrl(raw: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  url.username = "";
  url.password = "";
  url.hash = "";
  const host = url.hostname;
  if (host.endsWith(".") && !host.startsWith("[")) {
    const bare = withoutTrailingDots(host);
    if (bare !== "") url.hostname = bare;
  }
  const path = url.pathname
    .replace(/%([0-9A-Fa-f]{2})/g, (pct, hex: string) => {
      const ch = String.fromCharCode(Number.parseInt(hex, 16));
      return UNRESERVED.test(ch) ? ch : pct.toUpperCase();
    })
    .replace(SEPARATOR_OR_DOT_ESCAPE, (pct) => (pct.toUpperCase() === "%2E" ? "." : "/"))
    .replace(/\/{2,}/g, "/");
  // The setter parses the path again, so `a/../b` collapses to `b`.
  url.pathname = path;
  return url;
}

/** `href`, plus the slash-less spelling of a bare origin. */
function hrefSpellings(url: URL): string[] {
  const href = url.href;
  const out = [href];
  if (url.pathname === "/" && url.search === "" && href.endsWith("/")) out.push(href.slice(0, -1));
  return out;
}

/**
 * One folded spelling of a URL a deny or ask rule compares, lower-cased, and
 * whether it moved the request to another port or the other of http and
 * https. Those two are other doors of the same host, and only a rule that
 * names the host reads them (see {@link urlGlobScope}).
 */
type UrlFold = {
  readonly text: string;
  readonly portDropped: boolean;
  readonly schemeSwapped: boolean;
};

/**
 * The same request with its host written the other ways that name that
 * host: an IPv4-mapped (`[::ffff:93.184.215.14]`, which WHATWG writes
 * `[::ffff:5db8:d70e]`) or NAT64 (`[64:ff9b::…]`) literal is the dotted IPv4
 * address it reaches. (WHATWG already folds the decimal, hex and octal IPv4
 * forms.)
 */
function sameHostUrls(url: URL): URL[] {
  const m = IPV4_IN_IPV6.exec(url.hostname);
  if (m === null) return [url];
  const hi = Number.parseInt(m[1] as string, 16);
  const lo = Number.parseInt(m[2] as string, 16);
  const v4 = new URL(url.href);
  v4.hostname = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  return [url, v4];
}

/**
 * The spellings of one URL a deny or ask rule compares: as written, then as
 * the request that is really made (see {@link requestUrl}) under each way of
 * writing its host ({@link sameHostUrls}); and, marked, the same request on
 * no explicit port and over the other of http and https.
 */
function restrictUrlSpellings(raw: string): UrlFold[] {
  const out: UrlFold[] = [];
  const add = (texts: ReadonlyArray<string>, portDropped: boolean, schemeSwapped: boolean) => {
    for (const t of texts) {
      out.push({ text: t.normalize("NFC").toLowerCase(), portDropped, schemeSwapped });
    }
  };
  add([raw], false, false);
  const request = requestUrl(raw);
  if (request === undefined) return out;
  for (const url of sameHostUrls(request)) {
    add(hrefSpellings(url), false, false);
    const other =
      url.protocol === "https:" ? "http:" : url.protocol === "http:" ? "https:" : undefined;
    if (other !== undefined) {
      const swapped = new URL(url.href);
      swapped.protocol = other;
      add(hrefSpellings(swapped), false, true);
    }
    if (url.port !== "") {
      const portless = new URL(url.href);
      portless.port = "";
      add(hrefSpellings(portless), true, false);
      if (other !== undefined) {
        portless.protocol = other;
        add(hrefSpellings(portless), true, true);
      }
    }
  }
  return out;
}

/**
 * Which folded URL spellings a deny or ask rule reads, from its argument
 * glob. A rule that names a HOST (`https://evil.example/**`,
 * `http://*.corp.example/**`) is about that host, and the host on another
 * port, or over the other of http and https, is still it — unless the rule
 * names a port, which then stays the one it names. A rule whose host is a
 * wildcard (`http://**`, `https://*:8443/**`) is about the scheme or port it
 * names, and reads only that: `alwaysDeny WebFetch(http://**)` refuses
 * plain HTTP and nothing else.
 */
type UrlGlobScope = { readonly anyPort: boolean; readonly eitherScheme: boolean };

const urlScopes = new WeakMap<CompiledPattern, UrlGlobScope>();

function urlGlobScope(compiled: CompiledPattern): UrlGlobScope {
  const cached = urlScopes.get(compiled);
  if (cached !== undefined) return cached;
  const glob = (compiled.argGlob ?? "").normalize("NFC").toLowerCase();
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/]*)/.exec(glob);
  let scope: UrlGlobScope = { anyPort: false, eitherScheme: false };
  if (m !== null) {
    const scheme = m[1] as string;
    const authority = m[2] as string;
    // The host, without userinfo or a port. (A port-less spelling can never
    // meet a glob that writes a port, so a rule that names one keeps to it.)
    let host = authority.slice(authority.lastIndexOf("@") + 1);
    if (host.startsWith("[")) {
      const close = host.indexOf("]");
      if (close !== -1) host = host.slice(0, close + 1);
    } else if (host.includes(":")) {
      host = host.slice(0, host.lastIndexOf(":"));
    }
    const namesHost = /[^*?]/.test(host);
    scope = {
      anyPort: namesHost,
      eitherScheme: namesHost && (scheme === "http" || scheme === "https"),
    };
  }
  urlScopes.set(compiled, scope);
  return scope;
}

/**
 * Can this URL satisfy an allow rule? Not when it carries userinfo (a
 * credential the model put in an argument, and a way to make a URL read as
 * another host), nor when an escaped separator or dot would climb out of
 * the path a rule granted once a server decodes it (`/public/..%2Fadmin`).
 */
function urlGrantable(candidate: string): boolean {
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return true;
  }
  if (url.username !== "" || url.password !== "") return false;
  const decoded = url.pathname.replace(SEPARATOR_OR_DOT_ESCAPE, (pct) =>
    pct.toUpperCase() === "%2E" ? "." : "/",
  );
  return !decoded.split("/").some((segment) => segment === ".." || segment === ".");
}

const PHONE_SHAPED = /^\+?[\d\s().-]+$/;

/**
 * The spellings of one recipient a deny or ask rule compares, lower-cased: a
 * host or an email domain names the same place with a root dot or in
 * capitals, an address with a `+tag` reaches the mailbox without it at most
 * providers, and a phone number is the same number with or without spaces,
 * dashes, dots and brackets, wherever they are written: SmsSend's own reading
 * ({@link normalizePhoneNumber}), so `(+1)5550001111` meets a deny on
 * `+15550001111` as the message does. A bare host is also read as the tools
 * that look it up or dial it reach it ({@link hostSpellings}): `münchen.de`
 * as `xn--mnchen-3ya.de`, `10.5` as `10.0.0.5`, `0.0.0.0` as 127.0.0.1.
 */
function restrictRecipientSpellings(raw: string): string[] {
  const written = raw.normalize("NFC").toLowerCase().trim();
  // `Name <addr>` is delivered to addr.
  const bracketed = /<([^<>]*)>/.exec(written)?.[1]?.trim();
  const out = [written];
  if (bracketed !== undefined && bracketed !== "") out.push(bracketed);
  const value = bracketed !== undefined && bracketed !== "" ? bracketed : written;
  const at = value.lastIndexOf("@");
  if (at > 0) {
    const local = value.slice(0, at);
    const domain = withoutTrailingDots(value.slice(at + 1));
    out.push(`${local}@${domain}`);
    const plus = local.indexOf("+");
    if (plus > 0) out.push(`${local.slice(0, plus)}@${domain}`);
  } else if (PHONE_SHAPED.test(value)) {
    const digits = value.replace(/\D/g, "");
    if (digits.length >= 5) out.push(`${value.startsWith("+") ? "+" : ""}${digits}`);
  } else if (value.endsWith(".")) {
    out.push(withoutTrailingDots(value));
  }
  const number = normalizePhoneNumber(raw);
  if (isE164Number(number)) out.push(number);
  out.push(...hostSpellings(raw));
  return out;
}

const phoneGlobs = new WeakMap<CompiledPattern, GlobMatcher | null>();

/**
 * A deny or ask glob that writes a phone number with separators
 * (`SmsSend(+1 (555) 000-1111)`, `SmsSend(+44 20*)`), read as SmsSend reads
 * a number: the separators taken out, as they are from its allow-list
 * entries. `undefined` for any other glob, which the folds above already read.
 */
function phoneArgMatcher(compiled: CompiledPattern): GlobMatcher | undefined {
  let matcher = phoneGlobs.get(compiled);
  if (matcher === undefined) {
    const glob = compiled.argGlob ?? "";
    const number = normalizePhoneNumber(glob);
    matcher = number !== glob && /^\+[0-9*?]+$/.test(number) ? compileGlob(number) : null;
    phoneGlobs.set(compiled, matcher);
  }
  return matcher ?? undefined;
}

const numberGlobs = new WeakMap<CompiledPattern, GlobMatcher>();

/**
 * Does an allow glob that matches `candidate` as written also match the
 * number SmsSend sends for it? Only a spelling with separators in it can
 * differ, and the glob is read as the tool reads a number when it is written
 * as one (separators in it taken out too). `SmsSend(+1555?1234567)` matches
 * `+1555-1234567` as written, but the message goes to `+15551234567`, which
 * the glob does not name; `SmsSend(+1 555*)` still grants `+1 555 0100000`.
 */
function namesNumberSent(candidate: string, compiled: CompiledPattern): boolean {
  const number = normalizePhoneNumber(candidate);
  if (number === candidate || !isE164Number(number)) return true;
  let matcher = numberGlobs.get(compiled);
  if (matcher === undefined) {
    const glob = compiled.argGlob ?? "";
    const asNumber = normalizePhoneNumber(glob);
    matcher = /^[+0-9*?]*$/.test(asNumber) ? compileGlob(asNumber) : compileGlob(glob);
    numberGlobs.set(compiled, matcher);
  }
  return matcher.test(number);
}

const hostGlobs = new WeakMap<CompiledPattern, GlobMatcher[]>();

/**
 * A deny or ask glob that writes a host another way than the tools reach it
 * (`DeliverabilityCheck(münchen.de)`, `WaitForPort(10.5)`), read as they
 * read it ({@link hostSpellings}); `*` is kept, as a host may hold it. None
 * for a glob with a `?` or an escape, which is read as written.
 */
function hostArgMatchers(compiled: CompiledPattern): GlobMatcher[] {
  let matchers = hostGlobs.get(compiled);
  if (matchers === undefined) {
    const glob = compiled.argGlob ?? "";
    const lower = glob.normalize("NFC").toLowerCase();
    matchers =
      glob.includes("?") || glob.includes("\\")
        ? []
        : [...new Set(hostSpellings(glob))].filter((h) => h !== lower).map(compileGlob);
    hostGlobs.set(compiled, matchers);
  }
  return matchers;
}

/**
 * The folded spellings a deny or ask rule also compares for a value of this
 * kind, with how the rule's glob is folded to meet them; `undefined` for a
 * kind that is compared only as written.
 *
 * - `url`: see {@link restrictUrlSpellings} and {@link urlGlobScope} — its
 *   folds depend on the rule, so they are read in `valueMatches`.
 * - `recipient`: see {@link restrictRecipientSpellings}.
 * - `id`: letter case ignored — an owner or repository on a code host, a
 *   hex address on a chain, are the same whatever the case.
 * - `command`: letter case ignored — a program named `RM` runs `rm` on a
 *   filesystem that ignores case, which macOS's does by default.
 */
/** Each value's folds, worked out once however many rules read them. */
const restrictFoldCache = new WeakMap<OperativeValue, string[] | undefined>();
const urlFoldCache = new WeakMap<OperativeValue, UrlFold[]>();

function restrictFoldsOf(value: OperativeValue): string[] | undefined {
  if (restrictFoldCache.has(value)) return restrictFoldCache.get(value);
  const folds = restrictFolds(value.kind, [...value.canonical, ...(value.spellings ?? [])]);
  restrictFoldCache.set(value, folds);
  return folds;
}

function urlFoldsOf(value: OperativeValue): UrlFold[] {
  let folds = urlFoldCache.get(value);
  if (folds === undefined) {
    folds = [...value.canonical, ...(value.spellings ?? [])].flatMap(restrictUrlSpellings);
    urlFoldCache.set(value, folds);
  }
  return folds;
}

function restrictFolds(
  kind: OperativeValueKind,
  candidates: ReadonlyArray<string>,
): string[] | undefined {
  switch (kind) {
    case "recipient":
      return candidates.flatMap(restrictRecipientSpellings);
    case "id":
      return candidates.map((c) => c.normalize("NFC").toLowerCase());
    case "command":
      // And in the full case fold of a filesystem that looks `ſh` up as `sh`.
      return candidates.flatMap((c) => {
        const lower = c.normalize("NFC").toLowerCase();
        const full = foldCase(c);
        return full === lower ? [lower] : [lower, full];
      });
    default:
      return undefined;
  }
}

function valueMatches(
  value: OperativeValue,
  compiled: CompiledPattern,
  argRe: GlobMatcher,
  absoluteGlob: boolean,
  polarity: RulePolarity,
): boolean {
  // A command with no canonical spelling runs where its words may name
  // another program — another directory, or an environment the call set
  // (PATH, BASH_ENV) — so no allow that names a command covers it. One that
  // names EVERY command (`RunCommand(**)`) still does: whichever program it
  // turns out to be is one it names — even when the environment was too
  // large to read (`outsideWorkspace`), which only decides WHICH program.
  if (polarity === "allow" && value.kind === "command" && value.canonical.length === 0) {
    return argRe.matchesEveryAfter("", anyValueTail(value));
  }
  if (value.outsideWorkspace === true) return polarity === "restrict";
  if (value.shell === true) {
    // A line a shell parses runs one program per simple command: an allow
    // must cover each of them, a deny or ask fires on any (see `shell`).
    if (polarity === "restrict")
      return valueMatches(shellRestrictValue(value), compiled, argRe, absoluteGlob, polarity);
    if (value.standsForAny === undefined) {
      return value.canonical.some((line) => shellAllowMatches(value, line, argRe, compiled));
    }
  }
  if (value.globPattern === true)
    return globPatternMatches(value, compiled, absoluteGlob, polarity);
  // A value that stands for every value (a field left out whose default is
  // `*`) is granted only by a glob that matches every value there: its
  // canonical spelling `<prefix>*` is not a literal `*`, so `EvmGetLogs(1/?)`
  // cannot stand in for `EvmGetLogs(1/*)`.
  if (polarity === "allow" && value.standsForAny !== undefined) {
    const tail = anyValueTail(value);
    // A value whose qualifier was left out too stands for every
    // `<qualifier>/<value>` as well (a search naming no owner reaches every
    // repository), so an allow must cover both widths: `SearchIssues(*)`
    // covers no `acme/app`, and so grants no search of every repository.
    const segments = value.anyQualifier === true ? 2 : 1;
    return value.canonical.some((candidate) => {
      if (value.kind === "path" && isAbsoluteSpelling(candidate) !== absoluteGlob) return false;
      return candidate.endsWith(ANY_VALUE)
        ? argRe.matchesEveryAfter(candidate.slice(0, -ANY_VALUE.length), tail, segments)
        : argRe.test(candidate);
    });
  }
  const candidates =
    polarity === "allow"
      ? value.kind === "url"
        ? value.canonical.filter(urlGrantable)
        : value.canonical
      : [...value.canonical, ...(value.spellings ?? [])];
  for (const candidate of candidates) {
    if (value.kind === "path" && isAbsoluteSpelling(candidate) !== absoluteGlob) continue;
    if (!argRe.test(candidate)) continue;
    // An allow on a number grants it only when it names the number SmsSend
    // sends: a `?` can stand for a separator the tool takes out.
    if (
      polarity === "allow" &&
      value.kind === "recipient" &&
      !namesNumberSent(candidate, compiled)
    ) {
      continue;
    }
    return true;
  }
  if (polarity !== "restrict") return false;
  // A field the call left out whose default is `*` stands for every value, so
  // a deny or ask naming any one value there fires on it — in whatever form
  // the kind is folded in below, so a deny naming the chain `Base` catches
  // the every-contract query on `base` as it catches the one-contract one,
  // and, when its qualifier was left out too, under any qualifier.
  if (value.standsForAny !== undefined && standsForAnyFires(value, compiled, argRe, absoluteGlob)) {
    return true;
  }
  // A directory the tool walks: a deny or ask naming anything beneath it
  // fires on it, so `RemovePath src` meets `alwaysDeny RemovePath(src/prod/**)`.
  if (value.beneath !== undefined && beneathFires(value, compiled, argRe, absoluteGlob)) {
    return true;
  }
  // A deny or ask on a path also fires on these spellings of a name: another
  // Unicode normal form always, and, where the filesystem ignores case,
  // another letter case and a name whose plain form is the same
  // (`AGENTS.md.`, `AGENTS.md:x`). The glob is read as written.
  if (value.kind === "path") {
    const ignoreCase = value.caseInsensitive === true;
    const folded = foldedArgMatcher(compiled, ignoreCase ? "path" : "nfc");
    for (const candidate of candidates) {
      if (isAbsoluteSpelling(candidate) !== absoluteGlob) continue;
      if (pathSpellings(candidate, ignoreCase).some((c) => folded.test(c))) return true;
    }
    return false;
  }
  // Nor is one on a value that names the same thing in any letter case — a
  // `0x` hex address or hash, whose case is at most an EIP-55 checksum,
  // whether it arrives as an id, a recipient or text.
  if (value.caseInsensitive === true) {
    const folded = foldedArgMatcher(compiled, "lower");
    if (candidates.some((c) => folded.test(c.normalize("NFC").toLowerCase()))) return true;
  }
  // Nor is a deny or ask on a URL, a recipient, an id or a command dodged by
  // another spelling of the same destination.
  if (value.kind === "url") {
    const scope = urlGlobScope(compiled);
    const folded = foldedArgMatcher(compiled, "lower");
    return urlFoldsOf(value).some(
      (f) =>
        (!f.portDropped || scope.anyPort) &&
        (!f.schemeSwapped || scope.eitherScheme) &&
        folded.test(f.text),
    );
  }
  // A glob that folding leaves as it is compiles to the same matcher, so a
  // fold that is already one of the value's own spellings was tested above;
  // a command's words are mostly lower case already, and a long argv run in
  // a subdirectory would otherwise be matched twice over.
  const folds = globFoldsToItself(compiled) ? restrictNewFoldsOf(value) : restrictFoldsOf(value);
  if (folds === undefined) return false;
  const folded = foldedArgMatcher(compiled, "lower");
  if (folds.some((candidate) => folded.test(candidate))) return true;
  if (value.kind !== "recipient") return false;
  // A number the rule writes with separators is the number SmsSend reads,
  // and a host it writes another way is the host the tools reach.
  const all = restrictFoldsOf(value) ?? [];
  const phone = phoneArgMatcher(compiled);
  if (phone !== undefined && all.some((c) => phone.test(c))) return true;
  return hostArgMatchers(compiled).some((m) => all.some((c) => m.test(c)));
}

/** Whether an argument glob matches every command with no `/` in it, per glob. */
const coversEveryCommandCache = new WeakMap<GlobMatcher, boolean>();

function coversEveryCommand(argRe: GlobMatcher): boolean {
  let covers = coversEveryCommandCache.get(argRe);
  if (covers === undefined) {
    covers = argRe.matchesEveryAfter("", "segment");
    coversEveryCommandCache.set(argRe, covers);
  }
  return covers;
}

/**
 * A shell line as an allow reads it: its chain of simple commands, or
 * `undefined` when no scoped allow may grant it — it cannot be split
 * honestly, or a program it runs is not named in its text (a substitution,
 * a pathname pattern, a variable the line sets).
 */
type ShellAllowReading = ShellChain | undefined;

/** Each value's readings, worked out once however many allows read them. */
const shellAllowCache = new WeakMap<OperativeValue, Map<string, ShellAllowReading>>();

function shellAllowReading(value: OperativeValue, line: string): ShellAllowReading {
  let byLine = shellAllowCache.get(value);
  if (byLine === undefined) {
    byLine = new Map();
    shellAllowCache.set(value, byLine);
  }
  if (byLine.has(line)) return byLine.get(line);
  let reading = readShellChain(line);
  if (reading !== undefined) {
    const programs = shellRestrictReading(line);
    if (programs.unknownProgram !== undefined || programs.programSetByLine !== undefined) {
      reading = undefined;
    }
  }
  byLine.set(line, reading);
  return reading;
}

/**
 * An allow's argument glob read as a chain of two or more commands, each
 * piece compiled on its own, or `null` when it does not read as one.
 */
type GlobChain = { readonly joins: ReadonlyArray<string>; readonly pieces: GlobMatcher[] };

const globChainCache = new WeakMap<CompiledPattern, GlobChain | null>();

function globChainOf(compiled: CompiledPattern): GlobChain | null {
  let chain = globChainCache.get(compiled);
  if (chain === undefined) {
    const read = compiled.argGlob === null ? undefined : readShellChain(compiled.argGlob);
    chain =
      read === undefined || read.commands.length < 2
        ? null
        : { joins: read.joins, pieces: read.commands.map(compileGlob) };
    globChainCache.set(compiled, chain);
  }
  return chain;
}

/**
 * Does an allow's glob grant a shell line? A glob that matches every command
 * without a `/` (`*`, `**`) is read against the whole line, as it always
 * was: every simple command of a line it matches is one it matches too. A
 * glob with no wildcard grants the exact line it spells. Otherwise the line
 * is split into its simple commands and the glob must match each — or, when
 * the glob itself reads as a chain of commands joined the same way as the
 * line's (`cd ** && make *` for `cd build && make all`), each piece must
 * match the command in its place. A line that cannot be split honestly, or
 * runs a program its text does not name, is granted by none.
 */
function shellAllowMatches(
  value: OperativeValue,
  line: string,
  argRe: GlobMatcher,
  compiled: CompiledPattern,
): boolean {
  if (coversEveryCommand(argRe)) return argRe.test(line);
  if (argRe.isLiteral && argRe.test(line)) return true;
  const reading = shellAllowReading(value, line);
  if (reading === undefined) return false;
  // A line that runs nothing (blank, or a comment) is matched as written.
  if (reading.commands.length === 0) return argRe.test(line);
  if (reading.commands.every((command) => argRe.test(command))) return true;
  const chain = globChainOf(compiled);
  if (chain === null || chain.pieces.length !== reading.commands.length) return false;
  if (chain.joins.some((join, i) => join !== reading.joins[i])) return false;
  return chain.pieces.every((piece, i) => piece.test(reading.commands[i] as string));
}

/** A shell value as a deny or ask reads it, worked out once per value. */
const shellRestrictCache = new WeakMap<OperativeValue, OperativeValue>();

/**
 * A shell value with every spelling a deny or ask reads added to its
 * spellings (see `shellRestrictSpellings`), and no longer marked `shell`:
 * from here it is read like any value of its kind.
 */
function shellRestrictValue(value: OperativeValue): OperativeValue {
  let read = shellRestrictCache.get(value);
  if (read === undefined) {
    const own = new Set([...value.canonical, ...(value.spellings ?? [])]);
    const added = new Set<string>();
    let unknown = false;
    for (const line of own) {
      const respelled = line !== (value.written ?? line);
      const reading = shellRestrictReading(line, undefined, respelled);
      if (reading.unknownProgram !== undefined) unknown = true;
      for (const spelling of reading.spellings) {
        if (!own.has(spelling)) added.add(spelling);
      }
    }
    const { shell: _shell, ...rest } = value;
    read = {
      ...rest,
      spellings: [...(value.spellings ?? []), ...added],
      // Which program it runs could not be told from its text: every deny
      // or ask fires, as for a command whose environment is too large to read.
      ...(unknown ? { outsideWorkspace: true } : {}),
    };
    shellRestrictCache.set(value, read);
  }
  return read;
}

const globFoldCache = new WeakMap<CompiledPattern, boolean>();

/** Does folding (NFC, lower case) leave this pattern's argument glob as it is? */
function globFoldsToItself(compiled: CompiledPattern): boolean {
  let same = globFoldCache.get(compiled);
  if (same === undefined) {
    const glob = compiled.argGlob ?? "";
    same = foldedGlob(glob, "lower") === glob;
    globFoldCache.set(compiled, same);
  }
  return same;
}

const restrictNewFoldCache = new WeakMap<OperativeValue, string[] | undefined>();

/** The value's folds that are not already among its own canonical spellings and spellings. */
function restrictNewFoldsOf(value: OperativeValue): string[] | undefined {
  if (restrictNewFoldCache.has(value)) return restrictNewFoldCache.get(value);
  const folds = restrictFoldsOf(value);
  const own = new Set([...value.canonical, ...(value.spellings ?? [])]);
  const fresh = folds?.filter((f) => !own.has(f));
  restrictNewFoldCache.set(value, fresh);
  return fresh;
}

/** The declared default that stands for every value of its field. */
const ANY_VALUE = "*";

/**
 * What follows a prefix in a value that stands for every value. An id, a
 * recipient or a text value is one segment after its qualifier (the address
 * after `<chainId>/`), so `EvmGetLogs(137/…)` does not fire on chain 1's
 * every-contract query; a path, a URL or a command may hold `/` anywhere,
 * and so may a value marked `standsForAnyRun` (a prefix of a key).
 */
function anyValueTail(value: OperativeValue): AnyValueTail {
  if (value.standsForAnyRun === true) return "run";
  const kind = value.kind;
  return kind === "path" || kind === "url" || kind === "command" ? "run" : "segment";
}

/**
 * Does a deny or ask glob name some value of a value that stands for every
 * value — directly, or folded the way a value of its kind is folded?
 */
function standsForAnyFires(
  value: OperativeValue,
  compiled: CompiledPattern,
  argRe: GlobMatcher,
  absoluteGlob: boolean,
): boolean {
  const tail = anyValueTail(value);
  // One segment after the prefix — or, when the qualifier was left out too
  // (`anyQualifier`), also `<qualifier>/<value>`: two. A run already holds
  // any number of `/`.
  const someAfter = (m: GlobMatcher, prefix: string): boolean =>
    tail === "segment" && value.anyQualifier === true
      ? m.matchesSegmentAfter(prefix, 1) || m.matchesSegmentAfter(prefix, 2)
      : m.matchesSomeAfter(prefix, tail);
  const prefixes = (value.standsForAny ?? []).filter(
    (prefix) => value.kind !== "path" || isAbsoluteSpelling(prefix) === absoluteGlob,
  );
  if (prefixes.some((prefix) => someAfter(argRe, prefix))) return true;
  if (value.kind === "path") {
    const ignoreCase = value.caseInsensitive === true;
    const folded = foldedArgMatcher(compiled, ignoreCase ? "path" : "nfc");
    return prefixes.some((prefix) => someAfter(folded, foldPath(prefix, ignoreCase)));
  }
  const foldsCase =
    value.caseInsensitive === true ||
    value.kind === "url" ||
    value.kind === "id" ||
    value.kind === "recipient" ||
    value.kind === "command";
  if (!foldsCase) return false;
  const folded = foldedArgMatcher(compiled, "lower");
  return prefixes.some((prefix) => someAfter(folded, prefix.normalize("NFC").toLowerCase()));
}

/**
 * A Glob tool pattern (`OperativeValue.globPattern`) against a rule: an
 * allow must name every path the pattern can list, a deny or ask fires when
 * it names one. Below the workspace root, a path the tool lists has a
 * segment starting with `.` only where the pattern writes that `.`
 * literally; an absolute spelling is read without that, since the root's
 * own path may hold one. A deny or ask folds case as it does for any path.
 */
function globPatternMatches(
  value: OperativeValue,
  compiled: CompiledPattern,
  absoluteGlob: boolean,
  polarity: RulePolarity,
): boolean {
  const candidates = (
    polarity === "allow" ? value.canonical : [...value.canonical, ...(value.spellings ?? [])]
  ).filter((c) => isAbsoluteSpelling(c) === absoluteGlob);
  if (candidates.some((c) => c.length > MAX_GLOB_PATTERN_CHARS)) return polarity === "restrict";
  // Below the workspace root the tool lists a hidden name only where the
  // pattern writes it; a pattern read as everything under its literal
  // directory that may write one is read with hidden names. A leading `./`
  // is the root itself, not a hidden segment.
  const visible = (c: string): boolean =>
    !isAbsoluteSpelling(c) && !((LISTING_ONLY.test(c) || holdsGroup(c)) && SPELLS_HIDDEN.test(c));
  const startsSegment = (c: string): boolean => !c.startsWith("./");
  const argGlob = compiled.argGlob ?? "";
  if (polarity === "allow") {
    const outer = buildAutomaton(tokenizeGlob(argGlob));
    return candidates.some((c) =>
      automatonIncludedIn(
        buildAutomaton(tokenizeGlob(allowedGlob(c))),
        outer,
        visible(c),
        startsSegment(c),
      ),
    );
  }
  const ignoreCase = value.caseInsensitive === true;
  const rule = buildAutomaton(tokenizeGlob(foldPath(argGlob, ignoreCase)));
  return candidates.some((c) =>
    restrictedGlobs(c).some((read) =>
      automataIntersect(
        buildAutomaton(tokenizeGlob(foldPath(read, ignoreCase))),
        rule,
        visible(c),
        startsSegment(c),
      ),
    ),
  );
}

/**
 * Does a deny or ask glob name something beneath a directory the tool walks
 * (`OperativeValue.beneath`)? What follows a prefix is any run, or a run
 * with no hidden name when the walk skips them; a path is folded like any
 * path (NFC, and letter case and plain names where its filesystem ignores
 * case).
 */
function beneathFires(
  value: OperativeValue,
  compiled: CompiledPattern,
  argRe: GlobMatcher,
  absoluteGlob: boolean,
): boolean {
  const tail: AnyValueTail = value.beneathSkipsHidden === true ? "visible" : "run";
  const prefixes = (value.beneath ?? []).filter(
    (prefix) => isAbsoluteSpelling(prefix) === absoluteGlob,
  );
  if (prefixes.some((prefix) => argRe.matchesSomeAfter(prefix, tail))) return true;
  const ignoreCase = value.caseInsensitive === true;
  const folded = foldedArgMatcher(compiled, ignoreCase ? "path" : "nfc");
  return prefixes.some((prefix) =>
    pathSpellings(prefix, ignoreCase).some((p) => folded.matchesSomeAfter(p, tail)),
  );
}

/**
 * Does a rule's pattern match this tool call?
 *
 * The tool half is matched against the tool's name (see
 * {@link matchesToolName}). A bare pattern stops there. An argument glob is
 * matched against the call's operative values, and how depends on which way
 * the rule points:
 *
 * - `polarity: "allow"` (the default) — EVERY operative value must match. One
 *   in-scope value cannot carry an out-of-scope one: `Write(src/**)` does not
 *   authorise `{ file_path: "src/ok.ts", path: ".git/hooks/pre-commit" }`.
 * - `polarity: "restrict"` (deny, ask) — ANY operative value matching is
 *   enough. A deny that needed every value to match would be dodged by
 *   adding one more argument.
 *
 * An allow skips a `restrictOnly` value (a relocating field's default). A
 * call with no operative value an allow can read matches no
 * argument-scoped allow. A deny or ask is also matched against the call's
 * string values the way 0.7.0 matched a tool it knew no field of: EVERY
 * string must match, and a call with none matches nothing. So a deny that
 * fired in 0.7.0 still fires, leaving every optional operative field out
 * does not dodge `alwaysDeny Tool(**)`, and a deny about a destination
 * (`Tool(http://**)`) is not set off by a link inside a payload.
 */
export function matchesPattern(
  compiled: CompiledPattern,
  toolName: string,
  input: unknown,
  options: MatchOptions = {},
): boolean {
  if (!matchesToolName(compiled, toolName)) return false;
  const argRe = compiled._argRe;
  if (argRe === null) return true;
  const polarity = options.polarity ?? "allow";
  const absoluteGlob = globIsAbsolute(compiled.argGlob ?? "");
  const values = options.operativeValues ?? fallbackValues(toolName, input);
  if (polarity === "allow") {
    const granted = values.filter((v) => v.restrictOnly !== true);
    if (granted.length === 0) return false;
    return granted.every((v) => valueMatches(v, compiled, argRe, absoluteGlob, polarity));
  }
  // The tool declares where it acts and this call names none of it: read
  // what the call does carry, as 0.7.0 did — every string, not any one.
  if (values.length === 0 && options.operativeValues !== undefined) {
    const strings = stringValues(input).map(undeclaredValue);
    return (
      strings.length > 0 &&
      strings.every((v) => valueMatches(v, compiled, argRe, absoluteGlob, polarity))
    );
  }
  if (values.some((v) => valueMatches(v, compiled, argRe, absoluteGlob, polarity))) return true;
  // A deny or ask that fired in 0.7.0 still fires. 0.7.0 read a tool it
  // knew no field of by every string in the call, so a rule naming a value
  // the tool now reads as a filter or a label (`alwaysDeny
  // EventQuery(<session id>)`, the call's only string while its directory
  // is left out) fired on it. The declared values decide on their own for
  // an allow; for a deny or ask that reading is kept beside them.
  if (options.operativeValues === undefined) return false;
  const strings = stringValues(input);
  return strings.length > 0 && strings.every((s) => argRe.test(s));
}

export {
  MAX_SHELL_DIRS,
  MAX_SHELL_NESTING,
  type ProgramWords,
  type ShellChain,
  type ShellCommandWords,
  type ShellDir,
  type ShellReading,
  type ShellRestrictReading,
  type ShellWork,
  type WrapperChdir,
  type WrapperPath,
  INTERPRETER_PROGRAMS,
  SHELL_PROGRAMS,
  WRAPPER_PROGRAMS,
  climbsAfterName,
  holdsUnexpanded,
  linesRunBy,
  programWords,
  readShellChain,
  readShellLine,
  readsShellOnInput,
  shellProgramWords,
  shellRestrictReading,
  shellRestrictSpellings,
  withShellPwd,
} from "./shell";

export {
  type PermissionRuleList,
  type PermissionRuleProblem,
  type PermissionRuleProblemCode,
  type PermissionRuleProblemsInput,
  RULE_ORDER_LIMITS,
  RULE_PROBLEM_LIMITS,
  type RuleToolDescriptor,
  type ShadowedRuleOptions,
  type ShadowedRuleProblem,
  argGlobCanMatchUrl,
  mcpServersReachedBy,
  permissionRuleProblems,
  shadowedPermissionRules,
  specPermissionRuleLists,
} from "./rule-problems";
