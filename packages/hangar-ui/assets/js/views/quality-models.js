/**
 * Quality: the words and the pure models every Quality view draws from. Nothing here
 * touches the DOM, so the tests read the models directly. Every status has its word
 * beside its colour; every empty answer says why and what fills it; every action names
 * its exact CLI twin as the server served it.
 */

/** The words the Quality views say, in one place. */
export const QUALITY_COPY = Object.freeze({
  question: "How do we know it is good?",
  lead: "What good looks like for this harness, and how it was last checked.",
  noCriteria: "No criteria yet. Criteria say what a good answer looks like.",
  notMeasured: "Not measured yet.",
  forbiddenLoosen: "Only someone with the security edit permission can loosen this.",
  forbiddenEdit:
    "You can't change criteria on this harness. It needs the quality edit permission; ask an owner.",
  needsOwner: "Needs the owner",
  confirmTitle: "Loosen a protected criterion",
  saved: "Saved. Runs checked from now on use these criteria.",
  previewNeedsJudge:
    "This preview needs your judge model, which costs money. Run it from the command line, which shows its cost first.",
  agreementNote: "This is agreement, not accuracy.",
  proofOff: "Proof checks are off for this harness.",
  changesEmpty:
    "No changes yet. A proposed improvement becomes a change record to check and decide.",
  stale: "Stale: the spec changed after this run",
  partial: "Stopped early. Not used as a baseline.",
  stoppedEarly: "Stopped early: not counted",
  measuredNothing: "Measured nothing: not counted",
  observed: "Recorded, not enforced.",
  wouldHaveFailed: "Would have failed.",
});

/** A health word and its tone: never colour alone. */
export const HEALTH_WORDS = Object.freeze({
  healthy: ["ok", "Healthy"],
  regressed: ["bad", "Regressed"],
  not_measured: ["warn", "Not measured yet"],
  stale: ["warn", "Stale"],
});

/** A change's recorded state, as a person reads it. */
export const CHANGE_WORDS = Object.freeze({
  proposed: "Proposed",
  checking: "Checking",
  checked: "Checked",
  failed: "Check failed",
  "awaiting-decision": "Ready to decide",
  adopted: "Adopted, not active yet",
  activated: "Active",
  monitoring: "Active, watching",
  regressed: "Regressed",
  kept: "Kept",
  "rolled-back": "Rolled back",
  declined: "Declined",
  withdrawn: "Withdrawn",
  superseded: "Out of date",
});

/** The tone of a change's state chip. */
const CHANGE_TONES = Object.freeze({
  failed: "bad",
  regressed: "bad",
  "awaiting-decision": "info",
  monitoring: "info",
  kept: "ok",
  "rolled-back": "off",
  declined: "off",
  withdrawn: "off",
  superseded: "off",
});

/** The rung words of proof evidence, and the fixed limitation each one carries. */
export const RUNG_WORDS = Object.freeze({
  cited: ["Cited", "A source match doesn't make a claim true."],
  grounded: ["Grounded", "A source match doesn't make a claim true."],
  checked: ["Checked", "A replayed computation doesn't show the right inputs were chosen."],
  proven: ["Proven", "A proof depends on its statement and assumptions."],
  none: ["Not grounded", "No evidence met a rung for this claim."],
});

/**
 * The held-out verdict a change's check recorded (quality-service's `HoldoutVerdict`:
 * `pass`, `fail`, `absent` or `not-applicable`), as a chip: its tone and its word.
 * `null` when the change has none yet.
 */
export function holdoutWords(verdict, kind) {
  if (verdict === "pass") return { tone: "ok", word: "Held-out check passed" };
  if (verdict === "fail") return { tone: "bad", word: "Held-out check failed" };
  if (verdict === "not-applicable") {
    return {
      tone: "off",
      word:
        kind === "dataset"
          ? "No held-out check: not needed for a cases change"
          : "No held-out check: not needed for a checks change",
    };
  }
  if (verdict === "absent") {
    return { tone: "warn", word: "No held-out check: every case was seen while tuning" };
  }
  return null;
}

/**
 * The state a person reads, from the server's effective display (the decision, the
 * build and the watch folded in); the recorded state's word when there is none.
 */
const EFFECTIVE_WORDS = Object.freeze({
  "ready to decide": ["info", "Ready to decide"],
  "awaiting a decision": ["info", "Waiting on a decision"],
  "granted, ready to adopt": ["info", "Approved, ready to adopt"],
  denied: ["off", "Declined by the approver"],
  "decision expired": ["warn", "Decision expired"],
  "active, not yet recorded": ["info", "Active"],
  "adopted, not active yet": ["info", "Adopted, not active yet"],
  "watch ended": ["ok", "Watch ended"],
  watching: ["info", "Active, watching"],
});

/** One dollar figure: "unknown" when it was not priced, never $0. */
function usdWords(value) {
  return typeof value === "number" && Number.isFinite(value) ? `$${value.toFixed(2)}` : "unknown";
}

/** What checking a change cost, in words, from its evidence; `null` when it has none. */
export function costWords(cost) {
  if (cost === null || typeof cost !== "object") return null;
  const agent = usdWords(cost.agentUsd);
  const judge = usdWords(cost.judgeUsd);
  if (agent === "unknown" && judge === "unknown") return "Cost of checking: unknown";
  if (typeof cost.agentUsd === "number" && typeof cost.judgeUsd === "number") {
    return `Cost of checking: ${usdWords(cost.agentUsd + cost.judgeUsd)} (answers ${agent}, grading ${judge})`;
  }
  return `Cost of checking: answers ${agent}, grading ${judge}`;
}

/** A change line as its row: its words, its chip, its regression and its next commands. */
export function changeRowModel(line) {
  const state = String(line?.state ?? "");
  const regressedRun = typeof line?.regressedRun === "string" ? line.regressedRun : null;
  const regressed = regressedRun !== null && (state === "monitoring" || state === "regressed");
  const effective = EFFECTIVE_WORDS[line?.effective];
  const [tone, word] = regressed
    ? ["bad", "Regressed"]
    : (effective ?? [CHANGE_TONES[state] ?? "off", CHANGE_WORDS[state] ?? state]);
  return {
    id: String(line?.id ?? ""),
    word,
    tone,
    regressed: regressed ? `Regressed: run ${regressedRun}` : null,
    regressedRun: regressed ? regressedRun : null,
    holdout: holdoutWords(line?.holdout, line?.kind),
    cost: costWords(line?.cost),
    next: Array.isArray(line?.next) ? line.next.filter((n) => typeof n === "string") : [],
  };
}

/** A run line's words: what passed and failed, or why it is not a result. */
export function runWords(run) {
  if (run === null || run === undefined) return QUALITY_COPY.notMeasured;
  if (run.partial === true) return QUALITY_COPY.partial;
  const parts = [];
  if (typeof run.passed === "number" && typeof run.total === "number") {
    parts.push(`${run.passed} of ${run.total} passed`);
  }
  if (typeof run.failed === "number") parts.push(`${run.failed} failed`);
  if (typeof run.notMeasured === "number" && run.notMeasured > 0) {
    parts.push(`${run.notMeasured} not measured`);
  }
  return parts.length > 0 ? parts.join(" · ") : QUALITY_COPY.notMeasured;
}

/**
 * The Quality header: the question first, then the criteria line, the latest check,
 * the health word, the proof line and the open changes. `body` is `quality.overview.get`,
 * or `null` when it could not be read.
 */
export function overviewModel(body, error) {
  if (body === null || body === undefined) {
    return {
      state: "error",
      words: `Couldn't read this harness's quality: ${error ?? "Home could not be reached."}`,
    };
  }
  const [tone, word] = HEALTH_WORDS[body.health] ?? HEALTH_WORDS.not_measured;
  const criteria = body.criteria;
  const latest = Array.isArray(body.latest) ? body.latest : [];
  const newest = [...latest].sort((a, b) => (a.ts < b.ts ? 1 : -1))[0] ?? null;
  return {
    state: latest.length === 0 ? "empty" : "populated",
    health: { tone, word },
    criteria:
      criteria === null || criteria === undefined
        ? QUALITY_COPY.noCriteria
        : `${criteria.total} criteria · ${criteria.protected} protected · ${criteria.observing} observing`,
    latest: newest === null ? QUALITY_COPY.notMeasured : runWords(newest),
    stale: newest?.stale === true ? QUALITY_COPY.stale : null,
    note: typeof body.note === "string" && body.note !== "" ? body.note : null,
    verb: typeof body.verb === "string" ? body.verb : null,
    proof: typeof body.proof?.note === "string" ? body.proof.note : null,
    proofVerb: typeof body.proof?.verb === "string" ? body.proof.verb : null,
    badge: badgeModel(body.proof),
    changes: (Array.isArray(body.changes) ? body.changes : []).map(changeRowModel),
  };
}

/** The provability badge: only where proof checks are known to run on this harness's answers. */
export function badgeModel(proof) {
  if (proof?.state !== "measured") return null;
  return { tone: "info", word: "Proof checks on" };
}

/**
 * What an observing criterion would have failed, in one sentence: how many of the cases it
 * measured, or why that can't be told; `null` for a criterion that does not observe.
 */
export function observedWords(observed) {
  if (observed === null || typeof observed !== "object") return null;
  const { graded, wouldFail, note } = observed;
  if (typeof graded === "number" && typeof wouldFail === "number") {
    return graded === 0
      ? `${QUALITY_COPY.observed} The newest run measured no case with it.`
      : `${QUALITY_COPY.observed} Would have failed ${wouldFail} of ${graded} ${graded === 1 ? "case" : "cases"}.`;
  }
  return typeof note === "string" && note !== "" ? `${QUALITY_COPY.observed} ${note}` : null;
}

/** One criterion row: its chips, each a word, and what it would have failed when it observes. */
export function criterionModel(row) {
  const chips = [];
  if (row?.protected === true) chips.push(["warn", "Protected"]);
  if (row?.mode === "observe" || row?.mode === "observing") chips.push(["info", "Observing"]);
  if (row?.source === "in-loop") chips.push(["off", "Checked during every run"]);
  if (row?.source === "grader") chips.push(["off", "No description yet"]);
  return {
    id: String(row?.id ?? ""),
    title: String(row?.title ?? row?.id ?? ""),
    chips,
    revision: typeof row?.revision === "string" ? row.revision : null,
    observed: observedWords(row?.observed),
  };
}

/**
 * What a refused criteria save says: a 403 names the security edit permission and the
 * paths it would loosen; a 409 asks for the harness's name, typed; a 412 says the checks
 * moved. Anything else is its message.
 */
export function saveRefusalModel(result) {
  const error = result?.error ?? {};
  const details = error.details ?? {};
  const paths = Array.isArray(details.paths)
    ? details.paths.filter((p) => typeof p === "string")
    : [];
  if (result?.status === 403) {
    // Only a refused loosening names the security permission; any other 403 is about
    // editing criteria at all.
    return error.needs === "h.spec.edit.security" || paths.length > 0
      ? { kind: "forbidden", words: QUALITY_COPY.forbiddenLoosen, paths }
      : { kind: "forbidden", words: QUALITY_COPY.forbiddenEdit, paths: [] };
  }
  if (result?.status === 409 && typeof details.confirmName === "string") {
    return {
      kind: "confirm",
      words: QUALITY_COPY.needsOwner,
      confirmName: details.confirmName,
      warning: typeof details.warning === "string" ? details.warning : String(error.message ?? ""),
      paths,
    };
  }
  if (result?.status === 412) {
    return {
      kind: "stale",
      words: "The checks changed since you loaded them. Reload, then save again.",
    };
  }
  return { kind: "error", words: String(error.message ?? "The save was refused.") };
}

/** A claim of a run's proof evidence: its words, its rung and the rung's limitation. */
export function claimModel(claim) {
  const [word, limit] = RUNG_WORDS[claim?.rung] ?? RUNG_WORDS.none;
  return {
    text: String(claim?.text ?? ""),
    rung: word,
    limitation: limit,
    assumption: claim?.status === "assumption",
    evidence: (Array.isArray(claim?.evidence) ? claim.evidence : []).map((e) =>
      [e?.kind, e?.ref, e?.excerpt]
        .filter((part) => typeof part === "string" && part !== "")
        .join(" · "),
    ),
    assumptions: Array.isArray(claim?.assumptions) ? claim.assumptions : [],
  };
}

/** A measuring field, in the words a break is labelled with. Never a raw field name. */
const FIELD_WORDS = Object.freeze({
  datasetHash: "the cases changed",
  gradersHash: "the checks changed",
  judgeModel: "the judge changed",
  calibrationDigest: "the judge's calibration changed",
  armsDigest: "the model routes changed",
  policyVersion: "the routing policy changed",
  pluginsDigest: "the plugins changed",
});

/** A break's label, from what changed at it (eval-report's `Boundary.changed`). */
export function breakWords(boundary) {
  const changed = Array.isArray(boundary?.changed) ? boundary.changed : [];
  const words = [
    ...new Set(changed.map((c) => FIELD_WORDS[c?.field] ?? "how it is measured changed")),
  ];
  return `Measured differently from here on: ${words.length > 0 ? words.join(", ") : "how it is measured changed"}`;
}

/**
 * A trend series as table rows and labelled breaks: one row per run, hollow (and said
 * so) for a run that stopped early or measured nothing, and a break before the first run
 * measured differently (eval-report's break boundaries, keyed by their `toRunId`).
 */
export function trendRows(series) {
  const points = Array.isArray(series?.points) ? series.points : [];
  const boundaries = Array.isArray(series?.boundaries) ? series.boundaries : [];
  const breaks = new Map(
    boundaries
      .filter((b) => typeof b?.toRunId === "string" && (b.kind === undefined || b.kind === "break"))
      .map((b) => [b.toRunId, breakWords(b)]),
  );
  return points.map((p) => {
    const partial = p?.partial === true;
    const nothing = !partial && p?.measured === false;
    return {
      runId: String(p?.runId ?? ""),
      passRate: nothing
        ? "not measured"
        : typeof p?.passRate === "number"
          ? `${Math.round(p.passRate * 100)}%`
          : "unknown",
      hollow: partial || nothing,
      words: partial
        ? QUALITY_COPY.stoppedEarly
        : nothing
          ? QUALITY_COPY.measuredNothing
          : "Measured",
      breakBefore: breaks.get(p?.runId) ?? null,
    };
  });
}

/** A baseline move an agent's tool made, in words, as the Results list shows it. */
export function moveWords(move) {
  const lineage = String(move?.lineage ?? "");
  const from = typeof move?.from === "string" ? move.from : null;
  const to = typeof move?.to === "string" ? move.to : null;
  const what =
    to === null
      ? `Baseline cleared by an agent's tool: ${lineage}${from !== null ? ` (was run ${from})` : ""}`
      : `Baseline moved by an agent's tool: ${lineage}, ${from !== null ? `run ${from}` : "no run"} to run ${to}`;
  const parts = [`reason ${String(move?.reason ?? "not recorded")}`];
  if (typeof move?.run === "string") parts.push(`agent run ${move.run}`);
  if (typeof move?.toolCall === "string") parts.push(`tool call ${move.toolCall}`);
  const receipted = typeof move?.receipt === "string";
  return {
    words: `${what}; ${parts.join(", ")}`,
    receipt: receipted ? move.receipt : null,
    tone: receipted ? "info" : "warn",
    chip: receipted ? "Recorded" : "Not recorded yet",
  };
}
