/**
 * Who Home's notifications reach and what they keep, over real access records: an item about
 * people is asked about with the one rule a request is answered by; a sink whose secret
 * cannot be read claims and sends nothing until it can; a waiting notice goes only as Home's
 * records and settings are when its own send starts; a harness is named by its registry slug
 * or its id; a cause several harnesses fail for stays in a person's list while one of them is
 * not muted; a harness whose records could not be read whole is told of once they are; a removed member's preferences are deleted and nothing more is kept for them;
 * and a stopping Home starts no send.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AccessSnapshotRead,
  type DomainChecker,
  ensureAccessSetUp,
  loadAccessSnapshot,
  openAccess,
  refreshApproverProjections,
} from "@crewhaus/access-control";
import {
  DEFAULT_RULES,
  type HarnessSignal,
  type HomeNotifications,
  type MemberRecord,
  type NotificationSenders,
  type OutgoingMail,
  type SendAnswer,
  type WebhookRequest,
  closedSlug,
  notificationsLedger,
  readMemberRecord,
  runNotificationsTick,
  writeMemberRecord,
} from "@crewhaus/attention/notifications";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import {
  append,
  appendAllLocked,
  controlPaths,
  listClaims,
  readPage,
  runsLedger,
  withLedgerLock,
} from "@crewhaus/control-records";
import { READ_CAPS, projectOnce } from "@crewhaus/control-service";
import { standardSignature } from "@crewhaus/tool-notify/sign";
import { type Caller, requestAccessFor } from "./access";
import { makeFixtureHarness } from "./fixture";
import { homeApproverReader } from "./home-approvers";
import {
  FORGOTTEN_PER_TICK,
  type HomeNotificationsDeps,
  NOT_A_PERSON,
  type NotifiedPerson,
  SMTP_PASSWORD_SECRET,
  WEBHOOK_SIGNING_SECRET,
  createHomeNotifications,
} from "./notification-ports";
import { ATTENTION_PROJECTION, harnessAttentionOf } from "./v1/attention";
import { settingsView } from "./v1/notifications";

const made: string[] = [];
afterEach(() => {
  while (made.length > 0) rmSync(made.pop() as string, { recursive: true, force: true });
});
function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "notify-recipients-")));
  made.push(dir);
  return dir;
}

const NOW = Date.now();
const MIN = 60_000;
const HRN = "hrn_00000000000000a1";
const HOOK = "https://hooks.example.test/home";
const address = (name: string): string => [name, "example.test"].join("@");
/** A value shaped like a secret, made from parts at run time. */
const secretLike = (tag: string): string => ["notify", tag, "0f1e2d3c4b5a6978"].join("-");
/** Modes hold neither on Windows nor for root. */
const modesHold = process.platform !== "win32" && process.getuid?.() !== 0;

const CRASHING: HarnessSignal = {
  harnessId: HRN,
  specName: "crashing",
  groups: [],
  procState: "crash-looping",
  evalHealthy: null,
  openIncidents: 0,
  overdueDreams: [],
  recentExits: [],
  budgetUsedRatio: null,
  credentialProbeFailed: false,
};

/** Home's block: a crash loop goes to Home's webhook and each person's own list. */
const HOME: HomeNotifications = {
  rules: DEFAULT_RULES.map((r) =>
    r.kind === "crash-looping" ? { ...r, enabled: true, sinks: ["in-app", "webhook"] } : r,
  ),
  quietHours: { enabled: false, startHour: 22, endHour: 7, utcOffsetMinutes: 0 },
  mutedGroups: [],
  webhookUrl: HOOK,
  smtp: {
    host: "smtp.example.test",
    port: 587,
    from: address("home"),
    security: "starttls",
  },
};

function serviceOver(root: string, over: Partial<HomeNotificationsDeps> = {}) {
  const posts: WebhookRequest[] = [];
  const mails: OutgoingMail[] = [];
  const warnings: string[] = [];
  const senders: NotificationSenders = {
    webhook: async (request) => {
      posts.push(request);
      return { ok: true };
    },
    email: async (mail) => {
      mails.push(mail);
      return { ok: true };
    },
  };
  const svc = createHomeNotifications({
    hangarRoot: root,
    now: () => NOW,
    onWarn: (message) => warnings.push(message),
    settings: () => HOME,
    harnesses: () => [],
    signals: () => [CRASHING],
    attentionOf: () => {
      throw new Error("no harnesses here");
    },
    access: () => loadAccessSnapshot(root),
    approvers: () => ({ state: "absent" }) as never,
    actorOf: async () => undefined,
    ownerLabel: "hangar",
    senders,
    link: () => "https://home.example.test/#/home/needs-you",
    ...over,
  });
  return { svc, posts, mails, warnings };
}

/** Access records with an owner and one member per name; the owner's own handle on them. */
async function claimed(root: string, names: readonly string[] = []) {
  const set = await ensureAccessSetUp(root, { localActor: "local:sam@laptop", now: () => NOW });
  if (!set.ok) throw new Error(set.reason);
  const owner = set.result.owner;
  const access = openAccess(root, { now: () => NOW });
  const members: Record<string, string> = {};
  const grants: Record<string, string> = {};
  for (const name of names) {
    const done = await access.grant(
      { principal: owner },
      { member: name, create: true, role: "maintainer", scope: "home" },
    );
    if (!done.ok) throw new Error(done.reason);
    members[name] = done.result.principal;
    grants[name] = done.result.grant.id;
  }
  const remove = async (id: string): Promise<void> => {
    const done = await access.removeMember({ principal: owner }, id);
    if (!done.ok) throw new Error(done.reason);
  };
  return { owner, access, members, grants, remove };
}

const claimsOf = (root: string): string[] =>
  ["try", "sent", "state", "quota"].flatMap((kind) => {
    const listed = listClaims(notificationsLedger(root), kind);
    return listed.ok ? listed.names : [`${kind}: ${listed.reason}`];
  });
const homeLines = (root: string) =>
  readPage(notificationsLedger(root), { limit: 100 }).items.map((i) => i.record);
const membersIn = (root: string): string[] => {
  const dir = join(root, "notifications", "members");
  return existsSync(dir) ? readdirSync(dir).sort() : [];
};

/** One parked request, as its harness writes it. */
const parked = (n: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: `appr_${String(n).padStart(16, "0")}`,
  toolName: "shell",
  input: { cmd: `ls ${n}` },
  inputHash: String(n).padStart(64, "0"),
  runId: `run_${String(n).padStart(16, "0")}`,
  sessionId: `sess_${"a".repeat(16)}`,
  surface: "cli",
  createdAt: new Date(NOW - n * MIN).toISOString(),
  ...over,
});

/** A confirmed address, and what else a person keeps. */
const mailed = (name: string, over: Partial<MemberRecord> = {}): MemberRecord => ({
  v: 1,
  updatedAt: new Date(NOW).toISOString(),
  sinks: { email: address(name) },
  emailConfirmed: address(name),
  ...over,
});

const nextTurn = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * A Home whose Ann and Bo decide on one harness, with one request about people waiting that
 * the people domain releases to whoever `released` holds, and each with a confirmed address.
 */
async function peopleHome(over: Partial<HomeNotificationsDeps> = {}) {
  const root = scratch();
  const dir = makeFixtureHarness(join(scratch(), "told"), {
    specName: "told",
    approvals: [parked(1, { sensitivity: "people" })],
  });
  const home = await claimed(root, ["Ann", "Bo"]);
  const [ann, bo] = [home.members["Ann"] as string, home.members["Bo"] as string];
  const harnesses = [{ id: HRN, dir, specName: "told", slug: "told", groups: [] }];
  const done = await refreshApproverProjections(root, { harnesses, now: NOW });
  expect(done.projections.failed).toEqual([]);
  const released = new Set([ann, bo]);
  const people: DomainChecker = (request) =>
    released.has(request.principal.id) && request.ref?.kind === "attention"
      ? { allow: true, grant: "test-people-rule" }
      : { allow: false, needs: request.permission, role: null };
  for (const [id, name] of [
    [ann, "ann"],
    [bo, "bo"],
  ] as const) {
    expect(writeMemberRecord(root, id, mailed(name)).ok).toBe(true);
  }
  const service = serviceOver(root, {
    signals: () => [],
    harnesses: () => harnesses,
    attentionOf: (h, at) => harnessAttentionOf(root, h, h.dir, at, false),
    approvers: homeApproverReader({
      hangarRoot: root,
      snapshot: () => loadAccessSnapshot(root),
      harnesses: () => harnesses,
      now: () => NOW,
    }),
    domains: new Map([["people", people]]),
    ...over,
  });
  return { ...home, ...service, root, ann, bo, released };
}

describe("a notice that waited goes only as Home stands when its own send starts", () => {
  /** A service's tick with each question about a waiting notice counted once answered. */
  function watched(svc: ReturnType<typeof serviceOver>["svc"]) {
    const asked: string[] = [];
    const ports = {
      ...svc.ports,
      refresh: async (...args: Parameters<typeof svc.ports.refresh>) => {
        const fresh = await svc.ports.refresh(...args);
        asked.push(args[1]);
        return fresh;
      },
    };
    const until = async (n: number): Promise<void> => {
      while (asked.length < n) await nextTurn();
      await nextTurn();
    };
    return { ports, until };
  }

  type Held = Awaited<ReturnType<typeof peopleHome>> & { smtp: { settings: HomeNotifications } };
  const changes: ReadonlyArray<[string, (home: Held) => unknown]> = [
    ["they were removed", (h) => h.remove(h.bo)],
    [
      "their grant was revoked",
      async (h) => {
        const done = await h.access.revoke({ principal: h.owner }, h.grants["Bo"] as string);
        if (!done.ok) throw new Error(done.reason);
      },
    ],
    ["an item about people is not released to them any more", (h) => h.released.delete(h.bo)],
    [
      "they gave another address and have not confirmed it",
      (h) => writeMemberRecord(h.root, h.bo, mailed("bo", { sinks: { email: address("other") } })),
    ],
    [
      "Home's mail server is not set any more",
      (h) => {
        h.smtp.settings = { ...h.smtp.settings, smtp: null };
      },
    ],
    [
      "the mail server's password cannot be read",
      (h) => {
        mkdirSync(join(h.root, "secrets"), { recursive: true });
        symlinkSync(join(h.root, "nothing"), join(h.root, "secrets", SMTP_PASSWORD_SECRET));
      },
    ],
  ];
  for (const [when, change] of changes) {
    test(`no mail goes, and nothing is claimed for it, once ${when}`, async () => {
      const smtp = { settings: HOME };
      const to: string[] = [];
      const answers: Array<(answer: SendAnswer) => void> = [];
      const home = await peopleHome({
        settings: () => smtp.settings,
        bounds: { budgetMs: 0 },
        senders: {
          email: (mail) => {
            to.push(mail.to);
            return new Promise((resolve) => answers.push(resolve));
          },
        },
      });
      const { ports, until } = watched(home.svc);
      await runNotificationsTick(ports, home.svc.state, NOW);
      await until(1);
      expect(to).toEqual([address("ann")]);
      const tries = () => claimsOf(home.root).filter((c) => c.startsWith("try/"));
      const before = tries();
      await change({ ...home, smtp });
      // The first mail settles and no tick runs: the lane goes on by itself.
      answers[0]?.({ ok: true });
      await until(2);
      expect(to).toEqual([address("ann")]);
      expect(tries()).toEqual(before);
    });
  }

  for (const [when, url, expected] of [
    ["cleared, no post goes", null, [HOOK]],
    ["changed, the next post goes to the new one", `${HOOK}/new`, [HOOK, `${HOOK}/new`]],
  ] as const) {
    test(`once Home's webhook is ${when}`, async () => {
      const root = scratch();
      let current = HOME;
      const posted: string[] = [];
      const answers: Array<(answer: SendAnswer) => void> = [];
      const { svc } = serviceOver(root, {
        settings: () => current,
        signals: () => [CRASHING, { ...CRASHING, harnessId: "hrn_00000000000000b2" }],
        bounds: { budgetMs: 0 },
        senders: {
          webhook: (request) => {
            posted.push(request.url);
            return new Promise((resolve) => answers.push(resolve));
          },
        },
      });
      const { ports, until } = watched(svc);
      await runNotificationsTick(ports, svc.state, NOW);
      await until(1);
      expect(posted).toEqual([HOOK]);
      current = { ...HOME, webhookUrl: url };
      answers[0]?.({ ok: true });
      await until(2);
      expect(posted).toEqual([...expected]);
      // The owner's two lines, and one claim for each post that went.
      expect(claimsOf(root).filter((c) => c.startsWith("try/"))).toHaveLength(2 + expected.length);
      answers[1]?.({ ok: true });
    });
  }
});

describe("a harness's name in what Home tells", () => {
  const manager: NotifiedPerson = { member: "owner", owner: true, manages: true };
  const everything = { canRead: () => true, seesPeople: () => true };

  test("is its id when the registry gives no slug, on every sink, list and ledger line", async () => {
    const root = scratch();
    const MARK = ["Marker Spec", "Name 7e1d"].join(" ");
    const dir = makeFixtureHarness(join(scratch(), "nameless"), {
      specName: "nameless",
      approvals: [parked(1)],
    });
    expect(
      writeMemberRecord(root, "owner", mailed("sam", { digest: { at: "00:00", timezone: "UTC" } }))
        .ok,
    ).toBe(true);
    const labels: string[] = [];
    const { svc, posts, mails } = serviceOver(root, {
      harnesses: () => [{ id: HRN, dir, specName: MARK, groups: [] }],
      signals: () => [{ ...CRASHING, specName: MARK }],
      attentionOf: (h, at) => harnessAttentionOf(root, h, h.dir, at, false),
      senders: {
        webhook: async (request, notice) => {
          posts.push(request);
          labels.push(notice.label);
          return { ok: true };
        },
        email: async (mail, notice) => {
          mails.push(mail);
          labels.push(notice.label);
          return { ok: true };
        },
      },
    });
    const report = await runNotificationsTick(svc.ports, svc.state, NOW);
    expect(report.failed).toBe(0);
    const list = svc.inApp(manager, everything).entries;
    const recent = svc.recent(manager, everything, true);
    const digest = await svc.digest(manager);
    // A request, a crash loop and the summary for the owner; the crash loop on the webhook.
    expect([posts.length, mails.length, list.length]).toEqual([1, 3, 3]);
    expect(JSON.parse(posts[0]?.body ?? "{}")).toMatchObject({ harnessId: HRN, specName: HRN });
    expect(labels.filter((label) => label.startsWith(`${HRN}: `))).toHaveLength(3);
    for (const shown of [list, recent]) {
      expect(shown.filter((d) => d.harnessId !== "").map((d) => d.specName)).toEqual([HRN, HRN]);
    }
    expect(digest?.text).toContain(`in ${HRN}`);
    const files = (at: string): string[] =>
      readdirSync(at, { withFileTypes: true }).flatMap((entry) => {
        const path = join(at, entry.name);
        return entry.isDirectory() ? files(path) : [`${path}\n${readFileSync(path, "utf8")}`];
      });
    const all = JSON.stringify([
      posts,
      mails.map((m) => m.message.replace(/=\r\n/g, "")),
      labels,
      list,
      recent,
      digest,
      report,
      files(join(root, "notifications")),
    ]).toLowerCase();
    expect(all).toContain(HRN);
    expect([MARK.toLowerCase(), closedSlug(MARK)].filter((m) => all.includes(m))).toEqual([]);
  });

  test("is its id when the registry's slug is no text, and every other harness is told of", async () => {
    const root = scratch();
    const slugs: unknown[] = [null, 7, {}, "", "good-name"];
    const idOf = (n: number): string => `hrn_000000000000000${n}`;
    const { svc, posts } = serviceOver(root, {
      harnesses: () =>
        slugs.map((slug, n) => ({
          id: idOf(n),
          dir: "/nowhere",
          specName: "a spec's name",
          groups: [],
          slug: slug as never,
        })),
      signals: () => slugs.map((_, n) => ({ ...CRASHING, harnessId: idOf(n) })),
    });
    await runNotificationsTick(svc.ports, svc.state, NOW);
    const names = [idOf(0), idOf(1), idOf(2), idOf(3), "good-name"];
    expect(posts.map((p) => (JSON.parse(p.body) as { specName: string }).specName)).toEqual(names);
    expect(
      svc
        .inApp(manager, everything)
        .entries.map((d) => d.specName)
        .sort(),
    ).toEqual([...names].sort());
  });
});

describe("a cause two harnesses fail for", () => {
  test("stays in a person's list, as it was told, until both are muted", async () => {
    const root = scratch();
    const at = scratch();
    writeFileSync(join(at, "shared.env"), "ANTHROPIC_API_KEY=x\n");
    const harnesses = ["one", "two"].map((name, i) => {
      const dir = makeFixtureHarness(join(at, name), { specName: name });
      writeFileSync(
        join(dir, ".crewhaus", "settings.json"),
        JSON.stringify({ manager: { envFiles: ["../shared.env"] } }),
      );
      const id = mintRunId({ now: NOW - 5 * MIN });
      for (const row of [
        { state: "running", at: new Date(NOW - 6 * MIN).toISOString() },
        { state: "failed", at: new Date(NOW - 5 * MIN).toISOString(), failureClass: "auth" },
      ]) {
        const written = append(runsLedger(dir), { id, trigger: { kind: "api" }, ...row });
        if (!written.ok) throw new Error(written.reason);
      }
      return { id: `hrn_00000000000000a${i + 1}`, dir, specName: name, slug: name, groups: [name] };
    });
    let mutedGroups: string[] = ["one"];
    const { svc, posts } = serviceOver(root, {
      harnesses: () => harnesses,
      signals: () => [],
      attentionOf: (h, now) => harnessAttentionOf(root, h, h.dir, now, false),
      settings: () => ({
        ...HOME,
        mutedGroups,
        rules: DEFAULT_RULES.map((r) =>
          r.kind === "exit-30" ? { ...r, enabled: true, sinks: ["in-app", "webhook"] } : r,
        ),
      }),
    });
    await runNotificationsTick(svc.ports, svc.state, NOW);
    expect(posts).toHaveLength(1);
    const owner: NotifiedPerson = { member: "owner", owner: true, manages: true };
    const list = () =>
      svc.inApp(owner, { canRead: () => true, seesPeople: () => true }).entries.map((d) => d.label);
    const told = ["one and 1 more: runs are failing: the provider rejected the credentials"];
    expect(list()).toEqual(told);
    mutedGroups = ["one", "two"];
    expect(list()).toEqual([]);
    mutedGroups = [];
    expect(list()).toEqual(told);
  });
});

describe("a run ledger longer than one read", () => {
  test("has its newest failures told with their group, and none of them alone before that", async () => {
    const root = scratch();
    const dir = makeFixtureHarness(join(scratch(), "long"), { specName: "long" });
    const at = (ago: number): string => new Date(NOW - ago).toISOString();
    const trigger = { kind: "api" };
    const old = Array.from({ length: READ_CAPS.maxLines + 100 }, (_, i) => ({
      id: mintRunId({ now: NOW - 2 * 86_400_000 + i }),
      state: "succeeded",
      at: at(2 * 86_400_000 - i),
      trigger,
    }));
    const failed = [5, 4, 3, 2, 1].map((n) => ({
      execution: `run_${String(n).padStart(16, "0")}`,
      id: mintRunId({ now: NOW - n * MIN }),
      ago: n * MIN,
    }));
    const ledger = runsLedger(dir);
    const written = await withLedgerLock(ledger, () =>
      appendAllLocked(ledger, [
        ...old,
        ...failed.flatMap(({ id, execution, ago }) => [
          { id, state: "running", at: at(ago + 1000), trigger, execution },
          { id, state: "failed", at: at(ago), trigger, failureClass: "auth" },
        ]),
      ]),
    );
    expect(written).toEqual({ appended: old.length + 2 * failed.length });
    const harness = { id: HRN, dir, specName: "long", slug: "long", groups: [] };
    const { svc, posts, warnings } = serviceOver(root, {
      harnesses: () => [harness],
      signals: () => [
        {
          ...CRASHING,
          procState: null,
          recentExits: failed.map(({ execution, ago }) => ({
            runId: execution,
            exitCode: 30,
            endedAt: at(ago),
          })),
        },
      ],
      attentionOf: (h, now) => harnessAttentionOf(root, h, h.dir, now, false),
      settings: () => ({
        ...HOME,
        rules: DEFAULT_RULES.map((r) =>
          r.kind === "exit-30" ? { ...r, enabled: true, sinks: ["in-app", "webhook"] } : r,
        ),
      }),
    });
    // With no saved read model, the read ends before the newest lines and says so.
    expect(harnessAttentionOf(root, harness, dir, NOW, false).freshness.stale).toBe(true);
    await runNotificationsTick(svc.ports, svc.state, NOW);
    expect(posts).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining("could not be read whole")]);
    // Home's projector reads on from there, and the next tick finds the group.
    await projectOnce({
      hangarRoot: root,
      harnesses: [harness],
      projections: [ATTENTION_PROJECTION],
      now: NOW,
    });
    await runNotificationsTick(svc.ports, svc.state, NOW + MIN);
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0]?.body as string).ref).toMatch(/^att_/);
  }, 20_000); // five thousand rows, folded twice

  test("is what counts: with another ledger of the harness shut for good, its failures are told", async () => {
    const root = scratch();
    const dir = makeFixtureHarness(join(scratch(), "partly"), { specName: "partly" });
    const id = mintRunId({ now: NOW - 5 * MIN });
    const execution = `run_${"0".repeat(15)}1`;
    const at = new Date(NOW - 5 * MIN).toISOString();
    for (const row of [
      { state: "running", at: new Date(NOW - 6 * MIN).toISOString(), execution },
      { state: "failed", at, failureClass: "auth" },
    ]) {
      const written = append(runsLedger(dir), { id, trigger: { kind: "api" }, ...row });
      if (!written.ok) throw new Error(written.reason);
    }
    const harness = { id: HRN, dir, specName: "partly", slug: "partly", groups: [] };
    const paths = controlPaths(dir);
    const project = () =>
      projectOnce({
        hangarRoot: root,
        harnesses: [harness],
        projections: [ATTENTION_PROJECTION],
        now: NOW,
      });
    // Read from the ledgers on the spot, and from the model Home's projector keeps.
    for (const saved of [false, true]) {
      if (saved) await project();
      for (const rel of [paths.decisionsDir, paths.attentionDir]) {
        writeFileSync(join(dir, rel), "");
        const read = harnessAttentionOf(root, harness, dir, NOW, false);
        expect([saved, rel, read.freshness.stale, read.runsBehind]).toEqual([
          saved,
          rel,
          true,
          undefined,
        ]);
        rmSync(join(dir, rel));
      }
    }
    writeFileSync(join(dir, paths.decisionsDir), "");
    const { svc, posts } = serviceOver(root, {
      harnesses: () => [harness],
      signals: () => [
        {
          ...CRASHING,
          procState: null,
          recentExits: [{ runId: execution, exitCode: 30, endedAt: at }],
        },
      ],
      attentionOf: (h, now) => harnessAttentionOf(root, h, h.dir, now, false),
      settings: () => ({
        ...HOME,
        rules: DEFAULT_RULES.map((r) =>
          r.kind === "exit-30" ? { ...r, enabled: true, sinks: ["in-app", "webhook"] } : r,
        ),
      }),
    });
    for (const n of [0, 1]) await runNotificationsTick(svc.ports, svc.state, NOW + n * MIN);
    expect(posts.map((p) => JSON.parse(p.body as string).ref)).toEqual([
      expect.stringMatching(/^att_/),
    ]);
    // Its run ledger shut, it is a harness nobody knows the runs of.
    renameSync(join(dir, paths.runsDir), join(dir, `${paths.runsDir}.kept`));
    writeFileSync(join(dir, paths.runsDir), "");
    expect(harnessAttentionOf(root, harness, dir, NOW, false).runsBehind).toBe(true);
  });

  test("that cannot be read is told under any rule for failed runs, and shown while one is on", async () => {
    const root = scratch();
    let rules = DEFAULT_RULES.map((r) =>
      r.kind === "exit-31" ? { ...r, enabled: true, sinks: ["in-app" as const] } : r,
    );
    const { svc } = serviceOver(root, {
      harnesses: () => [{ id: HRN, dir: root, specName: "shut", slug: "shut", groups: ["g"] }],
      signals: () => [],
      settings: () => ({ ...HOME, rules }),
    });
    for (const n of [0, 5, 11, 12]) {
      await runNotificationsTick(svc.ports, svc.state, NOW + n * MIN);
    }
    const owner: NotifiedPerson = { member: "owner", owner: true, manages: true };
    const labels = () =>
      svc.inApp(owner, { canRead: () => true, seesPeople: () => true }).entries.map((d) => d.label);
    expect(labels()).toEqual([
      "shut: its run records or its spec cannot be read, so failed runs there are not told",
    ]);
    rules = rules.map((r) => (r.kind === "exit-31" ? { ...r, mutedGroups: ["g"] } : r));
    expect(labels()).toEqual([]);
    rules = rules.map((r) => (r.kind === "exit-33" ? { ...r, enabled: true } : r));
    expect(labels()).toHaveLength(1);
  });

  test.if(modesHold)(
    "and a folder that cannot be opened look like no harness that recovered",
    () => {
      const root = scratch();
      const dir = makeFixtureHarness(join(scratch(), "shut"), { specName: "shut" });
      const read = () => {
        const answer = harnessAttentionOf(root, { id: HRN }, dir, NOW, false);
        return [answer.freshness.stale, answer.runsBehind];
      };
      expect(read()).toEqual([undefined, undefined]);
      chmodSync(dir, 0o000);
      try {
        expect(read()).toEqual([true, true]);
      } finally {
        chmodSync(dir, 0o700);
      }
    },
  );
});

describe("what was told about people", () => {
  test("is shown, listed as held or skipped, and counted only while it is released", async () => {
    const quiet = { enabled: true, startHour: 0, endHour: 23, utcOffsetMinutes: 0 };
    // Quiet at any hour the test runs: the hour it is now, and the next.
    const hour = new Date(NOW).getUTCHours();
    const { svc, root, ann, released } = await peopleHome({
      settings: () => ({
        ...HOME,
        quietHours: { ...quiet, startHour: hour, endHour: (hour + 1) % 24 },
      }),
    });
    expect(
      writeMemberRecord(root, ann, mailed("ann", { sinks: { email: address("ann"), slack: true } }))
        .ok,
    ).toBe(true);
    await runNotificationsTick(svc.ports, svc.state, NOW);
    const person: NotifiedPerson = { member: ann, owner: false, manages: false };
    const shown = () => {
      const reader = requestAccessFor(
        { principal: ann, actor: { principal: ann }, via: "session" },
        {
          read: loadAccessSnapshot(root),
          now: NOW,
          domains: new Map([
            [
              "people",
              () =>
                released.has(ann)
                  ? { allow: true as const, grant: "test-people-rule" }
                  : { allow: false as const, needs: "people.derived.read", role: null },
            ],
          ]),
          groupsOf: () => undefined,
          harnessIds: () => [HRN],
        },
      );
      const may = {
        canRead: reader.canRead,
        seesPeople: (ref: string) => reader.peopleAllowed({ ref }),
      };
      return [
        svc.inApp(person, may).entries.length,
        svc.recent(person, may, false).length,
        svc.suppressed(person, may, false).map((s) => s.reason),
      ];
    };
    expect(shown()).toEqual([1, 1, ["sink-unavailable", "quiet-hours"]]);
    released.delete(ann);
    expect(shown()).toEqual([0, 0, []]);
  });
});

describe("who may see an item about people", () => {
  const ATT = `home/attention/att_${"0".repeat(26)}`;
  const DENIED = `home/attention/att_${"1".repeat(26)}`;

  test("a request and a notice ask the one rule, and get the same answer", async () => {
    const root = scratch();
    const { owner, access, members, remove } = await claimed(root, ["May", "Vic", "Rex"]);
    const minted = await access.mintServiceToken(
      { principal: owner },
      { service: "bot", permissions: ["h.read"], harnesses: [HRN] },
    );
    if (!minted.ok) throw new Error(minted.reason);
    await remove(members["Rex"] as string);
    const people: DomainChecker = (request) =>
      request.principal.id === members["May"] &&
      request.permission === "people.derived.read" &&
      request.target.scope === "home" &&
      request.ref?.kind === "attention" &&
      !DENIED.endsWith(request.ref.id)
        ? { allow: true, grant: "test-people-rule" }
        : { allow: false, needs: request.permission, role: null };
    const domains = new Map([["people", people]]);
    const { svc } = serviceOver(root, { domains });
    const recipients = (await svc.ports.gather(NOW)).recipients;
    expect(recipients.map((r) => r.id).sort()).toEqual(
      [owner, members["May"], members["Vic"]].sort() as string[],
    );
    const refs: Array<[unknown, boolean]> = [
      [ATT, true],
      [{ kind: "attention", id: `att_${"0".repeat(26)}` }, true],
      [DENIED, false],
      [`att_${"0".repeat(26)}`, false],
      ["home//att", false],
      [{ kind: "attention" }, false],
      [42, false],
      [undefined, false],
    ];
    const everyone: Array<[string, string]> = [
      ["owner", owner],
      ["allowed", members["May"] as string],
      ["refused", members["Vic"] as string],
      ["removed", members["Rex"] as string],
      ["service", minted.result.principal],
      ["unknown", mintId("prn")],
    ];
    let compared = 0;
    for (const [name, principal] of everyone) {
      const caller: Caller = { principal, actor: { principal }, via: "session" };
      const access = requestAccessFor(caller, {
        read: loadAccessSnapshot(root),
        now: NOW,
        domains,
        groupsOf: () => undefined,
        harnessIds: () => [],
      });
      const recipient = recipients.find((r) => r.id === principal);
      for (const [ref, releasable] of refs) {
        const label = `${name} ${JSON.stringify(ref)}`;
        const expected = name === "allowed" && releasable;
        expect(`${label}: ${access.peopleAllowed({ ref })}`).toBe(`${label}: ${expected}`);
        if (recipient === undefined) continue;
        compared += 1;
        expect(`${label}: ${recipient.seesPeople(ref as string)}`).toBe(`${label}: ${expected}`);
      }
    }
    expect(compared).toBe(3 * refs.length);
    // Home's own key, and the owner of a Home with no access records, hold no people rule.
    const key = requestAccessFor(
      { principal: owner, actor: null, via: "bootstrap" },
      {
        read: loadAccessSnapshot(root),
        now: NOW,
        domains: new Map([["people", () => ({ allow: true, grant: "anyone" })]]),
        groupsOf: () => undefined,
        harnessIds: () => [],
      },
    );
    expect(key.peopleAllowed({ ref: ATT })).toBe(false);
    const alone = serviceOver(scratch(), {
      domains: new Map([["people", () => ({ allow: true, grant: "anyone" })]]),
    });
    const [only] = (await alone.svc.ports.gather(NOW)).recipients;
    expect([only?.id, only?.seesPeople(ATT)]).toEqual(["owner", false]);
    // With no people domain at all, no one is told of one.
    const none = (await serviceOver(root).svc.ports.gather(NOW)).recipients;
    expect(none.map((r) => r.seesPeople(ATT))).toEqual([false, false, false]);
  });
});

describe("a secret Home cannot read", () => {
  const fileOf = (root: string, name: string) => join(root, "secrets", name);
  /** The two ways a kept secret stops being readable, each with its way back. */
  const spoils: ReadonlyArray<{
    readonly how: string;
    readonly holds: boolean;
    spoil(file: string): void;
    restore(file: string): void;
  }> = [
    {
      how: "its mode forbids it",
      holds: modesHold,
      spoil: (file) => chmodSync(file, 0),
      restore: (file) => chmodSync(file, 0o600),
    },
    {
      how: "a link stands at its name",
      holds: true,
      spoil: (file) => {
        renameSync(file, `${file}.kept`);
        symlinkSync(`${file}.kept`, file);
      },
      restore: (file) => {
        rmSync(file);
        renameSync(`${file}.kept`, file);
      },
    },
  ];
  const manager: NotifiedPerson = { member: "owner", owner: true, manages: true };

  for (const { how, holds, spoil, restore } of spoils) {
    test.skipIf(!holds)(`the webhook waits while ${how}, then posts signed`, async () => {
      const root = scratch();
      const { svc, posts } = serviceOver(root);
      const value = secretLike("signing");
      expect(await svc.secrets.set(WEBHOOK_SIGNING_SECRET, value)).toEqual({ ok: true });
      const file = fileOf(root, WEBHOOK_SIGNING_SECRET);
      spoil(file);
      const report = await runNotificationsTick(svc.ports, svc.state, NOW);
      expect(report.suppressed.filter((s) => s.member === "home")).toMatchObject([
        { kind: "crash-looping", reason: "sink-unavailable" },
      ]);
      const row = svc.sinkRows(manager).find((r) => r.sink === "webhook");
      expect(row?.available).toBe(false);
      const why = row?.reason ?? "";
      expect(why).toContain("cannot read");
      expect(why).not.toContain(root);
      const view = settingsView(svc, svc.settingsNow(), true);
      expect([view.webhookSet, view.webhookSigned, view.webhookProblem]).toEqual([
        true,
        false,
        why,
      ]);
      expect(svc.testRefusal(manager, "webhook")).toEqual({ status: 409, message: why });
      expect(await svc.sendTest(manager, "webhook")).toEqual({ state: "unavailable", error: why });
      expect(posts).toEqual([]);
      // The one attempt claimed is the owner's own in-app line; no test was counted.
      expect(claimsOf(root).filter((c) => c.startsWith("try/"))).toHaveLength(1);
      expect(claimsOf(root).filter((c) => c.startsWith("quota/"))).toEqual([]);

      restore(file);
      await runNotificationsTick(svc.ports, svc.state, NOW + MIN);
      await runNotificationsTick(svc.ports, svc.state, NOW + 2 * MIN);
      expect(posts).toHaveLength(1);
      const [post] = posts as [WebhookRequest];
      const id = post.headers["webhook-id"] as string;
      const at = Number(post.headers["webhook-timestamp"]);
      expect(post.headers["webhook-signature"]).toBe(standardSignature(value, id, at, post.body));
      expect(settingsView(svc, svc.settingsNow(), true).webhookProblem).toBeNull();
    });

    test.skipIf(!holds)(`mail waits while ${how}, and no code is written for it`, async () => {
      const root = scratch();
      const { svc, mails } = serviceOver(root);
      const login = secretLike("login");
      expect(await svc.secrets.set(SMTP_PASSWORD_SECRET, login)).toEqual({ ok: true });
      const confirmed = {
        v: 1 as const,
        updatedAt: new Date(NOW).toISOString(),
        sinks: { email: address("sam") },
        emailConfirmed: address("sam"),
      };
      expect(writeMemberRecord(root, "owner", confirmed).ok).toBe(true);
      const file = fileOf(root, SMTP_PASSWORD_SECRET);
      spoil(file);
      await runNotificationsTick(svc.ports, svc.state, NOW);
      const row = svc.sinkRows(manager).find((r) => r.sink === "email");
      expect([row?.available, row?.reason?.includes("cannot read")]).toEqual([false, true]);
      const why = row?.reason ?? "";
      expect(settingsView(svc, svc.settingsNow(), true)).toMatchObject({
        smtpLogin: false,
        smtpProblem: why,
      });
      // An address still waiting for its code hears the same, and no code is made for it.
      expect(svc.writeMine(manager, { sinks: { email: address("new") } }).ok).toBe(true);
      expect(svc.testRefusal(manager, "email")).toEqual({ status: 409, message: why });
      expect(await svc.sendTest(manager, "email")).toEqual({ state: "unavailable", error: why });
      expect(svc.recordOf(manager)?.emailCheck).toBeUndefined();
      expect(claimsOf(root).filter((c) => c.startsWith("quota/"))).toEqual([]);
      expect(mails).toEqual([]);

      expect(writeMemberRecord(root, "owner", confirmed).ok).toBe(true);
      restore(file);
      await runNotificationsTick(svc.ports, svc.state, NOW + MIN);
      expect(mails.map((m) => [m.to, m.login])).toEqual([[address("sam"), login]]);
    });
  }

  test("with no signing secret set, a post goes unsigned and its row says so", async () => {
    const root = scratch();
    const { svc, posts } = serviceOver(root);
    await runNotificationsTick(svc.ports, svc.state, NOW);
    expect(posts).toHaveLength(1);
    expect(Object.keys(posts[0]?.headers ?? {})).not.toContain("webhook-signature");
    const row = svc.sinkRows(manager).find((r) => r.sink === "webhook");
    expect(row).toMatchObject({ available: true, reason: null });
    expect(row?.note).toContain("unsigned");
  });
});

describe("a member who was removed", () => {
  const kept = { v: 1 as const, updatedAt: new Date(NOW).toISOString(), mutedGroups: ["ops"] };

  test("their preferences are deleted by the next tick, and nobody else's", async () => {
    const root = scratch();
    const { owner, access, members, remove } = await claimed(root, ["Gone", "Stays"]);
    const [gone, stays] = [members["Gone"] as string, members["Stays"] as string];
    const minted = await access.mintServiceToken(
      { principal: owner },
      { service: "bot", permissions: ["h.read"], harnesses: [HRN] },
    );
    if (!minted.ok) throw new Error(minted.reason);
    const stranger = mintId("prn");
    for (const id of [gone, stays, minted.result.principal, stranger, "owner"]) {
      expect(writeMemberRecord(root, id, kept).ok).toBe(true);
    }
    const { svc } = serviceOver(root);
    await remove(gone);
    // Reading, a preview included, deletes nothing.
    await svc.digest({ member: stays, owner: false, manages: false });
    svc.recordCount();
    expect(membersIn(root)).toHaveLength(5);
    await runNotificationsTick(svc.ports, svc.state, NOW);
    expect(membersIn(root)).toEqual([`${stays}.json`, `${stranger}.json`, "owner.json"].sort());
  });

  test("a tick deletes a bounded number, and none while the records are absent or unreadable", async () => {
    const root = scratch();
    await claimed(root);
    const real = loadAccessSnapshot(root);
    if (real.state !== "present") throw new Error("no access records");
    const first = real.snapshot.principals[0];
    if (first === undefined) throw new Error("no owner");
    const ids = Array.from({ length: FORGOTTEN_PER_TICK + 1 }, () => mintId("prn"));
    const present: AccessSnapshotRead = {
      ...real,
      snapshot: {
        ...real.snapshot,
        principals: [
          ...real.snapshot.principals,
          ...ids.map((id) => ({ ...first, id, state: "removed" as const })),
        ],
      },
    };
    for (const id of ids) expect(writeMemberRecord(root, id, kept).ok).toBe(true);
    let read: AccessSnapshotRead = { state: "absent" };
    const { svc } = serviceOver(root, { access: () => read, signals: () => [] });
    const left = async (): Promise<number> => {
      await runNotificationsTick(svc.ports, svc.state, NOW);
      return membersIn(root).length;
    };
    expect(await left()).toBe(ids.length);
    read = { state: "unreadable", reason: "damaged" } as AccessSnapshotRead;
    expect(await left()).toBe(ids.length);
    read = present;
    expect(await left()).toBe(1);
    expect(await left()).toBe(0);
  });

  test("a link at their file's name goes, its target stays, and a folder outside Home is left", async () => {
    const root = scratch();
    const { members, remove } = await claimed(root, ["Gone"]);
    const gone = members["Gone"] as string;
    await remove(gone);
    const outside = scratch();
    const target = join(outside, "target.json");
    writeFileSync(target, "{}");
    mkdirSync(join(root, "notifications", "members"), { recursive: true });
    symlinkSync(target, join(root, "notifications", "members", `${gone}.json`));
    const { svc } = serviceOver(root, { signals: () => [] });
    await runNotificationsTick(svc.ports, svc.state, NOW);
    expect(membersIn(root)).toEqual([]);
    expect(existsSync(target)).toBe(true);

    rmSync(join(root, "notifications", "members"), { recursive: true });
    writeFileSync(join(outside, `${gone}.json`), "{}");
    symlinkSync(outside, join(root, "notifications", "members"));
    await runNotificationsTick(svc.ports, svc.state, NOW + MIN);
    expect(readdirSync(outside).sort()).toEqual([`${gone}.json`, "target.json"].sort());
  });

  test("nothing more is kept for them or sent to them", async () => {
    const root = scratch();
    const { members, remove } = await claimed(root, ["Gone", "Stays"]);
    const personOf = (name: string): NotifiedPerson => ({
      member: members[name] as string,
      owner: false,
      manages: false,
    });
    const { svc, mails } = serviceOver(root, { signals: () => [] });
    const gone = personOf("Gone");
    expect(svc.writeMine(gone, { sinks: { email: address("gone") } }).ok).toBe(true);
    // A code is on its way when they are removed.
    expect(await svc.sendTest(gone, "email")).toMatchObject({ state: "sent" });
    const label = mails[0]?.message ?? "";
    const code = /\b(\d{6})\b/.exec(label)?.[1] ?? "";
    expect(code).toMatch(/^\d{6}$/);
    await remove(gone.member);
    await runNotificationsTick(svc.ports, svc.state, NOW);
    expect(membersIn(root)).toEqual([]);

    const refused = { ok: false, status: 403, reason: NOT_A_PERSON };
    const wrong = code === "000000" ? "000001" : "000000";
    for (const patch of [
      { emailCode: code },
      { emailCode: wrong },
      { sinks: { email: address("again") } },
    ]) {
      expect(svc.writeMine(gone, patch)).toEqual(refused);
    }
    expect(svc.clear(gone)).toEqual(refused);
    for (const sink of ["email", "in-app"] as const) {
      expect(await svc.sendTest(gone, sink)).toEqual({ state: "unavailable", error: NOT_A_PERSON });
    }
    expect(mails).toHaveLength(1);
    expect(membersIn(root)).toEqual([]);
    expect(readMemberRecord(root, gone.member).state).toBe("absent");
    expect(svc.writeMine(personOf("Stays"), { mutedGroups: ["ops"] }).ok).toBe(true);
  });

  test("a record a code asked for just before the removal is not written after it", async () => {
    const root = scratch();
    const { members, remove } = await claimed(root, ["Gone"]);
    const gone = { member: members["Gone"] as string, owner: false, manages: false };
    const { svc, mails } = serviceOver(root, { signals: () => [] });
    expect(svc.writeMine(gone, { sinks: { email: address("gone") } }).ok).toBe(true);
    await remove(gone.member);
    // Their file is still there: no tick ran. The person was worked out before the removal.
    expect(membersIn(root)).toHaveLength(1);
    expect(await svc.sendTest(gone, "email")).toEqual({
      state: "unavailable",
      error: NOT_A_PERSON,
    });
    expect(svc.recordOf(gone)?.emailCheck).toBeUndefined();
    expect(mails).toEqual([]);
  });
});

describe("while Home's access records cannot answer", () => {
  test("nothing is kept for or sent to a person they would have to name", async () => {
    const root = scratch();
    const { members, remove } = await claimed(root, ["Gone"]);
    const gone = members["Gone"] as string;
    let read: AccessSnapshotRead = loadAccessSnapshot(root);
    const { svc, mails } = serviceOver(root, { access: () => read, signals: () => [] });
    const member: NotifiedPerson = { member: gone, owner: false, manages: false };
    const waiting = { sinks: { email: address("gone") } };
    expect(svc.writeMine(member, waiting).ok).toBe(true);
    await remove(gone);
    rmSync(join(root, "notifications", "members"), { recursive: true });
    for (const state of ["unreadable", "absent"] as const) {
      read = { state, reason: "damaged" } as AccessSnapshotRead;
      expect(svc.writeMine(member, waiting)).toEqual({
        ok: false,
        status: 403,
        reason: NOT_A_PERSON,
      });
      for (const sink of ["email", "in-app"] as const) {
        expect(await svc.sendTest(member, sink)).toEqual({
          state: "unavailable",
          error: NOT_A_PERSON,
        });
      }
      expect([membersIn(root), claimsOf(root), mails]).toEqual([[], [], []]);
    }
    // Home's own key acts as its owner, whatever the records say; someone who does not, may not.
    read = { state: "unreadable", reason: "damaged" } as AccessSnapshotRead;
    const key: NotifiedPerson = { member: "owner", owner: true, manages: true };
    expect(svc.writeMine({ ...key, owner: false }, { mutedGroups: ["ops"] }).ok).toBe(false);
    expect(membersIn(root)).toEqual([]);
    expect(svc.writeMine(key, { mutedGroups: ["ops"] }).ok).toBe(true);
  });
});

describe("a Home that is stopping", () => {
  /** A webhook test on its way out, held until the test answers it. */
  async function heldTest(stopWaitMs: number) {
    const root = scratch();
    let answer: (answer: SendAnswer) => void = () => {};
    let asked = 0;
    const { svc } = serviceOver(root, {
      bounds: { stopWaitMs },
      senders: {
        webhook: () => {
          asked += 1;
          return new Promise((resolve) => {
            answer = resolve;
          });
        },
      },
    });
    const manager: NotifiedPerson = { member: "owner", owner: true, manages: true };
    const outcome = svc.sendTest(manager, "webhook");
    while (asked < 1) await nextTurn();
    return { root, svc, outcome, answer: () => answer({ ok: true }) };
  }

  test("waits for a test notice on its way out as for any other", async () => {
    const { root, svc, outcome, answer } = await heldTest(3_600_000);
    let ended = false;
    const stopped = svc.stopSending().then(() => {
      ended = true;
    });
    await nextTurn();
    expect(ended).toBe(false);
    answer();
    await stopped;
    expect(await outcome).toMatchObject({ state: "sent" });
    expect(homeLines(root)).toEqual([]);
    expect(claimsOf(root).filter((c) => c.startsWith("sent/"))).toHaveLength(1);
  });

  test("keeps no line or claim of a test notice it stopped waiting for", async () => {
    const { root, svc, outcome, answer } = await heldTest(0);
    await svc.stopSending();
    const claims = claimsOf(root);
    answer();
    expect(await outcome).toEqual({
      state: "unavailable",
      error: expect.stringContaining("stopping"),
    });
    await nextTurn();
    expect(claimsOf(root)).toEqual(claims);
    expect(claims.filter((c) => c.startsWith("sent/"))).toEqual([]);
    expect(readPage(notificationsLedger(root, "owner"), { limit: 10 }).items).toEqual([]);
  });

  test("waits a bounded time for the sends on their way out and starts none", async () => {
    const root = scratch();
    let answer: (answer: SendAnswer) => void = () => {};
    let asked = 0;
    const { svc } = serviceOver(root, {
      bounds: { budgetMs: 0, stopWaitMs: 0 },
      senders: {
        webhook: () => {
          asked += 1;
          return new Promise((resolve) => {
            answer = resolve;
          });
        },
      },
    });
    await runNotificationsTick(svc.ports, svc.state, NOW);
    expect(asked).toBe(1);
    await svc.stopSending();
    const claims = claimsOf(root);
    answer({ ok: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(homeLines(root)).toEqual([]);
    expect(claimsOf(root)).toEqual(claims);
    const manager: NotifiedPerson = { member: "owner", owner: true, manages: true };
    expect(await svc.sendTest(manager, "webhook")).toMatchObject({ state: "unavailable" });
    expect(asked).toBe(1);

    // The next start, over the same root, makes the second attempt.
    const next = serviceOver(root);
    await runNotificationsTick(next.svc.ports, next.svc.state, NOW + MIN);
    expect(next.posts).toHaveLength(1);
    expect(homeLines(root)).toMatchObject([{ outcome: "sent", attempt: 2 }]);
  });
});
