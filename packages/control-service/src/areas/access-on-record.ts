/**
 * Whose GitHub access a name is, and what still stands of it: only Home's list of harnesses
 * and Home's own records say. A folder's `harness.json` never does, because the harness
 * writes it, and a copy of the folder carries it too.
 *
 * Access **stands** while it is on Home's record, by a binding or a token that is out. What
 * stands around a command is of three kinds, and {@link accessAround} is what tells them
 * apart, for `unbind`, `bind`, `retire`, their refusals and their dry runs:
 *
 * - `own`: the harness the command is about, at this Home. The command ends it.
 * - `mine`: it may be this folder's. The same id at another Home that serves the list; an id
 *   no row places; a row whose folder is gone, has no harness in it, or leads to this same
 *   folder. Each is named with the command that ends it.
 * - `others`: another harness's, with a folder of its own that is there. It is mentioned at
 *   most, never with a command, and never the suggestion.
 *
 * What is said of it comes in two forms ({@link StandsSaid}): a receipt keeps a count, since
 * everyone who may read the harness reads it; the names go only to the person who asked.
 *
 * First consumers: the unbind and the bind in the creation area, `crewhaus retire`, and the
 * revoker that ends a retired harness's GitHub access.
 */
import { realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ConnectionScope, ReceiptEffect } from "@crewhaus/control-contract";
import { readConnectionBindings, readHomeInstallationBindings } from "@crewhaus/control-records";
import { leasedBindings, readIssued } from "@crewhaus/github-app";
import { HARNESS_IDENTITY_REL, unbindCommand } from "@crewhaus/harness-registry";
import { shellWord } from "@crewhaus/tool-codehost/credentials";
import type { ProjectCommandRefusal } from "./creation";
import { STANDS_KIND } from "./lease-effects";
import { sameFolder } from "./same-folder";

/** What says whose access a name is: Home's list, and the records of every Home that serves it. */
export type AccessRecords = {
  readonly hangarRoot: string;
  /** Every registry entry, archived ones included, whether or not its folder is there. */
  readonly registeredDirs: () => readonly { readonly id: string; readonly dir: string }[];
  /** Every Home root that serves this list (`HangarRegistry.homes`). Default: this one. */
  readonly homes?: () => readonly string[];
  /**
   * The list's file, while the list cannot be read whole (`HangarRegistry.unreadable`): a
   * folder it does not place may be on it then. Every head that has the list supplies it.
   */
  readonly listUnreadable?: () => string | undefined;
  /** Whether the caller may be told of this harness. Default: of every one. */
  readonly sees?: (harness: string) => boolean;
  /**
   * Whether the caller may be told folders of the computer Home runs on: they manage Home, or
   * they are at that computer. Default: no, so a head that leaves it out shows less.
   */
  readonly paths?: boolean;
  readonly now?: () => number;
};

/** One name a harness has GitHub access under, by a binding Home records or a token that is out. */
export type RecordedName = {
  readonly harness: string;
  readonly name: string;
  /**
   * Where Home lists the harness: `folder` when one of its own is there; `gone` when that
   * folder is not; `empty` when no harness is found in it; `here` when it leads to the folder
   * asked about; `unlisted` nowhere.
   */
  readonly at: "folder" | "gone" | "empty" | "here" | "unlisted";
  /** What its binding lets it do; absent when only a token says so. */
  readonly scope?: ConnectionScope;
  /** The Home that records it, when it is not the one asked. */
  readonly root?: string;
};

/** A record that cannot be read, which may hold any name. */
type Unread = { readonly reason: string; readonly root?: string };

type OnRecord = { readonly names: readonly RecordedName[]; readonly unread: readonly Unread[] };

export function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Whether a harness is in this folder: its spec file, or the id it wrote of itself. A
 * `.crewhaus` folder alone says nothing, since Home's own controls make one.
 */
function holdsHarness(dir: string): boolean {
  const isFile = (name: string): boolean => {
    try {
      return statSync(join(dir, name)).isFile();
    } catch {
      return false;
    }
  };
  return isFile("crewhaus.yaml") || isFile("crewhaus.yml") || isFile(HARNESS_IDENTITY_REL);
}

const realOf = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/** All the GitHub access Home has on record, placed as seen from the folder `dir`. */
function accessOnRecord(home: AccessRecords, dir?: string): OnRecord {
  const listed = home.registeredDirs();
  const now = (home.now ?? Date.now)();
  const names = new Map<string, RecordedName>();
  const unread: Unread[] = [];
  const placeOf = (harness: string): RecordedName["at"] => {
    const rows = listed.filter((r) => r.id === harness);
    if (rows.length === 0) return "unlisted";
    if (dir !== undefined && rows.some((r) => sameFolder(r.dir, dir))) return "here";
    if (rows.some((r) => isFolder(r.dir) && holdsHarness(r.dir))) return "folder";
    return rows.some((r) => isFolder(r.dir)) ? "empty" : "gone";
  };
  const own = realOf(home.hangarRoot);
  const others = new Map((home.homes?.() ?? []).map((root) => [realOf(root), root]));
  others.delete(own);
  for (const root of [undefined, ...others.values()]) {
    const elsewhere = root !== undefined ? { root } : {};
    const put = (harness: string, name: string, scope?: ConnectionScope): void => {
      const key = `${root ?? ""}\n${harness}\n${name}`;
      if (names.has(key)) return;
      names.set(key, {
        harness,
        name,
        at: placeOf(harness),
        ...(scope !== undefined ? { scope } : {}),
        ...elsewhere,
      });
    };
    const bindings = readHomeInstallationBindings(root ?? home.hangarRoot);
    if (bindings.state === "unreadable") unread.push({ reason: bindings.reason, ...elsewhere });
    if (bindings.state === "present") {
      for (const [harness, named] of Object.entries(bindings.bindings)) {
        for (const [name, { scope }] of Object.entries(named)) put(harness, name, scope);
      }
    }
    const issued = readIssued(root ?? home.hangarRoot);
    if (issued.state === "unreadable") unread.push({ reason: issued.reason, ...elsewhere });
    for (const token of issued.state === "read" ? issued.tokens : []) {
      if (token.over !== true && Date.parse(token.expiresAt) > now) {
        put(token.harness, token.binding);
      }
    }
  }
  return {
    names: [...names.values()].sort(
      (a, b) => a.name.localeCompare(b.name) || a.harness.localeCompare(b.harness),
    ),
    unread,
  };
}

/** Whether Home has any access on record for `harness`, or may: a record that cannot be read. */
export function hasAccessOnRecord(home: AccessRecords, harness: string): boolean {
  const { names, unread } = accessOnRecord(home);
  return unread.length > 0 || names.some((r) => r.harness === harness);
}

/** What stands around a command, by whose it is: see the module's docblock. */
export type AccessAround = {
  readonly own: readonly RecordedName[];
  readonly mine: readonly RecordedName[];
  readonly others: readonly RecordedName[];
  readonly unread: readonly Unread[];
};

/** Which of `mine` is the likeliest to be the folder's, first: the order a suggestion takes. */
const NEAREST: readonly RecordedName["at"][] = ["here", "gone", "empty", "unlisted", "folder"];

/**
 * What Home has on record around a command about `harness`, at the folder `dir`: the names
 * `wanted` keeps, by whose they are. With no harness, Home lists none at the folder. With no
 * folder, only that harness's own access is asked about.
 */
export function accessAround(
  home: AccessRecords,
  about: { readonly harness?: string; readonly dir?: string },
  wanted: (name: string) => boolean = () => true,
): AccessAround {
  const { names, unread } = accessOnRecord(home, about.dir);
  const own: RecordedName[] = [];
  const mine: RecordedName[] = [];
  const others: RecordedName[] = [];
  for (const r of names) {
    if (!wanted(r.name)) continue;
    // The harness the command is about: where Home lists it is nothing to add.
    if (r.harness === about.harness)
      (r.root === undefined ? own : mine).push({ ...r, at: "folder" });
    else if (about.dir !== undefined) (r.at === "folder" ? others : mine).push(r);
  }
  const rank = (r: RecordedName) => (r.harness === about.harness ? -1 : NEAREST.indexOf(r.at));
  mine.sort((a, b) => rank(a) - rank(b));
  return { own, mine, others, unread };
}

/** What another Home that serves the list has on record for `harness` as `name`. */
export function accessElsewhere(home: AccessRecords, harness: string, name: string): AccessAround {
  const around = accessAround(home, { harness }, (n) => n === name);
  return { ...around, own: [], unread: around.unread.filter((u) => u.root !== undefined) };
}

/** Whether Home lists a harness at `dir`, whatever the folder says of itself. */
export function listsFolder(home: AccessRecords, dir: string): boolean {
  return home.registeredDirs().some((r) => r.id.startsWith("hrn_") && sameFolder(r.dir, dir));
}

/** The bindings through a GitHub App that a folder's own file holds, whoever wrote it. */
export function appBindings(harnessDir: string): readonly string[] {
  const read = readConnectionBindings(harnessDir);
  return read.state === "present"
    ? Object.entries(read.file.bindings)
        .filter(([, b]) => b.credentialRef?.kind === "installation")
        .map(([name]) => name)
    : [];
}

/**
 * The names a folder's own files give for access through a GitHub App: its bindings and its
 * access files. `undefined` when its list of bindings cannot be read, so it may be any name.
 */
export function folderNames(harnessDir: string): readonly string[] | undefined {
  if (readConnectionBindings(harnessDir).state === "unreadable") return undefined;
  return [...new Set([...appBindings(harnessDir), ...leasedBindings(harnessDir)])].sort();
}

/** The command that tells Home where a harness whose folder is gone is now. */
export const relocateVerb = (id: string, folder = "<folder>"): string =>
  `crewhaus harness relocate ${id} ${folder}`;

const seenBy = (home: Pick<AccessRecords, "sees">) => (r: RecordedName) =>
  home.sees?.(r.harness) ?? true;

/** While the list is not read whole, a harness it does not place may be one that is there. */
const mayBeListed = (home: Pick<AccessRecords, "listUnreadable">, r: RecordedName): boolean =>
  r.at === "unlisted" && home.listUnreadable?.() !== undefined;

/**
 * The command that ends the access one record names, wherever it is run. `undefined` for
 * another Home's record when the caller may not be told where that Home is, and for a harness
 * that may be on the part of the list Home cannot read.
 */
function endsRecord(
  home: Pick<AccessRecords, "paths" | "listUnreadable">,
  r: RecordedName,
): string | undefined {
  if (r.root !== undefined && home.paths !== true) return undefined;
  if (mayBeListed(home, r)) return undefined;
  return unbindCommand(r.name, r.harness, r.root);
}

/**
 * Why nothing is said or done about a folder Home does not list, while it cannot read its
 * list of harnesses: the folder may be on it. It names no command, since each that puts a
 * folder on the list would write over what a person can still repair. `undefined` when the
 * list is read whole.
 */
export function listTrouble(
  home: Pick<AccessRecords, "paths" | "listUnreadable">,
): ProjectCommandRefusal | undefined {
  const path = home.listUnreadable?.();
  if (path === undefined) return undefined;
  return {
    code: "unavailable",
    reason: "registry_unreadable",
    message: `Home cannot read its list of harnesses${home.paths === true ? ` (${path})` : ""}. Repair it, or move it away to start a new list.`,
    verb: null,
  };
}

/** The first command that ends access that may be the folder's, or `undefined`. */
export function firstEnd(home: AccessRecords, mine: readonly RecordedName[]): string | undefined {
  for (const r of mine.filter(seenBy(home))) {
    const verb = endsRecord(home, r);
    if (verb !== undefined) return verb;
  }
  return undefined;
}

const PLACE: Readonly<Record<RecordedName["at"], string>> = {
  folder: "",
  here: ", which it lists at a folder that leads here",
  gone: ", which it lists at a folder that is gone",
  empty: ", which it lists at a folder with no harness in it",
  unlisted: ", which is not on its list",
};

const holderOf = (r: Pick<Unread, "root">): string =>
  r.root === undefined ? "Home" : "Another Home that serves this list";

/** One record that stands, in words, with the command that ends it, or who can. */
function standsWords(home: AccessRecords, r: RecordedName): string {
  const has = `${holderOf(r)} still has GitHub access on record as ${r.name}${
    r.scope === "propose" ? ", to propose changes," : ""
  } for ${r.harness}`;
  if (mayBeListed(home, r)) {
    return `${has}. Home cannot read its whole list of harnesses, so it may be a harness that is there.`;
  }
  const ends = endsRecord(home, r);
  return `${has}${PLACE[r.at]}. ${
    ends !== undefined ? `To end it: ${ends}` : "Someone who manages that Home can end it."
  }`;
}

/** Records of harnesses the caller may not see, counted. */
function hiddenWords(home: AccessRecords, names: readonly RecordedName[]): string | undefined {
  const n = new Set(names.filter((r) => !seenBy(home)(r)).map((r) => r.harness)).size;
  return n === 0
    ? undefined
    : `Home still has GitHub access on record for ${n} more ${n === 1 ? "harness" : "harnesses"} you cannot see.`;
}

const NAMED = 3;

/**
 * Other harnesses' access, in one line and with no command; `undefined` when there is none.
 * A name is told like an id, only for a harness the caller may see. `asked` is the name the
 * caller gave, which every record here is under.
 */
function othersWords(
  home: AccessRecords,
  others: readonly RecordedName[],
  asked?: string,
): string | undefined {
  if (others.length === 0) return undefined;
  const all = new Set(others.map((r) => r.harness)).size;
  const seen = others.filter(seenBy(home));
  const seenIds = [...new Set(seen.map((r) => r.harness))];
  const ids = seenIds.slice(0, NAMED);
  const names = asked ?? [...new Set(seen.map((r) => r.name))].join(", ");
  const also = `Also on record${names === "" ? "" : ` as ${names}`}, and left alone: `;
  if (ids.length === 0) return `${also}${all} other ${all === 1 ? "harness" : "harnesses"}.`;
  // A harness the caller may not see is counted apart, since it may be under another name.
  const more = (asked === undefined ? seenIds.length : all) - ids.length;
  const hidden = asked === undefined ? all - seenIds.length : 0;
  return `${also}${ids.join(", ")}${more > 0 ? ` and ${more} more` : ""}${
    hidden > 0
      ? `; and GitHub access of ${hidden} more ${hidden === 1 ? "harness" : "harnesses"}`
      : ""
  }.`;
}

/** What a refusal says when a record cannot be read: its own reason, and that it is repaired. */
export function repairWords(home: AccessRecords, unread: Unread): string {
  const where =
    unread.root === undefined
      ? ""
      : home.paths === true
        ? ` (in ${join(unread.root, "connections")})`
        : "";
  return `${holderOf(unread)} cannot read its record of GitHub access: ${unread.reason.replace(/\.$/, "")}${where}. Repair it first.`;
}

/**
 * What still stands after a command, or would. `kept` is all a receipt may hold: how many
 * records, true for any reader, with no id, no name, no folder and no command. `named` is
 * for the answer to the person who asked, which is not kept.
 */
export type StandsSaid = {
  readonly kept: readonly string[];
  readonly named: readonly string[];
};

export function standsSaid(
  home: AccessRecords,
  around: Omit<AccessAround, "own">,
  asked?: string,
): StandsSaid {
  const { mine, others, unread } = around;
  const lines = [
    ...mine.filter(seenBy(home)).map((r) => standsWords(home, r)),
    hiddenWords(home, mine),
    ...unread.map((u) => repairWords(home, u)),
    othersWords(home, others, asked),
  ];
  const n = mine.length;
  return {
    kept: [
      ...(n > 0
        ? [
            `${n} ${n === 1 ? "record" : "records"} of GitHub access that may be this harness's still ${n === 1 ? "stands" : "stand"}.`,
          ]
        : []),
      ...(unread.length > 0 ? ["A record of GitHub access cannot be read."] : []),
    ],
    named: lines.filter((line): line is string => line !== undefined),
  };
}

/** What a receipt keeps of it: one effect per count. */
export const standsEffects = (said: Pick<StandsSaid, "kept">): ReceiptEffect[] =>
  said.kept.map((note) => ({ kind: STANDS_KIND, status: "failed", note }));

/**
 * Why nothing is taken for done in a folder Home does not list, while Home has access on
 * record: what may be this folder's is named with the command that ends it, another
 * harness's is mentioned, and the suggestion is what gives this folder its place on the
 * list. It is an unbind only when no record is of a harness on the list. `asked` is the one
 * name the command is about. `undefined` when Home has nothing on record.
 *
 * While Home cannot read its list, the folder may be on it, so nothing on record is read and
 * nothing is suggested ({@link listTrouble}).
 */
export function refusedOffList(
  home: AccessRecords,
  dir: string,
  asked?: string,
): ProjectCommandRefusal | undefined {
  const trouble = listTrouble(home);
  if (trouble !== undefined) return trouble;
  const { mine, others, unread } = accessAround(
    home,
    { dir },
    (name) => asked === undefined || name === asked,
  );
  const [broken] = unread;
  if (broken !== undefined) {
    return {
      code: "unavailable",
      reason: "bindings_unreadable",
      message: `Home does not list this folder. ${repairWords(home, broken)}`,
      verb: null,
    };
  }
  if (mine.length === 0 && others.length === 0) return undefined;
  const folder = shellWord(dir);
  const seen = mine.filter(seenBy(home));
  const moved = [
    ...new Set(seen.filter((r) => r.at === "gone" || r.at === "empty").map((r) => r.harness)),
  ].map((id) => relocateVerb(id, folder));
  const add = `crewhaus harness add ${folder}`;
  const ends = seen.flatMap((r) => endsRecord(home, r) ?? []);
  const sentences = [
    `Home does not list this folder, and has GitHub access on record${
      seen.length > 0
        ? `: ${seen.map((r) => `${r.name} for ${r.harness}${PLACE[r.at]}`).join("; ")}`
        : ""
    }`,
    hiddenWords(home, mine),
    othersWords(home, others, asked),
    moved.length > 0
      ? `If this is where that harness went, tell Home (${moved.join("; or ")})`
      : undefined,
    `If this is a harness of its own, put it on Home's list first (${add})`,
    ends.length > 0 ? `To end the access: ${ends.join("; ")}` : undefined,
  ];
  const offList = others.length === 0 && mine.every((r) => r.at === "unlisted");
  return {
    code: "precondition_failed",
    reason: "harness_unregistered",
    message: sentences.flatMap((s) => (s === undefined ? [] : [s.replace(/\.$/, "")])).join(". "),
    verb: moved[0] ?? (offList ? (firstEnd(home, mine) ?? add) : add),
  };
}
