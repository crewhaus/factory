/**
 * Flow states: a person leaves Home for GitHub carrying a random state and comes back with
 * it once. Only the state's SHA-256 is stored (`connections/flows/<digest>.json`, 0600, an
 * hour), bound to its purpose, the person, the Host they started from and the browser they
 * started in: starting a flow also answers a second random value for an HttpOnly cookie,
 * and only its SHA-256 is kept. A state is taken only alongside its own browser's cookie,
 * and taking it is an exclusive rename, so a state works once.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { writeFileSafe } from "@crewhaus/tool-safety/fs";

export const FLOW_PURPOSES = Object.freeze(["manifest", "setup", "user"] as const);
export type FlowPurpose = (typeof FLOW_PURPOSES)[number];

export const FLOW_TTL_MS = 60 * 60 * 1000;

/** The cookie that ties a flow to the browser that started it, and where it is sent. */
export const FLOW_COOKIE = "crewhaus_github_flow";
export const FLOW_COOKIE_PATH = "/oauth/github/";

/**
 * The `Set-Cookie` value that hands `browser` to the browser starting a flow: HttpOnly,
 * SameSite=Lax (GitHub sends the person back with a top-level GET), Secure under https,
 * sent only to the callback pages, for the flow's hour.
 */
export function flowCookie(browser: string, secure: boolean): string {
  return `${FLOW_COOKIE}=${browser}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}; Path=${FLOW_COOKIE_PATH}; Max-Age=${FLOW_TTL_MS / 1000}`;
}

/** The `Set-Cookie` value that clears the flow cookie once a flow is taken. */
export function clearFlowCookie(secure: boolean): string {
  return `${FLOW_COOKIE}=; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}; Path=${FLOW_COOKIE_PATH}; Max-Age=0`;
}

/** The flow cookie a request carries, when it carries one well formed. */
export function flowCookieOf(cookieHeader: string | null): string | undefined {
  for (const part of (cookieHeader ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at < 0 || part.slice(0, at).trim() !== FLOW_COOKIE) continue;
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

const digestOf = (state: string): string => createHash("sha256").update(state).digest("hex");

/**
 * Start a flow: answers the state to send to GitHub and the value for the starting
 * browser's cookie ({@link flowCookie}). Only their digests are written.
 */
export function startFlow(
  hangarRoot: string,
  flow: {
    readonly purpose: FlowPurpose;
    readonly principal: string;
    readonly host: string;
    readonly connection?: string;
  },
  now: () => number = Date.now,
): { readonly state: string; readonly browser: string } {
  const state = randomBytes(32).toString("base64url");
  const browser = randomBytes(32).toString("base64url");
  const body: Flow = {
    v: 1,
    purpose: flow.purpose,
    principal: flow.principal,
    host: flow.host,
    ...(flow.connection !== undefined ? { connection: flow.connection } : {}),
    browserDigest: digestOf(browser),
    expiresAt: new Date(now() + FLOW_TTL_MS).toISOString(),
  };
  const wrote = writeFileSafe(
    hangarRoot,
    `${FLOWS_DIR}/${digestOf(state)}.json`,
    JSON.stringify(body),
    {
      overwrite: false,
      createParents: true,
      mode: 0o600,
    },
  );
  if (!wrote.ok) throw new Error(wrote.reason);
  return { state, browser };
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
 * Use a state once, only from the browser that started it. A request without that
 * browser's cookie answers `undefined` and leaves the flow as it is. A replayed, expired,
 * foreign-Host or wrong-purpose state answers `undefined` and is consumed, so a state is
 * never tried twice.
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
  if (!ok || flow.purpose !== "manifest") {
    try {
      unlinkSync(taken);
    } catch {
      // Gone already.
    }
  }
  return ok ? { flow, digest } : undefined;
}

/** Record what a taken manifest flow has done so far (GitHub's numbers for the app), for recovery. */
export function noteFlow(hangarRoot: string, digest: string, flow: Flow): boolean {
  const wrote = writeFileSafe(hangarRoot, `${FLOWS_DIR}/${digest}.taken`, JSON.stringify(flow), {
    overwrite: true,
    mode: 0o600,
  });
  return wrote.ok;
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
 * Remove expired flow records, and taken ones past their hour that stored no conversion: one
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
