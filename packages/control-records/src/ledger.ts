/**
 * The claim-and-ledger primitive. A claim file, created exclusively, DECIDES an
 * exactly-once fact. The ledger lock only orders appends and the fold a
 * compare-and-set reads first: the shared lock policy steals any lock older than 30
 * seconds, so a writer paused across a laptop sleep can wake to find another inside.
 * A claim carries what its record needs, so a crash between claim and append is
 * repaired on the next touch.
 *
 * That repair can race a slow but live winner, which is what a stolen lock creates,
 * so a claim's record can land twice. Every fold counts one record per claim and id,
 * the first line, and only the caller answered `won: true` may perform the effect. A
 * repair copies its record whole, so its duplicate shares both; a name an expired claim
 * gave up and a new record claimed again, with a new id, is a new object.
 *
 * A refused publish or append answers tool-safety's `SafeFsFailure`. A lock that cannot
 * be taken rejects with `withFileLock`'s own error, its message intact; anything but a
 * regular file at the lock's name is refused before the lock is created, in the same words.
 * {@link casAppendForLine} alone answers such a lock like a refused append.
 *
 * A CLAIM IS THE MOVE. A move whose line could not be added stands all the same: every
 * compare-and-set starts from it, {@link foldStanding} reads it, and its line is added by the
 * next writer that can.
 *
 * WHAT ASKS FIRST. {@link publishForLine} and the `ForLine` compare-and-sets ask the ledger whether it can
 * take a line, and claim nothing while it can't: for what allows something, or answers someone
 * who can ask again. What ends or stops something is claimed without asking.
 */
import { closeSync, lstatSync, readdirSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { MACHINES, canTransition } from "@crewhaus/control-contract";
import type { AcquireFileLockOptions } from "@crewhaus/infra-utils";
import {
  type SafeFsFailure,
  appendContained,
  appendRefusal,
  ensureDirContained,
  quotePath,
  resolveContained,
  writeFileSafe,
} from "@crewhaus/tool-safety/fs";
import {
  appendRecord,
  decodeStrict,
  ioFailure,
  openRecordFd,
  parseObject,
  readAt,
  readRecordFile,
  refusal,
  withControlLock,
} from "./io";
import { classifyLine, scanForward } from "./lines";
import type { Ledger } from "./paths";
import { lockProblem } from "./places";
import { appendTarget, openSegment, readWatermark, retainedSegments, segmentRel } from "./segments";

/** What a ledger line holds. */
export type LedgerRecord = Readonly<Record<string, unknown>>;

/** A line of this many bytes or more, its `\n` counted, is refused by {@link append}. */
const MAX_ROW_BYTES = 4096;
/** A claim this large is refused at publish, so every published claim can be read back. */
const MAX_CLAIM_BYTES = 1024 * 1024;

type Hook = () => void | Promise<void>;

type LedgerSeams = {
  /** Passed through to `withFileLock`: a negative `staleMs` makes the steal immediate. */
  readonly lockOptions?: AcquireFileLockOptions;
  readonly afterLock?: Hook;
  /** In `casAppend`, between its fold and its claim. */
  readonly afterFold?: Hook;
  /** After the claim is published, before the append. */
  readonly afterClaim?: Hook;
  readonly now?: () => number;
};

let seams: LedgerSeams = {};

/**
 * Test seam: force an interleaving. Each call reads the seams once, when it starts, so
 * two concurrent writers can be held differently. Pass `undefined` to restore.
 */
export function _setLedgerSeamsForTest(next: LedgerSeams | undefined): void {
  seams = next ?? {};
}

/** The current time for a record's `at`. */
export function stamp(): string {
  return new Date(seams.now?.() ?? Date.now()).toISOString();
}

export type AppendAnswer = { readonly ok: true; readonly seg: number } | SafeFsFailure;

/**
 * One line, one `O_APPEND` write, no lock and no read: small enough to land whole, so
 * a run row costs nothing on the agent loop's path. A line of 4,096 bytes or more is
 * refused with `too-large`, appending nothing.
 *
 * First consumer: the run rows runtime-core writes (#507).
 */
export function append(ledger: Ledger, record: LedgerRecord): AppendAnswer {
  const line = `${JSON.stringify(record)}\n`;
  const size = Buffer.byteLength(line);
  if (size >= MAX_ROW_BYTES) {
    return refusal(
      "too-large",
      "file" in ledger.records ? ledger.records.file : ledger.records.dir,
      `a row of ${size} bytes is not under the ${MAX_ROW_BYTES}-byte bound; nothing was appended`,
    );
  }
  const target = appendTarget(ledger);
  if (!target.ok) return target;
  const written = appendContained(ledger.root, target.rel, line, {
    mode: 0o600,
    hardLinks: "refuse",
  });
  return written.ok ? { ok: true, seg: target.seg } : written;
}

/**
 * Why the ledger can take no line now, or `undefined` when it can. No record is written, and no file
 * is made for one.
 *
 * First consumers: control-service, before the cancel of a parked run withdraws what it waits on,
 * and {@link publishForLine}.
 */
export function ledgerAppendRefusal(ledger: Ledger): SafeFsFailure | undefined {
  const target = appendTarget(ledger);
  if (!target.ok) return target;
  return appendRefusal(ledger.root, target.rel, { hardLinks: "refuse" });
}

/** The record's last byte is `\n`; `undefined` when the file cannot say (the append will). */
function endsInNewline(ledger: Ledger, rel: string): boolean | undefined {
  const opened = openRecordFd(ledger.root, rel, "in-parts");
  if (!opened.ok) return undefined;
  try {
    if (opened.stats.size === 0) return true;
    const last = Buffer.allocUnsafe(1);
    if (readAt(opened.fd, last, 1, opened.stats.size - 1) !== 1) return undefined;
    return last[0] === 0x0a;
  } catch {
    return undefined;
  } finally {
    closeSync(opened.fd);
  }
}

/** The append a lock holder uses: a crash-torn final line becomes a gap, not a swallowed record. */
export type LockedAppend = (record: LedgerRecord) => AppendAnswer;

function lockedAppendFor(ledger: Ledger): LockedAppend {
  return (record) => {
    const target = appendTarget(ledger);
    if (!target.ok) return target;
    const seal = endsInNewline(ledger, target.rel) === false ? "\n" : "";
    const written = appendContained(ledger.root, target.rel, `${seal}${JSON.stringify(record)}\n`, {
      mode: 0o600,
      hardLinks: "refuse",
    });
    return written.ok ? { ok: true, seg: target.seg } : written;
  };
}

/** The lines of a long write go down in blocks of about so many characters. */
const BLOCK_CHARS = 256 * 1024;

/** What {@link appendAllLocked} wrote: how many of the records, in order, and why no more. */
export type AppendAllAnswer = { readonly appended: number; readonly refused?: SafeFsFailure };

/**
 * Append many records for a caller that holds the ledger's lock, each as a line of its own, in one
 * write for each block of them, so that many cost what their bytes cost. Other work of the process
 * gets its turn between two blocks.
 *
 * First consumer: the changes Home's projector logs in one pass.
 */
export async function appendAllLocked(
  ledger: Ledger,
  records: readonly LedgerRecord[],
): Promise<AppendAllAnswer> {
  for (let done = 0; done < records.length; ) {
    let block = "";
    let next = done;
    while (next < records.length && block.length < BLOCK_CHARS) {
      block += `${JSON.stringify(records[next])}\n`;
      next += 1;
    }
    const target = appendTarget(ledger);
    if (!target.ok) return { appended: done, refused: target };
    const seal = endsInNewline(ledger, target.rel) === false ? "\n" : "";
    const written = appendRecord(ledger.root, target.rel, seal + block);
    if (!written.ok) return { appended: done, refused: written };
    done = next;
    if (done < records.length) await new Promise((turn) => setImmediate(turn));
  }
  return { appended: records.length };
}

/**
 * Run `fn` under the ledger's lock, for a fold-then-append sequence. `fn` receives a
 * locked append that first seals a torn final line. A refused lock directory answers
 * its `SafeFsFailure`; a lock that cannot be taken rejects, with a `RecordsBusyError` when
 * another process held it for as long as this one waits.
 *
 * First consumers: the run ledger and the receipts.
 */
export async function withLedgerLock<T>(
  ledger: Ledger,
  fn: (lockedAppend: LockedAppend) => Promise<T> | T,
): Promise<T | SafeFsFailure> {
  const seam = seams;
  const dir = ensureDirContained(ledger.root, dirname(ledger.lock), { mode: 0o700 });
  if (!dir.ok) return dir;
  return withControlLock(
    join(dir.real, basename(ledger.lock)),
    async () => {
      await seam.afterLock?.();
      return fn(lockedAppendFor(ledger));
    },
    seam.lockOptions,
  );
}

// ---------------------------------------------------------------------------
// Claims
// ---------------------------------------------------------------------------

/** What a claim file holds. `seg` is where its record belongs, so a repair knows where to look. */
export type ClaimContent = {
  readonly v: 1;
  readonly claim: string;
  readonly at: string;
  readonly seg: number;
  readonly record: LedgerRecord;
};

const CLAIM_KIND_RE = /^[a-z][a-z0-9-]*$/;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const GENERATION_RE = /^[1-9][0-9]{0,15}$/;
const GENERATION_KIND = "gen";

/** `<kind>/<name>`, or `gen/<object>/<n>`, as a path under the ledger's claims directory. */
function claimRel(ledger: Ledger, claim: string): string | SafeFsFailure {
  const parts = typeof claim === "string" ? claim.split("/") : [];
  const [kind, name, generation] = parts;
  const shaped =
    kind !== undefined &&
    name !== undefined &&
    CLAIM_KIND_RE.test(kind) &&
    SAFE_SEGMENT_RE.test(name) &&
    (kind === GENERATION_KIND
      ? parts.length === 3 && generation !== undefined && GENERATION_RE.test(generation)
      : parts.length === 2);
  if (!shaped) {
    return refusal(
      "invalid-path",
      String(claim),
      `${JSON.stringify(claim)} is not a claim: it is <kind>/<name>, or gen/<object>/<n>`,
    );
  }
  return generation === undefined
    ? join(ledger.claims, kind, `${name}.json`)
    : join(ledger.claims, kind, name, `${generation}.json`);
}

export type PublishAnswer = { readonly ok: true; readonly content: ClaimContent } | SafeFsFailure;

/**
 * Publish a claim file whole, or answer `code: "exists"` when another writer got there
 * first. The exclusive publish is the decision. With `recordsLater`, for a caller whose
 * record can follow the claim at any time, it is published also while the records' place
 * can't be used: it then names the first segment, so a repair looks through all of them.
 *
 * First consumer: session-store's `decide`, which appends to two files under its own lock.
 */
export function publishClaim(
  ledger: Ledger,
  claim: string,
  record: LedgerRecord,
  options: { readonly recordsLater?: boolean } = {},
): PublishAnswer {
  const rel = claimRel(ledger, claim);
  if (typeof rel !== "string") return rel;
  const target = appendTarget(ledger);
  if (!target.ok && options.recordsLater !== true) return target;
  const seg = target.ok ? target.seg : "file" in ledger.records ? 0 : 1;
  const content: ClaimContent = { v: 1, claim, at: stamp(), seg, record };
  const text = `${JSON.stringify(content)}\n`;
  if (Buffer.byteLength(text) > MAX_CLAIM_BYTES) {
    return refusal("too-large", rel, `claim ${JSON.stringify(claim)} is too large to publish`);
  }
  const dir = ensureDirContained(ledger.root, dirname(rel), { mode: 0o700 });
  if (!dir.ok) return dir;
  const written = writeFileSafe(ledger.root, rel, text, { overwrite: false, mode: 0o600 });
  return written.ok ? { ok: true, content } : written;
}

/**
 * {@link publishClaim} for a claim that a line of the ledger follows: while the ledger can take
 * no line, the answer says why and nothing is claimed. A claim that is there already answers
 * `exists`, as it does without the question.
 *
 * First consumers: {@link casAppendForLine} and a person's vote on a deployment.
 */
export function publishForLine(ledger: Ledger, claim: string, record: LedgerRecord): PublishAnswer {
  const refused = ledgerAppendRefusal(ledger);
  if (refused !== undefined && !readClaim(ledger, claim).ok) return refused;
  return publishClaim(ledger, claim, record);
}

/**
 * Read a claim back, or refuse. A claim file that does not hold a claim is refused,
 * because a repair must never be built from it.
 *
 * First consumer: session-store's `decide`.
 */
export function readClaim(ledger: Ledger, claim: string): PublishAnswer {
  const rel = claimRel(ledger, claim);
  if (typeof rel !== "string") return rel;
  const read = readRecordFile(ledger.root, rel, MAX_CLAIM_BYTES);
  if (!read.ok) return read;
  const text = read.truncated ? undefined : decodeStrict(read.bytes);
  const body = text === undefined ? undefined : parseObject(text);
  const record = body?.["record"];
  const seg = body?.["seg"];
  if (
    body?.["v"] !== 1 ||
    body["claim"] !== claim ||
    typeof body["at"] !== "string" ||
    !Number.isSafeInteger(seg) ||
    typeof record !== "object" ||
    record === null ||
    Array.isArray(record)
  ) {
    return refusal("io-error", rel, `claim ${JSON.stringify(claim)} is not a readable claim file`);
  }
  return {
    ok: true,
    content: { v: 1, claim, at: body["at"], seg: seg as number, record: record as LedgerRecord },
  };
}

/**
 * Which fact a line records: its claim and its id. A row without a string `id` is keyed by
 * its claim alone.
 */
function factOf(claim: string, id: unknown): string {
  return typeof id === "string" ? JSON.stringify([claim, id]) : JSON.stringify([claim]);
}

/** Whether a line carrying this claim and id exists from segment `from` onward. */
function claimHasLine(
  ledger: Ledger,
  claim: string,
  id: unknown,
  from: number,
): boolean | SafeFsFailure {
  const fact = factOf(claim, id);
  const retained = retainedSegments(ledger);
  if (!retained.ok) return retained;
  for (const seg of retained.segs) {
    if (seg < from) continue;
    const opened = openSegment(ledger, seg);
    if (!opened.ok) {
      if (opened.code === "not-found") continue;
      return opened;
    }
    let found = false;
    try {
      scanForward(opened.fd, 0, opened.stats.size, Number.POSITIVE_INFINITY, (line) => {
        const value = classifyLine(line);
        found =
          value.kind === "record" &&
          value.record["claim"] === claim &&
          factOf(claim, value.record["id"]) === fact;
        return found ? "stop-after" : "go";
      });
    } catch (err) {
      return ioFailure(segmentRel(ledger.records, seg), err, "read");
    } finally {
      closeSync(opened.fd);
    }
    if (found) return true;
  }
  return false;
}

/**
 * The loser's half: complete a winner that died between its claim and its append.
 * A claim below the watermark is never repaired: its record went with its segment, and
 * generation claims outlive segments, so a repair there would resurrect a retired record.
 */
function repairClaim(
  ledger: Ledger,
  winner: ClaimContent,
  lockedAppend: LockedAppend,
): { readonly repaired: boolean } | SafeFsFailure {
  const mark = readWatermark(ledger);
  if (!mark.ok) return mark;
  if (winner.seg < mark.seg) return { repaired: false };
  const has = claimHasLine(ledger, winner.claim, winner.record["id"], winner.seg);
  if (typeof has !== "boolean") return has;
  if (has) return { repaired: false };
  const written = lockedAppend({ ...winner.record, claim: winner.claim, repaired: true });
  return written.ok ? { repaired: true } : written;
}

export type AppendClaimAnswer =
  | { readonly ok: true; readonly won: true; readonly seg: number }
  | {
      readonly ok: true;
      readonly won: false;
      readonly winner: ClaimContent;
      /** This call completed the winner's append. */
      readonly repaired?: true;
    }
  | SafeFsFailure;

/**
 * Decide an exactly-once fact and record it. Only the caller answered `won: true` may
 * perform the effect; a repair appends the record but never earns that.
 *
 * First consumers: decisions, idempotency and receipts.
 */
export async function appendClaim(
  ledger: Ledger,
  input: { readonly claim: string; readonly record: LedgerRecord },
): Promise<AppendClaimAnswer> {
  const seam = seams;
  return withLedgerLock<AppendClaimAnswer>(ledger, (lockedAppend) =>
    claimUnderLock(ledger, lockedAppend, seam, input),
  );
}

/**
 * {@link appendClaim} for a caller that already holds the lock `ledger.lock` names, taken
 * through {@link withLedgerLock} on this ledger or on another that shares the lock. One
 * lock can then cover the claim and the writes that act on winning it, so a lock that
 * cannot be taken is met before anything is claimed. Calling it without the lock is a
 * caller's bug: nothing here takes it.
 *
 * First consumer: access-control's invite accept.
 */
export async function appendClaimLocked(
  ledger: Ledger,
  input: { readonly claim: string; readonly record: LedgerRecord },
): Promise<AppendClaimAnswer> {
  return claimUnderLock(ledger, lockedAppendFor(ledger), seams, input);
}

async function claimUnderLock(
  ledger: Ledger,
  lockedAppend: LockedAppend,
  seam: LedgerSeams,
  input: { readonly claim: string; readonly record: LedgerRecord },
): Promise<AppendClaimAnswer> {
  const { claim, record } = input;
  const published = publishClaim(ledger, claim, record);
  if (!published.ok) {
    if (published.code !== "exists") return published;
    const winner = readClaim(ledger, claim);
    if (!winner.ok) return winner;
    const repair = repairClaim(ledger, winner.content, lockedAppend);
    if ("ok" in repair) return repair;
    return {
      ok: true,
      won: false,
      winner: winner.content,
      ...(repair.repaired ? { repaired: true as const } : {}),
    };
  }
  await seam.afterClaim?.();
  const written = lockedAppend({ ...record, claim });
  return written.ok ? { ok: true, won: true, seg: written.seg } : written;
}

/** At most this many names come back from {@link listClaims}; the rest are reported cut. */
const LIST_CLAIMS_CAP = 10_000;

export type ClaimList =
  | {
      readonly ok: true;
      /** `<kind>/<name>`, sorted. */
      readonly names: readonly string[];
      /** True when the directory held more than the cap. */
      readonly truncated: boolean;
    }
  | SafeFsFailure;

/**
 * The claims of one kind in a ledger, as `<kind>/<name>`: a read, which writes nothing and
 * takes no lock. A kind that is not a claim kind (or is `gen`, whose claims are per
 * object), and a kind directory that resolves outside the ledger's claims directory, are
 * refused. A missing directory has none. Names that are not claim names are skipped, and
 * at most `cap` come back, with `truncated` saying when more were there.
 *
 * First consumer: control-service's idempotency-claim expiry sweep.
 */
export function listClaims(
  ledger: Ledger,
  kind: string,
  options: { readonly cap?: number } = {},
): ClaimList {
  if (typeof kind !== "string" || !CLAIM_KIND_RE.test(kind) || kind === GENERATION_KIND) {
    return refusal("invalid-path", String(kind), `${JSON.stringify(kind)} is not a claim kind`);
  }
  const rel = join(ledger.claims, kind);
  const claimsDir = resolveContained(ledger.root, ledger.claims);
  if (!claimsDir.ok) {
    return claimsDir.code === "not-found" ? { ok: true, names: [], truncated: false } : claimsDir;
  }
  const at = resolveContained(ledger.root, rel);
  if (!at.ok) return at.code === "not-found" ? { ok: true, names: [], truncated: false } : at;
  const inside = relative(claimsDir.real, at.real);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) {
    return refusal("escapes-root", rel, `${quotePath(rel)} is not inside the ledger's claims`);
  }
  let entries: readonly string[];
  try {
    entries = readdirSync(at.real);
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT")
      return { ok: true, names: [], truncated: false };
    return ioFailure(rel, err, "listed");
  }
  const cap = options.cap ?? LIST_CLAIMS_CAP;
  const names: string[] = [];
  for (const entry of [...entries].sort()) {
    if (!entry.endsWith(".json")) continue;
    const name = entry.slice(0, -".json".length);
    if (!SAFE_SEGMENT_RE.test(name)) continue;
    names.push(`${kind}/${name}`);
  }
  return names.length > cap
    ? { ok: true, names: names.slice(0, cap), truncated: true }
    : { ok: true, names, truncated: false };
}

/** Remove the claim file at `rel`, contained: a link planted at its name goes, never what it names. */
function removeClaimAt(ledger: Ledger, rel: string): ExpireAnswer {
  const resolved = resolveContained(ledger.root, rel, { followLeaf: false });
  if (!resolved.ok) return resolved;
  try {
    unlinkSync(resolved.real);
  } catch (err) {
    return ioFailure(rel, err, "remove");
  }
  return { ok: true, removed: true };
}

/**
 * Take back a claim the caller itself has just published, for a caller that holds the ledger's
 * lock and has written nothing by it.
 *
 * First consumer: session-store's `consume`, when the grant was ended while it was being spent.
 */
export function withdrawClaimLocked(ledger: Ledger, claim: string): ExpireAnswer {
  const rel = claimRel(ledger, claim);
  return typeof rel === "string" ? removeClaimAt(ledger, rel) : rel;
}

export type ExpireAnswer = { readonly ok: true; readonly removed: boolean } | SafeFsFailure;

/**
 * Remove a claim whose `at` is older than `notBefore` (epoch ms), so its name can be claimed
 * again. Under the ledger lock the claim is read again and removed only while it is still
 * that old; a younger claim, a missing one and one whose `at` cannot be read are left
 * alone. A generation claim is never removed and is refused. The removal is contained: a
 * link planted at the claim's name is removed, never followed.
 *
 * First consumer: idempotency keys, honoured for seven days.
 */
export async function expireClaim(
  ledger: Ledger,
  claim: string,
  notBefore: number,
): Promise<ExpireAnswer> {
  const rel = claimRel(ledger, claim);
  if (typeof rel !== "string") return rel;
  if (claim.split("/")[0] === GENERATION_KIND) {
    return refusal(
      "invalid-path",
      rel,
      `${JSON.stringify(claim)} is a generation claim: never removed`,
    );
  }
  return withLedgerLock<ExpireAnswer>(ledger, () => {
    const read = readClaim(ledger, claim);
    if (!read.ok) return read.code === "not-found" ? { ok: true, removed: false } : read;
    const at = Date.parse(read.content.at);
    if (!Number.isFinite(at) || at >= notBefore) return { ok: true, removed: false };
    return removeClaimAt(ledger, rel);
  });
}

/**
 * Remove a claim only while it is held by the record whose id is `receiptId`: a
 * compare-and-delete, so a caller gives up its own claim and never one a later writer
 * holds. Under the ledger lock the claim is read again; a missing claim, and one held by
 * any other id, are left alone (`removed: false`). A claim that cannot be read is a
 * failure answer, and a link planted at the claim's name is neither followed nor
 * removed. A generation claim is never removed and is refused.
 *
 * First consumer: Home's delivery receivers.
 */
export async function expireClaimHeldBy(
  ledger: Ledger,
  claim: string,
  receiptId: string,
): Promise<ExpireAnswer> {
  const rel = claimRel(ledger, claim);
  if (typeof rel !== "string") return rel;
  if (claim.split("/")[0] === GENERATION_KIND) {
    return refusal(
      "invalid-path",
      rel,
      `${JSON.stringify(claim)} is a generation claim: never removed`,
    );
  }
  return withLedgerLock<ExpireAnswer>(ledger, () => {
    const read = readClaim(ledger, claim);
    if (!read.ok) return read.code === "not-found" ? { ok: true, removed: false } : read;
    if (read.content.record["id"] !== receiptId) return { ok: true, removed: false };
    return removeClaimAt(ledger, rel);
  });
}

// ---------------------------------------------------------------------------
// Folds
// ---------------------------------------------------------------------------

/** An object's current state: its last row a fold applied. */
export type FoldedObject = {
  readonly id: string;
  readonly state: string | undefined;
  readonly record: LedgerRecord;
};

/** A row a machine refuses. It stays on disk and is shown; it is never applied. */
export type FoldAnomaly = {
  readonly id: string;
  /** `null` when the object had no applied row yet. */
  readonly from: string | null;
  /** `null` when the row has no string `state`. */
  readonly to: string | null;
  readonly at: { readonly seg: number; readonly off: number };
};

export type FoldGap = {
  readonly seg: number;
  readonly off: number;
  readonly bytes: number;
  readonly reason: "unreadable";
};

export type FoldAnswer =
  | {
      readonly ok: true;
      readonly objects: ReadonlyMap<string, FoldedObject>;
      /** The highest generation seen per id, on any row, applied or not. */
      readonly generations: ReadonlyMap<string, number>;
      /** Facts counted: lines that parsed, one per claim and id. */
      readonly records: number;
      readonly anomalies: readonly FoldAnomaly[];
      readonly gaps: readonly FoldGap[];
    }
  | SafeFsFailure;

/** Whether this row may apply to an object in this state, by the ledger's machine. */
function rowIsLegal(ledger: Ledger, from: string | undefined, to: unknown): boolean {
  if (ledger.machine === undefined) return true;
  if (typeof to !== "string") return false;
  return from === undefined
    ? MACHINES[ledger.machine].entry.includes(to)
    : canTransition(ledger.machine, from, to);
}

/**
 * Every retained segment, read whole, folded by `id` through the ledger's machine, one
 * record per claim and id (the first line; a row without a string `id` by its claim
 * alone). A fold decides writes, so nothing is left out of it: a capped read is only a
 * view, and a list uses `readPage`. A segment that cannot be read, one past the size
 * `openSegment` takes among them, is refused rather than folded around.
 *
 * First consumers: the run ledger and the receipts.
 */
export function foldStates(ledger: Ledger): FoldAnswer {
  const retained = retainedSegments(ledger);
  if (!retained.ok) return retained;
  const objects = new Map<string, FoldedObject>();
  const generations = new Map<string, number>();
  const claims = new Set<string>();
  const anomalies: FoldAnomaly[] = [];
  const gaps: FoldGap[] = [];
  let records = 0;
  for (const seg of retained.segs) {
    const opened = openSegment(ledger, seg);
    if (!opened.ok) {
      if (opened.code === "not-found") continue;
      return opened;
    }
    try {
      scanForward(opened.fd, 0, opened.stats.size, Number.POSITIVE_INFINITY, (line) => {
        const value = classifyLine(line);
        if (value.kind === "malformed") {
          gaps.push({ seg, off: line.off, bytes: line.bytes, reason: "unreadable" });
        }
        if (value.kind !== "record") return "go";
        const row = value.record;
        const claim = row["claim"];
        if (typeof claim === "string") {
          const fact = factOf(claim, row["id"]);
          if (claims.has(fact)) return "go";
          claims.add(fact);
        }
        records += 1;
        const id = row["id"];
        if (typeof id !== "string") return "go";
        const gen = row["gen"];
        if (Number.isSafeInteger(gen) && (gen as number) > (generations.get(id) ?? 0)) {
          generations.set(id, gen as number);
        }
        const current = objects.get(id);
        const state = row["state"];
        // A stateless mark row (a run's sensitivity marks) moves no object: read past.
        if (state === undefined && typeof row["mark"] === "string") return "go";
        if (rowIsLegal(ledger, current?.state, state)) {
          objects.set(id, {
            id,
            state: typeof state === "string" ? state : undefined,
            record: row,
          });
        } else {
          anomalies.push({
            id,
            from: current?.state ?? null,
            to: typeof state === "string" ? state : null,
            at: { seg, off: line.off },
          });
        }
        return "go";
      });
    } catch (err) {
      return ioFailure(segmentRel(ledger.records, seg), err, "read");
    } finally {
      closeSync(opened.fd);
    }
  }
  return { ok: true, objects, generations, records, anomalies, gaps };
}

/** An object's newest move: the last one its lines hold, then those that are only claimed. */
type Standing = {
  readonly state: string | undefined;
  readonly record: LedgerRecord | undefined;
  readonly gen: number;
  /** The claims whose lines are missing, oldest first. */
  readonly owed: readonly ClaimContent[];
  /** Why the claim after the last of them can't be read: what the object is now is not known. */
  readonly unread?: SafeFsFailure;
};

/** Whether an object in this state can move at all, by the ledger's machine. */
function mayMove(ledger: Ledger, state: string | undefined): boolean {
  if (ledger.machine === undefined || state === undefined) return true;
  const { transitions } = MACHINES[ledger.machine];
  return !Object.hasOwn(transitions, state) || (transitions[state]?.length ?? 0) > 0;
}

/**
 * Whether an object is known by its claims alone since its records went with their segment: it is
 * answered as it was, and never moved again.
 */
function retired(
  ledger: Ledger,
  fold: Extract<FoldAnswer, { ok: true }>,
  id: string,
  now: Standing,
): boolean {
  const [first] = now.owed;
  if (first === undefined || fold.objects.has(id)) return false;
  const mark = readWatermark(ledger);
  return !mark.ok || first.seg < mark.seg;
}

/** Whether nothing is at a claim's name: one look, since most objects have no claim to come. */
function claimAbsent(ledger: Ledger, claim: string): boolean {
  const rel = claimRel(ledger, claim);
  if (typeof rel !== "string") return false;
  try {
    return lstatSync(join(ledger.root, rel), { throwIfNoEntry: false }) === undefined;
  } catch {
    // It can't be told: reading the claim says why.
    return false;
  }
}

/** {@link Standing} of one object of a fold. */
function standingOf(ledger: Ledger, fold: Extract<FoldAnswer, { ok: true }>, id: string): Standing {
  const folded = fold.objects.get(id);
  let { state, record } = folded ?? { state: undefined, record: undefined };
  let gen = fold.generations.get(id) ?? 0;
  const owed: ClaimContent[] = [];
  while (record === undefined || mayMove(ledger, state)) {
    const claim = `${GENERATION_KIND}/${id}/${gen + 1}`;
    if (claimAbsent(ledger, claim)) return { state, record, gen, owed };
    const read = readClaim(ledger, claim);
    if (!read.ok) {
      return read.code === "not-found"
        ? { state, record, gen, owed }
        : { state, record, gen, owed, unread: read };
    }
    const next = read.content.record;
    const to = next["state"];
    if (next["id"] !== id || next["gen"] !== gen + 1 || !rowIsLegal(ledger, state, to)) {
      const reason = `claim ${JSON.stringify(claim)} holds no move of its object`;
      return { state, record, gen, owed, unread: refusal("io-error", claim, reason) };
    }
    owed.push(read.content);
    record = next;
    state = typeof to === "string" ? to : undefined;
    gen += 1;
  }
  return { state, record, gen, owed };
}

export type StandingFold = Extract<FoldAnswer, { ok: true }> & {
  /** The objects whose newest move is claimed and has no line yet. */
  readonly owed: readonly string[];
  /**
   * The objects whose newest move can't be read, and why. `objects` holds the last one that can:
   * a caller that acts on what an object allows takes such an object for one that allows nothing.
   */
  readonly unread: ReadonlyMap<string, string>;
};

/**
 * {@link foldStates}, with each object as its newest move leaves it, also while that move is only
 * claimed and its line can't be added. It takes no lock and writes nothing. An object no line names
 * is not in it.
 *
 * First consumers: the readers of decisions, rules, deployments, changes, plugin grants and
 * receipts.
 */
export function foldStanding(ledger: Ledger): StandingFold | SafeFsFailure {
  const fold = foldStates(ledger);
  return fold.ok ? withStanding(ledger, fold) : fold;
}

/**
 * For a reader that keeps what it read of a ledger's lines: the newest record of each kept object
 * that has moved since, by a claim whose line it has not read or that has none. `kept` holds each
 * object's generation (0 for a row without one). It looks once for each, and folds the ledger only
 * when one of them moved.
 *
 * First consumers: Home's inbox, its overview rows and its list of running work.
 */
export function movedSince(
  ledger: Ledger,
  kept: Iterable<readonly [id: string, gen: number]>,
): ReadonlyMap<string, LedgerRecord> {
  const moved = [...kept].filter(
    ([id, gen]) => !claimAbsent(ledger, `${GENERATION_KIND}/${id}/${gen + 1}`),
  );
  const fold = moved.length === 0 ? undefined : foldStanding(ledger);
  const out = new Map<string, LedgerRecord>();
  for (const [id, gen] of moved) {
    if (fold?.ok !== true || (fold.generations.get(id) ?? 0) <= gen) continue;
    const record = fold.objects.get(id)?.record;
    if (record !== undefined) out.set(id, record);
  }
  return out;
}

function withStanding(ledger: Ledger, fold: Extract<FoldAnswer, { ok: true }>): StandingFold {
  const objects = new Map(fold.objects);
  const generations = new Map(fold.generations);
  const owed: string[] = [];
  const unread = new Map<string, string>();
  for (const { id, state } of fold.objects.values()) {
    if (!mayMove(ledger, state)) continue;
    const now = standingOf(ledger, fold, id);
    if (now.unread !== undefined) unread.set(id, now.unread.reason);
    if (now.owed.length === 0 || now.record === undefined) continue;
    owed.push(id);
    objects.set(id, { id, state: now.state, record: now.record });
    generations.set(id, now.gen);
  }
  return { ...fold, objects, generations, owed, unread };
}

/** Add the missing lines of an object's claimed moves, oldest first; why the rest can't be added. */
function addOwed(
  ledger: Ledger,
  owed: readonly ClaimContent[],
  lockedAppend: LockedAppend,
): SafeFsFailure | undefined {
  for (const claim of owed) {
    const added = repairClaim(ledger, claim, lockedAppend);
    if ("ok" in added) return added;
  }
  return undefined;
}

/**
 * Add the lines that claimed moves still miss, so that what reads lines alone (a page, a history)
 * holds them too. Nothing is locked while none is missing. Answers how many objects now have
 * theirs; one whose line can't be added keeps its claim, and the next call tries again.
 *
 * First consumers: control-service, before it acts on a decision or a deployment and in the passes
 * over fallbacks and delegation rules.
 */
export async function writeOwedMoves(ledger: Ledger): Promise<number> {
  const before = foldStanding(ledger);
  if (!before.ok || before.owed.length === 0) return 0;
  if (ledgerAppendRefusal(ledger) !== undefined) return 0;
  try {
    const answer = await withLedgerLock(ledger, (lockedAppend) => {
      const fold = foldStates(ledger);
      if (!fold.ok) return 0;
      let done = 0;
      for (const id of before.owed) {
        const { owed } = standingOf(ledger, fold, id);
        if (owed.length === 0) continue;
        if (addOwed(ledger, owed, lockedAppend) !== undefined) break;
        done += 1;
      }
      return done;
    });
    return typeof answer === "number" ? answer : 0;
  } catch {
    // The lock can't be taken now: the moves stand without their lines.
    return 0;
  }
}

/**
 * Why object `id` can't be moved in the ledger now, or `undefined` when it can: the ledger can't be
 * locked, takes no line or no claim, or the object's newest move can't be read. It is asked before
 * something that a move is to put on record and that can't be undone. Nothing is written.
 *
 * First consumers: a creator's settings, before the spec is written, and the adoption of a change.
 */
export async function moveRefusal(ledger: Ledger, id: string): Promise<SafeFsFailure | undefined> {
  const answer = await withLedgerLockOrRefusal<SafeFsFailure | { readonly free: true }>(
    ledger,
    () => {
      const fold = foldStates(ledger);
      if (!fold.ok && fold.code !== "not-found") return fold;
      const now = fold.ok ? standingOf(ledger, fold, id) : undefined;
      if (now?.unread !== undefined) return now.unread;
      const claim = join(ledger.claims, GENERATION_KIND, id, `${(now?.gen ?? 0) + 1}.json`);
      return (
        ledgerAppendRefusal(ledger) ?? appendRefusal(ledger.root, claim) ?? { free: true as const }
      );
    },
  );
  return "free" in answer ? undefined : answer;
}

/**
 * {@link withLedgerLock}, answering a lock that can't be taken by its place in the ledger's root.
 * What `fn` throws is thrown on.
 *
 * First consumers: {@link casAppendForLine}, and control-service's writes of rules.
 */
export async function withLedgerLockOrRefusal<T>(
  ledger: Ledger,
  fn: (lockedAppend: LockedAppend) => Promise<T> | T,
): Promise<T | SafeFsFailure> {
  let locked = false;
  try {
    return await withLedgerLock<T>(ledger, (lockedAppend) => {
      locked = true;
      return fn(lockedAppend);
    });
  } catch (err) {
    if (locked) throw err;
    const reason = `the record can't be locked: ${lockProblem(ledger, err)}`;
    return refusal("io-error", ledger.lock, reason);
  }
}

export type CasAnswer =
  | {
      readonly ok: true;
      readonly applied: true;
      readonly gen: number;
      readonly seg: number;
      readonly record: LedgerRecord;
    }
  | {
      readonly ok: true;
      readonly applied: false;
      /** The object's current record; `null` when it is absent. */
      readonly current: LedgerRecord | null;
      /** The object was in the expected state, and the machine refuses the move. */
      readonly illegal?: true;
      /** The objects the precondition names are not as the caller read them. */
      readonly precondition?: "changed";
    }
  | (SafeFsFailure & {
      /**
       * This call won the move's claim, so the move stands and is read as made: only its line is
       * missing, and the next writer that can adds it.
       */
      readonly claimed?: true;
      /** The object's newest move is claimed and can't be read, so nothing was moved. */
      readonly unread?: true;
    });

/**
 * What a compare-and-set also requires of the rest of the ledger: the objects in state
 * `inState` are exactly `exactly`, each at its listed generation, none added and none
 * missing. A row written without `gen` folds to generation 0.
 */
export type CasPrecondition = {
  readonly inState: string;
  readonly exactly: readonly { readonly id: string; readonly gen: number }[];
};

/** Whether the fold holds exactly the objects a precondition lists, at their generations. */
function preconditionHolds(
  fold: Extract<FoldAnswer, { ok: true }>,
  precondition: CasPrecondition,
): boolean {
  const listed = new Map<string, number>();
  for (const { id, gen } of precondition.exactly) {
    if (listed.has(id)) return false;
    listed.set(id, gen);
  }
  let found = 0;
  for (const object of fold.objects.values()) {
    if (object.state !== precondition.inState) continue;
    const gen = listed.get(object.id);
    if (gen === undefined || (fold.generations.get(object.id) ?? 0) !== gen) return false;
    found += 1;
  }
  return found === listed.size;
}

/**
 * Compare-and-set. Under the lock: fold the object; a state other than `expectState`
 * (`null` means absent) answers `current`; a move the machine refuses answers `illegal`.
 * With a `precondition`, the same fold must also hold exactly the objects it lists in its
 * state, at their generations, or the answer is `precondition: "changed"` with nothing
 * claimed or appended: a caller that decided from an earlier read acts only on the ledger
 * it read. Otherwise publish generation claim `gen/<id>/<g+1>`, which is what decides, and
 * append `{...next, id, gen}`. The state is the one the object's newest claim holds, whose
 * missing line is added first, and a lost claim answers the winner's record. Generation claims
 * are never removed. They are keyed by `id` alone, so ledgers that share a claims directory must
 * not reuse an id.
 *
 * First consumers: activation, `dec_` decisions and attention overlays.
 */
export async function casAppend(
  ledger: Ledger,
  id: string,
  expectState: string | null,
  next: LedgerRecord,
  precondition?: CasPrecondition,
): Promise<CasAnswer> {
  const seam = seams;
  return withLedgerLock<CasAnswer>(ledger, (lockedAppend) =>
    casUnderLock(ledger, lockedAppend, seam, id, expectState, next, precondition),
  );
}

/**
 * {@link casAppend} for a move that allows something, or that answers someone who can ask again:
 * while the ledger can take no line, or can't be locked, it answers why, with files named by
 * their place in the ledger's root, and nothing is claimed.
 *
 * First consumers: control-service's decisions, each spend of a grant, and activation.
 */
export async function casAppendForLine(
  ledger: Ledger,
  id: string,
  expectState: string | null,
  next: LedgerRecord,
  precondition?: CasPrecondition,
): Promise<CasAnswer> {
  const seam = seams;
  return withLedgerLockOrRefusal<CasAnswer>(ledger, (lockedAppend) =>
    casUnderLock(ledger, lockedAppend, seam, id, expectState, next, precondition, publishForLine),
  );
}

/**
 * {@link casAppendForLine} for a caller that already holds the lock, as {@link casAppendLocked}
 * takes it.
 *
 * First consumers: a delegation rule that is turned on, and the request it answers.
 */
export async function casAppendForLineLocked(
  ledger: Ledger,
  id: string,
  expectState: string | null,
  next: LedgerRecord,
): Promise<CasAnswer> {
  return casUnderLock(
    ledger,
    lockedAppendFor(ledger),
    seams,
    id,
    expectState,
    next,
    undefined,
    publishForLine,
  );
}

/**
 * {@link casAppend} for a caller that already holds the lock `ledger.lock` names, taken
 * through {@link withLedgerLock} on this ledger or on another that shares the lock (every
 * `harnessLedger` does). One lock can then cover a compare-and-set on two ledgers and a
 * write beside them. Calling it without the lock is a caller's bug: nothing here takes it.
 *
 * First consumers: standing rules and the requests that ask an owner for one.
 */
export async function casAppendLocked(
  ledger: Ledger,
  id: string,
  expectState: string | null,
  next: LedgerRecord,
  precondition?: CasPrecondition,
): Promise<CasAnswer> {
  return casUnderLock(ledger, lockedAppendFor(ledger), seams, id, expectState, next, precondition);
}

/** One object's move, as {@link casAppendEachLocked} takes them. */
export type CasMove = {
  readonly id: string;
  readonly expectState: string | null;
  readonly next: LedgerRecord;
};

/**
 * {@link casAppendLocked} for one move of each of many objects, decided from one fold of the
 * ledger: the lock the caller holds keeps every other writer out until the last one. The answers
 * stand in the order of the moves. Other work of the process gets its turn between them.
 *
 * First consumer: the standing rules past their end.
 */
export async function casAppendEachLocked(
  ledger: Ledger,
  moves: readonly CasMove[],
): Promise<readonly CasAnswer[]> {
  if (moves.length === 0) return [];
  const answers: CasAnswer[] = [];
  const fold = foldStates(ledger);
  const lockedAppend = lockedAppendFor(ledger);
  for (const { id, expectState, next } of moves) {
    answers.push(
      fold.ok
        ? await casOnFold(ledger, fold, lockedAppend, seams, id, expectState, next, undefined)
        : fold,
    );
    if (answers.length % MOVES_PER_TURN === 0) await new Promise((turn) => setImmediate(turn));
  }
  return answers;
}

const MOVES_PER_TURN = 100;

async function casUnderLock(
  ledger: Ledger,
  lockedAppend: LockedAppend,
  seam: LedgerSeams,
  id: string,
  expectState: string | null,
  next: LedgerRecord,
  precondition: CasPrecondition | undefined,
  publish: typeof publishForLine = publishClaim,
): Promise<CasAnswer> {
  const fold = foldStates(ledger);
  if (!fold.ok) return fold;
  return casOnFold(ledger, fold, lockedAppend, seam, id, expectState, next, precondition, publish);
}

async function casOnFold(
  ledger: Ledger,
  fold: Extract<FoldAnswer, { ok: true }>,
  lockedAppend: LockedAppend,
  seam: LedgerSeams,
  id: string,
  expectState: string | null,
  next: LedgerRecord,
  precondition: CasPrecondition | undefined,
  publish: typeof publishForLine = publishClaim,
): Promise<CasAnswer> {
  const now = standingOf(ledger, fold, id);
  if (now.unread !== undefined) return { ...now.unread, unread: true };
  // The lines of the moves before this one come first: none is added after a missing one.
  const closed = addOwed(ledger, now.owed, lockedAppend);
  const current = now.record ?? null;
  const holds = expectState === null ? current === null : now.state === expectState;
  if (!holds || retired(ledger, fold, id, now)) return { ok: true, applied: false, current };
  if (!rowIsLegal(ledger, now.state, next["state"])) {
    return { ok: true, applied: false, current, illegal: true };
  }
  if (precondition !== undefined && !preconditionHolds(withStanding(ledger, fold), precondition)) {
    return { ok: true, applied: false, current, precondition: "changed" };
  }
  if (closed !== undefined && publish === publishForLine) return closed;
  await seam.afterFold?.();
  const gen = now.gen + 1;
  const claim = `${GENERATION_KIND}/${id}/${gen}`;
  const row: LedgerRecord = { ...next, id, gen, claim };
  const published = publish(ledger, claim, row);
  if (!published.ok) {
    if (published.code !== "exists") return published;
    const winner = readClaim(ledger, claim);
    if (!winner.ok) return { ...winner, unread: true };
    // The winner stands, also when its line can't be added here either.
    if (closed === undefined) repairClaim(ledger, winner.content, lockedAppend);
    return { ok: true, applied: false, current: winner.content.record };
  }
  await seam.afterClaim?.();
  if (closed !== undefined) return { ...closed, claimed: true };
  const written = lockedAppend(row);
  if (!written.ok) return { ...written, claimed: true };
  return { ok: true, applied: true, gen, seg: written.seg, record: row };
}
