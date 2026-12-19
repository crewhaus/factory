/**
 * Home's side of its GitHub App (#522): the webhook receiver on the ingress listener, the
 * browser pages GitHub sends a person back to (`/oauth/github/<purpose>`), the single-use
 * page that posts an app's manifest to GitHub, and the sweep that keeps harness leases
 * fresh.
 *
 * - A delivery is accepted only under the app's own webhook secret, and only its structure
 *   is read here: an installation change starts a sync of the app, nothing else. Text in a
 *   delivery never reaches a model from this module.
 * - A callback acts only on a flow Home started, from the browser that started it (an
 *   HttpOnly cookie set when it started) and at the same Host, at most once, before it
 *   expires; anything it records is recorded for the person who started it. GitHub's codes
 *   are traded once and dropped; a person's GitHub token is revoked as soon as their id is
 *   read. The person is answered with a small page that says how it went.
 * - The manifest page carries no script and only allows a form to post to GitHub's server.
 */
import { randomBytes } from "node:crypto";
import type { ReceiptEffect } from "@crewhaus/control-contract";
import {
  type GithubHome,
  type GithubPorts,
  type GithubServer,
  type LeaseHarness,
  clearFlowCookie,
  completeConversion,
  connectionsById,
  convertManifest,
  endLeases,
  exchangeUserCode,
  finishFlow,
  flowCookieOf,
  getUser,
  hasLeaseWork,
  noteFlow,
  parseDelivery,
  pendingConversions,
  readAppSecret,
  readClient,
  recordWaiting,
  refreshLeases,
  revokeUserToken,
  serverFor,
  settleConversions,
  storeConverted,
  subjectOfCon,
  sweepFlows,
  syncApp,
  takeFlow,
  verifyGithubSignature,
} from "@crewhaus/github-app";
import type { Secrets } from "@crewhaus/secrets-manager";
import type { Receiver } from "./ingress";
import type { Sweep } from "./scheduler-host";
import type { HomePorts } from "./sweeps";

/** What Home lends its GitHub pieces. */
export type GithubServing = {
  readonly hangarRoot: string;
  /** Home's secret store, opened once on first use. */
  readonly secrets: () => Promise<Secrets>;
  readonly ports: GithubPorts & { readonly serverFor?: (host: string) => GithubServer };
  readonly now: () => number;
  /** Every folder Home lists, archived entries included: where an ended lease's file is. */
  readonly registered?: () => readonly LeaseHarness[];
  /** Home's public address for webhooks, when the owner set one (`crewhaus hangar expose`). */
  readonly publicUrl?: string;
  /** Link a person's GitHub id to them, as GitHub verified it. */
  readonly linkSelf?: (
    principal: string,
    subject: string,
  ) => Promise<{ readonly ok: boolean; readonly reason?: string }>;
};

export async function githubHomeOf(serving: GithubServing): Promise<GithubHome> {
  return {
    hangarRoot: serving.hangarRoot,
    secrets: await serving.secrets(),
    ports: serving.ports,
    now: serving.now,
  };
}

const CON_RE = /^con_[0-9a-hjkmnp-tv-z]{26}$/;

/** The app a delivery's path names (`/hooks/github/<con>`), when it is a live one. */
function appOfDelivery(req: Request, hangarRoot: string) {
  const con = new URL(req.url).pathname.split("/").filter((s) => s !== "")[2] ?? "";
  if (!CON_RE.test(con)) return undefined;
  const byId = connectionsById(hangarRoot);
  if (typeof byId === "string") return undefined;
  const app = byId.get(con);
  return app !== undefined &&
    app.kind === "github-app" &&
    app.state !== "removed" &&
    app.appId !== undefined
    ? { con, appId: app.appId }
    : undefined;
}

/** Events that change what the app reaches: each starts one sync of the app. */
const SYNC_EVENTS = new Set([
  "installation",
  "installation_repositories",
  "github_app_authorization",
]);

/** GitHub's webhook deliveries, on Home's ingress listener at `/hooks/github/<con>`. */
export function githubReceiver(serving: GithubServing): Receiver {
  return {
    provider: "github",
    via: "github",
    kind: "github.delivery",
    origin: "source",
    async verify(req, raw) {
      const app = appOfDelivery(req, serving.hangarRoot);
      if (app === undefined) return false;
      const secret = await readAppSecret(await serving.secrets(), app.appId, "webhook");
      return (
        secret !== undefined &&
        verifyGithubSignature(raw, req.headers.get("x-hub-signature-256"), secret)
      );
    },
    dedupeRef(req) {
      const con = new URL(req.url).pathname.split("/").filter((s) => s !== "")[2] ?? "";
      const delivery = req.headers.get("x-github-delivery") ?? "";
      return CON_RE.test(con) && /^[A-Za-z0-9-]{1,100}$/.test(delivery)
        ? `${con}:${delivery}`
        : undefined;
    },
    async handle(delivery) {
      const parsed = parseDelivery(delivery.headers, delivery.body);
      if (parsed === undefined) return { state: "succeeded", effects: [] };
      if (!SYNC_EVENTS.has(parsed.event)) return { state: "succeeded", effects: [] };
      const byId = connectionsById(serving.hangarRoot);
      if (typeof byId === "string") return { state: "succeeded", effects: [] };
      const all = [...byId.values()];
      const known = all.find(
        (i) =>
          i.kind === "github-installation" &&
          parsed.installationId !== undefined &&
          i.installationId === parsed.installationId,
      );
      // A new installation is not on record yet: every live app is asked.
      const apps = all.filter(
        (c) =>
          c.kind === "github-app" &&
          c.state === "connected" &&
          (known === undefined || c.id === known.app),
      );
      const home = await githubHomeOf(serving);
      const effects: ReceiptEffect[] = [];
      const problems: string[] = [];
      for (const app of apps) {
        const answer = await syncApp(
          home,
          app.id,
          delivery.receipt.id,
          serving.registered?.() ?? [],
        );
        effects.push({
          kind: "sync",
          ref: `home/connection/${app.id}`,
          status: answer.problem === undefined ? "done" : "failed",
        });
        if (answer.problem !== undefined) problems.push(answer.problem);
      }
      return problems.length === 0
        ? { state: "succeeded", effects }
        : {
            state: "failed",
            outcome: { code: "unavailable", message: problems.join("; ") },
            effects,
          };
    },
  };
}
// ---------------------------------------------------------------------------
// The manifest page
// ---------------------------------------------------------------------------

const FORM_TTL_MS = 10 * 60_000;

const escapeAttr = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The single-use page that posts an app's manifest to GitHub, and its policy. */
export function manifestDocument(form: { readonly target: string; readonly manifest: string }): {
  readonly doc: string;
  readonly csp: string;
} {
  const origin = new URL(form.target).origin;
  const doc = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Create your GitHub App</title></head>
<body>
<main>
<h1>Create your GitHub App</h1>
<p>GitHub asks you to confirm the app's name and permissions. Home keeps its key on this computer.</p>
<form method="post" action="${escapeAttr(form.target)}">
<input type="hidden" name="manifest" value="${escapeAttr(form.manifest)}">
<button type="submit">Continue on GitHub</button>
</form>
</main>
</body>
</html>
`;
  return {
    doc,
    csp: `default-src 'none'; form-action ${origin}; base-uri 'none'; frame-ancestors 'none'`,
  };
}

/** Single-use form pages, served at `/oauth/github/form/<nonce>`. */
export function githubForms(now: () => number) {
  const docs = new Map<
    string,
    { readonly doc: string; readonly csp: string; readonly expiry: number }
  >();
  return {
    issue(form: { readonly target: string; readonly manifest: string }): string {
      for (const [k, v] of docs) if (v.expiry <= now()) docs.delete(k);
      const nonce = randomBytes(24).toString("base64url");
      docs.set(nonce, { ...manifestDocument(form), expiry: now() + FORM_TTL_MS });
      return `/oauth/github/form/${nonce}`;
    },
    take(nonce: string): Response | undefined {
      const entry = docs.get(nonce);
      docs.delete(nonce);
      if (entry === undefined || entry.expiry <= now()) return undefined;
      return new Response(entry.doc, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": entry.csp,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
        },
      });
    },
  };
}

// ---------------------------------------------------------------------------
// The callbacks
// ---------------------------------------------------------------------------

const RESULT_CSP =
  "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function escapeText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * What a person sees when GitHub sends them back: a small page that says how it went and
 * links back to Home. It carries no script, and clears the flow's cookie.
 */
export function resultPage(
  outcome:
    | { readonly ok: true; readonly title: string }
    | { readonly ok: false; readonly reason: string },
  secure: boolean,
): Response {
  const heading = outcome.ok ? outcome.title : `GitHub did not finish: ${outcome.reason}`;
  const doc = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeText(heading)}</title>
</head>
<body>
<main>
<h1>${escapeText(heading)}</h1>
<p><a href="/">Back to Home</a></p>
</main>
</body>
</html>
`;
  return new Response(doc, {
    status: outcome.ok ? 200 : 502,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": RESULT_CSP,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "set-cookie": clearFlowCookie(secure),
    },
  });
}

const refused = () =>
  new Response("This link was already used, has expired, or was not started here.", {
    status: 400,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });

/**
 * A browser coming back from GitHub, at `/oauth/github/<purpose>`: answers `undefined` for
 * a path that is not one. Nothing is exchanged with GitHub, and nothing is recorded, unless
 * the request carries the state of a flow this Home started, from the browser that started
 * it (its flow cookie), at the same Host.
 */
export async function githubCallback(
  req: Request,
  serving: GithubServing,
): Promise<Response | undefined> {
  const url = new URL(req.url);
  const purpose = url.pathname.slice("/oauth/github/".length);
  if (purpose !== "manifest" && purpose !== "setup" && purpose !== "user") return undefined;
  if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
  const state = url.searchParams.get("state") ?? "";
  const host = req.headers.get("host") ?? url.host;
  const browser = flowCookieOf(req.headers.get("cookie"));
  if (browser === undefined) return refused();
  const taken = takeFlow(serving.hangarRoot, state, {
    purpose,
    host,
    browser,
    now: serving.now,
  });
  if (taken === undefined) return refused();
  const { flow, digest } = taken;
  const secure = url.protocol === "https:";
  const done = (title: string) => resultPage({ ok: true, title }, secure);
  const failed = (reason: string) => resultPage({ ok: false, reason }, secure);
  const home = await githubHomeOf(serving);
  try {
    if (purpose === "manifest") {
      const con = flow.connection;
      const code = url.searchParams.get("code") ?? "";
      if (con === undefined) return failed("Home has no app record for this.");
      const app = await convertManifest(
        serving.ports,
        serverFor(home, subjectOfCon(serving.hangarRoot, con)?.host ?? "github.com"),
        code,
      );
      // The key is kept before anything else; once it is, the flow's record keeps GitHub's
      // numbers, so Home's GitHub sweep completes the app record if this request does not.
      await storeConverted(home, app);
      const converted = {
        id: app.id,
        slug: app.slug,
        ownerId: app.owner.id,
        ownerLogin: app.owner.login,
        ownerType: app.owner.type,
      };
      noteFlow(serving.hangarRoot, digest, { ...flow, converted });
      const completed = await completeConversion(home, con, converted);
      if (!completed.ok) return failed(completed.reason ?? "the app could not be recorded.");
      finishFlow(serving.hangarRoot, digest);
      return done("GitHub is connected");
    }
    if (purpose === "setup") {
      if (flow.connection === undefined) return failed("Home has no app record for this.");
      // An organization member without the right to install asks its owners instead:
      // Home records the request as waiting, and its GitHub sweep picks the installation up.
      if (url.searchParams.get("setup_action") === "request") {
        const waiting = await recordWaiting(home, flow.connection, flow.principal);
        return waiting === undefined
          ? failed("the request could not be recorded.")
          : done("GitHub asked the organization's owners to approve");
      }
      const answer = await syncApp(home, flow.connection, undefined, serving.registered?.() ?? []);
      return answer.problem === undefined ? done("GitHub is connected") : failed(answer.problem);
    }
    // A person linking their own GitHub account.
    const appCon = flow.connection;
    const byId = connectionsById(serving.hangarRoot);
    const app = typeof byId === "string" || appCon === undefined ? undefined : byId.get(appCon);
    if (app === undefined || app.appId === undefined || serving.linkSelf === undefined) {
      return failed("this Home cannot link GitHub accounts.");
    }
    const client = await readClient(home.secrets, app.appId);
    if (client === undefined) return failed("the app's client secret is not in Home's store.");
    const server = serverFor(home, subjectOfCon(serving.hangarRoot, app.id)?.host ?? "github.com");
    const token = await exchangeUserCode(serving.ports, server, {
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      code: url.searchParams.get("code") ?? "",
    });
    let linked: { readonly ok: boolean; readonly reason?: string } = { ok: false };
    try {
      const user = await getUser(serving.ports, server, token);
      linked = await serving.linkSelf(flow.principal, `github:${user.id}`);
    } finally {
      await revokeUserToken(serving.ports, server, {
        clientId: client.clientId,
        clientSecret: client.clientSecret,
        token,
      });
    }
    return linked.ok
      ? done("Your GitHub account is linked")
      : failed(linked.reason ?? "the account could not be linked.");
  } catch {
    return failed("GitHub could not be reached, or refused the request.");
  }
}

// ---------------------------------------------------------------------------
// Sweeps
// ---------------------------------------------------------------------------

/**
 * Every harness's leases, kept in step with Home's records: a token those records no longer
 * bear out is ended, one GitHub has not confirmed over yet is revoked again, and a lease is
 * minted again before it runs out.
 */
export function githubLeaseSweep(serving: GithubServing): Sweep<HomePorts> {
  return {
    name: "github-leases",
    everyMs: 5 * 60_000,
    async run(ctx) {
      sweepFlows(serving.hangarRoot, ctx.now);
      // Home's records say whether there is a lease to keep or a token to end, and its
      // secret store is opened only then.
      if (!hasLeaseWork(serving.hangarRoot)) return;
      const home = {
        hangarRoot: serving.hangarRoot,
        secrets: serving.secrets,
        ports: serving.ports,
      };
      const over = await endLeases(home, {}, serving.registered?.() ?? []);
      if (over.problem !== undefined) ctx.warn(`github leases: ${over.problem}`);
      const answer = await refreshLeases({ ...home, harnesses: ctx.home.liveHarnesses() });
      for (const f of answer.failed) ctx.warn(`github lease ${f.binding}: ${f.why}`);
    },
  };
}

/**
 * What GitHub does not tell Home by webhook, found by asking: a conversion whose key was
 * stored but whose app record was not completed is completed, or its secrets deleted when
 * the app was disconnected meanwhile; an app that receives no
 * webhooks, or has an installation waiting for an owner's approval, is synced.
 */
export function githubInstallationsSweep(serving: GithubServing): Sweep<HomePorts> {
  return {
    name: "github-installations",
    everyMs: 15 * 60_000,
    async run(ctx) {
      const pending = pendingConversions(serving.hangarRoot);
      const byId = connectionsById(serving.hangarRoot);
      if (typeof byId === "string") {
        ctx.warn(`github installations: ${byId}`);
        return;
      }
      const all = [...byId.values()];
      const polled = all.filter(
        (app) =>
          app.kind === "github-app" &&
          app.state === "connected" &&
          (app.webhooks !== true ||
            all.some(
              (i) => i.kind === "github-installation" && i.app === app.id && i.state === "waiting",
            )),
      );
      // Home's secret store is opened only when there is something to do.
      if (pending.length === 0 && polled.length === 0) return;
      const home = await githubHomeOf(serving);
      for (const open of await settleConversions(home)) {
        ctx.warn(`github app ${open.connection}: ${open.why}`);
      }
      for (const app of polled) {
        const answer = await syncApp(home, app.id, undefined, serving.registered?.() ?? []);
        if (answer.problem !== undefined) ctx.warn(`github app ${app.id}: ${answer.problem}`);
      }
    },
  };
}
