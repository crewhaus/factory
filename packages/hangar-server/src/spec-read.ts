/**
 * The one way Home reads a harness's spec file for a view: only a regular file is read,
 * the open never waits (a named pipe, a socket, a device or a directory reads as absent
 * at once), and a file past the cap is never parsed torn. A read here is a view; a write
 * path reads the file whole through its own writer.
 */
import { parseYamlOnly } from "@crewhaus/spec-patch/commit";
import { readTextCapped } from "./jsonl";

/** The most of a spec file a view reads. */
export const SPEC_FILE_MAX_BYTES = 16 * 1024 * 1024;

/**
 * A spec file's text, or `undefined` when it is missing, unreadable, not a regular file,
 * empty or larger than `maxBytes`.
 */
export function readSpecFile(
  path: string,
  maxBytes: number = SPEC_FILE_MAX_BYTES,
): string | undefined {
  const { text, truncated } = readTextCapped(path, maxBytes);
  return truncated || text === "" ? undefined : text;
}

/**
 * Whether a spec's text is a spec at all: YAML that parses, and holds fields. One a person is
 * half-way through typing, or that was cut short, is not, and says nothing about its harness.
 */
export function isSpecText(yamlText: string): boolean {
  try {
    const doc: unknown = parseYamlOnly(yamlText);
    return typeof doc === "object" && doc !== null && !Array.isArray(doc);
  } catch {
    return false;
  }
}
