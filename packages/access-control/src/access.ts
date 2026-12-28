/**
 * The access operations: set up, invite, redeem, grant, revoke, remove, link, unlink, mint,
 * end a service's scoped tokens and sync, each over the records `<hangarRoot>/access/` holds. Every change but a
 * redemption runs through `runMutation`, so it is authorized, size-checked and recorded
 * whole under the access lock, and moves the access revision once.
 */
import { mkdirSync, statSync } from "node:fs";
import {
  GITHUB_LOGIN_RE,
  ISSUED_SECRET_RES,
  LOCAL_ACTOR_RE,
  PERMISSION_DECLS,
  type Permission,
  ROLES,
  type Role,
  isGrantScope,
  isId,
  isPermission,
  mintId,
  parseId,
  parseLinkSubject,
} from "@crewhaus/control-contract";
import {
  appendClaimLocked,
  ensureDigestKey,
  keyedDigest,
  readDigestKey,
  withLedgerLock,
} from "@crewhaus/control-records";
import {
  type AccessActor,
  type AccessTarget,
  type AuthorizeVerdict,
  CORE_PERMISSION_PREFIXES,
  type DomainChecker,
  authorize,
} from "./authorize";
import { type AccessChange, diffAccess } from "./changes";
import {
  EMPTY_SUBJECTS,
  type Subjects,
  forgetLink,
  namesOf,
  readBootstrapToken,
  readRevision,
  writeRevision,
} from "./files";
import {
  type AccessContext,
  type Change,
  type Done,
  type PlannedClaim,
  type PlannedRow,
  type Planning,
  type Refusal,
  projectAfter,
  projectionEpochFloor,
  refusal,
  runMutation,
} from "./mutate";
import { accessLedger, accessPaths, inviteEndClaim } from "./paths";
import {
  type AccessHarness,
  EMPTY_REPORT,
  type ProjectionReport,
  projectionsBehind,
} from "./projection";
import type {
  CredentialRow,
  GrantRow,
  InviteRow,
  LinkRow,
  PrincipalKind,
  PrincipalRow,
} from "./records";
import { mintIssuedSecret, prefixHintOf, sha256Hex } from "./secrets";
import { type DeviceRow, type SessionRow, foldSignIn } from "./sign-in-records";
import { type SignInRowWrite, appendSignInRows } from "./sign-in-write";
import {
  type AccessSnapshot,
  type AccessSnapshotRead,
  displayNameOf,
  hasPassed,
  isLiveGrant,
  loadAccessSnapshot,
  localPrincipalOf,
  principalOf,
} from "./snapshot";
import {
  type GrantView,
  type InviteView,
  type LinkView,
  type TokenView,
  grantView,
  inviteView,
  linkView,
  tokenView,
} from "./views";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * An invite lasts a day unless asked otherwise, and a week at most.
 *
 * First consumer: `crewhaus access invite --expires`.
 */
export const INVITE_TTL_MS = Object.freeze({ default: DAY_MS, max: 7 * DAY_MS });
/**
 * A service token lasts 180 days, and no longer.
 *
 * First consumer: `crewhaus access mint --expires`.
 */
export const SERVICE_TOKEN_TTL_MS = Object.freeze({ default: 180 * DAY_MS, max: 180 * DAY_MS });

const DISPLAY_NAME_MAX = 80;
/** The keyed-digest purpose of a link subject. A pin: stored digests join forever. */
export const LINK_SUBJECT_LABEL = "access.link.subject";
const HOME: AccessTarget = { scope: "home" };

export type { Done, Refusal } from "./mutate";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function nameKey(name: string): string {
  return name.normalize("NFC").trim().toLowerCase();
}

/**
 * A display name a person typed, or the refusal that says what is wrong with it.
 *
 * First consumers: every verb that names a member, and accepting an invite.
 */
export function checkDisplayName(raw: string): string | Refusal {
  const name = raw.normalize("NFC").trim();
  if (name === "") return refusal("invalid", "A name cannot be empty.");
  if (name.length > DISPLAY_NAME_MAX) {
    return refusal("invalid", `A name can be at most ${DISPLAY_NAME_MAX} characters.`);
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point.
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    return refusal("invalid", "A name cannot hold control characters.");
  }
  if (UNSEEN_IN_NAME_RE.test(name)) {
    return refusal(
      "invalid",
      "A name cannot hold invisible or direction-changing characters; type it with plain letters.",
    );
  }
  if (ODD_SPACE_IN_NAME_RE.test(name)) {
    return refusal("invalid", "A name holds one plain space at a time between words.");
  }
  if (nameKey(name) === "me" || parseId(name) !== null || reservedPhrasing(name)) {
    return refusal("invalid", `"${name}" is reserved; choose another name.`);
  }
  return name;
}

/**
 * Characters a name never holds, because a reader cannot see them or they change how the
 * text around them reads: bidirectional controls, format characters, default-ignorable
 * code points, and the blank letters that render as nothing (U+3164, U+115F, U+1160,
 * U+FFA0, U+2800).
 */
const UNSEEN_IN_NAME_RE =
  /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\p{Cf}\p{Default_Ignorable_Code_Point}\u3164\u115f\u1160\uffa0\u2800]/u;

/**
 * Every white space but U+0020 (each `\p{Zs}` among them), and two U+0020 in a row: on a
 * page they read as one plain space, so a name holds only that.
 */
const ODD_SPACE_IN_NAME_RE = /[^\S\u0020]|\u0020\u0020/u;

/**
 * Whether a name begins with words every surface uses to say who decided something other
 * than a person: "delegation rule" or "this harness's agreement" (either apostrophe), so a
 * person's name never reads as one of those lines. Compared as a reader sees it: compatibility
 * forms folded, every run of white space one space.
 */
function reservedPhrasing(name: string): boolean {
  const lower = name
    .normalize("NFKC")
    .replace(/[\p{Zs}\s]+/gu, " ")
    .toLowerCase()
    .replace(/\u2019/g, "'");
  return lower.startsWith("delegation rule") || lower.startsWith("this harness's agreement");
}

function isRefusal(value: unknown): value is Refusal {
  return typeof value === "object" && value !== null && (value as Refusal).ok === false;
}

/** Resolve `prn_…` or a display name to one active principal. */
function resolvePrincipal(
  snapshot: AccessSnapshot,
  ref: string,
  kind?: PrincipalKind,
): PrincipalRow | Refusal {
  if (isId("prn", ref)) {
    const row = principalOf(snapshot, ref);
    if (row === undefined || row.state !== "active") {
      return refusal("not-found", "No member or service has that id.");
    }
    if (kind !== undefined && row.kind !== kind) {
      return refusal(
        "invalid",
        kind === "member" ? "That id is a service." : "That id is a member.",
      );
    }
    return row;
  }
  const key = nameKey(ref);
  const matches = snapshot.principals.filter(
    (row) =>
      row.state === "active" &&
      (kind === undefined || row.kind === kind) &&
      nameKey(displayNameOf(snapshot, row.id) ?? "") === key,
  );
  if (matches.length === 0) return refusal("not-found", `No one here is named "${ref.trim()}".`);
  if (matches.length > 1) {
    return refusal(
      "conflict",
      `More than one member is named "${ref.trim()}": name one by its id (\`crewhaus access members --json\`).`,
    );
  }
  return matches[0] as PrincipalRow;
}

function nameInUse(snapshot: AccessSnapshot, name: string): boolean {
  const key = nameKey(name);
  return snapshot.principals.some(
    (row) => row.state === "active" && nameKey(displayNameOf(snapshot, row.id) ?? "") === key,
  );
}

function isRole(value: unknown): value is Role {
  return (ROLES as readonly unknown[]).includes(value);
}

function liveHomeOwnerGrants(snapshot: AccessSnapshot, now: number): GrantRow[] {
  return snapshot.grants.filter(
    (grant) =>
      grant.role === "owner" && grant.scope === "home" && isLiveGrant(snapshot, grant, now),
  );
}

const HOME_OWNER_REASON =
  "This is the Home's owner, who keeps their access, their sign-in link on this computer and Home's own token.";

function requireSnapshot(state: Planning): AccessSnapshot {
  if (state.snapshot === undefined) throw new Error("access-control: no snapshot to plan over");
  return state.snapshot;
}

function linkSubjectRef(key: CryptoKey, subject: string): Promise<string> {
  return keyedDigest(key, LINK_SUBJECT_LABEL, [normalizeLinkSubject(subject)]);
}

/**
 * A link subject as it is keyed: a proxy subject's header name lower-cased, because HTTP
 * header names ignore case and Home reads the header lower-cased.
 */
export function normalizeLinkSubject(subject: string): string {
  if (!subject.startsWith("proxy:")) return subject;
  const second = subject.indexOf(":", "proxy:".length);
  if (second === -1) return subject;
  return `proxy:${subject.slice("proxy:".length, second).toLowerCase()}${subject.slice(second)}`;
}

async function subjectKey(root: string, create: boolean): Promise<CryptoKey | Refusal> {
  const file = accessPaths().subjectKey;
  const read = create ? await ensureDigestKey(root, { file }) : await readDigestKey(root, { file });
  if (read.state === "present") return read.hmac;
  return refusal(
    "unreadable",
    read.state === "absent"
      ? "The link key is missing."
      : `The link key cannot be read: ${read.reason}.`,
  );
}

/** A new member or service, with its display name in the subjects file. */
function newPrincipal(
  state: Planning,
  kind: PrincipalKind,
  displayName: string,
  subjects: ReturnType<typeof namesOf>,
): PrincipalRow {
  const row: PrincipalRow = {
    id: mintId("prn"),
    kind,
    state: "active",
    at: state.at,
    by: state.by,
  };
  subjects.principals[row.id] = { displayName };
  return row;
}

/** A member named for a change: resolved, or created when `create` and the name is free. */
function memberFor(
  state: Planning,
  ref: string,
  create: boolean,
  subjects: ReturnType<typeof namesOf>,
): { row: PrincipalRow; created: boolean } | Refusal {
  const snapshot = requireSnapshot(state);
  if (create) {
    const name = checkDisplayName(ref);
    if (isRefusal(name)) return name;
    if (nameInUse(snapshot, name)) {
      return refusal(
        "conflict",
        `The name "${name}" is already in use; leave out --create to use it.`,
      );
    }
    return { row: newPrincipal(state, "member", name, subjects), created: true };
  }
  const row = resolvePrincipal(snapshot, ref);
  if (isRefusal(row)) {
    return row.code === "not-found" && !isId("prn", ref)
      ? refusal("not-found", `No one here is named "${ref.trim()}". Add --create to add them.`)
      : row;
  }
  if (row.kind === "service") {
    return refusal(
      "invalid",
      "A service holds no roles or links: give its token permissions with `crewhaus access mint`.",
    );
  }
  return { row, created: false };
}

function expiryAfter(at: number, ttlMs: number): string {
  return new Date(at + ttlMs).toISOString();
}

function checkTtl(
  ttlMs: number | undefined,
  bounds: { readonly default: number; readonly max: number },
  what: string,
): number | Refusal {
  const ttl = ttlMs ?? bounds.default;
  if (!Number.isFinite(ttl) || ttl <= 0) return refusal("invalid", `${what} must last some time.`);
  if (ttl > bounds.max) {
    return refusal("invalid", `${what} can last at most ${Math.round(bounds.max / DAY_MS)} days.`);
  }
  return ttl;
}

// ---------------------------------------------------------------------------
// Setup (the bootstrap migration)
// ---------------------------------------------------------------------------

export type SetUpInput = {
  readonly localActor: string;
  readonly now?: () => number;
  /** The owner's display name; the user part of the local actor by default. */
  readonly displayName?: string;
};

export type BootstrapOutcome =
  | "recorded"
  | "already-recorded"
  | "no-token"
  | "empty-token"
  | "unreadable";

export type SetUpResult = {
  /** The home owner. */
  readonly owner: string;
  /** The principal the local actor is linked to; `undefined` for another user of this computer. */
  readonly localPrincipal: string | undefined;
  /** What this call added. Empty when everything was already there. */
  readonly created: readonly ("owner" | "local-link" | "bootstrap")[];
  readonly bootstrap: BootstrapOutcome;
};

function defaultDisplayName(localActor: string): string {
  return localActor.slice("local:".length, localActor.lastIndexOf("@"));
}

/** Whether two local actors name the same OS user name, whatever the host. */
function sameLocalUser(a: string, b: string): boolean {
  if (!LOCAL_ACTOR_RE.test(a) || !LOCAL_ACTOR_RE.test(b)) return false;
  const userA = defaultDisplayName(a);
  const userB = defaultDisplayName(b);
  // Windows user names ignore case.
  return process.platform === "win32"
    ? userA.toLowerCase() === userB.toLowerCase()
    : userA === userB;
}

/**
 * Whether the Hangar root belongs to the OS user running this process. Where there are no
 * numeric user ids (Windows), the user name alone decides, and this answers `true`.
 */
function rootBelongsToCaller(root: string): boolean {
  const getuid = process.getuid;
  if (typeof getuid !== "function") return true;
  try {
    return statSync(root).uid === getuid.call(process);
  } catch {
    return false;
  }
}

/**
 * Make sure `<hangarRoot>/access` has an owner, idempotently and piece by piece, under the
 * access lock: the owner principal and its `owner` grant over the whole Home, a `local`
 * link from the local actor (its readable subject only in `subjects.json`), and, when
 * `<hangarRoot>/token` holds a token, its sha256 as the `bootstrap` credential. The token
 * file is only read. A piece already there is left alone; a later call adds a missing one.
 * When the owner's OS user comes back under another computer name, and the Hangar root
 * belongs to that user, the new name is linked to the owner as well; another user name
 * never is.
 *
 * First consumer: every mutating `crewhaus access` verb, before its change.
 */
export async function ensureAccessSetUp(
  hangarRoot: string,
  input: SetUpInput,
): Promise<Done<SetUpResult> | Refusal> {
  const { localActor } = input;
  if (!LOCAL_ACTOR_RE.test(localActor)) {
    return refusal("invalid", "The local identity is not a local actor.");
  }
  const displayName = checkDisplayName(input.displayName ?? defaultDisplayName(localActor));
  const ownerName = isRefusal(displayName) ? defaultDisplayName(localActor) : displayName;
  try {
    mkdirSync(hangarRoot, { recursive: true, mode: 0o700 });
  } catch (err) {
    return refusal("io-error", `Home's directory could not be created: ${(err as Error).message}`);
  }
  const ctx = contextFor(hangarRoot, { now: input.now });
  let minted: string | undefined;
  return runMutation<SetUpResult>(
    ctx,
    undefined,
    async (state) => {
      const snapshot = state.snapshot;
      const subjects = namesOf(snapshot?.subjects ?? EMPTY_SUBJECTS);
      const rows: Change<SetUpResult>["rows"][number][] = [];
      const created: SetUpResult["created"][number][] = [];
      const owner = snapshot?.owner ?? (minted as string);
      if (snapshot?.owner === undefined) {
        rows.push({
          kind: "principals",
          row: { id: owner, kind: "member", state: "active", at: state.at, by: owner },
        });
        rows.push({
          kind: "grants",
          row: {
            id: mintId("grt"),
            principal: owner,
            role: "owner",
            scope: "home",
            grantedBy: owner,
            state: "active",
            at: state.at,
            by: owner,
          },
        });
        subjects.principals[owner] = { displayName: ownerName };
        created.push("owner");
      }
      const ownerLocalLinks = (snapshot?.links ?? []).filter(
        (link) => link.principal === owner && link.provider === "local" && link.state === "active",
      );
      const ownerLinked = ownerLocalLinks.length > 0;
      // The same OS user under a new computer name (a network change can rename the host):
      // link the new name too, when the user part matches and the Home's directory is theirs.
      const renamedHost =
        ownerLinked &&
        snapshot !== undefined &&
        localPrincipalOf(snapshot, localActor) === undefined &&
        ownerLocalLinks.some((link) => {
          const linked = snapshot.subjects.links[link.id];
          return linked !== undefined && sameLocalUser(linked, localActor);
        }) &&
        rootBelongsToCaller(hangarRoot);
      if (!ownerLinked || renamedHost) {
        const key = await subjectKey(hangarRoot, true);
        if (isRefusal(key)) return key;
        const link: LinkRow = {
          id: mintId("lnk"),
          principal: owner,
          provider: "local",
          subjectRef: await linkSubjectRef(key, localActor),
          verifiedVia: "bootstrap",
          state: "active",
          at: state.at,
          by: owner,
        };
        rows.push({ kind: "links", row: link });
        subjects.links[link.id] = localActor;
        created.push("local-link");
      }
      let bootstrap: BootstrapOutcome = "already-recorded";
      const recorded = (snapshot?.tokens ?? []).some(
        (credential) => credential.kind === "bootstrap" && credential.state === "active",
      );
      if (!recorded) {
        const token = readBootstrapToken(hangarRoot);
        bootstrap =
          token.state === "present"
            ? "recorded"
            : token.state === "absent"
              ? "no-token"
              : token.state === "empty"
                ? "empty-token"
                : "unreadable";
        if (token.state === "present") {
          const credential: CredentialRow = {
            id: mintId("crd"),
            principal: owner,
            kind: "bootstrap",
            sha256: await sha256Hex(token.token),
            state: "active",
            at: state.at,
            by: owner,
          };
          rows.push({ kind: "credentials", row: credential });
          created.push("bootstrap");
        }
      }
      const localPrincipal =
        ownerLinked && !renamedHost
          ? snapshot === undefined
            ? undefined
            : localPrincipalOf(snapshot, localActor)
          : owner;
      return {
        rows,
        subjects: { v: 1, ...subjects },
        result: { owner, localPrincipal, created, bootstrap },
      };
    },
    {
      projections: false,
      setup: {
        by: (snapshot) => {
          if (snapshot?.owner !== undefined) return snapshot.owner;
          minted ??= mintId("prn");
          return minted;
        },
      },
    },
  );
}

// ---------------------------------------------------------------------------
// Invites
// ---------------------------------------------------------------------------

export type InviteInput = {
  readonly role: string;
  readonly scope: string;
  /** How long the code works: 24 hours by default, at most 7 days. */
  readonly ttlMs?: number;
};

export type InviteResult = { readonly invite: InviteView; readonly code: string };

async function createInvite(
  ctx: AccessContext,
  actor: AccessActor,
  input: InviteInput,
): Promise<Done<InviteResult> | Refusal> {
  if (!isRole(input.role)) return refusal("invalid", `"${input.role}" is not a role.`);
  if (!isGrantScope(input.scope)) return refusal("invalid", `"${input.scope}" is not a scope.`);
  const ttl = checkTtl(input.ttlMs, INVITE_TTL_MS, "An invite");
  if (isRefusal(ttl)) return ttl;
  const role = input.role;
  return runMutation<InviteResult>(
    ctx,
    actor,
    async (state) => {
      const code = mintIssuedSecret("invite");
      const row: InviteRow = {
        id: mintId("inv"),
        role,
        scope: input.scope,
        sha256: await sha256Hex(code),
        expiresAt: expiryAfter(state.now, ttl),
        createdBy: state.by,
        state: "open",
        at: state.at,
        by: state.by,
      };
      return {
        rows: [{ kind: "invites", row }],
        result: { invite: inviteView(row, state.now), code },
      };
    },
    { projections: false },
  );
}

export type RedeemRefusalCode =
  | "unknown"
  | "expired"
  | "revoked"
  | "consumed"
  | "unreadable"
  | "io-error";

export type RedeemAnswer =
  | { readonly ok: true; readonly invite: InviteView; readonly epoch: number }
  | {
      readonly ok: false;
      readonly code: RedeemRefusalCode;
      readonly reason: string;
      /** Set when the invite was spent before the refusal: it cannot be used again. */
      readonly spent?: true;
    };

export type RedeemOptions = {
  readonly now?: () => number;
  /** The principal the code is redeemed for, when the caller has minted one. */
  readonly principal?: string;
};

const REDEEM_REASONS: Readonly<Record<RedeemRefusalCode, string>> = Object.freeze({
  unknown: "That invite code is not one this Home issued.",
  expired: "That invite has expired. Ask for a new one.",
  revoked: "That invite was withdrawn. Ask for a new one.",
  consumed: "That invite has already been used.",
  unreadable: "The access records cannot be read.",
  "io-error": "The invite could not be redeemed.",
});

/** A redeem that did not spend for this caller. */
export type RedeemRefused = Extract<RedeemAnswer, { readonly ok: false }>;

function redeemRefusal(code: RedeemRefusalCode, detail?: string): RedeemRefused {
  return {
    ok: false,
    code,
    reason: detail === undefined ? REDEEM_REASONS[code] : `${REDEEM_REASONS[code]} ${detail}`,
  };
}

/**
 * Spend an invite code once. It is looked up by its digest; an unknown, expired, revoked
 * or used code is refused. The claim on the invite's end decides: only the caller answered
 * `ok: true` may act on it. It creates no member and issues nothing; accepting an invite
 * (a member, a grant, a device, a session) is the caller's.
 *
 * The access lock is taken once, for the claim and the revision it moves. A lock that
 * cannot be taken in time is met before anything is claimed: the answer is `io-error`, and
 * the same code can be tried again.
 *
 * First consumer: a caller that spends a code without joining. The sign-in handle's
 * `acceptInvite` spends through {@link redeemInviteLocked}, under the one lock it holds
 * for the whole join.
 */
export async function redeemInvite(
  hangarRoot: string,
  code: string,
  options: RedeemOptions = {},
): Promise<RedeemAnswer> {
  const early = redeemPrecheck(hangarRoot, code, options);
  if (early !== undefined) return early;
  try {
    const locked = await withLedgerLock(accessLedger(hangarRoot, "invites"), () =>
      redeemInviteLocked(hangarRoot, code, options),
    );
    return "path" in locked ? redeemRefusal("io-error", locked.reason) : locked;
  } catch {
    return redeemRefusal("io-error", "The access records are busy; nothing was spent.");
  }
}

/**
 * What can be refused before the access lock is taken, so a refused code creates nothing:
 * the lock lives inside `access/`. `undefined` when the code may be tried under the lock.
 */
export function redeemPrecheck(
  hangarRoot: string,
  code: string,
  options: RedeemOptions = {},
): RedeemRefused | undefined {
  const shape = codeRefusal(code, options);
  if (shape !== undefined) return shape;
  const read = loadAccessSnapshot(hangarRoot);
  if (read.state === "unreadable") return redeemRefusal("unreadable");
  if (read.state === "absent") return redeemRefusal("unknown");
  return undefined;
}

function codeRefusal(code: string, options: RedeemOptions): RedeemRefused | undefined {
  if (typeof code !== "string" || !ISSUED_SECRET_RES.invite.test(code))
    return redeemRefusal("unknown");
  if (options.principal !== undefined && !isId("prn", options.principal)) {
    return redeemRefusal("unknown");
  }
  return undefined;
}

/**
 * {@link redeemInvite} for a caller that already holds the access lock (any access ledger's
 * lock: they share one). Every check runs on the records as they are under that lock; the
 * claim decides; the revision moves under the same hold. A refusal after the claim was won
 * carries `spent: true`. Calling it without the lock is a caller's bug: nothing here takes it.
 *
 * First consumer: the sign-in handle's `acceptInvite`, which writes the member, the grant
 * and the session under the same hold.
 */
export async function redeemInviteLocked(
  hangarRoot: string,
  code: string,
  options: RedeemOptions = {},
): Promise<RedeemAnswer> {
  const shape = codeRefusal(code, options);
  if (shape !== undefined) return shape;
  const now = (options.now ?? Date.now)();
  const read = loadAccessSnapshot(hangarRoot);
  if (read.state === "unreadable") return redeemRefusal("unreadable");
  if (read.state === "absent") return redeemRefusal("unknown");
  const digest = await sha256Hex(code);
  const invite = read.snapshot.invites.find((row) => row.sha256 === digest);
  if (invite === undefined) return redeemRefusal("unknown");
  if (invite.state === "consumed") return redeemRefusal("consumed");
  if (invite.state === "revoked") return redeemRefusal("revoked");
  if (hasPassed(invite.expiresAt, now)) return redeemRefusal("expired");
  // An invite is only as good as its creator's authority to manage access, now.
  if (!mayManageAccess(read.snapshot, invite.createdBy, now)) return redeemRefusal("revoked");
  const at = new Date(now).toISOString();
  const by = options.principal ?? "sys:executor";
  const row: InviteRow = {
    ...invite,
    state: "consumed",
    consumedAt: at,
    at,
    by,
    ...(options.principal !== undefined ? { principal: options.principal } : {}),
  };
  const claimed = await appendClaimLocked(accessLedger(hangarRoot, "invites"), {
    claim: inviteEndClaim(invite.id),
    record: row,
  });
  if (!claimed.ok) return redeemRefusal("io-error", claimed.reason);
  if (!claimed.won) {
    return redeemRefusal(claimed.winner.record["state"] === "revoked" ? "revoked" : "consumed");
  }
  // From here the invite is spent: a refusal says so.
  const spent = (reason: string): RedeemRefused => ({
    ok: false,
    code: "io-error",
    reason: `${REDEEM_REASONS["io-error"]} ${reason}`,
    spent: true,
  });
  const revision = readRevision(hangarRoot);
  if (revision.state === "unreadable") return spent(revision.reason);
  const epoch = (revision.state === "present" ? revision.value.epoch : 0) + 1;
  const written = writeRevision(hangarRoot, epoch, at);
  if (!written.ok) return spent(written.reason);
  return { ok: true, invite: inviteView(row, now), epoch };
}

// ---------------------------------------------------------------------------
// Grants
// ---------------------------------------------------------------------------

export type GrantInput = {
  /** `prn_…` or a display name. */
  readonly member: string;
  /** Make a member with this display name and no credential. */
  readonly create?: boolean;
  readonly role: string;
  readonly scope: string;
  readonly expiresAt?: string;
};

export type GrantResult = {
  readonly grant: GrantView;
  readonly principal: string;
  readonly displayName?: string;
  readonly createdMember: boolean;
};

/**
 * Only a viewer grant can carry an end time: who may approve is copied into each harness,
 * and that copy names no end time, so a role that may approve is given without one.
 */
const EXPIRING_ROLE_REASON =
  "Only the viewer role can be given with an end date. Give this role without --expires, and revoke it when it should end.";

async function grantRole(
  ctx: AccessContext,
  actor: AccessActor,
  input: GrantInput,
): Promise<Done<GrantResult> | Refusal> {
  if (!isRole(input.role)) return refusal("invalid", `"${input.role}" is not a role.`);
  if (!isGrantScope(input.scope)) return refusal("invalid", `"${input.scope}" is not a scope.`);
  const role = input.role;
  if (input.expiresAt !== undefined && Number.isNaN(Date.parse(input.expiresAt))) {
    return refusal("invalid", "The expiry is not a time.");
  }
  if (input.expiresAt !== undefined && role !== "viewer") {
    return refusal("invalid", EXPIRING_ROLE_REASON);
  }
  return runMutation<GrantResult>(
    ctx,
    actor,
    (state) => {
      const snapshot = requireSnapshot(state);
      if (input.expiresAt !== undefined && hasPassed(input.expiresAt, state.now)) {
        return refusal("invalid", "The expiry has already passed.");
      }
      const subjects = namesOf(snapshot.subjects);
      const member = memberFor(state, input.member, input.create === true, subjects);
      if (isRefusal(member)) return member;
      const row: GrantRow = {
        id: mintId("grt"),
        principal: member.row.id,
        role,
        scope: input.scope,
        grantedBy: state.by,
        ...(input.expiresAt !== undefined
          ? { expiresAt: new Date(input.expiresAt).toISOString() }
          : {}),
        state: "active",
        at: state.at,
        by: state.by,
      };
      const rows: Change<GrantResult>["rows"][number][] = [];
      if (member.created) rows.push({ kind: "principals", row: member.row });
      rows.push({ kind: "grants", row });
      const displayName = subjects.principals[member.row.id]?.displayName;
      return {
        rows,
        ...(member.created ? { subjects: { v: 1, ...subjects } } : {}),
        result: {
          grant: {
            id: row.id,
            principal: row.principal,
            role: row.role,
            scope: row.scope,
            grantedBy: row.grantedBy,
            at: row.at,
            ...(row.expiresAt !== undefined ? { expiresAt: row.expiresAt } : {}),
            state: "active",
            live: true,
          },
          principal: member.row.id,
          ...(displayName !== undefined ? { displayName } : {}),
          createdMember: member.created,
        },
      };
    },
    { projections: true },
  );
}

// ---------------------------------------------------------------------------
// Revocation and removal
// ---------------------------------------------------------------------------

function ended<T extends { state: string }>(row: T, state: Planning): T & { revokedAt: string } {
  return { ...row, state: "revoked", revokedAt: state.at, at: state.at, by: state.by };
}

function mayManageAccess(
  snapshot: AccessSnapshot,
  principal: string,
  now: number,
  domains?: ReadonlyMap<string, DomainChecker>,
): boolean {
  return (
    authorize(snapshot, { principal }, "home.access.manage", HOME, {
      now,
      ...(domains !== undefined ? { domains } : {}),
    }).allow === true
  );
}

/**
 * The open invites a principal created, each ended through the claim a redemption also
 * publishes, so ending one cannot race spending it. One already spent or withdrawn is
 * left out of the change, not a reason to refuse it.
 */
function openInvitesBy(snapshot: AccessSnapshot, creator: string, state: Planning): PlannedClaim[] {
  return snapshot.invites
    .filter((invite) => invite.createdBy === creator && invite.state === "open")
    .map((invite) => ({
      kind: "invites" as const,
      claim: inviteEndClaim(invite.id),
      row: ended(invite, state),
      taken: "skip" as const,
    }));
}

/** What a revocation names: a grant, invite or token by id, or a whole member or service. */
export type RevocationTarget =
  /** `grt_…`, `inv_…` or `crd_…`. */
  | { readonly id: string }
  /** `prn_…` or a display name: a member, or a service. */
  | { readonly member: string }
  /** `prn_…` or a display name, which must name a service. */
  | { readonly service: string };

/** What one revocation did: the revoke's or the removal's own answer. */
export type RevocationResult =
  | { readonly kind: "revoke"; readonly revoked: RevokeResult }
  | { readonly kind: "remove"; readonly removed: RemoveResult };

/** A revocation as planned: the change, and the records it would leave. */
export type PlannedRevocation = {
  readonly change: Change<RevocationResult>;
  /** The snapshot the change produces once it lands: what a preview reads. */
  readonly after: AccessSnapshot;
};

const SNAPSHOT_FIELD: Readonly<Record<string, keyof AccessSnapshot>> = {
  principals: "principals",
  grants: "grants",
  credentials: "tokens",
  invites: "invites",
  links: "links",
  governed: "governed",
};

/** The snapshot `rows` leave: each row replaces its object by id. Pure. */
function snapshotWith(
  snapshot: AccessSnapshot,
  rows: readonly PlannedRow[],
  subjects: Subjects | undefined,
): AccessSnapshot {
  const out: Record<string, unknown> = { ...snapshot };
  for (const { kind, row } of rows) {
    const field = SNAPSHOT_FIELD[kind];
    if (field === undefined) continue;
    const list = (out[field] as readonly { id: string }[]).filter(
      (other) => other.id !== row["id"],
    );
    out[field] = [...list, row];
  }
  if (subjects !== undefined) out["subjects"] = subjects;
  return out as AccessSnapshot;
}

/**
 * Plan one revocation over a snapshot, writing nothing: a grant, an invite or a token by
 * id, or a member or a service with everything it holds. Removing a service also ends
 * every scoped token it minted: its scoped-token epoch moves up by one in the same
 * principals row that removes it, planned against the row as it was before. A refusal
 * from any planner is the whole change's refusal.
 *
 * First consumers: {@link settleRevocation}, and control-service's revocation preview,
 * which reads `after`.
 */
export function planRevocation(
  snapshot: AccessSnapshot,
  target: RevocationTarget,
  state: Planning,
  options: { readonly domains?: ReadonlyMap<string, DomainChecker> } = {},
): PlannedRevocation | Refusal {
  const planned =
    "id" in target
      ? planRevokeById(snapshot, target.id, state, options.domains)
      : planRemoval(snapshot, "member" in target ? target.member : target.service, state, {
          service: "service" in target,
        });
  if (isRefusal(planned)) return planned;
  return {
    change: planned,
    after: snapshotWith(snapshot, rowsOfChange(planned), planned.subjects),
  };
}

function rowsOfChange(change: Change<unknown>): PlannedRow[] {
  return [...(change.claims ?? []), ...change.rows];
}

function planRevokeById(
  snapshot: AccessSnapshot,
  id: string,
  state: Planning,
  domains: ReadonlyMap<string, DomainChecker> | undefined,
): Change<RevocationResult> | Refusal {
  const kind = parseId(id)?.prefix;
  if (kind !== "grt" && kind !== "inv" && kind !== "crd") {
    return refusal(
      "invalid",
      "Revoke takes a grant (grt_…), an invite (inv_…) or a token (crd_…).",
    );
  }
  if (kind === "grt") {
    const grant = snapshot.grants.find((row) => row.id === id);
    if (grant === undefined) return refusal("not-found", "No grant has that id.");
    if (grant.state !== "active") return refusal("ended", "That grant is already revoked.");
    const live = isLiveGrant(snapshot, grant, state.now);
    if (live && grant.role === "owner" && grant.scope === "home") {
      if (liveHomeOwnerGrants(snapshot, state.now).filter((row) => row.id !== id).length === 0) {
        return refusal(
          "lockout",
          "This is the last owner of this Home: revoking it would lock everyone out.",
        );
      }
    }
    if (grant.id === snapshot.ownerGrant) return refusal("home-owner", HOME_OWNER_REASON);
    const row = ended(grant, state);
    // An invite works only while whoever created it may still manage access.
    const after: AccessSnapshot = {
      ...snapshot,
      grants: snapshot.grants.map((other) => (other.id === id ? row : other)),
    };
    const invites = mayManageAccess(snapshot, grant.principal, state.now, domains)
      ? mayManageAccess(after, grant.principal, state.now, domains)
        ? []
        : openInvitesBy(snapshot, grant.principal, state)
      : [];
    return {
      rows: [{ kind: "grants", row }],
      claims: invites,
      result: {
        kind: "revoke",
        revoked: { kind: "grant", grant: grantView(snapshot, row, state.now) },
      },
    };
  }
  if (kind === "inv") {
    const invite = snapshot.invites.find((row) => row.id === id);
    if (invite === undefined) return refusal("not-found", "No invite has that id.");
    if (invite.state === "consumed") return refusal("ended", "That invite has already been used.");
    if (invite.state === "revoked") return refusal("ended", "That invite is already withdrawn.");
    const row = ended(invite, state);
    return {
      rows: [],
      claims: [
        {
          kind: "invites",
          claim: inviteEndClaim(id),
          row,
          taken: refusal("ended", "That invite has already been used or withdrawn."),
        },
      ],
      result: { kind: "revoke", revoked: { kind: "invite", invite: inviteView(row, state.now) } },
    };
  }
  const credential = snapshot.tokens.find((row) => row.id === id);
  if (credential === undefined) return refusal("not-found", "No token has that id.");
  if (credential.kind === "bootstrap") {
    return refusal("home-owner", "Home's own sign-in token cannot be revoked here.");
  }
  if (credential.state !== "active") return refusal("ended", "That token is already revoked.");
  const row = ended(credential, state);
  return {
    rows: [{ kind: "credentials", row }],
    result: {
      kind: "revoke",
      revoked: { kind: "token", token: tokenView(snapshot, row, state.now) },
    },
  };
}

function planRemoval(
  snapshot: AccessSnapshot,
  member: string,
  state: Planning,
  options: { readonly service: boolean },
): Change<RevocationResult> | Refusal {
  const target = resolvePrincipal(snapshot, member);
  if (isRefusal(target)) return target;
  if (target.id === snapshot.owner) return refusal("home-owner", HOME_OWNER_REASON);
  const grants = snapshot.grants.filter(
    (row) => row.principal === target.id && row.state === "active",
  );
  const remaining = liveHomeOwnerGrants(snapshot, state.now).filter(
    (row) => row.principal !== target.id,
  );
  if (remaining.length === 0) {
    return refusal(
      "lockout",
      "This is the last owner of this Home: removing them would lock everyone out.",
    );
  }
  // A service's scoped tokens end with it: the epoch moves in the row that removes it,
  // planned against the row as it stands now, before the removal.
  let principalRow: Record<string, unknown> = { ...target, at: state.at, by: state.by };
  if (options.service || target.kind === "service") {
    const bumped = scopedEpochBumpRow(target, state);
    if (isRefusal(bumped)) return bumped;
    principalRow = { ...bumped.row };
  }
  const credentials = snapshot.tokens.filter(
    (row) => row.principal === target.id && row.state === "active",
  );
  const links = snapshot.links.filter((row) => row.principal === target.id);
  const invites = openInvitesBy(snapshot, target.id, state);
  const subjects = namesOf(snapshot.subjects);
  delete subjects.principals[target.id];
  for (const link of links) forgetLink(subjects, link.id);
  const rows: PlannedRow[] = [
    ...grants.map((row) => ({ kind: "grants" as const, row: ended(row, state) })),
    ...credentials.map((row) => ({ kind: "credentials" as const, row: ended(row, state) })),
    ...links
      .filter((row) => row.state === "active")
      .map((row) => ({ kind: "links" as const, row: ended(row, state) })),
    { kind: "principals", row: { ...principalRow, state: "removed" } },
  ];
  return {
    rows,
    claims: invites,
    subjects: { v: 1, ...subjects },
    result: {
      kind: "remove",
      removed: {
        principal: target.id,
        revoked: {
          grants: grants.length,
          tokens: credentials.length,
          links: links.filter((row) => row.state === "active").length,
          invites: invites.length,
          devices: 0,
          sessions: 0,
        },
      },
    },
  };
}

export type RevokeResult =
  | { readonly kind: "grant"; readonly grant: GrantView }
  | { readonly kind: "invite"; readonly invite: InviteView }
  | { readonly kind: "token"; readonly token: TokenView };

export type RemoveResult = {
  readonly principal: string;
  readonly revoked: {
    readonly grants: number;
    readonly tokens: number;
    readonly links: number;
    /** Open invites they created, withdrawn with them. */
    readonly invites: number;
    /** Browsers signed in as them, each signed out. */
    readonly devices: number;
    /** Sessions of theirs that were still live, each ended (a tab-only one among them). */
    readonly sessions: number;
  };
  /**
   * `unavailable` when the access change landed but their devices and sessions could not be
   * recorded as ended. Their sessions are refused all the same: a session speaks only for
   * an active member.
   */
  readonly signIn?: "unavailable";
};

/** What one revocation answers: its change's answer, every change it made, and the access revision after. */
export type Settled<T> = Done<T> & {
  readonly changes: readonly AccessChange[];
  /** The access revision once the change landed. */
  readonly rev: number;
};

/**
 * The one mutation every revocation runs: a grant, invite or token by id, or a member or
 * service with everything it holds, planned by {@link planRevocation} inside one
 * `runMutation`, so the access rows, a service's scoped-token epoch and the revision land
 * together under the access lock. Removing a principal then signs out each of its
 * browsers and ends each of its sessions, tab-only ones included (`member-removed`), in a
 * second hold of the same lock; the answer says when that could not be recorded.
 *
 * First consumers: the handle's `revoke` and `removeMember`, and Home's member removal.
 */
export async function settleRevocation(
  ctx: AccessContext,
  actor: AccessActor,
  target: RevocationTarget,
): Promise<Settled<RevocationResult> | Refusal> {
  let before: AccessSnapshot | undefined;
  let after: AccessSnapshot | undefined;
  const done = await runMutation<RevocationResult>(
    ctx,
    actor,
    (state) => {
      const snapshot = requireSnapshot(state);
      const planned = planRevocation(snapshot, target, state, { domains: ctx.domains });
      if (isRefusal(planned)) return planned;
      before = snapshot;
      after = planned.after;
      return planned.change;
    },
    { projections: !("id" in target && parseId(target.id)?.prefix === "inv") },
  );
  if (!done.ok) return done;
  const changes: AccessChange[] =
    before !== undefined && after !== undefined ? [...diffAccess(before, after)] : [];
  if (done.result.kind !== "remove") return { ...done, changes, rev: done.epoch };
  const ended = await endSignIns(ctx, done.result.removed.principal, actor.principal);
  for (const device of ended.devices) {
    changes.push({ kind: "device.revoked", device, principal: done.result.removed.principal });
  }
  const removed: RemoveResult = {
    ...done.result.removed,
    revoked: {
      ...done.result.removed.revoked,
      devices: ended.devices.length,
      sessions: ended.sessions,
    },
    ...(ended.ok ? {} : { signIn: "unavailable" as const }),
  };
  return { ...done, result: { kind: "remove", removed }, changes, rev: done.epoch };
}

/** Sign out each active browser of a removed principal and end each of its live sessions. */
async function endSignIns(
  ctx: AccessContext,
  principal: string,
  by: string,
): Promise<{
  readonly ok: boolean;
  readonly devices: readonly string[];
  readonly sessions: number;
}> {
  const fold = foldSignIn(ctx.root);
  if (!fold.ok) return { ok: false, devices: [], sessions: 0 };
  const at = new Date(ctx.now()).toISOString();
  const devices = [...fold.devices.values()].filter(
    (row) => row.principal === principal && row.state === "active",
  );
  const sessions = [...fold.sessions.values()].filter(
    (row) => row.principal === principal && row.state === "active",
  );
  if (devices.length === 0 && sessions.length === 0) return { ok: true, devices: [], sessions: 0 };
  const rows: SignInRowWrite[] = [
    ...devices.map((row) => ({
      kind: "devices" as const,
      row: { ...row, state: "revoked", revokedAt: at, at, by } satisfies DeviceRow,
    })),
    ...sessions.map((row) => ({
      kind: "sessions" as const,
      row: {
        ...row,
        state: "ended",
        endedAt: at,
        reason: "member-removed",
        at,
        by,
      } satisfies SessionRow,
    })),
  ];
  const written = await appendSignInRows(ctx.root, rows, { moveRevision: false, now: ctx.now });
  return written.ok
    ? { ok: true, devices: devices.map((row) => row.id), sessions: sessions.length }
    : { ok: false, devices: [], sessions: 0 };
}

async function revokeById(
  ctx: AccessContext,
  actor: AccessActor,
  id: string,
): Promise<Settled<RevokeResult> | Refusal> {
  const done = await settleRevocation(ctx, actor, { id });
  if (!done.ok) return done;
  if (done.result.kind !== "revoke") throw new Error("access-control: a revoke removed someone");
  return { ...done, result: done.result.revoked };
}

async function removeMember(
  ctx: AccessContext,
  actor: AccessActor,
  member: string,
): Promise<Settled<RemoveResult> | Refusal> {
  const done = await settleRevocation(ctx, actor, { member });
  if (!done.ok) return done;
  if (done.result.kind !== "remove") throw new Error("access-control: a removal revoked one row");
  return { ...done, result: done.result.removed };
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

export type LinkInput = {
  /**
   * `slack:<team>:<user>`, `github:<numeric id>` (`github:<host>:<numeric id>` on another
   * server than github.com) or `proxy:<header>:<value>`.
   */
  readonly subject: string;
  /** `prn_…` or a display name. */
  readonly member: string;
  readonly create?: boolean;
};

export type LinkResult = {
  readonly link: LinkView;
  readonly principal: string;
  readonly displayName?: string;
  readonly createdMember: boolean;
};

/** What GitHub itself said of the account a person signed in to. */
export type SelfVerified = {
  readonly verifiedVia: "github";
  /** The account's name there. One that is no GitHub login is not kept. */
  readonly login?: string;
};

async function linkSubject(
  ctx: AccessContext,
  actor: AccessActor,
  input: LinkInput,
  self?: SelfVerified,
): Promise<Done<LinkResult> | Refusal> {
  const provider = parseLinkSubject(input.subject);
  if (self !== undefined && provider !== "github") {
    return refusal("invalid", "A self-link GitHub verified is github:<numeric id>.");
  }
  if (provider === null || provider === "local") {
    return refusal(
      "invalid",
      "A link is slack:<team>:<user>, github:<numeric id> or proxy:<header>:<value>.",
    );
  }
  return runMutation<LinkResult>(
    ctx,
    actor,
    async (state) => {
      const snapshot = requireSnapshot(state);
      const key = await subjectKey(ctx.root, true);
      if (isRefusal(key)) return key;
      const subjectRef = await linkSubjectRef(key, input.subject);
      const holder = snapshot.links.find(
        (row) => row.state === "active" && row.subjectRef === subjectRef,
      );
      if (holder !== undefined) {
        const name = displayNameOf(snapshot, holder.principal) ?? holder.principal;
        return refusal(
          "conflict",
          `${input.subject} is already linked to ${name}.`,
          self === undefined
            ? {}
            : { holder: holder.principal === actor.principal ? "self" : "other" },
        );
      }
      const subjects = namesOf(snapshot.subjects);
      const member = memberFor(
        state,
        self !== undefined ? actor.principal : input.member,
        self === undefined && input.create === true,
        subjects,
      );
      if (isRefusal(member)) return member;
      const row: LinkRow = {
        id: mintId("lnk"),
        principal: member.row.id,
        provider,
        subjectRef,
        verifiedVia: self?.verifiedVia ?? "owner",
        state: "active",
        at: state.at,
        by: state.by,
      };
      subjects.links[row.id] = normalizeLinkSubject(input.subject);
      if (self?.login !== undefined && GITHUB_LOGIN_RE.test(self.login)) {
        subjects.logins[row.id] = self.login;
      }
      const rows: Change<LinkResult>["rows"][number][] = [];
      if (member.created) rows.push({ kind: "principals", row: member.row });
      rows.push({ kind: "links", row });
      const displayName = subjects.principals[member.row.id]?.displayName;
      return {
        rows,
        subjects: { v: 1, ...subjects },
        result: {
          link: linkView(row),
          principal: member.row.id,
          ...(displayName !== undefined ? { displayName } : {}),
          createdMember: member.created,
        },
      };
    },
    { projections: true, ...(self !== undefined ? { own: true as const } : {}) },
  );
}

async function unlinkSubject(
  ctx: AccessContext,
  actor: AccessActor,
  ref: string,
): Promise<Done<{ readonly link: LinkView }> | Refusal> {
  const byId = isId("lnk", ref);
  const provider = byId ? undefined : parseLinkSubject(ref);
  if (!byId && provider === null) {
    return refusal(
      "invalid",
      "Unlink takes a link id (lnk_…) or a linked identity such as slack:T0:U0.",
    );
  }
  return runMutation<{ readonly link: LinkView }>(
    ctx,
    actor,
    async (state) => {
      const snapshot = requireSnapshot(state);
      let link: LinkRow | undefined;
      if (byId) {
        link = snapshot.links.find((row) => row.id === ref);
      } else {
        const key = await subjectKey(ctx.root, false);
        if (isRefusal(key)) return refusal("not-found", "Nothing is linked to that identity.");
        const subjectRef = await linkSubjectRef(key, ref);
        link = snapshot.links.find(
          (row) => row.state === "active" && row.subjectRef === subjectRef,
        );
      }
      if (link === undefined) return refusal("not-found", "Nothing is linked to that identity.");
      if (link.state !== "active") return refusal("ended", "That link is already removed.");
      if (link.provider === "local") return refusal("home-owner", HOME_OWNER_REASON);
      const subjects = namesOf(snapshot.subjects);
      forgetLink(subjects, link.id);
      const row = ended(link, state);
      return {
        rows: [{ kind: "links", row }],
        subjects: { v: 1, ...subjects },
        result: { link: linkView(row) },
      };
    },
    { projections: true },
  );
}

// ---------------------------------------------------------------------------
// Service tokens
// ---------------------------------------------------------------------------

export type MintInput = {
  /** The service's display name; a new name makes a new service. */
  readonly service: string;
  readonly permissions: readonly string[];
  /** `hrn_…` ids. With none, the token holds no harness permission. */
  readonly harnesses: readonly string[];
  readonly contentRead?: boolean;
  readonly subjectAssert?: boolean;
  /** 180 days by default, and no longer. */
  readonly ttlMs?: number;
};

export type MintResult = {
  readonly token: TokenView;
  /** The secret, shown once. Only its sha256 is kept. */
  readonly secret: string;
  readonly principal: string;
  readonly createdService: boolean;
};

function checkPermissions(permissions: readonly string[]): Permission[] | Refusal {
  const out = new Set<Permission>();
  for (const permission of permissions) {
    if (!isPermission(permission))
      return refusal("invalid", `"${permission}" is not a permission.`);
    if (PERMISSION_DECLS[permission].service === "never") {
      return refusal("invalid", `A service can never hold ${permission}.`);
    }
    if (permission === "h.read.content") {
      return refusal(
        "invalid",
        "Reading content is its own choice: set contentRead instead of listing h.read.content.",
      );
    }
    if (permission === "h.subject.assert") {
      return refusal(
        "invalid",
        "Naming a run's subject is its own choice: set subjectAssert instead of listing h.subject.assert.",
      );
    }
    out.add(permission);
  }
  return [...out].sort();
}

async function mintServiceToken(
  ctx: AccessContext,
  actor: AccessActor,
  input: MintInput,
): Promise<Done<MintResult> | Refusal> {
  const name = checkDisplayName(input.service);
  if (isRefusal(name)) return name;
  const permissions = checkPermissions(input.permissions);
  if (isRefusal(permissions)) return permissions;
  for (const harness of input.harnesses) {
    if (!isId("hrn", harness)) return refusal("invalid", `"${harness}" is not a harness id.`);
  }
  const harnesses = [...new Set(input.harnesses)].sort();
  const ttl = checkTtl(input.ttlMs, SERVICE_TOKEN_TTL_MS, "A service token");
  if (isRefusal(ttl)) return ttl;
  return runMutation<MintResult>(
    ctx,
    actor,
    async (state) => {
      const snapshot = requireSnapshot(state);
      const subjects = namesOf(snapshot.subjects);
      let principal: PrincipalRow;
      let created = false;
      const existing = resolvePrincipal(snapshot, name, "service");
      if (!isRefusal(existing)) {
        principal = existing;
      } else if (existing.code === "not-found") {
        if (nameInUse(snapshot, name)) {
          return refusal("conflict", `"${name}" is a member, not a service; choose another name.`);
        }
        principal = newPrincipal(state, "service", name, subjects);
        created = true;
      } else {
        return existing;
      }
      const secret = mintIssuedSecret("service");
      const row: CredentialRow = {
        id: mintId("crd"),
        principal: principal.id,
        kind: "service",
        sha256: await sha256Hex(secret),
        prefixHint: prefixHintOf(secret),
        ...(permissions.length > 0 ? { permissions } : {}),
        ...(harnesses.length > 0 ? { harnesses } : {}),
        ...(input.contentRead === true ? { contentRead: true as const } : {}),
        ...(input.subjectAssert === true ? { subjectAssert: true as const } : {}),
        expiresAt: expiryAfter(state.now, ttl),
        state: "active",
        at: state.at,
        by: state.by,
      };
      const rows: Change<MintResult>["rows"][number][] = [];
      if (created) rows.push({ kind: "principals", row: principal });
      rows.push({ kind: "credentials", row });
      const view = tokenView(snapshot, row, state.now);
      return {
        rows,
        ...(created ? { subjects: { v: 1, ...subjects } } : {}),
        result: {
          token: { ...view, displayName: name, live: true },
          secret,
          principal: principal.id,
          createdService: created,
        },
      };
    },
    { projections: true },
  );
}

// ---------------------------------------------------------------------------
// Scoped-token epoch
// ---------------------------------------------------------------------------

export type ScopedEpochResult = {
  readonly principal: string;
  /** The service's scoped-token epoch after the bump. */
  readonly scopedEpoch: number;
};

/**
 * The one principals row that moves a service's scoped-token epoch up by one: every scoped
 * token it minted before stops verifying, and its own tokens stay live. A planner, so a
 * change that already holds the access lock can make it part of its own rows. It plans a
 * row only for an active service: a member is refused `invalid`, and a removed service
 * `ended`.
 *
 * First consumer: {@link bumpScopedEpoch}.
 */
export function scopedEpochBumpRow(row: PrincipalRow, state: Planning): PlannedRow | Refusal {
  if (row.kind !== "service") return refusal("invalid", "Only a service mints scoped tokens.");
  if (row.state !== "active") return refusal("ended", "That service was removed.");
  const next: PrincipalRow = {
    ...row,
    scopedEpoch: (row.scopedEpoch ?? 0) + 1,
    at: state.at,
    by: state.by,
  };
  return { kind: "principals", row: next };
}

/**
 * End every scoped token a service minted, under the access lock: its scoped-token epoch
 * moves up by one. The service's own tokens and grants are untouched. Refused: an id that
 * is not a `prn_…`, an unknown principal, a member, a removed service, and an actor without
 * `home.access.manage`.
 */
async function bumpScopedEpoch(
  ctx: AccessContext,
  actor: AccessActor,
  service: string,
): Promise<Done<ScopedEpochResult> | Refusal> {
  if (!isId("prn", service)) return refusal("invalid", `"${service}" is not a principal id.`);
  return runMutation<ScopedEpochResult>(
    ctx,
    actor,
    (state) => {
      const snapshot = requireSnapshot(state);
      const target = principalOf(snapshot, service);
      if (target === undefined) return refusal("not-found", "No member or service has that id.");
      const planned = scopedEpochBumpRow(target, state);
      if ("ok" in planned) return planned;
      return {
        rows: [planned],
        result: {
          principal: target.id,
          scopedEpoch: (planned.row as PrincipalRow).scopedEpoch ?? 0,
        },
      };
    },
    // Who may decide on a harness does not move.
    { projections: false },
  );
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

export type SyncResult = ProjectionReport & { readonly setUp: boolean };

/**
 * Bring every governed harness's projection to the records and registry as they are now,
 * under the access lock: a file that is absent, unreadable or different in content is
 * rewritten, and a current one is left alone whatever its epoch. When a file is ahead of
 * the revision, the revision first moves above it. Over a Home nobody else has access to,
 * it does nothing and creates nothing.
 *
 * First consumer: `crewhaus access sync`.
 */
async function syncProjections(
  ctx: AccessContext,
  actor: AccessActor,
): Promise<Done<SyncResult> | Refusal> {
  if (loadAccessSnapshot(ctx.root).state === "absent") {
    return {
      ok: true,
      result: { setUp: false, written: [], unchanged: [], failed: [] },
      epoch: 0,
      projections: { written: [], unchanged: [], failed: [] },
    };
  }
  let report: ProjectionReport | undefined;
  let synced: number | undefined;
  const done = await runMutation<SyncResult>(
    ctx,
    actor,
    (state) => {
      const snapshot = requireSnapshot(state);
      // A file ahead of the revision (one left after revision.json was lost) is replaced:
      // the revision moves above it first, so the rewrite is never behind it.
      let epoch = snapshot.epoch;
      const floor = projectionEpochFloor(ctx, state.now);
      if (floor > epoch) {
        const moved = writeRevision(ctx.root, floor + 1, state.at);
        if (!moved.ok) return refusal("io-error", `Nothing was changed: ${moved.reason}`);
        epoch = floor + 1;
      }
      synced = epoch;
      report = projectAfter(ctx, { epoch, now: state.now, by: state.by });
      return { rows: [], result: { setUp: true, ...report } };
    },
    { projections: false },
  );
  if (!done.ok) return done;
  return { ...done, epoch: synced ?? done.epoch, projections: report ?? done.projections };
}

/** The stored actor Home's own projection refresh writes as. */
const RECONCILE_ACTOR = "sys:reconcile";

export type RefreshInput = {
  /** The registered harnesses, each with the groups it is in now. */
  readonly harnesses: readonly AccessHarness[];
  readonly now: number;
};

export type RefreshAnswer = {
  /** Whether the access lock was taken: something was behind. */
  readonly refreshed: boolean;
  readonly projections: ProjectionReport;
};

/**
 * Keep every approver list where the access records and the registry put it now, as
 * Home's own system writer: a group move that changes who a grant covers, and a deciding
 * credential's end, reach the lists within a tick, with no access write. It checks first,
 * without a lock ({@link projectionsBehind}), and does nothing at all when every list
 * holds what it should, so an idle tick writes nothing. Otherwise, under the access lock,
 * it brings the projections to the records at the snapshot's revision (moved above a file
 * that is ahead first, as `sync` does), writing only a governed harness whose content
 * differs. A harness a grant has newly come to cover is governed here exactly as an access
 * write would govern it, with a `governed.jsonl` row by `sys:reconcile`.
 *
 * It takes no actor and checks none: `sys:reconcile` never acts on its own authority, and
 * this changes nothing about who has access, only where the lists already say. Over a Home
 * nobody else has access to, it does nothing and creates nothing. No route reaches it.
 *
 * First consumer: Home's reconcile sweep.
 */
export async function refreshApproverProjections(
  hangarRoot: string,
  input: RefreshInput,
): Promise<RefreshAnswer> {
  const idle: RefreshAnswer = { refreshed: false, projections: EMPTY_REPORT };
  const read = loadAccessSnapshot(hangarRoot);
  if (read.state !== "present") return idle;
  if (
    !projectionsBehind({
      root: hangarRoot,
      snapshot: read.snapshot,
      harnesses: input.harnesses,
      now: input.now,
    })
  ) {
    return idle;
  }
  const ctx = contextFor(hangarRoot, { now: () => input.now, harnesses: () => input.harnesses });
  const at = new Date(input.now).toISOString();
  const locked = await withLedgerLock(
    accessLedger(hangarRoot, "principals"),
    (): ProjectionReport => {
      const again = loadAccessSnapshot(hangarRoot);
      if (again.state !== "present") return EMPTY_REPORT;
      let epoch = again.snapshot.epoch;
      const floor = projectionEpochFloor(ctx, input.now);
      if (floor > epoch) {
        const moved = writeRevision(hangarRoot, floor + 1, at);
        if (!moved.ok) {
          return {
            ...EMPTY_REPORT,
            failed: [{ harness: "every governed harness", reason: moved.reason }],
          };
        }
        epoch = floor + 1;
      }
      return projectAfter(ctx, { epoch, now: input.now, by: RECONCILE_ACTOR });
    },
  );
  if ("ok" in locked && locked.ok === false) {
    return {
      refreshed: true,
      projections: {
        ...EMPTY_REPORT,
        failed: [{ harness: "every governed harness", reason: locked.reason }],
      },
    };
  }
  return { refreshed: true, projections: locked as ProjectionReport };
}

// ---------------------------------------------------------------------------
// The handle
// ---------------------------------------------------------------------------

export type OpenAccessOptions = {
  readonly now?: () => number;
  /** The registered harnesses; the CLI passes the registry's rows. */
  readonly harnesses?: () => readonly AccessHarness[];
};

function contextFor(
  root: string,
  options: OpenAccessOptions,
  domains: ReadonlyMap<string, DomainChecker> = new Map(),
): AccessContext {
  return {
    root,
    now: options.now ?? (() => Date.now()),
    harnesses: options.harnesses ?? (() => []),
    domains,
  };
}

const DOMAIN_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * Add a domain's checker to a domain table, by the one set of rules every table keeps: a
 * name of lower-case letters, digits and hyphens, never a core permission prefix, never a
 * second registration, and a function for a checker. A broken rule throws.
 *
 * First consumers: {@link openAccess}'s `registerDomain`, and Home's own domain table.
 */
export function registerDomainIn(
  domains: Map<string, DomainChecker>,
  name: string,
  checker: DomainChecker,
): void {
  if (!DOMAIN_NAME_RE.test(name))
    throw new TypeError(`access-control: "${name}" is not a domain name`);
  if (CORE_PERMISSION_PREFIXES.has(name)) {
    throw new TypeError(`access-control: "${name}" is a core permission prefix, not a domain`);
  }
  if (domains.has(name))
    throw new TypeError(`access-control: the domain "${name}" is already registered`);
  if (typeof checker !== "function")
    throw new TypeError("access-control: a domain needs a checker");
  domains.set(name, checker);
}

export type AccessHandle = {
  readonly root: string;
  /** Hand every permission `<name>.…` to its own checker. A core prefix or a second registration throws. */
  registerDomain(name: string, checker: DomainChecker): void;
  /** `authorize()` with this handle's clock and domains. */
  authorize(
    snapshot: AccessSnapshotRead | AccessSnapshot,
    actor: AccessActor,
    permission: string,
    target: AccessTarget,
  ): AuthorizeVerdict;
  load(): AccessSnapshotRead;
  createInvite(actor: AccessActor, input: InviteInput): Promise<Done<InviteResult> | Refusal>;
  grant(actor: AccessActor, input: GrantInput): Promise<Done<GrantResult> | Refusal>;
  /** Revoke a grant, an invite or a service token by id. */
  revoke(actor: AccessActor, id: string): Promise<Settled<RevokeResult> | Refusal>;
  /**
   * Remove a member or service: every grant, token and link, their names, and every way
   * they are signed in.
   */
  removeMember(actor: AccessActor, member: string): Promise<Settled<RemoveResult> | Refusal>;
  /** Any revocation, by id or by member or service: {@link settleRevocation}. */
  settleRevocation(
    actor: AccessActor,
    target: RevocationTarget,
  ): Promise<Settled<RevocationResult> | Refusal>;
  link(actor: AccessActor, input: LinkInput): Promise<Done<LinkResult> | Refusal>;
  /**
   * Link `subject` to the actor's own membership, as GitHub verified it: the person signed in
   * to GitHub in this flow. Only a GitHub account; never another member.
   */
  linkSelf(
    actor: AccessActor,
    subject: string,
    verified: SelfVerified,
  ): Promise<Done<LinkResult> | Refusal>;
  unlink(actor: AccessActor, ref: string): Promise<Done<{ readonly link: LinkView }> | Refusal>;
  mintServiceToken(actor: AccessActor, input: MintInput): Promise<Done<MintResult> | Refusal>;
  /** End every scoped token a service minted; its own tokens stay live. */
  bumpScopedEpoch(actor: AccessActor, service: string): Promise<Done<ScopedEpochResult> | Refusal>;
  sync(actor: AccessActor): Promise<Done<SyncResult> | Refusal>;
};

/**
 * The access records of one Hangar root, with a clock, the registered harnesses for the
 * projection writer and a domain table of its own: two handles never share domains.
 *
 * First consumer: `crewhaus access` in direct mode.
 */
export function openAccess(hangarRoot: string, options: OpenAccessOptions = {}): AccessHandle {
  const domains = new Map<string, DomainChecker>();
  const ctx = contextFor(hangarRoot, options, domains);
  return {
    root: hangarRoot,
    registerDomain(name, checker) {
      registerDomainIn(domains, name, checker);
    },
    authorize: (snapshot, actor, permission, target) =>
      authorize(snapshot, actor, permission, target, { now: ctx.now(), domains }),
    load: () => loadAccessSnapshot(hangarRoot),
    createInvite: (actor, input) => createInvite(ctx, actor, input),
    grant: (actor, input) => grantRole(ctx, actor, input),
    revoke: (actor, id) => revokeById(ctx, actor, id),
    removeMember: (actor, member) => removeMember(ctx, actor, member),
    settleRevocation: (actor, target) => settleRevocation(ctx, actor, target),
    link: (actor, input) => linkSubject(ctx, actor, input),
    linkSelf: (actor, subject, verified) =>
      linkSubject(ctx, actor, { subject, member: actor.principal }, verified),
    unlink: (actor, ref) => unlinkSubject(ctx, actor, ref),
    mintServiceToken: (actor, input) => mintServiceToken(ctx, actor, input),
    bumpScopedEpoch: (actor, service) => bumpScopedEpoch(ctx, actor, service),
    sync: (actor) => syncProjections(ctx, actor),
  };
}

export { HOME as HOME_TARGET };
