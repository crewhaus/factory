/**
 * A receipt in an answer of Home names the computer it runs on only to people who manage its
 * settings; everyone else reads "this Home's computer".
 *
 * Wherever Home puts a receipt into an answer, it goes through {@link receiptFor}.
 */
import { hostname } from "node:os";
import type { RequestAccess } from "../access";

/** What everyone else reads in its place. */
export const HOME_COMPUTER = "this Home's computer";

/**
 * The computer's name, for a caller who manages Home's settings; `undefined` for anyone else,
 * and for a request Home knows nobody behind.
 */
export function hostNameFor(access: RequestAccess | undefined): string | undefined {
  return access?.authorize("home.settings.manage").allow === true ? hostname() : undefined;
}

type Stamped = { readonly executor?: { readonly host: string } };

/** A command's receipt as this caller may read it: which computer it ran on, or only that it was Home's. */
export function receiptFor<T extends Stamped>(receipt: T, access: RequestAccess | undefined): T {
  if (receipt.executor === undefined || hostNameFor(access) !== undefined) return receipt;
  return { ...receipt, executor: { ...receipt.executor, host: HOME_COMPUTER } };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `holder` with the receipt in its own `receipt` field made this caller's; others as they are. */
function withReceiptFor(holder: unknown, access: RequestAccess | undefined): unknown {
  const receipt = isRecord(holder) ? holder["receipt"] : undefined;
  // Some answers name a receipt by its id there.
  if (!isRecord(receipt)) return holder;
  return { ...(holder as object), receipt: receiptFor(receipt as Stamped, access) };
}

/**
 * An answer's body with the receipt Home put beside it made this caller's: `receipt`, or in a
 * refusal `error.details.receipt`. The versioned API puts one nowhere else, but for the
 * operations that answer receipts themselves (`commands.get`, `commands.list`).
 */
export function bodyFor(body: unknown, access: RequestAccess | undefined): unknown {
  const error = isRecord(body) ? body["error"] : undefined;
  if (isRecord(error) && isRecord(error["details"])) {
    return {
      ...(body as object),
      error: { ...error, details: withReceiptFor(error["details"], access) },
    };
  }
  return withReceiptFor(body, access);
}
