import { closeSync, existsSync, openSync, statSync } from "node:fs";
/**
 * How Home reads a harness's eval history and pinned baselines: each file contained to
 * the evals directory on its own (links resolved), read only when it is a regular file,
 * and opened without waiting, so a named pipe, a device or a directory there is
 * answered as unreadable at once. The index is read from its end (the newest rows are the ones a view
 * and a pin need), whole lines only.
 */
import {
  BASELINES_FILENAME,
  type BaselinesFile,
  INDEX_FILENAME,
  ReportError,
  type RunIndexEntry,
  latestRunIndexEntries,
  parseBaselines,
  parseRunIndex,
} from "@crewhaus/eval-report";
import { READ_FLAGS, readTextCapped, readTextTail } from "./jsonl";
import { resolveContained } from "./safety";

/** The most of an eval index a read folds (its newest lines). */
export const EVAL_INDEX_TAIL_BYTES = 32 * 1024 * 1024;
/** The most of a `baselines.json` a read takes; past it the file is not read. */
export const BASELINES_MAX_BYTES = 16 * 1024 * 1024;

/**
 * The text of a file under `evalsDir`: `undefined` when there is none; at most `maxBytes`
 * from its end (`tail`) or its head. A file that is there but is not a regular file, or
 * cannot be opened, throws {@link ReportError} naming it, at once: the open never waits.
 */
function readEvalFile(
  evalsDir: string,
  name: string,
  maxBytes: number,
  from: "head" | "tail",
): { text: string; truncated: boolean } | undefined {
  const path = resolveContained(evalsDir, name);
  if (path === undefined) {
    // No evals directory yet: no file either.
    if (!existsSync(evalsDir)) return undefined;
    throw new ReportError(`${name} is outside the evals directory`);
  }
  let regular: boolean;
  try {
    regular = statSync(path).isFile();
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return undefined;
    throw new ReportError(`${name} is not readable`);
  }
  if (!regular) throw new ReportError(`${name} is not a regular file`);
  try {
    // Opened without waiting: proven readable here, read below by the shared readers.
    closeSync(openSync(path, READ_FLAGS));
  } catch {
    throw new ReportError(`${name} is not readable`);
  }
  return from === "tail" ? readTextTail(path, maxBytes) : readTextCapped(path, maxBytes);
}

/** The index's rows, and whether its last line, the newest run, is no whole row (`torn`). */
export type EvalIndexRead = { readonly rows: RunIndexEntry[]; readonly torn: boolean };

/**
 * The index's rows, newest lines kept when it is larger than a read takes. None when there is
 * no index; one that cannot be read, or whose text holds no row at all, throws
 * {@link ReportError}. A torn line is passed over, and told of when it is the last one.
 */
export function readEvalIndexWhole(evalsDir: string): EvalIndexRead {
  const read = readEvalFile(evalsDir, INDEX_FILENAME, EVAL_INDEX_TAIL_BYTES, "tail");
  const text = read?.text.trim() ?? "";
  if (text === "") return { rows: [], torn: false };
  const rows = parseRunIndex(text);
  if (rows.length === 0) throw new ReportError(`${INDEX_FILENAME} holds no run`);
  return { rows, torn: parseRunIndex(text.slice(text.lastIndexOf("\n") + 1)).length === 0 };
}

/** {@link readEvalIndexWhole}'s rows, for a view of every run that can be read. */
export function readEvalIndex(evalsDir: string): RunIndexEntry[] {
  return readEvalIndexWhole(evalsDir).rows;
}

/** {@link readEvalIndex} with each run's newest row only. */
export function readEvalIndexLatest(evalsDir: string): RunIndexEntry[] {
  return latestRunIndexEntries(readEvalIndex(evalsDir));
}

/**
 * The pinned baselines. `{}` when there is no file; one that is not a regular file, is
 * past the cap or is not a JSON object throws {@link ReportError} (a view says it is
 * unreadable; it is never parsed torn, and never waited on).
 */
export function readPinnedBaselines(evalsDir: string): BaselinesFile {
  const read = readEvalFile(evalsDir, BASELINES_FILENAME, BASELINES_MAX_BYTES, "head");
  if (read === undefined) return {};
  if (read.truncated) throw new ReportError(`${BASELINES_FILENAME} is larger than Home reads`);
  const parsed = parseBaselines(read.text);
  if (parsed === undefined) throw new ReportError(`${BASELINES_FILENAME} is not a JSON object`);
  return parsed;
}
