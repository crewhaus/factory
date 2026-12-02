/**
 * An event's id, from the record line it was read from (#507, #513): the one
 * implementation every reader calls, so a run's, a harness's and Home's stream, and the
 * read models a rebuild writes again, give one line one id.
 *
 * - {@link lineDigestOf}: the line's digest, the first 8 bytes of sha256 over its bytes
 *   without the newline, as 16 hex. `resume` takes it once per line it reads.
 * - {@link sourcePathOf}: a record source's path relative to its scope's root,
 *   `/`-separated: the harness directory for a harness's records, the Hangar root for
 *   Home's.
 * - {@link eventIdOf}: sha256 of control-contract's `eventIdKey`, as an `evt_` id.
 */
import { createHash } from "node:crypto";
import { join, relative, sep } from "node:path";
import { eventIdFromDigest, eventIdKey } from "@crewhaus/control-contract";
import type { RecordSource } from "./paths";

/** Counts each helper call, for a test that counts the work a batch does. */
export type EventIdTap = { readonly digest: () => void; readonly eventId: () => void };

let tap: EventIdTap | undefined;

/**
 * Test seam: count every line digest and every event id made. Pass `undefined` to restore.
 *
 * First consumer: Home's stream tests, which count the work one batch does.
 */
export function _setEventIdTapForTest(next: EventIdTap | undefined): void {
  tap = next;
}

/**
 * A line's digest: the first 8 bytes of sha256 over its bytes without the newline, 16 hex.
 *
 * First consumer: `resume`, once per line it reads.
 */
export function lineDigestOf(bytes: Uint8Array): string {
  tap?.digest();
  return createHash("sha256").update(bytes).digest("hex").slice(0, 16);
}

/**
 * Where a record source is, relative to the root of its scope, `/`-separated: the same
 * for every reader of that source, whatever name its cursor gives it.
 *
 * First consumers: the streams and the projector.
 */
export function sourcePathOf(source: RecordSource, scopeRoot: string): string {
  const records = "dir" in source.records ? source.records.dir : source.records.file;
  return relative(scopeRoot, join(source.root, records)).split(sep).join("/");
}

/** What an event's id is made from: its scope, its source's path, its line's place and digest. */
export type EventIdOf = {
  readonly scope: string;
  readonly source: string;
  readonly seg: number;
  readonly off: number;
  readonly digest: string;
};

/**
 * The event id of one record line. Pure apart from hashing.
 *
 * First consumers: the streams, the projector and Home's plugin projection.
 */
export function eventIdOf(at: EventIdOf): string {
  tap?.eventId();
  const key = eventIdKey({
    scope: at.scope,
    source: at.source,
    segment: at.seg,
    offset: at.off,
    lineDigest: at.digest,
  });
  return eventIdFromDigest(new Uint8Array(createHash("sha256").update(key).digest()));
}
