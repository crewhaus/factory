/**
 * Item 59 (half 1) — approval-gated promotion. `crewhaus deploy promote
 * --require-approval` must not flip a PROTECTED environment's pin until an
 * approval quorum is satisfied: a recorded set of approval tokens AND/OR a
 * green PR check. The gate is a side-effect-free decision layer that runs
 * BEFORE the deployment-controller's `promote` — the controller stays a dumb
 * pin-flipper; policy lives here (and is testable without a registry).
 *
 * Factored out of the entry file `index.ts` (which runs a top-level argv
 * switch and so cannot be imported by a test without executing the CLI).
 * Mirrors `retention.ts` / `audit-verify.ts`: pure config + decision, plus a
 * thin recorded-approvals reader over `.crewhaus/approvals`.
 *
 * WHAT IS PROTECTED — `.crewhaus/environments.json` declares which
 * environments require approval and how many:
 *
 *   { "environments": {
 *       "prod":    { "requireApproval": true,  "minApprovals": 2 },
 *       "staging": { "requireApproval": false }
 *   } }
 *
 * A missing file / missing entry means the env is not protected: a pin moves
 * into it without a quorum. `--require-approval` is opt-in
 * per invocation; an env can also be marked protected in the config so a
 * plain `promote` to it is refused with a pointer to `--require-approval`.
 *
 * WHAT SATISFIES THE GATE — two independent, OR-combined witnesses:
 *   1. Recorded approvals: `.crewhaus/approvals/<spec>__<env>.json` holds an
 *      array of `{ approver, ts, specHash, version?, principal? }`. Distinct people
 *      count toward `minApprovals`: an entry a member's own vote recorded (`./quorum`)
 *      names its `principal`, and a hand-written entry is the person its `approver`
 *      names. An approval binds content: it counts only when its
 *      `specHash` (`@crewhaus/ir/policy`'s `specRevision` of the spec text) is the
 *      candidate's, and, when it also names a `version`, that version is the one
 *      being pinned. A record that names no `specHash` counts for nothing, and the
 *      refusal prints the value to record.
 *   2. A green PR check: an injected `PrCheckReader` resolves the merge/CI
 *      state of the proposal PR for this change, given the candidate's
 *      `specHash` so it counts only a PR that names that exact revision. A
 *      `success` conclusion
 *      counts as one collective approval witness (a reviewed+green PR is the
 *      team's sign-off) — enough on its own only when `minApprovals <= 1`,
 *      otherwise it ADDS to the recorded-approval count.
 *
 * The gate NEVER approves itself: with no witnesses it refuses, and the
 * refusal is as audit-worthy as the approval — both produce a
 * `governance_approval` record so a scheduled promotion that was blocked is
 * evidenced too.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { sameRevision, specRevision } from "@crewhaus/ir/policy";
import { RECORD_MAX_BYTES, readRegularText } from "@crewhaus/tool-safety/regular-file";

/** Thrown for malformed config / approvals files. The CLI routes the message
 *  through `die()`; tests assert on `.message`. */
export class ApprovalGateError extends Error {
  override readonly name = "ApprovalGateError";
}

export const ENVIRONMENTS_CONFIG_RELPATH = ".crewhaus/environments.json";
export const APPROVALS_RELDIR = ".crewhaus/approvals";

// ---------------------------------------------------------------------------
// environments.json
// ---------------------------------------------------------------------------

export type EnvironmentPolicy = {
  readonly requireApproval: boolean;
  /** Distinct approvals required to flip this env. Defaults to 1 when
   *  requireApproval is true and unset. */
  readonly minApprovals: number;
};

export type EnvironmentsConfig = {
  readonly environments: Readonly<Record<string, EnvironmentPolicy>>;
  /** true when a real config file was found (vs the all-unprotected default). */
  readonly fromFile: boolean;
};

/**
 * Load `.crewhaus/environments.json` from a harness root. A missing file
 * yields the all-unprotected default (`fromFile: false`). A present-but-
 * malformed file throws — a protected-env policy that silently degraded to
 * "unprotected" would be the worst possible failure mode.
 */
export function loadEnvironmentsConfig(rootDir: string): EnvironmentsConfig {
  const path = join(rootDir, ENVIRONMENTS_CONFIG_RELPATH);
  if (!existsSync(path)) return { environments: {}, fromFile: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readRegularText(path, RECORD_MAX_BYTES));
  } catch (err) {
    throw new ApprovalGateError(
      `${ENVIRONMENTS_CONFIG_RELPATH} is not valid JSON: ${(err as Error).message}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new ApprovalGateError(`${ENVIRONMENTS_CONFIG_RELPATH} must be a JSON object`);
  }
  const envsRaw = (parsed as Record<string, unknown>)["environments"];
  if (typeof envsRaw !== "object" || envsRaw === null) {
    throw new ApprovalGateError(
      `${ENVIRONMENTS_CONFIG_RELPATH} must carry an "environments" object`,
    );
  }
  const environments: Record<string, EnvironmentPolicy> = {};
  for (const [env, v] of Object.entries(envsRaw as Record<string, unknown>)) {
    if (typeof v !== "object" || v === null) {
      throw new ApprovalGateError(`environments.${env} must be an object`);
    }
    const rec = v as Record<string, unknown>;
    const requireApproval = rec["requireApproval"] === true;
    let minApprovals = 1;
    if (rec["minApprovals"] !== undefined) {
      const n = rec["minApprovals"];
      if (typeof n !== "number" || !Number.isInteger(n) || n < 1) {
        throw new ApprovalGateError(`environments.${env}.minApprovals must be a positive integer`);
      }
      minApprovals = n;
    }
    environments[env] = { requireApproval, minApprovals };
  }
  return { environments, fromFile: true };
}

/** The policy for `env`, or an unprotected default. */
export function policyForEnv(config: EnvironmentsConfig, env: string): EnvironmentPolicy {
  return config.environments[env] ?? { requireApproval: false, minApprovals: 1 };
}

// ---------------------------------------------------------------------------
// recorded approvals
// ---------------------------------------------------------------------------

export type ApprovalRecord = {
  readonly approver: string;
  readonly ts: string;
  /** The content this approval is for: `specRevision` of the candidate spec text.
   *  A record counts only when this matches the candidate's. */
  readonly specHash?: string;
  /** Candidate version this approval is FOR; when set it must match the
   *  version being promoted to count. */
  readonly version?: string;
  readonly comment?: string;
  /** Who it is, as a stored actor, on an entry a person's own vote recorded. */
  readonly principal?: string;
};

/** Approvals file name for a (spec, env) pair. `/` is not possible in a spec
 *  registry name, so `__` is a safe joiner. */
export function approvalsFileName(specName: string, env: string): string {
  return `${specName}__${env}.json`;
}

/**
 * Read recorded approvals for a (spec, env) from
 * `.crewhaus/approvals/<spec>__<env>.json`. Missing file → []. A malformed
 * file throws (a dropped approval could silently under-count the quorum).
 */
export function readApprovals(rootDir: string, specName: string, env: string): ApprovalRecord[] {
  const path = join(rootDir, APPROVALS_RELDIR, approvalsFileName(specName, env));
  if (!existsSync(path)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readRegularText(path, RECORD_MAX_BYTES));
  } catch (err) {
    throw new ApprovalGateError(
      `approvals file ${path} is not valid JSON: ${(err as Error).message}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new ApprovalGateError(`approvals file ${path} must be a JSON array of { approver, ts }`);
  }
  const out: ApprovalRecord[] = [];
  for (const item of parsed) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec["approver"] !== "string" || typeof rec["ts"] !== "string") continue;
    out.push({
      approver: rec["approver"],
      ts: rec["ts"],
      ...(typeof rec["specHash"] === "string" ? { specHash: rec["specHash"] } : {}),
      ...(typeof rec["version"] === "string" ? { version: rec["version"] } : {}),
      ...(typeof rec["comment"] === "string" ? { comment: rec["comment"] } : {}),
      ...(typeof rec["principal"] === "string" ? { principal: rec["principal"] } : {}),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// PR-check witness (injected)
// ---------------------------------------------------------------------------

export type PrCheckState = {
  /** "success" | "pending" | "failure" | "none" (no PR found for the change). */
  readonly conclusion: "success" | "pending" | "failure" | "none";
  readonly prNumber?: number;
  readonly url?: string;
};

/** Reader seam: resolve the PR-check state for a (spec, env, version) change whose
 *  candidate spec text has the revision `specHash` (`specRevision`). Production drives
 *  `gh`; tests inject a fixed state. */
export type PrCheckReader = (args: {
  readonly specName: string;
  readonly env: string;
  readonly version: string;
  readonly specHash: string;
}) => Promise<PrCheckState>;

/** One entry in a GitHub PR's `statusCheckRollup` — a StatusContext carries a
 *  `state`, a CheckRun carries a `conclusion`; either (or neither) may be set. */
export type RollupCheck = { readonly conclusion?: string; readonly state?: string };

/** Terminal check conclusions/states that mean FAILURE (fail-closed). */
const ROLLUP_FAILED: ReadonlySet<string> = new Set([
  "FAILURE",
  "CANCELLED",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "STALE",
  "ERROR",
]);

/** States that mean a check is still RUNNING (not yet a witness). */
const ROLLUP_RUNNING: ReadonlySet<string> = new Set([
  "PENDING",
  "IN_PROGRESS",
  "QUEUED",
  "WAITING",
  "REQUESTED",
]);

/**
 * F3(a) — FAIL-CLOSED rollup verdict. A PR is a `success` witness ONLY when it
 * has at least one check AND every check terminated in an explicit SUCCESS.
 * Any failure/cancel/timeout, any still-running check, and any
 * SKIPPED/NEUTRAL/unknown conclusion yields NOT a witness — an ambiguous or
 * non-passing state must never sign off a protected promotion.
 */
export function rollupConclusion(
  rollup: ReadonlyArray<RollupCheck>,
): "success" | "pending" | "failure" | "none" {
  if (rollup.length === 0) return "none";
  let anyFail = false;
  let anyPending = false;
  let allSuccess = true;
  for (const c of rollup) {
    const state = (c.state ?? "").toUpperCase();
    const conclusion = (c.conclusion ?? "").toUpperCase();
    const terminal = conclusion !== "" ? conclusion : state;
    if (ROLLUP_RUNNING.has(state) || ROLLUP_RUNNING.has(conclusion) || terminal === "") {
      anyPending = true;
    }
    if (ROLLUP_FAILED.has(state) || ROLLUP_FAILED.has(conclusion)) anyFail = true;
    // Only an explicit SUCCESS counts toward "all passed"; SKIPPED/NEUTRAL/
    // anything else leaves allSuccess false (fail-closed).
    if (terminal !== "SUCCESS") allSuccess = false;
  }
  if (anyFail) return "failure";
  if (anyPending) return "pending";
  return allSuccess ? "success" : "none";
}

/**
 * Whether `version` appears as a bounded token in this PR's head ref, title or
 * body: a bare substring match would let `v1` match `v10`, so the token needs
 * non-alphanumeric (or string-edge) bounds.
 */
export function prReferencesVersion(
  pr: { readonly headRefName?: string; readonly title?: string; readonly body?: string },
  version: string,
): boolean {
  const esc = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const bounded = new RegExp(`(^|[^A-Za-z0-9.])${esc}([^A-Za-z0-9.]|$)`);
  return [pr.headRefName, pr.title, pr.body].some((s) => typeof s === "string" && bounded.test(s));
}

// ---------------------------------------------------------------------------
// the gate decision
// ---------------------------------------------------------------------------

export type ApprovalDecisionInput = {
  readonly specName: string;
  readonly toEnv: string;
  /** The candidate version the promotion would pin to. */
  readonly toVersion: string;
  /** `specRevision` of the candidate's spec text: the content a record must name. */
  readonly specHash: string;
  readonly policy: EnvironmentPolicy;
  readonly approvals: ReadonlyArray<ApprovalRecord>;
  /** Present only when a PR-check witness was consulted. */
  readonly prCheck?: PrCheckState;
};

export type ApprovalDecision = {
  readonly satisfied: boolean;
  /** Distinct approvers whose approval is valid for this candidate version. */
  readonly countedApprovers: ReadonlyArray<string>;
  /** True when a green PR check contributed a witness. */
  readonly prWitness: boolean;
  readonly required: number;
  readonly reason: string;
};

/**
 * The distinct people behind approvals, one display name each. An entry that names its
 * `principal` is that person's, however it is signed; an entry that names none is the
 * person whose own entry carries the same `approver`, or else its `approver` alone. So a
 * hand-written "alice" and Alice's own vote are one approval.
 */
export function distinctApprovers(approvals: ReadonlyArray<ApprovalRecord>): string[] {
  const people = new Map<string, string>();
  const names = new Set<string>();
  for (const a of approvals) {
    if (a.principal === undefined) continue;
    if (!people.has(a.principal)) people.set(a.principal, a.approver);
    names.add(a.approver);
  }
  for (const a of approvals) {
    if (a.principal !== undefined || names.has(a.approver)) continue;
    people.set(`approver ${a.approver}`, a.approver);
  }
  return [...people.values()];
}

/**
 * Decide whether the gate is satisfied. Counts DISTINCT people
 * ({@link distinctApprovers}) whose approval names the candidate's `specHash` (and, when
 * it names a version, `toVersion`), plus one collective witness for a green PR check. Satisfied
 * when `witnesses >= required`. Revisions compare with `sameRevision`: an
 * approval naming no well-formed `specHash` counts for nothing, and when the
 * candidate itself names none, no recorded approval counts.
 */
export function decideApproval(input: ApprovalDecisionInput): ApprovalDecision {
  const required = input.policy.minApprovals;
  const counting: ApprovalRecord[] = [];
  const candidateNamed = sameRevision(input.specHash, input.specHash);
  let namingNoContent = 0;
  for (const a of input.approvals) {
    if (!sameRevision(a.specHash, a.specHash)) {
      namingNoContent += 1;
      continue;
    }
    if (!sameRevision(a.specHash, input.specHash)) continue;
    if (a.version !== undefined && a.version !== input.toVersion) continue;
    counting.push(a);
  }
  const counted = distinctApprovers(counting);
  const prWitness = input.prCheck?.conclusion === "success";
  const witnesses = counted.length + (prWitness ? 1 : 0);
  const satisfied = witnesses >= required;

  let reason: string;
  if (satisfied) {
    const parts: string[] = [];
    if (counted.length > 0)
      parts.push(`${counted.length} recorded approval(s): ${[...counted].sort().join(", ")}`);
    if (prWitness) parts.push(`green PR check (#${input.prCheck?.prNumber ?? "?"})`);
    reason = `quorum met (${witnesses}/${required}) — ${parts.join("; ")}`;
  } else {
    const missing = required - witnesses;
    const detail: string[] = [];
    detail.push(`have ${witnesses} witness(es), need ${required}`);
    if (counted.length > 0) detail.push(`approvers: ${[...counted].sort().join(", ")}`);
    if (input.prCheck !== undefined && !prWitness) {
      detail.push(`PR check: ${input.prCheck.conclusion}`);
    }
    if (namingNoContent > 0) {
      detail.push(`${namingNoContent} recorded approval(s) ignored for naming no specHash`);
    }
    reason = candidateNamed
      ? `quorum NOT met — ${detail.join("; ")} (${missing} more needed; approve with \`crewhaus deploy approve\`, record approvals in ${APPROVALS_RELDIR}/${approvalsFileName(input.specName, input.toEnv)} with "specHash": "${input.specHash}", or land a green proposal PR)`
      : `quorum NOT met — ${detail.join("; ")} (${missing} more needed; the candidate names no spec revision, so no recorded approval can bind to it)`;
  }
  return { satisfied, countedApprovers: [...counted].sort(), prWitness, required, reason };
}

/** The `governance_approval` audit payload for a gate evaluation. Recorded
 *  whether or not the gate was satisfied. */
export type GovernanceApprovalPayload = {
  readonly name: string;
  readonly toEnv: string;
  readonly toVersion: string;
  readonly specHash: string;
  readonly required: number;
  readonly satisfied: boolean;
  readonly countedApprovers: ReadonlyArray<string>;
  readonly prWitness: boolean;
  readonly prNumber?: number;
  readonly actor?: string;
  readonly ts: number;
};

export function buildGovernancePayload(
  input: ApprovalDecisionInput,
  decision: ApprovalDecision,
  opts: { readonly actor?: string; readonly now: () => number },
): GovernanceApprovalPayload {
  return {
    name: input.specName,
    toEnv: input.toEnv,
    toVersion: input.toVersion,
    specHash: input.specHash,
    required: decision.required,
    satisfied: decision.satisfied,
    countedApprovers: decision.countedApprovers,
    prWitness: decision.prWitness,
    ...(input.prCheck?.prNumber !== undefined ? { prNumber: input.prCheck.prNumber } : {}),
    ...(opts.actor !== undefined ? { actor: opts.actor } : {}),
    ts: opts.now(),
  };
}

// ---------------------------------------------------------------------------
// one evaluator for every pin move
// ---------------------------------------------------------------------------

/** The content hash of a registered version: `specRevision` of the text the registry
 *  holds for it. Every caller that holds only a version hashes content this way. */
export async function candidateSpecHash(
  registry: { get(name: string, version: string): Promise<string> },
  name: string,
  version: string,
): Promise<string> {
  return specRevision(await registry.get(name, version));
}

export type ProtectedEnvGateRequest = {
  /** The harness root that holds `.crewhaus/environments.json` and `.crewhaus/approvals`. */
  readonly harnessRoot: string;
  readonly specName: string;
  readonly toEnv: string;
  readonly toVersion: string;
  /** `specRevision` of the candidate's spec text, or how to compute it: a function is
   *  called only for a protected environment. */
  readonly specHash: string | (() => Promise<string>);
  /** The caller asked for the gate whatever the config says (`--require-approval`). */
  readonly requireApproval?: boolean;
  /** Consulted only when the environment is protected, with the candidate's resolved
   *  `specHash`. */
  readonly prCheck?: (specHash: string) => PrCheckState | Promise<PrCheckState>;
};

export type ProtectedEnvGateAnswer =
  | { readonly protected: false }
  | {
      readonly protected: true;
      readonly input: ApprovalDecisionInput;
      readonly decision: ApprovalDecision;
    };

/**
 * The policy half of the protected-environment gate, shared by every pin move: the CLI's
 * `deploy promote|rollback|canary` and `spec pin`, an SLO rollback, the `SpecPin` and
 * `DeployRollback` tools, and activation. Reads the environment's policy and the recorded
 * approvals, consults the PR witness only for a protected environment, and decides. It
 * writes nothing: the caller records the `governance_approval` and refuses.
 */
export async function evaluateProtectedEnvGate(
  request: ProtectedEnvGateRequest,
): Promise<ProtectedEnvGateAnswer> {
  const config = loadEnvironmentsConfig(request.harnessRoot);
  const policy = policyForEnv(config, request.toEnv);
  if (!(policy.requireApproval || request.requireApproval === true)) {
    return { protected: false };
  }
  const approvals = readApprovals(request.harnessRoot, request.specName, request.toEnv);
  const specHash =
    typeof request.specHash === "string" ? request.specHash : await request.specHash();
  const prCheck = request.prCheck !== undefined ? await request.prCheck(specHash) : undefined;
  const input: ApprovalDecisionInput = {
    specName: request.specName,
    toEnv: request.toEnv,
    toVersion: request.toVersion,
    specHash,
    policy,
    approvals,
    ...(prCheck !== undefined ? { prCheck } : {}),
  };
  return { protected: true, input, decision: decideApproval(input) };
}
