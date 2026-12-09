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
  MEMBERS_REL,
  OWNER_MEMBER,
  effectiveMemberRecord,
  memberPatchProblem,
  noticeIdOf,
  patchedRecord,
  readMemberRecord,
  smtpSettingsOf,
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
