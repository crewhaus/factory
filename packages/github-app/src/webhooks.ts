/**
 * Webhook deliveries: the signature over the raw body, the structure read from it (ids,
 * numbers and names; no issue or comment text), and the consumers a delivery is handed to.
 * Text reaches a consumer only through the ingress's classified copy.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

/** Whether `header` (`sha256=<hex>`) is the HMAC-SHA256 of `raw` under `secret`. */
export function verifyGithubSignature(raw: string, header: string | null, secret: string): boolean {
  if (header === null || !header.startsWith("sha256=") || secret === "") return false;
  const given = header.slice("sha256=".length);
  if (!/^[0-9a-f]{64}$/.test(given)) return false;
  const want = createHmac("sha256", secret).update(raw, "utf8").digest();
  return timingSafeEqual(Buffer.from(given, "hex"), want);
}

/** What a delivery is about: structure only. */
export type GithubDelivery = {
  readonly event: string;
  readonly action: string | undefined;
  readonly delivery: string;
  readonly installationId: number | undefined;
  readonly repository: { readonly id: number; readonly fullName: string } | undefined;
  readonly issue: { readonly number: number; readonly isPull: boolean } | undefined;
  readonly comment: { readonly id: number } | undefined;
  readonly pullRequest: { readonly number: number; readonly merged: boolean } | undefined;
};

const EVENT_RE = /^[a-z_]{1,64}$/;
const DELIVERY_RE = /^[A-Za-z0-9-]{1,100}$/;

function record(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined;

/** Read a delivery's structure from its headers and raw body; `undefined` when it is not one. */
export function parseDelivery(headers: Headers, raw: string): GithubDelivery | undefined {
  const event = headers.get("x-github-event") ?? "";
  const delivery = headers.get("x-github-delivery") ?? "";
  if (!EVENT_RE.test(event) || !DELIVERY_RE.test(delivery)) return undefined;
  let body: Record<string, unknown> | undefined;
  try {
    body = record(JSON.parse(raw));
  } catch {
    return undefined;
  }
  if (body === undefined) return undefined;
  const repo = record(body["repository"]);
  const issue = record(body["issue"]);
  const comment = record(body["comment"]);
  const pull = record(body["pull_request"]);
  const repoId = num(repo?.["id"]);
  const fullName = repo?.["full_name"];
  const issueNumber = num(issue?.["number"]);
  const commentId = num(comment?.["id"]);
  const pullNumber = num(pull?.["number"]);
  return {
    event,
    action: typeof body["action"] === "string" ? body["action"] : undefined,
    delivery,
    installationId: num(record(body["installation"])?.["id"]),
    repository:
      repoId !== undefined &&
      typeof fullName === "string" &&
      /^[^/\s]{1,100}\/[^/\s]{1,100}$/.test(fullName)
        ? { id: repoId, fullName }
        : undefined,
    issue:
      issueNumber !== undefined
        ? { number: issueNumber, isPull: issue?.["pull_request"] !== undefined }
        : undefined,
    comment: commentId !== undefined ? { id: commentId } : undefined,
    pullRequest:
      pullNumber !== undefined
        ? { number: pullNumber, merged: pull?.["merged"] === true }
        : undefined,
  };
}

/** The events a consumer may ask for. */
export const GITHUB_EVENTS = Object.freeze([
  "installation",
  "installation_repositories",
  "installation_target",
  "issues",
  "issue_comment",
  "pull_request",
  "check_suite",
] as const);
export type GithubEvent = (typeof GITHUB_EVENTS)[number];

/** One consumer's outcome for one delivery. */
export type ConsumerOutcome = {
  readonly name: string;
  readonly ok: boolean;
  readonly note?: string;
};

export type GithubConsumer<C> = {
  readonly name: string;
  readonly events: readonly GithubEvent[];
  consume(
    delivery: GithubDelivery,
    context: C,
  ): Promise<{ readonly ok: boolean; readonly note?: string }>;
};

/** A set of consumers: unique names, events from the closed list, an outcome per consumer. */
export function githubConsumers<C>() {
  const consumers: GithubConsumer<C>[] = [];
  return {
    register(consumer: GithubConsumer<C>): void {
      if (consumers.some((c) => c.name === consumer.name)) {
        throw new Error(`A GitHub consumer named ${consumer.name} is registered already.`);
      }
      for (const event of consumer.events) {
        if (!(GITHUB_EVENTS as readonly string[]).includes(event)) {
          throw new Error(`${event} is not an event a GitHub consumer may ask for.`);
        }
      }
      consumers.push(consumer);
    },
    names(): readonly string[] {
      return consumers.map((c) => c.name);
    },
    async dispatch(delivery: GithubDelivery, context: C): Promise<ConsumerOutcome[]> {
      const out: ConsumerOutcome[] = [];
      for (const consumer of consumers) {
        if (!(consumer.events as readonly string[]).includes(delivery.event)) continue;
        try {
          const answer = await consumer.consume(delivery, context);
          out.push({
            name: consumer.name,
            ok: answer.ok,
            ...(answer.note !== undefined ? { note: answer.note } : {}),
          });
        } catch (err) {
          out.push({ name: consumer.name, ok: false, note: (err as Error).message.slice(0, 200) });
        }
      }
      return out;
    },
  };
}
