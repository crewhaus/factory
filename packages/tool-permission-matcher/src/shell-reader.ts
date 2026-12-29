/**
 * A command line as one shell reads it: its simple commands, the words of
 * each with their quoting, and the text of everything else the shell reads
 * as commands on the way (a substitution, a here-document).
 *
 * `sh` is bash 3.2 on macOS, dash on Debian and Ubuntu, busybox ash on
 * Alpine and bash 5 on Fedora, and they do not read every line alike: `&>f`
 * opens a file in bash, and ends a command in dash. A deny or ask reads a
 * line once as each of them does ({@link dialectsOf}); what differs between
 * them is in {@link ShellDialect} and nowhere else.
 *
 * One pass with an explicit stack: a substitution, a pair of double quotes
 * or a `${…}` is read where it stands, so it ends where its own reading
 * ends. The cost is the length of the line, and nesting costs no call depth.
 *
 * Pure: no filesystem, no process, no `node:` import.
 */

/** A count of the characters a read looked at, for a test that checks the cost is linear. */
export type ShellWork = { steps: number };

/** Where the shells `sh` may be read a line in different ways. */
export type ShellDialect = {
  readonly name: "bash" | "bash posix" | "bash 3" | "dash" | "ash";
  /**
   * Any bash: `$"…"`, `$[…]`, arrays, `((…))`, `[[ … ]]`, brace lists, and a
   * `-` after `>&` or `<&` that closes the descriptor whatever follows it.
   */
  readonly bash: boolean;
  /** The operators `&` starts (`&>`, `&>>`). With none, `&` ends the command. */
  readonly both: ReadonlyArray<string>;
  /** A number before one of those is its descriptor, not a word. */
  readonly bothNumbered: boolean;
  /** Is a number before an operator a descriptor, and not a word? */
  readonly descriptor: (digits: string) => boolean;
  /** `{name}>f` opens f on a descriptor of its choosing. */
  readonly named: boolean;
  /** How a `$'…'` string is decoded; `undefined` where it is a `$` and a quoted string. */
  readonly ansi: "bash" | "bash 3" | "ash" | undefined;
  /**
   * A here-document opened inside `$(…)` may have its body after the `)`, or
   * end in front of a `)` on the line its own word starts.
   */
  readonly bodyAfter: boolean;
  /** The reserved words that start a command of a kind of its own. */
  readonly compounds: ReadonlySet<string>;
  /** `time` with an option after it is the program of that name, and not the reserved word. */
  readonly timeOptions: boolean;
};

const BASH: ShellDialect = {
  name: "bash",
  bash: true,
  both: ["&>>", "&>"],
  bothNumbered: false,
  descriptor: (digits) => Number(digits) <= 2_147_483_647,
  named: true,
  ansi: "bash",
  bodyAfter: true,
  compounds: new Set(["time", "coproc", "function", "for", "select", "case", "[["]),
  timeOptions: false,
};
/** Bash 5 started as `sh`. */
const BASH_POSIX: ShellDialect = { ...BASH, name: "bash posix", timeOptions: true };
const BASH_3: ShellDialect = {
  ...BASH,
  name: "bash 3",
  descriptor: () => true,
  named: false,
  ansi: "bash 3",
  bodyAfter: false,
  compounds: new Set(["time", "function", "for", "select", "case", "[["]),
};
const DASH: ShellDialect = {
  name: "dash",
  bash: false,
  both: [],
  bothNumbered: false,
  descriptor: (digits) => digits.length === 1,
  named: false,
  ansi: undefined,
  bodyAfter: false,
  compounds: new Set(["for", "case"]),
  timeOptions: false,
};
const ASH: ShellDialect = {
  ...DASH,
  name: "ash",
  both: ["&>"],
  bothNumbered: true,
  descriptor: () => true,
  ansi: "ash",
  compounds: new Set(["function", "for", "case"]),
};

/** Every shell `sh` may be. */
export const ALL_DIALECTS: ReadonlyArray<ShellDialect> = [BASH, BASH_3, DASH, ASH];

/** What the shells read apart: a character, or a word only some of them reserve. */
const APART = /[<>([{]|\$(?:\\\n)*['"]|\\$|\b(?:time|coproc|function|select)\b/;
const TIME_OPTION = /\btime[ \t]+-/;

/**
 * Each of `among` that may read a line in its own way: all of them where it
 * holds a redirection, a parenthesis, a bracket, a brace, a `$` before a
 * quote, a backslash at its very end or a word only some shells reserve, and
 * the first alone where it holds none.
 */
export function dialectsOf(line: string, among = ALL_DIALECTS): ReadonlyArray<ShellDialect> {
  if (!APART.test(line)) return among.slice(0, 1);
  return among.includes(BASH) && TIME_OPTION.test(line) ? [...among, BASH_POSIX] : among;
}

/**
 * How the shell a program name starts reads, from a line `from` reads: `sh`
 * is the same shell again, and one with a grammar of its own (zsh, ksh, csh,
 * fish) is read as bash.
 */
export function dialectsNamed(name: string, from: ShellDialect): ReadonlyArray<ShellDialect> {
  if (name === "sh") return [from];
  if (name === "dash") return [DASH];
  if (name === "ash" || name === "busybox") return [ASH];
  return from.bash ? [from] : [BASH, BASH_3];
}

/** One part of a word. */
export type WordPart = {
  /** The text, with its quoting taken off; a variable or a substitution as written. */
  text: string;
  readonly quoted: boolean;
  /**
   * The variable it stands for (`$x`, `${x}`, `$1`, `$@`), or a `${x:-y}` as
   * written; for a list, `x[@]`, `x[*]` or `x[2]`.
   */
  readonly name?: string;
  /** Why only a run could tell its text: a substitution, a `${x:-y}`. */
  readonly run?: string;
};

export type ShellWord = {
  readonly redirect: false;
  readonly start: number;
  end: number;
  readonly parts: WordPart[];
  /** The variable it sets, and the part its value starts at, when it stands where one is set. */
  assigns?: { readonly name: string; readonly append: boolean; readonly from: number };
  /** For `name=(…)`: its elements. */
  elements?: ReadonlyArray<ShellWord>;
};

export type ShellRedirect = {
  readonly redirect: true;
  readonly start: number;
  readonly end: number;
  readonly op: string;
  readonly fd?: string;
  /** The word it takes; none for a descriptor it closes. */
  readonly target?: ShellWord;
};

export type ReadToken = ShellWord | ShellRedirect;

export type ReadCommand = {
  readonly tokens: ReadonlyArray<ReadToken>;
  /**
   * Each token a command may start at: the first after the reserved words
   * that open it, and one after `time`, `coproc`, `function name`, `]]` and
   * the like, which a command follows.
   */
  readonly starts: ReadonlyArray<number>;
  /** The text between the command before it (or the start) and its first token. */
  readonly before: string;
  /** It is the name of a function being defined, and not a call. */
  readonly defines?: true;
};

/** Text inside a line that is read again: commands, or text whose substitutions run. */
export type ReadAgain = {
  readonly line: string;
  readonly as: "commands" | "text";
  /** Read at the level of the line it stands in: a here-document, what follows an open quote. */
  readonly inline?: true;
  /** What follows a quote or a bracket that is never closed: no shell runs it as it stands. */
  readonly unclosed?: true;
  /** A quoted word: only a builtin that takes names evaluates it. */
  readonly word?: true;
  /** Another shell may run it: what this one sets is not set there. */
  readonly elsewhere?: true;
  /** Its variables are put in before it runs: what it sets is not in them. */
  readonly filled?: true;
  /** How many commands of the list it stands in end before it. */
  readonly at?: number;
};

/** A list of commands: the line's own, or a substitution's. */
export type ReadList = {
  readonly commands: ReadCommand[];
  /** In the order of the text: each substitution's list, and text read again. */
  readonly nested: Array<ReadList | ReadAgain>;
  /** It holds a loop or defines a function: a command in it may run more than once, or later. */
  repeats: boolean;
  /** A substitution's own text. */
  text?: string;
  /** For a substitution: how many commands of the list it stands in end before it. */
  readonly at?: number;
};

export type ShellRead = {
  readonly list: ReadList;
  /** It holds a pipe or a process substitution. */
  piped: boolean;
  /** The functions it defines. */
  readonly functions: string[];
  /** Each `${name-word}`, `${name=word}` and `${name+word}`, by its own text. */
  readonly defaults: Array<{
    readonly name: string;
    readonly text: string;
    readonly sets: boolean;
    readonly parts: ReadonlyArray<WordPart>;
  }>;
  /** Each variable read as a prompt (`${name@P}`). */
  readonly prompts: string[];
  /** It holds arithmetic that names a variable, or a `[[ … ]]`: bash expands a subscript in one once more. */
  evaluates: boolean;
  /** Why some of what it runs was not read, when it was not. */
  unread?: string;
};

/** Reserved words after which a command starts. */
const OPENS_COMMAND: ReadonlySet<string> = new Set([
  "!",
  "{",
  "}",
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "do",
  "done",
  "while",
  "until",
  "esac",
]);
const REPEATS: ReadonlySet<string> = new Set([
  "while",
  "until",
  "do",
  "done",
  "for",
  "select",
  "function",
]);
/** The longest first, as a shell matches them. */
const REDIRECTS = ["<<<", "<<-", "<<", "<&", "<>", "<", ">>", ">&", ">|", ">"];
/** Why a line nested deeper than is read runs an unknown program. */
export const TOO_DEEP = "a line nested deeper than is read";
export const TOO_MANY_STARTS = "a program behind more reserved words than are read";
/** The most places one command may start at: past it, its program is unknown. */
const MAX_STARTS = 16;

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NAME_STOP = /[^A-Za-z0-9_]/;
const DESCRIPTOR_NAME = /^\{[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\}$/;
const SUBSTITUTES = /\$\(|`/;
/** All of a list, or an element by its number. */
const ELEMENT = /\[(?:[@*]|[0-9]{1,9})\](?=\})/y;
/** A default given to the variable another one names, or to a table bash looks programs up in. */
const SETS_ANOTHER = /^\$\{(?:!\w+|BASH_(?:ALIASES|CMDS))(?:\[[^\]]{0,99}\])?:?=/;
/** Does what stands in brackets, or after a colon, name a variable, which bash evaluates? */
function evaluatesIn(text: string): boolean {
  const at = text.search(/[[:]/);
  return at !== -1 && /[A-Za-z_$`]/.test(text.slice(at));
}
/** A substitution after a `[`, a `=(` or a first `(`: a subscript or a list, which bash evaluates where it expects a name. */
export function inSubscript(text: string): boolean {
  const last = Math.max(text.lastIndexOf("$("), text.lastIndexOf("`"));
  const opens = [text.indexOf("["), text.indexOf("=("), text.startsWith("(") ? 0 : -1];
  return opens.some((at) => at !== -1 && at < last);
}

type Document = {
  readonly end: string;
  readonly tabs: boolean;
  readonly quoted: boolean;
};

type Frame = {
  readonly kind: "commands" | "array" | "quotes" | "text" | "braces" | "arithmetic" | "subscript";
  /** Where what it reads starts, opener included. */
  readonly open: number;
  /** The construct stands in double quotes. */
  readonly quoted: boolean;
  /** Where its text goes, for a frame that builds no words. */
  parts: WordPart[];
  // commands, array
  readonly list: ReadList;
  tokens: ReadToken[];
  starts: number[];
  /** A token only a reserved word or an assignment may start a command at. */
  maybe: number;
  /** The word may set a variable: nothing but such words came before it. */
  assigns: boolean;
  word: ShellWord | undefined;
  redirect: { readonly start: number; readonly op: string; readonly fd?: string } | undefined;
  /** What each open `(` is: a subshell, or a `case` and the part of it being read. */
  readonly parens: Array<"(" | "case" | "pattern" | "clause">;
  /** Words read since `case`; in arithmetic or a subscript, the brackets open. */
  caseWords: number;
  /** An `esac` here ends the `case`: a list of patterns could start here. */
  ends: boolean;
  /** Inside `[[ … ]]`. */
  test: boolean;
  documents: Document[];
  /** Where its text starts, and where the last command in it ended. */
  readonly from: number;
  ended: number;
  /** How many substitutions it is inside, and how many `${…}`. */
  readonly depth: number;
  readonly braces: number;
  /** The commands it is part of. */
  readonly home: Frame | undefined;
  // braces
  name?: string;
  operator?: string;
  /** arithmetic: where it ends; with a bracket, how many are open. */
  end: number;
};

const isBlank = (c: string): boolean => c === " " || c === "\t";

/**
 * Read `line` as `dialect` does, or (`as` text) as the body of a
 * here-document whose delimiter is not quoted. Substitutions nested deeper
 * than `levels` are read through and not listed.
 */
export function readShell(
  line: string,
  dialect: ShellDialect,
  as: "commands" | "text",
  levels: number,
  work: ShellWork,
): ShellRead {
  const n = line.length;
  const read: ShellRead = {
    list: { commands: [], nested: [], repeats: false },
    piped: false,
    functions: [],
    defaults: [],
    prompts: [],
    evaluates: false,
  };
  let i = 0;
  // At a syntax error: the shell runs nothing from here on.
  let stopped = false;
  const frame = (
    kind: Frame["kind"],
    open: number,
    quoted: boolean,
    list: ReadList,
    outer?: Frame,
    depth = outer?.depth ?? 0,
  ): Frame => ({
    kind,
    open,
    quoted,
    parts: [],
    list,
    tokens: [],
    starts: [0],
    maybe: -1,
    assigns: true,
    word: undefined,
    redirect: undefined,
    parens: [],
    caseWords: 0,
    ends: false,
    test: false,
    documents: [],
    from: i,
    ended: i,
    depth,
    braces: (outer?.braces ?? 0) + (kind === "braces" ? 1 : 0),
    home: outer?.kind === "commands" ? outer : outer?.home,
    end: -1,
  });
  const frames: Frame[] = [frame("commands", 0, false, read.list)];
  if (as === "text") frames.push(frame("text", 0, true, read.list, frames[0]));
  const top = (): Frame => frames[frames.length - 1] as Frame;

  // --- text ----------------------------------------------------------------

  /** `j`, or the first index after it that no line continuation (`\` and a line break) covers. */
  const joined = (j: number): number => {
    let at = j;
    while (line.charAt(at) === "\\" && line.charAt(at + 1) === "\n") at += 2;
    work.steps += at - j;
    return at;
  };
  /** The first index from `j` on that is neither a blank nor a line continuation. */
  const afterBlanks = (j: number): number => {
    let at = joined(j);
    while (isBlank(line.charAt(at))) at = joined(at + 1);
    work.steps += at - j;
    return at;
  };
  /** Where the text of `f` goes: the word it builds, started here if it has none. */
  const partsOf = (f: Frame, start = i): WordPart[] => {
    if (f.kind !== "commands" && f.kind !== "array") return f.parts;
    f.word ??= { redirect: false, start, end: i, parts: [] };
    return f.word.parts;
  };
  const put = (text: string, quoted: boolean): void => {
    const parts = partsOf(top());
    const last = parts[parts.length - 1];
    if (last !== undefined && last.quoted === quoted && last.name === undefined && !last.run) {
      last.text += text;
    } else parts.push({ text, quoted });
  };
  /** The text of a word with nothing quoted or expanded in it. */
  const plain = (word: ShellWord | undefined): string | undefined => {
    const [only] = word?.parts ?? [];
    return word?.parts.length === 1 && only && !only.quoted && !only.name && !only.run
      ? only.text
      : undefined;
  };

  // --- commands ------------------------------------------------------------

  const again = (item: ReadAgain, { nested, commands } = top().list): void => {
    nested.push({ ...item, at: commands.length });
  };

  /** Quoted text with a substitution in it, where the shell expands it once more. */
  const evaluated = (f: Frame, parts: ReadonlyArray<WordPart>, word?: true): void => {
    const own = parts.filter((p) => !p.run);
    if (!own.some((p) => p.quoted && SUBSTITUTES.test(p.text))) return;
    const text = own.map((p) => p.text).join("");
    work.steps += text.length;
    if (f.kind !== "arithmetic" && !inSubscript(text)) return;
    again({ line: text, as: "text", ...(word ? { word } : {}) }, f.list);
  };
  const addRedirect = (f: Frame, token: ShellRedirect): void => {
    if (f.maybe === f.tokens.length) f.maybe++;
    f.tokens.push(token);
  };
  /** A word is whole: a target, or a word of the command and maybe a reserved one. */
  const endWord = (f: Frame): void => {
    const word = f.word;
    if (word === undefined) return;
    f.word = undefined;
    word.end = i;
    evaluated(f, word.parts, true);
    if (f.redirect !== undefined) {
      const { op } = f.redirect;
      const opens = op === "<<" || op === "<<-";
      if (!opens) expandTilde(word.parts);
      addRedirect(f, { redirect: true, ...f.redirect, end: i, target: word });
      f.redirect = undefined;
      if (opens) {
        f.documents.push({
          end: word.parts.map((p) => p.text).join(""),
          tabs: op === "<<-",
          quoted: word.parts.some((p) => p.quoted),
        });
      }
      return;
    }
    expandTilde(word.parts, word.assigns?.from);
    const at = f.tokens.length;
    f.tokens.push(word);
    if (f.kind === "array") return;
    const text = plain(word);
    const last = f.parens.length - 1;
    if (f.parens[last] === "case") {
      if (++f.caseWords > 1 && text === "in") {
        endCommand(f);
        f.parens[last] = "pattern";
        f.ends = true;
      }
      return;
    }
    if (f.parens[last] === "pattern") {
      // No word is reserved in a pattern, but for the `esac` in its place.
      const { ends } = f;
      f.ends = false;
      if (!ends || text !== "esac") return;
    }
    if (f.test) {
      if (text === "]]") {
        f.test = false;
        f.starts.push(at + 1);
        f.assigns = true;
      }
      return;
    }
    const starts = f.starts.indexOf(at);
    const maybe = f.maybe === at;
    const opens = text !== undefined && OPENS_COMMAND.has(text);
    const compound =
      text !== undefined &&
      dialect.compounds.has(text) &&
      !(text === "time" && dialect.timeOptions && line.charAt(afterBlanks(i)) === "-");
    if (starts === -1 && !(maybe && (opens || compound || word.assigns !== undefined))) {
      // `time -p --`: the command is still to come.
      if (maybe && (text === "-p" || text === "--")) f.maybe = at + 1;
      else if (word.assigns === undefined) f.assigns = false;
      return;
    }
    if (REPEATS.has(text ?? "")) f.list.repeats = true;
    if (opens) {
      if (starts !== -1) f.starts.splice(starts, 1);
      f.starts.push(at + 1);
      f.assigns = true;
      if (text === "esac" && last >= 0 && f.parens[last] !== "(") f.parens.pop();
      return;
    }
    if (starts === -1) f.starts.push(at);
    if (!compound) {
      f.assigns = word.assigns !== undefined;
      return;
    }
    // `time` may also be the program of that name: what follows is read as
    // its command, and here only where a command of another kind starts.
    if (text === "time") f.maybe = at + 1;
    else if (text === "coproc") {
      // Its input and output are pipes to the rest of the line.
      read.piped = true;
      f.starts.push(at + 1);
      f.maybe = at + 2;
    } else if (text === "function") f.starts.push(at + 2);
    else if (text === "for" || text === "select") {
      f.maybe = at + 2;
      // `for ((i=x; …))`
      if (line.charAt(afterBlanks(i)) === "(") read.evaluates = true;
    } else if (text === "case") {
      f.parens.push("case");
      f.caseWords = 0;
    } else if (dialect.bash) f.test = read.evaluates = true;
    f.assigns = text === "time" || text === "coproc";
  };

  /** A redirection with no word to take ends. */
  const endRedirect = (f: Frame): void => {
    if (f.redirect === undefined) return;
    addRedirect(f, { redirect: true, ...f.redirect, end: i });
    f.redirect = undefined;
  };

  /** A command ends. */
  const endCommand = (f: Frame, defines = false): void => {
    endWord(f);
    endRedirect(f);
    const { tokens } = f;
    // The patterns of a `case` run nothing.
    const runs = f.parens[f.parens.length - 1] !== "pattern";
    let starts = runs ? f.starts.filter((at) => at < tokens.length) : [];
    if (starts.length > MAX_STARTS) {
      read.unread = TOO_MANY_STARTS;
      starts = starts.slice(0, MAX_STARTS);
    }
    const first = starts[0];
    if (first !== undefined) {
      const { start } = tokens[first] as ReadToken;
      const before = line.slice(Math.min(f.ended, start), start);
      if (f.depth < levels) {
        f.list.commands.push({ tokens, starts, before, ...(defines ? { defines } : {}) });
      }
      f.ended = (tokens[tokens.length - 1] as ReadToken).end;
      const defined = tokens[first];
      if (defined?.redirect === false && plain(defined) === "function") {
        const name = tokens[first + 1];
        if (name?.redirect === false) read.functions.push(plain(name) ?? "");
      }
    }
    f.tokens = [];
    f.starts = [0];
    f.maybe = -1;
    f.assigns = true;
    f.test = false;
  };

  /** The bodies of the here-documents a line opened start at `i`. */
  const readDocuments = (f: Frame): void => {
    for (const doc of f.documents.splice(0)) {
      const from = i;
      let to = n;
      while (i < n) {
        const start = i;
        let text = "";
        for (;;) {
          const nl = line.indexOf("\n", i);
          text += line.slice(i, nl === -1 ? n : nl);
          i = nl === -1 ? n : nl + 1;
          // An unquoted one joins its lines first.
          if (doc.quoted || nl === -1 || !continues(text)) break;
          text = text.slice(0, -1);
        }
        const own = doc.tabs ? text.replace(/^\t+/, "") : text;
        if (own === doc.end) {
          to = start;
          break;
        }
        // Or at one with more behind it: in bash 5 a `)`, and in dash and ash
        // the rest of a word that holds a line break.
        const after = start + text.length - own.length + doc.end.length;
        if (!line.startsWith(doc.end, after - doc.end.length)) continue;
        const behind = dialect.bodyAfter
          ? f.depth > 0 && own.startsWith(doc.end) && own.includes(")", doc.end.length)
          : !dialect.bash && doc.end.includes("\n") && /^\n?$/.test(line.charAt(after));
        if (behind) {
          to = start;
          i = Math.min(n, dialect.bodyAfter ? after : after + 1);
          break;
        }
      }
      work.steps += i - from;
      const body = line.slice(from, to);
      // What reads it may run it, as written and with its escapes undone;
      // and its substitutions run, whatever its quotes and `#` say.
      const apart = { as: "commands", inline: true, elsewhere: true } as const;
      if (doc.quoted) {
        again({ line: body, ...apart }, f.list);
        continue;
      }
      again({ line: body, as: "commands", inline: true, filled: true }, f.list);
      if (/[$`]/.test(body)) again({ line: body, as: "text" }, f.list);
      const undone = body.replace(/\\([\\$`\n])/g, (_m, c: string) => (c === "\n" ? "" : c));
      if (undone !== body) again({ line: undone, ...apart }, f.list);
    }
  };

  // --- what a `$`, a backtick and an operator open ---------------------------

  // `((` is arithmetic where the two parentheses close together. Found for
  // the whole line at once, the first time one is met: as every parenthesis
  // counts, and as those outside quotes do.
  let closes: ReadonlyArray<Map<number, number>> | undefined;
  let twice = false;
  const closings = (from: number, skips: boolean): Map<number, number> => {
    const found = new Map<number, number>();
    const opened: number[] = [];
    for (let j = from; j < n; j++) {
      const c = line.charAt(j);
      if (c === "\\") j++;
      else if (skips && (c === "'" || c === '"')) {
        for (j++; j < n && line.charAt(j) !== c; ) {
          j += c === '"' && line.charAt(j) === "\\" ? 2 : 1;
        }
      } else if (c === "(") opened.push(j);
      else if (c === ")" && opened.length > 0) found.set(opened.pop() as number, j);
    }
    work.steps += n - from;
    return found;
  };
  const arithmeticEnd = (open: number): number | undefined => {
    if (line.charAt(open + 1) !== "(") return undefined;
    closes ??= [closings(open, false), closings(open, true)];
    const [end, unquoted] = closes.map((found) => {
      const at = found.get(open);
      return at !== undefined && found.get(open + 1) === at - 1 ? at : undefined;
    });
    // Where the two differ it may be a subshell too, from here to the end.
    if (end !== undefined && end !== unquoted && !twice) {
      twice = true;
      again({ line: line.slice(open + 1), as: "commands", inline: true });
    }
    return end;
  };
  const push = (kind: Frame["kind"], open: number, quoted: boolean, next: number): Frame => {
    const f = top();
    const opened = frame(kind, open, quoted, f.list, f);
    frames.push(opened);
    i = next;
    return opened;
  };
  /** `$(`, `<(` or `>(` at `open`: commands up to the `)`. */
  const openCommands = (open: number, quoted: boolean, next: number): void => {
    const f = top();
    const at = f.list.commands.length;
    const list: ReadList = { commands: [], nested: [], repeats: false, at };
    if (f.depth + 1 < levels) f.list.nested.push(list);
    else read.unread = TOO_DEEP;
    i = next;
    frames.push(frame("commands", open, quoted, list, f, f.depth + 1));
  };
  const closeCommands = (f: Frame): void => {
    endCommand(f);
    f.list.text = line.slice(f.from, i);
    i++;
    frames.pop();
    const outer = f.home as Frame;
    if (dialect.bodyAfter) outer.documents.push(...f.documents);
    const text = line.slice(f.open, i);
    const run = text.startsWith("$") ? "a command substitution" : "a process substitution";
    partsOf(top(), f.open).push({ text, quoted: f.quoted, run });
  };
  const readBackticks = (quoted: boolean): void => {
    let end = i + 1;
    while (end < n && line.charAt(end) !== "`") end += line.charAt(end) === "\\" ? 2 : 1;
    work.steps += end - i;
    const inner = line.slice(i + 1, end);
    again({ line: inner.replace(quoted ? /\\([\\`$"])/g : /\\([\\`$])/g, "$1"), as: "commands" });
    partsOf(top()).push({
      text: line.slice(i, end + 1),
      quoted,
      run: "a command substitution",
    });
    i = Math.min(n, end + 1);
  };
  /** The name at `j`, line continuations inside it taken out, and where it ends. */
  const nameAt = (j: number): { readonly name: string; readonly end: number } => {
    let end = j;
    let name = "";
    if (/[0-9@*#?$!-]/.test(line.charAt(j))) return { name: line.charAt(j), end: j + 1 };
    for (let at = j; ; ) {
      const c = line.charAt(at);
      if (c === "" || NAME_STOP.test(c)) break;
      name += c;
      end = at + 1;
      at = joined(end);
    }
    work.steps += end - j;
    return { name, end };
  };
  const readDollar = (quoted: boolean): void => {
    const open = i;
    const at = joined(i + 1);
    const c = line.charAt(at);
    if (c === "(") {
      const end = arithmeticEnd(at);
      if (end === undefined) {
        openCommands(open, quoted, at + 1);
        return;
      }
      partsOf(top());
      push("arithmetic", open, quoted, at + 2).end = end;
      return;
    }
    if (c === "[" && dialect.bash) {
      partsOf(top());
      push("arithmetic", open, quoted, at + 1).caseWords = 1;
      return;
    }
    if (c === "{") {
      partsOf(top());
      const f = push("braces", open, quoted, at + 1);
      const from = joined(i);
      const first = nameAt(from);
      f.name = first.name;
      let after = joined(first.end);
      ELEMENT.lastIndex = after;
      const [element = ""] = (dialect.bash && NAME.test(first.name) && ELEMENT.exec(line)) || [];
      f.name += element;
      after += element.length;
      const next = line.charAt(after);
      if (first.name === "") return;
      i = after;
      if (next === "}") return;
      const colon = next === ":" ? joined(after + 1) : after;
      f.operator = "-=+?".includes(line.charAt(colon)) ? line.charAt(colon) : "other";
      i = f.operator === "other" ? after : colon + 1;
      return;
    }
    if (!quoted && c === "'" && dialect.ansi !== undefined) {
      let end = at + 1;
      while (end < n && line.charAt(end) !== "'") end += line.charAt(end) === "\\" ? 2 : 1;
      work.steps += end - at;
      put(decodeAnsiC(line.slice(at + 1, end), dialect.ansi), true);
      i = Math.min(n, end + 1);
      return;
    }
    if (!quoted && c === '"' && dialect.bash) {
      partsOf(top());
      i = at;
      return;
    }
    const { name, end } = nameAt(at);
    if (name === "") {
      put("$", quoted);
      i++;
      return;
    }
    partsOf(top()).push({ text: line.slice(open, end).replace(/\\\n/g, ""), quoted, name });
    i = end;
  };
  const closeBraces = (f: Frame): void => {
    i++;
    frames.pop();
    const text = line.slice(f.open, i);
    const parts = partsOf(top());
    const name = f.name ?? "";
    expandTilde(f.parts);
    evaluated(f, f.parts);
    const run = "a parameter expansion with a default, a trim or a length";
    if (f.operator === undefined && name !== "") {
      const element = name.endsWith("]") ? { run } : {};
      parts.push({ text: `\${${name}}`, quoted: f.quoted, name, ...element });
      return;
    }
    const defaults = "-=+".includes(f.operator ?? "other");
    // `${!x}`, `${x[i]}`, `${x:i}`
    if (!defaults && (name === "!" || evaluatesIn(text))) read.evaluates = true;
    if (SETS_ANOTHER.test(text)) read.unread ??= "a variable set by a name the line does not show";
    parts.push({
      text,
      quoted: f.quoted,
      ...(defaults ? { name: text } : {}),
      run,
    });
    if (defaults && f.braces <= levels) {
      read.defaults.push({ name, text, sets: f.operator === "=", parts: f.parts });
      work.steps += text.length;
    }
    if (text.endsWith("@P}")) read.prompts.push(name);
    // `${ command; }`, which the newest bash runs in place.
    if (name === "" && /^\$\{[\s|]/.test(text)) again({ line: text.slice(3, -1), as: "commands" });
  };
  const readRedirect = (f: Frame): void => {
    const c = line.charAt(i);
    const inner = joined(i + 1);
    if (c !== "&" && line.charAt(inner) === "(") {
      read.piped = true;
      if (f.redirect !== undefined) partsOf(f);
      openCommands(i, false, inner + 1);
      return;
    }
    // A number or a `{name}` that touches the operator belongs to it.
    let start = i;
    let fd: string | undefined;
    const touching = f.redirect === undefined ? plain(f.word) : undefined;
    if (touching !== undefined && (c !== "&" || dialect.bothNumbered)) {
      const number = /^[0-9]+$/.test(touching) && dialect.descriptor(touching);
      if (number || (dialect.named && DESCRIPTOR_NAME.test(touching))) {
        fd = number ? String(Number(touching)) : touching;
        start = (f.word as ShellWord).start;
        f.word = undefined;
      }
    }
    endWord(f);
    endRedirect(f);
    let op = "";
    for (const candidate of c === "&" ? dialect.both : REDIRECTS) {
      let at = i;
      let k = 0;
      while (k < candidate.length && line.charAt(at) === candidate.charAt(k)) {
        at = ++k < candidate.length ? joined(at + 1) : at + 1;
      }
      if (k < candidate.length) continue;
      op = candidate;
      i = at;
      break;
    }
    const to = afterBlanks(i);
    if (dialect.bash && op.endsWith("&") && line.charAt(to) === "-") {
      i = to + 1;
      addRedirect(f, { redirect: true, start, end: i, op: `${op}-`, ...(fd ? { fd } : {}) });
      return;
    }
    f.redirect = { start, op, ...(fd !== undefined ? { fd } : {}) };
    i = to;
  };

  // --- one character at a time -----------------------------------------------

  const closeArithmetic = (f: Frame, to: number): void => {
    frames.pop();
    i = to;
    evaluated(f, f.parts);
    if (/[A-Za-z_$]/.test(line.slice(f.open + 1, i))) read.evaluates = true;
    // `((…))` is a command: what follows starts another.
    if (line.charAt(f.open) === "(") top().ended = i;
    else {
      const text = line.slice(f.open, i);
      partsOf(top()).push({ text, quoted: f.quoted, run: "an arithmetic expansion" });
    }
  };

  const readInQuotes = (f: Frame, c: string): void => {
    if (f.kind === "quotes" && c === '"') {
      frames.pop();
      i++;
    } else if (f.kind === "arithmetic" && f.end !== -1 && i >= f.end - 1) {
      closeArithmetic(f, Math.max(i, f.end + 1));
    } else if (f.kind === "arithmetic" && f.end === -1 && (c === "[" || c === "]")) {
      f.caseWords += c === "[" ? 1 : -1;
      if (f.caseWords === 0) closeArithmetic(f, i + 1);
      else {
        put(c, true);
        i++;
      }
    } else if (c === "\\") {
      const next = line.charAt(i + 1);
      const escapes = next !== "" && ("$`\\".includes(next) || (next === '"' && f.kind !== "text"));
      put(escapes ? next : c, true);
      i += escapes ? 2 : 1;
    } else if (c === "$") readDollar(true);
    else if (c === "`") readBackticks(true);
    else {
      const stop = f.end === -1 ? n : f.end - 1;
      let end = i + 1;
      while (end < stop && !'"$`\\[]'.includes(line.charAt(end))) end++;
      put(line.slice(i, end), true);
      work.steps += end - i;
      i = end;
    }
  };

  /** A quote, an escape, a `$` or a backtick outside double quotes: part of the word being read. */
  const readPart = (f: Frame, c: string): boolean => {
    if (c === "\\") {
      const next = line.charAt(i + 1);
      // At the very end of the line bash 3.2 drops it.
      if (next !== "") put(next, true);
      else if (dialect.name !== "bash 3") put(c, false);
      i += 2;
    } else if (c === "'") {
      const end = line.indexOf("'", i + 1);
      work.steps += (end === -1 ? n : end) - i;
      if (end === -1) {
        // No shell runs past it: the rest is read without its quote.
        again({ line: line.slice(i + 1), as: "commands", inline: true });
        put(line.slice(i), false);
        i++;
        if (f.kind === "commands") endWord(f);
        i = n;
      } else {
        put(line.slice(i + 1, end), true);
        i = end + 1;
      }
    } else if (c === '"') {
      put("", true);
      const parts = partsOf(f);
      push("quotes", i, true, i + 1).parts = parts;
    } else if (c === "$") readDollar(false);
    else if (c === "`") readBackticks(false);
    else return false;
    return true;
  };

  const readInBraces = (f: Frame, c: string): void => {
    if (c === "}") closeBraces(f);
    else if (c === "'" && f.quoted && f.operator !== "other" && dialect.name !== "bash 3") {
      put(c, true);
      i++;
    } else if (!readPart(f, c)) {
      put(c, f.quoted);
      i++;
    }
  };

  const readInSubscript = (f: Frame, c: string): void => {
    if (readPart(f, c)) return;
    f.caseWords += c === "[" ? 1 : c === "]" ? -1 : 0;
    i++;
    if (f.caseWords === 0) frames.pop();
  };

  /** `name=` so far: a value follows. */
  const startsValue = (word: ShellWord): void => {
    const [, name, plus] =
      /^([A-Za-z_][A-Za-z0-9_]*)(?:\[\])?(\+)?=$/.exec(plain(word) ?? "") ?? [];
    if (name === undefined || word.assigns !== undefined) return;
    word.assigns = { name, append: plus !== undefined, from: 1 };
    word.parts.push({ text: "", quoted: false });
  };

  const readOpen = (f: Frame): void => {
    const word = f.word;
    if (dialect.bash && word !== undefined) startsValue(word);
    if (dialect.bash && word?.assigns !== undefined && plainValue(word) === "") {
      frames.push(frame("array", i, false, f.list, f));
      i++;
      return;
    }
    const inPattern = f.parens[f.parens.length - 1] === "pattern";
    if (inPattern && word === undefined && f.tokens.length === 0) {
      f.ends = false;
      i++;
      return;
    }
    const at = f.tokens.length;
    const starts = word === undefined && (f.starts.includes(at) || f.maybe === at);
    // `if(` and the like: the word ends at the `(`, and a command starts.
    const opens =
      word !== undefined &&
      (f.starts.includes(at) || f.maybe === at) &&
      OPENS_COMMAND.has(plain(word) ?? "");
    const end = dialect.bash && starts ? arithmeticEnd(i) : undefined;
    if (at > 0 || word !== undefined) {
      const name = word ?? f.tokens[at - 1];
      const defines = line.charAt(afterBlanks(i + 1)) === ")" && name?.redirect === false;
      if (defines) {
        read.functions.push(plain(name) ?? "");
        f.list.repeats = true;
      }
      // `a=(b)` and `x (b)`: a shell with no lists reads no further, nor runs that one.
      if (!defines && !starts && !opens && !dialect.bash) {
        f.word = undefined;
        f.tokens = [];
        stopped = true;
        return;
      }
      endCommand(f, defines);
    }
    if (end !== undefined) {
      push("arithmetic", i, true, i + 2).end = end;
      return;
    }
    f.parens.push("(");
    i++;
  };

  const readClose = (f: Frame): void => {
    const last = f.parens.length - 1;
    endCommand(f);
    if (f.parens[last] === "(") f.parens.pop();
    else if (f.parens[last] === "pattern") f.parens[last] = "clause";
    else if (f.depth > 0) {
      closeCommands(f);
      return;
    }
    i++;
  };

  const readInArray = (f: Frame, c: string): void => {
    if (isBlank(c) || c === "\n") endWord(f);
    else if (c === "#" && f.word === undefined) {
      const nl = line.indexOf("\n", i);
      i = (nl === -1 ? n : nl) - 1;
    } else if (c === ")") {
      endWord(f);
      frames.pop();
      const word = top().word as ShellWord;
      word.elements = f.tokens.filter((t): t is ShellWord => !t.redirect);
      word.parts.push({ text: line.slice(f.open, i + 1), quoted: false, run: "an array" });
    } else if ((c === "<" || c === ">") && line.charAt(joined(i + 1)) === "(") {
      readRedirect(f);
      return;
    } else if (readPart(f, c)) return;
    else put(c, false);
    i++;
  };

  const readInCommands = (f: Frame, c: string): void => {
    if (isBlank(c)) {
      endWord(f);
      i++;
      return;
    }
    if (f.test && (c === "\n" || "&|()<>".includes(c))) {
      if ((c === "<" || c === ">") && line.charAt(joined(i + 1)) === "(") readRedirect(f);
      else {
        endWord(f);
        i++;
      }
      return;
    }
    const next = joined(i + 1);
    const then = line.charAt(next);
    const last = f.parens.length - 1;
    switch (c) {
      case "\n":
        endCommand(f);
        i++;
        readDocuments(f);
        return;
      case ";":
        endCommand(f);
        i++;
        if (then !== ";" && then !== "&") return;
        i = then === ";" && line.charAt(joined(next + 1)) === "&" ? joined(next + 1) + 1 : next + 1;
        if (f.parens[last] === "clause") {
          f.parens[last] = "pattern";
          f.ends = true;
        }
        return;
      case "&":
        if (then === ">" && dialect.both.length > 0) readRedirect(f);
        else {
          endCommand(f);
          i = then === "&" ? next + 1 : i + 1;
        }
        return;
      case "|":
        endCommand(f);
        if (then !== "|" && f.parens[last] !== "pattern") read.piped = true;
        i = then === "|" || then === "&" ? next + 1 : i + 1;
        return;
      case "(":
        readOpen(f);
        return;
      case ")":
        readClose(f);
        return;
      case "<":
      case ">":
        readRedirect(f);
        return;
      case "#":
        if (f.word !== undefined) break;
        // A comment, at the start of a word, runs to the end of the line.
        {
          const nl = line.indexOf("\n", i);
          work.steps += (nl === -1 ? n : nl) - i;
          i = nl === -1 ? n : nl;
        }
        return;
      case "=":
      case "[": {
        if (f.redirect !== undefined || !f.assigns || f.word?.assigns !== undefined) break;
        const text = plain(f.word) ?? "";
        if (c === "[") {
          if (!dialect.bash || !NAME.test(text)) break;
          // Up to its `]`, whatever it holds.
          put("[]", false);
          push("subscript", i, false, i + 1).caseWords = 1;
          return;
        }
        if (f.word === undefined) break;
        put(c, false);
        startsValue(f.word);
        i++;
        return;
      }
      default:
        if (readPart(f, c)) return;
    }
    const run = /[^ \t\n\\'"`$;&|()<>#=[]+/y;
    run.lastIndex = i;
    const text = run.exec(line)?.[0] ?? c;
    put(text, false);
    work.steps += text.length;
    i += text.length;
  };

  while (i < n && !stopped) {
    work.steps++;
    const f = top();
    const c = line.charAt(i);
    if (c === "\\" && line.charAt(i + 1) === "\n") i += 2;
    else if (f.kind === "commands") readInCommands(f, c);
    else if (f.kind === "array") readInArray(f, c);
    else if (f.kind === "braces") readInBraces(f, c);
    else if (f.kind === "subscript") readInSubscript(f, c);
    else readInQuotes(f, c);
  }
  // Something is not closed, and no shell runs past it: what follows the
  // first such opener is read again without it.
  const open = stopped ? undefined : frames.find((f) => f.kind !== "commands" && f.kind !== "text");
  if (open !== undefined && line.slice(open.open + 1).trim() !== "") {
    again(
      { line: line.slice(open.open + 1), as: "commands", inline: true, unclosed: true },
      open.list,
    );
  }
  while (frames.length > 0) {
    const f = frames.pop() as Frame;
    if (!stopped) i = open !== undefined && f === open.home ? open.open + 1 : n;
    if (f.kind === "commands") endCommand(f);
  }
  return read;
}

/**
 * A `~`, `~+` or `~-` that starts a word, or a value, and ends at a `/` or
 * with it: the text of HOME, PWD or OLDPWD, put in as one word.
 */
function expandTilde(parts: WordPart[], from = 0): void {
  const first = parts[from];
  if (!first || first.quoted || first.name !== undefined || first.run !== undefined) return;
  const [, before = "", sign, end] =
    /^((?:[A-Za-z_][A-Za-z0-9_]*\+?=)?)~([-+]?)(\/|$)/.exec(first.text) ?? [];
  if (sign === undefined || (end === "" && parts.length > from + 1)) return;
  const at = before.length + 1 + sign.length;
  parts.splice(
    from,
    1,
    ...(before === "" ? [] : [{ text: before, quoted: false }]),
    { text: `~${sign}`, quoted: true, name: TILDE[sign] as string },
    ...(end === "" ? [] : [{ text: first.text.slice(at), quoted: false }]),
  );
}
const TILDE: Readonly<Record<string, string>> = { "": "HOME", "+": "PWD", "-": "OLDPWD" };

/** Does a line end in an unescaped backslash, and so go on in the next one? */
function continues(text: string): boolean {
  let from = text.length;
  while (from > 0 && text.charAt(from - 1) === "\\") from--;
  return (text.length - from) % 2 === 1;
}

/** The text of an assignment's value so far, when nothing in it is quoted or expanded. */
function plainValue(word: ShellWord): string | undefined {
  const parts = word.parts.slice(word.assigns?.from ?? 0);
  return parts.every((p) => !p.quoted && !p.name && !p.run)
    ? parts.map((p) => p.text).join("")
    : undefined;
}

const ANSI_LETTERS: Readonly<Record<string, number>> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  "\\": 92,
  "'": 39,
  '"': 34,
};

/** The text of a `$'…'` string: its escapes are bytes, put together as UTF-8. */
export function decodeAnsiC(text: string, as: "bash" | "bash 3" | "ash"): string {
  if (!text.includes("\\")) return text;
  const bytes: number[] = [];
  const write = (s: string): void => {
    for (const b of new TextEncoder().encode(s)) bytes.push(b);
  };
  const escapes =
    /\\(?:([0-7]{1,3})|x\{([0-9A-Fa-f]*)\}?|x([0-9A-Fa-f]{1,2})|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8})|c(\\\\|[\s\S])|([\s\S]))/g;
  let from = 0;
  for (const m of text.matchAll(escapes)) {
    const [whole, octal, braced, hex, u, U, control, letter] = m;
    let end = (m.index as number) + whole.length;
    write(text.slice(from, m.index));
    let byte: number | undefined;
    if (octal !== undefined) {
      byte = Number.parseInt(octal, 8);
      if (byte > 0xff && as === "ash") {
        byte = Number.parseInt(octal.slice(0, 2), 8);
      }
    } else if (hex !== undefined) byte = Number.parseInt(hex, 16);
    else if (braced !== undefined && as !== "ash")
      byte = Number.parseInt(braced.slice(-2) || "0", 16);
    else if ((u ?? U) !== undefined && as === "bash") {
      const point = Number.parseInt((u ?? U) as string, 16);
      if (point === 0) byte = 0;
      else if (point <= 0x10ffff) write(String.fromCodePoint(point));
    } else if (control !== undefined && as !== "ash") {
      byte = control.charCodeAt(0) & 0x1f;
      if (as === "bash 3" && control.length > 1) end--;
    } else if (letter !== undefined && ANSI_LETTERS[letter] !== undefined) {
      byte = ANSI_LETTERS[letter];
    } else if (as !== "ash" && (letter === "e" || letter === "E")) byte = 27;
    else if (as !== "ash" && letter === "?") byte = 63;
    else write(whole);
    if (byte !== undefined) {
      // A NUL ends the string in bash; ash leaves it out.
      if ((byte & 0xff) !== 0) bytes.push(byte & 0xff);
      else if (as !== "ash") return new TextDecoder().decode(new Uint8Array(bytes));
    }
    from = end;
  }
  write(text.slice(from));
  return new TextDecoder().decode(new Uint8Array(bytes));
}
