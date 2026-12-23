/**
 * file backend — reads `<rootDir>/<name>` (mode 0o600 enforced on write).
 * Rotation is an atomic rewrite: the value is written to a new file of its
 * own, `.<name>.<random>.tmp` (created exclusively, so nothing already at
 * that name, a link included, is written through), then renamed over
 * `<name>`.
 *
 * The file content is the raw secret value (no JSON wrapper, no
 * trailing newline-stripping ambiguity). Whitespace is preserved as-is
 * for tokens that may legitimately contain it.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type SecretValue, type SecretsBackend, SecretsError } from "../index";

export type FileBackendOptions = {
  /** Default: `.crewhaus/secrets`. */
  readonly rootDir: string;
};

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function createFileBackend(opts: FileBackendOptions): SecretsBackend {
  const rootDir = opts.rootDir;

  function checkName(name: string): void {
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
      throw new SecretsError("invalid secret name (must match [A-Za-z0-9_.-]+)");
    }
  }

  function pathFor(name: string): string {
    checkName(name);
    return join(rootDir, name);
  }

  return {
    id: "file",
    async get(name: string): Promise<SecretValue> {
      const p = pathFor(name);
      if (!existsSync(p)) {
        throw new SecretsError("secret file read failed (not found)");
      }
      return readFileSync(p, "utf8");
    },
    async rotate(name: string, rotateOpts): Promise<SecretValue> {
      const p = pathFor(name);
      const newValue = rotateOpts?.newValue ?? generateRandomSecret();
      // Create the secrets root on first use so a fresh checkout can rotate a
      // secret without a raw ENOENT — recursive mkdir is a no-op when it
      // already exists. 0o700 keeps the directory owner-only, consistent with
      // the 0o600 secret files written into it.
      mkdirSync(rootDir, { recursive: true, mode: 0o700 });
      // A name no one can know in advance, created exclusively: an entry already at it
      // (a link included) is refused, never written through.
      const tmp = join(rootDir, `.${name}.${randomHex(16)}.tmp`);
      writeFileSync(tmp, newValue, { encoding: "utf8", mode: 0o600, flag: "wx" });
      try {
        renameSync(tmp, p);
      } catch (err) {
        try {
          unlinkSync(tmp);
        } catch {
          // Nothing more can be done; list() never shows a temp file.
        }
        throw err;
      }
      return newValue;
    },
    async delete(name: string): Promise<boolean> {
      const p = pathFor(name);
      try {
        unlinkSync(p);
        return true;
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code === "ENOENT") return false;
        throw new SecretsError("secret file delete failed", err);
      }
    },
    async list(): Promise<ReadonlyArray<string>> {
      if (!existsSync(rootDir)) return [];
      return readdirSync(rootDir).filter((f) => !f.endsWith(".tmp") && !f.startsWith("."));
    },
  };
}

function generateRandomSecret(): string {
  // 32 bytes hex → 64 chars; sufficient for tokens.
  return randomHex(32);
}
