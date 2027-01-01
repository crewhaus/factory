/**
 * v0.3.0 Goal 1 — `continuity-store` (design §2.2–§2.7, PR 7).
 *
 * Human-readable, user-clearable continuity artifacts under
 * `.crewhaus/state/<specName>/`:
 *
 *   focus.md                  — marker-gated (`<!-- crewhaus:focus -->`),
 *                               focus body capped at `focusMaxChars`, plus the
 *                               REQ-nnn requirements ledger and the active
 *                               plan pointer
 *   plans/plan-NNNN-<slug>.md — YAML frontmatter + numbered steps carrying the
 *                               open → in_progress → claimed → proven ladder
 *   goals.yaml                — {id, title, status, target?, current?, unit?}
 *   handoff.md                — deterministic teardown render (NO model call
 *                               anywhere in this package)
 *   writers.jsonl             — which conversation wrote each of these, ids only
 *                               (see writers.ts)
 *   .lock                     — advisory single-writer lock (see lock.ts)
 *
 * Why files + markers: matches project-memory's LESSONS.md precedent — a
 * user-authored focus.md without the marker is NEVER overwritten (and never
 * injected), so crewhaus-managed state cannot hijack a human file.
 *
 * Proof ladder (§2.4): `claimed` is always free; `proven` is machine-checked
 * against the append-only session event logs (including sub-agent child
 * sessions via the `sub_agent_start` brackets). On a proven transition the
 * store (a) pins the cited session in `.crewhaus/retention.json` and (b)
 * freezes a `{toolName, inputHash, resultDigest}` proof excerpt into the
 * plan/goal record, so evidence outlives the transcript TTL. A caller may
 * instead ask for an UNVERIFIED proven transition (`ProveOptions`,
 * `verification: "unverified"` — what tool-plan's `continuity.proof: off`
 * uses, design/0.8.0 §6.3): the cited refs are recorded as `UnverifiedRef`s
 * beside the frozen proofs, nothing is resolved, and nothing is pinned.
 *
 * Clearing (§2.6): `clear()` moves files to `.crewhaus/trash/<ts>/…` — never
 * hard-deletes — and `restore(ts)` undoes it. `moveToTrash` is exported for
 * other stores to adopt.
 *
 * Scoping (§2.7): one store per spec by default; `scope: {kind: "session"}`
 * nests under `<spec>/sessions/<sessionId>/` for per-conversation state
 * (channel daemons). Tenant contexts use the same fail-closed path fencing
 * session-store enforces (CWE-1230): with a tenant present, any resolved
 * path outside the tenant's root throws.
 */
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { CrewhausError, yamlFaultWords } from "@crewhaus/errors";
import { type Tenant, assertSamePath, currentTenantContext } from "@crewhaus/tenancy";
import { openForRead, writeFileSafe } from "@crewhaus/tool-safety/fs";
import YAML from "yaml";
import {
  type EvidenceRef,
  type FrozenProof,
  appendRetentionPins,
  resolveEvidence,
  verifyEvidence,
} from "./evidence";
import { NONE_LINE, REQUIREMENTS_MARKER, REQ_LINE_REGEX } from "./focus-format";
import {
  CONTINUITY_PROOF_MODES,
  type ContinuityProofMode,
  HANDOFF_MARKER,
  type ProofRecheck,
  type RecheckFailures,
  isProvenByAssertion,
  isProvenVerified,
  renderHandoff,
  stepRecheckKey,
} from "./handoff";
import { type AcquireLockOptions, withLock } from "./lock";
import {
  type MoveToTrashResult,
  type RestoreResult,
  type TrashSnapshot,
  isThere,
  listTrash as listTrashDir,
  moveToTrash,
  restoreFromTrash,
} from "./trash";
import type {
  ClaimableStatus,
  FocusState,
  Goal,
  LadderStatus,
  PlanRecord,
  PlanStep,
  Requirement,
  RequirementStatus,
  UnverifiedRef,
} from "./types";
import {
  UNNAMED_SESSION,
  WRITERS_FILE,
  currentWriter,
  isWriterId,
  noteWriter,
  rowsForSnapshot,
  writerLines,
  writtenFileOf,
} from "./writers";

export {
  type AcquireLockOptions,
  type LockHandle,
  type LockPolicy,
  ContinuityLockError,
  DEFAULT_LOCK_POLICY,
  acquireLock,
  withLock,
} from "./lock";
export {
  type MoveToTrashResult,
  type PurgeTrashResult,
  type RestoreResult,
  type TrashSnapshot,
  TRASH_DIR_NAME,
  TRASH_PURGE_AFTER_MS,
  TrashError,
  type TrashErrorReason,
  listTrash,
  moveToTrash,
  parseTrashTimestamp,
  planRestore,
  purgeTrash,
  restoreBlockedBy,
  restoreFromTrash,
  restoredBy,
  withScopeLocks,
} from "./trash";
export {
  type EvidenceRef,
  type EvidenceResolution,
  type EvidenceVerdict,
  type FrozenProof,
  type VerifyEvidenceOptions,
  DEFAULT_SESSION_ROOT_DIR,
  EvidenceError,
  appendRetentionPins,
  resolveEvidence,
  verifyEvidence,
} from "./evidence";
export {
  type ContinuityProofMode,
  type HandoffInput,
  type ProofRecheck,
  type RecheckFailures,
  CONTINUITY_PROOF_MODES,
  HANDOFF_MARKER,
  PROOF_CHANGED_LABEL,
  PROVEN_UNVERIFIED_LABEL,
  countsAsProven,
  countsAsProvenChecked,
  stepRecheckKey,
  isProvenByAssertion,
  isProvenVerified,
  renderHandoff,
  renderLadderStatus,
  renderStatus,
  renderUnverifiedRef,
} from "./handoff";
export type {
  ClaimableStatus,
  FocusState,
  Goal,
  LadderStatus,
  PlanRecord,
  PlanStep,
  Requirement,
  RequirementStatus,
  UnverifiedRef,
} from "./types";
export {
  UNNAMED_SESSION,
  WRITERS_FILE,
  isWriterId,
  isWritersRecord,
  noteBroughtIn,
  stateScopeOf,
  writersForCopy,
  writersOf,
  writersTextIn,
  writingAs,
} from "./writers";

export const DEFAULT_ROOT_DIR = ".crewhaus/state";
export const DEFAULT_FOCUS_MAX_CHARS = 4096;
/** §2.3 ledger cap: oldest-first eviction with a `[ledger truncated]` marker. */
export const REQUIREMENTS_LEDGER_MAX_BYTES = 16_384;
/**
 * Largest store file (focus.md, goals.yaml, a plan, handoff.md) read back.
 * Every one the store writes is far smaller; a bigger one is refused rather
 * than buffered whole.
 */
export const STATE_FILE_MAX_BYTES = 8 * 1024 * 1024;

/** How many times a store read that overlapped a write (code `changed`) is tried. */
const STATE_READ_ATTEMPTS = 5;

/**
 * The shape a toolUseId must have to be recorded UNVERIFIED (design/0.8.0
 * §6.3). On the verified path an id is recorded only after it resolved in a
 * session log, so the log vouches for it. Under `continuity.proof: off`
 * nothing does: the id is model-supplied text that lands in plan and goal
 * files and in every render (`PlanRead`, the PlanComplete reply,
 * `handoff.md`). Holding it to one token of the characters provider
 * tool-call ids use (Anthropic `toolu_…`, OpenAI `call_…`, Bedrock
 * `tooluse_…`, Gemini's synthetic `gemini_<name>_<n>`, OpenAI-compatible
 * servers' `functions.<name>:<n>`) keeps a citation from smuggling in a
 * newline and a forged `[proven]` line. The length cap keeps it from
 * inflating a state file towards {@link STATE_FILE_MAX_BYTES}.
 */
export const UNVERIFIED_TOOL_USE_ID_REGEX = /^[A-Za-z0-9_.:-]{1,256}$/;

/**
 * The most unverified refs one step or goal carries (design/0.8.0 §6.3).
 * Ladder proofs are bounded by what the event log holds; unverified ones are
 * bounded only by what a model is willing to cite, so the store bounds them.
 */
export const MAX_UNVERIFIED_REFS = 32;

/**
 * The longest plan or goal title the store keeps, in characters (design
 * §2.2). A title is a label printed INSIDE a line — PlanRead, GoalList, the
 * `<current_plan>` tail, handoff.md — so the store also holds it to one line
 * (see {@link oneLine}). The cap keeps one title from inflating a state file
 * towards {@link STATE_FILE_MAX_BYTES}.
 */
export const MAX_TITLE_CHARS = 512;

/** The longest goal unit the store keeps. A unit names what `target` and
 *  `current` count (`%`, `tests`, `users`) and prints inside the goal's
 *  progress, `(3/10 tests)`; it is one line for the same reason a title is. */
export const MAX_UNIT_CHARS = 64;

export const FOCUS_MARKER = "<!-- crewhaus:focus -->";
const ACTIVE_PLAN_MARKER = "<!-- crewhaus:active-plan -->";
const LEDGER_TRUNCATED_LINE = "[ledger truncated]";

const SPEC_NAME_REGEX = /^[a-zA-Z0-9_\-.]+$/;
const SESSION_ID_REGEX = /^sess_[0-9a-f]{16}$/;
const PLAN_ID_REGEX = /^plan-\d{4}$/;
/** @internal For this package's erasure, which tells the store's files from others. */
export const GOAL_ID_REGEX = /^goal-\d{4}$/;
/** @internal memory-service's Thredz goal mirror keeps its map beside goals.yaml, by this name. */
export const THREDZ_GOAL_MAP_FILE = "thredz-goals.json";
const REQ_ID_REGEX = /^REQ-\d{3,}$/;
const STEP_LINE_REGEX = /^(\d+)\. \[(open|in_progress|claimed|proven)\] (.+)$/;
const STEPS_HEADING = "## Steps";

export class ContinuityStoreError extends CrewhausError {
  override readonly name: string = "ContinuityStoreError";
  constructor(message: string, cause?: unknown) {
    super("config", message, cause);
  }
}

/**
 * `clear(scope, {expectFingerprint})` found the files changed since the dry
 * run that produced the fingerprint. Nothing was moved; plan again.
 */
export class ContinuityClearConflictError extends ContinuityStoreError {
  override readonly name = "ContinuityClearConflictError";
  readonly expected: string;
  readonly current: string;
  constructor(expected: string, current: string) {
    super(
      `continuity-store: the working memory changed since the dry run (fingerprint ${expected.slice(0, 12)}…, now ${current.slice(0, 12)}…), so nothing was moved. Review the plan again, then clear with the new fingerprint.`,
    );
    this.expected = expected;
    this.current = current;
  }
}

/** One file a clear would move, as `planClear` lists it. */
export type ClearPlanEntry = {
  /** Relative to `.crewhaus`, slash-separated. */
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
};

/** What `clear(scope)` would move right now, and a fingerprint of it. */
export type ClearPlan = {
  /** Every file, recursive under `plans/`, sorted by path. */
  readonly entries: readonly ClearPlanEntry[];
  /** sha256 hex over the canonical entries. */
  readonly fingerprint: string;
};

export type ClearOptions = {
  /**
   * The fingerprint a `planClear` returned. Recomputed under the store lock;
   * on a mismatch `clear` throws {@link ContinuityClearConflictError} and
   * moves nothing.
   */
  readonly expectFingerprint?: string;
};

/** The scopes that hold state for this store's spec. */
export type ContinuityScopes = {
  readonly spec: true;
  /** Session-scoped stores under `<spec>/sessions/`, sorted. */
  readonly sessions: readonly string[];
};

/**
 * Text the store prints inside a line — a step, a plan or goal title, a goal
 * unit — collapsed to that one line. Every surface that shows a plan or goal
 * is line-oriented, and a plan file is parsed by line, so a newline in a
 * title would otherwise print a forged `1. [proven] …` step or
 * `- goal-0009 [proven] …` goal beneath it, and a plan file would read the
 * forged step back as a real one: proven, with no proof, no PlanComplete and
 * no `action_proof` (design §2.4; it defeated `continuity.proof: require`,
 * design/0.8.0 §6.3). Step text has been collapsed this way since 0.3.0.
 */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** A plan or goal title as the store writes it: one non-empty line of at
 *  most {@link MAX_TITLE_CHARS}. */
function storedTitle(raw: string, what: "plan" | "goal", caller: string): string {
  const title = oneLine(raw);
  if (title === "") {
    throw new ContinuityStoreError(`${caller}: title must be non-empty`);
  }
  if (title.length > MAX_TITLE_CHARS) {
    throw new ContinuityStoreError(
      `continuity-store: a ${what} title is ${title.length} characters; the cap is ${MAX_TITLE_CHARS}. Keep the title to one short line — ${
        what === "plan" ? "the detail belongs in its steps" : "the detail belongs in a plan"
      }.`,
    );
  }
  return title;
}

/** A goal unit as the store writes it: one line of at most
 *  {@link MAX_UNIT_CHARS}. */
function storedUnit(raw: string): string {
  const unit = oneLine(raw);
  if (unit.length > MAX_UNIT_CHARS) {
    throw new ContinuityStoreError(
      `continuity-store: a goal unit is ${unit.length} characters; the cap is ${MAX_UNIT_CHARS}. A unit names what target and current count, such as "%", "tests" or "users".`,
    );
  }
  return unit;
}

export type ContinuityScope =
  | { readonly kind: "spec" }
  | { readonly kind: "session"; readonly sessionId: string };

export type ClearScope = "focus" | "plans" | "goals" | "all";

export interface ContinuityStoreOptions {
  readonly specName: string;
  /** Default `.crewhaus/state` (or `<tenantRoot>/state` under a tenant). */
  readonly rootDir?: string;
  /** Default `{kind: "spec"}`. Session scope nests the store under
   *  `<spec>/sessions/<sessionId>/` (design §2.7). */
  readonly scope?: ContinuityScope;
  /** Explicit tenant to fence against (in addition to any ambient
   *  `withTenant` context, which is always honored). */
  readonly tenant?: Tenant;
  /** Where session `.jsonl` event logs live, for proof verification.
   *  Default: the `sessions` sibling of the state root
   *  (`.crewhaus/sessions`). */
  readonly sessionRootDir?: string;
  /** Default session for evidence refs that omit `sessionId`, and the conversation this
   *  store's writes are noted as when {@link writingAs} names none. */
  readonly sessionId?: string;
  /**
   * This store writes for a run, not for a person: a write that no conversation is named for
   * is noted as {@link UNNAMED_SESSION}. Absent, such a write names nobody.
   */
  readonly forRun?: boolean;
  /** Hard cap on the focus body (design §2.1 `focusMaxChars`). Default 4096. */
  readonly focusMaxChars?: number;
  readonly now?: () => Date;
  /** Lock policy overrides + warning sink (lock steals, §7.6). */
  readonly lock?: AcquireLockOptions;
  /**
   * `continuity.proof` as `handoff.md` reads it (design/0.8.0 §6.3): under
   * `"require"` a record proven by assertion or with no frozen proof is
   * rendered as open — listed under Goals, named in Next actions — the way
   * the require tools treat it (see `countsAsProven`). Default `"ladder"`;
   * `"off"` renders as the ladder does. Only the handoff reads it, so every
   * caller that rewrites `handoff.md` (the teardown seam, the dream's
   * refresh) agrees with the tools; transitions never do — the store applies
   * no policy of its own, and each call says how it verifies
   * ({@link ProveOptions}).
   */
  readonly proofMode?: ContinuityProofMode;
}

export type AppendRequirementInput = {
  /** Existing `REQ-nnn` to update (status move), or omitted to mint the next
   *  id. Updating requires `text` to match the stored entry VERBATIM. */
  readonly id?: string;
  /** The requirement, verbatim — never paraphrase. */
  readonly text: string;
  readonly source: { readonly sessionId: string; readonly turn: number };
  readonly status?: RequirementStatus;
};

/**
 * How a `proven` transition treats the evidence it cites (design/0.8.0
 * §6.3). `"verify"` — the default, and the only behaviour before 0.8.0 —
 * resolves every ref against the session event logs, freezes proof excerpts
 * and pins the cited sessions. `"unverified"` resolves nothing: the refs are
 * recorded as {@link UnverifiedRef}s, no session is pinned, and the record
 * renders `[proven (unverified)]`. It exists for `continuity.proof: off`,
 * the mode for harnesses with no event log to resolve against; the store
 * applies no policy of its own, so which one a call gets is the caller's
 * (tool-plan's) decision.
 */
export type ProofVerification = "verify" | "unverified";

export type ProveOptions = {
  /** Default `"verify"`. */
  readonly verification?: ProofVerification;
};

export type UpdateGoalOptions = ProveOptions & {
  /**
   * Runs under the store lock on the record about to be written, after the
   * patch is merged and before anything (a retention pin, goals.yaml) is
   * written. Throwing refuses the update and nothing is written. It lets a
   * caller enforce a rule about the RESULT of an update without racing
   * another writer: a check on a `listGoals()` snapshot taken outside the
   * lock can pass in two sessions at once that together break it. tool-plan
   * uses it for `continuity.proof: require`, where a goal may not reach its
   * target below proven (design/0.8.0 §6.3). The store applies no policy of
   * its own here either.
   */
  readonly guard?: (next: Goal, previous: Goal) => void;
};

export type UpdateGoalInput = {
  readonly title?: string;
  readonly status?: LadderStatus;
  readonly target?: number;
  readonly current?: number;
  readonly unit?: string;
  /** Required when `status: "proven"` — verified like a plan step. */
  readonly evidence?: readonly EvidenceRef[];
};

export interface ContinuityStore {
  /** The scoped directory this store reads and writes. */
  dir(): string;

  // ---- focus + requirements ledger ----
  readFocus(): Promise<FocusState | null>;
  writeFocus(body: string): Promise<void>;
  setActivePlan(planId: string | null): Promise<void>;
  appendRequirement(input: AppendRequirementInput): Promise<Requirement>;
  listRequirements(): Promise<readonly Requirement[]>;

  // ---- plans ----
  /** The title and each step are stored as one line (whitespace runs,
   *  newlines included, collapse to a space); a title over
   *  {@link MAX_TITLE_CHARS} is refused. */
  createPlan(input: { title: string; steps?: readonly string[] }): Promise<PlanRecord>;
  getPlan(planId: string): Promise<PlanRecord | null>;
  listPlans(): Promise<readonly PlanRecord[]>;
  getActivePlan(): Promise<PlanRecord | null>;
  addStep(planId: string, text: string): Promise<PlanRecord>;
  /** Ladder moves below `proven` — always free (§2.4). */
  setStepStatus(planId: string, step: number, status: ClaimableStatus): Promise<PlanRecord>;
  /** The `proven` transition: verifies evidence against session event logs,
   *  freezes proof excerpts into the plan record, and pins the cited
   *  sessions in `.crewhaus/retention.json` — or, with
   *  `{verification: "unverified"}`, records the refs unresolved and pins
   *  nothing (see {@link ProofVerification}). */
  proveStep(
    planId: string,
    step: number,
    evidence: readonly EvidenceRef[],
    opts?: ProveOptions,
  ): Promise<PlanRecord>;

  // ---- goals ----
  /** Title and unit are stored as one line, like a plan title; over
   *  {@link MAX_TITLE_CHARS} / {@link MAX_UNIT_CHARS} is refused. The same
   *  holds for `updateGoal`'s `title` and `unit`. */
  writeGoal(input: {
    title: string;
    target?: number;
    current?: number;
    unit?: string;
  }): Promise<Goal>;
  /** `opts.verification` applies when `patch.status` is `"proven"` (see
   *  `proveStep`); `opts.guard` applies to every update. A wrapping store
   *  must forward `opts` whole: one that drops `verification` fails closed
   *  (the transition verifies), but one that drops `guard` loses the
   *  caller's check. */
  updateGoal(goalId: string, patch: UpdateGoalInput, opts?: UpdateGoalOptions): Promise<Goal>;
  listGoals(): Promise<readonly Goal[]>;

  // ---- proof ----
  verifyEvidence(refs: readonly EvidenceRef[]): Promise<readonly FrozenProof[]>;

  // ---- handoff ----
  /** Renders under the store's {@link ContinuityStoreOptions.proofMode}. */
  renderHandoff(opts?: { lastSessionId?: string }): Promise<string>;
  /** Renders and writes `handoff.md`; returns the file path. */
  writeHandoff(opts?: { lastSessionId?: string }): Promise<string>;

  // ---- clearing (§2.6 — trash, never hard-delete) ----
  /** What `clear(scope)` would move now, with a fingerprint to pass back. */
  planClear(scope: ClearScope): Promise<ClearPlan>;
  /** Moves the scope's files to the trash. With `expectFingerprint`, only
   *  when the files are still as `planClear` listed them. */
  clear(scope: ClearScope, opts?: ClearOptions): Promise<MoveToTrashResult>;
  restore(ts: string): Promise<RestoreResult>;
  listTrash(): Promise<readonly TrashSnapshot[]>;

  // ---- what the store owns ----
  /** The spec scope and every session scope under it, read from `<spec>/sessions/`. */
  listScopes(): Promise<ContinuityScopes>;
  /**
   * The absolute paths the store owns for its SPEC scope, whatever this
   * instance's scope: `focus.md`, `goals.yaml`, `plans`, `handoff.md`,
   * `sessions`, `thredz-goals.json`, `writers.jsonl` and `.lock` under `<root>/<spec>/`. The
   * runtime keeps tools from writing them; the store's own tools still can.
   */
  storeFiles(): readonly string[];
  /**
   * Re-read the frozen proofs on a step or goal from the session logs they
   * were frozen from. `ok` when at least one proof still resolves, verified,
   * with the same tool name, input hash and result digest: a genuine proof
   * proves the record, and one that does not match adds nothing. Otherwise
   * the first failure is answered. A log that cannot be read answers
   * `unreadable`, never `ok`; a record with no proofs answers `missing`.
   */
  recheckProofs(record: { readonly proofs?: readonly FrozenProof[] }): Promise<ProofRecheck>;
}

// ---------------------------------------------------------------------------
// focus.md rendering + parsing
// ---------------------------------------------------------------------------

function renderRequirementLine(req: Requirement): string {
  return `- ${req.id} [${req.status}] ${JSON.stringify(req.text)} (user, ${req.source.sessionId}, turn ${req.source.turn})`;
}

function renderFocusFile(state: FocusState): string {
  const reqLines = state.requirements.map(renderRequirementLine);
  const ledgerLines =
    reqLines.length > 0
      ? state.ledgerTruncated
        ? [LEDGER_TRUNCATED_LINE, ...reqLines]
        : reqLines
      : [NONE_LINE];
  return [
    FOCUS_MARKER,
    "# Focus",
    "",
    state.body,
    "",
    "## Active plan",
    ACTIVE_PLAN_MARKER,
    state.activePlanId ?? NONE_LINE,
    "",
    "## Requirements",
    REQUIREMENTS_MARKER,
    ...ledgerLines,
    "",
  ].join("\n");
}

function parseFocusFile(raw: string): FocusState | null {
  if (!raw.trimStart().startsWith(FOCUS_MARKER)) return null;

  const activeHeader = `## Active plan\n${ACTIVE_PLAN_MARKER}`;
  const reqHeader = `## Requirements\n${REQUIREMENTS_MARKER}`;
  // The LAST occurrence of each header is the store's own: renderFocusFile
  // writes both after the body, and nothing below them can span a line (a
  // plan id, JSON-quoted requirement lines). The body is model-written and
  // multi-line, so the first occurrence could be inside it — and a body
  // carrying a copy of the requirements header would then be read back as a
  // forged ledger entry attributed to the user, and the rest of the body
  // lost on the next write.
  const activeIdx = raw.lastIndexOf(activeHeader);
  const reqIdx = raw.lastIndexOf(reqHeader);

  const afterMarker = raw.indexOf(FOCUS_MARKER) + FOCUS_MARKER.length;
  const bodyEnd = activeIdx >= 0 ? activeIdx : reqIdx >= 0 ? reqIdx : raw.length;
  let body = raw.slice(afterMarker, bodyEnd);
  body = body.replace(/^\s*# Focus\s*\n/, "").trim();

  let activePlanId: string | null = null;
  if (activeIdx >= 0) {
    const sectionStart = activeIdx + activeHeader.length;
    const sectionEnd = reqIdx >= 0 ? reqIdx : raw.length;
    const line = raw.slice(sectionStart, sectionEnd).trim().split("\n")[0]?.trim() ?? "";
    if (PLAN_ID_REGEX.test(line)) activePlanId = line;
  }

  const requirements: Requirement[] = [];
  let ledgerTruncated = false;
  if (reqIdx >= 0) {
    for (const line of raw
      .slice(reqIdx + reqHeader.length)
      .split("\n")
      .map((l) => l.trim())) {
      if (line === LEDGER_TRUNCATED_LINE) {
        ledgerTruncated = true;
        continue;
      }
      const m = REQ_LINE_REGEX.exec(line);
      if (m === null) continue;
      let text: string;
      try {
        text = JSON.parse(m[3] as string) as string;
      } catch {
        continue; // A hand-mangled line — skip rather than mis-attribute.
      }
      requirements.push({
        id: m[1] as string,
        status: m[2] as RequirementStatus,
        text,
        source: { sessionId: m[4] as string, turn: Number(m[5]) },
      });
    }
  }

  return { body, activePlanId, requirements, ledgerTruncated };
}

// ---------------------------------------------------------------------------
// plan file rendering + parsing
// ---------------------------------------------------------------------------

type PlanFrontmatter = {
  id: string;
  slug: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  proofs?: Record<string, FrozenProof[]>;
  /** Steps proven by assertion (`continuity.proof: off`), keyed like
   *  `proofs`. Written only when some step has one. */
  unverified?: Record<string, UnverifiedRef[]>;
};

function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return slug !== "" ? slug : "plan";
}

function renderPlanFile(plan: PlanRecord): string {
  const proofs: Record<string, FrozenProof[]> = {};
  const unverified: Record<string, UnverifiedRef[]> = {};
  for (const step of plan.steps) {
    if (step.proofs.length > 0) proofs[String(step.index)] = [...step.proofs];
    if (step.unverified !== undefined && step.unverified.length > 0) {
      unverified[String(step.index)] = [...step.unverified];
    }
  }
  const frontmatter: PlanFrontmatter = {
    id: plan.id,
    slug: plan.slug,
    title: plan.title,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
    ...(Object.keys(proofs).length > 0 ? { proofs } : {}),
    ...(Object.keys(unverified).length > 0 ? { unverified } : {}),
  };
  const stepLines = plan.steps.map((s) => `${s.index}. [${s.status}] ${s.text}`);
  return [
    "---",
    YAML.stringify(frontmatter).trimEnd(),
    "---",
    "",
    `# ${plan.title}`,
    "",
    STEPS_HEADING,
    "",
    ...(stepLines.length > 0 ? stepLines : ["_no steps yet_"]),
    "",
  ].join("\n");
}

function isFrozenProofShape(value: unknown): value is FrozenProof {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v["toolUseId"] === "string" &&
    typeof v["sessionId"] === "string" &&
    typeof v["toolName"] === "string" &&
    typeof v["inputHash"] === "string" &&
    typeof v["resultDigest"] === "string" &&
    typeof v["verifiedAt"] === "string"
  );
}

/** A refused value echoed in an error: JSON-quoted (so a newline shows as
 *  `\n`, not as a line break) and clipped (so a megabyte id does not come
 *  back as a megabyte error). */
function quoteClipped(value: string, max = 64): string {
  return JSON.stringify(value.length > max ? `${value.slice(0, max)}…` : value);
}

/** Read back under the rules the write path enforces (see
 *  {@link UNVERIFIED_TOOL_USE_ID_REGEX}): a hand-edited entry with a
 *  multi-line or oversized id, or a malformed session, is dropped rather
 *  than rendered. */
function isUnverifiedRefShape(value: unknown): value is UnverifiedRef {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v["toolUseId"] === "string" &&
    UNVERIFIED_TOOL_USE_ID_REGEX.test(v["toolUseId"]) &&
    typeof v["recordedAt"] === "string" &&
    (v["sessionId"] === undefined ||
      (typeof v["sessionId"] === "string" && SESSION_ID_REGEX.test(v["sessionId"])))
  );
}

/** Keyed `{"<step>": [...]}` frontmatter map → per-step lists, keeping only
 *  well-formed entries (a hand-edited file loses the bad entry, not the
 *  plan). */
function parseStepMap<T>(value: unknown, keep: (v: unknown) => v is T): Map<number, T[]> {
  const out = new Map<number, T[]>();
  if (typeof value !== "object" || value === null) return out;
  for (const [key, list] of Object.entries(value as Record<string, unknown>)) {
    const index = Number(key);
    if (!Number.isInteger(index) || !Array.isArray(list)) continue;
    out.set(index, list.filter(keep));
  }
  return out;
}

function parsePlanFile(raw: string, path: string): PlanRecord {
  const fmMatch = /^---\n([\s\S]*?)\n---\n?/.exec(raw);
  if (fmMatch === null) {
    throw new ContinuityStoreError(`continuity-store: ${path} has no YAML frontmatter`);
  }
  let fm: unknown;
  try {
    fm = YAML.parse(fmMatch[1] as string);
  } catch (err) {
    throw new ContinuityStoreError(
      `continuity-store: ${path} has malformed frontmatter: ${yamlFaultWords(err)}`,
    );
  }
  if (typeof fm !== "object" || fm === null) {
    throw new ContinuityStoreError(`continuity-store: ${path} frontmatter is not a mapping`);
  }
  const f = fm as Record<string, unknown>;
  const id = typeof f["id"] === "string" ? f["id"] : "";
  if (!PLAN_ID_REGEX.test(id)) {
    throw new ContinuityStoreError(`continuity-store: ${path} has an invalid plan id "${id}"`);
  }
  const proofsByStep = parseStepMap(f["proofs"], isFrozenProofShape);
  const unverifiedByStep = parseStepMap(f["unverified"], isUnverifiedRefShape);

  const body = raw.slice(fmMatch[0].length).split("\n");
  // Steps are read only below the LAST `## Steps` heading, the one
  // renderPlanFile writes under the title, so nothing above it can parse as
  // a step: not the `# title` heading, and not a multi-line title an older
  // store let through, which may itself carry a `## Steps` line (step lines
  // never can). A hand-written file with no such heading is read whole, as
  // before, so its steps are not dropped by the next write.
  const heading = body.findLastIndex((line) => line.trim() === STEPS_HEADING);
  const steps: PlanStep[] = [];
  for (const line of heading >= 0 ? body.slice(heading + 1) : body) {
    const m = STEP_LINE_REGEX.exec(line.trim());
    if (m === null) continue;
    const index = steps.length + 1;
    const unverified = unverifiedByStep.get(index) ?? [];
    steps.push({
      index,
      status: m[2] as LadderStatus,
      text: (m[3] as string).trim(),
      proofs: proofsByStep.get(index) ?? [],
      // Only when present, so a ladder plan parses to the same record shape.
      ...(unverified.length > 0 ? { unverified } : {}),
    });
  }

  return {
    id,
    slug: typeof f["slug"] === "string" ? f["slug"] : slugify(String(f["title"] ?? "")),
    // One line on read too, so a title written before titles were collapsed
    // (or hand-edited since) cannot print a forged line in any render.
    title: typeof f["title"] === "string" ? oneLine(f["title"]) : id,
    createdAt: typeof f["createdAt"] === "string" ? f["createdAt"] : "",
    updatedAt: typeof f["updatedAt"] === "string" ? f["updatedAt"] : "",
    steps,
  };
}

// ---------------------------------------------------------------------------
// goals.yaml
// ---------------------------------------------------------------------------

function isGoalShape(value: unknown): value is Goal {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v["id"] === "string" &&
    typeof v["title"] === "string" &&
    typeof v["status"] === "string" &&
    ["open", "in_progress", "claimed", "proven"].includes(v["status"] as string)
  );
}

/** A goal read back from YAML with its title and unit on one line (see
 *  {@link oneLine}; a goals.yaml written before they were collapsed, or
 *  hand-edited since, may hold either across lines). Unchanged otherwise. */
function oneLineGoal(goal: Goal): Goal {
  const title = oneLine(goal.title);
  const unit = typeof goal.unit === "string" ? oneLine(goal.unit) : goal.unit;
  if (title === goal.title && unit === goal.unit) return goal;
  return { ...goal, title, ...(unit !== undefined ? { unit } : {}) };
}

/** Keep only well-formed `unverified` entries on a goal read back from
 *  YAML; a goal without the key keeps the ladder's shape. Title and unit
 *  are read as one line ({@link oneLineGoal}). */
function normalizeGoal(read: Goal): Goal {
  const goal = oneLineGoal(read);
  if (!("unverified" in goal)) return goal;
  const { unverified, ...rest } = goal;
  const kept = Array.isArray(unverified) ? unverified.filter(isUnverifiedRefShape) : [];
  return kept.length > 0 ? { ...rest, unverified: kept } : rest;
}

// ---------------------------------------------------------------------------
// the store
// ---------------------------------------------------------------------------

/**
 * Construct a continuity store. Lazy: directories and files are created on
 * the first write. Reads never take the lock; every mutation runs under the
 * advisory `.lock` (§7.6) and lands via tmp+rename.
 */
export function createContinuityStore(opts: ContinuityStoreOptions): ContinuityStore {
  if (!opts.specName) {
    throw new ContinuityStoreError("specName is required");
  }
  if (!SPEC_NAME_REGEX.test(opts.specName) || /^\.+$/.test(opts.specName)) {
    throw new ContinuityStoreError(
      `invalid specName "${opts.specName}" — must match [a-zA-Z0-9_\\-.]+ and not be dots only`,
    );
  }
  const scope: ContinuityScope = opts.scope ?? { kind: "spec" };
  if (scope.kind === "session" && !SESSION_ID_REGEX.test(scope.sessionId)) {
    throw new ContinuityStoreError(
      `invalid scope.sessionId "${scope.sessionId}" — expected sess_<16 hex>`,
    );
  }

  // A hand-built fragment can carry any string; a typo'd mode must not
  // quietly render as the ladder (tool-plan refuses it the same way).
  if (opts.proofMode !== undefined && !CONTINUITY_PROOF_MODES.includes(opts.proofMode)) {
    throw new ContinuityStoreError(
      `continuity-store: proofMode "${String(opts.proofMode)}" is not one of ${CONTINUITY_PROOF_MODES.join(" | ")}.`,
    );
  }

  const now = opts.now ?? (() => new Date());
  const focusMaxChars = opts.focusMaxChars ?? DEFAULT_FOCUS_MAX_CHARS;

  // Tenant fencing (§2.7): honor BOTH an explicit `tenant` option and the
  // ambient AsyncLocalStorage context, exactly like session-store — with a
  // tenant present, any resolved path outside the tenant's root fails closed
  // (CWE-1230). The fence root is the tenant's directory (the parent of its
  // sessionRoot), because state, trash, retention.json, and sessions all
  // live as siblings under it.
  function tenantRootOf(tenant: Tenant): string {
    return resolve(tenant.sessionRoot, "..");
  }
  function fence(absPath: string): string {
    if (opts.tenant !== undefined) assertSamePath(absPath, tenantRootOf(opts.tenant));
    const ctx = currentTenantContext();
    if (ctx !== undefined) assertSamePath(absPath, tenantRootOf(ctx.tenant));
    return absPath;
  }

  const constructionTenant = opts.tenant ?? currentTenantContext()?.tenant;
  const rootDir = resolve(
    opts.rootDir ??
      (constructionTenant !== undefined
        ? join(tenantRootOf(constructionTenant), "state")
        : DEFAULT_ROOT_DIR),
  );
  const crewhausDir = resolve(rootDir, "..");
  const specDir = join(rootDir, opts.specName);
  const storeDir = scope.kind === "session" ? join(specDir, "sessions", scope.sessionId) : specDir;
  const plansDir = join(storeDir, "plans");
  const focusPath = join(storeDir, "focus.md");
  const goalsPath = join(storeDir, "goals.yaml");
  const handoffPath = join(storeDir, "handoff.md");
  const lockPath = join(storeDir, ".lock");
  const retentionPath = join(crewhausDir, "retention.json");
  const sessionRootDir = resolve(opts.sessionRootDir ?? join(crewhausDir, "sessions"));

  /**
   * The root `retention.json` is contained within. Without a tenant it is the
   * harness root (the parent of `.crewhaus`), so an operator may keep the
   * retention policy in a sibling `config/` and link `.crewhaus/retention.json`
   * to it; a link OUT of the workspace is still refused. Under a tenant it is
   * the tenant's own root, so pins never reach outside the tenant.
   */
  function retentionRoot(): string {
    const tenant = opts.tenant ?? currentTenantContext()?.tenant;
    return tenant !== undefined ? tenantRootOf(tenant) : resolve(crewhausDir, "..");
  }
  // Fail closed at construction, not just on first I/O.
  fence(storeDir);

  /** A store path as the store names it in messages: `focus.md`, `plans/plan-0001-x.md`. */
  function storeRel(absPath: string): string {
    return relative(storeDir, absPath).split("\\").join("/");
  }

  /**
   * Write `content` at `absPath` without writing THROUGH anything planted
   * OUTSIDE the store (C070). The bytes go to an `O_EXCL|O_NOFOLLOW` temp
   * under a random name in the file's physical directory, which must be
   * inside the store, and the temp is renamed into place. The fixed temp name
   * (`focus.md.tmp`, `goals.yaml.tmp`) used to be opened with link
   * following, so a symlink planted there, dangling or not, created or
   * overwrote a file anywhere the process could write, with the model's
   * focus or goal text. A `plans/` directory or a leaf link leading OUT of
   * the store is refused, naming the store path; a link that stays inside the
   * store is followed (`focus.md -> focus-kept.md` in the store edits the
   * target), and a FIFO at the leaf is refused rather than blocked on.
   */
  async function writeAtomic(path: string, content: string): Promise<void> {
    fence(path);
    // The store directory itself may be a link (an operator keeping state on
    // another disk); what is contained is everything below it.
    await mkdir(storeDir, { recursive: true });
    const rel = storeRel(path);
    const written = writeFileSafe(storeDir, rel, content, {
      overwrite: true,
      createParents: true,
      mode: 0o600,
      leafSymlink: "follow-contained",
    });
    if (!written.ok) {
      throw new ContinuityStoreError(
        written.code === "escapes-root"
          ? outsideStoreMessage("write", rel)
          : `continuity-store: refusing to write ${rel}: ${written.reason}`,
      );
    }
  }

  /**
   * At most {@link STATE_FILE_MAX_BYTES} of a regular file inside the store,
   * never through a symlink leading OUT of it (a planted
   * `focus.md -> ~/.ssh/...` is not read), or `null` when nothing is there. A
   * link that stays inside the store is followed; a FIFO is refused, not
   * waited on.
   *
   * `changed` (the name was checked, then the file opened was not the one
   * checked) is what every write produces, since a write renames a new file
   * over the old one, so a read that overlaps another session's write (an
   * unlocked snapshot such as `listGoals()`) is repeated, up to
   * {@link STATE_READ_ATTEMPTS} times; only a name that keeps changing is
   * refused.
   */
  async function readText(path: string): Promise<string | null> {
    fence(path);
    const rel = storeRel(path);
    let read = await openForRead(storeDir, rel, { maxBytes: STATE_FILE_MAX_BYTES });
    for (let attempt = 1; attempt < STATE_READ_ATTEMPTS; attempt++) {
      if (read.ok || read.code !== "changed") break;
      read = await openForRead(storeDir, rel, { maxBytes: STATE_FILE_MAX_BYTES });
    }
    if (!read.ok) {
      if (read.code === "not-found") return null;
      throw new ContinuityStoreError(
        read.code === "escapes-root"
          ? outsideStoreMessage("read", rel)
          : `continuity-store: refusing to read ${rel}: ${read.reason}`,
      );
    }
    if (read.truncated) {
      throw new ContinuityStoreError(
        `continuity-store: ${rel} is larger than ${STATE_FILE_MAX_BYTES} bytes, so it was not read. Trim it, or clear it with MemoryClear.`,
      );
    }
    return read.text;
  }

  /**
   * The refusal for a store path that resolves outside the store: a
   * symlinked file, or a symlinked `plans/` directory leading out. The
   * helper's own reason says "the workspace", which is the store here.
   */
  function outsideStoreMessage(op: "read" | "write", rel: string): string {
    return `continuity-store: refusing to ${op} ${rel}: it resolves outside the continuity store, through a symlinked file or a symlinked plans/ directory. Keep the store's files and plans/ inside it; to keep the state somewhere else, link the store's own directory instead.`;
  }

  function locked<T>(fn: () => Promise<T>): Promise<T> {
    return withLock(fence(lockPath), fn, opts.lock ?? {});
  }

  /** The conversation that is writing; `undefined` for a person's write, which names nobody. */
  function writer(): string | undefined {
    const session = currentWriter() ?? opts.sessionId;
    if (session === undefined) return opts.forRun === true ? UNNAMED_SESSION : undefined;
    return isWriterId(session) ? session : UNNAMED_SESSION;
  }

  /** Note who writes the store file at `path`, before it is written; refused, nothing is. */
  async function noteWrite(path: string, session: string | undefined): Promise<void> {
    fence(path);
    const rel = storeRel(path);
    const file = writtenFileOf(rel);
    if (file === undefined) return;
    const refused = noteWriter(storeDir, { file, session, made: !(await isThere(path)) });
    if (refused !== undefined) {
      throw new ContinuityStoreError(
        `continuity-store: refusing to write ${rel}: who writes it could not be noted in ${WRITERS_FILE}: ${refused}`,
      );
    }
  }

  // ---- focus internals ----

  const emptyFocus: FocusState = {
    body: "",
    activePlanId: null,
    requirements: [],
    ledgerTruncated: false,
  };

  async function readFocusState(): Promise<FocusState | null> {
    const raw = await readText(focusPath);
    if (raw === null) return null;
    return parseFocusFile(raw);
  }

  async function requireWritableFocus(): Promise<FocusState> {
    const raw = await readText(focusPath);
    if (raw === null) return emptyFocus;
    const parsed = parseFocusFile(raw);
    if (parsed === null) {
      throw new ContinuityStoreError(
        `continuity-store: ${focusPath} exists but is missing the "${FOCUS_MARKER}" marker — refusing to overwrite a user-authored file. Move it aside (or add the marker) to let crewhaus manage it.`,
      );
    }
    return parsed;
  }

  function capLedger(requirements: readonly Requirement[]): {
    requirements: readonly Requirement[];
    truncated: boolean;
  } {
    const kept = [...requirements];
    let truncated = false;
    const bytes = (): number =>
      Buffer.byteLength(kept.map(renderRequirementLine).join("\n"), "utf8");
    while (kept.length > 1 && bytes() > REQUIREMENTS_LEDGER_MAX_BYTES) {
      kept.shift(); // oldest-first eviction (§2.3)
      truncated = true;
    }
    return { requirements: kept, truncated };
  }

  async function writeFocusState(
    state: FocusState,
    session: string | null | undefined = writer(),
  ): Promise<void> {
    await noteWrite(focusPath, session ?? undefined);
    await writeAtomic(focusPath, renderFocusFile(state));
  }

  // ---- plan internals ----

  async function planFiles(): Promise<string[]> {
    fence(plansDir);
    let entries: string[];
    try {
      entries = await readdir(plansDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    return entries.filter((e) => /^plan-\d{4}-.*\.md$/.test(e)).sort();
  }

  async function readPlans(): Promise<PlanRecord[]> {
    const files = await planFiles();
    const plans: PlanRecord[] = [];
    for (const file of files) {
      const raw = await readText(join(plansDir, file));
      if (raw === null) continue;
      plans.push(parsePlanFile(raw, join(plansDir, file)));
    }
    return plans;
  }

  async function planPathFor(planId: string): Promise<string | null> {
    const files = await planFiles();
    const match = files.find((f) => f.startsWith(`${planId}-`));
    return match !== undefined ? join(plansDir, match) : null;
  }

  async function readPlan(planId: string): Promise<{ plan: PlanRecord; path: string } | null> {
    if (!PLAN_ID_REGEX.test(planId)) {
      throw new ContinuityStoreError(`invalid planId "${planId}" — expected plan-NNNN`);
    }
    const path = await planPathFor(planId);
    if (path === null) return null;
    const raw = await readText(path);
    if (raw === null) return null;
    return { plan: parsePlanFile(raw, path), path };
  }

  async function requirePlan(planId: string): Promise<{ plan: PlanRecord; path: string }> {
    const found = await readPlan(planId);
    if (found === null) {
      throw new ContinuityStoreError(
        `continuity-store: no plan "${planId}" — create one first (PlanUpdate {action: "create"}).`,
      );
    }
    return found;
  }

  function requireStep(plan: PlanRecord, step: number): PlanStep {
    const found = plan.steps.find((s) => s.index === step);
    if (found === undefined) {
      throw new ContinuityStoreError(
        `continuity-store: ${plan.id} has no step ${step} (steps 1–${plan.steps.length}).`,
      );
    }
    return found;
  }

  async function writePlan(plan: PlanRecord): Promise<void> {
    const path = (await planPathFor(plan.id)) ?? join(plansDir, `${plan.id}-${plan.slug}.md`);
    await noteWrite(path, writer());
    await writeAtomic(path, renderPlanFile(plan));
  }

  function withStep(plan: PlanRecord, step: number, update: (s: PlanStep) => PlanStep): PlanRecord {
    return {
      ...plan,
      updatedAt: now().toISOString(),
      steps: plan.steps.map((s) => (s.index === step ? update(s) : s)),
    };
  }

  // ---- goal internals ----

  async function readGoals(): Promise<Goal[]> {
    const raw = await readText(goalsPath);
    if (raw === null) return [];
    let parsed: unknown;
    try {
      parsed = YAML.parse(raw);
    } catch (err) {
      throw new ContinuityStoreError(
        `continuity-store: ${goalsPath} is malformed YAML: ${yamlFaultWords(err)}`,
      );
    }
    const list = (parsed as { goals?: unknown } | null)?.goals;
    if (!Array.isArray(list)) return [];
    return list.filter(isGoalShape).map(normalizeGoal);
  }

  async function writeGoals(goals: readonly Goal[]): Promise<void> {
    await noteWrite(goalsPath, writer());
    await writeAtomic(goalsPath, YAML.stringify({ version: 1, goals }));
  }

  function nextId(prefix: string, existing: readonly string[], width = 4): string {
    let max = 0;
    for (const id of existing) {
      const n = Number(id.slice(prefix.length + 1));
      if (Number.isInteger(n) && n > max) max = n;
    }
    return `${prefix}-${String(max + 1).padStart(width, "0")}`;
  }

  async function verify(refs: readonly EvidenceRef[]): Promise<readonly FrozenProof[]> {
    return verifyEvidence(refs, {
      sessionRootDir,
      ...(opts.sessionId !== undefined ? { defaultSessionId: opts.sessionId } : {}),
      now,
    });
  }

  /**
   * The proofs a record carries after a verified transition: the ones it
   * already had, each replaced by the proof just frozen under the same
   * toolUseId (it was read from the log a moment ago, so it is the
   * authority), then the new ones. A record whose earlier proof under that id
   * no longer matches its log is then proven again by citing the same call.
   */
  function mergeProofs(
    existing: readonly FrozenProof[],
    incoming: readonly FrozenProof[],
  ): readonly FrozenProof[] {
    const fresh = new Map(incoming.map((p) => [p.toolUseId, p] as const));
    const kept = existing.map((p) => fresh.get(p.toolUseId) ?? p);
    const seen = new Set(existing.map((p) => p.toolUseId));
    return [...kept, ...incoming.filter((p) => !seen.has(p.toolUseId))];
  }

  /**
   * The {@link UnverifiedRef}s an unverified transition records: one per
   * distinct cited id, stamped now, carrying the session the citation named
   * (or the store's default). At least one ref is still required — `off`
   * skips verification, not citation, so the record says what the model
   * pointed at. Nothing vouches for these ids (no log resolved them), so the
   * store holds them to {@link UNVERIFIED_TOOL_USE_ID_REGEX}, sessions to
   * the `sess_<16 hex>` shape the verified path demands, and the count to
   * {@link MAX_UNVERIFIED_REFS}; anything else is refused with nothing
   * written.
   */
  function unverifiedRefs(evidence: readonly EvidenceRef[], what: string): UnverifiedRef[] {
    const iso = now().toISOString();
    const out: UnverifiedRef[] = [];
    const seen = new Set<string>();
    for (const ref of evidence) {
      if (ref.toolUseId === "" || seen.has(ref.toolUseId)) continue;
      if (!UNVERIFIED_TOOL_USE_ID_REGEX.test(ref.toolUseId)) {
        throw new ContinuityStoreError(
          `continuity-store: ${quoteClipped(ref.toolUseId)} is not a toolUseId, so ${what} was not marked proven — cite the id of a call you ran: one token of letters, digits, "_", ".", ":" or "-", at most 256 characters.`,
        );
      }
      seen.add(ref.toolUseId);
      const sessionId = ref.sessionId ?? opts.sessionId;
      if (sessionId !== undefined && !SESSION_ID_REGEX.test(sessionId)) {
        throw new ContinuityStoreError(
          `continuity-store: ${quoteClipped(sessionId)} is not a valid sessionId (expected sess_<16 hex>), so ${what} was not marked proven.`,
        );
      }
      out.push({
        toolUseId: ref.toolUseId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        recordedAt: iso,
      });
    }
    if (out.length === 0) {
      throw new ContinuityStoreError(
        `continuity-store: marking ${what} proven requires evidence — cite the toolUseId(s) of the call(s) that did the work.`,
      );
    }
    if (out.length > MAX_UNVERIFIED_REFS) {
      throw new ContinuityStoreError(
        `continuity-store: ${out.length} toolUseIds cited for ${what}; at most ${MAX_UNVERIFIED_REFS} are recorded — cite the call(s) that did the work, not every call you ran.`,
      );
    }
    return out;
  }

  /**
   * What a record's `unverified` list becomes after an unverified `proven`
   * transition. A record ALREADY proven by assertion is being cited again
   * for the same proven state, so the new refs are appended. Any other
   * record (open, claimed, or reopened after an earlier assertion) starts
   * over: refs left from a superseded transition back nothing now, and
   * `PlanStep.unverified` promises the refs of the CURRENT proof. Refused
   * past {@link MAX_UNVERIFIED_REFS}.
   */
  function nextUnverified(
    record: { readonly status: string; readonly unverified?: readonly UnverifiedRef[] },
    incoming: readonly UnverifiedRef[],
    what: string,
  ): readonly UnverifiedRef[] {
    if (!isProvenByAssertion(record)) return incoming;
    const existing = record.unverified ?? [];
    const seen = new Set(existing.map((r) => r.toolUseId));
    const merged = [...existing, ...incoming.filter((r) => !seen.has(r.toolUseId))];
    if (merged.length > MAX_UNVERIFIED_REFS) {
      throw new ContinuityStoreError(
        `continuity-store: ${what} is already proven (unverified) with ${existing.length} cited toolUseId(s); at most ${MAX_UNVERIFIED_REFS} are recorded, so nothing was added. It needs no more citations.`,
      );
    }
    return merged;
  }

  async function recheck(record: {
    readonly proofs?: readonly FrozenProof[];
  }): Promise<ProofRecheck> {
    const proofs = record.proofs ?? [];
    if (proofs.length === 0) return { ok: false, why: "missing" };
    // One proof the log still bears out proves the record: a proof that does
    // not match (written by hand, or read from a log since pruned) adds
    // nothing, and must not keep a record that was proven again from ever
    // counting. The first failure is reported when none matches.
    let firstFailure: ProofRecheck | undefined;
    for (const proof of proofs) {
      const result = await recheckOne(proof);
      if (result.ok) return result;
      firstFailure ??= result;
    }
    return firstFailure ?? { ok: false, why: "missing" };
  }

  async function recheckOne(proof: FrozenProof): Promise<ProofRecheck> {
    let unreadable = false;
    const [resolution] = await resolveEvidence(
      [{ toolUseId: proof.toolUseId, sessionId: proof.sessionId }],
      {
        sessionRootDir,
        now,
        onUnreadable: () => {
          unreadable = true;
        },
      },
    );
    if (resolution === undefined || resolution.verdict === "missing") {
      return {
        ok: false,
        toolUseId: proof.toolUseId,
        why: unreadable ? "unreadable" : "missing",
      };
    }
    const found = resolution.proof;
    if (
      resolution.verdict !== "verified" ||
      found === undefined ||
      found.toolName !== proof.toolName ||
      found.inputHash !== proof.inputHash ||
      found.resultDigest !== proof.resultDigest
    ) {
      return { ok: false, toolUseId: proof.toolUseId, why: "changed" };
    }
    return { ok: true };
  }

  /** Under `require`, every verified-proven record whose proof fails its recheck. */
  async function recheckFailures(
    plans: readonly PlanRecord[],
    goals: readonly Goal[],
  ): Promise<RecheckFailures> {
    const steps = new Set<string>();
    const failedGoals = new Set<string>();
    for (const plan of plans) {
      for (const step of plan.steps) {
        if (isProvenVerified(step) && !(await recheck(step)).ok) {
          steps.add(stepRecheckKey(plan.id, step.index));
        }
      }
    }
    for (const goal of goals) {
      if (isProvenVerified(goal) && !(await recheck(goal)).ok) failedGoals.add(goal.id);
    }
    return { steps, goals: failedGoals };
  }

  async function gatherHandoffInput(lastSessionId?: string) {
    const focus = (await readFocusState()) ?? emptyFocus;
    const plans = await readPlans();
    const activePlan =
      focus.activePlanId !== null ? (plans.find((p) => p.id === focus.activePlanId) ?? null) : null;
    const goals = await readGoals();
    // Only `require` reads a session log here; the ladder and `off` render
    // from the store's files alone, as before.
    const recheckFailed =
      opts.proofMode === "require" ? await recheckFailures(plans, goals) : undefined;
    return {
      focusBody: focus.body,
      activePlan,
      plans,
      goals,
      requirements: focus.requirements,
      ...(lastSessionId !== undefined ? { lastSessionId } : {}),
      ...(opts.proofMode !== undefined ? { proofMode: opts.proofMode } : {}),
      ...(recheckFailed !== undefined ? { recheckFailed } : {}),
    };
  }

  const clearTargets: Record<ClearScope, string[]> = {
    focus: [focusPath],
    plans: [plansDir],
    goals: [goalsPath],
    all: [focusPath, plansDir, goalsPath, handoffPath],
  };

  /** Every file under the scope's targets, with its size and mtime, sorted. */
  async function planEntries(clearScope: ClearScope): Promise<ClearPlan> {
    const entries: ClearPlanEntry[] = [];
    const visit = async (abs: string): Promise<void> => {
      fence(abs);
      let st: Awaited<ReturnType<typeof lstat>>;
      try {
        st = await lstat(abs);
      } catch {
        return; // nothing there
      }
      if (st.isDirectory()) {
        for (const name of await readdir(abs)) await visit(join(abs, name));
        return;
      }
      entries.push({
        path: relative(crewhausDir, abs).split("\\").join("/"),
        size: st.size,
        mtimeMs: st.mtimeMs,
      });
    };
    for (const target of clearTargets[clearScope]) await visit(target);
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const canonical = JSON.stringify(entries.map((e) => [e.path, e.size, e.mtimeMs]));
    return { entries, fingerprint: createHash("sha256").update(canonical).digest("hex") };
  }

  return {
    dir(): string {
      return storeDir;
    },

    async readFocus(): Promise<FocusState | null> {
      return readFocusState();
    },

    async writeFocus(body: string): Promise<void> {
      if (body.length > focusMaxChars) {
        throw new ContinuityStoreError(
          `continuity-store: focus body is ${body.length} chars — the cap is ${focusMaxChars} (focusMaxChars). Keep focus.md short; details belong in plan steps.`,
        );
      }
      await locked(async () => {
        const state = await requireWritableFocus();
        await writeFocusState({ ...state, body: body.trim() });
      });
    },

    async setActivePlan(planId: string | null): Promise<void> {
      if (planId !== null) await requirePlan(planId);
      await locked(async () => {
        const state = await requireWritableFocus();
        await writeFocusState({ ...state, activePlanId: planId });
      });
    },

    async appendRequirement(input: AppendRequirementInput): Promise<Requirement> {
      if (input.text.trim() === "") {
        throw new ContinuityStoreError("appendRequirement(): text must be non-empty (verbatim)");
      }
      if (!SESSION_ID_REGEX.test(input.source.sessionId)) {
        throw new ContinuityStoreError(
          `appendRequirement(): invalid source.sessionId "${input.source.sessionId}" — expected sess_<16 hex>`,
        );
      }
      if (input.id !== undefined && !REQ_ID_REGEX.test(input.id)) {
        throw new ContinuityStoreError(
          `appendRequirement(): invalid id "${input.id}" — expected REQ-nnn`,
        );
      }
      return locked(async () => {
        const state = await requireWritableFocus();
        const requirements = [...state.requirements];
        let entry: Requirement;
        const existingIdx =
          input.id !== undefined ? requirements.findIndex((r) => r.id === input.id) : -1;
        if (existingIdx >= 0) {
          const existing = requirements[existingIdx] as Requirement;
          if (existing.text !== input.text) {
            throw new ContinuityStoreError(
              `appendRequirement(): ${existing.id} already exists with different text — the ledger is verbatim-only; append a NEW requirement instead of paraphrasing an old one.`,
            );
          }
          entry = { ...existing, status: input.status ?? existing.status };
          requirements[existingIdx] = entry;
        } else {
          const id =
            input.id ??
            nextId(
              "REQ",
              requirements.map((r) => r.id),
              3,
            );
          entry = {
            id,
            text: input.text,
            status: input.status ?? "open",
            source: { sessionId: input.source.sessionId, turn: input.source.turn },
          };
          requirements.push(entry);
        }
        const capped = capLedger(requirements);
        // Each requirement's own line names its conversation, so the file isn't noted as its.
        await writeFocusState(
          {
            ...state,
            requirements: capped.requirements,
            ledgerTruncated: state.ledgerTruncated || capped.truncated,
          },
          null,
        );
        return entry;
      });
    },

    async listRequirements(): Promise<readonly Requirement[]> {
      return (await readFocusState())?.requirements ?? [];
    },

    async createPlan(input: { title: string; steps?: readonly string[] }): Promise<PlanRecord> {
      const title = storedTitle(input.title, "plan", "createPlan()");
      return locked(async () => {
        const existing = await readPlans();
        const id = nextId(
          "plan",
          existing.map((p) => p.id),
        );
        const iso = now().toISOString();
        const plan: PlanRecord = {
          id,
          slug: slugify(title),
          title,
          createdAt: iso,
          updatedAt: iso,
          steps: (input.steps ?? []).map((text, i) => ({
            index: i + 1,
            text: oneLine(text),
            status: "open" as const,
            proofs: [],
          })),
        };
        await writePlan(plan);
        // First plan becomes the active plan (the §2.2 pointer) so PlanRead
        // and the handoff have a default without an extra tool call.
        const focus = await requireWritableFocus();
        if (focus.activePlanId === null) {
          await writeFocusState({ ...focus, activePlanId: id });
        }
        return plan;
      });
    },

    async getPlan(planId: string): Promise<PlanRecord | null> {
      return (await readPlan(planId))?.plan ?? null;
    },

    async listPlans(): Promise<readonly PlanRecord[]> {
      return readPlans();
    },

    async getActivePlan(): Promise<PlanRecord | null> {
      const focus = await readFocusState();
      if (focus === null || focus.activePlanId === null) return null;
      return (await readPlan(focus.activePlanId))?.plan ?? null;
    },

    async addStep(planId: string, text: string): Promise<PlanRecord> {
      if (text.trim() === "") {
        throw new ContinuityStoreError("addStep(): text must be non-empty");
      }
      return locked(async () => {
        const { plan } = await requirePlan(planId);
        const next: PlanRecord = {
          ...plan,
          updatedAt: now().toISOString(),
          steps: [
            ...plan.steps,
            {
              index: plan.steps.length + 1,
              text: oneLine(text),
              status: "open",
              proofs: [],
            },
          ],
        };
        await writePlan(next);
        return next;
      });
    },

    async setStepStatus(
      planId: string,
      step: number,
      status: ClaimableStatus,
    ): Promise<PlanRecord> {
      if (!["open", "in_progress", "claimed"].includes(status)) {
        throw new ContinuityStoreError(
          `setStepStatus(): "${status}" is not claimable — the proven transition requires evidence; use proveStep() (PlanComplete).`,
        );
      }
      return locked(async () => {
        const { plan } = await requirePlan(planId);
        requireStep(plan, step);
        const next = withStep(plan, step, (s) => ({ ...s, status }));
        await writePlan(next);
        return next;
      });
    },

    async proveStep(
      planId: string,
      step: number,
      evidence: readonly EvidenceRef[],
      proveOpts: ProveOptions = {},
    ): Promise<PlanRecord> {
      const { plan: preflight } = await requirePlan(planId);
      requireStep(preflight, step);
      if (proveOpts.verification === "unverified") {
        // design/0.8.0 §6.3 — `continuity.proof: off`: nothing is resolved
        // and nothing is pinned (there is no transcript to keep alive); the
        // cited refs ride beside the step's frozen proofs, which stay as
        // history.
        const refs = unverifiedRefs(evidence, `${planId} step ${step}`);
        return locked(async () => {
          const { plan } = await requirePlan(planId);
          const current = requireStep(plan, step);
          // A step already proven WITH verification keeps it: an unverified
          // transition must never downgrade a machine-checked ✓ (the harness
          // may have run the ladder before it switched to `off`). A `proven`
          // step with no proof on record has no ✓ to keep, so it takes the
          // refs and renders as what it is.
          if (isProvenVerified(current)) return plan;
          const unverified = nextUnverified(current, refs, `${planId} step ${step}`);
          const next = withStep(plan, step, (s) => ({ ...s, status: "proven", unverified }));
          await writePlan(next);
          return next;
        });
      }
      // Verify BEFORE taking the lock — verification reads foreign session
      // logs and can be slow; the store lock protects only our own writes.
      const proofs = await verify(evidence);
      return locked(async () => {
        const { plan } = await requirePlan(planId);
        const current = requireStep(plan, step);
        // A verified transition supersedes an earlier proven-by-assertion:
        // the step is machine-checked now, so its unverified refs go.
        const next = withStep(plan, step, ({ unverified: _superseded, ...s }) => ({
          ...s,
          status: "proven",
          proofs: mergeProofs(current.proofs, proofs),
        }));
        // Proof lifetime (§2.4): pin every cited session BEFORE the proven
        // status lands, so a retention file that cannot be written (a link
        // out of the workspace, malformed JSON) fails the whole transition
        // rather than leaving a proven record whose evidence TTL eviction can
        // then orphan. Over-pinning if the status write later fails is a
        // harmless GC hint; a proven-but-unpinned record is not.
        await appendRetentionPins(
          proofs.map((p) => p.sessionId),
          fence(retentionPath),
          retentionRoot(),
        );
        await writePlan(next);
        return next;
      });
    },

    async writeGoal(input: {
      title: string;
      target?: number;
      current?: number;
      unit?: string;
    }): Promise<Goal> {
      const title = storedTitle(input.title, "goal", "writeGoal()");
      const unit = input.unit !== undefined ? storedUnit(input.unit) : undefined;
      return locked(async () => {
        const goals = await readGoals();
        const iso = now().toISOString();
        const goal: Goal = {
          id: nextId(
            "goal",
            goals.map((g) => g.id),
          ),
          title,
          status: "open",
          ...(input.target !== undefined ? { target: input.target } : {}),
          ...(input.current !== undefined ? { current: input.current } : {}),
          ...(unit !== undefined ? { unit } : {}),
          createdAt: iso,
          updatedAt: iso,
        };
        await writeGoals([...goals, goal]);
        return goal;
      });
    },

    async updateGoal(
      goalId: string,
      patch: UpdateGoalInput,
      proveOpts: UpdateGoalOptions = {},
    ): Promise<Goal> {
      if (!GOAL_ID_REGEX.test(goalId)) {
        throw new ContinuityStoreError(`invalid goalId "${goalId}" — expected goal-NNNN`);
      }
      const title =
        patch.title !== undefined ? storedTitle(patch.title, "goal", "updateGoal()") : undefined;
      const unit = patch.unit !== undefined ? storedUnit(patch.unit) : undefined;
      // The proven transition is machine-checked for goals exactly like plan
      // steps (§2.4: plan steps AND goals carry the ladder) — unless the
      // caller asked for an unverified one (design/0.8.0 §6.3, see proveStep).
      let proofs: readonly FrozenProof[] = [];
      let asserted: readonly UnverifiedRef[] = [];
      if (patch.status === "proven") {
        if (patch.evidence === undefined || patch.evidence.length === 0) {
          throw new ContinuityStoreError(
            `continuity-store: marking ${goalId} proven requires evidence — run the action first, then cite its toolUseId(s).`,
          );
        }
        if (proveOpts.verification === "unverified") {
          asserted = unverifiedRefs(patch.evidence, goalId);
        } else {
          proofs = await verify(patch.evidence);
        }
      }
      return locked(async () => {
        const goals = await readGoals();
        const idx = goals.findIndex((g) => g.id === goalId);
        if (idx < 0) {
          throw new ContinuityStoreError(`continuity-store: no goal "${goalId}"`);
        }
        let existing = goals[idx] as Goal;
        if (proofs.length > 0 && existing.unverified !== undefined) {
          // A verified transition supersedes an earlier proven-by-assertion.
          const { unverified: _superseded, ...rest } = existing;
          existing = rest;
        }
        const mergedProofs =
          proofs.length > 0 ? mergeProofs(existing.proofs ?? [], proofs) : existing.proofs;
        // As in proveStep: an unverified transition never downgrades a goal
        // already proven with verification (the rest of the patch applies).
        const keepVerified = isProvenVerified(existing);
        const next: Goal = {
          ...existing,
          ...(asserted.length > 0 && !keepVerified
            ? { unverified: nextUnverified(existing, asserted, goalId) }
            : {}),
          ...(title !== undefined ? { title } : {}),
          ...(patch.status !== undefined ? { status: patch.status } : {}),
          ...(patch.target !== undefined ? { target: patch.target } : {}),
          ...(patch.current !== undefined ? { current: patch.current } : {}),
          ...(unit !== undefined ? { unit } : {}),
          ...(mergedProofs !== undefined ? { proofs: mergedProofs } : {}),
          updatedAt: now().toISOString(),
        };
        // The caller's check sees the record as it will be written, under
        // the lock — before the pin, so a refusal leaves nothing behind.
        proveOpts.guard?.(next, goals[idx] as Goal);
        // Pin the cited sessions BEFORE the proven goal lands, so a retention
        // file that cannot be written fails the transition instead of leaving
        // a proven goal whose evidence can be TTL-evicted (see proveStep).
        if (proofs.length > 0) {
          await appendRetentionPins(
            proofs.map((p) => p.sessionId),
            fence(retentionPath),
            retentionRoot(),
          );
        }
        const nextGoals = [...goals];
        nextGoals[idx] = next;
        await writeGoals(nextGoals);
        return next;
      });
    },

    async listGoals(): Promise<readonly Goal[]> {
      return readGoals();
    },

    async verifyEvidence(refs: readonly EvidenceRef[]): Promise<readonly FrozenProof[]> {
      return verify(refs);
    },

    async renderHandoff(handoffOpts: { lastSessionId?: string } = {}): Promise<string> {
      return renderHandoff(await gatherHandoffInput(handoffOpts.lastSessionId));
    },

    async writeHandoff(handoffOpts: { lastSessionId?: string } = {}): Promise<string> {
      const rendered = renderHandoff(await gatherHandoffInput(handoffOpts.lastSessionId));
      await locked(async () => {
        const existing = await readText(handoffPath);
        if (existing !== null && !existing.trimStart().startsWith(HANDOFF_MARKER)) {
          throw new ContinuityStoreError(
            `continuity-store: ${handoffPath} exists but is missing the "${HANDOFF_MARKER}" marker — refusing to overwrite a user-authored file.`,
          );
        }
        await writeAtomic(handoffPath, rendered);
      });
      return handoffPath;
    },

    async planClear(clearScope: ClearScope): Promise<ClearPlan> {
      return planEntries(clearScope);
    },

    async clear(clearScope: ClearScope, clearOpts: ClearOptions = {}): Promise<MoveToTrashResult> {
      return locked(async () => {
        const { entries, fingerprint } = await planEntries(clearScope);
        const expected = clearOpts.expectFingerprint;
        if (expected !== undefined && fingerprint !== expected) {
          throw new ContinuityClearConflictError(expected, fingerprint);
        }
        // Who wrote what goes is kept with it.
        const files = entries.flatMap(
          ({ path }) => writtenFileOf(storeRel(join(crewhausDir, path))) ?? [],
        );
        const path = join(storeDir, WRITERS_FILE);
        const text = writerLines(rowsForSnapshot(storeDir, files));
        return moveToTrash(clearTargets[clearScope], fence(crewhausDir), {
          now,
          ...(text !== "" ? { beside: { path, text } } : {}),
        });
      });
    },

    async restore(ts: string): Promise<RestoreResult> {
      return restoreFromTrash(ts, fence(crewhausDir), { lock: opts.lock ?? {} });
    },

    async listTrash(): Promise<readonly TrashSnapshot[]> {
      return listTrashDir(fence(crewhausDir));
    },

    async listScopes(): Promise<ContinuityScopes> {
      const sessionsDir = fence(join(specDir, "sessions"));
      let names: string[];
      try {
        names = (await readdir(sessionsDir, { withFileTypes: true }))
          .filter((e) => e.isDirectory() && SESSION_ID_REGEX.test(e.name))
          .map((e) => e.name)
          .sort();
      } catch {
        names = [];
      }
      return { spec: true, sessions: names };
    },

    storeFiles(): readonly string[] {
      return [
        "focus.md",
        "goals.yaml",
        "plans",
        "handoff.md",
        "sessions",
        THREDZ_GOAL_MAP_FILE,
        WRITERS_FILE,
        ".lock",
      ].map((name) => join(specDir, name));
    },

    async recheckProofs(record: {
      readonly proofs?: readonly FrozenProof[];
    }): Promise<ProofRecheck> {
      return recheck(record);
    },
  };
}
