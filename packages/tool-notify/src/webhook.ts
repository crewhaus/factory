/**
 * `@crewhaus/tool-notify/webhook`: one POST to one URL an owner configured, through the
 * same gate every send in this package takes. The host is resolved and checked by the
 * SSRF gate ({@link assertNotSsrf}), the socket is pinned to the address that was checked,
 * a redirect is a failure and is never followed, and the answer's body is drained under a
 * small cap and never returned. Nothing here reads a clock or a secret: the caller signs
 * the body it hands in.
 *
 * {@link webhookUrlProblem} is the check a stored URL passes before it is kept: http or
 * https, no userinfo, and not a literal loopback, private, link-local or `localhost`
 * host. A name that resolves to one of those is refused when the request is made.
 *
 * First consumer: Home's notifications (`@crewhaus/attention/notifications`).
 */
import {
  NotifyPermissionError,
  assertNotSsrf,
  buildNotifyConfig,
  canonicalizeUrlOrigin,
  expandIpv6,
  isPrivateIp,
  normalizeIpv4,
  openRequest,
} from "./net";

export { _setDnsLookup, __setPrivateHostsAllowedForTest, assertNotSsrf } from "./net";

/** The most bytes of an answer read before it is let go. */
const ANSWER_CAP = 16 * 1024;

export type WebhookPost = {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal: AbortSignal;
};

export type WebhookAnswer =
  | { readonly ok: true; readonly status: number }
  | { readonly ok: false; readonly status?: number; readonly error: string };

/** Why a URL cannot be kept as a webhook target, or `undefined` when it can. */
export function webhookUrlProblem(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "The webhook URL is not a URL.";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "The webhook URL must start with http: or https:.";
  }
  if (url.username !== "" || url.password !== "") {
    return "The webhook URL must not carry a name or password. Sign the request instead.";
  }
  const host = url.hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    return "The webhook URL must name a host on the internet, not this computer or its network.";
  }
  const literal =
    normalizeIpv4(host) ?? (host.includes(":") && expandIpv6(host) !== null ? host : null);
  if (literal !== null && isPrivateIp(literal)) {
    return "The webhook URL must name a host on the internet, not this computer or its network.";
  }
  return undefined;
}

/** Drain at most a small answer, so the socket is released. */
async function drain(res: Response): Promise<void> {
  try {
    const reader = res.body?.getReader();
    if (reader === undefined) return;
    let read = 0;
    for (;;) {
      const next = await reader.read();
      if (next.done) return;
      read += next.value.byteLength;
      if (read > ANSWER_CAP) {
        await reader.cancel();
        return;
      }
    }
  } catch {
    // Already closed: nothing to release.
  }
}

/**
 * POST `body` to `url`. Answers `ok` for a 2xx; a 3xx, any other status, a refused host
 * and a network failure answer `ok: false` with a reason that quotes nothing the far end
 * sent. Never throws.
 */
export async function postWebhook(post: WebhookPost): Promise<WebhookAnswer> {
  let url: URL;
  try {
    url = new URL(post.url);
  } catch {
    return { ok: false, error: "the webhook URL is not a URL" };
  }
  const problem = webhookUrlProblem(post.url);
  if (problem !== undefined) return { ok: false, error: problem };
  try {
    const cfg = buildNotifyConfig({ allowedOrigins: [canonicalizeUrlOrigin(url)] });
    const opened = await openRequest({
      url,
      method: "POST",
      headers: { "content-type": "application/json", ...post.headers },
      body: post.body,
      signal: post.signal,
      cfg,
      redirect: "refuse",
    });
    const status = opened.res.status;
    await drain(opened.res);
    return status >= 200 && status < 300
      ? { ok: true, status }
      : { ok: false, status, error: `the endpoint answered ${status}` };
  } catch (err) {
    if (err instanceof NotifyPermissionError) return { ok: false, error: err.message };
    const name = err instanceof Error ? err.name : "";
    return {
      ok: false,
      error:
        name === "AbortError" || name === "TimeoutError"
          ? "the endpoint did not answer in time"
          : "the endpoint could not be reached",
    };
  }
}
