/**
 * The tick over a real delivery ledger: a notice is claimed before it is sent and kept as
 * sent after, so a restart, a second tick and a second process send it no second time; a new
 * evidence revision is a new notice; a group is one notice per person, naming the harnesses
 * they may read; a condition that clears and holds again is told again; a sink that fails is
 * tried three times and no more; a sink that cannot carry it claims nothing; and nothing a
 * person wrote leaves Home on any sink.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Buffer } from "node:buffer";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { listClaims, readPage } from "@crewhaus/control-records";
import { fakeSmtp } from "service-fakes";
import { DAY, HOUR, MIN, NOW, failure, harnessDir, iso, run, tempRoot } from "../__test__/fleet";
import {
  ALL_REACH,
  H,
  PRN,
  act,
  allOff,
  foldAll,
  harnessesOf,
  home,
  itemsOf,
  parkRequest,
  person,
  record,
  recordingSenders,
  ruleOn,
  tickInput,
} from "../__test__/notify";
import { addMessage } from "../act/threads";
import type { HarnessSignal } from "./legacy";
import { type MemberRecord, notificationsLedger } from "./records";
import { type NotificationSenders, sendOutgoingMail } from "./sinks";
import {
  CLAIMS_KEPT_MS,
  type NotificationPorts,
  type TickInput,
  createTickState,
  deliveredTo,
  runNotificationsTick,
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
    senders,
    platform: "darwin",
    onWarn: (message) => warnings.push(message),
  };
}

/** Every claim on the delivery ledger, by name. */
function claimsOf(hangar: string): string[] {
  const ledger = notificationsLedger(hangar);
  return ["try", "sent", "state"].flatMap((kind) => {
    const listed = listClaims(ledger, kind);
    if (!listed.ok) throw new Error(listed.reason);
    return listed.names;
  });
}

/** Every delivery line, newest first. */
function linesOf(hangar: string): Array<Record<string, unknown>> {
  return readPage(notificationsLedger(hangar), { limit: 1_000 }).items.map((i) => i.record);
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
    expect(deliveredTo(hangar, PRN.owner).map((l) => l.reason)).toEqual(["decision"]);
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
    const lines = deliveredTo(hangar, PRN.operator);
    expect(lines.map((l) => l.evidenceRev)).toEqual([later.evidenceRev, item.evidenceRev]);
    expect(deliveredTo(hangar, PRN.maintainer)).toEqual([]);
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
    const [line] = deliveredTo(hangar, PRN.operator);
    expect(line?.harnesses).toEqual([H[0], H[1]]);
    expect(line?.reason).toBe("assigned");
  });

  test("a condition that clears and holds again is told again", async () => {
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
    expect(claimsOf(hangar)).toEqual([]);
    failing = true;
    expect((await runNotificationsTick(ports, state, NOW + 3 * MIN)).sent).toBe(1);
    // A restart while it holds sends nothing more.
    expect((await runNotificationsTick(ports, createTickState(), NOW + 4 * MIN)).sent).toBe(0);
    expect(deliveredTo(hangar, PRN.owner).map((l) => l.kind)).toEqual([
      "credential-probe-failed",
      "credential-probe-failed",
    ]);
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
      (c) => !deliveredTo(hangar, PRN.owner).some((l) => c.includes(l.notice)),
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

describe("nothing a person wrote leaves Home", () => {
  test("os, webhook, email, Slack and the ledger carry none of the markers", async () => {
    const root = rootDir();
    const dir = harnessDir(root, "a");
    const hangar = hangarIn(root);
    const M = {
      tool: ["MARKER", "TOOL", "INPUT", "41c7"].join("-"),
      question: ["MARKER", "QUESTION", "9be2"].join("-"),
      failure: ["MARKER", "FAILURE", "MESSAGE", "06d1"].join("-"),
      thread: ["MARKER", "THREAD", "LINE", "e83f"].join("-"),
    };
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
    const digestAt = record({
      sinks: { os: true, email: "owner@example.test", slack: true },
      digest: { at: "09:00", timezone: "UTC" },
    });
    const ports = portsOf(
      hangar,
      (now) =>
        tickInput({
          home: home({
            rules: ruleOn("approval-parked", ["in-app", "os", "webhook"]),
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
          harnesses: harnessesOf(1),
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
    // Two requests and one assignment on every sink; Home's webhook hears of the requests;
    // the summary goes in-app, to Slack and by email.
    expect(recorded.os).toHaveLength(3);
    expect(recorded.webhook).toHaveLength(2);
    expect(recorded.slack).toHaveLength(4);
    expect(smtp.messages()).toHaveLength(4);
    expect(smtp.messages().every((m) => m.to.join() === "owner@example.test")).toBe(true);

    const outgoing = [
      ...recorded.os.flat(),
      ...recorded.webhook.flatMap((r) => [r.url, r.body, ...Object.entries(r.headers).flat()]),
      // Quoted-printable bodies, with their soft line breaks taken out.
      ...smtp.messages().flatMap((m) => [m.from, ...m.to, m.data.replace(/=\r\n/g, "")]),
      ...recorded.slack.map((s) => JSON.stringify(s)),
      ...filesUnder(hangar).map((f) => readFileSync(f, "utf8")),
    ].join("\n");
    expect(outgoing.length).toBeGreaterThan(1_000);
    expect(outgoing).toContain("harness-a");
    expect(markers.filter((m) => outgoing.includes(m))).toEqual([]);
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
