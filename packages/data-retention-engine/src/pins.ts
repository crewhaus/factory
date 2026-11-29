/**
 * Removing session pins from `.crewhaus/retention.json`, for an erasure: a conversation it
 * removes is not named as kept. The write rule is the pin writer's: every other
 * key is kept verbatim, the file is replaced through an `O_EXCL` temp and a rename, and a
 * link at the file that leads out of the harness is refused. The file is rewritten only
 * when its device, inode and bytes are still the ones read.
 */
import { closeSync, readSync } from "node:fs";
import { openForReadFd, writeFileSafe } from "@crewhaus/tool-safety/fs";
import {
  RETENTION_CONFIG_RELPATH,
  RetentionConfigError,
  SESSION_ID_REGEX,
} from "./retention-config";

const RETENTION_FILE_MAX_BYTES = 1024 * 1024;

type Read = { readonly bytes: Buffer; readonly dev: number; readonly ino: number };

function readPolicy(rootDir: string): Read | undefined {
  const opened = openForReadFd(rootDir, RETENTION_CONFIG_RELPATH, { followLeafSymlink: true });
  if (!opened.ok) {
    if (opened.code === "not-found") return undefined;
    throw new RetentionConfigError(
      `${RETENTION_CONFIG_RELPATH} cannot be read here, so its pins were left as they are: ${opened.reason}`,
    );
  }
  try {
    const { size, dev, ino } = opened.stats;
    if (size > RETENTION_FILE_MAX_BYTES) {
      throw new RetentionConfigError(
        `${RETENTION_CONFIG_RELPATH} is larger than ${RETENTION_FILE_MAX_BYTES} bytes, so its pins were left as they are`,
      );
    }
    const bytes = Buffer.alloc(size);
    let done = 0;
    while (done < size) {
      const got = readSync(opened.fd, bytes, done, size - done, done);
      if (got === 0) break;
      done += got;
    }
    return { bytes: bytes.subarray(0, done), dev, ino };
  } finally {
    closeSync(opened.fd);
  }
}

/** Which of these sessions `.crewhaus/retention.json` pins. Reads only. */
export function pinsNaming(rootDir: string, sessionIds: readonly string[]): readonly string[] {
  const read = readPolicy(rootDir);
  if (read === undefined) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.bytes.toString("utf8"));
  } catch {
    throw new RetentionConfigError(`${RETENTION_CONFIG_RELPATH}: malformed JSON`);
  }
  const pins =
    typeof parsed === "object" &&
    parsed !== null &&
    Array.isArray((parsed as Record<string, unknown>)["pins"])
      ? ((parsed as Record<string, unknown>)["pins"] as unknown[])
      : [];
  const wanted = new Set(sessionIds);
  return pins.filter((pin): pin is string => typeof pin === "string" && wanted.has(pin));
}

/**
 * Remove these sessions' pins from `<rootDir>/.crewhaus/retention.json`. Ids that are not
 * session ids are ignored; an absent file, or one that pins none of them, is left as it
 * is. Throws `RetentionConfigError`, changing nothing, for a file it cannot read whole or
 * understand, and for one that changed while it was read. Answers the pins it removed.
 *
 * First consumer: the person erasure.
 */
export function removePins(
  rootDir: string,
  sessionIds: readonly string[],
): { readonly removed: readonly string[] } {
  const wanted = new Set(sessionIds.filter((id) => SESSION_ID_REGEX.test(id)));
  if (wanted.size === 0) return { removed: [] };
  const first = readPolicy(rootDir);
  if (first === undefined) return { removed: [] };
  let config: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(first.bytes.toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
    config = parsed as Record<string, unknown>;
  } catch {
    throw new RetentionConfigError(
      `${RETENTION_CONFIG_RELPATH} is not a JSON object, so its pins were left as they are`,
    );
  }
  const pins = Array.isArray(config["pins"]) ? (config["pins"] as unknown[]) : [];
  const removed = pins.filter((pin): pin is string => typeof pin === "string" && wanted.has(pin));
  if (removed.length === 0) return { removed: [] };
  config["pins"] = pins.filter((pin) => !(typeof pin === "string" && wanted.has(pin)));
  // Rewritten only while it is still the file that was read.
  const again = readPolicy(rootDir);
  if (
    again === undefined ||
    again.dev !== first.dev ||
    again.ino !== first.ino ||
    !again.bytes.equals(first.bytes)
  ) {
    throw new RetentionConfigError(
      `${RETENTION_CONFIG_RELPATH} changed while its pins were removed; nothing was written, run it again`,
    );
  }
  const written = writeFileSafe(
    rootDir,
    RETENTION_CONFIG_RELPATH,
    `${JSON.stringify(config, null, 2)}\n`,
    {
      overwrite: true,
      mode: 0o600,
      leafSymlink: "follow-contained",
    },
  );
  if (!written.ok) {
    throw new RetentionConfigError(
      `${RETENTION_CONFIG_RELPATH} was left as it is: ${written.reason}`,
    );
  }
  return { removed };
}
