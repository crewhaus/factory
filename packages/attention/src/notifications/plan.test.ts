/**
 * The delivery planner over real harness records: who is told about a request their class
 * can decide, an assignee, a snooze and a deferral, an escalation, quiet hours across a
 * daylight-saving change, the daily summary in a person's own time zone, what a notice names
 * a run and a harness by, failed runs told by the cause they share, and who hears of an item
 * about people. `now` is an argument throughout: no clock is read.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AttentionItem, mintId, mintRunId } from "@crewhaus/control-contract";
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
  readWhole,
  record,
  ruleOn,
} from "../__test__/notify";
import { CAUSES_PER_HARNESS } from "./failed-runs";
import {
  DEFAULT_RULES,
  FAILED_RUN_KINDS,
  type HarnessSignal,
  KIND_LABELS,
  RUNS_UNREADABLE,
} from "./legacy";
import {
  type HeldSummary,
  type PlanInput,
  type PlanRecipient,
  RUNS_UNREAD_TOLD_MS,
  type Remembered,
  digestPreview,
  noticeLabel,
  planNotices,
} from "./plan";
import type { MemberRecord, NoticeReason } from "./records";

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

describe("what is always told also uses the approval rule's sinks", () => {
  const owner = person(PRN.owner, "owner");
  const HOOK = "https://hooks.example.test/home";
  const onHere = home({ rules: ruleOn("approval-parked", ["in-app", "os"]), webhookUrl: HOOK });
  const inHomeOnly = home({ rules: ruleOn("approval-parked", ["in-app"]), webhookUrl: HOOK });
  const mine = (over: Partial<MemberRecord>) => new Map([[PRN.owner, record(over)]]);

  /** An item given to `to`, a request escalated by now, and one that needs someone now. */
  const cases: ReadonlyArray<[NoticeReason, (to: string) => Promise<PlanInput>]> = [
    [
      "assigned",
      async (to) => {
        const dir = dirOf();
        run(dir, { at: NOW - 5 * MIN, state: "failed", failureClass: "tool" });
        await act(dir, failuresOf(dir, NOW), {
          state: "assigned",
          event: "assigned",
          at: iso(NOW - MIN),
          by: PRN.owner,
          to,
        });
        return inputOf([dir], NOW, [], { reach: ALL_REACH });
      },
    ],
    [
      "escalated",
      async () => {
        const dir = dirOf();
        await parkRequest(dir, {
          requiredClass: "operator",
          escalation: { at: iso(NOW - MIN), toClass: "maintainer" },
        });
        return inputOf([dir], NOW, [], { reach: ALL_REACH });
      },
    ],
    [
      "urgent",
      async () => {
        const dir = dirOf();
        await parkRequest(dir);
        const input = inputOf([dir], NOW, [], { reach: ALL_REACH });
        return {
          ...input,
          attention: input.attention.map((a) => ({
            ...a,
            items: a.items.map((d) => ({ ...d, urgency: "immediate" as const })),
          })),
        };
      },
    ],
  ];
  for (const [reason, inputFor] of cases) {
    test(`${reason}: in Home always, and there while the rule is on`, async () => {
      const input = await inputFor(PRN.owner);
      const sinks = (over: Partial<PlanInput>, who = owner) =>
        planNotices({ ...input, recipients: [who], ...over })
          .notices.filter((n) => n.member === who.id && n.reason === reason)
          .map((n) => n.sink);
      expect(sinks({ home: onHere })).toEqual(["in-app", "os"]);
      // The owner's own no to this computer wins.
      expect(sinks({ home: onHere, records: mine({ sinks: { os: false } }) })).toEqual(["in-app"]);
      // With the rule off, for Home or for them, only what is their own.
      const slack = { sinks: { slack: true } };
      const off = { ...onHere, rules: allOff };
      expect(sinks({ home: off })).toEqual(["in-app"]);
      expect(sinks({ home: off, records: mine(slack) })).toEqual(["in-app", "slack"]);
      const noRule = { ...slack, rules: [{ kind: "approval-parked" as const, enabled: false }] };
      expect(sinks({ home: onHere, records: mine(noRule) })).toEqual(["in-app", "slack"]);
      // Each sink once, and a muted group keeps none of it back.
      const both = mine({ sinks: { os: true, slack: true }, mutedGroups: ["ops"] });
      const harnesses = harnessesOf(1, ["ops"]);
      expect(sinks({ home: onHere, records: both, harnesses })).toEqual(["in-app", "os", "slack"]);
      // Someone who is not the owner never gets this computer.
      const other = person(PRN.maintainer, "maintainer", { owner: false });
      const theirs = await inputFor(PRN.maintainer);
      expect(
        planNotices({ ...theirs, recipients: [other], home: onHere })
          .notices.filter((n) => n.member === other.id)
          .map((n) => `${n.reason} ${n.sink}`),
      ).toEqual([`${reason} in-app`]);
    });

    test(`${reason}: Home's webhook is told nothing new`, async () => {
      const input = await inputFor(PRN.owner);
      const posts = (rules: typeof onHere) =>
        planNotices({ ...input, recipients: [owner], home: rules }).notices.filter(
          (n) => n.member === "home",
        );
      expect(posts(onHere)).toEqual(posts(inHomeOnly));
      expect(posts(onHere)).toEqual([]);
    });
  }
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

  describe("held by quiet hours past midnight", () => {
    // 23:00 in New York on 2026-11-10 is 04:00Z the next day; quiet from 22:00 to 07:00.
    const at = (time: string): number => Date.parse(`2026-11-${time}:00.000Z`);
    const LATE = record({
      digest: { at: "23:00", timezone: "America/New_York" },
      quiet: {
        timezone: "America/New_York",
        quietWindows: [{ start: "22:00", end: "07:00" }],
      },
      sinks: { email: ["op", "example.test"].join("@"), slack: true },
    });
    const HELD: HeldSummary = { member: PRN.operator, sink: "email", date: "2026-11-10" };
    const summaries = (
      dirs: readonly string[],
      now: number,
      held: readonly HeldSummary[],
      mine: MemberRecord | null = LATE,
      recipients: readonly PlanRecipient[] = [op],
    ) => {
      const p = plan(dirs, now, recipients, {
        records: new Map(mine === null ? [] : [[PRN.operator, mine]]),
        reach: ALL_REACH,
        remembered: { episodes: new Map(), heldSummaries: new Map([[PRN.operator, held]]) },
      });
      return {
        told: digests(p),
        held: p.held
          .filter((h) => h.reason === "digest")
          .map((h) => `${h.sink} ${h.key} ${h.nextAllowed}`),
        over: p.overSummaries,
        waiting: [...p.notices, ...p.held].find((n) => n.reason === "digest")?.digest?.waiting,
      };
    };

    test("it stays held under its own day, and goes when they end with what waits then", async () => {
      const dir = dirOf();
      await parkRequest(dir, { at: at("10T20:00") });
      const until = "2026-11-11T12:00:00.000Z";
      // 23:01 the day it was due: held on both, as any summary is.
      expect(summaries([dir], at("11T04:01"), [])).toMatchObject({
        told: ["in-app 2026-11-10"],
        held: [`email 2026-11-10 ${until}`, `slack 2026-11-10 ${until}`],
      });
      // 02:00: only the sink it was held on, and never the list in Home again.
      expect(summaries([dir], at("11T07:00"), [HELD])).toEqual({
        told: [],
        held: [`email 2026-11-10 ${until}`],
        over: [],
        waiting: 1,
      });
      await parkRequest(dir, { tool: "Read", input: { path: "x" }, at: at("11T08:00") });
      // 07:01, and still at 12:00 if it could not go before.
      for (const time of ["11T12:01", "11T17:00"]) {
        expect(summaries([dir], at(time), [HELD])).toEqual({
          told: ["email 2026-11-10"],
          held: [],
          over: [],
          waiting: 2,
        });
      }
      // 23:00: the next day's own, held in its turn; the one before is over.
      expect(summaries([dir], at("12T04:00"), [HELD])).toMatchObject({
        told: ["in-app 2026-11-11"],
        held: [
          "email 2026-11-11 2026-11-12T12:00:00.000Z",
          "slack 2026-11-11 2026-11-12T12:00:00.000Z",
        ],
        over: [HELD],
      });
    });

    test("with none remembered, or none wanted, nothing goes for the day before", async () => {
      const dir = dirOf();
      await parkRequest(dir, { at: at("10T20:00") });
      expect(summaries([dir], at("11T12:01"), [])).toMatchObject({ told: [], held: [], over: [] });
      for (const mine of [null, { ...LATE, digest: null }]) {
        expect(summaries([dir], at("11T07:00"), [HELD], mine)).toMatchObject({
          told: [],
          held: [],
          over: [HELD],
        });
      }
      // An address taken back is no way to send it, though it may be given again.
      const { sinks: _none, ...noMail } = LATE;
      expect(summaries([dir], at("11T12:01"), [HELD], noMail)).toMatchObject({
        told: [],
        over: [],
      });
      // Nobody planned for: nobody's is over.
      expect(summaries([dir], at("11T12:01"), [HELD], undefined, []).over).toEqual([]);
    });

    test("when nothing waits as they end it is over; while they last it may still have something", async () => {
      const dir = dirOf();
      const id = await parkRequest(dir, { at: at("10T20:00") });
      await decideRequest(dir, id, at("11T05:00"));
      expect(summaries([dir], at("11T07:00"), [HELD])).toEqual({
        told: [],
        held: [],
        over: [],
        waiting: undefined,
      });
      expect(summaries([dir], at("11T12:01"), [HELD])).toMatchObject({ told: [], over: [HELD] });
    });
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

/** A harness with nothing to tell, except what `over` says. */
function signal(over: Partial<HarnessSignal> = {}): HarnessSignal {
  return {
    harnessId: H[0],
    specName: "harness-a",
    groups: [],
    procState: null,
    evalHealthy: null,
    openIncidents: 0,
    overdueDreams: [],
    recentExits: [],
    budgetUsedRatio: null,
    credentialProbeFailed: false,
    ...over,
  };
}

describe("what a notice names a run and a harness by", () => {
  const owner = person(PRN.owner, "owner");
  const exitRule = home({ rules: ruleOn("exit-30", ["in-app"], allOff) });
  const exits = (...ids: string[]): HarnessSignal =>
    signal({ recentExits: ids.map((runId) => ({ runId, exitCode: 30, endedAt: null })) });

  /** A harness whose records were read and hold none of these runs. */
  const alone = (signals: readonly HarnessSignal[]) => {
    const input = inputOf([], NOW, [owner], { home: exitRule, signals });
    return planNotices({ ...input, harnesses: harnessesOf(1), attention: readWhole(1) });
  };

  test("a run id of each bounded form is the notice's ref", () => {
    const ids = [
      mintRunId({ now: NOW }),
      "run_0123456789abcdef",
      "run_0a1b2c3d",
      "run_channel",
      "run_m4x9z",
      "wf_01234567-89ab-4cde-8f01-23456789abcd",
      "grun_0123456789abcdef",
    ];
    const p = alone([exits(...ids)]);
    expect(p.notices.map((n) => n.ref)).toEqual(ids);
  });

  test("any other run id leaves the harness id as the ref, and two still make two notices", () => {
    const long = `fedrun_${"z".repeat(300)}`;
    for (const [one, two] of [
      ["the first run", "the second run"],
      [long, `${long}z`],
    ] as const) {
      const p = alone([exits(one, two)]);
      expect(p.notices.map((n) => n.ref)).toEqual([H[0], H[0]]);
      expect(new Set(p.notices.map((n) => n.notice)).size).toBe(2);
      for (const n of p.notices) expect(n.key).toMatch(/^exit-30:hrn_[0-9a-f]{16}:[0-9a-f]{16}$/);
    }
  });

  test("two overdue dreams on a harness are two notices whose ref is the harness id", () => {
    const p = plan([], NOW, [owner], {
      home: home({ rules: ruleOn("dream-overdue", ["in-app"], allOff) }),
      signals: [signal({ overdueDreams: ["nightly", "weekly"] })],
    });
    expect(p.notices.map((n) => n.ref)).toEqual([H[0], H[0]]);
    expect(new Set(p.notices.map((n) => n.notice)).size).toBe(2);
    for (const n of p.notices)
      expect(n.key).toMatch(/^dream-overdue:hrn_[0-9a-f]{16}:[0-9a-f]{16}$/);
    // The same dream is the same notice on the next tick.
    const again = plan([], NOW + MIN, [owner], {
      home: home({ rules: ruleOn("dream-overdue", ["in-app"], allOff) }),
      signals: [signal({ overdueDreams: ["weekly", "nightly"] })],
    });
    expect(again.notices.map((n) => n.notice).sort()).toEqual(
      p.notices.map((n) => n.notice).sort(),
    );
  });

  test("a harness with no slug is named by its exact id, in an event, an item and the summary", async () => {
    const dir = dirOf();
    await parkRequest(dir);
    const nameless = {
      home: home({
        rules: ruleOn("crash-looping", ["in-app", "webhook"], DEFAULT_RULES),
        webhookUrl: "https://hooks.example.test/home",
      }),
      harnesses: [{ id: H[0], groups: [] }],
      signals: [signal({ specName: "A Free Text Name", procState: "crash-looping" })],
      records: new Map([[PRN.owner, record({ digest: { at: "00:00", timezone: "UTC" } })]]),
      reach: ALL_REACH,
    };
    const p = plan([dir], NOW, [owner], nameless);
    const named = p.notices.filter((n) => n.reason !== "digest");
    expect(named.map((n) => `${n.member} ${n.reason}`).sort()).toEqual([
      "home signal",
      `${PRN.owner} decision`,
      `${PRN.owner} signal`,
    ]);
    for (const n of named) {
      expect(n.slug).toBe(H[0]);
      expect(n.label.startsWith(`${H[0]}: `)).toBe(true);
    }
    const digest = p.notices.find((n) => n.reason === "digest")?.digest;
    expect(digest?.text).toContain(`decide in ${H[0]}`);
  });
});

test("a slug that is no text names its harness by id, and the others are told as usual", () => {
  const owner = person(PRN.owner, "owner");
  for (const slug of [null, 7, {}, ""]) {
    const p = plan([], NOW, [owner], {
      home: home({ rules: ruleOn("crash-looping", ["in-app"], allOff) }),
      harnesses: [{ id: H[0], groups: [], slug: slug as never }, ...harnessesOf(2).slice(1)],
      signals: [H[0], H[1]].map((harnessId) => signal({ harnessId, procState: "crash-looping" })),
    });
    expect(p.notices.map((n) => n.slug)).toEqual([H[0], "harness-b"]);
  }
});

describe("failed runs that share a cause", () => {
  const HOOK = "https://hooks.example.test/home";
  const owner = person(PRN.owner, "owner");
  const EXIT = { auth: 30, billing: 31, crewhaus_budget: 33 } as const;
  type Failure = keyof typeof EXIT;
  let executions = 0;
  const execution = (): string => `run_${(++executions).toString(16).padStart(16, "0")}`;

  /** Harnesses whose env chains are one shared file, so that they share a credential's cause. */
  function sharing(n: number): string[] {
    const t = tempRoot();
    cleanups.push(t.cleanup);
    const shared = join(t.root, "shared.env");
    writeFileSync(shared, "ANTHROPIC_API_KEY=x\n");
    return ["a", "b", "c"].slice(0, n).map((name) => {
      const dir = harnessDir(t.root, name);
      symlinkSync(shared, join(dir, ".env"));
      return dir;
    });
  }

  type Exit = HarnessSignal["recentExits"][number];
  /** A run that failed as both ledgers say it: the exit names its execution, never its own id. */
  function fail(
    dir: string,
    cls: Failure,
    at: number,
    more: { readonly deployment?: string } = {},
  ): Exit {
    const id = execution();
    const runId = run(dir, { at, state: "failed", failureClass: cls, execution: id, ...more });
    expect(runId).not.toBe(id);
    return { runId: id, exitCode: EXIT[cls], endedAt: iso(at) };
  }

  /** Home's rules for these kinds in its own list, and on its webhook. */
  const ruled = (kinds: ReadonlyArray<"exit-30" | "exit-31" | "exit-33">, muted: string[] = []) =>
    home({
      rules: kinds.reduce((all, kind) => ruleOn(kind, ["in-app", "webhook"], all), allOff),
      webhookUrl: HOOK,
      mutedGroups: muted,
    });
  const signalsOf = (exits: ReadonlyArray<readonly Exit[]>): HarnessSignal[] =>
    exits.map((recentExits, i) => signal({ harnessId: H[i] as string, recentExits }));
  const rows = (p: ReturnType<typeof plan>, member: string) =>
    p.notices
      .filter((n) => n.member === member)
      .map((n) => [n.reason, n.kind, n.sink, n.ref, n.harnesses ?? n.harness]);
  /** The one group these harnesses' failed runs fold into. */
  const groupOf = (dirs: readonly string[], kind = "credential"): AttentionItem => {
    const groups = itemsOf(dirs, NOW).filter((i) => i.kind === kind);
    expect(groups).toHaveLength(1);
    return groups[0] as AttentionItem;
  };
  const idOf = (item: AttentionItem): string => item.ref.split("/").pop() as string;

  test("are one notice for a person, naming only the harnesses they may read, and one for the webhook", () => {
    const dirs = sharing(3);
    const exits = dirs.map((dir, i) =>
      [1, 2, 3].map((n) => fail(dir, "auth", NOW - (i + n) * MIN)),
    );
    const att = idOf(groupOf(dirs));
    expect(att).toMatch(/^att_/);
    const p = plan(dirs, NOW, [owner, person(PRN.viewer, "viewer", { harnesses: [H[1]] })], {
      home: ruled(["exit-30"]),
      signals: signalsOf(exits),
      reach: ALL_REACH,
    });
    expect(rows(p, PRN.owner)).toEqual([["signal", "exit-30", "in-app", att, [...H]]]);
    expect(rows(p, PRN.viewer)).toEqual([["signal", "exit-30", "in-app", att, H[1]]]);
    expect(rows(p, "home")).toEqual([["signal", "exit-30", "webhook", att, [...H]]]);
    expect(p.notices.every((n) => n.evidenceRev === undefined && n.stateKey === att)).toBe(true);
    expect(p.conditions).toEqual([{ key: att }]);
    const [first] = p.notices;
    expect(first?.label).toBe(
      "harness-a and 2 more: runs are failing: the provider rejected the credentials",
    );
    // One more failure is the same notice: its runs are not in the key.
    fail(dirs[0] as string, "auth", NOW - 10_000);
    const later = plan(dirs, NOW, [owner], { home: ruled(["exit-30"]), reach: ALL_REACH });
    expect(later.notices.map((n) => n.notice)).toContain(first?.notice as string);
  });

  test("an exit no group holds as its kind is told by itself, once its run could have a row", () => {
    const [dir] = sharing(1) as [string];
    const grouped = fail(dir, "auth", NOW - 5 * MIN);
    const other = execution();
    run(dir, { at: NOW - 4 * MIN, state: "failed", failureClass: "tool", execution: other });
    const quota = execution();
    run(dir, { at: NOW - 3 * MIN, state: "failed", failureClass: "billing", execution: quota });
    const ended = (runId: string, ago: number | null): Exit => ({
      runId,
      exitCode: 30,
      endedAt: ago === null ? null : iso(NOW - ago),
    });
    const none = execution();
    const att = idOf(groupOf([dir]));
    const refsAt = (exits: readonly Exit[], now = NOW) =>
      plan([dir], now, [owner], {
        home: ruled(["exit-30"]),
        signals: signalsOf([exits]),
      }).notices.map((n) => n.ref);
    // Held by its group; held by one of a class with no rule; held as another kind; by none.
    expect(refsAt([grouped])).toEqual([att]);
    for (const id of [other, quota, none]) {
      expect(refsAt([grouped, ended(id, 5 * MIN)])).toEqual([att, id]);
      expect(refsAt([ended(id, null)])).toEqual([att, id]);
      // Ended just now, or by a clock a little ahead: its group may still come.
      for (const ago of [10_000, 0, -10_000]) {
        expect(refsAt([ended(id, ago)])).toEqual([att]);
        expect(refsAt([ended(id, ago)], NOW + MIN)).toEqual([att, id]);
      }
    }
    // A harness that was not read, or not whole, may have a group for any of them: all wait.
    const over = {
      home: ruled(["exit-30"]),
      signals: signalsOf([[grouped, ended(other, null), ended(none, 5 * MIN)]]),
    };
    const input = inputOf([dir], NOW, [owner], over);
    for (const attention of [
      [],
      input.attention.map((a) => ({
        ...a,
        groups: [],
        runsBehind: true as const,
      })),
    ]) {
      const unread = planNotices({ ...input, attention });
      expect([unread.notices, unread.suppressed, unread.unread]).toEqual([[], [], [H[0]]]);
    }
    expect(planNotices(input).notices).toHaveLength(3);
  });

  test("runs from before a success are held by their group too, and by nothing a reader sees", () => {
    const [dir] = sharing(1) as [string];
    const before = [5, 4].map((h) => fail(dir, "auth", NOW - h * HOUR));
    run(dir, { at: NOW - 3 * HOUR, state: "succeeded" });
    const cleared = plan([dir], NOW, [owner], {
      home: ruled(["exit-30"]),
      signals: signalsOf([before]),
      reach: ALL_REACH,
    });
    expect([cleared.notices, cleared.suppressed, cleared.conditions]).toEqual([[], [], []]);
    const after = fail(dir, "auth", NOW - HOUR);
    const again = plan([dir], NOW, [owner], {
      home: ruled(["exit-30"]),
      signals: signalsOf([[...before, after]]),
    });
    const group = groupOf([dir]);
    expect(again.notices.map((n) => n.ref)).toEqual([idOf(group)]);
    expect(group.affected.count).toBe(1);
  });

  describe("under the rules of the kinds its runs are", () => {
    test("a credential refused and unfunded is one notice, of the newest kind whose rule is on", () => {
      const [dir] = sharing(1) as [string];
      const exits = [
        fail(dir, "billing", NOW - 9 * MIN),
        fail(dir, "auth", NOW - 5 * MIN),
        fail(dir, "auth", NOW - 4 * MIN),
      ];
      const att = idOf(groupOf([dir]));
      const with_ = (kinds: Parameters<typeof ruled>[0]) =>
        plan([dir], NOW, [owner], {
          home: ruled(kinds),
          signals: signalsOf([exits]),
          reach: ALL_REACH,
        });
      for (const [kinds, kind] of [
        [["exit-31"], "exit-31"],
        [["exit-30", "exit-31"], "exit-30"],
      ] as const) {
        const p = with_(kinds);
        expect(rows(p, PRN.owner)).toEqual([["signal", kind, "in-app", att, H[0]]]);
        expect(rows(p, "home")).toEqual([["signal", kind, "webhook", att, H[0]]]);
        expect(p.suppressed).toEqual([]);
      }
      // With neither on it is one row that says why, for the newest kind.
      const off = with_([]);
      expect(off.notices).toEqual([]);
      expect(off.suppressed).toEqual([
        { member: PRN.owner, kind: "exit-30", key: att, harness: H[0], reason: "rule-off" },
      ]);
    });

    test("a deployment whose budget ran out is one exit-33", () => {
      const [dir] = sharing(1) as [string];
      const deployment = mintId("dep", { now: NOW - HOUR });
      const exits = [3, 2].map((n) => fail(dir, "crewhaus_budget", NOW - n * MIN, { deployment }));
      const group = groupOf([dir], "run-failures");
      expect(group.cause?.kind).toBe("deployment");
      const p = plan([dir], NOW, [owner], {
        home: ruled(["exit-30", "exit-33"]),
        signals: signalsOf([exits]),
        reach: ALL_REACH,
      });
      expect(rows(p, PRN.owner)).toEqual([["signal", "exit-33", "in-app", idOf(group), H[0]]]);
      expect(rows(p, "home")).toEqual([["signal", "exit-33", "webhook", idOf(group), H[0]]]);
    });

    test("a muted group of harnesses mutes it only when every harness it names is in one", () => {
      const dirs = sharing(2);
      const exits = dirs.map((dir) => [fail(dir, "auth", NOW - 5 * MIN)]);
      const att = idOf(groupOf(dirs));
      const harnesses = harnessesOf(2).map((h, i) => ({
        ...h,
        groups: [["quiet", "loud"][i] ?? ""],
      }));
      const muting = (groups: string[], mine: string[] = []) =>
        plan(dirs, NOW, [owner], {
          home: ruled(["exit-30"], groups),
          harnesses,
          records: new Map([[PRN.owner, record({ mutedGroups: mine })]]),
          signals: signalsOf(exits),
          reach: ALL_REACH,
        });
      const one = muting(["quiet"]);
      expect([rows(one, PRN.owner).length, rows(one, "home").length]).toEqual([1, 1]);
      const both = muting(["quiet", "loud"]);
      expect([rows(both, PRN.owner).length, rows(both, "home").length]).toEqual([0, 0]);
      expect(both.suppressed).toEqual([
        { member: PRN.owner, kind: "exit-30", key: att, harness: H[0], reason: "group-muted" },
      ]);
      // A person's own mutes are theirs.
      const own = muting([], ["quiet", "loud"]);
      expect([rows(own, PRN.owner).length, rows(own, "home").length]).toEqual([0, 1]);
    });

    test("a harness turned off, a snooze and a stronger reason keep it from a person", async () => {
      const [dir] = sharing(1) as [string];
      const exits = signalsOf([[fail(dir, "auth", NOW - 5 * MIN)]]);
      const item = groupOf([dir]);
      const att = idOf(item);
      const over = { home: ruled(["exit-30"]), signals: exits, reach: ALL_REACH };
      for (const choice of ["off", "digest"] as const) {
        const records = new Map([[PRN.owner, record({ harnesses: { [H[0]]: choice } })]]);
        const p = plan([dir], NOW, [owner], { ...over, records });
        expect(rows(p, PRN.owner)).toEqual([]);
        expect(p.suppressed).toEqual([
          { member: PRN.owner, kind: "exit-30", key: att, harness: H[0], reason: "harness-off" },
        ]);
      }
      await act(dir, item, {
        state: "open",
        event: "snoozed",
        at: iso(NOW - 2 * MIN),
        by: PRN.owner,
        member: PRN.owner,
        until: iso(NOW + HOUR),
      });
      await act(dir, item, {
        state: "assigned",
        event: "assigned",
        at: iso(NOW - MIN),
        by: PRN.owner,
        to: PRN.operator,
      });
      const p = plan([dir], NOW, [owner, person(PRN.operator, "operator")], over);
      expect(rows(p, PRN.owner)).toEqual([]);
      expect(rows(p, PRN.operator).map((r) => r[0])).toEqual(["assigned"]);
      // Put off by one person, it still holds for Home and its webhook.
      expect([p.conditions, rows(p, "home").length]).toEqual([[{ key: att }], 1]);
    });
  });

  test("set aside, it is over for Home, whatever part of it a reader sees; a newer failure brings it back", async () => {
    const dirs = sharing(2);
    for (const dir of dirs) fail(dir, "auth", NOW - 5 * MIN);
    const item = groupOf(dirs);
    for (const dir of dirs) {
      await act(dir, item, {
        state: "resolved",
        event: "dismissed",
        at: iso(NOW - MIN),
        by: PRN.owner,
        how: "dismissed",
      });
    }
    const readers = [owner, person(PRN.viewer, "viewer", { harnesses: [H[0]] })];
    const over = { home: ruled(["exit-30"]), reach: ALL_REACH };
    const aside = plan(dirs, NOW, readers, over);
    expect([aside.conditions, aside.notices]).toEqual([[], []]);
    fail(dirs[1] as string, "auth", NOW - 10_000);
    const back = plan(dirs, NOW, readers, over);
    expect(back.conditions).toEqual([{ key: idOf(item) }]);
    expect(rows(back, PRN.owner)).toHaveLength(1);
  });

  test("marked as about people, it reaches only a reader who may see it, and no run of it goes alone", () => {
    const dirs = sharing(2);
    const exits = dirs.map((dir) => [fail(dir, "auth", NOW - 5 * MIN)]);
    const att = idOf(groupOf(dirs));
    const quiet = { enabled: true, startHour: 0, endHour: 23, utcOffsetMinutes: 0 };
    const sees = person(PRN.maintainer, "maintainer", { seesPeople: true });
    const doesNot = person(PRN.operator, "operator");
    const mine = record({ sinks: { slack: true } });
    const input = inputOf(dirs, NOW, [doesNot, sees], {
      records: new Map([
        [PRN.maintainer, mine],
        [PRN.operator, mine],
      ]),
      signals: signalsOf(exits),
      reach: ALL_REACH,
    });
    // Nothing writes the mark on a group yet: it is planted on one harness's part of it.
    for (const marked of [H[0], H[1]]) {
      const attention = input.attention.map((a) =>
        a.harness === marked
          ? { ...a, groups: a.groups.map((g) => ({ ...g, sensitivity: "people" as const })) }
          : a,
      );
      expect(attention.map((a) => a.groups.length)).toEqual([1, 1]);
      for (const rules of [
        ruled(["exit-30"]),
        { ...ruled(["exit-30"]), quietHours: quiet },
        ruled([]),
      ]) {
        const p = planNotices({ ...input, attention, home: rules });
        const of = (member: string) =>
          [...p.notices, ...p.held, ...p.suppressed].filter((row) => row.member === member);
        expect([of(PRN.operator), of("home")]).toEqual([[], []]);
        const told = of(PRN.maintainer);
        expect(told.length).toBeGreaterThan(0);
        for (const row of told) {
          expect(row).toMatchObject({ key: att, peopleRef: groupOf(dirs).ref });
        }
        // The same while the harness that has the mark could not be read, or not whole.
        for (const part of [
          attention.filter((a) => a.harness !== marked),
          attention.map((a) =>
            a.harness === marked ? { ...a, groups: [], runsBehind: true as const } : a,
          ),
        ]) {
          const q = planNotices({ ...input, attention: part, home: rules });
          const rows = [...q.notices, ...q.held, ...q.suppressed];
          expect(rows.filter((row) => row.harness === marked)).toEqual([]);
        }
      }
    }
  });

  test("two causes that stand for what was told under one key are one notice", () => {
    const [dir] = sharing(1) as [string];
    for (const n of [5, 4]) {
      const deployment = mintId("dep", { now: NOW - n * HOUR });
      fail(dir, "crewhaus_budget", NOW - n * MIN, { deployment });
    }
    const causes = itemsOf([dir], NOW).filter((i) => i.source.kind === "runs");
    expect(causes).toHaveLength(2);
    const over = { home: ruled(["exit-33"]), reach: ALL_REACH };
    const told = { open: true, rise: 1, key: `told-as|${"0".repeat(16)}|1`, at: NOW - 4 * MIN };
    const episode = (n: number) => ({
      id: String(n).padStart(16, "0"),
      rise: 1,
      harnesses: new Map([[H[0], told]]),
    });
    const remembered: Remembered = {
      episodes: new Map(causes.map((item, n) => [idOf(item), episode(n)])),
      heldSummaries: new Map(),
    };
    expect(rows(plan([dir], NOW, [owner], over), PRN.owner)).toHaveLength(2);
    const p = plan([dir], NOW, [owner], { ...over, remembered });
    expect([rows(p, PRN.owner).length, rows(p, "home").length]).toEqual([1, 1]);
    expect(p.notices.every((n) => n.key === told.key)).toBe(true);
  });

  test("that a run ledger stays unreadable goes under any rule for failed runs, and names no run", () => {
    const [dir] = sharing(1) as [string];
    const exits = [fail(dir, "auth", NOW - 5 * MIN)];
    const remembered: Remembered = {
      episodes: new Map(),
      heldSummaries: new Map(),
      unreadSince: new Map([[H[0], NOW - RUNS_UNREAD_TOLD_MS]]),
    };
    const at = (kinds: Parameters<typeof ruled>[0], over: Partial<PlanInput> = {}) => {
      const readers = [owner, person(PRN.viewer, "viewer", { harnesses: [H[1]] })];
      const input = inputOf([dir], NOW, readers, {
        home: ruled(kinds),
        signals: signalsOf([exits]),
        reach: ALL_REACH,
        remembered,
      });
      return planNotices({ ...input, attention: [], ...over });
    };
    for (const kind of FAILED_RUN_KINDS as ReadonlyArray<"exit-30" | "exit-31" | "exit-33">) {
      const p = at([kind]);
      const row = (sink: string) => ["signal", RUNS_UNREADABLE, sink, H[0], H[0]];
      expect(rows(p, PRN.owner)).toEqual([row("in-app")]);
      expect(rows(p, "home")).toEqual([row("webhook")]);
      expect(rows(p, PRN.viewer)).toEqual([]);
      expect(p.notices[0]?.label).toBe(
        "harness-a: its run records or its spec cannot be read, so failed runs there are not told",
      );
      expect(JSON.stringify(p)).not.toContain(exits[0]?.runId as string);
    }
    expect(at([]).notices).toEqual([]);
    expect(at(["exit-30"], { now: NOW - 1000 }).notices).toEqual([]);
    // A harness that is read says it has recovered from this too.
    const whole = planNotices({
      ...inputOf([dir], NOW, [owner], { home: ruled(["exit-30"]), remembered }),
    });
    expect(whole.notices.map((n) => n.kind)).toEqual(["exit-30"]);
  });

  test("a harness that only its signal names was not read: no run of it goes by itself", () => {
    const ended = (i: number) => ({
      runId: execution(),
      exitCode: 30,
      endedAt: iso(NOW - (i + 5) * MIN),
    });
    const signals = signalsOf([[0, 1, 2].map(ended)]);
    const input = inputOf([], NOW, [owner], { home: ruled(["exit-30"]), signals });
    const unlisted = planNotices(input);
    expect([unlisted.notices, unlisted.unread]).toEqual([[], [H[0]]]);
    // The same row of a harness that was read.
    const read = planNotices({ ...input, attention: readWhole(1) });
    expect([rows(read, PRN.owner).length, read.unread]).toEqual([3, []]);
  });

  test("a time in an exit that is none is no time, whatever stands there", () => {
    const [dir] = sharing(1) as [string];
    const odd = [{ toString: 1 }, { valueOf: 1 }, 7, [], true, "soon", "10 Nov 2026 12:00 (x)"];
    const exits = odd.map((endedAt) => ({
      runId: execution(),
      exitCode: 30,
      endedAt: endedAt as unknown as string,
    }));
    const p = plan([dir], NOW, [owner], {
      home: ruled(["exit-30"]),
      signals: signalsOf([exits]),
    });
    expect(p.notices.map((n) => n.ref)).toEqual(exits.map((e) => e.runId));
  });

  test("the words are for one run only when it is told alone", () => {
    const label = (kind: string, ref: string) =>
      noticeLabel({ reason: "signal", kind, slug: "notes", ref });
    const att = `att_${"0".repeat(26)}`;
    for (const [kind, several] of [
      ["exit-30", "runs are failing: the provider rejected the credentials"],
      ["exit-31", "runs are failing: the provider account needs funding"],
      ["exit-33", "runs are failing: a budget ran out"],
    ] as const) {
      expect(label(kind, att)).toBe(`notes: ${several}`);
      expect(label(kind, execution())).toBe(`notes: ${KIND_LABELS[kind]}`);
      expect(label(kind, H[0])).toBe(`notes: ${KIND_LABELS[kind]}`);
    }
    expect(label("crash-looping", H[0])).toBe("notes: a daemon is crash-looping");
  });

  test("past the causes a harness is told of one by one, the rest are one, without what a reader may not see", () => {
    const [dir] = sharing(1) as [string];
    const deployments = Array.from({ length: CAUSES_PER_HARNESS + 3 }, (_, i) =>
      mintId("dep", { now: NOW - HOUR + i }),
    );
    for (const [i, deployment] of deployments.entries()) {
      fail(dir, "crewhaus_budget", NOW - HOUR + i * 1000, { deployment });
    }
    const readers = [owner, person(PRN.maintainer, "maintainer", { seesPeople: true })];
    const input = inputOf([dir], NOW, readers, { home: ruled(["exit-33"]), reach: ALL_REACH });
    const of = (p: ReturnType<typeof planNotices>, member: string) =>
      p.notices.filter((n) => n.member === member);
    const p = planNotices(input);
    for (const member of [PRN.owner, PRN.maintainer, "home"]) {
      const mine = of(p, member);
      expect(mine).toHaveLength(CAUSES_PER_HARNESS + 1);
      expect(new Set(mine.map((n) => n.ref)).size).toBe(CAUSES_PER_HARNESS + 1);
      expect(mine.at(-1)?.label).toBe("harness-a: runs are failing: a budget ran out");
    }
    expect(p.conditions).toHaveLength(CAUSES_PER_HARNESS + 1);
    // The three oldest are about people: only who may see them hears that there are more.
    const oldest = new Set(deployments.slice(0, 3).map((d) => `deployment:${d}`));
    const attention = input.attention.map((a) => ({
      ...a,
      groups: a.groups.map((g) =>
        oldest.has(g.cause.id) ? { ...g, sensitivity: "people" as const } : g,
      ),
    }));
    const marked = planNotices({ ...input, attention });
    expect([PRN.owner, PRN.maintainer, "home"].map((member) => of(marked, member).length)).toEqual([
      CAUSES_PER_HARNESS,
      CAUSES_PER_HARNESS + 1,
      CAUSES_PER_HARNESS,
    ]);
  });
});

describe("an item about people", () => {
  const sees = person(PRN.maintainer, "maintainer", { seesPeople: true });
  const doesNot = person(PRN.operator, "operator");
  const DIGEST = record({ digest: { at: "00:00", timezone: "UTC" }, sinks: { slack: true } });
  const both = new Map([
    [PRN.maintainer, DIGEST],
    [PRN.operator, DIGEST],
  ]);
  const everySink = home({
    rules: ruleOn("approval-parked", ["in-app", "os", "webhook"]),
    webhookUrl: "https://hooks.example.test/home",
  });

  /** One request about people and one that is not, in one harness; their item ids. */
  async function parked(): Promise<{ dir: string; people: string; plain: string }> {
    const dir = dirOf();
    await parkRequest(dir, {
      sensitivity: "people",
      input: { command: "one" },
      at: NOW - 20 * MIN,
    });
    await parkRequest(dir, { tool: "Read", input: { path: "two" }, at: NOW - 10 * MIN });
    const items = itemsOf([dir], NOW);
    const idOf = (marked: boolean): string => {
      const found = items.filter((i) => (i.sensitivity === "people") === marked);
      expect(found).toHaveLength(1);
      return (found[0] as AttentionItem).ref.split("/").pop() as string;
    };
    return { dir, people: idOf(true), plain: idOf(false) };
  }

  const rowsOf = (p: ReturnType<typeof plan>, member: string) =>
    [...p.notices, ...p.held, ...p.suppressed].filter((row) => row.member === member);

  test("is told, held, counted and referred to only for a decider who may see it", async () => {
    const { dir, people, plain } = await parked();
    const quiet = { enabled: true, startHour: 0, endHour: 23, utcOffsetMinutes: 0 };
    for (const over of [
      { home: everySink, reach: ALL_REACH },
      { home: { ...everySink, quietHours: quiet }, reach: ALL_REACH },
      { home: everySink, reach: NO_REACH },
    ]) {
      const p = plan([dir], NOW, [doesNot, sees], { ...over, records: both });
      expect(JSON.stringify(rowsOf(p, PRN.operator))).not.toContain(people);
      expect(JSON.stringify(rowsOf(p, "home"))).not.toContain(people);
      // The other item beside it is told as usual, in every one of these.
      expect(JSON.stringify(rowsOf(p, PRN.operator))).toContain(plain);
      expect(JSON.stringify(rowsOf(p, "home"))).toContain(plain);
      const refs = p.notices
        .filter((n) => n.member === PRN.maintainer && n.reason === "decision")
        .map((n) => n.ref);
      expect(new Set(refs)).toEqual(new Set([people, plain]));
      const countFor = (member: string) =>
        p.notices.find((n) => n.member === member && n.reason === "digest")?.digest;
      expect([countFor(PRN.operator)?.waiting, countFor(PRN.maintainer)?.waiting]).toEqual([1, 2]);
      expect(countFor(PRN.operator)?.oldest).toEqual({ decide: [plain] });
      expect(countFor(PRN.maintainer)?.oldest).toEqual({ decide: [people, plain] });
    }
  });

  test("is not counted as closed in a summary for someone who may not see it", async () => {
    const dir = dirOf();
    const id = await parkRequest(dir, { sensitivity: "people", at: NOW - HOUR });
    await decideRequest(dir, id, NOW - 30 * MIN);
    expect(itemsOf([dir], NOW).map((i) => [i.state, i.sensitivity])).toEqual([
      ["resolved", "people"],
    ]);
    const input = inputOf([dir], NOW, [doesNot, sees], { records: both });
    // Nothing waits and nothing they may know of closed, so no summary goes to one of them.
    expect(digestPreview(input, PRN.operator)).toBeUndefined();
    expect(digestPreview(input, PRN.maintainer)?.resolved).toBe(1);
  });

  test("is filtered per reader, whichever of two who read the same harness comes first", async () => {
    const { dir, people } = await parked();
    for (const order of [
      [doesNot, sees],
      [sees, doesNot],
    ]) {
      const p = plan([dir], NOW, order);
      const told = p.notices.filter((n) => n.ref === people).map((n) => n.member);
      expect(told).toEqual([PRN.maintainer]);
    }
  });
});
