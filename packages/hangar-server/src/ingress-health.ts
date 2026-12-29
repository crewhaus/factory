/**
 * Whether Home's public address for webhooks reaches Home. While the owner's settings name
 * one, a sweep asks it every ten minutes for a fresh nonce that only Home's own ingress
 * listener answers with, and keeps the time and yes or no.
 *
 * - The request carries no credential and follows no redirect. One deadline covers the
 *   headers and the body, and at most 1 KiB of the answer is read.
 * - Nothing of the answer is kept, shown or logged.
 * - The record names the address it is about, so a result is never read as another
 *   address's.
 *
 * `crewhaus github status` reads the record through this module's own subpath, so nothing
 * here imports the server.
 */
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { readIngressSettings } from "@crewhaus/access-control";
import { writeFileSafe } from "@crewhaus/tool-safety/fs";
import { readRegularText } from "@crewhaus/tool-safety/regular-file";
import type { Sweep } from "./scheduler-host";

const HEALTH_FILE = "connections/ingress-health.json";
export const INGRESS_HEALTH_EVERY_MS = 10 * 60_000;
/** How long the address has to answer whole. */
const ANSWER_WITHIN_MS = 10_000;
/** The most of an answer that is read. */
export const MAX_ANSWER_BYTES = 1024;

export type IngressHealth = {
  readonly v: 1;
  readonly checkedAt: string;
  /** The address answered with the nonce Home sent it. */
  readonly ok: boolean;
  readonly publicUrl: string;
};

/** How the address is asked: `fetch`, as far as this module uses it. */
export type IngressFetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * The last check of this address, or `undefined` when there is none: never made, not
 * readable, or made of another address. Reads only.
 */
export function readIngressHealth(
  hangarRoot: string,
  publicUrl: string,
): IngressHealth | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(readRegularText(join(hangarRoot, HEALTH_FILE), 4096));
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null) return undefined;
  const { v, checkedAt, ok, publicUrl: about } = raw as Readonly<Record<string, unknown>>;
  if (
    v !== 1 ||
    typeof ok !== "boolean" ||
    typeof checkedAt !== "string" ||
    Number.isNaN(Date.parse(checkedAt)) ||
    about !== publicUrl
  ) {
    return undefined;
  }
  return { v, checkedAt, ok, publicUrl };
}

/** A body's text, or `undefined` once it is longer than an answer of Home's can be. */
async function shortText(
  body: ReadableStream<Uint8Array>,
  within: <T>(work: Promise<T>) => Promise<T>,
): Promise<string | undefined> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await within(reader.read());
      if (next.done) return Buffer.concat(chunks).toString("utf8");
      size += next.value.byteLength;
      if (size > MAX_ANSWER_BYTES) return undefined;
      chunks.push(next.value);
    }
  } finally {
    // Never waited for: a body that does not end may not end its cancelling either.
    void reader.cancel().catch(() => undefined);
  }
}

/** Whether `publicUrl` answers with a nonce made for this one question. Never throws. */
async function reachesHome(
  publicUrl: string,
  ask: IngressFetch,
  signal: AbortSignal,
): Promise<boolean> {
  const nonce = randomBytes(16).toString("hex");
  let onAbort: () => void = () => undefined;
  const late = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("no answer in time"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  late.catch(() => undefined);
  const within = <T>(work: Promise<T>): Promise<T> => Promise.race([work, late]);
  try {
    const res = await within(
      ask(`${publicUrl}/hooks/health?n=${nonce}`, { method: "GET", redirect: "manual", signal }),
    );
    if (res.status !== 200 || res.body === null) {
      void res.body?.cancel().catch(() => undefined);
      return false;
    }
    const text = await shortText(res.body as ReadableStream<Uint8Array>, within);
    const answer = text === undefined ? undefined : (JSON.parse(text) as { n?: unknown } | null);
    return answer?.n === nonce;
  } catch {
    return false;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** Every ten minutes while an address is set: ask it, and keep whether Home was reached. */
export function ingressHealthSweep(deps: {
  readonly hangarRoot: string;
  readonly now: () => number;
  readonly fetch: IngressFetch;
  /** Home is stopping: a check in hand ends at once, and says nothing of the address. */
  readonly stopping?: AbortSignal;
  /** One check's deadline; injected in tests. */
  readonly deadline?: () => AbortSignal;
}): Sweep<unknown> {
  const address = (): string | undefined => {
    const read = readIngressSettings(deps.hangarRoot);
    return read.state === "set" ? read.ingress.publicUrl : undefined;
  };
  return {
    name: "ingress-health",
    everyMs: INGRESS_HEALTH_EVERY_MS,
    async run(ctx) {
      const publicUrl = address();
      if (publicUrl === undefined) return;
      const deadline = deps.deadline?.() ?? AbortSignal.timeout(ANSWER_WITHIN_MS);
      const { stopping } = deps;
      const signal = stopping === undefined ? deadline : AbortSignal.any([deadline, stopping]);
      const ok = await reachesHome(publicUrl, deps.fetch, signal);
      if (stopping?.aborted === true) return;
      // The owner may have set another address, or none, while this one was asked.
      if (address() !== publicUrl) return;
      const record: IngressHealth = {
        v: 1,
        checkedAt: new Date(deps.now()).toISOString(),
        ok,
        publicUrl,
      };
      const wrote = writeFileSafe(deps.hangarRoot, HEALTH_FILE, `${JSON.stringify(record)}\n`, {
        overwrite: true,
        createParents: true,
        mode: 0o600,
      });
      if (!wrote.ok) ctx.warn(`the result could not be kept: ${wrote.reason}`);
    },
  };
}
