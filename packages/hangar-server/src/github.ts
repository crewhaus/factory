/**
 * Home's side of its GitHub App (#522): the webhook receiver on the ingress listener, the
 * pages a person goes to GitHub through (`/oauth/github/form/…`, `/oauth/github/go/…`) and
 * comes back to (`/oauth/github/<purpose>`), and the sweeps that keep harness leases and
 * Home's records fresh.
 *
 * - A delivery is accepted only under the app's own webhook secret, for an app that receives
 *   webhooks, and only its structure is read here: an installation change starts a sync of
 *   the app it was sent to, nothing else. Text in a delivery never reaches a model from this
 *   module.
 * - Starting a flow answers a path on Home. The page there opens once, only in the browser
 *   that started the flow (an HttpOnly cookie set when it started), and takes it to GitHub
 *   with the flow's state: no answer, receipt or log holds a state.
 * - A callback acts only on a flow Home started, from the browser that started it and at the
 *   same Host, at most once, before it expires. Its work runs as one `github.callback`
 *   command whose actor is the person who started it. GitHub's codes are traded once and
 *   dropped; a person's GitHub token is revoked as soon as their id is read.
 * - Once a callback's work is done, a browser that is still signed in to Home goes on to
 *   Home's GitHub page, with the receipt's id in the address. That page takes the result from
 *   Home, which answers it only to the person who started the flow, never from the address.
 * - Every other page, refusals included, is one small page with no script that says what to
 *   do next and links back to Home. A page with a form may post it only to GitHub's server.
 */
import { randomBytes } from "node:crypto";
import {
  type GithubFlowOutcome,
  type GithubFlowResult,
  type GithubStatus,
  type ReceiptEffect,
  isId,
} from "@crewhaus/control-contract";
import {
  type ControlService,
  type GithubPage,
  outcomeOf,
  syncEffects,
} from "@crewhaus/control-service";
import {
  type Flow,
  type FlowPurpose,
  type GithubHome,
  type GithubPorts,
  type GithubServer,
  type LeaseHarness,
  type SyncAnswer,
  clearFlowCookie,
  clearRemovedApps,
  completeConversion,
  connectionsById,
  convertManifest,
  deleteAppSecrets,
  endLeases,
  endUncreatedApp,
  exchangeUserCode,
  finishFlow,
  flowCookieOf,
  flowDigestOf,
  flowIsOpenFor,
  getUser,
  hasLeaseWork,
  hostOfApp,
  noClient,
  noHost,
  noServer,
  noteFlow,
  parseDelivery,
  pendingConversions,
  readAppSecret,
  readClient,
  recordApp,
  recordWaiting,
  refreshLeases,
  returnFlow,
  revokeUserToken,
  secretsLeftWords,
  seeApp,
  serverFor,
  settleConversions,
  storeConverted,
  sweepFlows,
  syncApp,
  takeFlow,
  unclearedApps,
  uncreatedApps,
  verifyGithubSignature,
  whatIsNew,
} from "@crewhaus/github-app";
import type { HomeSecrets } from "@crewhaus/secrets-manager";
import type { Receiver } from "./ingress";
import { type IngressHealth, webhookAddressOf } from "./ingress-health";
import type { Sweep } from "./scheduler-host";
import type { HomePorts } from "./sweeps";
import type { HomeAreaRuntime } from "./v1/areas";

/** What Home lends its GitHub pieces. */
export type GithubServing = {
  readonly hangarRoot: string;
  /** Home's secret store, opened once on first use. */
  readonly secrets: () => Promise<HomeSecrets>;
  /** Home's control service: every change here is made under one of its commands. */
  readonly submit: ControlService["commands"]["submit"];
  readonly ports: GithubPorts & { readonly serverFor?: (host: string) => GithubServer };
  readonly now: () => number;
  /** Every folder Home lists, archived entries included: where an ended lease's file is. */
  readonly registered?: () => readonly LeaseHarness[];
  /** Home's public address for webhooks, while the owner's `ingress` settings name one. */
  readonly publicUrl?: () => string | undefined;
  /** The last check of it this Home made, which stands when its record could not be kept. */
  readonly lastCheck?: () => IngressHealth | undefined;
  /** Link a person's GitHub id to them, with their name there, as GitHub verified it. */
  readonly linkSelf?: (principal: string, subject: string, login: string) => Promise<SelfLinked>;
};

/** How linking a person's own account went. `holder`: whose it is already, when it is. */
export type SelfLinked = {
  readonly ok: boolean;
  readonly reason?: string;
  readonly holder?: "self" | "other";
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

/** The connection a delivery's path names: `/hooks/github/<con>`. */
function conOfPath(path: string): string | undefined {
  const con = path.split("/").filter((s) => s !== "")[2] ?? "";
  return CON_RE.test(con) ? con : undefined;
}

/** The app a delivery's path names, when it is a live one that receives webhooks. */
function appOfDelivery(path: string, hangarRoot: string) {
  const con = conOfPath(path);
  if (con === undefined) return undefined;
  const byId = connectionsById(hangarRoot);
  if (typeof byId === "string") return undefined;
  const app = byId.get(con);
  return app !== undefined &&
    app.kind === "github-app" &&
    app.state !== "removed" &&
    app.webhooks === true &&
    app.appId !== undefined
    ? { con }
    : undefined;
}

/** Events that change what the app reaches: each starts one sync of the app. */
const SYNC_EVENTS = new Set([
  "installation",
  "installation_repositories",
  "github_app_authorization",
]);

/** Home's public address for webhooks and what its last check said; `null` with none set. */
export function webhookAddress(
  serving: Pick<GithubServing, "hangarRoot" | "publicUrl" | "lastCheck" | "now">,
): GithubStatus["address"] {
  const url = serving.publicUrl?.();
  return url === undefined
    ? null
    : webhookAddressOf(serving.hangarRoot, url, serving.now(), serving.lastCheck?.());
}

/**
 * Whether an app's changes reach Home as webhooks: it sends them, and Home has an address
 * that its last check, not half an hour old, reached. One never checked counts as reached;
 * one whose check failed, is older or cannot be read does not. Home asks GitHub about every
 * other app instead.
 */
export function hearsWebhooks(
  app: { readonly webhooks?: boolean },
  address: GithubStatus["address"],
): boolean {
  if (app.webhooks !== true || address === null) return false;
  return address.reached ?? address.checkedAt === null;
}

/** GitHub's webhook deliveries, on Home's ingress listener at `/hooks/github/<con>`. */
export function githubReceiver(serving: GithubServing): Receiver {
  return {
    provider: "github",
    via: "github",
    kind: "github.delivery",
    origin: "source",
    async verify(req, raw) {
      const app = appOfDelivery(new URL(req.url).pathname, serving.hangarRoot);
      if (app === undefined) return false;
      const secret = await readAppSecret(await serving.secrets(), app.con, "webhook");
      return (
        secret !== undefined &&
        verifyGithubSignature(raw, req.headers.get("x-hub-signature-256"), secret)
      );
    },
    dedupeRef(req) {
      const con = conOfPath(new URL(req.url).pathname);
      const delivery = req.headers.get("x-github-delivery") ?? "";
      return con !== undefined && /^[A-Za-z0-9-]{1,100}$/.test(delivery)
        ? `${con}:${delivery}`
        : undefined;
    },
    async handle(delivery) {
      const parsed = parseDelivery(delivery.headers, delivery.body);
      if (parsed === undefined) return { state: "succeeded", effects: [] };
      if (!SYNC_EVENTS.has(parsed.event)) return { state: "succeeded", effects: [] };
      // The delivery is the app's its path names: its secret signed it.
      const app = appOfDelivery(delivery.path, serving.hangarRoot);
      if (app === undefined) return { state: "succeeded", effects: [] };
      const answer = await syncApp(
        await githubHomeOf(serving),
        app.con,
        delivery.receipt.id,
        serving.registered?.() ?? [],
      );
      const effects = syncEffects(answer, `home/connection/${app.con}`);
      return answer.problem === undefined
        ? { state: "succeeded", effects }
        : {
            state: "failed",
            outcome: { code: "unavailable", message: answer.problem },
            effects,
          };
    },
  };
}

// ---------------------------------------------------------------------------
// The one page every flow answers with
// ---------------------------------------------------------------------------

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

type FlowPage = {
  readonly status: number;
  readonly heading: string;
  /** What to do next, in one or two sentences. */
  readonly next: string;
  /** A form that takes the person on to GitHub: its only field, and where it posts. */
  readonly form?: { readonly target: string; readonly manifest: string };
  /** The `Set-Cookie` value that clears a finished flow's cookie. */
  readonly clear?: string;
};

/** A page of a GitHub flow: a heading, what to do next, and the way back to Home. No script. */
export function flowPage(page: FlowPage): Response {
  const { form } = page;
  const formAction = form === undefined ? "'none'" : new URL(form.target).origin;
  const doc = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(page.heading)}</title>
</head>
<body>
<main>
<h1>${escapeHtml(page.heading)}</h1>
<p>${escapeHtml(page.next)}</p>
${
  form === undefined
    ? ""
    : `<form method="post" action="${escapeHtml(form.target)}">
<input type="hidden" name="manifest" value="${escapeHtml(form.manifest)}">
<button type="submit">Continue to GitHub</button>
</form>
`
}<p><a href="/">Back to Home</a></p>
</main>
</body>
</html>
`;
  return new Response(doc, {
    status: page.status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; form-action ${formAction}; base-uri 'none'; frame-ancestors 'none'`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      ...(page.clear !== undefined ? { "set-cookie": page.clear } : {}),
    },
  });
}

/** A link that cannot be used here: nothing was done, and no cookie is cleared. */
const spent = (): Response =>
  flowPage({
    status: 400,
    heading: "This link cannot be used",
    next: "It was already used, has expired, or was started in another browser. Open Home and start again. If you changed the app on GitHub, there is nothing to do here: Home reads the change by itself.",
  });

const notGet = (): Response =>
  flowPage({
    status: 405,
    heading: "This link cannot be used",
    next: "Open Home and start again.",
  });

// ---------------------------------------------------------------------------
// The way to GitHub
// ---------------------------------------------------------------------------

const PAGE_TTL_MS = 10 * 60_000;

const FLOW_PAGE_RE = /^\/oauth\/github\/(form|go)\/([0-9a-f]{48})$/;

/**
 * The pages that take a browser to GitHub, kept in memory for ten minutes:
 * `/oauth/github/form/<nonce>` posts a new app's manifest, `/oauth/github/go/<nonce>`
 * redirects. Each is served once, and only to the browser that started its flow; another
 * browser is refused and the page is kept. Each page's path is hexadecimal, so no part of it
 * reads as a credential.
 */
export function githubPages(serving: Pick<GithubServing, "hangarRoot" | "now">) {
  const pages = new Map<string, GithubPage & { readonly expiry: number }>();
  return {
    /** Keep a page; answers its path on Home. */
    issue(page: GithubPage): string {
      for (const [path, kept] of pages) if (kept.expiry <= serving.now()) pages.delete(path);
      const kind = page.manifest === undefined ? "go" : "form";
      const path = `/oauth/github/${kind}/${randomBytes(24).toString("hex")}`;
      pages.set(path, { ...page, expiry: serving.now() + PAGE_TTL_MS });
      return path;
    },
    /** Answer a request for a page; `undefined` for a path that is not one. */
    open(req: Request): Response | undefined {
      const { pathname } = new URL(req.url);
      if (!/^\/oauth\/github\/(?:form|go)\//.test(pathname)) return undefined;
      if (req.method !== "GET") return notGet();
      const page = FLOW_PAGE_RE.test(pathname) ? pages.get(pathname) : undefined;
      if (
        page === undefined ||
        page.expiry <= serving.now() ||
        !flowIsOpenFor(serving.hangarRoot, page.flow, req.headers.get("cookie"), serving.now())
      ) {
        return spent();
      }
      pages.delete(pathname);
      if (page.manifest === undefined) {
        return new Response(null, {
          status: 302,
          headers: {
            location: page.target,
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
          },
        });
      }
      return flowPage({
        status: 200,
        heading: "Create your GitHub App",
        next: "GitHub asks you to confirm the app's name and permissions. Home keeps its key on this computer.",
        form: { target: page.target, manifest: page.manifest },
      });
    },
  };
}

// ---------------------------------------------------------------------------
// The callbacks
// ---------------------------------------------------------------------------

/** How a callback's work ended: what the person reads, and what its receipt says was done. */
type Ended = {
  readonly ok: boolean;
  readonly outcome: GithubFlowOutcome;
  readonly heading: string;
  readonly next: string;
  /** `next` as Home's own page says it, where the plain page first sends the person there. */
  readonly inHome?: string;
  readonly effects: readonly ReceiptEffect[];
};

const START_AGAIN = "Nothing was connected. Open Home and start again.";

/** What Home's own page says to press, by the button's name: a word alone may name another. */
const GO_AGAIN = "Choose Continue to GitHub to try again.";
const LINK_AGAIN = "Choose Link GitHub to try again.";
/** The card's one button there has another name once the app was removed on GitHub. */
const INSTALL_AGAIN = "To try again, use the button under Repositories.";
/** How each flow is started again from Home's own page. */
const AGAIN: Readonly<Record<FlowPurpose, string>> = {
  manifest: GO_AGAIN,
  setup: INSTALL_AGAIN,
  user: LINK_AGAIN,
};

/** The result of a way back, and the person it is for. */
export type KeptResult = GithubFlowResult & { readonly principal: string };

/** What Home does for a browser that is back from GitHub and still signed in. */
export type GithubReturn = {
  /** Whether this browser is signed in to Home as the person who started the flow. */
  readonly signedIn: (flow: Flow) => Promise<boolean>;
  /** Hold the result for Home's GitHub page to read. */
  readonly keep: (result: KeptResult) => void;
};

const RESULT_TTL_MS = 60 * 60_000;
const RESULTS_MAX = 200;

/**
 * The results of the last ways back, in memory alone: each for an hour, and at most two
 * hundred, the oldest going first. Read as often as asked, by the page that shows one.
 */
export function flowResults(now: () => number) {
  const held = new Map<string, KeptResult & { readonly expiry: number }>();
  const sweep = () => {
    for (const [ref, kept] of held) if (kept.expiry <= now()) held.delete(ref);
  };
  return {
    keep(result: KeptResult): void {
      sweep();
      held.set(result.ref, { ...result, expiry: now() + RESULT_TTL_MS });
      for (const ref of held.keys()) {
        if (held.size <= RESULTS_MAX) break;
        held.delete(ref);
      }
    },
    /** The result `ref` names, for `principal`; with nobody signing in, for anyone. */
    read(ref: string, principal: string | undefined): GithubFlowResult | undefined {
      const kept = held.get(ref);
      if (kept === undefined || kept.expiry <= now()) return undefined;
      if (principal !== undefined && kept.principal !== principal) return undefined;
      const { outcome, connection, heading, next } = kept;
      return { ref, outcome, connection, heading, next };
    },
  };
}

/** Where a way back goes on to in Home: its GitHub page, naming the receipt and the outcome. */
const pageAt = (ref: string, outcome: GithubFlowOutcome): string =>
  `/#/connections/github?${new URLSearchParams({ flow: ref, outcome })}`;

/** A browser back from GitHub with a new app: trade its code, keep its key, record it. */
async function appCreated(
  home: GithubHome,
  taken: { readonly flow: Flow; readonly digest: string },
  code: string,
  cmd: string,
): Promise<Ended> {
  const { flow, digest } = taken;
  const con = flow.connection as string;
  const effect = (status: "done" | "failed"): ReceiptEffect[] => [
    { kind: "connection", ref: `home/connection/${con}`, status },
  ];
  const ended = async (heading: string, next: string, inHome: string): Promise<Ended> => {
    // Nothing can create this app any more; its sweep ends the record when this cannot.
    await endUncreatedApp(home, con, cmd);
    return {
      ok: false,
      outcome: "app-failed",
      heading,
      next,
      inHome,
      effects: effect("failed"),
    };
  };
  const host = hostOfApp(home.hangarRoot, con);
  if (host === undefined) {
    return ended(
      "Home could not finish this",
      `${noServer(home.hangarRoot)} Delete the app on GitHub, then open Home and start again.`,
      `${noServer(home.hangarRoot)} Delete the app on GitHub. ${GO_AGAIN}`,
    );
  }
  let app: Awaited<ReturnType<typeof convertManifest>>;
  try {
    app = await convertManifest(home.ports, serverFor(home, host), code);
  } catch {
    return ended(
      "GitHub did not hand over the app",
      "Open Home and start again. If GitHub already lists the app, delete it there first.",
      `If GitHub already lists the app, delete it there first. ${GO_AGAIN}`,
    );
  }
  const converted = {
    id: app.id,
    slug: app.slug,
    ownerId: app.owner.id,
    ownerLogin: app.owner.login,
    ownerType: app.owner.type,
  };
  // The key is kept before anything else; once it is, the flow's record keeps GitHub's
  // numbers, so Home's GitHub sweep completes the app record if this request does not. With
  // no such record nothing would find the key again, so it is not kept either.
  try {
    await storeConverted(home, con, app);
    if (!noteFlow(home.hangarRoot, digest, { ...flow, converted })) {
      throw new Error("the flow's record could not be written");
    }
  } catch {
    const left = await deleteAppSecrets(home.secrets, con);
    const kept = left.length > 0 ? `${secretsLeftWords(left)} ` : "";
    const answer = await ended(
      "Home could not store the app's key",
      `${kept}Delete the app on GitHub, then open Home and start again.`,
      `${kept}Delete the app on GitHub. ${GO_AGAIN}`,
    );
    // What the store kept goes on the flow, so Home's sweep deletes it.
    if (left.length > 0) noteFlow(home.hangarRoot, digest, { ...flow, converted });
    return answer;
  }
  const completed = await completeConversion(home, con, converted, cmd);
  if (!completed.ok) {
    return {
      ok: false,
      outcome: "app-pending",
      heading: "The app is created, and Home has not recorded it yet",
      next: "Home stored its key and tries again by itself within fifteen minutes.",
      effects: effect("failed"),
    };
  }
  finishFlow(home.hangarRoot, digest);
  return {
    ok: true,
    outcome: "app-created",
    heading: "Your GitHub App is created",
    next: "Open Home to choose the repositories it may use.",
    inHome: "Choose the repositories it may use.",
    effects: effect("done"),
  };
}

/** A browser back from picking an app's repositories: sync it, or record that it waits. */
async function appInstalled(
  home: GithubHome,
  flow: Flow,
  requested: boolean,
  cmd: string,
  harnesses: readonly LeaseHarness[],
): Promise<Ended> {
  const con = flow.connection as string;
  const ref = `home/connection/${con}`;
  // An organization member without the right to install asks its owners instead: Home
  // records the request as waiting, and its GitHub sweep picks the installation up.
  if (requested) {
    const waiting = await recordWaiting(home, con, flow.principal, cmd);
    return waiting === undefined
      ? {
          ok: false,
          outcome: "install-failed",
          heading: "Home could not record the request",
          next: "The organization's owners were still asked. Open Home and start again.",
          inHome: `The organization's owners were still asked. ${INSTALL_AGAIN}`,
          effects: [{ kind: "connection", ref, status: "failed" }],
        }
      : {
          ok: true,
          outcome: "waiting",
          heading: "GitHub asked the organization's owners to approve",
          next: "Home connects the repositories once they do. There is nothing else to do here.",
          effects: [{ kind: "connection", ref: `home/connection/${waiting}`, status: "done" }],
        };
  }
  const answer = await syncApp(home, con, cmd, harnesses);
  const effects = syncEffects(answer, ref);
  if (answer.problem === undefined) {
    const cut = answer.cut !== undefined ? `${answer.cut} ` : "";
    return {
      ok: true,
      outcome: "installed",
      heading: "GitHub is connected",
      next: `${cut}Open Home to use the repositories you chose.`,
      inHome: `${cut}Your harnesses can be given the repositories you chose.`,
      effects,
    };
  }
  const stuck = answer.stuck === true;
  return {
    ok: false,
    outcome: "install-failed",
    heading: "Home could not read your repositories yet",
    next: stuck
      ? answer.problem
      : `${answer.problem} Your choice on GitHub is kept. Open Home and sync GitHub again.`,
    ...(stuck
      ? {}
      : {
          inHome: `${answer.problem} Your choice on GitHub is kept. Choose Check now to try again.`,
        }),
    effects,
  };
}

/**
 * The account `id` on the GitHub server at `host`, as a link names it. Each server numbers its
 * own accounts, so one on another server than github.com is named with its server.
 */
const linkSubjectOf = (host: string, id: number): string =>
  host === "github.com" ? `github:${id}` : `github:${host}:${id}`;

/** A person back from signing in to GitHub: link their account, as GitHub verified it. */
async function accountLinked(
  home: GithubHome,
  serving: GithubServing,
  flow: Flow,
  code: string,
): Promise<Ended> {
  const failed = (next: string, inHome = next): Ended => ({
    ok: false,
    outcome: "link-failed",
    heading: "Your GitHub account was not linked",
    next,
    inHome,
    effects: [{ kind: "link", status: "failed" }],
  });
  const again = "Open Home and start again.";
  const byId = connectionsById(home.hangarRoot);
  const app = typeof byId === "string" ? undefined : byId.get(flow.connection as string);
  if (app?.appId === undefined || app.state !== "connected" || serving.linkSelf === undefined) {
    return failed(
      "This Home has no GitHub App to link accounts with. Connect GitHub in Home first.",
      "This Home has no GitHub App to link accounts with. Connect GitHub first.",
    );
  }
  const client = await readClient(home.secrets, app.id);
  if (client === undefined) {
    return failed(noClient(home.hangarRoot, app.id));
  }
  const host = hostOfApp(home.hangarRoot, app.id);
  if (host === undefined) return failed(noHost(home.hangarRoot, app.id));
  const server = serverFor(home, host);
  let linked: SelfLinked;
  try {
    const token = await exchangeUserCode(home.ports, server, { ...client, code });
    try {
      const user = await getUser(home.ports, server, token);
      linked = await serving.linkSelf(flow.principal, linkSubjectOf(host, user.id), user.login);
    } finally {
      await revokeUserToken(home.ports, server, { ...client, token });
    }
  } catch {
    const why = "GitHub could not be reached, or refused the sign-in.";
    return failed(`${why} ${again}`, `${why} ${LINK_AGAIN}`);
  }
  if (linked.ok || linked.holder === "self") {
    return {
      ok: true,
      outcome: linked.ok ? "linked" : "already-linked",
      heading: linked.ok
        ? "Your GitHub account is linked"
        : "Your GitHub account was already linked to you",
      next: "There is nothing else to do here.",
      effects: [{ kind: "link", status: "done" }],
    };
  }
  const why = linked.reason === undefined ? "" : `${linked.reason} `;
  return linked.holder === "other"
    ? failed(`${why}Home's owner can change who an account is linked to.`)
    : failed(`${why}${again}`, `${why}${LINK_AGAIN}`);
}

const PURPOSES: ReadonlySet<string> = new Set<FlowPurpose>(["manifest", "setup", "user"]);

/** What a way back came to when its work stopped before it could say. */
const FAILED: Readonly<Record<string, GithubFlowOutcome>> = {
  manifest: "app-failed",
  setup: "install-failed",
  user: "link-failed",
};

/**
 * A browser coming back from GitHub, at `/oauth/github/<purpose>`: answers `undefined` for
 * a path that is not one. Nothing is exchanged with GitHub, and nothing is recorded, unless
 * the request carries the state of a flow this Home started, from the browser that started
 * it (its flow cookie), at the same Host. A taken flow's work runs once its `github.callback`
 * receipt is written; when it cannot be, nothing is done and the link works again.
 *
 * `back` is what Home does for a browser that is still signed in: it goes on to Home's GitHub
 * page. Without it, or in any other browser, the answer is the plain page.
 */
export async function githubCallback(
  req: Request,
  serving: GithubServing,
  back?: GithubReturn,
): Promise<Response | undefined> {
  const url = new URL(req.url);
  const purpose = url.pathname.slice("/oauth/github/".length);
  if (!PURPOSES.has(purpose)) return undefined;
  if (req.method !== "GET") return notGet();
  const state = url.searchParams.get("state") ?? "";
  const taken = takeFlow(serving.hangarRoot, state, {
    purpose: purpose as FlowPurpose,
    host: req.headers.get("host") ?? url.host,
    browser: flowCookieOf(req.headers.get("cookie"), flowDigestOf(state)),
    now: serving.now,
  });
  if (taken === undefined) return spent();
  const { flow, digest } = taken;
  const con = flow.connection;
  const code = url.searchParams.get("code") ?? "";
  let begun: string | undefined;
  let ended: Ended = {
    ok: false,
    outcome: FAILED[purpose] as GithubFlowOutcome,
    heading: "Home could not finish this",
    next: START_AGAIN,
    inHome: `Nothing was connected. ${AGAIN[purpose as FlowPurpose]}`,
    effects: [],
  };
  const work = async (cmd: string): Promise<Ended> => {
    if (con === undefined) return ended;
    const home = await githubHomeOf(serving);
    if (purpose === "manifest") return appCreated(home, taken, code, cmd);
    if (purpose === "user") return accountLinked(home, serving, flow, code);
    const requested = url.searchParams.get("setup_action") === "request";
    return appInstalled(home, flow, requested, cmd, serving.registered?.() ?? []);
  };
  try {
    await serving.submit(
      {
        kind: "github.callback",
        // On a Home with sign-in turned off the flow is this computer's own user's, whom the
        // control service names by itself.
        ...(isId("prn", flow.principal) ? { actor: flow.principal } : {}),
        ...(con !== undefined ? { target: `home/connection/${con}` } : {}),
        ledger: "workspace",
        via: "home",
        body: { purpose },
      },
      async (receipt) => {
        begun = receipt.id;
        ended = await work(receipt.id);
        return {
          settle: ended.ok
            ? { state: "succeeded", effects: ended.effects }
            : { state: "failed", outcome: outcomeOf("unavailable"), effects: ended.effects },
          value: undefined,
        };
      },
    );
  } catch {
    // Said below: nothing was begun, or `ended` says how far it got.
  }
  if (begun === undefined) {
    returnFlow(serving.hangarRoot, digest);
    return flowPage({
      status: 503,
      heading: "Home could not start this",
      next: "Nothing was changed. Reload this page to try again.",
    });
  }
  // A new app's flow ends itself, or stays for the sweep that completes its record.
  if (purpose !== "manifest" || pendingFlow(serving.hangarRoot, digest) === false) {
    finishFlow(serving.hangarRoot, digest);
  }
  const clear = clearFlowCookie(digest, url.protocol === "https:");
  // Asked once the work is done: a person who signed out meanwhile gets the plain page.
  if (back !== undefined && (await back.signedIn(flow).catch(() => false))) {
    const { outcome, heading } = ended;
    back.keep({
      ref: begun,
      principal: flow.principal,
      outcome,
      connection: con ?? null,
      heading,
      next: ended.inHome ?? ended.next,
    });
    return new Response(null, {
      status: 302,
      headers: {
        location: pageAt(begun, outcome),
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "set-cookie": clear,
      },
    });
  }
  return flowPage({
    status: ended.ok ? 200 : 502,
    heading: ended.heading,
    next: ended.next,
    clear,
  });
}

/** Whether a taken flow stored an app's secrets and its record is still to be completed. */
const pendingFlow = (hangarRoot: string, digest: string): boolean =>
  pendingConversions(hangarRoot).some((open) => open.digest === digest);

// ---------------------------------------------------------------------------
// Sweeps
// ---------------------------------------------------------------------------

/**
 * Every harness's leases, kept in step with Home's records: a token those records no longer
 * bear out is ended, one GitHub has not confirmed over yet is revoked again, and a lease is
 * minted again before it runs out. Nobody asked for this upkeep, so it writes no receipt:
 * what it could not do is a warning, and Home's record of its tokens says what stands.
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
      // Tokens nothing could be decided about, named by what could not be read.
      for (const why of new Set(over.left.flatMap((t) => (t.why !== undefined ? [t.why] : [])))) {
        const passed = over.left.filter((t) => t.why === why);
        const until = passed
          .map((t) => t.until)
          .sort()
          .at(-1);
        ctx.warn(
          `github leases: ${passed.length} token(s) were passed over and stay valid, the last until ${until}: ${why}`,
        );
      }
      const answer = await refreshLeases({ ...home, harnesses: ctx.home.liveHarnesses() });
      if (answer.problem !== undefined && answer.problem !== over.problem) {
        ctx.warn(`github leases: ${answer.problem}`);
      }
      for (const f of answer.failed) ctx.warn(`github lease ${f.binding}: ${f.why}`);
    },
  };
}

/**
 * What GitHub does not tell Home by webhook, found by asking: a conversion whose key was
 * stored but whose app record was not completed is completed, or its secrets deleted when
 * the app was disconnected meanwhile; the secrets of a removed app are deleted until the
 * store confirms it; an app that was never created is removed once its flow
 * is over; an app that receives no webhooks, or has an installation waiting for an owner's
 * approval, is synced. Each change to Home's records is a command of the scheduler's; an
 * answer from GitHub that changes nothing writes no receipt.
 */
export function githubInstallationsSweep(serving: GithubServing): Sweep<HomePorts> {
  return {
    name: "github-installations",
    everyMs: 15 * 60_000,
    async run(ctx) {
      const pending = pendingConversions(serving.hangarRoot);
      // One command of the scheduler's on one connection; answers what its work answered.
      type Done = {
        readonly ok: boolean;
        readonly reason?: string;
        /** What it did, one effect each; the connection's own when it says nothing. */
        readonly effects?: readonly ReceiptEffect[];
      };
      const command = async (
        kind: "github.callback" | "github.installations.sync" | "github.disconnect",
        con: string,
        work: (cmd: string) => Promise<Done>,
      ): Promise<Done> => {
        let did: Done | undefined;
        const answer = await serving.submit(
          {
            kind,
            actor: "sys:scheduler",
            target: `home/connection/${con}`,
            ledger: "workspace",
            via: "home",
          },
          async (receipt) => {
            did = await work(receipt.id);
            const effects: readonly ReceiptEffect[] = did.effects ?? [
              {
                kind: "connection",
                ref: `home/connection/${con}`,
                status: did.ok ? "done" : "failed",
              },
            ];
            return {
              settle: did.ok
                ? { state: "succeeded", effects }
                : { state: "failed", outcome: outcomeOf("unavailable"), effects },
              value: undefined,
            };
          },
        );
        return did ?? { ok: false, reason: answer.ok ? "not done" : answer.refusal.message };
      };
      const byId = connectionsById(serving.hangarRoot);
      if (typeof byId === "string") {
        ctx.warn(`github installations: ${byId}`);
        return;
      }
      const all = [...byId.values()];
      const address = webhookAddress(serving);
      const polled = all.filter(
        (app) =>
          app.kind === "github-app" &&
          app.state === "connected" &&
          (!hearsWebhooks(app, address) ||
            all.some(
              (i) => i.kind === "github-installation" && i.app === app.id && i.state === "waiting",
            )),
      );
      const uncreated = uncreatedApps(serving.hangarRoot, ctx.now);
      const uncleared = unclearedApps(serving.hangarRoot, byId);
      // Home's secret store is opened only when there is something to do.
      if ([uncreated, uncleared, pending, polled].every((some) => some.length === 0)) return;
      const home = await githubHomeOf(serving);
      for (const con of uncreated) {
        const done = await command("github.disconnect", con, (cmd) =>
          endUncreatedApp(home, con, cmd),
        );
        if (!done.ok) ctx.warn(`github app ${con}: ${done.reason}`);
      }
      const unsettled = await settleConversions(home, (con, complete) =>
        command("github.callback", con, complete),
      );
      // The removal has its receipt; deleting what it left is its upkeep, and writes none.
      const kept = uncleared.length > 0 ? await clearRemovedApps(home) : [];
      for (const open of [...unsettled, ...kept]) {
        ctx.warn(`github app ${open.connection}: ${open.why}`);
      }
      for (const app of polled) {
        const asked = await seeApp(home, app.id);
        if ("problem" in asked) {
          ctx.warn(`github app ${app.id}: ${asked.problem}`);
          continue;
        }
        const fresh = whatIsNew(home, asked.seen);
        if (!fresh.changes) {
          // Nothing to record writes no receipt; what could not be recorded is still said.
          if (fresh.problem !== undefined) ctx.warn(`github app ${app.id}: ${fresh.problem}`);
          continue;
        }
        const done = await command("github.installations.sync", app.id, async (cmd) => {
          const answer = await recordApp(home, asked.seen, cmd, serving.registered?.() ?? []);
          return {
            ok: answer.problem === undefined,
            effects: syncEffects(answer, `home/connection/${app.id}`),
            ...(answer.problem !== undefined ? { reason: answer.problem } : {}),
          };
        });
        if (!done.ok) ctx.warn(`github app ${app.id}: ${done.reason}`);
      }
    },
  };
}

/**
 * GitHub's own pieces of the integrations area, made where Home starts because they hold
 * what Home lends them: composed and checked with every area's.
 */
export function githubArea(serving: GithubServing): HomeAreaRuntime {
  return {
    area: "integrations",
    sweeps: [githubLeaseSweep(serving), githubInstallationsSweep(serving)],
    receivers: [githubReceiver(serving)],
  };
}
