/**
 * Home's notification rules, as they were first shipped, over the planner in
 * `@crewhaus/attention/notifications`.
 *
 * Home's tick plans who is told what, where and when through that package
 * (`notification-ports.ts`), deduplicated on a ledger a restart keeps. This module keeps
 * the names callers already import: the rule kinds and their defaults, quiet hours, the
 * fleet's conditions (`deriveEvents`), the OS notifier's argv and the webhook body, all
 * moved there and re-exported here, and the pure evaluator and in-memory centre below,
 * which keep working for callers. Home itself no longer uses the centre.
 *
 * DEFAULT OFF, WITH ONE EXCEPTION. Every rule ships disabled except
 * `approval-parked`, because that is the only kind where nothing else in the
 * product will ever tell you: an approval sits until a human settles it, and
 * a harness parked overnight is a harness doing nothing. Everything else —
 * a crash loop, a failed eval gate, a budget line — is visible on a screen
 * the operator already opens, so making it interrupt them by default would
 * be the product deciding what deserves attention. They opt in.
 *
 * A SINK THAT DID NOT RUN IS NOT A DELIVERY. An event no sink could carry
 * comes back as `suppressed: sink-unavailable`, every tick, until it can.
 */
import { spawn } from "node:child_process";
import {
  DEFAULT_QUIET_HOURS,
  DEFAULT_RULES,
  type HarnessSignal,
  KIND_LABELS,
  MAX_INAPP_DELIVERIES,
  NOTIFICATION_KINDS,
  NOTIFICATION_SINKS,
  type NotificationEvent,
  type NotificationKind,
  type NotificationRule,
  type NotificationSenders,
  type NotificationSink,
  OS_NOTIFICATION_TITLE,
  type OutgoingNotice,
  type QuietHours,
  WEBHOOK_TIMEOUT_MS,
  deriveEvents,
  inQuietHours,
  legacyKindOf,
  normalizeQuietHours,
  normalizeRules,
  osNotifierArgv,
  toastBody,
  webhookPayload,
} from "@crewhaus/attention/notifications";
import { postWebhook } from "@crewhaus/tool-notify/webhook";

export {
  DEFAULT_QUIET_HOURS,
  DEFAULT_RULES,
  type HarnessSignal,
  KIND_LABELS,
  MAX_INAPP_DELIVERIES,
  NOTIFICATION_KINDS,
  NOTIFICATION_SINKS,
  type NotificationEvent,
  type NotificationKind,
  type NotificationRule,
  type NotificationSink,
  OS_NOTIFICATION_TITLE,
  type QuietHours,
  WEBHOOK_TIMEOUT_MS,
  deriveEvents,
  inQuietHours,
  normalizeQuietHours,
  normalizeRules,
  osNotifierArgv,
  toastBody,
  webhookPayload,
};

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

export type Delivery = {
  readonly key: string;
  readonly kind: NotificationKind;
  readonly harnessId: string;
  readonly specName: string;
  readonly label: string;
  readonly ref: string | null;
  readonly sinks: readonly NotificationSink[];
  readonly at: string;
};

export type SuppressedEvent = {
  readonly key: string;
  readonly kind: NotificationKind;
  readonly harnessId: string;
  /** Why it did not notify — rendered in the rules screen so a silent rule
   *  can always be explained without reading this file.
   *
   *  `sink-unavailable` means the rule's sinks all exist but none could
   *  carry this delivery on this manager (no webhook URL configured, or no
   *  OS notifier on this platform). It is NOT deduped: the event returns on
   *  every tick until a sink can take it. */
  readonly reason:
    | "rule-off"
    | "group-muted"
    | "quiet-hours"
    | "already-delivered"
    | "sink-unavailable";
};

export type EvaluateInput = {
  readonly rules: readonly NotificationRule[];
  readonly quietHours: QuietHours;
  readonly mutedGroups: readonly string[];
  readonly events: readonly NotificationEvent[];
  readonly nowMs: number;
  /** Keys already delivered by this manager process. */
  readonly delivered: ReadonlySet<string>;
};

export type EvaluateResult = {
  readonly deliveries: readonly Delivery[];
  readonly suppressed: readonly SuppressedEvent[];
};

/**
 * Decide what notifies. Quiet hours suppress the OS and webhook sinks but
 * NOT the in-app badge — the badge is a number on a screen the operator has
 * to be looking at anyway, and suppressing it would mean waking up to a
 * console that says everything is fine.
 */
export function evaluateNotifications(input: EvaluateInput): EvaluateResult {
  const byKind = new Map(input.rules.map((r) => [r.kind, r]));
  const globallyMuted = new Set(input.mutedGroups);
  const quiet = inQuietHours(input.quietHours, input.nowMs);
  const at = new Date(input.nowMs).toISOString();
  const deliveries: Delivery[] = [];
  const suppressed: SuppressedEvent[] = [];
  const note = (e: NotificationEvent, reason: SuppressedEvent["reason"]): void => {
    suppressed.push({ key: e.key, kind: e.kind, harnessId: e.harnessId, reason });
  };

  for (const event of input.events) {
    const rule = byKind.get(event.kind);
    if (rule === undefined || !rule.enabled) {
      note(event, "rule-off");
      continue;
    }
    const muted = event.groups.some((g) => globallyMuted.has(g) || rule.mutedGroups.includes(g));
    if (muted) {
      note(event, "group-muted");
      continue;
    }
    if (input.delivered.has(event.key)) {
      note(event, "already-delivered");
      continue;
    }
    const sinks = quiet ? rule.sinks.filter((s) => s === "in-app") : rule.sinks;
    if (sinks.length === 0) {
      note(event, "quiet-hours");
      continue;
    }
    deliveries.push({
      key: event.key,
      kind: event.kind,
      harnessId: event.harnessId,
      specName: event.specName,
      label: event.label,
      ref: event.ref,
      sinks,
      at,
    });
  }
  return { deliveries, suppressed };
}

// ---------------------------------------------------------------------------
// Sinks
// ---------------------------------------------------------------------------

export type NotificationSinks = {
  /** Post one delivery to the OS notification centre. Absent when this
   *  platform has no notifier this manager knows how to drive. A promise is
   *  waited for: the delivery is made once it settles. */
  readonly os?: (delivery: Delivery) => void | Promise<void>;
  /** POST one delivery to the configured webhook. */
  readonly webhook?: (delivery: Delivery, url: string) => void | Promise<void>;
};

/** What the console shows beside a sink checkbox: whether this manager can
 *  actually deliver on it, and — when it cannot — why. A capability that is
 *  declared but not usable has to be visible, or the operator configures an
 *  alert that silently never arrives. */
export type SinkAvailability = {
  readonly sink: NotificationSink;
  readonly available: boolean;
  /** Null when available; otherwise the reason, in the operator's words. */
  readonly reason: string | null;
};

export type NotificationSinkDeps = {
  /** `process.platform`. Injected so the platform choice is testable. */
  readonly platform?: string;
  /** Spawn seam for the OS notifier — an argv VECTOR, never a shell line. */
  readonly notify?: (argv: readonly string[]) => void;
  /** POST seam for the webhook; defaults to `fetch`. */
  readonly post?: (url: string, body: string) => Promise<unknown>;
  /** A sink failure is reported, never swallowed — an operator who thinks
   *  they are being paged has to hear that they are not. */
  readonly onWarn?: (message: string) => void;
  readonly timeoutMs?: number;
};

/**
 * The REAL sinks the shipping manager uses: an OS notifier spawned as an
 * argv vector, and a `fetch` POST to the configured webhook. Both seams are
 * injectable, which is how the test suite proves the fan-out without
 * spawning `osascript` or opening a socket.
 */
export function defaultNotificationSinks(deps: NotificationSinkDeps = {}): NotificationSinks {
  const platform = deps.platform ?? process.platform;
  const onWarn = deps.onWarn ?? ((): void => {});
  const timeoutMs = deps.timeoutMs ?? WEBHOOK_TIMEOUT_MS;

  const notify =
    deps.notify ??
    ((argv: readonly string[]): void => {
      const [cmd, ...args] = argv;
      if (cmd === undefined) return;
      const child = spawn(cmd, args, { stdio: "ignore", windowsHide: true });
      // A box with no notifier installed is a warning, not a crash.
      child.on("error", (err: Error) =>
        onWarn(`hangar-server: OS notification failed: ${err.message}`),
      );
      child.unref();
    });

  const post =
    deps.post ??
    (async (url: string, body: string): Promise<unknown> => {
      // The host is checked when the request is made and a redirect is a failure, never
      // followed: the same gated POST Home's notifications use.
      const answer = await postWebhook({
        url,
        headers: {},
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!answer.ok) throw new Error(answer.error);
      return answer;
    });

  const sinks: { os?: (d: Delivery) => void; webhook?: (d: Delivery, url: string) => void } = {};
  if (osNotifierArgv(platform, OS_NOTIFICATION_TITLE, "probe") !== undefined) {
    sinks.os = (delivery) => {
      const argv = osNotifierArgv(platform, OS_NOTIFICATION_TITLE, toastBody(delivery));
      if (argv === undefined) return;
      try {
        notify(argv);
      } catch (err) {
        onWarn(
          `hangar-server: OS notification failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    };
  }
  sinks.webhook = (delivery, url) => {
    // The URL is never logged: the operator chose it, but a path segment is
    // as good a place to hide a token as a query string.
    const fail = (err: unknown): void =>
      onWarn(
        `hangar-server: webhook delivery ${delivery.key} failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    try {
      void Promise.resolve(post(url, JSON.stringify(webhookPayload(delivery)))).catch(fail);
    } catch (err) {
      fail(err);
    }
  };
  return sinks;
}

export type NotificationCentre = {
  /** Evaluate a snapshot and fan out. Returns what was delivered NOW, with
   *  each delivery's `sinks` naming the sinks that ACTUALLY carried it. */
  poll(input: Omit<EvaluateInput, "delivered">, webhookUrl: string | null): EvaluateResult;
  /** Which sinks this manager can deliver on right now, given the webhook
   *  URL currently configured. */
  availability(webhookUrl: string | null): readonly SinkAvailability[];
  /** The in-app queue, newest first. */
  inApp(): readonly Delivery[];
  /** Drop the in-app queue (the console's "mark all read"). */
  clear(): void;
  /** Drop the in-app entries `drop` names, keeping the rest in order. */
  clearWhere(drop: (delivery: Delivery) => boolean): void;
  /** Forget the dedupe set — used by the "send a test" path so an operator
   *  can re-fire a rule they just edited. */
  forget(key: string): void;
};

/**
 * The stateful shell around the pure evaluator: the dedupe set and the
 * in-app queue, both in memory, plus sink fan-out. Sinks are injected —
 * nothing here spawns `osascript` or opens a socket by itself, so the
 * server's tests never do either. The shipping composition passes
 * {@link defaultNotificationSinks}.
 */
export function createNotificationCentre(sinks: NotificationSinks = {}): NotificationCentre {
  const delivered = new Set<string>();
  let queue: Delivery[] = [];

  /** The sinks that can carry THIS delivery, in canonical order. */
  const usable = (candidate: Delivery, webhookUrl: string | null): readonly NotificationSink[] => {
    const fired: NotificationSink[] = [];
    if (candidate.sinks.includes("in-app")) fired.push("in-app");
    if (candidate.sinks.includes("os") && sinks.os !== undefined) fired.push("os");
    if (candidate.sinks.includes("webhook") && sinks.webhook !== undefined && webhookUrl !== null) {
      fired.push("webhook");
    }
    return fired;
  };

  return {
    poll: (input, webhookUrl) => {
      const result = evaluateNotifications({ ...input, delivered });
      const deliveries: Delivery[] = [];
      const suppressed = [...result.suppressed];
      for (const candidate of result.deliveries) {
        const fired = usable(candidate, webhookUrl);
        if (fired.length === 0) {
          // Nothing carried it, so nothing is remembered: burning the dedupe
          // key here would make this occurrence unreachable forever.
          suppressed.push({
            key: candidate.key,
            kind: candidate.kind,
            harnessId: candidate.harnessId,
            reason: "sink-unavailable",
          });
          continue;
        }
        const final: Delivery = { ...candidate, sinks: fired };
        delivered.add(final.key);
        if (fired.includes("in-app")) queue = [final, ...queue].slice(0, MAX_INAPP_DELIVERIES);
        if (fired.includes("os")) sinks.os?.(final);
        if (fired.includes("webhook") && webhookUrl !== null) sinks.webhook?.(final, webhookUrl);
        deliveries.push(final);
      }
      return { deliveries, suppressed };
    },
    availability: (webhookUrl) => [
      { sink: "in-app", available: true, reason: null },
      sinks.os !== undefined
        ? { sink: "os", available: true, reason: null }
        : {
            sink: "os",
            available: false,
            reason:
              "no OS notifier on this platform — macOS uses osascript and Linux notify-send; there is none this manager drives here",
          },
      sinks.webhook === undefined
        ? {
            sink: "webhook",
            available: false,
            reason: "this manager was built with no webhook sink",
          }
        : webhookUrl === null
          ? { sink: "webhook", available: false, reason: "no webhook URL is configured" }
          : { sink: "webhook", available: true, reason: null },
    ],
    inApp: () => queue,
    clear: () => {
      queue = [];
    },
    clearWhere: (drop) => {
      queue = queue.filter((delivery) => !drop(delivery));
    },
    forget: (key) => {
      delivered.delete(key);
    },
  };
}

/**
 * Senders over sinks of the first shape, which each take a delivery: the seam a test hands
 * Home to see what its tick sent.
 */
export function sendersFromSinks(sinks: NotificationSinks): NotificationSenders {
  const deliveryOf = (notice: OutgoingNotice): Delivery => ({
    key: notice.notice,
    kind: legacyKindOf(notice.reason, notice.kind) as NotificationKind,
    harnessId: notice.harness ?? notice.harnesses?.[0] ?? "",
    specName: notice.slug ?? "",
    label: notice.label,
    ref: notice.ref,
    sinks: [notice.sink === "os" ? "os" : "webhook"],
    at: notice.at,
  });
  const os = sinks.os;
  const webhook = sinks.webhook;
  return {
    ...(os !== undefined
      ? {
          os: async (_argv: readonly string[], notice: OutgoingNotice) => {
            await os(deliveryOf(notice));
            return { ok: true as const };
          },
        }
      : {}),
    ...(webhook !== undefined
      ? {
          webhook: async (request: { readonly url: string }, notice: OutgoingNotice) => {
            await webhook(deliveryOf(notice), request.url);
            return { ok: true as const };
          },
        }
      : {}),
  };
}
