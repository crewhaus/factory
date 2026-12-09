/**
 * One notifications tick: read, plan, claim, send, record. Home runs it on its background
 * tick and the CLI runs its `test` through the same steps, each with its own ports: this
 * package never reaches Home's server, its access records or a harness's command service.
 *
 * Deduplicated by claims on the delivery ledger, which a restart keeps: before attempt `n`
 * of a notice its `try/<notice>-<n>` claim is published, and after a send that worked its
 * `sent/<notice>` claim. A notice with `sent`, or with three attempts, is not sent again;
 * a failed send leaves its `try` claim, so the next tick makes the next attempt. A crash
 * between the two counts as a failed attempt, so a retry can arrive twice: a receiver drops
 * the repeat by its `webhook-id`. A notice quiet hours hold, and one no sink can carry now,
 * claims nothing.
 *
 * A condition told while it holds (a failed eval gate, a crash loop, a missing variable)
 * keeps a `state/<key>` claim; once a tick no longer sees it, its notices' claims are
 * removed, so the next time it holds it is told again.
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
import { MAX_INAPP_DELIVERIES } from "./legacy";
import {
  type HeldNotice,
  type Plan,
  type PlanInput,
  type PlannedNotice,
  type SuppressedNotice,
  noticeLabel,
  planNotices,
} from "./plan";
import {
  type DeliveryLine,
  HOME_MEMBER,
  MAX_ATTEMPTS,
  NOTICE_SINKS,
  type NoticeSink,
  type SmtpSettings,
  confirmedEmailOf,
  noticeIdOf,
  notificationsLedger,
  quotaClaimOf,
  sentClaimOf,
  stateClaimOf,
  tryClaimOf,
} from "./records";
import {
  type NotificationSenders,
  type OutgoingNotice,
  type SendAnswer,
  emailFor,
  osArgvFor,
  webhookRequestFor,
} from "./sinks";

/** What a tick reads beside the plan's input: where its words link to, and Home's sinks. */
export type TickInput = Omit<PlanInput, "now"> & {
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
  readonly senders: NotificationSenders;
  /** `process.platform`, for the OS notifier's argv. */
  readonly platform?: string;
  readonly onWarn?: (message: string) => void;
};

/** What the last tick did, for the screens. */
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

/** What a process keeps between ticks: notices it knows are done, and where expiry is. */
export type TickState = {
  readonly done: Set<string>;
  expiryAt: number;
  expiryOffset: number;
  last?: TickReport;
};

export function createTickState(): TickState {
  return { done: new Set(), expiryAt: 0, expiryOffset: 0 };
}

const DAY_MS = 86_400_000;
/** Claims older than this are removed. */
export const CLAIMS_KEPT_MS = 90 * DAY_MS;
/** How often old claims are looked for, and how many each time. */
const EXPIRY_EVERY_MS = 60 * 60_000;
const EXPIRY_BATCH = 100;
const EXPIRY_LIST_CAP = 5_000;
const STATE_LIST_CAP = 500;
/** Most notices one tick sends; the rest wait for the next. */
const SENDS_PER_TICK = 200;

/** The claims a notice can hold. */
const claimsOfNotice = (notice: string): string[] => [
  sentClaimOf(notice),
  ...Array.from({ length: MAX_ATTEMPTS }, (_, i) => tryClaimOf(notice, i + 1)),
];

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
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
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
  const ledger = notificationsLedger(ports.hangarRoot);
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
  if (planned.stateKey !== undefined) {
    // Kept while the condition holds, so its notices can be told again once it clears.
    publishClaim(ledger, stateClaimOf(planned.stateKey), { key: planned.stateKey });
  }
  const at = new Date(now).toISOString();
  const answer = await carry(ports, input, planned, at);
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
  return { state: "sent", attempt: next.attempt };
}

/** Remove the claims of every condition no longer seen, so its next time is told again. */
async function expireCleared(
  ports: NotificationPorts,
  state: TickState,
  plan: Plan,
  members: readonly string[],
): Promise<void> {
  const ledger = notificationsLedger(ports.hangarRoot);
  const listed = listClaims(ledger, "state", { cap: STATE_LIST_CAP });
  if (!listed.ok) return;
  if (listed.truncated)
    ports.onWarn?.("notifications: more conditions are kept than one tick checks");
  const present = new Set(plan.stateKeys.map(stateClaimOf));
  for (const claim of listed.names) {
    if (present.has(claim)) continue;
    const read = readClaim(ledger, claim);
    const key = read.ok ? read.content.record["key"] : undefined;
    if (typeof key === "string") {
      for (const member of [...members, HOME_MEMBER]) {
        for (const sink of NOTICE_SINKS) {
          const notice = noticeIdOf("signal", key, member, sink);
          state.done.delete(notice);
          for (const held of claimsOfNotice(notice)) {
            if (readClaim(ledger, held).ok)
              await expireClaim(ledger, held, Number.MAX_SAFE_INTEGER);
          }
        }
      }
    }
    await expireClaim(ledger, claim, Number.MAX_SAFE_INTEGER);
  }
}

/** Remove a bounded number of claims older than 90 days, once an hour. */
async function expireOld(ports: NotificationPorts, state: TickState, now: number): Promise<void> {
  if (now - state.expiryAt < EXPIRY_EVERY_MS) return;
  state.expiryAt = now;
  const ledger = notificationsLedger(ports.hangarRoot);
  const names: string[] = [];
  for (const kind of ["sent", "try", "quota"]) {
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

/**
 * One tick: gather, plan, send what is due (bounded), forget conditions that cleared and
 * old claims. Answers what it did; the report is kept on `state` for the screens.
 */
export async function runNotificationsTick(
  ports: NotificationPorts,
  state: TickState,
  now: number,
): Promise<TickReport> {
  const input = await ports.gather(now);
  const plan = planNotices({ ...input, now });
  let sent = 0;
  let failed = 0;
  let skipped = 0;
  let sends = 0;
  for (const planned of plan.notices) {
    if (state.done.has(planned.notice)) {
      skipped += 1;
      continue;
    }
    if (sends >= SENDS_PER_TICK) break;
    const outcome = await sendNotice(ports, input, planned, now);
    if (outcome.state === "unavailable") {
      skipped += 1;
      continue;
    }
    if (outcome.state === "skipped" || outcome.state === "limited") {
      state.done.add(planned.notice);
      skipped += 1;
      continue;
    }
    sends += 1;
    if (outcome.state === "sent") {
      state.done.add(planned.notice);
      sent += 1;
    } else {
      failed += 1;
      if (outcome.attempt >= MAX_ATTEMPTS) state.done.add(planned.notice);
    }
  }
  await expireCleared(
    ports,
    state,
    plan,
    input.recipients.map((r) => r.id),
  );
  await expireOld(ports, state, now);
  const report: TickReport = {
    at: new Date(now).toISOString(),
    planned: plan.notices.length,
    sent,
    held: plan.held.length,
    failed,
    skipped,
    heldRows: plan.held,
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
};

/**
 * Send one `test` notice to `member` on `sink` through the same claims and sinks, and keep
 * its line: at most one a minute and {@link TESTS_PER_DAY} a day on each sink, counted only
 * when the sink can carry it. Answers what happened.
 */
export async function sendTestNotice(
  ports: NotificationPorts,
  input: TickInput,
  member: string,
  sink: NoticeSink,
  now: number,
  options: TestNoticeOptions = {},
): Promise<SendOutcome> {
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
  const outcome = await sendNotice(ports, input, planned, now);
  return outcome.state === "skipped" ? { state: "limited", error: ONE_A_MINUTE } : outcome;
}

/** How many delivery lines a read looks through at most in one person's ledger. */
export const DELIVERY_SCAN_LINES = 2_000;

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
      if (options.after !== undefined && !(at > options.after)) return { lines, truncated: false };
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
      if (!(Date.parse(String(record["at"])) >= since)) return { sent, failed, truncated: false };
      if (scanned >= DELIVERY_SCAN_LINES) return { sent, failed, truncated: true };
      scanned += 1;
      if (record["member"] !== member) continue;
      if (record["outcome"] === "sent") sent += 1;
      else if (record["outcome"] === "failed") failed += 1;
    }
    if (page.next === undefined) return { sent, failed, truncated: false };
    before = page.next;
  }
}
