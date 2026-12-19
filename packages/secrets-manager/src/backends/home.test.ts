/**
 * Home's secret store: the keychain when it round-trips, else owner-only files under
 * `<hangarRoot>/secrets/`, and `storeOf` says which. Reading never writes. A write never goes
 * through a link.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOME_KEYCHAIN_SERVICE, type KeychainPort, createHomeSecrets } from "../index";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "home-secrets-"));
  roots.push(dir);
  return dir;
}

/** An in-memory store shaped like `Bun.secrets`, counting its calls. */
function fakeKeychain(options: { readonly broken?: boolean } = {}) {
  const entries = new Map<string, string>();
  const calls: string[] = [];
  const port: KeychainPort = {
    get: async ({ service, name }) => {
      calls.push(`get ${service} ${name}`);
      if (options.broken === true) throw new Error("no keychain here");
      return entries.get(`${service}|${name}`) ?? null;
    },
    set: async ({ service, name, value }) => {
      calls.push(`set ${service} ${name}`);
      if (options.broken === true) throw new Error("no keychain here");
      entries.set(`${service}|${name}`, value);
    },
    delete: async ({ service, name }) => {
      calls.push(`delete ${service} ${name}`);
      if (options.broken === true) throw new Error("no keychain here");
      return entries.delete(`${service}|${name}`);
    },
  };
  return { port, entries, calls };
}

const modeOf = (path: string): number => statSync(path).mode & 0o777;

describe("createHomeSecrets", () => {
  test("a keychain that round-trips is used, under Home's service and this root's namespace", async () => {
    const root = tempRoot();
    const keychain = fakeKeychain();
    const secrets = await createHomeSecrets(root, { keychain: keychain.port });
    await secrets.rotate("github-app.1.webhook", { newValue: "value-one" });
    expect(await secrets.storeOf("github-app.1.webhook")).toBe("keychain");
    // The probe left nothing behind.
    expect(keychain.entries.size).toBe(1);
    expect(await secrets.get("github-app.1.webhook")).toBe("value-one");
    const [key] = [...keychain.entries.keys()];
    expect(key?.startsWith(`${HOME_KEYCHAIN_SERVICE}|`)).toBe(true);
    expect(key?.endsWith("/github-app.1.webhook")).toBe(true);
    // Nothing was written under Home's root.
    expect(existsSync(join(root, "secrets"))).toBe(false);
    expect(await secrets.delete("github-app.1.webhook")).toBe(true);
    expect(keychain.entries.size).toBe(0);
    await expect(secrets.get("github-app.1.webhook")).rejects.toThrow("not found");
  });

  test("opening the store and reading from it write nothing to the keychain", async () => {
    const root = tempRoot();
    const keychain = fakeKeychain();
    const first = await createHomeSecrets(root, { keychain: keychain.port });
    await first.rotate("github-app.1.pem", { newValue: "the key" });
    keychain.calls.length = 0;
    const secrets = await createHomeSecrets(root, { keychain: keychain.port });
    expect(await secrets.get("github-app.1.pem")).toBe("the key");
    expect(await secrets.storeOf("github-app.1.pem")).toBe("keychain");
    expect(await secrets.storeOf("github-app.1.client")).toBeUndefined();
    await expect(secrets.get("github-app.1.client")).rejects.toThrow("not found");
    expect(keychain.calls.length).toBeGreaterThan(0);
    expect(keychain.calls.filter((c) => !c.startsWith("get "))).toEqual([]);
    expect(existsSync(join(root, "secrets"))).toBe(false);
  });

  test("a secret kept in a file is read from it, and storing it in the keychain removes the file", async () => {
    const root = tempRoot();
    await (await createHomeSecrets(root)).rotate("github-app.1.pem", { newValue: "in a file" });
    const keychain = fakeKeychain();
    const secrets = await createHomeSecrets(root, { keychain: keychain.port });
    expect(await secrets.storeOf("github-app.1.pem")).toBe("file");
    expect(await secrets.get("github-app.1.pem")).toBe("in a file");
    await secrets.rotate("github-app.1.pem", { newValue: "in the keychain" });
    expect(await secrets.storeOf("github-app.1.pem")).toBe("keychain");
    expect(await secrets.get("github-app.1.pem")).toBe("in the keychain");
    expect(readdirSync(join(root, "secrets"))).toEqual([]);
    expect(await secrets.delete("github-app.1.pem")).toBe(true);
    expect(await secrets.storeOf("github-app.1.pem")).toBeUndefined();
  });

  test("two Homes on one computer keep their keychain entries apart", async () => {
    const keychain = fakeKeychain();
    const a = await createHomeSecrets(tempRoot(), { keychain: keychain.port });
    const b = await createHomeSecrets(tempRoot(), { keychain: keychain.port });
    await a.rotate("same", { newValue: "from-a" });
    await expect(b.get("same")).rejects.toThrow("not found");
  });

  test("a delete asks the keychain whatever it holds, and throws when it does not answer", async () => {
    const root = tempRoot();
    const state = { broken: false };
    const keychain = fakeKeychain(state);
    const secrets = await createHomeSecrets(root, { keychain: keychain.port });
    await secrets.rotate("github-app.1.pem", { newValue: "in the keychain" });
    // A locked keychain still holds its copy, so the secret is not called deleted.
    state.broken = true;
    await expect(secrets.delete("github-app.1.pem")).rejects.toThrow("keychain did not answer");
    expect(keychain.entries.size).toBe(1);
    state.broken = false;
    expect(await secrets.delete("github-app.1.pem")).toBe(true);
    expect(keychain.entries.size).toBe(0);
    expect(await secrets.delete("github-app.1.pem")).toBe(false);
  });

  for (const [what, keychain] of [
    ["no keychain", undefined],
    ["a keychain that cannot store", fakeKeychain({ broken: true }).port],
  ] as const) {
    test(`${what}: owner-only files under the root, and the store says so`, async () => {
      const root = tempRoot();
      const secrets = await createHomeSecrets(
        root,
        keychain === undefined ? {} : { keychain: keychain },
      );
      await secrets.rotate("github-app.7.pem", { newValue: "pem-bytes" });
      expect(await secrets.storeOf("github-app.7.pem")).toBe("file");
      const dir = join(root, "secrets");
      if (process.platform !== "win32") {
        expect(modeOf(dir)).toBe(0o700);
        expect(modeOf(join(dir, "github-app.7.pem"))).toBe(0o600);
      }
      expect(await secrets.get("github-app.7.pem")).toBe("pem-bytes");
      // The file goes either way; a keychain that does not answer may still hold a copy.
      const deleted = secrets.delete("github-app.7.pem");
      if (keychain === undefined) expect(await deleted).toBe(true);
      else await expect(deleted).rejects.toThrow("keychain did not answer");
      expect(readdirSync(dir)).toEqual([]);
    });
  }

  test("a write never goes through a link and leaves no temp file", async () => {
    const root = tempRoot();
    const outside = tempRoot();
    const target = join(outside, "victim.txt");
    writeFileSync(target, "outside bytes");
    const dir = join(root, "secrets");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const link = join(dir, "github-app.9.client.tmp");
    symlinkSync(target, link);
    const secrets = await createHomeSecrets(root);
    await secrets.rotate("github-app.9.client", { newValue: "the new value" });
    expect(readFileSync(join(dir, "github-app.9.client"), "utf8")).toBe("the new value");
    expect(readFileSync(target, "utf8")).toBe("outside bytes");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    // Only the secret and the planted link: no temp file of this write is left.
    expect(readdirSync(dir).sort()).toEqual(["github-app.9.client", "github-app.9.client.tmp"]);
  });
});
