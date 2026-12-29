/**
 * The characters a permission pattern, and every value spliced into one, never holds: a
 * person reads the pattern before it allows anything, and it must read as it matches.
 * One source for every reader, so they refuse the same set: permission-engine's
 * `DISPLAY_CONTROL_RE` and the spec's check on an agreement's sources, commands and
 * destinations are both built from it. The one exception allows nothing: an agreement's own
 * ask names a tab and a line break among the signs that end a directory's name.
 *
 * DATA ONLY, like `./builtins.ts`.
 */

/**
 * The expression's source, for `new RegExp(DISPLAY_CONTROL_SOURCE, "u")` (the `u` flag is
 * required: it names code points above U+FFFF and Unicode properties). It matches a C0
 * or C1 control or DEL, a bidirectional-text control (U+061C, U+200E, U+200F,
 * U+202A-U+202E, U+2066-U+2069), any other invisible format character (Unicode category
 * Cf), a line or paragraph separator, a tag character (U+E0000-U+E007F), and any other
 * default-ignorable code point (a Hangul filler, the combining grapheme joiner, the
 * variation selectors past U+FE0F) except the variation selectors U+FE00-U+FE0F, which
 * an emoji carries as an ordinary part of a name.
 */
export const DISPLAY_CONTROL_SOURCE =
  "[\\u0000-\\u001f\\u007f-\\u009f\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069\\p{Cf}\\p{Zl}\\p{Zp}\\u{E0000}-\\u{E007F}]|(?![\\uFE00-\\uFE0F])\\p{Default_Ignorable_Code_Point}";
