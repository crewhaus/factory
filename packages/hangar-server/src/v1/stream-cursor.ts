/**
 * Sealed stream cursors (#507, #513). A run's, an execution's and a harness's stream give
 * every frame an id a client resumes from; that id is the stream's place in its records,
 * sealed with AES-256-GCM under a key only Home holds, so a client holds it as an opaque
 * string and can neither read the positions in it nor make one Home would open.
 *
 * - The key is `<hangarRoot>/access/keys/stream-cursor.key`, beside the other keys Home
 *   keeps: 32 random bytes, `0600`, made once where Home starts (control-records'
 *   `ensureDigestKey`: exclusive create, a link refused, an unreadable key refused and
 *   never replaced). The AES key is derived from it by signing a fixed label; it is never
 *   served. A stream only reads it.
 * - The additional data is the stream's identity (`runs.events:<harness>/<run>`,
 *   `events.harness:<harness>`), so a cursor from one stream does not open on another.
 * - Wire form: `vc1_` and base32 of the nonce, the sealed position and the tag.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  type CursorSources,
  SEALED_CURSOR_RE,
  decodeBase32,
  decodeCursor,
  encodeBase32,
  encodeCursor,
} from "@crewhaus/control-contract";
import { ensureDigestKey, readDigestKey } from "@crewhaus/control-records";

const PREFIX = "vc1_";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const LABEL = "crewhaus.hangar.v1/stream-cursor";

/** The stream cursor key's file, relative to the Hangar root: beside access's own keys. */
export function streamCursorKeyFile(): string {
  return join("access", "keys", "stream-cursor.key");
}

async function derive(hmac: CryptoKey): Promise<Uint8Array> {
  const signed = await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(LABEL));
  return new Uint8Array(signed).slice(0, 32);
}

/**
 * The stream cursor key, made on first use: where Home starts. `undefined` when it cannot
 * be read or made; a stream then refuses to open rather than send a plain cursor.
 */
export async function ensureStreamCursorKey(hangarRoot: string): Promise<Uint8Array | undefined> {
  try {
    const read = await ensureDigestKey(hangarRoot, { file: streamCursorKeyFile() });
    return read.state === "present" ? await derive(read.hmac) : undefined;
  } catch {
    return undefined;
  }
}

/** The stream cursor key, read only: `undefined` while none was made, or it cannot be read. */
export async function readStreamCursorKey(hangarRoot: string): Promise<Uint8Array | undefined> {
  try {
    const read = await readDigestKey(hangarRoot, { file: streamCursorKeyFile() });
    return read.state === "present" ? await derive(read.hmac) : undefined;
  } catch {
    return undefined;
  }
}

/** Seals and opens one stream's cursors. */
export type CursorSealer = {
  /** The vector as a sealed cursor for the stream named `aad`. */
  seal(sources: CursorSources): string;
  /** The vector a sealed cursor of this stream holds; `undefined` for anything else. */
  open(text: string): CursorSources | undefined;
};

/** A sealer for one stream: `aad` is its identity. */
export function cursorSealer(key: Uint8Array, aad: string): CursorSealer {
  const additional = Buffer.from(aad, "utf8");
  return {
    seal(sources) {
      const plain = decodeBase32(encodeCursor({ v: 1, kind: "vector", sources })) as Uint8Array;
      const nonce = randomBytes(NONCE_BYTES);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(additional);
      const body = Buffer.concat([cipher.update(plain), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `${PREFIX}${encodeBase32(Buffer.concat([nonce, body, tag]))}`;
    },
    open(text) {
      if (typeof text !== "string" || !SEALED_CURSOR_RE.test(text)) return undefined;
      const bytes = decodeBase32(text.slice(PREFIX.length));
      if (bytes === null || bytes.length <= NONCE_BYTES + TAG_BYTES) return undefined;
      const nonce = bytes.subarray(0, NONCE_BYTES);
      const tag = bytes.subarray(bytes.length - TAG_BYTES);
      const body = bytes.subarray(NONCE_BYTES, bytes.length - TAG_BYTES);
      let plain: Buffer;
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, nonce);
        decipher.setAAD(additional);
        decipher.setAuthTag(tag);
        plain = Buffer.concat([decipher.update(body), decipher.final()]);
      } catch {
        return undefined;
      }
      const decoded = decodeCursor(encodeBase32(plain));
      return decoded.ok && decoded.cursor.kind === "vector" ? decoded.cursor.sources : undefined;
    },
  };
}

/** A run stream's identity: what its cursors are sealed to. */
export function runStreamAad(harness: string, run: string): string {
  return `runs.events:${harness}/${run}`;
}

/** A harness stream's identity: what its cursors are sealed to. */
export function harnessStreamAad(harness: string): string {
  return `events.harness:${harness}`;
}
