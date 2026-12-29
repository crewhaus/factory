/**
 * The words in a commit message that tell a code host to run no checks for that commit.
 *
 * {@link skipsChecks} goes by their form, in any capitalization: square brackets whose words
 * begin or end with "skip", or are "no ci", "skip ci" or "ci skip", also written as one word;
 * NO_CI between stars; and the trailer `skip-checks: true`, on any line. GitHub documents
 * `[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]`, `[actions skip]` and the trailer, and
 * GitLab `[ci skip]` and `[skip ci]`.
 */

/** Whether the words of one pair of brackets are such a word. */
function isSkipWord(inside: string): boolean {
  const words = inside
    .toLowerCase()
    .split(/[\s_-]+/)
    .filter((word) => word !== "");
  return (
    words[0] === "skip" ||
    words.at(-1) === "skip" ||
    ["noci", "skipci", "ciskip"].includes(words.join(""))
  );
}

/** One pair of square brackets with none inside it. */
const PAIR_RE = /\[([^[\]]*)\]/g;

/** However many stars there are: one on each side is enough to tell. */
const STARRED_RE = /\*NO_CI\*/i;

const TRAILER_RE = /^\s*skip-checks\s*:\s*true\s*$/i;

/** Whether a commit message holds a word that makes a code host skip its checks. */
export function skipsChecks(message: string): boolean {
  for (const [, inside = ""] of message.matchAll(PAIR_RE)) {
    if (isSkipWord(inside)) return true;
  }
  if (STARRED_RE.test(message)) return true;
  return message.split(/\r\n?|\n/).some((line) => TRAILER_RE.test(line));
}

/**
 * Text as one line that holds no such word, whatever it held: control characters and line breaks
 * become spaces, `*` goes, square brackets become round ones, and the trailer's name loses its
 * dash. {@link skipsChecks} is false for every answer.
 */
export function withoutSkipWords(text: string): string {
  return (
    text
      // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what goes
      .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
      .replaceAll("*", "")
      .replace(/\s+/g, " ")
      .trim()
      .replaceAll("[", "(")
      .replaceAll("]", ")")
      // Last: what is taken out above can bring the two halves together.
      .replace(/skip-checks/gi, "skip checks")
  );
}
