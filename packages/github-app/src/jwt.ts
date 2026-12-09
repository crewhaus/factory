/**
 * App JWTs: GitHub's App key is a PKCS#1 `RSA PRIVATE KEY`; WebCrypto imports PKCS#8, so the
 * key is wrapped in a `PrivateKeyInfo` first. A JWT lasts nine minutes and starts a minute in
 * the past, so a server clock a little behind still takes it.
 */

/** A key that cannot sign an App JWT, and why. */
export class GithubKeyError extends Error {
  override readonly name = "GithubKeyError";
}

const PEM_RE = /-----BEGIN ([A-Z0-9 ]{1,40})-----([A-Za-z0-9+/=\s]{1,16384})-----END \1-----/;

function derLength(n: number): Uint8Array {
  if (n < 0x80) return Uint8Array.of(n);
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v % 256);
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

function der(tag: number, body: Uint8Array): Uint8Array {
  const len = derLength(body.length);
  const out = new Uint8Array(1 + len.length + body.length);
  out[0] = tag;
  out.set(len, 1);
  out.set(body, 1 + len.length);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** `rsaEncryption` (1.2.840.113549.1.1.1) with NULL parameters. */
const RSA_ALGORITHM = Uint8Array.of(
  0x30,
  0x0d,
  0x06,
  0x09,
  0x2a,
  0x86,
  0x48,
  0x86,
  0xf7,
  0x0d,
  0x01,
  0x01,
  0x01,
  0x05,
  0x00,
);

/** Wrap a PKCS#1 `RSAPrivateKey` in a PKCS#8 `PrivateKeyInfo` (version 0, rsaEncryption). */
export function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  const version = Uint8Array.of(0x02, 0x01, 0x00);
  return der(0x30, concat(version, RSA_ALGORITHM, der(0x04, pkcs1)));
}

function base64url(bytes: Uint8Array | string): string {
  return Buffer.from(typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes).toString(
    "base64url",
  );
}

/** Import GitHub's PKCS#1 key for signing; refuses a key that is not RSA, or under 2048 bits. */
export async function importAppKey(pkcs1Pem: string): Promise<CryptoKey> {
  const m = PEM_RE.exec(pkcs1Pem);
  if (m === null) throw new GithubKeyError("This is not a PEM private key.");
  const label = m[1] as string;
  if (label !== "RSA PRIVATE KEY") {
    throw new GithubKeyError(
      label === "EC PRIVATE KEY"
        ? "This is an EC key; a GitHub App's key is RSA."
        : `This is a ${label.toLowerCase()}, not GitHub's RSA private key.`,
    );
  }
  const body = Buffer.from((m[2] as string).replace(/\s+/g, ""), "base64");
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      "pkcs8",
      pkcs1ToPkcs8(new Uint8Array(body)),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch {
    throw new GithubKeyError("This RSA key could not be read.");
  }
  const bits = (key.algorithm as unknown as { readonly modulusLength: number }).modulusLength;
  if (bits < 2048) {
    throw new GithubKeyError(`This RSA key is ${bits} bits; a GitHub App's key is at least 2048.`);
  }
  return key;
}

/** An App JWT for app `iss`, signed RS256, valid from a minute ago for nine minutes. */
export async function appJwt(opts: {
  readonly iss: number | string;
  readonly pkcs1Pem: string;
  readonly now: () => number;
}): Promise<string> {
  const key = await importAppKey(opts.pkcs1Pem);
  const seconds = Math.floor(opts.now() / 1000);
  const head = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({ iat: seconds - 60, exp: seconds + 9 * 60, iss: String(opts.iss) }),
  );
  const signed = `${head}.${claims}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signed),
  );
  return `${signed}.${base64url(new Uint8Array(signature))}`;
}
