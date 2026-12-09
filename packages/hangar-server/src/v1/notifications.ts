/**
 * The `notifications.*` operations, and the sweep that tells people (#517).
 *
 * - `notifications.status`: whether Home tells people with its window closed, how its last
 *   tick went, where a notice can reach the caller, and how many people are told and have
 *   set their own preferences. Never anyone else's preferences.
 * - `notifications.preferences.get|put`: the caller's own preferences, theirs alone; an
 *   email address is shown only to the person it belongs to. A write is a workspace command.
 * - `notifications.test`: one test notice to the caller on one sink, through the same
 *   claims, sinks and ledger as the tick. This computer's notifications are its owner's.
 * - `notifications.digest`: the caller's daily summary as it would go now. Writes nothing.
 * - `notifications.settings.get|put`: Home's shared block. The webhook's URL and the mail
 *   server's details are shown only to whoever manages Home's settings, the signing secret
 *   and the mail password never; a write is a workspace command.
 *
 * Every refusal writes nothing.
 */
import {
  NOTICE_SINKS,
  type NoticeSink,
  runNotificationsTick,
  smtpSettingsOf,
} from "@crewhaus/attention/notifications";
import type { HomeNotifications } from "@crewhaus/attention/notifications";
import { outcomeOf } from "@crewhaus/control-service";
import {
  type HomeNotificationsService,
  OS_OWNER_ONLY,
  SMTP_PASSWORD_SECRET,
  WEBHOOK_SIGNING_SECRET,
  lastDay,
  mineOf,
  signingSecretProblem,
} from "../notification-ports";
import type { Sweep } from "../scheduler-host";
import { normalizeWebhookUrl } from "../settings";
import type { HomePorts } from "../sweeps";
import type { V1Context, V1Handler } from "./context";
import { V1Error } from "./errors";
import { acceptedAnswer, replayedCommand, submitCommand } from "./submit";

/** How often Home's tick tells people what is due. */
export const NOTIFICATIONS_SWEEP_EVERY_MS = 10_000;

/** The sweep that tells people: one tick of `@crewhaus/attention/notifications`. */
export function notificationsSweep(): Sweep<HomePorts> {
  return {
    name: "notifications",
    everyMs: NOTIFICATIONS_SWEEP_EVERY_MS,
    run: async ({ home, now }) => {
      const notifications = home.notifications;
      if (notifications === undefined) return;
      await runNotificationsTick(notifications.ports, notifications.state, now);
    },
  };
}

function serviceOf(ctx: V1Context): HomeNotificationsService {
  const service = ctx.deps.notifications;
  if (service === undefined) {
    throw new V1Error({
      status: 503,
      code: "unavailable",
      reason: "not_served",
      message: "This Home tells no one: it was started without notifications.",
    });
  }
  return service;
}

const SUCCEEDED = { state: "succeeded" } as const;

const invalid = (message: string): V1Error =>
  new V1Error({ status: 400, code: "invalid", reason: "invalid", message });

const manages = (ctx: V1Context): boolean =>
  ctx.access.authorize("home.settings.manage").allow === true;

const status: V1Handler = async (ctx) => {
  const service = serviceOf(ctx);
  const person = service.personOf(ctx.access.caller);
  const last = service.state.last;
  const present = service.recordCount();
  return {
    status: 200,
    body: {
      service: service.service(),
      tick:
        last === undefined
          ? null
          : {
              at: last.at,
              planned: last.planned,
              sent: last.sent,
              held: last.held,
              failed: last.failed,
            },
      sinks: service.sinkRows(person),
      recipients: service.recipientCount(),
      records: {
        present,
        note:
          present === 0
            ? "No one has set their own preferences yet: Home's rules apply to everyone."
            : `${present} ${present === 1 ? "person has" : "people have"} set their own preferences; everyone else gets Home's rules.`,
        verb: "crewhaus notify status",
      },
    },
  };
};

const preferencesGet: V1Handler = async (ctx) => {
  const service = serviceOf(ctx);
  const person = service.personOf(ctx.access.caller);
  const record = service.recordOf(person);
  return {
    status: 200,
    body: {
      mine: mineOf(record),
      updatedAt: record?.updatedAt ?? null,
      owner: person.owner,
      sinks: service.sinkRows(person),
      last24h: lastDay(service, person, ctx.deps.now()),
    },
  };
};

const preferencesPut: V1Handler = async (ctx) => {
  const service = serviceOf(ctx);
  const person = service.personOf(ctx.access.caller);
  const replay = await replayedCommand(ctx, { ledger: "workspace" });
  if (replay !== undefined) return acceptedAnswer(replay);
  const problem = service.mineProblem(person, ctx.body);
  if (problem !== undefined) {
    throw problem === OS_OWNER_ONLY
      ? new V1Error({ status: 403, code: "forbidden", reason: "owner_only", message: problem })
      : invalid(problem);
  }
  const submitted = await submitCommand<string | undefined>(ctx, {
    ledger: "workspace",
    effect: async () => {
      const written = service.writeMine(person, ctx.body);
      return written.ok
        ? { settle: SUCCEEDED, value: undefined }
        : {
            settle: { state: "failed" as const, outcome: outcomeOf("internal") },
            value: written.reason,
          };
    },
  });
  if (typeof submitted.value === "string") {
    throw new V1Error({ status: 500, code: "internal", message: submitted.value });
  }
  return acceptedAnswer(submitted);
};

const test: V1Handler = async (ctx) => {
  const service = serviceOf(ctx);
  const person = service.personOf(ctx.access.caller);
  const replay = await replayedCommand(ctx, { ledger: "workspace" });
  if (replay !== undefined) return acceptedAnswer(replay);
  const sink = ctx.body["sink"];
  if (!(NOTICE_SINKS as readonly unknown[]).includes(sink)) {
    throw invalid(`sink is one of: ${NOTICE_SINKS.join(", ")}.`);
  }
  const refusal = service.testRefusal(person, sink as NoticeSink);
  if (refusal !== undefined) {
    throw new V1Error({
      status: refusal.status,
      code: refusal.status === 403 ? "forbidden" : refusal.status === 400 ? "invalid" : "conflict",
      reason: refusal.status === 403 ? "owner_only" : "sink_unavailable",
      message: refusal.message,
    });
  }
  const submitted = await submitCommand<{ readonly sent: boolean; readonly error?: string }>(ctx, {
    ledger: "workspace",
    effect: async () => {
      const outcome = await service.sendTest(person, sink as NoticeSink);
      if (outcome.state === "sent") return { settle: SUCCEEDED, value: { sent: true } };
      const error =
        outcome.state === "failed" || outcome.state === "unavailable"
          ? outcome.error
          : "it was not sent";
      return {
        settle: { state: "failed" as const, outcome: outcomeOf("unavailable") },
        value: { sent: false, error },
      };
    },
  });
  return acceptedAnswer(submitted, {
    sink,
    ...(submitted.value !== undefined ? submitted.value : {}),
  });
};

const digest: V1Handler = async (ctx) => {
  const service = serviceOf(ctx);
  const person = service.personOf(ctx.access.caller);
  const record = service.recordOf(person);
  const content = await service.digest(person);
  const set = record?.digest !== undefined && record.digest !== null;
  return {
    status: 200,
    body: {
      set,
      at: set ? (record?.digest?.at ?? null) : null,
      timezone: set ? (record?.digest?.timezone ?? null) : null,
      date: content?.date ?? null,
      waiting: content?.waiting ?? 0,
      byBand: Object.entries(content?.byBand ?? {}).map(([band, count]) => ({ band, count })),
      oldest: Object.entries(content?.oldest ?? {}).map(([band, refs]) => ({ band, refs })),
      resolved: content?.resolved ?? 0,
      mergeReady: content?.mergeReady ?? 0,
      text: content?.text ?? "Nothing is waiting for you, and nothing closed in the last day.",
    },
  };
};

/** Home's shared block, as `notifications.settings.get` answers it to this caller. */
export function settingsView(
  service: HomeNotificationsService,
  current: HomeNotifications,
  managesSettings: boolean,
) {
  const smtp = current.smtp ?? null;
  return {
    rules: current.rules,
    quietHours: current.quietHours,
    mutedGroups: current.mutedGroups,
    webhookUrl: managesSettings ? current.webhookUrl : null,
    webhookSet: current.webhookUrl !== null,
    webhookSigned: service.secrets.has(WEBHOOK_SIGNING_SECRET),
    smtp: managesSettings ? smtp : null,
    smtpSet: smtp !== null,
    smtpLogin: service.secrets.has(SMTP_PASSWORD_SECRET),
  };
}

const settingsGet: V1Handler = async (ctx) => {
  const service = serviceOf(ctx);
  return { status: 200, body: settingsView(service, service.settingsNow(), manages(ctx)) };
};

const settingsPut: V1Handler = async (ctx) => {
  const service = serviceOf(ctx);
  const replay = await replayedCommand(ctx, { ledger: "workspace" });
  if (replay !== undefined) return acceptedAnswer(replay);
  const body = ctx.body;
  // Everything is checked before anything is written.
  if (Object.hasOwn(body, "webhookUrl")) {
    const checked = normalizeWebhookUrl(body["webhookUrl"]);
    if (checked.error !== undefined) throw invalid(checked.error);
  }
  if (Object.hasOwn(body, "smtp")) {
    const checked = smtpSettingsOf(body["smtp"] ?? null);
    if (checked !== null && "problem" in checked) throw invalid(checked.problem);
  }
  const signing = body["webhookSigning"];
  if (typeof signing === "string") {
    const problem = signingSecretProblem(signing);
    if (problem !== undefined) throw invalid(problem);
  }
  const homeFields = ["rules", "quietHours", "mutedGroups", "webhookUrl", "smtp"].filter((f) =>
    Object.hasOwn(body, f),
  );
  const submitted = await submitCommand<string | undefined>(ctx, {
    ledger: "workspace",
    effect: async () => {
      if (homeFields.length > 0) {
        try {
          service.updateSettings(Object.fromEntries(homeFields.map((f) => [f, body[f]])));
        } catch (err) {
          return {
            settle: { state: "rejected" as const, outcome: outcomeOf("invalid") },
            value: err instanceof Error ? err.message : String(err),
          };
        }
      }
      for (const [field, name] of [
        ["webhookSigning", WEBHOOK_SIGNING_SECRET],
        ["smtpPass", SMTP_PASSWORD_SECRET],
      ] as const) {
        if (!Object.hasOwn(body, field)) continue;
        const value = body[field];
        const kept = await service.secrets.set(name, typeof value === "string" ? value : null);
        if (!kept.ok) {
          return {
            settle: { state: "failed" as const, outcome: outcomeOf("internal") },
            value: kept.reason,
          };
        }
      }
      return { settle: SUCCEEDED, value: undefined };
    },
  });
  if (typeof submitted.value === "string") throw invalid(submitted.value);
  return acceptedAnswer(submitted, settingsView(service, service.settingsNow(), true));
};

/** The `notifications.*` operations, by operation id. */
export const NOTIFICATION_HANDLERS: Readonly<Record<string, V1Handler>> = {
  "notifications.status": status,
  "notifications.preferences.get": preferencesGet,
  "notifications.preferences.put": preferencesPut,
  "notifications.test": test,
  "notifications.digest": digest,
  "notifications.settings.get": settingsGet,
  "notifications.settings.put": settingsPut,
};
