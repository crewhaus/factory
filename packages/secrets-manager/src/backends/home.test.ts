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
    // Under Home's root is its name, and nothing of its value.
    const names = join(root, "secrets", ".keychain");
    expect(readdirSync(join(root, "secrets"))).toEqual([".keychain"]);
    expect(readdirSync(names)).toEqual(["github-app.1.webhook"]);
    expect(readFileSync(join(names, "github-app.1.webhook"), "utf8")).toBe("");
    if (process.platform !== "win32") {
      expect(modeOf(names)).toBe(0o700);
      expect(modeOf(join(names, "github-app.1.webhook"))).toBe(0o600);
    }
    expect(await secrets.delete("github-app.1.webhook")).toBe(true);
    expect(keychain.entries.size).toBe(0);
    expect(readdirSync(names)).toEqual([]);
    await expect(secrets.get("github-app.1.webhook")).rejects.toThrow("not found");
  });

  test("opening the store and reading from it write nothing to the keychain", async () => {
    const root = tempRoot();
    const keychain = fakeKeychain();
    const first = await createHomeSecrets(root, { keychain: keychain.port });
    await first.rotate("github-app.1.pem", { newValue: "the key" });
    keychain.calls.length = 0;
    const before = readdirSync(join(root, "secrets"), { recursive: true });
    const secrets = await createHomeSecrets(root, { keychain: keychain.port });
    expect(await secrets.get("github-app.1.pem")).toBe("the key");
    expect(await secrets.storeOf("github-app.1.pem")).toBe("keychain");
    expect(await secrets.storeOf("github-app.1.client")).toBeUndefined();
    await expect(secrets.get("github-app.1.client")).rejects.toThrow("not found");
    expect(keychain.calls.length).toBeGreaterThan(0);
    expect(keychain.calls.filter((c) => !c.startsWith("get "))).toEqual([]);
    expect(readdirSync(join(root, "secrets"), { recursive: true })).toEqual(before);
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
    expect(existsSync(join(root, "secrets", "github-app.1.pem"))).toBe(false);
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

  test("a delete the keychain refuses fails only for a name the keychain was given", async () => {
    const root = tempRoot();
    const state = { broken: false };
    const keychain = fakeKeychain(state);
    const secrets = await createHomeSecrets(root, { keychain: keychain.port });
    await secrets.rotate("github-app.1.pem", { newValue: "in the keychain" });
    // A locked keychain still holds its copy, so the secret is not called deleted.
    state.broken = true;
    await expect(secrets.delete("github-app.1.pem")).rejects.toThrow("keychain did not answer");
    expect(keychain.entries.size).toBe(1);
    // A Home opened without a keychain cannot delete that copy either, and says so.
    const without = await createHomeSecrets(root);
    await expect(without.delete("github-app.1.pem")).rejects.toThrow("keychain did not answer");
    // A name it was never given is in no keychain, locked or not.
    expect(await secrets.delete("github-app.1.webhook")).toBe(false);
    // Neither is one that a Home with no keychain to use kept in a file.
    const filing = await createHomeSecrets(root, { keychain: fakeKeychain(state).port });
    await filing.rotate("github-app.2.pem", { newValue: "in a file" });
    expect(await filing.delete("github-app.2.pem")).toBe(true);
    // One that has a newer value in a file still has the older one in the keychain.
    await filing.rotate("github-app.1.pem", { newValue: "in a file" });
    await expect(filing.delete("github-app.1.pem")).rejects.toThrow("keychain did not answer");
    state.broken = false;
    expect(await secrets.delete("github-app.1.pem")).toBe(true);
    expect(keychain.entries.size).toBe(0);
    expect(await secrets.delete("github-app.1.pem")).toBe(false);
  });

  test("a keychain that kept the value and then failed is known to hold it when it refuses the delete", async () => {
    const root = tempRoot();
    const keychain = fakeKeychain();
    const name = "github-app.1.pem";
    let failing = true;
    const port: KeychainPort = {
      get: keychain.port.get,
      set: async (entry) => {
        await keychain.port.set(entry);
        if (failing && entry.name.endsWith(name)) throw new Error("it kept that, and failed");
      },
      delete: (entry) =>
        failing && entry.name.endsWith(name)
          ? Promise.reject(new Error("the keychain is locked"))
          : keychain.port.delete(entry),
    };
    const secrets = await createHomeSecrets(root, { keychain: port });
    await expect(secrets.rotate(name, { newValue: "a key" })).rejects.toThrow("write failed");
    expect([...keychain.entries.values()]).toEqual(["a key"]);
    await expect(secrets.delete(name)).rejects.toThrow("keychain did not answer");
    failing = false;
    expect(await secrets.delete(name)).toBe(true);
    expect(keychain.entries.size).toBe(0);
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
      expect(await secrets.delete("github-app.7.pem")).toBe(true);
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
