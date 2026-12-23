/**
 * keychain backend — the OS credential store, through a port shaped like `Bun.secrets`
 * (`get`, `set`, `delete`), which the caller passes: a library never reaches for the
 * OS store on its own, so a test never touches the real one.
 *
 * Every name is kept under one service (`ai.crewhaus.home` for Home) and, when a
 * namespace is given, as `<namespace>/<name>`, so two Homes on one computer never read
 * each other's secrets. The OS store cannot list its entries, so this backend has no
 * `list()`.
 *
 * `createHomeSecrets` keeps Home's secrets in the keychain when a probe value round-trips
 * through it, else in a file per secret under `<hangarRoot>/secrets/` (directory 0700,
 * files 0600). The probe writes to the keychain, so it runs before the first secret is
 * stored and never for a read or a removal. `storeOf` says where a secret is, so a view can
 * say the weaker one plainly. An empty file per name under `<hangarRoot>/secrets/.keychain/`
 * says the keychain was given that name, so a keychain that refuses a delete is taken for one
 * that still holds the secret only where it can.
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type SecretValue,
  type Secrets,
  type SecretsBackend,
  SecretsError,
  createSecrets,
} from "../index";
import { createFileBackend } from "./file";

/** The part of `Bun.secrets` this backend uses. Tests inject one; the CLI passes `Bun.secrets`. */
export type KeychainPort = {
  get(options: { readonly service: string; readonly name: string }): Promise<string | null>;
  set(options: {
    readonly service: string;
    readonly name: string;
    readonly value: string;
  }): Promise<void>;
  delete(options: { readonly service: string; readonly name: string }): Promise<boolean>;
};

/** The keychain service Home keeps its secrets under. */
export const HOME_KEYCHAIN_SERVICE = "ai.crewhaus.home";

const NAME_RE = /^[A-Za-z0-9_.-]+$/;

export function createKeychainBackend(opts: {
  readonly service: string;
  readonly store: KeychainPort;
  /** Kept in front of every name, `<namespace>/<name>`. */
  readonly namespace?: string;
}): SecretsBackend {
  const nameOf = (name: string): string => {
    if (!NAME_RE.test(name)) {
      throw new SecretsError("invalid secret name (must match [A-Za-z0-9_.-]+)");
    }
    return opts.namespace === undefined ? name : `${opts.namespace}/${name}`;
  };
  return {
    id: "keychain",
    async get(name: string): Promise<SecretValue> {
      const key = nameOf(name);
      let value: string | null;
      try {
        value = await opts.store.get({ service: opts.service, name: key });
      } catch (err) {
        throw new SecretsError("keychain read failed", err);
      }
      if (value === null || value === undefined) {
        throw new SecretsError("keychain read failed (not found)");
      }
      return value;
    },
    async rotate(name: string, rotateOpts): Promise<SecretValue> {
      const key = nameOf(name);
      const value = rotateOpts?.newValue ?? randomHex(32);
      try {
        await opts.store.set({ service: opts.service, name: key, value });
      } catch (err) {
        throw new SecretsError("keychain write failed", err);
      }
      return value;
    },
    async delete(name: string): Promise<boolean> {
      const key = nameOf(name);
      try {
        return (await opts.store.delete({ service: opts.service, name: key })) === true;
      } catch (err) {
        throw new SecretsError("keychain delete failed", err);
      }
    },
  };
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A short, stable name for one Home root: its real path's digest. */
function rootNamespace(hangarRoot: string): string {
  let real = hangarRoot;
  try {
    real = realpathSync(hangarRoot);
  } catch {
    // A root not made yet is named by the path it will have.
  }
  return createHash("sha256").update(real).digest("hex").slice(0, 16);
}

/** Whether a value written to the keychain reads back the same, and is removed again. */
async function roundTrips(backend: SecretsBackend): Promise<boolean> {
  const probe = `probe-${randomHex(8)}`;
  const value = randomHex(16);
  try {
    await backend.rotate(probe, { newValue: value });
    const back = await backend.get(probe);
    await backend.delete?.(probe);
    return back === value;
  } catch {
    try {
      await backend.delete?.(probe);
    } catch {
      // The store is not usable; nothing was kept that can be removed.
    }
    return false;
  }
}

/** Where Home keeps one secret. */
export type HomeSecretStore = "keychain" | "file";

/** Home's secret store. */
export type HomeSecrets = Secrets & {
  /** Where the named secret is kept, or `undefined` when it is in neither place. Reads only. */
  readonly storeOf: (name: string) => Promise<HomeSecretStore | undefined>;
};

/**
 * Home's secret store: the OS keychain when `keychain` is given and a probe round-trips
 * through it, else one 0600 file per secret under `<hangarRoot>/secrets/`.
 *
 * The probe runs once, before the first secret is stored: opening the store and reading from
 * it write nothing to the keychain. Storing a secret in the keychain removes its file, so a
 * file that is there holds the newest value, and it is read first.
 *
 * Deleting a secret deletes it from both places. The keychain is always asked, whether or
 * not it takes new secrets now. A delete it refuses is an error when it was given that name
 * before, because it may still hold the secret; a name it was never given is in no keychain.
 */
export async function createHomeSecrets(
  hangarRoot: string,
  opts: { readonly keychain?: KeychainPort } = {},
): Promise<HomeSecrets> {
  const files = createFileBackend({ rootDir: join(hangarRoot, "secrets") });
  const given = keychainNames(join(hangarRoot, "secrets", ".keychain"));
  if (opts.keychain === undefined) {
    const only: SecretsBackend = {
      ...files,
      async delete(name) {
        const gone = await files.delete?.(name);
        if (given.has(name)) throw mayStillHold();
        return gone === true;
      },
    };
    return Object.assign(createSecrets({ backend: only }), {
      storeOf: async (name: string) => ((await holds(files, name)) ? ("file" as const) : undefined),
    });
  }
  const keychain = createKeychainBackend({
    service: HOME_KEYCHAIN_SERVICE,
    store: opts.keychain,
    namespace: rootNamespace(hangarRoot),
  });
  let probed: Promise<boolean> | undefined;
  const usable = (): Promise<boolean> => {
    probed ??= roundTrips(keychain);
    return probed;
  };
  const backend: SecretsBackend = {
    id: "keychain",
    async get(name) {
      try {
        return await files.get(name);
      } catch (err) {
        // A file that is there and cannot be read is not passed over for an older value.
        if (!(err instanceof SecretsError)) throw err;
        return keychain.get(name);
      }
    },
    async rotate(name, rotateOpts) {
      if (!(await usable())) return files.rotate(name, rotateOpts);
      // Before the value, so no value is in the keychain without it.
      given.add(name);
      const value = await keychain.rotate(name, rotateOpts);
      await files.delete?.(name);
      return value;
    },
    async delete(name) {
      const [filed, kept] = await Promise.allSettled([
        files.delete?.(name),
        keychain.delete?.(name),
      ]);
      if (filed.status === "rejected") throw filed.reason;
      if (kept.status === "rejected") {
        if (given.has(name)) throw mayStillHold(kept.reason);
        return filed.value === true;
      }
      given.remove(name);
      return filed.value === true || kept.value === true;
    },
  };
  return Object.assign(createSecrets({ backend }), {
    storeOf: async (name: string) =>
      (await holds(files, name))
        ? ("file" as const)
        : (await holds(keychain, name))
          ? ("keychain" as const)
          : undefined,
  });
}

const mayStillHold = (cause?: unknown): SecretsError =>
  new SecretsError("the keychain did not answer, so a copy it holds may still be there", cause);

/** The names the keychain was given and did not confirm deleting: one empty 0600 file each. */
function keychainNames(dir: string) {
  return {
    add(name: string): void {
      if (!NAME_RE.test(name)) throw new SecretsError("invalid secret name");
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(join(dir, name), "", { mode: 0o600, flag: "wx" });
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code === "EEXIST") return;
        throw new SecretsError("the keychain's list of names cannot be written", err);
      }
    },
    /** Whether the keychain may hold `name`; one that cannot be looked up may. */
    has(name: string): boolean {
      try {
        lstatSync(join(dir, name));
        return true;
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        return code !== "ENOENT" && code !== "ENOTDIR";
      }
    },
    remove(name: string): void {
      try {
        rmSync(join(dir, name), { force: true });
      } catch {
        // The name stays listed: the next delete asks the keychain again.
      }
    },
  };
}

async function holds(backend: SecretsBackend, name: string): Promise<boolean> {
  try {
    await backend.get(name);
    return true;
  } catch {
    return false;
  }
}
