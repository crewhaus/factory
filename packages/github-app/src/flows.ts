/**
 * Flow states: a person leaves Home for GitHub carrying a random state and comes back with
 * it once. Only the state's SHA-256 is stored (`connections/flows/<digest>.json`, 0600, an
 * hour), bound to its purpose, the person and the Host they started from. Taking it is an
 * exclusive rename, so a state works once.
 */
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { writeFileSafe } from "@crewhaus/tool-safety/fs";

export const FLOW_PURPOSES = Object.freeze(["manifest", "setup", "user"] as const);
export type FlowPurpose = (typeof FLOW_PURPOSES)[number];

/** Where a person may be sent back to: a hash route from this set only. */
export const FLOW_RETURNS = Object.freeze(["#/connections/github", "#/me/links"] as const);
export type FlowReturn = (typeof FLOW_RETURNS)[number];

export const FLOW_TTL_MS = 60 * 60 * 1000;

const FLOWS_DIR = "connections/flows";

export type Flow = {
  readonly v: 1;
  readonly purpose: FlowPurpose;
  readonly principal: string;
  readonly host: string;
  readonly connection?: string;
  readonly returnTo: FlowReturn;
  readonly expiresAt: string;
  /** GitHub's number for the app, once a conversion stored its secrets. */
  readonly appId?: number;
};

const digestOf = (state: string): string => createHash("sha256").update(state).digest("hex");

/** Start a flow: answers the state to send. Only its digest is written. */
export function startFlow(
  hangarRoot: string,
  flow: {
    readonly purpose: FlowPurpose;
    readonly principal: string;
    readonly host: string;
    readonly connection?: string;
    readonly returnTo: FlowReturn;
  },
  now: () => number = Date.now,
): string {
  if (!(FLOW_RETURNS as readonly string[]).includes(flow.returnTo)) {
    throw new Error("A flow returns to a known page.");
  }
  const state = randomBytes(32).toString("base64url");
  const body: Flow = {
    v: 1,
    purpose: flow.purpose,
    principal: flow.principal,
    host: flow.host,
    ...(flow.connection !== undefined ? { connection: flow.connection } : {}),
    returnTo: flow.returnTo,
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
  return state;
}

/** A taken flow, and the digest that names its record while it finishes. */
export type TakenFlow = { readonly flow: Flow; readonly digest: string };

function readFlow(path: string): Flow | undefined {
  try {
    if (!lstatSync(path).isFile()) return undefined;
    const raw = JSON.parse(readFileSync(path, "utf8")) as Flow;
    return raw.v === 1 && (FLOW_PURPOSES as readonly string[]).includes(raw.purpose)
      ? raw
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Use a state once. A replayed, expired, foreign-Host or wrong-purpose state answers
 * `undefined`; the record is consumed either way, so a state is never tried twice.
 */
export function takeFlow(
  hangarRoot: string,
  state: string,
  expect: { readonly purpose: FlowPurpose; readonly host: string; readonly now: () => number },
): TakenFlow | undefined {
  if (!/^[A-Za-z0-9_-]{43}$/.test(state)) return undefined;
  const digest = digestOf(state);
  const dir = join(hangarRoot, FLOWS_DIR);
  const taken = join(dir, `${digest}.taken`);
  try {
    renameSync(join(dir, `${digest}.json`), taken);
  } catch {
    return undefined;
  }
  const flow = readFlow(taken);
  const ok =
    flow !== undefined &&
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

/** Record what a taken manifest flow has done so far (its app's number), for recovery. */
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

/** Taken manifest flows whose secrets were stored: what recovery may complete. */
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
    return flow?.purpose === "manifest" && flow.appId !== undefined
      ? [{ flow, digest: name.slice(0, 64) }]
      : [];
  });
}

/** Remove expired, untaken flow records. Answers how many went. */
export function sweepFlows(hangarRoot: string, now: number): number {
  let names: string[];
  try {
    names = readdirSync(join(hangarRoot, FLOWS_DIR));
  } catch {
    return 0;
  }
  let gone = 0;
  for (const name of names) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    const path = join(hangarRoot, FLOWS_DIR, name);
    const flow = readFlow(path);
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
