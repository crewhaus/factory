/**
 * Catalog R7 `event-log` — append-only JSONL transcript per session.
 *
 * One event per line at `<rootDir>/<sessionId>.jsonl` (default rootDir
 * `.crewhaus/sessions`). Every line is a self-describing JSON object:
 * `{ ts, version: 1, kind, payload }`. The schema-version field is
 * stamped onto every event so future migrations can fan out on it.
 *
 * A run-scoped handle (`openEventLog(id, { run })`) adds `run` after
 * `payload` on every line it appends: `{ ts, version: 1, kind, payload, run }`,
 * and `span` after `run` when the append names the span the line belongs to:
 * `{ ts, version: 1, kind, payload, run, span }`. An unscoped handle writes
 * neither. Readers that destructure `kind` and `payload` read every shape.
 *
 * Append semantics: each `append()` appends one line in place with mode
 * 0o600 (owner-only) per the `claude-code/utils/sessionStorage.ts`
 * precedent. Synchronous append on POSIX is atomic per line (when
 * `len < PIPE_BUF`), so concurrent runs cannot interleave partial JSON. The
 * API is async to keep the door open for a future buffered-writer
 * optimisation; today it resolves immediately.
 *
 * 0.7.1: the append goes through @crewhaus/tool-safety's `appendContained`,
 * so a symlink, FIFO or directory at `<sessionId>.jsonl` is refused instead
 * of followed. A model that could plant a link there (GitApplyPatch creates
 * one from a patch) had every event of the run appended to a file of its
 * choosing, a shell rc file included.
 *
 * Read semantics: `read({ since?, until? })` opens the file afresh, reads it
 * a line at a time, parses each line as JSON, and yields events in
 * insertion order (filtered by epoch `ts` if either bound is supplied).
 * Missing files yield zero events. A malformed line throws
 * `RuntimeError` carrying the line number — event logs must round-trip
 * cleanly — and so does a line longer than any event
 * (@crewhaus/tool-safety's `LINE_MAX_BYTES`).
 *
 * Reference: `claude-code/utils/sessionStorage.ts`,
 * `AI-Harness-Systems.md` §append-only event history.
 */
import { closeSync, existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { RuntimeError } from "@crewhaus/errors";
import { assertSamePath, currentTenantContext, requireTenant } from "@crewhaus/tenancy";
import { appendContained, openForReadFd } from "@crewhaus/tool-safety/fs";
import { RegularFileError, readLines } from "@crewhaus/tool-safety/regular-file";

export const DEFAULT_ROOT_DIR = ".crewhaus/sessions";
const ID_REGEX = /^sess_[0-9a-f]{16}$/;
/** A trace span id: 16 lowercase hex, never all zeros (W3C trace context, as the trace bus mints them). */
const SPAN_ID_RE = /^[0-9a-f]{16}$/;
const ZERO_SPAN_ID = "0".repeat(16);

export type EventKind =
  | "user_message"
  | "assistant_message"
  | "tool_use"
  | "tool_result"
  | "error"
  // v0.3.0 Goal 6 — the structured TERMINAL failure record, appended by
  // runtime-core immediately before the run-ending throw (mirrors the
  // `run_failed` trace event; payload `{ class, message, remediation?,
  // exitCode }` from the thrown FailureReport). The pre-existing `error`
  // kind records every recoverable model-call error as it happens; this
  // kind records the ONE failure the run actually died with, so offline
  // consumers (`crewhaus advise`, incident collection, session viewers)
  // can tell "the run ended because the provider account is out of
  // funding (exit 31)" without re-deriving it from the recovery ladder.
  // Non-conversational: `replayMessageHistory` ignores it, so `--resume`
  // is unaffected, and readers written before this kind existed keep
  // parsing (every session-log reader branches on the kinds it knows).
  | "run_failed"
  // v0.3.0 Goal 1 (§2.3) — verbatim externalization of content EVICTED by
  // compaction, appended by runtime-core BEFORE `snip` drops middle messages
  // and BEFORE `autoCompact` replaces history (gated on the continuity
  // seam's `ledger !== false`). Payload `{ role: "user" | "assistant" |
  // "tool", text, turnNumber? }` — `text` is the evicted content verbatim,
  // zero model trust. Evicted USER messages are additionally folded into the
  // in-run requirements ledger and re-injected into every model call's
  // `<requirements_ledger>` tail block, so a user's clarification answer
  // survives any number of compactions regardless of summary quality; the
  // assistant/tool records are episodic externalization for a later recall
  // integration. `--resume` rebuilds the ledger deterministically from these
  // events. Non-conversational: `replayMessageHistory` ignores it, so
  // `--resume` replay is unaffected, and readers written before this kind
  // existed keep parsing (every session-log reader branches on the kinds it
  // knows and skips the rest).
  | "context_evicted"
  // Payload today: `{ kind: "snip" | "autocompact" | "reactive", before,
  // after }` message counts, PLUS (v0.3.0 §2.3, additive) `summary?` — the
  // verbatim autocompact summary TEXT that replaced the history, persisted
  // so post-mortems and verifiers can check what the model claimed the
  // conversation contained (before/after counts alone said nothing about
  // WHAT survived). Absent on pure snip steps and on records written before
  // v0.3.0; old readers skip the unknown field.
  | "compaction"
  | "sub_agent_start"
  | "sub_agent_end"
  // Section 22 — CRW (multi-agent crew) lifecycle events. Single durable
  // sessionId across an entire crew run; every role's turn writes here.
  | "role_start"
  | "role_end"
  | "handoff"
  | "a2a_message"
  // a2a_turn_start / a2a_turn_end bracket the nested inline `runChatLoop`
  // an A2A peer call drives. Because every role in a crew shares one
  // session JSONL, the peer's `user_message` + `assistant_message`
  // events land in the parent's log; on a later role's `resume`,
  // `replayMessageHistory` uses these markers to skip the peer's nested
  // transcript and keep the parent's `tool_use → tool_result` pair
  // immediately adjacent (Claude API requires it). Symmetric to
  // `sub_agent_start/end` for Section-13 sub-agents.
  | "a2a_turn_start"
  | "a2a_turn_end"
  | "crew_done"
  // Section 27 — per-call cost accrual mirrored from the trace bus into the
  // session JSONL (opt-in via CREWHAUS_COST_TRACKING) so
  // `crewhaus cost-summary --session <id>` can sum spend after a run. It is not
  // a conversational message, so `replayMessageHistory` ignores it and resume
  // is unaffected.
  | "cost_accrual"
  // #405 — the toolset advertised to the model on a run, recorded so a
  // RESUMED session can tell whether its capabilities changed while it was
  // parked. Payload `{ toolNames: string[], scope?: string }` (sorted).
  // `scope` names the agent context that owns the set when several share one
  // session — a crew's roles each carry their own tools and append to one
  // log, so records are matched by scope and records nested inside
  // a2a_turn_start / sub_agent_start brackets are skipped entirely; without
  // both, a handoff between two roles reads as a capability change. Written
  // by runtime-core at loop start ONLY when the set differs from the last
  // recorded one for that scope (or none was recorded), so an unchanged
  // fleet writes one line per session, not one per turn. The consumer is the
  // resume path:
  // a difference injects a synthetic "toolset changed" user message, which
  // is what stops a long session politely denying tools it gained mid-life
  // — the transcript's own stale enumeration otherwise beats the live
  // schema, forever. Non-conversational: `replayMessageHistory` ignores it,
  // so `--resume` replay is unaffected, and readers written before this
  // kind existed keep parsing (every session-log reader branches on the
  // kinds it knows and skips the rest).
  | "toolset"
  // A human rating on a specific assistant turn — a thumbs up/down, a
  // star/scale score, and/or a free-text comment or correction. Written by
  // the `crewhaus rate`/`feedback` capture surfaces and read back by
  // `crewhaus distill` to synthesize eval datasets + graders. Like
  // `cost_accrual` it is non-conversational, so `replayMessageHistory`
  // ignores it and `--resume` is unaffected. Payload is a `FeedbackRecord`.
  | "user_feedback"
  // Advisor groundwork (AUTOMATION-OPPORTUNITIES items 14/15/17) — durable
  // mirrors of runtime signals that previously lived only on the in-process
  // trace bus, persisted by runtime-core's advisor subscriber (default-on,
  // disable with CREWHAUS_ADVISOR_EVENTS=0) so `crewhaus advise` can mine
  // sessions offline. All four are non-conversational: `replayMessageHistory`
  // ignores them (so `--resume` is unaffected) and readers written before
  // these kinds existed keep parsing, because every session-log reader
  // branches on the kinds it knows and skips the rest.
  //
  // One recovery-engine action (payload `{ errorName, action, depth }`),
  // mirrored from the `error_recovered` trace event. `action: "continue"`
  // is emitted exclusively for `max_output_tokens` truncations
  // (recovery-engine's taxonomy), so counting it measures truncation
  // pressure directly.
  | "recovery"
  // One line PER TOOL CALL (payload `{ toolName, durationMs, isError }`),
  // mirrored from `tool_call_end`. Granularity decision: per-call, not a
  // per-turn aggregate — the session log already carries a full `tool_use`
  // line (entire input JSON) and `tool_result` line (entire output text)
  // for every call, so this ~100-byte stats line adds a few percent to the
  // per-call footprint at worst while preserving the per-call latency/error
  // distribution a per-turn aggregate would destroy.
  | "tool_stats"
  // One line per RESOLVED permission decision (payload `{ toolName,
  // decision, askOutcome }`). `decision` is allow|deny|ask; `askOutcome` is
  // "approved"/"denied" for a resolved ask prompt and null for allow/deny
  // decisions. An ask that never resolves (e.g. the run is killed at the
  // prompt) writes nothing — only outcomes persist.
  | "permission"
  // One line per model response (payload `{ stopReason, model }`), mirrored
  // from `model_response`. Persists the stop-reason distribution
  // (end_turn / tool_use / max_tokens / refusal / …) that was previously
  // trace-bus-only.
  | "model_meta"
  // Ops item 38 — one line PER MCP TOOL CALL (payload `{ server, toolName,
  // durationMs, isError }`), mirrored from the `mcp_call_end` trace event by
  // runtime-core's mcp-stats subscriber (default-on with the advisor events;
  // disable with CREWHAUS_ADVISOR_EVENTS=0). `mcp_call_start`/`mcp_call_end`
  // are trace-bus-ONLY today — nothing durable records per-server MCP health,
  // so `crewhaus mcp doctor` had no history to score. This durable mirror is
  // that history: per-server error-rate + latency over past sessions.
  // Non-conversational, so `replayMessageHistory` ignores it and `--resume` is
  // unaffected; readers written before this kind existed keep parsing (each
  // session-log reader branches on the kinds it knows and skips the rest).
  | "mcp_stats"
  // Adaptive model routing — one line per ROUTING DECISION when an
  // `agent.model_pool` is active (payload `{ turnNumber, routeKey, model,
  // policy, reason, explored, policyVersion? }`), written by runtime-core's
  // pool router. A turn that runs tools re-routes as the difficulty band
  // shifts, so multiple lines can share one `turnNumber`. Feeds `crewhaus
  // route explain <session>`. Non-conversational, so `replayMessageHistory`
  // ignores it and `--resume` is unaffected.
  | "model_route"
  // 0.6.0 (design §8.1) — the four routing decisions that were trace-bus-only
  // in 0.5.x, made durable so `crewhaus route explain`, `sessions tail`,
  // Hangar's session gutter and `--resume` can read them from the session
  // JSONL rather than the in-process bus. All are non-conversational:
  // `replayMessageHistory` ignores them, so `--resume` is unaffected, and
  // readers written before these kinds existed keep parsing (every
  // session-log reader branches on the kinds it knows and skips the rest).
  //
  // One line per two-tier router decision when `agent.model_tiers` is
  // active (payload `{ turnNumber, tier, model, reason, escalated? }`),
  // written by runtime-core beside its `model_tier_route` bus publish — the
  // tier twin of `model_route`, so `route explain` no longer covers pools
  // only.
  | "model_tier_route"
  // One line per serving-candidate change (payload `{ from, to, reason }`,
  // SPEC model strings — the routing identity, matching the spec's
  // `model` / `model_fallbacks`), mirrored from the `model_failover` trace
  // event by runtime-core's routing subscriber. Covers both publishers: the
  // failover chain (`breaker_open` / `probe_restore` / `candidate_error`)
  // and the budget degrade (`budget_degrade`).
  | "model_failover"
  // One line per hybrid-strategy stage transition (payload mirrors the
  // `model_stage` trace event minus its envelope, plus `turnNumber`: `{
  // turnNumber, stage, strategy, role, model, profile?, outcome, cause?,
  // costUsdMicros? }`), so the shape of a turn — draft → judge → escalation —
  // survives the run.
  | "model_stage"
  // One line per `/model …` directive parsed at a typed input seam (payload
  // mirrors the `model_directive` trace event minus its envelope, plus
  // `turnNumber`: `{ turnNumber, source, requested, resolved?, accepted,
  // reason? }`). `--resume` reconstructs the session pin from this typed
  // record rather than by re-scanning prose, which is the whole point of
  // persisting it.
  | "model_directive"
  // One line per `kind: judge` gate verdict (payload mirrors the
  // `judge_verdict` trace event minus its envelope, plus `turnNumber`: `{
  // turnNumber, stepOrNode, verdict, score, rationale?, judgeModel?, panel?,
  // costUsdMicros? }`), mirrored by runtime-core's routing subscriber when
  // the verdict is published on a live run bus.
  | "judge_verdict"
  // 0.3.0 memory release (design §9) — one line per wiki mutation (payload
  // `WikiWriteEventPayload`), emitted by @crewhaus/tool-wiki through its
  // injected append seam (the emitter / memory-service composition root
  // decides where it lands). Non-conversational, so `replayMessageHistory`
  // ignores it and `--resume` is unaffected; readers written before this
  // kind existed keep parsing. Additive — kept on its own line so the
  // parallel 0.3.0 branches (plan_update/goal_update/action_proof,
  // run_failed) merge trivially.
  | "wiki_write"
  // v0.3.0 continuity (design §2.4) — plan/goal mutations and machine-checked
  // action proof, appended by `@crewhaus/tool-plan` through its injected
  // append seam (the tool package stays decoupled from runtime wiring). All
  // three are non-conversational: `replayMessageHistory` ignores them and
  // readers written before these kinds existed keep parsing (every session-log
  // reader branches on the kinds it knows and skips the rest). Payload shapes
  // are exported below as `PlanUpdateEventPayload` / `GoalUpdateEventPayload`
  // / `ActionProofEventPayload`.
  | "plan_update"
  | "goal_update"
  | "action_proof"
  // v0.3.0 Goal 5 (design §6) — one line per scheduled-consolidation (dream)
  // run, emitted by `@crewhaus/dream-engine` through its injected append seam
  // (the composition root / CLI decide which log it lands in — when the
  // model phase ran, the dream session's own log). Proof the dream actually
  // ran: trigger, outcome, deterministic-phase counts, and the model phase's
  // evidence toolUseIds. Non-conversational: `replayMessageHistory` ignores
  // it, `--resume` is unaffected, and readers written before this kind
  // existed keep parsing (every session-log reader branches on the kinds it
  // knows and skips the rest). Payload shape exported below as
  // `DreamRunEventPayload`.
  | "dream_run"
  // 0.8.0 (design/0.8.0-provability-release.md §5.3) — one line per
  // provability verification pass (payload mirrors the `provability_graded`
  // trace event minus its envelope, plus `turnNumber`), and one per
  // `ProofCheck` checker run (payload mirrors `proof_checked`). Both are
  // non-conversational: `replayMessageHistory` ignores them, `--resume` is
  // unaffected, and readers written before these kinds existed keep parsing.
  | "provability_graded"
  | "proof_checked"
  // What a run was started by and ran under (`run_stamp`, once per run and
  // session log, before its first turn), and what each main model call was
  // given (`context_manifest`, one per call, before the call): refs, sizes,
  // counts, model settings and keyed fingerprints, never the text itself.
  // Written by runtime-core unless `CREWHAUS_RUN_STAMPS=0`. Non-conversational:
  // `replayMessageHistory` ignores them, `--resume` is unaffected, and readers
  // that predate them skip them. Payloads: `RunStampPayload`,
  // `ContextManifestPayload` below.
  | "run_stamp"
  | "context_manifest"
  // How a run's spans nested and how long each took (`span_closed`, one per
  // closed span: the run, each turn, model call, tool call, compaction,
  // judge, provability pass and sub-agent), and what each check decided
  // (`verdict`, one per gate firing: permission, justification, egress,
  // post-tool, hook, approval, rate limit, loop, eval, provability), bound to
  // the run, its span, the tool call's ordinal and the keyed action digest
  // the decision log uses. Closed codes and ids, never tool input or model
  // text. Written by runtime-core unless `CREWHAUS_RUN_STAMPS=0`.
  // Non-conversational: `replayMessageHistory` ignores them, `--resume` is
  // unaffected, and readers that predate them skip them. Payloads:
  // `SpanClosedPayload`, `VerdictPayload` below.
  | "span_closed"
  | "verdict"
  // Which knowledge items a tool call returned to the model
  // (`knowledge_read`, one per call that reported any, on the call's span,
  // after its post-tool check): fact ids, wiki slugs and versions, document
  // fingerprints, and what the check did with the output. Ids, never text.
  // Written by runtime-core unless `CREWHAUS_RUN_STAMPS=0`.
  // Non-conversational: `replayMessageHistory` ignores it, `--resume` is
  // unaffected, and readers that predate it skip it. Payload:
  // `KnowledgeReadPayload` below.
  | "knowledge_read"
  // That a person's profile notes were projected into this conversation
  // (`people_projected`, one per projection), and that a slot was withheld
  // (`people_withheld`). Ids, counts and closed reasons, never a note's
  // words. Non-conversational: `replayMessageHistory` ignores them,
  // `--resume` is unaffected, and readers that predate them skip them. A
  // conversation holding a `people_projected` line is people-touched
  // ({@link isPeopleTouched}): nothing shared or derived is made from it.
  // Payloads: `PeopleProjectedPayload`, `PeopleWithheldPayload` below.
  | "people_projected"
  | "people_withheld";

/**
 * Payload for the `wiki_write` event kind (0.3.0 design §9): which article
 * was mutated, at what version, and how. `action` distinguishes a body
 * upsert (`"write"`), a reflection-pass signals change (`"set_signals"`),
 * and the standalone `log_knowledge_gap` fallback (`"gap"`).
 */
export type WikiWriteEventPayload = {
  readonly slug: string;
  readonly version: number;
  readonly action: "write" | "set_signals" | "gap";
  /** thredz-parity `editMessage`, when the model supplied one. */
  readonly editMessage?: string;
};

/**
 * Payload for the `dream_run` event kind (0.3.0 design §6): proof one
 * scheduled-consolidation run happened, with what outcome, and — when the
 * model phase ran — which tool calls it left behind as evidence. The counts
 * object mirrors dream-engine's `DreamPhase1Counts` (kept structural here so
 * event-log stays dependency-free).
 */
export type DreamRunEventPayload = {
  readonly specName: string;
  /** What fired the run: `cli` verb, `boot` catch-up, or a daemon `janitor` tick. */
  readonly trigger: string;
  /** `deterministic` | `full` | `model_refused_unpriced` | `model_failed`. */
  readonly outcome: string;
  /** The idempotency window this run consumed (`dream:<spec>:<windowIndex>`). */
  readonly windowKey: string;
  readonly phase1Counts: Readonly<Record<string, number>>;
  /** The dream model session, when the model phase ran. */
  readonly sessionId?: string;
  readonly spentUsd?: number;
  /** Successful toolUseIds from the model phase — the §6.2 evidence trail. */
  readonly evidence?: readonly string[];
};

export type Event = {
  readonly ts: number;
  readonly version: 1;
  readonly kind: EventKind;
  readonly payload: unknown;
  /**
   * The run that wrote the line, on every line a run-scoped handle appends
   * (`OpenEventLogOptions.run`), after `payload`. Absent on a line an
   * unscoped handle writes.
   */
  readonly run?: string;
  /**
   * The trace span the line belongs to, after `run`, when a run-scoped
   * handle's append named one. Absent on a line an unscoped handle writes.
   */
  readonly span?: string;
};

/**
 * One line to append. `span` names the trace span the line belongs to (16
 * lowercase hex, not all zeros); a run-scoped handle writes it after `run`,
 * an unscoped handle leaves it out.
 */
export type AppendEvent = Pick<Event, "kind" | "payload"> & { readonly span?: string };

/** The grammar of a line's `run`: 1-128 of `[A-Za-z0-9._:-]`. */
export const RUN_REF_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export type OpenEventLogOptions = {
  readonly rootDir?: string;
  readonly now?: () => number;
  /**
   * Stamp every line this handle appends with `run`, and with the `span` an
   * append names. It must match {@link RUN_REF_RE}; `openEventLog` throws
   * otherwise. Unset, a line is exactly `{ts, version, kind, payload}`.
   */
  readonly run?: string;
};

export interface EventLog {
  append(event: AppendEvent): Promise<void>;
  read(opts?: { since?: number; until?: number }): AsyncIterable<Event>;
  close(): Promise<void>;
}

function validateId(sessionId: string): void {
  if (!ID_REGEX.test(sessionId)) {
    throw new RuntimeError(`event-log: invalid sessionId "${sessionId}" — expected sess_<16 hex>`);
  }
}

/**
 * Open (or implicitly create) the JSONL log for `sessionId`. Creates the
 * parent directory on demand. Subsequent `append()` calls write
 * synchronously to the file; `read()` opens its own read stream so it
 * sees a consistent snapshot of the bytes already on disk.
 */
export async function openEventLog(
  sessionId: string,
  opts: OpenEventLogOptions = {},
): Promise<EventLog> {
  validateId(sessionId);
  const run = opts.run;
  if (run !== undefined && !RUN_REF_RE.test(run)) {
    throw new RuntimeError(
      "event-log: invalid run — expected 1-128 characters of letters, digits and ._:-",
    );
  }
  const rootDir = opts.rootDir ?? DEFAULT_ROOT_DIR;
  const now = opts.now ?? (() => Date.now());
  const fullPath = resolve(rootDir, `${sessionId}.jsonl`);
  mkdirSync(rootDir, { recursive: true });

  // When a tenant context is active, fail closed on a resolved path that
  // escapes the tenant's sessionRoot (CWE-1230). Outside a tenant scope (the
  // common CLI case) this is a no-op so non-tenant behaviour is unchanged.
  function fence(): void {
    if (currentTenantContext() !== undefined) {
      assertSamePath(fullPath, requireTenant().sessionRoot);
    }
  }
  fence();

  return {
    async append(event: AppendEvent): Promise<void> {
      fence();
      const span = event.span;
      if (span !== undefined && (!SPAN_ID_RE.test(span) || span === ZERO_SPAN_ID)) {
        throw new RuntimeError(
          "event-log: invalid span — expected 16 lowercase hex characters, not all zeros",
        );
      }
      const wire: Event =
        run === undefined
          ? { ts: now(), version: 1, kind: event.kind, payload: event.payload }
          : span === undefined
            ? { ts: now(), version: 1, kind: event.kind, payload: event.payload, run }
            : { ts: now(), version: 1, kind: event.kind, payload: event.payload, run, span };
      const line = `${JSON.stringify(wire)}\n`;
      const appended = appendContained(dirname(fullPath), basename(fullPath), line, {
        mode: 0o600,
      });
      if (!appended.ok) {
        throw new RuntimeError(
          `event-log: refusing to append to ${fullPath}: ${appended.reason} (code ${appended.code})`,
        );
      }
    },

    read(readOpts: { since?: number; until?: number } = {}): AsyncIterable<Event> {
      fence();
      return readEvents(fullPath, readOpts);
    },

    async close(): Promise<void> {
      // No persistent handle today; reserved for a future buffered writer.
    },
  };
}

async function* readEvents(
  fullPath: string,
  opts: { since?: number; until?: number },
): AsyncIterable<Event> {
  if (!existsSync(fullPath)) return;
  // 0.7.1: opened without following a link at the name, as the append is, so
  // `--resume` never replays another file's lines as this session's history
  // (and a FIFO there cannot block it).
  const name = basename(fullPath);
  const opened = openForReadFd(dirname(fullPath), name, {
    maxBytes: "in-parts",
    followLeafSymlink: false,
  });
  if (!opened.ok) {
    if (opened.code === "not-found") return;
    throw new RuntimeError(
      `event-log: refusing to read ${fullPath}: ${opened.reason} (code ${opened.code})`,
    );
  }
  let lineNumber = 0;
  try {
    for await (const raw of readLines(opened.fd, name)) {
      lineNumber += 1;
      if (raw === "") continue;
      let parsed: Event;
      try {
        parsed = JSON.parse(raw) as Event;
      } catch (err) {
        throw new RuntimeError(
          `event-log: malformed JSON on line ${lineNumber} of ${fullPath}`,
          err,
        );
      }
      if (opts.since !== undefined && parsed.ts < opts.since) continue;
      if (opts.until !== undefined && parsed.ts > opts.until) continue;
      yield parsed;
    }
  } catch (err) {
    if (!(err instanceof RegularFileError)) throw err;
    throw new RuntimeError(
      `event-log: refusing to read ${fullPath}: ${err.message} (code ${err.code})`,
    );
  } finally {
    closeSync(opened.fd);
  }
}

// ---- v0.3.0 continuity event payloads (design §2.4, PR 7) ----
// Additive exports only: writers are `@crewhaus/tool-plan`'s injected append
// seam; readers that predate these kinds skip them by convention.

/** Payload of a `plan_update` event — one plan mutation (creation, a new
 *  step, a ladder-status move up to `claimed`, the active-plan pointer, or
 *  the machine-checked `prove_step` transition recorded alongside its
 *  `action_proof` events). */
export type PlanUpdateEventPayload = {
  readonly planId: string;
  readonly action: "create" | "add_step" | "set_step_status" | "set_active" | "prove_step";
  readonly step?: number;
  readonly status?: string;
  readonly title?: string;
  /** v0.3.0 §7.1 — `formatAgentIdentity` of the acting run context when one
   *  is set (e.g. `subagent=researcher` for a plan mutation made from inside
   *  a sub-agent). Absent for top-level runs. */
  readonly agentIdentity?: string;
};

/** Payload of a `goal_update` event — one goal creation or mutation. */
export type GoalUpdateEventPayload = {
  readonly goalId: string;
  readonly action: "create" | "update";
  readonly status?: string;
  readonly title?: string;
  /** See `PlanUpdateEventPayload.agentIdentity`. */
  readonly agentIdentity?: string;
  /** 0.8.0 (design/0.8.0-provability-release.md §6.3) — `"unverified"` on an
   *  update that marked the goal proven WITHOUT resolving its evidence
   *  (`continuity.proof: off`). `action_proof` is keyed by plan step, so
   *  this is how a goal's proof by assertion stays apart from a verified one
   *  in the log. Absent otherwise, so every other payload is unchanged. */
  readonly verification?: "unverified";
};

/** Payload of an `action_proof` event — one evidence reference checked
 *  during a `proven` transition. `verified` means the cited `tool_use` /
 *  `tool_result` pair resolved in a session log (parent or child) with
 *  `isError` false; `missing` and `error_result` record rejected attempts so
 *  the audit trail shows proof pressure, not just successes. `unverified`
 *  (0.8.0, design/0.8.0-provability-release.md §6.3) means the ref was
 *  recorded WITHOUT being resolved — a `proven` transition under
 *  `continuity.proof: off` — so it is neither a success nor a rejection. */
export type ActionProofEventPayload = {
  readonly planId: string;
  readonly step: number;
  readonly toolUseId: string;
  readonly verdict: "verified" | "missing" | "error_result" | "unverified";
  /** See `PlanUpdateEventPayload.agentIdentity`. */
  readonly agentIdentity?: string;
};

// ---- run records: `run_stamp` and `context_manifest` ----
// Structural, so event-log stays dependency-free: runtime-core writes these
// payloads, and its values are assignable to them.

/** What started a run: the kinds a run record names (`Trigger` in control-contract). */
export type RunStampTriggerKind =
  | "queue"
  | "heartbeat"
  | "schedule"
  | "approval-resume"
  | "eval"
  | "rehearsal"
  | "api"
  | "cli"
  | "channel"
  | "managed"
  | "resume"
  | "retry"
  | "federation";

/** Platform refs of a channel message, each 1-128 of `[A-Za-z0-9._:-]`. */
export type RunStampChannelSource = {
  readonly platform: string;
  readonly conversationRef?: string;
  readonly messageRef?: string;
  readonly senderRef?: string;
};

/** A run's trigger as its run record has it; a channel trigger says whether its source was recorded. */
export type RunStampTrigger = {
  readonly kind: RunStampTriggerKind;
  readonly lane?: string;
  readonly via?: string;
  readonly workItem?: string;
  readonly synthetic?: true;
  readonly source?: "not-recorded" | RunStampChannelSource;
};

/** The revision a run's spec was recorded at, and where the value came from. */
export type RunStampSpecRevision =
  | { readonly specHash: string; readonly source: "spawn-env" | "interpreter" }
  | { readonly state: "not-recorded" };

/** Payload of a `run_stamp` line: what started the run and what it ran under. */
export type RunStampPayload = {
  readonly v: 1;
  readonly run: string;
  /** The run that started this one: a verified root, or a sub-agent's parent. */
  readonly parent?: string;
  readonly continues?: string;
  readonly execution?: string;
  readonly resumeScope?: string;
  readonly workItem?: string;
  /** The session's target shape (`cli`, `workflow`, `channel`, …). */
  readonly shape: string;
  readonly mode: "repl" | "single-turn";
  readonly model: string;
  /** The turns the session already held when this run started. */
  readonly sessionTurnBase: number;
  readonly trigger: RunStampTrigger;
  readonly revisions: {
    readonly spec: RunStampSpecRevision;
    /** runtime-core's version. */
    readonly runtime: string;
    readonly deployment?: string;
    /** A keyed fingerprint of the merged settings rules, and how many there are. */
    readonly settings?: { readonly fingerprint: string; readonly rules: number };
    readonly pool?: { readonly policyVersion: string };
  };
  /** Which recordings were on for the run. */
  readonly recording: {
    readonly advisorEvents: boolean;
    readonly costTracking: boolean;
    readonly watchme: boolean;
    readonly runLedger: boolean;
  };
  /**
   * How the run got past a closed intake. Present only when an operator's
   * `--ignore-pause` let it start while the harness was paused; a run
   * admitted by an open intake carries no `intake` key. Recording only.
   */
  readonly intake?: { readonly pauseIgnored: true };
};

/** One system region of a model request, in request order. */
export type ContextBlockKind =
  | "instructions"
  | "project-memory"
  | "recalled-memory"
  | "skills"
  | "volatile-recall"
  | "people"
  | "plan"
  | "ledger"
  | "guide"
  | "overlay"
  | "hook-append";

/** What became of one recalled item before it reached the model. */
export type RecalledItemStatus = "included" | "warned" | "redacted" | "split-redacted";

/**
 * Where a recalled item lives: its store, backend, id there and version.
 * `spec` names the spec whose store holds it (`[A-Za-z0-9_.-]{1,128}`);
 * `partition` the part of that store it sits in: `-` for the spec's own,
 * `s.sess_<16 hex>` for a session's, `t.<tenant>` for a tenant's. A string
 * `version` is 8-16 lowercase hex (a content revision); a number is the
 * store's own version counter.
 */
export type RecalledItemRef = {
  readonly store: "fact" | "wiki" | "session" | "plan" | "goal" | "focus" | "document";
  readonly backend: "local" | "thredz";
  readonly spec?: string;
  readonly partition?: string;
  readonly localId: string;
  readonly version?: number | string;
};

export type ContextManifestBlock = {
  readonly kind: ContextBlockKind;
  /** UTF-8 length of the block's text. */
  readonly bytes: number;
  readonly fingerprint: string;
  /** Whether the block carries a cache marker in the request. */
  readonly cached: boolean;
  /**
   * A `plan` block's knowledge items, by reference: the focus, the active
   * plan and each open goal it rendered. Written only when there are any.
   */
  readonly refs?: readonly RecalledItemRef[];
};

/** A project memory file: its name at the working directory, or `outside` for one loaded from elsewhere. */
export type ContextManifestFile =
  | { readonly path: string; readonly bytes: number; readonly fingerprint: string }
  | { readonly outside: true; readonly bytes: number; readonly fingerprint: string };

export type ContextManifestRecalledItem = {
  readonly ref: RecalledItemRef | null;
  readonly score?: number;
  readonly status: RecalledItemStatus;
  /** The detector rule ids behind a `warned` or redacted status. */
  readonly rules?: readonly string[];
};

/** The recall a call carried, or `sameAs` the span of the manifest that listed the same items. */
export type ContextManifestRecalled =
  | {
      readonly at: "session-start" | "per-turn";
      readonly query: { readonly fingerprint: string };
      readonly requested: number;
      readonly returned: number;
      readonly items: readonly ContextManifestRecalledItem[];
    }
  | { readonly sameAs: string };

/** Payload of a `context_manifest` line: what one main model call was given, by reference. */
export type ContextManifestPayload = {
  readonly v: 1;
  readonly run: string;
  /** The model call's span, shared with its `model_request` and `model_response` events. */
  readonly span: string;
  readonly turn: { readonly run: number; readonly session: number };
  /** 1-based ordinal of the call in the run. */
  readonly call: number;
  /** Which attempt of its turn the call belongs to; written only for a re-run or a retried call. */
  readonly attempt?: SpanAttempt;
  readonly blocks: readonly ContextManifestBlock[];
  readonly files?: readonly ContextManifestFile[];
  readonly recalled?: ContextManifestRecalled;
  readonly tools: {
    readonly fingerprint: string;
    readonly advertised: number;
    readonly inSpec: number;
    /** The advertised names, written when the set differs from the run's previous call. */
    readonly names?: readonly string[];
  };
  readonly model: {
    readonly wire: string;
    readonly spec?: string;
    readonly provider: string;
    readonly profile?: string;
    readonly params: {
      readonly maxTokens: number;
      readonly thinkingBudget?: number;
      readonly temperature?: number;
      readonly reasoningEffort?: string;
    };
    /** What the adapter reports it sends, when it can say. */
    readonly effective?: {
      readonly model: string;
      readonly maxTokens: number;
      readonly thinkingBudget?: number;
      readonly reasoningEffort?: string;
      readonly temperature?: number;
      readonly dropped: readonly string[];
    };
  };
  readonly messages: { readonly count: number; readonly afterCompaction: boolean };
};

/** What a closed span covered. */
export type SpanKind =
  | "run"
  | "turn"
  | "model"
  | "tool"
  | "compaction"
  | "judge"
  | "provability"
  | "subagent";

/** How a span ended: `parked` waits on an approval; `denied` is a tool call a gate refused. */
export type SpanStatus = "ok" | "error" | "aborted" | "parked" | "denied";

/**
 * Which attempt of its turn a model call belongs to. `index` 0 is the turn's
 * first answer; a later index is a re-run (`cause`: an evaluation retry, a
 * provability rerun, an escalation). `retryOf` names the span of the failed
 * call that recovery retried (`cause: "recovery"`).
 */
export type SpanAttempt = {
  readonly index: number;
  readonly retryOf?: string;
  readonly cause?: "recovery" | "eval" | "provability" | "escalation";
};

/** The run and session turn numbers of a turn. */
export type SpanTurn = { readonly run: number; readonly session: number };

/** Payload of a `span_closed` line: one span, closed. No text, only ids, codes and timings. */
export type SpanClosedPayload = {
  readonly v: 1;
  readonly run: string;
  readonly span: string;
  /** The span this one nests under, when it has one. */
  readonly parent?: string;
  readonly kind: SpanKind;
  /** The tool call a `tool` (or `subagent`) span ran. */
  readonly toolUseId?: string;
  /** A tool call's or model call's 1-based ordinal in the run. */
  readonly call?: number;
  readonly turn?: SpanTurn;
  readonly attempt?: SpanAttempt;
  /** ISO 8601. */
  readonly startedAt: string;
  readonly durationMs: number;
  readonly status: SpanStatus;
  /** The run failure's class (a `RunFailedError` class), when one ended the span. */
  readonly failureClass?: string;
};

/** The check a verdict comes from. */
export type VerdictGate =
  | "permission"
  | "justification"
  | "egress"
  | "post-tool"
  | "hook"
  | "approval"
  | "rate-limit"
  | "loop"
  | "eval"
  | "provability";

/**
 * Every outcome a gate writes, closed per gate. `approval` also types
 * `expired` and `superseded`, which happen in the approvals store; a reader
 * finds them in the decision log by the approval id in the verdict's
 * `refs.approval`, which is the decision log's `decision`. Never by the
 * action digest alone: a moved call's superseded approval and its
 * replacement share one.
 */
export type VerdictOutcomes = {
  readonly permission: "allow" | "deny" | "ask:approved" | "ask:denied" | "ask:parked";
  readonly justification: "allow" | "deny";
  readonly egress: "pass" | "warn" | "block";
  readonly "post-tool": "redacted" | "warned";
  readonly hook: "allow" | "deny";
  readonly approval: "parked" | "consumed" | "refused" | "expired" | "superseded";
  readonly "rate-limit": "deny";
  readonly loop: "warn" | "justify" | "abort";
  readonly eval: "pass" | "fail";
  readonly provability: string;
};

/** What a verdict judged: one tool call, or a turn's answer. */
export type VerdictSubject =
  | {
      readonly kind: "tool";
      readonly toolUseId: string;
      /** The call's 1-based ordinal in the run (provider tool ids can repeat). */
      readonly call: number;
      /**
       * session-store's keyed action digest (`inputDigestOf` of the input the
       * call ran), the decision log's `inputDigest` for the same action.
       * Absent while the session root has no digest key, never a plain hash.
       */
      readonly actionDigest?: string;
      /** The same digest of the input the model asked for, when an approval replay ran another. */
      readonly requestedDigest?: string;
    }
  | { readonly kind: "answer"; readonly turn: SpanTurn; readonly attempt: number };

/**
 * Payload of a `verdict` line: one gate's decision. Outcomes, rule ids and
 * ids only: a judge's or a hook's own words are never copied, and `reason`
 * holds only text the runtime wrote.
 */
export type VerdictPayload = {
  readonly v: 1;
  readonly run: string;
  /** The span the check belongs to: the tool call's, or the turn's, judge's or provability pass's. */
  readonly span: string;
  readonly on: VerdictSubject;
  readonly gate: VerdictGate;
  readonly outcome: VerdictOutcomes[VerdictGate];
  readonly reason?: string;
  readonly rules?: readonly string[];
  /** The permission mode the run was in. */
  readonly mode?: string;
  readonly judge?: {
    readonly model: string;
    readonly confidence?: number;
    readonly costUsdMicros?: number;
  };
  readonly score?: { readonly value: number; readonly threshold?: number };
  readonly hook?: {
    readonly event: string;
    readonly matcher?: string;
    readonly durationMs: number;
  };
  /** What the gate does next with a failing answer: re-run it, or hand it to a stronger model. */
  readonly next?: "retry" | "escalate";
  readonly refs?: {
    /** The approval the verdict is about. */
    readonly approval?: string;
    readonly bundle?: { readonly path?: string; readonly hash: string };
    /** The audit record written beside the verdict. */
    readonly audit?: { readonly kind: string };
  };
};

/** One knowledge item a tool call returned, by reference: a {@link RecalledItemRef}. */
export type KnowledgeReadRef = RecalledItemRef;

/** What the call's post-tool check did with the output that carried the items. */
export type KnowledgeReadStatus = "included" | "warned" | "redacted";

/**
 * Payload of a `knowledge_read` line: the knowledge items one tool call
 * returned to the model, by reference, on the call's span. At most 64 refs;
 * `more` counts the ones past the cap. Ids and versions only, never text.
 */
export type KnowledgeReadPayload = {
  readonly v: 1;
  readonly run: string;
  readonly toolUseId: string;
  readonly tool: string;
  readonly refs: readonly KnowledgeReadRef[];
  readonly more?: number;
  readonly status: KnowledgeReadStatus;
};

/**
 * Payload of a `people_projected` line: one projection of a person's profile notes into the
 * conversation, by reference. Ids, counts and closed values, never a note's words.
 */
export type PeopleProjectedPayload = {
  readonly projectionId: string;
  readonly slot: string;
  readonly kind: string;
  /** The grant the projection ran under (`pgr_…`), and its revision. */
  readonly grant: string;
  readonly rev: number;
  readonly purpose: string;
  readonly claimRefs: readonly string[];
  readonly withheld: { readonly count: number; readonly reasons: readonly string[] };
  readonly chars: number;
};

/** Payload of a `people_withheld` line: a slot that was not filled, and why, by code. */
export type PeopleWithheldPayload = { readonly slot: string; readonly reason: string };

/**
 * Whether a conversation used a person's profile: true iff any of its events is a
 * `people_projected` line. Typed by `kind` alone, so any parsed session log passes it.
 */
export function isPeopleTouched(events: ReadonlyArray<{ readonly kind?: unknown }>): boolean {
  return events.some((event) => event.kind === "people_projected");
}

/**
 * The kinds that say a person's profile was used: the log's own, and the trace's. The one
 * reader that asks a log on disk, control-records' `logMaySayUse`, has the same list.
 */
export const PEOPLE_USE_KINDS: readonly string[] = ["people_projected", "people_context"];

/**
 * Whether the text of a session log, or of the trace beside it, says that a person's profile
 * was used, all of it: a reader that takes only some of the lines asks this first. A log says
 * so with a `people_projected` line, and a trace with the `people_context` of each model call
 * that carried the notes. A line that may be one and does not parse counts as one.
 *
 * First consumers: the tests of what a run writes to its log. A reader of a log on disk asks
 * control-records' `logMaySayUse`, which also answers for one that can't be read whole.
 */
export function saysPeopleUse(text: string): boolean {
  const mayBeOne = (part: string): boolean => PEOPLE_USE_KINDS.some((kind) => part.includes(kind));
  if (!mayBeOne(text)) return false;
  return text.split("\n").some((line) => {
    if (!mayBeOne(line)) return false;
    try {
      const event = JSON.parse(line) as { readonly kind?: unknown } | null;
      return PEOPLE_USE_KINDS.some((kind) => event?.kind === kind);
    } catch {
      return true;
    }
  });
}
