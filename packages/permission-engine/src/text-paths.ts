/**
 * How the engine reads the input of a tool that declares no paths: every string in it, an
 * object's keys included, may name a file, and each is compared by every place it names.
 *
 * {@link inputTexts} finds the strings, {@link textPlaces} says where one of them leads, and
 * {@link textReading} keeps both for one call. What a check does with a place, and which
 * strings it takes for a sentence, belong to that check.
 *
 * Nothing here asks the disk: the runtime hands in what follows a link (`textLanding`).
 */
import { foldedName } from "@crewhaus/tool-safety/fs";
import { DRIVE_PATH, floorKey, liesUnder, pathKeys, placeKey } from "./floor-key";

/** What places a text: these of `EvaluateOptions`, where each is described. */
export type TextReadingOptions = {
  readonly workspaceRoots?: ReadonlyArray<string>;
  readonly homeRoots?: ReadonlyArray<string>;
  readonly textLanding?: (text: string) => ReadonlyArray<string> | undefined;
  readonly protectedRoots?: ReadonlyArray<string>;
  readonly protectedFiles?: ReadonlyArray<string>;
  readonly credentialRoots?: ReadonlyArray<string>;
  readonly notesKeptOut?: ReadonlyArray<string>;
};

/**
 * A string of an input: a value, a key of the input itself (`parameter`), a key of an object
 * further in, or the path a `file:` URL names. The tool's schema fixes a parameter's name;
 * the caller chooses a key further in, and it may be a file's name.
 */
export type InputText = {
  readonly text: string;
  readonly from: "parameter" | "key" | "value" | "url";
};

/**
 * How deep an input is read: the input itself is 0, and what an object or a list holds is one
 * deeper than it. No tool's own schema nests that far, and a list that holds itself ends here.
 */
export const MAX_INPUT_DEPTH = 128;

/**
 * The most keys and values read of one input, repeated ones too. A model's turn is far
 * shorter, and each of them may be a path of its own to look up.
 */
export const MAX_INPUT_ENTRIES = 2 ** 18;

/** A text that is found twice counts as the reading that takes most for a path. */
const AS_A_PATH = { parameter: 0, key: 1, value: 2, url: 3 } as const;

/**
 * Each different string in `input`, an object's keys and the paths its `file:` URLs name
 * among them, in the order they are written. A position in a list is no key. `whole` is false
 * where the input is deeper than {@link MAX_INPUT_DEPTH} or holds more than
 * {@link MAX_INPUT_ENTRIES}: the texts are then those in front of the first that is not read.
 */
export function inputTexts(input: unknown): {
  readonly texts: ReadonlyArray<InputText>;
  readonly whole: boolean;
} {
  const found = new Map<string, InputText["from"]>();
  const add = (text: string, from: InputText["from"]): void => {
    if (text === "") return;
    const known = found.get(text);
    if (known === undefined || AS_A_PATH[known] < AS_A_PATH[from]) found.set(text, from);
  };
  const read = (text: string, from: InputText["from"]): void => {
    add(text, from);
    for (const path of pathsOfFileUrl(text)) add(path, "url");
  };
  const done = (whole: boolean) => ({
    texts: [...found].map(([text, from]) => ({ text, from })),
    whole,
  });
  let entries = 0;
  /** The lists and objects the walk is in, each with the entry it comes to next. */
  const open: Array<{
    readonly held: Readonly<Record<string | number, unknown>>;
    readonly keys: ReadonlyArray<string> | undefined;
    readonly size: number;
    next: number;
  }> = [];
  const visit = (value: unknown): boolean => {
    if (++entries > MAX_INPUT_ENTRIES) return false;
    if (typeof value === "string") read(value, "value");
    if (typeof value !== "object" || value === null) return true;
    const keys = Array.isArray(value) ? undefined : Object.keys(value);
    const size = keys?.length ?? (value as ReadonlyArray<unknown>).length;
    if (size === 0) return true;
    if (open.length === MAX_INPUT_DEPTH) return false;
    open.push({ held: value as Record<string | number, unknown>, keys, size, next: 0 });
    return true;
  };
  if (!visit(input)) return done(false);
  for (let at = open.at(-1); at !== undefined; at = open.at(-1)) {
    if (at.next === at.size) {
      open.pop();
      continue;
    }
    const index = at.next++;
    const key = at.keys?.[index];
    if (key !== undefined) {
      if (++entries > MAX_INPUT_ENTRIES) return done(false);
      read(key, open.length === 1 ? "parameter" : "key");
    }
    if (!visit(at.held[key ?? index])) return done(false);
  }
  return done(true);
}

/**
 * A `file:` scheme as a URL parser finds it: in any letter case, behind spaces and control
 * characters (everything in front of `!`), and with tabs and line ends wherever they stand.
 */
const FILE_SCHEME = /^[^!-\uFFFF]*f[\t\n\r]*i[\t\n\r]*l[\t\n\r]*e[\t\n\r]*:/i;

/** A drive behind the `/` a URL puts in front of it. */
const SLASH_AND_DRIVE = /^\/[A-Za-z]:(?:[\\/]|$)/;

/**
 * The paths a `file:` URL may name, none for any other text. A URL parser folds each `..` as
 * text; a tool that takes the scheme off itself, with the host or without, leaves them to the
 * system, which follows a link first. For such a tool what follows a `?` or a `#` may be part
 * of the path. A space right after `file:` starts a sentence, unless a `..` leads out of the
 * name it starts. Where it names a computer, `//computer/...` is one more path: a system
 * that knows no computers reads that name as a directory's.
 */
function pathsOfFileUrl(text: string): ReadonlyArray<string> {
  const scheme = FILE_SCHEME.exec(text);
  if (scheme === null) return [];
  const rest = text.slice(scheme[0].length).replace(/[\t\n\r]+/g, "");
  const host = /^[\\/]{2}([^\\/]*)/.exec(rest);
  const written = [host === null ? rest : rest.slice(host[0].length)];
  if (host !== null && host[1] !== "") written.push(rest.slice(2), `//${rest.slice(2)}`);
  const paths = written.flatMap((path) => [path, path.replace(/[?#].*$/s, "")]);
  try {
    paths.push(new URL(text).pathname);
  } catch {
    // A host no parser takes: what follows the scheme is still read.
  }
  // A tool that only takes the scheme off opens a name with its escapes as they are written.
  const named = paths
    .flatMap((path) => [path, percentDecoded(path)])
    .flatMap((path) => (SLASH_AND_DRIVE.test(path) ? [path, path.slice(1)] : [path]));
  return rest.startsWith(" ") ? named.filter((path) => path.split(/[\\/]/).includes("..")) : named;
}

const UTF8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** `path` with its percent escapes read. A `%` that starts none stays as it is written. */
function percentDecoded(path: string): string {
  return path.replace(/(?:%[0-9a-f]{2})+/gi, (run) =>
    UTF8.decode(Uint8Array.from(run.slice(1).split("%"), (hex) => Number.parseInt(hex, 16))),
  );
}

/** A place a text names, and how: as it is written, joined to a directory, or where it lands. */
export type TextPlace = {
  /**
   * One of the text's {@link pathKeys}, or a {@link placeKey} where it `landed`, its names
   * folded: nothing says how the volume it lies on compares them.
   */
  readonly key: string;
  readonly how: "written" | "joined" | "landed";
};

/** Every place a text names. `anywhere`: it may open something, and where cannot be told. */
export type TextPlaces = {
  readonly places: ReadonlyArray<TextPlace>;
  readonly anywhere: boolean;
};

/** A parameter's name: nothing that a file's name shows by, such as a `.`. */
const PARAMETER_NAME = /^[\p{L}\p{N}_$-]+$/u;

/**
 * What stands between two names of a text, and the names. Nothing in it says which system reads
 * it: a `\` stands between two on Windows and is part of one on macOS and Linux, so a text that
 * starts with `~` and holds one is read both ways.
 */
const READINGS = [
  { between: /[\\/]/, names: /[^\\/]+/g },
  { between: /\//, names: /[^/]+/g },
] as const;

/**
 * The places `text` names, each once:
 *
 * - as it is written;
 * - joined to each spelling of the working directory, where it leads out of it (`../x`), and
 *   to each spelling of the home directory, where it is `~` or starts with `~/`. Nothing here
 *   knows the directory a `~name` stands for, so what follows it is read from each that it may
 *   be ({@link directoriesNamed}), and a `..` that leads out of it leads to another of them.
 *   Where that is more than is looked up for one call ({@link MOST_CHARS_FOLLOWED}), the text
 *   may lead anywhere;
 * - where it lands, and where it does from such a directory, with every link along it
 *   followed (`textLanding`): inside the workspace by its workspace-relative path alone, so
 *   that `dist/app.js` stays the name it is, and by its absolute path anywhere else.
 *
 * Only absolute spellings of a directory are joined. A parameter's name is a place when it is
 * written as a path.
 */
export function textPlaces(text: InputText, opts: TextReadingOptions): TextPlaces {
  return placesFrom(opts)(text);
}

/** The absolute ones of a directory's spellings. */
function absoluteOf(roots: ReadonlyArray<string> | undefined): ReadonlyArray<string> {
  return (roots ?? []).filter((root) => root.trim() !== "" && floorKey(root, false)[0] === "/");
}

/** `root` and each directory above it, with a `/` at the end. */
function withParents(root: string): string[] {
  const named = DRIVE_PATH.test(root) || root[0] === "\\" ? root.replaceAll("\\", "/") : root;
  const found: string[] = [];
  for (let end = named.replace(/\/+$/, "").length; end > 0; end = named.lastIndexOf("/", end - 1)) {
    // The two in front of a Windows share are no directory.
    if (named[end - 1] !== "/") found.push(`${named.slice(0, end)}/`);
  }
  return named[0] === "/" ? [...found, "/"] : found;
}

/**
 * A directory with a `/` at the end, its {@link placeKey} for each way a name may compare, and
 * the names it is read for: any `~name`, one an `account` may have, or its `own` alone. One
 * read for `holding` homes is no home itself: it is read once a text has led out of the
 * directory its `~name` stands for. A directory is read for its own last name whichever of
 * them it is.
 */
type NamedDirectory = {
  readonly path: string;
  readonly folded: string;
  readonly exact: string;
  readonly readFor: "any" | "account" | "holding" | "own";
};

/** The key of what `names` spells below the directory whose key is `dir`; the directory's own for none. */
function keyBelow(dir: string, names: string): string {
  if (names === "") return dir;
  return dir === "/" ? `/${names}` : `${dir}/${names}`;
}

/** A directory whose own name starts with a `.`, with a `/` at the end. */
const HIDDEN_DIRECTORY = /\/\.[^/]*\/$/;

/**
 * The directories a `~name` may stand for, as far as that matters to a check: the home
 * directory and the workspace, and each directory above one of them or above a kept place
 * outside the workspace.
 *
 * - A home directory is read for each name, one that is a kept place itself too. One that lies
 *   in a kept place is read for a name an account may have: from there, every text is a path
 *   into what the check keeps.
 * - For the same reason a kept place outside the workspace, and a directory above that is one
 *   or lies in one, is read for its own last name alone.
 * - A directory above whose own name starts with a `.` is nobody's home, but homes may lie in
 *   it: it is read once a `..` has led out of the `~name`, or for its own last name.
 */
function directoriesNamed(
  opts: TextReadingOptions,
  workspaces: ReadonlyArray<string>,
  homes: ReadonlyArray<string>,
): ReadonlyArray<NamedDirectory> {
  const kept = absoluteOf([
    ...(opts.protectedRoots ?? []),
    ...(opts.protectedFiles ?? []),
    ...(opts.credentialRoots ?? []),
    ...(opts.notesKeptOut ?? []),
  ]);
  // By the names as the system has them, as the checks tell whether a root lies in the workspace.
  const keysOf = (roots: ReadonlyArray<string>) => roots.map((root) => placeKey(root, true));
  const workspaceKeys = keysOf(workspaces);
  const keptKeys = keysOf(kept);
  const found = new Map<string, NamedDirectory>();
  const add = (path: string | undefined, readFor: (key: string) => NamedDirectory["readFor"]) => {
    if (path === undefined || found.has(path)) return;
    const folded = placeKey(path, true);
    found.set(path, { path, folded, exact: placeKey(path, false), readFor: readFor(folded) });
  };
  for (const root of workspaces) add(withParents(root)[0], () => "any");
  for (const root of homes) {
    const liesInKept = (key: string) => keptKeys.some((at) => key !== at && liesUnder(key, at));
    add(withParents(root)[0], (key) => (liesInKept(key) ? "account" : "any"));
  }
  const keptOutside = kept.filter((root) => {
    const key = placeKey(root, true);
    return !workspaceKeys.some((at) => liesUnder(key, at));
  });
  for (const root of [...homes, ...workspaces, ...keptOutside]) {
    for (const above of withParents(root).slice(1)) {
      const key = placeKey(above, true);
      const isKept = keptKeys.some((at) => liesUnder(key, at));
      const readFor = HIDDEN_DIRECTORY.test(above) ? "holding" : "any";
      add(above, () => (isKept ? "own" : readFor));
    }
  }
  for (const root of keptOutside) add(withParents(root)[0], () => "own");
  return [...found.values()];
}

/**
 * Those of `directories` that `~name` may stand for or, where the text has `ledOut` of it, that
 * it may have led to. No account's name is without a letter or holds white space.
 */
function namedBy(
  name: string,
  directories: ReadonlyArray<NamedDirectory>,
  ledOut: boolean,
): ReadonlyArray<NamedDirectory> {
  const account = /\p{L}/u.test(name) && !/\s/.test(name);
  const last = foldedName(name);
  return directories.filter(
    ({ folded, readFor }) =>
      readFor === "any" ||
      (readFor === "account" && account) ||
      (readFor === "holding" && ledOut) ||
      folded.slice(folded.lastIndexOf("/") + 1) === last,
  );
}

/**
 * The most characters `textLanding` is handed for the `~name` texts of one call: each is read
 * from every directory it may stand for, and again behind each `..` that leads out. A text that
 * takes more than is left of them may lead anywhere.
 */
const MOST_CHARS_FOLLOWED = 2 ** 22;

/**
 * A part of what follows a `~name`: from the first name behind a `..` that led further out than
 * the ones before it, up to the next that does. As written, its names lead back to the directory
 * it starts in.
 */
type Part = {
  readonly start: number;
  /** Where the `..` behind it begins that leads further out; the last part has none. */
  end?: number;
  /** How many of those follow it. */
  up: number;
  /** Has a `..` led out of the directory the `~name` stands for? */
  readonly ledOut: boolean;
};

/** The {@link Part}s of `path`, the last of them empty where it ends in a `..` that leads out. */
function partsOf(path: string, names: RegExp): ReadonlyArray<Part> {
  const parts: Part[] = [];
  let depth = 0;
  let lowest = 0;
  /** Is the last of them the one the walk is in? */
  let open = false;
  for (const { 0: name, index } of path.matchAll(names)) {
    if (name === ".") continue;
    if (name !== "..") {
      depth++;
      if (!open) parts.push({ start: index, up: 0, ledOut: lowest < 0 });
      open = true;
      continue;
    }
    depth--;
    if (depth >= lowest) continue;
    lowest = depth;
    const last = parts.at(-1);
    if (last !== undefined) {
      if (open) last.end = index;
      last.up++;
    }
    open = false;
  }
  if (!open) parts.push({ start: path.length, up: 0, ledOut: lowest < 0 });
  return parts;
}

/** The {@link placeKey} of the directory `up` above `place`. None is above a drive or a share. */
function keyAbove(place: string, up: number): string {
  const key = placeKey(place, false);
  const pinned = DRIVE_PATH.test(place) ? 1 : /^[\\/]{2}/.test(place) ? 2 : 0;
  const names = key.split("/").slice(1);
  return `/${names.slice(0, Math.max(pinned, names.length - up)).join("/")}`;
}

/** {@link textPlaces}, with what it reads of `opts` worked out once. */
function placesFrom(opts: TextReadingOptions): (text: InputText) => TextPlaces {
  const { textLanding } = opts;
  const workspaces = absoluteOf(opts.workspaceRoots);
  const homes = absoluteOf(opts.homeRoots);
  const exactRoots = workspaces.map((root) => placeKey(root, false));
  const foldedRoots = workspaces.map((root) => placeKey(root, true));
  let directories: ReadonlyArray<NamedDirectory> | undefined;
  let charsLeft = MOST_CHARS_FOLLOWED;
  /** What `textLanding` answers for `path`; `undefined` too where that is more than is left. */
  const lookedUp = (path: string): ReadonlyArray<string> | undefined => {
    charsLeft -= path.length;
    return charsLeft < 0 ? undefined : textLanding?.(path);
  };
  /**
   * Hands `land` where `below` leads from each of `dirs`, and from each of `outer` once it has
   * led out. A part that leads back to where it starts is looked up by itself: what follows it
   * is read from the directory above, which is another of `outer`. Where a link leads the part
   * elsewhere, the rest of the text is read from there.
   */
  const follow = (
    below: string,
    names: RegExp,
    dirs: ReadonlyArray<NamedDirectory>,
    outer: ReadonlyArray<NamedDirectory>,
    land: (landings: ReadonlyArray<string> | undefined) => void,
  ): void => {
    const known = new Set(outer.map(({ exact }) => exact));
    for (const { start, end, up, ledOut } of partsOf(below, names)) {
      for (const { path } of ledOut ? outer : dirs) {
        if (end !== undefined) {
          const back = lookedUp(path + below.slice(start, end));
          if (back === undefined) land(undefined);
          else if (back.every((place) => known.has(keyAbove(place, up)))) continue;
        }
        land(lookedUp(path + below.slice(start)));
        if (charsLeft < 0) return;
      }
    }
  };
  return ({ text, from }) => {
    if (from === "parameter" && PARAMETER_NAME.test(text)) return { places: [], anywhere: false };
    const places = new Map<string, TextPlace["how"]>();
    const add = (key: string, how: TextPlace["how"]): void => {
      if (!places.has(key)) places.set(key, how);
    };
    /** An absolute place: by its workspace-relative key alone where it lies in the workspace. */
    const addPlace = (key: string, exact: string, how: TextPlace["how"]): void => {
      for (const root of foldedRoots) {
        if (liesUnder(key, root)) add(relativeKey(key, root), how);
      }
      // One that is inside only as a volume that folds names would compare it may be a
      // directory of its own beside the workspace.
      if (!exactRoots.some((root) => liesUnder(exact, root))) add(key, how);
    };
    let anywhere = false;
    for (const key of pathKeys(text, true)) add(key, "written");
    // A drive path is also read as written, relative: on POSIX `C:/../x` is `x`.
    if (DRIVE_PATH.test(text)) add(floorKey(text, true, false), "written");
    if ([...places.keys()].some((key) => key === ".." || key.startsWith("../"))) {
      for (const workspace of workspaces) {
        for (const key of pathKeys(`${workspace}/${text}`, true)) add(key, "joined");
      }
    }
    const land = (landings: ReadonlyArray<string> | undefined): void => {
      if (landings === undefined) anywhere = true;
      for (const place of landings ?? []) {
        addPlace(placeKey(place, true), placeKey(place, false), "landed");
      }
    };
    const asWritten = new Set([text]);
    const fromTilde = homes.length > 0 && text[0] === "~";
    const readings = fromTilde ? READINGS.slice(0, text.includes("\\") ? 2 : 1) : [];
    for (const { between, names } of readings) {
      // The text and not its key: `~/../x` is no `x`.
      const cut = text.search(between);
      const name = text.slice(1, cut < 0 ? text.length : cut);
      const below = cut < 0 ? "" : text.slice(cut + 1);
      if (name === "") {
        for (const home of homes) {
          const path = `${home}/${below}`;
          asWritten.add(path);
          for (const key of pathKeys(path, true)) add(key, "joined");
        }
        continue;
      }
      // An account's name holds no control character.
      if (/\p{Cc}/u.test(name)) continue;
      directories ??= directoriesNamed(opts, workspaces, homes);
      const dirs = namedBy(name, directories, false);
      const outer = namedBy(name, directories, true);
      // Collapsed, each `..` that leads out of the directory leads to one above it.
      const collapsed = floorKey(`./${below}`, false, true, between);
      const reached = collapsed === ".." || collapsed.startsWith("../") ? outer : dirs;
      const inside = (key: string): string => key.replace(/^(?:\.\.?(?:\/|$))+/, "");
      const folded = inside(floorKey(`./${below}`, true, true, between));
      const exact = inside(collapsed);
      for (const at of reached) {
        addPlace(keyBelow(at.folded, folded), keyBelow(at.exact, exact), "joined");
      }
      if (textLanding !== undefined) follow(below, names, dirs, outer, land);
    }
    if (textLanding !== undefined && (from !== "parameter" || /[\\/]/.test(text))) {
      for (const path of asWritten) land(textLanding(path));
    }
    return { places: [...places].map(([key, how]) => ({ key, how })), anywhere };
  };
}

/** A key that lies under `root`, relative to it; `.` for `root` itself. */
function relativeKey(key: string, root: string): string {
  if (key === root) return ".";
  return key.slice(root === "/" ? 1 : root.length + 1);
}

/** One call's texts and their places, each worked out once however many checks ask. */
export type TextReading = {
  readonly input: () => ReturnType<typeof inputTexts>;
  readonly placesOf: (text: InputText) => TextPlaces;
};

export function textReading(input: unknown, opts: TextReadingOptions): TextReading {
  let texts: ReturnType<typeof inputTexts> | undefined;
  let read: ReturnType<typeof placesFrom> | undefined;
  const known = new Map<string, TextPlaces>();
  return {
    input: () => {
      texts ??= inputTexts(input);
      return texts;
    },
    placesOf: (entry) => {
      let places = known.get(entry.text);
      if (places === undefined) {
        read ??= placesFrom(opts);
        places = read(entry);
        known.set(entry.text, places);
      }
      return places;
    },
  };
}
