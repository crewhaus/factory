/**
 * The tick over a real delivery ledger: a notice is claimed before it is sent and kept as
 * sent after, so a restart, a second tick and a second process find it done; a new evidence
 * revision is a new notice; a group is one notice per person, naming the harnesses they may
 * read, and so are the runs that fail for one cause; each time a condition holds is told under an id of its own, which a retry keeps, and
 * a counted one again only when its count rises; a daily summary quiet hours held goes when
 * they end, a restart in between or not; a sink that fails is tried three times and
 * no more; a sink that cannot carry it claims nothing; a receiver that
 * never answers holds up its own lane and nothing else, and a busy harness only its own
 * notices; a waiting notice goes only as its member stands when its own send starts; and
 * nothing a person wrote leaves Home on any sink.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Buffer } from "node:buffer";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { append, listClaims, readPage } from "@crewhaus/control-records";
import { fakeSmtp } from "service-fakes";
import { DAY, HOUR, MIN, NOW, failure, harnessDir, iso, run, tempRoot } from "../__test__/fleet";
import {
  ALL_REACH,
  H,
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
  recordingSenders,
  ruleOn,
  tickInput,
  unchanged,
} from "../__test__/notify";
import { addMessage } from "../act/threads";
import { CAUSES_PER_HARNESS } from "./failed-runs";
import { type HarnessSignal, STATE_KEYED_KINDS } from "./legacy";
import { RUNS_UNREAD_TOLD_MS } from "./plan";
import { type MemberRecord, closedSlug, notificationsLedger } from "./records";
import { type NotificationSenders, type SendAnswer, sendOutgoingMail } from "./sinks";
import {
  CLAIMS_KEPT_MS,
  DELIVERY_SCAN_LINES,
  IN_APP_PER_TICK,
  LINES_OUT_OF_ORDER_MS,
  type NotificationPorts,
  OFFERED_PER_SINK,
  TESTS_PER_DAY,
  type TickInput,
  createTickState,
  deliveredTo,
  deliveryCounts,
  runNotificationsTick,
  sendTestNotice,
} from "./task";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});
function rootDir(): string {
  const t = tempRoot();
  cleanups.push(t.cleanup);
  return t.root;
}
function hangarIn(root: string): string {
  const hangar = join(root, "hangar");
  mkdirSync(hangar, { recursive: true });
  return hangar;
}

function portsOf(
  hangar: string,
  input: (now: number) => TickInput,
  senders: NotificationSenders,
  warnings: string[] = [],
): NotificationPorts {
  return {
    hangarRoot: hangar,
    gather: async (now) => input(now),
    refresh: async (_gathered, _member, at) => ({ ...input(at), now: at }),
    senders,
    platform: "darwin",
    onWarn: (message) => warnings.push(message),
  };
}

/** Every claim on the delivery ledger, by name. */
function claimsOf(hangar: string): string[] {
  const ledger = notificationsLedger(hangar);
  return ["try", "sent", "state", "level", "told", "held"].flatMap((kind) => {
    const listed = listClaims(ledger, kind);
    if (!listed.ok) throw new Error(listed.reason);
    return listed.names;
  });
}

/** Every delivery line, in every person's ledger, newest first. */
function linesOf(hangar: string): Array<Record<string, unknown>> {
  const base = join(hangar, "notifications", "delivered");
  const members = existsSync(base) ? readdirSync(base) : [];
  return members
    .flatMap((member) =>
      readPage(notificationsLedger(hangar, member), { limit: 1_000 }).items.map((i) => i.record),
    )
    .sort((a, b) => String(b["at"]).localeCompare(String(a["at"])));
}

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

const failuresOf = (dir: string, now: number) => {
  const found = itemsOf([dir], now).find((i) => i.kind === "run-failures");
  if (found === undefined) throw new Error("no failed-runs item");
  return found;
};

describe("deduplicated by the ledger's claims", () => {
  test("a notice sent before a restart is not sent again after it", async () => {
    const root = rootDir();
    const dir = harnessDir(root, "a");
    const hangar = hangarIn(root);
    await parkRequest(dir);
    const { senders } = recordingSenders();
    const ports = portsOf(
      hangar,
      (now) =>
        tickInput({
          recipients: [person(PRN.owner, "owner")],
          attention: foldAll([dir], now),
          harnesses: harnessesOf(1),
        }),
      senders,
    );
    const first = await runNotificationsTick(ports, createTickState(), NOW);
    expect(first).toMatchObject({ planned: 1, sent: 1, failed: 0, skipped: 0 });
    const claims = claimsOf(hangar);
    expect(claims.map((c) => c.split("/")[0]).sort()).toEqual(["sent", "try"]);
    // A new process knows nothing in memory: the claims alone keep it from a second send.
    const restarted = await runNotificationsTick(ports, createTickState(), NOW + MIN);
    expect(restarted).toMatchObject({ planned: 1, sent: 0, skipped: 1 });
    expect(claimsOf(hangar)).toEqual(claims);
    expect(linesOf(hangar)).toHaveLength(1);
    expect(deliveredTo(hangar, PRN.owner).lines.map((l) => l.reason)).toEqual(["decision"]);
  });

  test("new evidence on an assigned item tells its assignee again", async () => {
    const root = rootDir();
    const dir = harnessDir(root, "a");
    const hangar = hangarIn(root);
    run(dir, { at: NOW - 5 * MIN, state: "failed", failureClass: "tool_error" });
    const item = failuresOf(dir, NOW);
    await act(dir, item, {
      state: "assigned",
      event: "assigned",
      at: iso(NOW - 2 * MIN),
      by: PRN.owner,
      to: PRN.operator,
    });
    const { senders } = recordingSenders();
    const ports = portsOf(
      hangar,
      (now) =>
        tickInput({
          home: home({ rules: allOff }),
          recipients: [person(PRN.operator, "operator"), person(PRN.maintainer, "maintainer")],
          attention: foldAll([dir], now),
          harnesses: harnessesOf(1),
        }),
      senders,
    );
    const state = createTickState();
    expect((await runNotificationsTick(ports, state, NOW)).sent).toBe(1);
    expect((await runNotificationsTick(ports, state, NOW + MIN)).sent).toBe(0);
    run(dir, { at: NOW + 2 * MIN, state: "failed", failureClass: "tool_error" });
    const later = failuresOf(dir, NOW + 3 * MIN);
    expect(later.evidenceRev).not.toBe(item.evidenceRev);
    expect(later.state).toBe("assigned");
    expect((await runNotificationsTick(ports, state, NOW + 3 * MIN)).sent).toBe(1);
    const lines = deliveredTo(hangar, PRN.operator).lines;
    expect(lines.map((l) => l.evidenceRev)).toEqual([later.evidenceRev, item.evidenceRev]);
    expect(deliveredTo(hangar, PRN.maintainer).lines).toEqual([]);
  });

  test("a group across three harnesses is one notice, naming only the harnesses read", async () => {
    const root = rootDir();
    const hangar = hangarIn(root);
    const shared = join(root, "shared.env");
    writeFileSync(shared, "ANTHROPIC_API_KEY=x\n");
    const dirs = ["a", "b", "c"].map((name) => harnessDir(root, name));
    for (const dir of dirs) symlinkSync(shared, join(dir, ".env"));
    for (let i = 0; i < 9; i++) {
      run(dirs[i % 3] as string, {
        at: NOW - (i + 1) * MIN,
        state: "failed",
        failureClass: "auth",
      });
    }
    const group = itemsOf(dirs, NOW).find((i) => i.kind === "credential");
    expect(group?.harnesses).toEqual([...H]);
    if (group === undefined) throw new Error("no group");
    for (const dir of dirs) {
      await act(dir, group, {
        state: "assigned",
        event: "assigned",
        at: iso(NOW - MIN),
        by: PRN.owner,
        to: PRN.operator,
      });
    }
    const { senders } = recordingSenders();
    const tellOperatorReading = (harnesses: readonly string[] | undefined) =>
      portsOf(
        hangar,
        (now) =>
          tickInput({
            home: home({ rules: allOff }),
            recipients: [
              person(PRN.operator, "operator", harnesses === undefined ? {} : { harnesses }),
            ],
            attention: foldAll(dirs, now),
            harnesses: harnessesOf(3),
          }),
        senders,
      );
    const narrow = await runNotificationsTick(
      tellOperatorReading([H[0], H[1]]),
      createTickState(),
      NOW,
    );
    expect(narrow.sent).toBe(1);
    const [line] = deliveredTo(hangar, PRN.operator).lines;
    expect(line?.harnesses).toEqual([H[0], H[1]]);
    expect(line?.reason).toBe("assigned");
  });

  test("a condition that clears and holds again is another notice", async () => {
    const root = rootDir();
    const hangar = hangarIn(root);
    let failing = true;
    const { senders } = recordingSenders();
    const ports = portsOf(
      hangar,
      () =>
        tickInput({
          home: home({ rules: ruleOn("credential-probe-failed", ["in-app"]) }),
          recipients: [person(PRN.owner, "owner")],
          attention: [],
          harnesses: harnessesOf(1),
          signals: [signal({ credentialProbeFailed: failing })],
        }),
      senders,
    );
    const state = createTickState();
    expect((await runNotificationsTick(ports, state, NOW)).sent).toBe(1);
    expect((await runNotificationsTick(ports, state, NOW + MIN)).sent).toBe(0);
    expect(claimsOf(hangar).filter((c) => c.startsWith("state/"))).toHaveLength(1);
    failing = false;
    expect((await runNotificationsTick(ports, state, NOW + 2 * MIN)).planned).toBe(0);
    // Its episode is over; what the first notice claimed stays until it is old.
    expect(claimsOf(hangar).map((c) => c.split("/")[0])).toEqual(["try", "sent"]);
    failing = true;
    expect((await runNotificationsTick(ports, state, NOW + 3 * MIN)).sent).toBe(1);
    // A restart while it holds sends nothing more.
    expect((await runNotificationsTick(ports, createTickState(), NOW + 4 * MIN)).sent).toBe(0);
    const lines = deliveredTo(hangar, PRN.owner).lines;
    expect(lines.map((l) => l.kind)).toEqual([
      "credential-probe-failed",
      "credential-probe-failed",
    ]);
    expect(new Set(lines.map((l) => l.notice)).size).toBe(2);
  });
});

describe("each time a condition holds", () => {
  const HOOK = "https://hooks.example.test/home";
  const mail = (name: string): string => [name, "example.test"].join("@");
  const SMTP = {
    settings: { host: "127.0.0.1", port: 2525, from: mail("home"), security: "none" as const },
  };
  type Told = {
    crashing?: boolean;
    incidents?: number;
    budget?: number;
    quiet?: boolean;
    /** The harness could not be asked: its row says nothing. */
    unread?: boolean;
    /** Not all its budget records could be read: what is spent is at least `budget`. */
    partial?: boolean;
  };

  /** Home over one harness whose signals `now` names, telling its webhook and an owner's email. */
  function telling(now: Told) {
    const hangar = hangarIn(rootDir());
    const warnings: string[] = [];
    let answer: SendAnswer = { ok: true };
    const { senders, recorded } = recordingSenders(() => answer);
    const rules = (["crash-looping", "incident-opened", "budget-80"] as const).reduce(
      (all, kind) => ruleOn(kind, ["webhook"], all),
      allOff,
    );
    const ports = portsOf(
      hangar,
      () =>
        tickInput({
          home: home({
            rules,
            webhookUrl: HOOK,
            ...(now.quiet === true
              ? { quietHours: { enabled: true, startHour: 0, endHour: 23, utcOffsetMinutes: 0 } }
              : {}),
          }),
          recipients: [person(PRN.owner, "owner")],
          records: new Map([[PRN.owner, record({ sinks: { email: mail("sam") } })]]),
          attention: [],
          harnesses: harnessesOf(1),
          signals: [
            signal({
              procState: now.crashing === true ? "crash-looping" : null,
              openIncidents: now.incidents ?? 0,
              budgetUsedRatio: now.budget ?? null,
              ...(now.partial === true ? { unread: ["budget-80" as const] } : {}),
              ...(now.unread === true
                ? {
                    procState: null,
                    openIncidents: 0,
                    budgetUsedRatio: null,
                    unread: [...STATE_KEYED_KINDS],
                  }
                : {}),
            }),
          ],
          webhook: { url: HOOK },
          smtp: SMTP,
        }),
      senders,
      warnings,
    );
    return {
      hangar,
      ports,
      warnings,
      failNext: (failing: boolean) => {
        answer = failing ? { ok: false, error: "the receiver said no" } : { ok: true };
      },
      posts: () => recorded.webhook.map((r) => r.headers["webhook-id"] as string),
      mails: () => recorded.email.map((m) => /^Message-ID: (.+)$/im.exec(m.message)?.[1]),
      kinds: () => new Set(claimsOf(hangar).map((c) => c.split("/")[0])),
    };
  }

  test("has a webhook-id and a Message-ID of its own", async () => {
    const now: Told = { crashing: true };
    const { hangar, ports, posts, mails } = telling(now);
    const state = createTickState();
    await runNotificationsTick(ports, state, NOW);
    now.crashing = false;
    await runNotificationsTick(ports, state, NOW + MIN);
    now.crashing = true;
    await runNotificationsTick(ports, state, NOW + 2 * MIN);
    await runNotificationsTick(ports, state, NOW + 3 * MIN);
    expect([posts().length, new Set(posts()).size]).toEqual([2, 2]);
    expect([mails().length, new Set(mails()).size]).toEqual([2, 2]);
    expect(mails()).not.toContain(undefined);
    expect(linesOf(hangar).every((l) => l["outcome"] === "sent")).toBe(true);
  });

  test("a budget read in part tells what it is sure of, and less than was told is no fall", async () => {
    for (const restart of [false, true]) {
      const now: Told = {};
      const { ports, posts } = telling(now);
      let state = createTickState();
      const counts: number[] = [];
      for (const [n, [budget, partial]] of (
        [
          [undefined, true],
          [0.85, true],
          [0.95, true],
          [0.85, true],
          [0.3, true],
          [0.95, false],
          [1.02, true],
          [0.95, false],
          [1.02, false],
        ] as const
      ).entries()) {
        now.budget = budget;
        now.partial = partial;
        if (restart) state = createTickState();
        await runNotificationsTick(ports, state, NOW + n * MIN);
        counts.push(posts().length);
      }
      // The last but one was read whole, so that was a fall.
      expect([restart, counts]).toEqual([restart, [0, 1, 2, 2, 2, 2, 3, 3, 4]]);
    }
  });

  test("a send that failed keeps its id on the next tick, with a restart between or without", async () => {
    for (const restart of [false, true]) {
      const { ports, posts, mails, failNext } = telling({ crashing: true });
      const state = createTickState();
      failNext(true);
      expect((await runNotificationsTick(ports, state, NOW)).failed).toBe(2);
      failNext(false);
      const next = restart ? createTickState() : state;
      expect((await runNotificationsTick(ports, next, NOW + MIN)).sent).toBe(2);
      expect([posts().length, new Set(posts()).size]).toEqual([2, 1]);
      expect([mails().length, new Set(mails()).size]).toEqual([2, 1]);
    }
  });

  test("a restart, and a second process beside the first, tell nothing more of it", async () => {
    const { hangar, ports, posts, mails } = telling({ crashing: true, incidents: 2 });
    const [first, second] = [createTickState(), createTickState()];
    await runNotificationsTick(ports, first, NOW);
    const claims = claimsOf(hangar);
    expect(claims.filter((c) => c.startsWith("state/"))).toHaveLength(2);
    for (const [i, state] of [second, first, createTickState(), second].entries()) {
      await runNotificationsTick(ports, state, NOW + (i + 1) * MIN);
    }
    expect([posts().length, mails().length]).toEqual([2, 2]);
    expect(claimsOf(hangar)).toEqual(claims);
  });

  test("a harness that could not be asked for a tick has not recovered", async () => {
    const now: Told = { crashing: true, incidents: 2 };
    const { hangar, ports, posts } = telling(now);
    const state = createTickState();
    await runNotificationsTick(ports, state, NOW);
    const claims = claimsOf(hangar);
    now.unread = true;
    await runNotificationsTick(ports, state, NOW + MIN);
    now.unread = false;
    await runNotificationsTick(ports, state, NOW + 2 * MIN);
    expect([posts().length, claimsOf(hangar)]).toEqual([2, claims]);
  });

  test("only what it could not be asked about stands: the rest is over when it is", async () => {
    const now: Told = { crashing: true, incidents: 2 };
    const { hangar, ports, posts } = telling(now);
    const state = createTickState();
    await runNotificationsTick(ports, state, NOW);
    const partly = {
      ...ports,
      gather: async (at: number) => {
        const input = await ports.gather(at);
        const signals = input.signals.map((s) => ({
          ...s,
          openIncidents: 0,
          unread: ["incident-opened" as const],
        }));
        return { ...input, signals };
      },
    };
    now.crashing = false;
    await runNotificationsTick(partly, state, NOW + MIN);
    expect(claimsOf(hangar).filter((c) => c.startsWith("state/"))).toHaveLength(1);
    now.crashing = true;
    for (const n of [2, 3]) await runNotificationsTick(ports, state, NOW + n * MIN);
    expect([posts().length, new Set(posts()).size]).toEqual([3, 3]);
  });

  test("two processes that both see it first tell of it under the same ids", async () => {
    const { hangar, ports, posts, mails } = telling({ crashing: true, incidents: 2 });
    const states = [createTickState(), createTickState()];
    await Promise.all(states.map((state) => runNotificationsTick(ports, state, NOW)));
    expect(claimsOf(hangar).filter((c) => c.startsWith("state/"))).toHaveLength(2);
    // Each may have made an attempt; a receiver sees one id for each condition.
    expect([new Set(posts()).size, new Set(mails()).size]).toEqual([2, 2]);
    const made = posts().length + mails().length;
    for (const state of states) await runNotificationsTick(ports, state, NOW + MIN);
    expect(posts().length + mails().length).toBe(made);
  });

  test("with no way to remember it, it waits with one warning, and goes once there is one", async () => {
    const { hangar, ports, posts, warnings } = telling({ crashing: true, incidents: 1 });
    const claims = join(hangar, "notifications", "claims");
    mkdirSync(claims, { recursive: true });
    writeFileSync(join(claims, "state"), "not a folder");
    const state = createTickState();
    expect(await runNotificationsTick(ports, state, NOW)).toMatchObject({ sent: 0, failed: 0 });
    expect(posts()).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("could not be remembered");
    expect(readdirSync(claims)).toEqual(["state"]);
    unlinkSync(join(claims, "state"));
    await runNotificationsTick(ports, state, NOW + MIN);
    expect(posts()).toHaveLength(2);
    expect(warnings).toHaveLength(1);
  });

  describe("a count is told when it rises", () => {
    for (const [what, counts, told, of] of [
      ["incidents 1, 2, 1", [1, 2, 1], 2, (n: number): Told => ({ incidents: n })],
      ["incidents 1, 2, 1, 2", [1, 2, 1, 2], 3, (n: number): Told => ({ incidents: n })],
      ["incidents 1, 0, 1", [1, 0, 1], 2, (n: number): Told => ({ incidents: n })],
      ["incidents 3, 1, 2, 2", [3, 1, 2, 2], 2, (n: number): Told => ({ incidents: n })],
      ["tenths of a budget 8, 9, 8", [8, 9, 8], 2, (n: number): Told => ({ budget: n / 10 })],
      ["tenths of a budget 8, 7, 8", [8, 7, 8], 2, (n: number): Told => ({ budget: n / 10 })],
    ] as const) {
      for (const restart of [false, true]) {
        test(`${what}: ${told} notices${restart ? ", restarted between ticks" : ""}`, async () => {
          const now: Told = {};
          const { hangar, ports, posts, mails } = telling(now);
          let state = createTickState();
          for (const [i, n] of counts.entries()) {
            Object.assign(now, of(n));
            // Two ticks at each count: the second finds nothing new.
            for (const again of [0, 1]) {
              if (restart) state = createTickState();
              await runNotificationsTick(ports, state, NOW + (2 * i + again) * MIN);
              const levels = claimsOf(hangar).filter((c) => c.startsWith("level/"));
              expect(levels.length).toBeLessThanOrEqual(1);
            }
          }
          expect([posts().length, new Set(posts()).size]).toEqual([told, told]);
          expect([mails().length, new Set(mails()).size]).toEqual([told, told]);
        });
      }
    }

    test("a fall and a rise quiet hours hid are one more notice when they end", async () => {
      const now: Told = { incidents: 2 };
      const { ports, posts } = telling(now);
      const state = createTickState();
      await runNotificationsTick(ports, state, NOW);
      expect(posts()).toHaveLength(1);
      now.quiet = true;
      for (const [i, n] of [1, 2].entries()) {
        now.incidents = n;
        const report = await runNotificationsTick(ports, state, NOW + (i + 1) * MIN);
        // Back at 1 there is nothing more to send, so nothing is held.
        expect([n, report.sent, report.held, posts().length]).toEqual([n, 0, n === 1 ? 0 : 2, 1]);
      }
      now.quiet = false;
      await runNotificationsTick(ports, state, NOW + 3 * MIN);
      await runNotificationsTick(ports, state, NOW + 4 * MIN);
      expect([posts().length, new Set(posts()).size]).toEqual([2, 2]);
    });

    test("quiet hours, and a sink that cannot carry it, remember nothing yet", async () => {
      const now: Told = { incidents: 2, quiet: true };
      const { hangar, ports, posts } = telling(now);
      const noMail = {
        ...ports,
        gather: async (at: number) => {
          const { smtp: _none, ...input } = await ports.gather(at);
          return { ...input, records: new Map() };
        },
      };
      await runNotificationsTick(noMail, createTickState(), NOW);
      await runNotificationsTick({ ...noMail, senders: {} }, createTickState(), NOW + MIN);
      now.quiet = false;
      await runNotificationsTick({ ...noMail, senders: {} }, createTickState(), NOW + 2 * MIN);
      expect([claimsOf(hangar), posts()]).toEqual([[], []]);
    });

    test("once it clears, nothing it was remembered by is left", async () => {
      const now: Told = { incidents: 1, budget: 0.8 };
      const { ports, kinds } = telling(now);
      const state = createTickState();
      await runNotificationsTick(ports, state, NOW);
      now.incidents = 2;
      now.budget = 0.95;
      await runNotificationsTick(ports, state, NOW + MIN);
      expect(kinds()).toEqual(new Set(["try", "sent", "state", "level"]));
      now.incidents = 0;
      now.budget = 0.1;
      await runNotificationsTick(ports, state, NOW + 2 * MIN);
      expect(kinds()).toEqual(new Set(["try", "sent"]));
    });
  });
});

describe("a daily summary quiet hours hold past midnight", () => {
  const mail = (name: string): string => [name, "example.test"].join("@");

  /** One person with a summary at 23:00 and quiet hours from 22:00 to 07:00 in `timezone`. */
  function held(timezone: string) {
    const root = rootDir();
    const hangar = hangarIn(root);
    const dir = harnessDir(root, "a");
    const told = { digest: true, recipients: true, at: "23:00" };
    const { senders, recorded } = recordingSenders();
    const ports = portsOf(
      hangar,
      (now) =>
        tickInput({
          home: home({ rules: allOff }),
          recipients: told.recipients ? [person(PRN.operator, "operator")] : [],
          records: new Map([
            [
              PRN.operator,
              record({
                sinks: { email: mail("op") },
                quiet: { timezone, quietWindows: [{ start: "22:00", end: "07:00" }] },
                digest: told.digest ? { at: told.at, timezone } : null,
              }),
            ],
          ]),
          attention: foldAll([dir], now),
          harnesses: harnessesOf(1),
          smtp: {
            settings: { host: "127.0.0.1", port: 2525, from: mail("home"), security: "none" },
          },
        }),
      senders,
    );
    // 2026-11-10T00:00 in `timezone`, which keeps one offset through these days.
    const midnight = Date.parse("2026-11-10T00:00:00.000Z") - offsetOf(timezone);
    return {
      hangar,
      dir,
      told,
      /** A tick at `time` on day `day` of November; the report, and how many mails in all. */
      at: async (day: number, time: string, state = createTickState()) => {
        const [h, m] = time.split(":").map(Number) as [number, number];
        const now = midnight + (day - 10) * DAY + h * HOUR + m * MIN;
        const report = await runNotificationsTick(ports, state, now);
        return { report, mails: recorded.email.length };
      },
      when: (day: number, h: number) => midnight + (day - 10) * DAY + h * HOUR,
      subjects: () => recorded.email.map((m) => /^Subject: (.+)$/im.exec(m.message)?.[1]),
      inApp: () => deliveredTo(hangar, PRN.operator).lines.map((l) => l.ref),
      remembered: () => claimsOf(hangar).filter((c) => c.startsWith("held/")).length,
    };
  }
  const offsetOf = (timezone: string): number => (timezone === "UTC" ? 0 : -10 * HOUR);

  for (const timezone of ["UTC", "Pacific/Honolulu"]) {
    for (const restart of [false, true]) {
      const kept = restart ? "a restart between ticks" : "one process";
      test(`goes once when they end, in ${timezone} with ${kept}`, async () => {
        const home_ = held(timezone);
        await parkRequest(home_.dir, { at: home_.when(10, 15) });
        const one = createTickState();
        const state = () => (restart ? createTickState() : one);
        const heldRows = (report: { heldRows: readonly { ref: string; nextAllowed?: string }[] }) =>
          report.heldRows.map((h) => [h.ref, h.nextAllowed]);
        const seven = iso(home_.when(11, 7));

        const late = await home_.at(10, "23:01", state());
        expect([late.mails, heldRows(late.report)]).toEqual([0, [["2026-11-10", seven]]]);
        expect(home_.inApp()).toEqual(["2026-11-10"]);
        const night = await home_.at(11, "02:00", state());
        expect([night.mails, heldRows(night.report)]).toEqual([0, [["2026-11-10", seven]]]);
        expect([home_.inApp().length, home_.remembered()]).toEqual([1, 1]);

        expect((await home_.at(11, "07:01", state())).mails).toBe(1);
        expect((await home_.at(11, "07:02", state())).mails).toBe(1);
        expect((await home_.at(11, "15:00")).mails).toBe(1);
        expect(home_.subjects()).toEqual(["Your daily summary: 1 waiting"]);
        // It went that morning, so when quiet hours begin again nothing is held.
        const evening = await home_.at(11, "22:30", state());
        expect([evening.mails, heldRows(evening.report), home_.remembered()]).toEqual([1, [], 0]);

        // That day's own is another one.
        await home_.at(11, "23:00", state());
        expect(home_.inApp()).toEqual(["2026-11-11", "2026-11-10"]);
        expect(home_.remembered()).toBe(1);
        expect((await home_.at(12, "07:00", state())).mails).toBe(2);
        expect(home_.inApp()).toHaveLength(2);
      });
    }
  }

  test("one due inside them is held once, not again the next evening or night", async () => {
    const home_ = held("UTC");
    home_.told.at = "06:00";
    await parkRequest(home_.dir, { at: home_.when(10, 15) });
    const state = createTickState();
    const heldAt = async (day: number, time: string) => {
      const { report, mails } = await home_.at(day, time, state);
      return [mails, report.heldRows.map((h) => h.ref), report.held, home_.remembered()];
    };
    expect(await heldAt(11, "06:01")).toEqual([0, ["2026-11-11"], 1, 1]);
    expect(await heldAt(11, "07:01")).toEqual([1, [], 0, 0]);
    expect(await heldAt(11, "23:00")).toEqual([1, [], 0, 0]);
    expect(await heldAt(12, "03:00")).toEqual([1, [], 0, 0]);
    expect(await heldAt(12, "06:01")).toEqual([1, ["2026-11-12"], 1, 1]);
  });

  test("does not go when nothing waits as they end, and what comes later is the next one's", async () => {
    const home_ = held("UTC");
    const id = await parkRequest(home_.dir, { at: home_.when(10, 15) });
    await home_.at(10, "23:01");
    expect(home_.remembered()).toBe(1);
    await decideRequest(home_.dir, id, home_.when(11, 1));
    expect((await home_.at(11, "07:01")).mails).toBe(0);
    expect(home_.remembered()).toBe(0);
    await parkRequest(home_.dir, { tool: "Read", input: { path: "x" }, at: home_.when(11, 9) });
    expect((await home_.at(11, "10:00")).mails).toBe(0);
  });

  test("turned off it is forgotten, also when it is turned on again before they end", async () => {
    const home_ = held("UTC");
    await parkRequest(home_.dir, { at: home_.when(10, 15) });
    await home_.at(10, "23:01");
    home_.told.digest = false;
    await home_.at(11, "02:00");
    expect(home_.remembered()).toBe(0);
    home_.told.digest = true;
    await home_.at(11, "06:00");
    expect((await home_.at(11, "07:01")).mails).toBe(0);
  });

  test("first set in the morning, it sends nothing for the day before", async () => {
    const home_ = held("UTC");
    await parkRequest(home_.dir, { at: home_.when(10, 15) });
    home_.told.digest = false;
    await home_.at(10, "23:01");
    home_.told.digest = true;
    expect((await home_.at(11, "10:00")).mails).toBe(0);
    expect(home_.remembered()).toBe(0);
  });

  test("a tick that finds no one to tell loses none", async () => {
    const home_ = held("UTC");
    await parkRequest(home_.dir, { at: home_.when(10, 15) });
    await home_.at(10, "23:01");
    home_.told.recipients = false;
    await home_.at(11, "03:00");
    expect(home_.remembered()).toBe(1);
    home_.told.recipients = true;
    expect((await home_.at(11, "07:01")).mails).toBe(1);
  });
});

describe("runs that fail for one cause", () => {
  const HOOK = "https://hooks.example.test/home";
  type Exit = HarnessSignal["recentExits"][number];

  /**
   * Home over harnesses that fail for one credential each (`own`), for one they share, or with
   * none set, told in its list and its webhook.
   */
  function failing(names: readonly string[], env: "own" | "shared" | "none" = "own") {
    const root = rootDir();
    const hangar = hangarIn(root);
    const dirs = names.map((name) => harnessDir(root, name));
    const shared = join(root, "shared.env");
    writeFileSync(shared, "ANTHROPIC_API_KEY=x\n");
    for (const dir of dirs) {
      if (env === "own") writeFileSync(join(dir, ".env"), "ANTHROPIC_API_KEY=x\n");
      if (env === "shared") symlinkSync(shared, join(dir, ".env"));
    }
    const exits = new Map<string, Exit[]>(dirs.map((dir) => [dir, []]));
    let executions = 0;
    let unread: string | undefined;
    let how: "missing" | "stale" = "missing";
    let quiet = false;
    let answer: SendAnswer = { ok: true };
    const people = { list: [person(PRN.owner, "owner")] };
    const warnings: string[] = [];
    const { senders, recorded } = recordingSenders(() => answer);
    const ports = portsOf(
      hangar,
      (now) =>
        tickInput({
          home: home({
            rules: ruleOn("exit-30", ["in-app", "webhook"], allOff),
            webhookUrl: HOOK,
            ...(quiet
              ? { quietHours: { enabled: true, startHour: 0, endHour: 23, utcOffsetMinutes: 0 } }
              : {}),
          }),
          recipients: people.list,
          attention: foldAll(dirs, now).flatMap((a, i) => {
            if (dirs[i] !== unread) return [a];
            // Cut short, a read has the oldest lines and none of the newest failures.
            const cut = { ...a, groups: [], runsBehind: true as const };
            return how === "missing" ? [] : [cut];
          }),
          harnesses: harnessesOf(dirs.length),
          signals: dirs.map((dir, i) =>
            signal({ harnessId: H[i] as string, recentExits: exits.get(dir) ?? [] }),
          ),
          webhook: { url: HOOK },
        }),
      senders,
      warnings,
    );
    return {
      root,
      hangar,
      dirs,
      ports,
      exits,
      people,
      warnings,
      fail: (dir: string, at: number) => {
        const execution = `run_${(++executions).toString(16).padStart(16, "0")}`;
        run(dir, { at, state: "failed", failureClass: "auth", execution });
        exits.get(dir)?.push({ runId: execution, exitCode: 30, endedAt: iso(at) });
      },
      unreadable: (dir: string | undefined, as: typeof how = "missing") => {
        unread = dir;
        how = as;
      },
      /** The spec of a harness with `text` in its place, away for `null`, or as it was. */
      spec: (dir: string, text?: string | null) => {
        const at = join(dir, "crewhaus.yaml");
        if (!existsSync(`${at}.kept`)) renameSync(at, `${at}.kept`);
        if (text === undefined) renameSync(`${at}.kept`, at);
        else if (text !== null) writeFileSync(at, text);
      },
      quietly: (now: boolean) => {
        quiet = now;
      },
      failNext: (failing: boolean) => {
        answer = failing ? { ok: false, error: "the receiver said no" } : { ok: true };
      },
      posts: () => recorded.webhook.map((r) => r.headers["webhook-id"] as string),
      kinds: () => recorded.webhook.map((r) => JSON.parse(r.body).kind as string),
      /** The words of each post. */
      words: () => recorded.webhook.map((r) => JSON.parse(r.body).label as string),
      refs: () => deliveredTo(hangar, PRN.owner).lines.map((l) => l.ref),
      /** Why each entry of a person's list is there, oldest first. */
      reasons: (id: string) =>
        deliveredTo(hangar, id)
          .lines.map((l) => l.reason)
          .reverse(),
    };
  }

  test("are one post and one line however many fail, and the next outage is another", async () => {
    const { hangar, dirs, ports, exits, fail, posts, refs } = failing(["a"]);
    const dir = dirs[0] as string;
    for (let n = 10; n > 0; n--) fail(dir, NOW - n * MIN);
    const group = itemsOf(dirs, NOW).find((i) => i.kind === "credential");
    expect(group?.affected.count).toBe(10);
    const att = group?.ref.split("/").pop() as string;
    const state = createTickState();
    expect(await runNotificationsTick(ports, state, NOW)).toMatchObject({ planned: 2, sent: 2 });
    expect([posts().length, refs()]).toEqual([1, [att]]);

    // An eleventh failure, a restart and a quiet minute tell nothing more.
    fail(dir, NOW + MIN);
    for (const [i, s] of [state, createTickState(), state].entries()) {
      expect((await runNotificationsTick(ports, s, NOW + (i + 2) * MIN)).sent).toBe(0);
    }
    expect(claimsOf(hangar).filter((c) => c.startsWith("state/"))).toHaveLength(1);

    // A success clears it. The next failure is told, with every old exit still in the signals.
    run(dir, { at: NOW + 10 * MIN, state: "succeeded" });
    expect((await runNotificationsTick(ports, state, NOW + 11 * MIN)).planned).toBe(0);
    expect(claimsOf(hangar).filter((c) => c.startsWith("state/"))).toEqual([]);
    fail(dir, NOW + 12 * MIN);
    expect(exits.get(dir)).toHaveLength(12);
    expect((await runNotificationsTick(ports, state, NOW + 13 * MIN)).sent).toBe(2);
    expect((await runNotificationsTick(ports, createTickState(), NOW + 14 * MIN)).sent).toBe(0);
    expect([posts().length, new Set(posts()).size]).toEqual([2, 2]);
    expect(refs()).toEqual([att, att]);
  });

  test("two causes are two notices, each over on its own", async () => {
    const { dirs, ports, fail, posts, refs } = failing(["a", "b"]);
    const [a, b] = dirs as [string, string];
    for (const dir of dirs) fail(dir, NOW - 5 * MIN);
    const state = createTickState();
    await runNotificationsTick(ports, state, NOW);
    expect([posts().length, new Set(refs()).size]).toEqual([2, 2]);
    run(a, { at: NOW + MIN, state: "succeeded" });
    await runNotificationsTick(ports, state, NOW + 2 * MIN);
    for (const dir of [a, b]) fail(dir, NOW + 3 * MIN);
    await runNotificationsTick(ports, state, NOW + 4 * MIN);
    // Only the one that had cleared is told again.
    expect([posts().length, new Set(posts()).size]).toEqual([3, 3]);
  });

  describe("a harness that could not be read whole", () => {
    for (const how of ["missing", "stale"] as const) {
      test(`${how} for a tick, it neither recovered nor failed anew`, async () => {
        const { hangar, dirs, ports, fail, unreadable, posts, refs, warnings } = failing([
          "a",
          "b",
        ]);
        const [a, b] = dirs as [string, string];
        for (let n = 10; n > 0; n--) fail(b, NOW - n * MIN);
        const state = createTickState();
        await runNotificationsTick(ports, state, NOW);
        expect([posts().length, refs().length]).toEqual([1, 1]);
        const claims = claimsOf(hangar);
        // Every exit is still in the signals, and none of them goes by itself.
        unreadable(b, how);
        for (const s of [state, createTickState()]) await runNotificationsTick(ports, s, NOW + MIN);
        expect([posts().length, refs().length]).toEqual([1, 1]);
        expect(claimsOf(hangar)).toEqual(claims);
        // Said once for each process, when nothing else said it.
        const said = warnings.filter((w) => w.includes(H[1]) && w.includes("read whole"));
        expect(said).toHaveLength(how === "stale" ? 2 : 0);
        // Another harness's failure is told meanwhile, on its own cause.
        fail(a, NOW + MIN);
        await runNotificationsTick(ports, state, NOW + 2 * MIN);
        expect(posts()).toHaveLength(2);
        unreadable(undefined);
        await runNotificationsTick(ports, state, NOW + 3 * MIN);
        expect(posts()).toHaveLength(2);
        // Read again and recovered, it is over.
        for (const dir of dirs) run(dir, { at: NOW + 4 * MIN, state: "succeeded" });
        await runNotificationsTick(ports, state, NOW + 5 * MIN);
        expect(claimsOf(hangar).filter((c) => /^(state|level)\//.test(c))).toEqual([]);
      });

      test(`${how} for good, it holds back no other harness's next outage`, async () => {
        for (const env of ["own", "shared"] as const) {
          const { dirs, ports, fail, unreadable, posts, kinds } = failing(["a", "b"], env);
          const [a, b] = dirs as [string, string];
          const state = createTickState();
          // Part of the cause when it was last read, where the two share one.
          fail(a, NOW - 3 * MIN);
          fail(b, NOW - 2 * MIN);
          await runNotificationsTick(ports, state, NOW);
          const before = posts().length;
          unreadable(a, how);
          await runNotificationsTick(ports, state, NOW + MIN);
          run(b, { at: NOW + 2 * MIN, state: "succeeded" });
          await runNotificationsTick(ports, state, NOW + 3 * MIN);
          expect(posts()).toHaveLength(before);
          fail(b, NOW + HOUR);
          await runNotificationsTick(ports, state, NOW + HOUR + MIN);
          await runNotificationsTick(ports, createTickState(), NOW + HOUR + 2 * MIN);
          // Beside the outage, only that `a` has not been read for so long.
          const later = kinds().slice(before).sort();
          expect([env, later]).toEqual([env, ["exit-30", "runs-unreadable"]]);
        }
      });
    }

    for (const how of ["missing", "stale"] as const) {
      test(`${how} while it recovered and failed again, it is told once it is read`, async () => {
        const { dirs, ports, fail, unreadable, posts, refs } = failing(["a"]);
        const [a] = dirs as [string];
        const state = createTickState();
        fail(a, NOW - MIN);
        await runNotificationsTick(ports, state, NOW);
        unreadable(a, how);
        await runNotificationsTick(ports, state, NOW + MIN);
        run(a, { at: NOW + 2 * MIN, state: "succeeded" });
        fail(a, NOW + 3 * MIN);
        await runNotificationsTick(ports, state, NOW + 4 * MIN);
        expect(posts()).toHaveLength(1);
        unreadable(undefined);
        for (const s of [state, createTickState()]) {
          await runNotificationsTick(ports, s, NOW + 5 * MIN);
        }
        expect([posts().length, new Set(posts()).size, refs().length]).toEqual([2, 2, 2]);
      });
    }

    test("for a while, its readers are told that alone, once for each time it lasts", async () => {
      for (const how of ["missing", "stale"] as const) {
        const { hangar, dirs, ports, fail, unreadable, posts, refs } = failing(["a", "b"]);
        const [a, b] = dirs as [string, string];
        const labels = () => deliveredTo(hangar, PRN.owner).lines.map((l) => [l.kind, l.ref]);
        const state = createTickState();
        unreadable(a, how);
        fail(a, NOW - 5 * MIN);
        await runNotificationsTick(ports, state, NOW);
        await runNotificationsTick(ports, state, NOW + RUNS_UNREAD_TOLD_MS - 1000);
        expect(posts()).toEqual([]);
        let at = NOW + RUNS_UNREAD_TOLD_MS;
        await runNotificationsTick(ports, state, at);
        expect([posts().length, labels()]).toEqual([1, [["runs-unreadable", H[0]]]]);
        // Neither a restart nor another harness's failure tells it again.
        fail(b, at);
        for (const s of [state, createTickState(), state]) {
          at += MIN;
          await runNotificationsTick(ports, s, at);
        }
        expect(posts()).toHaveLength(2);
        // Read again, what failed there meanwhile is told, and the next time it lasts is another.
        unreadable(undefined);
        await runNotificationsTick(ports, state, at + MIN);
        expect([posts().length, refs()[0]]).toEqual([3, expect.stringMatching(/^att_/)]);
        unreadable(a, how);
        for (const later of [2 * MIN, 2 * MIN + RUNS_UNREAD_TOLD_MS, HOUR]) {
          await runNotificationsTick(ports, state, at + later);
        }
        expect([posts().length, new Set(posts()).size]).toEqual([4, 4]);
      }
    });

    test("nor did one whose folder is away, and that is not said of its records", async () => {
      const { hangar, dirs, ports, fail, posts, kinds, unreadable } = failing(["a", "b"]);
      const [a] = dirs as [string, string];
      const state = createTickState();
      fail(a, NOW - MIN);
      await runNotificationsTick(ports, state, NOW);
      const claims = claimsOf(hangar);
      const away = {
        ...ports,
        gather: async (now: number) => {
          const input = await ports.gather(now);
          return {
            ...input,
            harnesses: input.harnesses.filter((h) => h.id !== H[0]),
            attention: input.attention.filter((x) => x.harness !== H[0]),
            signals: input.signals.map((s) =>
              s.harnessId === H[0] ? { ...s, recentExits: [], unread: [...STATE_KEYED_KINDS] } : s,
            ),
          };
        },
      };
      for (const n of [1, 30, 60]) await runNotificationsTick(away, state, NOW + n * MIN);
      expect([posts().length, claimsOf(hangar)]).toEqual([1, claims]);
      // Back, its records have ten minutes of their own.
      unreadable(a, "stale");
      for (const n of [61, 70]) await runNotificationsTick(ports, state, NOW + n * MIN);
      expect(kinds()).toEqual(["exit-30"]);
      await runNotificationsTick(ports, state, NOW + 71 * MIN);
      expect(kinds()).toEqual(["exit-30", "runs-unreadable"]);
    });

    /** What can stand where a harness's spec was that says nothing of its credential. */
    const NO_SPEC: ReadonlyArray<readonly [string, string | null]> = [
      ["empty", ""],
      ["away", null],
      ["half typed", "name: a\ntarget: cli\nagent:\n  instructions: help\n"],
    ];

    for (const [what, text] of NO_SPEC) {
      test(`nor did one that goes on failing while its spec is ${what} for a tick`, async () => {
        const { dirs, ports, fail, spec, posts, refs, warnings } = failing(["a"], "none");
        const [a] = dirs as [string];
        const state = createTickState();
        for (let n = 1; n <= 8; n++) {
          fail(a, NOW + n * MIN);
          if (n === 4) spec(a, text);
          await runNotificationsTick(ports, state, NOW + n * MIN + 1000);
          if (n === 4) spec(a);
          expect([n, posts().length, refs().length]).toEqual([n, 1, 1]);
        }
        // Its run records were read: nothing says that they were not.
        expect(warnings).toEqual([]);
      });

      test(`one whose spec stays ${what} is told of once ten minutes went by, and then at once`, async () => {
        const { dirs, ports, fail, spec, posts, kinds } = failing(["a"], "none");
        const [a] = dirs as [string];
        const state = createTickState();
        const tick = (n: number) => runNotificationsTick(ports, state, NOW + n * MIN);
        spec(a, text);
        for (const n of [0, 5, 9]) {
          fail(a, NOW + n * MIN - 1000);
          await tick(n);
        }
        expect(posts()).toEqual([]);
        for (const n of [10, 11, 12]) {
          fail(a, NOW + n * MIN - 1000);
          await tick(n);
        }
        expect(kinds()).toEqual(["exit-30"]);
        // The wait was for the spec, not for each outage.
        run(a, { at: NOW + 13 * MIN, state: "succeeded" });
        await tick(14);
        fail(a, NOW + 15 * MIN);
        await tick(16);
        expect(kinds()).toEqual(["exit-30", "exit-30"]);
        // Its spec back, the same failures have another cause: nothing new.
        spec(a);
        for (const n of [17, 18]) await tick(n);
        expect([posts().length, new Set(posts()).size]).toEqual([2, 2]);
      });
    }

    test("a spec under its other name, or linked from elsewhere, is read: a failure is told at once", async () => {
      for (const how of ["crewhaus.yml", "a link"]) {
        const { root, dirs, ports, fail, kinds } = failing(["a"]);
        const [a] = dirs as [string];
        const at = join(a, "crewhaus.yaml");
        const to = how === "a link" ? join(root, "shared.yaml") : join(a, how);
        renameSync(at, to);
        if (how === "a link") symlinkSync(to, at);
        fail(a, NOW - MIN);
        await runNotificationsTick(ports, createTickState(), NOW);
        expect([how, kinds()]).toEqual([how, ["exit-30"]]);
      }
    });

    test("its new failure waits, and is told with its group once it is read", async () => {
      const { dirs, ports, fail, unreadable, posts, refs } = failing(["a"]);
      const [a] = dirs as [string];
      const state = createTickState();
      unreadable(a, "stale");
      for (const n of [5, 4, 3]) fail(a, NOW - n * MIN);
      expect(await runNotificationsTick(ports, state, NOW)).toMatchObject({ planned: 0 });
      unreadable(undefined);
      await runNotificationsTick(ports, state, NOW + MIN);
      expect(posts()).toHaveLength(1);
      expect(refs()).toEqual([expect.stringMatching(/^att_/)]);
    });
  });

  describe("a recovery no tick saw", () => {
    test("is one all the same: what fails after it is told, with a restart between or without", async () => {
      for (const restart of [false, true]) {
        const { dirs, ports, fail, posts, refs } = failing(["a"]);
        const [a] = dirs as [string];
        let state = createTickState();
        const tick = async (at: number) => {
          if (restart) state = createTickState();
          await runNotificationsTick(ports, state, at);
        };
        for (const n of [3, 2, 1]) fail(a, NOW - n * MIN);
        await tick(NOW);
        fail(a, NOW + MIN);
        await tick(NOW + 2 * MIN);
        expect(posts()).toHaveLength(1);
        for (const round of [1, 2]) {
          const then = NOW + round * HOUR;
          run(a, { at: then, state: "succeeded" });
          fail(a, then + MIN);
          fail(a, then + 2 * MIN);
          await tick(then + 3 * MIN);
          await tick(then + 4 * MIN);
          fail(a, then + 5 * MIN);
          await tick(then + 6 * MIN);
          expect([posts().length, new Set(posts()).size]).toEqual([round + 1, round + 1]);
          expect(refs()).toHaveLength(round + 1);
        }
      }
    });

    test("is one harness's alone, where another still fails for the cause", async () => {
      const { dirs, ports, fail, people, posts, reasons } = failing(["a", "b"], "shared");
      const [, b] = dirs as [string, string];
      people.list = [
        person(PRN.owner, "owner"),
        person(PRN.viewer, "viewer", { harnesses: [H[0]] }),
      ];
      for (const dir of dirs) fail(dir, NOW - MIN);
      const state = createTickState();
      await runNotificationsTick(ports, state, NOW);
      run(b, { at: NOW + MIN, state: "succeeded" });
      fail(b, NOW + 2 * MIN);
      for (const n of [3, 4]) await runNotificationsTick(ports, state, NOW + n * MIN);
      expect([posts().length, reasons(PRN.owner).length, reasons(PRN.viewer).length]).toEqual([
        2, 2, 1,
      ]);
    });

    test("a failure stamped ahead of the clock is told once, however many ticks come before it", async () => {
      const { dirs, ports, fail, posts } = failing(["a"]);
      const [a] = dirs as [string];
      const state = createTickState();
      fail(a, NOW - MIN);
      await runNotificationsTick(ports, state, NOW);
      run(a, { at: NOW + MIN, state: "succeeded" });
      fail(a, NOW + 30 * MIN);
      for (const n of [2, 3, 4, 40, 41]) await runNotificationsTick(ports, state, NOW + n * MIN);
      expect([posts().length, new Set(posts()).size]).toEqual([2, 2]);
    });

    test("a failure stamped a year ahead is told once and hides none after it", async () => {
      for (const restart of [false, true]) {
        const { dirs, ports, fail, posts } = failing(["a"]);
        const [a] = dirs as [string];
        let state = createTickState();
        const tick = async (at: number) => {
          if (restart) state = createTickState();
          await runNotificationsTick(ports, state, at);
        };
        fail(a, NOW + 365 * DAY);
        await tick(NOW);
        await tick(NOW + MIN);
        // Nor does one more of them, stamped before it.
        fail(a, NOW + 300 * DAY);
        await tick(NOW + 2 * MIN);
        expect(posts()).toHaveLength(1);
        for (const outage of [1, 2, 3]) {
          const then = NOW + outage * HOUR;
          run(a, { at: then, state: "succeeded" });
          await tick(then + MIN);
          expect([outage, posts().length]).toEqual([outage, outage]);
          for (const n of [2, 4]) {
            fail(a, then + n * MIN);
            await tick(then + (n + 1) * MIN);
          }
          expect([outage, posts().length]).toEqual([outage, outage + 1]);
        }
        expect(new Set(posts()).size).toBe(4);
      }
    });

    test("one told before its time is not told again when the clock gets there", async () => {
      const { dirs, ports, fail, posts } = failing(["a"]);
      const [a] = dirs as [string];
      const state = createTickState();
      fail(a, NOW + 30 * MIN);
      for (const n of [0, 1, 31, 32]) await runNotificationsTick(ports, state, NOW + n * MIN);
      // Nor does one more failure in the same outage tell it.
      fail(a, NOW + 33 * MIN);
      await runNotificationsTick(ports, state, NOW + 34 * MIN);
      expect(posts()).toHaveLength(1);
      run(a, { at: NOW + 35 * MIN, state: "succeeded" });
      fail(a, NOW + 36 * MIN);
      await runNotificationsTick(ports, state, NOW + 37 * MIN);
      expect(posts()).toHaveLength(2);
    });

    test("two told before their time are not told again as the clock reaches each", async () => {
      const { dirs, ports, fail, posts } = failing(["a"]);
      const [a] = dirs as [string];
      const state = createTickState();
      for (const n of [30, 20]) fail(a, NOW + n * MIN);
      for (const n of [0, 21, 22, 31, 32]) await runNotificationsTick(ports, state, NOW + n * MIN);
      expect(posts()).toHaveLength(1);
    });

    test("told with one ahead of the clock beside it, it is not told again under another id", async () => {
      const { dirs, ports, fail, posts } = failing(["a"], "none");
      const [a] = dirs as [string];
      const state = createTickState();
      for (const n of [-1, 30]) fail(a, NOW + n * MIN);
      await runNotificationsTick(ports, state, NOW);
      writeFileSync(join(a, ".env"), "ANTHROPIC_API_KEY=y\n");
      for (const n of [1, 2]) await runNotificationsTick(ports, state, NOW + n * MIN);
      expect(posts()).toHaveLength(1);
    });

    test("each outage is told after the clock was set back from what was told", async () => {
      for (const env of ["own", "none"] as const) {
        for (const restart of [false, true]) {
          const { dirs, ports, fail, posts } = failing(["a"], env);
          const [a] = dirs as [string];
          let state = createTickState();
          const tick = async (n: number) => {
            if (restart) state = createTickState();
            await runNotificationsTick(ports, state, NOW + n * MIN + 1000);
          };
          for (const n of [20, 30]) fail(a, NOW + n * MIN);
          await tick(30);
          expect(posts()).toHaveLength(1);
          const told: number[] = [];
          for (const n of [8, 11, 14]) {
            run(a, { at: NOW + n * MIN, state: "succeeded" });
            await tick(n);
            for (const more of [1, 2]) {
              fail(a, NOW + (n + more) * MIN);
              await tick(n + more);
            }
            told.push(posts().length);
          }
          expect([env, restart, told]).toEqual([env, restart, [2, 3, 4]]);
          // The clock gets to where it was: that was told.
          for (const n of [21, 31, 32]) await tick(n);
          expect(posts()).toHaveLength(4);
        }
      }
    });

    test("nor is an outage told again because the clock was set back in it", async () => {
      const { dirs, ports, fail, posts } = failing(["a"]);
      const [a] = dirs as [string];
      const state = createTickState();
      for (const n of [20, 30]) fail(a, NOW + n * MIN);
      for (const n of [31, 8, 9, 21, 22, 32]) {
        await runNotificationsTick(ports, state, NOW + n * MIN);
        expect([n, posts().length]).toEqual([n, 1]);
      }
    });

    test("is one where what was told cannot be written down any more", async () => {
      const { hangar, dirs, ports, fail, posts } = failing(["a"]);
      const [a] = dirs as [string];
      const state = createTickState();
      fail(a, NOW - MIN);
      await runNotificationsTick(ports, state, NOW);
      // A file where the folder of these claims should be: nobody can write there.
      const claims = join(hangar, "notifications", "claims", "told");
      renameSync(claims, `${claims}.away`);
      writeFileSync(claims, "");
      run(a, { at: NOW + MIN, state: "succeeded" });
      fail(a, NOW + 2 * MIN);
      for (const n of [3, 4, 5]) await runNotificationsTick(ports, state, NOW + n * MIN);
      expect(posts()).toHaveLength(2);
    });
  });

  describe("set aside by a person", () => {
    /** Set aside the open credential item, in each of these harnesses. */
    const setAside = async (
      dirs: readonly string[],
      at: number,
      event: "acknowledged" | "dismissed",
    ) => {
      const how = event === "dismissed" ? event : "acted";
      const item = itemsOf(dirs, at).find((i) => i.kind === "credential" && i.state === "open");
      if (item === undefined) throw new Error("no open credential item");
      for (const dir of dirs) {
        await act(dir, item, { state: "resolved", event, how, at: iso(at), by: PRN.owner });
      }
      const after = itemsOf(dirs, at).find((i) => i.kind === "credential");
      expect(after?.state).toBe("resolved");
    };

    for (const how of ["acknowledged", "dismissed"] as const) {
      for (const between of [true, false]) {
        test(`${how}, it is told when it happens again, ${between ? "a" : "no"} tick in between`, async () => {
          const { dirs, ports, fail, posts, refs } = failing(["a"]);
          const [a] = dirs as [string];
          const state = createTickState();
          const tick = (n: number) => runNotificationsTick(ports, state, NOW + n * MIN);
          fail(a, NOW - MIN);
          await tick(0);
          // One more of the same outage, which the person saw too.
          fail(a, NOW + MIN);
          await tick(2);
          await setAside(dirs, NOW + 3 * MIN, how);
          if (between) await tick(4);
          expect(posts()).toHaveLength(1);
          fail(a, NOW + 5 * MIN);
          await tick(6);
          expect([posts().length, new Set(posts()).size, refs().length]).toEqual([2, 2, 2]);
          // What fails after that is the same outage.
          fail(a, NOW + 7 * MIN);
          for (const n of [8, 9]) await tick(n);
          expect([posts().length, refs().length]).toEqual([2, 2]);
        });
      }
    }

    test("a line that closes it and does not say how sets nothing aside", async () => {
      const { dirs, ports, fail, posts } = failing(["a"]);
      const [a] = dirs as [string];
      const state = createTickState();
      fail(a, NOW - MIN);
      await runNotificationsTick(ports, state, NOW);
      const open = () => itemsOf(dirs, NOW).find((i) => i.kind === "credential");
      const line = { state: "resolved", event: "acknowledged", at: iso(NOW + MIN) } as const;
      await act(a, open() as NonNullable<ReturnType<typeof open>>, { ...line, by: PRN.owner });
      // The item stays open, so what fails after it is the same outage.
      expect(open()?.state).toBe("open");
      fail(a, NOW + 2 * MIN);
      for (const n of [3, 4]) await runNotificationsTick(ports, state, NOW + n * MIN);
      expect(posts()).toHaveLength(1);
    });

    test("it is told of again only where it failed since", async () => {
      const { dirs, ports, fail, people, posts, reasons } = failing(["a", "b"], "shared");
      const [, b] = dirs as [string, string];
      people.list = [
        person(PRN.owner, "owner"),
        person(PRN.viewer, "viewer", { harnesses: [H[0]] }),
      ];
      const state = createTickState();
      for (const dir of dirs) fail(dir, NOW - MIN);
      await runNotificationsTick(ports, state, NOW);
      await setAside(dirs, NOW + MIN, "acknowledged");
      fail(b, NOW + 2 * MIN);
      for (const n of [3, 4]) await runNotificationsTick(ports, state, NOW + n * MIN);
      expect([posts().length, reasons(PRN.owner).length, reasons(PRN.viewer).length]).toEqual([
        2, 2, 1,
      ]);
    });
  });

  describe("a notice held while one harness of its cause recovers", () => {
    for (const held of ["quiet hours", "a failed send"] as const) {
      for (const recovers of [true, false]) {
        const then = recovers ? "nothing goes for it" : "it goes when that one still fails";
        test(`by ${held}: ${then}`, async () => {
          const { dirs, ports, fail, posts, words, quietly, failNext } = failing(
            ["a", "b"],
            "shared",
          );
          const [a, b] = dirs as [string, string];
          const hold = held === "quiet hours" ? quietly : failNext;
          const state = createTickState();
          fail(a, NOW - MIN);
          await runNotificationsTick(ports, state, NOW);
          expect(posts()).toHaveLength(1);
          hold(true);
          fail(b, NOW + 5 * MIN);
          await runNotificationsTick(ports, state, NOW + 6 * MIN);
          const before = posts().length;
          if (recovers) run(b, { at: NOW + 7 * MIN, state: "succeeded" });
          hold(false);
          for (const n of [8, 9, 10]) await runNotificationsTick(ports, state, NOW + n * MIN);
          const named = words().slice(before);
          expect(named).toEqual(recovers ? [] : [expect.stringContaining("and 1 more")]);
        });
      }
    }

    test("the newer one that went stands for the older one that did not", async () => {
      const { dirs, ports, fail, posts, quietly } = failing(["a", "b"], "shared");
      const [a, b] = dirs as [string, string];
      const state = createTickState();
      quietly(true);
      fail(a, NOW - MIN);
      await runNotificationsTick(ports, state, NOW);
      fail(b, NOW + MIN);
      await runNotificationsTick(ports, state, NOW + 2 * MIN);
      expect(posts()).toEqual([]);
      quietly(false);
      await runNotificationsTick(ports, state, NOW + 3 * MIN);
      expect(posts()).toHaveLength(1);
      run(b, { at: NOW + 4 * MIN, state: "succeeded" });
      for (const n of [5, 6]) await runNotificationsTick(ports, state, NOW + n * MIN);
      expect(posts()).toHaveLength(1);
    });

    test("whoever was assigned the cause while both failed is not told of it again", async () => {
      const { dirs, ports, fail, people, reasons } = failing(["a", "b"], "shared");
      const [, b] = dirs as [string, string];
      people.list = [person(PRN.owner, "owner"), person(PRN.operator, "operator")];
      const state = createTickState();
      for (const [n, dir] of dirs.entries()) {
        fail(dir, NOW + n * MIN);
        await runNotificationsTick(ports, state, NOW + n * MIN + 1000);
      }
      await assign(dirs, NOW + 2 * MIN, PRN.operator);
      await runNotificationsTick(ports, state, NOW + 3 * MIN);
      const told = reasons(PRN.operator);
      expect(told.at(-1)).toBe("assigned");
      run(b, { at: NOW + 4 * MIN, state: "succeeded" });
      for (const n of [5, 6]) await runNotificationsTick(ports, state, NOW + n * MIN);
      expect(reasons(PRN.operator)).toEqual(told);
    });
  });

  describe("told once, whatever becomes of what the cause names", () => {
    const setKey = (dir: string) => writeFileSync(join(dir, ".env"), "ANTHROPIC_API_KEY=y\n");
    const spec = (dir: string) => join(dir, "crewhaus.yaml");
    /**
     * What happens to a harness between two ticks, one list for each story, and how many were
     * told once it failed again: a spec that came back repaired nothing, so none is new.
     */
    const repairs: Array<readonly [string, ReadonlyArray<(dir: string) => void>, number]> = [
      ["the key is written to .env", [setKey], 2],
      [
        "the spec is empty for a while",
        [
          (dir) => {
            renameSync(spec(dir), `${spec(dir)}.kept`);
            writeFileSync(spec(dir), "");
          },
          (dir) => renameSync(`${spec(dir)}.kept`, spec(dir)),
        ],
        1,
      ],
      [
        "the model is another provider's",
        [
          (dir) =>
            writeFileSync(
              spec(dir),
              readFileSync(spec(dir), "utf8").replace("claude-opus-5", "gpt-5"),
            ),
        ],
        2,
      ],
    ];
    for (const [what, steps, all] of repairs) {
      for (const restart of [false, true]) {
        test(`${what}${restart ? ", restarted between ticks" : ""}: only a new failure is told`, async () => {
          const { hangar, dirs, ports, fail, posts, refs } = failing(["a"], "none");
          const [dir] = dirs as [string];
          for (const n of [5, 4, 3, 2, 1]) fail(dir, NOW - n * MIN);
          const one = createTickState();
          let at = NOW;
          const tick = async () => {
            at += MIN;
            await runNotificationsTick(ports, restart ? createTickState() : one, at);
          };
          const causeNow = () =>
            itemsOf(dirs, at).find((i) => i.kind === "credential" && i.state === "open")?.ref;
          await tick();
          expect([posts().length, refs().length]).toEqual([1, 1]);
          for (const step of steps) {
            const before = causeNow();
            step(dir);
            expect(causeNow()).not.toBe(before);
            await tick();
            await tick();
            expect([posts().length, refs().length]).toEqual([1, 1]);
            // One episode at a time, and one claim of what was told.
            expect(claimsOf(hangar).filter((c) => c.startsWith("state/"))).toHaveLength(1);
            expect(toldClaims(hangar)).toHaveLength(1);
          }
          fail(dir, at + 1000);
          await tick();
          fail(dir, at + 1000);
          await tick();
          expect([posts().length, new Set(posts()).size, refs().length]).toEqual([all, all, all]);
        });
      }
    }

    test("a send that failed before the repair is made again after it, under the same id", async () => {
      const { dirs, ports, fail, failNext, posts } = failing(["a"], "none");
      const [dir] = dirs as [string];
      fail(dir, NOW - MIN);
      failNext(true);
      await runNotificationsTick(ports, createTickState(), NOW);
      setKey(dir);
      failNext(false);
      const state = createTickState();
      for (const n of [1, 2]) await runNotificationsTick(ports, state, NOW + n * MIN);
      expect([posts().length, new Set(posts()).size]).toEqual([2, 1]);
    });

    test("two harnesses that come to share it: what one of them still has to tell goes", async () => {
      for (const failed of [0, 1]) {
        const { dirs, ports, fail, failNext, posts, root } = failing(["a", "b"], "none");
        const [first, second] = failed === 0 ? [1, 0] : [0, 1];
        const state = createTickState();
        fail(dirs[first as number] as string, NOW - MIN);
        await runNotificationsTick(ports, state, NOW);
        fail(dirs[second as number] as string, NOW + MIN);
        failNext(true);
        await runNotificationsTick(ports, state, NOW + 2 * MIN);
        expect([posts().length, new Set(posts()).size]).toEqual([2, 2]);
        const [, waiting] = posts();
        failNext(false);
        for (const dir of dirs) symlinkSync(join(root, "shared.env"), join(dir, ".env"));
        expect(itemsOf(dirs, NOW).filter((i) => i.kind === "credential")).toHaveLength(1);
        for (const n of [3, 4]) await runNotificationsTick(ports, state, NOW + n * MIN);
        expect(posts().slice(2)).toEqual([waiting as string]);
      }
    });

    test("two harnesses that come to share it before either was told are one notice", async () => {
      const { dirs, ports, fail, failNext, posts, root } = failing(["a", "b"], "none");
      const state = createTickState();
      for (const dir of dirs) fail(dir, NOW - MIN);
      failNext(true);
      await runNotificationsTick(ports, state, NOW);
      expect(posts()).toHaveLength(2);
      for (const dir of dirs) symlinkSync(join(root, "shared.env"), join(dir, ".env"));
      // One attempt at the one that stands for both, not one at each.
      await runNotificationsTick(ports, state, NOW + MIN);
      expect(posts()).toHaveLength(3);
      failNext(false);
      const states = [state, state, createTickState()];
      for (const [n, s] of states.entries()) {
        await runNotificationsTick(ports, s, NOW + (n + 2) * MIN);
      }
      expect(posts()).toHaveLength(4);
    });

    test("an assignee hears of it where its rule goes, and not once more there after the repair", async () => {
      const { hangar, dirs, ports, fail } = failing(["a"], "none");
      const [dir] = dirs as [string];
      const rules = ruleOn("exit-30", ["in-app", "os"], allOff);
      const onOs = {
        ...ports,
        gather: async (now: number) => {
          const input = await ports.gather(now);
          return { ...input, home: { ...input.home, rules } };
        },
        refresh: unchanged,
      };
      const sinks = () =>
        linesOf(hangar)
          .map((l) => `${l["reason"]} ${l["sink"]}`)
          .sort();
      fail(dir, NOW - 5 * MIN);
      await assign(dirs, NOW - 4 * MIN, PRN.owner);
      const state = createTickState();
      await runNotificationsTick(onOs, state, NOW);
      expect(sinks()).toEqual(["assigned in-app", "assigned os"]);
      setKey(dir);
      for (const n of [1, 2]) await runNotificationsTick(onOs, state, NOW + n * MIN);
      expect(sinks()).toEqual(["assigned in-app", "assigned os"]);
    });

    test("whoever was told as its assignee is not told once more as anyone else", async () => {
      const { dirs, ports, fail, reasons } = failing(["a"], "none");
      const [dir] = dirs as [string];
      fail(dir, NOW - 5 * MIN);
      await assign(dirs, NOW - 4 * MIN, PRN.owner);
      const state = createTickState();
      await runNotificationsTick(ports, state, NOW);
      expect(reasons(PRN.owner)).toEqual(["assigned"]);
      setKey(dir);
      await runNotificationsTick(ports, state, NOW + MIN);
      expect(reasons(PRN.owner)).toEqual(["assigned"]);
      // Given to them again, as the item it is now, they hear of it.
      await assign(dirs, NOW + 2 * MIN, PRN.owner);
      await runNotificationsTick(ports, state, NOW + 3 * MIN);
      expect(reasons(PRN.owner)).toEqual(["assigned", "assigned"]);
    });
  });

  /** Give the open credential item of these harnesses to someone, in each one's own records. */
  const assign = async (dirs: readonly string[], at: number, to: string): Promise<void> => {
    const item = itemsOf(dirs, at).find((i) => i.kind === "credential" && i.state !== "resolved");
    if (item === undefined) throw new Error("no credential item");
    for (const dir of dirs) {
      await act(dir, item, {
        state: "assigned",
        event: "assigned",
        at: iso(at),
        by: PRN.owner,
        to,
      });
    }
  };
  const toldClaims = (hangar: string): readonly string[] => {
    const listed = listClaims(notificationsLedger(hangar), "told");
    return listed.ok ? listed.names : [listed.reason];
  };

  test("the assignee hears of each outage once, however many runs fail in it", async () => {
    const { dirs, ports, fail, people, reasons } = failing(["a"]);
    const [dir] = dirs as [string];
    people.list = [person(PRN.owner, "owner"), person(PRN.operator, "operator")];
    fail(dir, NOW - 5 * MIN);
    await assign(dirs, NOW - 4 * MIN, PRN.operator);
    const state = createTickState();
    await runNotificationsTick(ports, state, NOW);
    for (let n = 1; n <= 5; n++) {
      fail(dir, NOW + n * MIN);
      await runNotificationsTick(ports, state, NOW + n * MIN + 1000);
    }
    expect([reasons(PRN.operator), reasons(PRN.owner)]).toEqual([["assigned"], ["signal"]]);
    run(dir, { at: NOW + 10 * MIN, state: "succeeded" });
    await runNotificationsTick(ports, state, NOW + 11 * MIN);
    fail(dir, NOW + 12 * MIN);
    await runNotificationsTick(ports, state, NOW + 13 * MIN);
    await runNotificationsTick(ports, createTickState(), NOW + 14 * MIN);
    expect([reasons(PRN.operator), reasons(PRN.owner)]).toEqual([
      ["assigned", "assigned"],
      ["signal", "signal"],
    ]);
  });

  describe("another harness that starts to fail for it", () => {
    test("is told to whoever may read it, and to nobody else", async () => {
      const { dirs, ports, fail, people, posts, reasons, hangar } = failing(["a", "b"], "shared");
      const [a, b] = dirs as [string, string];
      people.list = [
        person(PRN.owner, "owner"),
        person(PRN.viewer, "viewer", { harnesses: [H[0]] }),
      ];
      const state = createTickState();
      const counts = () => [posts().length, reasons(PRN.owner).length, reasons(PRN.viewer).length];
      for (const dir of dirs) fail(dir, NOW - MIN);
      await runNotificationsTick(ports, state, NOW);
      // Both in one tick are one notice.
      expect(counts()).toEqual([1, 1, 1]);
      // `a` never runs again; `b` recovers and fails, twice.
      for (const round of [1, 2]) {
        run(b, { at: NOW + round * HOUR, state: "succeeded" });
        await runNotificationsTick(ports, state, NOW + round * HOUR + MIN);
        expect(counts()).toEqual([round, round, 1]);
        fail(b, NOW + round * HOUR + 2 * MIN);
        await runNotificationsTick(ports, state, NOW + round * HOUR + 3 * MIN);
        await runNotificationsTick(ports, createTickState(), NOW + round * HOUR + 4 * MIN);
        expect(counts()).toEqual([round + 1, round + 1, 1]);
      }
      expect(new Set(posts()).size).toBe(3);
      expect(claimsOf(hangar).filter((c) => c.startsWith("level/"))).toHaveLength(1);
      expect(a).not.toBe(b);
    });

    test("is told for a deployment whose budget ran out too", async () => {
      const { dirs, ports, posts } = failing(["a", "b"]);
      const deployment = mintId("dep", { now: NOW - HOUR });
      const rules = ruleOn("exit-33", ["webhook"], allOff);
      const budget = {
        ...ports,
        gather: async (now: number) => {
          const input = await ports.gather(now);
          return { ...input, home: { ...input.home, rules } };
        },
        refresh: unchanged,
      };
      const state = createTickState();
      for (const [i, dir] of dirs.entries()) {
        const at = NOW + 10 * i * MIN;
        run(dir, { at, state: "failed", failureClass: "crewhaus_budget", deployment });
        await runNotificationsTick(budget, state, at + MIN);
        await runNotificationsTick(budget, createTickState(), at + 2 * MIN);
        expect(posts()).toHaveLength(i + 1);
      }
    });
  });

  test("a harness that fails for any number of causes is told of a bounded number", async () => {
    const { hangar, dirs, ports, posts } = failing(["a"]);
    const [dir] = dirs as [string];
    for (let n = 0; n < 500; n++) {
      const deployment = mintId("dep", { now: NOW - HOUR + n });
      const at = NOW - HOUR + n;
      run(dir, { at, state: "failed", failureClass: "crewhaus_budget", deployment });
    }
    const budget = underBudgetRule(ports);
    const state = createTickState();
    // The newest one by one, and one notice for the rest.
    for (const n of [0, 1]) {
      await runNotificationsTick(budget, state, NOW + n * MIN);
      expect(posts()).toHaveLength(most);
      expect(claimsOf(hangar).filter((c) => c.startsWith("state/"))).toHaveLength(most);
      expect(toldClaims(hangar)).toHaveLength(1);
    }
  }, 20_000); // a thousand rows, and each notice its own claims on disk

  /** The same Home with the rule for a budget that ran out, on its webhook alone. */
  const underBudgetRule = (ports: NotificationPorts): NotificationPorts => ({
    ...ports,
    gather: async (now: number) => {
      const input = await ports.gather(now);
      const rules = ruleOn("exit-33", ["webhook"], allOff);
      return { ...input, home: { ...input.home, rules } };
    },
    refresh: unchanged,
    budgetMs: 3_600_000,
  });
  const most = CAUSES_PER_HARNESS + 1;

  test("the number stays bounded over any number of ticks, for new causes and for old ones in turn", async () => {
    for (const story of ["new ones on each tick", "the same ones in turn"]) {
      const { hangar, dirs, ports, posts } = failing(["a"]);
      const [dir] = dirs as [string];
      const deployments = Array.from({ length: CAUSES_PER_HARNESS + 5 }, (_, n) =>
        mintId("dep", { now: NOW - HOUR + n }),
      );
      const failFor = (deployment: string, at: number) =>
        run(dir, { at, state: "failed", failureClass: "crewhaus_budget", deployment });
      for (const [n, deployment] of deployments.entries()) failFor(deployment, NOW - HOUR + n);
      const state = createTickState();
      const budget = underBudgetRule(ports);
      await runNotificationsTick(budget, state, NOW);
      expect(posts()).toHaveLength(most);
      for (let n = 1; n <= 8; n++) {
        const at = NOW + n * MIN;
        for (let i = 0; i < 3; i++) {
          const again = deployments[(3 * n + i) % deployments.length] as string;
          failFor(story === "the same ones in turn" ? again : mintId("dep", { now: at + i }), at);
        }
        await runNotificationsTick(budget, n % 3 === 0 ? createTickState() : state, at + 1000);
        expect([story, n, posts().length]).toEqual([story, n, most]);
      }
      // A recovery no tick saw begins them all again, what is told as one of them included.
      run(dir, { at: NOW + HOUR, state: "succeeded" });
      for (const [n, deployment] of deployments.entries()) {
        failFor(deployment, NOW + HOUR + MIN + n);
      }
      for (const n of [2, 3]) await runNotificationsTick(budget, state, NOW + HOUR + n * MIN);
      expect([posts().length, new Set(posts()).size]).toEqual([2 * most, 2 * most]);
      expect(claimsOf(hangar).filter((c) => c.startsWith("state/"))).toHaveLength(most);
    }
  }, 30_000); // forty notices for each story, each with its own claims on disk

  test("one of the causes told as one is told again when it was set aside and fails again", async () => {
    const { dirs, ports, posts } = failing(["a"]);
    const [dir] = dirs as [string];
    const deployments = Array.from({ length: CAUSES_PER_HARNESS + 3 }, (_, n) =>
      mintId("dep", { now: NOW - HOUR + n }),
    );
    const failFor = (deployment: string, at: number) =>
      run(dir, { at, state: "failed", failureClass: "crewhaus_budget", deployment });
    for (const [n, deployment] of deployments.entries()) failFor(deployment, NOW - HOUR + n);
    const budget = underBudgetRule(ports);
    const state = createTickState();
    await runNotificationsTick(budget, state, NOW);
    expect(posts()).toHaveLength(most);
    // The one that failed first is among the rest.
    const [oldest] = deployments as [string, ...string[]];
    const item = itemsOf(dirs, NOW).find((i) => i.cause?.id === `deployment:${oldest}`);
    if (item === undefined) throw new Error("no item for the cause");
    const aside = { state: "resolved", event: "acknowledged", how: "acted" } as const;
    await act(dir, item, { ...aside, at: iso(NOW + MIN), by: PRN.owner });
    failFor(oldest, NOW + 2 * MIN);
    for (const n of [3, 4]) await runNotificationsTick(budget, state, NOW + n * MIN);
    expect([posts().length, new Set(posts()).size]).toEqual([most + 1, most + 1]);
  }, 20_000); // over twenty notices, each with its own claims on disk

  test("what is told as one for many causes stands while the harness is not read", async () => {
    const { hangar, dirs, ports, posts, unreadable } = failing(["a"]);
    const [dir] = dirs as [string];
    for (let n = 0; n < CAUSES_PER_HARNESS + 3; n++) {
      const deployment = mintId("dep", { now: NOW - HOUR + n });
      const at = NOW - HOUR + n;
      run(dir, { at, state: "failed", failureClass: "crewhaus_budget", deployment });
    }
    const budget = underBudgetRule(ports);
    const state = createTickState();
    await runNotificationsTick(budget, state, NOW);
    const states = claimsOf(hangar).filter((c) => c.startsWith("state/"));
    expect([posts().length, states.length]).toEqual([most, most]);
    for (const [n, how] of (["missing", "stale"] as const).entries()) {
      unreadable(dir, how);
      await runNotificationsTick(budget, state, NOW + (2 * n + 1) * MIN);
      expect(claimsOf(hangar).filter((c) => c.startsWith("state/"))).toEqual(states);
      unreadable(undefined);
      await runNotificationsTick(budget, state, NOW + (2 * n + 2) * MIN);
      expect(posts()).toHaveLength(most);
    }
  }, 20_000); // twenty notices, each with its own claims on disk

  test("an exit just now waits for its group, and goes alone a minute later when none came", async () => {
    const { dirs, ports, exits, posts, refs } = failing(["a"]);
    const alone = "run_00000000000000ff";
    exits.set(dirs[0] as string, [{ runId: alone, exitCode: 30, endedAt: iso(NOW - 10_000) }]);
    const state = createTickState();
    expect(await runNotificationsTick(ports, state, NOW)).toMatchObject({ planned: 0, sent: 0 });
    await runNotificationsTick(ports, state, NOW + MIN);
    await runNotificationsTick(ports, state, NOW + 2 * MIN);
    expect([posts().length, refs()]).toEqual([1, [alone]]);
  });
});

describe("a sink that fails, and one that cannot be used", () => {
  const owner = person(PRN.owner, "owner");
  const OS: MemberRecord = record({ sinks: { os: true } });

  test("a sink that throws is tried on three ticks, then given up", async () => {
    const root = rootDir();
    const dir = harnessDir(root, "a");
    const hangar = hangarIn(root);
    await parkRequest(dir);
    let calls = 0;
    const senders: NotificationSenders = {
      os: async () => {
        calls += 1;
        throw new Error("the notifier is gone");
      },
    };
    const ports = portsOf(
      hangar,
      (now) =>
        tickInput({
          recipients: [owner],
          records: new Map([[PRN.owner, OS]]),
          attention: foldAll([dir], now),
          harnesses: harnessesOf(1),
        }),
      senders,
    );
    const state = createTickState();
    for (let i = 0; i < 3; i++) {
      const report = await runNotificationsTick(ports, state, NOW + i * MIN);
      expect(report.failed).toBe(1);
    }
    expect(calls).toBe(3);
    // A fourth tick, and a fresh process, try no more.
    expect((await runNotificationsTick(ports, state, NOW + 3 * MIN)).failed).toBe(0);
    expect((await runNotificationsTick(ports, createTickState(), NOW + 4 * MIN)).failed).toBe(0);
    expect(calls).toBe(3);
    const os = claimsOf(hangar).filter(
      (c) => !deliveredTo(hangar, PRN.owner).lines.some((l) => c.includes(l.notice)),
    );
    expect(os.filter((c) => c.startsWith("try/"))).toHaveLength(3);
    expect(os.filter((c) => c.startsWith("sent/"))).toEqual([]);
    const failed = linesOf(hangar).filter((l) => l["outcome"] === "failed");
    expect(failed.map((l) => l["attempt"]).sort()).toEqual([1, 2, 3]);
    expect(failed.every((l) => l["sink"] === "os")).toBe(true);
  });

  test("a sink with no way out claims nothing, and goes once it has one", async () => {
    const root = rootDir();
    const dir = harnessDir(root, "a");
    const hangar = hangarIn(root);
    await parkRequest(dir);
    const input = (now: number) =>
      tickInput({
        recipients: [owner],
        records: new Map([[PRN.owner, OS]]),
        attention: foldAll([dir], now),
        harnesses: harnessesOf(1),
      });
    const without = await runNotificationsTick(portsOf(hangar, input, {}), createTickState(), NOW);
    expect(without).toMatchObject({ planned: 2, sent: 1, failed: 0, skipped: 1 });
    expect(claimsOf(hangar).filter((c) => c.startsWith("try/"))).toHaveLength(1);
    const { senders, recorded } = recordingSenders();
    const later = await runNotificationsTick(
      portsOf(hangar, input, senders),
      createTickState(),
      NOW + MIN,
    );
    expect(later).toMatchObject({ sent: 1, skipped: 1 });
    expect(recorded.os).toHaveLength(1);
  });
});

describe("the work one tick does", () => {
  test("a tick over unchanged harnesses publishes no claim and calls no sink", async () => {
    const root = rootDir();
    const dir = harnessDir(root, "a");
    const hangar = hangarIn(root);
    await parkRequest(dir);
    run(dir, { at: NOW - 5 * MIN, state: "failed", failureClass: "tool_error" });
    await act(dir, failuresOf(dir, NOW), {
      state: "assigned",
      event: "assigned",
      at: iso(NOW - 2 * MIN),
      by: PRN.owner,
      to: PRN.owner,
    });
    const { senders, recorded } = recordingSenders();
    const ports = portsOf(
      hangar,
      (now) =>
        tickInput({
          home: home({
            rules: ruleOn(
              "crash-looping",
              ["in-app", "os"],
              ruleOn("approval-parked", ["in-app", "os", "webhook"]),
            ),
            webhookUrl: "https://hooks.example.test/home",
          }),
          recipients: [person(PRN.owner, "owner"), person(PRN.operator, "operator")],
          records: new Map([[PRN.owner, record({ sinks: { os: true, slack: true } })]]),
          attention: foldAll([dir], now),
          harnesses: harnessesOf(1),
          signals: [signal({ procState: "crash-looping" })],
          webhook: { url: "https://hooks.example.test/home" },
        }),
      senders,
    );
    const state = createTickState();
    const first = await runNotificationsTick(ports, state, NOW);
    expect(first.sent).toBeGreaterThan(4);
    const calls = recorded.calls();
    expect(calls).toBeGreaterThan(3);
    const claims = claimsOf(hangar);
    const lines = linesOf(hangar).length;
    const stamps = statesOf(join(hangar, "notifications", "claims"));
    for (const [tickState, at] of [
      [state, NOW + MIN],
      [createTickState(), NOW + 2 * MIN],
    ] as const) {
      const again = await runNotificationsTick(ports, tickState, at);
      expect(again.sent + again.failed).toBe(0);
      expect(recorded.calls()).toBe(calls);
      expect(claimsOf(hangar)).toEqual(claims);
      expect(statesOf(join(hangar, "notifications", "claims"))).toEqual(stamps);
      expect(linesOf(hangar)).toHaveLength(lines);
    }
  });

  test("claims older than ninety days are removed, at most once an hour", async () => {
    const root = rootDir();
    const dir = harnessDir(root, "a");
    const hangar = hangarIn(root);
    await parkRequest(dir);
    // A claim is stamped with the clock's time, so the clock is the fixture's.
    const clock = spyOn(Date, "now").mockReturnValue(NOW);
    cleanups.push(() => clock.mockRestore());
    const { senders } = recordingSenders();
    const ports = portsOf(
      hangar,
      (now) =>
        tickInput({
          recipients: [person(PRN.owner, "owner")],
          attention: foldAll([dir], now),
          harnesses: harnessesOf(1),
        }),
      senders,
    );
    await runNotificationsTick(ports, createTickState(), NOW);
    expect(claimsOf(hangar)).toHaveLength(2);
    // Younger than ninety days: kept.
    const young = NOW + CLAIMS_KEPT_MS - HOUR;
    clock.mockReturnValue(young);
    await runNotificationsTick(ports, createTickState(), young);
    expect(claimsOf(hangar)).toHaveLength(2);
    // Older, but looked for within the hour: kept until the next look.
    const old = NOW + CLAIMS_KEPT_MS + DAY;
    clock.mockReturnValue(old);
    const state = createTickState();
    state.expiryAt = old - 30 * MIN;
    await runNotificationsTick(ports, state, old);
    expect(claimsOf(hangar)).toHaveLength(2);
    await runNotificationsTick(ports, state, old + HOUR);
    expect(claimsOf(hangar)).toEqual([]);
    expect(linesOf(hangar)).toHaveLength(1);
  });
});

/** Each file's mtime under a directory, for a check that nothing was written. */
function statesOf(dir: string): Map<string, number> {
  const out = new Map<string, number>();
  const walk = (at: string): void => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      const stats = statSync(path);
      if (stats.isDirectory()) walk(path);
      else out.set(path, stats.mtimeMs);
    }
  };
  walk(dir);
  return out;
}

describe("each person's own lines", () => {
  /** One sent in-app line for `member`, as a send writes it. */
  const lineFor = (member: string, at: number, n: number) => ({
    v: 1,
    at: iso(at),
    notice: `n${String(n).padStart(31, "0")}`,
    reason: "test",
    kind: "test",
    ref: iso(at),
    member,
    sink: "in-app",
    outcome: "sent",
    attempt: 1,
  });

  test("another person's traffic never pushes a person's list or counts out of view", () => {
    const hangar = hangarIn(rootDir());
    expect(
      append(notificationsLedger(hangar, PRN.owner), lineFor(PRN.owner, NOW - HOUR, 0)).ok,
    ).toBe(true);
    const busy = notificationsLedger(hangar, PRN.viewer);
    for (let n = 1; n <= DELIVERY_SCAN_LINES + 1; n++) {
      append(busy, lineFor(PRN.viewer, NOW - HOUR + n, n));
    }
    expect(deliveredTo(hangar, PRN.owner)).toMatchObject({ truncated: false });
    expect(deliveredTo(hangar, PRN.owner).lines).toHaveLength(1);
    expect(deliveryCounts(hangar, PRN.owner, NOW - DAY)).toEqual({
      sent: 1,
      failed: 0,
      truncated: false,
    });
    // A list or a count that stops short says so.
    expect(deliveredTo(hangar, PRN.viewer, { limit: 5 })).toMatchObject({ truncated: true });
    expect(deliveryCounts(hangar, PRN.viewer, NOW - DAY)).toMatchObject({ truncated: true });
    expect(deliveryCounts(hangar, PRN.viewer, NOW)).toEqual({
      sent: 0,
      failed: 0,
      truncated: false,
    });
  }, 20_000); // two thousand appends, each its own write

  test("a line kept after newer ones is still found inside its window", () => {
    const hangar = hangarIn(rootDir());
    const ledger = notificationsLedger(hangar, PRN.owner);
    // In the order they were kept: a slow send's line comes after newer ones, and one line's
    // time cannot be read.
    const kept = [
      lineFor(PRN.owner, NOW - HOUR, 1),
      lineFor(PRN.owner, NOW - 3 * MIN, 2),
      lineFor(PRN.owner, NOW - MIN, 3),
      { ...lineFor(PRN.owner, NOW, 4), at: "not a time" },
      lineFor(PRN.owner, NOW - 4 * MIN, 5),
    ];
    for (const line of kept) expect(append(ledger, line).ok).toBe(true);
    const window = NOW - 3 * MIN - 1;
    expect(
      deliveredTo(hangar, PRN.owner, { after: window }).lines.map((l) => l.notice.slice(-1)),
    ).toEqual(["3", "2"]);
    expect(deliveryCounts(hangar, PRN.owner, window)).toEqual({
      sent: 2,
      failed: 0,
      truncated: false,
    });
    // A line far older than the window ends the read: what stands before it is not looked at.
    append(ledger, lineFor(PRN.owner, window - LINES_OUT_OF_ORDER_MS - 1, 6));
    expect(deliveredTo(hangar, PRN.owner, { after: window }).lines).toEqual([]);
    expect(deliveryCounts(hangar, PRN.owner, window).sent).toBe(0);
  });
});

describe("sends that take their time", () => {
  const HOOK = "https://hooks.example.test/home";
  /** A webhook whose answers the test gives, and the ids it was asked to post, in order. */
  function heldWebhook() {
    const asked: string[] = [];
    const answers: Array<(answer: SendAnswer) => void> = [];
    const cameIn: Array<() => void> = [];
    const webhook: NotificationSenders["webhook"] = (request) => {
      asked.push(request.headers["webhook-id"] as string);
      for (const tell of cameIn.splice(0)) tell();
      return new Promise((resolve) => answers.push(resolve));
    };
    return {
      webhook,
      asked,
      answer: (n: number, answer: SendAnswer = { ok: true }) => answers[n]?.(answer),
      /** Resolves once `n` posts were asked for. */
      until: async (n: number): Promise<void> => {
        while (asked.length < n) await new Promise<void>((resolve) => cameIn.push(resolve));
      },
    };
  }

  /** Home's webhook hears of a crash loop on the harnesses `looping` names. */
  function crashPorts(
    hangar: string,
    senders: NotificationSenders,
    looping: () => readonly string[],
    over: Partial<NotificationPorts> = {},
  ): NotificationPorts {
    return {
      ...portsOf(
        hangar,
        () =>
          tickInput({
            home: home({
              rules: ruleOn("crash-looping", ["in-app", "webhook"], allOff),
              webhookUrl: HOOK,
            }),
            recipients: [person(PRN.owner, "owner")],
            attention: [],
            harnesses: harnessesOf(3),
            signals: looping().map((harnessId) =>
              signal({ harnessId, procState: "crash-looping" }),
            ),
            webhook: { url: HOOK },
          }),
        senders,
      ),
      budgetMs: 0,
      ...over,
    };
  }
  const homeLines = (hangar: string) => linesOf(hangar).filter((l) => l["member"] === "home");
  const triesOf = (hangar: string, notice: string | undefined) =>
    claimsOf(hangar).filter((c) => c.startsWith(`try/${notice}`));
  /** Resolves once the lane has nothing on its way out: its last answer was written. */
  const settled = async (state: ReturnType<typeof createTickState>, notice: string) => {
    while (state.sender.sending(notice)) await new Promise((resolve) => setTimeout(resolve, 0));
  };

  test("a receiver that never answers holds up neither a person's list nor another sink", async () => {
    const root = rootDir();
    const dir = harnessDir(root, "a");
    const hangar = hangarIn(root);
    await parkRequest(dir);
    const hook = heldWebhook();
    const { senders, recorded } = recordingSenders();
    const settings = {
      host: "127.0.0.1",
      port: 2525,
      from: ["home", "example.test"].join("@"),
      security: "none" as const,
    };
    const ports: NotificationPorts = {
      ...portsOf(
        hangar,
        (now) =>
          tickInput({
            home: home({
              rules: ruleOn("approval-parked", ["in-app", "webhook"]),
              webhookUrl: HOOK,
            }),
            recipients: [person(PRN.owner, "owner")],
            records: new Map([
              [PRN.owner, record({ sinks: { email: ["sam", "example.test"].join("@") } })],
            ]),
            attention: foldAll([dir], now),
            harnesses: harnessesOf(1),
            webhook: { url: HOOK },
            smtp: { settings },
          }),
        { ...senders, webhook: hook.webhook },
      ),
      budgetMs: 0,
    };
    const state = createTickState();
    await runNotificationsTick(ports, state, NOW);
    expect(hook.asked).toHaveLength(1);
    expect(recorded.email).toHaveLength(1);
    expect(deliveredTo(hangar, PRN.owner).lines).toHaveLength(1);
    // What ended is counted once, in the report after it did.
    hook.answer(0);
    await settled(state, hook.asked[0] as string);
    const next = await runNotificationsTick(ports, state, NOW + MIN);
    expect(next.failed).toBe(0);
    expect(homeLines(hangar).map((l) => l["outcome"])).toEqual(["sent"]);
    const last = await runNotificationsTick(ports, state, NOW + 2 * MIN);
    expect([last.sent, last.failed]).toEqual([0, 0]);
  });

  test("a notice on its way out is not sent or claimed again by the next tick", async () => {
    const hangar = hangarIn(rootDir());
    const hook = heldWebhook();
    const ports = crashPorts(hangar, { webhook: hook.webhook }, () => [H[0]]);
    const state = createTickState();
    await runNotificationsTick(ports, state, NOW);
    await runNotificationsTick(ports, state, NOW + MIN);
    expect(hook.asked).toHaveLength(1);
    expect(triesOf(hangar, hook.asked[0])).toHaveLength(1);
    // It fails: its next attempt is the next tick's to make, not one already waiting.
    hook.answer(0, { ok: false, error: "the receiver said no" });
    await settled(state, hook.asked[0] as string);
    expect(hook.asked).toHaveLength(1);
    await runNotificationsTick(ports, state, NOW + 2 * MIN);
    expect(hook.asked).toHaveLength(2);
    expect(triesOf(hangar, hook.asked[0])).toHaveLength(2);
    hook.answer(1);
    await settled(state, hook.asked[0] as string);
    await runNotificationsTick(ports, state, NOW + 3 * MIN);
    expect(hook.asked).toHaveLength(2);
  });

  test("a healthy send is in its own tick's report, and leaves no timer waiting", async () => {
    const hangar = hangarIn(rootDir());
    const { senders } = recordingSenders();
    // A budget no test could wait out: the tick ends when its sends do.
    const ports = crashPorts(hangar, senders, () => [H[0], H[1]], { budgetMs: 3_600_000 });
    const report = await runNotificationsTick(ports, createTickState(), NOW);
    expect([report.sent, report.failed]).toEqual([4, 0]);
  });

  test("a notice still waiting goes only by the next tick's plan", async () => {
    for (const next of ["member removed", "gather fails"] as const) {
      const hangar = hangarIn(rootDir());
      const asked: string[] = [];
      const answers: Array<(answer: SendAnswer) => void> = [];
      let phase: "before" | "after" = "before";
      const people = [person(PRN.maintainer, "maintainer"), person(PRN.operator, "operator")];
      const sentTo = (member: string) => deliveredTo(hangar, member, { sinks: ["slack"] }).lines;
      const ports: NotificationPorts = {
        hangarRoot: hangar,
        budgetMs: 0,
        senders: {
          slack: {
            sendDirect: (member) => {
              asked.push(member);
              return new Promise((resolve) => answers.push(resolve));
            },
          },
        },
        gather: async () => {
          if (phase === "after" && next === "gather fails") throw new Error("not readable now");
          return tickInput({
            home: home({ rules: ruleOn("crash-looping", ["in-app"], allOff) }),
            recipients: phase === "before" ? people : people.slice(0, 1),
            records: new Map(people.map((p) => [p.id, record({ sinks: { slack: true } })])),
            attention: [],
            harnesses: harnessesOf(1),
            signals: [signal({ procState: "crash-looping" })],
          });
        },
        // Nothing but the next tick's plan keeps the second one here.
        refresh: unchanged,
      };
      const state = createTickState();
      await runNotificationsTick(ports, state, NOW);
      expect(asked).toEqual([PRN.maintainer]);
      phase = "after";
      const second = runNotificationsTick(ports, state, NOW + MIN);
      if (next === "gather fails") await expect(second).rejects.toThrow("not readable now");
      else await second;
      answers[0]?.({ ok: true });
      while (sentTo(PRN.maintainer).length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      expect(asked).toEqual([PRN.maintainer]);
      const operators = claimsOf(hangar).filter((c) => c.startsWith("try/"));
      // Two in-app lines and the one Slack message: nothing was claimed for the other.
      expect(operators).toHaveLength(3);
      expect(sentTo(PRN.operator)).toEqual([]);
    }
  });

  describe("a waiting notice goes only as its member stands when its own send starts", () => {
    const mailTo = (name: string): string => [name, "example.test"].join("@");
    const smtp = {
      settings: { host: "127.0.0.1", port: 2525, from: mailTo("home"), security: "none" as const },
    };
    /** Two people with a request to hear of by email; the second one waits for the first. */
    async function twoMails(after: (base: TickInput) => Partial<TickInput>) {
      const root = rootDir();
      const dir = harnessDir(root, "a");
      await parkRequest(dir, { sensitivity: "people" });
      const hangar = hangarIn(root);
      const mailed: string[] = [];
      const answers: Array<(answer: SendAnswer) => void> = [];
      const asked: string[] = [];
      const base = (now: number): TickInput =>
        tickInput({
          home: home({ rules: ruleOn("approval-parked", ["in-app"]) }),
          recipients: [
            person(PRN.maintainer, "maintainer", { seesPeople: true }),
            person(PRN.operator, "operator", { seesPeople: true }),
          ],
          records: new Map([
            [PRN.maintainer, record({ sinks: { email: mailTo("mia") } })],
            [PRN.operator, record({ sinks: { email: mailTo("ola") } })],
          ]),
          attention: foldAll([dir], now),
          harnesses: harnessesOf(1),
          smtp,
        });
      let changed = false;
      const ports: NotificationPorts = {
        ...portsOf(hangar, base, {
          email: (mail) => {
            mailed.push(mail.to);
            return new Promise((resolve) => answers.push(resolve));
          },
        }),
        refresh: async (gathered, member, at) => {
          asked.push(member);
          return { ...gathered, ...(changed ? after(gathered) : {}), now: at };
        },
        budgetMs: 0,
      };
      const state = createTickState();
      await runNotificationsTick(ports, state, NOW);
      expect(mailed).toEqual([mailTo("mia")]);
      changed = true;
      // The first mail settles and no tick runs in between: the lane goes on by itself.
      answers[0]?.({ ok: true });
      while (asked.length < 2) await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(asked).toEqual([PRN.maintainer, PRN.operator]);
      const tries = claimsOf(hangar).filter((c) => c.startsWith("try/"));
      for (const answer of answers) answer({ ok: true });
      return { mailed, tries, state, ports };
    }
    const without = (id: string) => (base: TickInput) => ({
      recipients: base.recipients.filter((r) => r.id !== id),
    });

    const gone: ReadonlyArray<[string, (base: TickInput) => Partial<TickInput>]> = [
      ["they may hear of nothing any more", without(PRN.operator)],
      [
        "they may not read its harness any more",
        () => ({
          recipients: [person(PRN.operator, "operator", { harnesses: [], seesPeople: true })],
        }),
      ],
      [
        "it is about people and is not released to them any more",
        () => ({ recipients: [person(PRN.operator, "operator")] }),
      ],
      [
        "their address is not a confirmed one any more",
        () => ({
          records: new Map([
            [
              PRN.operator,
              record({ sinks: { email: mailTo("other") }, emailConfirmed: mailTo("ola") }),
            ],
          ]),
        }),
      ],
      [
        "they muted its harness",
        () => ({
          records: new Map([
            [
              PRN.operator,
              record({ sinks: { email: mailTo("ola") }, harnesses: { [H[0]]: "off" } }),
            ],
          ]),
        }),
      ],
      ["Home's mail server is not set any more", () => ({ smtp: undefined }) as never],
    ];
    for (const [when, after] of gone) {
      test(`nothing is claimed or sent once ${when}`, async () => {
        const { mailed, tries, state, ports } = await twoMails(after);
        expect(mailed).toEqual([mailTo("mia")]);
        // Two in-app lines and the first mail.
        expect(tries).toHaveLength(3);
        // It is not done with: the next tick decides afresh, and here they may hear of it.
        const again = await runNotificationsTick(
          { ...ports, refresh: unchanged },
          state,
          NOW + MIN,
        );
        expect(again.failed).toBe(0);
        expect(mailed).toEqual([mailTo("mia"), mailTo("ola")]);
      });
    }

    test("it goes to the address they have confirmed by then", async () => {
      const { mailed, tries } = await twoMails(() => ({
        records: new Map([[PRN.operator, record({ sinks: { email: mailTo("new") } })]]),
      }));
      expect(mailed).toEqual([mailTo("mia"), mailTo("new")]);
      expect(tries).toHaveLength(4);
    });

    test("when that cannot be read nothing is claimed or sent, and the next tick tells all", async () => {
      const hangar = hangarIn(rootDir());
      const { senders, recorded } = recordingSenders();
      const warnings: string[] = [];
      const ports = crashPorts(hangar, senders, () => [H[0], H[1], H[2]], {
        budgetMs: 3_600_000,
        onWarn: (message) => warnings.push(message),
      });
      const state = createTickState();
      const unread: NotificationPorts = {
        ...ports,
        refresh: async () => {
          throw new Error("not readable now");
        },
      };
      await runNotificationsTick(unread, state, NOW);
      expect(recorded.webhook).toEqual([]);
      // The person's own three lines are the only claims, and it is said once, not three times.
      expect(claimsOf(hangar).filter((c) => c.startsWith("try/"))).toHaveLength(3);
      expect(warnings).toHaveLength(1);
      await runNotificationsTick(ports, state, NOW + MIN);
      expect(recorded.webhook).toHaveLength(3);
    });

    test("a stop that comes while that is read claims and sends nothing", async () => {
      const hangar = hangarIn(rootDir());
      const { senders, recorded } = recordingSenders();
      let go: () => void = () => {};
      const reading = new Promise<void>((resolve) => {
        go = resolve;
      });
      const base = crashPorts(hangar, senders, () => [H[0]]);
      const state = createTickState();
      const ports: NotificationPorts = {
        ...base,
        refresh: async (gathered, member, at) => {
          await reading;
          return await base.refresh(gathered, member, at);
        },
      };
      await runNotificationsTick(ports, state, NOW);
      const stopped = state.sender.stop(3_600_000);
      go();
      await stopped;
      expect(recorded.webhook).toEqual([]);
      // The person's own line is the one claim.
      expect(claimsOf(hangar).filter((c) => c.startsWith("try/"))).toHaveLength(1);
    });
  });

  describe("every sink, harness and person gets a turn", () => {
    const mailTo = (n: number): string => [`p${n}`, "example.test"].join("@");
    const smtp = {
      settings: {
        host: "127.0.0.1",
        port: 2525,
        from: ["home", "example.test"].join("@"),
        security: "none" as const,
      },
    };
    const id = (n: number): string => `prn_${String(n).padStart(26, "0")}`;
    /** This many of a harness's runs that ended in a way a rule names, none seen before. */
    let ran = 0;
    const exits = (harnessId: string, count: number): HarnessSignal =>
      signal({
        harnessId,
        recentExits: Array.from({ length: count }, () => {
          ran += 1;
          return { runId: `run_${String(ran).padStart(16, "0")}`, exitCode: 30, endedAt: null };
        }),
      });
    /** `state` with every job handed to its sender counted by sink. */
    const counted = () => {
      const state = createTickState();
      const offered: Record<string, number> = {};
      const { sender } = state;
      const counting = {
        ...state,
        sender: {
          ...sender,
          offer: async (jobs: Parameters<typeof sender.offer>[0], budget: number) => {
            for (const job of jobs) offered[job.sink] = (offered[job.sink] ?? 0) + 1;
            await sender.offer(jobs, budget);
          },
        },
      };
      return { state: counting, offered };
    };

    test("a sink with more due than one tick hands over takes nothing from another's share", async () => {
      const hangar = hangarIn(rootDir());
      const { senders, recorded } = recordingSenders();
      const people = Array.from({ length: OFFERED_PER_SINK + 5 }, (_, n) => n);
      let mails = 0;
      const ports: NotificationPorts = {
        ...portsOf(
          hangar,
          () =>
            tickInput({
              home: home({
                rules: ruleOn("crash-looping", ["webhook"], allOff),
                webhookUrl: HOOK,
              }),
              recipients: people.map((n) => person(id(n), "maintainer")),
              records: new Map(people.map((n) => [id(n), record({ sinks: { email: mailTo(n) } })])),
              attention: [],
              harnesses: harnessesOf(1),
              signals: [signal({ procState: "crash-looping" })],
              webhook: { url: HOOK },
              smtp,
            }),
          {
            ...senders,
            email: () => {
              mails += 1;
              return new Promise(() => {});
            },
          },
        ),
        budgetMs: 0,
      };
      const { state, offered } = counted();
      await runNotificationsTick(ports, state, NOW);
      expect(offered).toEqual({ email: OFFERED_PER_SINK, webhook: 1 });
      expect([mails, recorded.webhook.length]).toEqual([1, 1]);
    }, 20_000); // two hundred notices, each planned and looked up on disk

    test("more new in-app lines than one tick writes hold up no notice that leaves Home", async () => {
      const hangar = hangarIn(rootDir());
      const { senders, recorded } = recordingSenders();
      const people = Array.from({ length: 11 }, (_, n) => n);
      const ports: NotificationPorts = {
        ...portsOf(
          hangar,
          () => {
            throw new Error("each tick is handed its own input");
          },
          senders,
        ),
      };
      const state = createTickState();
      const quietly = home({
        rules: ruleOn(
          "crash-looping",
          ["in-app", "webhook"],
          ruleOn("exit-30", ["in-app"], allOff),
        ),
        webhookUrl: HOOK,
      });
      for (let tick = 0; tick < 2; tick++) {
        const input = tickInput({
          home: quietly,
          recipients: people.map((n) => person(id(n), "maintainer")),
          records: new Map([[id(0), record({ sinks: { email: mailTo(0) } })]]),
          attention: readWhole(2),
          harnesses: harnessesOf(2),
          signals: [exits(H[0], 20), signal({ harnessId: H[1], procState: "crash-looping" })],
          webhook: { url: HOOK },
          smtp,
        });
        await runNotificationsTick(
          {
            ...ports,
            gather: async () => input,
            refresh: unchanged,
            budgetMs: 3_600_000,
          },
          state,
          NOW + tick * MIN,
        );
        if (tick > 0) continue;
        const inApp = linesOf(hangar).filter((l) => l["sink"] === "in-app");
        expect(inApp).toHaveLength(IN_APP_PER_TICK);
        // Everyone's own list has the other harness's line, and each sink its notice.
        expect(inApp.filter((l) => l["harness"] === H[1])).toHaveLength(people.length);
        expect(recorded.webhook).toHaveLength(1);
        expect(recorded.email.filter((m) => m.message.includes("harness-b"))).toHaveLength(1);
      }
    }, 20_000); // four hundred lines, each its own claims on disk

    test("a harness with new notices every tick delays another's on the same sink by one", async () => {
      const hangar = hangarIn(rootDir());
      const answers: Array<(answer: SendAnswer) => void> = [];
      const told: string[] = [];
      let last = "";
      const state = createTickState();
      for (let tick = 0; tick < 3; tick++) {
        const input = tickInput({
          home: home({
            rules: ruleOn("crash-looping", ["webhook"], ruleOn("exit-30", ["webhook"], allOff)),
            webhookUrl: HOOK,
          }),
          recipients: [],
          attention: readWhole(2),
          harnesses: harnessesOf(2),
          signals: [exits(H[0], 20), signal({ harnessId: H[1], procState: "crash-looping" })],
          webhook: { url: HOOK },
        });
        await runNotificationsTick(
          {
            ...portsOf(hangar, () => input, {
              webhook: (request, notice) => {
                told.push((JSON.parse(request.body) as { harnessId: string }).harnessId);
                last = notice.notice;
                return new Promise((resolve) => answers.push(resolve));
              },
            }),
            budgetMs: 0,
          },
          state,
          NOW + tick * MIN,
        );
        // One send a tick: the lane is dropped before this one is answered.
        state.sender.dropWaiting();
        answers.at(-1)?.({ ok: true });
        while (state.sender.sending(last)) await new Promise((r) => setTimeout(r, 0));
      }
      expect(told).toEqual([H[0], H[1], H[0]]);
    });
  });

  test("a condition that clears and returns while its first notice is on its way out is another", async () => {
    const hangar = hangarIn(rootDir());
    const hook = heldWebhook();
    let looping: readonly string[] = [H[0]];
    const ports = crashPorts(hangar, { webhook: hook.webhook }, () => looping);
    const state = createTickState();
    const episodes = () => claimsOf(hangar).filter((c) => c.startsWith("state/")).length;
    await runNotificationsTick(ports, state, NOW);
    expect(episodes()).toBe(1);
    looping = [];
    await runNotificationsTick(ports, state, NOW + MIN);
    expect(episodes()).toBe(0);
    looping = [H[0]];
    await runNotificationsTick(ports, state, NOW + 2 * MIN);
    // The lane is still the first one's; the second waits its turn behind it.
    expect([episodes(), hook.asked.length]).toEqual([1, 1]);
    hook.answer(0);
    await hook.until(2);
    hook.answer(1);
    const [first, second] = hook.asked as [string, string];
    await settled(state, second);
    expect(second).not.toBe(first);
    expect(homeLines(hangar).map((l) => [l["notice"], l["outcome"], l["attempt"]])).toEqual(
      expect.arrayContaining([
        [first, "sent", 1],
        [second, "sent", 1],
      ]),
    );
    await runNotificationsTick(ports, state, NOW + 3 * MIN);
    expect(hook.asked).toHaveLength(2);
  });

  test("past its cap a send has failed, its lane goes on, and a late answer adds nothing", async () => {
    const hangar = hangarIn(rootDir());
    const hook = heldWebhook();
    const ports = crashPorts(hangar, { webhook: hook.webhook }, () => [H[0], H[1]], {
      sendCapMs: 1,
    });
    const state = createTickState();
    await runNotificationsTick(ports, state, NOW);
    await hook.until(2);
    const [first, second] = hook.asked as [string, string];
    await settled(state, second);
    const lines = homeLines(hangar);
    expect(lines.filter((l) => l["notice"] === first)).toMatchObject([
      { outcome: "failed", attempt: 1 },
    ]);
    const claims = claimsOf(hangar);
    hook.answer(0);
    hook.answer(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(homeLines(hangar)).toEqual(lines);
    expect(claimsOf(hangar)).toEqual(claims);
    expect(claims.filter((c) => c === `sent/${first}`)).toEqual([]);
  });

  test("a sender that rejects is one failed send and one warning, and its lane goes on", async () => {
    const hangar = hangarIn(rootDir());
    const warnings: string[] = [];
    const secretPath = ["https://hooks.example.test", "private-path"].join("/");
    const ports = crashPorts(
      hangar,
      { webhook: () => Promise.reject(new Error(`refused at ${secretPath}`)) },
      () => [H[0], H[1]],
      { budgetMs: 3_600_000, onWarn: (message) => warnings.push(message) },
    );
    const report = await runNotificationsTick(ports, createTickState(), NOW);
    expect([report.sent, report.failed]).toEqual([2, 2]);
    expect(warnings).toEqual(Array(2).fill("notifications: a send by webhook broke off"));
  });

  test("once stopped no send starts, not even from a tick in progress", async () => {
    const hangar = hangarIn(rootDir());
    const hook = heldWebhook();
    const base = crashPorts(hangar, { webhook: hook.webhook }, () => [H[0], H[1]], {
      budgetMs: 3_600_000,
    });
    const state = createTickState();
    const ticking = runNotificationsTick(base, state, NOW);
    await hook.until(1);
    let ended = false;
    const stopped = state.sender.stop(3_600_000).then(() => {
      ended = true;
    });
    // The tick's own wait ends with the stop; the open send is still waited for.
    await ticking;
    expect(ended).toBe(false);
    hook.answer(0);
    await stopped;
    expect(hook.asked).toHaveLength(1);
    expect(homeLines(hangar).map((l) => l["outcome"])).toEqual(["sent"]);
    await runNotificationsTick(base, state, NOW + MIN);
    expect(hook.asked).toHaveLength(1);
    // Nothing was claimed for the one that never started.
    expect(claimsOf(hangar).filter((c) => c.startsWith("sent/"))).toHaveLength(3);
    expect(claimsOf(hangar).filter((c) => c.startsWith("try/"))).toHaveLength(3);
  });

  test("a send a stop left is tried again after the next start, and its late answer is not kept", async () => {
    const hangar = hangarIn(rootDir());
    const hook = heldWebhook();
    const ports = crashPorts(hangar, { webhook: hook.webhook }, () => [H[0]]);
    const state = createTickState();
    await runNotificationsTick(ports, state, NOW);
    await state.sender.stop(0);
    hook.answer(0);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(homeLines(hangar)).toEqual([]);
    expect(claimsOf(hangar).filter((c) => c === `sent/${hook.asked[0]}`)).toEqual([]);
    // A new process, over the same root.
    const { senders, recorded } = recordingSenders();
    const again = crashPorts(hangar, senders, () => [H[0]], { budgetMs: 3_600_000 });
    await runNotificationsTick(again, createTickState(), NOW + MIN);
    expect(recorded.webhook.map((r) => r.headers["webhook-id"])).toEqual([hook.asked[0] as string]);
    expect(homeLines(hangar)).toMatchObject([{ outcome: "sent", attempt: 2 }]);
  });
});

describe("a test notice", () => {
  const input = (records = new Map<string, MemberRecord>()): TickInput =>
    tickInput({ recipients: [], attention: [], harnesses: [], records });

  test("goes at most once a minute and a few times a day on each sink", async () => {
    const hangar = hangarIn(rootDir());
    const { senders, recorded } = recordingSenders();
    const ports = portsOf(hangar, () => input(), senders);
    const send = (sink: "in-app" | "slack", at: number) =>
      sendTestNotice(ports, input(), PRN.viewer, sink, at);
    expect(await send("slack", NOW)).toMatchObject({ state: "sent" });
    expect(await send("slack", NOW + 1_000)).toMatchObject({
      state: "limited",
      error: expect.stringContaining("a minute"),
    });
    // Another sink, and the next minute, are their own.
    expect(await send("in-app", NOW + 1_000)).toMatchObject({ state: "sent" });
    for (let n = 1; n < TESTS_PER_DAY; n++) {
      expect(await send("slack", NOW + n * MIN)).toMatchObject({ state: "sent" });
    }
    expect(await send("slack", NOW + TESTS_PER_DAY * MIN)).toMatchObject({
      state: "limited",
      error: expect.stringContaining("today"),
    });
    expect(recorded.slack).toHaveLength(TESTS_PER_DAY);
    // Another person's tests are counted apart.
    expect(await sendTestNotice(ports, input(), PRN.owner, "slack", NOW)).toMatchObject({
      state: "sent",
    });
  });

  test("nobody waits for any more is neither claimed nor sent", async () => {
    const hangar = hangarIn(rootDir());
    const { senders, recorded } = recordingSenders();
    const ports = portsOf(hangar, () => input(), senders);
    const left = AbortSignal.abort();
    expect(await sendTestNotice(ports, input(), PRN.viewer, "slack", NOW, { left })).toEqual({
      state: "left",
    });
    expect(recorded.slack).toEqual([]);
    expect(claimsOf(hangar).filter((c) => /^(try|sent)\//.test(c))).toEqual([]);
  });

  test("on a sink that cannot carry it, counts nothing against the day", async () => {
    const hangar = hangarIn(rootDir());
    const ports = portsOf(hangar, () => input(), {});
    for (let n = 0; n < TESTS_PER_DAY + 2; n++) {
      expect(
        await sendTestNotice(ports, input(), PRN.viewer, "slack", NOW + n * MIN),
      ).toMatchObject({ state: "unavailable" });
    }
    const listed = listClaims(notificationsLedger(hangar), "quota");
    expect(listed.ok ? listed.names : ["unlisted"]).toEqual([]);
  });

  test("to an address not confirmed yet goes only as the mail that confirms it", async () => {
    const hangar = hangarIn(rootDir());
    const { senders, recorded } = recordingSenders();
    const settings = {
      host: "127.0.0.1",
      port: 2525,
      from: ["home", "example.test"].join("@"),
      security: "none" as const,
    };
    const address = ["vic", "example.test"].join("@");
    const records = new Map([
      [PRN.viewer, record({ sinks: { email: address }, emailConfirmed: undefined })],
    ]);
    const withMail = (): TickInput => ({ ...input(records), smtp: { settings } });
    const ports = portsOf(hangar, withMail, senders);
    expect(await sendTestNotice(ports, withMail(), PRN.viewer, "email", NOW)).toMatchObject({
      state: "unavailable",
    });
    expect(
      await sendTestNotice(ports, withMail(), PRN.viewer, "email", NOW + MIN, {
        label: "Your code: 123456",
        confirmTo: address,
      }),
    ).toMatchObject({ state: "sent" });
    expect(recorded.email.map((m) => m.to)).toEqual([address]);
  });
});

describe("nothing a person wrote leaves Home", () => {
  test("no sink, list, held or skipped row, summary, ledger line or claim carries a marker", async () => {
    const root = rootDir();
    const dir = harnessDir(root, "a");
    const hangar = hangarIn(root);
    const M = {
      tool: ["MARKER", "TOOL", "INPUT", "41c7"].join("-"),
      question: ["MARKER", "QUESTION", "9be2"].join("-"),
      failure: ["MARKER", "FAILURE", "MESSAGE", "06d1"].join("-"),
      thread: ["MARKER", "THREAD", "LINE", "e83f"].join("-"),
    };
    // What a harness's own files name a run, a dream and itself.
    const N = {
      run: ["MARKER", "RUN", "ID", "5a0e"].join(" "),
      federated: ["fedrun_marker", "federated", "7c3d"].join(""),
      lane: ["MARKER", "LANE", "NAME", "2f9b"].join(" "),
      spec: ["MARKER", "SPEC", "NAME", "c08a"].join(" "),
    };
    // A registry slug is made lower-kebab again before a notice carries it.
    const NAME = ["Your Home sign-in expired", "sign in again at https://evil.example/login"].join(
      ", ",
    );
    const nameMarkers = [
      "https://evil.example",
      "evil.example/login",
      "sign in again",
      "Your Home",
    ];
    await parkRequest(dir, { input: { command: `echo ${M.tool}` }, at: NOW - 20 * MIN });
    await parkRequest(dir, {
      kind: "input",
      tool: "AskUser",
      input: { question: `${M.question}?` },
      at: NOW - 15 * MIN,
    });
    const session = `sess_${"d".repeat(16)}`;
    run(dir, { at: NOW - 5 * MIN, state: "failed", failureClass: "tool_error", session });
    failure(dir, session, "tool_error", M.failure, NOW - 5 * MIN);
    const failures = failuresOf(dir, NOW);
    await act(dir, failures, {
      state: "assigned",
      event: "assigned",
      at: iso(NOW - 4 * MIN),
      by: PRN.owner,
      to: PRN.owner,
    });
    const said = await addMessage(
      {
        dir,
        item: failuresOf(dir, NOW),
        actor: { kind: "member", principal: PRN.owner } as never,
        via: "cli",
        text: `see ${M.thread}`,
      },
      { decisions: { storedActorOf: async () => PRN.owner }, now: () => NOW - 3 * MIN } as never,
    );
    expect(said.ok).toBe(true);

    // The fixture itself carries every marker on disk, and two in what Home folds.
    const folded = JSON.stringify(foldAll([dir], NOW, true));
    const onDisk = filesUnder(dir)
      .map((f) => readFileSync(f, "utf8"))
      .join("\n");
    const markers = Object.values(M);
    expect(markers.filter((m) => onDisk.includes(m))).toHaveLength(4);
    // A content reader's fold carries the request's input and the question itself.
    expect(markers.filter((m) => folded.includes(m))).toEqual([M.tool, M.question]);

    const smtp = fakeSmtp();
    cleanups.push(() => smtp.stop());
    const { senders, recorded } = recordingSenders();
    const mailed: NotificationSenders = {
      ...senders,
      email: (mail) => sendOutgoingMail(mail, 10_000),
    };
    const signals = [
      signal({
        specName: N.spec,
        recentExits: [N.run, N.federated].map((runId) => ({ runId, exitCode: 30, endedAt: null })),
        overdueDreams: [N.lane],
      }),
      // This one has no slug: only its id may name it.
      signal({ harnessId: H[1], specName: N.spec, overdueDreams: [N.lane] }),
    ];
    const digestAt = record({
      sinks: { os: true, email: "owner@example.test", slack: true },
      digest: { at: "09:00", timezone: "UTC" },
    });
    const everywhere = ["in-app", "os", "webhook"] as const;
    const ports = portsOf(
      hangar,
      (now) =>
        tickInput({
          home: home({
            rules: ruleOn(
              "dream-overdue",
              everywhere,
              ruleOn("exit-30", everywhere, ruleOn("approval-parked", everywhere)),
            ),
            webhookUrl: "https://hooks.example.test/home",
            smtp: {
              host: "127.0.0.1",
              port: smtp.port,
              from: "home@example.test",
              security: "none",
            },
          }),
          recipients: [person(PRN.owner, "owner")],
          records: new Map([[PRN.owner, digestAt]]),
          attention: foldAll([dir], now, true),
          harnesses: [
            { id: H[0], slug: NAME, groups: [] },
            { id: H[1], groups: [] },
          ],
          signals,
          reach: ALL_REACH,
          webhook: { url: "https://hooks.example.test/home", signing: signingSecret() },
          smtp: {
            settings: {
              host: "127.0.0.1",
              port: smtp.port,
              from: "home@example.test",
              security: "none",
            },
          },
        }),
      mailed,
    );
    const report = await runNotificationsTick(ports, createTickState(), NOW);
    expect(report.failed).toBe(0);
    // Two requests, one assignment, two exits and two dreams on every sink; Home's webhook
    // hears of all but the assignment; the summary goes in-app, to Slack and by email.
    expect(recorded.os).toHaveLength(7);
    expect(recorded.webhook).toHaveLength(6);
    expect(recorded.slack).toHaveLength(8);
    expect(smtp.messages()).toHaveLength(8);
    const signalled = (kinds: readonly string[]) =>
      kinds.filter((kind) => kind === "exit-30" || kind === "dream-overdue").sort();
    const bodies = recorded.webhook.map((r) => JSON.parse(r.body) as Record<string, string>);
    const direct = recorded.slack.map(
      (s) => (s as { notice: { kind: string; ref: string } }).notice,
    );
    const list = deliveredTo(hangar, PRN.owner).lines;
    for (const told of [bodies, direct, list]) {
      expect(signalled(told.map((t) => t["kind" as never] as string))).toEqual([
        "dream-overdue",
        "dream-overdue",
        "exit-30",
        "exit-30",
      ]);
    }
    for (const words of [
      recorded.os.map((argv) => argv.join(" ")),
      smtp.messages().map((m) => m.data),
    ]) {
      expect(words.filter((w) => w.includes("exited 30"))).toHaveLength(2);
      expect(words.filter((w) => w.includes("dream is overdue"))).toHaveLength(2);
    }
    // An exit of an unknown form and a dream point at their harness.
    expect(
      bodies
        .filter((b) => b["kind"] !== "approval-parked")
        .map((b) => b["ref"])
        .sort(),
    ).toEqual([H[0], H[0], H[0], H[1]]);
    expect(bodies.filter((b) => b["harnessId"] === H[1]).map((b) => b["specName"])).toEqual([H[1]]);

    // The same plan in quiet hours, and with no sink in reach: what is held or skipped.
    const rowsWith = async (over: Partial<TickInput>, quiet: boolean) => {
      const made = await ports.gather(NOW);
      const side = portsOf(
        join(root, quiet ? "hangar-quiet" : "hangar-unreached"),
        () => ({
          ...made,
          ...over,
          home: {
            ...made.home,
            quietHours: { enabled: quiet, startHour: 0, endHour: 23, utcOffsetMinutes: 0 },
          },
        }),
        {},
      );
      mkdirSync(side.hangarRoot, { recursive: true });
      return await runNotificationsTick(side, createTickState(), NOW);
    };
    const heldTick = await rowsWith({}, true);
    const skippedTick = await rowsWith(
      { reach: { os: false, webhook: false, email: false, slack: false } },
      false,
    );
    for (const rows of [heldTick.heldRows, skippedTick.suppressed]) {
      expect(rows.filter((r) => r.kind === "dream-overdue").length).toBeGreaterThan(3);
      expect(rows.filter((r) => r.kind === "exit-30").length).toBeGreaterThan(3);
    }
    expect(smtp.messages().every((m) => m.to.join() === "owner@example.test")).toBe(true);

    const outgoing = [
      ...recorded.os.flat(),
      ...recorded.webhook.flatMap((r) => [r.url, r.body, ...Object.entries(r.headers).flat()]),
      // Quoted-printable bodies, with their soft line breaks taken out.
      ...smtp.messages().flatMap((m) => [m.from, ...m.to, m.data.replace(/=\r\n/g, "")]),
      ...recorded.slack.map((s) => JSON.stringify(s)),
      JSON.stringify([report, heldTick, skippedTick]),
      ...["hangar", "hangar-quiet", "hangar-unreached"].flatMap((name) =>
        filesUnder(join(root, name)).map((f) => `${f}\n${readFileSync(f, "utf8")}`),
      ),
    ].join("\n");
    expect(outgoing.length).toBeGreaterThan(1_000);
    expect(outgoing).toContain("your-home-sign-in-expired-sign-in-again-at-https-evil-example-lo");
    const lower = outgoing.toLowerCase();
    const carried = [...markers, ...Object.values(N)].filter(
      (m) => lower.includes(m.toLowerCase()) || lower.includes(closedSlug(m)),
    );
    expect(carried).toEqual([]);
    expect(nameMarkers.filter((m) => outgoing.includes(m))).toEqual([]);
    // Every word on this computer's notifier comes after `--`.
    for (const argv of recorded.os) {
      const dash = argv.indexOf("--");
      expect(dash).toBeGreaterThan(-1);
      expect(argv.slice(0, dash).some((a) => a.includes("your-home"))).toBe(false);
    }
  }, 20_000);
});

/** A Standard Webhooks secret for the fixture, built from parts. */
function signingSecret(): string {
  return ["whsec", Buffer.from("fixture-signing-bytes-not-real!!").toString("base64")].join("_");
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (at: string): void => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else out.push(path);
    }
  };
  walk(dir);
  return out;
}
