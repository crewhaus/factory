/**
 * Whether Home's public address for webhooks reaches this Home. While the owner's settings
 * name one, a sweep asks it every ten minutes for a fresh nonce, and keeps the time and yes or
 * no. Yes takes both: the question arrived at this process's own ingress listener, and the
 * nonce came back. Any Home's listener echoes a nonce, so the answer alone is not a yes.
 *
 * - The request carries no credential and follows no redirect. One deadline covers the
 *   headers and the body, and at most 1 KiB of the answer is read, as it was sent: it is
 *   never unpacked.
 * - Nothing of the answer is kept, shown or logged.
 * - The record names the address it is about, so a result is never read as another
 *   address's. It says something for half an hour; one that is older, or that cannot be
 *   read, is no yes. What this process checked last stands also when it could not be kept.
 *
 * `crewhaus github status` reads the record through this module's own subpath, so nothing
 * here imports the server.
 */
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { readIngressSettings } from "@crewhaus/access-control";
import type { GithubWebhookAddress } from "@crewhaus/control-contract";
import { writeFileSafe } from "@crewhaus/tool-safety/fs";
import { readRegularText } from "@crewhaus/tool-safety/regular-file";
import type { Sweep } from "./scheduler-host";

const HEALTH_FILE = "connections/ingress-health.json";
export const INGRESS_HEALTH_EVERY_MS = 10 * 60_000;
/** How long a check's result stands: three checks in a row have to be missing. */
const STANDS_FOR_MS = 3 * INGRESS_HEALTH_EVERY_MS;
/** How long the address has to answer whole. */
const ANSWER_WITHIN_MS = 10_000;
/** The most of an answer that is read. */
export const MAX_ANSWER_BYTES = 1024;

export type IngressHealth = {
  readonly v: 1;
  readonly checkedAt: string;
  /** This Home's own listener was reached at the address. */
  readonly ok: boolean;
  readonly publicUrl: string;
};

/** How the address is asked: `fetch`, as far as this module uses it. */
export type IngressFetch = (url: string, init: RequestInit) => Promise<Response>;

/** The record as it is: a check, `undefined` with none kept, or a file that holds neither. */
function readRecord(hangarRoot: string): IngressHealth | "unreadable" | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(readRegularText(join(hangarRoot, HEALTH_FILE), 4096));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "unreadable";
  }
  if (typeof raw !== "object" || raw === null) return "unreadable";
  const { v, checkedAt, ok, publicUrl } = raw as Readonly<Record<string, unknown>>;
  return v === 1 &&
    typeof ok === "boolean" &&
    typeof checkedAt === "string" &&
    !Number.isNaN(Date.parse(checkedAt)) &&
    typeof publicUrl === "string"
    ? { v, checkedAt, ok, publicUrl }
    : "unreadable";
}

/**
 * Home's public address and what its last check says of it now. A check of another address
 * is none of this one's, and one over half an hour old (or from after `now`) says nothing any
 * more. `last` is the check this process made last, which stands before the record. Reads only.
 */
export function webhookAddressOf(
  hangarRoot: string,
  url: string,
  now: number,
  last?: IngressHealth,
): GithubWebhookAddress {
  const kept = last?.publicUrl === url ? last : readRecord(hangarRoot);
  if (kept === "unreadable") return { url, checkedAt: null, reached: false };
  if (kept === undefined || kept.publicUrl !== url) return { url, checkedAt: null, reached: null };
  const { checkedAt, ok } = kept;
  const stands = Math.abs(now - Date.parse(checkedAt)) <= STANDS_FOR_MS;
  return { url, checkedAt, reached: stands ? ok : null };
}

/** Why Home cannot use the address its owner's settings name, or `undefined`. Reads only. */
export function webhookAddressProblem(hangarRoot: string): string | undefined {
  const read = readIngressSettings(hangarRoot);
  return read.state === "invalid"
    ? `Home cannot use its public address for webhooks, so it does not listen for them: ${read.reason}. Fix that in Home's settings, or run crewhaus hangar expose again.`
    : undefined;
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

/** Whether `publicUrl` answers with `nonce`, made for this one question. Never throws. */
async function answers(
  publicUrl: string,
  nonce: string,
  ask: IngressFetch,
  until: AbortSignal,
): Promise<boolean> {
  // Ends the request whichever way this returns, so nothing more of an answer comes in.
  const done = new AbortController();
  const signal = AbortSignal.any([until, done.signal]);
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
      ask(`${publicUrl}/hooks/health?n=${nonce}`, {
        method: "GET",
        redirect: "manual",
        // Never unpacked: the limit counts the bytes that were sent.
        headers: { "accept-encoding": "identity" },
        decompress: false,
        signal,
      } as RequestInit),
    );
    if (res.status !== 200 || res.body === null) return false;
    const text = await shortText(res.body as ReadableStream<Uint8Array>, within);
    const answer = text === undefined ? undefined : (JSON.parse(text) as { n?: unknown } | null);
    return answer?.n === nonce;
  } catch {
    return false;
  } finally {
    signal.removeEventListener("abort", onAbort);
    done.abort();
  }
}

export type AddressCheck = {
  /** Every ten minutes while an address is set: ask it, and keep whether Home was reached. */
  readonly sweep: Sweep<unknown>;
  /** Home's own ingress listener was asked for this nonce. */
  readonly heard: (nonce: string) => void;
  /** The last check made here, kept or not; `undefined` before the first. */
  readonly last: () => IngressHealth | undefined;
};

export function createAddressCheck(deps: {
  readonly hangarRoot: string;
  readonly now: () => number;
  readonly fetch: IngressFetch;
  /** Whether Home's own ingress listener is open now, once it did what the settings say. */
  readonly listening: () => boolean;
  /** Home is stopping: a check in hand ends at once, and says nothing of the address. */
  readonly stopping?: AbortSignal;
  /** One check's deadline; injected in tests. */
  readonly deadline?: () => AbortSignal;
}): AddressCheck {
  let asked: { readonly nonce: string; heard: boolean } | undefined;
  let last: IngressHealth | undefined;
  const address = () => {
    const read = readIngressSettings(deps.hangarRoot);
    return read.state === "set" ? read.ingress : undefined;
  };
  /** The answer alone is not enough: any listener of this kind gives it. */
  const reachesHome = async (publicUrl: string): Promise<boolean> => {
    // With nothing of Home's listening, whoever answers there is not Home.
    if (!deps.listening()) return false;
    const deadline = deps.deadline?.() ?? AbortSignal.timeout(ANSWER_WITHIN_MS);
    const { stopping } = deps;
    const until = stopping === undefined ? deadline : AbortSignal.any([deadline, stopping]);
    const question = { nonce: randomBytes(16).toString("hex"), heard: false };
    asked = question;
    try {
      return (await answers(publicUrl, question.nonce, deps.fetch, until)) && question.heard;
    } finally {
      asked = undefined;
    }
  };
  return {
    heard: (nonce) => {
      if (asked?.nonce === nonce) asked.heard = true;
    },
    last: () => last,
    sweep: {
      name: "ingress-health",
      everyMs: INGRESS_HEALTH_EVERY_MS,
      async run(ctx) {
        const set = address();
        if (set === undefined) return;
        const ok = await reachesHome(set.publicUrl);
        if (deps.stopping?.aborted === true) return;
        // The owner may have set another address or port, or none, while this one was asked.
        const now = address();
        if (now?.publicUrl !== set.publicUrl || now.port !== set.port) return;
        last = {
          v: 1,
          checkedAt: new Date(deps.now()).toISOString(),
          ok,
          publicUrl: set.publicUrl,
        };
        const wrote = writeFileSafe(deps.hangarRoot, HEALTH_FILE, `${JSON.stringify(last)}\n`, {
          overwrite: true,
          createParents: true,
          mode: 0o600,
        });
        if (!wrote.ok) ctx.warn(`the result could not be kept: ${wrote.reason}`);
      },
    },
  };
}
