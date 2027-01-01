/**
 * A creation session's records, under `<hangarRoot>/creation/<crs>/`:
 *
 * - `session.json`: the head (`rev` is a compare-and-set counter);
 * - `steps/NNNNNN.jsonl`: every step move, content-free;
 * - `resources.jsonl`: what the session made, so a resume reuses it and a cleanup removes
 *   only it;
 * - `context/sources.json`, `context/uploads/`, `context/excerpts.jsonl`: the source tray,
 *   the uploaded files and the checked excerpts;
 * - `drafts/{intent,agreement,answers}.json` with `history/`, `drafts/reflection/`, and
 *   `drafts/approval.json`: the owner's rows, frozen when they were sent for approval;
 * - `work/`: a workspace job's working folder;
 * - `commands.jsonl`: one content-free row for each command that did what it was asked,
 *   written last, so recovery can tell a finished command from one that stopped part way;
 * - `lease.json`: who is changing the session now.
 *
 * One command changes a session at a time ({@link underLease}): a second one is answered
 * `busy` while the first one's process lives. Taking the lease also brings the head back in
 * line with the step rows, so a crash between the two is never seen by a command.
 *
 * Folders are `0700` and files `0600`. Every write is a whole-file replace (a temporary
 * file, then a rename) or an append, and every move of a step is written before it is
 * answered. A move the machine does not allow is refused and never applied.
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  type CREATION_COMMAND_KINDS,
  CREATION_REMEDIES,
  CREATION_RESOURCE_KINDS,
  CREATION_SESSION_MACHINE,
  CREATION_STEPS,
  CREATION_STEP_MACHINE,
  type CreationOutcome,
  type CreationRemedy,
  type CreationResourceKind,
  type CreationSessionState,
  type CreationStartEnd,
  type CreationStepState,
  isStoredActor,
  mintId,
} from "@crewhaus/control-contract";
import { type LeaseProbe, holderProvablyDead, systemLeaseProbe } from "@crewhaus/control-records";
import { resolveHangarRoot } from "@crewhaus/harness-registry";
import { appendContained, writeFileSafe } from "@crewhaus/tool-safety/fs";

export const SESSION_VERSION = 1;

/** A session id: `crs_` and a ULID. */
export const CRS_RE = /^crs_[0-9a-hjkmnp-tv-z]{26}$/;

/** A session's default spend cap for reflection: fifty cents. */
export const DEFAULT_SESSION_CAP_USD_MICROS = 500_000;

/** How many earlier revisions each draft keeps. */
export const DRAFT_HISTORY_CAP = 50;

/** Rows per step file before a new one starts. */
const STEP_FILE_ROWS = 1_000;

/** A step: one of the session's steps, or `connect:<binding>`. */
export type StepId = (typeof CREATION_STEPS)[number] | `connect:${string}`;

const CONNECT_RE = /^connect:[a-z][a-z0-9-]{0,39}$/;

export function isStepId(value: unknown): value is StepId {
  return (
    typeof value === "string" &&
    ((CREATION_STEPS as readonly string[]).includes(value) || CONNECT_RE.test(value))
  );
}

/** Where a session started. */
export type SessionFrom = "home" | "cli" | "init" | "wizard" | "demo";

export type SessionHead = {
  readonly v: typeof SESSION_VERSION;
  readonly crs: string;
  readonly rev: number;
  readonly outcome: CreationOutcome | null;
  readonly state: CreationSessionState;
  readonly steps: Readonly<Record<string, CreationStepState>>;
  /** Who started it, as a stored actor; `null` for a session `crewhaus init` recorded. */
  readonly createdBy: string | null;
  /** The credential (`crd_…`) it was started with, when a token started it. */
  readonly credential?: string;
  readonly createdAt: string;
  readonly from: SessionFrom;
  /** The shape template it started from, when one was picked. */
  readonly template?: string;
  /** The harness it generated: its registry id (none until it is registered) and folder. */
  readonly harness?: { readonly id: string | null; readonly dir: string };
  /** The decision that asks the owner for what the creator chose, when one was needed. */
  readonly approval?: string;
  /** What reflection has cost: `usdMicros` is `null` once a call had no known price. */
  readonly cost: {
    readonly usdMicros: number | null;
    readonly capUsdMicros: number;
    readonly unpricedCalls?: number;
  };
  /** A step waiting for a person, with what it needs. */
  readonly remedies?: Readonly<Record<string, CreationRemedy>>;
};

/** One step move, content-free. */
export type StepRow = {
  readonly at: string;
  readonly step: string;
  readonly from: CreationStepState | CreationSessionState | null;
  readonly to: CreationStepState | CreationSessionState;
  readonly cmd?: string;
  readonly job?: string;
  readonly remedy?: CreationRemedy;
  readonly ref?: string;
  /** `activate`: what became of the start that was asked for with it. */
  readonly start?: CreationStartEnd;
};

/**
 * `released` is a thing of the harness that a confirmed cleanup had to leave: it stays where
 * it is, the session still names it, and the session no longer starts or writes there.
 */
export type ResourceState = "created" | "finished" | "removed" | "released";

/** Whether a thing is the session's to go on with: made, and neither removed nor let go. */
export const isHeld = ({ state }: Pick<ResourceRow, "state">): boolean =>
  state === "created" || state === "finished";

/**
 * One thing a session made: a folder or file by path, a record by id. A file's row carries
 * the digest of the bytes the session wrote, so a cleanup can tell the session's own file
 * from one a person has edited since.
 */
export type ResourceRow = {
  readonly at: string;
  readonly kind: CreationResourceKind;
  readonly id?: string;
  readonly path?: string;
  readonly sha256?: string;
  /**
   * The digest of the session's own earlier bytes that this row's are put in place of. The
   * row is written before the file is, so until it is recorded finished the file may hold
   * either one, and either one is the session's.
   */
  readonly replaces?: string;
  /** A folder that was there before the session, named only because records in it stayed. */
  readonly own?: true;
  readonly state: ResourceState;
};

/** Whether a file with these bytes is the one this row says the session wrote. */
export function ownsBytes(
  row: Pick<ResourceRow, "sha256" | "replaces"> | undefined,
  sha256: string | undefined,
): boolean {
  return sha256 !== undefined && (row?.sha256 === sha256 || row?.replaces === sha256);
}

/** The sha256 a resource row records for a file's bytes. */
export function digestOf(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The reading and writing a session does, so a test can count what it opens. */
export type SessionFs = {
  readonly readFileSync: (path: string, encoding: "utf8") => string;
  readonly readdirSync: (path: string) => string[];
};

const NODE_FS: SessionFs = {
  readFileSync: (path, encoding) => readFileSync(path, encoding),
  readdirSync: (path) => readdirSync(path),
};

export class SessionError extends Error {
  override readonly name = "SessionError";
  readonly code:
    | "not_found"
    | "invalid"
    | "conflict"
    | "illegal"
    | "busy"
    | "unavailable"
    | "forbidden"
    | "too_large";
  /** The one field of a form the refusal is about: a question's id, an agreement row's, or `dir`. */
  readonly field?: string;
  constructor(code: SessionError["code"], message: string, field?: string) {
    super(message);
    this.code = code;
    if (field !== undefined) this.field = field;
  }
}

/** Every session's folder: `<hangarRoot>/creation`. */
export function creationRoot(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return join(resolveHangarRoot(env as NodeJS.ProcessEnv), "creation");
}

/** One session's folder. Refuses an id that is not a `crs_` id. */
export function sessionDir(root: string, crs: string): string {
  if (!CRS_RE.test(crs)) throw new SessionError("invalid", "That is not a creation session id.");
  return join(root, crs);
}

export const sessionPaths = (root: string, crs: string) => {
  const dir = sessionDir(root, crs);
  return {
    dir,
    head: join(dir, "session.json"),
    lock: join(dir, ".lock"),
    lease: join(dir, "lease.json"),
    commands: join(dir, "commands.jsonl"),
    steps: join(dir, "steps"),
    resources: join(dir, "resources.jsonl"),
    context: join(dir, "context"),
    sources: join(dir, "context", "sources.json"),
    uploads: join(dir, "context", "uploads"),
    excerpts: join(dir, "context", "excerpts.jsonl"),
    drafts: join(dir, "drafts"),
    reflection: join(dir, "drafts", "reflection"),
    approval: join(dir, "drafts", "approval.json"),
    work: join(dir, "work"),
  };
};

function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
}

/** Replace a file whole: a temporary file beside it, then a rename. A link there is refused. */
export function writeWhole(path: string, text: string): void {
  const wrote = writeFileSafe(dirname(path), basename(path), text, {
    overwrite: true,
    mode: 0o600,
  });
  if (!wrote.ok) throw new SessionError("unavailable", "The session's record cannot be written.");
}

/** Whether a record's last row was cut off before its line ended. */
function endsTorn(path: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return false;
  }
  try {
    const { size } = fstatSync(fd);
    const last = new Uint8Array(1);
    return size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

/** Append one row to a record, on a line of its own. A link there is refused. */
function appendLine(path: string, row: unknown): void {
  const line = `${endsTorn(path) ? "\n" : ""}${JSON.stringify(row)}\n`;
  const wrote = appendContained(dirname(path), basename(path), line, { mode: 0o600 });
  if (!wrote.ok) throw new SessionError("unavailable", "The session's record cannot be written.");
}

/** Hold the session's lock for `fn`: a folder made exclusively, removed after. */
function withLock<T>(root: string, crs: string, fn: () => T): T {
  const lock = sessionPaths(root, crs).lock;
  for (let tries = 0; ; tries += 1) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      // A lock left by a writer that died is older than any write takes.
      try {
        if (Date.now() - statSync(lock).mtimeMs > 30_000)
          rmSync(lock, { recursive: true, force: true });
      } catch {
        // gone already
      }
      if (tries > 2_000)
        throw new SessionError("unavailable", "The session's record is locked. Try again.");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// The lease: one changing command at a time
// ---------------------------------------------------------------------------

/** Who is changing a session: its process, and what it is doing. */
export type SessionHolder = {
  readonly pid: number;
  /** When the process started, so another process on a recycled pid is not taken for it. */
  readonly startedAtMs?: number;
  readonly host: string;
  readonly what: string;
  readonly at: string;
  /** A job Home runs: Home stops it when the session is cancelled there. */
  readonly homeJob?: true;
};

type LeaseFile = SessionHolder & { readonly token: string };

function readLease(root: string, crs: string): LeaseFile | undefined {
  let text: string;
  try {
    text = readFileSync(sessionPaths(root, crs).lease, "utf8");
  } catch {
    return undefined;
  }
  try {
    const row = JSON.parse(text) as Partial<LeaseFile>;
    if (
      typeof row.pid === "number" &&
      typeof row.host === "string" &&
      typeof row.token === "string"
    ) {
      return {
        pid: row.pid,
        ...(typeof row.startedAtMs === "number" ? { startedAtMs: row.startedAtMs } : {}),
        host: row.host,
        token: row.token,
        what: typeof row.what === "string" ? row.what : "a command",
        at: typeof row.at === "string" ? row.at : "",
        ...(row.homeJob === true ? { homeJob: true as const } : {}),
      };
    }
  } catch {
    // a torn lease: nobody this reader can name holds it
  }
  return undefined;
}

/** The command changing this session now, or `undefined` when its process is gone or none is. */
export function sessionHolder(
  root: string,
  crs: string,
  probe: LeaseProbe = systemLeaseProbe,
): SessionHolder | undefined {
  const lease = readLease(root, crs);
  if (lease === undefined || holderProvablyDead(lease, probe, hostname())) return undefined;
  const { token: _token, ...holder } = lease;
  return holder;
}

/** A command that changes a creation session, by its receipt's kind. */
export type SessionCommandKind = Exclude<
  Extract<(typeof CREATION_COMMAND_KINDS)[number]["id"], `creation.${string}`>,
  // The first is Home's own setting, and the second changes the harness and not the session.
  "creation.model.set" | "creation.corrections.add"
>;

/** A command that did what it was asked: never what it was asked or what it wrote. */
export type FinishedCommand = {
  readonly at: string;
  readonly cmd: string;
  readonly kind: SessionCommandKind;
};

/**
 * Record a finished command, as the last thing it writes. Its work is already saved: a row
 * that cannot be written leaves recovery without an answer and changes nothing else.
 */
function finishCommand(
  root: string,
  crs: string,
  cmd: string | undefined,
  kind: SessionCommandKind,
  now?: () => Date,
): void {
  if (cmd === undefined) return;
  const row: FinishedCommand = { at: nowIso(now), cmd, kind };
  try {
    appendLine(sessionPaths(root, crs).commands, row);
  } catch {
    // nothing was recorded, so the command's outcome reads unknown
  }
}

/** The commands that did what they were asked, oldest first. */
export function readFinishedCommands(root: string, crs: string): FinishedCommand[] {
  return readRows<FinishedCommand>(sessionPaths(root, crs).commands);
}

/** The refusal a second command gets while one is changing the session. */
export function sessionBusy(holder: SessionHolder): SessionError {
  return new SessionError("busy", `This setup is busy: ${holder.what}. Try again when it is done.`);
}

/** The refusal a cancel gets while something this caller cannot stop is changing the session. */
export function busyForCancel(holder: SessionHolder): SessionError {
  return new SessionError(
    "busy",
    `This setup is busy: ${holder.what}. Wait for it, or stop it there, then cancel.`,
  );
}

export type LeaseOptions = {
  /** What the command does, for the answer a second command gets. */
  readonly what: string;
  /** The states it may run in: `open` (the default), any but cancelled, or any. */
  readonly state?: "open" | "live" | "any";
  readonly probe?: LeaseProbe;
  readonly now?: () => Date;
  /** Home runs it as a job, so Home can stop it. */
  readonly homeJob?: boolean;
  /** What a second command is refused with. */
  readonly refuse?: (holder: SessionHolder) => SessionError;
};

/**
 * The command a change is, and the receipt it runs under. `did` says whether what it answered
 * is what it was asked for; without it, returning is enough.
 */
export type LeaseCommand<T> = {
  readonly kind: SessionCommandKind;
  readonly cmd?: string | undefined;
  readonly did?: (answer: Awaited<T>) => boolean;
};

/** The refusal a session that has moved on gives a change. */
function stateProblem(state: CreationSessionState, needs: "open" | "live" | "any"): void {
  if (needs === "any") return;
  if (state === "cancelled") throw new SessionError("illegal", "The session was cancelled.");
  if (needs === "open" && state !== "open") {
    throw new SessionError("illegal", "This session already generated its harness.");
  }
}

/**
 * Run `fn` as the one command changing this session. While another command's process lives
 * it is refused `busy` and nothing runs; a holder whose process is gone is replaced. Before
 * `fn` runs, the head is brought in line with the step rows, and a step its dead holder left
 * `working` becomes `unknown`, so it can be looked at and tried again. A command that did what
 * it was asked leaves its finished row before the lease is let go.
 */
export function underLease<T>(
  root: string,
  crs: string,
  opts: LeaseOptions & { readonly command?: LeaseCommand<T> },
  fn: () => T,
): T {
  const paths = sessionPaths(root, crs);
  if (!existsSync(paths.head)) {
    throw new SessionError("not_found", "There is no such creation session.");
  }
  const token = mintId("cmd");
  withLock(root, crs, () => {
    const holder = sessionHolder(root, crs, opts.probe);
    if (holder !== undefined) throw (opts.refuse ?? sessionBusy)(holder);
    const startedAtMs = (opts.probe ?? systemLeaseProbe).startTimeMs(process.pid);
    const lease: LeaseFile = {
      pid: process.pid,
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      host: hostname(),
      what: opts.what,
      at: nowIso(opts.now),
      ...(opts.homeJob === true ? { homeJob: true as const } : {}),
      token,
    };
    writeWhole(paths.lease, `${JSON.stringify(lease)}\n`);
  });
  const release = () => {
    withLock(root, crs, () => {
      if (readLease(root, crs)?.token === token) rmSync(paths.lease, { force: true });
    });
  };
  const finish = (answer: Awaited<T>): void => {
    const { command } = opts;
    if (command === undefined || command.did?.(answer) === false) return;
    finishCommand(root, crs, command.cmd, command.kind, opts.now);
  };
  let out: T;
  try {
    const head = repairHead(root, crs, opts.now);
    stateProblem(head.state, opts.state ?? "open");
    out = fn();
    if (!(out instanceof Promise)) finish(out as Awaited<T>);
  } catch (err) {
    release();
    throw err;
  }
  if (out instanceof Promise) {
    const done = out.then((answer: Awaited<T>) => {
      finish(answer);
      return answer;
    });
    return done.finally(release) as T;
  }
  release();
  return out;
}

/**
 * Bring the head in line with the step rows, which are written first, and move a step left
 * `working` to `unknown`. Called with the lease held: nothing else is running.
 */
function repairHead(root: string, crs: string, now?: () => Date): SessionHead {
  return withLock(root, crs, () => {
    let { head } = readSession(root, crs);
    const fold = foldSteps(readSteps(root, crs));
    const steps: Record<string, CreationStepState> = { ...head.steps, ...fold.steps };
    const stuck = Object.keys(steps).filter((k) => steps[k] === "working");
    for (const step of stuck) {
      appendStep(root, crs, { at: nowIso(now), step, from: "working", to: "unknown" });
      steps[step] = "unknown";
    }
    const same =
      stuck.length === 0 &&
      head.state === fold.session &&
      Object.keys(steps).every((k) => head.steps[k] === steps[k]) &&
      JSON.stringify(head.remedies ?? {}) === JSON.stringify(fold.remedies);
    if (same) return head;
    head = {
      ...head,
      rev: head.rev + 1,
      state: fold.session,
      steps,
      remedies: Object.keys(fold.remedies).length > 0 ? fold.remedies : undefined,
    };
    writeHead(root, crs, head);
    return head;
  });
}

const nowIso = (now?: () => Date): string => (now ?? (() => new Date()))().toISOString();

export type OpenOptions = {
  readonly root: string;
  readonly outcome: CreationOutcome | null;
  readonly createdBy: string | null;
  readonly credential?: string;
  readonly from: SessionFrom;
  readonly template?: string;
  readonly capUsdMicros?: number;
  readonly now?: () => Date;
  /** The id to use: a caller that names the session before it exists (a receipt). */
  readonly crs?: string;
  /** The command that starts it, kept on its first step row. */
  readonly cmd?: string;
};

/** Start a session: its folder, its first step row, its head, and then its finished command. */
export function openSession(opts: OpenOptions): SessionHead {
  if (opts.createdBy !== null && !isStoredActor(opts.createdBy)) {
    throw new SessionError("invalid", "A session is started by a stored actor.");
  }
  const crs = opts.crs ?? mintId("crs");
  const paths = sessionPaths(opts.root, crs);
  ensureDir(opts.root);
  mkdirSync(paths.dir, { mode: 0o700 });
  for (const dir of [
    paths.steps,
    paths.context,
    paths.uploads,
    paths.drafts,
    paths.reflection,
    paths.work,
  ]) {
    ensureDir(dir);
  }
  const at = nowIso(opts.now);
  const head: SessionHead = {
    v: SESSION_VERSION,
    crs,
    rev: 1,
    outcome: opts.outcome,
    state: "open",
    steps: Object.fromEntries(CREATION_STEPS.map((s) => [s, "pending"])),
    createdBy: opts.createdBy,
    ...(opts.credential !== undefined ? { credential: opts.credential } : {}),
    createdAt: at,
    from: opts.from,
    ...(opts.template !== undefined ? { template: opts.template } : {}),
    cost: { usdMicros: 0, capUsdMicros: opts.capUsdMicros ?? DEFAULT_SESSION_CAP_USD_MICROS },
  };
  appendLine(join(paths.steps, stepFileName(1)), {
    at,
    step: "session",
    from: null,
    to: "open",
    ...(opts.cmd !== undefined ? { cmd: opts.cmd } : {}),
  });
  writeWhole(paths.head, `${JSON.stringify(head, null, 2)}\n`);
  finishCommand(opts.root, crs, opts.cmd, "creation.start", opts.now);
  return head;
}

const stepFileName = (n: number): string => `${String(n).padStart(6, "0")}.jsonl`;

function stepFiles(dir: string, fs: SessionFs): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => /^\d{6}\.jsonl$/.test(f))
      .sort();
  } catch {
    return [];
  }
}

function parseHead(text: string): SessionHead {
  const head = JSON.parse(text) as SessionHead;
  if (head?.v !== SESSION_VERSION || typeof head.crs !== "string" || typeof head.rev !== "number") {
    throw new SessionError("unavailable", "The session's record cannot be read.");
  }
  return head;
}

/**
 * A session as its records say: the head, and the last step row. Pure, and it opens at most
 * two files: `session.json` and the last step file.
 */
export function readSession(
  root: string,
  crs: string,
  fs: SessionFs = NODE_FS,
): { readonly head: SessionHead; readonly lastStep: StepRow | null } {
  const paths = sessionPaths(root, crs);
  let text: string;
  try {
    text = fs.readFileSync(paths.head, "utf8");
  } catch {
    throw new SessionError("not_found", "There is no such creation session.");
  }
  const head = parseHead(text);
  const files = stepFiles(paths.steps, fs);
  const last = files[files.length - 1];
  let lastStep: StepRow | null = null;
  if (last !== undefined) {
    try {
      const lines = fs.readFileSync(join(paths.steps, last), "utf8").trimEnd().split("\n");
      const tail = lines[lines.length - 1];
      lastStep = tail === undefined || tail === "" ? null : (JSON.parse(tail) as StepRow);
    } catch {
      lastStep = null;
    }
  }
  return { head, lastStep };
}

/** Every session under `root`, newest first; one that cannot be read is passed over. */
export function listSessions(root: string): SessionHead[] {
  let names: string[];
  try {
    names = readdirSync(root).filter((n) => CRS_RE.test(n));
  } catch {
    return [];
  }
  const out: SessionHead[] = [];
  for (const crs of names) {
    try {
      out.push(readSession(root, crs).head);
    } catch {
      // unreadable: not listed
    }
  }
  return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
}

/** Every step row, oldest first. */
export function readSteps(root: string, crs: string): StepRow[] {
  const dir = sessionPaths(root, crs).steps;
  return stepFiles(dir, NODE_FS).flatMap((file) =>
    rowsIn<StepRow>(readFileSync(join(dir, file), "utf8")),
  );
}

/** Said when something the setup keeps is there and cannot be read: never taken for nothing. */
const KEPT_UNREADABLE = "What this setup keeps cannot be read now.";

/** One of the setup's own files, or `undefined` when it is not there. One nobody can read is refused. */
function keptText(path: string): string | undefined {
  const file = readTextFile(path);
  if (file.state === "unreadable") throw new SessionError("unavailable", KEPT_UNREADABLE);
  return file.state === "present" ? file.text : undefined;
}

/** What a kept file's text holds, refused like a file that cannot be read when it holds no such thing. */
function keptJson<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new SessionError("unavailable", KEPT_UNREADABLE);
  }
}

/** A record's rows, oldest first; none when it is not there. */
const readRows = <T>(path: string): T[] => rowsIn<T>(keptText(path) ?? "");

/** The rows in a record's text. A torn line is not a row. */
function rowsIn<T>(text: string): T[] {
  return text.split("\n").flatMap((line) => {
    if (line.trim() === "") return [];
    try {
      return [JSON.parse(line) as T];
    } catch {
      return [];
    }
  });
}

function appendStep(root: string, crs: string, row: StepRow): void {
  const dir = sessionPaths(root, crs).steps;
  const files = stepFiles(dir, NODE_FS);
  const last = files[files.length - 1] ?? stepFileName(1);
  const path = join(dir, last);
  let rows = 0;
  try {
    rows = readFileSync(path, "utf8")
      .split("\n")
      .filter((l) => l !== "").length;
  } catch {
    rows = 0;
  }
  const target = rows >= STEP_FILE_ROWS ? stepFileName(files.length + 1) : last;
  appendLine(join(dir, target), row);
}

/** A test seam: runs after a step row is written and before the head is. */
let afterStepAppend: (() => void) | undefined;
export function _setAfterStepAppendForTest(fn: (() => void) | undefined): void {
  afterStepAppend = fn;
}

export type MoveOptions = {
  /** The head revision the caller read. A different one refuses the move `conflict`. */
  readonly expectedRev?: number;
  readonly remedy?: CreationRemedy;
  readonly cmd?: string;
  readonly job?: string;
  readonly ref?: string;
  readonly start?: CreationStartEnd;
  readonly now?: () => Date;
};

/** What a move the machine does not allow becomes: an anomaly, never applied. */
export type Anomaly = { readonly kind: "anomaly"; readonly reason: string };

function canMove(
  machine: { readonly transitions: Readonly<Record<string, readonly string[]>> },
  from: string,
  to: string,
): boolean {
  return (machine.transitions[from] ?? []).includes(to);
}

/**
 * Move one step, guarded by the head's revision. The step row is written first, then the
 * head: a crash between them leaves the row, and {@link readSession}'s caller resumes from
 * it. A move the step machine does not allow is refused (`illegal`) and nothing is written.
 */
export function transition(
  root: string,
  crs: string,
  step: StepId,
  to: CreationStepState,
  opts: MoveOptions = {},
): SessionHead {
  if (!isStepId(step)) throw new SessionError("invalid", "That is not a step of a session.");
  if (
    opts.remedy !== undefined &&
    !(CREATION_REMEDIES as readonly string[]).includes(opts.remedy)
  ) {
    throw new SessionError("invalid", "That is not a remedy a step can name.");
  }
  if (to === "needs-user-action" && opts.remedy === undefined) {
    throw new SessionError("invalid", "A step waiting for a person names what it needs.");
  }
  return withLock(root, crs, () => {
    const { head } = readSession(root, crs);
    if (opts.expectedRev !== undefined && opts.expectedRev !== head.rev) {
      throw new SessionError("conflict", `The session changed (it is at revision ${head.rev}).`);
    }
    if (head.state === "cancelled" && to !== "cancelled") {
      throw new SessionError("illegal", "The session was cancelled.");
    }
    const from = head.steps[step] ?? "pending";
    if (!canMove(CREATION_STEP_MACHINE, from, to)) {
      throw new SessionError("illegal", `A step cannot move from ${from} to ${to}.`);
    }
    const row: StepRow = {
      at: nowIso(opts.now),
      step,
      from,
      to,
      ...(opts.cmd !== undefined ? { cmd: opts.cmd } : {}),
      ...(opts.job !== undefined ? { job: opts.job } : {}),
      ...(opts.remedy !== undefined ? { remedy: opts.remedy } : {}),
      ...(opts.ref !== undefined ? { ref: opts.ref } : {}),
      ...(opts.start !== undefined ? { start: opts.start } : {}),
    };
    appendStep(root, crs, row);
    afterStepAppend?.();
    const remedies = { ...(head.remedies ?? {}) };
    if (to === "needs-user-action" && opts.remedy !== undefined) remedies[step] = opts.remedy;
    else delete remedies[step];
    const next: SessionHead = {
      ...head,
      rev: head.rev + 1,
      steps: { ...head.steps, [step]: to },
      ...(Object.keys(remedies).length > 0 ? { remedies } : { remedies: undefined }),
    };
    writeHead(root, crs, next);
    return next;
  });
}

function writeHead(root: string, crs: string, head: SessionHead): void {
  const clean = JSON.parse(JSON.stringify(head)) as SessionHead;
  writeWhole(sessionPaths(root, crs).head, `${JSON.stringify(clean, null, 2)}\n`);
}

/** Move the session itself, guarded by the head's revision and the session machine. */
export function moveSession(
  root: string,
  crs: string,
  to: CreationSessionState,
  opts: MoveOptions & {
    readonly harness?: { readonly id: string | null; readonly dir: string };
  } = {},
): SessionHead {
  return withLock(root, crs, () => {
    const { head } = readSession(root, crs);
    if (opts.expectedRev !== undefined && opts.expectedRev !== head.rev) {
      throw new SessionError("conflict", `The session changed (it is at revision ${head.rev}).`);
    }
    if (!canMove(CREATION_SESSION_MACHINE, head.state, to)) {
      throw new SessionError("illegal", `A session cannot move from ${head.state} to ${to}.`);
    }
    appendStep(root, crs, {
      at: nowIso(opts.now),
      step: "session",
      from: head.state,
      to,
      ...(opts.cmd !== undefined ? { cmd: opts.cmd } : {}),
    });
    const steps =
      to === "cancelled"
        ? Object.fromEntries(
            Object.entries(head.steps).map(([k, v]) => [
              k,
              v === "skipped" || v === "cancelled" ? v : ("cancelled" as const),
            ]),
          )
        : head.steps;
    const next: SessionHead = {
      ...head,
      rev: head.rev + 1,
      state: to,
      steps,
      ...(to === "cancelled" ? { remedies: undefined } : {}),
      ...(opts.harness !== undefined ? { harness: opts.harness } : {}),
    };
    writeHead(root, crs, next);
    return next;
  });
}

/** Update the head's fields a step owns: the harness pointer, the cost, the approval. */
export function updateHead(
  root: string,
  crs: string,
  change: Partial<Pick<SessionHead, "harness" | "cost">> & {
    /** `undefined`, named, clears the earlier one. */
    readonly approval?: string | undefined;
  },
  opts: { readonly expectedRev?: number } = {},
): SessionHead {
  return withLock(root, crs, () => {
    const { head } = readSession(root, crs);
    if (opts.expectedRev !== undefined && opts.expectedRev !== head.rev) {
      throw new SessionError("conflict", `The session changed (it is at revision ${head.rev}).`);
    }
    const { approval = undefined, ...kept } = { ...head, ...change };
    const next: SessionHead = {
      ...kept,
      ...(approval !== undefined ? { approval } : {}),
      rev: head.rev + 1,
    };
    writeHead(root, crs, next);
    return next;
  });
}

/** The steps' fold over the step rows: legal moves applied, anything else an anomaly. */
export function foldSteps(rows: readonly StepRow[]): {
  readonly steps: Readonly<Record<string, CreationStepState>>;
  readonly session: CreationSessionState;
  /** What each step waiting for a person needs. */
  readonly remedies: Readonly<Record<string, CreationRemedy>>;
  readonly anomalies: readonly Anomaly[];
} {
  const remedies: Record<string, CreationRemedy> = {};
  const steps: Record<string, CreationStepState> = Object.fromEntries(
    CREATION_STEPS.map((s) => [s, "pending" as const]),
  );
  let session: CreationSessionState = "open";
  const anomalies: Anomaly[] = [];
  for (const row of rows) {
    if (row.step === "session") {
      if (row.from === null && row.to === "open") continue;
      if (canMove(CREATION_SESSION_MACHINE, session, row.to)) {
        session = row.to as CreationSessionState;
        if (session === "cancelled") {
          for (const k of Object.keys(steps)) {
            if (steps[k] !== "skipped") steps[k] = "cancelled";
            delete remedies[k];
          }
        }
      } else {
        anomalies.push({
          kind: "anomaly",
          reason: `the session cannot move from ${session} to ${row.to}`,
        });
      }
      continue;
    }
    const from = steps[row.step] ?? "pending";
    if (isStepId(row.step) && canMove(CREATION_STEP_MACHINE, from, row.to)) {
      steps[row.step] = row.to as CreationStepState;
      if (row.to === "needs-user-action" && row.remedy !== undefined) {
        remedies[row.step] = row.remedy;
      } else {
        delete remedies[row.step];
      }
    } else {
      anomalies.push({
        kind: "anomaly",
        reason: `${row.step} cannot move from ${from} to ${row.to}`,
      });
    }
  }
  return { steps, session, remedies, anomalies };
}

// ---------------------------------------------------------------------------
// Resources
// ---------------------------------------------------------------------------

/** Record what the session made (`created` before it exists, `finished` once it does). */
export function recordResource(
  root: string,
  crs: string,
  row: Omit<ResourceRow, "at"> & { readonly at?: string },
): void {
  if (!(CREATION_RESOURCE_KINDS as readonly string[]).includes(row.kind)) {
    throw new SessionError("invalid", "That is not a kind of resource a session makes.");
  }
  if ((row.id === undefined) === (row.path === undefined)) {
    throw new SessionError("invalid", "A resource is named by an id or by a path.");
  }
  // A cancelled session makes nothing new. A row about a thing it already made may follow.
  const known = readResources(root, crs).some(
    (r) => r.kind === row.kind && r.id === row.id && r.path === row.path && r.state !== "removed",
  );
  if (isHeld(row) && !known) {
    stateProblem(readSession(root, crs).head.state, "live");
  }
  appendLine(sessionPaths(root, crs).resources, { ...row, at: row.at ?? new Date().toISOString() });
}

/** Every resource, as its latest row says, in the order it was first made. */
export function readResources(root: string, crs: string): ResourceRow[] {
  const latest = new Map<string, ResourceRow>();
  for (const row of readRows<ResourceRow>(sessionPaths(root, crs).resources)) {
    latest.set(`${row.kind}:${row.id ?? row.path}`, row);
  }
  return [...latest.values()];
}

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

export const DRAFT_NAMES = ["intent", "agreement", "answers"] as const;
export type DraftName = (typeof DRAFT_NAMES)[number];

export type Draft<T> = { readonly rev: number; readonly value: T };

/** Said when a saved draft is there and cannot be read: never taken for one nobody wrote. */
const DRAFT_UNREADABLE = "This setup's answers cannot be read now.";

/**
 * A draft as it stands, or revision 0 with `fallback` when none was written. One that is
 * there and cannot be read is refused, so nothing is made from, or saved over, it.
 */
export function readDraft<T>(root: string, crs: string, name: DraftName, fallback: T): Draft<T> {
  const file = readTextFile(join(sessionPaths(root, crs).drafts, `${name}.json`));
  if (file.state === "absent") return { rev: 0, value: fallback };
  const draft = file.state === "present" ? draftIn<T>(file.text) : undefined;
  if (draft === undefined) throw new SessionError("unavailable", DRAFT_UNREADABLE);
  return draft;
}

function draftIn<T>(text: string): Draft<T> | undefined {
  try {
    const held = JSON.parse(text) as Partial<Draft<T>> | null;
    const whole =
      Number.isInteger(held?.rev) && typeof held?.value === "object" && held.value !== null;
    return whole ? (held as Draft<T>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Replace a draft, guarded by its revision. The draft it replaces is kept under
 * `history/<name>/<rev>.json`, the newest {@link DRAFT_HISTORY_CAP} only.
 */
export function writeDraft<T>(
  root: string,
  crs: string,
  name: DraftName,
  value: T,
  opts: { readonly expectedRev?: number } = {},
): Draft<T> {
  return withLock(root, crs, () => {
    stateProblem(readSession(root, crs).head.state, "open");
    const dir = sessionPaths(root, crs).drafts;
    const current = readDraft<T | undefined>(root, crs, name, undefined);
    if (opts.expectedRev !== undefined && opts.expectedRev !== current.rev) {
      throw new SessionError("conflict", `The ${name} changed (it is at revision ${current.rev}).`);
    }
    const history = join(dir, "history", name);
    if (current.rev > 0) {
      ensureDir(history);
      writeWhole(join(history, `${current.rev}.json`), `${JSON.stringify(current)}\n`);
      const kept = readdirSync(history)
        .filter((f) => /^\d+\.json$/.test(f))
        .map((f) => Number(f.slice(0, -5)))
        .sort((a, b) => a - b);
      for (const old of kept.slice(0, Math.max(0, kept.length - DRAFT_HISTORY_CAP))) {
        rmSync(join(history, `${old}.json`), { force: true });
      }
    }
    const next: Draft<T> = { rev: current.rev + 1, value };
    writeWhole(join(dir, `${name}.json`), `${JSON.stringify(next, null, 2)}\n`);
    return next;
  });
}

/** Keep one reflection's persisted verdict; a replay reads it back exactly. */
export function writeReflection(root: string, crs: string, record: unknown): number {
  const dir = sessionPaths(root, crs).reflection;
  ensureDir(dir);
  const n = readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)).length + 1;
  writeWhole(join(dir, `${n}.json`), `${JSON.stringify(record, null, 2)}\n`);
  return n;
}

/** Every persisted reflection, newest first. */
export function readReflections<T>(root: string, crs: string): T[] {
  const dir = sessionPaths(root, crs).reflection;
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => /^\d+\.json$/.test(f));
  } catch {
    return [];
  }
  return files
    .map((f) => Number(f.slice(0, -5)))
    .sort((a, b) => b - a)
    .map((n) => JSON.parse(readFileSync(join(dir, `${n}.json`), "utf8")) as T);
}

// ---------------------------------------------------------------------------
// The frozen approval
// ---------------------------------------------------------------------------

/** Freeze the rows sent to the owner: written whole, once the session generates. */
export function writeApprovalSnapshot(root: string, crs: string, text: string): void {
  withLock(root, crs, () => writeWhole(sessionPaths(root, crs).approval, text));
}

/** What a file holds. One that is there and cannot be read is never called absent. */
export type TextRead =
  | { readonly state: "present"; readonly text: string }
  | { readonly state: "absent" }
  | { readonly state: "unreadable" };

/** Read a session's own text file, telling one that is not there from one that cannot be read now. */
function readTextFile(path: string): TextRead {
  try {
    return { state: "present", text: readFileSync(path, "utf8") };
  } catch (err) {
    return { state: (err as { code?: unknown }).code === "ENOENT" ? "absent" : "unreadable" };
  }
}

/** The frozen rows' exact text. */
export function readApprovalSnapshot(root: string, crs: string): TextRead {
  return readTextFile(sessionPaths(root, crs).approval);
}

// ---------------------------------------------------------------------------
// The source tray and excerpts
// ---------------------------------------------------------------------------

export type SourceKind = "repo" | "path" | "url" | "upload";

/** What the last read of a source found. Only a `read` source has anything to send. */
export type SourceRead = {
  readonly state: "read" | "left-out";
  readonly at: string;
  /** Why it was left out: one of discovery's words, never a path, a link or any text. */
  readonly reason?: string;
};

/**
 * One source in the tray. `included` is the person's choice and only a person changes it;
 * `read` is what discovery found, so a source that could not be read is tried again.
 */
export type SourceRow = {
  /** A content-free id. Anything that names a source outside the session uses it. */
  readonly id: string;
  /** What it is: holds a path or a link, so it stays in the session. */
  readonly ref: string;
  readonly kind: SourceKind;
  readonly included: boolean;
  readonly read?: SourceRead;
  /** A repository: the connection and the name it is read under. */
  readonly connection?: string;
  readonly binding?: string;
  /** A repository's `owner/name`, a folder, a link, or an upload's stored name. */
  readonly target: string;
  /** An upload's file name as given. */
  readonly name?: string;
  readonly bytes?: number;
  readonly addedAt: string;
};

/** The tray as it is; empty when nothing was added, and refused when it cannot be read. */
export function readSources(root: string, crs: string): SourceRow[] {
  const text = keptText(sessionPaths(root, crs).sources);
  return text === undefined ? [] : keptJson<SourceRow[]>(text);
}

/** Replace the tray under the session's lock: `change` gets the current rows. */
export function updateSources(
  root: string,
  crs: string,
  change: (rows: SourceRow[]) => SourceRow[],
): SourceRow[] {
  return withLock(root, crs, () => {
    stateProblem(readSession(root, crs).head.state, "open");
    const next = change(readSources(root, crs));
    writeWhole(sessionPaths(root, crs).sources, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  });
}

/** One stored excerpt: checked chunks with their verdicts, never the source's raw text. */
export type ExcerptRow = {
  readonly ref: string;
  readonly kind: string;
  readonly title: string;
  readonly origin: "source";
  readonly state: "included" | "omitted";
  readonly reason?: string;
  readonly chunks: readonly {
    readonly span: readonly [number, number];
    readonly text: string;
    readonly verdict: "clean" | "suspicious" | "redacted";
  }[];
};

/** Replace the stored excerpts whole. */
export function writeExcerpts(root: string, crs: string, rows: readonly ExcerptRow[]): void {
  writeWhole(
    sessionPaths(root, crs).excerpts,
    rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length > 0 ? "\n" : ""),
  );
}

export function readExcerpts(root: string, crs: string): ExcerptRow[] {
  return (keptText(sessionPaths(root, crs).excerpts) ?? "")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => keptJson<ExcerptRow>(l));
}

// ---------------------------------------------------------------------------
// Uploads
// ---------------------------------------------------------------------------

/** Discovery's document caps: per file, per session, and how many. */
export const UPLOAD_CAPS = Object.freeze({
  fileBytes: 10 * 1024 * 1024,
  totalBytes: 50 * 1024 * 1024,
  files: 200,
});

const megabytes = (bytes: number): string => `${bytes / (1024 * 1024)} MB`;

const UPLOAD_EXT_RE = /^\.[a-z0-9]{1,8}$/;

/** The extension an upload is stored under: its own when it is a plain one, else none. */
function uploadExt(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  const ext = name.slice(dot).toLowerCase();
  return UPLOAD_EXT_RE.test(ext) ? ext : "";
}

/**
 * Store one upload as `context/uploads/<sha256><ext>`, within the caps. Past a cap it
 * throws `too_large` naming the cap, and nothing is stored.
 */
export function addUpload(
  root: string,
  crs: string,
  upload: { readonly name: string; readonly bytes: Uint8Array },
  now?: () => Date,
): SourceRow {
  if (upload.bytes.length > UPLOAD_CAPS.fileBytes) {
    throw new SessionError(
      "too_large",
      `A file may be at most ${megabytes(UPLOAD_CAPS.fileBytes)}.`,
    );
  }
  const sha = createHash("sha256").update(upload.bytes).digest("hex");
  const stored = `${sha}${uploadExt(upload.name)}`;
  const paths = sessionPaths(root, crs);
  let row: SourceRow | undefined;
  updateSources(root, crs, (rows) => {
    const uploads = rows.filter((r) => r.kind === "upload");
    const existing = uploads.find((r) => r.target === stored);
    if (existing !== undefined) {
      const again = { ...existing, included: true };
      row = again;
      return rows.map((r) => (r === existing ? again : r));
    }
    if (uploads.length >= UPLOAD_CAPS.files) {
      throw new SessionError("too_large", `A session holds at most ${UPLOAD_CAPS.files} files.`);
    }
    const total = uploads.reduce((sum, r) => sum + (r.bytes ?? 0), 0);
    if (total + upload.bytes.length > UPLOAD_CAPS.totalBytes) {
      throw new SessionError(
        "too_large",
        `A session's files may be at most ${megabytes(UPLOAD_CAPS.totalBytes)} in all.`,
      );
    }
    ensureDir(paths.uploads);
    const fd = openSync(join(paths.uploads, stored), "w", 0o600);
    try {
      writeSync(fd, upload.bytes);
    } finally {
      closeSync(fd);
    }
    recordResource(root, crs, {
      kind: "upload",
      path: join(paths.uploads, stored),
      sha256: sha,
      state: "finished",
    });
    row = {
      id: mintId("csrc"),
      ref: `upload:${stored}`,
      kind: "upload",
      included: true,
      target: stored,
      name: basename(upload.name).slice(0, 200),
      bytes: upload.bytes.length,
      addedAt: nowIso(now),
    };
    return [...rows, row];
  });
  return row as SourceRow;
}

/** Whether a session folder exists. */
export function sessionExists(root: string, crs: string): boolean {
  return CRS_RE.test(crs) && existsSync(sessionPaths(root, crs).head);
}
