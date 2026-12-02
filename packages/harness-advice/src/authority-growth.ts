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
 * (`shipCommandFamilyOf`) or starts with a program that runs another command it does not
 * fix (`commandWrapperOf`), and nothing here reads an eval result. Pure: the caller hands in the records.
 */
import { createHash } from "node:crypto";
import { type ActionClass, resolveActionClass } from "@crewhaus/permission-engine";
import {
  commandWrapperOf,
  flagsOf,
  shipCommandFamilyOf,
} from "@crewhaus/permission-engine/authority";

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

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The first two plain words of a command line, or `undefined` for one with shell syntax. */
function commandPrefix(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  const raw = input["command"] ?? input["argv"];
  const line = Array.isArray(raw) ? raw.join(" ") : raw;
  if (typeof line !== "string") return undefined;
  const words = line.trim().split(/\s+/);
  if (words.length === 0 || !words.every((w) => PLAIN_WORD.test(w))) return undefined;
  return words.slice(0, Math.min(2, words.length)).join(" ");
}

/** The top directory a relative path names, as a source glob, or `undefined`. */
function pathSource(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  const raw = input["path"] ?? input["file_path"];
  if (typeof raw !== "string" || raw === "" || raw.startsWith("/") || raw.includes("..")) {
    return undefined;
  }
  const top = raw.split("/")[0] ?? "";
  if (!PLAIN_WORD.test(top) || top === raw) return undefined;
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
    const value = commandPrefix(record.input);
    if (
      value === undefined ||
      shipCommandFamilyOf(value) !== undefined ||
      commandWrapperOf(value) !== undefined
    ) {
      return undefined;
    }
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
 * with no refusal of that scope. Sorted by class, tool and value, so it is deterministic.
 */
export function mineAuthorityGrowth(records: readonly GrowthRecord[]): GrowthProposal[] {
  const groups = new Map<
    string,
    {
      cls: GrowthProposal["class"];
      tool: string;
      limit: GrowthLimit;
      times: number[];
      refused: boolean;
    }
  >();
  for (const record of records) {
    if (record.decision === undefined || record.resolvedBy !== undefined) continue;
    const at = Date.parse(record.decidedAt ?? record.createdAt);
    if (!Number.isFinite(at)) continue;
    const found = limitOf(record);
    if (found === undefined) continue;
    const key = `${found.cls}\u0000${record.toolName}\u0000${found.limit.kind}\u0000${found.limit.value}`;
    const group = groups.get(key) ?? {
      cls: found.cls,
      tool: record.toolName,
      limit: found.limit,
      times: [],
      refused: false,
    };
    if (record.decision === "deny") group.refused = true;
    else group.times.push(at);
    groups.set(key, group);
  }
  const out: GrowthProposal[] = [];
  for (const group of groups.values()) {
    if (group.refused || group.times.length < GROWTH_MIN_APPROVALS) continue;
    // A loop, not a spread: the approvals of one scope can be many.
    let first = Number.POSITIVE_INFINITY;
    let last = Number.NEGATIVE_INFINITY;
    for (const t of group.times) {
      if (t < first) first = t;
      if (t > last) last = t;
    }
    if (last - first < GROWTH_MIN_DAYS * DAY_MS) continue;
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
