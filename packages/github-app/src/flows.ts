/**
 * Flow states: a person leaves Home for GitHub carrying a random state and comes back with
 * it once. Only the state's SHA-256 is stored (`connections/flows/<digest>.json`, 0600, an
 * hour), bound to its purpose, the person, the Host they started from and the browser they
 * started in: starting a flow also answers a second random value for an HttpOnly cookie of
 * the flow's own, and only its SHA-256 is kept. A state is taken only alongside its own
 * browser's cookie, and taking it is an exclusive rename, so a state works once. Flows
 * started side by side in one browser each keep their own cookie, so each can finish.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { writeFileSafe } from "@crewhaus/tool-safety/fs";

export const FLOW_PURPOSES = Object.freeze(["manifest", "setup", "user"] as const);
export type FlowPurpose = (typeof FLOW_PURPOSES)[number];

export const FLOW_TTL_MS = 60 * 60 * 1000;

/** Where a flow's cookie is sent, and what its name starts with ({@link flowCookieName}). */
export const FLOW_COOKIE = "crewhaus_github_flow";
export const FLOW_COOKIE_PATH = "/oauth/github/";

const digestOf = (value: string): string => createHash("sha256").update(value).digest("hex");

/** What names a flow on disk and in its cookie: its state's SHA-256, never the state. */
export const flowDigestOf = digestOf;

/** The cookie that ties one flow to the browser that started it: named by the flow's digest. */
export function flowCookieName(digest: string): string {
  return `${FLOW_COOKIE}_${digest.slice(0, 16)}`;
}

/** A started flow as its browser is told of it: which flow, and the cookie's value. */
export type FlowBinding = { readonly digest: string; readonly browser: string };

/**
 * The `Set-Cookie` value that ties a flow to the browser starting it: HttpOnly,
 * SameSite=Lax (GitHub sends the person back with a top-level GET), Secure under https,
 * sent only to the flow's own pages, for the flow's hour.
 */
export function flowCookie(flow: FlowBinding, secure: boolean): string {
  return `${flowCookieName(flow.digest)}=${flow.browser}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}; Path=${FLOW_COOKIE_PATH}; Max-Age=${FLOW_TTL_MS / 1000}`;
}

/** The `Set-Cookie` value that clears one flow's cookie once that flow is over. */
export function clearFlowCookie(digest: string, secure: boolean): string {
  return `${flowCookieName(digest)}=; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}; Path=${FLOW_COOKIE_PATH}; Max-Age=0`;
}

/** The cookie value a request carries for one flow, when it carries one well formed. */
export function flowCookieOf(cookieHeader: string | null, digest: string): string | undefined {
  const name = flowCookieName(digest);
  for (const part of (cookieHeader ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at < 0 || part.slice(0, at).trim() !== name) continue;
    const value = part.slice(at + 1).trim();
    if (/^[A-Za-z0-9_-]{43}$/.test(value)) return value;
  }
  return undefined;
}

const FLOWS_DIR = "connections/flows";

export type Flow = {
  readonly v: 1;
  readonly purpose: FlowPurpose;
  readonly principal: string;
  readonly host: string;
  readonly connection?: string;
  /** The sign-in session (`crd_…`) it was started in; absent when it was started in none. */
  readonly session?: string;
  /** SHA-256 of the cookie value handed to the browser that started the flow. */
  readonly browserDigest: string;
  readonly expiresAt: string;
  /** GitHub's numbers for the app, once a conversion stored its secrets. */
  readonly converted?: {
    readonly id: number;
    readonly slug?: string;
    readonly ownerId?: number;
    readonly ownerLogin?: string;
    readonly ownerType?: string;
  };
};

/**
 * Start a flow: answers the state to send to GitHub, and the flow's digest with the value
 * for the starting browser's cookie ({@link flowCookie}). Only digests are written.
 */
export function startFlow(
  hangarRoot: string,
  flow: {
    readonly purpose: FlowPurpose;
    readonly principal: string;
    readonly host: string;
    readonly connection?: string;
    readonly session?: string;
  },
  now: () => number = Date.now,
): FlowBinding & { readonly state: string } {
  const state = randomBytes(32).toString("base64url");
  const digest = digestOf(state);
  const browser = randomBytes(32).toString("base64url");
  const body: Flow = {
    v: 1,
    purpose: flow.purpose,
    principal: flow.principal,
    host: flow.host,
    ...(flow.connection !== undefined ? { connection: flow.connection } : {}),
    ...(flow.session !== undefined ? { session: flow.session } : {}),
    browserDigest: digestOf(browser),
    expiresAt: new Date(now() + FLOW_TTL_MS).toISOString(),
  };
  const wrote = writeFileSafe(hangarRoot, `${FLOWS_DIR}/${digest}.json`, JSON.stringify(body), {
    overwrite: false,
    createParents: true,
    mode: 0o600,
  });
  if (!wrote.ok) throw new Error(wrote.reason);
  return { state, digest, browser };
}

/** A taken flow, and the digest that names its record while it finishes. */
export type TakenFlow = { readonly flow: Flow; readonly digest: string };

function readFlow(path: string): Flow | undefined {
  try {
    if (!lstatSync(path).isFile()) return undefined;
    const raw = JSON.parse(readFileSync(path, "utf8")) as Flow;
    return raw.v === 1 &&
      (FLOW_PURPOSES as readonly string[]).includes(raw.purpose) &&
      typeof raw.browserDigest === "string" &&
      /^[0-9a-f]{64}$/.test(raw.browserDigest)
      ? raw
      : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `browser` is the cookie value the flow was started with; constant-time. */
function sameBrowser(flow: Flow, browser: string): boolean {
  const want = Buffer.from(flow.browserDigest, "hex");
  const got = Buffer.from(digestOf(browser), "hex");
  return want.length === got.length && timingSafeEqual(want, got);
}

/**
 * Whether the browser sending `cookieHeader` started the flow `digest`, and the flow is
 * still open: not used, and not past its hour. Reads only.
 */
export function flowIsOpenFor(
  hangarRoot: string,
  digest: string,
  cookieHeader: string | null,
  now: number,
): boolean {
  const browser = flowCookieOf(cookieHeader, digest);
  if (browser === undefined) return false;
  const flow = readFlow(join(hangarRoot, FLOWS_DIR, `${digest}.json`));
  return flow !== undefined && sameBrowser(flow, browser) && Date.parse(flow.expiresAt) > now;
}

/**
 * Use a state once, only from the browser that started it. A request without that
 * browser's cookie answers `undefined` and leaves the flow as it is. A replayed, expired,
 * foreign-Host or wrong-purpose state answers `undefined` and is consumed, so a state is
 * never tried twice. The caller ends a taken flow with {@link finishFlow}, or puts back one
 * it did nothing with ({@link returnFlow}).
 */
export function takeFlow(
  hangarRoot: string,
  state: string,
  expect: {
    readonly purpose: FlowPurpose;
    readonly host: string;
    readonly browser: string | undefined;
    readonly now: () => number;
  },
): TakenFlow | undefined {
  if (!/^[A-Za-z0-9_-]{43}$/.test(state)) return undefined;
  if (expect.browser === undefined) return undefined;
  const digest = digestOf(state);
  const dir = join(hangarRoot, FLOWS_DIR);
  const open = readFlow(join(dir, `${digest}.json`));
  if (open === undefined || !sameBrowser(open, expect.browser)) return undefined;
  const taken = join(dir, `${digest}.taken`);
  try {
    renameSync(join(dir, `${digest}.json`), taken);
  } catch {
    return undefined;
  }
  const flow = readFlow(taken);
  const ok =
    flow !== undefined &&
    sameBrowser(flow, expect.browser) &&
    flow.purpose === expect.purpose &&
    flow.host === expect.host &&
    Date.parse(flow.expiresAt) > expect.now();
  if (!ok) {
    try {
      unlinkSync(taken);
    } catch {
      // Gone already.
    }
  }
  return ok ? { flow, digest } : undefined;
}

/**
 * Record what a taken manifest flow has done so far (GitHub's numbers for the app), for
 * recovery. The record may outlive the flow's hour, so it does not hold the session the flow
 * was started in: only the way back asks for that, and it has the flow already.
 */
export function noteFlow(hangarRoot: string, digest: string, flow: Flow): boolean {
  const { session: _session, ...kept } = flow;
  const wrote = writeFileSafe(hangarRoot, `${FLOWS_DIR}/${digest}.taken`, JSON.stringify(kept), {
    overwrite: true,
    mode: 0o600,
  });
  return wrote.ok;
}

/**
 * Put back a taken flow that nothing was done with, so the same browser can come back with
 * its state. Answers whether it is open again.
 */
export function returnFlow(hangarRoot: string, digest: string): boolean {
  const dir = join(hangarRoot, FLOWS_DIR);
  try {
    renameSync(join(dir, `${digest}.taken`), join(dir, `${digest}.json`));
    return true;
  } catch {
    return false;
  }
}

/** Finish a taken flow: its record goes. */
export function finishFlow(hangarRoot: string, digest: string): void {
  try {
    unlinkSync(join(hangarRoot, FLOWS_DIR, `${digest}.taken`));
  } catch {
    // Gone already.
  }
}

/**
 * Taken manifest flows whose secrets were stored but whose app record was not completed:
 * what Home's GitHub sweep completes.
 */
export function pendingConversions(hangarRoot: string): readonly TakenFlow[] {
  let names: string[];
  try {
    names = readdirSync(join(hangarRoot, FLOWS_DIR));
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    if (!/^[0-9a-f]{64}\.taken$/.test(name)) return [];
    const flow = readFlow(join(hangarRoot, FLOWS_DIR, name));
    return flow?.purpose === "manifest" && flow.converted !== undefined
      ? [{ flow, digest: name.slice(0, 64) }]
      : [];
  });
}

/**
 * Remove expired flow records, and taken ones past their hour that stored no secrets: one
 * that did is {@link pendingConversions}' to finish. Answers how many went.
 */
export function sweepFlows(hangarRoot: string, now: number): number {
  let names: string[];
  try {
    names = readdirSync(join(hangarRoot, FLOWS_DIR));
  } catch {
    return 0;
  }
  let gone = 0;
  for (const name of names) {
    if (!/^[0-9a-f]{64}\.(?:json|taken)$/.test(name)) continue;
    const path = join(hangarRoot, FLOWS_DIR, name);
    const flow = readFlow(path);
    if (flow?.converted !== undefined) continue;
    if (flow === undefined || Date.parse(flow.expiresAt) <= now) {
      try {
        unlinkSync(path);
        gone += 1;
      } catch {
        // Taken meanwhile.
      }
    }
  }
  return gone;
}
