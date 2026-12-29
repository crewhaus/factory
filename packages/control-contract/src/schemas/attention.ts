/**
 * The attention area's zod schemas. Queries are strict; responses pass unknown fields
 * through. `attention.type-checks.ts` holds each one to its type in the main entry.
 *
 * No field is named like a credential and nothing is keyed by a kind: Home masks every
 * answer by key name, so a breakdown is an array of rows.
 */
import { z } from "zod";
import {
  ATTENTION_ACTION_EVENTS,
  ATTENTION_ACT_CHOICES,
  ATTENTION_BANDS,
  ATTENTION_JOBS,
  ATTENTION_KINDS,
  ATTENTION_MESSAGE_MAX_BYTES,
  ATTENTION_NOTE_MAX_BYTES,
  ATTENTION_PLACES,
  ATTENTION_RESOLUTIONS,
  ATTENTION_SOURCE_KINDS,
  ATTENTION_STATES,
  AUTHORITY_PRESET_IDS,
  CAUSE_KINDS,
  DECISION_CLASSES,
  DEFER_REASONS,
  DISMISS_REASONS,
  EMPTY_REASONS,
  NOTIFICATION_HARNESS_CHOICES,
  NOTIFICATION_SINK_NAMES,
  NOTIFICATION_SMTP_SECURITY,
  PAGE_LIMIT_MAX,
  RECEIPT_VIA,
  isPermission,
} from "../index.js";
import { commandReceipt, cursorString, harnessId, listEnvelope, storedActor } from "./core.js";

function oneOf<T extends string>(list: readonly T[]) {
  return z.enum(list as unknown as [T, ...T[]]);
}

const timestamp = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)), "expected a timestamp");
const count = z.number().int().nonnegative();
const percentile = z.number().nonnegative().nullable();
const attentionRef = z.string().regex(/^home\/attention\/att_[0-9a-hjkmnp-tv-z]{26}$/);
/** A harness by its id or its name: never free text. */
const harnessName = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/);

const text = z
  .object({
    template: z.string().min(1),
    params: z.record(z.union([z.string(), z.number()])),
  })
  .passthrough();

const evidence = z.object({ kind: z.string(), ref: z.string(), label: z.string() }).passthrough();

const choice = z
  .object({
    id: z.string().min(1),
    needs: oneOf(DECISION_CLASSES),
    cliTwin: z.string().nullable(),
    nullReason: z.string().optional(),
    permission: z.string().optional(),
    job: oneOf(ATTENTION_JOBS).optional(),
    place: oneOf(ATTENTION_PLACES).optional(),
  })
  .passthrough();

const freshness = z
  .object({
    asOf: timestamp,
    mode: z.enum(["projection", "direct-fold"]),
    stale: z.boolean().optional(),
    note: z.string().optional(),
  })
  .passthrough();

export const attentionItem = z
  .object({
    ref: attentionRef,
    kind: oneOf(ATTENTION_KINDS),
    band: oneOf(ATTENTION_BANDS),
    harness: harnessId.optional(),
    harnesses: z.array(harnessId).optional(),
    source: z.object({ kind: oneOf(ATTENTION_SOURCE_KINDS), id: z.string() }).passthrough(),
    title: text,
    whyNow: text,
    affected: z.object({ runs: z.array(z.string()).max(50), count }).passthrough(),
    evidence: z.array(evidence),
    choices: z.array(choice),
    recommendation: z.object({ choiceId: z.string(), reason: text }).passthrough().optional(),
    deadline: z
      .object({ at: timestamp, source: z.enum(["agreement", "ttl"]) })
      .passthrough()
      .optional(),
    ifUnanswered: z.object({ template: z.string() }).passthrough().optional(),
    requiredClass: oneOf(DECISION_CLASSES),
    state: oneOf(ATTENTION_STATES),
    resolution: z
      .object({ how: oneOf(ATTENTION_RESOLUTIONS), at: timestamp, via: z.string().optional() })
      .passthrough()
      .optional(),
    cause: z
      .object({ id: z.string().min(1), kind: oneOf(CAUSE_KINDS), label: z.string() })
      .passthrough()
      .optional(),
    binding: z.object({ digestPrefix: z.string() }).passthrough().optional(),
    evidenceRev: z.string().regex(/^[0-9a-f]{16}$/),
    since: timestamp,
    asks: z.object({ count, refusedAt: timestamp.optional() }).passthrough().optional(),
    previous: attentionRef.optional(),
    body: z.unknown(),
    bodyWithheld: z.literal(true).optional(),
    hidden: z.array(z.literal("people")).optional(),
    sensitivity: z.literal("people").optional(),
    assignee: storedActor.optional(),
    deferral: z
      .object({
        until: timestamp,
        reasonCode: oneOf(DEFER_REASONS).optional(),
        deadlineMoved: z.boolean(),
      })
      .passthrough()
      .optional(),
    snoozedUntil: timestamp.optional(),
    previously: z
      .object({
        how: oneOf(ATTENTION_RESOLUTIONS),
        at: timestamp,
        evidenceRev: z.string().regex(/^[0-9a-f]{16}$/),
      })
      .passthrough()
      .optional(),
    anomalies: count.optional(),
    freshness,
  })
  .passthrough();

/** A person an answer names: the id it carries, and the name to show for it. */
const person = z.object({ id: storedActor, name: z.string().min(1) }).passthrough();

export const attentionList = listEnvelope.extend({
  items: z.array(attentionItem),
  advisorUnchecked: z.array(harnessId).optional(),
  names: z.array(z.object({ id: harnessId, name: z.string() }).passthrough()).optional(),
  people: z.array(person).optional(),
  you: z
    .array(
      z
        .object({
          harness: harnessId,
          act: z.boolean(),
          class: oneOf(DECISION_CLASSES).nullable(),
          content: z.boolean(),
          can: z.array(
            z.string().refine((id): boolean => isPermission(id), "expected a permission"),
          ),
        })
        .passthrough(),
    )
    .optional(),
});

export const attentionListQuery = z
  .object({
    harness: harnessName.optional(),
    kind: oneOf(ATTENTION_KINDS).optional(),
    band: oneOf(ATTENTION_BANDS).optional(),
    state: z.enum(["open", "all"]).optional(),
    limit: z.coerce.number().int().min(1).max(PAGE_LIMIT_MAX).optional(),
    cursor: cursorString.optional(),
  })
  .strict();

export const attentionMetricsQuery = z
  .object({
    harness: harnessName.optional(),
    since: z
      .string()
      .regex(/^[1-9][0-9]{0,4}[dhm]$/)
      .optional(),
  })
  .strict();

const openRow = z
  .object({ kind: z.string(), open: count, p50Ms: percentile, p90Ms: percentile })
  .passthrough();
const resolutionRow = z
  .object({ kind: z.string(), resolved: count, p50Ms: percentile, p90Ms: percentile })
  .passthrough();
const viaRow = z
  .object({ decidedVia: z.string(), resolved: count, p50Ms: percentile, p90Ms: percentile })
  .passthrough();

export const attentionMetrics = z
  .object({
    since: timestamp,
    asOf: timestamp,
    harnesses: count,
    open: z.array(openRow),
    resolution: z.array(resolutionRow),
    resolutionByVia: z.array(viaRow),
    fallbacks: count,
    reasks: count,
    avoidableAsks: count.nullable(),
    unreachable: z.array(harnessId).optional(),
  })
  .passthrough();

// ---------------------------------------------------------------------------
// What a person does about an item
// ---------------------------------------------------------------------------

/** A person's own words beside a verdict. The writer counts its bytes, not its characters. */
const note = z.string().min(1).max(ATTENTION_NOTE_MAX_BYTES);

export const attentionResolveRequest = z
  .object({
    choice: z
      .string()
      .refine((value) => ATTENTION_ACT_CHOICES.includes(value), "not a choice an item offers"),
    expect: z.string().min(1).max(64).optional(),
    note: note.optional(),
  })
  .strict();

export const attentionAssignRequest = z
  .object({ to: z.string().regex(/^prn_[0-9a-hjkmnp-tv-z]{26}$/) })
  .strict();

export const attentionDeferRequest = z
  .object({ until: timestamp, reason: oneOf(DEFER_REASONS) })
  .strict();

export const attentionSnoozeRequest = z.object({ harness: harnessName, until: timestamp }).strict();

export const attentionDismissRequest = z
  .object({ reasonCode: oneOf(DISMISS_REASONS), note: note.optional() })
  .strict();

export const attentionNoteRequest = z.object({ note: note.optional() }).strict();

export const attentionMessageRequest = z
  .object({ text: z.string().min(1).max(ATTENTION_MESSAGE_MAX_BYTES) })
  .strict();

export const attentionActed = z
  .object({
    receipt: commandReceipt,
    ref: attentionRef,
    harness: harnessId,
    event: oneOf(ATTENTION_ACTION_EVENTS),
    state: oneOf(ATTENTION_STATES),
    detail: z.string().optional(),
    job: z.string().optional(),
  })
  .passthrough();

export const attentionMessages = z
  .object({
    ref: attentionRef,
    items: z.array(
      z.object({ at: timestamp, by: storedActor, via: z.string(), text: z.string() }).passthrough(),
    ),
    people: z.array(person).optional(),
    truncated: z
      .object({ reason: z.string(), verb: z.string().optional() })
      .passthrough()
      .optional(),
    empty: z
      .object({ reason: oneOf(EMPTY_REASONS), remedy: z.string().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

// ---------------------------------------------------------------------------
// The agreement (Setup › Authority)
// ---------------------------------------------------------------------------

const authorityClassView = z
  .object({
    class: z.string(),
    label: z.string(),
    policy: z.string().optional(),
    policyText: z.string(),
    limits: z.array(z.string()),
    otherwise: z.string(),
  })
  .passthrough();

export const authorityView = z
  .object({
    present: z.boolean(),
    note: z.string(),
    verb: z.string(),
    policyRevision: z.string().optional(),
    preset: z
      .object({ id: z.string(), label: z.string(), describe: z.string() })
      .passthrough()
      .optional(),
    rows: z.array(authorityClassView),
    decisions: z.array(z.object({ class: z.string(), text: z.string() }).passthrough()),
    checksOnThisComputer: z.boolean().nullable(),
    conflicts: z.array(
      z.object({ setting: z.string(), agreement: z.string(), class: z.string() }).passthrough(),
    ),
    fallbackNote: z.string(),
    you: z.object({ edit: z.boolean() }).passthrough().optional(),
  })
  .passthrough();

export const authorityPreviewRequest = z
  .object({ preset: z.enum(AUTHORITY_PRESET_IDS).optional() })
  .strict();

const authorityPreviewRow = z
  .object({
    rule: z.object({ type: z.string(), pattern: z.string() }).passthrough(),
    class: z.string(),
    source: z.literal("agreement"),
    allows: z.string(),
    overrides: z.array(z.string()).optional(),
    overriddenBy: z.array(z.string()).optional(),
  })
  .passthrough();

export const authorityPreview = z
  .object({
    present: z.boolean(),
    note: z.string(),
    verb: z.string(),
    preset: z.string().optional(),
    rows: z.array(authorityPreviewRow),
    conflicts: z.array(z.object({ setting: z.string(), agreement: z.string() }).passthrough()),
    notes: z.array(z.string()),
  })
  .passthrough();

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

const clock = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/);
const groupName = z.string().min(1).max(64);
const sinkName = oneOf(NOTIFICATION_SINK_NAMES);

const sinkRow = z
  .object({
    sink: sinkName,
    available: z.boolean(),
    reason: z.string().nullable(),
    note: z.string().optional(),
  })
  .passthrough();

const quietSchedule = z
  .object({
    timezone: z.string().min(1).max(64),
    quietWindows: z
      .array(z.object({ start: clock, end: clock, days: z.array(z.string()).optional() }).strict())
      .max(14),
    blackoutDates: z
      .array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/))
      .max(60)
      .optional(),
  })
  .strict();

const mineFields = {
  rules: z.array(z.object({ kind: z.string().min(1), enabled: z.boolean() }).strict()).optional(),
  mutedGroups: z.array(groupName).max(200).optional(),
  harnesses: z
    .record(harnessId, oneOf(NOTIFICATION_HARNESS_CHOICES))
    .refine((map) => Object.keys(map).length <= 200, "at most 200 harnesses")
    .optional(),
  quiet: quietSchedule.nullable().optional(),
  letUrgentThrough: z.boolean().optional(),
  digest: z
    .object({ at: clock, timezone: z.string().min(1).max(64) })
    .strict()
    .nullable()
    .optional(),
  sinks: z
    .object({
      os: z.boolean().optional(),
      email: z.string().max(254).nullable().optional(),
      slack: z.boolean().optional(),
    })
    .strict()
    .optional(),
};

/** A person's write: their preferences, and the code Home mailed to confirm their address. */
export const notificationPreferencesPut = z
  .object({
    ...mineFields,
    emailCode: z
      .string()
      .regex(/^[0-9]{6}$/)
      .optional(),
  })
  .strict();

export const notificationPreferences = z
  .object({
    mine: z.object({ ...mineFields, emailConfirmed: z.boolean().optional() }).passthrough(),
    updatedAt: timestamp.nullable(),
    owner: z.boolean(),
    sinks: z.array(sinkRow),
    last24h: z.object({ sent: count, failed: count, truncated: z.boolean() }).passthrough(),
  })
  .passthrough();

export const notificationTestRequest = z.object({ sink: sinkName }).strict();

export const notificationDigest = z
  .object({
    set: z.boolean(),
    at: clock.nullable(),
    timezone: z.string().nullable(),
    date: z.string().nullable(),
    waiting: count,
    byBand: z.array(z.object({ band: z.string(), count }).passthrough()),
    oldest: z.array(z.object({ band: z.string(), refs: z.array(z.string()) }).passthrough()),
    resolved: count,
    mergeReady: count,
    text: z.string(),
  })
  .passthrough();

export const notificationsStatus = z
  .object({
    service: z
      .object({
        present: z.boolean(),
        state: z.string(),
        note: z.string(),
        verb: z.string().nullable(),
      })
      .passthrough(),
    tick: z
      .object({ at: timestamp, planned: count, sent: count, held: count, failed: count })
      .passthrough()
      .nullable(),
    sinks: z.array(sinkRow),
    recipients: count,
    records: z
      .object({ present: count, note: z.string(), verb: z.string().nullable() })
      .passthrough(),
  })
  .passthrough();

const smtp = z
  .object({
    host: z.string().min(1).max(253),
    port: z.number().int().min(1).max(65_535),
    from: z.string().min(3).max(254),
    security: oneOf(NOTIFICATION_SMTP_SECURITY),
    username: z.string().max(254).optional(),
  })
  .strict();

const ruleRow = z
  .object({
    kind: z.string().min(1),
    enabled: z.boolean(),
    sinks: z.array(z.string()),
    mutedGroups: z.array(groupName),
  })
  .strict();

const homeQuiet = z
  .object({
    enabled: z.boolean(),
    startHour: z.number().int().min(0).max(23),
    endHour: z.number().int().min(0).max(23),
    utcOffsetMinutes: z.number().int().min(-840).max(840),
  })
  .strict();

export const notificationSettings = z
  .object({
    rules: z.array(ruleRow.passthrough()),
    quietHours: homeQuiet.passthrough(),
    mutedGroups: z.array(z.string()),
    webhookUrl: z.string().nullable(),
    webhookSet: z.boolean(),
    webhookSigned: z.boolean(),
    webhookProblem: z.string().nullable(),
    smtp: smtp.passthrough().nullable(),
    smtpSet: z.boolean(),
    smtpLogin: z.boolean(),
    smtpProblem: z.string().nullable(),
  })
  .passthrough();

export const notificationSettingsPut = z
  .object({
    rules: z.array(ruleRow).optional(),
    quietHours: homeQuiet.optional(),
    mutedGroups: z.array(groupName).max(200).optional(),
    webhookUrl: z.string().max(2048).nullable().optional(),
    webhookSigningSecret: z.string().min(1).max(512).nullable().optional(),
    smtp: smtp.nullable().optional(),
    smtpPassword: z.string().min(1).max(512).nullable().optional(),
  })
  .strict();

export const ATTENTION_SCHEMAS = {
  authorityPreview,
  authorityPreviewRequest,
  authorityView,
  attentionActed,
  attentionAssignRequest,
  attentionDeferRequest,
  attentionDismissRequest,
  attentionItem,
  attentionList,
  attentionListQuery,
  attentionMessageRequest,
  attentionMessages,
  attentionMetrics,
  attentionMetricsQuery,
  attentionNoteRequest,
  attentionResolveRequest,
  attentionSnoozeRequest,
  notificationDigest,
  notificationPreferences,
  notificationPreferencesPut,
  notificationSettings,
  notificationSettingsPut,
  notificationTestRequest,
  notificationsStatus,
} as const;
