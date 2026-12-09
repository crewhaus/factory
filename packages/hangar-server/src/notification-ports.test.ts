/**
 * Home's notification secrets stay in Home's own secrets folder: a value is kept owner-only
 * and cleared with null, and a secret whose file is a link, or whose folder leads out of
 * Home's, is neither read nor written through.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WEBHOOK_SIGNING_SECRET,
  notificationSecrets,
  signingSecretProblem,
} from "./notification-ports";

const made: string[] = [];
afterEach(() => {
  while (made.length > 0) rmSync(made.pop() as string, { recursive: true, force: true });
});

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "notify-secrets-")));
  made.push(dir);
  return dir;
}

/** A value shaped like a secret, made from parts at run time. */
const secretLike = (tag: string): string => ["notify", tag, "0f1e2d3c4b5a6978"].join("-");

describe("Home's notification secrets", () => {
  test("a value is kept owner-only, read back, and cleared with null", async () => {
    const root = scratch();
    const secrets = notificationSecrets(root);
    expect(secrets.has(WEBHOOK_SIGNING_SECRET)).toBe(false);
    // Reading writes nothing, not even the folder.
    expect(await secrets.get(WEBHOOK_SIGNING_SECRET)).toBeUndefined();
    expect(existsSync(join(root, "secrets"))).toBe(false);

    const value = secretLike("kept");
    expect(await secrets.set(WEBHOOK_SIGNING_SECRET, value)).toEqual({ ok: true });
    expect(secrets.has(WEBHOOK_SIGNING_SECRET)).toBe(true);
    expect(await secrets.get(WEBHOOK_SIGNING_SECRET)).toBe(value);
    const file = join(root, "secrets", WEBHOOK_SIGNING_SECRET);
    expect(statSync(file).mode & 0o077).toBe(0);

    expect(await secrets.set(WEBHOOK_SIGNING_SECRET, null)).toEqual({ ok: true });
    expect(secrets.has(WEBHOOK_SIGNING_SECRET)).toBe(false);
    expect(await secrets.get(WEBHOOK_SIGNING_SECRET)).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe("");
  });

  test("a secret that is a link is neither read nor written through", async () => {
    const root = scratch();
    const outside = scratch();
    const target = join(outside, "elsewhere");
    const planted = secretLike("planted");
    writeFileSync(target, planted);
    mkdirSync(join(root, "secrets"), { recursive: true });
    symlinkSync(target, join(root, "secrets", WEBHOOK_SIGNING_SECRET));
    const secrets = notificationSecrets(root);
    expect(secrets.has(WEBHOOK_SIGNING_SECRET)).toBe(false);
    expect(await secrets.get(WEBHOOK_SIGNING_SECRET)).toBeUndefined();
    const written = await secrets.set(WEBHOOK_SIGNING_SECRET, secretLike("new"));
    expect(written.ok).toBe(false);
    expect(readFileSync(target, "utf8")).toBe(planted);
  });

  test("a secrets folder that leads out of Home's is neither read nor written through", async () => {
    const root = scratch();
    const outside = scratch();
    const planted = secretLike("outside");
    writeFileSync(join(outside, WEBHOOK_SIGNING_SECRET), planted);
    symlinkSync(outside, join(root, "secrets"));
    const secrets = notificationSecrets(root);
    expect(secrets.has(WEBHOOK_SIGNING_SECRET)).toBe(false);
    expect(await secrets.get(WEBHOOK_SIGNING_SECRET)).toBeUndefined();
    expect((await secrets.set(WEBHOOK_SIGNING_SECRET, secretLike("new"))).ok).toBe(false);
    expect(readFileSync(join(outside, WEBHOOK_SIGNING_SECRET), "utf8")).toBe(planted);
  });

  test("a signing secret is at least 16 bytes", () => {
    expect(signingSecretProblem("short")).toContain("at least 16 bytes");
    expect(signingSecretProblem(secretLike("long-enough"))).toBeUndefined();
  });
});
