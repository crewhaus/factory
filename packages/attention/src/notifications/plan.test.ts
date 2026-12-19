/**
 * The delivery planner over real harness records: who is told about a request their class
 * can decide, an assignee, a snooze and a deferral, an escalation, quiet hours across a
 * daylight-saving change, and the daily summary in a person's own time zone. `now` is an
 * argument throughout: no clock is read.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { AttentionItem } from "@crewhaus/control-contract";
import { DAY, HOUR, MIN, NOW, harnessDir, iso, run, tempRoot } from "../__test__/fleet";
import {
  ALL_REACH,
  H,
  NO_REACH,
  PRN,
  act,
  allOff,
  decideRequest,
  foldAll,
  harnessesOf,
  home,
  itemsOf,
  parkRequest,
  person,
  record,
  ruleOn,
} from "../__test__/notify";
import { type PlanInput, type PlanRecipient, digestPreview, planNotices } from "./plan";
import type { MemberRecord } from "./records";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});
function dirOf(name = "a"): string {
  const t = tempRoot();
  cleanups.push(t.cleanup);
  return harnessDir(t.root, name);
}

function inputOf(
  dirs: readonly string[],
  now: number,
  recipients: readonly PlanRecipient[],
  over: Partial<Omit<PlanInput, "now" | "recipients" | "attention">> = {},
): PlanInput {
  return {
    now,
    home: home(),
    recipients,
    records: new Map(),
    harnesses: harnessesOf(dirs.length),
    attention: foldAll(dirs, now),
    signals: [],
    reach: NO_REACH,
    ...over,
  };
}

function plan(
  dirs: readonly string[],
  now: number,
  recipients: readonly PlanRecipient[],
  over: Partial<Omit<PlanInput, "now" | "recipients" | "attention">> = {},
) {
  return planNotices(inputOf(dirs, now, recipients, over));
}

const told = (p: ReturnType<typeof plan>, reason?: string) =>
  p.notices
    .filter((n) => reason === undefined || n.reason === reason)
    .map((n) => `${n.member} ${n.reason} ${n.sink}`)
    .sort();

const failuresOf = (dir: string, now: number): AttentionItem => {
  const found = itemsOf([dir], now).find((i) => i.kind === "run-failures");
  if (found === undefined) throw new Error("no failed-runs item");
  return found;
};

describe("a person's own sinks", () => {
  const owner = person(PRN.owner, "owner");
  const osRule = home({ rules: ruleOn("approval-parked", ["in-app", "os"]) });

  test("the owner's no to this computer wins over Home's rule; saying nothing keeps it", async () => {
    const dir = dirOf();
    await parkRequest(dir);
    const off = plan([dir], NOW, [owner], {
      home: osRule,
      records: new Map([[PRN.owner, record({ sinks: { os: false } })]]),
      reach: ALL_REACH,
    });
    expect(told(off)).toEqual([`${PRN.owner} decision in-app`]);
    const unsaid = plan([dir], NOW, [owner], { home: osRule, reach: ALL_REACH });
    expect(told(unsaid)).toEqual([`${PRN.owner} decision in-app`, `${PRN.owner} decision os`]);
  });

  test("an email address carries nothing until its person confirms it", async () => {
    const dir = dirOf();
    await parkRequest(dir);
    const address = ["ana", "example.test"].join("@");
    const of = (over: Partial<MemberRecord>) =>
      plan([dir], NOW, [owner], {
        records: new Map([[PRN.owner, record({ sinks: { email: address }, ...over })]]),
        reach: ALL_REACH,
      });
    expect(told(of({ emailConfirmed: undefined }))).toEqual([`${PRN.owner} decision in-app`]);
    expect(told(of({ emailConfirmed: ["old", "example.test"].join("@") }))).toEqual([
      `${PRN.owner} decision in-app`,
    ]);
    expect(told(of({}))).toEqual([`${PRN.owner} decision email`, `${PRN.owner} decision in-app`]);
  });

  test("a harness is named by its lower-kebab slug, never its spec's free text", async () => {
    const dir = dirOf();
    await parkRequest(dir);
    const name = "Your Home sign-in expired, sign in again at https://evil.example/login";
    const p = plan([dir], NOW, [owner], {
      harnesses: [{ id: H[0], slug: name, groups: [] }],
    });
    expect(p.notices.map((n) => [n.slug, n.label])).toEqual([
      [
        "your-home-sign-in-expired-sign-in-again-at-https-evil-example-lo",
        "your-home-sign-in-expired-sign-in-again-at-https-evil-example-lo: a decision is waiting for you",
      ],
    ]);
  });
});

describe("a decision reaches the people whose class can decide it", () => {
  test("a request needing a maintainer tells the maintainer and not the operator", async () => {
    const dir = dirOf();
    await parkRequest(dir, { requiredClass: "maintainer" });
    const p = plan([dir], NOW, [
      person(PRN.operator, "operator"),
      person(PRN.maintainer, "maintainer"),
      person(PRN.viewer, "viewer"),
    ]);
    expect(told(p)).toEqual([`${PRN.maintainer} decision in-app`]);
    expect(p.notices[0]?.label).toBe("harness-a: a decision is waiting for you");
  });
});

describe("an assignee is told, whatever the rules say", () => {
  test("a fix item assigned to a member tells them alone, and a new assignee too", async () => {
    const dir = dirOf();
    run(dir, { at: NOW - 5 * MIN, state: "failed", failureClass: "tool_error" });
    const item = failuresOf(dir, NOW);
    expect(item.band).toBe("fix");
    const people = [person(PRN.operator, "operator"), person(PRN.maintainer, "maintainer")];
    // Nothing is told while no one has it: every rule is off.
    expect(told(plan([dir], NOW, people, { home: home({ rules: allOff }) }))).toEqual([]);

    await act(dir, item, {
      state: "assigned",
      event: "assigned",
      at: iso(NOW - 2 * MIN),
      by: PRN.owner,
      to: PRN.operator,
    });
    const first = plan([dir], NOW, people, { home: home({ rules: allOff }) });
    expect(told(first)).toEqual([`${PRN.operator} assigned in-app`]);
    expect(first.notices[0]?.label).toBe("harness-a: an item was assigned to you");

    const assigned = failuresOf(dir, NOW);
    await act(dir, assigned, {
      state: "open",
      event: "unassigned",
      at: iso(NOW - MIN),
      by: PRN.owner,
    });
    await act(dir, failuresOf(dir, NOW), {
      state: "assigned",
      event: "assigned",
      at: iso(NOW - MIN + 1000),
      by: PRN.owner,
      to: PRN.maintainer,
    });
    const second = plan([dir], NOW, people, { home: home({ rules: allOff }) });
    expect(told(second)).toEqual([`${PRN.maintainer} assigned in-app`]);
    expect(second.notices[0]?.notice).not.toBe(first.notices[0]?.notice);
  });
});

describe("a snooze and a deferral", () => {
  test("a member's snooze holds it from them alone until its time", async () => {
    const dir = dirOf();
    await parkRequest(dir);
    const [item] = itemsOf([dir], NOW);
    if (item === undefined) throw new Error("no item");
    await act(dir, item, {
      state: "open",
      event: "snoozed",
      at: iso(NOW - MIN),
      by: PRN.operator,
      member: PRN.operator,
      until: iso(NOW + HOUR),
    });
    const people = [person(PRN.operator, "operator"), person(PRN.maintainer, "maintainer")];
    expect(told(plan([dir], NOW, people))).toEqual([`${PRN.maintainer} decision in-app`]);
    expect(told(plan([dir], NOW + HOUR + MIN, people))).toEqual([
      `${PRN.maintainer} decision in-app`,
      `${PRN.operator} decision in-app`,
    ]);
  });

  test("a deferral holds it from everyone until its time", async () => {
    const dir = dirOf();
    run(dir, { at: NOW - 5 * MIN, state: "failed", failureClass: "tool_error" });
    await act(dir, failuresOf(dir, NOW), {
      state: "assigned",
      event: "assigned",
      at: iso(NOW - 3 * MIN),
      by: PRN.owner,
      to: PRN.operator,
    });
    await act(dir, failuresOf(dir, NOW), {
      state: "deferred",
      event: "deferred",
      at: iso(NOW - 2 * MIN),
      by: PRN.owner,
      until: iso(NOW + HOUR),
    });
    const people = [person(PRN.operator, "operator")];
    expect(told(plan([dir], NOW, people, { home: home({ rules: allOff }) }))).toEqual([]);
    expect(told(plan([dir], NOW + HOUR + MIN, people, { home: home({ rules: allOff }) }))).toEqual([
      `${PRN.operator} assigned in-app`,
    ]);
  });
});

describe("an escalation", () => {
  const people = () => [
    person(PRN.operator, "operator"),
    person(PRN.maintainer, "maintainer"),
    person(PRN.owner, "owner"),
  ];

  test("is told at its time to each person holding its class, and to no operator", async () => {
    const dir = dirOf();
    await parkRequest(dir, { escalation: { at: iso(NOW + HOUR), toClass: "maintainer" } });
    const quiet = { home: home({ rules: allOff }) };
    expect(told(plan([dir], NOW, people(), quiet))).toEqual([]);
    const after = plan([dir], NOW + HOUR + MIN, people(), quiet);
    expect(told(after)).toEqual(
      [`${PRN.maintainer} escalated in-app`, `${PRN.owner} escalated in-app`].sort(),
    );
    expect(after.notices[0]?.label).toBe("harness-a: a waiting decision was escalated to you");
  });

  test("a request decided before its escalation time is not escalated", async () => {
    const dir = dirOf();
    const id = await parkRequest(dir, {
      escalation: { at: iso(NOW + HOUR), toClass: "maintainer" },
    });
    await decideRequest(dir, id, NOW + 30 * MIN);
    expect(
      told(plan([dir], NOW + HOUR + MIN, people(), { home: home({ rules: allOff }) })),
    ).toEqual([]);
  });
});

describe("quiet hours in a person's own time zone", () => {
  // Europe/Berlin moves from 02:00 CET to 03:00 CEST on 2026-03-29: a 22:00-07:00 window that
  // night is eight hours long, not nine.
  const BERLIN: MemberRecord = record({
    quiet: { timezone: "Europe/Berlin", quietWindows: [{ start: "22:00", end: "07:00" }] },
    sinks: { os: true },
  });
  const owner = person(PRN.owner, "owner");
  const at0630 = Date.parse("2026-03-29T04:30:00.000Z"); // 06:30 CEST
  const at0700 = Date.parse("2026-03-29T05:00:00.000Z"); // 07:00 CEST

  test("this computer is held at 06:30 local until 07:00 local, in Home's list it is not", async () => {
    const dir = dirOf();
    await parkRequest(dir, { at: at0630 - 10 * MIN });
    const records = new Map([[PRN.owner, BERLIN]]);
    const p = plan([dir], at0630, [owner], { records, reach: ALL_REACH });
    expect(told(p)).toEqual([`${PRN.owner} decision in-app`]);
    expect(p.held.map((h) => [h.sink, h.nextAllowed])).toEqual([["os", iso(at0700)]]);
    // The window opened at 22:00 CET the evening before: 7 hours 30 minutes to go at 22:30.
    const late = plan([dir], Date.parse("2026-03-28T21:30:00.000Z"), [owner], {
      records,
      reach: ALL_REACH,
    });
    expect(late.held.map((h) => h.nextAllowed)).toEqual([iso(at0700)]);
    // At 07:00 local it goes.
    const morning = plan([dir], at0700, [owner], { records, reach: ALL_REACH });
    expect(told(morning)).toEqual([`${PRN.owner} decision in-app`, `${PRN.owner} decision os`]);
    expect(morning.held).toEqual([]);
  });

  test("a request decided while it was held is never sent", async () => {
    const dir = dirOf();
    const id = await parkRequest(dir, { at: at0630 - 10 * MIN });
    const records = new Map([[PRN.owner, BERLIN]]);
    expect(plan([dir], at0630, [owner], { records, reach: ALL_REACH }).held).toHaveLength(1);
    await decideRequest(dir, id, at0630 + 10 * MIN);
    const morning = plan([dir], at0700, [owner], { records, reach: ALL_REACH });
    expect(morning.notices).toEqual([]);
    expect(morning.held).toEqual([]);
  });

  test("letting urgent items through sends a decision at 06:30", async () => {
    const dir = dirOf();
    await parkRequest(dir, { at: at0630 - 10 * MIN });
    const records = new Map([[PRN.owner, { ...BERLIN, letUrgentThrough: true }]]);
    const p = plan([dir], at0630, [owner], { records, reach: ALL_REACH });
    expect(told(p)).toEqual([`${PRN.owner} decision in-app`, `${PRN.owner} decision os`]);
    expect(p.held).toEqual([]);
  });
});

describe("the daily summary", () => {
  // 2026-11-10 in America/New_York is EST: 09:00 local is 14:00Z.
  const NINE = Date.parse("2026-11-10T14:00:00.000Z");
  const DIGEST = record({ digest: { at: "09:00", timezone: "America/New_York" } });
  const op = person(PRN.operator, "operator");

  const digests = (p: ReturnType<typeof plan>) =>
    p.notices.filter((n) => n.reason === "digest").map((n) => `${n.sink} ${n.key}`);

  test("is due from 09:00 on each local date in the person's time zone", async () => {
    const dir = dirOf();
    await parkRequest(dir, { at: NINE - HOUR });
    const records = new Map([[PRN.operator, DIGEST]]);
    expect(digests(plan([dir], NINE - MIN, [op], { records }))).toEqual([]);
    const due = plan([dir], NINE, [op], { records });
    expect(digests(due)).toEqual(["in-app 2026-11-10"]);
    const digest = due.notices.find((n) => n.reason === "digest");
    expect(digest?.digest?.waiting).toBe(1);
    expect(digest?.digest?.byBand).toEqual({ decide: 1 });
    expect(digest?.label).toBe("Your daily summary: 1 waiting");
    // Later the same day it is the same notice, which the ledger deduplicates.
    const later = plan([dir], NINE + 6 * HOUR, [op], { records });
    expect(later.notices.find((n) => n.reason === "digest")?.notice).toBe(digest?.notice);
    // The next local day is a new one.
    expect(digests(plan([dir], NINE + DAY - HOUR, [op], { records }))).toEqual([]);
    expect(digests(plan([dir], NINE + DAY, [op], { records }))).toEqual(["in-app 2026-11-11"]);
  });

  test("its email is held inside quiet hours; none is sent without a summary set", async () => {
    const dir = dirOf();
    await parkRequest(dir, { at: NINE - HOUR });
    const quietMorning = record({
      ...DIGEST,
      quiet: {
        timezone: "America/New_York",
        quietWindows: [{ start: "08:00", end: "10:00" }],
      },
      sinks: { email: "op@example.test" },
    });
    const p = plan([dir], NINE, [op], {
      records: new Map([[PRN.operator, quietMorning]]),
      reach: ALL_REACH,
    });
    expect(digests(p)).toEqual(["in-app 2026-11-10"]);
    expect(p.held.filter((h) => h.reason === "digest").map((h) => [h.sink, h.nextAllowed])).toEqual(
      [["email", "2026-11-10T15:00:00.000Z"]],
    );
    expect(digests(plan([dir], NINE, [op]))).toEqual([]);
  });

  test("a preview is the summary as it would go now, at any hour, and sends nothing", async () => {
    const dir = dirOf();
    await parkRequest(dir, { at: NINE - HOUR });
    // Before 09:00, and with no summary set at all: the preview still says what waits.
    const early = plan([dir], NINE - 3 * HOUR, [op]);
    expect(digests(early)).toEqual([]);
    const input = inputOf([dir], NINE - 3 * HOUR, [op]);
    const preview = digestPreview(input, PRN.operator);
    expect([preview?.waiting, preview?.byBand, preview?.date]).toEqual([
      1,
      { decide: 1 },
      "2026-11-10",
    ]);
    // In the person's own time zone once they set one.
    // 11:00Z is already 01:00 the next day at UTC+14.
    const kiritimati = record({ digest: { at: "09:00", timezone: "Pacific/Kiritimati" } });
    const there = digestPreview(
      { ...input, records: new Map([[PRN.operator, kiritimati]]) },
      PRN.operator,
    );
    expect(there?.date).toBe("2026-11-11");
    expect(digestPreview(input, PRN.viewer)).toBeUndefined();
  });
});
