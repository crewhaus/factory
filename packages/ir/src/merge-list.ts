/**
 * A rule merges a pull request on its own only when every file it adds, changes, renames or
 * removes is covered by the list its owner wrote in `may_change`. Anything else waits for a
 * person. Home reads what changed from git, at the exact commits it would merge, and puts the
 * code host's own list of files to the same question. It never opens a check's script or a
 * runner's settings to guess which files matter. Some files wait whatever the list says: files
 * named like tests, symbolic links and submodules, `.github/` and the other CI folders,
 * `CODEOWNERS`, git's own settings, CrewHaus's files, instructions for agents such as
 * `AGENTS.md` and `CLAUDE.md`. A file that a held-out check names by its path, with no folder, or
 * behind a command such as `$(pwd)/verify.ts` waits too, whatever the list says. A file that only
 * shares its name with one it names in another folder, or behind a variable such as
 * `$DIR/verify.ts`, waits until the list spells that name. A file at the top of the repository
 * always waits when a held-out check uses its name. Nor does a `*` on the list ever stand for a
 * name that starts with a dot, a name that reads as a setup file, or a folder a held-out check
 * names: to include one, the owner writes that name in full. A file one of the project's own checks
 * names by its path is covered only by an entry that is its whole path.
 */

/** Why a change waits for a person, in the order one is chosen. */
export type MergeWaitReason = "unusual_file" | "protected_path" | "test_or_setup" | "not_listed";

/**
 * What kept a file an entry would cover: it reads as a test, a held-out check names it, one of
 * the project's own checks names it, or a `*` leaves its name out.
 */
export type MergeWaitCause = "test" | "check" | "own-check" | "name";

/** A changed file: its modes as git prints them, and whether git could not count its lines. */
export type MergeFile = {
  readonly path: string;
  readonly before?: string;
  readonly after?: string;
  readonly uncounted?: boolean;
};

type Checks = readonly (readonly string[])[];

/** What a change is judged by: the owner's two lists, and the checks that run on it. */
export type MergeList = {
  readonly mayChange: readonly string[];
  /** Added to {@link BUILTIN_PROTECTED_PATHS}, which always count. */
  readonly protectedPaths: readonly string[];
  /** The project's own checks. */
  readonly checks: Checks;
  readonly heldOutChecks: Checks;
};

/** Why a change waits, and each file that does. */
export type MergeWait = {
  readonly reason: MergeWaitReason;
  readonly files: readonly {
    readonly path: string;
    readonly reason: MergeWaitReason;
    readonly cause?: MergeWaitCause;
  }[];
};

/**
 * The files and folders that wait for a person whatever a spec or a rule says: CI definitions,
 * ownership files, git's own settings, CrewHaus's files and instructions for agents such as
 * `AGENTS.md` and `CLAUDE.md`, each with everything below it, in any spelling
 * {@link foldProtectedPath} joins. The compiler writes them first into a ceiling's
 * `protectedPaths`, and {@link mergeWaits} adds them itself, so a record that lists fewer never
 * narrows them.
 */
export const BUILTIN_PROTECTED_PATHS: readonly string[] = Object.freeze([
  ".github/**",
  ".gitlab/**",
  ".gitlab-ci.yml",
  ".circleci/**",
  ".buildkite/**",
  "**/CODEOWNERS",
  "**/.gitattributes",
  "**/.gitmodules",
  "**/crewhaus.yaml",
  "**/crewhaus.yml",
  "**/.crewhaus/**",
  "skills/**",
  "**/AGENTS.md",
  "**/AGENTS.override.md",
  "**/AGENT.md",
  "**/CLAUDE.md",
  "**/CLAUDE.local.md",
  "**/CODE-COMPANION.md",
  "**/LESSONS.md",
  "**/GEMINI.md",
  "**/SKILL.md",
  "**/.claude/**",
  "**/.cursor/**",
  "**/graders.yaml",
  "**/eval/dataset.jsonl",
  "**/eval/sentinel.jsonl",
  "**/eval/sentinel-baseline/**",
]);

/**
 * The fold a case-insensitive file system applies to a name, as far as Unicode defines it:
 * compatibility forms composed (NFKC), then lower, upper and lower case again (so `ſ`, `ı`,
 * `ß` and the Kelvin sign land on `s`, `i`, `ss` and `k`), every final sigma written `σ`, and
 * the result composed (NFC). Two spellings such a file system opens as one file fold to the
 * same string; a fold that joins more names than a file system does only protects more.
 */
export function foldProtectedPath(s: string): string {
  return s
    .normalize("NFKC")
    .toLowerCase()
    .toUpperCase()
    .toLowerCase()
    .replaceAll("ς", "σ")
    .normalize("NFC");
}

const setOf = (words: string): ReadonlySet<string> => new Set(words.split(" "));

/**
 * The name tables: the kinds of file, and the words and names that read as a test or as a setup
 * file. They only ever make more changes wait, and the guarantee does not rest on them being
 * complete. A new name is one line. Taking a name out of a released table widens lists that
 * owners already agreed to, so it needs their confirmation again.
 */
const PAGES = setOf("md mdx rst adoc");
const PICTURES = setOf("png jpg jpeg gif webp avif svg ico pdf woff woff2 ttf otf mp3 mp4 webm");
/** The kinds an entry of a single part may start with a `*` for: no runner loads them by itself. */
const TOP_KINDS: ReadonlySet<string> = new Set([
  ...PAGES,
  ...PICTURES,
  ...setOf("html css go c h cc cpp hpp"),
]);
const TEST_WORDS = setOf("test tests");
const TEST_FOLDERS = setOf("spec specs testdata cypress");
const SETUP_WORDS = setOf(
  "mock mocks fixture fixtures conftest testing testutil testutils testhelper testhelpers testsuite testsuites testcase testcases smoketest smoketests pytest unittest unittests doctest holdout holdouts heldout",
);
const SETUP_FOLDERS = setOf("setup scripts script ci vendor node_modules");
const SNAPSHOT_WORDS = setOf("snapshot snapshots");
const SETUP_FOLDER_WORDS: ReadonlySet<string> = new Set([
  ...SNAPSHOT_WORDS,
  ...setOf("golden goldens"),
]);
const SETUP_FILE_WORDS = setOf("setup teardown");
const SETUP_FILES = setOf(
  "bunfig.toml package.json project.json deno.json deno.jsonc composer.json biome.json biome.jsonc turbo.json nx.json cargo.toml pyproject.toml tox.toml nextest.toml pom.xml phpunit.xml package.swift mix.exs build.gradle.kts settings.gradle.kts build.rs magefile.go settings.py manage.py noxfile.py sitecustomize.py usercustomize.py gulpfile.js gruntfile.js",
);
/** What stands before a setup file's kind: `vite.config.ts`. */
const SETUP_ENDINGS = setOf("config conf workspace stories golden");
/** A folder of this name below the top holds a harness's skills. */
const SKILLS_FOLDER = "skills";

/** A name's pieces between everything that is not a letter or a digit. */
const piecesOf = (name: string): string[] =>
  name
    .normalize("NFKC")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((piece) => piece !== "");

/** A piece split again at a capital that starts a word, and at digits. */
const splitPiece = (piece: string): string[] =>
  piece
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
    .split(/[ \d]+/)
    .filter((word) => word !== "");

/** The part of a file's name after its last dot, folded; `""` when it has none. */
const kindOf = (name: string): string =>
  name.includes(".") ? foldProtectedPath(name.slice(name.lastIndexOf(".") + 1)) : "";

/** A name without its last ending; a leading dot starts no ending. */
function stemOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 1 ? name : name.slice(0, dot);
}

/** Whether a name in a check has an ending, so that it reads as a file's. */
const readsAsFile = (name: string): boolean => name.lastIndexOf(".") > 0;

const isPageKind = (kind: string): boolean => PAGES.has(kind) || PICTURES.has(kind);

/** What a folder's or a file's name reads as. `page` when the changed file is a page or a picture. */
function readName(
  name: string,
  file: boolean,
  page: boolean,
): { readonly test: boolean; readonly setup: boolean } {
  const pieces = piecesOf(name);
  const split = pieces.flatMap(splitPiece).map(foldProtectedPath);
  const words = new Set([...pieces.map(foldProtectedPath), ...split]);
  const holds = (table: ReadonlySet<string>): boolean => [...words].some((w) => table.has(w));
  if (page) {
    return file
      ? { test: false, setup: false }
      : { test: holds(TEST_WORDS), setup: holds(SNAPSHOT_WORDS) };
  }
  const folded = foldProtectedPath(name);
  const support =
    holds(SETUP_WORDS) || split.some((word, i) => word === "held" && split[i + 1] === "out");
  if (!file) {
    return {
      test: holds(TEST_WORDS) || TEST_FOLDERS.has(folded) || endsInE2e(name),
      setup: support || SETUP_FOLDERS.has(folded) || holds(SETUP_FOLDER_WORDS),
    };
  }
  const stem = stemOf(name);
  const foldedStem = foldProtectedPath(stem);
  const dotted = foldedStem.split(".");
  const second = dotted[dotted.length - 1] as string;
  const endings = folded.split(".");
  return {
    test:
      holds(TEST_WORDS) ||
      // Jest's own default: a name, or its last dotted piece, made only of these two words.
      /^(?:spec|test)+$/.test(second) ||
      (dotted.length > 1 && (second === "cy" || second.endsWith("-spec"))) ||
      foldedStem.endsWith("_spec") ||
      /[\p{Ll}\p{N}]Spec$/u.test(stem) ||
      foldedStem === "spec_helper" ||
      endsInE2e(stem),
    setup:
      support ||
      holds(SETUP_FILE_WORDS) ||
      SETUP_FILES.has(folded) ||
      // unittest and Maven run files by how their names start.
      /^test.*\.(?:py|java)$/.test(folded) ||
      /^[tj]sconfig.*\.json$/.test(folded) ||
      (endings.length > 2 && SETUP_ENDINGS.has(endings[endings.length - 2] as string)),
  };
}

/**
 * Whether a name's last piece is `e2e`, before capitals and digits split it: `web-e2e`,
 * `login.e2e` and `loginE2E` are, `e2e-encryption` is not.
 */
function endsInE2e(name: string): boolean {
  const pieces = piecesOf(name);
  const last = pieces[pieces.length - 1] ?? "";
  return foldProtectedPath(last) === "e2e" || /[\p{Ll}\p{N}]E2[Ee]$/u.test(last);
}

/** One part of an entry or a pattern: `**` is any number of folders, `*` any characters in one part. */
type Part = {
  readonly text: string;
  readonly folders: boolean;
  /** What stands between the part's `*`s; absent when it has none. */
  readonly bits?: readonly string[];
};

const partOf = (text: string): Part =>
  text === "**"
    ? { text, folders: true }
    : { text, folders: false, ...(text.includes("*") ? { bits: text.split("*") } : {}) };

const partsOf = (texts: readonly string[]): readonly Part[] => texts.map(partOf);

/** One part against one name. No regular expression is built from it. */
function partMatches(part: Part, name: string): boolean {
  const { bits } = part;
  if (bits === undefined) return part.text === name;
  const first = bits[0] as string;
  const last = bits[bits.length - 1] as string;
  const end = name.length - last.length;
  if (!name.startsWith(first) || !name.endsWith(last) || end < first.length) return false;
  let at = first.length;
  for (const bit of bits.slice(1, -1)) {
    const found = name.indexOf(bit, at);
    if (found < 0 || found + bit.length > end) return false;
    at = found + bit.length;
  }
  return true;
}

/** Whether a `*` in part `k` of an entry may stand for the path's part `i`. */
type Star = (i: number, k: number) => boolean;
const anyStar: Star = () => true;

/**
 * How much of a path an entry covers, part by part: at `n`, whether it covers exactly the path's
 * first `n` parts. The work grows with the two lengths, and one row serves the whole walk.
 */
function covers(entry: readonly Part[], path: readonly string[], star: Star): readonly boolean[] {
  const row = [true, ...path.map(() => false)];
  for (const [k, part] of entry.entries()) {
    if (part.folders) {
      for (let n = 1; n <= path.length; n += 1) {
        row[n] = row[n] === true || (row[n - 1] === true && star(n - 1, k));
      }
      continue;
    }
    for (let n = path.length; n > 0; n -= 1) {
      row[n] =
        row[n - 1] === true &&
        partMatches(part, path[n - 1] as string) &&
        (part.bits === undefined || star(n - 1, k));
    }
    row[0] = false;
  }
  return row;
}

const coversAll = (entry: readonly Part[], path: readonly string[], star: Star): boolean =>
  covers(entry, path, star)[path.length] === true;

/** A `may_change` entry, read once. */
type Entry = {
  readonly parts: readonly Part[];
  readonly kind: string;
  readonly starred: boolean;
  /** For each part, whether it reads as a setup name itself, its `*` read as an x. */
  readonly spells: readonly boolean[];
};

/** The entries that can be read; one that can't covers nothing. */
function entriesOf(mayChange: readonly string[]): readonly Entry[] {
  return mayChange.flatMap((raw) => {
    if (mayChangeProblem(raw) !== undefined) return [];
    const texts = raw.normalize("NFC").split("/");
    const last = texts.length - 1;
    const kind = kindOf(texts[last] as string);
    return {
      parts: partsOf(texts),
      kind,
      starred: raw.includes("*"),
      spells: texts.map(
        (text, k) => readName(text.replaceAll("*", "x"), k === last, isPageKind(kind)).setup,
      ),
    };
  });
}

/** A protected path, read once: what it covers, and the names that wait beside it. */
type Protected = {
  readonly parts: readonly Part[];
  readonly beside?: { readonly folder: readonly Part[]; readonly names: readonly string[] };
};

/**
 * The protected paths, the built-in ones first; `undefined` when one can't be read, which covers
 * everything. One an owner wrote also covers what sits beside it under the same name with
 * another ending: `src/billing` covers `src/billing.ts` too. A built-in one is exact.
 */
function protectedOf(own: readonly string[]): readonly Protected[] | undefined {
  const read: Protected[] = [];
  for (const entry of new Set([...BUILTIN_PROTECTED_PATHS, ...own])) {
    if (protectedPathProblem(entry) !== undefined) return undefined;
    const texts = foldProtectedPath(entry).split("/");
    while (texts[texts.length - 1] === "**") texts.pop();
    const last = texts[texts.length - 1] as string;
    const exact = BUILTIN_PROTECTED_PATHS.includes(entry) || last.includes("*");
    read.push({
      parts: partsOf(texts),
      ...(exact
        ? {}
        : { beside: { folder: partsOf(texts.slice(0, -1)), names: [last, stemOf(last)] } }),
    });
  }
  return read;
}

/** Whether a folded path is one of these, is below one, or sits beside one. */
function isProtected(paths: readonly Protected[] | undefined, folded: readonly string[]): boolean {
  if (paths === undefined) return true;
  return paths.some(({ parts, beside }) => {
    if (covers(parts, folded, anyStar).some((covered, n) => covered && n > 0)) return true;
    if (beside === undefined) return false;
    return covers(beside.folder, folded, anyStar).some((covered, n) => {
      const next = folded[n];
      if (!covered || next === undefined) return false;
      return beside.names.includes(next) || beside.names.includes(stemOf(next));
    });
  });
}

/** A name a check's words hold. */
type Named = {
  /** Its parts, folded. */
  readonly parts: readonly string[];
  /** Its parts as they were written. */
  readonly written: readonly string[];
  /** A word with no slash. */
  readonly bare: boolean;
  /** A dash led it. */
  readonly flag: boolean;
  /** What stands before it nobody can read, so its folders are looked for below any folder. */
  readonly below: boolean;
  /**
   * That is a variable: a file waits only until an entry spells it, unless this ends with the
   * file's whole path, folder and all.
   */
  readonly behind: boolean;
};

/** A check's word with a `*`, a `?`, brackets or braces, each of them read as a `*`. */
type Pattern = Named & {
  /** One word with no slash and no ending (`api-*`): read like one plain word. */
  readonly loose: boolean;
  /** The pattern and each tail of it, from the top. */
  readonly tails: readonly (readonly Part[])[];
  /** Those that can be a file's whole path: a tail that starts with a `*` is any file's. */
  readonly pathTails: readonly (readonly Part[])[];
  /** The folder its files are in, the same way. */
  readonly folderTails: readonly (readonly Part[])[];
};

/** A run of letters and digits in a check's text. */
type Piece = {
  readonly text: string;
  /**
   * It goes on a longer name: just a `-`, a `_` or a `.` stands between it and the piece, or the
   * wildcard, before it.
   */
  readonly goesOn: boolean;
};

/** The words of one check as one folded text, and its pieces. */
type Text = {
  readonly said: string;
  readonly pieces: readonly Piece[];
  /** Whether a folder's name stands in the text, kept while one change is read. */
  readonly stands: Map<string, boolean>;
};

type Words = {
  readonly names: readonly Named[];
  readonly patterns: readonly Pattern[];
  readonly texts: readonly Text[];
  /** The same with each variable as it is written: a folder may itself be called `$id`. */
  readonly written: readonly Text[];
};

/** A `?`, `[...]` or `{...}` in a check's word, until it is read as a `*`; also no name's start. */
const GROUP = "\u0001";

/** Stands for a variable in a path. */
const VARIABLE = "\u0002";
/** Stands before a slash after a command's answer, or after a variable with more in its braces. */
const UNREAD = "\u0003";
/** One of the two, and what stands after it. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: both are, and no path's.
const AFTER = /([\u0002\u0003])([^\u0002\u0003]*)/g;

/**
 * A variable in a folder's name, in any way a shell reads the same, with the slash after it when it
 * is the whole name. One with more in its braces (`${DIR:-src}`) may name a folder itself, so it is
 * not one of these.
 */
const VARIABLE_FOLDER = /\$(?:\w+|\{\w+\})["']*(?:(\/)["']*|(?=[^\s/;|&()<>=,:`]*\/))/g;

/**
 * `$DIR/a`, `${DIR}/a` and `"$DIR"/a` as one case. A variable stands for a part of a path nobody
 * can read, never for a folder of its own name.
 */
const withoutVariables = (word: string): string =>
  word.replace(VARIABLE_FOLDER, (_, slash?: string) => VARIABLE + (slash ?? ""));

/** What ends a name in a check's word. */
const SEPARATORS = /[\s"'`;|&()<>=,:${}]+/;

type Token = Pick<Named, "flag" | "below" | "behind"> & { readonly text: string };

/**
 * A word and its pieces, without a leading dash and the letter after it; an `@scope/name` also
 * without its `@`, and without its scope. A path that holds a variable is what stands before it
 * and what stands after it.
 */
function tokensOf(word: string): readonly Token[] {
  const read = withoutVariables(word).replace(/[)}`]["']*(?=\/)/g, `$&${UNREAD}`);
  const pieces = new Set([word, read, ...read.split(SEPARATORS)]);
  return [...pieces].flatMap((piece): readonly Token[] => {
    const start = piece.replace(AFTER, "");
    const flag = start.startsWith("-");
    const text = start.replace(/^--?[A-Za-z]?/, "");
    const forms = text.startsWith("@")
      ? [text, text.slice(1), text.slice(text.indexOf("/") + 1)]
      : [text];
    // What stands before a variable in a whole command line is no name.
    const isName = piece === word || !SEPARATORS.test(piece);
    return [
      ...(isName ? forms : []).map((form) => ({ text: form, flag, below: false, behind: false })),
      ...[...piece.matchAll(AFTER)].flatMap(([, mark, text = ""]) => {
        const slash = text.indexOf("/");
        const behind = mark === VARIABLE;
        return [
          // In `${ROOT}checks/run.sh`, the variable may end in a slash of its own.
          ...(slash === 0 ? [] : [{ text, flag: false, below: true, behind: false }]),
          ...(slash < 0 ? [] : [{ text: text.slice(slash), flag: false, below: true, behind }]),
        ];
      }),
    ];
  });
}

/** The parts of a path in a check: empty ones, `.` and `...` say nothing, and `..` goes up. */
function pathParts(text: string): string[] {
  const parts: string[] = [];
  for (const part of text.split("/")) {
    if (part === "" || part === "." || part === "...") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts;
}

/** A check's program with no slash: it is found on the computer, not in the repository. */
const isProgram = (word: string, k: number): boolean => k === 0 && !/[\\/]/.test(word);

/** Every name a check's words hold. No program's grammar is read: a word is a word. */
function namesIn(checks: Checks): readonly Named[] {
  const names: Named[] = [];
  const add = (written: readonly string[], rest: Omit<Named, "parts" | "written">): void => {
    names.push({ parts: written.map(foldProtectedPath), written, ...rest });
  };
  for (const argv of checks) {
    for (const [k, raw] of argv.entries()) {
      if (isProgram(raw, k)) continue;
      const word = raw.replaceAll("\\", "/");
      for (const { text, flag, below, behind } of tokensOf(word)) {
        const all = text.split("/");
        const star = all.findIndex((part) => part.includes("*"));
        const parts = pathParts((star < 0 ? all : all.slice(0, star)).join("/"));
        if (parts.length > 0) {
          add(parts, { bare: !text.includes("/"), flag, below, behind });
        }
        if (parts.length !== 1) continue;
        // A dotted name may be a module's: each leading run of two or more parts is one.
        const dots = (parts[0] as string).split(".").filter(Boolean);
        for (let n = 2; n <= dots.length; n += 1) {
          add(dots.slice(0, n), { bare: false, flag, below: false, behind });
        }
      }
    }
  }
  return names;
}

const tailsOf = (parts: readonly string[]): readonly (readonly Part[])[] =>
  parts.map((_, t) => partsOf(parts.slice(t)));

/** The folder a pattern's files are in: without its last part and the stars right before that. */
function folderOf(parts: readonly string[]): readonly string[] {
  let n = parts.length - 1;
  while (n > 0 && /^\*+$/.test(parts[n - 1] as string)) n -= 1;
  return parts.slice(0, Math.max(n, 0));
}

/** Every pattern in a check's words, after its program. */
function patternsIn(checks: Checks): readonly Pattern[] {
  const patterns = new Map<string, Pattern>();
  const add = (word: string, isWritten: boolean): void => {
    let text = word.replaceAll("\\", "/").replace(/\$\{[^{}]*\}/g, "");
    // Braces inside braces are read from the inside out.
    for (let was = ""; was !== text; ) {
      was = text;
      text = text.replace(/\{[^{}\s;]*\}|\[[^[\]\s/]*\]|\?/g, GROUP);
    }
    for (const { text: token, flag, below, behind } of tokensOf(text)) {
      if (isWritten && !token.includes("$")) continue;
      const written = pathParts(token).map((part) =>
        // biome-ignore lint/suspicious/noControlCharactersInRegex: GROUP is one, and no path's.
        part === "**" ? part : part.replace(/[*\u0001]+/g, "*"),
      );
      if (!written.some((part) => part.includes("*"))) continue;
      const parts = written.map((part) => (part === "**" ? part : foldProtectedPath(part)));
      const bare = !token.includes("/");
      const key = `${bare} ${below} ${behind} ${parts.join("/")}`;
      const tails = tailsOf(parts);
      patterns.set(key, {
        parts,
        written,
        bare,
        flag: flag && patterns.get(key)?.flag !== false,
        below,
        behind,
        loose: bare && !/\.[\p{L}\p{N}]+$/u.test(parts[0] as string),
        tails,
        pathTails: tails.filter(
          (_, t) => (t === 0 && !behind) || !/^\*+$/.test(parts[t] as string),
        ),
        folderTails: tailsOf(folderOf(parts)),
      });
    }
  };
  for (const word of checks.flatMap((argv) => argv.slice(1))) {
    add(withoutVariables(word), false);
    // A folder may itself be called `$id`.
    add(word, true);
  }
  return [...patterns.values()];
}

/** What joins two pieces into one name; a check's pattern writes the dot as `\\.`. */
const JOINS = /^(?:[-_]|\\*\.)$/;
/** The same right after a wildcard, which stands for the piece before: `*.config.ts`. */
const JOINS_WILDCARD = /[*?\]}](?:[-_]|\\*\.)$/;

/** A folded text's pieces. A variable is one that is no name's: a path ends where it stands. */
function textPieces(text: string): readonly Piece[] {
  let end = 0;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: VARIABLE is one, and no path's.
  return [...text.matchAll(/[\p{L}\p{N}]+|\u0002/gu)].map((found) => {
    const between = text.slice(end, found.index);
    const goesOn = (end > 0 && JOINS.test(between)) || JOINS_WILDCARD.test(between);
    end = found.index + found[0].length;
    return { text: found[0], goesOn };
  });
}

/** A text with each character a backslash stands before as itself: `a\ b` is `a b`. */
const unescaped = (text: string): string => text.replace(/\\([^\p{L}\p{N}])/gu, "$1");

/**
 * Each check as one text. A changed file is looked up in it by its own name, so it does not
 * matter how the words around that name are written.
 */
const textsIn = (checks: Checks): readonly Text[] =>
  checks.map((argv) => {
    const words = argv.filter((word, k) => !isProgram(word, k)).join(" ");
    const text = foldProtectedPath(words);
    return { said: unescaped(text), pieces: textPieces(text), stands: new Map() };
  });

/**
 * Whether a folded path or name stands in a text piece by piece, its ending included. It counts
 * only where a name starts: `verify-dates.ts` and `*-dates.ts` are no `dates.ts`, and `my-src/a.ts`
 * is no `src/a.ts`.
 */
function spelledIn({ pieces }: Text, name: string): boolean {
  const run = piecesOf(name);
  if (run.length === 0) return false;
  return pieces.some(
    ({ goesOn }, at) => !goesOn && run.every((piece, i) => pieces[at + i]?.text === piece),
  );
}

const ENDS_IN_WORD = /[\p{L}\p{M}\p{N}_-]\.?$/u;
const GOES_ON = /^[\\/.]?[\p{L}\p{M}\p{N}_*-]/u;

/**
 * Whether a folder's name stands in a text by itself: not inside a longer word or as a word's
 * ending, and not before `/name` or `.ending`, where the text names something else.
 */
function standsIn({ said, stands }: Text, name: string): boolean {
  const known = stands.get(name);
  if (known !== undefined) return known;
  let found = false;
  for (let at = said.indexOf(name); at >= 0 && !found; at = said.indexOf(name, at + 1)) {
    const end = at + name.length;
    if (ENDS_IN_WORD.test(said.slice(Math.max(0, at - 3), at))) continue;
    found = !GOES_ON.test(said.slice(end, end + 3));
  }
  stands.set(name, found);
  return found;
}

const wordsIn = (checks: Checks): Words => ({
  names: namesIn(checks),
  patterns: patternsIn(checks),
  texts: textsIn(checks.map((argv) => argv.map(withoutVariables))),
  written: textsIn(checks),
});

/** Whether a pattern's last part says more about a name than its ending: `*.ts` doesn't. */
const tells = (last: Part, name: string): boolean =>
  !partMatches(last, GROUP + name.slice(stemOf(name).length));

/**
 * For each part of a path, whether the path up to it is this pattern: from the top, whole or as
 * a tail of it (`$ROOT/checks/verify-*.sh`); with `anywhere`, also below any folder.
 */
function fitsAt(
  tails: readonly (readonly Part[])[],
  path: readonly string[],
  anywhere: boolean,
): readonly boolean[] {
  const whole = tails[0];
  if (whole === undefined) return [];
  // Only a name its last part matches can end it: most patterns end at none, and one that ends in
  // `**` says no name at all, only the folder its files are in.
  const last = whole[whole.length - 1] as Part;
  const ends = path.map((name) => partMatches(last, name) && tells(last, name));
  if (!ends.includes(true)) return ends;
  const rows = tails.map((tail) => covers(tail, path, anyStar));
  if (anywhere) rows.push(covers([partOf("**"), ...whole], path, anyStar));
  return ends.map((end, i) => end && rows.some((row) => row[i + 1] === true));
}

/**
 * Whether a check's name and a path end alike: one is the end of the other, and when two or more
 * parts are compared, the last one's ending is set aside (`tools/verify` and `tools/a.verify` name
 * `tools/verify.ts` and `tools/a.verify.ts`). Without `anywhere`, only when the name
 * ends with the whole path.
 */
function namesFile(name: readonly string[], path: readonly string[], anywhere: boolean): boolean {
  if (!anywhere && name.length < path.length) return false;
  const shared = Math.min(name.length, path.length);
  for (let i = 1; i <= shared; i += 1) {
    const said = name[name.length - i] as string;
    const is = path[path.length - i] as string;
    if (said === is) continue;
    if (i > 1 || shared < 2) return false;
    if (stemOf(said) !== stemOf(is) && said !== stemOf(is)) return false;
  }
  return shared > 0;
}

/**
 * Which of a path's folders the names in a held-out check are: from the top, whole or as a tail;
 * or anywhere, for a name of two or more parts, for one plain word, and behind what nobody can
 * read. A name that reads as a file names the folder it is in; any other also covers the files
 * right beside it, such as a package's own `__init__.py`.
 */
function foldersNamed(names: readonly Named[], path: readonly string[]): Set<number> {
  const found = new Set<number>();
  const folders = path.length - 1;
  const look = (want: readonly string[], anywhere: boolean, beside: boolean): void => {
    const isAt = (from: number, at: number): boolean => {
      const end = at + want.length - from;
      if (beside ? end !== folders : end > folders) return false;
      for (let i = from; i < want.length; i += 1) {
        if (want[i] !== path[at + i - from]) return false;
      }
      return true;
    };
    for (let from = 0; from < want.length; from += 1) {
      if (isAt(from, 0)) found.add(want.length - from - 1);
    }
    if (!anywhere || want.length === 0) return;
    for (let at = 1; at < folders; at += 1) if (isAt(0, at)) found.add(at + want.length - 1);
  };
  for (const { parts, bare, below } of names) {
    const isFile = readsAsFile(parts[parts.length - 1] as string);
    look(parts, bare || below || parts.length > 1, false);
    look(parts.slice(0, -1), below || parts.length > 2, !isFile);
  }
  return found;
}

/** A path another system may read as a different one, or that a person can't see as it is. */
const ODD_PATH = /[\p{C}\p{Zl}\p{Zp}\uFFFD\\:]|(?! )\p{Zs}/u;
const ODD_PART = /^$|^ |[. ]$|~\d/;

/** A file, executable or not, or none on that side. */
const isPlainMode = (mode: string | undefined): boolean =>
  mode === undefined || mode === "000000" || mode === "100644" || mode === "100755";

/** A {@link MergeList}, read once for a whole change. */
type ReadList = {
  readonly entries: readonly Entry[];
  readonly protectedPaths: readonly Protected[] | undefined;
  readonly own: Words;
  readonly held: Words;
};

/**
 * Whether a held-out check names a file for good: by its path, or with no folder; behind a variable
 * only when that ends with its whole path. A file at the top of the repository has no path but its
 * name, so each check that uses the name does.
 */
const isHeldOut = ({ names, patterns }: Words, folded: readonly string[]): boolean =>
  names.some(({ parts, behind }) => namesFile(parts, folded, !behind)) ||
  patterns.some(
    ({ loose, behind, pathTails }) =>
      !loose && fitsAt(pathTails, folded, !behind)[folded.length - 1] === true,
  );

/** What the checks say about one folded path. */
function checksOf(
  { own, held }: ReadList,
  folded: readonly string[],
): { readonly held: boolean; readonly own: boolean; readonly named: ReadonlySet<number> } {
  const last = folded.length - 1;
  const name = folded[last] as string;
  const stem = stemOf(name);
  const path = folded.join("/");
  const textsOf = (words: Words) => (path.includes("$") ? words.written : words.texts);
  const texts = textsOf(held);
  // The folders a held-out check names, and the file when its text or one plain word calls it.
  const named = foldersNamed(held.names, folded);
  for (let i = 0; i < last; i += 1) {
    if (texts.some((text) => standsIn(text, folded[i] as string))) named.add(i);
  }
  if (texts.some((text) => spelledIn(text, name))) named.add(last);
  // A name behind a variable too is this file's in any folder, and without its ending.
  if (held.names.some((n) => namesFile(n.parts, folded, true))) named.add(last);
  for (const pattern of held.patterns) {
    const files = fitsAt(pattern.tails, folded, true);
    const folders = fitsAt(pattern.folderTails, folded, true);
    for (let i = 0; i <= last; i += 1) {
      if (files[i] === true || (i < last && folders[i] === true)) named.add(i);
    }
    // A file's name it matches in another folder; a plain word's, also without its ending.
    const word = pattern.parts[pattern.parts.length - 1] as string;
    const calls = pattern.loose ? [name, stem] : readsAsFile(word) ? [name] : [];
    const part = partOf(word);
    if (tells(part, name) && calls.some((call) => partMatches(part, call))) named.add(last);
  }
  // A name alone calls it with another ending too, or with none: `./verify.js` runs `verify.ts`.
  const isCalled = ({ parts: [said = "", more] }: Named): boolean =>
    more === undefined && (said === stem || stemOf(said) === stem);
  if (held.names.some(isCalled)) named.add(last);
  return {
    held: isHeldOut(held, folded) || texts.some((text) => spelledIn(text, path)),
    own:
      own.names.some((n) => namesFile(n.parts, folded, false)) ||
      textsOf(own).some((text) => spelledIn(text, path)) ||
      own.patterns.some((p) => !p.loose && fitsAt(p.tails, folded, false)[last] === true),
    named,
  };
}

/** Why one file waits, or `undefined` when an entry covers it. */
function waitOf(
  file: MergeFile,
  list: ReadList,
): { readonly reason: MergeWaitReason; readonly cause?: MergeWaitCause } | undefined {
  const parts = file.path.normalize("NFC").split("/");
  const last = parts.length - 1;
  const kind = kindOf(parts[last] as string);
  if (
    !isPlainMode(file.before) ||
    !isPlainMode(file.after) ||
    ODD_PATH.test(file.path) ||
    parts.some((part) => ODD_PART.test(part)) ||
    (file.uncounted === true && !PICTURES.has(kind))
  ) {
    return { reason: "unusual_file" };
  }
  const folded = parts.map(foldProtectedPath);
  if (isProtected(list.protectedPaths, folded)) return { reason: "protected_path" };
  const covering = list.entries.filter(
    (entry) => entry.kind === kind && coversAll(entry.parts, parts, anyStar),
  );
  if (covering.length === 0) return { reason: "not_listed" };
  // Each name is read once, however many entries there are.
  const page = isPageKind(kind);
  const reads = parts.map((part, i) => readName(part, i === last, page));
  // A folder called spec below the top may be product code, so an entry may spell it.
  const spellable = (i: number): boolean => i > 0 && i < last && /^specs?$/.test(folded[i] ?? "");
  const wait = (cause: MergeWaitCause) => ({ reason: "test_or_setup", cause }) as const;
  if (reads.some((read, i) => read.test && !spellable(i))) return wait("test");
  const checks = checksOf(list, folded);
  if (checks.held) return wait("check");
  const leftOut = parts.map(
    (_, i) => reads[i]?.setup === true || (i < last && folded[i] === SKILLS_FOLDER),
  );
  const isCovered = covering.some((entry) => {
    if (checks.own && entry.starred) return false;
    return coversAll(entry.parts, parts, (i, k) => {
      if (parts[i]?.startsWith(".") === true || reads[i]?.test === true) return false;
      return !checks.named.has(i) && (leftOut[i] !== true || entry.spells[k] === true);
    });
  });
  if (isCovered) return undefined;
  return wait(checks.own ? "own-check" : "name");
}

const REASONS: readonly MergeWaitReason[] = [
  "unusual_file",
  "protected_path",
  "test_or_setup",
  "not_listed",
];

/**
 * Why a change waits for a person, or `undefined` when the list covers every file of it. It adds
 * the built-in protected paths itself. A change with no file is never covered, a `may_change`
 * entry that can't be read covers nothing, and a protected path that can't be read covers
 * everything.
 */
export function mergeWaits(files: readonly MergeFile[], list: MergeList): MergeWait | undefined {
  const read: ReadList = {
    entries: entriesOf(list.mayChange),
    protectedPaths: protectedOf(list.protectedPaths),
    own: wordsIn(list.checks),
    held: wordsIn(list.heldOutChecks),
  };
  const waiting = files.flatMap((file) => {
    const wait = waitOf(file, read);
    return wait === undefined ? [] : [{ path: file.path, ...wait }];
  });
  if (files.length > 0 && waiting.length === 0) return undefined;
  return {
    reason: REASONS.find((r) => waiting.some((w) => w.reason === r)) ?? "not_listed",
    files: waiting,
  };
}

/** The characters an entry of either list holds, and nothing else. */
export const MERGE_LIST_ENTRY_RE = /^[\p{L}\p{M}\p{N} ._@+()*/-]{1,200}$/u;
const ENTRY_MAX = 200;
const TOO_LONG = `an entry has at most ${ENTRY_MAX} characters.`;

const hasOddPart = (parts: readonly string[]): boolean =>
  parts.some((part) => /^$|^ |[. ]$/.test(part));
const oddPart = (said: string): string =>
  `${said} has an empty part, or a part that starts with a space or ends with a space or a dot.`;

/** What is wrong with an entry of either list. */
function entryProblem(said: string, entry: string, like: string, two: string): string | undefined {
  const parts = entry.split("/");
  if (/[{}]/.test(entry)) return `${said} has braces. Write one line for each, such as ${two}.`;
  if (/^(?:-|\.?\/)/.test(entry) || parts.includes("..") || parts.includes(".")) {
    return `${said} is not a path inside the repository. Start with a folder's name, such as "${like}".`;
  }
  if (entry !== "" && !MERGE_LIST_ENTRY_RE.test(entry)) {
    return `${said} has a character a list can't hold. Use letters, digits, spaces and . _ - @ + ( ), and write * for anything else.`;
  }
  if (parts.some((part) => part.includes("**") && part !== "**")) {
    return `${said} uses ** beside other characters. ** stands alone between slashes, such as "src/**/*.ts".`;
  }
  return undefined;
}

/** What is wrong with one `protected_paths` entry, or `undefined`. */
export function protectedPathProblem(raw: string): string | undefined {
  const entry = raw.normalize("NFC");
  if (entry.length > ENTRY_MAX) return TOO_LONG;
  const said = JSON.stringify(entry);
  const shared = entryProblem(said, entry, "src/billing", '"src/billing" and "src/payments"');
  if (shared !== undefined) return shared;
  if (entry === "") return oddPart(said);
  if (entry.endsWith("/")) {
    return `${said} ends in a slash. Leave it off: "src/billing" already covers everything below it.`;
  }
  if (/^[*/]*$/.test(entry)) return `${said} covers everything, so nothing would ever merge.`;
  return hasOddPart(entry.split("/")) ? oddPart(said) : undefined;
}

/** What is wrong with one `may_change` entry, or `undefined`. */
export function mayChangeProblem(raw: string): string | undefined {
  const entry = raw.normalize("NFC");
  if (entry.length > ENTRY_MAX) return TOO_LONG;
  const said = JSON.stringify(entry);
  const shared = entryProblem(said, entry, "src/**/*.ts", '"src/**/*.ts" and "src/**/*.tsx"');
  if (shared !== undefined) return shared;
  const parts = entry.split("/");
  const last = parts[parts.length - 1] as string;
  const ending = /\.([\p{L}\p{N}]{1,20})$/u.exec(last.slice(last.lastIndexOf("*") + 1));
  if (ending === null) {
    return `${said} doesn't end in a kind of file. Add one, such as "src/**/*.ts". A file with no ending always waits for a person.`;
  }
  if (hasOddPart(parts)) return oddPart(said);
  const kind = foldProtectedPath(ending[1] as string);
  if ((parts[0] as string).includes("*") && !(parts.length === 1 && TOP_KINDS.has(kind))) {
    return `${said} starts with *. Start with a folder's name, such as "src/**/*.ts", or name one file, such as "CHANGELOG.md".`;
  }
  return undefined;
}

/** One thing wrong with a list, at the entry it is about. */
export type MergeListProblem = {
  readonly key: "may_change" | "protected_paths";
  readonly index: number;
  readonly says: string;
};

/** The longest run of one letter among a text's runs of it. */
const longest = (runs: readonly string[] | null): number =>
  Math.max(0, ...(runs ?? []).map((run) => run.length));

/**
 * Everything wrong with a merge's two lists, for the compiler. An entry that could never apply is
 * tried on two files of its own, with each `*` read as a run of one letter longer than any such
 * run in the held-out checks, and refused when both wait. The control plane asks only whether an
 * entry can be read, so an entry that covers nothing takes no other decision away.
 */
export function mergeListProblems(list: Omit<MergeList, "checks">): readonly MergeListProblem[] {
  const problems: MergeListProblem[] = [];
  const add = (key: MergeListProblem["key"], index: number, says: string): void => {
    problems.push({ key, index, says: `permissions.delegation.merge.${key}: ${says}` });
  };
  for (const [i, entry] of list.protectedPaths.entries()) {
    const says = protectedPathProblem(entry);
    if (says !== undefined) add("protected_paths", i, says);
  }
  const protectedPaths = problems.length === 0 ? list.protectedPaths : [];
  const words = foldProtectedPath(list.heldOutChecks.flat().join(" "));
  const runs = [
    "x".repeat(1 + longest(words.match(/x+/g))),
    "q".repeat(1 + longest(words.match(/q+/g))),
  ];
  const seen = new Set<string>();
  const problemOf = (raw: string): string | undefined => {
    const says = mayChangeProblem(raw);
    if (says !== undefined) return says;
    const entry = raw.normalize("NFC");
    const said = JSON.stringify(entry);
    if (seen.has(entry)) return `${said} is listed twice.`;
    seen.add(entry);
    /** Why both of the entry's own files wait, when they do. */
    const never = (
      more: Partial<Pick<MergeList, "protectedPaths" | "heldOutChecks">>,
    ): MergeWait["files"][number] | undefined => {
      const waits = runs.map((run) => {
        const path = entry.replaceAll("**", run).replaceAll("*", run);
        const under = { mayChange: [entry], protectedPaths: [], checks: [], heldOutChecks: [] };
        return mergeWaits([{ path }], { ...under, ...more })?.files[0];
      });
      return waits.includes(undefined) ? undefined : waits[0];
    };
    const bare = never({});
    if (bare?.reason === "protected_path") {
      return `${said} always waits for a person. Take it off the list.`;
    }
    if (bare?.cause === "name") {
      return `${said} has a * in a name that starts with a dot. Write that name in full.`;
    }
    if (bare !== undefined) {
      return `${said} reads as a test by its name. A change to a test always waits for a person. Take it off the list.`;
    }
    if (never({ heldOutChecks: list.heldOutChecks }) !== undefined) {
      return `${said} is named by a held-out check, and a merge never changes what a held-out check names. Take it off the list, or move that check to repositories.<name>.checks.`;
    }
    if (never({ protectedPaths }) !== undefined) {
      return `${said} is covered by protected_paths, so it would never apply. Take it off one of the two lists.`;
    }
    return undefined;
  };
  for (const [i, entry] of list.mayChange.entries()) {
    const says = problemOf(entry);
    if (says !== undefined) add("may_change", i, says);
  }
  return problems;
}

/** What the page an owner confirms says about a list. */
export type MergeListNotes = {
  /** The entries that name setup files. */
  readonly setup: readonly string[];
  /** The files, folders and patterns a held-out check names that the list would otherwise reach. */
  readonly held: readonly string[];
  /** The names the held-out checks hold, of a folder or a file, which a `*` never stands for. */
  readonly words: readonly string[];
};

/** A `*` read as an x, and each `**` as no folder. */
const sampleOf = (parts: readonly string[]): readonly string[] =>
  parts.filter((part) => part !== "**").map((part) => part.replaceAll("*", "x"));

/** Whether a pattern's last part names files by more than their ending. */
const namesMore = (last: string): boolean => last !== "**" && !/^\*(?:\.[^.]*)?$/.test(last);

/** A space a backslash stands before, until a word is split: no entry of a list holds this one. */
const KEPT_SPACE = "\u00a0";

/**
 * The paths a check's text holds, as a page can print them; the text decides which are named. A path
 * starts after a variable: `$ROOT/checks/run.sh` is there as `checks/run.sh`.
 */
function pathsSaid(checks: Checks): readonly (readonly string[])[] {
  return checks.flat().flatMap((word) => {
    const read = withoutVariables(word).replaceAll(VARIABLE, "\n");
    const text = unescaped(read.replaceAll("\\ ", KEPT_SPACE));
    const quoted = [...text.matchAll(/(["'`])(.*?)\1/gs)].map((found) => found[2] as string);
    const plain = text.split(/[^\p{L}\p{M}\p{N}._*/\u00a0-]+/u);
    return [...quoted, ...plain].map((said) =>
      pathParts(said.replaceAll(KEPT_SPACE, " "))
        .map((part) => part.replace(/^\.{2,}|\.+$/g, ""))
        .filter((part) => part !== ""),
    );
  });
}

/**
 * What the page says about a list. `held` is shortest first, without plain words and without
 * what always waits anyway. `words` are as written, the plain words before the names a longer
 * path or a pattern ends in and the folders behind a variable, and only when an entry has a `*`:
 * without words a dash led, words with no letter, words the list spells, and names that read as a
 * test or a setup file.
 */
export function mergeListNotes(list: Omit<MergeList, "checks">): MergeListNotes {
  const entries = list.mayChange.map((entry) => {
    const texts = entry.normalize("NFC").split("/");
    return {
      entry,
      texts,
      parts: partsOf(texts.map((text) => (text === "**" ? text : foldProtectedPath(text)))),
      kind: kindOf(texts[texts.length - 1] as string),
      starred: entry.includes("*"),
    };
  });
  const setup = entries
    .filter(({ texts, kind, starred }) => {
      const page = isPageKind(kind);
      const last = texts.length - 1;
      return (
        texts.some((t, i) => readName(t.replaceAll("*", "x"), i === last, page).setup) ||
        // A single file at the top, where runners and tools look for theirs.
        (last === 0 && !starred && !page)
      );
    })
    .map(({ entry }) => entry);

  const { names, patterns, texts } = wordsIn(list.heldOutChecks);
  const paths = pathsSaid(list.heldOutChecks);
  const protectedPaths = protectedOf(list.protectedPaths);
  const held: { readonly parts: readonly string[]; readonly written: readonly string[] }[] = [];
  const note = (parts: readonly string[], written: readonly string[]): void => {
    const last = parts.length - 1;
    const alreadyWaits =
      held.some((h) => h.parts.every((part, i) => part === parts[i])) ||
      isProtected(protectedPaths, parts) ||
      parts.some(
        (p, i) => readName(p.replaceAll("*", "x"), i === last && readsAsFile(p), false).test,
      );
    if (!alreadyWaits && MERGE_LIST_ENTRY_RE.test(written.join("/"))) held.push({ parts, written });
  };
  /** What one name or pattern leaves out: its folder, or else the files it names. */
  const said = [
    ...names
      .filter((n) => !n.bare || readsAsFile(n.parts[n.parts.length - 1] as string))
      .map((n) => {
        const file = readsAsFile(n.parts[n.parts.length - 1] as string);
        return {
          ...n,
          file,
          folder: n.parts.length - (file ? 1 : 0),
          anywhere: n.parts.length === 1,
          roams: n.below || (file && n.parts.length > 2),
        };
      }),
    ...patterns
      .filter((p) => !p.loose)
      .map((p) => {
        const last = p.parts[p.parts.length - 1] as string;
        const file = namesMore(last) && readsAsFile(last);
        const folder = namesMore(last) && !file ? p.parts.length : folderOf(p.parts).length;
        return { ...p, file, folder, anywhere: p.parts.length === 1, roams: true };
      }),
  ]
    // A file's name alone behind a variable is one a `*` leaves out, not one that always waits.
    .filter(({ behind, folder }) => !behind || folder > 0);
  /** And the paths the text spells, however the words around them are written. */
  const spelledOut = paths.flatMap((written) => {
    const parts = written.map(foldProtectedPath);
    const isFile =
      parts.length > 1 &&
      readsAsFile(parts[parts.length - 1] as string) &&
      !parts.some((part) => part.includes("*")) &&
      texts.some((text) => spelledIn(text, parts.join("/")));
    return isFile ? [{ parts, written, file: true, folder: 0, anywhere: false }] : [];
  });
  const byLength = [...said, ...spelledOut].sort((a, b) => a.parts.length - b.parts.length);
  for (const { parts, written, file, folder, anywhere } of byLength) {
    const at = sampleOf(parts.slice(0, folder));
    const plain: Star = (i) => at[i]?.startsWith(".") !== true;
    const spelled: Star = (i, k) => plain(i, k) && i !== at.length - 1;
    /** Whether an entry can cover something below that folder. */
    const reaches = (entry: readonly Part[], star: Star): boolean =>
      entry.some((_, k) => k > 0 && coversAll(entry.slice(0, k), at, star));
    const isBlocked =
      at.length > 0 &&
      entries.some(
        (e) =>
          reaches(e.parts, plain) &&
          !entries.some((other) => other.kind === e.kind && reaches(other.parts, spelled)),
      );
    if (isBlocked) {
      note(parts.slice(0, folder), written.slice(0, folder));
      continue;
    }
    if (!file) continue;
    const whole = sampleOf(parts);
    const kind = kindOf(whole[whole.length - 1] as string);
    const isReached = entries.some((e) =>
      anywhere
        ? e.starred && e.kind === kind
        : coversAll(e.parts, whole, (i) => whole[i]?.startsWith(".") !== true),
    );
    if (isReached) note(parts, written);
  }

  const spells = new Set(
    entries.flatMap(({ texts }) =>
      texts.map(foldProtectedPath).flatMap((text) => [text, stemOf(text)]),
    ),
  );
  const starred = entries.filter((e) => e.starred);
  const words = new Map<string, string>();
  const more = new Map<string, string>();
  const add = (to: Map<string, string>, word: string): void => {
    const folded = foldProtectedPath(word);
    const last = folded.slice(folded.lastIndexOf("/") + 1);
    if (words.has(folded) || more.has(folded) || spells.has(last)) return;
    if (/^[.-]/.test(word) || !/\p{L}/u.test(word) || !MERGE_LIST_ENTRY_RE.test(word)) return;
    const reads = readName(word.replaceAll("*", "x"), readsAsFile(word), false);
    if (!reads.test && !reads.setup) to.set(folded, word);
  };
  // A shell's command line is no name, nor is a part of one with a blank in it.
  const lines = list.heldOutChecks.filter(([program = ""]) => /(?:^|[\\/])\w*sh$/.test(program));
  const isOfALine = (path: string): boolean =>
    /\s/.test(path) && lines.flat().some((line) => line.includes(path));
  if (starred.length > 0) {
    for (const { parts, written, bare, flag } of names) {
      if (bare && !flag && !readsAsFile(parts[0] as string)) add(words, written[0] as string);
    }
    for (const { parts, written, loose, flag } of patterns) {
      if (loose && !flag && namesMore(parts[0] as string)) add(words, written[0] as string);
    }
    const isHeld = (word: string): boolean =>
      held.some((h) => h.parts.join("/") === foldProtectedPath(word));
    // A folder that is looked for below any folder, and the name a pattern ends in.
    for (const { written, folder, roams } of said) {
      const path = written
        .slice(0, folder)
        .join("/")
        .replace(/^(?:\*+\/)+/, "");
      if (roams && !isHeld(path) && !isOfALine(path)) add(more, path);
    }
    for (const { written, loose } of patterns) {
      const last = written[written.length - 1] as string;
      if (loose || !namesMore(last) || isHeld(last)) continue;
      const kind = kindOf(last);
      if (kind.includes("*") || starred.some((e) => e.kind === kind)) add(more, last);
    }
    for (const word of paths.flat()) {
      const folded = foldProtectedPath(word);
      if (word.includes("*") || isHeld(word)) continue;
      const isNamed = readsAsFile(word)
        ? starred.some((e) => e.kind === kindOf(word)) &&
          texts.some((text) => spelledIn(text, folded))
        : texts.some((text) => standsIn(text, folded));
      if (isNamed) add(more, word);
    }
  }
  return {
    setup,
    held: held.map(({ written }) => written.join("/")),
    words: [...[...words.values()].sort(), ...[...more.values()].sort()],
  };
}
