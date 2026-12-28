/**
 * The baseline pin: show it, move it, clear it.
 *
 * Everything about WHERE a pin lives is `@crewhaus/eval-report`'s:
 * `baselineKeyFor` spells the key, `lineageOfEntry` derives a run's lineage,
 * `resolveBaseline` is the one reader every consumer shares, and `setBaseline`
 * is the writer. None of that is re-spelled here, because a second spelling of
 * the key is a pin the gate will not find.
 *
 * What is here is the decision procedure around it, and one rule of it matters
 * more than the rest: THE LINEAGE COMES FROM THE RUN, NOT FROM THE REQUEST.
 * Baselines key on (spec, dataset) and, since 0.6.0, on the arm — so a write
 * keyed off caller-supplied strings can drop one arm's run onto another arm's
 * key and silently clobber a sibling's pin. The requested lineage is therefore
 * checked against the run's own and a mismatch is refused, not reconciled.
 *
 * The second rule holds on every pin path: a run that did not measure the spec
 * is never pinned. That is a budget-aborted PARTIAL run (its unexecuted samples
 * were recorded as failures), one in which every case errored, and one with no
 * verdict at all. `@crewhaus/eval-report`'s `pinRefusal` owns the rule, and this
 * plan and its commit both go through it.
 *
 * The tool moves a pin only onto a run measured like it, and never over a protected
 * criterion: a run that changes one (its digest, how it is measured, or a case inside
 * its scope, read from both runs' results) is refused, and so is a clear of a pin that
 * lists one. What this tool cleared stays the baseline of a run that judges itself, until
 * a run passes against it, this tool sets a run measured the same way, or a person sets a
 * new one (`@crewhaus/eval-report`'s `clearedPinOf`, which the plan, the commit and every
 * other pin path share): a later `set` is refused unless its run is measured like the
 * cleared one. A set and a clear change only the pin the plan saw: with another there when
 * they are written, nothing is. Each move and clear is recorded first, in
 * `baseline-moves.jsonl`, with the run and session it came from and its reason, and then
 * how it ended; a receipt is written afterwards for each one that landed.
 */
import * as path from "node:path";
import {
  BASELINES_FILENAME,
  type BaselineEntry,
  type BaselineLineage,
  type BaselineLookup,
  type BaselinesFile,
  type ClearedPin,
  HistoryWriteError,
  ReportError,
  type RunIndexEntry,
  baselineKey,
  baselineKeyFor,
  clearBaseline,
  clearedPinOf,
  clearedPinRefusal,
  heldBecause,
  pinFromIndexEntry,
  pinRun,
  protectedPinChanges,
  sameInstrumentRefusal,
} from "@crewhaus/eval-report";
import { probeKind, resolveContained } from "@crewhaus/tool-safety/fs";
import { type SafePath, workspaceRoot } from "../paths";
import {
  type Loaded,
  compareStrings,
  containedDir,
  fail,
  joinRel,
  leafFailure,
  renderPath,
} from "./read";
import { RESULTS_FILENAME } from "./run";

export type PinAction = "show" | "set" | "clear";

/** What a cleared pin goes on being, as the warnings say it. */
const STAYS =
  "stays the baseline of a run that judges itself, until a run passes against it, this tool sets a run measured the same way, or a person sets a new one";

/** What a pin this tool writes records as having pinned it. */
const PIN_CMD = "EvalBaselinePin";

export type PinPlan = {
  readonly action: PinAction;
  readonly key: string;
  readonly lineage: BaselineLineage;
  readonly label: string;
  /** 0.6.0 §6.1 — this arm's own key is absent but the legacy (spec, dataset)
   *  key IS pinned. The legacy pin measures a different instrument, so it is
   *  not this lineage's baseline and must never be reported as one. */
  readonly legacyPresent: boolean;
  readonly previous?: BaselineEntry;
  /** What `set` would write. Present on a `set` plan that passed every check. */
  readonly next?: BaselineEntry;
  /** The other lineages pinned in this file — the siblings a naive write
   *  would have clobbered. Listed so a caller can see them stay put. */
  readonly siblingKeys: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
  /** True when committing this plan changes the file. */
  readonly changes: boolean;
};

/** The instrument fields a re-pin would change, for the warning. */
function instrumentMoves(previous: BaselineEntry, next: BaselineEntry): string[] {
  const moves: string[] = [];
  const pairs: Array<[string, string | undefined, string | undefined]> = [
    ["datasetHash", previous.datasetHash, next.datasetHash],
    ["gradersHash", previous.gradersHash, next.gradersHash],
    ["judgeModel", previous.judgeModel, next.judgeModel],
    ["armsDigest", previous.armsDigest, next.armsDigest],
    ["policyVersion", previous.policyVersion, next.policyVersion],
    ["calibrationDigest", previous.calibrationDigest, next.calibrationDigest],
    ["pluginsDigest", previous.pluginsDigest, next.pluginsDigest],
  ];
  for (const [field, a, b] of pairs) {
    if (a !== undefined && b !== undefined && a !== b) moves.push(`${field} ${a} -> ${b}`);
  }
  return moves;
}

export type PlanInput = {
  readonly action: PinAction;
  readonly lineage: BaselineLineage;
  /** What `resolveBaseline` found — the key, the pin and the legacy-key flag
   *  all come from the one reader every other consumer of this file shares. */
  readonly lookup: BaselineLookup;
  readonly baselines: BaselinesFile;
  /** The index row for `runId`, when `set` named one. */
  readonly row?: RunIndexEntry;
  /** The evals directory, already contained — used to verify a run directory. */
  readonly evalsDir: SafePath;
  /** `baselines.json` is a symbolic link (inside the workspace, or the read
   *  would have been refused): a pin is never written through one. */
  readonly pinsLinked?: boolean;
  /** The run index's rows, for the instrument of a pin this tool cleared. */
  readonly entries?: ReadonlyArray<RunIndexEntry>;
};

/**
 * Decide what a pin call would do, without doing it.
 *
 * `dryRun` and the real call both run THIS function and then differ only in
 * whether {@link commitPin} is called with its result. There is no second,
 * parallel preview path — a preview that computes its own answer eventually
 * predicts something the real call never does.
 */
export function planPin(input: PlanInput): Loaded<PinPlan> {
  const key = input.lookup.key;
  const previous = input.lookup.entry;
  const siblingKeys = Object.keys(input.baselines)
    .filter((k) => k !== key)
    .sort(compareStrings);
  const legacyKey = baselineKey(input.lineage.specName, input.lineage.datasetName);
  const legacyPresent = input.lookup.legacyPresent;
  const label =
    input.lineage.armId !== undefined
      ? `${input.lineage.specName}/${input.lineage.datasetName}#${input.lineage.armId}`
      : input.lineage.routing !== undefined && input.lineage.routing !== "static"
        ? `${input.lineage.specName}/${input.lineage.datasetName}#routed`
        : `${input.lineage.specName}/${input.lineage.datasetName}`;
  const warnings: string[] = [];
  // With no live pin, the run the record of this tool's moves names is the one held to.
  const cleared: ClearedPin =
    previous === undefined
      ? clearedPinOf(input.evalsDir.real, key, input.entries ?? [], input.row?.runId)
      : { state: "none" };
  if (previous === undefined && input.action !== "set") {
    warnings.push(
      cleared.state === "none"
        ? `no baseline is pinned for ${label} — a regression gate against this lineage has nothing to compare and passes vacuously`
        : cleared.state === "cleared"
          ? `no baseline is pinned for ${label} (${heldBecause(cleared)}): run ${cleared.pin.runId} ${STAYS}`
          : `no baseline is pinned for ${label}, and what it is held to cannot be compared (${heldBecause(cleared)}): a requested gate fails until a person re-anchors it with \`crewhaus eval --rebaseline --reason <code>\``,
    );
  }
  if (legacyPresent) {
    warnings.push(
      `this per-arm lineage has no pin of its own, but the legacy ${legacyKey} key is pinned — that baseline measures a different instrument and is NOT this lineage's baseline`,
    );
  }

  const base = {
    action: input.action,
    key,
    lineage: input.lineage,
    label,
    legacyPresent,
    siblingKeys,
  };
  if (input.action === "show") {
    return {
      ok: true,
      value: {
        ...base,
        ...(previous !== undefined ? { previous } : {}),
        warnings,
        changes: false,
      },
    };
  }
  if (input.pinsLinked === true) {
    // Refused in the PLAN, so a dryRun says what the real call would do. The
    // writer refuses a link on its own too; this is the same answer, earlier.
    return fail(
      "refused",
      `${BASELINES_FILENAME} in this evals directory is a symbolic link — a pin is written only to a regular file, never through a link, so nothing would be written. Replace the link with the file it points at to pin here.`,
    );
  }
  if (input.action === "clear") {
    // A pin measured with a protected criterion is held for the owner:
    // clearing it would let the next run start the lineage over without them.
    if ((previous?.protectedCriteria?.length ?? 0) > 0) {
      return fail(
        "refused",
        `${label} is pinned to a run measured with a protected criterion — only this harness's owner re-anchors it, with \`crewhaus eval --rebaseline --reason <code>\``,
      );
    }
    // A pin with no protected criterion may be cleared; the move is recorded first.
    if (previous !== undefined) {
      return {
        ok: true,
        value: {
          ...base,
          previous,
          warnings: [...warnings, `clearing ${label}'s pin on run ${previous.runId}: it ${STAYS}`],
          changes: true,
        },
      };
    }
    return {
      ok: true,
      value: {
        ...base,
        warnings: [
          ...warnings,
          "nothing to clear — the file is unchanged, which is not the same as a pin having been removed",
        ],
        changes: false,
      },
    };
  }

  const row = input.row;
  if (row === undefined) {
    return fail(
      "bad-input",
      "set needs a runId that appears in the run index — the pin's outDir and instrument hashes are copied from that row, and inventing them would pin a run nobody can verify",
    );
  }
  // THE lineage check and the measurement check, both `pinRefusal`'s. The run's
  // own recorded lineage decides which key it may be pinned under; the caller's
  // spec/dataset/arm strings only select which lineage is being operated on.
  // The pin carries the run's OWN timestamp, not the clock: a result that moves
  // because it was computed twice is not a result.
  // A pin over a different instrument would re-anchor the lineage: that is a
  // person's quality decision, made under a receipt, so this tool refuses it and
  // names the command. A run measured verifiably like the pin it replaces is
  // pinned; the write below asks the same question (`sameInstrumentOnly`).
  const reanchor = sameInstrumentRefusal(row, previous);
  if (reanchor !== undefined) return fail("refused", reanchor.reason);
  // With no live pin, a lineage this tool cleared is held to the pin it cleared; the
  // write below asks the same question (`clearedPin: "hold"`).
  const held = clearedPinRefusal(row, cleared);
  if (held !== undefined) return fail("refused", held.reason);
  const replaced = previous ?? (cleared.state === "cleared" ? cleared.pin : undefined);
  // No owner check is offered here: a pin that changes a protected criterion
  // is refused, and the refusal names the command the owner uses.
  // What else the run changes about a protected criterion, read from both runs'
  // results: a dropped case inside its scope, or a criterion measured differently.
  const protectedMoves = protectedPinChanges(input.evalsDir.real, row, replaced);
  const pinned = pinFromIndexEntry(row, row.ts, {
    lineageKey: key,
    ...(replaced !== undefined ? { replaced } : {}),
    protectedChanges: protectedMoves,
  });
  if (!pinned.ok) {
    return fail(
      pinned.refusal.code === "protected" ? "refused" : "bad-input",
      pinned.refusal.reason,
    );
  }
  const verified = verifyRunDir(row);
  if (!verified.ok) return verified;
  const next = pinned.pin;
  if (row.replayed === true) {
    warnings.push(
      `run ${row.runId} replayed every tool result from a cassette — pinning it gates later LIVE runs against frozen tool output`,
    );
  }
  if (previous !== undefined) {
    const moves = instrumentMoves(previous, next);
    if (moves.length > 0) {
      warnings.push(
        `this re-pin moves the measuring instrument (${moves.join("; ")}) — it re-baselines the lineage, so scores before and after are not comparable`,
      );
    }
    if (previous.runId === row.runId) {
      warnings.push(`${row.runId} is already the pinned baseline for ${label}`);
    }
  }
  return {
    ok: true,
    value: {
      ...base,
      ...(previous !== undefined ? { previous } : {}),
      next,
      warnings,
      changes: previous === undefined || previous.runId !== row.runId,
    },
  };
}

/**
 * Check that the run being pinned is on this machine and readable.
 *
 * A pin is a pointer; a pointer to a run directory nobody can open produces a
 * gate that fails to LOAD its baseline, which `finishEvalRun` treats as a
 * reason to start a whole new lineage. Better to refuse the pin than to write
 * one that silently re-baselines the next run.
 */
function verifyRunDir(row: RunIndexEntry): Loaded<true> {
  const outDir = row.outDir;
  if (typeof outDir !== "string" || outDir === "") {
    return fail(
      "bad-input",
      `run ${row.runId} has no outDir recorded — there is nothing to pin to`,
    );
  }
  const rel = path.isAbsolute(outDir) ? path.relative(process.cwd(), outDir) : outDir;
  if (rel === "" || rel.startsWith("..")) {
    return fail(
      "refused",
      `run ${row.runId} recorded its output at "${renderPath(outDir)}", outside this workspace — its results.json cannot be verified from here, and a pin to an unverifiable run is a gate that silently re-baselines`,
    );
  }
  // The whole path to results.json is resolved physically, links included,
  // and must stay inside the workspace — not just the recorded directory.
  const leaf = joinRel(rel.split(path.sep).join("/"), RESULTS_FILENAME);
  const shown = `${renderPath(rel)}/${RESULTS_FILENAME}`;
  const at = resolveContained(workspaceRoot(), leaf);
  if (!at.ok) {
    if (at.code === "escapes-root") return leafFailure(at, shown);
    return fail(
      "missing",
      `run ${row.runId}'s ${RESULTS_FILENAME} could not be read at "${renderPath(rel)}" — the run directory it points at is gone`,
    );
  }
  const kind = probeKind(at.real);
  if (!kind.ok) {
    return fail(
      "missing",
      `run ${row.runId}'s ${RESULTS_FILENAME} could not be read at "${renderPath(rel)}" — the run directory it points at is gone`,
    );
  }
  if (kind.kind !== "file") {
    return fail("missing", `run ${row.runId}'s ${RESULTS_FILENAME} is not a file`);
  }
  return { ok: true, value: true };
}

/**
 * Write the planned change, through `@crewhaus/eval-report`'s writers, which
 * own the key and the file format and write only a regular file at the name:
 * an exclusively created temp in the same directory, renamed into place. A
 * link or special file at `baselines.json` is refused there, whatever the plan
 * saw (security-7#0, flag-truth-4#3).
 *
 * The evals directory is contained once more first and must still be the one
 * the plan read: the write goes to that physical directory, so one swapped for
 * a link in between would otherwise take the write with it.
 */
export function commitPin(
  toolName: string,
  plan: PinPlan,
  dir: SafePath,
  dirRel: string,
  row?: RunIndexEntry,
): Loaded<true> {
  const again = containedDir(toolName, dirRel);
  if (!again.ok) return again;
  if (again.value.real !== dir.real) {
    return fail(
      "refused",
      `"${renderPath(dirRel)}" changed while the pin was being planned — nothing was written`,
    );
  }
  try {
    if (plan.action === "set" && plan.next !== undefined && row !== undefined) {
      const pinned = pinRun(row, row.ts, dir.real, {
        lineageKey: plan.key,
        cmd: PIN_CMD,
        clearedPin: "hold",
        over: plan.previous ?? null,
        sameInstrumentOnly: true,
        protectedChanges: "from-results",
      });
      if (!pinned.ok) {
        return fail(
          ["protected", "reanchor", "changed"].includes(pinned.refusal.code)
            ? "refused"
            : "bad-input",
          pinned.refusal.reason,
        );
      }
    } else if (plan.action === "clear" && plan.previous !== undefined) {
      if (!clearBaseline(plan.key, dir.real, plan.previous)) {
        return fail(
          "refused",
          `${plan.label} is not pinned to run ${plan.previous.runId} as it was any more: another pin is there now, or none, and nothing was written`,
        );
      }
    }
  } catch (err) {
    const shown = `${renderPath(dirRel)}/${BASELINES_FILENAME}`;
    if (err instanceof HistoryWriteError) {
      return fail("refused", `"${shown}" was not written: ${err.reason}`);
    }
    if (err instanceof ReportError) {
      return fail(
        "malformed",
        `"${shown}" is not a map of pins any more — it changed after it was read, and nothing was written`,
      );
    }
    throw err;
  }
  return { ok: true, value: true };
}
