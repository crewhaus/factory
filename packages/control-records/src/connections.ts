/**
 * Repository connections and the bindings that tie them to a harness (#515, module brief
 * 324 § "The connection store").
 *
 * - **The connection log**: `<hangarRoot>/connections/NNNNNN.jsonl`, segments on their own
 *   lock, folded through the `connection` machine. A line holds ids, a keyed digest of the
 *   subject, states, codes and times: never a repository's name or a folder's path.
 * - **The subjects**: `<hangarRoot>/connections/subjects.json` (`0600`, rewritten whole under
 *   the log's lock, guarded by its `rev`): what each connection names, for the people who may
 *   see it. The change that removes a connection removes its name.
 * - **The binding file**: `.crewhaus/run/control/connections.json` in a harness (`0600`,
 *   under the control lock, guarded by its `rev`): which connection the harness reads under
 *   which name, and its last sync. A file that cannot be read is never written.
 *
 * The build's own `repositories:` block is checked against a binding by the command that
 * binds it, which can read the build's bindings; this module holds formats and locks only.
 * Every field name here reads as plain data to the masker: no value is a credential, and a
 * credential is named by the variable that holds it, never by its value.
 */
import { unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  CONNECTION_BINDING_RE as BINDING_NAME_RE,
  CONNECTION_API_ORIGIN_RE,
  CONNECTION_KINDS,
  CONNECTION_KIND_ENTRY,
  CONNECTION_KIND_STATES,
  CONNECTION_MACHINE,
  CONNECTION_PROVIDERS,
  CONNECTION_SCOPES,
  CONNECTION_STATES,
  type ConnectionCredentialRef,
  type ConnectionKind,
  type ConnectionProvider,
  type ConnectionScope,
  type ConnectionState,
  GITHUB_ACCESS,
  GITHUB_ACCOUNTS,
  GITHUB_PERMISSION_KEYS,
  type GithubAccess,
  type GithubAccount,
  isId,
  isStoredActor,
} from "@crewhaus/control-contract";
import { ensureDirContained, writeFileSafe } from "@crewhaus/tool-safety/fs";
import { ensureDigestKey, keyedDigest } from "./digest";
import { readWholeRecord } from "./fail-closed";
import { RecordsBusyError, withControlLock } from "./io";
import { type FoldAnswer, foldStates, withLedgerLock } from "./ledger";
import { type Ledger, controlPaths, harnessLedger } from "./paths";
import { BINDINGS_WORDS, type WriteTrouble, connectionsTrouble, troubleOf } from "./trouble";

/**
 * A binding's name: the grammar a `repositories:` key takes, one constant for both.
 *
 * First consumers: the binding file's checks here, and tool-work's `repositories:` registrar.
 */
export const CONNECTION_BINDING_RE = BINDING_NAME_RE;

const CONNECTIONS_DIR = "connections";
const SUBJECTS_FILE = join(CONNECTIONS_DIR, "subjects.json");
const GRANTS_FILE = join(CONNECTIONS_DIR, "grants.json");
const HOME_BINDINGS_FILE = join(CONNECTIONS_DIR, "installation-bindings.json");
const HOME_BINDINGS_MAX_BYTES = 1024 * 1024;
const GRANTS_MAX_BYTES = 256 * 1024;
const SUBJECT_KEY_FILE = join(CONNECTIONS_DIR, "keys", "subject.key");
/** Room for ten thousand names, each as long as a name can be. */
const SUBJECTS_MAX_BYTES = 8 * 1024 * 1024;
const BINDINGS_MAX_BYTES = 256 * 1024;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const SUBJECT_LABEL = "connection-subject";

/** The label of a connection subject's digest. Stored digests join forever: a pin.  *
 * First consumer: {@link connectionSubjectDigest}.
 */
export const CONNECTION_SUBJECT_LABEL = SUBJECT_LABEL;

/**
 * Write one of this module's records whole, `0600`. A body larger than its reader takes is
 * refused before it is written, so the file that is there stays readable.
 */
function storeWhole(root: string, rel: string, body: object, maxBytes: number) {
  const text = `${JSON.stringify(body, null, 2)}\n`;
  if (Buffer.byteLength(text) > maxBytes) {
    return {
      ok: false as const,
      reason: `${rel} would be larger than ${maxBytes} bytes, so it was left as it is`,
    };
  }
  return writeFileSafe(root, rel, text, { overwrite: true, createParents: true, mode: 0o600 });
}

/** The connection log of Home at `hangarRoot`, on the `connection` machine.  *
 * First consumers: control-service's connection commands and the creation reconcilers.
 */
export function connectionsLedger(hangarRoot: string): Ledger {
  return {
    root: hangarRoot,
    records: { dir: CONNECTIONS_DIR },
    lock: join(CONNECTIONS_DIR, "lock"),
    claims: join(CONNECTIONS_DIR, "claims"),
    machine: "connection",
  };
}

/** A GitHub permission an installation holds, or a binding's lease is narrowed to. */
export type GithubPermissionLevel = "read" | "write";

/** What a GitHub App line carries: GitHub's numbers and the owner's choices. Never a secret. */
export type GithubAppFields = {
  readonly appId?: number;
  readonly accountId?: number;
  readonly accountType?: GithubAccount;
  readonly access?: GithubAccess;
  readonly issuesWrite?: boolean;
  /** Whether GitHub sends this app's events to Home's public address. */
  readonly webhooks?: boolean;
};

/** What an installation line carries. */
export type GithubInstallationFields = {
  /** The app it is an installation of (`con_…`, a `github-app`). */
  readonly app?: string;
  readonly installationId?: number;
  readonly selection?: "all" | "selected";
  readonly permissions?: Readonly<Partial<Record<string, GithubPermissionLevel>>>;
};

/** What a repository line an installation backs carries. */
export type InstalledRepositoryFields = {
  /** The installation (`con_…`) that reaches it. */
  readonly installation?: string;
  /** GitHub's numeric id of the repository. */
  readonly repoId?: number;
};

/** One connection log line. Every value is an id, a digest, a number, a code or a time. */
export type ConnectionLine = {
  readonly v: 1;
  readonly at: string;
  readonly id: string;
  readonly event: "added" | "state" | "removed";
  readonly state: ConnectionState;
  readonly kind: ConnectionKind;
  readonly provider: ConnectionProvider;
  /** The stored actor that added it: `prn_…` or `local:#<digest>`. */
  readonly owner: string;
  readonly cmd?: string;
  readonly credentialRef?: ConnectionCredentialRef;
  /** A keyed digest of what it names, so two connections to one repository are found. */
  readonly subjectDigest: string;
} & GithubAppFields &
  GithubInstallationFields &
  InstalledRepositoryFields;

const COMMON_KEYS = [
  "v",
  "at",
  "id",
  "event",
  "state",
  "kind",
  "provider",
  "owner",
  "cmd",
  "subjectDigest",
] as const;

/** The keys a line of each kind may hold: no other key is written or read. */
const LINE_KEYS: Readonly<Record<ConnectionKind, ReadonlySet<string>>> = {
  repository: new Set([...COMMON_KEYS, "credentialRef", "installation", "repoId"]),
  "github-app": new Set([
    ...COMMON_KEYS,
    "appId",
    "accountId",
    "accountType",
    "access",
    "issuesWrite",
    "webhooks",
  ]),
  "github-installation": new Set([
    ...COMMON_KEYS,
    "app",
    "installationId",
    "accountId",
    "selection",
    "permissions",
  ]),
};

const POSITIVE_ID = (value: unknown): boolean =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export type ConnectionWrite =
  | {
      readonly ok: true;
      /** Why Home still has a binding to a connection this removed, when it does. */
      readonly bindingsLeft?: string;
    }
  | ({
      readonly ok: false;
      readonly code: "invalid" | "conflict" | "unavailable";
    } & WriteTrouble);

function credentialRefProblem(ref: unknown): string | undefined {
  if (ref === undefined) return undefined;
  if (typeof ref !== "object" || ref === null) {
    return "a credential is named by the variable that holds it: {kind: env, name}";
  }
  const r = ref as Record<string, unknown>;
  if (r["kind"] === "installation") {
    if (typeof r["connection"] !== "string" || !isId("con", r["connection"])) {
      return "an installation credential names its installation, con_…";
    }
    if (!POSITIVE_ID(r["repoId"])) return "an installation credential names its repository's id";
    return Object.keys(ref).every((k) => k === "kind" || k === "connection" || k === "repoId")
      ? undefined
      : "an installation credential holds its kind, connection and repoId only";
  }
  if (r["kind"] !== "env") {
    return "a credential is named by the variable that holds it: {kind: env, name}";
  }
  if (typeof r["name"] !== "string" || !ENV_NAME_RE.test(r["name"])) {
    return "a credential's variable is a name, written without a $";
  }
  return Object.keys(ref).every((k) => k === "kind" || k === "name")
    ? undefined
    : "a credential reference holds its kind and name only";
}

/** Why a line's own fields are not its kind's, or `undefined`. */
function kindFieldsProblem(line: ConnectionLine): string | undefined {
  if (line.kind === "github-app") {
    if (line.provider !== "github") return "a GitHub App is on github";
    if (line.appId !== undefined && !POSITIVE_ID(line.appId))
      return "an app's id is GitHub's number";
    if (line.accountId !== undefined && !POSITIVE_ID(line.accountId))
      return "an account's id is GitHub's number";
    if (
      line.accountType !== undefined &&
      !(GITHUB_ACCOUNTS as readonly string[]).includes(line.accountType)
    ) {
      return "an app is a personal account's or an organization's";
    }
    if (!(GITHUB_ACCESS as readonly unknown[]).includes(line.access))
      return "an app says what harnesses may do";
    if (typeof line.issuesWrite !== "boolean")
      return "an app says whether harnesses comment on issues";
    if (typeof line.webhooks !== "boolean") return "an app says whether GitHub sends it events";
    // A created app knows its number.
    if (
      line.state !== "creating" &&
      line.state !== "failed" &&
      line.state !== "removed" &&
      line.appId === undefined
    ) {
      return "a created app names GitHub's number for it";
    }
    return undefined;
  }
  if (line.kind === "github-installation") {
    if (line.provider !== "github") return "an installation is on github";
    if (typeof line.app !== "string" || !isId("con", line.app))
      return "an installation names its app, con_…";
    // A requested installation waits for an owner's approval before GitHub numbers it.
    const unnumbered =
      line.state === "pending" || line.state === "waiting" || line.state === "removed";
    if (!(unnumbered && line.installationId === undefined) && !POSITIVE_ID(line.installationId)) {
      return "an installation's id is GitHub's number";
    }
    if (line.accountId !== undefined && !POSITIVE_ID(line.accountId))
      return "an account's id is GitHub's number";
    if (line.selection !== "all" && line.selection !== "selected") {
      return "an installation reaches all of an account's repositories or selected ones";
    }
    const permissions = line.permissions;
    if (typeof permissions !== "object" || permissions === null || Array.isArray(permissions)) {
      return "an installation lists its permissions";
    }
    for (const [key, level] of Object.entries(permissions)) {
      if (
        !(GITHUB_PERMISSION_KEYS as readonly string[]).includes(key) ||
        (level !== "read" && level !== "write")
      ) {
        return "an installation's permissions are GitHub's keys, read or write";
      }
    }
    return undefined;
  }
  if (line.installation !== undefined || line.repoId !== undefined) {
    if (line.provider !== "github")
      return "only a hosted repository is reached through an installation";
    if (typeof line.installation !== "string" || !isId("con", line.installation)) {
      return "a repository an installation reaches names it, con_…";
    }
    if (!POSITIVE_ID(line.repoId))
      return "a repository an installation reaches names GitHub's id for it";
    const ref = line.credentialRef;
    if (
      ref !== undefined &&
      (ref.kind !== "installation" ||
        ref.connection !== line.installation ||
        ref.repoId !== line.repoId)
    ) {
      return "a repository an installation reaches is credentialed by that installation";
    }
  }
  return undefined;
}

/** Why a line is not one the log takes, or `undefined`.  *
 * First consumer: {@link appendConnection}.
 */
export function connectionLineProblem(line: ConnectionLine): string | undefined {
  if (!(CONNECTION_KINDS as readonly string[]).includes(line.kind)) {
    return "a connection is a repository's, a GitHub App's or an installation's";
  }
  const keys = LINE_KEYS[line.kind];
  const stray = Object.keys(line).filter((key) => !keys.has(key));
  if (stray.length > 0) return `a connection line has keys outside the set: ${stray.join(", ")}`;
  if (line.v !== 1 || Number.isNaN(Date.parse(line.at))) return "a connection line is v1, timed";
  if (!isId("con", line.id)) return "a connection is named con_ and a ULID";
  if (!["added", "state", "removed"].includes(line.event)) return "unknown connection event";
  if (!(CONNECTION_STATES as readonly string[]).includes(line.state))
    return "unknown connection state";
  if (!(CONNECTION_PROVIDERS as readonly string[]).includes(line.provider)) {
    return "a repository is on github or a local folder";
  }
  if (!isStoredActor(line.owner)) return "a connection's owner is a stored actor";
  if (line.cmd !== undefined && !isId("cmd", line.cmd)) return "a receipt is named cmd_…";
  if (!/^[0-9a-f]{64}$/.test(line.subjectDigest)) return "a subject is kept as its digest";
  return credentialRefProblem(line.credentialRef) ?? kindFieldsProblem(line);
}

/**
 * Whether the machine takes `to` after `from` for a connection of `kind`: a first line is
 * `added` in its kind's entry state, and a later one a listed move of the same kind, to a
 * state that kind has.
 */
function allowedLine(
  current: { readonly state: string; readonly kind: unknown } | undefined,
  line: ConnectionLine,
): boolean {
  if (current === undefined) {
    return line.event === "added" && line.state === CONNECTION_KIND_ENTRY[line.kind];
  }
  if (line.event === "added") return false;
  // A record with no kind is a repository's: the log held only those before kinds existed.
  const kind = typeof current.kind === "string" ? current.kind : "repository";
  if (kind !== line.kind) return false;
  if (!(CONNECTION_KIND_STATES[line.kind] as readonly string[]).includes(line.state)) return false;
  const moves = (CONNECTION_MACHINE.transitions as Readonly<Record<string, readonly string[]>>)[
    current.state
  ];
  return moves?.includes(line.state) ?? false;
}

/**
 * Append one line under the log's lock, after a fold: a move the machine does not allow,
 * from the state the log holds now, is refused `conflict` and writes nothing.
 *
 * First consumers: control-service's `connections.*` commands.
 */
export async function appendConnection(
  hangarRoot: string,
  line: ConnectionLine,
): Promise<ConnectionWrite> {
  const done = await changeConnections(hangarRoot, (held) => held.append(line));
  if (!done.ok) return done;
  return done.value.ok && done.bindingsLeft !== undefined
    ? { ok: true, bindingsLeft: done.bindingsLeft }
    : done.value;
}

/** Home's connections while their log is held: what a change is decided from, and made with. */
export type HeldConnections = {
  /** Every connection, every kind, removed included, with this change's own lines applied. */
  readonly records: ReadonlyMap<string, ConnectionRecord>;
  /** What each connection names, with this change's own names applied. */
  readonly subjects: ReadonlyMap<string, ConnectionSubject>;
  /**
   * Take one line, when the machine allows it from the state it has here. A line that
   * removes a connection removes its name with it.
   */
  readonly append: (line: ConnectionLine) => ConnectionWrite;
  /** Set what a connection names, or remove it. */
  readonly name: (con: string, subject: ConnectionSubject | null) => void;
};

/** A change while it is being decided: what `change` is handed, and what it took so far. */
function holding(hangarRoot: string, ledger: ReturnType<typeof connectionsLedger>) {
  const fold = foldStates(ledger);
  if (!fold.ok) return { ok: false as const, reason: fold.reason };
  const states = new Map<string, { readonly state: string; readonly kind: unknown }>();
  const records = new Map<string, ConnectionRecord>();
  for (const object of fold.objects.values()) {
    states.set(object.id, { state: object.state ?? "", kind: object.record["kind"] });
    const record = recordOf(object.id, object.record);
    if (record !== undefined) records.set(object.id, record);
  }
  const read = readSubjects(hangarRoot);
  const subjects = new Map<string, ConnectionSubject>(
    read.state === "present" ? Object.entries(read.subjects) : [],
  );
  const took = { lines: [] as ConnectionLine[], named: false, dropped: false };
  const drop = (con: string): void => {
    if (subjects.delete(con)) took.dropped = true;
  };
  const held: HeldConnections = {
    records,
    subjects,
    append: (line) => {
      const problem = connectionLineProblem(line);
      if (problem !== undefined) return { ok: false, code: "invalid", reason: problem };
      const current = states.get(line.id);
      if (!allowedLine(current, line)) {
        return {
          ok: false,
          code: "conflict",
          reason: `A connection that is ${current?.state ?? "not there"} cannot be ${line.state}.`,
        };
      }
      took.lines.push(line);
      states.set(line.id, { state: line.state, kind: line.kind });
      const record = recordOf(line.id, line);
      if (record !== undefined) records.set(line.id, record);
      if (line.state === "removed") drop(line.id);
      return { ok: true };
    },
    name: (con, subject) => {
      if (subject === null) return drop(con);
      took.named = true;
      subjects.set(con, subject);
    },
  };
  /** Every name this change leaves, but a removed connection's. */
  const names = (): Record<string, ConnectionSubject> =>
    Object.fromEntries([...subjects].filter(([con]) => states.get(con)?.state !== "removed"));
  const stateOf = (con: string): string | undefined => states.get(con)?.state;
  return { ok: true as const, held, took, read, names, stateOf };
}

/**
 * Whether `change` would write anything to Home's connections as they are now. Runs it on a
 * copy: nothing is written and no lock is taken, so {@link changeConnections} decides again.
 * `undefined` when the records cannot be read.
 *
 * First consumer: Home's GitHub sweep, which writes a receipt only for a sync that changes
 * something.
 */
export function connectionsWouldChange(
  hangarRoot: string,
  change: (held: HeldConnections) => unknown,
): boolean | undefined {
  const open = holding(hangarRoot, connectionsLedger(hangarRoot));
  if (!open.ok) return undefined;
  change(open.held);
  return open.took.named || open.took.dropped || open.took.lines.length > 0;
}

/**
 * Read Home's connections and change them as one step, under the log's lock: `change` sees
 * the records as they are now, so two callers that find the same thing missing record it
 * once. What it names is written first, then every line it took, after one fold. Nothing is
 * written when `change` throws, or when a subject it names cannot be.
 *
 * A removal never waits for the names file: a change that only removes writes its lines, and
 * then the names without the ones that went. A name that could not be taken out then goes
 * with the next write of the file.
 *
 * Home's bindings to a connection that is removed go in the same step, whoever removed it:
 * they give no access any more, and every reader of Home's record takes a binding for access.
 * When they cannot be dropped the removal stands, and `bindingsLeft` says why. One that is
 * only `unreachable` keeps its bindings.
 *
 * First consumers: {@link appendConnection}, and `@crewhaus/github-app`'s sync and disconnect.
 */
export async function changeConnections<T>(
  hangarRoot: string,
  change: (held: HeldConnections) => T,
): Promise<
  | {
      readonly ok: true;
      readonly value: T;
      /** Why Home still has a binding to a connection that is removed, when it does. */
      readonly bindingsLeft?: string;
    }
  | {
      readonly ok: false;
      readonly code: "unavailable";
      readonly reason: string;
      /** {@link WriteTrouble}: for a head's own log. */
      readonly detail?: string;
    }
> {
  const ledger = connectionsLedger(hangarRoot);
  const unavailable = (reason: string) => ({
    done: { ok: false as const, code: "unavailable" as const, reason },
  });
  try {
    const answer = await withLedgerLock(ledger, (lockedAppend) => {
      const open = holding(hangarRoot, ledger);
      if (!open.ok) return unavailable(open.reason);
      const { read, names, took } = open;
      const rev = (read.state === "present" ? read.rev : 0) + 1;
      const value = change(open.held);
      if (took.named) {
        if (read.state === "unreadable") {
          return unavailable(`${read.reason}; it was left as it is: repair or remove it by hand`);
        }
        const wrote = storeSubjects(hangarRoot, rev, names());
        if (!wrote.ok) return unavailable(wrote.reason);
      }
      for (const line of took.lines) {
        const written = lockedAppend(line);
        if (!written.ok) return unavailable(written.reason);
      }
      if (took.dropped && !took.named) storeSubjects(hangarRoot, rev, names());
      const bindingsLeft = dropRemovedBindings(
        hangarRoot,
        (con) => open.stateOf(con) === "removed",
        took.lines.some((line) => line.state === "removed"),
      );
      return {
        done: {
          ok: true as const,
          value,
          ...(bindingsLeft !== undefined ? { bindingsLeft } : {}),
        },
      };
    });
    return "done" in answer
      ? answer.done
      : { ok: false, code: "unavailable", ...connectionsTrouble(answer) };
  } catch (err) {
    return { ok: false, code: "unavailable", ...connectionsTrouble(err) };
  }
}

/** A connection as the log says it is. */
export type ConnectionRecord = {
  readonly id: string;
  readonly kind: ConnectionKind;
  readonly state: ConnectionState;
  readonly provider: ConnectionProvider;
  readonly owner: string;
  readonly credentialRef?: ConnectionCredentialRef;
  readonly subjectDigest: string;
  /** The newest applied line's time. */
  readonly at: string;
} & GithubAppFields &
  GithubInstallationFields &
  InstalledRepositoryFields;

/** The fields a kind's line repeats, from the record, for a move written whole. */
const KIND_FIELDS: Readonly<Record<ConnectionKind, readonly string[]>> = {
  repository: ["credentialRef", "installation", "repoId"],
  "github-app": ["appId", "accountId", "accountType", "access", "issuesWrite", "webhooks"],
  "github-installation": ["app", "installationId", "accountId", "selection", "permissions"],
};

/**
 * The line that moves `record` to `state`: every field the record holds, repeated, with
 * `patch` over it (a field the move learns, an app's number say).
 *
 * First consumers: control-service's connection commands and `@crewhaus/github-app`.
 */
export function connectionLineFrom(
  record: ConnectionRecord,
  move: {
    readonly event: "state" | "removed";
    readonly state: ConnectionState;
    readonly at: string;
    readonly cmd?: string;
    readonly patch?: GithubAppFields & GithubInstallationFields & InstalledRepositoryFields;
  },
): ConnectionLine {
  const kept: Record<string, unknown> = {};
  for (const field of KIND_FIELDS[record.kind]) {
    const value = (record as Record<string, unknown>)[field];
    if (value !== undefined) kept[field] = value;
  }
  return {
    v: 1,
    at: move.at,
    id: record.id,
    event: move.event,
    state: move.state,
    kind: record.kind,
    provider: record.provider,
    owner: record.owner,
    ...(move.cmd !== undefined ? { cmd: move.cmd } : {}),
    subjectDigest: record.subjectDigest,
    ...kept,
    ...(move.patch ?? {}),
  } as ConnectionLine;
}

export type ConnectionsFold =
  | {
      readonly ok: true;
      /** Newest first, at most `cap`; removed ones only when asked for. */
      readonly connections: readonly ConnectionRecord[];
      readonly total: number;
      readonly truncated: boolean;
      /** Lines the machine refused, and lines that did not parse: counted, never applied. */
      readonly anomalies: number;
      readonly gaps: number;
    }
  | { readonly ok: false; readonly reason: string };

function recordOf(
  id: string,
  row: Readonly<Record<string, unknown>>,
): ConnectionRecord | undefined {
  const { state, provider, owner, credentialRef, subjectDigest, at } = row;
  // A line written before kinds existed is a repository's.
  const kind = row["kind"] === undefined ? "repository" : row["kind"];
  if (
    typeof state !== "string" ||
    typeof kind !== "string" ||
    !(CONNECTION_KINDS as readonly string[]).includes(kind) ||
    typeof provider !== "string" ||
    !(CONNECTION_PROVIDERS as readonly string[]).includes(provider) ||
    typeof owner !== "string" ||
    typeof subjectDigest !== "string" ||
    typeof at !== "string" ||
    credentialRefProblem(credentialRef) !== undefined
  ) {
    return undefined;
  }
  const kept: Record<string, unknown> = {};
  for (const field of KIND_FIELDS[kind as ConnectionKind]) {
    if (field === "credentialRef") continue;
    if (row[field] !== undefined) kept[field] = row[field];
  }
  return {
    id,
    kind: kind as ConnectionKind,
    state: state as ConnectionState,
    provider: provider as ConnectionProvider,
    owner,
    ...(credentialRef !== undefined
      ? { credentialRef: credentialRef as ConnectionCredentialRef }
      : {}),
    subjectDigest,
    at,
    ...kept,
  } as ConnectionRecord;
}

/**
 * Every connection, folded from the whole log (a fold decides writes, so it is uncapped),
 * then capped for the reader with the truncation reported. Tolerant: a line that does not
 * parse or that the machine refuses is counted and left out. Writes nothing.
 *
 * First consumers: Home's `connections.list` and control-service's connection commands.
 */
export function foldConnections(
  hangarRoot: string,
  options: {
    readonly cap?: number;
    readonly withRemoved?: boolean;
    /** The kinds answered; repositories only by default. */
    readonly kinds?: readonly ConnectionKind[];
  } = {},
): ConnectionsFold {
  const kinds = options.kinds ?? ["repository"];
  const fold: FoldAnswer = foldStates(connectionsLedger(hangarRoot));
  if (!fold.ok) return { ok: false, reason: fold.reason };
  const all: ConnectionRecord[] = [];
  let anomalies = fold.anomalies.length;
  for (const object of fold.objects.values()) {
    const record = recordOf(object.id, object.record);
    if (record === undefined) {
      anomalies += 1;
      continue;
    }
    if (!kinds.includes(record.kind)) continue;
    if (record.state === "removed" && options.withRemoved !== true) continue;
    all.push(record);
  }
  all.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  const cap = options.cap ?? 200;
  return {
    ok: true,
    connections: all.slice(0, cap),
    total: all.length,
    truncated: all.length > cap,
    anomalies,
    gaps: fold.gaps.length,
  };
}

/** One connection's subject: what it names. */
export type ConnectionSubject = {
  /** `owner/name`, or the folder's own name; an app's name; an installation's account. */
  readonly label: string;
  readonly repo?: string;
  readonly path?: string;
  /** The GitHub server it is on (`github.com`, or an Enterprise Server's host). */
  readonly host?: string;
  /** An app's slug on GitHub. */
  readonly slug?: string;
  /** The account's login on GitHub. */
  readonly login?: string;
  /** An app's way back: the origin of the address GitHub sends people back to Home at. */
  readonly homeOrigin?: string;
  /**
   * The API origin of the server an env credential is for, when it is not GitHub's own:
   * the one server that credential is lent to.
   */
  readonly apiOrigin?: string;
};

export type SubjectsRead =
  | { readonly state: "absent" }
  | {
      readonly state: "present";
      readonly rev: number;
      readonly subjects: Readonly<Record<string, ConnectionSubject>>;
    }
  | { readonly state: "unreadable"; readonly reason: string };

function subjectOf(raw: unknown): ConnectionSubject | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const { label, repo, path, host, slug, login, homeOrigin, apiOrigin } = raw as Record<
    string,
    unknown
  >;
  if (typeof label !== "string") return undefined;
  for (const value of [repo, path, host, slug, login, homeOrigin, apiOrigin]) {
    if (value !== undefined && typeof value !== "string") return undefined;
  }
  return {
    label,
    ...(typeof repo === "string" ? { repo } : {}),
    ...(typeof path === "string" ? { path } : {}),
    ...(typeof host === "string" ? { host } : {}),
    ...(typeof slug === "string" ? { slug } : {}),
    ...(typeof login === "string" ? { login } : {}),
    ...(typeof homeOrigin === "string" ? { homeOrigin } : {}),
    ...(typeof apiOrigin === "string" ? { apiOrigin } : {}),
  };
}

/** `connections/subjects.json`, read whole. Creates nothing.  *
 * First consumers: Home's connection views and control-service's bind check.
 */
export function readSubjects(hangarRoot: string): SubjectsRead {
  const read = readWholeRecord(hangarRoot, SUBJECTS_FILE, SUBJECTS_MAX_BYTES);
  if (read.state !== "body") return read;
  const { v, rev, subjects } = read.body;
  if (
    v !== 1 ||
    !Number.isSafeInteger(rev) ||
    (rev as number) < 1 ||
    typeof subjects !== "object" ||
    subjects === null ||
    Array.isArray(subjects)
  ) {
    return { state: "unreadable", reason: `${SUBJECTS_FILE} is not a subjects record` };
  }
  const out: Record<string, ConnectionSubject> = {};
  for (const [con, raw] of Object.entries(subjects as Record<string, unknown>)) {
    const subject = subjectOf(raw);
    if (!isId("con", con) || subject === undefined) {
      return { state: "unreadable", reason: `${SUBJECTS_FILE} holds an entry it cannot read` };
    }
    out[con] = subject;
  }
  return { state: "present", rev: rev as number, subjects: out };
}

/** Write the subjects whole at `rev`, `0600`. The caller holds the log's lock. */
function storeSubjects(
  hangarRoot: string,
  rev: number,
  subjects: Readonly<Record<string, ConnectionSubject>>,
) {
  return storeWhole(hangarRoot, SUBJECTS_FILE, { v: 1, rev, subjects }, SUBJECTS_MAX_BYTES);
}

export type SubjectsWrite =
  | { readonly ok: true; readonly rev: number }
  | {
      readonly ok: false;
      readonly code: "conflict";
      readonly current: number;
      readonly reason: string;
    }
  | ({ readonly ok: false; readonly code: "unavailable" } & WriteTrouble);

/**
 * Set or remove one connection's subject, under the log's lock, when the file is still at
 * `expectedRev` (0 for a file that is not there yet). A stale `expectedRev` answers the
 * current one and writes nothing; an unreadable file is never written.
 *
 * First consumer: control-service's `connections.repositories.add`.
 */
export async function writeSubjects(
  hangarRoot: string,
  change: { readonly con: string; readonly subject: ConnectionSubject | null },
  expectedRev: number,
): Promise<SubjectsWrite> {
  if (!isId("con", change.con)) {
    return { ok: false, code: "unavailable", reason: "a connection is named con_ and a ULID" };
  }
  try {
    const answer = await withLedgerLock(
      connectionsLedger(hangarRoot),
      (): { readonly done: SubjectsWrite } => {
        const read = readSubjects(hangarRoot);
        if (read.state === "unreadable") {
          return {
            done: {
              ok: false,
              code: "unavailable",
              reason: `${read.reason}; it was left as it is: repair or remove it by hand`,
            },
          };
        }
        const rev = read.state === "present" ? read.rev : 0;
        if (rev !== expectedRev) {
          return {
            done: {
              ok: false,
              code: "conflict",
              current: rev,
              reason: "The subjects changed since they were read.",
            },
          };
        }
        const subjects: Record<string, ConnectionSubject> = {
          ...(read.state === "present" ? read.subjects : {}),
        };
        if (change.subject === null) Reflect.deleteProperty(subjects, change.con);
        else subjects[change.con] = change.subject;
        const next = rev + 1;
        const written = storeSubjects(hangarRoot, next, subjects);
        return {
          done: written.ok
            ? { ok: true, rev: next }
            : { ok: false, code: "unavailable", reason: written.reason },
        };
      },
    );
    return "done" in answer
      ? answer.done
      : { ok: false, code: "unavailable", ...connectionsTrouble(answer) };
  } catch (err) {
    return { ok: false, code: "unavailable", ...connectionsTrouble(err) };
  }
}

// ---------------------------------------------------------------------------
// Use-grants
// ---------------------------------------------------------------------------

/** `connections/grants.json`: who, besides its owner, may bind each connection. Ids only. */
export type ConnectionGrantsRead =
  | { readonly state: "absent" }
  | {
      readonly state: "present";
      readonly rev: number;
      readonly grants: Readonly<Record<string, readonly string[]>>;
    }
  | { readonly state: "unreadable"; readonly reason: string };

/**
 * The use-grants, read whole. Creates nothing.
 *
 * First consumer: control-service's `connections.bind`, `connections.grant` and
 * `connections.ungrant`.
 */
export function readConnectionGrants(hangarRoot: string): ConnectionGrantsRead {
  const read = readWholeRecord(hangarRoot, GRANTS_FILE, GRANTS_MAX_BYTES);
  if (read.state !== "body") return read;
  const { v, rev, grants } = read.body;
  if (
    v !== 1 ||
    !Number.isSafeInteger(rev) ||
    (rev as number) < 1 ||
    typeof grants !== "object" ||
    grants === null ||
    Array.isArray(grants)
  ) {
    return { state: "unreadable", reason: `${GRANTS_FILE} is not a grants record` };
  }
  const out: Record<string, readonly string[]> = {};
  for (const [con, members] of Object.entries(grants as Record<string, unknown>)) {
    if (
      !isId("con", con) ||
      !Array.isArray(members) ||
      !members.every((m) => typeof m === "string" && isId("prn", m))
    ) {
      return { state: "unreadable", reason: `${GRANTS_FILE} holds an entry it cannot read` };
    }
    out[con] = members as string[];
  }
  return { state: "present", rev: rev as number, grants: out };
}

/**
 * Whether `member` holds a use-grant on `con`. An unreadable file grants nothing.
 *
 * First consumer: control-service's bind, which accepts a grant holder.
 */
export function holdsConnectionGrant(hangarRoot: string, con: string, member: string): boolean {
  const read = readConnectionGrants(hangarRoot);
  return read.state === "present" && (read.grants[con] ?? []).includes(member);
}

/**
 * Grant or take back one member's use of one connection, under the log's lock, when the
 * file is still at `expectedRev` (0 for none yet). A stale `expectedRev` answers the
 * current one and writes nothing; an unreadable file is never written. Ids only, `0600`.
 *
 * First consumers: control-service's `connections.grant` and `connections.ungrant`.
 */
export async function writeConnectionGrants(
  hangarRoot: string,
  change: { readonly con: string; readonly member: string; readonly granted: boolean },
  expectedRev: number,
): Promise<SubjectsWrite> {
  if (!isId("con", change.con) || !isId("prn", change.member)) {
    return { ok: false, code: "unavailable", reason: "a grant names con_… and prn_…" };
  }
  try {
    const answer = await withLedgerLock(
      connectionsLedger(hangarRoot),
      (): { readonly done: SubjectsWrite } => {
        const read = readConnectionGrants(hangarRoot);
        if (read.state === "unreadable") {
          return {
            done: {
              ok: false,
              code: "unavailable",
              reason: `${read.reason}; it was left as it is: repair or remove it by hand`,
            },
          };
        }
        const rev = read.state === "present" ? read.rev : 0;
        if (rev !== expectedRev) {
          return {
            done: {
              ok: false,
              code: "conflict",
              current: rev,
              reason: "The grants changed since they were read.",
            },
          };
        }
        const grants: Record<string, readonly string[]> = {
          ...(read.state === "present" ? read.grants : {}),
        };
        const members = new Set(grants[change.con] ?? []);
        if (change.granted) members.add(change.member);
        else members.delete(change.member);
        if (members.size === 0) Reflect.deleteProperty(grants, change.con);
        else grants[change.con] = [...members].sort();
        const next = rev + 1;
        const written = storeWhole(
          hangarRoot,
          GRANTS_FILE,
          { v: 1, rev: next, grants },
          GRANTS_MAX_BYTES,
        );
        return {
          done: written.ok
            ? { ok: true, rev: next }
            : { ok: false, code: "unavailable", reason: written.reason },
        };
      },
    );
    return "done" in answer
      ? answer.done
      : { ok: false, code: "unavailable", ...connectionsTrouble(answer) };
  } catch (err) {
    return { ok: false, code: "unavailable", ...connectionsTrouble(err) };
  }
}

// ---------------------------------------------------------------------------
// Home's own record of installation bindings
// ---------------------------------------------------------------------------

/**
 * What Home recorded when a person bound a repository reached through a GitHub App
 * installation: the connection, the repository's id and name, and the scope. Home mints a
 * lease only for a binding it holds here; the harness's own file is the harness's copy.
 */
export type HomeInstallationBinding = {
  readonly connection: string;
  readonly repoId: number;
  readonly repo: string;
  readonly scope: ConnectionScope;
};

export type HomeInstallationBindingsRead =
  | { readonly state: "absent" }
  | {
      readonly state: "present";
      readonly rev: number;
      /** By harness id, then binding name. */
      readonly bindings: Readonly<
        Record<string, Readonly<Record<string, HomeInstallationBinding>>>
      >;
    }
  | { readonly state: "unreadable"; readonly reason: string };

function homeBindingOf(raw: unknown): HomeInstallationBinding | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const { connection, repoId, repo, scope } = raw as Record<string, unknown>;
  if (
    typeof connection !== "string" ||
    !isId("con", connection) ||
    typeof repoId !== "number" ||
    !Number.isSafeInteger(repoId) ||
    repoId < 1 ||
    typeof repo !== "string" ||
    !(CONNECTION_SCOPES as readonly unknown[]).includes(scope)
  ) {
    return undefined;
  }
  return { connection, repoId, repo, scope: scope as ConnectionScope };
}

/**
 * Home's record of installation bindings, read whole. Creates nothing.
 *
 * First consumers: `@crewhaus/github-app`'s lease minting, and control-service's bind,
 * unbind and retire.
 */
export function readHomeInstallationBindings(hangarRoot: string): HomeInstallationBindingsRead {
  const read = readWholeRecord(hangarRoot, HOME_BINDINGS_FILE, HOME_BINDINGS_MAX_BYTES);
  if (read.state !== "body") return read;
  const { v, rev, bindings } = read.body;
  if (
    v !== 1 ||
    !Number.isSafeInteger(rev) ||
    (rev as number) < 1 ||
    typeof bindings !== "object" ||
    bindings === null ||
    Array.isArray(bindings)
  ) {
    return { state: "unreadable", reason: `${HOME_BINDINGS_FILE} is not a bindings record` };
  }
  const out: Record<string, Record<string, HomeInstallationBinding>> = {};
  for (const [harness, named] of Object.entries(bindings as Record<string, unknown>)) {
    if (typeof named !== "object" || named === null || Array.isArray(named)) {
      return { state: "unreadable", reason: `${HOME_BINDINGS_FILE} holds an entry it cannot read` };
    }
    const own: Record<string, HomeInstallationBinding> = {};
    for (const [name, raw] of Object.entries(named as Record<string, unknown>)) {
      const binding = homeBindingOf(raw);
      if (!BINDING_NAME_RE.test(name) || binding === undefined) {
        return {
          state: "unreadable",
          reason: `${HOME_BINDINGS_FILE} holds an entry it cannot read`,
        };
      }
      own[name] = binding;
    }
    out[harness] = own;
  }
  return { state: "present", rev: rev as number, bindings: out };
}

/** Write Home's binding record whole at `rev`, `0600`. The caller holds the log's lock. */
function storeHomeBindings(
  hangarRoot: string,
  rev: number,
  bindings: Readonly<Record<string, Readonly<Record<string, HomeInstallationBinding>>>>,
) {
  return storeWhole(
    hangarRoot,
    HOME_BINDINGS_FILE,
    { v: 1, rev, bindings },
    HOME_BINDINGS_MAX_BYTES,
  );
}

/**
 * Take Home's bindings to a removed connection out of its record; the caller holds the log's
 * lock. Answers why some are left, or `undefined` when none is; a record that cannot be read
 * is that reason only when `removes`, for a change that removed a connection itself.
 */
function dropRemovedBindings(
  hangarRoot: string,
  removed: (con: string) => boolean,
  removes: boolean,
): string | undefined {
  const read = readHomeInstallationBindings(hangarRoot);
  if (read.state === "absent") return undefined;
  if (read.state === "unreadable") {
    return removes ? `${read.reason}; repair or remove it by hand` : undefined;
  }
  const kept: Record<string, Record<string, HomeInstallationBinding>> = {};
  let dropped = false;
  for (const [harness, named] of Object.entries(read.bindings)) {
    const own = Object.entries(named).filter(([, b]) => !removed(b.connection));
    if (own.length < Object.keys(named).length) dropped = true;
    if (own.length > 0) kept[harness] = Object.fromEntries(own);
  }
  if (!dropped) return undefined;
  const wrote = storeHomeBindings(hangarRoot, read.rev + 1, kept);
  return wrote.ok ? undefined : wrote.reason;
}

/** Whether Home's record of a binding is still `expected`; `null` expects there is none. */
function bindingStands(
  there: HomeInstallationBinding | undefined,
  expected: HomeInstallationBinding | null,
): boolean {
  if (there === undefined || expected === null) return there === undefined && expected === null;
  return (
    there.connection === expected.connection &&
    there.repoId === expected.repoId &&
    there.repo === expected.repo &&
    there.scope === expected.scope
  );
}

/**
 * A write of Home's binding record, with the binding the named one `was` until then, read
 * under the same lock; `undone` when the write alongside it was not made.
 */
export type HomeBindingWrite =
  | { readonly ok: true; readonly rev: number; readonly was?: HomeInstallationBinding }
  | Extract<SubjectsWrite, { readonly ok: false }>
  | ({ readonly ok: false; readonly code: "undone" } & WriteTrouble);

/**
 * Record, replace or drop Home's copy of one installation binding (`binding: null` drops
 * it), or every binding of a harness (`name` omitted, `binding: null`), under the
 * connection log's lock. An unreadable file is never written, and dropping what is not
 * there writes nothing. Ids, names and scopes only, `0600`.
 *
 * `alongside` is the write that goes with a binding that gives access, the harness's own
 * binding file: it runs while the lock is still held, and when it answers not ok, or throws,
 * Home's record is put back as it was and the answer is `undone`. A change that takes access
 * away has none, so nothing under a harness can put it back.
 *
 * `expected` is what the caller read under that name when it decided. When the record says
 * otherwise by now, nothing is written and the answer is `conflict`: a change decided before
 * an unbind cannot bring the binding back.
 *
 * First consumers: control-service's bind, unbind and retire.
 */
export async function writeHomeInstallationBinding(
  hangarRoot: string,
  change: {
    readonly harness: string;
    readonly name?: string;
    readonly binding: HomeInstallationBinding | null;
    readonly expected?: HomeInstallationBinding | null;
  },
  alongside?: () => Promise<{ readonly ok: boolean }>,
): Promise<HomeBindingWrite> {
  if (change.harness === "" || (change.name !== undefined && !BINDING_NAME_RE.test(change.name))) {
    return { ok: false, code: "unavailable", reason: "a binding names its harness and its name" };
  }
  if (
    change.binding !== null &&
    (change.name === undefined || homeBindingOf(change.binding) === undefined)
  ) {
    return { ok: false, code: "unavailable", reason: "a binding record is not well formed" };
  }
  try {
    const answer = await withLedgerLock(
      connectionsLedger(hangarRoot),
      async (): Promise<{ readonly done: HomeBindingWrite }> => {
        const read = readHomeInstallationBindings(hangarRoot);
        if (read.state === "unreadable") {
          return {
            done: {
              ok: false,
              code: "unavailable",
              reason: `${read.reason}; it was left as it is: repair or remove it by hand`,
            },
          };
        }
        const rev = read.state === "present" ? read.rev : 0;
        const bindings: Record<string, Record<string, HomeInstallationBinding>> = {};
        if (read.state === "present") {
          for (const [h, named] of Object.entries(read.bindings)) bindings[h] = { ...named };
        }
        const own = bindings[change.harness] ?? {};
        if (
          change.name !== undefined &&
          change.expected !== undefined &&
          !bindingStands(own[change.name], change.expected)
        ) {
          return {
            done: {
              ok: false,
              code: "conflict",
              current: rev,
              reason: `Another change to ${change.name} came first. Look at it and decide again.`,
            },
          };
        }
        const was = change.name === undefined ? undefined : own[change.name];
        const there = change.name === undefined ? bindings[change.harness] : was;
        const writes = change.binding !== null || there !== undefined;
        if (change.name === undefined) {
          Reflect.deleteProperty(bindings, change.harness);
        } else {
          if (change.binding === null) Reflect.deleteProperty(own, change.name);
          else own[change.name] = change.binding;
          if (Object.keys(own).length === 0) Reflect.deleteProperty(bindings, change.harness);
          else bindings[change.harness] = own;
        }
        const next = writes ? rev + 1 : rev;
        if (writes) {
          const written = storeHomeBindings(hangarRoot, next, bindings);
          if (!written.ok) {
            return { done: { ok: false, code: "unavailable", reason: written.reason } };
          }
        }
        const made = { ok: true as const, rev: next, ...(was !== undefined ? { was } : {}) };
        if (alongside === undefined) return { done: made };
        let undone: WriteTrouble = { reason: "The write that goes with it was not made." };
        try {
          if ((await alongside()).ok) return { done: made };
        } catch (err) {
          undone = { ...undone, detail: err instanceof Error ? err.message : String(err) };
        }
        if (!writes) return { done: { ok: false, code: "undone", ...undone } };
        let back: { readonly ok: boolean; readonly reason?: string; readonly detail?: string };
        try {
          if (read.state === "present") back = storeHomeBindings(hangarRoot, rev, read.bindings);
          else {
            unlinkSync(join(hangarRoot, HOME_BINDINGS_FILE));
            back = { ok: true };
          }
        } catch (err) {
          back = { ok: false, ...connectionsTrouble(err) };
        }
        return {
          done: back.ok
            ? { ok: false, code: "undone", ...undone }
            : {
                ok: false,
                code: "unavailable",
                reason: `Home's record of this binding could not be put back: ${back.reason ?? "not written"}`,
                ...(back.detail !== undefined ? { detail: back.detail } : {}),
              },
        };
      },
    );
    return "done" in answer
      ? answer.done
      : { ok: false, code: "unavailable", ...connectionsTrouble(answer) };
  } catch (err) {
    return { ok: false, code: "unavailable", ...connectionsTrouble(err) };
  }
}

/**
 * Where a connection stands in Home's log: `live` (any state but removed), `removed`,
 * `unknown` (the log never held it) or `unreadable` (the log cannot be folded). Reads only.
 *
 * First consumers: tool-work's credential choice, tool-project's sync and discovery, and
 * control-service's connection commands.
 */
export function connectionStanding(
  hangarRoot: string,
  con: string,
): "live" | "removed" | "unknown" | "unreadable" {
  if (!isId("con", con)) return "unknown";
  const fold = foldConnections(hangarRoot, {
    cap: Number.MAX_SAFE_INTEGER,
    withRemoved: true,
    kinds: CONNECTION_KINDS,
  });
  if (!fold.ok) return "unreadable";
  const found = fold.connections.find((c) => c.id === con);
  if (found === undefined) return "unknown";
  return found.state === "removed" ? "removed" : "live";
}

/**
 * The keyed digest of what a connection names (`github:owner/name`, `local:<realpath>`),
 * under Home's connection key, created `0600` by the first writer that needs it.
 *
 * First consumer: control-service's `connections.repositories.add`.
 */
export async function connectionSubjectDigest(
  hangarRoot: string,
  provider: ConnectionProvider,
  subject: string,
): Promise<string> {
  const key = await ensureDigestKey(hangarRoot, { file: SUBJECT_KEY_FILE });
  if (key.state !== "present") throw new Error(key.reason);
  return keyedDigest(key.hmac, SUBJECT_LABEL, [provider, subject]);
}

// ---------------------------------------------------------------------------
// The binding file
// ---------------------------------------------------------------------------

/** One binding of a connection to a harness. */
export type ConnectionBinding = {
  readonly connection: string;
  readonly kind: "repository";
  readonly provider: ConnectionProvider;
  readonly scope: ConnectionScope;
  /** `owner/name`, for a hosted repository. */
  readonly repo?: string;
  /** The folder, for a local one. */
  readonly path?: string;
  readonly credentialRef?: ConnectionCredentialRef;
  /**
   * The API origin of the server an env credential is for, when it is not GitHub's own: its
   * variable is lent to that server only. Binding copies it from the connection.
   */
  readonly apiOrigin?: string;
  /** The managed clone, relative to the harness: `.crewhaus/workspaces/<name>`. */
  readonly clone?: string;
  readonly base?: string;
  readonly boundAt: string;
  readonly boundBy: string;
  /** The receipt that last bound it. */
  readonly cmd?: string;
  readonly syncedAt?: string;
  /** When a check of it last went well. A check that fails keeps it. */
  readonly okAt?: string;
  readonly headSha?: string;
  readonly sync?: "ok" | "failed";
  /** Why the last sync failed, in words. */
  readonly why?: string;
  /** The receipt of the last sync. */
  readonly syncCmd?: string;
};

export type ConnectionBindingsFile = {
  readonly v: 1;
  readonly rev: number;
  readonly bindings: Readonly<Record<string, ConnectionBinding>>;
};

export type ConnectionBindingsRead =
  | { readonly state: "absent" }
  | { readonly state: "present"; readonly file: ConnectionBindingsFile }
  | { readonly state: "unreadable"; readonly reason: string };

/** `.crewhaus/run/control/connections.json`, relative to the harness.  *
 * First consumer: {@link readConnectionBindings}.
 */
export function connectionBindingsFileOf(harnessDir: string): string {
  return join(controlPaths(harnessDir).controlDir, "connections.json");
}

function bindingProblem(name: string, raw: unknown): string | undefined {
  if (!CONNECTION_BINDING_RE.test(name))
    return `a binding's name is a-z, 0-9 and -: ${JSON.stringify(name)}`;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return `binding ${name} is not a record`;
  const b = raw as Record<string, unknown>;
  if (typeof b["connection"] !== "string" || !isId("con", b["connection"])) {
    return `binding ${name} names no connection`;
  }
  if (b["kind"] !== "repository") return `binding ${name} is not a repository's`;
  if (!(CONNECTION_PROVIDERS as readonly unknown[]).includes(b["provider"])) {
    return `binding ${name} has no provider`;
  }
  if (!(CONNECTION_SCOPES as readonly unknown[]).includes(b["scope"])) {
    return `binding ${name} has no scope`;
  }
  if (typeof b["boundAt"] !== "string" || typeof b["boundBy"] !== "string") {
    return `binding ${name} does not say who bound it, and when`;
  }
  for (const field of [
    "repo",
    "path",
    "clone",
    "base",
    "cmd",
    "syncedAt",
    "okAt",
    "why",
    "syncCmd",
  ]) {
    if (b[field] !== undefined && typeof b[field] !== "string") return `binding ${name}: ${field}`;
  }
  if (
    b["headSha"] !== undefined &&
    (typeof b["headSha"] !== "string" || !SHA_RE.test(b["headSha"]))
  ) {
    return `binding ${name}: headSha`;
  }
  if (b["sync"] !== undefined && b["sync"] !== "ok" && b["sync"] !== "failed") {
    return `binding ${name}: sync`;
  }
  if (
    b["apiOrigin"] !== undefined &&
    (typeof b["apiOrigin"] !== "string" || !CONNECTION_API_ORIGIN_RE.test(b["apiOrigin"]))
  ) {
    return `binding ${name}: apiOrigin`;
  }
  if (b["provider"] === "github" && typeof b["repo"] !== "string")
    return `binding ${name} names no repository`;
  if (b["provider"] === "local" && typeof b["path"] !== "string")
    return `binding ${name} names no folder`;
  if (b["provider"] === "local" && b["scope"] !== "read")
    return "a local folder is bound to read only";
  return credentialRefProblem(b["credentialRef"]);
}

/**
 * The harness's binding file, read whole. Absent is not an error; anything that is not a
 * good file is unreadable, with a reason naming the file and the fault, and the callers
 * that would write it refuse.
 *
 * First consumers: tool-work's credential choice, tool-project's discovery and control-service's binding commands.
 */
export function readConnectionBindings(harnessDir: string): ConnectionBindingsRead {
  const rel = connectionBindingsFileOf(harnessDir);
  const read = readWholeRecord(harnessDir, rel, BINDINGS_MAX_BYTES);
  if (read.state !== "body") return read;
  const { v, rev, bindings } = read.body;
  if (
    v !== 1 ||
    !Number.isSafeInteger(rev) ||
    (rev as number) < 1 ||
    typeof bindings !== "object" ||
    bindings === null ||
    Array.isArray(bindings)
  ) {
    return { state: "unreadable", reason: `${rel} is not a binding file` };
  }
  for (const [name, raw] of Object.entries(bindings as Record<string, unknown>)) {
    const problem = bindingProblem(name, raw);
    if (problem !== undefined) return { state: "unreadable", reason: `${rel}: ${problem}` };
  }
  return {
    state: "present",
    file: {
      v: 1,
      rev: rev as number,
      bindings: bindings as Readonly<Record<string, ConnectionBinding>>,
    },
  };
}

/** One change to the binding file: a binding set whole, or removed. */
export type ConnectionBindingsChange =
  | { readonly set: string; readonly binding: ConnectionBinding }
  | { readonly remove: string }
  | { readonly clear: true };

export type ConnectionBindingsWrite =
  | { readonly ok: true; readonly file: ConnectionBindingsFile }
  | {
      readonly ok: false;
      readonly code: "conflict";
      readonly current: number;
      readonly reason: string;
    }
  | ({ readonly ok: false; readonly code: "invalid" | "unavailable" } & WriteTrouble);

/**
 * Write the binding file under the control lock, from a fresh read, atomically (`0600`,
 * the control directory `0700`), never through a link. `expectedRev` is the `rev` the
 * caller read (0 for no file); a stale one answers the current `rev` and writes nothing.
 * Without one, the change is made to the file as it is under the lock, and removing a name
 * it does not hold writes nothing. An unreadable file is never written. The control lock is the one every harness ledger
 * shares and is not re-entrant: never call this while holding a ledger lock.
 *
 * First consumers: control-service's `connections.bind` and `connections.unbind`, and tool-project's sync record.
 */
export async function writeConnectionBindings(
  harnessDir: string,
  change: ConnectionBindingsChange,
  options: { readonly expectedRev?: number } = {},
): Promise<ConnectionBindingsWrite> {
  const rel = connectionBindingsFileOf(harnessDir);
  if ("set" in change) {
    const problem = bindingProblem(change.set, change.binding);
    if (problem !== undefined) return { ok: false, code: "invalid", reason: problem };
  }
  if ("remove" in change && !CONNECTION_BINDING_RE.test(change.remove)) {
    return { ok: false, code: "invalid", reason: "a binding's name is a-z, 0-9 and -" };
  }
  const before = readConnectionBindings(harnessDir);
  if (before.state === "unreadable") {
    return {
      ok: false,
      code: "unavailable",
      reason: `${before.reason}; repair or remove it by hand`,
    };
  }
  /** The file, when the change leaves it as it is. */
  const unchanged = (read: ConnectionBindingsRead): ConnectionBindingsFile | undefined => {
    if (options.expectedRev !== undefined || read.state === "unreadable") return undefined;
    const file = read.state === "present" ? read.file : { v: 1 as const, rev: 0, bindings: {} };
    if ("set" in change) return undefined;
    const keeps =
      "clear" in change
        ? Object.keys(file.bindings).length === 0
        : file.bindings[change.remove] === undefined;
    return keeps ? file : undefined;
  };
  const same = unchanged(before);
  if (same !== undefined) return { ok: true, file: same };
  const paths = controlPaths(harnessDir);
  const dir = ensureDirContained(harnessDir, paths.controlDir, { mode: 0o700 });
  if (!dir.ok) return { ok: false, code: "unavailable", ...troubleOf(dir, BINDINGS_WORDS) };
  try {
    return await withControlLock(
      join(dir.real, basename(paths.lockFile)),
      async (): Promise<ConnectionBindingsWrite> => {
        const read = readConnectionBindings(harnessDir);
        if (read.state === "unreadable") {
          return {
            ok: false,
            code: "unavailable",
            reason: `${read.reason}; repair or remove it by hand`,
          };
        }
        const rev = read.state === "present" ? read.file.rev : 0;
        const kept = unchanged(read);
        if (kept !== undefined) return { ok: true, file: kept };
        if (options.expectedRev !== undefined && rev !== options.expectedRev) {
          return {
            ok: false,
            code: "conflict",
            current: rev,
            reason: "The harness's bindings changed since they were read.",
          };
        }
        const bindings: Record<string, ConnectionBinding> = {
          ...(read.state === "present" && !("clear" in change) ? read.file.bindings : {}),
        };
        if ("set" in change) bindings[change.set] = change.binding;
        if ("remove" in change) Reflect.deleteProperty(bindings, change.remove);
        const file: ConnectionBindingsFile = { v: 1, rev: rev + 1, bindings };
        const written = storeWhole(harnessDir, rel, file, BINDINGS_MAX_BYTES);
        return written.ok
          ? { ok: true, file }
          : {
              ok: false,
              code: "unavailable",
              reason: `${rel} can't be written: ${written.reason}`,
            };
      },
      { createError: (message) => new RecordsBusyError(message) },
    );
  } catch (err) {
    return { ok: false, code: "unavailable", ...troubleOf(err, BINDINGS_WORDS) };
  }
}

// ---------------------------------------------------------------------------
// The project record's log
// ---------------------------------------------------------------------------

/** `.crewhaus/run/project`, relative to the harness: the project record's directory.  *
 * First consumers: tool-project's store and Home's report reads.
 */
export function projectDirOf(harnessDir: string): string {
  return join(dirname(controlPaths(harnessDir).controlDir), "project");
}

/**
 * The project record's sources log in a harness (`.crewhaus/run/project/sources/`), on the
 * shared lock and claims. Its lines are content-free; their text is in `bodies/`.
 *
 * First consumers: `@crewhaus/tool-project`'s store, and control-service's reconcilers.
 */
export function projectSourcesLedger(harnessDir: string): Ledger {
  return harnessLedger(harnessDir, { dir: join(projectDirOf(harnessDir), "sources") });
}
