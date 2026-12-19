/**
 * Home's record of the installation tokens it minted and that have not run out: who holds
 * each, for what, and until when. The record (`connections/github-tokens.json`, `0600`)
 * holds ids, names, permissions and times; each token itself is in Home's secret store,
 * beside the app's key, as `github-lease.<id>`, because GitHub ends a token only when it is
 * shown it. Home decides everything about a lease from here and from its own connection
 * records. The file under a harness is the harness's copy to read.
 */
import { createHash, randomBytes } from "node:crypto";
import { isId } from "@crewhaus/control-contract";
import { connectionsLedger, readRecordFile, withLedgerLock } from "@crewhaus/control-records";
import type { HomeSecrets, Secrets } from "@crewhaus/secrets-manager";
import {
  type CodehostLease,
  LEASE_BINDING_RE,
  type LeaseLevel,
} from "@crewhaus/tool-codehost/credentials";
import { writeFileSafe } from "@crewhaus/tool-safety/fs";

const ISSUED_FILE = "connections/github-tokens.json";
const ISSUED_MAX_BYTES = 4 * 1024 * 1024;

type Levels = Readonly<Record<string, LeaseLevel>>;

/** One token Home minted. */
export type IssuedToken = {
  /** Random; names the token in Home's secret store. */
  readonly id: string;
  /** The harness (`hrn_…`) and the binding it was minted for. */
  readonly harness: string;
  readonly binding: string;
  readonly connection: string;
  readonly repo: string;
  readonly repoId: number;
  readonly installation: string;
  readonly app: string;
  readonly host: string;
  readonly apiBase: string;
  /** What Home asked GitHub for. */
  readonly asked: Levels;
  /** What GitHub granted, as the lease says. */
  readonly permissions: Levels;
  readonly issuedAt: string;
  readonly expiresAt: string;
  /** SHA-256 of the token, to see that a harness's copy still holds it. */
  readonly proof: string;
  /** It is to end: replaced, or its binding did. Kept until GitHub confirms or it runs out. */
  readonly ending?: true;
  /**
   * Home is still storing it and writing its lease: it is `ending` until that is done, and
   * the mint under way decides what becomes of it ({@link isPlacing}).
   */
  readonly placing?: true;
  /** GitHub confirmed it is over. Kept only until its stored value is deleted. */
  readonly over?: true;
};

/** How long a mint may take to place the token GitHub answered. */
const PLACING_MS = 2 * 60 * 1000;

/** Whether a mint under way still decides about `token`; one that stopped half-way does not. */
export function isPlacing(token: IssuedToken, now: number): boolean {
  return token.placing === true && Math.abs(now - Date.parse(token.issuedAt)) < PLACING_MS;
}

export type IssuedRead =
  | { readonly state: "read"; readonly tokens: readonly IssuedToken[] }
  | { readonly state: "unreadable"; readonly reason: string };

const TEXTS = ["harness", "repo", "host", "apiBase", "issuedAt"] as const;

function levelsOf(raw: unknown): boolean {
  return (
    typeof raw === "object" &&
    raw !== null &&
    !Array.isArray(raw) &&
    Object.values(raw).every((v) => v === "read" || v === "write")
  );
}

function issuedOf(raw: unknown): IssuedToken | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const good =
    typeof r["id"] === "string" &&
    /^[0-9a-f]{32}$/.test(r["id"]) &&
    TEXTS.every((k) => typeof r[k] === "string" && r[k] !== "") &&
    typeof r["binding"] === "string" &&
    LEASE_BINDING_RE.test(r["binding"]) &&
    ["connection", "installation", "app"].every((k) => isId("con", String(r[k]))) &&
    Number.isSafeInteger(r["repoId"]) &&
    levelsOf(r["asked"]) &&
    levelsOf(r["permissions"]) &&
    typeof r["expiresAt"] === "string" &&
    !Number.isNaN(Date.parse(r["expiresAt"])) &&
    typeof r["proof"] === "string" &&
    [r["ending"], r["placing"], r["over"]].every((mark) => mark === undefined || mark === true);
  return good ? (r as unknown as IssuedToken) : undefined;
}

/** Every token on record. Creates nothing. */
export function readIssued(hangarRoot: string): IssuedRead {
  const read = readRecordFile(hangarRoot, ISSUED_FILE, ISSUED_MAX_BYTES);
  if (!read.ok) {
    return read.code === "not-found"
      ? { state: "read", tokens: [] }
      : { state: "unreadable", reason: read.reason };
  }
  const bad = { state: "unreadable" as const, reason: `${ISSUED_FILE} cannot be read` };
  if (read.truncated) return bad;
  try {
    const body = JSON.parse(Buffer.from(read.bytes).toString("utf8")) as Record<string, unknown>;
    if (body["v"] !== 1 || !Array.isArray(body["tokens"])) return bad;
    const tokens = body["tokens"].map(issuedOf);
    return tokens.every((t) => t !== undefined)
      ? { state: "read", tokens: tokens as IssuedToken[] }
      : bad;
  } catch {
    return bad;
  }
}

/** Write the record whole, `0600`. The caller holds the connections' lock. */
export function storeIssued(hangarRoot: string, tokens: readonly IssuedToken[]): boolean {
  const text = `${JSON.stringify({ v: 1, tokens }, null, 2)}\n`;
  // A record larger than its reader takes would be one Home cannot read.
  if (Buffer.byteLength(text) > ISSUED_MAX_BYTES) return false;
  return writeFileSafe(hangarRoot, ISSUED_FILE, text, {
    overwrite: true,
    createParents: true,
    mode: 0o600,
  }).ok;
}

/**
 * Run `step` while Home's connections are held: no bind, unbind, removal or other mint
 * changes a record between what `step` reads and what it writes.
 */
export async function whileHeld<T>(
  hangarRoot: string,
  step: () => T,
): Promise<
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly why: string }
> {
  try {
    const got = await withLedgerLock(connectionsLedger(hangarRoot), () => ({ value: step() }));
    return "value" in got ? { ok: true, value: got.value } : { ok: false, why: got.reason };
  } catch (err) {
    return { ok: false, why: (err as Error).message };
  }
}

export const newIssuedId = (): string => randomBytes(16).toString("hex");
export const proofOf = (token: string): string => createHash("sha256").update(token).digest("hex");
const nameOf = (id: string): string => `github-lease.${id}`;

/** Keep a token in Home's secret store; `false` when the store did not take it. */
export async function keepToken(secrets: Secrets, id: string, token: string): Promise<boolean> {
  try {
    await secrets.rotate(nameOf(id), { newValue: token });
    return (await secrets.get(nameOf(id))) === token;
  } catch {
    return false;
  }
}

/** A kept token, or `undefined` when the store does not hold the one on record. */
export async function keptToken(
  secrets: Secrets,
  issued: IssuedToken,
): Promise<string | undefined> {
  try {
    const token = await secrets.get(nameOf(issued.id));
    return proofOf(token) === issued.proof ? token : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Delete a token's stored value. `false` when the store may still hold it. A token is stored
 * once, in one place, so one that was in a file is gone with the file, whatever a keychain
 * that takes no secrets here says.
 */
export async function forgetToken(secrets: Secrets, id: string): Promise<boolean> {
  const { storeOf } = secrets as Partial<HomeSecrets>;
  const name = nameOf(id);
  let filed = false;
  try {
    filed = (await storeOf?.(name)) === "file";
    await secrets.delete(name);
    return true;
  } catch {
    return filed && (await storeOf?.(name)) !== "file";
  }
}

/** The lease a harness reads for an issued token. */
export function leaseOfIssued(issued: IssuedToken, token: string): CodehostLease {
  return {
    v: 1,
    binding: issued.binding,
    connection: issued.connection,
    repo: issued.repo,
    repoId: issued.repoId,
    installation: issued.installation,
    host: issued.host,
    apiBase: issued.apiBase,
    permissions: issued.permissions,
    issuedAt: issued.issuedAt,
    expiresAt: issued.expiresAt,
    token,
  };
}
