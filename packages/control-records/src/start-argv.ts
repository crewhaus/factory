/**
 * What of a start's command line can be shown or copied where the words of its conversation
 * can't: a closed list of the flags and values a start is given, and never a word a person wrote.
 */
import { GRAPH_RUN_ID_RE, SESSION_ID_RE } from "@crewhaus/control-contract";

/** The flags of a start that take no value. */
const ALONE: ReadonlySet<unknown> = new Set(["--no-env-file", "--streaming", "--sse", "--mcp"]);

/** The flags whose value is a setting of the start: a name, a number, a mode or a path. */
const WITH_VALUE: ReadonlySet<unknown> = new Set([
  "--model",
  "--budget-usd",
  "--permission-mode",
  "--ask-mode",
  "--trace",
  "--port",
  "--input-file",
]);

const namesWhatItResumes = (word: unknown): boolean =>
  typeof word === "string" && (SESSION_ID_RE.test(word) || GRAPH_RUN_ID_RE.test(word));

/**
 * The words of a start's command line that are on the closed list, in their order; `argv` itself
 * when all are, and none when it is no list: nobody can tell its words. What comes before the first flag with a value is the program, the verb and the
 * spec or the entry, and stays. `--resume` stays with the id of a session or a graph run. All
 * else goes: a prompt, a decision, and an unknown flag with every word after it, since nobody
 * knows how many of them are its own.
 *
 * First consumers: harness-lifecycle's copies of a state directory, and Home's row of an
 * execution whose output is kept from the reader.
 */
export function argvWithoutWords<Word>(argv: readonly Word[]): readonly Word[];
export function argvWithoutWords(argv: unknown): readonly unknown[];
export function argvWithoutWords(argv: unknown): readonly unknown[] {
  return Array.isArray(argv) ? wordsLeft(argv) : [];
}

function wordsLeft<Word>(argv: readonly Word[]): readonly Word[] {
  const left: Word[] = [];
  let isNaming = true;
  for (let i = 0; i < argv.length; i += 1) {
    const word = argv[i] as Word;
    if (ALONE.has(word)) {
      left.push(word);
      continue;
    }
    if (typeof word === "string" && !word.startsWith("-")) {
      if (isNaming) left.push(word);
      continue;
    }
    isNaming = false;
    const isResume = word === "--resume";
    if (WITH_VALUE.has(word) || (isResume && namesWhatItResumes(argv[i + 1]))) {
      left.push(...argv.slice(i, i + 2));
    } else if (!isResume && word !== "--prompt") break;
    i += 1;
  }
  return left.length === argv.length ? argv : left;
}
