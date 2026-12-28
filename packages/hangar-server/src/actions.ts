/**
 * The two M2 action faces that write harness state through a sanctioned
 * store rather than a hand-rolled file edit.
 *
 * SESSION PIN → `.crewhaus/retention.json`. The pin list is the ONE thing
 * that stops both enforcement paths (`crewhaus retention sweep` and the
 * daemon shapes' boot janitor) from deleting a transcript, so a manager that
 * wrote it carelessly would delete an operator's evidence. Two rules:
 *
 *   1. **Validate before writing.** `loadRetentionConfig` is the parser both
 *      enforcers use; if it refuses the current file, this refuses too. A
 *      malformed policy must not be silently replaced with a well-formed one
 *      that says something different.
 *   2. **Preserve unknown keys.** The file is shared with packages this one
 *      does not know about; a rewrite that dropped `auditWindows` would
 *      quietly re-arm deletion during a compliance hold.
 *
 * BASELINE RE-PIN → `@crewhaus/eval-report`'s `pinRun`. The baseline
 * key is `(specName, datasetName)` BY DESIGN — that is what keeps a spec
 * edit gated against the same measurement — so the run being pinned supplies
 * both, and a run that is not in this harness's index cannot be pinned.
 */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { loadRetentionConfig } from "@crewhaus/data-retention-engine";
import { type BaselineEntry, ReportError, pinRun } from "@crewhaus/eval-report";
import { namedFromInside } from "@crewhaus/harness-supervisor";
import { replaceFile } from "@crewhaus/tool-safety/regular-file";
import { SESSION_ID_RE } from "./constants";
import { readEvalIndex, readPinnedBaselines } from "./eval-files";
import { readTextCapped } from "./jsonl";
import { resolveInside } from "./safety";

/** The most of `retention.json` a pin reads. */
const RETENTION_MAX_BYTES = 1024 * 1024;

// ---------------------------------------------------------------------------
// Session pinning
// ---------------------------------------------------------------------------

export type PinSessionResult =
  | {
      readonly outcome: "ok";
      readonly pinned: boolean;
      readonly pins: readonly string[];
      readonly changed: boolean;
    }
  | { readonly outcome: "rejected"; readonly reason: string };

/**
 * Add or remove one session id from `.crewhaus/retention.json`'s `pins`.
 * Written atomically (tmp + rename in the same directory) so an enforcer
 * reading concurrently never sees a half-file.
 */
export async function pinSession(args: {
  readonly harnessDir: string;
  readonly sessionId: string;
  readonly pinned: boolean;
  readonly now?: () => number;
}): Promise<PinSessionResult> {
  if (!SESSION_ID_RE.test(args.sessionId)) {
    return { outcome: "rejected", reason: "invalid session id — expected sess_<16 hex>" };
  }
  const path = resolveInside(args.harnessDir, [".crewhaus", "retention.json"]);
  if (path === undefined) {
    return { outcome: "rejected", reason: "retention.json escapes the harness dir" };
  }
  // Only a regular file (or none) is read or replaced: a named pipe there is never opened.
  let kind: "none" | "file" | "other" = "none";
  try {
    kind = lstatSync(path).isFile() ? "file" : "other";
  } catch {
    kind = "none";
  }
  if (kind === "other") {
    return { outcome: "rejected", reason: ".crewhaus/retention.json is not a regular file" };
  }
  // Parse-check with the enforcers' own loader FIRST: a policy this server
  // cannot read is a policy it must not replace.
  try {
    await loadRetentionConfig(args.harnessDir, args.now ?? (() => Date.now()));
  } catch (err) {
    return {
      outcome: "rejected",
      reason: `.crewhaus/retention.json is malformed — fix it before pinning (${namedFromInside(
        args.harnessDir,
        err instanceof Error ? err.message : String(err),
      )})`,
    };
  }

  let existing: Record<string, unknown> = {};
  if (kind === "file") {
    const { text, truncated } = readTextCapped(path, RETENTION_MAX_BYTES);
    if (truncated) {
      return { outcome: "rejected", reason: ".crewhaus/retention.json is larger than Home reads" };
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      // loadRetentionConfig already accepted the file, so this cannot
      // normally happen; treat it as an empty policy rather than crash.
      existing = {};
    }
  }
  const current = Array.isArray(existing["pins"])
    ? (existing["pins"] as unknown[]).filter((p): p is string => typeof p === "string")
    : [];
  const set = new Set(current);
  const had = set.has(args.sessionId);
  if (args.pinned) set.add(args.sessionId);
  else set.delete(args.sessionId);
  const pins = [...set].sort();
  const changed = had !== args.pinned;

  // Unknown keys ride through untouched — this file is shared.
  const next = { version: 1, ...existing, pins };
  replaceFile(path, `${JSON.stringify(next, null, 2)}\n`);
  return { outcome: "ok", pinned: args.pinned, pins, changed };
}

/** The pinned session ids currently recorded, for the sessions view. */
export function readPins(harnessDir: string): string[] {
  const path = resolveInside(harnessDir, [".crewhaus", "retention.json"]);
  if (path === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(readTextCapped(path, RETENTION_MAX_BYTES).text);
    if (typeof parsed !== "object" || parsed === null) return [];
    const pins = (parsed as Record<string, unknown>)["pins"];
    if (!Array.isArray(pins)) return [];
    return pins.filter((p): p is string => typeof p === "string" && SESSION_ID_RE.test(p));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Eval baseline re-pin
// ---------------------------------------------------------------------------

export type PinBaselineResult =
  | { readonly outcome: "ok"; readonly baseline: BaselineEntry }
  | { readonly outcome: "rejected"; readonly reason: string }
  /** The pin changes a protected criterion: the owner confirms with the spec's name. */
  | { readonly outcome: "needs_owner"; readonly reason: string; readonly confirmName: string }
  /** The pin changes a protected criterion, and the caller may not make that change. */
  | { readonly outcome: "forbidden"; readonly reason: string };

/**
 * Whether the request's caller may re-anchor over a protected criterion on this
 * harness, and who they are, for the pin's record.
 */
export type PinBaselineAuthorizer = () =>
  | { readonly allow: true; readonly principal?: string }
  | { readonly allow: false };

/**
 * Re-pin the eval baseline to an existing run of THIS harness. The entry is
 * copied from the run index — never assembled from the request — so the
 * pinned `(specName, datasetName)` key and the dataset hash are exactly the
 * ones the run was measured under.
 *
 * A pin that changes a protected criterion the replaced pin was measured with
 * (its digest moved, or it is gone or unprotected, as the run index records
 * them) is the owner's. `authorize` is asked first, and only for such a pin: a caller
 * it does not allow is refused (`forbidden`) and nothing is written, whatever
 * the request carries. An allowed caller is asked (`needs_owner`) for the typed
 * confirmation, the run's spec name, which only confirms the change; the pin is
 * then marked `protectedChange`, naming the principal `authorize` gave as `by`.
 */
export function pinBaseline(args: {
  readonly harnessDir: string;
  readonly runId: string;
  readonly nowIso: string;
  /** The typed confirmation for a pin that changes a protected criterion. */
  readonly confirmName?: string;
  /** Whether the caller may make a pin that changes a protected criterion. */
  readonly authorize: PinBaselineAuthorizer;
  /**
   * Whether a person is asking (`isPerson`). Only a person's pin replaces a pin an agent's
   * tool cleared; any other caller pins there only a run measured like the cleared one.
   */
  readonly person: boolean;
}): PinBaselineResult {
  const evalsDir = resolveInside(args.harnessDir, [".crewhaus", "evals"]);
  if (evalsDir === undefined) {
    return { outcome: "rejected", reason: "the evals dir escapes the harness dir" };
  }
  let index: ReturnType<typeof readEvalIndex>;
  try {
    index = readEvalIndex(evalsDir);
  } catch (err) {
    return {
      outcome: "rejected",
      reason: `eval history unreadable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  // Later lines win, so scan from the end for the newest record of this run.
  const run = [...index].reverse().find((r) => r.runId === args.runId);
  if (run === undefined) {
    return {
      outcome: "rejected",
      reason: `run ${args.runId} is not in this harness's eval index — only a recorded run can be a baseline`,
    };
  }
  let pinned: ReturnType<typeof pinRun>;
  let forbidden = false;
  const forbiddenReason =
    "re-anchoring over a protected criterion needs the security edit permission on this harness";
  try {
    const specName = run.specName;
    pinned = pinRun(run, args.nowIso, evalsDir, {
      cmd: "hangar",
      clearedPin: args.person ? "replace" : "hold",
      // A run that drops a protected criterion's case, or measures one differently,
      // is the owner's to pin, as a moved digest is.
      protectedChanges: "from-results",
      ownerCheck: () => {
        // The permission decides; the typed name only confirms.
        const verdict = args.authorize();
        if (!verdict.allow) {
          forbidden = true;
          return { ok: false, reason: forbiddenReason };
        }
        if (args.confirmName !== specName) {
          return { ok: false, reason: `confirm with the spec's name, "${specName}"` };
        }
        return verdict.principal !== undefined
          ? { ok: true, principal: verdict.principal }
          : { ok: true };
      },
    });
  } catch (err) {
    // eval-report refuses a pin file that is a link, a FIFO or not a JSON
    // object, by name and reason: that is the operator's answer (a 409), not
    // a server fault (a 500 whose reason only reached the server log).
    if (err instanceof ReportError) return { outcome: "rejected", reason: err.message };
    throw err;
  }
  if (forbidden) return { outcome: "forbidden", reason: forbiddenReason };
  if (!pinned.ok) {
    return pinned.refusal.code === "protected"
      ? { outcome: "needs_owner", reason: pinned.refusal.reason, confirmName: run.specName }
      : { outcome: "rejected", reason: pinned.refusal.reason };
  }
  return { outcome: "ok", baseline: pinned.pin };
}

/** The currently pinned baselines, for the effect check after a re-pin. */
export function currentBaselines(harnessDir: string): Record<string, BaselineEntry> {
  try {
    return readPinnedBaselines(join(harnessDir, ".crewhaus", "evals"));
  } catch {
    return {};
  }
}
