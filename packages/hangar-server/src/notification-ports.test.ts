/**
 * Home's notification secrets stay in Home's own secrets folder: a value is kept owner-only
 * and cleared with null; whatever else stands at its place is told apart from none being
 * kept, and is neither read nor written through. What a person may send: Home's webhook only
 * when they manage Home's settings, one test a minute on each sink, and mail to an address
 * only after they enter the code mailed to it. A write with a wrong code keeps its counted
 * try and nothing else.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EMAIL_CODE_TRIES } from "@crewhaus/attention/notifications";
import {
  EMAIL_UNCONFIRMED,
  SECRET_MAX_BYTES,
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
  const reads = async (root: string) => {
    const secrets = notificationSecrets(root);
    const got = await secrets.get(WEBHOOK_SIGNING_SECRET);
    const state = secrets.stateOf(WEBHOOK_SIGNING_SECRET);
    // Both say the same, and the state alone never holds the value.
    expect(state).toEqual(got.state === "set" ? { state: "set" } : got);
    return got;
  };

  test("a value is kept owner-only, read back, and cleared with null", async () => {
    const root = scratch();
    const secrets = notificationSecrets(root);
    // Reading writes nothing, not even the folder.
    expect(await reads(root)).toEqual({ state: "none" });
    expect(existsSync(join(root, "secrets"))).toBe(false);

    const value = secretLike("kept");
    expect(await secrets.set(WEBHOOK_SIGNING_SECRET, value)).toEqual({ ok: true });
    expect(await reads(root)).toEqual({ state: "set", value });
    const file = join(root, "secrets", WEBHOOK_SIGNING_SECRET);
    // Windows has no POSIX mode bits (ACLs carry the permission): owner read+write is what
    // is assertable there.
    if (process.platform === "win32") expect(statSync(file).mode & 0o600).toBe(0o600);
    else expect(statSync(file).mode & 0o077).toBe(0);

    expect(await secrets.set(WEBHOOK_SIGNING_SECRET, null)).toEqual({ ok: true });
    expect(await reads(root)).toEqual({ state: "none" });
    expect(readFileSync(file, "utf8")).toBe("");
  });

  const value = secretLike("placed");
  /** What stands where the secret is kept, and what Home knows of it. */
  const places: ReadonlyArray<{
    readonly name: string;
    readonly state: "none" | "set" | "unreadable";
    readonly modes?: true;
    place(root: string, file: string): void;
  }> = [
    {
      name: "no Home folder yet",
      state: "none",
      place: (root) => rmSync(root, { recursive: true }),
    },
    { name: "no secrets folder", state: "none", place: () => {} },
    {
      name: "a secrets folder without the file",
      state: "none",
      place: (root) => mkdirSync(join(root, "secrets")),
    },
    { name: "an empty file", state: "none", place: (_root, file) => put(file, "") },
    { name: "the value", state: "set", place: (_root, file) => put(file, value) },
    {
      name: "a link to a file inside Home",
      state: "unreadable",
      place: (root, file) => {
        put(join(root, "elsewhere"), value);
        mkdirSync(join(root, "secrets"));
        symlinkSync(join(root, "elsewhere"), file);
      },
    },
    {
      name: "a link to a file outside Home",
      state: "unreadable",
      place: (root, file) => {
        const target = join(scratch(), "elsewhere");
        put(target, value);
        mkdirSync(join(root, "secrets"));
        symlinkSync(target, file);
      },
    },
    {
      name: "a link to nothing",
      state: "unreadable",
      place: (root, file) => {
        mkdirSync(join(root, "secrets"));
        symlinkSync(join(root, "nothing"), file);
      },
    },
    {
      name: "a secrets folder that is a link to itself",
      state: "unreadable",
      place: (root) => symlinkSync(join(root, "secrets"), join(root, "secrets")),
    },
    {
      name: "a secrets folder that leads out of Home, with the file",
      state: "unreadable",
      place: (root) => {
        const outside = scratch();
        put(join(outside, WEBHOOK_SIGNING_SECRET), value);
        symlinkSync(outside, join(root, "secrets"));
      },
    },
    {
      name: "a secrets folder that leads out of Home, without the file",
      state: "unreadable",
      place: (root) => symlinkSync(scratch(), join(root, "secrets")),
    },
    {
      name: "a secrets folder that leads out of Home, to nothing",
      state: "unreadable",
      place: (root) => symlinkSync(join(scratch(), "nothing"), join(root, "secrets")),
    },
    {
      name: "a secrets folder that links to a folder inside Home, with the file",
      state: "set",
      place: (root) => {
        put(join(root, "kept", WEBHOOK_SIGNING_SECRET), value);
        symlinkSync(join(root, "kept"), join(root, "secrets"));
      },
    },
    {
      name: "a secrets folder that links to a folder inside Home, without the file",
      state: "none",
      place: (root) => {
        mkdirSync(join(root, "kept"));
        symlinkSync(join(root, "kept"), join(root, "secrets"));
      },
    },
    {
      name: "a secrets folder that links to nothing inside Home",
      state: "unreadable",
      place: (root) => symlinkSync(join(root, "nothing"), join(root, "secrets")),
    },
    {
      name: "a plain file where the secrets folder belongs",
      state: "unreadable",
      place: (root) => writeFileSync(join(root, "secrets"), "x"),
    },
    {
      name: "a file its mode closes",
      state: "unreadable",
      modes: true,
      place: (_root, file) => {
        put(file, value);
        chmodSync(file, 0);
      },
    },
    {
      name: "a secrets folder its mode closes",
      state: "unreadable",
      modes: true,
      place: (root, file) => {
        put(file, value);
        chmodSync(join(root, "secrets"), 0);
      },
    },
    {
      name: "a directory",
      state: "unreadable",
      place: (_root, file) => void mkdirSync(file, { recursive: true }),
    },
    {
      name: "a file over the size limit",
      state: "unreadable",
      place: (_root, file) => {
        put(file, value);
        truncateSync(file, SECRET_MAX_BYTES + 1);
      },
    },
    {
      name: "a file exactly at the size limit",
      state: "set",
      place: (_root, file) => put(file, "k".repeat(SECRET_MAX_BYTES)),
    },
  ];
  /** Write `text` at `file`, making its folder. */
  function put(file: string, text: string): void {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  const modesHold = process.platform !== "win32" && process.getuid?.() !== 0;

  for (const { name, state, modes, place } of places) {
    test.skipIf(modes === true && !modesHold)(`${name}: ${state}`, async () => {
      const root = scratch();
      const secretsDir = join(root, "secrets");
      place(root, join(secretsDir, WEBHOOK_SIGNING_SECRET));
      try {
        const got = await reads(root);
        expect(got.state).toBe(state);
        if (got.state === "unreadable") {
          expect(got.reason).toContain("signing secret");
          expect(got.reason).not.toContain(root);
        }
      } finally {
        if (modes === true) chmodSync(secretsDir, 0o700);
      }
    });
  }

  test.skipIf(!modesHold)("a file its mode closes can be replaced, and cleared", async () => {
    const root = scratch();
    const secrets = notificationSecrets(root);
    const file = join(root, "secrets", WEBHOOK_SIGNING_SECRET);
    for (const next of [secretLike("next"), null]) {
      put(file, "");
      chmodSync(file, 0);
      expect((await reads(root)).state).toBe("unreadable");
      expect(await secrets.set(WEBHOOK_SIGNING_SECRET, next)).toEqual({ ok: true });
      expect(await reads(root)).toEqual(
        next === null ? { state: "none" } : { state: "set", value: next },
      );
    }
  });

  test("nothing is written through a link or into a folder outside Home", async () => {
    const root = scratch();
    const outside = scratch();
    const target = join(outside, "elsewhere");
    const planted = secretLike("planted");
    writeFileSync(target, planted);
    mkdirSync(join(root, "secrets"), { recursive: true });
    symlinkSync(target, join(root, "secrets", WEBHOOK_SIGNING_SECRET));
    const written = await notificationSecrets(root).set(WEBHOOK_SIGNING_SECRET, secretLike("new"));
    expect(written.ok).toBe(false);
    expect(readFileSync(target, "utf8")).toBe(planted);

    const other = scratch();
    writeFileSync(join(outside, WEBHOOK_SIGNING_SECRET), planted);
    symlinkSync(outside, join(other, "secrets"));
    const through = await notificationSecrets(other).set(WEBHOOK_SIGNING_SECRET, secretLike("new"));
    expect(through.ok).toBe(false);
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
      // Home's records name this one person, an active member.
      access: () =>
        ({
          state: "present",
          snapshot: {
            owner: "prn_0000000000000000000000000a",
            principals: [{ id: VIEWER, kind: "member", state: "active" }],
          },
        }) as never,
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

  test("a write with a wrong code keeps the counted try and nothing else; a right code keeps it whole", async () => {
    const { svc, mails, root } = service();
    const viewer = { member: VIEWER, owner: false, manages: false };
    const address = ["vic", "example.test"].join("@");
    const file = join(root, "notifications", "members", `${VIEWER}.json`);
    const stored = (): Record<string, unknown> & { emailCheck: { tries: number } } =>
      JSON.parse(readFileSync(file, "utf8"));
    expect(svc.writeMine(viewer, { mutedGroups: ["ops"], sinks: { email: address } }).ok).toBe(
      true,
    );
    expect(await svc.sendTest(viewer, "email")).toMatchObject({ state: "sent" });
    const code = /\b(\d{6})\b/.exec(mails[0]?.label ?? "")?.[1] ?? "";
    const wrong = code === "000000" ? "000001" : "000000";
    const others = {
      mutedGroups: ["everything"],
      harnesses: { hrn_00000000000000a1: "off" },
      letUrgentThrough: true,
      digest: { at: "09:00", timezone: "UTC" },
      sinks: { slack: true },
    };

    // Every wrong code counts, whatever was sent beside it, and only the count changes.
    const before = stored();
    expect(before.emailCheck.tries).toBe(0);
    for (let tries = 1; tries <= EMAIL_CODE_TRIES; tries++) {
      expect(svc.writeMine(viewer, { ...others, emailCode: wrong })).toMatchObject({
        ok: false,
        status: 400,
      });
      expect(stored()).toEqual({ ...before, emailCheck: { ...before.emailCheck, tries } });
    }
    // The tries are used up: the right code is refused now, and changes nothing either.
    const spent = stored();
    expect(svc.writeMine(viewer, { ...others, emailCode: code })).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(stored()).toEqual(spent);
    // A code for an address the same write changes is no try at the one that was mailed.
    expect(
      svc.writeMine(viewer, {
        sinks: { email: ["bo", "example.test"].join("@") },
        emailCode: wrong,
      }),
    ).toMatchObject({ ok: false, status: 400 });
    expect(stored()).toEqual(spent);
  });

  test("a right code keeps every other field sent with it", async () => {
    const { svc, mails } = service();
    const viewer = { member: VIEWER, owner: false, manages: false };
    const address = ["vic", "example.test"].join("@");
    expect(svc.writeMine(viewer, { sinks: { email: address } }).ok).toBe(true);
    await svc.sendTest(viewer, "email");
    const code = /\b(\d{6})\b/.exec(mails[0]?.label ?? "")?.[1] ?? "";
    expect(svc.writeMine(viewer, { mutedGroups: ["ops"], emailCode: code }).ok).toBe(true);
    expect(mineOf(svc.recordOf(viewer))).toMatchObject({
      mutedGroups: ["ops"],
      emailConfirmed: true,
    });
  });
});
