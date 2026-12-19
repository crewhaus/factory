/**
 * The rows a creator chose and only an owner may grant, frozen when they were sent.
 *
 * What the owner approves is this text and nothing else: its digest goes on the decision, and
 * approving compares both the digest and the spec's revision before anything is written, so a
 * session or a spec that changed since is refused as stale.
 */
import type { SpecEdit } from "@crewhaus/spec-patch";
import { specRev } from "@crewhaus/spec-patch/commit";
import {
  type AgreementRow,
  type AgreementRowId,
  agreementToEdits,
  projectAgreement,
  withValues,
} from "./agreement";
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
  return `${JSON.stringify(snapshot, null, 2)}\n`;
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
  | { readonly state: "stale"; readonly reason: string };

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
  const text = readApprovalSnapshot(root, ref.crs);
  if (text === undefined) {
    return { state: "stale", reason: "The setup this came from is gone." };
  }
  const snapshot = parseApproval(text);
  if (snapshot === undefined || `sha256:${digestOf(text)}` !== ref.rowsDigest) {
    return { state: "stale", reason: "The settings that were sent have changed." };
  }
  const rows = projectAgreement(yaml);
  const values = Object.fromEntries(snapshot.rows.map((r) => [r.id, r.value]));
  if (
    snapshot.rows.every((r) =>
      same(rows.find((x) => x.id === r.id)?.value ?? null, r.value ?? null),
    )
  ) {
    return { state: "applied" };
  }
  if (specRev(yaml) !== ref.specRev) {
    return { state: "stale", reason: "The harness's settings changed after this was sent." };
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
