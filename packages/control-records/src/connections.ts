/**
 * Repository connections and the bindings that tie them to a harness (#515, module brief
 * 324 § "The connection store").
 *
 * - **The connection log**: `<hangarRoot>/connections/NNNNNN.jsonl`, segments on their own
 *   lock, folded through the `connection` machine. A line holds ids, a keyed digest of the
 *   subject, states, codes and times: never a repository's name or a folder's path.
 * - **The subjects**: `<hangarRoot>/connections/subjects.json` (`0600`, rewritten whole under
 *   the log's lock, guarded by its `rev`): what each connection names, for the people who may
 *   see it. Removing a connection removes its subject.
 * - **The binding file**: `.crewhaus/run/control/connections.json` in a harness (`0600`,
 *   under the control lock, guarded by its `rev`): which connection the harness reads under
 *   which name, and its last sync. A file that cannot be read is never written.
 *
 * The build's own `repositories:` block is checked against a binding by the command that
 * binds it, which can read the build's bindings; this module holds formats and locks only.
 * Every field name here reads as plain data to the masker: no value is a credential, and a
 * credential is named by the variable that holds it, never by its value.
 */
import { basename, dirname, join } from "node:path";
import {
  CONNECTION_BINDING_RE as BINDING_NAME_RE,
  CONNECTION_PROVIDERS,
  CONNECTION_SCOPES,
  type ConnectionCredentialRef,
  type ConnectionProvider,
  type ConnectionScope,
  type ConnectionState,
  isId,
  isStoredActor,
} from "@crewhaus/control-contract";
import { ensureDirContained, writeFileSafe } from "@crewhaus/tool-safety/fs";
import { ensureDigestKey, keyedDigest } from "./digest";
import { readWholeRecord } from "./fail-closed";
import { withControlLock } from "./io";
import { type FoldAnswer, foldStates, withLedgerLock } from "./ledger";
import { type Ledger, controlPaths, harnessLedger } from "./paths";

/**
 * A binding's name: the grammar a `repositories:` key takes, one constant for both.
 *
 * First consumers: the binding file's checks here, and tool-work's `repositories:` registrar.
 */
export const CONNECTION_BINDING_RE = BINDING_NAME_RE;

const CONNECTIONS_DIR = "connections";
const SUBJECTS_FILE = join(CONNECTIONS_DIR, "subjects.json");
const SUBJECT_KEY_FILE = join(CONNECTIONS_DIR, "keys", "subject.key");
const SUBJECTS_MAX_BYTES = 512 * 1024;
const BINDINGS_MAX_BYTES = 256 * 1024;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const SUBJECT_LABEL = "connection-subject";

/** The label of a connection subject's digest. Stored digests join forever: a pin.  *
 * First consumer: {@link connectionSubjectDigest}.
 */
export const CONNECTION_SUBJECT_LABEL = SUBJECT_LABEL;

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

/** One connection log line. Every value is an id, a digest, a code or a time. */
export type ConnectionLine = {
  readonly v: 1;
  readonly at: string;
  readonly id: string;
  readonly event: "added" | "state" | "removed";
  readonly state: ConnectionState;
  readonly kind: "repository";
  readonly provider: ConnectionProvider;
  /** The stored actor that added it: `prn_…` or `local:#<digest>`. */
  readonly owner: string;
  readonly cmd?: string;
  readonly credentialRef?: ConnectionCredentialRef;
  /** A keyed digest of what it names, so two connections to one repository are found. */
  readonly subjectDigest: string;
};

const LINE_KEYS: ReadonlySet<string> = new Set([
  "v",
  "at",
  "id",
  "event",
  "state",
  "kind",
  "provider",
  "owner",
  "cmd",
  "credentialRef",
  "subjectDigest",
]);

export type ConnectionWrite =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "invalid" | "conflict" | "unavailable";
      readonly reason: string;
    };

function credentialRefProblem(ref: unknown): string | undefined {
  if (ref === undefined) return undefined;
  const r = ref as Partial<ConnectionCredentialRef>;
  if (typeof ref !== "object" || ref === null || r.kind !== "env") {
    return "a credential is named by the variable that holds it: {kind: env, name}";
  }
  if (typeof r.name !== "string" || !ENV_NAME_RE.test(r.name)) {
    return "a credential's variable is a name, written without a $";
  }
  return Object.keys(ref).every((k) => k === "kind" || k === "name")
    ? undefined
    : "a credential reference holds its kind and name only";
}

/** Why a line is not one the log takes, or `undefined`.  *
 * First consumer: {@link appendConnection}.
 */
export function connectionLineProblem(line: ConnectionLine): string | undefined {
  const stray = Object.keys(line).filter((key) => !LINE_KEYS.has(key));
  if (stray.length > 0) return `a connection line has keys outside the set: ${stray.join(", ")}`;
  if (line.v !== 1 || Number.isNaN(Date.parse(line.at))) return "a connection line is v1, timed";
  if (!isId("con", line.id)) return "a connection is named con_ and a ULID";
  if (!["added", "state", "removed"].includes(line.event)) return "unknown connection event";
  if (line.kind !== "repository") return "a connection is a repository's";
  if (!(CONNECTION_PROVIDERS as readonly string[]).includes(line.provider)) {
    return "a repository is on github or a local folder";
  }
  if (!isStoredActor(line.owner)) return "a connection's owner is a stored actor";
  if (line.cmd !== undefined && !isId("cmd", line.cmd)) return "a receipt is named cmd_…";
  if (!/^[0-9a-f]{64}$/.test(line.subjectDigest)) return "a subject is kept as its digest";
  return credentialRefProblem(line.credentialRef);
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
  const problem = connectionLineProblem(line);
  if (problem !== undefined) return { ok: false, code: "invalid", reason: problem };
  const ledger = connectionsLedger(hangarRoot);
  try {
    const answer = await withLedgerLock(
      ledger,
      (lockedAppend): { readonly done: ConnectionWrite } => {
        const fold = foldStates(ledger);
        if (!fold.ok) return { done: { ok: false, code: "unavailable", reason: fold.reason } };
        const current = fold.objects.get(line.id)?.state;
        const allowed =
          current === undefined
            ? line.event === "added" && line.state === "pending"
            : line.event !== "added" && legalMove(current, line.state);
        if (!allowed) {
          return {
            done: {
              ok: false,
              code: "conflict",
              reason: `A connection that is ${current ?? "not there"} cannot be ${line.state}.`,
            },
          };
        }
        const written = lockedAppend(line);
        return {
          done: written.ok
            ? { ok: true }
            : { ok: false, code: "unavailable", reason: written.reason },
        };
      },
    );
    return "done" in answer
      ? answer.done
      : { ok: false, code: "unavailable", reason: answer.reason };
  } catch (err) {
    return { ok: false, code: "unavailable", reason: (err as Error).message };
  }
}

function legalMove(from: string, to: string): boolean {
  const moves: Readonly<Record<string, readonly string[]>> = {
    pending: ["connected", "unreachable", "removed"],
    connected: ["connected", "unreachable", "removed"],
    unreachable: ["connected", "unreachable", "removed"],
    removed: [],
  };
  return moves[from]?.includes(to) ?? false;
}

/** A connection as the log says it is. */
export type ConnectionRecord = {
  readonly id: string;
  readonly state: ConnectionState;
  readonly provider: ConnectionProvider;
  readonly owner: string;
  readonly credentialRef?: ConnectionCredentialRef;
  readonly subjectDigest: string;
  /** The newest applied line's time. */
  readonly at: string;
};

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
  if (
    typeof state !== "string" ||
    typeof provider !== "string" ||
    !(CONNECTION_PROVIDERS as readonly string[]).includes(provider) ||
    typeof owner !== "string" ||
    typeof subjectDigest !== "string" ||
    typeof at !== "string" ||
    credentialRefProblem(credentialRef) !== undefined
  ) {
    return undefined;
  }
  return {
    id,
    state: state as ConnectionState,
    provider: provider as ConnectionProvider,
    owner,
    ...(credentialRef !== undefined
      ? { credentialRef: credentialRef as ConnectionCredentialRef }
      : {}),
    subjectDigest,
    at,
  };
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
  options: { readonly cap?: number; readonly withRemoved?: boolean } = {},
): ConnectionsFold {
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
  /** `owner/name`, or the folder's own name. */
  readonly label: string;
  readonly repo?: string;
  readonly path?: string;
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
  const { label, repo, path } = raw as Record<string, unknown>;
  if (typeof label !== "string") return undefined;
  if (repo !== undefined && typeof repo !== "string") return undefined;
  if (path !== undefined && typeof path !== "string") return undefined;
  return {
    label,
    ...(typeof repo === "string" ? { repo } : {}),
    ...(typeof path === "string" ? { path } : {}),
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

export type SubjectsWrite =
  | { readonly ok: true; readonly rev: number }
  | {
      readonly ok: false;
      readonly code: "conflict";
      readonly current: number;
      readonly reason: string;
    }
  | { readonly ok: false; readonly code: "unavailable"; readonly reason: string };

/**
 * Set or remove one connection's subject, under the log's lock, when the file is still at
 * `expectedRev` (0 for a file that is not there yet). A stale `expectedRev` answers the
 * current one and writes nothing; an unreadable file is never written.
 *
 * First consumers: control-service's `connections.repositories.add` and `connections.remove`.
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
        const written = writeFileSafe(
          hangarRoot,
          SUBJECTS_FILE,
          `${JSON.stringify({ v: 1, rev: next, subjects }, null, 2)}\n`,
          { overwrite: true, mode: 0o600 },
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
      : { ok: false, code: "unavailable", reason: answer.reason };
  } catch (err) {
    return { ok: false, code: "unavailable", reason: (err as Error).message };
  }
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
  | { readonly ok: false; readonly code: "invalid" | "unavailable"; readonly reason: string };

/**
 * Write the binding file under the control lock, from a fresh read, atomically (`0600`,
 * the control directory `0700`), never through a link. `expectedRev` is the `rev` the
 * caller read (0 for no file); a stale one answers the current `rev` and writes nothing.
 * An unreadable file is never written. The control lock is the one every harness ledger
 * shares and is not re-entrant: never call this while holding a ledger lock.
 *
 * First consumers: control-service's `connections.bind` and `connections.unbind`, and tool-project's sync record.
 */
export async function writeConnectionBindings(
  harnessDir: string,
  change: ConnectionBindingsChange,
  options: { readonly expectedRev: number },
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
  const paths = controlPaths(harnessDir);
  const dir = ensureDirContained(harnessDir, paths.controlDir, { mode: 0o700 });
  if (!dir.ok)
    return { ok: false, code: "unavailable", reason: `${rel} can't be written: ${dir.reason}` };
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
        if (rev !== options.expectedRev) {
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
        const written = writeFileSafe(harnessDir, rel, `${JSON.stringify(file, null, 2)}\n`, {
          overwrite: true,
          mode: 0o600,
        });
        return written.ok
          ? { ok: true, file }
          : {
              ok: false,
              code: "unavailable",
              reason: `${rel} can't be written: ${written.reason}`,
            };
      },
    );
  } catch (err) {
    return {
      ok: false,
      code: "unavailable",
      reason: `${rel} can't be written: ${err instanceof Error ? err.message : String(err)}`,
    };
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
