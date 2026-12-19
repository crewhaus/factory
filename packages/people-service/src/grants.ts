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
import {
  type GrantRecord,
  type Vault,
  type VaultWriter,
  harnessKeys,
  hmacHex,
  indexAad,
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

/**
 * Rebuild one harness's packs and index from its grant records: a pack for each grant
 * in force, none for any other (a revoked or expired grant's pack is deleted), and the
 * index over the grants in force. Called under the vault lock.
 */
export async function rebuildHarness(
  vault: Vault,
  w: VaultWriter,
  hrn: string,
  inputs: {
    readonly nowMs: number;
    readonly notesOf: (person: string) => Promise<readonly StoredClaim[]>;
    readonly audienceProfile: (person: string) => Promise<boolean>;
  },
): Promise<{ readonly packs: number }> {
  const records = vault.grantRecords().records.filter((record) => record.harness === hrn);
  const raw = await w.ensureHarnessKey(hrn);
  const keys = await harnessKeys(raw);
  const index: Record<string, string[]> = {};
  let packs = 0;
  for (const record of records) {
    if (!grantInForce(record, inputs.nowMs)) {
      w.removePack(hrn, record.pgr);
      continue;
    }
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
    w.writePack(
      hrn,
      record.pgr,
      await sealJson(keys.packs, pack, packAad(hrn, record.pgr, record.rev)),
    );
    packs += 1;
    if (record.subject !== undefined) {
      const lookupRef = await hmacHex(keys.index, record.subject);
      index[lookupRef] = [...(index[lookupRef] ?? []), record.pgr].sort();
    }
  }
  w.writeHarnessIndex(hrn, await sealJson(keys.packs, { v: 1, refs: index }, indexAad(hrn)));
  return { packs };
}
