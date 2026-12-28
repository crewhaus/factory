/**
 * `@crewhaus/people-service/erasure`: erasing a person removes their data everywhere
 * CrewHaus keeps it (#521, module brief 329).
 *
 * The vault's resumable order, extended across every harness the person used a profile in:
 *
 * 1. {@link planPersonErasure} reads, and writes nothing: the person's grants, the harnesses
 *    they name, and in each the conversations that used the profile (and the ones their runs
 *    started), their files, their approval requests, their runs still in flight, the
 *    retention pins that name them, the harness's people records, and what the one knowledge
 *    erasure would remove for them. One digest covers all of it.
 * 2. {@link runPersonErasure} plans again and refuses, writing nothing, when the digest moved
 *    since the dry run. Then the profile's row is marked `erasing`, with what it reaches by id.
 * 3. While the row is `erasing`, each step runs from the mark alone and can run again: the
 *    grant files go, in-flight runs are cancelled, open requests withdrawn, the conversations
 *    removed, the knowledge erasure run, pins removed, the people records removed, and both of
 *    each harness's digest keys replaced.
 * 4. Last, the vault: the person's key, their records, the space key's rotation, the
 *    content-free record of the erasure, and the row.
 *
 * A run that stops part way is finished from its mark (`resuming: true`). Nothing here imports
 * control-service or access-control: cancelling a run and withdrawing a request are ports.
 */
import { createHash } from "node:crypto";
import { closeSync, lstatSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import {
  ERASURE_RESIDUE,
  type ErasureCounts,
  type ErasureResidue,
  HARNESS_ID_RE,
  SESSION_ID_RE,
  canTransition,
  classifyRunId,
  isId,
} from "@crewhaus/control-contract";
import { type ErasureGrant, erasureTargets } from "@crewhaus/control-contract/knowledge";
import {
  controlPaths,
  foldStates,
  readTouchedSessions,
  rotateDigestKey,
  runsLedger,
  writeNudgeMarker,
} from "@crewhaus/control-records";
import { pinsNaming, removePins } from "@crewhaus/data-retention-engine";
import type { Redactor } from "@crewhaus/harness-lifecycle/knowledge-sync";
import { KNOWLEDGE_PROJECTION, deleteShard } from "@crewhaus/knowledge-index";
import {
  type ErasureHarness,
  type ErasurePlan,
  authorizeErasure,
  executeErasure,
  planErasure,
} from "@crewhaus/knowledge-index/erasure";
import type { ErasureMark, ErasureReach, PersonGrant, Vault } from "@crewhaus/people/vault";
import {
  APPROVALS_DIGEST_KEY_FILE,
  APPROVALS_LOCK_FILE,
  containedSessionRoot,
  openApprovalsIn,
} from "@crewhaus/session-store";
import { purgeSessions, sessionFilesOf } from "@crewhaus/session-store/erasure";
import { openForReadFd, writeFileSafe } from "@crewhaus/tool-safety/fs";
import { LOG_MAX_BYTES, readFrom } from "@crewhaus/tool-safety/regular-file";

/** A registered harness, as the registry lists it. */
export type ErasureHarnessRow = {
  readonly hrn: string;
  readonly dir: string;
  readonly name: string;
};

/** A run cancel the head could not carry out: the erasure stops, to run again from its mark. */
export class RunNotCancelledError extends Error {
  override readonly name = "RunNotCancelledError";
}

/** What the erasure acts through, injected by the head that runs it. */
export type PersonErasurePorts = {
  readonly vault: Vault;
  /**
   * Every registered harness, read without writing the registry, its folder present or
   * not. A registry that cannot be read throws: it never answers none.
   */
  readonly harnesses: () => readonly ErasureHarnessRow[];
  /**
   * The harness's session root, from its own environment files, when it lies inside the
   * harness folder; `undefined` when it does not or cannot be told. By default the
   * default root, held to the same rule.
   */
  readonly sessionRootOf?: (harnessDir: string) => string | undefined;
  /**
   * Cancel one in-flight run, receipted by the head. It throws when the run was not
   * cancelled: the erasure then stops, and runs again from its mark.
   */
  readonly cancelRun: (hrn: string, run: string) => Promise<void>;
  /**
   * Withdraw these open requests of one harness, superseded `people-erased`. It throws when one
   * could not be ended, which keeps no other one open.
   */
  readonly supersede: (
    hrn: string,
    decisions: readonly string[],
    reason: "people-erased",
  ) => Promise<void>;
  /** The redactor `knowledge sync --push` writes through, so its copies are found. */
  readonly redact?: Redactor;
  /** Home's root, where the search indexes are. */
  readonly hangarRoot?: string;
  /** The acting principal, `prn_…`. */
  readonly actor: string;
  /**
   * Whether the actor's own authority covers a harness the person had no grant on (one a
   * copy of their data reached). A harness they had a grant on needs no more: the profile's
   * owner granted that use.
   */
  readonly mayManage?: (harnessDir: string) => boolean;
  readonly now?: () => number;
  /** Test seam: called after each step outside the vault; a throw stops the erasure there. */
  readonly onStep?: (step: string) => void | Promise<void>;
};

/** The people records of one harness that belong to this person. */
type PeopleRecords = {
  /** Rows of `touched.jsonl` that name one of the person's grants. */
  readonly rows: number;
  /** `inbox/<pgr>/` directories of the person's grants. */
  readonly inboxes: readonly string[];
};

/** One harness's part of a plan. */
export type HarnessPart = {
  readonly hrn: string;
  readonly dir: string;
  readonly name: string;
  readonly grants: readonly string[];
  readonly sessions: readonly string[];
  readonly runs: readonly string[];
  /** Runs still queued, preparing, running or parked. */
  readonly inFlight: readonly string[];
  /** Open requests (pending, or granted and unspent) in those conversations. */
  readonly decisions: readonly string[];
  readonly files: number;
  readonly pins: readonly string[];
  readonly records: PeopleRecords;
  /** What the knowledge erasure would remove here; `undefined` when it has nothing. */
  readonly door: ErasurePlan | undefined;
};

export type PersonErasurePlan = {
  readonly person: string;
  readonly counts: ErasureCounts;
  /** What goes outside the vault, by store: counts only. */
  readonly stores: Readonly<Record<string, number>>;
  readonly residue: readonly ErasureResidue[];
  readonly parts: readonly HarnessPart[];
  readonly inventoryDigest: string;
  /** One digest over the vault's inventory and every part: what the run is bound to. */
  readonly planDigest: string;
  /** Why it cannot run, when it cannot: a harness the actor may not manage. */
  readonly refusal?: string;
  /**
   * Why a run would stop before it starts, while the dry run still shows the plan: a harness
   * the profile was used in that is registered and could not be read, or grants that could
   * not be read.
   */
  readonly blocked?: string;
};

const KNOWN_RESIDUE: ReadonlySet<string> = new Set(ERASURE_RESIDUE);

/** The harness's session root, contained to its folder; `undefined` when it is not. */
function sessionRootFor(ports: PersonErasurePorts, dir: string): string | undefined {
  return ports.sessionRootOf !== undefined
    ? ports.sessionRootOf(dir)
    : containedSessionRoot(dir, {});
}

/** The harness's state directory: where its proof bundles, spills and records are. */
const stateDirOf = (dir: string): string => join(dir, ".crewhaus");

/** Whether a harness's folder is there to be read. */
function folderPresent(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function realOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Whether a run is still in flight: one a cancel can still end. */
function inFlightRuns(dir: string, runs: readonly string[]): string[] {
  if (runs.length === 0) return [];
  const fold = foldStates(runsLedger(dir));
  if (!fold.ok) return [];
  return runs.filter((run) => {
    const state = fold.objects.get(run)?.state;
    return state !== undefined && canTransition("run", state, "cancelled");
  });
}

/** The person's rows in `touched.jsonl`, and their inbox directories. Reads only. */
function peopleRecordsOf(dir: string, grants: ReadonlySet<string>): PeopleRecords {
  const paths = controlPaths(dir);
  const read = readTouchedFile(dir);
  const rows =
    read === undefined
      ? 0
      : read.text.split("\n").filter((line) => grants.has(grantOfLine(line) ?? "")).length;
  const inboxes = [...grants].filter((pgr) => isRealDir(join(dir, paths.peopleInboxDir, pgr)));
  return { rows, inboxes: inboxes.sort() };
}

function isRealDir(path: string): boolean {
  try {
    const st = lstatSync(path);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function fieldOfLine(line: string, name: string): unknown {
  if (line.trim() === "") return undefined;
  try {
    return (JSON.parse(line) as Record<string, unknown>)[name];
  } catch {
    return undefined;
  }
}

function sessionOfLine(line: string): string | undefined {
  const session = fieldOfLine(line, "session");
  return typeof session === "string" && SESSION_ID_RE.test(session) ? session : undefined;
}

function atOfLine(line: string): string {
  const at = fieldOfLine(line, "at");
  return typeof at === "string" ? at : "";
}

function grantOfLine(line: string): string | undefined {
  if (line.trim() === "") return undefined;
  try {
    const grant = (JSON.parse(line) as Record<string, unknown>)["grant"];
    return typeof grant === "string" && isId("pgr", grant) ? grant : undefined;
  } catch {
    return undefined;
  }
}

type TouchedFile = {
  readonly bytes: Buffer;
  readonly text: string;
  readonly dev: number;
  readonly ino: number;
};

/**
 * `touched.jsonl`, whole, with its identity; `undefined` when it is not there. Throws when
 * something is there and was not read (a link, which is not followed, or more than
 * {@link LOG_MAX_BYTES}): it may still name the person.
 */
function readTouchedFile(dir: string): TouchedFile | undefined {
  const opened = openForReadFd(dir, controlPaths(dir).peopleTouchedFile, {
    maxBytes: LOG_MAX_BYTES,
    followLeafSymlink: false,
  });
  if (!opened.ok) {
    if (opened.code === "not-found") return undefined;
    throw new Error(`the people records could not be read: ${opened.reason}`);
  }
  try {
    const { size, dev, ino } = opened.stats;
    const bytes = readFrom(opened.fd, 0, size, size);
    return { bytes, text: bytes.toString("utf8"), dev, ino };
  } finally {
    closeSync(opened.fd);
  }
}

/** The person's residue codes from the knowledge erasure of one harness, as people codes. */
function doorResidue(plan: ErasurePlan, hrn: string): ErasureResidue[] {
  const out: ErasureResidue[] = [];
  for (const left of plan.residue) {
    // The vault names backups once for the whole erasure.
    if (left.code === "backups" || !KNOWN_RESIDUE.has(left.code)) continue;
    out.push({
      code: left.code as ErasureResidue["code"],
      hrn,
      ...(left.harness !== undefined ? { harness: left.harness } : {}),
    });
  }
  return out;
}

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** The vault's own residue, as the admin names it. */
export type VaultResidue = (person: string) => readonly ErasureResidue[];

/**
 * Plan one harness's part from what the mark (or the grants) names: its conversations and
 * runs, and what each store holds of them. Reads only.
 */
async function partOf(
  ports: PersonErasurePorts,
  person: string,
  row: ErasureHarnessRow,
  grants: readonly string[],
  reach: Pick<ErasureReach, "sessions" | "runs"> | undefined,
): Promise<{
  readonly part: HarnessPart;
  readonly residue: ErasureResidue[];
  readonly unreadable: boolean;
}> {
  const residue: ErasureResidue[] = [];
  /** Whether part of this harness could not be read: a run would stop before it starts. */
  let unreadable = false;
  const unread = (): void => {
    unreadable = true;
    residue.push({ code: "unread-harness", hrn: row.hrn });
  };
  const sessionRoot = sessionRootFor(ports, row.dir);
  if (sessionRoot === undefined) unread();
  let sessions: readonly string[];
  let runs: readonly string[];
  if (reach !== undefined) {
    sessions = reach.sessions;
    runs = reach.runs;
  } else {
    const touched = readTouchedSessions(row.dir, {
      grants,
      ...(sessionRoot !== undefined ? { sessionRoot } : {}),
    });
    if (touched.unread > 0 || touched.truncated) unread();
    sessions = touched.sessions;
    runs = touched.runs;
  }
  const nowMs = (ports.now ?? Date.now)();
  let decisions: readonly string[] = [];
  if (sessionRoot !== undefined) {
    try {
      decisions = openApprovalsIn(sessionRoot, sessions, nowMs);
    } catch {
      unread();
    }
  }
  const left =
    sessionRoot !== undefined
      ? sessionFilesOf(sessionRoot, sessions, runs, stateDirOf(row.dir))
      : { files: [], dirs: [], unread: 0 };
  // What a link leads to is never looked at: removing the link would leave it there.
  if (left.unread > 0) unread();
  let pins: readonly string[] = [];
  try {
    pins = pinsNaming(row.dir, sessions);
  } catch {
    unread();
  }
  let records: PeopleRecords = { rows: 0, inboxes: [] };
  try {
    records = peopleRecordsOf(row.dir, new Set(grants));
  } catch {
    unread();
  }
  let door: ErasurePlan | undefined;
  if (sessions.length > 0) {
    const harnesses: ErasureHarness[] = ports
      .harnesses()
      .map((h) => ({ dir: h.dir, hrn: h.hrn, name: h.name }));
    const plan = await planErasure({
      harnessDir: row.dir,
      hrn: row.hrn,
      harnessName: row.name,
      ...(ports.hangarRoot !== undefined ? { hangarRoot: ports.hangarRoot } : {}),
      items: [],
      includeSources: true,
      basis: { kind: "person", person, sessions },
      harnesses,
      ...(ports.redact !== undefined ? { redact: ports.redact } : {}),
      ...(ports.now !== undefined ? { now: () => new Date((ports.now as () => number)()) } : {}),
    });
    // A store of this harness that could not be looked in may still hold what they left.
    if (plan.residue.some(({ code }) => code === "unread-here")) unread();
    residue.push(...doorResidue(plan, row.hrn));
    if (plan.scopes.length > 0) door = plan;
  }
  return {
    unreadable,
    part: {
      hrn: row.hrn,
      dir: row.dir,
      name: row.name,
      grants: [...grants].sort(),
      sessions,
      runs,
      inFlight: inFlightRuns(row.dir, runs),
      decisions,
      files: left.files.length + left.dirs.length,
      pins,
      records,
      door,
    },
    residue,
  };
}

/** The digest of what a part reaches: a store that changes moves it. */
function partDigest(part: HarnessPart): unknown {
  return [
    part.hrn,
    part.grants,
    part.sessions,
    part.runs,
    part.inFlight,
    part.decisions,
    part.files,
    part.pins,
    part.records,
    part.door?.digest ?? null,
  ];
}

/**
 * List what erasing this person would remove and what would stay. Writes nothing.
 * `vaultResidue` names what the vault's own erasure leaves (exports, backups, the space key).
 */
export async function planPersonErasure(
  ports: PersonErasurePorts,
  person: string,
  vaultResidue: VaultResidue,
): Promise<PersonErasurePlan> {
  const { vault } = ports;
  const inventory = await vault.inventory(person);
  const { grants, unread } = vault.grantsOf(person);
  const residue: ErasureResidue[] = [...vaultResidue(person)];
  /** Harnesses (by name) or records a run cannot proceed without reading. */
  const blocking: string[] = [];
  if (unread > 0) {
    residue.push({ code: "unread-harness" });
    blocking.push("the profile's grants");
  }
  const registry = ports.harnesses();
  const byHrn = new Map<string, string[]>();
  for (const grant of grants)
    byHrn.set(grant.harness, [...(byHrn.get(grant.harness) ?? []), grant.pgr]);
  const parts: HarnessPart[] = [];
  for (const [hrn, pgrs] of [...byHrn].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const row = registry.find((h) => h.hrn === hrn);
    // A harness not registered here is named, and the erasure goes on without it.
    if (row === undefined) {
      residue.push({ code: "unread-harness", hrn });
      continue;
    }
    // A registered harness whose folder is not there (unmounted, moved) stops the run
    // before it starts: run it again once the folder is back.
    if (!folderPresent(row.dir)) {
      residue.push({ code: "unread-harness", hrn });
      blocking.push(row.name);
      continue;
    }
    const planned = await partOf(ports, person, row, pgrs, undefined);
    parts.push(planned.part);
    residue.push(...planned.residue);
    if (planned.unreadable) blocking.push(row.name);
  }
  // Every copy of this person's state kept with its people records: a backup or an archive
  // of a harness they used a profile in (or of one with no id, which could be any).
  const granted = new Set(byHrn.keys());
  for (const kept of vault.readRetained()) {
    if (kept.hrn !== undefined && !granted.has(kept.hrn)) continue;
    residue.push({
      code: kept.kind === "backup" ? "included-backup" : "included-archive",
      at: kept.at,
      ...(kept.hrn !== undefined ? { hrn: kept.hrn } : {}),
    });
  }
  const stores = storesOf(parts);
  const refusal = refusalOf(ports, parts);
  const counts: ErasureCounts = {
    notes: inventory.notes,
    revisions: inventory.revisions,
    rejected: inventory.rejected,
    exports: inventory.exports,
  };
  const planDigest = sha256([
    inventory.digest,
    parts.map(partDigest),
    residue.map((r) => [r.code, r.hrn ?? null, r.harness ?? null, r.at ?? null]),
  ]);
  return {
    person,
    counts,
    stores,
    residue,
    parts,
    inventoryDigest: inventory.digest,
    planDigest,
    ...(refusal !== undefined ? { refusal } : {}),
    ...(blocking.length > 0
      ? {
          blocked: `Part of what this profile was used in could not be read (${[...new Set(blocking)].sort().join(", ")}), so nothing was erased. Fix it, then run this again.`,
        }
      : {}),
  };
}

/** What goes outside the vault, summed over every part, by store. */
function storesOf(parts: readonly HarnessPart[]): Record<string, number> {
  const out: Record<string, number> = {};
  const add = (store: string, n: number): void => {
    if (n > 0) out[store] = (out[store] ?? 0) + n;
  };
  for (const part of parts) {
    add("conversations", part.sessions.length);
    add("conversation-files", part.files);
    add("requests", part.decisions.length);
    add("runs-in-flight", part.inFlight.length);
    add("pins", part.pins.length);
    add("people-records", part.records.rows + part.records.inboxes.length + part.grants.length);
    for (const target of part.door?.targets ?? []) add(target.store, target.copies);
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** The harnesses a part's knowledge erasure reaches that the actor may not manage. */
function refusalOf(ports: PersonErasurePorts, parts: readonly HarnessPart[]): string | undefined {
  const granted = new Set(parts.map((part) => realOr(part.dir)));
  for (const part of parts) {
    for (const dir of part.door?.harnesses ?? []) {
      if (granted.has(realOr(dir))) continue;
      if (ports.mayManage?.(dir) !== true) {
        return `A copy of this person's data is in a harness you don't manage (${basename(resolve(dir))}), so nothing was erased.`;
      }
    }
  }
  return undefined;
}

/** The mark's reach for a plan: validated ids only, never a path. */
export function reachOf(plan: PersonErasurePlan): ErasureReach[] {
  return plan.parts.map((part) => ({
    hrn: part.hrn,
    grants: [...part.grants],
    sessions: part.sessions.filter((id) => SESSION_ID_RE.test(id)),
    // The one run-id rule every store of the erasure uses: a family the contract classifies.
    runs: part.runs.filter((id) => classifyRunId(id).family !== "unknown"),
    decisions: [...part.decisions],
  }));
}

/** The grant the person erasure holds for the stores it acts on itself, built from the mark. */
function storeGrant(
  mark: ErasureMark,
  reach: ErasureReach,
  dir: string,
  sessionRoot: string,
): ErasureGrant {
  return {
    nonce: mark.per,
    digest: mark.planDigest ?? mark.inventoryDigest,
    scopes: [
      { store: "sessions", root: sessionRoot, targets: [...reach.sessions, ...reach.runs] },
      { store: "rendezvous", root: sessionRoot, targets: [...reach.sessions] },
      { store: "pins", root: dir, targets: [...reach.sessions] },
      { store: "people-records", root: dir, targets: [...(reach.grants ?? [])] },
    ],
  };
}

function sameDir(a: string, b: string): boolean {
  return realOr(a) === realOr(b);
}

/**
 * Remove the person's rows from `touched.jsonl` and their inbox directories, only for the
 * grants the erasure's `people-records` scope names and, of those rows, only the ones of
 * conversations the erasure removed (`sessions`). Each such conversation keeps one
 * content-free row, its id alone, so a log written again under its id after the erasure
 * still counts as one that used a profile. The file is rewritten only while its device,
 * inode and bytes are the ones read. Answers what it removed.
 */
export function purgePeopleRecords(
  dir: string,
  grants: readonly string[],
  grant: ErasureGrant,
  sessions: readonly string[] = [],
): { readonly rows: number; readonly inboxes: number } {
  const targets = erasureTargets(grant, {
    store: "people-records",
    sameRoot: (given) => sameDir(given, dir),
  });
  if (targets === undefined) throw new Error("this erasure does not cover the people records");
  for (const pgr of grants) {
    if (!isId("pgr", pgr) || !targets.has(pgr)) {
      throw new Error("this erasure does not name every grant it was given");
    }
  }
  const wanted = new Set(grants);
  const erased = new Set(sessions.filter((id) => SESSION_ID_RE.test(id)));
  const paths = controlPaths(dir);
  let rows = 0;
  const first = readTouchedFile(dir);
  if (first !== undefined) {
    const lines = first.text.split("\n").filter((line) => line.trim() !== "");
    const kept: string[] = [];
    const bare = new Set<string>();
    for (const line of lines) {
      const session = sessionOfLine(line);
      if (session !== undefined && grantOfLine(line) === undefined) bare.add(session);
    }
    for (const line of lines) {
      const session = sessionOfLine(line);
      if (!wanted.has(grantOfLine(line) ?? "") || session === undefined || !erased.has(session)) {
        kept.push(line);
        continue;
      }
      rows += 1;
      if (bare.has(session)) continue;
      bare.add(session);
      kept.push(JSON.stringify({ v: 1, at: atOfLine(line), session }));
    }
    if (rows > 0) {
      const again = readTouchedFile(dir);
      if (
        again === undefined ||
        again.dev !== first.dev ||
        again.ino !== first.ino ||
        !again.bytes.equals(first.bytes)
      ) {
        throw new Error("the people records changed while they were erased; run it again");
      }
      const written = writeFileSafe(
        dir,
        paths.peopleTouchedFile,
        kept.length > 0 ? `${kept.join("\n")}\n` : "",
        { overwrite: true, mode: 0o600 },
      );
      if (!written.ok)
        throw new Error(`the people records were left as they are: ${written.reason}`);
    }
  }
  let inboxes = 0;
  const inboxDir = join(dir, paths.peopleInboxDir);
  for (const pgr of wanted) {
    const at = join(inboxDir, pgr);
    const rel = relative(dir, at);
    if (rel.startsWith("..") || isAbsolute(rel)) continue;
    // A real directory under a real inbox: a link is never followed.
    if (isRealDir(inboxDir) && isRealDir(at)) {
      rmSync(at, { recursive: true, force: true });
      inboxes += 1;
    }
  }
  return { rows, inboxes };
}

/**
 * Every step outside the vault, from the mark alone. Each is idempotent: a run that stopped
 * part way runs them all again and reaches the same end.
 */
export async function finishFromMark(
  ports: PersonErasurePorts,
  person: string,
  mark: ErasureMark,
): Promise<void> {
  const step = async (name: string): Promise<void> => {
    await ports.onStep?.(name);
  };
  const registry = ports.harnesses();
  // The grant files and packs, while the vault is still there to hold them.
  const { grants } = ports.vault.grantsOf(person);
  if (grants.length > 0) {
    await ports.vault.write(async (w) => {
      for (const grant of grants as readonly PersonGrant[]) w.removeGrant(grant);
    });
  }
  await step("grants");
  for (const reach of mark.reach ?? []) {
    if (!HARNESS_ID_RE.test(reach.hrn)) continue;
    const row = registry.find((h) => h.hrn === reach.hrn);
    // A harness the erasure reached and cannot reach now stops it here: the profile stays
    // marked, and the erasure runs again from the mark once the harness is back.
    if (row === undefined) {
      throw new Error(
        `a harness this erasure reaches (${reach.hrn}) is not registered here; register its folder again (crewhaus harness add <dir>), then run the erasure again`,
      );
    }
    if (!folderPresent(row.dir)) {
      throw new Error(
        `the folder of the harness ${row.name} is not there; put it back, then run the erasure again`,
      );
    }
    const dir = row.dir;
    const sessionRoot = sessionRootFor(ports, dir);
    if (sessionRoot === undefined) {
      throw new Error(
        `the conversations of the harness ${row.name} are kept outside its folder, so they could not be erased; keep them inside it, then run the erasure again`,
      );
    }
    const grant = storeGrant(mark, reach, dir, sessionRoot);
    const cancelled = inFlightRuns(dir, reach.runs);
    for (const run of cancelled) await ports.cancelRun(reach.hrn, run);
    // A run still going could write to a conversation after it is removed.
    const going = inFlightRuns(dir, cancelled);
    if (going.length > 0) {
      throw new RunNotCancelledError(
        `a run in ${row.name} has not stopped yet (${going.join(", ")}); run the erasure again once it has`,
      );
    }
    await step(`runs:${reach.hrn}`);
    // Read again: what was asked in the place of a planned one is in the same conversation.
    const open = openApprovalsIn(sessionRoot, reach.sessions, (ports.now ?? Date.now)());
    if (open.length > 0) await ports.supersede(reach.hrn, open, "people-erased");
    await step(`requests:${reach.hrn}`);
    // The knowledge erasure first: what the conversations left is found by their ids.
    if (reach.sessions.length > 0) {
      const planned = await partOf(ports, person, row, reach.grants ?? [], reach);
      if (planned.unreadable) {
        throw new Error(
          `part of what the harness ${row.name} keeps could not be read, so it was not erased; fix it, then run the erasure again`,
        );
      }
      if (planned.part.door !== undefined) {
        const reached = new Set(
          (mark.reach ?? []).flatMap((r) => {
            const h = registry.find((x) => x.hrn === r.hrn);
            return h === undefined ? [] : [realOr(h.dir)];
          }),
        );
        const authorized = authorizeErasure(planned.part.door, {
          mayManage: (d) => reached.has(realOr(d)) || ports.mayManage?.(d) === true,
          confirmName: row.name,
          harnessName: row.name,
        });
        if (!authorized.ok) throw new Error(authorized.reason);
        const done = await executeErasure(authorized.grant, { actor: { principal: ports.actor } });
        if (!done.ok) throw new Error(done.reason);
        if (done.failed.length > 0) {
          throw new Error(`could not erase ${done.failed.join(", ")}; run the erasure again`);
        }
      }
    }
    await step(`knowledge:${reach.hrn}`);
    await purgeSessions(sessionRoot, reach.sessions, grant, {
      runs: reach.runs,
      now: () => new Date((ports.now ?? Date.now)()),
      stateDir: stateDirOf(dir),
    });
    await step(`sessions:${reach.hrn}`);
    // An active audit window defers what the retention sweep deletes, never an erasure: these
    // conversations went above, and the window stays in force for every other one.
    const pins = erasureTargets(grant, { store: "pins", sameRoot: (g) => sameDir(g, dir) });
    removePins(
      dir,
      reach.sessions.filter((id) => pins?.has(id) === true),
    );
    await step(`pins:${reach.hrn}`);
    purgePeopleRecords(dir, reach.grants ?? [], grant, reach.sessions);
    await step(`records:${reach.hrn}`);
    // A harness with none of the person's conversations holds no digest of them: its keys
    // stay, and so does every join made under them.
    if (reach.sessions.length > 0) {
      // A digest made under either key before now joins nothing made after.
      for (const rotated of [
        await rotateDigestKey(dir),
        await rotateDigestKey(sessionRoot, {
          file: APPROVALS_DIGEST_KEY_FILE,
          lock: APPROVALS_LOCK_FILE,
        }),
      ]) {
        if ("reason" in rotated)
          throw new Error(`a digest key could not be replaced: ${rotated.reason}`);
      }
      // The search index lists personal rows by handles made under the old key: it is built
      // again, under the new one.
      if (ports.hangarRoot !== undefined) {
        deleteShard(ports.hangarRoot, reach.hrn);
        writeNudgeMarker(ports.hangarRoot, KNOWLEDGE_PROJECTION, reach.hrn);
      }
    }
    await step(`keys:${reach.hrn}`);
  }
}
