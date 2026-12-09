/**
 * Home's side of its GitHub App (#522): the webhook receiver on the ingress listener, the
 * browser pages GitHub sends a person back to (`/oauth/github/<purpose>`), the single-use
 * page that posts an app's manifest to GitHub, and the sweep that keeps harness leases
 * fresh.
 *
 * - A delivery is accepted only under the app's own webhook secret, and only its structure
 *   is read here: an installation change starts a sync of the app, nothing else. Text in a
 *   delivery never reaches a model from this module.
 * - A callback acts only on a flow Home started for the same signed-in person and the same
 *   host, at most once, before it expires. GitHub's codes are traded once and dropped; a
 *   person's GitHub token is revoked as soon as their id is read.
 * - The manifest page carries no script and only allows a form to post to GitHub's server.
 */
import { randomBytes } from "node:crypto";
import type { ReceiptEffect } from "@crewhaus/control-contract";
import { readConnectionBindings } from "@crewhaus/control-records";
import {
  type GithubHome,
  type GithubPorts,
  type GithubServer,
  type LeaseHarness,
  completeConversion,
  connectionsById,
  convertManifest,
  exchangeUserCode,
  finishFlow,
  getUser,
  noteFlow,
  parseDelivery,
  readAppSecret,
  readClient,
  refreshLeases,
  revokeUserToken,
  serverFor,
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
        const answer = await syncApp(home, app.id, delivery.receipt.id);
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

function back(to: string, outcome: "ok" | "failed"): Response {
  return new Response(null, {
    status: 303,
    headers: {
      location: `/${to}${to.includes("?") ? "&" : "?"}github=${outcome}`,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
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
 * a path that is not one.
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
  const taken = takeFlow(serving.hangarRoot, state, { purpose, host, now: serving.now });
  if (taken === undefined) return refused();
  const { flow, digest } = taken;
  const home = await githubHomeOf(serving);
  try {
    if (purpose === "manifest") {
      const con = flow.connection;
      const code = url.searchParams.get("code") ?? "";
      if (con === undefined) return back(flow.returnTo, "failed");
      const app = await convertManifest(
        serving.ports,
        serverFor(home, subjectOfCon(serving.hangarRoot, con)?.host ?? "github.com"),
        code,
      );
      // The key is kept before anything else, so a failure after this leaves it recoverable.
      await storeConverted(home, app);
      noteFlow(serving.hangarRoot, digest, { ...flow, appId: app.id });
      const done = await completeConversion(home, con, {
        id: app.id,
        slug: app.slug,
        ownerId: app.owner.id,
        ownerLogin: app.owner.login,
        ownerType: app.owner.type,
      });
      if (done.ok) finishFlow(serving.hangarRoot, digest);
      return back(flow.returnTo, done.ok ? "ok" : "failed");
    }
    if (purpose === "setup") {
      if (flow.connection === undefined) return back(flow.returnTo, "failed");
      const answer = await syncApp(home, flow.connection);
      return back(flow.returnTo, answer.problem === undefined ? "ok" : "failed");
    }
    // A person linking their own GitHub account.
    const appCon = flow.connection;
    const byId = connectionsById(serving.hangarRoot);
    const app = typeof byId === "string" || appCon === undefined ? undefined : byId.get(appCon);
    if (app === undefined || app.appId === undefined || serving.linkSelf === undefined) {
      return back(flow.returnTo, "failed");
    }
    const client = await readClient(home.secrets, app.appId);
    if (client === undefined) return back(flow.returnTo, "failed");
    const server = serverFor(home, subjectOfCon(serving.hangarRoot, app.id)?.host ?? "github.com");
    const token = await exchangeUserCode(serving.ports, server, {
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      code: url.searchParams.get("code") ?? "",
    });
    let linked = false;
    try {
      const user = await getUser(serving.ports, server, token);
      linked = (await serving.linkSelf(flow.principal, `github:${user.id}`)).ok;
    } finally {
      await revokeUserToken(serving.ports, server, {
        clientId: client.clientId,
        clientSecret: client.clientSecret,
        token,
      });
    }
    return back(flow.returnTo, linked ? "ok" : "failed");
  } catch {
    return back(flow.returnTo, "failed");
  }
}

// ---------------------------------------------------------------------------
// Sweeps
// ---------------------------------------------------------------------------

/** Every harness's installation leases, minted again before they run out. */
export function githubLeaseSweep(serving: GithubServing): Sweep<HomePorts> {
  return {
    name: "github-leases",
    everyMs: 5 * 60_000,
    async run(ctx) {
      sweepFlows(serving.hangarRoot, ctx.now);
      // Only a harness with a binding through an installation holds a lease; Home's secret
      // store is opened only when one does.
      const harnesses: readonly LeaseHarness[] = ctx.home.liveHarnesses().filter((h) => {
        const read = readConnectionBindings(h.dir);
        return (
          read.state === "present" &&
          Object.values(read.file.bindings).some((b) => b.credentialRef?.kind === "installation")
        );
      });
      if (harnesses.length === 0) return;
      const answer = await refreshLeases({
        hangarRoot: serving.hangarRoot,
        harnesses,
        secrets: await serving.secrets(),
        ports: serving.ports,
      });
      for (const f of answer.failed) ctx.warn(`github lease ${f.binding}: ${f.why}`);
    },
  };
}
