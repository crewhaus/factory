/**
 * A v1 command: persisted before it is acknowledged, through the control service's one
 * `commands.submit`, then answered with its receipt. 202 while it is still running, 200
 * once it has ended, and a replay of an `Idempotency-Key` answers the receipt it named.
 */
import {
  type CommandReceipt,
  IDEMPOTENT_REPLAYED_HEADER,
  type ReceiptAuthority,
} from "@crewhaus/control-contract";
import {
  type InlineEffect,
  type LedgerChoice,
  type SubmitRequest,
  harnessOfTarget,
  nudge,
} from "@crewhaus/control-service";
import type { V1BodyAnswer, V1Context } from "./context";
import { V1Error } from "./errors";

const TERMINAL = new Set(["succeeded", "failed", "rejected", "cancelled"]);

export type Submitted<T> = {
  readonly receipt: CommandReceipt;
  /** The effect's value; absent on a replay or a dispatched command. */
  readonly value?: T;
  readonly replayed: boolean;
};

type CommandInput<T> = {
  readonly target?: string;
  readonly ledger: LedgerChoice;
  /** The harness directory a workspace-ledger command acts on (`SubmitRequest.onHarness`). */
  readonly onHarness?: string;
  readonly effect?: InlineEffect<T>;
  /** The kind, when it is not the operation's id. */
  readonly kind?: string;
  /** The owner's rule it runs under, when it is not the one the whole request does. */
  readonly authority?: ReceiptAuthority;
};

function requestOf(ctx: V1Context, input: CommandInput<unknown>): SubmitRequest {
  const authority = input.authority ?? ctx.authority;
  return {
    kind: input.kind ?? ctx.op.id,
    ...(ctx.actor !== undefined ? { actor: ctx.actor } : {}),
    ...(ctx.actor !== undefined && ctx.credentialRef !== undefined
      ? { credentialRef: ctx.credentialRef }
      : {}),
    ...(ctx.actor !== undefined && ctx.sessionRef !== undefined
      ? { sessionRef: ctx.sessionRef }
      : {}),
    ...(input.target !== undefined ? { target: input.target } : {}),
    ledger: input.ledger,
    ...(input.onHarness !== undefined ? { onHarness: input.onHarness } : {}),
    via: ctx.via,
    body: ctx.body,
    params: ctx.params,
    ...(ctx.op.secretFields !== undefined ? { secretFields: ctx.op.secretFields } : {}),
    ...(ctx.idempotency !== undefined ? { idempotency: ctx.idempotency } : {}),
    ...(authority !== undefined ? { authority } : {}),
  };
}

function refusalOf(refusal: { readonly code: string; readonly message: string }): V1Error {
  const { code, message } = refusal;
  return new V1Error({
    status: code === "idempotency_key_reused" ? 422 : code === "invalid" ? 400 : 503,
    code,
    reason: code,
    message,
  });
}

/**
 * The command a repeated `Idempotency-Key` names, read before the command is planned:
 * its first receipt, so a retry is answered with what it repeats and never with a refusal
 * decided now. Throws 422 when the key named a different request; `undefined` when the
 * request carries no key, or its key is fresh. Writes nothing.
 */
export async function replayedCommand(
  ctx: V1Context,
  input: Omit<CommandInput<unknown>, "effect">,
): Promise<Submitted<never> | undefined> {
  if (ctx.idempotency === undefined) return undefined;
  const found = await ctx.deps.control.commands.replayOf(requestOf(ctx, input));
  if (found === undefined) return undefined;
  if (found.kind === "reused") throw refusalOf(found.refusal);
  ctx.receipted?.(found.receipt, input.ledger);
  return { receipt: found.receipt, replayed: true };
}

/** Submit the operation's own command kind. Refusals before acceptance answer v1 errors. */
export async function submitCommand<T>(
  ctx: V1Context,
  input: CommandInput<T>,
): Promise<Submitted<T>> {
  const { effect, ledger } = input;
  const answer = await ctx.deps.control.commands.submit<T>(
    requestOf(ctx, input),
    // Told as soon as it is on record, so an effect that throws leaves it known as well.
    effect === undefined
      ? undefined
      : (receipt, check) => {
          ctx.receipted?.(receipt, ledger);
          return effect(receipt, check);
        },
  );
  if (!answer.ok) throw refusalOf(answer.refusal);
  ctx.receipted?.(answer.receipt, ledger);
  // The read models of the harness it names are brought up to date first on the next pass.
  const harness = harnessOfTarget(answer.receipt.target);
  if (harness !== undefined) nudge("overview", harness);
  return answer.replayed
    ? { receipt: answer.receipt, replayed: true }
    : {
        receipt: answer.receipt,
        replayed: false,
        ...(answer.value !== undefined ? { value: answer.value as T } : {}),
      };
}

/** A change that could not be written, or not all of it. */
export const notWritten = (message: string, receipt: CommandReceipt): V1Error =>
  new V1Error({
    status: 503,
    code: "unavailable",
    reason: "not_written",
    message,
    details: { receipt },
  });

/**
 * The refusal a repeat of a command is answered with: a refused command stays refused when it
 * is sent again, with its receipt, and one that could not be done then answers 503 again.
 * `undefined` for one that went through, that has not ended, or that was started and then
 * failed: its receipt says so, and is the answer.
 *
 * First consumers: decisions and creation sessions, and a harness's spec for what it refused.
 */
export function refusedRepeat(receipt: CommandReceipt): V1Error | undefined {
  if (receipt.state === "rejected") return refusedBefore(receipt);
  if (receipt.state !== "failed" || receipt.outcome?.code !== "unavailable") return undefined;
  return notWritten(
    "This could not be done when it was first sent. Send it again as new.",
    receipt,
  );
}

/** A repeat of a command that was refused when it was first sent, with the receipt of that. */
function refusedBefore(receipt: CommandReceipt): V1Error {
  return new V1Error({
    status: 409,
    code: "conflict",
    reason: "command_rejected",
    message: "This was refused when it was first sent, so nothing was done. Send it again as new.",
    details: { receipt },
  });
}

/** A repeat's answer: what the command made, or the refusal it was given the first time. */
export function repeatedAnswer(
  replay: Submitted<unknown>,
  extra: Readonly<Record<string, unknown>> = {},
  scrubDir?: string,
): V1BodyAnswer {
  const refused = refusedRepeat(replay.receipt);
  if (refused !== undefined) throw refused;
  return acceptedAnswer(replay, extra, scrubDir);
}

/** `commandAccepted`: the receipt, and anything the operation adds beside it. */
export function acceptedAnswer(
  submitted: Submitted<unknown>,
  extra: Readonly<Record<string, unknown>> = {},
  scrubDir?: string,
): V1BodyAnswer {
  return {
    status: TERMINAL.has(submitted.receipt.state) ? 200 : 202,
    body: { ...extra, receipt: submitted.receipt },
    ...(submitted.replayed ? { headers: { [IDEMPOTENT_REPLAYED_HEADER]: "true" } } : {}),
    ...(scrubDir !== undefined ? { scrubDir } : {}),
  };
}
