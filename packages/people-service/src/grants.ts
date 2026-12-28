/**
 * What a grant lets a harness read, built into the harness's sealed pack and index.
 *
 * A pack holds the notes one grant allows, the person's keys for that harness
 * (`audit:<hrn>`, `subject:<hrn>`), and the grant's constraints, sealed under the
 * harness key with the grant id and revision bound in. The index maps a keyed
 * pseudonym of who a personal grant serves (`lookupRef`) to its grants, so a harness
 * finds a person's grants without the vault telling it who else holds one.
 *
 * Selection is deterministic: an active note whose purposes meet the grant's, in an
 * area the grant names (any area when it names none); a `special` note only when the
 * grant picked it by id; a note on an audience profile never in a personal pack; and a
 * note that reads like an instruction (classified at TrustOrigin `people` with the
 * local layers only) never packed at all.
 */
import { classifyBoundary } from "@crewhaus/boundary-classifier";
import { type ReceiptEffect, isId } from "@crewhaus/control-contract";
import {
  type GrantRecord,
  type PersonGrant,
  type Sealed,
  type Vault,
  VaultError,
  type VaultWriter,
  harnessKeys,
  hmacHex,
  indexAad,
  openJson,
  packAad,
  sealJson,
} from "@crewhaus/people/vault";
import type { StoredClaim } from "./admin";

/** A local-layers-only classifier: a person's notes are never sent to a model to be judged. */
const LOCAL_LAYERS_ONLY = async (): Promise<undefined> => undefined;

/** One note as a pack carries it: what the model may read, and its id. */
export type PackNote = {
  readonly id: string;
  readonly type: string;
  readonly area: string;
  readonly value: string;
  readonly situation?: string;
};

export type Pack = {
  readonly v: 1;
  readonly pgr: string;
  readonly rev: number;
  readonly person: string;
  readonly slot: string;
  readonly purposes: readonly string[];
  readonly processing: GrantRecord["processing"];
  readonly recipients: GrantRecord["recipients"];
  readonly expiresAt?: string;
  readonly notes: readonly PackNote[];
  /** The person's keys for this harness, hex. */
  readonly keys: { readonly audit: string; readonly subject: string };
  /** Notes selection left out, by reason code. */
  readonly withheld: Readonly<Record<string, number>>;
};

/** Whether the grant is in force at `nowMs`: active and not past its date. */
export function grantInForce(record: GrantRecord, nowMs: number): boolean {
  if (record.state !== "active") return false;
  if (record.expiresAt === undefined) return true;
  const until = Date.parse(record.expiresAt);
  return Number.isFinite(until) && until > nowMs;
}

/** The state a reader reports: expiry is computed here, never written by a read. */
export function grantState(record: GrantRecord, nowMs: number): "active" | "revoked" | "expired" {
  if (record.state === "revoked") return "revoked";
  return grantInForce(record, nowMs) ? "active" : "expired";
}

/** The notes a grant allows, and how many were left out and why. */
export async function selectNotes(
  record: GrantRecord,
  notes: readonly StoredClaim[],
  audienceProfile: boolean,
): Promise<{ readonly notes: readonly PackNote[]; readonly withheld: Record<string, number> }> {
  const withheld: Record<string, number> = {};
  const skip = (reason: string): void => {
    withheld[reason] = (withheld[reason] ?? 0) + 1;
  };
  const picked = new Set(record.include.claims ?? []);
  const areas = record.include.areas !== undefined ? new Set(record.include.areas) : undefined;
  const purposes = new Set(record.purposes);
  const out: PackNote[] = [];
  const personal = record.subject !== undefined;
  for (const note of [...notes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (note.state !== "active") continue;
    if (personal && audienceProfile) {
      skip("audience");
      continue;
    }
    if (!note.purposes.some((purpose) => purposes.has(purpose))) continue;
    const byId = picked.has(note.id);
    if (note.sensitivity === "special" && !byId) {
      skip("special");
      continue;
    }
    if (!byId && areas !== undefined && !areas.has(note.area)) continue;
    if (!byId && areas === undefined && picked.size > 0) continue;
    const text = note.situation !== undefined ? `${note.value} ${note.situation}` : note.value;
    const verdict = await classifyBoundary(text, {
      origin: "people",
      llmClassifier: LOCAL_LAYERS_ONLY,
      bypassCache: true,
    });
    if (verdict.action === "redact") {
      skip("instruction");
      continue;
    }
    out.push({
      id: note.id,
      type: note.type,
      area: note.area,
      value: note.value,
      ...(note.situation !== undefined ? { situation: note.situation } : {}),
    });
  }
  return { notes: out, withheld };
}

/** What rebuilding a harness's packs reads, besides the vault. */
export type RebuildInputs = {
  readonly nowMs: number;
  readonly notesOf: (person: string) => Promise<readonly StoredClaim[]>;
  readonly audienceProfile: (person: string) => Promise<boolean>;
};

/** Which grants count for a harness: the time that judges expiry, and grants to leave out. */
type HeldOptions = { readonly nowMs: number; readonly without?: ReadonlySet<string> };

/** What the harnesses may hold as the grant files stand, over every harness. */
type Held = {
  readonly grants: readonly GrantRecord[];
  /**
   * Grants whose file is there and can't be read. What a harness holds of one stays as it is:
   * whether it is in force can't be told, and once it can the harness reads what it did
   * before. No note of its profile changes with its pack there: a change is refused, or leaves
   * it out, as a revoke of the grant itself does.
   */
  readonly unread: ReadonlySet<string>;
  /** Every grant the vault knows of, in force or not, and those left out. */
  readonly known: ReadonlySet<string>;
};

/**
 * Every grant in force whose profile is active, and those whose file can't be read, leaving
 * out `without`: the only grants a harness may hold a pack or an index entry for. A grant
 * whose profile is gone or being erased counts for nothing. When the grants can't be listed
 * at all it throws, so that is never taken for "no grants".
 */
function heldGrants(vault: Vault, options: HeldOptions): Held {
  const { records, unreadGrants, unlisted } = vault.grantRecords();
  if (unlisted === true) {
    throw new VaultError("unreadable", "The folder of grants can't be read.");
  }
  const active = new Set(
    vault
      .rows()
      .filter((row) => row.state === "active")
      .map((row) => row.person),
  );
  const counts = (pgr: string): boolean => options.without?.has(pgr) !== true;
  return {
    grants: records.filter(
      (record) =>
        grantInForce(record, options.nowMs) && active.has(record.person) && counts(record.pgr),
    ),
    unread: new Set(unreadGrants.filter(counts)),
    known: new Set([...idsOf(records), ...unreadGrants, ...(options.without ?? [])]),
  };
}

const heldOn = (held: Held, hrn: string): readonly GrantRecord[] =>
  held.grants.filter((record) => record.harness === hrn);

const idsOf = (grants: readonly { readonly pgr: string }[]): ReadonlySet<string> =>
  new Set(grants.map((grant) => grant.pgr));

/** The grants whose packs may stay in one harness's pack folder. */
const packsOn = (held: Held, hrn: string): ReadonlySet<string> =>
  new Set([...idsOf(heldOn(held, hrn)), ...held.unread]);

const PACK_RE = /^(.+)\.sealed$/;

/** Whether a harness's pack folder holds the pack of a grant the vault has no record of. */
const holdsUnknown = (vault: Vault, hrn: string, held: Held): boolean =>
  vault.packsBeside(hrn, held.known).some((name) => isId("pgr", PACK_RE.exec(name)?.[1] ?? ""));

/**
 * The harnesses {@link clearPacks} would add to `noRecord` for these grants, sorted. A pack
 * folder that can't be looked in is passed over: clearing it is what stops for that. Reads only.
 */
export function packsWithoutRecord(
  vault: Vault,
  grants: readonly PersonGrant[],
  nowMs: number,
): readonly string[] {
  const held = heldGrants(vault, { nowMs, without: idsOf(grants) });
  const harnesses = new Set([...grants.map((grant) => grant.harness), ...vault.harnessFolders()]);
  return listed(harnesses).filter((hrn) => {
    try {
      return holdsUnknown(vault, hrn, held);
    } catch {
      return false;
    }
  });
}

/**
 * Delete everything in one harness's pack folder but the packs of the grants it holds, and
 * add the harness to `noRecord` when one of those deleted was the pack of a grant the vault
 * has no record of: whoever's it was, its harness has lost it, and the answer has to say so.
 */
function clearFolder(
  vault: Vault,
  w: VaultWriter,
  hrn: string,
  held: Held,
  noRecord: Set<string>,
): void {
  const lost = holdsUnknown(vault, hrn, held);
  w.keepOnlyPacks(hrn, packsOn(held, hrn));
  if (lost) noRecord.add(hrn);
}

/** What a harness's index maps: who a personal grant serves, as a pseudonym, to its grants. */
type IndexRefs = Record<string, string[]>;

/** What `sealed`, an index, says of the grants in `only`. One that does not open says nothing. */
async function refsKept(
  sealed: Sealed,
  key: CryptoKey,
  hrn: string,
  only: ReadonlySet<string>,
): Promise<IndexRefs> {
  let refs: unknown;
  try {
    refs = ((await openJson(key, sealed, indexAad(hrn))) as { readonly refs?: unknown }).refs;
  } catch {
    return {};
  }
  const out: IndexRefs = {};
  for (const [ref, grants] of Object.entries(refs ?? {})) {
    const kept = Array.isArray(grants) ? grants.filter((pgr) => only.has(pgr)) : [];
    if (kept.length > 0) out[ref] = kept;
  }
  return out;
}

/**
 * Write one harness's index over what it may hold. With nothing to name it deletes the index
 * and makes no key. `keyless` says what a key that can't be had does: `stop` throws;
 * `delete` deletes the index instead, so the harness finds no grant until it is written
 * again; `keep` leaves the one there, for where nothing says it names a grant that has a pack
 * and should not. Answers whether the index is as it should be.
 */
async function writeIndex(
  vault: Vault,
  w: VaultWriter,
  hrn: string,
  held: Held,
  keyless: "stop" | "delete" | "keep",
): Promise<boolean> {
  const grants = heldOn(held, hrn);
  const before = held.unread.size > 0 ? vault.harnessIndex(hrn) : undefined;
  if (grants.length === 0 && before === undefined) {
    w.removeHarnessIndex(hrn);
    return true;
  }
  let raw: Uint8Array;
  try {
    raw = await w.ensureHarnessKey(hrn);
  } catch (err) {
    if (keyless === "stop") throw err;
    if (keyless === "keep") return vault.harnessIndex(hrn) !== undefined;
    // Whoever can touch the key must not be able to keep a grant from ending.
    w.removeHarnessIndex(hrn);
    return false;
  }
  const keys = await harnessKeys(raw);
  const refs = before === undefined ? {} : await refsKept(before, keys.packs, hrn, held.unread);
  for (const record of grants) {
    if (record.subject === undefined) continue;
    const lookupRef = await hmacHex(keys.index, record.subject);
    refs[lookupRef] = [...(refs[lookupRef] ?? []), record.pgr].sort();
  }
  if (grants.length === 0 && Object.keys(refs).length === 0) w.removeHarnessIndex(hrn);
  else w.writeHarnessIndex(hrn, await sealJson(keys.packs, { v: 1, refs }, indexAad(hrn)));
  return true;
}

/**
 * Write one harness's index over its grants in force whose profile is active, leaving out
 * `without`. It reads grant records, the profiles' rows, the harness's own key and, for a
 * grant whose file can't be read, what the index said before: never a note and never a
 * person's key, so another person's damaged profile cannot stop it. With no such grant it
 * deletes the index and makes no key: an absent index means no grants. Called under the vault
 * lock.
 */
export async function writeGrantIndex(
  vault: Vault,
  w: VaultWriter,
  hrn: string,
  options: HeldOptions,
): Promise<void> {
  await writeIndex(vault, w, hrn, heldGrants(vault, options), "stop");
}

/**
 * Write the index of each of these harnesses as {@link writeGrantIndex} does, and delete it
 * where the harness's key can't be had: no index names a grant that `without` leaves out.
 * Answers the harnesses where that happened, sorted. Called under the vault lock.
 */
export async function writeIndexes(
  vault: Vault,
  w: VaultWriter,
  harnesses: readonly string[],
  options: HeldOptions,
): Promise<readonly string[]> {
  const held = heldGrants(vault, options);
  const notIndexed: string[] = [];
  for (const hrn of [...new Set(harnesses)].sort()) {
    if (!(await writeIndex(vault, w, hrn, held, "delete"))) notIndexed.push(hrn);
  }
  return notIndexed;
}

/**
 * Rebuild one harness's packs and index from its grant records: a pack for each grant in
 * force whose profile is active and nothing else in its pack folder (a revoked or expired
 * grant's pack is deleted, and so is one of a profile that is gone or being erased), then
 * the index. A pack whose grant file is there and can't be read stays as it is.
 *
 * Every pack is selected and sealed before the first one is written or removed, so notes
 * that can't be read leave the harness's packs as they were. With no such grant no key is
 * made. `noRecord` is {@link clearFolder}'s. Called under the vault lock.
 */
export async function rebuildHarness(
  vault: Vault,
  w: VaultWriter,
  hrn: string,
  inputs: RebuildInputs,
  noRecord: Set<string>,
): Promise<{ readonly packs: number }> {
  const all = heldGrants(vault, inputs);
  const held = heldOn(all, hrn);
  const sealed = new Map<string, Awaited<ReturnType<typeof sealJson>>>();
  if (held.length > 0) {
    const keys = await harnessKeys(await w.ensureHarnessKey(hrn));
    for (const record of held) {
      const selected = await selectNotes(
        record,
        await inputs.notesOf(record.person),
        await inputs.audienceProfile(record.person),
      );
      const pack: Pack = {
        v: 1,
        pgr: record.pgr,
        rev: record.rev,
        person: record.person,
        slot: record.slot,
        purposes: [...record.purposes],
        processing: record.processing,
        recipients: record.recipients,
        ...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
        notes: selected.notes,
        keys: await vault.personHarnessKeys(record.person, hrn),
        withheld: selected.withheld,
      };
      sealed.set(
        record.pgr,
        await sealJson(keys.packs, pack, packAad(hrn, record.pgr, record.rev)),
      );
    }
  }
  clearFolder(vault, w, hrn, all, noRecord);
  for (const [pgr, pack] of sealed) w.writePack(hrn, pgr, pack);
  await writeIndex(vault, w, hrn, all, "stop");
  return { packs: sealed.size };
}

/**
 * What a command left undone in the harnesses' files, or took from them unasked, by harness
 * id, sorted. Each list is absent when it is empty.
 */
export type HarnessesLeft = {
  /** They can't use this profile's notes until a note or grant on it changes again. */
  readonly notBuilt?: readonly string[];
  /**
   * No grant on record gives them this profile, and their pack folder could not be put in
   * order: whether an old copy of its notes is still there can't be told. The next change of
   * the profile tries again.
   */
  readonly notCleared?: readonly string[];
  /**
   * Their key could not be had, so their index was deleted: they find no grant, of any
   * profile, until a note or grant of one they hold changes.
   */
  readonly notIndexed?: readonly string[];
  /**
   * They held a pack of a grant the vault has no record of, which was deleted. With that
   * grant's file back they read its notes again once one of them, or a grant there, changes.
   */
  readonly noRecord?: readonly string[];
};

/** `left` without its empty lists. */
export function leftIn(left: HarnessesLeft): HarnessesLeft {
  const { notBuilt = [], notCleared = [], notIndexed = [], noRecord = [] } = left;
  return {
    ...(notBuilt.length > 0 ? { notBuilt } : {}),
    ...(notCleared.length > 0 ? { notCleared } : {}),
    ...(notIndexed.length > 0 ? { notIndexed } : {}),
    ...(noRecord.length > 0 ? { noRecord } : {}),
  };
}

/** `left`, as a command's receipt says it. */
export function leftEffects(left: HarnessesLeft): readonly ReceiptEffect[] {
  const { notBuilt = [], notCleared = [], notIndexed = [], noRecord = [] } = left;
  const said = (list: readonly string[], effect: Omit<ReceiptEffect, "observed">) =>
    list.length > 0 ? [{ ...effect, observed: list.join(", ") }] : [];
  return [
    ...said(notBuilt, { kind: "packs", status: "failed" }),
    ...said(notCleared, { kind: "packs", status: "unknown", note: "not-cleared" }),
    ...said(notIndexed, { kind: "index", status: "failed" }),
    ...said(noRecord, { kind: "packs", status: "done", note: "no-record" }),
  ];
}

/** The harnesses in `ids`, sorted, as a list of {@link HarnessesLeft} names them. */
export const listed = (ids: ReadonlySet<string>): readonly string[] => [...ids].sort();

/** What {@link clearPacks} did not do, with the first error behind `notCleared`. */
export type Cleared = Pick<HarnessesLeft, "notCleared"> & {
  readonly stuck?: { readonly cause: unknown };
};

/**
 * Delete every pack of these grants (one person's), whatever state each grant is in, and in
 * every harness folder the vault keeps, whatever is no pack of a grant on record: one whose
 * record is gone may hold the person's notes too, and nothing says whose it is. Where it
 * finds such a one the index is written again too, so it names no grant without a record. When
 * the harness's key can't be had the index stays: an entry without a pack gives nothing, and
 * the other grants there are still found by it. `noRecord` is {@link clearFolder}'s.
 *
 * It throws at the first harness of these grants that can't be cleared. One they don't name
 * is answered instead, and the rest are cleared. Called under the vault lock.
 */
export async function clearPacks(
  vault: Vault,
  w: VaultWriter,
  grants: readonly PersonGrant[],
  nowMs: number,
  noRecord: Set<string>,
): Promise<Cleared> {
  const held = heldGrants(vault, { nowMs, without: idsOf(grants) });
  const own = new Set(grants.map((grant) => grant.harness));
  for (const hrn of listed(own)) clearFolder(vault, w, hrn, held, noRecord);
  const notCleared: string[] = [];
  let stuck: { readonly cause: unknown } | undefined;
  for (const hrn of vault.harnessFolders()) {
    if (own.has(hrn)) continue;
    try {
      if (vault.packsBeside(hrn, packsOn(held, hrn)).length === 0) continue;
      try {
        // The index first: while the pack is there, a clearing that stopped is done again.
        await writeIndex(vault, w, hrn, held, "keep");
      } finally {
        clearFolder(vault, w, hrn, held, noRecord);
      }
    } catch (cause) {
      stuck ??= { cause };
      notCleared.push(hrn);
    }
  }
  return { ...leftIn({ notCleared }), ...(stuck !== undefined ? { stuck } : {}) };
}

/**
 * Rebuild every harness these grants (one person's) are on, from the notes as they stand.
 * `notBuilt` names, sorted, the harnesses that could not be rebuilt, or not for one of these
 * grants because its record is damaged, and that hold no pack under it now. `stuck` is the
 * first error of one whose packs could not be deleted either. `noRecord` is
 * {@link clearFolder}'s.
 */
export async function rebuildHarnessesOf(
  vault: Vault,
  w: VaultWriter,
  grants: readonly PersonGrant[],
  inputs: RebuildInputs,
  noRecord: Set<string>,
): Promise<{
  readonly notBuilt: readonly string[];
  readonly stuck?: { readonly cause: unknown };
}> {
  const notBuilt: string[] = [];
  let stuck: { readonly cause: unknown } | undefined;
  const damaged = new Set(vault.grantRecords().unreadGrants);
  for (const hrn of [...new Set(grants.map((grant) => grant.harness))].sort()) {
    try {
      await rebuildHarness(vault, w, hrn, inputs, noRecord);
      if (grants.some((grant) => grant.harness === hrn && damaged.has(grant.pgr))) {
        notBuilt.push(hrn);
      }
    } catch {
      try {
        const held = heldGrants(vault, { nowMs: inputs.nowMs, without: idsOf(grants) });
        clearFolder(vault, w, hrn, held, noRecord);
        notBuilt.push(hrn);
      } catch (cause) {
        stuck ??= { cause };
      }
    }
  }
  return { notBuilt, ...(stuck !== undefined ? { stuck } : {}) };
}

/** The vault's own error that stopped a change, with what it left undone in the harnesses. */
export class ProfileNotChangedError extends VaultError {
  constructor(
    override readonly cause: VaultError,
    readonly left: HarnessesLeft,
  ) {
    super(cause.code, cause.message);
  }
}

/** The error to throw for `err`: the vault's own says what is left, when anything is. */
export function withLeft(err: unknown, given: HarnessesLeft): unknown {
  const left = leftIn(given);
  return err instanceof VaultError && Object.keys(left).length > 0
    ? new ProfileNotChangedError(err, left)
    : err;
}

/** What stopped an erasure, with what it had taken from the harnesses unasked by then. */
export class ErasureStoppedError extends Error {
  override readonly name = "ErasureStoppedError";
  constructor(
    override readonly cause: Error,
    readonly left: HarnessesLeft,
  ) {
    super(cause.message);
  }
}

/** The error to throw for `err`, which stopped an erasure: with `given`, when it says anything. */
export function stoppedWith(err: unknown, given: HarnessesLeft): unknown {
  const said = withLeft(err, given);
  const left = leftIn(given);
  return said === err && err instanceof Error && Object.keys(left).length > 0
    ? new ErasureStoppedError(err, left)
    : said;
}

/**
 * What stopped because grant files can't be read, by grant id: none when they could not even
 * be listed. Its message names none of them, since not everyone may learn of every grant.
 */
export class GrantsUnreadError extends VaultError {
  constructor(
    message: string,
    readonly unreadGrants: readonly string[],
  ) {
    super("unreadable", message);
  }
}

/**
 * After a change of the profile stopped with `err`: rebuild its harnesses from the notes as
 * they stand, and answer the error to throw. That is `err`, with what is left undone when it
 * is the vault's own. A pack that could not be deleted is still there, so nothing was changed
 * and the notes in it are the ones that stand.
 */
export async function rebuiltAfter(
  vault: Vault,
  w: VaultWriter,
  grants: readonly PersonGrant[],
  inputs: RebuildInputs,
  err: unknown,
  cleared: Cleared,
  noRecord: Set<string>,
): Promise<unknown> {
  const { notBuilt } = await rebuildHarnessesOf(vault, w, grants, inputs, noRecord);
  return withLeft(err, { ...cleared, notBuilt, noRecord: listed(noRecord) });
}

/**
 * Change a profile or its notes, and with it every pack built from them, in one vault write.
 *
 * The order is the guarantee: the person's packs are deleted, then `change` runs, then each
 * harness is rebuilt from the notes as they then stand. So wherever a write stops, no pack
 * holds a note as it was before the change; a harness whose rebuild did not happen reads
 * none of this profile's notes until the next note or grant change.
 *
 * - A pack that can't be deleted on a harness the profile was given to, or a grant file that
 *   can't be read ({@link GrantsUnreadError}), means the change is not made.
 * - A pack no grant on record accounts for is deleted on every harness, and `left` names each
 *   (`noRecord`). One where that can't be done stops nothing: `left` names it (`notCleared`).
 * - A change that is refused or throws is followed by the rebuild too, and its own answer or
 *   error is what the caller gets.
 * - `left` is what could not be done, after a change that stands and after one that was
 *   refused. One that throws the vault's own error has it in a {@link ProfileNotChangedError}.
 */
export async function changeProfile<T>(
  vault: Vault,
  person: string,
  inputs: RebuildInputs,
  change: (w: VaultWriter) => Promise<T>,
): Promise<{ readonly out: T; readonly left: HarnessesLeft }> {
  return vault.write(async (w) => {
    const { grants, unread, unreadGrants } = vault.grantsOf(person);
    if (unread > 0) {
      throw new GrantsUnreadError(
        "A grant file can't be read, so which harnesses use this profile can't be told. Nothing was changed.",
        unreadGrants,
      );
    }
    let out: T;
    let cleared: Cleared = {};
    const noRecord = new Set<string>();
    try {
      cleared = await clearPacks(vault, w, grants, inputs.nowMs, noRecord);
      out = await change(w);
    } catch (err) {
      throw await rebuiltAfter(vault, w, grants, inputs, err, cleared, noRecord);
    }
    const { notBuilt, stuck } = await rebuildHarnessesOf(vault, w, grants, inputs, noRecord);
    if (stuck !== undefined) throw withLeft(stuck.cause, { noRecord: listed(noRecord) });
    return { out, left: leftIn({ ...cleared, notBuilt, noRecord: listed(noRecord) }) };
  });
}

/**
 * Take one grant out of a harness: its pack goes, then its place in the index. When the
 * harness's key can't be had, the index can't be sealed again and is deleted instead: an
 * absent index means no grants, so the harness finds none until it is rebuilt. For a grant
 * already taken out (`again`) the index was dealt with then, and one that is there stays.
 * Answers what is left undone. It reads no note, so nobody's damaged profile can stop it, and
 * doing it again puts right what an earlier one left. Called under the vault lock.
 */
export async function takeOutGrant(
  vault: Vault,
  w: VaultWriter,
  hrn: string,
  pgr: string,
  nowMs: number,
  again = false,
): Promise<HarnessesLeft> {
  const held = heldGrants(vault, { nowMs, without: new Set([pgr]) });
  const noRecord = new Set<string>();
  clearFolder(vault, w, hrn, held, noRecord);
  try {
    const indexed = await writeIndex(vault, w, hrn, held, again ? "keep" : "delete");
    return leftIn({ notIndexed: indexed ? [] : [hrn], noRecord: listed(noRecord) });
  } catch (err) {
    throw withLeft(err, { noRecord: listed(noRecord) });
  }
}

/**
 * End a grant: {@link takeOutGrant}, and the record says `revoked` last. So a revoked record
 * always means the harness can read nothing under it, and one that stopped earlier is done
 * again whole. Called under the vault lock, with the record as it stands there.
 */
export async function endGrant(
  vault: Vault,
  w: VaultWriter,
  record: GrantRecord,
  nowMs: number,
): Promise<HarnessesLeft> {
  const left = await takeOutGrant(vault, w, record.harness, record.pgr, nowMs);
  w.writeGrant({
    ...record,
    rev: record.rev + 1,
    state: "revoked",
    revokedAt: new Date(nowMs).toISOString(),
  });
  return left;
}

/**
 * When a grant whose last day is `until` ends: the start of the next day in this computer's
 * time zone. `undefined` when `until` is not a real calendar date written `YYYY-MM-DD`, or
 * that day is already over at `nowMs`; today is a last day.
 */
export function grantEndOf(until: string, nowMs: number): Date | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(until);
  if (match === null) return undefined;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const named = new Date(Date.UTC(year, month - 1, day));
  if (named.toISOString().slice(0, 10) !== until) return undefined;
  const end = new Date(year, month - 1, day + 1);
  return end.getTime() > nowMs ? end : undefined;
}
