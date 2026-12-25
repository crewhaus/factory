/**
 * How preflight reads `crewhaus.yaml`: one open that never waits, then only a regular file
 * of at most {@link PREFLIGHT_SPEC_MAX_BYTES}, read through that same descriptor. Anything
 * else is a named reason, and its content is never read or parsed.
 */
import { readRegularFile } from "@crewhaus/tool-safety/regular-file";

/** The largest `crewhaus.yaml` preflight reads: one of exactly this size is. */
export const PREFLIGHT_SPEC_MAX_BYTES = 16 * 1024 * 1024;

/** Why a spec was not read, as the `spec` area reports it. */
export type SpecReadProblem = { readonly message: string; readonly remediation: string };

export type SpecFileRead =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly problem: SpecReadProblem };

const FROM_HARNESS_ROOT = "run preflight from a harness root containing crewhaus.yaml";

const refused = (message: string, remediation: string): SpecFileRead => ({
  ok: false,
  problem: { message, remediation },
});

const notFound = (path: string): SpecFileRead =>
  refused(`crewhaus.yaml not found at ${path}`, FROM_HARNESS_ROOT);

const notRegular = (path: string): SpecFileRead =>
  refused(
    `crewhaus.yaml is not a regular file at ${path}`,
    "replace it with a regular file that holds the spec",
  );

const unreadable = (path: string): SpecFileRead =>
  refused(
    `crewhaus.yaml is unreadable at ${path}`,
    "make the file readable by the account that starts the harness",
  );

/** Read the spec at `path`. Never waits and never throws. */
export function readSpecFile(path: string): SpecFileRead {
  const read = readRegularFile(path, PREFLIGHT_SPEC_MAX_BYTES);
  if (read.kind === "read") return { ok: true, text: read.text };
  if (read.kind === "absent") return notFound(path);
  switch (read.why) {
    case "directory":
    case "not-regular":
      return notRegular(path);
    case "too-large":
      return refused(
        `crewhaus.yaml is larger than ${PREFLIGHT_SPEC_MAX_BYTES / (1024 * 1024)} MiB at ${path}`,
        "keep the spec under the limit: move data out of crewhaus.yaml into files the harness reads",
      );
    default:
      return unreadable(path);
  }
}
