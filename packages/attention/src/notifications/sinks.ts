/**
 * The sinks a notice goes out on, and the exact bytes each one carries.
 *
 * - **in-app**: a line on the delivery ledger; each person's list is read from it.
 * - **os**: this computer's notification centre, for Home's owner only, raised with an
 *   argv vector (never a shell line).
 * - **webhook**: Home's one webhook, set by whoever manages Home's settings. The host is
 *   resolved and checked when the request is made, the socket is pinned to the address that
 *   was checked, and a redirect is a failure, never followed. Each request carries
 *   `webhook-id` (the notice's id, which a receiver drops a repeat by) and
 *   `webhook-timestamp`, and, while a signing secret is set, `webhook-signature`
 *   (`v1,<base64 HMAC-SHA256 of "{id}.{timestamp}.{body}">`).
 * - **email**: Home's mail server, to the one address a person gave for themselves.
 * - **slack**: a sender Home is handed; absent, Slack is unavailable.
 *
 * What leaves Home is a closed template: a kind word, a harness's registry slug or its id,
 * counts, ids of a known form, the reason, a time and a link to Home that needs sign-in and
 * carries no credential.
 */
import { spawn } from "node:child_process";
import { standardSignature } from "@crewhaus/tool-notify/sign";
import {
  type ComposeResult,
  assertNotSsrf,
  composeMessage,
  sendMail,
} from "@crewhaus/tool-notify/smtp";
import { postWebhook } from "@crewhaus/tool-notify/webhook";
import {
  OS_NOTIFICATION_TITLE,
  WEBHOOK_TIMEOUT_MS,
  osNotifierArgv,
  toastBody,
  webhookPayload,
} from "./legacy";
import type { DigestContent } from "./plan";
import { type NoticeReason, type NoticeSink, type SmtpSettings, isLoopbackHost } from "./records";

export type SendAnswer = { readonly ok: true } | { readonly ok: false; readonly error: string };

/** One notice as it leaves Home: closed words, ids, a time and a link. */
export type OutgoingNotice = {
  readonly notice: string;
  readonly reason: NoticeReason;
  readonly kind: string;
  readonly member: string;
  readonly sink: NoticeSink;
  readonly harness?: string;
  readonly harnesses?: readonly string[];
  readonly ref: string;
  readonly slug: string | null;
  readonly label: string;
  readonly at: string;
  /** Home's page for it, which needs sign-in. */
  readonly link: string;
  readonly digest?: DigestContent;
};

/** One webhook request, as built: the URL, its headers and its body. */
export type WebhookRequest = {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
};

/** One message to one person, composed, and the server it goes through. */
export type OutgoingMail = {
  readonly smtp: SmtpSettings;
  /** The mail server's password, when it asks for one. */
  readonly login?: string;
  readonly to: string;
  readonly message: string;
};

/** Sends a person a Slack message of ids; a later integration supplies it. */
export type SlackSender = {
  sendDirect(
    member: string,
    notice: Pick<
      OutgoingNotice,
      "notice" | "reason" | "kind" | "harness" | "harnesses" | "ref" | "at"
    >,
  ): Promise<SendAnswer>;
};

/** The ways out, each absent where Home cannot use it; each is handed the notice it carries. */
export type NotificationSenders = {
  readonly os?: (argv: readonly string[], notice: OutgoingNotice) => Promise<SendAnswer>;
  readonly webhook?: (request: WebhookRequest, notice: OutgoingNotice) => Promise<SendAnswer>;
  readonly email?: (mail: OutgoingMail, notice: OutgoingNotice) => Promise<SendAnswer>;
  readonly slack?: SlackSender;
};

/**
 * The kind a notice is shown and posted with: a waiting decision keeps the rule's own word
 * (`approval-parked`), which receivers have filtered on since the first webhook; anything
 * else is its item's or condition's kind.
 */
export function legacyKindOf(reason: NoticeReason, kind: string): string {
  return reason === "decision" ? "approval-parked" : kind;
}

/** The argv that raises `notice` on this computer, or `undefined` on a platform with no notifier. */
export function osArgvFor(notice: OutgoingNotice, platform: string): readonly string[] | undefined {
  return osNotifierArgv(platform, OS_NOTIFICATION_TITLE, toastBody(notice));
}

/**
 * The webhook request for `notice`: the body every receiver has read (`source, kind, label,
 * harnessId, specName, ref, at`) plus `type`, `reason` and `link`, and the Standard Webhooks
 * headers, signed while a signing secret is set.
 */
export function webhookRequestFor(
  notice: OutgoingNotice,
  url: string,
  signing: string | undefined,
): WebhookRequest {
  const body = JSON.stringify({
    ...webhookPayload({
      kind: legacyKindOf(notice.reason, notice.kind),
      label: notice.label,
      harnessId: notice.harness ?? notice.harnesses?.[0] ?? null,
      specName: notice.slug,
      ref: notice.ref,
      at: notice.at,
    }),
    type: "hangar.notification",
    reason: notice.reason,
    link: notice.link,
  });
  const timestamp = Math.floor(Date.parse(notice.at) / 1000);
  return {
    url,
    headers: {
      "webhook-id": notice.notice,
      "webhook-timestamp": String(timestamp),
      ...(signing !== undefined
        ? { "webhook-signature": standardSignature(signing, notice.notice, timestamp, body) }
        : {}),
    },
    body,
  };
}

/** The message `notice` sends to `to`, composed; why it cannot be, when it cannot. */
export function emailFor(notice: OutgoingNotice, from: string, to: string): ComposeResult {
  const text = [
    notice.digest !== undefined ? notice.digest.text : notice.label,
    "",
    `Open Home to see it (you will be asked to sign in): ${notice.link}`,
    "",
    "You get this because of your notification settings in CrewHaus Home.",
  ].join("\n");
  return composeMessage({
    from: { address: from, name: "CrewHaus Home" },
    to: [{ address: to }],
    subject: notice.label,
    text,
    date: new Date(Date.parse(notice.at)),
    messageIdLocal: notice.notice,
  });
}

export type DefaultSendersDeps = {
  /** `process.platform`, injected so the platform choice is testable. */
  readonly platform?: string;
  /** Raise one OS notification from an argv vector; default spawns it. */
  readonly spawnArgv?: (argv: readonly string[]) => Promise<SendAnswer>;
  readonly timeoutMs?: number;
  readonly slack?: SlackSender;
};

/** Spawn an argv vector, detached from Home: ok once it started. Never a shell. */
function spawnDetached(argv: readonly string[]): Promise<SendAnswer> {
  const [cmd, ...args] = argv;
  if (cmd === undefined) return Promise.resolve({ ok: false, error: "nothing to run" });
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, args, { stdio: "ignore", windowsHide: true });
      child.once("error", (err: Error) => resolve({ ok: false, error: err.message }));
      child.once("spawn", () => {
        child.unref();
        resolve({ ok: true });
      });
    } catch (err) {
      resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
}

/** The address a mail server is reached at: this computer's own, or one the SSRF gate vetted. */
async function mailAddressOf(smtp: SmtpSettings): Promise<string> {
  if (smtp.security === "none" && isLoopbackHost(smtp.host)) {
    const host = smtp.host.replace(/^\[|\]$/g, "");
    return host === "localhost" ? "127.0.0.1" : host;
  }
  return await assertNotSsrf(smtp.host);
}

/** Send one composed message. Never throws. */
export async function sendOutgoingMail(mail: OutgoingMail, timeoutMs: number): Promise<SendAnswer> {
  try {
    const pinnedIp = await mailAddressOf(mail.smtp);
    const outcome = await sendMail({
      host: mail.smtp.host,
      port: mail.smtp.port,
      pinnedIp,
      implicitTls: mail.smtp.security === "tls",
      requireTls: mail.smtp.security !== "none",
      rejectUnauthorized: true,
      username: mail.smtp.username,
      password: mail.login,
      authMethod: "auto",
      ehloName: "crewhaus.invalid",
      envelopeFrom: mail.smtp.from,
      envelopeTo: [mail.to],
      message: mail.message,
      signal: AbortSignal.timeout(timeoutMs),
      maxReplyBytes: 64 * 1024,
    });
    return outcome.ok ? { ok: true } : { ok: false, error: "the mail server refused the message" };
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    return {
      ok: false,
      error:
        name === "NotifyPermissionError"
          ? "the mail server's host is not one Home sends to"
          : "the mail server could not be reached",
    };
  }
}

/**
 * The senders Home ships with: an argv-vector OS notifier on macOS and Linux, the gated
 * webhook POST and the mail client. Slack only when a sender is handed in.
 */
export function defaultSenders(deps: DefaultSendersDeps = {}): NotificationSenders {
  const platform = deps.platform ?? process.platform;
  const timeoutMs = deps.timeoutMs ?? WEBHOOK_TIMEOUT_MS;
  const spawnArgv = deps.spawnArgv ?? spawnDetached;
  const os =
    osNotifierArgv(platform, OS_NOTIFICATION_TITLE, "probe") !== undefined
      ? (argv: readonly string[]) => spawnArgv(argv)
      : undefined;
  return {
    ...(os !== undefined ? { os } : {}),
    webhook: async (request) => {
      const answer = await postWebhook({
        url: request.url,
        headers: request.headers,
        body: request.body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      return answer.ok ? { ok: true } : { ok: false, error: answer.error };
    },
    email: (mail) => sendOutgoingMail(mail, Math.max(timeoutMs, 20_000)),
    ...(deps.slack !== undefined ? { slack: deps.slack } : {}),
  };
}
