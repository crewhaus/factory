/**
 * The `.env` writer — the ONLY path a value takes into a file.
 *
 * It sits beside the reader that builds every spawn environment
 * (`parseEnvText` / `unquoteEnvValue` in `spawn-contracts.ts`): the writer's
 * encoding and the reader's decoding are two halves of one format, and a
 * value must come back byte for byte. It moved here from
 * `@crewhaus/hangar-server`, which keeps thin wrappers that answer a refusal
 * as an HTTP 400, for one release.
 *
 * A refusal is an {@link EnvWriteError} whose message names the VARIABLE and
 * never the value. Every other failure (a filesystem error) is thrown as it
 * came, so a caller can tell "this value cannot be written" from "the write
 * failed".
 *
 * A write follows only a whole read, or finding no file there: it goes to a regular
 * file the chain reads (at most `ENV_FILE_MAX_BYTES`) or makes a new one, it never waits,
 * and in every other case nothing is written.
 */
import {
  constants,
  closeSync,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  openSync,
  writeSync,
} from "node:fs";
import { basename } from "node:path";
import { NO_WAIT_FLAGS } from "@crewhaus/tool-safety/regular-file";
import { ENV_FILE_MAX_BYTES, readEnvFileText } from "./env-read";
import { RESERVED_ENV_NAMES } from "./job-kinds";

/** A syntactically valid environment variable name. Checked before any name
 *  becomes an `.env` line or a grid column. */
export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** A live `KEY=` assignment, with or without an `export ` prefix. */
export const ENV_ASSIGN_RE = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=/;
/** A `# KEY=` commented stub — the line "unset" leaves behind. */
export const ENV_STUB_RE = /^[ \t]*#[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*=/;
const ENV_EXPORT_PREFIX_RE = /^[ \t]*export[ \t]+/;

/**
 * The writer refused: the name is not a variable name, the name is one CrewHaus
 * sets for the commands it starts (`RESERVED_ENV_NAMES`, in any letter case),
 * the value holds a character one `.env` line cannot represent, or the env file
 * is not a regular file, or is past the size the chain reads (or would be with
 * this line in it). The message names the variable, and the file by its base
 * name, and never the value.
 */
export class EnvWriteError extends Error {
  override readonly name = "EnvWriteError";
}

/** Encode a value as one `.env` scalar. Quoted whenever bare text would be
 *  re-read differently (whitespace, `#`, quotes); `\` and `"` escaped. */
function encodeEnvValue(value: string): string {
  if (value === "") return "";
  if (/^[A-Za-z0-9_./:@+-]+$/.test(value)) return value;
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Result of one env write — presence only, and deliberately so.
 *
 * The field is `variable`, not `key`: `maskDeep` redacts every value under a
 * key literally NAMED `key` (that is what keeps a spec's `api_key` out of a
 * response), so a field called `key` would come back as `[redacted]` and the
 * panel would lose the very NAME it is trying to report.
 */
export type EnvWriteResult = {
  readonly variable: string;
  /** `set` when a live assignment now exists, `commented-stub` after unset. */
  readonly state: "set" | "commented-stub";
  /** How the line got there. */
  readonly how: "replaced" | "uncommented" | "appended" | "commented";
  readonly file: string;
};

/**
 * Write `KEY=value` into `path`, the ONE writer for env values.
 *
 * Ordering and comments are preserved: an existing live assignment is
 * rewritten in place (keeping any `export ` prefix), a `# KEY=` stub is
 * promoted in place so the key stays where the operator left it, and only a
 * genuinely new key is appended. The file is written 0600 AND chmod'ed to
 * 0600 afterwards — the open's `mode` only applies at CREATION, so an
 * already-loose `.env` would otherwise stay loose.
 *
 * A name CrewHaus sets for the commands it starts (`RESERVED_ENV_NAMES`) is
 * refused in any letter case, before the file is read, so an env file never
 * speaks for those names; {@link unsetEnvVar} still comments such a line out.
 *
 * The value is a parameter and a local. It is never returned, never logged,
 * and never stored.
 */
export function upsertEnvVar(path: string, key: string, value: string): EnvWriteResult {
  if (!ENV_KEY_RE.test(key)) throw new EnvWriteError(`"${key}" is not a valid variable name`);
  if (RESERVED_ENV_NAMES.has(key.toUpperCase())) {
    throw new EnvWriteError(
      `${key} is set by CrewHaus for the commands it starts, never written to an env file`,
    );
  }
  if (value.includes("\n") || value.includes("\0")) {
    throw new EnvWriteError(`the value for ${key} contains a newline — .env cannot represent that`);
  }
  const lines = readEnvLines(path, key);
  const encoded = encodeEnvValue(value);
  let how: EnvWriteResult["how"] = "appended";
  let written = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    if (line.match(ENV_ASSIGN_RE)?.[1] === key) {
      const prefix = ENV_EXPORT_PREFIX_RE.test(line) ? "export " : "";
      lines[i] = `${prefix}${key}=${encoded}`;
      how = "replaced";
      written = true;
      break;
    }
    if (line.match(ENV_STUB_RE)?.[1] === key) {
      lines[i] = `${key}=${encoded}`;
      how = "uncommented";
      written = true;
      break;
    }
  }
  if (!written) appendEnvLine(lines, `${key}=${encoded}`);
  writeEnvFile(path, lines, key);
  return { variable: key, state: "set", how, file: basename(path) };
}

/**
 * Unset `key` by rewriting its line as a `# KEY=` stub.
 *
 * There is no delete. A removed line takes the requirement's NAME with it,
 * and the next doctor run has to rediscover it; a stub keeps the checklist
 * honest and is exactly what `doctor --fix` appends. Every valid name may be
 * unset, the ones {@link upsertEnvVar} refuses included.
 */
export function unsetEnvVar(path: string, key: string): EnvWriteResult {
  if (!ENV_KEY_RE.test(key)) throw new EnvWriteError(`"${key}" is not a valid variable name`);
  const lines = readEnvLines(path, key);
  let how: EnvWriteResult["how"] = "appended";
  let written = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    if (line.match(ENV_ASSIGN_RE)?.[1] === key) {
      lines[i] = `# ${key}=`;
      how = "commented";
      written = true;
      break;
    }
    if (line.match(ENV_STUB_RE)?.[1] === key) {
      how = "commented";
      written = true;
      break; // already a stub — idempotent
    }
  }
  if (!written) appendEnvLine(lines, `# ${key}=`);
  writeEnvFile(path, lines, key);
  return { variable: key, state: "commented-stub", how, file: basename(path) };
}

/**
 * The file's lines WITHOUT the empty element a trailing newline produces.
 *
 * `writeEnvFile` re-adds exactly one terminating newline, so carrying that
 * empty element through would append a blank line on every single write —
 * a `.env` that grows a line each time the operator touches a variable.
 *
 * No file has no lines. A file that is there and was not read whole throws, so
 * the write that would follow never replaces content it has not seen.
 */
function readEnvLines(path: string, key: string): string[] {
  const file = readEnvFileText(path);
  if (file.kind === "absent") return [];
  if (file.kind === "unreadable") {
    if (file.why === "not-regular") throw notRegular(path, key);
    if (file.why === "too-large") throw tooLarge(path, key);
    throw file.error ?? Object.assign(new Error("the env file is a directory"), { code: "EISDIR" });
  }
  if (file.text === "") return [];
  const lines = file.text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function notRegular(path: string, key: string): EnvWriteError {
  return new EnvWriteError(
    `${key} was not written: ${basename(path)} is not a regular file, and only a regular file is written`,
  );
}

function tooLarge(path: string, key: string): EnvWriteError {
  return new EnvWriteError(
    `${key} was not written: an env file is read up to ${ENV_FILE_MAX_BYTES / (1024 * 1024)} MiB, and ${basename(path)} is, or would be, larger`,
  );
}

function appendEnvLine(lines: string[], line: string): void {
  lines.push(line);
}

/**
 * Open for writing without waiting, making the file when there is none; a terminal at that
 * path never becomes this process's controlling terminal.
 */
const WRITE_FLAGS = constants.O_WRONLY | constants.O_CREAT | NO_WAIT_FLAGS;

/**
 * Replace the file's content with `lines`. The descriptor is checked before anything is
 * truncated or written, so only a regular file is ever changed. `key` is the variable a
 * refusal names.
 */
export function writeEnvFile(path: string, lines: readonly string[], key: string): void {
  const bytes = Buffer.from(`${lines.join("\n")}\n`, "utf8");
  // A file past the cap supplies nothing to a spawn, so a write never makes one.
  if (bytes.length > ENV_FILE_MAX_BYTES) throw tooLarge(path, key);
  const fd = openSync(path, WRITE_FLAGS, 0o600);
  try {
    if (!fstatSync(fd).isFile()) throw notRegular(path, key);
    ftruncateSync(fd, 0);
    let written = 0;
    while (written < bytes.length) {
      written += writeSync(fd, bytes, written, bytes.length - written, written);
    }
    try {
      // On the open file, never by its name: what is at the name by now may be another file.
      fchmodSync(fd, 0o600);
    } catch {
      // a filesystem without POSIX modes — the write itself still succeeded
    }
  } finally {
    closeSync(fd);
  }
}
