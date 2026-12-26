/**
 * Why a YAML text does not parse, in one line: fixed words and a position. The words are
 * this module's own, chosen by the parser's error code, so a reason is the same whatever
 * the text holds and however the parser words its message.
 */

/** The error codes told in words; every other error is told by its place alone. */
const WORDS: ReadonlyMap<unknown, string> = new Map([
  ["ALIAS_PROPS", "An alias takes no anchor or tag of its own"],
  ["BAD_INDENT", "A line is indented wrongly"],
  ["BLOCK_AS_IMPLICIT_KEY", "A nested mapping needs a line of its own"],
  ["BLOCK_IN_FLOW", "A block collection cannot be inside a flow collection"],
  ["DUPLICATE_KEY", "Map keys must be unique"],
  ["KEY_OVER_1024_CHARS", "A key can be at most 1024 characters long"],
  ["MISSING_CHAR", "A quote, a bracket, a separator or a space is missing"],
  ["MULTILINE_IMPLICIT_KEY", "Implicit keys need to be on a single line"],
  ["MULTIPLE_ANCHORS", "A value can have at most one anchor"],
  ["MULTIPLE_DOCS", "The text holds more than one YAML document"],
  ["MULTIPLE_TAGS", "A value can have at most one tag"],
  ["TAB_AS_INDENT", "Tabs are not allowed as indentation"],
]);

const NOT_YAML = "it is not valid YAML";

/** The place an error names, or nothing when it names none. */
function placeOf(linePos: unknown): string {
  const first = Array.isArray(linePos) ? (linePos[0] as unknown) : undefined;
  const { line, col } = (first ?? {}) as { readonly line?: unknown; readonly col?: unknown };
  return Number.isSafeInteger(line) && Number.isSafeInteger(col)
    ? ` at line ${line}, column ${col}`
    : "";
}

/** One line saying why YAML did not parse, and where. */
export function yamlParseReason(err: unknown): string {
  if (typeof err !== "object" || err === null) return NOT_YAML;
  const { code, linePos } = err as { readonly code?: unknown; readonly linePos?: unknown };
  return `${WORDS.get(code) ?? NOT_YAML}${placeOf(linePos)}`;
}
