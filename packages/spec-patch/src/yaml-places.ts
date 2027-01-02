/**
 * A YAML text (JSON is YAML) as its values, each with the place it is written in, for a reader that
 * has to change a value where it stands and leave the rest of the text as it came.
 *
 * It decides nothing about the values. A text that YAML can't read whole is not read.
 */
import { yamlFaultWords } from "@crewhaus/errors";
import {
  type CST,
  Composer,
  LineCounter,
  type Node,
  type Pair,
  Parser,
  isAlias,
  isMap,
  isPair,
  isScalar,
  isSeq,
  parseDocument,
} from "yaml";

type Place = {
  /** Where the value begins in the text. */
  readonly start: number;
  /** Where it ends: behind its quote or its last character, never behind a line break. */
  readonly end: number;
};

/** What may stand in front of a value: its tag (`!!str`), which gives it a type, and its anchor (`&a`). */
type InFront = {
  readonly tag?: Place | undefined;
  readonly anchorAt?: Place | undefined;
  /** The name the anchor gives it for the aliases of the text. */
  readonly anchor?: string | undefined;
};

/** One value of a YAML text, its place, and the places of what stands in front of it. */
export type PlacedNode = Place &
  InFront &
  (
    | {
        readonly kind: "scalar";
        /** What it reads as. A number, `true` or `null` reads as it is written. */
        readonly says: string;
        /** `block`: behind a `|` or a `>`, which belongs to it. `quoted`: between quotes. */
        readonly style: "plain" | "quoted" | "block";
      }
    | { readonly kind: "list"; readonly items: ReadonlyArray<PlacedNode | undefined> }
    | {
        readonly kind: "map";
        readonly pairs: ReadonlyArray<{
          readonly key: PlacedNode | undefined;
          readonly value: PlacedNode | undefined;
        }>;
      }
    | { readonly kind: "alias"; readonly of: string }
  );

/**
 * The values at the top of a text, one for each of its documents, an empty one too, its comments in
 * the order they are written, and what else stands beside its values: tags, anchors and directives.
 */
export type PlacedYaml = {
  readonly roots: readonly PlacedNode[];
  readonly comments: readonly Place[];
  readonly beside: readonly Place[];
};

/** A text is read only this deep. */
const DEPTH_MAX = 256;
/** A text with more spaces and tabs in a row than this is not read. */
const BLANKS_MAX = DEPTH_MAX;
/** A longer text is not read. */
const LENGTH_MAX = 1024 * 1024;

type Tokens = CST.CollectionItem["sep"];
/** Every part a token of the parser may have. */
type Parts = {
  readonly items?: ReadonlyArray<CST.CollectionItem>;
  readonly value?: CST.Token;
  readonly start?: Tokens | CST.Token;
  readonly end?: Tokens;
  readonly props?: Tokens;
};

/** Whether a text is within the limits of what is read. */
function isReadable(text: string): boolean {
  if (text.length > LENGTH_MAX) return false;
  for (const [blanks] of text.matchAll(/[ \t]+/g)) if (blanks.length > BLANKS_MAX) return false;
  return true;
}

/** The comments of a text, and what else stands beside its values: tags, anchors and directives. */
type Beside = { readonly comments: Place[]; readonly others: Place[] };
const OTHERS: ReadonlySet<string> = new Set(["tag", "anchor", "directive"]);

/**
 * What stands beside the values of a text, or `undefined` when some value lies deeper than
 * {@link DEPTH_MAX}. Found without a call for each level.
 */
function besideValues(tokens: readonly CST.Token[]): Beside | undefined {
  const comments: Place[] = [];
  const others: Place[] = [];
  const read = (among: Tokens | CST.Token): void => {
    for (const token of Array.isArray(among) ? among : [among]) {
      if (token === undefined || !("source" in token)) continue;
      const place = { start: token.offset, end: token.offset + token.source.length };
      if (token.type === "comment") comments.push(place);
      else if (OTHERS.has(token.type)) others.push(place);
    }
  };
  const left: Array<readonly [CST.Token | null | undefined, number]> = tokens.map((t) => [t, 0]);
  for (let next = left.pop(); next !== undefined; next = left.pop()) {
    const [token, depth] = next;
    if (token === null || token === undefined) continue;
    if (depth > DEPTH_MAX) return undefined;
    read(token);
    const { items, value, start, end, props } = token as Parts;
    for (const among of [start, end, props]) read(among);
    if (token.type === "document") left.push([value, depth]);
    for (const item of items ?? []) {
      read(item.start);
      read(item.sep);
      left.push([item.key, depth + 1], [item.value, depth + 1]);
    }
  }
  return { comments: comments.sort((a, b) => a.start - b.start), others };
}

/** Where the tag and the anchor among `tokens` stand. */
function inFront(tokens: Tokens): Pick<InFront, "tag" | "anchorAt"> {
  const placeOf = (kind: string): Place | undefined => {
    const token = tokens?.find(({ type }) => type === kind);
    return token && { start: token.offset, end: token.offset + token.source.length };
  };
  return { tag: placeOf("tag"), anchorAt: placeOf("anchor") };
}

/** `node` as a {@link PlacedNode}; `props` are the tokens in front of it. */
function placed(text: string, node: unknown, props: Tokens): PlacedNode | undefined {
  if (isAlias(node)) {
    const [start, end] = node.range ?? [0, 0];
    return { kind: "alias", of: node.source, start, end };
  }
  if (isScalar(node)) {
    const [start, valueEnd] = node.range ?? [0, 0];
    let end = valueEnd;
    while (end > start && /[\r\n]/.test(text.charAt(end - 1))) end -= 1;
    const written = node.type ?? "PLAIN";
    return {
      kind: "scalar",
      start,
      end,
      says: typeof node.value === "string" ? node.value : text.slice(start, end),
      style: written.startsWith("BLOCK")
        ? "block"
        : written.startsWith("QUOTE")
          ? "quoted"
          : "plain",
      anchor: node.anchor,
      ...inFront(props),
    };
  }
  const pairOf = (pair: Pair): { key: PlacedNode | undefined; value: PlacedNode | undefined } => ({
    key: placed(text, pair.key, pair.srcToken?.start),
    value: placed(text, pair.value, pair.srcToken?.sep),
  });
  if (!isMap(node) && !isSeq(node)) return undefined;
  const [start, end] = node.range ?? [0, 0];
  const own = { start, end, anchor: node.anchor, ...inFront(props) };
  if (isMap(node)) return { kind: "map", pairs: node.items.map(pairOf), ...own };
  const from = (node.srcToken as Parts | undefined)?.items;
  const itemOf = (item: unknown, i: number): PlacedNode | undefined => {
    if (!isPair(item)) return placed(text, item, from?.[i]?.start);
    // `[a: b]`: a map of one pair, without brackets of its own.
    const pair = pairOf(item);
    const at = pair.key ?? pair.value;
    const place = { start: at?.start ?? start, end: pair.value?.end ?? at?.end ?? start };
    return { kind: "map", pairs: [pair], ...place };
  };
  return { kind: "list", items: node.items.map(itemOf), ...own };
}

/** What stands between the values of a text: space, brackets, and the signs of a list, a map or a document. */
const BETWEEN_RE = /^[\s\uFEFF{}[\],:?.-]*$/;

/**
 * Whether every word of a text is one of its values or one of `others`, which stand beside them. The library passes over
 * some words without an error (`''a'` is an empty text to it), and a reader has to know of that.
 */
function holdsAll(text: string, roots: readonly PlacedNode[], others: readonly Place[]): boolean {
  const places: Place[] = [...others];
  const read = (node: PlacedNode | undefined): void => {
    if (node === undefined) return;
    if (node.kind === "list") node.items.forEach(read);
    else if (node.kind === "map") {
      for (const { key, value } of node.pairs) {
        read(key);
        read(value);
      }
    } else places.push(node);
  };
  roots.forEach(read);
  places.sort((a, b) => a.start - b.start);
  let from = 0;
  for (const { start, end } of [...places, { start: text.length, end: text.length }]) {
    if (start > from && !BETWEEN_RE.test(text.slice(from, start))) return false;
    from = Math.max(from, end);
  }
  return true;
}

/**
 * The values of a YAML text and their places, or `undefined` when not all of it is YAML, or when it is
 * too long or too deep to be read, or holds too many spaces in a row.
 */
export function placedYaml(text: string): PlacedYaml | undefined {
  if (!isReadable(text)) return undefined;
  try {
    const tokens: CST.Token[] = [];
    for (const token of new Parser().parse(text)) {
      // What the parser itself takes for a fault.
      if (token.type === "error") return undefined;
      tokens.push(token);
    }
    const beside = besideValues(tokens);
    if (beside === undefined) return undefined;
    const { comments, others } = beside;
    const composer = new Composer({
      keepSourceTokens: true,
      logLevel: "silent",
      prettyErrors: false,
      // Whether two keys are the same is of no use here, and is asked of each pair of them.
      uniqueKeys: false,
    });
    const roots: PlacedNode[] = [];
    for (const doc of composer.compose(tokens, true, text.length)) {
      if (doc.errors.length > 0) return undefined;
      const root = placed(text, doc.contents as Node | null, undefined);
      if (root !== undefined) roots.push(root);
    }
    if (!holdsAll(text, roots, [...comments, ...others])) return undefined;
    return { roots, comments, beside: others };
  } catch {
    return undefined;
  }
}

/**
 * What the first fault of a text is that is no YAML, in fixed words and with its place
 * (`yamlFaultWords`), or `undefined` when it is YAML. A text past the limits above is not looked at.
 */
export function yamlFault(text: string): string | undefined {
  if (!isReadable(text)) return yamlFaultWords(undefined);
  try {
    // The library's own messages, a line of the text in each, are not made. With "silent" a second
    // document is no fault.
    const lineCounter = new LineCounter();
    const doc = parseDocument(text, { logLevel: "error", prettyErrors: false, lineCounter });
    const [fault] = doc.errors;
    if (fault !== undefined) {
      const at = fault.pos[0];
      if (at >= 0) fault.linePos = [lineCounter.linePos(at)];
      return yamlFaultWords(fault);
    }
    doc.toJS();
    return undefined;
  } catch (err) {
    return yamlFaultWords(err);
  }
}
