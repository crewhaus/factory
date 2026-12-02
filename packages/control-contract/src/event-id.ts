/**
 * An event's id (#507, #513): one deterministic `evt_` id per record line, the same in a
 * run's, a harness's and Home's stream, and the same after the read models are deleted
 * and rebuilt. It is unkeyed: its inputs are what a reader of the event already sees (the
 * scope, the record source's path, the line's position and a digest of its bytes), so it
 * tells a reader nothing new, and a frame that is withheld is never sent with its id.
 *
 * Also the grammar of a sealed stream cursor: a run's, an execution's and a harness's
 * stream ids are sealed by Home, so a client holds them as opaque strings.
 *
 * Pure: hashing is the caller's (control-records' `eventIdOf`), so this entry stays
 * import-free.
 */
import { encodeBase32 } from "./base32.js";
import { isCursor } from "./cursor.js";

/** `evt_` and 26 Crockford characters: 30 in all, under the masker's opaque-token floor. */
export const EVENT_ID_RE = /^evt_[0-9a-hjkmnp-tv-z]{26}$/;

/** What an event id is the digest of. */
export type EventIdInputs = {
  /** The harness id, or `home` for a Home-rooted source. */
  readonly scope: string;
  /**
   * The record source's path relative to its scope's root, `/`-separated: never the name
   * a cursor gives it, so two streams that name one ledger differently give one id.
   */
  readonly source: string;
  readonly segment: number;
  readonly offset: number;
  /** 16 hex: the first 8 bytes of sha256 over the line's bytes without its newline. */
  readonly lineDigest: string;
};

/** The text an event id is the digest of. Pure. */
export function eventIdKey(inputs: EventIdInputs): string {
  return [
    "crewhaus.eid.v1",
    inputs.scope,
    inputs.source,
    String(inputs.segment),
    String(inputs.offset),
    inputs.lineDigest,
  ].join("\n");
}

/** `evt_` and the first 26 base32 characters of a digest (at least 17 bytes). Pure. */
export function eventIdFromDigest(bytes: Uint8Array): string {
  if (bytes.length < 17)
    throw new RangeError("control-contract: an event id needs 17 or more digest bytes");
  return `evt_${encodeBase32(bytes).slice(0, 26)}`;
}

/** Whether `value` is an event id. */
export function isEventId(value: unknown): value is string {
  return typeof value === "string" && EVENT_ID_RE.test(value);
}

/**
 * A sealed stream cursor: `vc1_` and base32 of a nonce, the sealed position and its tag.
 * Only Home can open one; a client resumes with it as it came.
 */
export const SEALED_CURSOR_RE = /^vc1_[0-9a-hjkmnp-tv-z]{50,7000}$/;

/**
 * Whether `value` can be a stream frame's id: a sealed cursor (a run's, an execution's or
 * a harness's stream) or a plain one (Home's stream, whose cursor holds no ledger offset).
 * The grammar only: which kind a stream takes, and whether a sealed one opens, is the
 * stream's to decide.
 */
export function isStreamCursor(value: unknown): boolean {
  return typeof value === "string" && (SEALED_CURSOR_RE.test(value) || isCursor(value));
}
