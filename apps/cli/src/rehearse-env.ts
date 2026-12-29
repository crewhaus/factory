/**
 * What a harness's environment files may give a variable.
 *
 * CrewHaus reads such a file one way, Bun reads it wider when a program starts in its folder
 * (a quote that closes lines later, a value in backticks, a comment after a quote, `$NAME`),
 * and a shell wider still. Two questions are asked here, and each is wrong in its own way:
 *
 * | Asked | Answered |
 * |---|---|
 * | what may be a secret ({@link settingsIn}, {@link readingsOf}) | every reading one of the three may give it, up to a limit on the work: one too many only takes more out of a text |
 * | which folder a variable names ({@link foldersNamed}) | only a plain setting: one on a line, its value one word or wholly in quotes, its variables set beside it or in the environment. Any other line that may give the variable a value is named, and nothing is guessed |
 *
 * What one of these files makes a shell do elsewhere (`source`, `eval`) is not followed.
 *
 * Pure.
 */

/** A setting as a file has it: what stands after its sign, a quoted text over all its lines. */
export type Setting = { readonly name: string; readonly value: string };

/** Where a line ends for any of them. */
export const LINE_END = /\r\n|\r|\n/;

const SETTING = /^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*([=:])\s*(.*)$/;
/** What may stand after a quote that closes. */
const AFTER_QUOTE = /^\s*(?:[#;].*)?$/;

/** The quotes a value may stand in, each with the pattern that finds it. */
const QUOTES = [/"/g, /'/g, /`/g] as const;
const quoteOf = (value: string): string | undefined => /^["'`]/.exec(value)?.[0];

/** The most places of one value a quote is tried as its end, and the most a text of lines joins. */
const ENDS_MAX = 16;
const JOINED_MAX_CHARS = 1024 * 1024;

/** For each quote, the next line at or after one that may close it. */
type Closing = ReadonlyMap<string, readonly number[]>;

function closingOf(lines: readonly string[]): Closing {
  return new Map(
    QUOTES.map(({ source: quote }) => {
      const next: number[] = new Array(lines.length + 1).fill(lines.length);
      for (let at = lines.length - 1; at >= 0; at -= 1) {
        const line = lines[at] as string;
        const closes = line.includes(quote) && quotedIn(`${quote}${line}`).length > 0;
        next[at] = closes ? at : (next[at + 1] as number);
      }
      return [quote, next] as const;
    }),
  );
}

/**
 * Every setting of a text, a repeated name included: each line's own, and each that stands
 * further on in one (`export A=1 B=2`, `A=1; B=2`, `{"A": "1"}`).
 */
export function settingsIn(text: string): readonly Setting[] {
  const lines = text.split(LINE_END);
  const closing = closingOf(lines);
  let left = JOINED_MAX_CHARS;
  /** The value of line `at` up to where its quote closes, when that is in a later line. */
  const quotedFrom = (value: string, at: number): string | undefined => {
    const quote = quoteOf(value);
    if (quote === undefined || left <= 0 || quotedIn(value).length > 0) return undefined;
    const end = closing.get(quote)?.[at + 1] ?? lines.length;
    if (end >= lines.length) return undefined;
    const joined = [value];
    for (let i = at + 1; i <= end && left > 0; i += 1) {
      joined.push(lines[i] as string);
      left -= (lines[i] as string).length + 1;
    }
    return left > 0 ? joined.join("\n") : undefined;
  };
  return lines.flatMap((line, i): Setting[] => {
    const [, name, sign, value = ""] = SETTING.exec(line) ?? [];
    if (name === undefined) return furtherIn(line);
    // After a `:` with nothing behind it Bun goes on to the next line.
    const next = value === "" && sign === ":" ? (lines[i + 1]?.trim() ?? "") : "";
    const own = [value, next, quotedFrom(value, i), quotedFrom(next, i + 1)]
      .filter((given): given is string => given !== undefined && given !== "")
      .map((given) => ({ name, value: given }));
    return [...own, ...furtherIn(line)];
  });
}

/** A name with its sign and the value behind it, as one word has them. */
const IN_A_WORD = /^["'`]?([A-Za-z_][\w.-]*)["'`]?[=:](?!\/\/)(.*)$/s;

/** The settings of a line by its words, one for each word that has a sign or follows one. */
function furtherIn(line: string): Setting[] {
  const found: Setting[] = [];
  for (const words of [line.split(/\s+/), line.split(/[\s;,&|(){}[\]]+/)]) {
    words.forEach((word, i) => {
      const [, name, value = ""] = IN_A_WORD.exec(word) ?? [];
      const given = value === "" ? words[i + 1] : value;
      if (name !== undefined && given) found.push({ name, value: given });
    });
  }
  return found;
}

/** The texts a quote that opens a value may hold: up to each place it may close. */
function quotedIn(value: string): readonly string[] {
  const quote = quoteOf(value);
  const pattern = QUOTES.find(({ source }) => source === quote);
  if (pattern === undefined) return [];
  const texts: string[] = [];
  for (const { index } of value.matchAll(pattern)) {
    if (index === 0 || !AFTER_QUOTE.test(value.slice(index + 1))) continue;
    texts.push(value.slice(1, index));
    if (texts.length === ENDS_MAX) break;
  }
  return texts;
}

/**
 * Each way one value may read: as written, up to a comment, without its quotes, with the line
 * ends that are written out in it, and as a shell joins its parts.
 */
export function readingsOf(value: string): readonly string[] {
  const whole = value.trim();
  const cut = [whole, whole.replace(/\s[;#].*$/s, ""), whole.replace(/#.*$/s, "")];
  const bare = [...cut, ...quotedIn(whole)].flatMap((form) => {
    const text = form.trim();
    return [text, text.replace(/^(["'`])(.*)\1$/s, "$2")];
  });
  const read = [...new Set(bare)].flatMap((text) => [
    text,
    text.replaceAll("\\n", "\n").trim(),
    text.replace(/\\(.)/gs, "$1"),
    text.replace(/\\(.)|["'`]/gs, "$1"),
  ]);
  return [...new Set(read)];
}

/**
 * `$NAME`, `${NAME}`, `${NAME:-otherwise}`, a `${` that names something and goes on in another
 * way, and any other `$`; `\$` is a plain one. A name may begin with a digit: Bun takes all of
 * it, and a shell the digit alone.
 */
const REFERENCE = /\\\$|\$(?:(\w+)|\{(\w*)(?:(\})|(:?[-=])([^}]*)(\}?))?)|\$/g;
/** The most readings one value may have, how long each may be, and how many variables it names. */
const READINGS_MAX = 64;
const READING_MAX_CHARS = 64 * 1024;
const REFERENCES_MAX = 100;

export type Expanded = { readonly texts: readonly string[]; readonly open?: string };

/**
 * Replaces every variable in a value, once for each value the variable may have. `open` is
 * what is left: a `$` that cannot be told, a variable that is not set, or more or longer
 * readings than are looked at. It names the variable and holds none of the value. One that
 * names itself stands for what `envOf` gives, or for what it says otherwise. `valuesOf`
 * answers nothing for one that is not set, and `undefined` for one it cannot tell. Each
 * variable is looked up once, however many values name it.
 */
export function expanderOf(
  valuesOf: (name: string) => readonly string[] | undefined,
  envOf: (name: string) => string | undefined = () => undefined,
): (value: string) => Expanded {
  const known = new Map<string, Expanded>();
  /** The variables that are looked up now, the one asked last at the end. */
  const asked: string[] = [];
  /** All a variable may be: its own values expanded, and as written, since Bun goes once. */
  const lookUp = (name: string): Expanded => {
    const before = known.get(name);
    if (before !== undefined) return before;
    // While it is looked up it stands for nothing, so one that leads back to itself ends.
    const untold: Expanded = { texts: [], open: `$${name}` };
    known.set(name, untold);
    const own = valuesOf(name);
    if (own === undefined) return untold;
    asked.push(name);
    const each = own.map(expand);
    asked.pop();
    const open = each.find((one) => one.open !== undefined)?.open;
    const texts = [...new Set([...own, ...each.flatMap((one) => one.texts)])].slice(
      0,
      READINGS_MAX + 1,
    );
    const answer = open === undefined ? { texts } : { texts, open };
    known.set(name, answer);
    return answer;
  };
  /** What one `$` may stand for. */
  const read = (found: RegExpExecArray): Expanded => {
    const [whole, plain, braced, end, sign, otherwise = "", closed] = found;
    // One that names nothing stands for itself, or for nothing.
    if (whole === "$") return { texts: ["$", ""], open: whole };
    const name = plain ?? braced;
    if (name === undefined) return { texts: ["$", whole] };
    if (name === "" && sign === undefined) return { texts: ["", whole], open: "$" };
    const itself = asked.at(-1) === name;
    const outside = itself ? envOf(name) : undefined;
    const given: Expanded = itself
      ? { texts: outside === undefined ? [] : [outside] }
      : lookUp(name);
    const texts = [...given.texts];
    if (/^\d/.test(name)) texts.push("", name.slice(1));
    if (sign !== undefined) texts.push(otherwise);
    // Bun knows no other sign than `:-`: it ends the name there and takes the rest as it stands.
    if (sign !== undefined && sign !== ":-") {
      texts.push(...["", ...given.texts].map((text) => `${text}${sign}${otherwise}${closed}`));
    }
    const isTold =
      plain !== undefined || end !== undefined || (sign?.endsWith("-") === true && closed === "}");
    const open =
      given.open ??
      (texts.length === 0 || !isTold || /^\d/.test(name) || otherwise.includes("$")
        ? whole
        : undefined);
    return { texts: texts.length === 0 ? [""] : texts, ...(open !== undefined ? { open } : {}) };
  };
  const expand = (value: string): Expanded => {
    const found = [...value.matchAll(REFERENCE)] as RegExpExecArray[];
    if (found.length > REFERENCES_MAX) return { texts: [value], open: "$" };
    let texts: readonly string[] = [""];
    let open: string | undefined;
    let from = 0;
    for (const at of found) {
      const one = read(at);
      open ??= one.open;
      const between = value.slice(from, at.index);
      const all = texts.flatMap((text) => one.texts.map((next) => `${text}${between}${next}`));
      texts = all.filter((text) => text.length <= READING_MAX_CHARS).slice(0, READINGS_MAX);
      if (texts.length < all.length) open ??= at[0];
      from = at.index + at[0].length;
    }
    const rest = value.slice(from);
    return {
      texts: texts.map((text) => `${text}${rest}`),
      ...(open !== undefined ? { open } : {}),
    };
  };
  return expand;
}

/** Every value a variable has in these settings or in `env`, in each of its readings. */
export function valuesFrom(
  settings: readonly Setting[],
  env: Readonly<Record<string, string | undefined>>,
): (name: string) => readonly string[] {
  const known = new Map<string, Set<string>>();
  const add = (name: string, values: readonly string[]) => {
    const held = known.get(name) ?? new Set();
    for (const value of values) held.add(value);
    known.set(name, held);
  };
  // The environment's first: it is what a program has when more are given than are looked at.
  for (const [name, value] of Object.entries(env)) if (value !== undefined) add(name, [value]);
  for (const { name, value } of settings) add(name, readingsOf(value));
  return (name) => [...(known.get(name) ?? [])];
}

// ---------------------------------------------------------------------------
// Folders
// ---------------------------------------------------------------------------

/** A line, trimmed, that is one setting and nothing else, perhaps with a comment behind it. */
const PLAIN_LINE = /^(?:export\s+)?([A-Za-z_]\w*)\s*[=:]\s*(.*)$/;
const COMMENT = /^(?:#|$)/;
/** A line that sets nothing: it hands variables on, or drops them. */
const NAMES_ALONE = /^(?:export|unset)(?:\s+[A-Za-z_]\w*)*\s*(?:#.*)?$/;
/** A `${…}` with nothing in it a shell reads as more than a name and a text. */
const PLAIN_REFERENCE = /\$\{\w+(?::?-[^}"'`$\\;&|()<>{]*)?\}/g;

/**
 * The value of a plain setting without its comment and its quotes, in each way that reads, or
 * `undefined` when it is not plain: more than one word, or a quoted part with more behind it.
 */
function plainValue(given: string): readonly string[] | undefined {
  const quote = quoteOf(given);
  if (quote === undefined) {
    const text = given.replace(/(?:^|\s)#.*$/s, "").trimEnd();
    const rest = text.replace(PLAIN_REFERENCE, "");
    if (/[\s"'`;&|()<>{}*?[\]]|\\$|\\\\\$/.test(rest)) return undefined;
    // Bun ends a value at any `#`.
    return [text, text.replace(/#.*$/s, "")];
  }
  let end = 1;
  while (end < given.length && given[end] !== quote) end += given[end] === "\\" ? 2 : 1;
  const text = given.slice(1, end);
  if (end >= given.length || !/^(?:\s+#.*)?$/.test(given.slice(end + 1))) return undefined;
  return quote === '"' && /`|\\\\\$/.test(text) ? undefined : [text];
}

/** A plain setting's value in each way it reads, before its variables are replaced. */
const formsOfPlain = (texts: readonly string[]): readonly string[] => [
  ...new Set(
    texts.flatMap((text) => [
      text,
      text.replaceAll("\\n", "\n"),
      text.replace(/\\(?!\$)(.)/gs, "$1"),
    ]),
  ),
];

type PlainSetting = Setting & { readonly forms: readonly string[] };

/** What a file says of its variables, for a reader that guesses nothing. */
type Told = {
  readonly settings: readonly PlainSetting[];
  /** Every variable a line may set that is no plain setting, with the first such line. */
  readonly unclear: ReadonlyMap<string, number>;
  /** Every variable a value names before the file sets it: a shell then has none. */
  readonly early: ReadonlySet<string>;
  /** Every variable the file takes away: whether it is there where it is named is not told. */
  readonly dropped: ReadonlySet<string>;
};

/** A variable's name in a line, with what says that it is only read. */
const NAME = /(\$\{?)?([A-Za-z_]\w*)(\s*:?=)?/g;

function toldIn(text: string): Told {
  const settings: PlainSetting[] = [];
  const unclear = new Map<string, number>();
  const early = new Set<string>();
  const dropped = new Set<string>();
  const used = new Set<string>();
  const doubt = (name: string, line: number): void => {
    if (!unclear.has(name)) unclear.set(name, line);
  };
  // Whether a quote may be open that closes in a later line: a `#` then begins no comment.
  let isOpen = false;
  text.split(LINE_END).forEach((given, i) => {
    const line = given.trim();
    if (COMMENT.test(line) && !isOpen) return;
    if (NAMES_ALONE.test(line)) {
      if (line.startsWith("unset")) {
        for (const [, , name = ""] of line.matchAll(NAME)) dropped.add(name);
      }
      return;
    }
    const [, name, value = ""] = PLAIN_LINE.exec(line) ?? [];
    const texts = name === undefined ? undefined : plainValue(value);
    // Bun goes on to the next line after a `:` with nothing behind it.
    const goesOn = value === "" && line.endsWith(":");
    const isPlain = name !== undefined && texts !== undefined && !goesOn;
    if (isPlain && used.has(name)) early.add(name);
    for (const [, sign, other = "", sets] of line.matchAll(NAME)) {
      if (sign === undefined ? !isPlain : sign === "${" && sets !== undefined) doubt(other, i + 1);
      if (sign !== undefined) used.add(other);
    }
    if (!isPlain) {
      if ((line.match(/["'`]/g)?.length ?? 0) % 2 === 1) isOpen = !isOpen;
      return;
    }
    settings.push({ name, value, forms: formsOfPlain(texts) });
  });
  return { settings, unclear, early, dropped };
}

/** One of a harness's environment files. `spare`: one no program reads, a template for others. */
export type EnvText = { readonly path: string; readonly text: string; readonly spare?: boolean };

/** What one of the variables names, or why it cannot be told. A `spare` file's never ends it. */
export type NamedFolder = {
  readonly name: string;
  readonly path: string;
  readonly spare: boolean;
} & ({ readonly value: string } | { readonly line: number } | { readonly open: string });

/**
 * What the variables of `names` are in these files: each value a plain setting gives one, with
 * its variables replaced by all they may be, or where one may be set in a way that is not told.
 *
 * First consumer: the folders a rehearsal's copy leaves out.
 */
export function foldersNamed(
  files: readonly EnvText[],
  names: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): readonly NamedFolder[] {
  const read = files.map(({ path, text, spare = false }) => ({ path, spare, ...toldIn(text) }));
  const loaded = read.filter(({ spare }) => !spare);
  const unclear = new Set(loaded.flatMap((file) => [...file.unclear.keys()]));
  const anywhere = new Map<string, Set<string>>();
  for (const { settings } of loaded) {
    for (const { name, forms } of settings) {
      const held = anywhere.get(name) ?? new Set();
      for (const form of forms) held.add(form);
      anywhere.set(name, held);
    }
  }
  const home = env["HOME"] ?? env["USERPROFILE"];
  return read.flatMap(({ path, spare, settings, unclear: own, early, dropped }): NamedFolder[] => {
    const at = { path, spare };
    const doubts = names.flatMap((name) => {
      const line = own.get(name);
      return line === undefined ? [] : [{ ...at, name, line }];
    });
    const asked = settings.filter(({ name }) => names.includes(name));
    if (asked.length === 0) return doubts;
    const here = new Map<string, string[]>();
    for (const { name, forms } of settings) {
      const held = here.get(name) ?? [];
      held.push(...forms);
      here.set(name, held);
    }
    /** All a variable may be here; one that only another file sets may be missing. */
    const valuesOf = (name: string): readonly string[] | undefined => {
      const outside = env[name];
      if (unclear.has(name) || own.has(name) || dropped.has(name)) return undefined;
      if (outside === undefined && !here.has(name)) return anywhere.has(name) ? undefined : [];
      return [
        ...new Set([
          ...(here.get(name) ?? []),
          ...(anywhere.get(name) ?? []),
          ...(outside === undefined ? (early.has(name) ? [""] : []) : [outside]),
        ]),
      ];
    };
    const expand = expanderOf(valuesOf, (name) => env[name]);
    const told = asked.flatMap(({ name, value, forms }): NamedFolder[] => {
      const found: NamedFolder[] = [{ ...at, name, value }];
      for (const form of forms) {
        found.push({ ...at, name, value: form });
        const { texts, open } = expand(form);
        if (open !== undefined) found.push({ ...at, name, open });
        else found.push(...texts.map((text) => ({ ...at, name, value: text })));
      }
      // A shell reads a `~` as the home folder, at the start and after a `:`.
      return found.flatMap((one): NamedFolder[] => {
        if (!("value" in one) || !/(?:^|:)~/.test(one.value)) return [one];
        if (home === undefined || /(?:^|:)~[^\\/:]/.test(one.value))
          return [one, { ...at, name, open: "~" }];
        return [
          one,
          { ...one, value: one.value.replace(/(^|:)~/g, (_, before) => `${before}${home}`) },
        ];
      });
    });
    return [...doubts, ...told];
  });
}
