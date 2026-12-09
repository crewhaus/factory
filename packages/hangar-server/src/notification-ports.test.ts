/**
 * Home's notification secrets stay in Home's own secrets folder: a value is kept owner-only
 * and cleared with null, and a secret whose file is a link, or whose folder leads out of
 * Home's, is neither read nor written through. What a person may send: Home's webhook only
 * when they manage Home's settings, one test a minute on each sink, and mail to an address
 * only after they enter the code mailed to it.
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
  EMAIL_UNCONFIRMED,
  WEBHOOK_MANAGERS_ONLY,
  WEBHOOK_SIGNING_SECRET,
  createHomeNotifications,
  mineOf,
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
    // Windows has no POSIX mode bits (ACLs carry the permission): owner read+write is what
    // is assertable there.
    if (process.platform === "win32") expect(statSync(file).mode & 0o600).toBe(0o600);
    else expect(statSync(file).mode & 0o077).toBe(0);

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

describe("what a person may send", () => {
  const VIEWER = "prn_0000000000000000000000000d";
  const START = Date.parse("2026-11-10T12:00:00.000Z");

  function service() {
    const root = scratch();
    let now = START;
    const mails: Array<{ to: string; label: string }> = [];
    const hooks: string[] = [];
    const svc = createHomeNotifications({
      hangarRoot: root,
      now: () => now,
      settings: () => ({
        rules: [],
        quietHours: { enabled: false, startHour: 22, endHour: 7, utcOffsetMinutes: 0 },
        mutedGroups: [],
        webhookUrl: "https://hooks.example.test/home",
        smtp: {
          host: "smtp.example.test",
          port: 587,
          from: ["home", "example.test"].join("@"),
          security: "starttls",
        },
      }),
      harnesses: () => [],
      attentionOf: () => {
        throw new Error("no harnesses here");
      },
      access: () => ({ state: "absent" }),
      approvers: () => ({ state: "absent" }) as never,
      actorOf: async () => undefined,
      ownerLabel: "hangar",
      senders: {
        email: async (mail, notice) => {
          mails.push({ to: mail.to, label: notice.label });
          return { ok: true };
        },
        webhook: async (request) => {
          hooks.push(request.url);
          return { ok: true };
        },
      },
      link: () => "https://home.example.test/#/home/needs-you",
    });
    const tick = (ms: number): void => {
      now += ms;
    };
    return { svc, mails, hooks, root, tick };
  }

  test("Home's webhook is tested only by whoever manages Home's settings", async () => {
    const { svc, hooks } = service();
    const viewer = { member: VIEWER, owner: false, manages: false };
    expect(svc.testRefusal(viewer, "webhook")).toEqual({
      status: 403,
      message: WEBHOOK_MANAGERS_ONLY,
    });
    expect(svc.sinkRows(viewer).find((r) => r.sink === "webhook")).toMatchObject({
      available: false,
      reason: WEBHOOK_MANAGERS_ONLY,
    });
    const manager = { member: VIEWER, owner: false, manages: true };
    expect(svc.testRefusal(manager, "webhook")).toBeUndefined();
    expect(await svc.sendTest(manager, "webhook")).toMatchObject({ state: "sent" });
    expect(hooks).toHaveLength(1);
    // A second test inside the minute is refused before anything is sent.
    expect(svc.testRefusal(manager, "webhook")?.status).toBe(429);
    expect(await svc.sendTest(manager, "webhook")).toMatchObject({ state: "limited" });
    expect(hooks).toHaveLength(1);
  });

  test("an email address carries notices only after its person enters the code mailed to it", async () => {
    const { svc, mails, root, tick } = service();
    const viewer = { member: VIEWER, owner: false, manages: false };
    const address = ["vic", "example.test"].join("@");
    expect(svc.writeMine(viewer, { sinks: { email: address } }).ok).toBe(true);
    expect(svc.sinkRows(viewer).find((r) => r.sink === "email")).toMatchObject({
      available: false,
      reason: EMAIL_UNCONFIRMED,
    });
    expect(mineOf(svc.recordOf(viewer))).toMatchObject({ emailConfirmed: false });

    // The test is what carries the code; it is kept only as a hash.
    expect(svc.testRefusal(viewer, "email")).toBeUndefined();
    expect(await svc.sendTest(viewer, "email")).toMatchObject({ state: "sent" });
    expect(await svc.sendTest(viewer, "email")).toMatchObject({ state: "limited" });
    expect(mails).toHaveLength(1);
    expect(mails[0]?.to).toBe(address);
    const code = /\b(\d{6})\b/.exec(mails[0]?.label ?? "")?.[1] ?? "";
    expect(code).toMatch(/^\d{6}$/);
    const kept = readFileSync(join(root, "notifications", "members", `${VIEWER}.json`), "utf8");
    expect(kept).not.toContain(code);

    const wrong = code === "000000" ? "000001" : "000000";
    expect(svc.writeMine(viewer, { emailCode: wrong })).toMatchObject({ ok: false, status: 400 });
    expect(svc.sinkRows(viewer).find((r) => r.sink === "email")?.available).toBe(false);
    expect(svc.writeMine(viewer, { emailCode: code }).ok).toBe(true);
    expect(svc.sinkRows(viewer).find((r) => r.sink === "email")?.available).toBe(true);
    expect(mineOf(svc.recordOf(viewer))).toMatchObject({ emailConfirmed: true });

    // Confirmed, a test is an ordinary one, still one a minute.
    tick(60_000);
    expect(await svc.sendTest(viewer, "email")).toMatchObject({ state: "sent" });
    expect(mails[1]?.label).not.toMatch(/\d{6}/);
    // A changed address starts again.
    expect(svc.writeMine(viewer, { sinks: { email: ["bo", "example.test"].join("@") } }).ok).toBe(
      true,
    );
    expect(svc.sinkRows(viewer).find((r) => r.sink === "email")?.available).toBe(false);
  });
});
