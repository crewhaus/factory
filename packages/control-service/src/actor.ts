/**
 * Who a receipt says acted. A local user linked to a principal is stored as that `prn_`;
 * an unlinked one as `local:#<keyed digest>` under the key of the ledger's own root, so no
 * record ever holds a user or host name.
 *
 * On a harness with an approver projection, the link counts only when it is read from the
 * Hangar root that projection names (`accessRoot`): the access records under any other
 * root name nobody there, and the digest stands in.
 */
import { realpathSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import {
  type LocalIdentity,
  type LocalLink,
  localActorOf,
  readLocalLink,
} from "@crewhaus/access-control";
import { STORED_LOCAL_ACTOR_RE } from "@crewhaus/control-contract";
import {
  readApproverProjection,
  readDigestKey,
  storedLocalActor,
  storedLocalActorNow,
} from "@crewhaus/control-records";
import { WORKSPACE_DIGEST_KEY_FILE } from "./ledgers";

/** This process's OS user, as access-control names a local actor. */
export function currentLocalIdentity(): LocalIdentity {
  let username = "";
  try {
    username = userInfo().username;
  } catch {
    // No passwd entry (a container's arbitrary uid): fall back to the environment.
    username = process.env["USER"] ?? process.env["USERNAME"] ?? "";
  }
  return { username, hostname: hostname() };
}

/**
 * Whether the access records under `hangarRoot` link `identity` to a principal, as harness
 * `harnessDir` counts it. The root is resolved to its real path once and the records read
 * are the ones under that path. With `harnessDir` set and an approver projection present
 * there, a link counts only when the projection's `accessRoot` is that same path.
 *
 * `none` means the records were read and show nobody is linked, or that Home was never set
 * up. `unknown` is everything that can't be told: a root that does not resolve, a snapshot
 * or projection that is there and can't be read, a projection that names another root or
 * none, records that are missing or not whole ({@link readLocalLink}). It never throws.
 *
 * First consumer: `retryActorOf`, which acts on `none`.
 */
export function localLinkOn(
  hangarRoot: string,
  harnessDir: string | undefined,
  identity: LocalIdentity,
): LocalLink {
  const unknown = { state: "unknown" } as const;
  try {
    const real = realpathSync(hangarRoot);
    const projection = harnessDir === undefined ? undefined : readApproverProjection(harnessDir);
    if (projection?.state === "unreadable") return unknown;
    if (projection?.state === "present" && projection.projection.accessRoot !== real) {
      return unknown;
    }
    const link = readLocalLink(real, localActorOf(identity));
    // A projection from this root says it was set up, so its records should be here.
    const lost = link.state === "none" && !link.setUp && projection?.state === "present";
    return lost ? unknown : link;
  } catch {
    return unknown;
  }
}

/** The principal {@link localLinkOn} finds, or `undefined` for none and for "can't be told". */
function linkedPrincipal(
  hangarRoot: string,
  harnessDir: string | undefined,
  identity: LocalIdentity,
): string | undefined {
  const link = localLinkOn(hangarRoot, harnessDir, identity);
  return link.state === "linked" ? link.principal : undefined;
}

/**
 * The stored actor for this identity under `key`, for a command on harness `harnessDir`
 * (`undefined` for Home's own workspace ledger). A Home whose access records link the
 * local user answers the linked principal, on a harness with an approver projection only
 * when those records are under the root the projection names; anything else (no link, an
 * absent or unreadable snapshot, a projection that names another root, none or cannot be
 * read) answers the digest, never an error.
 */
export async function storedActorFor(
  hangarRoot: string,
  harnessDir: string | undefined,
  identity: LocalIdentity,
  key: CryptoKey,
): Promise<string> {
  return (
    linkedPrincipal(hangarRoot, harnessDir, identity) ??
    (await storedLocalActor(key, localActorOf(identity)))
  );
}

/**
 * What {@link storedActorFor} answers for this identity on Home's own records, told at once:
 * no harness's file has a say in it. `undefined` where no member is linked and Home has no
 * key to name one with.
 *
 * First consumer: the rules for Home's assistant, which count a person's uses under this name.
 */
export function homeActorNow(hangarRoot: string, identity: LocalIdentity): string | undefined {
  return (
    linkedPrincipal(hangarRoot, undefined, identity) ??
    storedLocalActorNow(hangarRoot, localActorOf(identity), { file: WORKSPACE_DIGEST_KEY_FILE })
  );
}

/**
 * Who an idempotency claim is scoped to, for an actor {@link storedActorFor} answered for
 * `identity`: a principal as it is, and an unlinked local user by who they are on this
 * machine. It goes only into the claim name's hash, beside the caller's key, and is never
 * written; so a claim is found again under any digest key, and its fingerprint decides
 * whether the request is the same.
 *
 * First consumer: command submission, whose retry after an erasure replaced a harness's
 * digest key is then refused, never run twice.
 */
export function claimScopeActor(stored: string, identity: LocalIdentity): string {
  return STORED_LOCAL_ACTOR_RE.test(stored) ? localActorOf(identity) : stored;
}

/**
 * The stored actor {@link storedActorFor} answers for this identity on a harness, as a
 * reader finds it: under the key the harness already has, and none made. `undefined` where
 * no member is linked and there is no key yet, or it cannot be read.
 *
 * First consumer: `crewhaus inbox`, which shows a person what they hid from themselves.
 */
export async function readStoredActor(
  hangarRoot: string,
  harnessDir: string,
  identity: LocalIdentity,
): Promise<string | undefined> {
  const key = await readDigestKey(harnessDir);
  if (key.state === "present") return storedActorFor(hangarRoot, harnessDir, identity, key.hmac);
  return linkedPrincipal(hangarRoot, harnessDir, identity);
}
