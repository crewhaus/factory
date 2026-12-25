/**
 * The one way a manager reads the env and spec files a harness names: only a regular file
 * is read, only when it is within a size cap, and the open never waits. The file is opened
 * once, and its kind, its size and its bytes all come from that one descriptor.
 *
 * Links are followed: `.env -> ../.env` and a shared env file outside the harness are part
 * of how a fleet shares its settings. A caller that keeps a read inside the harness
 * resolves the path first and hands the resolved one in.
 *
 * First consumers: the env chain (`spawn-contracts.ts`), the `.env` writer, the spec reads
 * a start makes, and Home's credential views.
 */
import { PREFLIGHT_SPEC_MAX_BYTES } from "@crewhaus/preflight";
import { type RegularFileRead, readRegularFile } from "@crewhaus/tool-safety/regular-file";

export { type RegularFileRead, readRegularFile };

/** The most an env file may hold to be read: one of exactly this size is. */
export const ENV_FILE_MAX_BYTES = 1024 * 1024;

/** Read one env file: a regular file of at most {@link ENV_FILE_MAX_BYTES}. */
export function readEnvFileText(path: string): RegularFileRead {
  return readRegularFile(path, ENV_FILE_MAX_BYTES);
}

/**
 * A spec file's text, at the cap preflight reads it with, or `undefined` when there is no
 * such regular file or it is larger. An empty file answers `""`.
 */
export function readSpecText(path: string): string | undefined {
  const read = readRegularFile(path, PREFLIGHT_SPEC_MAX_BYTES);
  return read.kind === "read" ? read.text : undefined;
}
