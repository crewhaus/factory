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
 * 2. The admin's `runErasure` plans again and refuses, erasing nothing, when the digest moved
 *    since the dry run. Then, in one vault write, the person's packs go, what the harnesses'
 *    records name is read once more ({@link reachMoved}), and the profile's row is marked
 *    `erasing`, with what it reaches by id.
 * 3. While the row is `erasing`, each step runs from the mark alone and can run again
 *    ({@link finishFromMark}): every harness's pack folder and index are left without the
 *    person's grants and then the grant files go, in one vault write; in-flight runs are
 *    cancelled, and what the records name by then joins the mark before anything of that
 *    harness is removed; open requests are withdrawn, the conversations removed, the
 *    knowledge erasure run, pins removed, the people records removed, and both of each
 *    harness's digest keys replaced. The mark then says that harness is done, and a later run
 *    passes it over unless it finds more there. A harness that can't be erased now keeps no other one from it.
 * 4. Last, the vault: the person's key, their records, the space key's rotation, the
 *    content-free record of the erasure, and the row.
 *
 * A run that stops part way is finished from its mark (`resuming: true`). Nothing here imports
 * control-service or access-control: cancelling a run and withdrawing a request are ports.
 */
import { createHash } from "node:crypto";
import { closeSync, lstatSync, rmSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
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
  touchedUndetermined,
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
import {
  type ErasureMark,
  type ErasureReach,
  type PersonGrant,
  type Vault,
  type VaultWriter,
  unitedReach,
} from "@crewhaus/people/vault";
import {
  APPROVALS_DIGEST_KEY_FILE,
  APPROVALS_LOCK_FILE,
  containedSessionRoot,
  holdsApprovalsOf,
  openApprovalsIn,
} from "@crewhaus/session-store";
import { purgeSessions, sessionFilesOf } from "@crewhaus/session-store/erasure";
import {
  openForReadFd,
  placeOnDisk,
  relativeToPlace,
  writeFileSafe,
} from "@crewhaus/tool-safety/fs";
import { LOG_MAX_BYTES, readFrom } from "@crewhaus/tool-safety/regular-file";
import {
  GrantsUnreadError,
  type HarnessesLeft,
  clearPacks,
  leftIn,
  packsWithoutRecord,
  writeIndexes,
} from "./grants";

export { type HarnessesLeft, leftEffects } from "./grants";

/** A registered harness, as the registry lists it. */
export type ErasureHarnessRow = {
  readonly hrn: string;
  readonly dir: string;
  readonly name: string;
};

/**
 * What keeps an erasure from one harness, in words that name it. The erasure goes on with the
 * other harnesses, then stops with every one of these, to run again from its mark.
 */
export class HarnessHeldError extends Error {
  override readonly name: string = "HarnessHeldError";
}

/** A run cancel the head could not carry out. */
export class RunNotCancelledError extends HarnessHeldError {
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
   * cancelled ({@link RunNotCancelledError}): the erasure then leaves this harness, and runs
   * again from its mark.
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
  /** Those of them with no log where they are looked for: a run would remove none. */
  readonly elsewhere: readonly string[];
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
  /** {@link rootDigestOf} where its conversations were looked for, when that can be told. */
  readonly rootDigest?: string;
  /** Whether that place holds a file or a request of any of them. */
  readonly holds: boolean;
};

export type PersonErasurePlan = {
  readonly person: string;
  /** Every grant the profile has, also on a harness no part covers (one not registered). */
  readonly grants: readonly PersonGrant[];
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
   * the profile was used in that is registered and could not be read, grants that could not
   * be read (`unreadGrants` names their files' grants), or conversations left in a harness's
   * default folder while it keeps them in another (`conversations-in-default` when that is
   * all).
   */
  readonly blocked?: {
    readonly reason: "unreadable" | "conversations-in-default";
    readonly message: string;
    readonly unreadGrants: readonly string[];
  };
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

/**
 * Whether a harness's folder is there to be read, with a harness in it: its spec, or its
 * state directory. A folder that is there and holds neither (where a volume is mounted once
 * it is back) is not the harness, and nothing it does not hold says anything about one.
 */
export function harnessPresent(dir: string): boolean {
  const is = (path: string, kind: "isFile" | "isDirectory"): boolean => {
    try {
      return statSync(path)[kind]();
    } catch {
      return false;
    }
  };
  return is(join(dir, "crewhaus.yaml"), "isFile") || is(stateDirOf(dir), "isDirectory");
}

/**
 * Whether one of these conversations has its log in the harness's default place while its
 * conversations are looked for in another: then `sessionRoot` is not where they all are.
 * One that can't be looked for counts as there.
 */
function logsLeftInDefault(dir: string, sessionRoot: string, sessions: readonly string[]): boolean {
  const usual = join(stateDirOf(dir), "sessions");
  if (sameDir(usual, sessionRoot)) return false;
  return sessions.some((id) => {
    try {
      lstatSync(join(usual, `${id}.jsonl`));
      return true;
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      return code !== "ENOENT" && code !== "ENOTDIR";
    }
  });
}

/** What an owner of several harnesses needs to know of CREWHAUS_SESSION_DIR. */
const IN_ITS_OWN_ENV =
  "set in that harness's own .env and not in this shell, it holds for that harness alone";

/** That {@link logsLeftInDefault}, in words, and what to do about it. */
const leftInDefaultText = (name: string): string =>
  `Conversations that used this profile are still in .crewhaus/sessions of ${name}, while CREWHAUS_SESSION_DIR names another place for them. Move or delete them, or set that variable as the harness has it (${IN_ITS_OWN_ENV}), then run this again.`;

/**
 * The conversations with no log in `sessionRoot`: they are somewhere else, or gone. One that
 * can't be looked at counts. Reads only.
 */
export function logsNotIn(sessionRoot: string, sessions: readonly string[]): readonly string[] {
  return sessions.filter((id) => {
    try {
      return !lstatSync(join(sessionRoot, `${id}.jsonl`)).isFile();
    } catch {
      return true;
    }
  });
}

/** The conversations `residue` says are not where this harness keeps its own. */
const elsewhereIn = (residue: readonly ErasureResidue[], hrn: string): readonly string[] =>
  residue.flatMap((line) =>
    line.code === "conversations-elsewhere" && line.hrn === hrn ? (line.sessions ?? []) : [],
  );

/** `residue` with `sessions` as those conversations: no line when there are none. */
function withElsewhere(
  residue: readonly ErasureResidue[],
  hrn: string,
  sessions: readonly string[],
): readonly ErasureResidue[] {
  const rest = residue.filter(
    (line) => !(line.code === "conversations-elsewhere" && line.hrn === hrn),
  );
  return sessions.length === 0
    ? rest
    : [...rest, { code: "conversations-elsewhere", hrn, sessions: [...new Set(sessions)].sort() }];
}

/**
 * A digest of where a harness keeps its conversations, relative to its folder, so a mark can
 * hold it without a path. It is the same however the place is spelled, and once the harness's
 * folder has moved.
 */
export function rootDigestOf(dir: string, sessionRoot: string): string {
  const [home, place] = [realOr(dir), realOr(sessionRoot)];
  const rel = relativeToPlace(home, place) ?? relative(home, place);
  return sha256(rel.split(sep).join("/"));
}

/**
 * Where `path` really is: links followed, and each folder that is there named as the disk
 * names it, letter case included. A path that can't be looked up is only made absolute.
 */
function realOr(path: string): string {
  const abs = resolve(path);
  try {
    const { at, named } = placeOnDisk(abs);
    return named ?? at;
  } catch {
    return abs;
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

/**
 * Whether a harness's own list of conversations names one, none of `covered`, that used a
 * profile under a grant not in `known`; `undefined` when that list, or a line of it, can't be
 * read and no other line says so. The conversations themselves are not looked in, and a list
 * whose harness is not there names none.
 */
function usedWithoutRecord(
  dir: string,
  known: ReadonlySet<string>,
  covered: ReadonlySet<string>,
): boolean | undefined {
  let lines: readonly string[];
  try {
    lines = (readTouchedFile(dir)?.text ?? "").split("\n").filter((line) => line.trim() !== "");
  } catch {
    return undefined;
  }
  const used = lines.some((line) => {
    const grant = grantOfLine(line);
    const session = sessionOfLine(line);
    return (
      grant !== undefined && !known.has(grant) && session !== undefined && !covered.has(session)
    );
  });
  const readable = (line: string): boolean =>
    sessionOfLine(line) !== undefined &&
    (fieldOfLine(line, "grant") === undefined || grantOfLine(line) !== undefined);
  return used || lines.every(readable) ? used : undefined;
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
      ...(left.articles !== undefined ? { articles: left.articles } : {}),
    });
  }
  return out;
}

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** The vault's own residue, as the admin names it. */
export type VaultResidue = (person: string) => readonly ErasureResidue[];

/** What the knowledge erasure would do about what these conversations left in `row`. */
function knowledgePlan(
  ports: PersonErasurePorts,
  person: string,
  row: ErasureHarnessRow,
  sessions: readonly string[],
  where: { readonly harnesses: readonly ErasureHarnessRow[]; readonly sharedDirs?: [] },
): Promise<ErasurePlan> {
  const harnesses: ErasureHarness[] = where.harnesses.map(({ dir, hrn, name }) => ({
    dir,
    hrn,
    name,
  }));
  return planErasure({
    harnessDir: row.dir,
    hrn: row.hrn,
    harnessName: row.name,
    ...(ports.hangarRoot !== undefined ? { hangarRoot: ports.hangarRoot } : {}),
    items: [],
    includeSources: true,
    basis: { kind: "person", person, sessions },
    ...where,
    harnesses,
    ...(ports.redact !== undefined ? { redact: ports.redact } : {}),
    ...(ports.now !== undefined ? { now: () => new Date((ports.now as () => number)()) } : {}),
  });
}

/** Whether a plan takes facts, which another harness may have made a copy of. */
const takesFacts = (plan: ErasurePlan): boolean =>
  plan.targets.some(({ store }) => store === "facts" || store === "fact-archive");

/** Where the copies are that could not be erased, for the message that says so. */
const copiesAt = (plan: ErasurePlan, failed: readonly string[]): string => {
  const at = plan.targets.flatMap(({ store, harness }) =>
    !failed.includes(store)
      ? []
      : store === "pulled-copies" && harness !== undefined
        ? [harness]
        : store === "shared-store"
          ? ["the shared store"]
          : [],
  );
  return at.length > 0 ? ` (in ${[...new Set(at)].join(", ")})` : "";
};

/** Whether a store that a plan looks for copies in could not be read. */
const storesUnread = (residue: readonly { readonly code: string }[]): boolean =>
  residue.some(({ code }) => code === "unread-stores");

/**
 * Which of these harnesses, by name, can't be looked in for a copy of what `row` learned in
 * these conversations. Each is asked by itself, and no shared store. Reads only.
 */
async function notSearchable(
  ports: PersonErasurePorts,
  person: string,
  row: ErasureHarnessRow,
  sessions: readonly string[],
  others: readonly ErasureHarnessRow[],
): Promise<readonly ErasureHarnessRow[]> {
  const out: ErasureHarnessRow[] = [];
  for (const other of others) {
    const where = { harnesses: [row, other], sharedDirs: [] as [] };
    const plan = await knowledgePlan(ports, person, row, sessions, where);
    if (storesUnread(plan.residue)) out.push(other);
  }
  return out;
}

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
  /** {@link logsLeftInDefault}: a run would leave those where they are. */
  readonly leftInDefault: boolean;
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
    if (touchedUndetermined(touched)) unread();
    sessions = touched.sessions;
    runs = touched.runs;
  }
  const elsewhere = sessionRoot !== undefined ? logsNotIn(sessionRoot, sessions) : [];
  const leftInDefault =
    sessionRoot !== undefined && logsLeftInDefault(row.dir, sessionRoot, sessions);
  if (leftInDefault) {
    residue.push({ code: "conversations-in-default", hrn: row.hrn });
  } else {
    // Named, however old: one the harness let go of can't be told from one kept elsewhere, and
    // what is still elsewhere once the profile is gone is found by nobody.
    residue.push(...withElsewhere([], row.hrn, elsewhere));
  }
  const nowMs = (ports.now ?? Date.now)();
  let decisions: readonly string[] = [];
  let answered = false;
  if (sessionRoot !== undefined) {
    try {
      decisions = openApprovalsIn(sessionRoot, sessions, nowMs);
      answered = holdsApprovalsOf(sessionRoot, sessions);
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
    const plan = await knowledgePlan(ports, person, row, sessions, {
      harnesses: ports.harnesses(),
    });
    // A store of this harness that could not be looked in may still hold what they left.
    if (plan.residue.some(({ code }) => code === "unread-here")) unread();
    residue.push(...doorResidue(plan, row.hrn));
    if (plan.scopes.length > 0) door = plan;
  }
  return {
    unreadable,
    leftInDefault,
    part: {
      hrn: row.hrn,
      dir: row.dir,
      name: row.name,
      grants: [...grants].sort(),
      sessions,
      elsewhere,
      runs,
      inFlight: inFlightRuns(row.dir, runs),
      decisions,
      files: left.files.length + left.dirs.length,
      pins,
      records,
      door,
      ...(sessionRoot !== undefined ? { rootDigest: rootDigestOf(row.dir, sessionRoot) } : {}),
      holds: left.files.length > 0 || answered,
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
    part.rootDigest ?? null,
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
  const { grants, unread, unreadGrants } = vault.grantsOf(person);
  const residue: ErasureResidue[] = [...vaultResidue(person)];
  /** Harnesses (by name) or records a run cannot proceed without reading. */
  const blocking: string[] = [];
  /** Harnesses (by name) with conversations left in their default folder. */
  const leftBehind: string[] = [];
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
    if (!harnessPresent(row.dir)) {
      residue.push({ code: "unread-harness", hrn });
      blocking.push(row.name);
      continue;
    }
    const planned = await partOf(ports, person, row, pgrs, undefined);
    parts.push(planned.part);
    residue.push(...planned.residue);
    if (planned.unreadable) blocking.push(row.name);
    if (planned.leftInDefault) leftBehind.push(row.name);
    // A run would stop at one it was given to that can't be searched for copies.
    const { door } = planned.part;
    if (door !== undefined && takesFacts(door) && storesUnread(planned.residue)) {
      const given = registry.filter((h) => h.hrn !== hrn && byHrn.has(h.hrn));
      const there = given.filter((h) => harnessPresent(h.dir));
      const { sessions } = planned.part;
      for (const other of await notSearchable(ports, person, row, sessions, there)) {
        residue.push({ code: "unread-harness", hrn: other.hrn });
        blocking.push(other.name);
      }
    }
  }
  // A grant whose file is gone may have been this person's, and only the harness still says
  // that a conversation used it. One an unfinished erasure names is that profile's.
  const onRecord = vault.grantRecords();
  const known = new Set([
    ...onRecord.records.map((record) => record.pgr),
    ...onRecord.unreadGrants,
    ...vault.rows().flatMap((r) => (r.erasure?.reach ?? []).flatMap((on) => on.grants ?? [])),
  ]);
  // When the grants can't even be listed none can be said to be missing, and the run stops.
  for (const row of onRecord.unlisted === true ? [] : registry) {
    const covered = parts.find((part) => part.hrn === row.hrn)?.sessions ?? [];
    const used = usedWithoutRecord(row.dir, known, new Set(covered));
    if (used === true) residue.push({ code: "conversations-no-record", hrn: row.hrn });
    const named = residue.some((line) => line.code === "unread-harness" && line.hrn === row.hrn);
    if (used === undefined && !named) residue.push({ code: "unread-harness", hrn: row.hrn });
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
    residue.map((r) => [
      r.code,
      r.hrn ?? null,
      r.harness ?? null,
      r.at ?? null,
      r.sessions ?? null,
      r.articles ?? null,
    ]),
  ]);
  return {
    person,
    grants,
    counts,
    stores,
    residue,
    parts,
    inventoryDigest: inventory.digest,
    planDigest,
    ...(refusal !== undefined ? { refusal } : {}),
    ...(blocking.length + leftBehind.length > 0
      ? {
          blocked: {
            reason: blocking.length > 0 ? "unreadable" : "conversations-in-default",
            message: [
              ...(blocking.length > 0
                ? [
                    `Part of what this profile was used in could not be read (${[...new Set(blocking)].sort().join(", ")}), so nothing was erased. Fix it, then run this again.`,
                  ]
                : ["Nothing was erased."]),
              ...leftBehind.sort().map(leftInDefaultText),
            ].join(" "),
            unreadGrants,
          },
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
    add("conversations", part.sessions.length - part.elsewhere.length);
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

/** The conversations and runs a mark may name: ids the contract knows, never a path. */
function markableIds(from: Pick<ErasureReach, "sessions" | "runs">): {
  readonly sessions: readonly string[];
  readonly runs: readonly string[];
} {
  return {
    sessions: from.sessions.filter((id) => SESSION_ID_RE.test(id)),
    // The one run-id rule every store of the erasure uses: a family the contract classifies.
    runs: from.runs.filter((id) => classifyRunId(id).family !== "unknown"),
  };
}

/** The mark's reach for a plan: validated ids only, never a path. */
export function reachOf(plan: PersonErasurePlan): ErasureReach[] {
  return plan.parts.map((part) => ({
    hrn: part.hrn,
    grants: [...part.grants],
    ...markableIds(part),
    decisions: [...part.decisions],
    ...(part.rootDigest !== undefined ? { rootDigest: part.rootDigest } : {}),
    ...(part.holds ? { holds: true } : {}),
  }));
}

/**
 * Whether the profile was used, since `plan`, in a conversation or by a run the plan does
 * not name, on any harness it covers, or one of those keeps its conversations somewhere else
 * now. Records that can't be read whole answer yes, and so does a harness whose folder or
 * conversations can't be reached: "could not tell" is never "no". Fewer than planned is not
 * a difference. Reads only.
 */
export function reachMoved(ports: PersonErasurePorts, plan: PersonErasurePlan): boolean {
  return plan.parts.some((part) => {
    if (!harnessPresent(part.dir)) return true;
    try {
      const sessionRoot = sessionRootFor(ports, part.dir);
      if (sessionRoot === undefined) return true;
      if (rootDigestOf(part.dir, sessionRoot) !== part.rootDigest) return true;
      const touched = readTouchedSessions(part.dir, { grants: part.grants, sessionRoot });
      return (
        touchedUndetermined(touched) ||
        namesMore(part, touched) ||
        logsLeftInDefault(part.dir, sessionRoot, touched.sessions)
      );
    } catch {
      return true;
    }
  });
}

/** Whether `found` names a conversation or a run that `known` does not. */
function namesMore(
  known: Pick<ErasureReach, "sessions" | "runs">,
  found: Pick<ErasureReach, "sessions" | "runs">,
): boolean {
  const sessions = new Set(known.sessions);
  const runs = new Set(known.runs);
  return found.sessions.some((id) => !sessions.has(id)) || found.runs.some((id) => !runs.has(id));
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

/** How often a harness's records are read while its runs end, before the erasure gives up. */
const REACH_PASSES = 8;

/** What keeps an erasure from a harness whose stores could not all be read. */
const unreadPart = (name: string): HarnessHeldError =>
  new HarnessHeldError(
    `part of what the harness ${name} keeps could not be read, so it was not erased; fix it, then run the erasure again`,
  );

/** The open requests of these conversations in `sessionRoot`. */
function openRequestsIn(
  ports: PersonErasurePorts,
  row: ErasureHarnessRow,
  sessionRoot: string,
  sessions: readonly string[],
): readonly string[] {
  try {
    return openApprovalsIn(sessionRoot, sessions, (ports.now ?? Date.now)());
  } catch {
    throw unreadPart(row.name);
  }
}

/**
 * What `sessionRoot` holds of these conversations: their open requests, and whether anything,
 * an answered request too.
 */
function heldIn(
  ports: PersonErasurePorts,
  row: ErasureHarnessRow,
  sessionRoot: string,
  sessions: readonly string[],
): { readonly decisions: readonly string[]; readonly holds: boolean } {
  const { files, unread } = sessionFilesOf(sessionRoot, sessions, [], stateDirOf(row.dir));
  if (unread > 0) throw unreadPart(row.name);
  const decisions = openRequestsIn(ports, row, sessionRoot, sessions);
  return { decisions, holds: files.length > 0 || holdsApprovalsOf(sessionRoot, sessions) };
}

/** What the mark says stays, as it stands. */
const residueNow = (ports: PersonErasurePorts, person: string): readonly ErasureResidue[] =>
  ports.vault.row(person)?.erasure?.residue ?? [];

/**
 * Store what the erasure reaches on one harness in the mark, with `elsewhere`, those of its
 * conversations that have no log where they are looked for, as what stays there.
 */
const storeReach = (
  ports: PersonErasurePorts,
  person: string,
  reach: ErasureReach,
  elsewhere: readonly string[],
): Promise<void> =>
  ports.vault.write(async (w) =>
    w.extendErasure(person, [reach], {
      residue: withElsewhere(residueNow(ports, person), reach.hrn, elsewhere),
    }),
  );

/**
 * The marked reach of one harness, for the place its conversations are looked for now. Those
 * the mark says were found nowhere are looked for once more: one that is here goes with the
 * rest, and is no longer named among what stays.
 *
 * The place may be another than the mark's only when that one held nothing of them, neither a
 * file nor a request, and either this one does, or neither the mark nor the records name
 * any: nothing is left behind then, and the mark takes this place. Otherwise it throws. What it
 * changes is stored in the mark before anything is removed.
 */
async function placedReach(
  ports: PersonErasurePorts,
  person: string,
  row: ErasureHarnessRow,
  sessionRoot: string,
  marked: ErasureReach,
): Promise<ErasureReach> {
  const rootDigest = rootDigestOf(row.dir, sessionRoot);
  if (marked.rootDigest === undefined || marked.rootDigest === rootDigest) {
    const elsewhere = elsewhereIn(residueNow(ports, person), marked.hrn);
    const still = logsNotIn(sessionRoot, elsewhere);
    const { decisions, holds } = heldIn(ports, row, sessionRoot, marked.sessions);
    if (still.length === elsewhere.length && (marked.holds === true || !holds)) return marked;
    const now = { sessions: [], runs: [], decisions, ...(holds ? { holds } : {}) };
    const reach = unitedReach(marked, now);
    await storeReach(ports, person, reach, still);
    return reach;
  }
  if (marked.holds === true) {
    throw new HarnessHeldError(
      `some of the conversations of the harness ${row.name} were found in another folder than the one looked in now; set CREWHAUS_SESSION_DIR as it was then (unset if it was not set; ${IN_ITS_OWN_ENV}), then run the erasure again`,
    );
  }
  const touched = readTouchedSessions(row.dir, {
    grants: marked.grants ?? [],
    sessions: marked.sessions,
    sessionRoot,
  });
  if (touchedUndetermined(touched)) throw unreadPart(row.name);
  const found = markableIds(touched);
  const { decisions, holds } = heldIn(ports, row, sessionRoot, found.sessions);
  if (!holds && found.sessions.length > 0) {
    throw new HarnessHeldError(
      `the conversations of the harness ${row.name} that used this profile are not here, nor were they found where this erasure looked before; set CREWHAUS_SESSION_DIR to where the harness keeps them, or as it was before to finish without them (${IN_ITS_OWN_ENV}), then run the erasure again`,
    );
  }
  const here = { ...found, decisions, rootDigest, ...(holds ? { holds } : {}) };
  const reach = unitedReach(marked, here);
  await storeReach(ports, person, reach, logsNotIn(sessionRoot, found.sessions));
  return reach;
}

/**
 * End the runs of one harness and settle what the erasure reaches there: every conversation
 * the records name once the runs have stopped, and what those of the mark started. What that
 * adds to the mark is stored in it before anything of the harness is removed, so a resumed
 * erasure reaches it too, and one with no log here is named among what stays. Answers the
 * reach to erase.
 */
async function settleReach(
  ports: PersonErasurePorts,
  person: string,
  row: ErasureHarnessRow,
  sessionRoot: string,
  marked: ErasureReach,
): Promise<ErasureReach> {
  let reach = marked;
  for (let pass = 0; pass < REACH_PASSES; pass += 1) {
    const cancelled = inFlightRuns(row.dir, reach.runs);
    for (const run of cancelled) await ports.cancelRun(reach.hrn, run);
    // A run still going could write to a conversation after it is removed.
    const going = inFlightRuns(row.dir, cancelled);
    if (going.length > 0) {
      throw new RunNotCancelledError(
        `a run in ${row.name} has not stopped yet (${going.join(", ")}); run the erasure again once it has`,
      );
    }
    const touched = readTouchedSessions(row.dir, {
      grants: reach.grants ?? [],
      sessions: reach.sessions,
      sessionRoot,
    });
    if (touchedUndetermined(touched)) throw unreadPart(row.name);
    const found = markableIds(touched);
    if (!namesMore(reach, found)) return reach;
    const known = new Set(reach.sessions);
    const added = found.sessions.filter((id) => !known.has(id));
    const { decisions, holds } = heldIn(ports, row, sessionRoot, added);
    reach = unitedReach(reach, { ...found, decisions, ...(holds ? { holds } : {}) });
    const elsewhere = elsewhereIn(residueNow(ports, person), reach.hrn);
    await storeReach(ports, person, reach, [...elsewhere, ...logsNotIn(sessionRoot, added)]);
  }
  throw new HarnessHeldError(
    `the profile is still in use in the harness ${row.name}; stop its runs, then run the erasure again`,
  );
}

/** Whether nothing at all is at `path`: a link whose target is away is something. */
function nothingAt(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (err) {
    return (err as { code?: unknown } | null)?.code === "ENOENT";
  }
}

/**
 * Every step outside the vault, from the mark alone. Each is idempotent: a run that stopped
 * part way runs them again and reaches the same end. A harness is marked done after its last
 * step, and passed over from then on, unless this run finds more to do there.
 *
 * What a harness learned is looked for in every other one by the facts it keeps. So they go
 * only while each harness of the mark can be looked in: afterwards nothing leads to a copy
 * there. A store of any other, or a shared one, holds nothing up, and that one could not be
 * read is named among what stays.
 *
 * What keeps the erasure from one harness ({@link HarnessHeldError}: it is not here, a run has
 * not stopped, a part can't be read, its conversations are looked for in another place than
 * the mark's, see {@link placedReach}) does not keep it from the others: it goes on, and
 * throws at the end what each of them needs. Any other error stops it where it is.
 *
 * Answers the harnesses whose index was deleted because their key could not be had, and,
 * from the mark, those that any run of this erasure took a pack without a record from.
 */
export async function finishFromMark(
  ports: PersonErasurePorts,
  person: string,
  mark: ErasureMark,
): Promise<Pick<HarnessesLeft, "notIndexed" | "noRecord">> {
  const step = async (name: string): Promise<void> => {
    await ports.onStep?.(name);
  };
  const registry = ports.harnesses();
  // The grants, while the vault is still there to hold them: their packs go, every harness's
  // index is written without them, and the files go last, so a run stopped in between finds
  // the files, and does all of it again.
  const reached: PersonGrant[] = (mark.reach ?? [])
    .filter((reach) => HARNESS_ID_RE.test(reach.hrn))
    .flatMap((reach) => (reach.grants ?? []).map((pgr) => ({ pgr, person, harness: reach.hrn })));
  const clearHarnesses = async (w: VaultWriter): Promise<readonly string[]> => {
    const own = ports.vault.grantsOf(person);
    // A grant on a harness that is not registered here is known from its file alone.
    if (own.unread > 0) {
      throw new GrantsUnreadError(
        "A grant file can't be read, so which harnesses this profile was given to can't be told. The profile stays marked, and running the erasure again finishes it once the file can be read.",
        own.unreadGrants,
      );
    }
    const grants = [...own.grants, ...reached];
    const without = new Set(grants.map((grant) => grant.pgr));
    const nowMs = (ports.now ?? Date.now)();
    // In the mark before a pack goes: once it is gone nothing else says that it was there.
    const noRecord = packsWithoutRecord(ports.vault, grants, nowMs);
    if (noRecord.length > 0) w.extendErasure(person, [], { noRecord });
    const { stuck } = await clearPacks(ports.vault, w, grants, nowMs, new Set());
    if (stuck !== undefined) throw stuck.cause;
    // Every harness's, not only those the grants name: a grant whose file is gone may still
    // have its place in an index, and only the harness it was on would know.
    const everywhere = [...grants.map((grant) => grant.harness), ...ports.vault.harnessFolders()];
    const deleted = await writeIndexes(ports.vault, w, everywhere, { nowMs, without });
    for (const grant of grants) w.removeGrant(grant);
    return deleted;
  };
  const notIndexed = await ports.vault.write(clearHarnesses);
  await step("grants");
  /** Put a line among what stays, or take it out, as it now stands. */
  const say = async (line: ErasureResidue, stands: boolean): Promise<void> => {
    const residue = residueNow(ports, person);
    const rest = residue.filter(({ code, hrn }) => code !== line.code || hrn !== line.hrn);
    if (stands === rest.length < residue.length) return;
    await ports.vault.write(async (w) =>
      w.extendErasure(person, [], { residue: stands ? [...rest, line] : rest }),
    );
  };
  /**
   * What a finished harness has for this run. `more`: its records name a conversation the mark
   * does not, used since, or, where the place it was finished in held nothing of them, one
   * named as staying is where this run looks. `untold`: it is not here, or can't be read whole.
   */
  const since = (marked: ErasureReach): "nothing" | "more" | "untold" => {
    const row = registry.find((h) => h.hrn === marked.hrn);
    if (row === undefined || !harnessPresent(row.dir)) return "untold";
    const sessionRoot = sessionRootFor(ports, row.dir);
    if (sessionRoot === undefined) return "untold";
    const { grants = [], sessions } = marked;
    try {
      const touched = readTouchedSessions(row.dir, { grants, sessions, sessionRoot });
      if (namesMore(marked, markableIds(touched))) return "more";
      const elsewhere = elsewhereIn(residueNow(ports, person), marked.hrn);
      if (marked.holds !== true && heldIn(ports, row, sessionRoot, elsewhere).holds) return "more";
      return touchedUndetermined(touched) ? "untold" : "nothing";
    } catch {
      return "untold";
    }
  };
  /**
   * Throws, where `row` learned facts, unless each other harness of the mark can be looked in
   * for copies of them. Says when any other store could not be read.
   */
  const copiesSought = async (
    row: ErasureHarnessRow,
    reach: ErasureReach,
    planned: readonly ErasureResidue[],
    facts: boolean,
  ): Promise<void> => {
    const given = (mark.reach ?? []).filter(
      ({ hrn }) => facts && hrn !== row.hrn && HARNESS_ID_RE.test(hrn),
    );
    const there: ErasureHarnessRow[] = [];
    const missing: string[] = [];
    for (const { hrn } of given) {
      const other = registry.find((h) => h.hrn === hrn);
      if (other !== undefined && harnessPresent(other.dir)) there.push(other);
      else missing.push(other?.name ?? hrn);
    }
    const unread = storesUnread(planned);
    if (unread) {
      const closed = await notSearchable(ports, person, row, reach.sessions, there);
      missing.push(...closed.map(({ name }) => name));
    }
    if (missing.length > 0) {
      throw new HarnessHeldError(
        `what the harness ${row.name} learned from this profile may have been copied to ${missing.join(", ")}, which can't be looked in now, so it was not erased; put that right, then run the erasure again`,
      );
    }
    // Said for good: the facts go now, and no later run could look there again by them.
    if (unread) await say({ code: "unread-stores", hrn: row.hrn }, true);
  };
  const eraseIn = async (marked: ErasureReach): Promise<void> => {
    const row = registry.find((h) => h.hrn === marked.hrn);
    // A harness the erasure reached and cannot reach now stops it here: the profile stays
    // marked, and the erasure runs again from the mark once the harness is back.
    if (row === undefined) {
      throw new HarnessHeldError(
        `a harness this erasure reaches (${marked.hrn}) is not registered here; register its folder again (crewhaus harness add <dir>), then run the erasure again`,
      );
    }
    if (!harnessPresent(row.dir)) {
      throw new HarnessHeldError(
        `the folder of the harness ${row.name} is not there; put it back, then run the erasure again`,
      );
    }
    const dir = row.dir;
    const sessionRoot = sessionRootFor(ports, dir);
    if (sessionRoot === undefined) {
      throw new HarnessHeldError(
        `the conversations of the harness ${row.name} are kept outside its folder, so they could not be erased; keep them inside it, then run the erasure again`,
      );
    }
    const placed = await placedReach(ports, person, row, sessionRoot, marked);
    const reach = await settleReach(ports, person, row, sessionRoot, placed);
    const grant = storeGrant(mark, reach, dir, sessionRoot);
    await step(`reach:${reach.hrn}`);
    await step(`runs:${reach.hrn}`);
    // Read again: what was asked in the place of a planned one is in the same conversation.
    const open = openRequestsIn(ports, row, sessionRoot, reach.sessions);
    if (open.length > 0) await ports.supersede(reach.hrn, open, "people-erased");
    await step(`requests:${reach.hrn}`);
    // The knowledge erasure first: what the conversations left is found by their ids.
    if (reach.sessions.length > 0) {
      const planned = await partOf(ports, person, row, reach.grants ?? [], reach);
      if (planned.unreadable) throw unreadPart(row.name);
      if (planned.leftInDefault) throw new HarnessHeldError(leftInDefaultText(row.name));
      if (planned.part.door !== undefined) {
        const { door } = planned.part;
        await copiesSought(row, reach, planned.residue, takesFacts(door));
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
          throw new HarnessHeldError(
            `could not erase ${done.failed.join(", ")} of the harness ${row.name}${copiesAt(planned.part.door, done.failed)}; put that right, then run the erasure again`,
          );
        }
      }
    }
    await step(`knowledge:${reach.hrn}`);
    const clearing = rootDigestOf(dir, sessionRoot);
    const begins = reach.clearing !== clearing;
    const gone = logsNotIn(sessionRoot, reach.sessions);
    // The last look before the logs go: one that is gone by now is not one this erasure
    // removed, so it is named among what stays.
    if (begins) await storeReach(ports, person, { ...reach, clearing }, gone);
    try {
      await purgeSessions(sessionRoot, reach.sessions, grant, {
        runs: reach.runs,
        now: () => new Date((ports.now ?? Date.now)()),
        stateDir: stateDirOf(dir),
      });
    } catch (err) {
      // It stopped before a log went, so the next run takes that look again.
      if (begins && logsNotIn(sessionRoot, reach.sessions).length === gone.length) {
        await storeReach(ports, person, { ...reach, clearing: "" }, gone).catch(() => undefined);
      }
      throw err;
    }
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
      // A digest made under either key before now joins nothing made after; only a local person's
      // vote on a protected deployment has a key of its own, which stays. A session folder that is
      // not there at all holds no key.
      for (const rotated of [
        await rotateDigestKey(dir),
        nothingAt(sessionRoot)
          ? { rotated: false }
          : await rotateDigestKey(sessionRoot, {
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
    const done = { hrn: reach.hrn, sessions: [], runs: [], decisions: [], done: true } as const;
    await ports.vault.write(async (w) => w.extendErasure(person, [done]));
  };
  const held: HarnessHeldError[] = [];
  for (const marked of mark.reach ?? []) {
    if (!HARNESS_ID_RE.test(marked.hrn)) continue;
    let open = marked;
    if (marked.done === true) {
      const found = since(marked);
      await say({ code: "unread-harness", hrn: marked.hrn }, found === "untold");
      if (found !== "more") continue;
      // Open again. The mark says so from the write that stores what this look found, so a run
      // that stops after it is not passed over by the next one.
      open = { ...marked, done: false };
    }
    try {
      await eraseIn(open);
    } catch (err) {
      if (!(err instanceof HarnessHeldError)) throw err;
      held.push(err);
    }
  }
  if (held.length > 1) throw new HarnessHeldError(held.map((err) => err.message).join("\n"));
  if (held[0] !== undefined) throw held[0];
  return leftIn({ notIndexed, noRecord: ports.vault.row(person)?.erasure?.noRecord ?? [] });
}
