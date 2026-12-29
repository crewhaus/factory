/**
 * The home area's zod schemas. Requests are strict; responses pass unknown fields
 * through. `home.type-checks.ts` holds each one to its type.
 */
import { z } from "zod";
import {
  ASSISTANT_ACT_STATES,
  ASSISTANT_QUESTION_MAX,
  ASSISTANT_STATES,
  ASSISTANT_WITHHELD_REASONS,
  EXPORT_FORMATS,
  HOME_REACHED_BY,
} from "../areas/home.js";
import { isId } from "../ids.js";
import {
  commandAccepted,
  commandReceipt,
  grantId,
  harnessId,
  principalId,
  refString,
  ruleId,
} from "./core.js";

export const exportFormatQuery = z
  .object({ format: z.enum(EXPORT_FORMATS as unknown as ["csv", "jsonl"]).optional() })
  .strict();

export const specExport = z
  .object({
    filename: z.string(),
    contentType: z.literal("application/yaml"),
    text: z.string(),
    note: z.string().nullable(),
  })
  .passthrough();

export const evalResultsExport = z
  .object({
    filename: z.string(),
    contentType: z.enum(["text/csv", "application/x-ndjson"]),
    format: z.enum(EXPORT_FORMATS as unknown as ["csv", "jsonl"]),
    runId: z.string(),
    text: z.string(),
    rows: z.number().int().min(0),
    masked: z.literal(true),
  })
  .passthrough();

export const harnessExportAccepted = commandAccepted.extend({
  path: z.string(),
  command: z.string(),
  job: z.object({ jobId: z.string(), state: z.string() }).passthrough().nullable(),
});

const harnessExportRow = z
  .object({ name: z.string(), bytes: z.number().int().min(0), at: z.string() })
  .passthrough();

export const harnessExportList = z
  .object({ exports: z.array(harnessExportRow), note: z.string() })
  .passthrough();

const count = z.number().int().min(0);
const micros = z.number().int();

export const homeStatus = z
  .object({
    host: z
      .object({
        name: z.string().optional(),
        loopback: z.boolean(),
        reachedBy: z.enum(HOME_REACHED_BY as unknown as ["loopback", "lan", "proxy"]),
      })
      .passthrough(),
    version: z.string(),
    service: z
      .object({
        installed: z.union([z.boolean(), z.literal("unknown")]),
        autostart: z.boolean().optional(),
      })
      .passthrough(),
    counts: z
      .object({
        harnesses: count.optional(),
        needsYou: count.optional(),
        working: count.optional(),
        paused: count.optional(),
        notResponding: count.optional(),
        waitingForBudget: count.optional(),
      })
      .passthrough(),
    notes: z.array(z.object({ count: z.string(), note: z.string() }).passthrough()).optional(),
    asOf: z.string(),
  })
  .passthrough();

const spendRow = z
  .object({
    harness: harnessId,
    name: z.string(),
    present: z.boolean(),
    why: z.enum(["no_period", "spec_unreadable"]).optional(),
    note: z.string(),
    verb: z.string(),
    periodId: z.string().optional(),
    every: z.enum(["day", "week", "month"]).optional(),
    renewsAt: z.string().optional(),
    timezone: z.string().optional(),
    capUsdMicros: micros.optional(),
    extensionsUsdMicros: micros.optional(),
    spentUsdMicros: micros.optional(),
    reservedUsdMicros: micros.optional(),
    unknownCalls: count.optional(),
    exhausted: z.boolean().optional(),
    truncated: z.boolean().optional(),
  })
  .passthrough();

export const homeSpend = z
  .object({
    rows: z.array(spendRow),
    totals: z
      .object({
        harnesses: count,
        capUsdMicros: micros,
        spentUsdMicros: micros,
        reservedUsdMicros: micros,
        unknownCalls: count,
        lowerBound: z.literal(true).optional(),
      })
      .passthrough(),
    asOf: z.string(),
  })
  .passthrough();

const harnessAccessGrant = z
  .object({
    id: grantId.optional(),
    role: z.string(),
    scope: z.enum(["home", "group", "harness"]),
    expiresAt: z.string().optional(),
  })
  .passthrough();

export const harnessAccess = z
  .object({
    harness: harnessId,
    members: z.array(
      z
        .object({
          principal: principalId,
          name: z.string().optional(),
          kind: z.enum(["member", "service"]),
          grants: z.array(harnessAccessGrant),
        })
        .passthrough(),
    ),
    note: z.string(),
  })
  .passthrough();

const conversationId = z.string().refine((id) => isId("cnv", id), "expected a cnv_ id");

const assistantCaps = z
  .object({ dailyCapUsd: z.number(), dailyCapAnswers: z.number().int() })
  .passthrough();

const assistantUsedToday = z
  .object({ costUsdMicros: micros.min(0), unpricedAnswers: count })
  .passthrough();

export const assistantStatus = z
  .object({
    state: z.enum(
      ASSISTANT_STATES as unknown as [
        "on",
        "off",
        "no-model",
        "no-credential",
        "provider-changed",
        "unavailable",
      ],
    ),
    provider: z.string().optional(),
    model: z.string().optional(),
    caps: assistantCaps.optional(),
    usedToday: assistantUsedToday.optional(),
    mayAsk: z.boolean(),
    actsReleased: z.boolean(),
    note: z.string(),
  })
  .passthrough();

export const assistantAskRequest = z
  .object({
    question: z.string().min(1).max(ASSISTANT_QUESTION_MAX),
    about: refString,
    conversation: conversationId.optional(),
  })
  .strict();

const assistantDetails = z.array(
  z.object({ label: z.string(), text: z.string(), at: z.string().optional() }).passthrough(),
);

const assistantSuggestion = z
  .object({
    operation: z.string(),
    params: z.record(z.string()),
    body: z.record(z.unknown()),
    title: z.string(),
    consequence: z.string(),
    details: assistantDetails,
    rung: z.enum(["confirm", "typed"]),
    twin: z.string().nullable(),
    mayRun: z.boolean(),
    needs: z.string().optional(),
    reason: z.string(),
  })
  .passthrough();

const planNumber = z.number().int().positive();
const planDigest = z.string().regex(/^[0-9a-f]{64}$/);

const assistantPlan = z
  .object({
    plan: planNumber,
    planDigest,
    rule: ruleId,
    revision: z.number().int().positive(),
    operations: z.array(
      z
        .object({
          operation: z.string(),
          title: z.string(),
          consequence: z.string(),
          details: assistantDetails,
          twin: z.string().nullable(),
        })
        .passthrough(),
    ),
    cannot: z.array(z.object({ title: z.string(), needs: z.string() }).passthrough()),
  })
  .passthrough();

export const assistantAnswer = z
  .object({
    conversation: conversationId,
    turn: z.number().int().min(1),
    kind: z.enum(["answer", "suggestion"]),
    text: z.string(),
    used: z.array(
      z.object({ ref: z.string(), operation: z.string(), label: z.string() }).passthrough(),
    ),
    withheld: z.array(
      z
        .object({
          ref: z.string().optional(),
          operation: z.string(),
          reason: z.enum(
            ASSISTANT_WITHHELD_REASONS as unknown as ["instructions", "people", "too-large"],
          ),
        })
        .passthrough(),
    ),
    warned: count,
    suggestions: z.array(assistantSuggestion),
    dropped: count,
    plan: assistantPlan.optional(),
    actWithheld: z.literal(true).optional(),
    usage: z
      .object({
        in: count,
        out: count,
        costUsdMicros: micros.min(0).nullable(),
        model: z.string(),
        provider: z.string(),
      })
      .passthrough(),
    usedToday: assistantUsedToday,
  })
  .passthrough();

export const assistantActRequest = z.object({ plan: planNumber, planDigest }).strict();

export const assistantActed = z
  .object({
    receipt: commandReceipt,
    operations: z.array(
      z
        .object({
          operation: z.string(),
          title: z.string(),
          state: z.enum(
            ASSISTANT_ACT_STATES as unknown as [
              "done",
              "recorded",
              "started",
              "refused",
              "failed",
              "unknown",
              "not-run",
            ],
          ),
          cmd: z.string().optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

export const assistantSettingsRequest = z
  .object({
    enabled: z.boolean().optional(),
    // A provider's short name, compared with the one Home's model connection names.
    provider: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,31}$/)
      .optional(),
    dailyCapUsd: z.number().min(0.01).max(100).optional(),
    dailyCapAnswers: z.number().int().min(1).max(500).optional(),
  })
  .strict();

export const HOME_SCHEMAS = Object.freeze({
  exportFormatQuery,
  specExport,
  evalResultsExport,
  harnessExportAccepted,
  harnessExportList,
  homeStatus,
  homeSpend,
  harnessAccess,
  assistantStatus,
  assistantAskRequest,
  assistantAnswer,
  assistantSettingsRequest,
  assistantActRequest,
  assistantActed,
});
