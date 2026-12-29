/**
 * One example added to a harness's own (`eval/dataset.jsonl`): what a rehearsal was asked, with
 * what a person says it should have answered. The line goes at the end of the file, and every
 * line that is there keeps its bytes. What the rehearsal was asked is read whole: a job that was
 * masked when it was kept, or that changed since, is never written as if it were the person's.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { type RehearsalRow, readRehearsalEvidence } from "@crewhaus/control-records";
import { appendContained, openForReadSync } from "@crewhaus/tool-safety/fs";
import { V1Error } from "./errors";

const EXAMPLES = "eval/dataset.jsonl";
/** The largest file of examples a line is added to: it is read whole first. */
const EXAMPLES_MAX_BYTES = 16 * 1024 * 1024;
const BY_HAND = "Add it to eval/dataset.jsonl by hand.";

const sha256 = (text: string): string =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`;

const refused = (reason: string, message: string, status = 409): V1Error =>
  new V1Error({
    status,
    code: status === 503 ? "unavailable" : "conflict",
    reason,
    message,
  });

type Example = { readonly id: string; readonly input?: unknown };

/** The harness's examples as they are, or why they cannot be read whole. */
function examplesOf(dir: string): { readonly text: string; readonly rows: readonly Example[] } {
  const read = openForReadSync(dir, EXAMPLES, {
    maxBytes: EXAMPLES_MAX_BYTES,
    followLeafSymlink: false,
  });
  if (!read.ok) {
    if (read.code === "not-found") return { text: "", rows: [] };
    throw refused("examples_unreadable", `The examples can't be read now. ${BY_HAND}`, 503);
  }
  if (read.truncated) {
    throw refused("examples_too_large", `The file of examples is too large to add to. ${BY_HAND}`);
  }
  const rows = read.text.split("\n").flatMap((line) => {
    try {
      const row = JSON.parse(line) as Example | null;
      return typeof row?.id === "string" ? [row] : [];
    } catch {
      return [];
    }
  });
  return { text: read.text, rows };
}

/** What a rehearsal was asked, in full, or a refusal that says why it is not known. */
function askedIn(dir: string, row: RehearsalRow, examples: readonly Example[]): string {
  const { kind, ref, inputDigest } = row.input;
  if (kind === "case") {
    const asked = examples.find((example) => example.id === ref)?.input;
    if (typeof asked === "string" && sha256(asked) === inputDigest) return asked;
    throw refused("example_changed", `That example was changed since it was rehearsed. ${BY_HAND}`);
  }
  const job = readRehearsalEvidence(dir, row.id).result?.["job"] as
    | { readonly text?: unknown; readonly whole?: unknown }
    | undefined;
  if (job?.whole === true && typeof job.text === "string") return job.text;
  throw refused("job_not_kept", `What it was asked is not kept in full. ${BY_HAND}`);
}

/** The example's id: the rehearsal's own end, so one rehearsal is corrected once. */
export const correctionId = (rh: string): string => `corrected_${rh.slice(-8)}`;

/**
 * Add the corrected answer to a rehearsal's job as one example, and answer its id. Refused in
 * words, with nothing written, when the job is not known in full or was corrected already. The
 * line names the command that wrote it (`cmd`), which is how a lost answer is looked up.
 */
export function addCorrection(
  dir: string,
  row: RehearsalRow,
  expected: string,
  cmd: string,
): string {
  const { text, rows } = examplesOf(dir);
  const id = correctionId(row.id);
  if (rows.some((example) => example.id === id)) {
    throw refused(
      "already_corrected",
      `This rehearsal was corrected already, as ${id}. Change that line of eval/dataset.jsonl.`,
    );
  }
  const example = {
    id,
    input: askedIn(dir, row, rows),
    expected_output: expected,
    metadata: { tags: ["rehearsal", "corrected"], cmd },
  };
  const own = text === "" || text.endsWith("\n") ? "" : "\n";
  const wrote = appendContained(dir, join(EXAMPLES), `${own}${JSON.stringify(example)}\n`, {
    mode: 0o644,
  });
  if (!wrote.ok) {
    throw refused("not_written", "The example could not be written. Check the disk.", 503);
  }
  return id;
}
