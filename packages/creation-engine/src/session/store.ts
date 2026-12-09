/**
 * A creation session's records, under `<hangarRoot>/creation/<crs>/`:
 *
 * - `session.json`: the head (`rev` is a compare-and-set counter);
 * - `steps/NNNNNN.jsonl`: every step move, content-free;
 * - `resources.jsonl`: what the session made, so a resume reuses it and a cleanup removes
 *   only it;
 * - `context/sources.json`, `context/uploads/`, `context/excerpts.jsonl`: the source tray,
 *   the uploaded files and the checked excerpts;
 * - `drafts/{intent,agreement,answers}.json` with `history/`, and `drafts/reflection/`;
 * - `work/`: a workspace job's working folder.
 *
 * Folders are `0700` and files `0600`. Every write is a whole-file replace (a temporary
 * file, then a rename) or an append, and every move of a step is written before it is
 * answered. A move the machine does not allow is refused and never applied.
 */
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, join } from "node:path";
import {
  CREATION_REMEDIES,
  CREATION_RESOURCE_KINDS,
  CREATION_SESSION_MACHINE,
  CREATION_STEPS,
  CREATION_STEP_MACHINE,
  type CreationOutcome,
  type CreationRemedy,
  type CreationResourceKind,
  type CreationSessionState,
  type CreationStepState,
  isStoredActor,
  mintId,
} from "@crewhaus/control-contract";
import { resolveHangarRoot } from "@crewhaus/harness-registry";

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
  readonly createdAt: string;
  readonly from: SessionFrom;
  /** The shape template it started from, when one was picked. */
  readonly template?: string;
  /** The harness it generated: its registry id (none until it is registered) and folder. */
  readonly harness?: { readonly id: string | null; readonly dir: string };
  readonly cost: { readonly usdMicros: number | null; readonly capUsdMicros: number };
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
};

export type ResourceState = "created" | "finished" | "removed";

/** One thing a session made: a folder or file by path, a record by id. */
export type ResourceRow = {
  readonly at: string;
  readonly kind: CreationResourceKind;
  readonly id?: string;
  readonly path?: string;
  readonly state: ResourceState;
};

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
  readonly code: "not_found" | "invalid" | "conflict" | "illegal" | "unavailable" | "too_large";
  constructor(code: SessionError["code"], message: string) {
    super(message);
    this.code = code;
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
    steps: join(dir, "steps"),
    resources: join(dir, "resources.jsonl"),
    context: join(dir, "context"),
    sources: join(dir, "context", "sources.json"),
    uploads: join(dir, "context", "uploads"),
    excerpts: join(dir, "context", "excerpts.jsonl"),
    drafts: join(dir, "drafts"),
    reflection: join(dir, "drafts", "reflection"),
    work: join(dir, "work"),
  };
};

function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
}

/** Replace a file whole: a temporary file beside it, then a rename. */
export function writeWhole(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.${Date.now().toString(36)}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

function appendLine(path: string, row: unknown): void {
  appendFileSync(path, `${JSON.stringify(row)}\n`, { mode: 0o600 });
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
      if (tries > 2_000) throw new SessionError("unavailable", "The session is busy. Try again.");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

const nowIso = (now?: () => Date): string => (now ?? (() => new Date()))().toISOString();

export type OpenOptions = {
  readonly root: string;
  readonly outcome: CreationOutcome | null;
  readonly createdBy: string | null;
  readonly from: SessionFrom;
  readonly template?: string;
  readonly capUsdMicros?: number;
  readonly now?: () => Date;
  /** The id to use: a caller that names the session before it exists (a receipt). */
  readonly crs?: string;
};

/** Start a session: its folder, its head, and its first step row. */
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
    createdAt: at,
    from: opts.from,
    ...(opts.template !== undefined ? { template: opts.template } : {}),
    cost: { usdMicros: 0, capUsdMicros: opts.capUsdMicros ?? DEFAULT_SESSION_CAP_USD_MICROS },
  };
  appendLine(join(paths.steps, stepFileName(1)), { at, step: "session", from: null, to: "open" });
  writeWhole(paths.head, `${JSON.stringify(head, null, 2)}\n`);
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
  const rows: StepRow[] = [];
  for (const file of stepFiles(dir, NODE_FS)) {
    for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
      if (line.trim() === "") continue;
      try {
        rows.push(JSON.parse(line) as StepRow);
      } catch {
        // a torn line: not a row
      }
    }
  }
  return rows;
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
      ...(opts.harness !== undefined ? { harness: opts.harness } : {}),
    };
    writeHead(root, crs, next);
    return next;
  });
}

/** Update the head's fields a step owns (the harness pointer, the cost, the outcome). */
export function updateHead(
  root: string,
  crs: string,
  change: Partial<Pick<SessionHead, "harness" | "cost" | "outcome" | "template">>,
  opts: { readonly expectedRev?: number } = {},
): SessionHead {
  return withLock(root, crs, () => {
    const { head } = readSession(root, crs);
    if (opts.expectedRev !== undefined && opts.expectedRev !== head.rev) {
      throw new SessionError("conflict", `The session changed (it is at revision ${head.rev}).`);
    }
    const next: SessionHead = { ...head, ...change, rev: head.rev + 1 };
    writeHead(root, crs, next);
    return next;
  });
}

/** The steps' fold over the step rows: legal moves applied, anything else an anomaly. */
export function foldSteps(rows: readonly StepRow[]): {
  readonly steps: Readonly<Record<string, CreationStepState>>;
  readonly session: CreationSessionState;
  readonly anomalies: readonly Anomaly[];
} {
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
    } else {
      anomalies.push({
        kind: "anomaly",
        reason: `${row.step} cannot move from ${from} to ${row.to}`,
      });
    }
  }
  return { steps, session, anomalies };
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
  appendLine(sessionPaths(root, crs).resources, { ...row, at: row.at ?? new Date().toISOString() });
}

/** Every resource, as its latest row says, in the order it was first made. */
export function readResources(root: string, crs: string): ResourceRow[] {
  let text: string;
  try {
    text = readFileSync(sessionPaths(root, crs).resources, "utf8");
  } catch {
    return [];
  }
  const latest = new Map<string, ResourceRow>();
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const row = JSON.parse(line) as ResourceRow;
      latest.set(`${row.kind}:${row.id ?? row.path}`, row);
    } catch {
      // a torn line
    }
  }
  return [...latest.values()];
}

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

export const DRAFT_NAMES = ["intent", "agreement", "answers"] as const;
export type DraftName = (typeof DRAFT_NAMES)[number];

export type Draft<T> = { readonly rev: number; readonly value: T };

/** A draft as it stands, or revision 0 with `fallback` when none was written. */
export function readDraft<T>(root: string, crs: string, name: DraftName, fallback: T): Draft<T> {
  try {
    const text = readFileSync(join(sessionPaths(root, crs).drafts, `${name}.json`), "utf8");
    return JSON.parse(text) as Draft<T>;
  } catch {
    return { rev: 0, value: fallback };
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

/** The latest persisted reflection, or `undefined`. */
export function latestReflection<T>(root: string, crs: string): T | undefined {
  const dir = sessionPaths(root, crs).reflection;
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => /^\d+\.json$/.test(f));
  } catch {
    return undefined;
  }
  const last = files.map((f) => Number(f.slice(0, -5))).sort((a, b) => b - a)[0];
  if (last === undefined) return undefined;
  return JSON.parse(readFileSync(join(dir, `${last}.json`), "utf8")) as T;
}

// ---------------------------------------------------------------------------
// The source tray and excerpts
// ---------------------------------------------------------------------------

export type SourceKind = "repo" | "path" | "url" | "upload";

/** One source in the tray: what it is, whether it is sent, and why not. */
export type SourceRow = {
  readonly ref: string;
  readonly kind: SourceKind;
  readonly included: boolean;
  readonly reason?: string;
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

export function readSources(root: string, crs: string): SourceRow[] {
  try {
    return JSON.parse(readFileSync(sessionPaths(root, crs).sources, "utf8")) as SourceRow[];
  } catch {
    return [];
  }
}

/** Replace the tray under the session's lock: `change` gets the current rows. */
export function updateSources(
  root: string,
  crs: string,
  change: (rows: SourceRow[]) => SourceRow[],
): SourceRow[] {
  return withLock(root, crs, () => {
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
  let text: string;
  try {
    text = readFileSync(sessionPaths(root, crs).excerpts, "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as ExcerptRow);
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
    throw new SessionError("too_large", `A file may be at most ${UPLOAD_CAPS.fileBytes} bytes.`);
  }
  const sha = createHash("sha256").update(upload.bytes).digest("hex");
  const stored = `${sha}${uploadExt(upload.name)}`;
  const paths = sessionPaths(root, crs);
  let row: SourceRow | undefined;
  updateSources(root, crs, (rows) => {
    const uploads = rows.filter((r) => r.kind === "upload");
    const existing = uploads.find((r) => r.target === stored);
    if (existing !== undefined) {
      row = existing;
      return rows;
    }
    if (uploads.length >= UPLOAD_CAPS.files) {
      throw new SessionError("too_large", `A session holds at most ${UPLOAD_CAPS.files} files.`);
    }
    const total = uploads.reduce((sum, r) => sum + (r.bytes ?? 0), 0);
    if (total + upload.bytes.length > UPLOAD_CAPS.totalBytes) {
      throw new SessionError(
        "too_large",
        `A session's files may be at most ${UPLOAD_CAPS.totalBytes} bytes in all.`,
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
      state: "finished",
    });
    row = {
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
