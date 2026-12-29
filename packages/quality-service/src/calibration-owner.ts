/**
 * Whether applying a judge calibration is the harness's owner's part.
 *
 * A calibration is filed under a spec's name and applied to every later run of that spec,
 * whatever checks file the run uses. So the question is about the spec, not about one file:
 * it is the owner's while a criterion is protected in the harness's checks file, in the file
 * the calibration reads, or in a baseline the spec is held to. What cannot be read counts as
 * protected.
 *
 * A read: nothing is written. Every file is read inside the harness, whole, as a regular
 * file and up to a limit.
 */
import { join } from "node:path";
import { CRITERION_ID_PATTERN, parseGradersConfig } from "@crewhaus/eval-grader";
import {
  BASELINES_FILENAME,
  BASELINE_KEY_V2_PREFIX,
  BASELINE_MOVES_FILENAME,
  type BaselineEntry,
  type BaselinesFile,
  DEFAULT_EVALS_DIR,
  INDEX_FILENAME,
  baselineKey,
  clearedPinOf,
  parseBaselines,
  parseRunIndex,
  readBaselineMoves,
  recordedLineages,
} from "@crewhaus/eval-report";
import { FALLBACK_CALIBRATION_KEY } from "@crewhaus/eval-runner";
import { openForReadSync } from "@crewhaus/tool-safety/fs";

/** The harness's own checks file, as every head names it. */
const GRADERS_FILE = "eval/graders.yaml";

/** The most of a checks file that is read; a longer one counts as unreadable. */
const MAX_GRADERS_BYTES = 8 * 1024 * 1024;

/** The most of the pins file, and of the run index, that is read; a longer one counts as unreadable. */
const MAX_HISTORY_BYTES = 64 * 1024 * 1024;

/**
 * How many baselines without a live pin are looked up. Each lookup reads the record of moves
 * again, so a longer list is not walked: what it protects counts as not known.
 */
const MAX_HELD_LINEAGES = 50;

/** A checks file as its reader has it: its whole text, or that it cannot be read. */
export type GradersRead = { readonly text: string } | "unreadable";

export type CalibrationTarget = {
  readonly harnessDir: string;
  /**
   * The spec's name the calibration is filed under, `undefined` when the spec has none that
   * can be read. Such a calibration is filed under the key every spec without one of its own
   * is judged by ({@link FALLBACK_CALIBRATION_KEY}), and so is one of a spec that is called
   * like that key: then every baseline counts.
   */
  readonly specName: string | undefined;
  /** The checks file the calibration takes its judge from, when it names one. */
  readonly graders?: GradersRead;
};

/** One file inside the harness, whole, never through a link at its name. */
function readWhole(root: string, rel: string, maxBytes: number): GradersRead | undefined {
  const read = openForReadSync(root, rel, { maxBytes, followLeafSymlink: false });
  if (read.ok) return read.truncated ? "unreadable" : { text: read.text };
  return read.code === "not-found" ? undefined : "unreadable";
}

/** Why a checks file makes the calibration the owner's. */
function protectedInGraders(read: GradersRead | undefined, file: string): string | undefined {
  if (read === undefined) return undefined;
  if (read === "unreadable") return `${file} cannot be read`;
  try {
    const { criteria } = parseGradersConfig(read.text).config;
    const found = criteria?.find((c) => c.protected === true);
    return found !== undefined ? `criterion ${found.id} in ${file} is protected` : undefined;
  } catch {
    return `${file} cannot be read as a checks file`;
  }
}

/**
 * Whether a baseline's key may be one of this spec's: its own lineage, or one arm's. A name
 * and a dataset may both hold the separator, so one key can fit more than one spec: it
 * counts for each of them.
 */
const isKeyOf = (specName: string, key: string): boolean => {
  const own = baselineKey(specName, "");
  return key.startsWith(own) || key.startsWith(`${BASELINE_KEY_V2_PREFIX}${own}`);
};

/** The pins file as a map of pins, `undefined` when it is there and is none. */
function pinsOf(evalsDir: string): BaselinesFile | undefined {
  const read = readWhole(evalsDir, BASELINES_FILENAME, MAX_HISTORY_BYTES);
  if (read === undefined) return {};
  const pins = read === "unreadable" ? undefined : parseBaselines(read.text);
  if (pins === undefined) return undefined;
  const isPin = (pin: Partial<BaselineEntry> | null): boolean =>
    typeof pin === "object" &&
    pin !== null &&
    typeof pin.specName === "string" &&
    (pin.protectedCriteria === undefined || Array.isArray(pin.protectedCriteria));
  return Object.values(pins).every(isPin) ? pins : undefined;
}

/** `criterion <id>`, or only that there is one when what is recorded is no criterion's id. */
function criterionNamed(id: unknown): string {
  return typeof id === "string" && CRITERION_ID_PATTERN.test(id)
    ? `criterion ${id}`
    : "a criterion";
}

/** Why a baseline this spec is held to makes the calibration the owner's. */
function protectedInBaselines(evalsDir: string, specName: string | undefined): string | undefined {
  const pinsFile = `${DEFAULT_EVALS_DIR.replaceAll("\\", "/")}/${BASELINES_FILENAME}`;
  const pins = pinsOf(evalsDir);
  if (pins === undefined) return `${pinsFile} cannot be read`;
  const everyone = specName === undefined || specName === FALLBACK_CALIBRATION_KEY;
  const ours = (key: string, name?: string): boolean =>
    everyone || name === specName || isKeyOf(specName, key);
  for (const [key, pin] of Object.entries(pins)) {
    const [first] = pin.protectedCriteria ?? [];
    if (first !== undefined && ours(key, pin.specName)) {
      return `${criterionNamed(first.id)} is protected in a baseline of this spec`;
    }
  }
  const moves = readBaselineMoves(evalsDir);
  if (moves.unreadable !== undefined || moves.olderLeftOut || moves.skipped > 0) {
    return `${BASELINE_MOVES_FILENAME} cannot be read whole`;
  }
  // A baseline that lost its pin still holds the spec: taking a pin away hands its bar to nobody.
  const held = recordedLineages(evalsDir).filter((key) => !Object.hasOwn(pins, key) && ours(key));
  const untold = "what a baseline of this spec protected cannot be read";
  if (held.length === 0) return undefined;
  // The index is read once for all of them.
  const index = readWhole(evalsDir, INDEX_FILENAME, MAX_HISTORY_BYTES);
  if (held.length > MAX_HELD_LINEAGES || index === "unreadable") return untold;
  const runs = parseRunIndex(index?.text ?? "");
  for (const key of held) {
    const was = clearedPinOf(evalsDir, key, runs);
    if (was.state === "unknown") return untold;
    const [first] = was.state === "cleared" ? (was.pin.protectedCriteria ?? []) : [];
    if (first !== undefined) {
      return `${criterionNamed(first.id)} is protected in a baseline this spec is still held to`;
    }
  }
  return undefined;
}

/**
 * Why applying a judge calibration here needs the harness's owner, in words, or `undefined`
 * when it does not. The words name a criterion or a file at most, never what a file holds.
 *
 * First consumers: Home's calibration route and `crewhaus judge calibrate --apply`.
 */
export function calibrationNeedsOwner(target: CalibrationTarget): string | undefined {
  const { harnessDir, specName, graders } = target;
  return (
    protectedInGraders(readWhole(harnessDir, GRADERS_FILE, MAX_GRADERS_BYTES), GRADERS_FILE) ??
    protectedInGraders(graders, "the graders file it reads") ??
    protectedInBaselines(join(harnessDir, DEFAULT_EVALS_DIR), specName)
  );
}
