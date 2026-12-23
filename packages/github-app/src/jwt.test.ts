import { describe, expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { GithubKeyError, appJwt } from "./jwt";

const rsa = (bits: number) =>
  generateKeyPairSync("rsa", {
    modulusLength: bits,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });

const NOW = Date.parse("2026-12-09T12:00:00.000Z");

describe("App JWTs", () => {
  test("a JWT signed through the PKCS#8 wrap verifies with the same key's public half", async () => {
    const pair = rsa(2048);
    const jwt = await appJwt({ iss: 41, pkcs1Pem: pair.privateKey, now: () => NOW });
    const [head, body, sig] = jwt.split(".") as [string, string, string];
    const ok = verify(
      "RSA-SHA256",
      Buffer.from(`${head}.${body}`),
      createPublicKey(pair.publicKey),
      Buffer.from(sig, "base64url"),
    );
    expect(ok).toBe(true);
    expect(JSON.parse(Buffer.from(head, "base64url").toString())).toEqual({
      alg: "RS256",
      typ: "JWT",
    });
    const claims = JSON.parse(Buffer.from(body, "base64url").toString());
    expect(claims).toEqual({ iat: NOW / 1000 - 60, exp: NOW / 1000 + 9 * 60, iss: "41" });
  });

  test("a key under 2048 bits, and an EC key, are refused by name", async () => {
    await expect(
      appJwt({ iss: 1, pkcs1Pem: rsa(1024).privateKey, now: () => NOW }),
    ).rejects.toThrow("1024 bits");
    const ec = generateKeyPairSync("ec", {
      namedCurve: "P-256",
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "sec1", format: "pem" },
    });
    await expect(appJwt({ iss: 1, pkcs1Pem: ec.privateKey, now: () => NOW })).rejects.toThrow(
      "EC key",
    );
    await expect(appJwt({ iss: 1, pkcs1Pem: "not a key", now: () => NOW })).rejects.toBeInstanceOf(
      GithubKeyError,
    );
  });
});
