/**
 * The rows a creator chose and only an owner may grant, frozen when they were sent.
 *
 * What the owner approves is this text and nothing else: its digest goes on the decision, and
 * approving compares both the digest and the spec's revision before anything is written, so a
 * session or a spec that changed since is refused as stale.
 */
import { join } from "node:path";
import {
  type AgreementRow,
  type AgreementRowId,
  agreementToEdits,
  approvalSnapshotText,
  projectAgreement,
  withValues,
} from "@crewhaus/control-service/agreement-view";
import { type SpecEdit, applySpecEdits } from "@crewhaus/spec-patch";
import { parseYamlOnly, specRev } from "@crewhaus/spec-patch/commit";
import { RECORD_MAX_BYTES, readRegularFile } from "@crewhaus/tool-safety/regular-file";
import { digestOf, readApprovalSnapshot } from "./session/store";

/** The rows as they were chosen, with the spec they were chosen for. */
export type ApprovalSnapshot = {
  readonly v: 1;
  readonly crs: string;
  readonly specRev: string;
  readonly rows: readonly { readonly id: AgreementRowId; readonly value: unknown }[];
};

/** What a decision records about a snapshot: ids and digests, never a setting's value. */
export type ApprovalRef = {
  readonly crs: string;
  readonly specRev: string;
  readonly rows: readonly AgreementRowId[];
  readonly rowsDigest: string;
  readonly bindingDigest: string;
};

/** The frozen text of the `pending` rows of `chosen`, for the spec `yaml`. */
export function approvalText(
  crs: string,
  yaml: string,
  pending: readonly AgreementRowId[],
  chosen: readonly AgreementRow[],
): string {
  const snapshot: ApprovalSnapshot = {
    v: 1,
    crs,
    specRev: specRev(yaml),
    rows: pending.map((id) => ({ id, value: chosen.find((r) => r.id === id)?.value ?? null })),
  };
  return approvalSnapshotText(snapshot);
}

/** The snapshot a text holds, or `undefined` when it is not one. */
export function parseApproval(text: string): ApprovalSnapshot | undefined {
  try {
    const s = JSON.parse(text) as Partial<ApprovalSnapshot>;
    return s?.v === 1 &&
      typeof s.crs === "string" &&
      typeof s.specRev === "string" &&
      Array.isArray(s.rows)
      ? (s as ApprovalSnapshot)
      : undefined;
  } catch {
    return undefined;
  }
}

/** What a decision about this frozen text records. The same text gives the same ids. */
export function approvalRefOf(text: string): ApprovalRef | undefined {
  const snapshot = parseApproval(text);
  if (snapshot === undefined) return undefined;
  const rows = snapshot.rows.map((r) => r.id);
  const rowsDigest = `sha256:${digestOf(text)}`;
  const { crs, specRev: rev } = snapshot;
  return {
    crs,
    specRev: rev,
    rows,
    rowsDigest,
    bindingDigest: `sha256:${digestOf(JSON.stringify(["agreement-approval", crs, rev, rows, rowsDigest]))}`,
  };
}

export type ApprovalRead =
  | { readonly state: "ready"; readonly edits: readonly SpecEdit[] }
  /** The spec already holds every approved row: the commit was made. */
  | { readonly state: "applied" }
  | { readonly state: "stale"; readonly reason: string }
  /** The frozen rows are there and cannot be read now: nothing is known to have changed. */
  | { readonly state: "unwritable"; readonly reason: string };

const CHANGED = "The harness's settings changed after this was sent.";

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * What approving would write to `yaml`, from the session's frozen rows. Stale when the
 * session is gone, its frozen rows are not the ones that were sent, or the spec moved.
 */
export function approvalEdits(
  root: string,
  ref: Pick<ApprovalRef, "crs" | "specRev" | "rowsDigest">,
  yaml: string,
): ApprovalRead {
  const frozen = readApprovalSnapshot(root, ref.crs);
  if (frozen.state === "absent") {
    return { state: "stale", reason: "The setup this came from is gone." };
  }
  if (frozen.state === "unreadable") {
    return { state: "unwritable", reason: "The settings that were sent cannot be read now." };
  }
  const { text } = frozen;
  const snapshot = parseApproval(text);
  if (snapshot === undefined || `sha256:${digestOf(text)}` !== ref.rowsDigest) {
    return { state: "stale", reason: "The settings that were sent have changed." };
  }
  let rows: AgreementRow[];
  try {
    rows = projectAgreement(yaml);
  } catch {
    // A spec that no longer parses is not the one that was sent.
    return { state: "stale", reason: CHANGED };
  }
  const values = Object.fromEntries(snapshot.rows.map((r) => [r.id, r.value]));
  if (
    snapshot.rows.every((r) =>
      same(rows.find((x) => x.id === r.id)?.value ?? null, r.value ?? null),
    )
  ) {
    return { state: "applied" };
  }
  if (specRev(yaml) !== ref.specRev) {
    return { state: "stale", reason: CHANGED };
  }
  // A row the safe spec does not show (a rule it left out) is written from the frozen row.
  const missing: AgreementRow[] = snapshot.rows
    .filter((r) => r.id.startsWith("as-written:") && !rows.some((x) => x.id === r.id))
    .map((r) => ({
      id: r.id,
      label: r.id.slice("as-written:".length),
      control: { kind: "fixed" },
      value: r.value,
      consequence: "",
      details: [],
      paths: [r.id.slice("as-written:".length)],
      owner: true,
    }));
  return { state: "ready", edits: agreementToEdits([...withValues(rows, values), ...missing]) };
}

/** The spec's file in a harness's folder. */
const SPEC_FILE = "crewhaus.yaml";

/**
 * {@link approvalEdits} against the spec in `harnessDir` as it is on disk now. The spec is
 * read as every view reads it: a regular file within the limit, and never waiting for one.
 */
export function approvalEditsFor(
  root: string,
  ref: Pick<ApprovalRef, "crs" | "specRev" | "rowsDigest">,
  harnessDir: string,
): ApprovalRead & { readonly yaml?: string } {
  const spec = readRegularFile(join(harnessDir, SPEC_FILE), RECORD_MAX_BYTES);
  if (spec.kind === "absent") return { state: "stale", reason: "The harness's spec is gone." };
  if (spec.kind === "unreadable") {
    return { state: "unwritable", reason: "The harness's spec cannot be read now." };
  }
  return { ...approvalEdits(root, ref, spec.text), yaml: spec.text };
}

/** What a setting is at one moment: its value, in plain words, and as the spec has it. */
type SettingWords = {
  readonly value: unknown;
  readonly consequence: string;
  readonly details: readonly string[];
};

/** One setting an owner is asked to approve: what it would be, and what it is now. */
export type ApprovalSetting = SettingWords & {
  readonly id: AgreementRowId;
  readonly label: string;
  /** The setting's value in the harness's present spec; `null` when it is not set. */
  readonly before: unknown;
  readonly beforeConsequence: string;
  readonly beforeDetails: readonly string[];
};

export type ApprovalSettings =
  | { readonly state: "ready"; readonly settings: readonly ApprovalSetting[] }
  /** Granting would write nothing: what was asked for, or the spec it was for, changed. */
  | { readonly state: "stale"; readonly reason: string }
  /** The settings cannot be read now, so nobody can be shown them. */
  | { readonly state: "unavailable"; readonly reason: string };

/** A row in words. A setting kept as written has none of its own to say it is not set. */
function wordsOf(id: AgreementRowId, row: AgreementRow | undefined): SettingWords {
  return row === undefined || (id.startsWith("as-written:") && row.value === null)
    ? { value: null, consequence: "Not set", details: [] }
    : { value: row.value, consequence: row.consequence, details: row.details };
}

/**
 * What an owner is asked to approve, in words: the rows frozen when the request was sent,
 * read back from the spec a grant would write, beside what each one is now. Ready only
 * while a grant would write exactly them.
 *
 * First consumers: Home's decision view and `crewhaus approvals`.
 */
export function approvalSettings(
  root: string,
  subject: Pick<ApprovalRef, "crs" | "specRev" | "rowsDigest"> & {
    readonly rows: readonly string[];
  },
  harnessDir: string,
): ApprovalSettings {
  const read = approvalEditsFor(root, subject, harnessDir);
  if (read.state === "unwritable") return { state: "unavailable", reason: read.reason };
  if (read.state === "stale" || read.yaml === undefined) {
    return { state: "stale", reason: read.state === "stale" ? read.reason : CHANGED };
  }
  let now: AgreementRow[];
  let then: AgreementRow[];
  try {
    now = projectAgreement(read.yaml);
    then =
      read.state === "applied"
        ? now
        : projectAgreement(applySpecEdits(read.yaml, read.edits, { parse: parseYamlOnly }).yaml);
  } catch {
    return { state: "unavailable", reason: "The settings that were sent cannot be shown." };
  }
  const settings = subject.rows.map((name): ApprovalSetting => {
    const id = name as AgreementRowId;
    const [after, before] = [then.find((r) => r.id === id), now.find((r) => r.id === id)];
    const was = wordsOf(id, before);
    return {
      id,
      label: (after ?? before)?.label ?? id,
      ...wordsOf(id, after),
      before: was.value,
      beforeConsequence: was.consequence,
      beforeDetails: was.details,
    };
  });
  return { state: "ready", settings };
}
