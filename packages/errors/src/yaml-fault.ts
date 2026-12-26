/**
 * What the `yaml` parser found wrong with a text, in fixed words. Its own message quotes the text: a
 * tag, a word or a whole line of it, and a harness's file may hold a secret there. So whoever parses
 * YAML answers with these words and never with the parser's.
 */

/** The parser's name for each fault, and what it is. */
const FAULT_WORDS: ReadonlyMap<string, string> = new Map([
  ["ALIAS_PROPS", "an alias can't have an anchor or a tag"],
  ["BAD_ALIAS", "an alias has a name that is not allowed"],
  ["BAD_DIRECTIVE", "a line that begins with % is no directive YAML knows"],
  ["BAD_DQ_ESCAPE", "a \\ in double quotes begins no escape YAML knows"],
  ["BAD_INDENT", "a line is not indented as the lines around it need"],
  ["BAD_PROP_ORDER", "an anchor or a tag stands in the wrong place"],
  ["BAD_SCALAR_START", "a value that begins with this character needs quotes"],
  ["BLOCK_AS_IMPLICIT_KEY", "a list or a map can't begin behind a name on the same line"],
  ["BLOCK_IN_FLOW", "a list or a map written on lines can't stand between brackets"],
  ["DUPLICATE_KEY", "a name stands twice in the same map"],
  ["KEY_OVER_1024_CHARS", "a name is too long"],
  ["MISSING_CHAR", "a quote, a bracket, a comma, a colon or a space is missing"],
  ["MULTILINE_IMPLICIT_KEY", "a name goes on over several lines"],
  ["MULTIPLE_ANCHORS", "a value has more than one anchor"],
  ["MULTIPLE_DOCS", "the text holds more than one document"],
  ["MULTIPLE_TAGS", "a value has more than one tag"],
  ["TAB_AS_INDENT", "a tab can't be used to indent"],
  ["TAG_RESOLVE_FAILED", "a tag does not fit its value, or is none YAML knows"],
  ["UNEXPECTED_TOKEN", "something stands where YAML expects nothing or something else"],
  ["UNRESOLVED_ALIAS", "a value begins with *, which names an anchor that is not there"],
  ["TOO_MANY_ALIASES", "its aliases stand for too many values"],
]);

const CANT_READ = "it can't be read";

/** Faults that may come without their code, by how the parser's own words for them begin. */
const OWN_WORDS = [
  ["Unresolved alias", "UNRESOLVED_ALIAS"],
  ["Excessive alias count", "TOO_MANY_ALIASES"],
  ["Unresolved tag", "TAG_RESOLVE_FAILED"],
] as const;

/**
 * What an error of the parser says, whether it was thrown or is in a document's `errors`: "a tab can't
 * be used to indent (line 3, column 1)". Any other value, and a fault that is not known here, reads
 * "it can't be read". An alias without an anchor is found only when the values are made, and has no
 * place.
 */
export function yamlFaultWords(err: unknown): string {
  if (!(err instanceof Error)) return CANT_READ;
  const { code, linePos } = err as { code?: unknown; linePos?: ReadonlyArray<unknown> };
  const name = OWN_WORDS.find(([words]) => err.message.startsWith(words))?.[1] ?? code;
  const what = (typeof name === "string" && FAULT_WORDS.get(name)) || CANT_READ;
  const { line, col } = (linePos?.[0] ?? {}) as { line?: unknown; col?: unknown };
  const isPlaced = typeof line === "number" && typeof col === "number";
  return isPlaced ? `${what} (line ${line}, column ${col})` : what;
}
