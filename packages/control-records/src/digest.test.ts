import { afterAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isStoredActor } from "@crewhaus/control-contract";
import {
  LOCAL_ACTOR_LABEL,
  PERSONAL_ITEM_LABEL,
  RUN_SUBJECT_LABEL,
  ensureDigestKey,
  followDigestKey,
  keyedDigest,
  personalItemDigest,
  readDigestKey,
  rotateDigestKey,
  storedLocalActor,
  storedLocalActorNow,
  subjectRefOf,
} from "./digest";
import { controlPaths } from "./paths";
import { controlFile, plant, removeTempDirs, tempDir } from "./test-helpers";

afterAll(removeTempDirs);

const FIXED_KEY = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

function harnessWithKey(hex: string = FIXED_KEY): string {
  const root = tempDir();
  plant(controlFile(root, "keys/digest.key"), `${hex}\n`);
  return root;
}

async function keyOf(root: string): Promise<CryptoKey> {
  const read = await readDigestKey(root);
  if (read.state !== "present") throw new Error(read.state);
  return read.hmac;
}

describe("keyedDigest", () => {
  test("a known answer: HMAC-SHA256 hex over the exact JSON array, a format that is pinned", async () => {
    const key = await keyOf(harnessWithKey());
    const expected = createHmac("sha256", Buffer.from(FIXED_KEY, "hex"))
      .update(JSON.stringify(["label", "one", "two"]))
      .digest("hex");
    expect(await keyedDigest(key, "label", ["one", "two"])).toBe(expected);
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
  });

  test("the text is hashed as UTF-8", async () => {
    const key = await keyOf(harnessWithKey());
    const expected = createHmac("sha256", Buffer.from(FIXED_KEY, "hex"))
      .update(Buffer.from(JSON.stringify(["l", "é"]), "utf8"))
      .digest("hex");
    expect(await keyedDigest(key, "l", ["é"])).toBe(expected);
  });

  test("length-safe: moving a boundary changes the digest", async () => {
    const key = await keyOf(harnessWithKey());
    expect(await keyedDigest(key, "a", ["bc"])).not.toBe(await keyedDigest(key, "ab", ["c"]));
    expect(await keyedDigest(key, "l", ["a", "b"])).not.toBe(await keyedDigest(key, "l", ["ab"]));
  });

  test("another label or another harness's key gives another digest", async () => {
    const key = await keyOf(harnessWithKey());
    const other = await keyOf(harnessWithKey("ff".repeat(32)));
    expect(await keyedDigest(key, "input", ["x"])).not.toBe(
      await keyedDigest(key, "places", ["x"]),
    );
    expect(await keyedDigest(key, "input", ["x"])).not.toBe(
      await keyedDigest(other, "input", ["x"]),
    );
  });

  test("an unlinked actor's digest is a stored actor", async () => {
    const key = await keyOf(harnessWithKey());
    const digest = await keyedDigest(key, "local-actor", ["max@laptop"]);
    expect(isStoredActor(`local:#${digest}`)).toBe(true);
    expect(isStoredActor("local:max@laptop")).toBe(false);
  });
});

describe("the key file", () => {
  test("reading on a fresh harness is absent, and creates nothing", async () => {
    const root = tempDir();
    expect(await readDigestKey(root)).toEqual({ state: "absent" });
    expect(readdirSync(root)).toEqual([]);
  });

  test("ensure creates 64 lowercase hex and a newline, owner-only", async () => {
    const root = tempDir();
    const created = await ensureDigestKey(root);
    expect(created.state).toBe("present");
    const path = controlFile(root, "keys/digest.key");
    expect(readFileSync(path, "utf8")).toMatch(/^[0-9a-f]{64}\n$/);
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(controlFile(root, "keys")).mode & 0o777).toBe(0o700);
    }
  });

  test("the key ensure returns is the key on disk", async () => {
    const root = tempDir();
    const created = await ensureDigestKey(root);
    if (created.state !== "present") throw new Error(created.state);
    const hex = readFileSync(controlFile(root, "keys/digest.key"), "utf8").trim();
    const expected = createHmac("sha256", Buffer.from(hex, "hex"))
      .update(JSON.stringify(["l", "x"]))
      .digest("hex");
    expect(await keyedDigest(created.hmac, "l", ["x"])).toBe(expected);
    expect(await keyedDigest(await keyOf(root), "l", ["x"])).toBe(expected);
  });

  test("two concurrent ensures make one file and one key", async () => {
    const root = tempDir();
    const [a, b] = await Promise.all([ensureDigestKey(root), ensureDigestKey(root)]);
    if (a.state !== "present" || b.state !== "present") throw new Error("not present");
    expect(await keyedDigest(a.hmac, "l", ["x"])).toBe(await keyedDigest(b.hmac, "l", ["x"]));
    expect(readdirSync(controlFile(root, "keys"))).toEqual(["digest.key"]);
  });

  test("a later ensure returns the same key", async () => {
    const root = tempDir();
    const first = await ensureDigestKey(root);
    const before = readFileSync(controlFile(root, "keys/digest.key"), "utf8");
    const second = await ensureDigestKey(root);
    if (first.state !== "present" || second.state !== "present") throw new Error("not present");
    expect(readFileSync(controlFile(root, "keys/digest.key"), "utf8")).toBe(before);
    expect(await keyedDigest(first.hmac, "l", ["x"])).toBe(
      await keyedDigest(second.hmac, "l", ["x"]),
    );
  });

  test("an unreadable key is refused, not replaced", async () => {
    for (const body of [
      "short\n",
      "",
      `${"AB".repeat(32)}\n`,
      `${"ab".repeat(32)}`,
      "é".repeat(33),
    ]) {
      const root = tempDir();
      const path = controlFile(root, "keys/digest.key");
      plant(path, body);
      const read = await readDigestKey(root);
      expect(read.state).toBe("unreadable");
      const ensured = await ensureDigestKey(root);
      expect(ensured.state).toBe("unreadable");
      expect(readFileSync(path, "utf8")).toBe(body);
    }
  });

  test("a directory at the name is refused, not replaced", async () => {
    const root = tempDir();
    mkdirSync(controlFile(root, "keys/digest.key"), { recursive: true });
    expect((await ensureDigestKey(root)).state).toBe("unreadable");
    expect(statSync(controlFile(root, "keys/digest.key")).isDirectory()).toBe(true);
  });

  test("a refusal names the file, never the key's bytes", async () => {
    const root = harnessWithKey("zz".repeat(32));
    const read = await readDigestKey(root);
    if (read.state !== "unreadable") throw new Error(read.state);
    expect(read.reason).toContain("digest.key");
    expect(read.reason).not.toContain("zzzz");
    expect(existsSync(controlFile(root, "keys/digest.key"))).toBe(true);
  });
});

describe("a key file named by the caller", () => {
  const OTHER = "access/keys/subject.key";

  test("ensure creates it at that path, owner-only, and leaves the default path alone", async () => {
    const root = tempDir();
    const created = await ensureDigestKey(root, { file: OTHER });
    expect(created.state).toBe("present");
    expect(readFileSync(join(root, OTHER), "utf8")).toMatch(/^[0-9a-f]{64}\n$/);
    expect(existsSync(controlFile(root, "keys/digest.key"))).toBe(false);
    expect(await readDigestKey(root)).toEqual({ state: "absent" });
    if (process.platform !== "win32") {
      expect(statSync(join(root, OTHER)).mode & 0o777).toBe(0o600);
      expect(statSync(join(root, "access", "keys")).mode & 0o777).toBe(0o700);
    }
  });

  test("read finds it, creates nothing when it is absent, and keys stay apart", async () => {
    const root = tempDir();
    expect(await readDigestKey(root, { file: OTHER })).toEqual({ state: "absent" });
    expect(readdirSync(root)).toEqual([]);
    const named = await ensureDigestKey(root, { file: OTHER });
    const fallback = await ensureDigestKey(root);
    if (named.state !== "present" || fallback.state !== "present") throw new Error("absent");
    const again = await readDigestKey(root, { file: OTHER });
    if (again.state !== "present") throw new Error(again.state);
    expect(await keyedDigest(again.hmac, "l", ["x"])).toBe(
      await keyedDigest(named.hmac, "l", ["x"]),
    );
    expect(await keyedDigest(named.hmac, "l", ["x"])).not.toBe(
      await keyedDigest(fallback.hmac, "l", ["x"]),
    );
  });

  test("an unreadable named key is refused, not replaced, and the reason names its file", async () => {
    const root = tempDir();
    plant(join(root, OTHER), "short\n");
    const read = await readDigestKey(root, { file: OTHER });
    if (read.state !== "unreadable") throw new Error(read.state);
    expect(read.reason).toContain("subject.key");
    expect((await ensureDigestKey(root, { file: OTHER })).state).toBe("unreadable");
    expect(readFileSync(join(root, OTHER), "utf8")).toBe("short\n");
  });

  test("a named path that leaves the root is refused", async () => {
    const root = tempDir();
    const ensured = await ensureDigestKey(root, { file: "../outside.key" });
    expect(ensured.state).toBe("unreadable");
    expect(existsSync(join(root, "..", "outside.key"))).toBe(false);
  });
});

test("a personal item's handle is pinned: its label, and its 16 hex under a fixed key", async () => {
  expect(PERSONAL_ITEM_LABEL).toBe("personal-item");
  const key = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(32).fill(1),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  expect(await personalItemDigest(key, "mem_0123456789abcdef")).toBe("ae12f8dbfd42b569");
});

describe("storedLocalActor", () => {
  test("the label is pinned, and so is the digest under a fixed key", async () => {
    expect(LOCAL_ACTOR_LABEL).toBe("local-actor");
    const raw = new Uint8Array(32).fill(1);
    const key = await crypto.subtle.importKey(
      "raw",
      raw,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    expect(await storedLocalActor(key, "local:sam@laptop")).toBe(
      "local:#b13afd6724b52ab82fabaee2108b1eb64397fdc5fcdd2601d6c082cd1464af98",
    );
  });

  test("it is the keyed digest under the label, a stored actor, and never the raw actor", async () => {
    const key = await keyOf(harnessWithKey());
    const stored = await storedLocalActor(key, "local:max@laptop");
    expect(stored).toBe(`local:#${await keyedDigest(key, "local-actor", ["local:max@laptop"])}`);
    expect(isStoredActor(stored)).toBe(true);
    expect(stored).not.toContain("max");
    const other = await keyOf(harnessWithKey("ff".repeat(32)));
    expect(await storedLocalActor(other, "local:max@laptop")).not.toBe(stored);
  });
});

describe("storedLocalActorNow", () => {
  test("it is what storedLocalActor answers under the same root's key, a named file's included", async () => {
    const actor = "local:zo\u00eb@laptop";
    const root = harnessWithKey();
    expect(storedLocalActorNow(root, actor)).toBe(await storedLocalActor(await keyOf(root), actor));
    const file = join("other", "named.key");
    const made = await ensureDigestKey(root, { file });
    if (made.state !== "present") throw new Error(made.reason);
    const named = storedLocalActorNow(root, actor, { file });
    expect(named).toBe(await storedLocalActor(made.hmac, actor));
    expect(named).not.toBe(storedLocalActorNow(root, actor));
  });

  test("with no key, or one that can't be read, it tells nothing and makes none", () => {
    const root = tempDir();
    expect(storedLocalActorNow(root, "local:sam@laptop")).toBeUndefined();
    expect(readdirSync(root)).toEqual([]);
    expect(storedLocalActorNow(harnessWithKey("short"), "local:sam@laptop")).toBeUndefined();
  });
});

describe("subjectRefOf", () => {
  const SUBJECT = "app:tenant-a:user-7";

  test("the label is pinned, and so is the digest under a fixed subject key", async () => {
    expect(RUN_SUBJECT_LABEL).toBe("run-subject");
    const root = tempDir();
    plant(join(root, controlPaths(root).subjectKeyFile), `${FIXED_KEY}\n`);
    const expected = createHmac("sha256", Buffer.from(FIXED_KEY, "hex"))
      .update(JSON.stringify(["run-subject", SUBJECT]))
      .digest("hex");
    expect(await subjectRefOf(root, SUBJECT)).toBe(expected);
  });

  test("64 hex, stable under one key, made under its own key file and never the digest key", async () => {
    const root = tempDir();
    const ref = await subjectRefOf(root, SUBJECT);
    expect(ref).toMatch(/^[0-9a-f]{64}$/);
    expect(ref).not.toContain("user-7");
    expect(await subjectRefOf(root, SUBJECT)).toBe(ref);
    const keyFile = join(root, controlPaths(root).subjectKeyFile);
    expect(existsSync(keyFile)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    }
    expect(existsSync(join(root, controlPaths(root).digestKeyFile))).toBe(false);
    expect(await subjectRefOf(root, "app:tenant-a:user-8")).not.toBe(ref);
  });

  test("another harness's subject key gives another digest", async () => {
    const one = await subjectRefOf(tempDir(), SUBJECT);
    const two = await subjectRefOf(tempDir(), SUBJECT);
    expect(one).not.toBe(two);
  });

  test("a subject key that cannot be read rejects, naming the file", async () => {
    const root = tempDir();
    plant(join(root, controlPaths(root).subjectKeyFile), "short\n");
    await expect(subjectRefOf(root, SUBJECT)).rejects.toThrow("subject.key");
  });
});

describe("rotateDigestKey", () => {
  test("a fresh key: digests and stored actors made before join none made after, and the old bytes are gone", async () => {
    const root = harnessWithKey();
    chmodSync(join(root, controlPaths(root).digestKeyFile), 0o600);
    const before = await keyOf(root);
    const digest = await keyedDigest(before, "label", ["one"]);
    const actor = await storedLocalActor(before, "local:sam@laptop");
    expect(await rotateDigestKey(root)).toEqual({ rotated: true });
    const after = await keyOf(root);
    expect(await keyedDigest(after, "label", ["one"])).not.toBe(digest);
    expect(await storedLocalActor(after, "local:sam@laptop")).not.toBe(actor);
    const file = join(root, controlPaths(root).digestKeyFile);
    expect(readFileSync(file, "utf8")).not.toContain(FIXED_KEY);
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    // Nothing beside it keeps the old key.
    for (const name of readdirSync(join(root, controlPaths(root).controlDir, "keys"))) {
      expect(
        readFileSync(join(root, controlPaths(root).controlDir, "keys", name), "utf8"),
      ).not.toContain(FIXED_KEY);
    }
  });

  test("another key file under its own lock, and a root with no key is left without one", async () => {
    const root = tempDir();
    plant(join(root, "approvals.d", "keys", "digest.key"), `${FIXED_KEY}\n`);
    const file = join("approvals.d", "keys", "digest.key");
    expect(await rotateDigestKey(root, { file, lock: join("approvals.d", "lock") })).toEqual({
      rotated: true,
    });
    expect(readFileSync(join(root, file), "utf8")).not.toContain(FIXED_KEY);
    const bare = tempDir();
    expect(await rotateDigestKey(bare)).toEqual({ rotated: false });
    expect((await readDigestKey(bare)).state).toBe("absent");
  });
});

describe("followDigestKey", () => {
  const rel = (root: string) => controlPaths(root).digestKeyFile;

  test("reads once for calls made at once, and only the first may make the key", async () => {
    const root = tempDir();
    const asked: boolean[] = [];
    const key = followDigestKey({
      root,
      read: (first) => {
        asked.push(first);
        return first ? ensureDigestKey(root) : readDigestKey(root);
      },
    });
    const [one, two] = await Promise.all([key(), key()]);
    expect(one).toBeDefined();
    expect(two).toBeDefined();
    const again = await key();
    expect(await key()).toBe(again as CryptoKey);
    expect(asked[0]).toBe(true);
    expect(asked.slice(1).every((first) => !first)).toBe(true);
    // Gone later, it is not made again.
    const reads = asked.length;
    rmSync(join(root, rel(root)));
    expect([await key(), await key(), asked.length]).toEqual([undefined, undefined, reads]);
    expect(existsSync(join(root, rel(root)))).toBe(false);
  });

  test("a file that is no key gives none, and is read again only once it changed", async () => {
    const root = tempDir();
    await ensureDigestKey(root);
    let reads = 0;
    const key = followDigestKey({
      root,
      read: () => {
        reads += 1;
        return readDigestKey(root);
      },
    });
    const good = readFileSync(join(root, rel(root)), "utf8");
    writeFileSync(join(root, rel(root)), "not a key");
    expect([await key(), await key(), reads]).toEqual([undefined, undefined, 1]);
    writeFileSync(join(root, rel(root)), good);
    expect(await key()).toBeDefined();
    expect(reads).toBe(2);
  });
});
