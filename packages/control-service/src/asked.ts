/**
 * What a command was asked for, found again. A receipt holds no part of its request but a
 * keyed digest of it, so a request a store's state suggests is checked by making that digest
 * again.
 *
 * First consumers: the knowledge area's reconcilers, and Home's own observer of the changes
 * only it can see.
 */
import type { CommandReceipt } from "@crewhaus/control-contract";
import { fingerprintOf } from "./idempotency";
import { type LedgerChoice, readLedgerKey } from "./ledgers";

export type PossibleRequest = {
  readonly params?: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, unknown>>;
};

/** The first of these requests that is the one a receipt stands for. */
export async function askedRequest<T extends PossibleRequest>(
  receipt: CommandReceipt,
  at: { readonly ledger: LedgerChoice; readonly hangarRoot: string },
  requests: Iterable<T>,
): Promise<T | undefined> {
  const key = await readLedgerKey(at.ledger, at.hangarRoot);
  if (key.state !== "present") return undefined;
  // A request that named no target is recorded under its own receipt, and digested as none.
  const target = receipt.target === `home/cmd/${receipt.id}` ? "" : receipt.target;
  for (const request of requests) {
    const fingerprint = await fingerprintOf(key.hmac, {
      kind: receipt.kind,
      target,
      params: request.params ?? {},
      body: request.body,
    });
    if (fingerprint === receipt.fingerprint) return request;
  }
  return undefined;
}

/** The names a request gives a harness by: its id, or its short name. */
export function harnessNames(harness: string, slug: string | undefined): readonly string[] {
  return slug === undefined || slug === harness ? [harness] : [harness, slug];
}
