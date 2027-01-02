/**
 * One notifications tick: read, plan, claim, send, record. Home runs it on its background
 * tick and the CLI runs its `test` through the same steps, each with its own ports: this
 * package never reaches Home's server, its access records or a harness's command service.
 *
 * A tick writes the in-app lines itself and hands every other notice to the sender it keeps
 * between ticks (`sender.ts`), waiting for it only a short budget. Each tick's plan replaces
 * what has not started, and a send that gets no answer within its cap counts as failed. When
 * a notice's own send starts, it is planned once more with who may hear of it, their
 * preferences and Home's settings as they are then, and goes only as that plan has it.
 *
 * What one tick writes and hands over is bounded for each sink by itself, and harnesses and
 * people take turns inside that bound, so neither a slow sink nor a busy harness keeps the
 * rest waiting.
 *
 * Delivered at least once, and deduplicated by claims on the delivery ledger, which a restart
 * keeps: before attempt `n` of a notice its `try/<notice>-<n>` claim is published, and after
 * a send that worked its `sent/<notice>` claim. A notice with `sent`, or with three attempts,
 * is done; a failed send leaves its `try` claim, so the next tick makes the next attempt
 * under the same id. A crash between the two counts as a failed attempt, so a retry can
 * arrive twice: a receiver drops the repeat by its `webhook-id`. A notice quiet hours hold,
 * and one no sink can carry now, claims nothing; that a daily summary was held is remembered,
 * so it goes when they end, even past midnight.
 *
 * A condition (a failed eval gate, a crash loop, a missing variable) is told once for each
 * time it holds: before its first notice goes, an episode is opened on the ledger
 * (`episodes.ts`), and its notices' ids are made from it. A tick that no longer sees the
 * condition ends the episode, so the next time is another, with ids of its own; the earlier
 * notices' claims stay until they are old. A condition whose episode could not be kept is not
 * told until it is.
 *
 * Each person's lines go to their own ledger, so their list and counts are read from their
 * lines alone. A person sends at most one test notice a minute on each sink, and
 * {@link TESTS_PER_DAY} a day.
 */
import {
  append,
  expireClaim,
  listClaims,
  publishClaim,
  readClaim,
  readPage,
} from "@crewhaus/control-records";
import { openMemory } from "./episodes";
import { MAX_INAPP_DELIVERIES } from "./legacy";
import {
  type HeldNotice,
  type Plan,
  type PlanInput,
  type PlannedNotice,
  type Remembered,
  type SuppressedNotice,
  noticeLabel,
  planNotices,
} from "./plan";
import {
  type DeliveryLine,
  HOME_MEMBER,
  MAX_ATTEMPTS,
  type NoticeSink,
  type SmtpSettings,
  confirmedEmailOf,
  noticeIdOf,
  notificationsLedger,
  quotaClaimOf,
  sentClaimOf,
  tryClaimOf,
} from "./records";
import {
  type NoticeSender,
  type OutsideSink,
  SEND_BUDGET_MS,
  SEND_CAP_MS,
  type SendJob,
  createNoticeSender,
} from "./sender";
import {
  type NotificationSenders,
  type OutgoingNotice,
  type SendAnswer,
  emailFor,
  osArgvFor,
  webhookRequestFor,
} from "./sinks";

/** What a tick reads beside the plan's input: where its words link to, and Home's sinks. */
export type TickInput = Omit<PlanInput, "now" | "remembered"> & {
  /** Home's page for what needs a person, which needs sign-in. */
  readonly link: string;
  /** Home's webhook and its signing secret, when set. */
  readonly webhook?: { readonly url: string; readonly signing?: string };
  /** Home's mail server and its password, when set. */
  readonly smtp?: { readonly settings: SmtpSettings; readonly login?: string };
};

export type NotificationPorts = {
  readonly hangarRoot: string;
  /** Everything a tick reads, gathered once. */
  gather(now: number): Promise<TickInput>;
  /**
   * What `gathered` says once more for `member` alone, as a waiting notice's send starts: the
   * member with what they may read now (none when they may hear of nothing any more), their
   * record, Home's settings and sinks, and the time. The items and signals stay those of the
   * tick that planned it at `at`. {@link HOME_MEMBER} stands for Home's webhook.
   */
  refresh(
    gathered: TickInput,
    member: string,
    at: number,
  ): Promise<TickInput & Pick<PlanInput, "now">>;
  readonly senders: NotificationSenders;
  /** `process.platform`, for the OS notifier's argv. */
  readonly platform?: string;
  readonly onWarn?: (message: string) => void;
  /** How long a tick waits for the sends it handed over. For tests; {@link SEND_BUDGET_MS}. */
  readonly budgetMs?: number;
  /** How long one send may take. For tests; {@link SEND_CAP_MS}. */
  readonly sendCapMs?: number;
  /** How long a stop waits for the sends on their way out. For tests. */
  readonly stopWaitMs?: number;
};

/**
 * What the last tick did, for the screens. `sent`, `failed` and `skipped` count its in-app
 * lines and every outside send that ended since the report before, so one that took longer
 * than its tick is counted once, in a later report.
 */
export type TickReport = {
  readonly at: string;
  readonly planned: number;
  readonly sent: number;
  readonly held: number;
  readonly failed: number;
  readonly skipped: number;
  readonly heldRows: readonly HeldNotice[];
  readonly suppressed: readonly SuppressedNotice[];
};

/** How notices ended since the last report. */
type Tally = { sent: number; failed: number; skipped: number };

/**
 * What a process keeps between ticks: notices it knows are done, what carries notices out of
 * Home and how those ended since the last report, whose turn it was last, and where expiry is.
 */
export type TickState = {
  readonly done: Set<string>;
  readonly sender: NoticeSender;
  /** The turn each harness and person last had on a sink, by {@link turnOf}, and the newest. */
  readonly turns: Map<string, number>;
  turn: number;
  /** The last tick with a waiting notice that could not be checked again. */
  uncheckedAt?: number;
  /** The harnesses whose run ledger cannot be read to its end, and since when, until each is. */
  readonly unread: Map<string, number>;
  /** The harnesses whose failed runs have no spec to name their cause, and since when. */
  readonly specUnread: Map<string, number>;
  tally: Tally;
  expiryAt: number;
  expiryOffset: number;
  last?: TickReport;
};

const noTally = (): Tally => ({ sent: 0, failed: 0, skipped: 0 });

export function createTickState(): TickState {
  return {
    done: new Set(),
    sender: createNoticeSender(),
    turns: new Map(),
    turn: 0,
    unread: new Map(),
    specUnread: new Map(),
    tally: noTally(),
    expiryAt: 0,
    expiryOffset: 0,
  };
}

const DAY_MS = 86_400_000;
/** Claims older than this are removed. */
export const CLAIMS_KEPT_MS = 90 * DAY_MS;
/** How often old claims are looked for, and how many each time. */
const EXPIRY_EVERY_MS = 60 * 60_000;
const EXPIRY_BATCH = 100;
const EXPIRY_LIST_CAP = 5_000;
/** Most in-app lines one tick writes; the rest wait for the next. */
export const IN_APP_PER_TICK = 200;
/** Most notices one tick hands to each outside sink's lane; the rest wait for the next. */
export const OFFERED_PER_SINK = 200;

type Next = { readonly attempt: number } | { readonly done: true };

/** The attempt a notice is up to, from its claims; `done` once sent or given up. */
function nextAttempt(hangarRoot: string, notice: string): Next {
  const ledger = notificationsLedger(hangarRoot);
  if (readClaim(ledger, sentClaimOf(notice)).ok) return { done: true };
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const read = readClaim(ledger, tryClaimOf(notice, attempt));
    if (!read.ok && read.code === "not-found") return { attempt };
  }
  return { done: true };
}

function outgoing(planned: PlannedNotice, at: string, link: string): OutgoingNotice {
  return {
    notice: planned.notice,
    reason: planned.reason,
    kind: planned.kind,
    member: planned.member,
    sink: planned.sink,
    ...(planned.harness !== undefined ? { harness: planned.harness } : {}),
    ...(planned.harnesses !== undefined ? { harnesses: planned.harnesses } : {}),
    ref: planned.ref,
    slug: planned.slug,
    label: planned.label,
    at,
    link,
    ...(planned.digest !== undefined ? { digest: planned.digest } : {}),
  };
}

/** Why `planned` cannot be carried now, before anything is claimed; `undefined` when it can. */
function unavailable(
  ports: NotificationPorts,
  input: TickInput,
  planned: PlannedNotice,
): string | undefined {
  switch (planned.sink) {
    case "in-app":
      return undefined;
    case "os":
      return ports.senders.os === undefined ||
        osArgvFor(probe, ports.platform ?? process.platform) === undefined
        ? "This computer cannot show notifications."
        : undefined;
    case "webhook":
      return input.webhook === undefined || ports.senders.webhook === undefined
        ? "Home's webhook is not set."
        : undefined;
    case "email":
      return input.smtp === undefined ||
        ports.senders.email === undefined ||
        emailTo(input, planned) === undefined
        ? "Email is not set up."
        : undefined;
    case "slack":
      return ports.senders.slack === undefined ? "Connect Slack in Home first." : undefined;
  }
}

/** Where an email notice goes: a confirmed address, or the one a code is confirming. */
function emailTo(input: TickInput, planned: PlannedNotice): string | undefined {
  return planned.confirmTo ?? confirmedEmailOf(input.records.get(planned.member));
}

/** A notice that only asks whether a platform has a notifier. */
const probe: OutgoingNotice = {
  notice: "probe",
  reason: "test",
  kind: "test",
  member: HOME_MEMBER,
  sink: "os",
  ref: "probe",
  slug: null,
  label: "probe",
  at: new Date(0).toISOString(),
  link: "",
};

/** Carry one notice on its sink, once {@link unavailable} said it can be. Never throws. */
async function carry(
  ports: NotificationPorts,
  input: TickInput,
  planned: PlannedNotice,
  at: string,
): Promise<SendAnswer> {
  const out = outgoing(planned, at, input.link);
  const gone: SendAnswer = { ok: false, error: "the sink went away" };
  try {
    switch (planned.sink) {
      case "in-app":
        return { ok: true };
      case "os": {
        const argv = osArgvFor(out, ports.platform ?? process.platform);
        if (argv === undefined || ports.senders.os === undefined) return gone;
        return await ports.senders.os(argv, out);
      }
      case "webhook": {
        if (input.webhook === undefined || ports.senders.webhook === undefined) return gone;
        return await ports.senders.webhook(
          webhookRequestFor(out, input.webhook.url, input.webhook.signing),
          out,
        );
      }
      case "email": {
        const to = emailTo(input, planned);
        if (
          input.smtp === undefined ||
          ports.senders.email === undefined ||
          typeof to !== "string"
        ) {
          return gone;
        }
        const composed = emailFor(out, input.smtp.settings.from, to);
        if (!composed.ok) return { ok: false, error: composed.error };
        return await ports.senders.email(
          {
            smtp: input.smtp.settings,
            ...(input.smtp.login !== undefined ? { login: input.smtp.login } : {}),
            to,
            message: composed.message,
          },
          out,
        );
      }
      case "slack": {
        if (ports.senders.slack === undefined) return gone;
        return await ports.senders.slack.sendDirect(planned.member, {
          notice: out.notice,
          reason: out.reason,
          kind: out.kind,
          ...(out.harness !== undefined ? { harness: out.harness } : {}),
          ...(out.harnesses !== undefined ? { harnesses: out.harnesses } : {}),
          ref: out.ref,
          at: out.at,
        });
      }
    }
  } catch (err) {
    // The sender's own words may hold where it was sending to, so the warning has none.
    ports.onWarn?.(`notifications: a send by ${planned.sink} broke off`);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** A stopping Home stopped waiting for the send: whatever it answers later is not kept. */
const LEFT = Symbol("left");

/**
 * Carry one outside notice with a bound: past the cap it has failed, and once `left` aborts
 * nobody waits for it any more. A later answer is ignored. No timer stays armed after.
 */
async function carryWithin(
  ports: NotificationPorts,
  input: TickInput,
  planned: PlannedNotice,
  at: string,
  left: AbortSignal | undefined,
): Promise<SendAnswer | typeof LEFT> {
  if (planned.sink === "in-app") return await carry(ports, input, planned, at);
  let giveUp: (answer: SendAnswer | typeof LEFT) => void = () => {};
  const over = new Promise<SendAnswer | typeof LEFT>((resolve) => {
    giveUp = resolve;
  });
  const timer = setTimeout(
    () => giveUp({ ok: false, error: "there was no answer in time" }),
    ports.sendCapMs ?? SEND_CAP_MS,
  );
  const onLeft = (): void => giveUp(LEFT);
  left?.addEventListener("abort", onLeft, { once: true });
  try {
    return await Promise.race([carry(ports, input, planned, at), over]);
  } finally {
    clearTimeout(timer);
    left?.removeEventListener("abort", onLeft);
  }
}

function lineOf(
  planned: PlannedNotice,
  at: string,
  outcome: "sent" | "failed",
  attempt: number,
): DeliveryLine {
  return {
    v: 1,
    at,
    notice: planned.notice,
    reason: planned.reason,
    kind: planned.kind,
    ...(planned.harness !== undefined ? { harness: planned.harness } : {}),
    ...(planned.harnesses !== undefined ? { harnesses: [...planned.harnesses] } : {}),
    ref: planned.ref,
    ...(planned.peopleRef !== undefined ? { people: true as const } : {}),
    ...(planned.evidenceRev !== undefined ? { evidenceRev: planned.evidenceRev } : {}),
    member: planned.member,
    sink: planned.sink,
    outcome,
    attempt,
  };
}

export type SendOutcome =
  | { readonly state: "sent"; readonly attempt: number }
  | { readonly state: "failed"; readonly attempt: number; readonly error: string }
  /** Already sent, given up, or claimed by another writer this instant. */
  | { readonly state: "skipped" }
  /** Its sink cannot carry it now; nothing was claimed, so it goes once the sink can. */
  | { readonly state: "unavailable"; readonly error: string }
  /** A test notice past the person's limit; nothing was claimed or sent. */
  | { readonly state: "limited"; readonly error: string };

/**
 * Claim, send and record one notice: whether its sink can carry it now (nothing is claimed
 * when it cannot), the next attempt's claim (a notice already sent, given up, or claimed by
 * another writer this instant is skipped), then the send, its line, and `sent` when it worked.
 */
export async function sendNotice(
  ports: NotificationPorts,
  input: TickInput,
  planned: PlannedNotice,
  now: number,
): Promise<SendOutcome> {
  const outcome = await claimAndSend(ports, input, planned, now, undefined);
  return outcome.state === "left" ? { state: "skipped" } : outcome;
}

/**
 * {@link sendNotice}, for a send a stopping Home may stop waiting for: once `left` aborts its
 * outcome is `left`. Its attempt's claim stands with no line, as after a crash, so the next
 * start's tick makes the next attempt.
 */
async function claimAndSend(
  ports: NotificationPorts,
  input: TickInput,
  planned: PlannedNotice,
  now: number,
  left: AbortSignal | undefined,
): Promise<SendOutcome | { readonly state: "left" }> {
  const ledger = notificationsLedger(ports.hangarRoot);
  if (left?.aborted === true) return { state: "left" };
  const why = unavailable(ports, input, planned);
  if (why !== undefined) return { state: "unavailable", error: why };
  const next = nextAttempt(ports.hangarRoot, planned.notice);
  if ("done" in next) return { state: "skipped" };
  const ids = {
    notice: planned.notice,
    reason: planned.reason,
    member: planned.member,
    sink: planned.sink,
  };
  const claimed = publishClaim(ledger, tryClaimOf(planned.notice, next.attempt), ids);
  if (!claimed.ok) {
    if (claimed.code !== "exists")
      ports.onWarn?.(`notifications: a claim was not kept (${claimed.reason})`);
    return { state: "skipped" };
  }
  const at = new Date(now).toISOString();
  const answer = await carryWithin(ports, input, planned, at, left);
  if (answer === LEFT) return { state: "left" };
  const written = append(
    notificationsLedger(ports.hangarRoot, planned.member),
    lineOf(planned, at, answer.ok ? "sent" : "failed", next.attempt),
  );
  if (!written.ok)
    ports.onWarn?.(`notifications: a delivery line was not kept (${written.reason})`);
  if (!answer.ok) return { state: "failed", attempt: next.attempt, error: answer.error };
  const sent = publishClaim(ledger, sentClaimOf(planned.notice), ids);
  if (!sent.ok && sent.code !== "exists") {
    ports.onWarn?.(`notifications: a sent claim was not kept (${sent.reason})`);
  }
  // What it stands for is told too: its cause, or that cause under another key.
  for (const notice of planned.covers ?? []) {
    publishClaim(ledger, sentClaimOf(notice), { ...ids, notice });
  }
  return { state: "sent", attempt: next.attempt };
}

/** Remove a bounded number of claims older than 90 days, once an hour. */
async function expireOld(ports: NotificationPorts, state: TickState, now: number): Promise<void> {
  if (now - state.expiryAt < EXPIRY_EVERY_MS) return;
  state.expiryAt = now;
  const ledger = notificationsLedger(ports.hangarRoot);
  const names: string[] = [];
  // Conditions and counts are not here: those go when they are over, however old.
  for (const kind of ["sent", "try", "quota", "held", "told"]) {
    const listed = listClaims(ledger, kind, { cap: EXPIRY_LIST_CAP });
    if (!listed.ok) continue;
    if (listed.truncated) {
      ports.onWarn?.(`notifications: more than ${EXPIRY_LIST_CAP} ${kind} claims; older ones wait`);
    }
    names.push(...listed.names);
  }
  if (names.length === 0) return;
  const start = state.expiryOffset % names.length;
  const batch = [...names.slice(start), ...names.slice(0, start)].slice(0, EXPIRY_BATCH);
  state.expiryOffset = start + batch.length;
  for (const claim of batch) {
    const removed = await expireClaim(ledger, claim, now - CLAIMS_KEPT_MS);
    if (removed.ok && removed.removed)
      state.done.delete(claim.slice(claim.indexOf("/") + 1).replace(/-\d$/, ""));
  }
}

/** Count how a notice ended, and remember one that needs no further tick. */
function settle(state: TickState, notice: string, outcome: SendOutcome): void {
  switch (outcome.state) {
    case "sent":
      state.done.add(notice);
      state.tally.sent += 1;
      return;
    case "failed":
      state.tally.failed += 1;
      if (outcome.attempt >= MAX_ATTEMPTS) state.done.add(notice);
      return;
    case "unavailable":
      state.tally.skipped += 1;
      return;
    case "skipped":
    case "limited":
      state.done.add(notice);
      state.tally.skipped += 1;
  }
}

/** Whose turn a notice takes on its sink: one harness's (or several's), told to one person. */
const turnOf = (planned: PlannedNotice): string =>
  [planned.sink, planned.member, planned.harness ?? planned.harnesses?.join(",") ?? ""].join("|");

function takeTurn(state: TickState, planned: PlannedNotice): void {
  state.turn += 1;
  state.turns.set(turnOf(planned), state.turn);
}

/**
 * The notices of one sink in the order they go: one of each turn, whoever waited longest for
 * theirs first, then the next of each. However many new ones a harness has every tick, one
 * for each of its people goes before the others' turn comes.
 */
function inTurn<T extends PlannedNotice>(state: TickState, due: readonly T[]): T[] {
  const waiting = new Map<string, T[]>();
  for (const planned of due) {
    const turn = turnOf(planned);
    const queue = waiting.get(turn);
    if (queue === undefined) waiting.set(turn, [planned]);
    else queue.push(planned);
  }
  let queues = [...waiting]
    .sort(([a], [b]) => (state.turns.get(a) ?? 0) - (state.turns.get(b) ?? 0))
    .map(([, queue]) => queue);
  const out: T[] = [];
  for (let n = 0; queues.length > 0; n++) {
    queues = queues.filter((queue) => n < queue.length);
    for (const queue of queues) out.push(queue[n] as T);
  }
  return out;
}

/**
 * A waiting notice as it stands when its own send starts, and what to send it with: planned
 * again for its member with who may hear of it, their preferences and Home's settings as
 * they are now, and what its tick remembered. `undefined` when that plan has it no more.
 * Nothing was claimed for it, so the next tick decides afresh.
 */
async function asItStands(
  ports: NotificationPorts,
  state: TickState,
  gathered: TickInput,
  remembered: Remembered,
  planned: PlannedNotice,
  at: number,
): Promise<{ readonly input: TickInput; readonly planned: PlannedNotice } | undefined> {
  let input: TickInput & Pick<PlanInput, "now">;
  try {
    input = await ports.refresh(gathered, planned.member, at);
  } catch {
    // Said once for each tick's plan, however many notices of it were waiting.
    if (state.uncheckedAt !== at) {
      ports.onWarn?.("notifications: a waiting notice could not be checked again and was not sent");
    }
    state.uncheckedAt = at;
    return undefined;
  }
  const again = planNotices({ ...input, remembered }).notices.find(
    (n) => n.notice === planned.notice,
  );
  return again === undefined ? undefined : { input, planned: again };
}

/** One outside notice as the sender runs it, from this tick's input. */
function jobFor(
  ports: NotificationPorts,
  state: TickState,
  input: TickInput,
  remembered: Remembered,
  planned: PlannedNotice & { readonly sink: OutsideSink },
  now: number,
): SendJob {
  return {
    sink: planned.sink,
    notice: planned.notice,
    run: async (left) => {
      takeTurn(state, planned);
      try {
        const due = await asItStands(ports, state, input, remembered, planned, now);
        if (due === undefined) {
          state.tally.skipped += 1;
          return;
        }
        // Home began to stop while that was read: nothing is claimed, so no send starts.
        if (state.sender.stopped()) return;
        const outcome = await claimAndSend(ports, due.input, due.planned, now, left);
        if (outcome.state !== "left") settle(state, planned.notice, outcome);
      } catch {
        state.tally.failed += 1;
        ports.onWarn?.(`notifications: a send by ${planned.sink} broke off`);
      }
    },
  };
}

/** Whether a notice needs no send any more: it went, or its attempts are used up. */
function isDone(ports: NotificationPorts, state: TickState, notice: string): boolean {
  if (state.done.has(notice)) return true;
  if (!("done" in nextAttempt(ports.hangarRoot, notice))) return false;
  state.done.add(notice);
  return true;
}

/**
 * Whether a notice that stands for `planned` is still to go, or on its way: once that one is
 * sent this one is told too, and only when it was sent before, or given up, does this one go.
 */
const waitsForAnother = (
  ports: NotificationPorts,
  state: TickState,
  planned: PlannedNotice,
): boolean => planned.after?.some((notice) => !isDone(ports, state, notice)) === true;

/**
 * Keep since when each of `still` has been so, and forget every other. A time the clock was
 * set back from starts again. Answers the ones that are new.
 */
function keepSince(since: Map<string, number>, still: ReadonlySet<string>, now: number): string[] {
  for (const harness of since.keys()) if (!still.has(harness)) since.delete(harness);
  const fresh = [...still].filter((harness) => !since.has(harness));
  for (const harness of still) since.set(harness, Math.min(since.get(harness) ?? now, now));
  return fresh;
}

/**
 * Remember since when a harness's run ledger could not be read to its end, for as long as that
 * lasts, and say it once: what failed there meanwhile is told once it is read. One that was
 * not read at all has its own warning. So has a spec, whose time is kept beside it.
 */
function noteUnread(
  ports: NotificationPorts,
  state: TickState,
  input: TickInput,
  plan: Plan,
): void {
  // One whose folder is away is not here at all: that is another matter than its records.
  const here = new Set(input.harnesses.map((h) => h.id));
  const specless = input.attention.filter((a) => a.specUnread === true).map((a) => a.harness);
  // One whose records were not read at all said nothing of its spec.
  const asBefore = plan.runsUnread.filter((h) => state.specUnread.has(h));
  const without = [...specless, ...asBefore].filter((h) => here.has(h));
  keepSince(state.specUnread, new Set(without), plan.now);
  const behind = new Set(
    input.attention.filter((a) => a.runsBehind === true).map((a) => a.harness),
  );
  const still = new Set(plan.runsUnread.filter((h) => here.has(h)));
  for (const harness of keepSince(state.unread, still, plan.now)) {
    if (!behind.has(harness)) continue;
    ports.onWarn?.(
      `notifications: the run records of ${harness} could not be read whole, so what failed there waits`,
    );
  }
}

const isOutside = (
  planned: PlannedNotice,
): planned is PlannedNotice & { readonly sink: OutsideSink } => planned.sink !== "in-app";

/**
 * One tick: forget what the last one planned and did not start, gather, plan (once more when
 * a condition is told for the first time or its count rose), write the in-app lines, hand
 * over the rest and wait for it at most the budget, then forget conditions that cleared and
 * old claims. Answers what ended since the last report, kept on `state` for the screens.
 * People's own lists come first, and count against no other sink's bound.
 */
export async function runNotificationsTick(
  ports: NotificationPorts,
  state: TickState,
  now: number,
): Promise<TickReport> {
  // Before anything is read, so a read that fails leaves no older plan sending.
  state.sender.dropWaiting();
  const input = await ports.gather(now);
  const memory = openMemory(notificationsLedger(ports.hangarRoot), (m) => ports.onWarn?.(m));
  const since = {
    unreadSince: new Map(state.unread),
    specUnreadSince: new Map(state.specUnread),
  };
  const recall = (): Remembered => ({ ...memory.remembered(), ...since });
  const planNow = () => planNotices({ ...input, now, remembered: recall() });
  const carried = (n: PlannedNotice): boolean => unavailable(ports, input, n) === undefined;
  let plan = planNow();
  if (await memory.advance(plan, carried)) plan = planNow();
  const remembered = recall();
  const due = plan.notices.filter((planned) => {
    // Its attempt is claimed already: planned again it would take the next one.
    if (state.sender.sending(planned.notice)) return false;
    if (waitsForAnother(ports, state, planned)) return false;
    // Its condition could not be remembered, so its id would not be this time's own.
    if (planned.stateKey !== undefined && planned.episode === undefined && carried(planned)) {
      return false;
    }
    if (!state.done.has(planned.notice)) return true;
    state.tally.skipped += 1;
    return false;
  });
  let written = 0;
  for (const planned of inTurn(
    state,
    due.filter((n) => !isOutside(n)),
  )) {
    if (written >= IN_APP_PER_TICK) break;
    const outcome = await sendNotice(ports, input, planned, now);
    settle(state, planned.notice, outcome);
    if (outcome.state !== "sent" && outcome.state !== "failed") continue;
    takeTurn(state, planned);
    written += 1;
  }
  const outside = due.filter(isOutside);
  const jobs: SendJob[] = [];
  for (const sink of new Set(outside.map((n) => n.sink))) {
    let offered = 0;
    for (const planned of inTurn(
      state,
      outside.filter((n) => n.sink === sink),
    )) {
      if (offered >= OFFERED_PER_SINK) break;
      if (unavailable(ports, input, planned) !== undefined) {
        state.tally.skipped += 1;
        continue;
      }
      if ("done" in nextAttempt(ports.hangarRoot, planned.notice)) {
        settle(state, planned.notice, { state: "skipped" });
        continue;
      }
      jobs.push(jobFor(ports, state, input, remembered, planned, now));
      offered += 1;
    }
  }
  await state.sender.offer(jobs, ports.budgetMs ?? SEND_BUDGET_MS);
  // What quiet hours hold is what is still to be sent: one that went before they began is not.
  const held = plan.held.filter(
    (planned) => !isDone(ports, state, planned.notice) && !waitsForAnother(ports, state, planned),
  );
  noteUnread(ports, state, input, plan);
  await memory.keepSummaries(plan, held, (notice) => isDone(ports, state, notice));
  await memory.forget(plan);
  await expireOld(ports, state, now);
  const { sent, failed, skipped } = state.tally;
  state.tally = noTally();
  const report: TickReport = {
    at: new Date(now).toISOString(),
    planned: plan.notices.length,
    sent,
    held: held.length,
    failed,
    skipped,
    heldRows: held,
    suppressed: plan.suppressed,
  };
  state.last = report;
  return report;
}

/** Test notices a person may send on one sink in one UTC day. */
export const TESTS_PER_DAY = 10;
const MINUTE_MS = 60_000;

/** What a test notice is deduplicated on: the minute it is sent in. */
const testKeyOf = (now: number): string =>
  new Date(Math.floor(now / MINUTE_MS) * MINUTE_MS).toISOString();
const utcDateOf = (now: number): string => new Date(now).toISOString().slice(0, 10);

/** The first of today's test claims a person has not used on a sink, or `undefined`. */
function freeQuota(
  hangarRoot: string,
  member: string,
  sink: NoticeSink,
  now: number,
): number | undefined {
  const ledger = notificationsLedger(hangarRoot);
  const date = utcDateOf(now);
  for (let n = 1; n <= TESTS_PER_DAY; n++) {
    const read = readClaim(ledger, quotaClaimOf(member, sink, date, n));
    if (!read.ok && read.code === "not-found") return n;
  }
  return undefined;
}

const ONE_A_MINUTE = "One test a minute on each sink: try again in a minute.";
const ENOUGH_TODAY = `That is ${TESTS_PER_DAY} test notices on this sink today: try again tomorrow.`;

/**
 * Why a person cannot send another test notice on `sink` now, or `undefined`: one a minute,
 * and {@link TESTS_PER_DAY} a day, on each sink. Reads only.
 */
export function testLimit(
  hangarRoot: string,
  member: string,
  sink: NoticeSink,
  now: number,
): string | undefined {
  const notice = noticeIdOf("test", testKeyOf(now), member, sink);
  if (readClaim(notificationsLedger(hangarRoot), tryClaimOf(notice, 1)).ok) return ONE_A_MINUTE;
  return freeQuota(hangarRoot, member, sink, now) === undefined ? ENOUGH_TODAY : undefined;
}

/** What a test notice may carry beside the usual words. */
export type TestNoticeOptions = {
  /** The words, when not the usual test sentence: a confirmation code's, for one. */
  readonly label?: string;
  /** An address the person has not confirmed yet, for the mail that confirms it. */
  readonly confirmTo?: string;
  /** Aborts when a stopping Home stops waiting for it: the outcome is then `left`. */
  readonly left?: AbortSignal;
};

/**
 * Send one `test` notice to `member` on `sink` through the same claims and sinks, and keep
 * its line: at most one a minute and {@link TESTS_PER_DAY} a day on each sink, counted only
 * when the sink can carry it. Answers what happened: `left` when a stopping Home stopped
 * waiting for it, and then no line is kept.
 */
export async function sendTestNotice(
  ports: NotificationPorts,
  input: TickInput,
  member: string,
  sink: NoticeSink,
  now: number,
  options: TestNoticeOptions = {},
): Promise<SendOutcome | { readonly state: "left" }> {
  const key = testKeyOf(now);
  const planned: PlannedNotice = {
    notice: noticeIdOf("test", key, member, sink),
    reason: "test",
    key,
    member,
    sink,
    kind: "test",
    ref: key,
    slug: null,
    label: options.label ?? noticeLabel({ reason: "test", kind: "test", slug: null }),
    ...(options.confirmTo !== undefined ? { confirmTo: options.confirmTo } : {}),
  };
  const why = unavailable(ports, input, planned);
  if (why !== undefined) return { state: "unavailable", error: why };
  const limit = testLimit(ports.hangarRoot, member, sink, now);
  if (limit !== undefined) return { state: "limited", error: limit };
  const ledger = notificationsLedger(ports.hangarRoot);
  const date = utcDateOf(now);
  let counted = false;
  for (
    let n = freeQuota(ports.hangarRoot, member, sink, now) ?? TESTS_PER_DAY + 1;
    n <= TESTS_PER_DAY;
    n++
  ) {
    const taken = publishClaim(ledger, quotaClaimOf(member, sink, date, n), { member, sink, date });
    if (taken.ok) {
      counted = true;
      break;
    }
    if (taken.code !== "exists") {
      ports.onWarn?.(`notifications: a test was not counted (${taken.reason})`);
      return { state: "failed", attempt: 0, error: "Home could not count this test notice." };
    }
  }
  if (!counted) return { state: "limited", error: ENOUGH_TODAY };
  const outcome = await claimAndSend(ports, input, planned, now, options.left);
  return outcome.state === "skipped" ? { state: "limited", error: ONE_A_MINUTE } : outcome;
}

/** How many delivery lines a read looks through at most in one person's ledger. */
export const DELIVERY_SCAN_LINES = 2_000;

/**
 * How far behind newer lines an older one can stand. A line keeps the time of the tick that
 * planned it and is appended when its send ends, which is at most the wait for its lane (until
 * the next tick, ten seconds) and the cap on one send (thirty) later. A read by time passes
 * over old lines, and stops only at one older than its window by more than this.
 */
export const LINES_OUT_OF_ORDER_MS = 5 * 60_000;

/** A person's lines as a read found them, and whether older ones were left unread. */
export type DeliveredRead = {
  readonly lines: DeliveryLine[];
  /** True when the read stopped at its limit or its scan bound with older lines unread. */
  readonly truncated: boolean;
};

/**
 * A person's sent lines, newest first: at most `limit`, only after `after`, from the newest
 * pages of their own ledger. Reads only.
 */
export function deliveredTo(
  hangarRoot: string,
  member: string,
  options: {
    readonly limit?: number;
    readonly after?: number;
    readonly sinks?: readonly NoticeSink[];
  } = {},
): DeliveredRead {
  const limit = options.limit ?? MAX_INAPP_DELIVERIES;
  const sinks = new Set(options.sinks ?? ["in-app"]);
  const ledger = notificationsLedger(hangarRoot, member);
  const lines: DeliveryLine[] = [];
  let before: Parameters<typeof readPage>[1]["before"];
  let scanned = 0;
  for (;;) {
    const page = readPage(ledger, { limit: 500, ...(before !== undefined ? { before } : {}) });
    for (const { record } of page.items) {
      if (lines.length >= limit || scanned >= DELIVERY_SCAN_LINES) {
        return { lines, truncated: true };
      }
      scanned += 1;
      const at = Date.parse(String(record["at"]));
      if (!Number.isFinite(at)) continue;
      if (options.after !== undefined && at <= options.after) {
        if (at < options.after - LINES_OUT_OF_ORDER_MS) return { lines, truncated: false };
        continue;
      }
      if (
        record["v"] === 1 &&
        record["member"] === member &&
        record["outcome"] === "sent" &&
        sinks.has(record["sink"] as NoticeSink)
      ) {
        lines.push(record as unknown as DeliveryLine);
      }
    }
    if (page.next === undefined) return { lines, truncated: false };
    before = page.next;
  }
}

/** A person's sent and failed counts since a time, and whether the read stopped short. */
export type DeliveryCounts = {
  readonly sent: number;
  readonly failed: number;
  /** True when older lines inside the window were left unread: the counts are a floor. */
  readonly truncated: boolean;
};

/** Counts of a person's lines since `since`, by outcome, for a status line. Reads only. */
export function deliveryCounts(hangarRoot: string, member: string, since: number): DeliveryCounts {
  const ledger = notificationsLedger(hangarRoot, member);
  let sent = 0;
  let failed = 0;
  let before: Parameters<typeof readPage>[1]["before"];
  let scanned = 0;
  for (;;) {
    const page = readPage(ledger, { limit: 500, ...(before !== undefined ? { before } : {}) });
    for (const { record } of page.items) {
      const at = Date.parse(String(record["at"]));
      if (at < since - LINES_OUT_OF_ORDER_MS) return { sent, failed, truncated: false };
      if (scanned >= DELIVERY_SCAN_LINES) return { sent, failed, truncated: true };
      scanned += 1;
      if (!(at >= since)) continue;
      if (record["member"] !== member) continue;
      if (record["outcome"] === "sent") sent += 1;
      else if (record["outcome"] === "failed") failed += 1;
    }
    if (page.next === undefined) return { sent, failed, truncated: false };
    before = page.next;
  }
}
