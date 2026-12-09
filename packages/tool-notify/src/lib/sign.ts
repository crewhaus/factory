/**
 * Webhook signing, in the two shapes providers actually ship.
 *
 *   "timestamped" — Stripe's scheme. The MAC covers `<unix-seconds>.<body>`
 *     and the header reads `t=<unix-seconds>,v1=<hex>`. The timestamp is
 *     inside the MAC, so a receiver can enforce a replay window.
 *
 *   "body" — GitHub's scheme. The MAC covers the raw body and the header
 *     reads `sha256=<hex>`. There is no timestamp and therefore no replay
 *     protection; naming the schemes by what they cover rather than by
 *     vendor is how that stays visible.
 *
 * The MAC must run over the EXACT bytes that are transmitted. The signer
 * therefore takes the serialised body, and the tool signs the same string it
 * puts on the wire — re-serialising a parsed object between signing and
 * sending changes the bytes and every verification downstream fails.
 *
 *   "standard" — the Standard Webhooks scheme (`webhook-id`,
 *     `webhook-timestamp`, `webhook-signature`). The MAC covers
 *     `<id>.<unix-seconds>.<body>`, keyed by the secret's bytes (a `whsec_`
 *     secret is base64 after its prefix), and the header reads
 *     `v1,<base64>`. Kept apart from the two above ({@link standardSignature})
 *     because it also binds the message id.
 *
 * Nothing here reads the clock: `timestampSeconds` is an argument.
 */
import { Buffer } from "node:buffer";
import { createHmac } from "node:crypto";

export type SignatureScheme = "timestamped" | "body";
export type SignatureAlgorithm = "sha256" | "sha1";

/** The string a scheme runs the MAC over. */
export function signedPayload(
  scheme: SignatureScheme,
  body: string,
  timestampSeconds?: number,
): string {
  if (scheme === "body") return body;
  if (timestampSeconds === undefined) {
    throw new Error('the "timestamped" scheme needs a timestamp');
  }
  return `${timestampSeconds}.${body}`;
}

/** Lowercase hex HMAC. */
export function hmacHex(
  secret: string,
  payload: string,
  algorithm: SignatureAlgorithm = "sha256",
): string {
  return createHmac(algorithm, secret).update(payload, "utf8").digest("hex");
}

/** The header value a sender transmits for this signature. */
export function formatSignatureHeader(
  scheme: SignatureScheme,
  hex: string,
  algorithm: SignatureAlgorithm,
  timestampSeconds?: number,
): string {
  if (scheme === "body") return `${algorithm}=${hex}`;
  return `t=${timestampSeconds},v1=${hex}`;
}

/** The prefix a Standard Webhooks secret carries before its base64 bytes. */
export const STANDARD_SECRET_PREFIX = "whsec_";

/**
 * The key bytes of a Standard Webhooks secret: the base64 after `whsec_`, or the UTF-8 of
 * any other string. A `whsec_` secret whose rest is not base64 is refused.
 */
export function standardSecretBytes(secret: string): Uint8Array {
  if (!secret.startsWith(STANDARD_SECRET_PREFIX)) return new TextEncoder().encode(secret);
  const rest = secret.slice(STANDARD_SECRET_PREFIX.length);
  if (rest === "" || !/^[A-Za-z0-9+/]+={0,2}$/.test(rest)) {
    throw new Error("a whsec_ secret is base64 after its prefix");
  }
  return new Uint8Array(Buffer.from(rest, "base64"));
}

/** The string the Standard Webhooks scheme runs the MAC over: `<id>.<timestamp>.<body>`. */
export function standardSignedPayload(id: string, timestampSeconds: number, body: string): string {
  return `${id}.${timestampSeconds}.${body}`;
}

/** The `webhook-signature` value for one message: `v1,<base64 HMAC-SHA256>`. */
export function standardSignature(
  secret: string,
  id: string,
  timestampSeconds: number,
  body: string,
): string {
  const mac = createHmac("sha256", standardSecretBytes(secret))
    .update(standardSignedPayload(id, timestampSeconds, body), "utf8")
    .digest("base64");
  return `v1,${mac}`;
}

/** A new Standard Webhooks secret: `whsec_` and 32 random bytes in base64. */
export function newStandardSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `${STANDARD_SECRET_PREFIX}${Buffer.from(bytes).toString("base64")}`;
}
