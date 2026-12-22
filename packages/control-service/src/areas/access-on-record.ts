/**
 * Whose GitHub access a name is: only Home's list of harnesses and Home's own records say.
 * A folder's `harness.json` never does, because the harness writes it, and a copy of the
 * folder carries it too.
 *
 * First consumers: the unbind and the bind in the creation area, `crewhaus retire`, and the
 * revoker that ends a retired harness's GitHub access.
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import { readConnectionBindings, readHomeInstallationBindings } from "@crewhaus/control-records";
import { readIssued } from "@crewhaus/github-app";
import { unbindCommand } from "@crewhaus/harness-registry";
import { shellWord } from "@crewhaus/tool-codehost/credentials";
import type { ProjectCommandRefusal } from "./creation";
import { sameFolder } from "./same-folder";

/** What says whose access a name is: Home's list, and the records of every Home that serves it. */
export type AccessRecords = {
  readonly hangarRoot: string;
  /** Every registry entry, archived ones included, whether or not its folder is there. */
  readonly registeredDirs: () => readonly { readonly id: string; readonly dir: string }[];
  /** Every Home root that serves this list (`HangarRegistry.homes`). Default: this one. */
  readonly homes?: () => readonly string[];
  /** Whether the caller may be told of this harness. Default: of every one. */
  readonly sees?: (harness: string) => boolean;
  readonly now?: () => number;
};

/** One name a harness has GitHub access under, by a binding Home records or a token that is out. */
export type RecordedName = {
  readonly harness: string;
  readonly name: string;
  /** Where Home lists the harness: `gone` when that folder is not there, `unlisted` nowhere. */
  readonly at: "folder" | "gone" | "unlisted";
  /** The Home that records it, when it is not the one asked. */
  readonly root?: string;
};

export type AccessOnRecord =
  | { readonly state: "read"; readonly names: readonly RecordedName[] }
  | { readonly state: "unreadable"; readonly reason: string };

export function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** All the GitHub access Home has on record. A record that cannot be read is never "none". */
export function accessOnRecord(home: AccessRecords): AccessOnRecord {
  const listed = home.registeredDirs();
  const now = (home.now ?? Date.now)();
  const names = new Map<string, RecordedName>();
  for (const root of new Set([home.hangarRoot, ...(home.homes?.() ?? [])])) {
    const other = root === home.hangarRoot ? undefined : root;
    const bindings = readHomeInstallationBindings(root);
    const issued = readIssued(root);
    const problem =
      bindings.state === "unreadable"
        ? bindings.reason
        : issued.state === "unreadable"
          ? issued.reason
          : undefined;
    if (problem !== undefined) {
      const where = other !== undefined ? ` (in ${join(other, "connections")})` : "";
      return { state: "unreadable", reason: `${problem.replace(/\.$/, "")}${where}` };
    }
    const put = (harness: string, name: string): void => {
      const rows = listed.filter((r) => r.id === harness);
      const at =
        rows.length === 0 ? "unlisted" : rows.some((r) => isFolder(r.dir)) ? "folder" : "gone";
      names.set(`${root}\n${harness}\n${name}`, {
        harness,
        name,
        at,
        ...(other !== undefined ? { root: other } : {}),
      });
    };
    if (bindings.state === "present") {
      for (const [harness, named] of Object.entries(bindings.bindings)) {
        for (const name of Object.keys(named)) put(harness, name);
      }
    }
    for (const token of issued.state === "read" ? issued.tokens : []) {
      if (token.over !== true && Date.parse(token.expiresAt) > now) {
        put(token.harness, token.binding);
      }
    }
  }
  return {
    state: "read",
    names: [...names.values()].sort(
      (a, b) => a.name.localeCompare(b.name) || a.harness.localeCompare(b.harness),
    ),
  };
}

/** Whether Home has any access on record for `harness`, or may: a record that cannot be read. */
export function hasAccessOnRecord(home: AccessRecords, harness: string): boolean {
  const access = accessOnRecord(home);
  return access.state === "unreadable" || access.names.some((r) => r.harness === harness);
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

/** The command that tells Home where a harness whose folder is gone is now. */
export const relocateVerb = (id: string, folder = "<folder>"): string =>
  `crewhaus harness relocate ${id} ${folder}`;

/** The command that ends the access one record names, wherever it is run. */
export const endsRecord = (r: Pick<RecordedName, "name" | "harness" | "root">): string =>
  unbindCommand(r.name, r.harness, r.root);

const PLACE: Readonly<Record<RecordedName["at"], string>> = {
  folder: "which it lists at another folder",
  gone: "which it lists at a folder that is gone",
  unlisted: "which is not on its list",
};

/** One record that stands, in words, with the command that ends it. */
export const standsWords = (r: RecordedName): string =>
  `Home still has GitHub access on record as ${r.name} for ${r.harness}, ${
    r.at === "folder" ? "a harness on its list" : PLACE[r.at]
  }. To end it: ${endsRecord(r)}`;

/** Each of `names` that stands, for the caller: one line each, and a count of any it may not see. */
export function standsLines(
  home: Pick<AccessRecords, "sees">,
  names: readonly RecordedName[],
): readonly string[] {
  const seen = names.filter((r) => home.sees?.(r.harness) ?? true);
  const hidden = new Set(names.filter((r) => !seen.includes(r)).map((r) => r.harness)).size;
  return [
    ...seen.map(standsWords),
    ...(hidden > 0
      ? [
          `Home still has GitHub access on record for ${hidden} more ${hidden === 1 ? "harness" : "harnesses"} you cannot see.`,
        ]
      : []),
  ];
}

/** What a refusal says when a record cannot be read: its own reason, and that it is repaired. */
export const repairWords = (reason: string): string =>
  `Home cannot read its record of GitHub access: ${reason}. Repair it first.`;

/**
 * Why nothing is taken for done in a folder Home does not list, while Home has access on
 * record that may be this folder's: `names`. Each is named with the command that ends it, and
 * so is what gives this folder a place on the list. `undefined` when there is none.
 */
export function refusedOffList(
  dir: string,
  access: AccessOnRecord,
  wanted: (name: string) => boolean = () => true,
): ProjectCommandRefusal | undefined {
  if (access.state === "unreadable") {
    return {
      code: "unavailable",
      reason: "bindings_unreadable",
      message: `Home does not list this folder. ${repairWords(access.reason)}`,
      verb: null,
    };
  }
  const names = access.names.filter((r) => wanted(r.name));
  const [first] = names;
  if (first === undefined) return undefined;
  const folder = shellWord(dir);
  const moved = [...new Set(names.filter((r) => r.at === "gone").map((r) => r.harness))];
  const add = `crewhaus harness add ${folder}`;
  const sentences = [
    `Home does not list this folder, and has GitHub access on record: ${names
      .map((r) => `${r.name} for ${r.harness}, ${PLACE[r.at]}`)
      .join("; ")}`,
    ...(moved.length > 0
      ? [
          `If this is where that harness went, tell Home (${moved
            .map((id) => relocateVerb(id, folder))
            .join("; or ")})`,
        ]
      : []),
    `If this is a harness of its own, put it on Home's list first (${add})`,
    `To end the access: ${names.map(endsRecord).join("; ")}`,
  ];
  return {
    code: "precondition_failed",
    reason: "harness_unregistered",
    message: sentences.join(". "),
    verb: endsRecord(first),
  };
}
