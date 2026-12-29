/**
 * Loop contract 0.4 (Batch C, G11) — the channel-generic pending-approval
 * surface.
 *
 * When a tool permission resolves to `ask` on a NON-interactive surface with
 * `permissions.ask_mode: "pause"` (the default), the run no longer collapses
 * the ask to a deny: it persists a {@link PendingApproval}, surfaces it to a
 * human (a Slack Approve/Deny message, or a text fallback for adapters without
 * interactive buttons), and PARKS until the decision arrives out-of-band (a
 * Slack button, the `crewhaus approvals grant|deny` CLI verb, or any other
 * approval surface writing to the same store).
 *
 * This module is the channel-generic half — the store contract, an in-memory
 * default store, and the park and prompt primitives. Every collaborator (the
 * Slack block-kit builder, the durable audit sink, the trace bus) is reached
 * through a MINIMAL STRUCTURAL SEAM so this package neither imports a specific
 * adapter nor the audit-log/trace-event-bus packages (mirrors the
 * `JustificationAuditSink` seam runtime-core declares to avoid a dependency
 * cycle). A button click is decided by `createApprovalActions`
 * (`./approval-actions`), as the member the clicker is linked to. The
 * Slack-specific block-kit + interaction parsing lives in
 * `@crewhaus/channel-adapter-slack`; the daemon wiring (gateway action route,
 * boot-time store construction) is emitted by `@crewhaus/target-channel-bot`.
 *
 * A card offers an in-channel grant only when the whole request fits on it
 * ({@link fitsCard}); otherwise it says where to review it in full.
 *
 * Catalog layer: R8 (channel boundary), G11 (generalized pending-approval).
 */

import { hostname } from "node:os";
import { type ApproverRead, readApproverProjection } from "@crewhaus/control-records";

/** The two terminal decisions an approval can reach. */
export type ApprovalDecision = "grant" | "deny";

/** Lifecycle status: `pending` until a decision is recorded. */
export type ApprovalStatus = "pending" | ApprovalDecision;

/**
 * The fields a caller supplies when parking a new approval. `context` is an
 * OPAQUE channel-resume blob — the generated session-router stashes the
 * inbound event it needs to re-drive + reply here, and this package never
 * inspects it (keeping it free of any adapter's event type).
 */
export type NewPendingApproval = {
  readonly toolName: string;
  readonly inputPreview: string;
  readonly surface: string;
  readonly sessionId: string;
  readonly context?: unknown;
};

/**
 * 0.7.1 — one path a parked call names, and the absolute place(s) it lands:
 * the entry itself and, when that is a symlink, its target. What a grant
 * covers: the call is asked again if it lands anywhere else by the time it
 * resumes. Mirrors `@crewhaus/session-store`'s `ApprovalPlace`.
 */
export type ApprovalPlace = {
  readonly path: string;
  readonly at: ReadonlyArray<string>;
};

/** 0.9.0 — the sensitivity a parked request may carry, as the card reads it. */
export type ApprovalSensitivity = "internal" | "restricted" | "people";

/** 0.9.0 — where a request that does not fit the card is reviewed in full. */
export type ApprovalReview =
  | { readonly url: string }
  | { readonly host: string; readonly verb: string };

/**
 * 0.7.1 — the approval a park was asked in place of: the same call, granted
 * or still waiting, when a symlink on its path led somewhere else. Mirrors
 * `@crewhaus/session-store`'s `SupersededApproval`.
 */
export type SupersededApproval = {
  readonly id: string;
  readonly decision?: ApprovalDecision;
  /** Absent for an approval made before approvals recorded where a call lands. */
  readonly places?: ReadonlyArray<ApprovalPlace>;
};

/** A parked approval as stored: the {@link NewPendingApproval} plus identity,
 *  status, and decision provenance. */
export type PendingApproval = {
  readonly id: string;
  readonly toolName: string;
  readonly inputPreview: string;
  readonly surface: string;
  readonly sessionId: string;
  readonly context?: unknown;
  readonly status: ApprovalStatus;
  /** ISO-8601 creation timestamp. */
  readonly createdAt: string;
  /** ISO-8601 decision timestamp (present once resolved). */
  readonly decidedAt?: string;
  /** Free-form deciding identity (e.g. `"cli"`, `"slack:U0123"`). */
  readonly decidedBy?: string;
  /**
   * #383 — present (true) when the owner's `grant` also made a standing rule
   * (Slack's "Always allow", `crewhaus approvals grant --always`): a 30-day
   * allow for exactly this call.
   */
  readonly always?: boolean;
  /** 0.7.1 — where the call lands (runtime-parked approvals only). */
  readonly places?: ReadonlyArray<ApprovalPlace>;
  /** 0.7.1 — set when this asks again for a call approved where it landed before. */
  readonly supersedes?: SupersededApproval;
  /**
   * 0.9.0 — the lowest class that may decide it (`operator`, `maintainer`,
   * `owner`), when the runtime recorded one. Absent counts as `operator`.
   */
  readonly requiredClass?: "operator" | "maintainer" | "owner";
  /**
   * 0.9.0 — whether a grant also covers only one version of what the call acts
   * on (the tool reports one): `false` when the tool reports none. Absent on a
   * request parked before grants were bound.
   */
  readonly resourceVersionBound?: boolean;
  /** 0.9.0 — the run that parked it (runtime-parked approvals only). */
  readonly runId?: string;
  /** 0.9.0 — the door the decision came through (`home`, `cli`, `slack`, …). */
  readonly decidedVia?: string;
  /** 0.9.0 — the decider as a stored actor: a `prn_` member id or a keyed digest. */
  readonly decidedByPrincipal?: string;
  /** 0.9.0 — the request's sensitivity, when the runtime recorded one. */
  readonly sensitivity?: ApprovalSensitivity;
  /**
   * 0.9.0 — the whole request fits on the card ({@link fitsCard}): only then is
   * it granted in the channel. Absent counts as not fitting.
   */
  readonly fitsCard?: boolean;
};

/** Filter for {@link ApprovalStore.list}. */
export type ApprovalListFilter = {
  readonly status?: ApprovalStatus;
  readonly sessionId?: string;
};

/**
 * The durable seam a parked run and every approval surface (Slack button, CLI
 * verb, cf-worker) share. A single store instance is the rendezvous point: the
 * run persists+parks; a surface resolves; the run (or the channel resumer)
 * reads the decision back.
 *
 * A production, cross-process backend (session-store / SQLite) is downstream;
 * {@link InMemoryApprovalStore} is the single-process default the emitted
 * daemon wires today (the gateway action route and the parked turn live in the
 * same process).
 */
export interface ApprovalStore {
  /** Persist a new pending approval, minting its id + `createdAt`. */
  put(input: NewPendingApproval): Promise<PendingApproval>;
  /**
   * 0.9.0 — the session root the store keeps its files in, when it is the
   * runtime's file-backed store: where a click is decided. Absent on a store
   * that has none, which decides no click.
   */
  readonly rootDir?: string;
  /** Fetch by id, or `null` when unknown. */
  get(id: string): Promise<PendingApproval | null>;
  /**
   * Record a terminal decision. Returns the updated record ONLY when THIS call
   * transitioned it `pending` → decided; returns `null` when the id is unknown
   * OR was already decided. That makes resolution IDEMPOTENT at the effect
   * level — a duplicate resolve (a Slack button retry, two operators racing the
   * CLI verb) is a no-op the caller can treat as "nothing to ACK", so the FIRST
   * decision wins and the audit/trace/resume fire exactly once. Read the final
   * decision of an already-resolved approval with {@link get}.
   * `opts.always` marks a `grant` as a standing allow (#383).
   */
  resolve(
    id: string,
    decision: ApprovalDecision,
    by: string,
    opts?: { readonly always?: boolean },
  ): Promise<PendingApproval | null>;
  /** All approvals matching the filter (newest first), or all when unfiltered. */
  list(filter?: ApprovalListFilter): Promise<readonly PendingApproval[]>;
  /**
   * Resolve when the approval reaches a terminal decision. In a single-process
   * daemon this settles the instant `resolve()` runs (the action webhook, the
   * in-process CLI verb, or the text-fallback grant). An already-resolved id
   * settles immediately; an unknown id rejects.
   */
  waitFor(id: string): Promise<ApprovalDecision>;
}

/** Minimal durable-audit seam — structurally satisfied by `@crewhaus/audit-log`'s
 *  `AuditLog` (its `append({ kind, payload })`). Declared here, like
 *  runtime-core's `JustificationAuditSink`, so this package takes no audit-log
 *  dependency. `kind` is a plain string: the G11 approval kinds are not (yet)
 *  in audit-log's `AuditKind` union, and `openAuditLog` writes the kind
 *  verbatim without validating it. */
export type ApprovalAuditSink = {
  append(record: { readonly kind: string; readonly payload: unknown }): Promise<unknown>;
};

/** The two G11 trace events, structurally mirroring `@crewhaus/trace-event-bus`'s
 *  `ApprovalRequestedEvent` / `ApprovalResolvedEvent` (minus the envelope, which
 *  the bus stamps). A publish seam rather than a bus import keeps this package
 *  dependency-free; the caller passes `bus.publish({ ...bus.envelope(), ...ev })`. */
export type ApprovalTraceEvent =
  | {
      readonly kind: "approval_requested";
      readonly approvalId: string;
      readonly toolName: string;
      readonly surface: string;
    }
  | {
      readonly kind: "approval_resolved";
      readonly approvalId: string;
      readonly decision: ApprovalDecision;
      readonly by: string;
      /** #383 — true when the grant was recorded as a standing allow. */
      readonly always?: boolean;
    };

export type ApprovalTracePublish = (event: ApprovalTraceEvent) => void;

export type InMemoryApprovalStoreOptions = {
  /** Clock seam (tests). Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Id generator seam (tests). Defaults to `appr_<24 hex>`. */
  readonly genId?: () => string;
  /**
   * Maximum records retained. When exceeded, the OLDEST already-RESOLVED
   * records are evicted first (pending approvals are never evicted). Defaults
   * to 10_000.
   */
  readonly capacity?: number;
};

/**
 * In-process {@link ApprovalStore} default — a bounded map plus a per-id waiter
 * list so {@link waitFor} settles the moment {@link resolve} runs. Mirrors the
 * `InMemoryDedupStore` pattern from `@crewhaus/durable-state`: volatile, so a
 * daemon restart forgets parked approvals (a durable backend is the downstream
 * upgrade). Adequate for the single-process daemon where the parked turn and
 * the gateway action route share one heap.
 */
export class InMemoryApprovalStore implements ApprovalStore {
  private readonly records = new Map<string, PendingApproval>();
  private readonly waiters = new Map<string, Array<(d: ApprovalDecision) => void>>();
  private readonly now: () => number;
  private readonly genId: () => string;
  private readonly capacity: number;

  constructor(opts: InMemoryApprovalStoreOptions = {}) {
    this.now = opts.now ?? ((): number => Date.now());
    this.genId = opts.genId ?? defaultGenId;
    this.capacity = opts.capacity ?? 10_000;
  }

  put(input: NewPendingApproval): Promise<PendingApproval> {
    const record: PendingApproval = {
      id: this.genId(),
      toolName: input.toolName,
      inputPreview: input.inputPreview,
      surface: input.surface,
      sessionId: input.sessionId,
      ...(input.context !== undefined ? { context: input.context } : {}),
      status: "pending",
      createdAt: new Date(this.now()).toISOString(),
    };
    this.records.set(record.id, record);
    this.evictIfNeeded();
    return Promise.resolve(record);
  }

  get(id: string): Promise<PendingApproval | null> {
    return Promise.resolve(this.records.get(id) ?? null);
  }

  resolve(
    id: string,
    decision: ApprovalDecision,
    by: string,
    opts?: { readonly always?: boolean },
  ): Promise<PendingApproval | null> {
    const existing = this.records.get(id);
    if (existing === undefined) return Promise.resolve(null);
    // Idempotent: the first decision wins. A re-resolve is a no-op that returns
    // null (nothing to ACK) and never re-notifies waiters or re-fires effects.
    if (existing.status !== "pending") return Promise.resolve(null);
    const resolved: PendingApproval = {
      ...existing,
      status: decision,
      decidedAt: new Date(this.now()).toISOString(),
      decidedBy: by,
      // #383 — a standing allow only ever rides on a grant.
      ...(decision === "grant" && opts?.always === true ? { always: true } : {}),
    };
    this.records.set(id, resolved);
    const waiters = this.waiters.get(id);
    if (waiters !== undefined) {
      this.waiters.delete(id);
      for (const w of waiters) w(decision);
    }
    return Promise.resolve(resolved);
  }

  list(filter: ApprovalListFilter = {}): Promise<readonly PendingApproval[]> {
    const out: PendingApproval[] = [];
    // Map preserves insertion order (oldest → newest); collect matches then
    // reverse for newest-first. Insertion order is the reliable chronology —
    // `createdAt` has only millisecond resolution, so two approvals minted in
    // the same tick would otherwise tie.
    for (const r of this.records.values()) {
      if (filter.status !== undefined && r.status !== filter.status) continue;
      if (filter.sessionId !== undefined && r.sessionId !== filter.sessionId) continue;
      out.push(r);
    }
    out.reverse();
    return Promise.resolve(out);
  }

  waitFor(id: string): Promise<ApprovalDecision> {
    const existing = this.records.get(id);
    if (existing === undefined) {
      return Promise.reject(new Error(`unknown approval: ${id}`));
    }
    if (existing.status !== "pending") return Promise.resolve(existing.status);
    return new Promise<ApprovalDecision>((resolve) => {
      const list = this.waiters.get(id) ?? [];
      list.push(resolve);
      this.waiters.set(id, list);
    });
  }

  private evictIfNeeded(): void {
    if (this.records.size <= this.capacity) return;
    // Evict oldest RESOLVED records first (insertion order == roughly age);
    // never evict a pending approval, or a park would lose its rendezvous.
    for (const [id, r] of this.records) {
      if (this.records.size <= this.capacity) break;
      if (r.status !== "pending") this.records.delete(id);
    }
  }
}

/** `bytes` random bytes as lowercase hex, from the platform's CSPRNG. */
function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

function defaultGenId(): string {
  // 24 hex chars of randomness — id collisions are the store's rendezvous key.
  return `appr_${randomHex(12)}`;
}

/** Default one-line preview of a tool's input for the approval prompt — JSON,
 *  truncated, and never throwing on a non-serializable input. */
export function previewApprovalInput(input: unknown, max = 200): string {
  let text: string;
  try {
    text = JSON.stringify(input) ?? String(input);
  } catch {
    text = String(input);
  }
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** The channel-generic text every non-interactive adapter falls back to when it
 *  cannot render Approve/Deny buttons. A request about people (`sensitivity`) is allowed
 *  once, never from now on, and its input is not shown where it is decided. */
export function approvalFallbackText(
  approvalId: string,
  sensitivity?: ApprovalSensitivity,
): string {
  if (sensitivity === "people") {
    return `approval pending — run \`crewhaus approvals grant ${approvalId}\` to allow it once, or \`deny\`; what it sent stays hidden, since this conversation used private notes`;
  }
  return `approval pending — run \`crewhaus approvals grant ${approvalId}\` (or \`deny\`) to decide; \`--always\` makes a 30-day rule for exactly this call when the owner runs it, and anyone else's allows it once and asks the owner`;
}

/** The longest a request's input may be, as JSON, and still be granted on the card. */
export const CARD_INPUT_MAX = 200;
/** The longest a request's places may be, in words, and still be granted on the card. */
export const CARD_PLACES_MAX = 2_000;

/**
 * 0.9.0 — whether the whole request fits on a card, so a person sees all of what
 * they approve there: its input as JSON in {@link CARD_INPUT_MAX} characters (the
 * preview's own cut), where it lands in {@link CARD_PLACES_MAX} (the card's cut),
 * and a sensitivity other than `people`. An input that cannot be written as JSON
 * does not fit.
 */
export function fitsCard(
  input: unknown,
  approval: Pick<PendingApproval, "places" | "supersedes" | "sensitivity">,
): boolean {
  let text: string | undefined;
  try {
    text = JSON.stringify(input);
  } catch {
    return false;
  }
  if (text === undefined || text.length > CARD_INPUT_MAX) return false;
  const places = approvalPlacesText(approval);
  if (places !== undefined && places.length > CARD_PLACES_MAX) return false;
  return approval.sensitivity !== "people";
}

/** Home's list of requests waiting on a person, under the address the owner set. */
export const HOME_REVIEW_PATH = "/#/home/needs-you?type=approvals";

/**
 * Where a request that does not fit the card is reviewed: Home, when the harness's
 * approver projection carries its address, else this host and the CLI verb.
 */
export function approvalReview(
  approvalId: string,
  harnessDir: string,
  approvers: (harnessDir: string) => ApproverRead = readApproverProjection,
): ApprovalReview {
  let homeUrl: string | undefined;
  try {
    const read = approvers(harnessDir);
    homeUrl = read.state === "present" ? read.projection.homeUrl : undefined;
  } catch {
    homeUrl = undefined;
  }
  return homeUrl !== undefined
    ? { url: `${homeUrl}${HOME_REVIEW_PATH}` }
    : { host: hostname(), verb: `crewhaus approvals show ${approvalId}` };
}

/** How many posted cards this process remembers the reply of, oldest out. */
export const POSTED_APPROVALS_KEPT = 256;

/**
 * A posted card's reply closure, by approval id: what a later follow-up is sent with,
 * and whether the card was posted with buttons (only an adapter that takes clicks does).
 */
const posted = new Map<
  string,
  { readonly sendText: (text: string) => Promise<void>; readonly interactive: boolean }
>();

function rememberPosted(
  id: string,
  sendText: (text: string) => Promise<void>,
  interactive: boolean,
): void {
  posted.delete(id);
  posted.set(id, { sendText, interactive });
  while (posted.size > POSTED_APPROVALS_KEPT) {
    const oldest = posted.keys().next().value;
    if (oldest === undefined) break;
    posted.delete(oldest);
  }
}

/** The ids of the cards this process posted and has not followed up, oldest first. */
export function postedApprovalIds(): string[] {
  return [...posted.keys()];
}

/** The reply closure of a posted card, or `undefined`. */
export function postedReply(id: string): ((text: string) => Promise<void>) | undefined {
  return posted.get(id)?.sendText;
}

/** Whether a posted card was posted with buttons; `false` for a text card or an unknown id. */
export function postedInteractively(id: string): boolean {
  return posted.get(id)?.interactive === true;
}

/** Forget a posted card: it was decided, or followed up. */
export function forgetPosted(id: string): void {
  posted.delete(id);
}

/** Test seam: forget every posted card, as a restart does. */
export function _resetPostedApprovalsForTest(): void {
  posted.clear();
}

/** `<path> -> <place> and <place>` for each path, `; `-separated. */
function describeApprovalPlaces(places: ReadonlyArray<ApprovalPlace>): string {
  return places.map((p) => `${p.path} -> ${p.at.join(" and ")}`).join("; ");
}

/**
 * 0.7.1 — where a parked call lands, and, when it is asked again because a
 * symlink on its path has moved, where the approval it stands in for was
 * made: what tells an operator this card from one they already decided.
 * `undefined` when the approval records neither (one parked through the
 * channel store, or before approvals were bound to a place).
 */
export function approvalPlacesText(
  approval: Pick<PendingApproval, "places" | "supersedes">,
): string | undefined {
  const lines: string[] = [];
  // The line that tells this card from the one already decided goes first,
  // so a surface that cuts a long text keeps it.
  const before = approval.supersedes;
  if (before !== undefined) {
    const was = before.decision === "grant" ? "granted" : "requested";
    const where =
      before.places !== undefined && before.places.length > 0
        ? describeApprovalPlaces(before.places)
        : "the input as written";
    lines.push(
      `asked again: approval ${before.id} was ${was} for ${where}, and a symlink on the path now leads elsewhere`,
    );
  }
  if (approval.places !== undefined && approval.places.length > 0) {
    lines.push(`lands at: ${describeApprovalPlaces(approval.places)}`);
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

/**
 * Surface a parked approval to the human. When `postInteractive` is provided
 * (the adapter supports Approve/Deny buttons — Slack), it renders the
 * interactive message; otherwise it sends {@link approvalFallbackText} through
 * `sendText`, which every adapter supports. Returns whether the interactive
 * path was taken plus the posted message ts (when the adapter reports one).
 *
 * The card is told whether the whole request fits on it (`fitsCard`), the class
 * it needs, and where to review it otherwise (`review`, from the approver
 * projection at `harnessDir`, the working directory by default). Either way
 * `sendText` is kept for the approval id, with whether the card had buttons, so a
 * decision made elsewhere can be followed up in the same thread
 * ({@link POSTED_APPROVALS_KEPT} kept, oldest out).
 */
export async function postApprovalPrompt(args: {
  readonly pending: PendingApproval;
  readonly sendText: (text: string) => Promise<void>;
  readonly postInteractive?: (approval: {
    readonly approvalId: string;
    readonly toolName: string;
    readonly inputPreview: string;
    readonly surface: string;
    /** 0.7.1 — {@link approvalPlacesText}: where the call lands, and why it is asked again. */
    readonly landsAt?: string;
    /** 0.9.0 — {@link fitsCard}: the card offers a grant only when it is true. */
    readonly fitsCard?: boolean;
    /** 0.9.0 — the lowest class that may decide it. */
    readonly requiredClass?: "operator" | "maintainer" | "owner";
    /** 0.9.0 — where to review it in full. */
    readonly review?: ApprovalReview;
    /** 0.9.0 — its input is private: the card says where to decide it, and not that it is shown there. */
    readonly inputHidden?: true;
  }) => Promise<{ messageTs?: string }>;
  /** 0.9.0 — the harness whose approver projection names Home's address; default the working directory. */
  readonly harnessDir?: string;
  /** 0.9.0 — the projection reader (tests). */
  readonly approvers?: (harnessDir: string) => ApproverRead;
}): Promise<{ interactive: boolean; messageTs?: string }> {
  const p = args.pending;
  const landsAt = approvalPlacesText(p);
  rememberPosted(p.id, args.sendText, args.postInteractive !== undefined);
  if (args.postInteractive !== undefined) {
    const review = approvalReview(p.id, args.harnessDir ?? process.cwd(), args.approvers);
    const res = await args.postInteractive({
      approvalId: p.id,
      toolName: p.toolName,
      inputPreview: p.inputPreview,
      surface: p.surface,
      ...(landsAt !== undefined ? { landsAt } : {}),
      fitsCard: p.fitsCard === true,
      ...(p.requiredClass !== undefined ? { requiredClass: p.requiredClass } : {}),
      review,
      ...(p.sensitivity === "people" ? { inputHidden: true as const } : {}),
    });
    return {
      interactive: true,
      ...(res.messageTs !== undefined ? { messageTs: res.messageTs } : {}),
    };
  }
  const text = approvalFallbackText(p.id, p.sensitivity);
  await args.sendText(landsAt === undefined ? text : `${text}\n${landsAt}`);
  return { interactive: false };
}

/**
 * Build the `askApproval` prompter the runtime calls when a tool resolves to
 * `ask` on a paused surface — the exact `(toolName, input) => Promise<boolean>`
 * shape runtime-core's permission loop expects. It parks a {@link
 * PendingApproval}, publishes `approval_requested`, surfaces it via `notify`
 * (Slack buttons or text fallback), then AWAITS the store's decision and maps
 * `grant` → proceed / `deny` → block.
 *
 * NOTE (downstream seam): runtime-core does not yet accept an injected
 * `askApproval` in single-turn/channel mode (it wires one only in REPL mode);
 * the single-turn park path + resume token are the runtime half of G11. This
 * prompter is the channel half it will call — and the unit of the park→resume
 * e2e, driven directly against a scripted store.
 */
export function createApprovalPrompter(deps: {
  readonly store: ApprovalStore;
  readonly surface: string;
  readonly sessionId: string;
  /** Surface the parked approval to the human (usually `postApprovalPrompt`). */
  readonly notify: (pending: PendingApproval) => Promise<void>;
  readonly publish?: ApprovalTracePublish;
  readonly previewInput?: (input: unknown) => string;
  readonly context?: unknown;
}): (toolName: string, input: unknown) => Promise<boolean> {
  const preview = deps.previewInput ?? previewApprovalInput;
  return async (toolName: string, input: unknown): Promise<boolean> => {
    const pending = await deps.store.put({
      toolName,
      inputPreview: preview(input),
      surface: deps.surface,
      sessionId: deps.sessionId,
      ...(deps.context !== undefined ? { context: deps.context } : {}),
    });
    deps.publish?.({
      kind: "approval_requested",
      approvalId: pending.id,
      toolName,
      surface: deps.surface,
    });
    await deps.notify(pending);
    const decision = await deps.store.waitFor(pending.id);
    return decision === "grant";
  };
}

// ---------------------------------------------------------------------------
// Loop contract 0.4 (G11) — bridging the channel store to the RUNTIME store.
// ---------------------------------------------------------------------------

/**
 * The slice of `@crewhaus/session-store`'s `PendingApprovalStore` this bridge
 * needs. Declared STRUCTURALLY rather than imported so `channel-adapter-base`
 * gains no dependency on the session store (and no cycle): the emitted daemon
 * injects the concrete store it already builds for `runChatLoop`.
 */
export type RuntimeApprovalRecord = {
  readonly id: string;
  readonly toolName: string;
  readonly inputHash: string;
  readonly input: unknown;
  readonly runId: string;
  readonly sessionId: string;
  readonly surface: string;
  readonly createdAt: string;
  readonly decision?: "grant" | "deny";
  readonly decidedBy?: string;
  readonly decidedAt?: string;
  readonly consumedAt?: string;
  /** #383 — the grant is a standing allow (unconsumed; a rule covers the tool). */
  readonly always?: boolean;
  /** 0.7.1 — where the call lands; read defensively, it comes from a file. */
  readonly places?: ReadonlyArray<ApprovalPlace>;
  /** 0.7.1 — the approval this one asks again in place of. */
  readonly supersedes?: SupersededApproval;
  /** 0.9.0 — the lowest class that may decide it; read defensively, it comes from a file. */
  readonly requiredClass?: string;
  /**
   * 0.9.0 — what a grant on it is good for. Read defensively, and only for
   * `resourceRevisionBound`: the rest is the runtime's to check.
   */
  readonly binding?: { readonly resourceRevisionBound?: unknown };
  /** 0.9.0 — the door the decision came through; read defensively. */
  readonly decidedVia?: string;
  /** 0.9.0 — the decider as a stored actor; read defensively. */
  readonly decidedByPrincipal?: string;
  /** 0.9.0 — the request's sensitivity; read defensively. */
  readonly sensitivity?: string;
};

export type RuntimeApprovalStoreLike = {
  /** 0.9.0 — the session root the store keeps its files in. */
  readonly rootDir?: string;
  persist(approval: RuntimeApprovalRecord): Promise<void>;
  get(toolName: string, inputHash: string): Promise<RuntimeApprovalRecord | null>;
  resolve(
    id: string,
    decision: ApprovalDecision,
    by: string,
    opts?: { readonly always?: boolean },
  ): Promise<RuntimeApprovalRecord | null>;
  list(): Promise<RuntimeApprovalRecord[]>;
};

export type RuntimeBackedApprovalStoreOptions = {
  /** Mints ids for `put()`. Defaults to the runtime's `appr_<16 hex>` shape. */
  readonly genId?: () => string;
  /** Poll interval for `waitFor`. Defaults to 1s. */
  readonly waitForPollMs?: number;
  readonly now?: () => Date;
};

/** Well-formed places only: the runtime's record is a line in a file. */
function placesOf(value: unknown): ReadonlyArray<ApprovalPlace> | undefined {
  if (!Array.isArray(value)) return undefined;
  const places: ApprovalPlace[] = [];
  for (const p of value as unknown[]) {
    if (typeof p !== "object" || p === null) return undefined;
    const { path, at } = p as { path?: unknown; at?: unknown };
    if (typeof path !== "string" || !Array.isArray(at)) return undefined;
    if (!at.every((one): one is string => typeof one === "string")) return undefined;
    places.push({ path, at });
  }
  return places;
}

function supersededOf(value: unknown): SupersededApproval | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { id, decision, places } = value as { id?: unknown; decision?: unknown; places?: unknown };
  if (typeof id !== "string") return undefined;
  const at = placesOf(places);
  return {
    id,
    ...(decision === "grant" || decision === "deny" ? { decision } : {}),
    ...(at !== undefined ? { places: at } : {}),
  };
}

const REQUIRED_CLASSES: ReadonlyArray<string> = ["operator", "maintainer", "owner"];

/** A recorded class, if it is one. */
function requiredClassOf(value: unknown): PendingApproval["requiredClass"] {
  return typeof value === "string" && REQUIRED_CLASSES.includes(value)
    ? (value as PendingApproval["requiredClass"])
    : undefined;
}

/** The binding's resource flag, if the record carries a readable one. */
function resourceVersionBoundOf(binding: unknown): boolean | undefined {
  if (typeof binding !== "object" || binding === null) return undefined;
  const bound = (binding as { readonly resourceRevisionBound?: unknown }).resourceRevisionBound;
  return typeof bound === "boolean" ? bound : undefined;
}

/** What a card shows in place of the input of a request about people. */
export const PRIVATE_PREVIEW = "Hidden: this conversation used private notes.";

const SENSITIVITIES: ReadonlyArray<string> = ["internal", "restricted", "people"];

/** A string field, if the record carries one. */
function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function toChannelApproval(r: RuntimeApprovalRecord): PendingApproval {
  // The mark alone decides: a card is read by whoever is in the channel.
  const hidden = r.sensitivity === "people";
  const places = hidden ? undefined : placesOf(r.places);
  const supersedes = hidden ? undefined : supersededOf(r.supersedes);
  const requiredClass = requiredClassOf(r.requiredClass);
  const resourceVersionBound = resourceVersionBoundOf(r.binding);
  const runId = textOf(r.runId);
  const decidedVia = textOf(r.decidedVia);
  const decidedByPrincipal = textOf(r.decidedByPrincipal);
  const sensitivity =
    typeof r.sensitivity === "string" && SENSITIVITIES.includes(r.sensitivity)
      ? (r.sensitivity as ApprovalSensitivity)
      : undefined;
  return {
    id: r.id,
    toolName: r.toolName,
    // The runtime keeps the raw input; the channel surface only ever renders a
    // preview, and rendering it here (rather than storing it) keeps the raw
    // value off the Slack path unless a caller asks for it.
    inputPreview: hidden ? PRIVATE_PREVIEW : previewApprovalInput(r.input),
    surface: r.surface,
    sessionId: r.sessionId,
    status: r.decision ?? "pending",
    createdAt: r.createdAt,
    ...(r.decidedAt !== undefined ? { decidedAt: r.decidedAt } : {}),
    ...(r.decidedBy !== undefined ? { decidedBy: r.decidedBy } : {}),
    ...(r.always === true ? { always: true } : {}),
    ...(places !== undefined ? { places } : {}),
    ...(supersedes !== undefined ? { supersedes } : {}),
    ...(requiredClass !== undefined ? { requiredClass } : {}),
    ...(resourceVersionBound !== undefined ? { resourceVersionBound } : {}),
    ...(runId !== undefined ? { runId } : {}),
    ...(decidedVia !== undefined ? { decidedVia } : {}),
    ...(decidedByPrincipal !== undefined ? { decidedByPrincipal } : {}),
    ...(sensitivity !== undefined ? { sensitivity } : {}),
    // Worked out from the raw input here: the channel record keeps only its preview.
    fitsCard: fitsCard(r.input, {
      ...(places !== undefined ? { places } : {}),
      ...(supersedes !== undefined ? { supersedes } : {}),
      ...(sensitivity !== undefined ? { sensitivity } : {}),
    }),
  };
}

/**
 * An {@link ApprovalStore} backed by the RUNTIME's pending-approval store.
 *
 * The channel surface and the runtime kept two different stores, and the
 * runtime's was the only one anything wrote to — so the Slack approve/deny
 * flow queried an empty map and could never prompt, let alone resume. This is
 * the adapter that makes them one store.
 *
 * It has to be the runtime's store underneath, not the reverse: a granted
 * approval is consumed when the re-driven turn re-asks runtime-core, which
 * consults ONLY its own store, keyed `(toolName, inputHash)`. A decision
 * recorded anywhere else is a decision the agent never sees.
 *
 * Four semantics worth knowing, each load-bearing:
 *
 *   - `resolve` returns `null` when the record was ALREADY decided, so a
 *     caller can treat a non-null return as "this call transitioned it".
 *   - `rootDir` is the runtime store's session root: where
 *     `createApprovalActions` decides a click, as the linked member.
 *   - ids stay in the runtime's `appr_<16 hex>` space. The channel store minted
 *     24 hex, which `session-store.resolve()` rejects outright and which
 *     `crewhaus approvals grant` — the command the Slack prompt itself tells
 *     the operator to run — will not accept either.
 *   - it is DURABLE. The in-memory store lost every park on daemon restart and
 *     shared nothing between processes, so a bot restarted mid-approval left a
 *     human staring at buttons wired to nothing.
 */
export function createRuntimeBackedApprovalStore(
  runtime: RuntimeApprovalStoreLike,
  opts: RuntimeBackedApprovalStoreOptions = {},
): ApprovalStore {
  const now = opts.now ?? (() => new Date());
  const waitForPollMs = opts.waitForPollMs ?? 1_000;
  // Mirror of the runtime's `appr_` + 16 lowercase hex.
  const genId = opts.genId ?? (() => `appr_${randomHex(8)}`);

  async function byId(id: string): Promise<RuntimeApprovalRecord | null> {
    for (const r of await runtime.list()) if (r.id === id) return r;
    return null;
  }

  return {
    ...(runtime.rootDir !== undefined ? { rootDir: runtime.rootDir } : {}),
    /**
     * Present for interface parity. Production parks are written by
     * runtime-core itself, which has the real `inputHash` — the key a grant is
     * later matched on. A record put here carries a hash derived from the
     * preview instead, so granting it would NOT unblock a real tool call.
     */
    async put(input: NewPendingApproval): Promise<PendingApproval> {
      const record: RuntimeApprovalRecord = {
        id: genId(),
        toolName: input.toolName,
        inputHash: `preview:${input.inputPreview}`,
        input: input.inputPreview,
        runId: "run_channel",
        sessionId: input.sessionId,
        surface: input.surface,
        createdAt: now().toISOString(),
      };
      await runtime.persist(record);
      return toChannelApproval(record);
    },

    async get(id: string): Promise<PendingApproval | null> {
      const r = await byId(id);
      return r === null ? null : toChannelApproval(r);
    },

    async resolve(
      id: string,
      decision: ApprovalDecision,
      by: string,
      opts?: { readonly always?: boolean },
    ): Promise<PendingApproval | null> {
      // Read BEFORE writing: the pending→decided transition is what the
      // gateway keys its ACK + resume on, and the runtime store will happily
      // overwrite a decision without telling us it was already made.
      const before = await byId(id);
      if (before === null || before.decision !== undefined) return null;
      const after = await runtime.resolve(id, decision, by, opts);
      return after === null ? null : toChannelApproval(after);
    },

    async list(filter?: ApprovalListFilter): Promise<readonly PendingApproval[]> {
      const all = (await runtime.list()).map(toChannelApproval);
      const matched = all.filter(
        (a) =>
          (filter?.status === undefined || a.status === filter.status) &&
          (filter?.sessionId === undefined || a.sessionId === filter.sessionId),
      );
      // Newest-first, matching InMemoryApprovalStore's contract.
      return matched.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    },

    /**
     * Polled, because the runtime store is a file other processes also write —
     * there is no in-process waiter to hook. Unused by the emitted daemon
     * (which resolves through the gateway route), but the interface promises
     * it, and an unknown id must reject rather than hang forever.
     */
    async waitFor(id: string): Promise<ApprovalDecision> {
      if ((await byId(id)) === null) {
        throw new Error(`waitFor: unknown approval "${id}"`);
      }
      for (;;) {
        const r = await byId(id);
        if (r === null) throw new Error(`waitFor: approval "${id}" disappeared`);
        if (r.decision !== undefined) return r.decision;
        await new Promise((resolve) => setTimeout(resolve, waitForPollMs));
      }
    },
  };
}
