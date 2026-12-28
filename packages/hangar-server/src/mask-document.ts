/**
 * Masking a document that is served as TEXT.
 *
 * `maskDeep` hides a value by the name it stands under, and after a credential flag in a list, in a
 * document that was parsed into a tree. A document served as text is the one that never was. So
 * this reads the same names and flags off the text, and hides each value where it stands: the text
 * a person sees hides what the tree of the same file hides, and the rest of it stays as it came.
 *
 *   - What YAML can read (JSON is YAML) is read as YAML, so a value is found wherever it stands:
 *     on the line of its name or the lines after it, in a block, between braces, behind an alias.
 *     What stands in its place is a quoted string, so the masked text has the shape it had. What
 *     YAML does not take for a value (a tag, an anchor or an alias that nothing answers to, a key
 *     without a value, a comment beside it or between it and its name) is hidden there as well.
 *   - A line that begins with a credential's name where YAML sees no such name has its rest hidden.
 *   - A comment has no structure to go by. A run of them is hidden inside a hidden value and right
 *     behind one, and any other from the first one that names a credential or has an anchor on.
 *   - What YAML can't read whole (a draft being typed, a file cut short, a merge that is not done), or
 *     reads as something its writer did not mean, is hidden from the first line that names a
 *     credential up to the next top-level entry (`mask-lines`). A text that was never meant to be YAML
 *     has no entries, so there a name hides the rest of its line.
 *   - Every line, and every value that spans several, also passes the value-shape masker, so a
 *     credential in prose or under an innocent name does not survive either.
 */
import {
  type PlacedNode,
  type PlacedYaml,
  REDACTED_VALUE,
  type Stretch,
  credentialStretches,
  maskStretches,
  placedYaml,
} from "@crewhaus/spec-patch";
import { hiddenInProse, hiddenUnread, hidesFrom } from "./mask-lines";
import {
  REDACTED_COMMENT,
  REDACTED_YAML_SCALAR,
  afterDashes,
  afterSpace,
  hidesAfter,
  hidesUnder,
  isReference,
  lastUpTo,
  lineAt,
  lineStarts,
  namedAt,
} from "./mask-words";

// ---------------------------------------------------------------------------
// What YAML can read
// ---------------------------------------------------------------------------

type PlacedScalar = Extract<PlacedNode, { kind: "scalar" }>;
type Place = { readonly start: number; readonly end: number };

/** A comment behind a value, on the same line. It may name the value too, so it goes with it. */
const COMMENT_AFTER_RE = /[ \t]+#[^\r\n]*/y;
function afterComment(text: string, end: number): number {
  COMMENT_AFTER_RE.lastIndex = end;
  return COMMENT_AFTER_RE.test(text) ? COMMENT_AFTER_RE.lastIndex : end;
}
/** A tag that is YAML's own, so it says nothing but a type. */
const KNOWN_TAG_RE =
  /^!!(?:str|int|float|bool|null|map|seq|set|omap|pairs|binary|timestamp|merge)$/;
/** Brackets that are closed on their line and hold no sign of an entry: `{id}`, and the inner ones of `{{ name }}`. */
const CLOSED_RE = /\{[^{}[\]\n:="']*\}|\[[^{}[\]\n:="']*\]/g;
/** Those with no space between them, where such a sign is a pattern's: `[:=]`, `[^}]`. */
const CLOSE_RE = /\{[^{}\s"']*\}|\[[^[\]\s"']*\]/g;
/** Behind a key that has a line to itself: its colon. */
const COLON_ONLY_RE = /[ \t]*:[ \t]*(?:#[^\r\n]*)?(?=[\r\n]|$)/y;

const isEmpty = (node: PlacedNode | undefined): boolean =>
  node === undefined ||
  (node.kind === "scalar" &&
    node.start === node.end &&
    node.tag === undefined &&
    node.anchorAt === undefined);

/**
 * Whether YAML may have read a word as something its writer did not mean: a comment as other languages
 * write one, or a line of its own (a name half typed, an item or a quoted string) that the line before it
 * goes on with, or a list or a map whose first bracket is lost, or, between quotes, a name of several
 * lines. Such a word is one only when it names a credential: what stands around it is read as usual.
 */
function isDoubtful(text: string, { start, end, style }: PlacedScalar, isKey: boolean): boolean {
  if (style === "block") return false;
  const said = text.slice(start, end);
  // Brackets that are closed belong to the word, unless what a credential's name says stands between them.
  const bare = said
    .replace(CLOSED_RE, "")
    .replace(CLOSE_RE, (closed) => (namedAt(closed) === undefined ? "" : closed));
  const oddKey = style === "plain" ? /^\/[/*]|["'{}[\]\n]/ : /\n/;
  const oddValue = style === "plain" ? /^\/[/*]|\n[ \t]*["'?-]|[}\]]$/ : undefined;
  return (isKey ? oddKey : oddValue)?.test(bare) === true && namedAt(said) !== undefined;
}

/** One of the two questions, {@link hidesUnder} and {@link hidesAfter}. */
type Asks = (read: string) => boolean;

/** What the structure of a text says of its values. */
type Structure = {
  readonly hidden: Stretch[];
  /** The values that are shown and the keys. */
  readonly shown: PlacedScalar[];
  /** Every scalar in the order of the text, and those of them that are keys. */
  readonly scalars: PlacedScalar[];
  readonly keys: ReadonlySet<PlacedNode>;
  /** Whether some of it may be something else than YAML took it for. */
  readonly isDoubtful: boolean;
};

/**
 * The values of a document that `maskDeep` would replace in its tree, and the ones that are shown,
 * keys included. Under a credential's name, or after a credential flag, each value of a list or a map
 * is hidden and their shape stays. An alias there hides the value it stands for, where that is
 * written.
 */
function byStructure(
  text: string,
  starts: readonly number[],
  { roots, comments }: PlacedYaml,
): Structure {
  const shown: PlacedScalar[] = [];
  const scalars: PlacedScalar[] = [];
  const keys = new Set<PlacedNode>();
  const anchored = new Map<string, PlacedNode[]>();
  const aliased = new Set<string>();
  const secrets = new Set<PlacedNode>();
  // The names of the aliases that stand for a secret, each once.
  const awaited = new Set<string>();
  // The places a secret, its name or its flag stands at, and where each name and its value stand.
  const beside: number[] = [];
  const spans: Place[] = [];
  let doubts = false;
  // What each name and flag was found to be: many aliases may stand for one.
  const known = new Map<Asks, Map<PlacedNode, boolean>>([
    [hidesUnder, new Map()],
    [hidesAfter, new Map()],
  ]);

  /** Whether `value`, which stands behind `node`, is hidden: `asks` answers for a reading of `node`. */
  const names = (
    node: PlacedNode | undefined,
    value: PlacedNode | undefined,
    asks: Asks,
  ): boolean => {
    const said = node?.kind === "alias" ? anchored.get(node.of)?.at(-1) : node;
    if (node === undefined || said?.kind !== "scalar") return false;
    let answer = known.get(asks)?.get(said);
    if (answer === undefined) {
      answer = asks(said.says);
      known.get(asks)?.set(said, answer);
    }
    if (answer) {
      beside.push(node.start);
      span(node.start, value ?? node, value === undefined || asks === hidesAfter);
    }
    return answer;
  };
  /**
   * Note where a hidden value stands, from its name or flag on. A comment there, or right behind it, may
   * hold more of it, but not when it is the name of a variable, which is all of a value.
   */
  const span = (start: number, value: PlacedNode, isFlags = false): void => {
    const end = Math.max(start, value.end);
    const isVariable =
      value.kind === "scalar" &&
      isReference(value.says, value.style === "plain") &&
      lastUpTo(starts, start) === lastUpTo(starts, end);
    if (isFlags || !isVariable) spans.push({ start, end });
  };
  const walk = (node: PlacedNode | undefined, secret: boolean, again = false): void => {
    if (node === undefined) return;
    if (secret) {
      if (secrets.has(node)) return;
      secrets.add(node);
      beside.push(node.start, Math.max(node.start, node.end - 1));
    }
    if (!again && node.anchor !== undefined) {
      const same = anchored.get(node.anchor);
      if (same === undefined) anchored.set(node.anchor, [node]);
      else same.push(node);
    }
    if (node.kind === "alias") {
      if (secret) awaited.add(node.of);
      aliased.add(node.of);
      // With an alias that nothing in front of it answers to, a text has no values.
      doubts ||= !anchored.has(node.of);
    } else if (node.kind === "scalar") {
      if (!again) {
        scalars.push(node);
        doubts ||= isDoubtful(text, node, keys.has(node));
      }
    } else if (node.kind === "list") {
      for (const [i, item] of node.items.entries()) {
        walk(item, secret || names(node.items[i - 1], item, hidesAfter), again);
      }
      // A flag that ends its list may have its value in a comment.
      if (!secret) names(node.items.at(-1), undefined, hidesAfter);
    } else {
      for (const { key, value } of node.pairs) {
        // A value without a name may belong to the word in front of it.
        doubts ||= isEmpty(key) && !isEmpty(value);
        // A key is a name, but not one that nothing stands under.
        if (key !== undefined) keys.add(key);
        walk(key, secret && isEmpty(value) && !isAlone(key), again);
        walk(value, secret || names(key, value, hidesUnder), again);
      }
    }
  };
  const isAlone = (key: PlacedNode | undefined): boolean => {
    if (key === undefined) return true;
    COLON_ONLY_RE.lastIndex = key.end;
    return COLON_ONLY_RE.test(text);
  };
  for (const root of roots) walk(root, false);
  // A set goes on to the names that are added while it is read, and reads each name once.
  for (const name of awaited) {
    for (const node of anchored.get(name) ?? []) {
      const start = node.kind === "alias" ? node.start : (node.anchorAt?.start ?? node.start);
      span(start, node);
      walk(node, true, true);
    }
  }

  const hidden: Stretch[] = [];
  for (const node of secrets) hide(text, node, aliased, hidden);
  for (const node of scalars) if (!secrets.has(node)) shown.push(node);
  const lines = new Set(beside.map((at) => lastUpTo(starts, at)));
  hidden.push(...hiddenComments(text, comments, spans, (at) => lines.has(lastUpTo(starts, at))));
  scalars.sort((a, b) => a.start - b.start);
  return { hidden, shown, scalars, keys, isDoubtful: doubts };
}

/** What may stand between a value or a comment and one right behind it: the ends of the lists it is in, and of a document. */
const ONLY_ENDS_RE = /^(?:\n(?:\.{3}|---)(?=\s)|[\s,}\]])*$/;

/**
 * What the comments of a text hide. Where one belongs is never read off its column. Comments with
 * nothing but blank lines between them are one run: all of it is hidden inside one of `spans`
 * and right behind it, and what follows the first name of a credential or the first anchor in it.
 * A comment that stands `isBeside` a hidden value on its line is hidden too.
 */
function hiddenComments(
  text: string,
  comments: readonly Place[],
  spans: Place[],
  isBeside: (at: number) => boolean,
): Stretch[] {
  const hidden: Stretch[] = [];
  spans.sort((a, b) => a.start - b.start);
  let next = 0;
  // Where the last of the spans ends that begin in front of a comment.
  let spanned = -1;
  // Where the comment before ends, and whether what follows it is hidden.
  let last = 0;
  let isHiding = false;
  for (const { start, end } of comments) {
    for (; (spans[next]?.start ?? start) < start; next += 1) {
      spanned = Math.max(spanned, (spans[next] as Place).end);
    }
    const isFirst = spanned > last;
    const between = text.slice(isFirst ? spanned : last, start);
    isHiding = (isFirst || isHiding) && ONLY_ENDS_RE.test(between);
    last = end;
    if (isHiding || isBeside(start)) {
      hidden.push([start, end, REDACTED_COMMENT]);
      continue;
    }
    const said = text.slice(start, end);
    const value = hidesFrom(said, true);
    if (value === undefined) continue;
    isHiding = true;
    if (value < said.length) hidden.push([start + value, end, REDACTED_YAML_SCALAR]);
  }
  return hidden;
}

/**
 * Hide the value `node` holds and what stands in front of it: a tag would make a number of what
 * stands there now, and a tag or an anchor may be a part of the value that YAML took for one. An
 * anchor stays when some alias uses it (`aliased`), and so does an alias.
 */
function hide(
  text: string,
  node: PlacedNode,
  aliased: ReadonlySet<string>,
  hidden: Stretch[],
): void {
  if (node.kind === "alias") return;
  const isValue =
    node.kind === "scalar" &&
    node.start < node.end &&
    !isReference(node.says, node.style === "plain" && !node.says.includes("\n"));
  const props: Place[] = [];
  if (node.tag !== undefined) {
    const tag = text.slice(node.tag.start, node.tag.end);
    if (isValue || !KNOWN_TAG_RE.test(tag)) props.push(node.tag);
  }
  if (node.anchorAt !== undefined && !aliased.has(node.anchor ?? "")) {
    props.push(node.anchorAt);
  }
  // The nearest one first, which goes with the value when nothing stands between.
  props.sort((a, b) => b.start - a.start);
  // Where nothing is written, the last of them is taken for the value.
  const isWritten = node.kind !== "scalar" || node.start < node.end;
  if (!isValue && (isWritten || props.length === 0)) {
    for (const { start, end } of props) hidden.push([start, end, ""]);
    return;
  }
  let { start } = isWritten ? node : (props.shift() as Place);
  const end = isWritten ? node.end : Math.max(start, node.start);
  for (const prop of props) {
    if (text.slice(prop.end, start).trim() === "") start = prop.start;
    else hidden.push([prop.start, prop.end, ""]);
  }
  hidden.push([start, afterComment(text, end), REDACTED_YAML_SCALAR]);
}

/**
 * The credentials in a value (or a text) that spans several lines, found as it reads: without the
 * indentation of its lines, and without the breaks that a `\` at a line's end takes out of it.
 */
function acrossLines(
  text: string,
  { start, end, style }: Pick<PlacedScalar, "start" | "end" | "style">,
): Stretch[] {
  // The first character of each line but the first, behind its space, and that line's break.
  const lines: Array<{ readonly at: number; readonly line: number }> = [];
  for (let at = text.indexOf("\n", start); at !== -1 && at < end; at = text.indexOf("\n", at + 1)) {
    lines.push({ at: Math.min(end, afterSpace(text, at + 1)), line: at });
  }
  let indent = Number.POSITIVE_INFINITY;
  if (style === "block") {
    for (const { at, line } of lines) {
      if (!/[\r\n]/.test(text.charAt(at))) indent = Math.min(indent, at - line - 1);
    }
  }
  let reads = "";
  let from = start;
  // Where each stretch that is as it was begins, in what it reads as and in the text.
  const inReading = [0];
  const inText = [start];
  const begins = (at: number): void => {
    inReading.push(reads.length);
    inText.push(at);
  };
  for (const { at, line } of lines) {
    let stop = text[line - 1] === "\r" ? line - 1 : line;
    let slashes = 0;
    while (style === "quoted" && text[stop - 1 - slashes] === "\\") slashes += 1;
    if (slashes % 2 === 1) stop -= 1;
    reads += text.slice(from, stop);
    if (slashes % 2 === 0) {
      begins(line);
      reads += "\n";
    }
    // A block's lines lose the indentation they share, any other line all of it.
    from = Math.min(at, line + 1 + indent);
    begins(from);
  }
  reads += text.slice(from, end);
  const at = (index: number): number => {
    let low = 0;
    let high = inReading.length;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if ((inReading[middle] as number) <= index) low = middle;
      else high = middle;
    }
    return (inText[low] as number) + index - (inReading[low] as number);
  };
  return credentialStretches(reads).map(([a, b, put]) => {
    // A key block may take the line break behind it along, which stays.
    let last = b - 1;
    while (last > a && /\s/.test(reads.charAt(last))) last -= 1;
    return put === undefined ? [at(a), at(last) + 1] : [at(a), at(last) + 1, put];
  });
}

/** `name:value`, one word to YAML; group 1 is what stands in front of the value, group 2 the name. */
const NAMED_WORD_RE = /^(["']?([^\s"':,{}[\]#]+)["']?:)[^\s:]/;

/** The value of each plain word that is a credential's name and its value with no space between. */
function unnamedValues(text: string, shown: readonly PlacedScalar[]): Stretch[] {
  const hidden: Stretch[] = [];
  for (const { start, end, style } of shown) {
    const named = style === "plain" ? NAMED_WORD_RE.exec(text.slice(start, end)) : null;
    if (named === null || !hidesUnder(named[2] as string)) continue;
    const from = start + (named[1] as string).length;
    if (isReference(text.slice(from, end), true)) continue;
    hidden.push([from, afterComment(text, end), REDACTED_YAML_SCALAR]);
  }
  return hidden;
}

/** `name:` or `"name":` at a place of a line; group 2 is the name. */
const NAME_HERE_RE = /(["']?)([^\s"':,{}[\]#]+)\1[ \t]*:[ \t]*/y;
/** What stands in front of what a comment says. */
const SIGN_RE = /^[ \t]*(?:#+|\/\/+)[ \t]*/;
/** What stands behind a name whose value is on the lines after it: nothing, or a comment. */
const BELOW_RE = /^(?:[|>][0-9+-]{0,2}[ \t]*)?(?:#.*)?$|^[{[(]+$/;

/**
 * The rest of each line that begins with a credential's name, where YAML sees no such name: a line
 * inside a value that spans several, a name and its value with no space between (`apiKey:value` is one
 * word to YAML), and a name that YAML took for a part of something else.
 */
function unnamedLines(text: string, starts: readonly number[], read: Structure): Stretch[] {
  const { scalars, keys } = read;
  const hidden: Stretch[] = [];
  let next = 0;
  for (let i = 0; i + 1 < starts.length; i += 1) {
    const { body, from } = lineAt(text, starts, i);
    // The sign of a comment, which may stand in a text, says nothing about the name behind it.
    const at = afterDashes(body, SIGN_RE.exec(body)?.[0].length);
    NAME_HERE_RE.lastIndex = at;
    const named = NAME_HERE_RE.exec(body);
    if (named === null || !hidesUnder(named[2] as string)) continue;
    while (next < scalars.length && (scalars[next] as PlacedScalar).end <= from + at) next += 1;
    const around = scalars[next];
    const isInside = around !== undefined && around.start <= from + at;
    const nameEnd = at + (named[2] as string).length + 2 * (named[1] as string).length;
    const isKey = isInside && keys.has(around);
    if (isKey && around.start === from + at && around.end === from + nameEnd) continue;
    // A value ends where YAML says, but a name that YAML took for a longer one says nothing.
    const start = at + named[0].length;
    // The end of a string that is never closed is the end of the text.
    const isQuoted =
      isInside &&
      around.style === "quoted" &&
      text.charAt(around.end - 1) === text.charAt(around.start);
    let end = isInside && !isKey ? around.end - from - (isQuoted ? 1 : 0) : body.length;
    end = Math.max(end, 0);
    if (!isQuoted && end < body.length && afterComment(body, end) > end) end = body.length;
    const value = body.slice(start, Math.max(start, end)).trimEnd();
    const isBelow = BELOW_RE.test(value) && (value[0] !== "#" || /\s/.test(body.charAt(start - 1)));
    if (isBelow || isReference(value.replace(/^(["'])(.*)\1$/, "$2"), true)) continue;
    const comma = (!isInside || isKey) && value.endsWith(",") ? 1 : 0;
    hidden.push([
      from + start,
      from + start + value.length - comma,
      isQuoted && !isKey ? REDACTED_VALUE : REDACTED_YAML_SCALAR,
    ]);
  }
  return hidden;
}

// ---------------------------------------------------------------------------
// The text
// ---------------------------------------------------------------------------

/** A program, or settings that are no YAML, which YAML takes for one long word. */
const PROGRAM_RE = /[{}=]/;

/** One of the two readers of a text whose structure can't be relied on. */
type ReadsLines = typeof hiddenUnread | typeof hiddenInProse;

/**
 * Whether the structure YAML reads in a text is its own. Not when it holds several documents: Home reads
 * the first alone, so a `---` between a name and its value is a fault. And a note has none unless it is
 * a list or a map: to YAML its headings are comments and the rest is one long word.
 */
function hasStructure(text: string, { roots }: PlacedYaml, byLine: ReadsLines): boolean {
  const [root, second] = roots;
  if (second !== undefined) return false;
  if (byLine === hiddenInProse) return root?.kind === "list" || root?.kind === "map";
  return root?.kind !== "scalar" || !PROGRAM_RE.test(text.slice(root.start, root.end));
}

/** What `text` hides by its names, its flags and the values of several lines. */
function hiddenIn(text: string, starts: readonly number[], byLine: ReadsLines): Stretch[] {
  const yaml = placedYaml(text);
  const read = yaml && hasStructure(text, yaml, byLine) && byStructure(text, starts, yaml);
  if (!read || read.isDoubtful) {
    const unread = byLine(text, starts);
    const lines = new Set(unread.map(([start]) => lastUpTo(starts, start)));
    const whole = { start: 0, end: text.length, style: "plain" } as const;
    const across = acrossLines(text, whole);
    // Of two that begin together the first is shown.
    return [...unread, ...across.filter(([start]) => !lines.has(lastUpTo(starts, start)))];
  }
  return [
    ...read.hidden,
    ...unnamedValues(text, read.shown),
    ...unnamedLines(text, starts, read),
    ...read.shown
      .filter(({ start, end }) => text.slice(start, end).includes("\n"))
      .flatMap((value) => acrossLines(text, value)),
  ];
}

/**
 * Mask a YAML or JSON document served as TEXT, by the names and flags its tree would be masked by, and
 * by the shape of what is left. See this module's header. It never throws, and its cost is in
 * proportion to the text.
 */
export function maskKeyedText(text: string): string {
  return masked(text, hiddenUnread);
}

/** The settings in front of a note, such as a skill's, between two lines of `---`. */
const FRONT_RE =
  /^(\uFEFF?---[ \t]*\r?\n)(?=[A-Za-z_][\w-]*:)([\s\S]*?\n)(?=(?:---|\.{3})[ \t]*(?:\r?\n|$))/;

/**
 * Mask a text that is not meant to be YAML or JSON: a note, a log, a command. When YAML reads a list or a
 * map in it all the same, and in the settings in front of a note, it is masked as {@link maskKeyedText}
 * masks it.
 */
export function maskProse(text: string): string {
  const [front = "", mark = "", settings = ""] = FRONT_RE.exec(text) ?? [];
  return mark + maskKeyedText(settings) + masked(text.slice(front.length), hiddenInProse);
}

function masked(text: string, byLine: ReadsLines): string {
  const starts = lineStarts(text);
  const stretches = hiddenIn(text, starts, byLine);
  for (let i = 0; i + 1 < starts.length; i += 1) {
    const from = starts[i] as number;
    for (const [a, b, put] of credentialStretches(
      text.slice(from, (starts[i + 1] as number) - 1),
    )) {
      stretches.push(put === undefined ? [from + a, from + b] : [from + a, from + b, put]);
    }
  }
  // Where two begin together, the value is hidden as one.
  return maskStretches(text, stretches);
}
