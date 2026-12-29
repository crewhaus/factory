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
import { DRIVE_PATH, floorKey, liesUnder, placeKey } from "./floor-key";

/** What places a text: these of `EvaluateOptions`, where each is described. */
export type TextReadingOptions = {
  readonly workspaceRoots?: ReadonlyArray<string>;
  readonly homeRoots?: ReadonlyArray<string>;
  readonly textLanding?: (text: string) => ReadonlyArray<string> | undefined;
  readonly protectedRoots?: ReadonlyArray<string>;
  readonly protectedFiles?: ReadonlyArray<string>;
  readonly credentialRoots?: ReadonlyArray<string>;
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
 * name it starts.
 */
function pathsOfFileUrl(text: string): ReadonlyArray<string> {
  const scheme = FILE_SCHEME.exec(text);
  if (scheme === null) return [];
  const rest = text.slice(scheme[0].length).replace(/[\t\n\r]+/g, "");
  const host = /^[\\/]{2}([^\\/]*)/.exec(rest);
  const written = [host === null ? rest : rest.slice(host[0].length)];
  if (host !== null && host[1] !== "") written.push(rest.slice(2));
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
   * A {@link floorKey}, or a {@link placeKey} where it `landed`, its names folded: nothing
   * says how the volume it lies on compares them.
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

/** `~` or `~name`, alone or in front of a separator. */
const HOME_START = /^~([^\\/]*)(?=[\\/]|$)/;

/**
 * The places `text` names, each once:
 *
 * - as it is written;
 * - joined to each spelling of the working directory, where it leads out of it (`../x`), and
 *   to each spelling of the home directory, where it is `~` or starts with `~/`. Nothing here
 *   knows the directory a `~name` stands for, so what follows it is read from each that it may
 *   be ({@link directoriesNamed}), and a `..` that leads out of it leads to another of them;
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

/** A directory with a `/` at the end, and its {@link floorKey} for each way a name may compare. */
type NamedDirectory = { readonly path: string; readonly folded: string; readonly exact: string };

/** The key of what `names` spells below the directory whose key is `dir`; the directory's own for none. */
function keyBelow(dir: string, names: string): string {
  if (names === "") return dir;
  return dir === "/" ? `/${names}` : `${dir}/${names}`;
}

/**
 * The directories a `~name` may stand for, as far as that matters to a check: the home
 * directory and the workspace, and each directory above one of them or above a kept place
 * outside the workspace. One that lies in a kept place is left out, since every such text would
 * be read as a path into it.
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
  ]);
  const keysOf = (roots: ReadonlyArray<string>) => roots.map((root) => floorKey(root, true));
  const within = (at: string, roots: ReadonlyArray<string>): boolean => {
    const key = floorKey(at, true);
    return roots.some((root) => liesUnder(key, root));
  };
  const own = [...homes, ...workspaces];
  const workspaceKeys = keysOf(workspaces);
  const keptKeys = keysOf(kept);
  const above = [...own, ...kept.filter((root) => !within(root, workspaceKeys))].flatMap((root) =>
    withParents(root).slice(1),
  );
  const paths = new Set([
    ...own.flatMap((root) => withParents(root).slice(0, 1)),
    ...above.filter((at) => !within(at, keptKeys)),
  ]);
  return [...paths].map((path) => ({
    path,
    folded: floorKey(path, true),
    exact: floorKey(path, false),
  }));
}

/** The most times the `..` of one text may lead further out than before. No path needs as many. */
const MAX_CLIMBS = 8;

/**
 * `path`, where it starts with a name, and what is left of it behind each run of `..` that
 * leads further out than the ones before it: from there on it is read from a directory above
 * the one it starts in. `undefined` past {@link MAX_CLIMBS}.
 */
function restsOf(path: string): ReadonlyArray<string> | undefined {
  const rests: string[] = [];
  let depth = 0;
  let lowest = 0;
  /** Is what comes next read from another directory than what is in front of it? */
  let moved = true;
  for (const { 0: name, index } of path.matchAll(/[^\\/]+/g)) {
    if (name === ".") continue;
    if (name === "..") {
      depth--;
      if (depth < lowest) {
        lowest = depth;
        moved = true;
      }
      continue;
    }
    depth++;
    if (!moved) continue;
    if (rests.length > MAX_CLIMBS) return undefined;
    rests.push(path.slice(index));
    moved = false;
  }
  return moved ? [...rests, ""] : rests;
}

/** {@link textPlaces}, with what it reads of `opts` worked out once. */
function placesFrom(opts: TextReadingOptions): (text: InputText) => TextPlaces {
  const { textLanding } = opts;
  const workspaces = absoluteOf(opts.workspaceRoots);
  const homes = absoluteOf(opts.homeRoots);
  const exactRoots = workspaces.map((root) => placeKey(root, false));
  const foldedRoots = workspaces.map((root) => placeKey(root, true));
  let directories: ReadonlyArray<NamedDirectory> | undefined;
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
    add(floorKey(text, true), "written");
    // A drive path is also read as written, relative: on POSIX `C:/../x` is `x`.
    if (DRIVE_PATH.test(text)) add(floorKey(text, true, false), "written");
    if ([...places.keys()].some((key) => key === ".." || key.startsWith("../"))) {
      for (const workspace of workspaces) add(floorKey(`${workspace}/${text}`, true), "joined");
    }
    // The text and not its key: `~/../x` is no `x`.
    const start = homes.length > 0 ? HOME_START.exec(text) : null;
    const below = start === null ? "" : text.slice(start[0].length + 1);
    const fromHome = start?.[1] === "" ? homes.map((home) => `${home}/${below}`) : [];
    for (const path of fromHome) add(floorKey(path, true), "joined");
    if (start !== null && start[1] !== "") {
      directories ??= directoriesNamed(opts, workspaces, homes);
      // Collapsed, each `..` that leads out of the directory leads to one above it.
      const collapsed = (fold: boolean): string =>
        floorKey(`./${below}`, fold).replace(/^(?:\.\.?(?:\/|$))+/, "");
      const folded = collapsed(true);
      const exact = collapsed(false);
      for (const at of directories) {
        addPlace(keyBelow(at.folded, folded), keyBelow(at.exact, exact), "joined");
      }
      const rests = restsOf(below);
      if (rests === undefined) anywhere = true;
      for (const rest of rests ?? [])
        for (const { path } of directories) fromHome.push(path + rest);
    }
    if (textLanding !== undefined && (from !== "parameter" || /[\\/]/.test(text))) {
      for (const path of [text, ...fromHome]) {
        const landings = textLanding(path);
        if (landings === undefined) anywhere = true;
        for (const place of landings ?? []) {
          addPlace(placeKey(place, true), placeKey(place, false), "landed");
        }
      }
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
