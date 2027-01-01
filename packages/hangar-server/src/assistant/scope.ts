/**
 * What a question is about: a ref, and the one harness it is in. A harness is asked about
 * itself, an object of a harness about its harness, and an inbox item about the one harness
 * it names. The ref has to resolve for the caller, who has to be able to read that harness
 * and to hold `home.assistant.use` there, on the access records as they stand at this
 * question. A ref that names nothing, and one the caller may not see, are the same 404; a kind
 * of object no first read is listed for can't be asked about.
 */
import { parseRef } from "@crewhaus/control-contract";
import { type RequestAccess, permissionRefusal, requestAccessFor } from "../access";
import type { V1Context } from "../v1/context";
import { V1Error } from "../v1/errors";

export const ASK_PERMISSION = "home.assistant.use";

/**
 * What the first look at an object reads, by its kind, and so the kinds a question can be
 * about: one with no read of its own is not asked about.
 */
export const FIRST_READS: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  run: [["inspect_summary", "run"]],
  session: [["inspect_session", "session"]],
  decision: [["decisions_get", "decision"]],
  attention: [["attention_get", "item"]],
  work: [["work_get", "item"]],
  knowledge: [["knowledge_items_get", "item"]],
  evalrun: [["quality_evalruns_get", "run"]],
  change: [["quality_changes_get", "change"]],
  deployment: [["deployments_get", "deployment"]],
  harness: [
    ["harnesses_get", ""],
    ["harnesses_health", ""],
  ],
};

export type AskScope = {
  readonly ref: string;
  readonly harness: { readonly id: string; readonly name: string; readonly dir: string };
  /** The kind of object asked about. */
  readonly kind: string;
};

const missing = (): V1Error =>
  new V1Error({
    status: 404,
    code: "not_found",
    reason: "ref_unknown",
    message: "This Home has nothing by that ref.",
  });

const notHere = (): V1Error =>
  new V1Error({
    status: 422,
    code: "invalid",
    reason: "scope_unsupported",
    message: "Ask from a harness, a run, a decision or an inbox item about one harness.",
  });

/** The caller's authority as the access records stand now, or a refusal when nothing can say. */
export function freshAccess(ctx: V1Context): RequestAccess {
  const view = ctx.deps.viewNow?.();
  if (view === undefined) {
    throw new V1Error({
      status: 503,
      code: "unavailable",
      reason: "no_view",
      message: "Home's access records cannot be read now. Try again.",
    });
  }
  return requestAccessFor(ctx.access.caller, view);
}

/** Refuse whoever may not use the assistant on this harness. */
export function requireAsk(access: RequestAccess, harness: string): void {
  const verdict = access.authorize(ASK_PERMISSION, { harness });
  if (verdict.allow) return;
  const refusal = permissionRefusal(access.caller, ASK_PERMISSION, verdict.role, "harness");
  throw new V1Error({
    status: refusal.status,
    code: refusal.code,
    reason: refusal.reason,
    message: refusal.message,
    needs: ASK_PERMISSION,
    role: verdict.role,
  });
}

/** The one harness an inbox item names, from its own answer; `undefined` for none or several. */
function harnessOfItem(body: unknown): string | undefined {
  const item = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const several = Array.isArray(item["harnesses"]) ? item["harnesses"] : [];
  const named = new Set([...several, ...(item["harness"] === undefined ? [] : [item["harness"]])]);
  const [only] = [...named];
  return named.size === 1 && typeof only === "string" ? only : undefined;
}

export async function scopeOf(
  ctx: V1Context,
  about: string,
  signal?: AbortSignal,
): Promise<AskScope> {
  const parsed = parseRef(about);
  if ("error" in parsed || !Object.hasOwn(FIRST_READS, parsed.kind)) throw notHere();
  const read = { withholdPeople: true, ...(signal !== undefined ? { signal } : {}) } as const;
  let harness: string;
  if (parsed.scope !== "home") harness = parsed.scope;
  else if (parsed.kind === "harness") harness = parsed.id;
  else if (parsed.kind === "attention") {
    const item = await ctx.invoke({
      operation: "attention.get",
      params: { ref: about },
      ...read,
    });
    if (!item.ok) throw missing();
    const only = harnessOfItem(item.body);
    if (only === undefined) throw notHere();
    harness = only;
  } else throw notHere();
  const entry = ctx.deps.registry.get(harness);
  // Asked before the ref is looked at: what a harness the caller can't read holds is not said.
  if (entry === undefined || entry.archived !== undefined || !freshAccess(ctx).canRead(harness)) {
    throw missing();
  }
  const resolved = await ctx.invoke({ operation: "refs.resolve", params: { ref: about }, ...read });
  if (!resolved.ok) throw resolved.status === 501 ? notHere() : missing();
  requireAsk(freshAccess(ctx), harness);
  return {
    ref: about,
    kind: parsed.kind,
    harness: { id: harness, name: entry.specName, dir: entry.dir },
  };
}
