/**
 * The candidate spec of `crewhaus changes propose --from opt_<id>`.
 *
 * A proposal from an optimize run applies only patches the optimizer may make, from an
 * optimize run directory whose report names that run, this spec and its target:
 *
 * - `.crewhaus/optimize/<id>/report.json` is a contained regular file (no link at the
 *   leaf, capped) whose `runId` is `<id>`, whose `target` is the current spec's target,
 *   and whose `specPath` is an absolute path that resolves (realpath) to the same file
 *   as the spec being proposed;
 * - its patches (`patches.json`, else `patch.json`) are read the same way, and each one
 *   passes `validatePatch` (the target's `OPTIMIZABLE_PATHS`, the refused leaves, the
 *   target match) against the spec as the earlier patches left it, before it is applied.
 *   `validatePatch` is the boundary: only a patch it admits is applied.
 *
 * Any refusal throws a one-line `Error` and no patch is applied, so the caller files
 * nothing.
 */
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { parseSpec } from "@crewhaus/spec";
import { type SpecPatch, applySpecPatch, validatePatch } from "@crewhaus/spec-patch";
import { openForReadSync } from "@crewhaus/tool-safety/fs";

/** The largest optimize `report.json` read. */
export const OPTIMIZE_REPORT_MAX_BYTES = 1024 * 1024;
/** The largest optimize patch file read. */
export const OPTIMIZE_PATCHES_MAX_BYTES = 8 * 1024 * 1024;

/** An optimize run id as `crewhaus optimize` mints it. */
export const OPTIMIZE_RUN_ID = /^opt_[0-9a-f]+$/;

type Read = { readonly kind: "text"; readonly text: string } | { readonly kind: "absent" };

function readRunFile(root: string, rel: string, maxBytes: number, label: string): Read {
  const read = openForReadSync(root, rel, { maxBytes, followLeafSymlink: false });
  if (!read.ok) {
    if (read.code === "not-found") return { kind: "absent" };
    throw new Error(`${label}: ${read.reason}`);
  }
  if (read.truncated) throw new Error(`${label}: ${rel} is larger than ${maxBytes} bytes`);
  return { kind: "text", text: read.text };
}

function parseJson(text: string, what: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${label}: ${what} is not JSON`);
  }
}

/**
 * Whether `recorded` is an absolute path that names the same file as `spec`: first by an
 * exact lexical match with the spec's path or its real path, then by resolving both. A
 * value that starts with two slashes or two backslashes (a network share or a device
 * namespace) is refused before anything resolves it.
 */
export function namesSpec(recorded: unknown, spec: string): boolean {
  if (typeof recorded !== "string") return false;
  if (/^[\\/]{2}/.test(recorded)) return false;
  if (!isAbsolute(recorded)) return false;
  const given = resolve(recorded);
  if (given === resolve(spec)) return true;
  let real: string;
  try {
    real = realpathSync.native(spec);
  } catch {
    return false;
  }
  if (given === real) return true;
  try {
    return realpathSync.native(recorded) === real;
  } catch {
    return false;
  }
}

/**
 * The spec at `specRel` (relative to `harnessDir`) with the patches of optimize run
 * `runId` applied, in order. Throws unless the run directory's report names that run,
 * this spec (its `specPath` resolves to the same file) and the spec's target, and unless
 * every patch passes `validatePatch`, so only patches the optimizer may make are applied.
 */
export function readOptimizeCandidate(
  harnessDir: string,
  runId: string,
  specRel: string,
  label = "changes propose",
): string {
  const notRecorded = `${label}: no optimize run ${runId} recorded under .crewhaus/optimize`;
  if (!OPTIMIZE_RUN_ID.test(runId)) throw new Error(notRecorded);
  const root = join(harnessDir, ".crewhaus", "optimize");
  const specFile = join(harnessDir, specRel);
  const yaml = readFileSync(specFile, "utf8");
  const target = parseSpec(yaml).target;

  const report = readRunFile(
    root,
    join(runId, "report.json"),
    OPTIMIZE_REPORT_MAX_BYTES,
    notRecorded,
  );
  if (report.kind === "absent") throw new Error(notRecorded);
  const fields = parseJson(report.text, "its report.json", notRecorded);
  if (
    fields === null ||
    typeof fields !== "object" ||
    (fields as { runId?: unknown }).runId !== runId ||
    (fields as { target?: unknown }).target !== target ||
    !namesSpec((fields as { specPath?: unknown }).specPath, specFile)
  ) {
    throw new Error(notRecorded);
  }

  let patches: unknown[];
  const list = readRunFile(
    root,
    join(runId, "patches.json"),
    OPTIMIZE_PATCHES_MAX_BYTES,
    notRecorded,
  );
  if (list.kind === "text") {
    const parsed = parseJson(list.text, "its patches.json", notRecorded);
    if (!Array.isArray(parsed)) throw new Error(`${label}: its patches.json is not a list`);
    patches = parsed;
  } else {
    const one = readRunFile(
      root,
      join(runId, "patch.json"),
      OPTIMIZE_PATCHES_MAX_BYTES,
      notRecorded,
    );
    if (one.kind === "absent") throw new Error(`${label}: optimize run ${runId} holds no patch`);
    patches = [parseJson(one.text, "its patch.json", notRecorded)];
  }
  if (patches.length === 0) throw new Error(`${label}: optimize run ${runId} holds no patch`);

  let accumulated = yaml;
  for (const [i, patch] of patches.entries()) {
    try {
      validatePatch(parseSpec(accumulated), patch as SpecPatch);
    } catch (err) {
      throw new Error(
        `${label}: patch ${i + 1} is not one the optimizer may make: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    accumulated = applySpecPatch(accumulated, patch as SpecPatch).yaml;
  }
  return accumulated;
}
