/**
 * A harness's own key (`K_H`): it seals the harness's index and the packs its grants
 * build, so a harness opens what it was granted and nothing else in the vault.
 *
 * Custody follows the vault's: a credential-store item, a `keys/harness-<hrn>.key` file
 * (0600, its mode checked on every read), or, under environment custody, a key derived
 * from the space key that Hangar hands the harness in `CREWHAUS_PEOPLE_HARNESS_KEY` when
 * it starts it. Every read here takes no lock, creates nothing and follows no link.
 */
import { realpathSync } from "node:fs";
import { HARNESS_ID_RE, type VaultCustody } from "@crewhaus/control-contract";
import { DOMAIN, KEY_HEX_RE, bytesOf, hexOf, sha256Hex } from "./crypto";
import { KEYCHAIN_SERVICE, type KeyRead, type SecretsPort } from "./custody";
import { readWithMode, removeFile, writeText } from "./files";

/** Where a started harness finds its key under environment custody. */
export const HARNESS_KEY_ENV = "CREWHAUS_PEOPLE_HARNESS_KEY";

/** The file a harness key lives in, under file custody (relative to the vault root). */
export function harnessKeyFileOf(hrn: string): string {
  return `keys/harness-${hrn}.key`;
}

/** What a harness key opens: its packs, and the index that maps a subject to them. */
export type HarnessKeys = { readonly packs: CryptoKey; readonly index: CryptoKey };

const encoder = new TextEncoder();

function hkdf(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey", "deriveBits"]);
}

/** HKDF-SHA256 bytes of `raw` under `info`. */
export async function deriveBytes(raw: Uint8Array, info: string): Promise<Uint8Array> {
  const base = await hkdf(raw);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encoder.encode(info) },
    base,
    256,
  );
  return new Uint8Array(bits);
}

export async function harnessKeys(raw: Uint8Array): Promise<HarnessKeys> {
  const base = await hkdf(raw);
  const derive = (
    info: string,
    algorithm: Parameters<typeof crypto.subtle.deriveKey>[2],
    use: Parameters<typeof crypto.subtle.deriveKey>[4],
  ) =>
    crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encoder.encode(info) },
      base,
      algorithm,
      false,
      use,
    );
  const [packs, index] = await Promise.all([
    derive(`${DOMAIN}/harness/packs`, { name: "AES-GCM", length: 256 }, ["encrypt", "decrypt"]),
    derive(`${DOMAIN}/harness/index`, { name: "HMAC", hash: "SHA-256", length: 256 }, ["sign"]),
  ]);
  return { packs, index };
}

/** The AAD a pack binds: its harness, its grant and the grant's revision. */
export function packAad(hrn: string, pgr: string, rev: number): string {
  return `${DOMAIN}|pack|${hrn}|${pgr}|${rev}`;
}

/** The AAD a harness index binds: its harness. */
export function indexAad(hrn: string): string {
  return `${DOMAIN}|index|${hrn}`;
}

/** The harness key under environment custody: derived from the space key, per harness. */
export function environmentHarnessKey(spaceKey: Uint8Array, hrn: string): Promise<Uint8Array> {
  return deriveBytes(spaceKey, `${DOMAIN}/harness-key|${hrn}`);
}

/** Its entry in the credential store, named after the root as the disk spells it. */
async function keychainName(root: string, hrn: string): Promise<string> {
  let real = root;
  try {
    real = realpathSync.native(root);
  } catch {
    // Not created yet: its resolved name stands in.
  }
  return `${(await sha256Hex(real)).slice(0, 16)}/harness/${hrn}`;
}

export type HarnessKeyContext = {
  /** The vault root, `<hangarRoot>/people`. */
  readonly root: string;
  readonly hrn: string;
  readonly custody: VaultCustody;
  readonly secrets?: SecretsPort;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
};

function parsed(text: string, where: string): KeyRead {
  const key = KEY_HEX_RE.test(text) ? bytesOf(text) : undefined;
  return key === undefined
    ? { state: "unreachable", reason: `${where} is not 64 hex characters.` }
    : { state: "present", key };
}

/**
 * Read a harness's key where its custody keeps it. Under environment custody this is
 * the variable Hangar set when it started the harness.
 */
export async function readHarnessKey(ctx: HarnessKeyContext): Promise<KeyRead> {
  if (!HARNESS_ID_RE.test(ctx.hrn)) return { state: "absent", reason: "not a harness id" };
  switch (ctx.custody) {
    case "environment": {
      const value = ctx.env?.[HARNESS_KEY_ENV];
      if (value === undefined || value === "") {
        return { state: "absent", reason: `${HARNESS_KEY_ENV} is not set.` };
      }
      return parsed(value.trim(), HARNESS_KEY_ENV);
    }
    case "file": {
      const rel = harnessKeyFileOf(ctx.hrn);
      let read: ReturnType<typeof readWithMode>;
      try {
        read = readWithMode(ctx.root, rel, 65);
      } catch (err) {
        return { state: "unreachable", reason: `${rel} cannot be read: ${String(err)}.` };
      }
      if (read.state === "absent") return { state: "absent", reason: `${rel} is missing.` };
      if ((ctx.platform ?? process.platform) !== "win32" && (read.mode & 0o077) !== 0) {
        return {
          state: "unreachable",
          reason: `The key file ${rel} can be read by other users. Run \`chmod 600\` on it.`,
        };
      }
      if (!read.text.endsWith("\n")) {
        return { state: "unreachable", reason: `${rel} is not 64 hex characters.` };
      }
      return parsed(read.text.slice(0, -1), rel);
    }
    case "keychain": {
      if (ctx.secrets === undefined) {
        return { state: "unreachable", reason: "The credential store can't be reached here." };
      }
      let value: string | null;
      try {
        value = await ctx.secrets.get({
          service: KEYCHAIN_SERVICE,
          name: await keychainName(ctx.root, ctx.hrn),
        });
      } catch (err) {
        return { state: "unreachable", reason: `The credential store could not be read: ${err}` };
      }
      if (value === null) return { state: "absent", reason: "No key for this harness." };
      return parsed(value, "The harness key in the credential store");
    }
  }
}

/** Keep a new harness key (file or credential store). Environment custody keeps none. */
export async function putHarnessKey(ctx: HarnessKeyContext, key: Uint8Array): Promise<void> {
  if (ctx.custody === "file") {
    writeText(ctx.root, harnessKeyFileOf(ctx.hrn), `${hexOf(key)}\n`, false);
  } else if (ctx.custody === "keychain") {
    if (ctx.secrets === undefined) throw new Error("the credential store can't be reached here");
    await ctx.secrets.set({
      service: KEYCHAIN_SERVICE,
      name: await keychainName(ctx.root, ctx.hrn),
      value: hexOf(key),
    });
  }
}

/** Destroy a harness's key wherever its custody keeps it. Idempotent. */
export async function destroyHarnessKey(ctx: HarnessKeyContext): Promise<void> {
  removeFile(ctx.root, harnessKeyFileOf(ctx.hrn));
  if (ctx.custody === "keychain" && ctx.secrets !== undefined) {
    await ctx.secrets.delete({
      service: KEYCHAIN_SERVICE,
      name: await keychainName(ctx.root, ctx.hrn),
    });
  }
}
