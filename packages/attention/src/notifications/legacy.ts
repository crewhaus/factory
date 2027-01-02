/**
 * Home's notification rules: the vocabulary people have set since the first notification
 * settings, kept as the words for "tell me right away". One rule per kind, three Home-wide
 * sinks (in Home, this computer, a webhook), muted groups and a quiet window at a fixed
 * offset. A person's own preferences (`records.ts`) sit on top of these.
 *
 * DEFAULT OFF, WITH ONE EXCEPTION. Every rule ships disabled except `approval-parked`,
 * because a request that waits on a person is the one thing nothing else in the product
 * will tell them about. Everything else is visible on a screen people already open, so
 * they opt in.
 *
 * Signals are derived from what Home already knows about each harness. A waiting request
 * is no longer one of them: requests are inbox items, one notice per request.
 */
import { createHash } from "node:crypto";
import { HARNESS_ID_RE, classifyRunId } from "@crewhaus/control-contract";

/** The rule kinds, in the order the settings screen lists them. */
export const NOTIFICATION_KINDS = [
  "approval-parked",
  "exit-30",
  "exit-31",
  "exit-33",
  "eval-gate-failed",
  "incident-opened",
  "dream-overdue",
  "budget-80",
  "crash-looping",
  "credential-probe-failed",
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

/** The sinks a Home-wide rule names. */
export const NOTIFICATION_SINKS = ["in-app", "os", "webhook"] as const;
export type NotificationSink = (typeof NOTIFICATION_SINKS)[number];

/** Human labels: the console renders these rather than the slugs. */
export const KIND_LABELS: Readonly<Record<NotificationKind, string>> = {
  "approval-parked": "an approval is parked on a human",
  "exit-30": "a run exited 30 (provider rejected the credentials)",
  "exit-31": "a run exited 31 (provider funding)",
  "exit-33": "a run exited 33 (its budget ran out)",
  "eval-gate-failed": "an eval gate failed against its baseline",
  "incident-opened": "an incident was opened",
  "dream-overdue": "a dream is overdue by more than two windows",
  "budget-80": "spend passed 80% of this period's budget",
  "crash-looping": "a daemon is crash-looping",
  "credential-probe-failed": "a credential probe failed",
};

/** The words for what several runs fail for: they stand for every failure until it is over. */
export const CAUSE_LABELS: Readonly<Partial<Record<NotificationKind, string>>> = {
  "exit-30": "runs are failing: the provider rejected the credentials",
  "exit-31": "runs are failing: the provider account needs funding",
  "exit-33": "runs are failing: a budget ran out",
};

/**
 * What a notice says of a harness whose run ledger or spec has stayed unreadable: its failed
 * runs cannot be told, or not by their cause, so this is. It is no rule kind of its own: it goes under the rules of
 * failed runs, and names no run and no cause.
 */
export const RUNS_UNREADABLE = "runs-unreadable";
export const RUNS_UNREADABLE_LABEL =
  "its run records or its spec cannot be read, so failed runs there are not told";

/**
 * The kinds only a harness's spec can answer: which evals, which cadence, which budget, which
 * variables. A signal that names them all in `unread` is of a harness whose spec was not read.
 */
export const SPEC_KINDS: readonly NotificationKind[] = [
  "eval-gate-failed",
  "dream-overdue",
  "budget-80",
  "credential-probe-failed",
];

/** The rule kinds a failed run can fall under. */
export const FAILED_RUN_KINDS: readonly NotificationKind[] = ["exit-30", "exit-31", "exit-33"];

export type NotificationRule = {
  readonly kind: NotificationKind;
  readonly enabled: boolean;
  readonly sinks: readonly NotificationSink[];
  /** Groups this rule ignores (in addition to the global muted list). */
  readonly mutedGroups: readonly string[];
};

export type QuietHours = {
  readonly enabled: boolean;
  /** Local hour the quiet window opens (0-23). */
  readonly startHour: number;
  /** Local hour it closes (0-23). Wrapping windows (22 to 7) are the norm. */
  readonly endHour: number;
  /** Minutes to add to UTC to get local time. */
  readonly utcOffsetMinutes: number;
};

export const DEFAULT_QUIET_HOURS: QuietHours = {
  enabled: false,
  startHour: 22,
  endHour: 7,
  utcOffsetMinutes: 0,
};

/** Every kind, disabled, except parked approvals (in-app only). */
export const DEFAULT_RULES: readonly NotificationRule[] = NOTIFICATION_KINDS.map((kind) => ({
  kind,
  enabled: kind === "approval-parked",
  sinks: ["in-app"] as readonly NotificationSink[],
  mutedGroups: [],
}));

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const isNotificationKind = (v: unknown): v is NotificationKind =>
  typeof v === "string" && (NOTIFICATION_KINDS as readonly string[]).includes(v);

const isSink = (v: unknown): v is NotificationSink =>
  typeof v === "string" && (NOTIFICATION_SINKS as readonly string[]).includes(v);

/**
 * Coerce whatever arrived into exactly one rule per known kind, in the canonical order.
 * Unknown kinds are dropped and missing kinds fall back to their default, so a partial
 * list never disables a rule it did not mention.
 */
export function normalizeRules(raw: unknown): readonly NotificationRule[] {
  const byKind = new Map<NotificationKind, NotificationRule>();
  for (const rule of DEFAULT_RULES) byKind.set(rule.kind, rule);
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!isRecord(item) || !isNotificationKind(item["kind"])) continue;
      const sinks: NotificationSink[] = Array.isArray(item["sinks"])
        ? item["sinks"].filter(isSink)
        : ["in-app"];
      const mutedGroups = Array.isArray(item["mutedGroups"])
        ? item["mutedGroups"].filter((g): g is string => typeof g === "string")
        : [];
      byKind.set(item["kind"], {
        kind: item["kind"],
        enabled: item["enabled"] === true,
        // A rule with no sink cannot notify: it falls back to the in-app badge.
        sinks: sinks.length > 0 ? sinks : ["in-app"],
        mutedGroups,
      });
    }
  }
  return NOTIFICATION_KINDS.map((kind) => byKind.get(kind) as NotificationRule);
}

const hour = (v: unknown, fallback: number): number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 23 ? v : fallback;

export function normalizeQuietHours(raw: unknown): QuietHours {
  if (!isRecord(raw)) return DEFAULT_QUIET_HOURS;
  const offset = raw["utcOffsetMinutes"];
  return {
    enabled: raw["enabled"] === true,
    startHour: hour(raw["startHour"], DEFAULT_QUIET_HOURS.startHour),
    endHour: hour(raw["endHour"], DEFAULT_QUIET_HOURS.endHour),
    utcOffsetMinutes:
      typeof offset === "number" && Number.isFinite(offset) && Math.abs(offset) <= 14 * 60
        ? Math.trunc(offset)
        : 0,
  };
}

/**
 * True when `nowMs` falls inside the quiet window. A window whose bounds are equal is
 * never quiet, so a mis-set field never turns into silence nobody can explain.
 */
export function inQuietHours(q: QuietHours, nowMs: number): boolean {
  if (!q.enabled) return false;
  if (q.startHour === q.endHour) return false;
  const local = new Date(nowMs + q.utcOffsetMinutes * 60_000);
  const h = local.getUTCHours();
  return q.startHour < q.endHour
    ? h >= q.startHour && h < q.endHour
    : h >= q.startHour || h < q.endHour;
}

/** When Home's quiet window next closes, at or after `nowMs`; `undefined` when it is not quiet. */
export function quietHoursEnd(q: QuietHours, nowMs: number): number | undefined {
  if (!inQuietHours(q, nowMs)) return undefined;
  const offset = q.utcOffsetMinutes * 60_000;
  const local = new Date(nowMs + offset);
  const end = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate(),
    q.endHour,
    0,
    0,
    0,
  );
  const at = end > nowMs + offset ? end : end + 86_400_000;
  return at - offset;
}

// ---------------------------------------------------------------------------
// Signals
// ---------------------------------------------------------------------------

/** One harness's notifiable signals, as Home already knows them. */
export type HarnessSignal = {
  readonly harnessId: string;
  readonly specName: string;
  readonly groups: readonly string[];
  /** Pending approvals. Requests are notified as inbox items, one per request. */
  readonly pendingApprovals?: number;
  /** Supervision state, or null when unsupervised. */
  readonly procState: string | null;
  /** `null` when nothing has been measured. */
  readonly evalHealthy: boolean | null;
  readonly openIncidents: number;
  /** Dream specs overdue by more than two windows. */
  readonly overdueDreams: readonly string[];
  /** Recent terminal exits from the run ledger. */
  readonly recentExits: ReadonlyArray<{
    readonly runId: string;
    readonly exitCode: number;
    readonly endedAt: string | null;
  }>;
  /** Spend over the declared budget, or null when no budget is declared. */
  readonly budgetUsedRatio: number | null;
  /** True when a variable the spec names is not set. */
  readonly credentialProbeFailed: boolean;
  /**
   * The kinds this harness could not be asked about this time: that none is named here does
   * not say that such a condition is over.
   */
  readonly unread?: readonly NotificationKind[];
};

export type NotificationEvent = {
  readonly kind: NotificationKind;
  readonly harnessId: string;
  readonly specName: string;
  readonly groups: readonly string[];
  /** Stable per-occurrence key: the dedupe unit. */
  readonly key: string;
  /** For a kind keyed on a condition: the condition, whatever its count is now. */
  readonly stateKey?: string;
  /** How much of it there is now, for a condition that is told again when that rises. */
  readonly count?: number;
  readonly label: string;
  /**
   * What it points at: a run id of a form Home mints, or the harness id. `null` leaves it to
   * the reader, which uses the harness id.
   */
  readonly ref: string | null;
  /**
   * The run whose exit it is, to find the group that holds it. The id can be any text: it
   * goes into no notice, row, claim or label.
   */
  readonly exit?: { readonly runId: string; readonly endedAt: string | null };
};

/** Exit codes that are their own kind. */
const NOTIFIED_EXITS: Readonly<Record<number, NotificationKind>> = {
  30: "exit-30",
  31: "exit-31",
  33: "exit-33",
};

/** The same kinds by the failure class a run's own ledger row gives. */
export const FAILURE_KINDS: Readonly<Record<string, NotificationKind>> = {
  auth: "exit-30",
  billing: "exit-31",
  crewhaus_budget: "exit-33",
};

/**
 * The kinds keyed on a condition rather than on one occurrence: while the condition
 * holds its notices are deduplicated, and each time it holds again is told anew. Within one
 * such time, open incidents and the tenth of a budget that is spent are told again when they
 * rise.
 */
export const STATE_KEYED_KINDS: ReadonlySet<NotificationKind> = new Set([
  "eval-gate-failed",
  "incident-opened",
  "dream-overdue",
  "budget-80",
  "crash-looping",
  "credential-probe-failed",
]);

/** What a condition's key names: `<what>:<harness>[:<state>]`; `undefined` for any other key. */
export function conditionOf(
  key: string,
): { readonly what: string; readonly harness: string } | undefined {
  const [what, harness] = key.split(":");
  return what !== undefined && harness !== undefined && HARNESS_ID_RE.test(harness)
    ? { what, harness }
    : undefined;
}

/** The run-id forms whose length is bounded: the ones a notice carries as they are. */
const isBoundedRunId = (id: string): boolean => {
  const { family } = classifyRunId(id);
  return family !== "unknown" && family !== "federation";
};

/** A short digest that tells two of a harness's own names apart without carrying either. */
const digestOf = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);

/**
 * Turn a fleet snapshot into events. Pure; order is stable. A key and a ref hold only Home's
 * own words, ids of a known form, and digests: a run id that is not one, and a dream's name,
 * appear only as a digest in the key, with the harness id as the ref.
 */
export function deriveEvents(signals: readonly HarnessSignal[]): readonly NotificationEvent[] {
  const events: NotificationEvent[] = [];
  const push = (
    s: HarnessSignal,
    kind: NotificationKind,
    keySuffix: string,
    label: string,
    ref: string | null,
    counted?: { readonly state: string; readonly count: number },
    exit?: NotificationEvent["exit"],
  ): void => {
    const key = `${kind}:${s.harnessId}:${keySuffix}`;
    events.push({
      kind,
      harnessId: s.harnessId,
      specName: s.specName,
      groups: s.groups,
      key,
      ...(counted !== undefined
        ? { stateKey: `${kind}:${s.harnessId}:${counted.state}`, count: counted.count }
        : STATE_KEYED_KINDS.has(kind)
          ? { stateKey: key }
          : {}),
      label,
      ref,
      ...(exit !== undefined ? { exit } : {}),
    });
  };

  for (const s of signals) {
    for (const exit of s.recentExits) {
      const kind = NOTIFIED_EXITS[exit.exitCode];
      if (kind === undefined) continue;
      const known = isBoundedRunId(exit.runId);
      push(
        s,
        kind,
        known ? exit.runId : digestOf(exit.runId),
        `${s.specName}: run exited ${exit.exitCode}`,
        known ? exit.runId : s.harnessId,
        undefined,
        { runId: exit.runId, endedAt: exit.endedAt },
      );
    }
    if (s.evalHealthy === false) {
      push(s, "eval-gate-failed", "latest", `${s.specName}: eval gate failed`, null);
    }
    if (s.openIncidents > 0) {
      push(
        s,
        "incident-opened",
        String(s.openIncidents),
        `${s.specName}: ${s.openIncidents} open incident${s.openIncidents === 1 ? "" : "s"}`,
        null,
        { state: "open", count: s.openIncidents },
      );
    }
    for (const lane of s.overdueDreams) {
      push(s, "dream-overdue", digestOf(lane), `${s.specName}: a dream is overdue`, s.harnessId);
    }
    if (s.budgetUsedRatio !== null && s.budgetUsedRatio >= 0.8) {
      const pct = Math.round(s.budgetUsedRatio * 100);
      // Keyed by decile, so creeping from 81% to 89% does not re-notify, but 90% does.
      const decile = Math.floor(pct / 10);
      push(
        s,
        "budget-80",
        `d${decile}`,
        `${s.specName}: ${pct}% of this period's budget used`,
        null,
        { state: "period", count: decile },
      );
    }
    if (s.procState === "crash-looping") {
      push(s, "crash-looping", "state", `${s.specName}: the daemon is crash-looping`, null);
    }
    if (s.credentialProbeFailed) {
      push(
        s,
        "credential-probe-failed",
        "preflight",
        `${s.specName}: a credential probe failed preflight`,
        null,
      );
    }
  }
  return events;
}

// ---------------------------------------------------------------------------
// The words a notice leaves Home with
// ---------------------------------------------------------------------------

/** Title on the OS toast. Fixed: it is the product, not the event. */
export const OS_NOTIFICATION_TITLE = "CrewHaus Hangar";

/** How long a webhook POST is given before it is abandoned. */
export const WEBHOOK_TIMEOUT_MS = 5_000;

/** Cap on a person's in-app list: a badge, not a log. */
export const MAX_INAPP_DELIVERIES = 100;

/** Longest label an OS toast carries; Home holds the full text. */
const OS_BODY_MAX = 240;

/** One line, no control characters: a notifier argument is no place for an escape sequence. */
export function toastBody(delivery: { readonly label: string }): string {
  const flat = [...delivery.label]
    .map((ch) => (ch < " " || ch === "\u007f" ? " " : ch))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > OS_BODY_MAX ? `${flat.slice(0, OS_BODY_MAX - 1)}…` : flat;
}

/**
 * The argv vector that raises one OS notification, or `undefined` on a platform with no
 * notifier Home drives. Never a shell string: on macOS the body travels as an argv item
 * the script reads back, so nothing in it can become script source. On both platforms the
 * words come after `--`, so none of them is ever read as an option.
 */
export function osNotifierArgv(
  platform: string,
  title: string,
  body: string,
): readonly string[] | undefined {
  if (platform === "darwin") {
    return [
      "osascript",
      "-e",
      "on run argv",
      "-e",
      "display notification (item 1 of argv) with title (item 2 of argv)",
      "-e",
      "end run",
      "--",
      body,
      title,
    ];
  }
  if (platform === "linux") return ["notify-send", "--app-name=crewhaus", "--", title, body];
  return undefined;
}

/** The fields every webhook body carries, as receivers since the first webhook read them. */
export type WebhookFields = {
  readonly kind: string;
  readonly label: string;
  readonly harnessId: string | null;
  readonly specName: string | null;
  readonly ref: string | null;
  readonly at: string;
};

/** The JSON body one webhook delivery POSTs: ids, a kind word and a closed label. */
export function webhookPayload(delivery: WebhookFields): Record<string, unknown> {
  return {
    source: "crewhaus-hangar",
    kind: delivery.kind,
    label: delivery.label,
    harnessId: delivery.harnessId,
    specName: delivery.specName,
    ref: delivery.ref,
    at: delivery.at,
  };
}
