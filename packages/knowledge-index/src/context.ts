/**
 * One harness as the adapters read it, and the only ways they read a file: contained in the
 * harness directory per file, a link at the file's own name refused, capped, and never
 * written. A read that cannot be made answers nothing and leaves a note; it never throws a
 * whole list away.
 */
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  personalItemDigest,
  readDigestKey,
  readTouchedSessions,
  summaryFoldersWithin,
  touchedAnswerOf,
} from "@crewhaus/control-records";
import { harnessSpecName } from "@crewhaus/harness-lifecycle/knowledge-sync";
import { readHarnessEnvFiles } from "@crewhaus/harness-supervisor";
import {
  DEFAULT_TTL_DAYS,
  containedSessionRoot,
  harnessHoldsPeople,
  harnessSessionRoots,
} from "@crewhaus/session-store";
import { openForReadSync, resolveContained } from "@crewhaus/tool-safety/fs";

/** Which conversations used a person's profile, and their runs: asked one id at a time. */
export type TouchedSet = {
  readonly has: (session: string) => boolean;
  /** Whether a run is of such a conversation. */
  readonly ran: (run: string) => boolean;
  /** Whether there is any, or may be: false only when the records say there is none. */
  readonly any: boolean;
};

/** What an answer could not cover, and why: a code, and how many times. */
export type CoverageNote = {
  readonly code:
    | "unaddressable"
    | "not-listed"
    | "unreadable"
    | "outside-harness"
    | "customers-outside"
    | "document-source-failed"
    | "personal-unkeyed";
  readonly store: string;
  readonly count: number;
  readonly message: string;
};

/** A Thredz workspace, read through a client the caller supplies. */
export type ThredzSource = {
  readonly state: "live" | "cached";
  /** What the rows were read at, in the caller's words: another mark means other rows. */
  readonly mark?: string;
  list(): Promise<{
    readonly wiki?: readonly ThredzRow[];
    readonly records?: readonly ThredzRow[];
    readonly tasks?: readonly ThredzRow[];
    /** How many more there are whose id no item can have. */
    readonly unaddressable?: number;
  }>;
};

/** One Thredz row: an id, a name, and where it is kept. */
export type ThredzRow = {
  readonly id: string;
  readonly title: string;
  readonly updatedAt?: string;
  readonly version?: number;
  readonly status?: string;
  readonly space?: string;
  readonly role?: string;
  readonly tags?: readonly string[];
};

export type HarnessReadOptions = {
  readonly harnessDir: string;
  /** The harness's own id (`hrn_<16 hex>`), or a stand-in for one that has none yet. */
  readonly hrn: string;
  readonly harnessName?: string;
  /**
   * The state folder, relative to `harnessDir`, for the readers that go by the store roots
   * (`storeRoots`): `.` when `harnessDir` is itself a state directory, a copy of one say, so
   * that nothing around it is read. Default `.crewhaus`.
   */
  readonly stateDirName?: string;
  readonly now?: () => Date;
  /** Where customers' stores are kept, when the deployment moved them. Default `.crewhaus/tenants`. */
  readonly tenantsRoot?: string;
  readonly thredz?: ThredzSource;
  /** Home's root, for a search provider whose rows Home folds under it. Never opened here. */
  readonly hangarRoot?: string;
  /** Whether a run counts as a use. Home leaves out the runs that are about a person. */
  readonly countsRun?: (run: string) => boolean;
  /** How long a session log is kept, in days. Default: the harness's own policy, else 30. */
  readonly sessionMaxAgeDays?: number;
};

/** The id a harness that was never registered is read under; it is never written. */
export const UNREGISTERED_HRN = "hrn_0000000000000000";

/** Where a harness keeps its sessions. */
export const SESSIONS_REL = ".crewhaus/sessions";

/** Files past this are left out with a note rather than buffered. */
const READ_MAX_BYTES = 64 * 1024 * 1024;

export class HarnessRead {
  readonly dir: string;
  readonly hrn: string;
  readonly name: string;
  readonly now: () => Date;
  readonly stateDirName: string;
  readonly tenantsRoot: string;
  readonly thredz: ThredzSource | undefined;
  readonly hangarRoot: string | undefined;
  readonly countsRun: ((run: string) => boolean) | undefined;
  readonly sessionMaxAgeDays: number;
  private readonly noted: Map<string, CoverageNote>;

  constructor(opts: HarnessReadOptions) {
    this.dir = opts.harnessDir;
    this.hrn = opts.hrn;
    this.now = opts.now ?? (() => new Date());
    this.stateDirName = opts.stateDirName ?? ".crewhaus";
    this.tenantsRoot = opts.tenantsRoot ?? join(this.stateDirName, "tenants");
    this.thredz = opts.thredz;
    this.hangarRoot = opts.hangarRoot;
    this.countsRun = opts.countsRun;
    this.noted = new Map();
    this.name = opts.harnessName ?? harnessSpecName(opts.harnessDir) ?? "harness";
    this.sessionMaxAgeDays = opts.sessionMaxAgeDays ?? this.policyDays();
  }

  /** `sessions.maxAgeDays`, read leniently: a file the sweep would refuse still says 30 here. */
  private policyDays(): number {
    const days = (this.policy() as { sessions?: { maxAgeDays?: unknown } } | undefined)?.sessions
      ?.maxAgeDays;
    return typeof days === "number" && Number.isFinite(days) && days > 0 ? days : DEFAULT_TTL_DAYS;
  }

  private retention: { readonly policy: Record<string, unknown> | undefined } | undefined;

  /** `.crewhaus/retention.json`, read once per read of the harness. */
  private policy(): Record<string, unknown> | undefined {
    this.retention ??= { policy: this.json(join(".crewhaus", "retention.json")) };
    return this.retention.policy;
  }

  /** The sessions the retention policy pins: never removed by its sweep. */
  pinnedSessions(): ReadonlySet<string> {
    const pins = this.policy()?.["pins"];
    return new Set(
      Array.isArray(pins) ? pins.filter((pin): pin is string => typeof pin === "string") : [],
    );
  }

  private touched: TouchedSet | undefined;

  /**
   * The conversations here that used a person's profile: no summary, working state or
   * source is listed from them, and what was captured in them is listed only as a
   * content-free row. When the people records cannot be read whole, every conversation
   * counts as one, with a note. Read once per read of the harness.
   *
   * The session logs are read in every folder that holds some (session-store
   * `harnessSessionRoots`). When one of them can't be, on a harness that holds people
   * records, every conversation counts as one.
   */
  touchedSessions(): TouchedSet {
    if (this.touched === undefined) {
      const { vars } = readHarnessEnvFiles(this.dir);
      const sessionRoot = harnessSessionRoots(this.dir, vars);
      const summaries = () => summaryFoldersWithin(join(this.dir, ".crewhaus"));
      const read =
        sessionRoot === undefined
          ? undefined
          : readTouchedSessions(this.dir, { sessionRoot, summaries });
      const answer = read === undefined ? undefined : touchedAnswerOf(read);
      const untold = answer?.undetermined ?? harnessHoldsPeople(this.dir, () => vars);
      if (untold) {
        this.note(
          "unreadable",
          "people",
          "The record of which conversations used a person's profile could not be read whole, so every conversation here is treated as one that did.",
        );
        this.touched = { has: () => true, ran: () => true, any: true };
      } else {
        const named = answer?.sessions ?? new Set<string>();
        const runs = new Set(read?.runs);
        this.touched = {
          has: (id) => named.has(id),
          ran: (run) => runs.has(run),
          any: named.size > 0,
        };
      }
    }
    return this.touched;
  }

  private sessions: { readonly rel: string | undefined } | undefined;

  /**
   * The harness's own sessions folder, or `undefined`, with a note, when the folder there
   * belongs to something else once every link is followed: outside the harness, or inside
   * another harness nested in it.
   */
  sessionsRel(): string | undefined {
    if (this.sessions === undefined) {
      const own = containedSessionRoot(this.dir, {}) !== undefined;
      if (!own) {
        this.note(
          "outside-harness",
          "sessions",
          "The sessions folder here does not belong to this harness.",
        );
      }
      this.sessions = { rel: own ? SESSIONS_REL : undefined };
    }
    return this.sessions.rel;
  }

  private handleKey: Promise<CryptoKey | undefined> | undefined;

  /**
   * The opaque handle a row of personal data carries in place of its own id: a keyed digest
   * of the id under the harness's digest key, shaped as the store's ids are (`mem_`, `h` or
   * `p` and 16 hex), so no part of a content hash is shown. `undefined` when the harness has no
   * readable key: the read never makes one.
   */
  async personalHandle(localId: string, shape: "mem_" | "h" | "p"): Promise<string | undefined> {
    this.handleKey ??= readDigestKey(this.dir).then((read) =>
      read.state === "present" ? read.hmac : undefined,
    );
    const key = await this.handleKey;
    if (key === undefined) return undefined;
    return `${shape}${await personalItemDigest(key, localId)}`;
  }

  note(code: CoverageNote["code"], store: string, message: string, times = 1): void {
    const at = `${code}\0${store}`;
    const before = this.noted.get(at);
    this.noted.set(at, { code, store, message, count: (before?.count ?? 0) + times });
  }

  notes(): readonly CoverageNote[] {
    return [...this.noted.values()].sort((a, b) =>
      `${a.store}\0${a.code}` < `${b.store}\0${b.code}` ? -1 : 1,
    );
  }

  /** The whole text of one file, or `undefined`. A file that is there and cannot be read is noted. */
  text(rel: string, store = "harness"): string | undefined {
    const read = openForReadSync(this.dir, rel, {
      maxBytes: READ_MAX_BYTES,
      followLeafSymlink: false,
    });
    if (read.ok && !read.truncated) return read.text;
    if (read.ok || read.code !== "not-found") {
      this.note("unreadable", store, "A file here could not be read, so it is left out.");
    }
    return undefined;
  }

  /** The non-blank lines of one JSONL file, each parsed to an object; what does not parse is skipped. */
  records(rel: string, store: string): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    for (const line of (this.text(rel, store) ?? "").split("\n")) {
      if (line.trim() === "") continue;
      try {
        const value = JSON.parse(line) as unknown;
        if (typeof value === "object" && value !== null && !Array.isArray(value)) {
          out.push(value as Record<string, unknown>);
        }
      } catch {
        // A torn or foreign line.
      }
    }
    return out;
  }

  /** One JSON object, or `undefined`. */
  json(rel: string, store = "harness"): Record<string, unknown> | undefined {
    const text = this.text(rel, store);
    if (text === undefined) return undefined;
    try {
      const value = JSON.parse(text) as unknown;
      return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** Where a directory is, inside the harness; `undefined` when it is absent or leads out. */
  directory(rel: string, store = "harness"): string | undefined {
    const at = resolveContained(this.dir, rel);
    if (!at.ok) {
      if (at.code !== "not-found") {
        this.note("outside-harness", store, "This part is kept outside the harness's folder.");
      }
      return undefined;
    }
    try {
      return lstatSync(at.real).isDirectory() ? at.real : undefined;
    } catch {
      return undefined;
    }
  }

  /** The names in a contained directory, sorted: regular files or directories, never links. */
  names(rel: string, kind: "files" | "dirs", store = "harness"): string[] {
    const dir = this.directory(rel, store);
    if (dir === undefined) return [];
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((entry) => (kind === "files" ? entry.isFile() : entry.isDirectory()))
        .map((entry) => entry.name)
        .sort();
    } catch {
      return [];
    }
  }

  /** `size:mtime` of what is at `rel`, or `-` when nothing is: how a changed store is noticed. */
  sourceMark(rel: string): string {
    const at = resolveContained(this.dir, rel, { followLeaf: false });
    if (!at.ok) return "-";
    try {
      const stats = lstatSync(at.real);
      return `${stats.isDirectory() ? "d" : stats.size}:${stats.mtimeMs}`;
    } catch {
      return "-";
    }
  }

  /** The modification time of a file, or `undefined`. */
  modifiedAt(rel: string): Date | undefined {
    const at = resolveContained(this.dir, rel, { followLeaf: false });
    if (!at.ok) return undefined;
    try {
      const stats = lstatSync(at.real);
      return stats.isFile() ? stats.mtime : undefined;
    } catch {
      return undefined;
    }
  }
}

/** A path under a harness, with forward slashes on every platform. */
export function relOf(first: string, ...rest: readonly string[]): string {
  // One part at a time: a list is never spread into `join`.
  let at = join(first);
  for (const part of rest) at = join(at, part);
  return at.split("\\").join("/");
}
