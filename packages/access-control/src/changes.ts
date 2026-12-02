/**
 * What changed in who has access, as ids and roles only: never a name, a subject or a
 * digest. `diffAccess` reads two snapshots (and, when given, the sign-in devices before
 * and after) and names every change that takes access away; `openAccessWatch` delivers
 * the changes another writer made, in order, to whoever listens.
 */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { ROLES, type Role } from "@crewhaus/control-contract";
import { readRevision } from "./files";
import { accessPaths } from "./paths";
import { type DeviceRow, foldSignIn } from "./sign-in-records";
import { type AccessSnapshot, loadAccessSnapshot } from "./snapshot";

export type AccessChange =
  | {
      readonly kind: "grant.revoked";
      readonly grant: string;
      readonly principal: string;
      readonly role: Role;
      readonly scope: string;
    }
  | {
      readonly kind: "grant.lowered";
      readonly grant: string;
      readonly principal: string;
      readonly role: Role;
      readonly from: Role;
      readonly scope: string;
    }
  | { readonly kind: "member.removed"; readonly principal: string }
  | { readonly kind: "service.revoked"; readonly principal: string }
  | { readonly kind: "credential.revoked"; readonly credential: string; readonly principal: string }
  | { readonly kind: "device.revoked"; readonly device: string; readonly principal: string }
  | { readonly kind: "link.revoked"; readonly link: string; readonly principal: string }
  | { readonly kind: "service.epoch"; readonly principal: string; readonly scopedEpoch: number };

export type AccessChangeKind = AccessChange["kind"];

function rank(role: Role): number {
  return (ROLES as readonly Role[]).indexOf(role);
}

/**
 * Every change from `before` to `after` that takes access away: a grant revoked or
 * lowered, a member or service removed, a token or link ended, a service's scoped tokens
 * ended, and, given the sign-in devices, a browser signed out. In ledger order. Pure.
 *
 * First consumers: `settleRevocation`, which records them, and {@link openAccessWatch}.
 */
export function diffAccess(
  before: AccessSnapshot,
  after: AccessSnapshot,
  devices?: {
    readonly before: ReadonlyMap<string, DeviceRow>;
    readonly after: ReadonlyMap<string, DeviceRow>;
  },
): AccessChange[] {
  const out: AccessChange[] = [];
  const was = <T extends { readonly id: string }>(rows: readonly T[]) =>
    new Map(rows.map((row) => [row.id, row]));
  const grants = was(before.grants);
  for (const grant of after.grants) {
    const old = grants.get(grant.id);
    if (old === undefined || old.state !== "active") continue;
    if (grant.state !== "active") {
      out.push({
        kind: "grant.revoked",
        grant: grant.id,
        principal: grant.principal,
        role: old.role,
        scope: old.scope,
      });
    } else if (rank(grant.role) < rank(old.role)) {
      out.push({
        kind: "grant.lowered",
        grant: grant.id,
        principal: grant.principal,
        role: grant.role,
        from: old.role,
        scope: grant.scope,
      });
    }
  }
  const principals = was(before.principals);
  for (const row of after.principals) {
    const old = principals.get(row.id);
    if (old === undefined) continue;
    if (old.state === "active" && row.state !== "active") {
      out.push({
        kind: row.kind === "service" ? "service.revoked" : "member.removed",
        principal: row.id,
      });
    }
    if ((row.scopedEpoch ?? 0) > (old.scopedEpoch ?? 0)) {
      out.push({ kind: "service.epoch", principal: row.id, scopedEpoch: row.scopedEpoch ?? 0 });
    }
  }
  const tokens = was(before.tokens);
  for (const row of after.tokens) {
    if (tokens.get(row.id)?.state === "active" && row.state !== "active") {
      out.push({ kind: "credential.revoked", credential: row.id, principal: row.principal });
    }
  }
  const links = was(before.links);
  for (const row of after.links) {
    if (links.get(row.id)?.state === "active" && row.state !== "active") {
      out.push({ kind: "link.revoked", link: row.id, principal: row.principal });
    }
  }
  if (devices !== undefined) {
    for (const row of devices.after.values()) {
      if (devices.before.get(row.id)?.state === "active" && row.state !== "active") {
        out.push({ kind: "device.revoked", device: row.id, principal: row.principal });
      }
    }
  }
  return out;
}

export type AccessChangeListener = (changes: readonly AccessChange[], rev: number) => void;

export type AccessWatch = {
  /** Hear every change from now on, in order. Answers the unsubscribe. */
  onChange(listener: AccessChangeListener): () => void;
  /**
   * Look once: when the access revision or the size of the sign-in devices file moved,
   * read again, and deliver what changed since the last look. Writes nothing.
   */
  check(): void;
};

function sizeOf(path: string): number {
  try {
    return lstatSync(path).size;
  } catch {
    return -1;
  }
}

/**
 * A watch over one Hangar root's access records, for changes another process (the CLI in
 * direct mode) made. It reads nothing until `check`; the first `check` takes what is there
 * as its starting point and delivers nothing. A listener that throws does not keep the
 * others from hearing.
 *
 * First consumer: Home's reconcile sweep, which feeds the changes into the revocation sweep.
 */
export function openAccessWatch(
  hangarRoot: string,
  _options: { readonly now?: () => number } = {},
): AccessWatch {
  const listeners = new Set<AccessChangeListener>();
  const devicesPath = join(hangarRoot, accessPaths().signIn.devices);
  let seen:
    | {
        readonly key: string;
        readonly snapshot: AccessSnapshot;
        readonly devices: ReadonlyMap<string, DeviceRow>;
      }
    | undefined;
  const keyOf = (): { readonly key: string; readonly rev: number } => {
    const revision = readRevision(hangarRoot);
    const rev = revision.state === "present" ? revision.value.epoch : 0;
    return { key: `${revision.state}:${rev}|${sizeOf(devicesPath)}`, rev };
  };
  return {
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    check() {
      const { key, rev } = keyOf();
      if (seen?.key === key) return;
      const read = loadAccessSnapshot(hangarRoot);
      if (read.state !== "present") return;
      const fold = foldSignIn(hangarRoot);
      const devices = fold.ok ? fold.devices : (seen?.devices ?? new Map<string, DeviceRow>());
      const previous = seen;
      seen = { key, snapshot: read.snapshot, devices };
      if (previous === undefined) return;
      const changes = diffAccess(previous.snapshot, read.snapshot, {
        before: previous.devices,
        after: devices,
      });
      if (changes.length === 0) return;
      for (const listener of [...listeners]) {
        try {
          listener(changes, rev);
        } catch {
          // A listener that throws must not keep the others from hearing.
        }
      }
    },
  };
}
