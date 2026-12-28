/**
 * Wave 3 (B20) — the persistent human-review queue.
 *
 * CrewHaus generates review-worthy items in several places and used to drop
 * them on stdout: judge-abstained eval samples (`needs_human`, A3),
 * panel-entropy flags (`needs_review`, A2), rater disagreements distill cannot
 * label (B19), and `dataset mine`'s quarantined hard-case candidates. This
 * module gives them one durable home — `.crewhaus/review/queue.jsonl` — so
 * "items awaiting a human" survives the terminal scrollback.
 *
 * Storage is APPEND-ONLY JSONL (the same discipline as the feedback log): a
 * resolution appends an updated line for the same id and readers reduce
 * later-line-wins. Entry ids are DETERMINISTIC from the source key, so every
 * feeder is idempotent — re-running distill/mine (or re-reading the same eval
 * summary) never duplicates an item, and an id that already exists is skipped
 * even after it was resolved (a settled question stays settled).
 *
 * Entries are POINTERS, not payload copies: `sourceRef` names the run/sample,
 * session/turn, or dataset/sample the item came from; `context` carries a
 * short (already-redacted, caller-supplied) excerpt so `crewhaus review next`
 * can show the item without a join. The pure helpers (entry builders, guards,
 * formatters, next-selection) are all unit-testable; the three fs functions
 * take an explicit harness root.
 *
 * Lives in `@crewhaus/feedback-distill` (it moved out of `apps/cli`, which
 * re-exports it unchanged) because the DAEMON distill step needs the B19 tie
 * feeder: a split verdict captured by a channel/gateway daemon has no CLI
 * teardown to route it, and the queue is the only place it can surface.
 * Beside `node:fs`/`node:path` the module imports only the control records'
 * file primitives, which spawn nothing and open no socket, so a compiled
 * bundle carries it fine.
 *
 * An entry is resolved once, whichever surface asks: the resolver takes the
 * entry's claim (an exclusive create under `.crewhaus/run/control/claims/`)
 * before it writes anything, and the resolved line records who resolved it and
 * through which door.
 */

import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { SESSION_ID_RE } from "@crewhaus/control-contract";
import { controlPaths, harnessLedger, publishClaim, readClaim } from "@crewhaus/control-records";
import {
  LOG_MAX_BYTES,
  appendRegularFile,
  openRegularForAppend,
  readRegularText,
} from "@crewhaus/tool-safety/regular-file";

export const REVIEW_QUEUE_SCHEMA_VERSION = 1 as const;

export const REVIEW_KINDS = [
  "abstained",
  "needs_review",
  "rater_disagreement",
  "quarantine",
] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];

/** Where the item came from — exactly one of the three shapes is populated:
 *  {runId, sampleId} (eval), {sessionId, turn} (feedback), or
 *  {dataset, sampleId} (mined quarantine). */
export type ReviewSourceRef = {
  runId?: string;
  sampleId?: string;
  sessionId?: string;
  turn?: number;
  dataset?: string;
};

/**
 * The conversation an entry's `context` quotes, where `sourceRef` does not name it. Kept
 * beside the reference, never in it: the entry's id is made of `sourceRef`, and one that
 * names a session's turn there is an entry a rating settles.
 */
export type ReviewOrigin = { sessionId: string };

export type ReviewStatus = "open" | "resolved";

export type ReviewQueueEntry = {
  schemaVersion: 1;
  /** Deterministic from (kind, sourceRef) — the idempotency key. */
  id: string;
  kind: ReviewKind;
  sourceRef: ReviewSourceRef;
  /** Set by a feeder whose `context` quotes a conversation `sourceRef` does not name. */
  origin?: ReviewOrigin;
  /** ISO 8601 — when the item was enqueued. */
  ts: string;
  status: ReviewStatus;
  /** The human's verdict/note, present once resolved. */
  resolution?: string;
  /** ISO 8601 — when the item was resolved. */
  resolvedTs?: string;
  /** Who resolved it, as a stored actor (a member id, or a keyed digest of the local user). */
  resolvedBy?: string;
  /** The door it was resolved through (`home`, `cli`, …). */
  via?: string;
  /** Short display excerpt (sample input, vote split, mine signal) — already
   *  redacted by the feeder; never the full payload. */
  context?: string;
};

export const REVIEW_QUEUE_SUBDIR = join(".crewhaus", "review");

/** The queue is `0600` when it is made here. */
const QUEUE_OPEN = { mode: 0o600 } as const;

/** The queue file under a harness root. */
export function reviewQueuePath(rootDir: string): string {
  return join(rootDir, REVIEW_QUEUE_SUBDIR, "queue.jsonl");
}

/** Fold arbitrary source-key material into an id-safe token. */
function idToken(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]+/g, "_");
}

/** Deterministic entry id — the idempotency key feeders rely on. */
export function reviewEntryId(kind: ReviewKind, ref: ReviewSourceRef): string {
  const parts: string[] = [];
  if (ref.runId !== undefined) parts.push(idToken(ref.runId));
  if (ref.dataset !== undefined) parts.push(idToken(ref.dataset));
  if (ref.sessionId !== undefined) parts.push(idToken(ref.sessionId));
  if (ref.turn !== undefined) parts.push(`t${ref.turn}`);
  if (ref.sampleId !== undefined) parts.push(idToken(ref.sampleId));
  return `rev_${kind}_${parts.join("_")}`;
}

/** Narrow an arbitrary parsed JSONL value to a ReviewQueueEntry (torn or
 *  hand-mangled lines are dropped by the reader, never thrown on). */
export function isReviewQueueEntry(value: unknown): value is ReviewQueueEntry {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v["schemaVersion"] !== 1) return false;
  if (typeof v["id"] !== "string" || v["id"] === "") return false;
  if (!REVIEW_KINDS.includes(v["kind"] as ReviewKind)) return false;
  if (typeof v["sourceRef"] !== "object" || v["sourceRef"] === null) return false;
  if (typeof v["ts"] !== "string") return false;
  if (v["status"] !== "open" && v["status"] !== "resolved") return false;
  return true;
}

function parseQueueLines(text: string): ReviewQueueEntry[] {
  const out: ReviewQueueEntry[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isReviewQueueEntry(parsed)) out.push(parsed);
    } catch {
      // torn line — skip
    }
  }
  return out;
}

/**
 * Read the queue as its reduced view: one entry per id (the LAST line for an
 * id wins — that is how a resolution supersedes the open entry), in
 * first-enqueued order.
 */
export function readReviewQueue(rootDir: string): ReviewQueueEntry[] {
  const path = reviewQueuePath(rootDir);
  if (!existsSync(path)) return [];
  const byId = new Map<string, ReviewQueueEntry>();
  for (const entry of parseQueueLines(readRegularText(path, LOG_MAX_BYTES))) {
    // Map.set on an existing key keeps the original insertion position:
    // later lines win on VALUE, first-enqueued order wins on ORDER.
    byId.set(entry.id, entry);
  }
  return [...byId.values()];
}

/**
 * Append entries the queue has not seen yet. Idempotent by id: an id already
 * present (open OR resolved) is skipped, and duplicate ids within one batch
 * collapse to the first. Returns the added/skipped tally so feeders can log
 * honestly.
 */
export function enqueueReviewEntries(
  rootDir: string,
  entries: ReadonlyArray<ReviewQueueEntry>,
): { added: number; skipped: number } {
  const existing = new Set(readReviewQueue(rootDir).map((e) => e.id));
  const fresh: ReviewQueueEntry[] = [];
  for (const e of entries) {
    if (existing.has(e.id)) continue;
    existing.add(e.id);
    fresh.push(e);
  }
  if (fresh.length > 0) {
    mkdirSync(join(rootDir, REVIEW_QUEUE_SUBDIR), { recursive: true });
    appendRegularFile(
      reviewQueuePath(rootDir),
      `${fresh.map((e) => JSON.stringify(e)).join("\n")}\n`,
      QUEUE_OPEN,
    );
  }
  return { added: fresh.length, skipped: entries.length - fresh.length };
}

/** Who resolves an entry, as the resolved line records it: a stored actor and a door. */
export type ReviewActor = { readonly by: string; readonly via: string };

/** Who took an entry first, as its claim says. */
export type ReviewClaimHolder = {
  readonly by?: string;
  readonly via?: string;
  readonly at: string;
};

export type ReviewClaimAnswer =
  | { readonly outcome: "claimed" }
  | { readonly outcome: "taken"; readonly winner: ReviewClaimHolder }
  | { readonly outcome: "unavailable"; readonly reason: string };

/** How long a claim holds an entry that nothing resolved: its taker is gone by then. */
export const REVIEW_CLAIM_STALE_MS = 10 * 60_000;

/** At most this many takers may leave an entry claimed and unresolved. */
const REVIEW_CLAIM_TAKEOVERS = 8;

/**
 * The claim's name for an entry: a digest of its id, which may be longer than a claim's
 * name and hold runs of characters a name does not.
 */
export function reviewClaimName(id: string, takeover = 0): string {
  const digest = createHash("sha256").update(id, "utf8").digest("hex").slice(0, 40);
  return `review/r${digest}${takeover === 0 ? "" : `.${takeover}`}`;
}

/** The claims beside every other control claim of the harness. */
function reviewClaims(rootDir: string) {
  return harnessLedger(rootDir, { file: join(controlPaths(rootDir).controlDir, "review.jsonl") });
}

function holderOf(content: {
  readonly at: string;
  readonly record: Readonly<Record<string, unknown>>;
}): ReviewClaimHolder {
  const { by, via, at } = content.record;
  return {
    ...(typeof by === "string" ? { by } : {}),
    ...(typeof via === "string" ? { via } : {}),
    at: typeof at === "string" ? at : content.at,
  };
}

/**
 * Take an entry for one resolver, before it writes anything: `claimed` for the first,
 * `taken` naming the holder for everyone else. A claim {@link REVIEW_CLAIM_STALE_MS} old
 * whose entry is still open was left by a taker that never finished; the next resolver
 * takes it over, again exclusively. The claim holds ids only. A queue that can't take the
 * resolution is `unavailable`, and nothing is claimed.
 */
export function claimReviewEntry(
  rootDir: string,
  id: string,
  opts: { readonly at: string; readonly actor?: ReviewActor },
): ReviewClaimAnswer {
  try {
    closeSync(openRegularForAppend(reviewQueuePath(rootDir), QUEUE_OPEN));
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return { outcome: "unavailable", reason: `the review queue can't take a resolution: ${why}` };
  }
  const ledger = reviewClaims(rootDir);
  const record = { id, at: opts.at, ...(opts.actor !== undefined ? { ...opts.actor } : {}) };
  for (let takeover = 0; takeover <= REVIEW_CLAIM_TAKEOVERS; takeover++) {
    const name = reviewClaimName(id, takeover);
    const published = publishClaim(ledger, name, record);
    if (published.ok) return { outcome: "claimed" };
    if (published.code !== "exists") return { outcome: "unavailable", reason: published.reason };
    const held = readClaim(ledger, name);
    if (!held.ok) return { outcome: "unavailable", reason: held.reason };
    const winner = holderOf(held.content);
    const age = Date.parse(opts.at) - Date.parse(winner.at);
    const stillOpen = readReviewQueue(rootDir).find((entry) => entry.id === id)?.status === "open";
    if (!stillOpen || !(age > REVIEW_CLAIM_STALE_MS)) return { outcome: "taken", winner };
  }
  return {
    outcome: "unavailable",
    reason: "this item was claimed and left unresolved too often; resolve it by hand",
  };
}

export type ResolveReviewResult =
  | { outcome: "resolved"; entry: ReviewQueueEntry }
  | { outcome: "already-resolved"; entry: ReviewQueueEntry; winner?: ReviewClaimHolder }
  | { outcome: "not-found" }
  /** The entry's claim could not be taken or read, so nothing was written. */
  | { outcome: "unavailable"; reason: string };

/**
 * Close one item: take its claim, then append an updated line (status resolved, the
 * human's resolution, and who and where when `actor` says). Append-only — the open line
 * stays in the file as the audit trail; readers reduce to the resolution. Of two
 * resolvers one appends; the other is `already-resolved`. `claimed`: the caller took the
 * entry's claim itself ({@link claimReviewEntry}).
 */
export function resolveReviewEntry(
  rootDir: string,
  id: string,
  resolution: string,
  resolvedTs: string,
  actor?: ReviewActor,
  opts: { readonly claimed?: boolean } = {},
): ResolveReviewResult {
  const entry = readReviewQueue(rootDir).find((e) => e.id === id);
  if (entry === undefined) return { outcome: "not-found" };
  if (entry.status === "resolved") return { outcome: "already-resolved", entry };
  if (opts.claimed !== true) {
    const claim = claimReviewEntry(rootDir, id, {
      at: resolvedTs,
      ...(actor !== undefined ? { actor } : {}),
    });
    if (claim.outcome === "taken") {
      return { outcome: "already-resolved", entry, winner: claim.winner };
    }
    if (claim.outcome === "unavailable") return claim;
  }
  const updated: ReviewQueueEntry = {
    ...entry,
    status: "resolved",
    resolution,
    resolvedTs,
    ...(actor !== undefined ? { resolvedBy: actor.by, via: actor.via } : {}),
  };
  appendRegularFile(reviewQueuePath(rootDir), `${JSON.stringify(updated)}\n`, QUEUE_OPEN);
  return { outcome: "resolved", entry: updated };
}

/** The oldest open entry (enqueue ts, then file order), optionally filtered
 *  by kind. Undefined when the queue is clear. */
export function nextOpenEntry(
  entries: ReadonlyArray<ReviewQueueEntry>,
  kind?: ReviewKind,
): ReviewQueueEntry | undefined {
  let best: ReviewQueueEntry | undefined;
  for (const e of entries) {
    if (e.status !== "open") continue;
    if (kind !== undefined && e.kind !== kind) continue;
    if (best === undefined || e.ts < best.ts) best = e;
  }
  return best;
}

// -------- feeders --------

function makeEntry(
  kind: ReviewKind,
  sourceRef: ReviewSourceRef,
  ts: string,
  context?: string,
  origin?: ReviewOrigin,
): ReviewQueueEntry {
  return {
    schemaVersion: REVIEW_QUEUE_SCHEMA_VERSION,
    id: reviewEntryId(kind, sourceRef),
    kind,
    sourceRef,
    ...(origin !== undefined ? { origin } : {}),
    ts,
    status: "open",
    ...(context !== undefined ? { context } : {}),
  };
}

const sessionIdOf = (value: unknown): string | undefined => {
  const id = (value as { sessionId?: unknown } | null | undefined)?.sessionId;
  return typeof id === "string" && SESSION_ID_RE.test(id) ? id : undefined;
};

/**
 * The conversation an entry's `context` quotes: its own (`sourceRef`), else the one its feeder
 * recorded (`origin`). `undefined` when it quotes none. `{}` when it quotes one that is not
 * named: a mined case always quotes what a person wrote, so a reader that may not read every
 * conversation here withholds its text. The entry is a line of a file, so nothing in it is
 * taken for the shape its type says.
 *
 * First consumers: Home's review queue and the attention list, for the text they quote.
 */
export function quotedConversationOf(
  entry: Pick<ReviewQueueEntry, "kind" | "sourceRef" | "origin">,
): { readonly session?: string } | undefined {
  const session = sessionIdOf(entry.sourceRef) ?? sessionIdOf(entry.origin);
  if (session !== undefined) return { session };
  return entry.kind === "quarantine" ? {} : undefined;
}

/**
 * Eval feeder (A3/A2 → B20): one `abstained` entry per needs_human sample id
 * and one `needs_review` entry per panel-flagged sample id, keyed on
 * (runId, sampleId). `contextForSample` supplies a short display excerpt
 * (the CLI passes the clipped sample input from the triage tap).
 *
 * Keyed PER RUN deliberately (unlike the distill/mine feeders, whose source
 * artifacts are stable across re-reads): each eval run produces a FRESH
 * agent output for the sample, and a judge abstaining on the new output is a
 * genuinely new question for a human. Coalescing on (dataset, sampleId)
 * would let one resolved verdict permanently swallow every later run's
 * distinct abstentions ("a settled question stays settled" is id-scoped).
 * The cost is that a chronically-abstaining sample enqueues one open item
 * per run until the sample/grader is fixed — resolve the items or fix the
 * instrument; the queue is honest about the recurring flow.
 */
export function entriesFromEvalRun(opts: {
  runId: string;
  needsHumanSampleIds?: ReadonlyArray<string>;
  needsReviewSampleIds?: ReadonlyArray<string>;
  contextForSample?: (sampleId: string) => string | undefined;
  ts: string;
}): ReviewQueueEntry[] {
  const out: ReviewQueueEntry[] = [];
  const push = (kind: ReviewKind, ids: ReadonlyArray<string> | undefined): void => {
    for (const sampleId of ids ?? []) {
      const context = opts.contextForSample?.(sampleId);
      out.push(makeEntry(kind, { runId: opts.runId, sampleId }, opts.ts, context));
    }
  };
  push("abstained", opts.needsHumanSampleIds);
  push("needs_review", opts.needsReviewSampleIds);
  return out;
}

/** The shape distill's B19 tie report shares with the queue feeder. */
export type RaterTie = {
  sessionId: string;
  turnNumber: number;
  votes: ReadonlyArray<{ rater: string; score: number; thumbs?: "up" | "down" }>;
};

/**
 * Distill feeder (B19 → B20): one `rater_disagreement` entry per unresolved
 * split verdict, keyed on (sessionId, turn) so re-distilling the same corpus
 * is a no-op. The context lists each rater's verdict — the raters were
 * already redacted by distill's B23 pass before the tie reached here.
 */
export function entriesFromRaterTies(
  ties: ReadonlyArray<RaterTie>,
  opts: { ts: string },
): ReviewQueueEntry[] {
  return ties.map((t) => {
    const votes = t.votes
      .map(
        (v) => `${v.rater === "" ? "(unattributed)" : v.rater}: ${v.thumbs ?? v.score.toFixed(2)}`,
      )
      .join(", ");
    return makeEntry(
      "rater_disagreement",
      { sessionId: t.sessionId, turn: t.turnNumber },
      opts.ts,
      `split verdict — ${votes}`,
    );
  });
}

/**
 * Mine feeder (B20): one `quarantine` POINTER per staged candidate, keyed on
 * (dataset, sampleId). The quarantine JSONL stays the payload store — the
 * queue only points at it (never duplicates the sample), with the redacted
 * input excerpt + signal as display context, and the conversation that excerpt is
 * from as the entry's `origin`.
 */
export function entriesFromQuarantine(
  samples: ReadonlyArray<{ id: string; input: string; metadata?: Record<string, unknown> }>,
  opts: { dataset: string; ts: string },
): ReviewQueueEntry[] {
  return samples.map((s) => {
    const signal = typeof s.metadata?.["signal"] === "string" ? `[${s.metadata["signal"]}] ` : "";
    const excerpt = s.input.length > 80 ? `${s.input.slice(0, 80)}…` : s.input;
    const sessionId = sessionIdOf(s.metadata);
    return makeEntry(
      "quarantine",
      { dataset: opts.dataset, sampleId: s.id },
      opts.ts,
      `${signal}${excerpt}`,
      sessionId !== undefined ? { sessionId } : undefined,
    );
  });
}

// -------- formatting --------

/** One-line source description for the list view. */
export function describeSourceRef(ref: ReviewSourceRef): string {
  if (ref.sessionId !== undefined && ref.turn !== undefined) {
    return `${ref.sessionId} turn ${ref.turn}`;
  }
  if (ref.runId !== undefined) {
    return `${ref.runId}${ref.sampleId !== undefined ? ` sample ${ref.sampleId}` : ""}`;
  }
  if (ref.dataset !== undefined) {
    return `${ref.dataset}${ref.sampleId !== undefined ? ` sample ${ref.sampleId}` : ""}`;
  }
  return ref.sampleId ?? "(unknown source)";
}

/** The `review list` rendering (already filtered by the caller). */
export function formatReviewList(entries: ReadonlyArray<ReviewQueueEntry>): string {
  if (entries.length === 0) {
    return (
      "review queue is empty — eval abstentions/panel flags, rater disagreements, and\n" +
      "mined quarantine candidates land in .crewhaus/review/queue.jsonl as they occur.\n"
    );
  }
  const open = entries.filter((e) => e.status === "open").length;
  const lines = [`${entries.length} review item(s) (${open} open):`];
  for (const e of entries) {
    const context = e.context !== undefined ? ` — ${e.context}` : "";
    const resolution =
      e.status === "resolved" && e.resolution !== undefined ? ` (${e.resolution})` : "";
    lines.push(`  [${e.status}] ${e.id}`);
    lines.push(`      ${e.kind}: ${describeSourceRef(e.sourceRef)}${context}${resolution}`);
  }
  lines.push("");
  lines.push(
    "review one with `crewhaus review next`, or close with `crewhaus review resolve <id>`.",
  );
  return `${lines.join("\n")}\n`;
}

/** The `review next` single-item detail block. */
export function formatReviewItem(entry: ReviewQueueEntry): string {
  const lines = [
    `review item ${entry.id}`,
    `  kind:    ${entry.kind}`,
    `  source:  ${describeSourceRef(entry.sourceRef)}`,
    `  since:   ${entry.ts}`,
  ];
  if (entry.context !== undefined) lines.push(`  context: ${entry.context}`);
  return `${lines.join("\n")}\n`;
}
