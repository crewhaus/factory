/**
 * The one writer of the sign-in rows (`devices.jsonl`, `sessions.jsonl`): appended under
 * the access lock, each line sealed first, `0600`, never through a hard link. The sign-in
 * handle and a removal both write through it.
 */
import { withLedgerLock } from "@crewhaus/control-records";
import { appendContained } from "@crewhaus/tool-safety/fs";
import { readRevision, sealTornLine, writeRevision } from "./files";
import { nextEpoch } from "./mutate";
import { accessLedger, accessPaths } from "./paths";

export type SignInRowWrite = {
  readonly kind: "devices" | "sessions";
  readonly row: object;
};

export type SignInWritten =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: string;
      /** Every row is on disk; only the access revision could not be moved past them. */
      readonly landed?: true;
    };

/**
 * Append sign-in rows while the caller already holds the access lock; move the access
 * revision only when asked.
 */
export function appendSignInRowsLocked(
  hangarRoot: string,
  rows: readonly SignInRowWrite[],
  options: { readonly moveRevision: boolean; readonly now: () => number },
): SignInWritten {
  const paths = accessPaths();
  for (const { kind, row } of rows) {
    const sealed = sealTornLine(hangarRoot, paths.signIn[kind]);
    if (!sealed.ok) return { ok: false, reason: sealed.reason };
    const appended = appendContained(hangarRoot, paths.signIn[kind], `${JSON.stringify(row)}\n`, {
      mode: 0o600,
      hardLinks: "refuse",
    });
    if (!appended.ok) return { ok: false, reason: appended.reason };
  }
  if (options.moveRevision) {
    const revision = readRevision(hangarRoot);
    if (revision.state === "unreadable") {
      return { ok: false, reason: revision.reason, landed: true };
    }
    const at = options.now();
    const epoch = nextEpoch(
      { root: hangarRoot, now: options.now, harnesses: () => [], domains: new Map() },
      revision.state === "present" ? revision.value.epoch : 0,
      at,
    );
    const moved = writeRevision(hangarRoot, epoch, new Date(at).toISOString());
    if (!moved.ok) return { ...moved, landed: true };
  }
  return { ok: true };
}

/**
 * Append sign-in rows under the access lock, taken here.
 *
 * First consumers: the sign-in handle, and `settleRevocation`, which ends a removed
 * principal's devices and sessions.
 */
export async function appendSignInRows(
  hangarRoot: string,
  rows: readonly SignInRowWrite[],
  options: { readonly moveRevision: boolean; readonly now: () => number },
): Promise<SignInWritten> {
  try {
    const locked = await withLedgerLock(accessLedger(hangarRoot, "principals"), () =>
      appendSignInRowsLocked(hangarRoot, rows, options),
    );
    if ("path" in locked && locked.ok === false) return { ok: false, reason: locked.reason };
    return locked as SignInWritten;
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
