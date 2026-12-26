/**
 * A person's own record and Home's mail server: what a write may set, who may turn on this
 * computer's notifications, a record kept 0600 and read without following a link, and a
 * notice's id, which is the same for the same notice and different for anything else.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NOW, tempRoot } from "../__test__/fleet";
import { PRN } from "../__test__/notify";
import {
  EMAIL_CODE_TRIES,
  EMAIL_CODE_TTL_MS,
  MEMBERS_REL,
  OWNER_MEMBER,
  closedSlug,
  confirmEmail,
  confirmedEmailOf,
  effectiveMemberRecord,
  harnessNameOf,
  memberPatchProblem,
  noticeIdOf,
  patchedRecord,
  readMemberRecord,
  smtpSettingsOf,
  withEmailCheck,
  writeMemberRecord,
} from "./records";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});
function hangar(): string {
  const t = tempRoot();
  cleanups.push(t.cleanup);
  return t.root;
}

describe("what a person may write", () => {
  test("well-formed fields pass; an unknown one, or a malformed one, is named", () => {
    expect(
      memberPatchProblem(
        {
          quiet: { timezone: "Europe/Berlin", quietWindows: [{ start: "22:00", end: "07:00" }] },
          digest: { at: "09:00", timezone: "America/New_York" },
          letUrgentThrough: true,
          sinks: { email: "ana@example.test", slack: false },
          harnesses: { hrn_00000000000000a1: "digest" },
        },
        { owner: false },
      ),
    ).toBeUndefined();
    expect(memberPatchProblem({ colour: "red" }, { owner: false })).toBe(
      "mine.colour is not a preference.",
    );
    expect(
      memberPatchProblem({ digest: { at: "9am", timezone: "UTC" } }, { owner: false }),
    ).toMatch(/^mine\.digest is/);
    expect(
      memberPatchProblem(
        { quiet: { timezone: "Mars/Olympus", quietWindows: [] } },
        { owner: false },
      ),
    ).toMatch(/^mine\.quiet is/);
    expect(memberPatchProblem({ sinks: { email: "not an address" } }, { owner: false })).toBe(
      "mine.sinks.email is one email address.",
    );
  });

  test("only Home's owner turns on this computer's notifications", () => {
    expect(memberPatchProblem({ sinks: { os: true } }, { owner: false })).toBe(
      "This computer: only the owner of the machine running Home",
    );
    expect(memberPatchProblem({ sinks: { os: true } }, { owner: true })).toBeUndefined();
    expect(memberPatchProblem({ sinks: { os: false } }, { owner: false })).toBeUndefined();
  });

  test("a patch replaces the fields it names, null clears, and sinks merge", () => {
    const first = patchedRecord(
      undefined,
      { sinks: { email: "ana@example.test" }, digest: { at: "09:00", timezone: "UTC" } },
      NOW,
    );
    const second = patchedRecord(first, { sinks: { slack: true }, digest: null }, NOW + 1000);
    expect(second.sinks).toEqual({ email: "ana@example.test", slack: true });
    expect(second.digest).toBeNull();
    expect(second.updatedAt).toBe(new Date(NOW + 1000).toISOString());
  });
});

describe("an email address is used only once its person confirms it", () => {
  const address = ["ana", "example.test"].join("@");
  const set = patchedRecord(undefined, { sinks: { email: address } }, NOW);

  test("a new address is not confirmed, and a patch cannot say it is", () => {
    expect(confirmedEmailOf(set)).toBeUndefined();
    const forged = patchedRecord(
      set,
      { emailConfirmed: address, emailCheck: undefined } as never,
      NOW,
    );
    expect(confirmedEmailOf(forged)).toBeUndefined();
    expect(memberPatchProblem({ emailConfirmed: address }, { owner: false })).toBe(
      "mine.emailConfirmed is not a preference.",
    );
    expect(memberPatchProblem({ emailCode: "12345" }, { owner: false })).toMatch(
      /^mine\.emailCode is/,
    );
    expect(memberPatchProblem({ emailCode: "123456" }, { owner: false })).toBeUndefined();
  });

  test("the code mailed to it confirms it; a wrong one is counted, and a late one refused", () => {
    expect(confirmEmail(set, PRN.viewer, "123456", NOW)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("Send a test"),
    });
    const mailed = withEmailCheck(set, PRN.viewer, address, "123456", NOW);
    expect(JSON.stringify(mailed)).not.toContain("123456");
    const wrong = confirmEmail(mailed, PRN.viewer, "654321", NOW + 1_000);
    expect(wrong.ok).toBe(false);
    expect(wrong.ok ? undefined : wrong.record?.emailCheck?.tries).toBe(1);
    // Another person's code, or this code for another person, does not confirm it.
    expect(confirmEmail(mailed, PRN.owner, "123456", NOW).ok).toBe(false);
    const late = confirmEmail(mailed, PRN.viewer, "123456", NOW + EMAIL_CODE_TTL_MS + 1);
    expect(late.ok ? undefined : late.reason).toContain("expired");
    const check = mailed.emailCheck;
    if (check === undefined) throw new Error("no code in flight");
    const spent = { ...mailed, emailCheck: { ...check, tries: EMAIL_CODE_TRIES } };
    expect(confirmEmail(spent, PRN.viewer, "123456", NOW).ok).toBe(false);
    const done = confirmEmail(mailed, PRN.viewer, "123456", NOW + 1_000);
    expect(done.ok).toBe(true);
    const confirmed = done.ok ? done.record : undefined;
    expect(confirmedEmailOf(confirmed)).toBe(address);
    expect(confirmed?.emailCheck).toBeUndefined();
    // A new address starts again; the code in flight for the old one is dropped.
    const moved = patchedRecord(
      mailed,
      { sinks: { email: ["bo", "example.test"].join("@") } },
      NOW,
    );
    expect(moved.emailCheck).toBeUndefined();
    expect(confirmedEmailOf(patchedRecord(confirmed, { sinks: { slack: true } }, NOW))).toBe(
      address,
    );
  });
});

describe("a harness's name in a notice", () => {
  test("is lower-kebab letters and digits, at most 64 characters, never a leading dash", () => {
    expect(closedSlug("My Agent")).toBe("my-agent");
    expect(closedSlug("--app-name=evil body")).toBe("app-name-evil-body");
    expect(closedSlug("Sign in at https://evil.example/login")).toBe(
      "sign-in-at-https-evil-example-login",
    );
    expect(closedSlug("x".repeat(200))).toHaveLength(64);
    expect(closedSlug("!!!")).toBe("harness");
    // A harness goes by its registry slug, and by its id when that is no text to go by.
    const id = "hrn_00000000000000a1";
    expect(harnessNameOf(id, "My Agent")).toBe("my-agent");
    for (const slug of [undefined, null, 7, {}, [], true, "", "  ", "!!!"]) {
      expect(harnessNameOf(id, slug)).toBe(id);
    }
  });
});

describe("a person's record on disk", () => {
  test("is written 0600 under the Hangar root and read back", () => {
    const root = hangar();
    const record = patchedRecord(undefined, { letUrgentThrough: true }, NOW);
    expect(writeMemberRecord(root, PRN.operator, record)).toEqual({ ok: true, record });
    const file = join(root, MEMBERS_REL, `${PRN.operator}.json`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readMemberRecord(root, PRN.operator)).toEqual({ state: "present", record });
    expect(readMemberRecord(root, PRN.viewer)).toEqual({ state: "absent" });
  });

  test("an id that is not a member's is refused, and a link is not followed", () => {
    const root = hangar();
    expect(writeMemberRecord(root, "../escape", patchedRecord(undefined, {}, NOW))).toEqual({
      ok: false,
      reason: "not a member id",
    });
    const elsewhere = join(root, "elsewhere.json");
    writeFileSync(elsewhere, JSON.stringify({ v: 1, updatedAt: new Date(NOW).toISOString() }));
    mkdirSync(join(root, MEMBERS_REL), { recursive: true });
    symlinkSync(elsewhere, join(root, MEMBERS_REL, `${PRN.other}.json`));
    expect(readMemberRecord(root, PRN.other).state).toBe("unreadable");
  });

  test("the owner's record from before access records applies to the owner's member id", () => {
    const root = hangar();
    const kept = patchedRecord(undefined, { letUrgentThrough: true }, NOW);
    writeMemberRecord(root, OWNER_MEMBER, kept);
    expect(effectiveMemberRecord(root, PRN.owner, true)).toEqual(kept);
    expect(effectiveMemberRecord(root, PRN.operator, false)).toBeUndefined();
  });
});

describe("Home's mail server", () => {
  test("is checked: no plain connection except to this computer", () => {
    expect(
      smtpSettingsOf({
        host: "smtp.example.test",
        port: 465,
        from: "home@example.test",
        security: "tls",
      }),
    ).toEqual({ host: "smtp.example.test", port: 465, from: "home@example.test", security: "tls" });
    expect(
      smtpSettingsOf({
        host: "smtp.example.test",
        port: 25,
        from: "home@example.test",
        security: "none",
      }),
    ).toEqual({
      problem:
        "smtp.security none is only for a mail server on this computer; use tls or starttls.",
    });
    expect(
      smtpSettingsOf({
        host: "127.0.0.1",
        port: 2525,
        from: "home@example.test",
        security: "none",
      }),
    ).toMatchObject({ security: "none" });
    expect(smtpSettingsOf(null)).toBeNull();
    expect(
      smtpSettingsOf({ host: "a b", port: 25, from: "x@example.test", security: "tls" }),
    ).toEqual({
      problem: "smtp.host is a host name.",
    });
  });
});

describe("a notice's id", () => {
  test("is the same for the same notice and differs for any other part", () => {
    const id = noticeIdOf("decision", "att_x|0123456789abcdef", PRN.owner, "in-app");
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(noticeIdOf("decision", "att_x|0123456789abcdef", PRN.owner, "in-app")).toBe(id);
    const others = [
      noticeIdOf("assigned", "att_x|0123456789abcdef", PRN.owner, "in-app"),
      noticeIdOf("decision", "att_x|0123456789abcdee", PRN.owner, "in-app"),
      noticeIdOf("decision", "att_x|0123456789abcdef", PRN.operator, "in-app"),
      noticeIdOf("decision", "att_x|0123456789abcdef", PRN.owner, "os"),
    ];
    expect(new Set([id, ...others]).size).toBe(5);
  });
});
