/**
 * Growing the agreement from what people already approve (#517). A tool and one operative
 * scope a person approved at least {@link GROWTH_MIN_APPROVALS} times over at least
 * {@link GROWTH_MIN_DAYS} days, and never refused, is a narrow class limit the owner could
 * add: a command prefix the draft class may run, a source the research class may read, or
 * a destination the publish class may publish to. The thresholds are code, not a spec key.
 *
 * Only a person's decisions count: a request the agreement's fallback settled, or a
 * delegation rule did, is not an approval. `ship` and `govern` never grow this way, nor
 * does a command prefix that covers merging, pushing, releasing or publishing
 * (`shipCommandFamilyOf`) or can run a command it does not name (`commandWrapperOf`). An
 * approval counts for its prefix only when its whole line passes both checks, no `run`,
 * `exec` or `x` follows the prefix, and the prefix does not end in an option that more
 * words follow.
 *
 * A refusal holds back proposals for the same program. One whose program cannot be told
 * holds back every command ({@link refusedProgram}). A refused read counts against every
 * source its path reaches or that would let it run; its path is read as written, with no
 * link followed. A refused publishing call counts against the repository it names in `owner`
 * and `repo`. Where the place of a refused call cannot be told, no source, or no
 * destination, grows if one could let that call run. Nothing here reads an eval result.
 * Pure: the caller hands in the records.
 */
import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import { type ActionClass, resolveActionClass } from "@crewhaus/permission-engine";
import {
  DESTINATION_TOOLS,
  commandWrapperOf,
  flagsOf,
  holdsRunWord,
  shipCommandFamilyOf,
} from "@crewhaus/permission-engine/authority";
import type { OperativeArg } from "@crewhaus/tool-catalog";
import { lexicalPathValues, operativeValuesOf } from "@crewhaus/tool-executor";
import {
  type OperativeValue,
  compilePattern,
  matchesPattern,
} from "@crewhaus/tool-permission-matcher";

/** How many approvals of one tool and scope, at least. */
export const GROWTH_MIN_APPROVALS = 12;
/** Over how many days, at least, from the first to the last. */
export const GROWTH_MIN_DAYS = 15;

const DAY_MS = 86_400_000;

/** A decided request, as the approvals store holds it. */
export type GrowthRecord = {
  readonly toolName: string;
  readonly input?: unknown;
  readonly createdAt: string;
  readonly decision?: "grant" | "deny";
  readonly decidedAt?: string;
  readonly resolvedBy?: string;
  readonly actionClass?: string;
  /** `people` when its conversation used private profile notes. */
  readonly sensitivity?: string;
};

/** The narrow limit a proposal would add to the agreement. */
export type GrowthLimit =
  | { readonly kind: "command"; readonly value: string }
  | { readonly kind: "source"; readonly value: string }
  | { readonly kind: "destination"; readonly value: string };

export type GrowthProposal = {
  readonly class: Exclude<ActionClass, "ship" | "govern">;
  readonly toolName: string;
  readonly limit: GrowthLimit;
  readonly approvals: number;
  readonly firstAt: string;
  readonly lastAt: string;
  /** The patch Setup › Authority opens with: the class key and the value it adds. */
  readonly patch: { readonly path: readonly string[]; readonly add: string };
  /** `sha256:` over the patch, so the edit opened is the one the item showed. */
  readonly patchDigest: string;
};

const COMMAND_TOOLS: ReadonlySet<string> = new Set(["Bash", "RunCommand"]);
/** A word a command prefix may hold: no shell syntax, no glob, no quote. */
const PLAIN_WORD = /^[A-Za-z0-9._:@/=+-]{1,64}$/;
/** A word that is an option (`-m`), a toolchain (`+nightly`) or a setting (`CI=1`). */
const OPTION_WORD = /^[-+]|=/;

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The command line a call runs, as its tool reads it, in the words the tool is handed, or
 * `undefined` when its input names none. `Bash` runs `command` and `RunCommand` runs
 * `argv`; the other tool's field says nothing about what runs.
 */
function commandWords(record: GrowthRecord): readonly string[] | undefined {
  if (!isRecord(record.input)) return undefined;
  if (record.toolName === "Bash") {
    const line = record.input["command"];
    return typeof line === "string" ? line.trim().split(/[ \t]+/) : undefined;
  }
  const argv = record.input["argv"];
  return Array.isArray(argv) && argv.every((w) => typeof w === "string") ? argv : undefined;
}

/** Whether a command, prefix or whole line, is one the agreement could list. */
const isListable = (command: string): boolean =>
  shipCommandFamilyOf(command) === undefined && commandWrapperOf(command) === undefined;

/**
 * The first two words of an approved command line, or `undefined` when it grows none: a
 * word with shell syntax, a line or a prefix the agreement could not list, a run word
 * after the prefix, or an input that also holds the other tool's field. Nor does a line
 * whose second word is an option, a setting or a toolchain and that goes on (`python -m
 * pytest`, `make CI=1 test`): its first two words do not say what was approved.
 */
function approvedPrefix(record: GrowthRecord): string | undefined {
  const other = record.toolName === "Bash" ? "argv" : "command";
  if (isRecord(record.input) && record.input[other] !== undefined) return undefined;
  const words = commandWords(record);
  if (words === undefined || words.length === 0) return undefined;
  if (!words.every((w) => PLAIN_WORD.test(w)) || holdsRunWord(words.slice(2))) return undefined;
  if (words.length > 2 && OPTION_WORD.test(words[1] ?? "")) return undefined;
  const prefix = words.slice(0, 2).join(" ");
  return isListable(prefix) && isListable(words.join(" ")) ? prefix : undefined;
}

/** A command's first word whose program can be told: a plain name or path. */
const PROGRAM_WORD = /^[A-Za-z0-9._+/\\-]+$/;
/** What makes a shell's line more than one plain command. */
const SHELL_SYNTAX = /[;&|()<>`'"$\r\n]/;

/** A program's name: the last part of its word, without an extension, in lower case. */
const programName = (word: string): string =>
  (word.split(/[\\/]/).pop() ?? "").replace(/(?!^)\.[^.]*$/, "").toLowerCase();

/**
 * The name of the program a refused command runs, or `undefined` when it cannot be told: a
 * command that cannot be read, a first word that is no plain name, a line with shell syntax,
 * or one {@link commandWrapperOf} refuses.
 */
function refusedProgram(record: GrowthRecord): string | undefined {
  const words = commandWords(record);
  const first = words?.[0];
  if (words === undefined || first === undefined || !PROGRAM_WORD.test(first)) return undefined;
  const line = words.join(" ");
  if (record.toolName === "Bash" && SHELL_SYNTAX.test(line)) return undefined;
  return commandWrapperOf(line) === undefined ? programName(first) || undefined : undefined;
}

/** The top directory a relative path names, as a source glob, or `undefined`. */
function pathSource(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  const raw = input["path"] ?? input["file_path"];
  if (typeof raw !== "string" || raw === "" || raw.startsWith("/") || raw.includes("..")) {
    return undefined;
  }
  const path = posix.normalize(raw);
  const top = path.split("/")[0] ?? "";
  // A file at the root, or the root itself (`./`), names no directory under it.
  if (!PLAIN_WORD.test(top) || top === path || top === ".") return undefined;
  return `${top}/**`;
}

/** The GitHub repository a publishing call names, as a destination, or `undefined`. */
function destination(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  const owner = input["owner"];
  const repo = input["repo"];
  const re = /^[A-Za-z0-9-]{1,39}$/;
  const name = /^[A-Za-z0-9._-]{1,100}$/;
  if (typeof owner === "string" && typeof repo === "string" && re.test(owner) && name.test(repo)) {
    return `github:${owner}/${repo}`;
  }
  if (typeof repo === "string" && /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(repo)) {
    return `github:${repo}`;
  }
  return undefined;
}

/** A repository as GitHub compares it: letter case and a `.git` at its end say nothing. */
const repositoryKey = (value: string): string => value.toLowerCase().replace(/\.git$/, "");

/** The fields a call may name its path in, for a tool that declares no path of its own. */
const PATH_ARGS: ReadonlyArray<OperativeArg> = [
  { field: "path", kind: "path" },
  { field: "file_path", kind: "path" },
];

/**
 * One path of a refused call as a deny rule reads it, in any letter case. An absolute one
 * cannot be placed, since the records do not say where the workspace is; it counts as one
 * outside, which every rule stops.
 */
const refusedPath = (raw: string): OperativeValue[] =>
  lexicalPathValues(raw).map((value) => ({
    ...value,
    // The place alone: `docs/../src/a.md` is under `src`.
    spellings: [],
    caseInsensitive: true,
    ...(win32.isAbsolute(raw) || /^[A-Za-z]:/.test(raw) ? { outsideWorkspace: true } : {}),
  }));

/** The tools a `github:` destination can let run. */
const REPOSITORY_TOOLS: ReadonlySet<string> = new Set([
  ...DESTINATION_TOOLS.github.tools,
  "WorkspacePublish",
]);

/** What a person refused, as the proposals are checked against it. */
type Refusals = {
  /** The names of the programs refused commands run. */
  readonly programs: Set<string>;
  /** Each refused read, as every value a rule reads of it. */
  readonly reads: (readonly OperativeValue[])[];
  readonly repositories: Set<string>;
  /** The kinds of limit that do not grow: a refused call's program or place cannot be told. */
  readonly untold: Set<GrowthLimit["kind"]>;
};

function addRefusal(refusals: Refusals, record: GrowthRecord): void {
  if (COMMAND_TOOLS.has(record.toolName)) {
    const program = refusedProgram(record);
    if (program === undefined) refusals.untold.add("command");
    else refusals.programs.add(program);
    return;
  }
  const cls = classOf(record);
  if (cls === "research") {
    const flags = flagsOf(record.toolName);
    const declared = (flags?.operativeArgs ?? []) as ReadonlyArray<OperativeArg>;
    const ownPath = declared.some((arg) => arg.kind === "path");
    // As the agreement writes it: a source lets a tool run that reads paths and no address.
    const sourced =
      ownPath && flags?.readOnly === true && !declared.some((arg) => arg.kind === "url");
    const args = ownPath ? declared : PATH_ARGS;
    const read = operativeValuesOf(args, record.input, { canonicalizePath: refusedPath }) ?? [];
    if (sourced && !read.some((v) => v.kind === "path")) refusals.untold.add("source");
    refusals.reads.push(sourced ? read : read.filter((v) => v.outsideWorkspace !== true));
  } else if (cls === "publish") {
    const place = destination(record.input);
    if (place !== undefined) refusals.repositories.add(repositoryKey(place));
    else if (REPOSITORY_TOOLS.has(record.toolName)) refusals.untold.add("destination");
  }
}

/** Whether a refusal holds `limit` back. */
function isRefused(refusals: Refusals, { kind, value }: GrowthLimit): boolean {
  if (refusals.untold.has(kind)) return true;
  if (kind === "command") return refusals.programs.has(programName(value.split(" ")[0] ?? ""));
  if (kind === "destination") return refusals.repositories.has(repositoryKey(value));
  const source = compilePattern(`Read(${value})`);
  const matches = (operativeValues: readonly OperativeValue[], polarity: "allow" | "restrict") =>
    matchesPattern(source, "Read", undefined, { operativeValues, polarity });
  // As a deny on the paths, the source stops every call that reads anything under it. As an
  // allow on the whole call, it also lets one run that names a store's record (`docs/token`).
  return refusals.reads.some(
    (read) =>
      matches(
        read.filter((v) => v.kind === "path"),
        "restrict",
      ) || matches(read, "allow"),
  );
}

function classOf(record: GrowthRecord): ActionClass {
  const flags = flagsOf(record.toolName);
  return resolveActionClass(record.toolName, {
    readOnly: flags?.readOnly ?? false,
    ...(flags?.scope !== undefined ? { scope: flags.scope } : {}),
  });
}

/** The class and limit one call would grow, or `undefined` when it grows none. */
function limitOf(
  record: GrowthRecord,
): { readonly cls: GrowthProposal["class"]; readonly limit: GrowthLimit } | undefined {
  if (COMMAND_TOOLS.has(record.toolName)) {
    const value = approvedPrefix(record);
    if (value === undefined) return undefined;
    return { cls: "draft", limit: { kind: "command", value } };
  }
  const cls = classOf(record);
  if (cls === "ship" || cls === "govern") return undefined;
  if (cls === "research") {
    const value = pathSource(record.input);
    return value === undefined ? undefined : { cls, limit: { kind: "source", value } };
  }
  if (cls === "publish") {
    const value = destination(record.input);
    return value === undefined ? undefined : { cls, limit: { kind: "destination", value } };
  }
  return undefined;
}

const PATCH_KEY: Readonly<Record<GrowthLimit["kind"], readonly string[]>> = {
  command: ["permissions", "authority", "classes", "draft", "commands"],
  source: ["permissions", "authority", "classes", "research", "sources"],
  destination: ["permissions", "authority", "classes", "publish", "destinations"],
};

/**
 * The proposals the records support: one per class, tool and scope, each approved at least
 * {@link GROWTH_MIN_APPROVALS} times over at least {@link GROWTH_MIN_DAYS} days by a person,
 * with no refusal that holds it back. Sorted by class, tool and value, so it is deterministic.
 */
export function mineAuthorityGrowth(records: readonly GrowthRecord[]): GrowthProposal[] {
  const groups = new Map<
    string,
    {
      cls: GrowthProposal["class"];
      tool: string;
      limit: GrowthLimit;
      times: number[];
    }
  >();
  const refusals: Refusals = {
    programs: new Set(),
    reads: [],
    repositories: new Set(),
    untold: new Set(),
  };
  for (const record of records) {
    if (record.decision === undefined || record.resolvedBy !== undefined) continue;
    if (record.decision === "deny") {
      addRefusal(refusals, record);
      continue;
    }
    // A proposal quotes the calls it grew from. A refusal above names none.
    if (record.sensitivity === "people") continue;
    const at = Date.parse(record.decidedAt ?? record.createdAt);
    if (!Number.isFinite(at)) continue;
    const found = limitOf(record);
    if (found === undefined) continue;
    const key = `${record.toolName}\u0000${found.limit.kind}\u0000${found.limit.value}`;
    const group = groups.get(key) ?? {
      cls: found.cls,
      tool: record.toolName,
      limit: found.limit,
      times: [],
    };
    group.times.push(at);
    groups.set(key, group);
  }
  const out: GrowthProposal[] = [];
  for (const group of groups.values()) {
    if (group.times.length < GROWTH_MIN_APPROVALS) continue;
    // A loop, not a spread: the approvals of one scope can be many.
    let first = Number.POSITIVE_INFINITY;
    let last = Number.NEGATIVE_INFINITY;
    for (const t of group.times) {
      if (t < first) first = t;
      if (t > last) last = t;
    }
    if (last - first < GROWTH_MIN_DAYS * DAY_MS || isRefused(refusals, group.limit)) continue;
    const patch = { path: PATCH_KEY[group.limit.kind], add: group.limit.value };
    out.push({
      class: group.cls,
      toolName: group.tool,
      limit: group.limit,
      approvals: group.times.length,
      firstAt: new Date(first).toISOString(),
      lastAt: new Date(last).toISOString(),
      patch,
      patchDigest: `sha256:${createHash("sha256").update(JSON.stringify(patch)).digest("hex")}`,
    });
  }
  return out.sort((a, b) =>
    `${a.class}\u0000${a.toolName}\u0000${a.limit.value}` <
    `${b.class}\u0000${b.toolName}\u0000${b.limit.value}`
      ? -1
      : 1,
  );
}
