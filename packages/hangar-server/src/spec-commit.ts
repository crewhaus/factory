/**
 * The one guarded way this package changes a harness's spec, for a caller with no request: a
 * terminal, and the versioned API. Each meets every rule the editor does: the revision a
 * change was made from, no hidden value's placeholder written back, typed names, security
 * and spending changes only with the authority the caller brings, and a spec that may only
 * be read.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DRAFT_ID_RE, readSpecDraft, specStateDir } from "@crewhaus/spec-patch/commit";

export { harnessPathOf } from "./harness-paths";
export { HttpError } from "./http";
export {
  SPEC_SECURITY_PERMISSION,
  type SpecWriteContext,
  UNREADABLE_SPEC_REFUSAL,
  commitSpecBatch,
  commitSpecText,
  placeholderIssues,
  readSpecFile,
  specDraftView,
} from "./spec-edit";

/** A change that was not written, kept beside the spec: what it is, never its text. */
export type SpecDraftRow = {
  readonly id: string;
  readonly at: string | null;
  readonly writer: string | null;
  readonly baseRev: string | null;
};

/** The newest `limit` drafts kept beside the spec at `specPath`, and how many there are. */
export function specDraftRows(
  specPath: string,
  limit: number,
): { readonly rows: readonly SpecDraftRow[]; readonly total: number } {
  let names: string[] = [];
  try {
    names = readdirSync(join(specStateDir(specPath), "drafts"));
  } catch {
    // No draft was ever kept.
  }
  const ids = names
    .map((name) => name.replace(/\.json$/, ""))
    .filter((id) => DRAFT_ID_RE.test(id))
    .sort()
    .reverse();
  const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
  const rows = ids.slice(0, limit).flatMap((id) => {
    const draft = readSpecDraft(specPath, id);
    return draft === undefined
      ? []
      : [{ id, at: text(draft.at), writer: text(draft.writer), baseRev: text(draft.baseRev) }];
  });
  return { rows, total: ids.length };
}
