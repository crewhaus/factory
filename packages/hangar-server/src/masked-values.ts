/**
 * Whether a document a person sends back still holds every value Home hid from them.
 *
 * What Home shows of a file is masked: a hidden value reads as a mark (`[redacted]`, `***`,
 * or `«NAME»` with the name of the variable that holds it). So every writer that takes a
 * document a person made from such a view asks {@link marksOverHidden} first: the spec editor
 * (`maskedPlaceholderPaths` in `./spec-edit`) and the checks editors (`newlyMaskedSpan` in
 * `./builders`), each for its edits and for a whole text.
 *
 * It asks two things of the file as it is and as it would be. What does Home hide of it? The
 * answers Home's own routes give ({@link servedDocument}) are read beside the file, so a value
 * counts as hidden for whatever reason it is not shown. And which of that is gone afterwards?
 * A text that holds a mark is refused where it could stand for what is gone. An author's own
 * marks stay, and so does prose that uses the same characters.
 *
 * Nothing is read from disk or written here, and nothing throws.
 */
import { REDACTED_VALUE, isBoundedTree, placedYaml } from "@crewhaus/spec-patch";
import { parseYamlOnly } from "@crewhaus/spec-patch/commit";
import { MASK_MARK, type TextScrubber, servedDocument, servedText } from "./mask";

// ---------------------------------------------------------------------------
// the marks
// ---------------------------------------------------------------------------

/**
 * Every mark the maskers leave: `[redacted]` for a value under a credential's name, `***`
 * for one with a credential's shape, and `«NAME»` for one the env scrubber knows. A name is
 * any run without guillemets: env names and spec keys differ in which punctuation they
 * allow, and a name may hold a space.
 */
const MARK_RE = /\[redacted\]|\*\*\*|«[^«»]+»/;

/** The first mark a text holds. */
export const markIn = (text: string): string | undefined => MARK_RE.exec(text)?.[0];

const EVERY_MARK_RE = new RegExp(MARK_RE, "g");

/**
 * The first mark `next` holds more often than `stored` does: such a text can be a view of what
 * is stored, and is not saved over it. For a text with no settings to place a value in: an
 * article's, a fact's, one field of a record. Undefined when each mark in it was there.
 *
 * `[redacted]` and `***` count wherever they stand. A word in guillemets is also how people
 * quote, so with `shown`, what Home makes of the item, one counts when Home puts it there.
 */
export function addedMark(next: string, stored: string, shown?: ShownTexts): string | undefined {
  const there = marksOf(stored);
  for (const mark of next.match(EVERY_MARK_RE) ?? []) {
    const left = there.get(mark) ?? 0;
    if (left > 0) there.set(mark, left - 1);
    else if (!mark.startsWith("«") || shown === undefined || shown.names.has(mark)) return mark;
  }
  return undefined;
}

/** How often each mark stands in a text. */
function marksOf(text: string): Map<string, number> {
  const found = new Map<string, number>();
  for (const mark of text.match(EVERY_MARK_RE) ?? []) found.set(mark, (found.get(mark) ?? 0) + 1);
  return found;
}

/** What Home makes of the texts of one item when it shows them. */
export type ShownTexts = {
  /** Whether any of them is shown other than it is stored. */
  readonly hides: boolean;
  /** Each `«NAME»` Home puts in the place of something one of them holds. */
  readonly names: ReadonlySet<string>;
};

/**
 * What Home makes of every text in `stored`, a list of texts or a record with its names, by
 * each way it answers. A word its author put in guillemets is no name of Home's: one counts
 * when a text is shown with it more often than it holds it, or is shown with it also where its
 * own guillemets are other quotes.
 */
export function shownTexts(stored: unknown, scrub?: TextScrubber): ShownTexts {
  let hides = false;
  const names = new Set<string>();
  for (const text of textsOf(stored, []).keys()) {
    const own = marksOf(text);
    for (const shown of servedText(text, scrub)) {
      if (shown === text) continue;
      hides = true;
      for (const [mark, times] of marksOf(shown)) {
        if (mark.startsWith("«") && times > (own.get(mark) ?? 0)) names.add(mark);
      }
    }
    if (!/[«»]/.test(text)) continue;
    for (const shown of servedText(text.replaceAll("«", "‹").replaceAll("»", "›"), scrub)) {
      for (const mark of marksOf(shown).keys()) if (mark.startsWith("«")) names.add(mark);
    }
  }
  return { hides, names };
}

/**
 * A `«NAME»` token in any shape the harness scrubber can write it: a name between
 * guillemets in the alphabet of an env variable's name or a spec credential key
 * (`«BOT_TOKEN»`, `«x-api-key»`, `«bot.token»`). The shape alone decides; what any
 * environment holds never does.
 */
const SCRUBBED_NAME_RE = /«[A-Za-z0-9_.-]{1,128}»/;

/** Whether a text holds `[redacted]`, or a `«NAME»` token of a placeholder's shape. */
export function holdsPlaceholder(text: string): boolean {
  return text.includes(REDACTED_VALUE) || SCRUBBED_NAME_RE.test(text);
}

// ---------------------------------------------------------------------------
// the walk
// ---------------------------------------------------------------------------

/** Nothing at this place in the stored document. */
const ABSENT: unique symbol = Symbol("absent");

/** One string of a document, and what the stored document holds at the same place. */
export type PlacedString = {
  /** Where it stands; a list item by its index. Worked out when it is asked for. */
  readonly path: string[];
  /** A mapping's key, or a string value. */
  readonly kind: "key" | "value";
  readonly text: string;
  /** The stored string at this place; for a key, the same key. `undefined`: there is none. */
  readonly stored: string | undefined;
  /**
   * Whether its place is known by names alone. An item known by where it stands in its list
   * may have moved there, and so may one of several with the same name.
   */
  readonly byName: boolean;
  /** Where `byName` is false: the outermost list it may have moved in, and the stored one. */
  readonly list: ListPair | undefined;
};

/** A list, and what the stored document holds at the same place when that is a list too. */
type ListPair = {
  readonly here: readonly unknown[];
  readonly stored: readonly unknown[] | undefined;
};

/** A place, by its own name and the place it is in. */
type Place = { readonly name: string; readonly in: Place | undefined };

/** A place as a path from the document's top. */
function pathOf(place: Place | undefined): string[] {
  const names: string[] = [];
  for (let at = place; at !== undefined; at = at.in) names.push(at.name);
  return names.reverse();
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A parsed document, or `undefined` when the text is not YAML. */
export function parsedTree(text: string): { readonly tree: unknown } | undefined {
  try {
    return { tree: parseYamlOnly(text) };
  } catch {
    return undefined;
  }
}

/** The names a list item carries, the one it is known by first: its `id`, then its `name`. */
function namesOfItem(item: unknown): string[] {
  if (!isMapping(item)) return [];
  const named = (key: "id" | "name"): string | undefined => {
    const value = Object.hasOwn(item, key) ? item[key] : undefined;
    return typeof value === "string" ? `${key} ${value}` : undefined;
  };
  return [named("id"), named("name")].filter((name) => name !== undefined);
}

/** A list's items by each name they carry, in the order they stand. */
function itemsByName(items: readonly unknown[]): Map<string, unknown[]> {
  const found = new Map<string, unknown[]>();
  for (const item of items) {
    for (const name of namesOfItem(item)) {
      const same = found.get(name);
      if (same === undefined) found.set(name, [item]);
      else same.push(item);
    }
  }
  return found;
}

/**
 * Visit every string value and every mapping key of `node`, each with what `stored` holds at
 * the same place. A place is a path of keys and list items. A list item that is a mapping
 * with a string `id`, else a string `name`, is the stored item with the same: a list may be
 * reordered. Of several with one name, the first is the first, and so on, while both lists
 * hold equally many; otherwise none of them is any stored item. An item with neither is known
 * by its index.
 *
 * `visit` answers `false` for a key to leave out what is below it. Own properties and
 * in-range indexes only. A document that is too large or nested too deep (`isBoundedTree`),
 * on either side, is not walked at all: the answer is `false`, and nothing was visited.
 */
export function walkPlaced(
  stored: unknown,
  node: unknown,
  visit: (at: PlacedString) => boolean | undefined,
): boolean {
  if (!isBoundedTree(node) || !isBoundedTree(stored)) return false;
  type Step = {
    readonly node: unknown;
    readonly prior: unknown;
    readonly place: Place | undefined;
    /** `undefined`: the place is known by names alone. */
    readonly list: ListPair | undefined;
  };
  const stack: Step[] = [{ node, prior: stored, place: undefined, list: undefined }];
  while (stack.length > 0) {
    const step = stack.pop() as Step;
    const { node: here, prior, place, list } = step;
    const byName = list === undefined;
    if (typeof here === "string") {
      visit({
        get path() {
          return pathOf(place);
        },
        kind: "value",
        text: here,
        stored: typeof prior === "string" ? prior : undefined,
        byName,
        list,
      });
    } else if (Array.isArray(here)) {
      const items: readonly unknown[] | undefined = Array.isArray(prior) ? prior : undefined;
      const mine = items === undefined ? undefined : itemsByName(here);
      const theirs = items === undefined ? undefined : itemsByName(items);
      /** How many of the items with a name stand in front of the one that is read, and itself. */
      const upTo = new Map<string, number>();
      for (let i = here.length - 1; i >= 0; i -= 1) {
        const names = namesOfItem(here[i]);
        const [name] = names;
        const same = name === undefined ? undefined : theirs?.get(name);
        const alike = name === undefined ? 0 : (mine?.get(name)?.length ?? 0);
        let was: unknown = ABSENT;
        if (items !== undefined && name === undefined) was = i < items.length ? items[i] : ABSENT;
        else if (name !== undefined && same?.length === alike) {
          was = same[(upTo.get(name) ?? alike) - 1];
        }
        for (const one of names) {
          upTo.set(one, (upTo.get(one) ?? mine?.get(one)?.length ?? 0) - 1);
        }
        stack.push({
          node: here[i],
          prior: was,
          place: { name: String(i), in: place },
          list: list ?? (alike === 1 ? undefined : { here, stored: items }),
        });
      }
    } else if (isMapping(here)) {
      const map = isMapping(prior) ? prior : undefined;
      const keys = Object.keys(here);
      for (let i = keys.length - 1; i >= 0; i -= 1) {
        const key = keys[i] as string;
        const known = map !== undefined && Object.hasOwn(map, key);
        const at: Place = { name: key, in: place };
        const stop =
          visit({
            get path() {
              return pathOf(at);
            },
            kind: "key",
            text: key,
            stored: known ? key : undefined,
            byName,
            list,
          }) === false;
        if (stop) continue;
        stack.push({ node: here[key], prior: known ? map[key] : ABSENT, place: at, list });
      }
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// the texts of a document
// ---------------------------------------------------------------------------

/** A scalar as it reads; `undefined` for nothing and for a list or a map. */
function scalarText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  return undefined;
}

/**
 * A text whose marks YAML takes for text wherever they stand: a `***` is a name of an alias to
 * it, and a space or a bracket in a `«NAME»` ends a tag or an anchor. Each of those characters
 * is one no text has a use for, until {@link marksAgain}.
 */
const marksAsText = (text: string): string =>
  text
    .replaceAll(MASK_MARK, "\uE000")
    .replace(/«[^«»\r\n]+»/g, (mark) =>
      mark.replace(/[ \t,[\]{}]/g, (char) => String.fromCharCode(0xe000 + char.charCodeAt(0))),
    );
const marksAgain = (text: string): string =>
  text
    .replaceAll("\uE000", MASK_MARK)
    .replace(/«[^«»]+»/g, (mark) =>
      mark.replace(/[\uE009-\uE07D]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xe000)),
    );

/** The comments of a text, in its order. */
export function commentsOf(text: string): string[] {
  if (!text.includes("#")) return [];
  const comments =
    placedYaml(text)?.comments.map(({ start, end }) => text.slice(start, end)) ??
    // A text whose comments can't be told from its values: each line that has a `#`, from there on.
    text.match(/#.*/g) ??
    [];
  return comments.map((comment) => comment.trimEnd());
}

/** How often each of `found` stands there. */
function timesOf(found: readonly string[]): Map<string, number> {
  const times = new Map<string, number>();
  for (const one of found) times.set(one, (times.get(one) ?? 0) + 1);
  return times;
}

/**
 * The tags, anchors and `%` directives of `sent` that hold a mark and stand in `stored` less
 * often, or not at all: what stands beside a value is no text of its own, so each is
 * compared word for word. Where either text can't be told apart, both are scanned plainly.
 */
function newBeside(storedText: string, sentText: string): string[] {
  if (markIn(sentText) === undefined || !/[!&%]/.test(sentText)) return [];
  const [stored, sent] = [marksAsText(storedText), marksAsText(sentText)];
  const [own, next] = [placedYaml(stored), placedYaml(sent)];
  const read =
    own !== undefined && next !== undefined
      ? [
          own.beside.map(({ start, end }) => stored.slice(start, end)),
          next.beside.map(({ start, end }) => sent.slice(start, end)),
        ]
      : [stored, sent].map((text) => text.match(/^%.*|[!&][^\s,[\]{}]+/gm) ?? []);
  const [was, now] = read.map((all) => timesOf(all.map((one) => marksAgain(one.trimEnd())))) as [
    Map<string, number>,
    Map<string, number>,
  ];
  return [...now]
    .filter(([token, times]) => markIn(token) !== undefined && times > (was.get(token) ?? 0))
    .map(([token]) => token);
}

/** How often each scalar, key and comment stands in a document. */
function textsOf(tree: unknown, comments: readonly string[]): Map<string, number> {
  const found = new Map<string, number>();
  const add = (text: string): void => {
    found.set(text, (found.get(text) ?? 0) + 1);
  };
  const stack: unknown[] = [tree];
  while (stack.length > 0) {
    const node = stack.pop();
    const text = scalarText(node);
    if (text !== undefined) add(text);
    else if (Array.isArray(node)) for (const item of node) stack.push(item);
    else if (isMapping(node)) {
      for (const key of Object.keys(node)) {
        add(key);
        stack.push(node[key]);
      }
    }
  }
  for (const comment of comments) add(comment);
  return found;
}

/** The tree of a text whose marks may stand where no quotes are. */
function markedTree(text: string): { readonly tree: unknown } | undefined {
  const marked = marksAsText(text);
  const parsed = parsedTree(marked);
  if (marked === text || parsed === undefined || !isBoundedTree(parsed.tree)) return parsed;
  const read = (node: unknown): unknown => {
    if (typeof node === "string") return marksAgain(node);
    if (Array.isArray(node)) return node.map(read);
    if (!isMapping(node)) return node;
    return Object.fromEntries(
      Object.entries(node).map(([key, inner]) => [marksAgain(key), read(inner)]),
    );
  };
  return { tree: read(parsed.tree) };
}

// ---------------------------------------------------------------------------
// what Home hides of a document
// ---------------------------------------------------------------------------

/** What Home hides of a document, and what it shows in its place. */
type Hidden = {
  /** Each text that is not shown word for word. */
  readonly texts: ReadonlySet<string>;
  /** Those of them of which it can't be told what is shown in their place. */
  readonly untold: ReadonlySet<string>;
  /** Of the others, some that are hidden and the texts that are shown in their place. */
  readonly shown: ReadonlyArray<{
    readonly own: readonly string[];
    readonly as: readonly string[];
  }>;
};

function hiddenOf(text: string, tree: unknown, scrub: TextScrubber | undefined): Hidden {
  const texts = new Set<string>();
  const untold = new Set<string>();
  const shown: Array<Hidden["shown"][number]> = [];
  /** `own` is shown as `there`; `undefined`: nobody can tell as what. */
  const show = (own: string, there: string | undefined): void => {
    if (own === there) return;
    texts.add(own);
    if (there === undefined) untold.add(own);
    else shown.push({ own: [own], as: [there] });
  };
  /** Read a document and what is shown of it side by side; `ABSENT` where that has another shape. */
  const beside = (own: unknown, seen: unknown): void => {
    const stack: Array<readonly [unknown, unknown]> = [[own, seen]];
    for (let step = stack.pop(); step !== undefined; step = stack.pop()) {
      const [here, there] = step;
      const scalar = scalarText(here);
      // One text may stand for a whole list or map.
      const whole = scalarText(there);
      if (scalar !== undefined) show(scalar, whole);
      else if (Array.isArray(here)) {
        const same = Array.isArray(there) && there.length === here.length ? there : undefined;
        for (const [i, item] of here.entries())
          stack.push([item, same ? same[i] : (whole ?? ABSENT)]);
      } else if (isMapping(here)) {
        const keys = Object.keys(here);
        const same =
          isMapping(there) && Object.keys(there).length === keys.length ? there : undefined;
        // A key that is hidden itself is the next one that is none of the document's own.
        const others = same ? Object.keys(same).filter((key) => !Object.hasOwn(here, key)) : [];
        let next = 0;
        for (const key of keys) {
          const as = same && (Object.hasOwn(same, key) ? key : (others[next++] as string));
          show(key, as ?? whole);
          stack.push([here[key], same && as !== undefined ? same[as] : (whole ?? ABSENT)]);
        }
      }
    }
  };
  const served = servedDocument(text, tree, scrub);
  beside(tree, served.tree);
  const seen = served.text;
  if (seen !== text) {
    beside(tree, markedTree(seen)?.tree ?? ABSENT);
    // The comments that are shown as they are pair off; each of the others may be any of the rest.
    const standing = new Map<string, number>();
    for (const comment of commentsOf(marksAsText(seen))) {
      const said = marksAgain(comment);
      standing.set(said, (standing.get(said) ?? 0) + 1);
    }
    const own = commentsOf(text).filter((comment) => {
      const times = standing.get(comment) ?? 0;
      if (times > 0) standing.set(comment, times - 1);
      return times === 0;
    });
    for (const comment of own) texts.add(comment);
    const as = [...standing].filter(([, times]) => times > 0).map(([comment]) => comment);
    if (own.length > 0) shown.push({ own, as });
  }
  return { texts, untold, shown };
}

// ---------------------------------------------------------------------------
// the question
// ---------------------------------------------------------------------------

/** Where a mark stands that is not written, and which mark. */
export type MarkHit = {
  readonly path: string[];
  /**
   * In a mapping's key, a string value, a comment, or a tag, an anchor or a directive beside
   * the values (`beside`); `budget`: the document is too large to read.
   */
  readonly kind: "key" | "value" | "comment" | "beside" | "budget";
  readonly mark: string;
  /** The text that stood there has marks of its own beside a hidden value: no text typed in its place is told from a view. */
  readonly ownMarks?: true;
};

/** A document's texts beside those of the file it replaces. */
type Compared = {
  /** Whether the file holds `text` word for word, and no less often than the document does. */
  readonly isOwn: (text: string) => boolean;
  /** Whether Home hides any of `text`. */
  readonly isHidden: (text: string) => boolean;
  /**
   * Whether Home hides `text`, and the document holds it less often than the file does, or
   * something else where the file holds it.
   */
  readonly isGone: (text: string) => boolean;
  /** Whether anything hidden is gone. */
  readonly isAnyGone: boolean;
  /** Whether something hidden is shown as `text`, or may be; with `gone`, something that is gone. */
  readonly couldStandFor: (text: string, gone?: boolean) => boolean;
};

function compared(
  stored: string,
  tree: unknown,
  sent: string,
  sentTree: unknown,
  scrub: TextScrubber | undefined,
): Compared {
  const now = textsOf(sentTree, commentsOf(sent));
  const known = tree !== ABSENT;
  const was = textsOf(known ? tree : undefined, commentsOf(stored));
  let hidden: Hidden;
  if (known) hidden = hiddenOf(stored, tree, scrub);
  else {
    // A file nobody can read as settings is one hidden text, when Home hides any of it.
    const { text: seen } = servedDocument(stored, undefined, scrub);
    const whole = new Set(seen !== stored ? [stored] : []);
    for (const text of whole) was.set(text, 1);
    hidden = { texts: whole, untold: whole, shown: [] };
  }
  const gone = new Set(
    [...hidden.texts].filter((text) => (now.get(text) ?? 0) < (was.get(text) ?? 0)),
  );
  // One that stands in several places is gone when any of them holds something else. In a list
  // whose items have no name it may have moved, so there the list holds it less often.
  if (known) {
    const timesIn = new Map<readonly unknown[], Map<string, number>>();
    const times = (list: readonly unknown[] | undefined, text: string): number => {
      if (list === undefined) return 0;
      const all = timesIn.get(list) ?? textsOf(list, []);
      timesIn.set(list, all);
      return all.get(text) ?? 0;
    };
    walkPlaced(sentTree, tree, ({ text, stored: now, list }) => {
      if (now === text || !hidden.texts.has(text)) return true;
      if (list === undefined || times(list.stored, text) < times(list.here, text)) gone.add(text);
      return true;
    });
  }
  const shown = new Set(hidden.shown.flatMap(({ as }) => as));
  const shownOfGone = new Set(
    hidden.shown.filter(({ own }) => own.some((text) => gone.has(text))).flatMap(({ as }) => as),
  );
  const isUntoldGone = [...hidden.untold].some((text) => gone.has(text));
  return {
    isOwn: (text) => {
      const times = was.get(text) ?? 0;
      return times > 0 && (now.get(text) ?? 0) <= times;
    },
    isHidden: (text) => hidden.texts.has(text),
    isGone: (text) => gone.has(text),
    isAnyGone: gone.size > 0,
    couldStandFor: (text, ofGone = false) =>
      ofGone ? isUntoldGone || shownOfGone.has(text) : hidden.untold.size > 0 || shown.has(text),
  };
}

/**
 * The places at which `sent` holds a mark that is not written over `stored`, the file as it is:
 * none when the save keeps every value Home hides, or takes it out on purpose.
 *
 * A text that holds a mark and stands word for word where it stood is the author's. Any other,
 * moved, changed or new, in a value, a key or a comment, is refused
 *
 *   - when something hidden is shown as just that text,
 *   - when something hidden is gone from the document, unless the file holds this very text and
 *     the document holds it no more often; where the hidden value itself stood, even then,
 *   - when it holds `[redacted]` or a `«NAME»` token, under the same exception.
 *
 * So `***` typed as prose is saved, and an author's own mark may move. Where a place is known
 * by its number in a list, a text that stands there may have moved up into it: it is refused
 * when something gone is shown as it. The same goes for a comment, which has no place.
 *
 * A tag, an anchor or a directive that holds a mark is refused unless the file holds the same
 * one, and no less often.
 *
 * With nothing stored, no text is a view of anything, and only the last rule holds. A stored
 * text that cannot be read as settings, or is too large or nested too deep, is hidden whole
 * when Home hides any of it. A `sent` that is too large or nested too deep is one hit; one that
 * is not YAML has none, since whoever parses it next refuses it. `scrub` is the scrubber
 * Home's answers about this file pass.
 */
export function marksOverHidden(
  stored: string | undefined,
  sent: string,
  scrub?: TextScrubber,
): MarkHit[] {
  const next = parsedTree(sent) ?? markedTree(sent);
  if (next === undefined) return [];
  if (!isBoundedTree(next.tree)) return [{ path: [], kind: "budget", mark: "" }];
  const file = stored ?? "";
  const read = file === "" ? undefined : (parsedTree(file) ?? markedTree(file));
  const tree = read !== undefined && isBoundedTree(read.tree) ? read.tree : ABSENT;
  let made: Compared | undefined;
  const all = (): Compared => {
    made ??= compared(file, tree, sent, next.tree, scrub);
    return made;
  };
  /** Whether a text that is new where it stands is refused; `prior` stood there, by name. */
  const isRefused = (text: string, prior?: string): boolean => {
    if (all().couldStandFor(text)) return true;
    const own = all().isOwn(text);
    if (all().isAnyGone && (!own || (prior !== undefined && all().isGone(prior)))) return true;
    return !own && holdsPlaceholder(text);
  };
  const hits: MarkHit[] = [];
  walkPlaced(tree, next.tree, (at) => {
    const { text, stored: prior, byName, kind } = at;
    const mark = markIn(text);
    if (mark === undefined) return true;
    const refused =
      prior === text
        ? !byName && all().couldStandFor(text, true)
        : isRefused(text, byName ? prior : undefined);
    // A refused key is refused with its whole entry; nothing below it needs naming.
    if (refused) {
      const ownMarks = prior !== undefined && markIn(prior) !== undefined && all().isHidden(prior);
      hits.push({ path: at.path, kind, mark, ...(ownMarks ? { ownMarks } : {}) });
    }
    return !refused;
  });
  const comments = new Set(commentsOf(sent));
  for (const comment of comments) {
    const mark = markIn(comment);
    if (mark === undefined) continue;
    if (all().isOwn(comment) ? !all().couldStandFor(comment, true) : !isRefused(comment)) continue;
    hits.push({ path: [], kind: "comment", mark });
    break;
  }
  const beside = newBeside(file, sent).find((token) => file !== "" || holdsPlaceholder(token));
  if (beside !== undefined) hits.push({ path: [], kind: "beside", mark: markIn(beside) ?? "" });
  return hits;
}

/** What a refusal adds where typing the value in full does not help: `file` is the one to change. */
export const ownMarksWords = (hit: MarkHit, file: string): string =>
  hit.ownMarks === true
    ? ` This text has marks of its own beside a hidden value: change it in ${file} itself.`
    : "";

/** A path as a refusal names it: a segment that holds a mark is not quoted. */
export function pathInWords(path: readonly string[]): string {
  const isQuoted = (name: string): boolean => markIn(name) === undefined && !/«[^«»]*»/.test(name);
  return path.map((name) => (isQuoted(name) ? name : "(hidden)")).join(".");
}

/** Where a hit is, as a refusal says it. */
export function placeOfHit({ kind, path }: MarkHit): string {
  if (kind === "comment") return "a comment";
  if (kind === "beside") return "a tag or a name in front of a value";
  if (kind !== "key") return pathInWords(path);
  const parent = pathInWords(path.slice(0, -1));
  return parent === "" ? "a name at the top of the file" : `a name under ${parent}`;
}
