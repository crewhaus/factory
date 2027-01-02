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
import { runEntryOf } from "./v1/quality-fields";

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

/**
 * The index's rows as they are written, newest lines kept when it is larger than a read
 * takes. `[]` when there is no index; one that cannot be read throws {@link ReportError}.
 * For a write that decides by them; a read answers from {@link readRunEntries}.
 */
export function readEvalIndex(evalsDir: string): RunIndexEntry[] {
  const read = readEvalFile(evalsDir, INDEX_FILENAME, EVAL_INDEX_TAIL_BYTES, "tail");
  return read === undefined ? [] : parseRunIndex(read.text);
}

/** The index's rows that are runs, each field checked ({@link runEntryOf}): what a read draws on. */
export function readRunEntries(evalsDir: string): RunIndexEntry[] {
  return readEvalIndex(evalsDir).flatMap((line) => runEntryOf(line) ?? []);
}

/**
 * {@link readRunEntries} with each run's newest row only. A line that is no run is skipped
 * before the others are collapsed, so a run's last good line stands for it in every read.
 */
export function readEvalIndexLatest(evalsDir: string): RunIndexEntry[] {
  return latestRunIndexEntries(readRunEntries(evalsDir));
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
  if (read.text === "") return {};
  const parsed = parseBaselines(read.text);
  if (parsed === undefined) throw new ReportError(`${BASELINES_FILENAME} is not a JSON object`);
  return parsed;
}
