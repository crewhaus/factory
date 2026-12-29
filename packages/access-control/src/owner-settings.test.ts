/**
 * The owner's settings blocks: what Home will trust, checked field by field. A block that
 * is not right is refused with one line naming the file and the field; a base URL that is
 * not right is warned about and ignored; a write changes one block and nothing else.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  SETTINGS_FILENAME,
  homeAddressOf,
  modelConnectionOf,
  ownerSettingsProblem,
  readIngressSettings,
  readModelConnection,
  readOwnerSettings,
  writeOwnerBlock,
} from "./owner-settings";
import { removeTempDirs, tempDir } from "./test-helpers";

afterAll(removeTempDirs);

const OWNER = {
  access: {
    allowedHosts: ["home.example.test"],
    trustedProxy: {
      header: "X-Auth-User",
      peers: ["127.0.0.1/32"],
      hosts: ["proxy.example.test"],
      secretDigest: "a".repeat(64),
    },
  },
  links: { baseUrl: "https://home.example.test" },
};

function withSettings(body: unknown): string {
  const dir = tempDir();
  writeFileSync(join(dir, SETTINGS_FILENAME), JSON.stringify(body));
  return dir;
}

describe("readOwnerSettings", () => {
  test("a good block reads back, the header lower-cased", () => {
    const read = readOwnerSettings(withSettings(OWNER));
    if (!read.ok) throw new Error(read.reason);
    expect(read.settings).toEqual({
      trustedProxy: {
        header: "x-auth-user",
        peers: ["127.0.0.1/32"],
        hosts: ["proxy.example.test"],
        secretDigest: "a".repeat(64),
      },
      allowedHosts: ["home.example.test"],
      baseUrl: "https://home.example.test",
    });
    expect(read.warnings).toEqual([]);
  });

  test("no file, or a file that is not JSON, holds no owner settings", () => {
    expect(readOwnerSettings(tempDir())).toEqual({
      ok: true,
      settings: { allowedHosts: [] },
      warnings: [],
    });
    const dir = tempDir();
    writeFileSync(join(dir, SETTINGS_FILENAME), "{torn");
    expect(readOwnerSettings(dir).ok).toBe(true);
  });

  test.each([
    [{ access: "on" }, "access must be an object"],
    [
      { access: { trustedProxy: { ...OWNER.access.trustedProxy, peers: ["10.0.0.0/33"] } } },
      "access.trustedProxy.peers[0] is not a CIDR block",
    ],
    [
      { access: { trustedProxy: { ...OWNER.access.trustedProxy, header: "Authorization" } } },
      "access.trustedProxy.header names a header Home reserves",
    ],
    [
      { access: { trustedProxy: { ...OWNER.access.trustedProxy, header: "X-Forwarded-User" } } },
      "access.trustedProxy.header names a header Home reserves",
    ],
    [
      { access: { trustedProxy: { ...OWNER.access.trustedProxy, secretDigest: "nope" } } },
      "access.trustedProxy.secretDigest must be 64 lowercase hex characters",
    ],
    [
      { access: { trustedProxy: { header: "x-user", peers: [], hosts: [] } } },
      "access.trustedProxy needs a proof",
    ],
    [{ access: { allowedHosts: ["not a host"] } }, "access.allowedHosts[0] is not a host name"],
    [{ access: { auth: true } }, "access.auth is not a setting Home knows"],
  ])(
    "an access block that is not right is refused, naming the file and the field (%#)",
    (body, field) => {
      const dir = withSettings(body);
      const read = readOwnerSettings(dir);
      expect(read.ok).toBe(false);
      if (!read.ok) {
        expect(read.reason).toContain(join(dir, SETTINGS_FILENAME));
        expect(read.reason).toContain(field);
      }
    },
  );

  test.each([
    ["http://home.example.test"],
    ["ftp://home.example.test"],
    ["https://user:pw@home.example.test"],
    ["not a url"],
  ])("a links.baseUrl of %p is warned about and ignored", (baseUrl) => {
    const read = readOwnerSettings(withSettings({ links: { baseUrl } }));
    if (!read.ok) throw new Error(read.reason);
    expect(read.settings.baseUrl).toBeUndefined();
    expect(read.warnings.join("\n")).toContain("links.baseUrl");
  });

  test("http on this computer is a base URL", () => {
    const read = readOwnerSettings(withSettings({ links: { baseUrl: "http://127.0.0.1:4200/" } }));
    expect(read.ok && read.settings.baseUrl).toBe("http://127.0.0.1:4200");
  });
});

describe("writeOwnerBlock", () => {
  test("sets and removes one block, keeping every other key", () => {
    const dir = withSettings({ readOnly: true, notifications: { mutedGroups: ["prod"] } });
    writeOwnerBlock(dir, "access", OWNER.access);
    expect(readOwnerSettings(dir).ok).toBe(true);
    const path = join(dir, SETTINGS_FILENAME);
    const written = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    expect(written["readOnly"]).toBe(true);
    expect(written["access"]).toEqual(OWNER.access);
    writeOwnerBlock(dir, "access", undefined);
    const after = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    expect("access" in after).toBe(false);
    expect(after["notifications"]).toEqual({ mutedGroups: ["prod"] });
  });

  test("refuses a file that is not a JSON object rather than replace it", () => {
    const dir = tempDir();
    writeFileSync(join(dir, SETTINGS_FILENAME), "[1]");
    expect(() => writeOwnerBlock(dir, "access", {})).toThrow(/not a JSON object/);
  });
});

describe("the ingress block", () => {
  test("an https public address and a port are read; anything else is refused with a warning", () => {
    const good = tempDir();
    writeFileSync(
      join(good, SETTINGS_FILENAME),
      JSON.stringify({ ingress: { publicUrl: "https://home.example.com/x", port: 8788 } }),
    );
    const read = readOwnerSettings(good);
    expect(read.ok && read.settings.ingress).toEqual({
      publicUrl: "https://home.example.com",
      port: 8788,
    });
    for (const ingress of [
      { publicUrl: "http://home.example.com", port: 8788 },
      { publicUrl: "https://home.example.com", port: 0 },
      { publicUrl: "https://home.example.com", port: 70000 },
      { publicUrl: "https://u:p@home.example.com", port: 8788 },
      { port: 8788 },
    ]) {
      const dir = tempDir();
      writeFileSync(join(dir, SETTINGS_FILENAME), JSON.stringify({ ingress }));
      const bad = readOwnerSettings(dir);
      expect(bad.ok && bad.settings.ingress).toBeUndefined();
      expect(bad.ok && bad.warnings).toEqual([
        `${join(dir, SETTINGS_FILENAME)}: ingress must name an https publicUrl and a port from 1 to 65535; it is ignored`,
      ]);
      expect(readIngressSettings(dir)).toEqual({
        state: "invalid",
        reason: "ingress must name an https publicUrl and a port from 1 to 65535",
      });
    }
  });

  test("read on its own: absent, set, and the tunnel's name when it is one", () => {
    expect(readIngressSettings(tempDir())).toEqual({ state: "absent" });
    expect(readIngressSettings(withSettings(OWNER))).toEqual({ state: "absent" });
    const block = { publicUrl: "https://hooks.example.test", port: 4210 };
    expect(readIngressSettings(withSettings({ ingress: block }))).toEqual({
      state: "set",
      ingress: block,
    });
    const named = withSettings({ ingress: { ...block, tunnel: "crewhaus-hooks" } });
    expect(readIngressSettings(named)).toEqual({
      state: "set",
      ingress: { ...block, tunnel: "crewhaus-hooks" },
    });
    const read = readOwnerSettings(named);
    expect(read.ok && read.settings.ingress).toEqual({ ...block, tunnel: "crewhaus-hooks" });
    for (const tunnel of ["", "a b", "-x", "x".repeat(64), 7]) {
      expect(readIngressSettings(withSettings({ ingress: { ...block, tunnel } }))).toEqual({
        state: "set",
        ingress: block,
      });
    }
  });

  test("it does not depend on the other blocks, and a file that is not settings is invalid", () => {
    const ingress = { publicUrl: "https://hooks.example.test", port: 4210 };
    const wrong = withSettings({ access: "yes", ingress });
    expect(readOwnerSettings(wrong).ok).toBe(false);
    expect(readIngressSettings(wrong)).toEqual({ state: "set", ingress });
    const torn = tempDir();
    writeFileSync(join(torn, SETTINGS_FILENAME), "{");
    expect(readIngressSettings(torn).state).toBe("invalid");
    expect(readIngressSettings(withSettings([ingress])).state).toBe("invalid");
  });
});

describe("whether the settings file can be changed", () => {
  const model = { provider: "anthropic", model: "m" };
  const writeFails = (dir: string) => {
    try {
      writeOwnerBlock(dir, "model", model);
    } catch (err) {
      return (err as Error).message;
    }
    return undefined;
  };

  test("is answered as the write itself decides it, and the answer changes nothing", () => {
    const missing = tempDir();
    const good = withSettings(OWNER);
    for (const dir of [missing, join(missing, "not-made-yet"), good]) {
      expect(ownerSettingsProblem(dir)).toBeUndefined();
    }
    expect(existsSync(join(missing, SETTINGS_FILENAME))).toBe(false);
    expect(writeFails(good)).toBeUndefined();

    const folder = tempDir();
    mkdirSync(join(folder, SETTINGS_FILENAME));
    const torn = tempDir();
    writeFileSync(join(torn, SETTINGS_FILENAME), "{");
    const cases: Array<[string, string]> = [
      [folder, "is not a regular file"],
      [torn, "cannot be read as JSON"],
      [withSettings([1]), "is not a JSON object"],
    ];
    if (process.platform !== "win32") {
      for (const target of [join(good, SETTINGS_FILENAME), join(good, "nothing-there")]) {
        const linked = tempDir();
        symlinkSync(target, join(linked, SETTINGS_FILENAME));
        cases.push([linked, "is a symbolic link"]);
      }
    }
    for (const [dir, why] of cases) {
      const said = ownerSettingsProblem(dir);
      expect(said).toContain(why);
      expect(writeFails(dir)).toBe(said as string);
    }
  });
});

test("Home's own address is https, or http on this computer, as an origin", () => {
  expect(homeAddressOf("https://home.example.test/console?x=1")).toBe("https://home.example.test");
  expect(homeAddressOf("http://localhost:7777")).toBe("http://localhost:7777");
  const userinfo = `https://${["sam", "pw"].join(":")}@home.example.test`;
  for (const other of ["http://home.example.test", "null", null, 7, userinfo]) {
    expect(homeAddressOf(other)).toBeUndefined();
  }
});

describe("the model Home itself asks", () => {
  test("a connection names where its key is, and takes the provider's own name by default", () => {
    expect(modelConnectionOf({ provider: "anthropic", model: "claude-opus-5" })).toEqual({
      state: "set",
      connection: {
        provider: "anthropic",
        model: "claude-opus-5",
        keyVariable: "ANTHROPIC_API_KEY",
      },
    });
    const root = withSettings({
      ...OWNER,
      model: { provider: "openai", model: "gpt-5.4", keyVariable: "HOME_MODEL_KEY" },
    });
    const read = readModelConnection(root);
    expect(read.state === "set" && read.connection.keyVariable).toBe("HOME_MODEL_KEY");
    expect(readModelConnection(tempDir())).toEqual({ state: "absent" });
  });

  test("a key, an unknown provider and an unknown field are refused", () => {
    const secretShaped = ["sk", "live", "0123456789abcdef"].join("-");
    for (const bad of [
      { provider: "anthropic", model: "m", keyVariable: secretShaped },
      { provider: "anthropic", model: "m", apiKey: "x" },
      { provider: "toString", model: "m" },
      { provider: "anthropic", model: "--model" },
      "anthropic/m",
    ]) {
      const read = modelConnectionOf(bad);
      expect(read.state).toBe("invalid");
      expect(JSON.stringify(read)).not.toContain(secretShaped);
    }
  });
});
