/**
 * Home's rules for the assistant, over records: turning one on and off, what it reads as, and
 * the uses it allows a member in a day.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type CommandReceipt,
  type DelegationRuleRow,
  mintId,
  mintRunId,
} from "@crewhaus/control-contract";
import {
  _setRollBytesForTest,
  append,
  controlPaths,
  delegationLogLedger,
  delegationsLedger,
  publishClaim,
  readDelegationLog,
  readDelegations,
  runsLedger,
  segmentRel,
} from "@crewhaus/control-records";
import { createJobQueue, createMemoryJobStore } from "@crewhaus/harness-supervisor";
import { currentLocalIdentity } from "./actor";
import {
  ASSISTANT_CEILING_DIGEST,
  type AssistantHarnessOf,
  type AssistantRules,
  createAssistantRules,
} from "./assistant-rules";
import { type SubmitterCheck, createCommands } from "./commands";
import type { ControlCore } from "./context";
import type { DelegationRefusal } from "./delegations";
import type { DelegationAuditRecord } from "./executor";
import { commandsLedgerOf, workspaceCommandsLedger } from "./ledgers";
import { expireQueuedRuns } from "./recovery";
import { runAdapterFor, runRowOf } from "./runs";
import {
  type AccessHome,
  ACCESS_HRN as HRN,
  IDENTITY,
  NOW,
  accessHome,
  addMember,
  deferred,
  ok,
  plantProjection,
  plantReceipt,
  removeMember,
  removeTempDirs,
  rig,
  rowsOf,
  tempDir,
  treeBytes,
} from "./test-helpers";

afterAll(removeTempDirs);

const OTHER = "hrn_fedcba9876543210";
const DAY = 86_400_000;
const PLAN = "a".repeat(64);
const everything = { mayRead: () => true };
const terms = (over: Record<string, unknown> = {}, days?: number) => ({
  ...(days !== undefined ? { days } : {}),
  scope: { operations: ["controls.pause", "runs.cancel"], harnesses: [HRN], ...over },
});
const names: Readonly<Record<string, string>> = { [HRN]: "support", [OTHER]: "billing" };
const harnessOf =
  (dir: string): AssistantHarnessOf =>
  (id) =>
    names[id] === undefined ? undefined : { dir, id, name: names[id] };

type Bench = {
  readonly h: AccessHome;
  readonly root: string;
  readonly rules: AssistantRules;
  enable(
    over?: Partial<Parameters<AssistantRules["enable"]>[0]>,
  ): ReturnType<AssistantRules["enable"]>;
};

/** Home with its access records, and the rules over them. */
async function bench(options: Parameters<typeof accessHome>[0] = {}): Promise<Bench> {
  const h = await accessHome(options);
  const rules = h.r.service.assistantRules;
  const of = harnessOf(h.harness.dir);
  return {
    h,
    root: h.r.hangarRoot,
    rules,
    async enable(over = {}) {
      const asked = over.terms ?? terms();
      // The first preview of a Home has no key to make a digest with: turning it on makes one.
      const first = await rules.preview({ terms: asked, harnessOf: of });
      const digest = first.ok ? (first.page.consequencesDigest ?? "0".repeat(64)) : "0".repeat(64);
      const send = (consequencesDigest: string) =>
        rules.enable({
          terms: asked,
          consequencesDigest,
          confirm: "Home",
          harnessOf: of,
          owner: h.owner,
          cmd: mintId("cmd"),
          ...over,
        });
      const answer = await send(digest);
      return !answer.ok &&
        answer.page?.consequencesDigest !== undefined &&
        over.consequencesDigest === undefined
        ? send(answer.page.consequencesDigest)
        : answer;
    },
  };
}

const viewOf = (answer: Awaited<ReturnType<AssistantRules["enable"]>>) => {
  if (!answer.ok) throw new Error(`${answer.code}: ${answer.reason}`);
  return answer.view;
};
const why = (answer: { readonly ok: boolean }): string => {
  if (answer.ok) return "ok";
  const refused = answer as DelegationRefusal;
  return `${refused.code}: ${refused.reason}`;
};
const revoke = (b: Bench, rule: string, over = {}) =>
  b.rules.revoke({ rule, by: b.h.owner, cmd: mintId("cmd"), ...over });
const rulesOf = (root: string): readonly DelegationRuleRow[] => {
  const read = readDelegations(root, "workspace");
  return read.state === "present" ? read.rows : [];
};

describe("turning a rule on", () => {
  test("from the page as it is now, with Home typed: on record under its receipt", async () => {
    const b = await bench();
    const cmd = mintId("cmd");
    const view = viewOf(await b.enable({ cmd, terms: terms({ daily: 3 }, 7) }));
    expect(view).toEqual({
      id: view.id,
      action: "assistant",
      state: "active",
      revision: 1,
      label: "Carries out the actions you confirm",
      endsAt: new Date(NOW + 7 * DAY).toISOString(),
      uses: 0,
    });
    const [row] = rulesOf(b.root);
    expect(row).toMatchObject({
      id: view.id,
      state: "enabled",
      scope: { harnesses: [HRN] },
      terms: terms({ daily: 3 }, 7),
      ceilingDigest: ASSISTANT_CEILING_DIGEST,
      policyRevision: ASSISTANT_CEILING_DIGEST,
      owner: b.h.owner,
      by: b.h.owner,
      cmd,
    });
    // On Home's records, and on none of the harness's.
    expect(readDelegations(b.h.harness.dir).state).toBe("absent");
    expect(await b.rules.activeFor(HRN)).toEqual({
      rule: view.id,
      revision: 1,
      operations: ["controls.pause", "runs.cancel"],
      daily: 3,
    });
    expect(await b.rules.activeFor(OTHER)).toBeUndefined();
  });

  test("a preview writes nothing, and says what the rule means", async () => {
    const b = await bench();
    const before = treeBytes(b.root);
    const answer = await b.rules.preview({ terms: terms(), harnessOf: harnessOf(b.h.harness.dir) });
    expect(treeBytes(b.root)).toEqual(before);
    if (!answer.ok) throw new Error(answer.reason);
    expect(answer.page.confirmName).toBe("Home");
    expect(answer.page.text).toContain("Only on these harnesses: support.");
    expect(answer.page.text).toContain("At most 20 actions a day (UTC) for each member.");
    expect(answer.page.verb).toBe("crewhaus api home.delegations.enable --body-file rule.json");
    expect([answer.page.consequencesDigest, answer.page.note]).toEqual([
      undefined,
      "Turning it on sets up Home's key first.",
    ]);
  });

  test("an old page answers the new one; another name, a service or the system turns nothing on", async () => {
    const b = await bench();
    const stale = await b.enable({ consequencesDigest: "f".repeat(64) });
    expect(why(stale)).toContain("precondition-failed");
    expect((stale as DelegationRefusal).page?.consequencesDigest).toMatch(/^[0-9a-f]{64}$/);
    for (const confirm of ["home", "support", ""]) {
      expect(why(await b.enable({ confirm }))).toBe("invalid: Type Home to confirm.");
    }
    const service = ok(
      await b.h.access.mintServiceToken(
        { principal: b.h.owner },
        { service: "portal", permissions: ["h.run.submit"], harnesses: [HRN] },
      ),
    ) as { readonly principal: string };
    for (const owner of [service.principal, "sys:executor", "sys:scheduler", "not an actor"]) {
      expect(why(await b.enable({ owner }))).toContain("forbidden");
    }
    const member = await addMember(b.h, "Ada", "maintainer", "home");
    expect(why(await b.enable({ owner: member.principal }))).toContain("forbidden");
    expect(rulesOf(b.root)).toEqual([]);
  });

  test("terms a rule can't have, and a harness Home doesn't have, are refused both times", async () => {
    const b = await bench();
    for (const wrong of [
      undefined,
      {},
      { scope: { harnesses: [HRN] } },
      { scope: { operations: ["controls.pause"] } },
      { ...terms(), maxUses: 2 },
      terms({}, 91),
      terms({ operations: ["attention.resolve"] }),
      terms({ daily: 0 }),
      terms({ harnesses: ["hrn_00000000000000ff"] }),
    ]) {
      const asked = { terms: wrong as never, harnessOf: harnessOf(b.h.harness.dir) };
      const page = await b.rules.preview(asked);
      const on = await b.rules.enable({
        ...asked,
        consequencesDigest: PLAN,
        confirm: "Home",
        owner: b.h.owner,
        cmd: mintId("cmd"),
      });
      expect([why(page), why(on)].map((said) => said.startsWith("invalid: "))).toEqual([
        true,
        true,
      ]);
    }
    expect(rulesOf(b.root)).toEqual([]);
    // The one in the way is named.
    const missing = terms({ harnesses: [HRN, "hrn_00000000000000ff"] });
    const named = (over: Partial<ReturnType<AssistantHarnessOf>>) =>
      b.rules.preview({
        terms: missing,
        harnessOf: (id) =>
          harnessOf(b.h.harness.dir)(id) ?? (over.name === undefined ? undefined : { id, ...over }),
      });
    expect(why(await named({}))).toBe(
      "invalid: Home has no harness by the id hrn_00000000000000ff.",
    );
    expect(why(await named({ name: "lost" }))).toBe(
      "invalid: lost is archived or its folder can't be found, so a rule can't cover it.",
    );
  });

  test("a harness has one rule at most: two at once make one, and the next waits for its end", async () => {
    const b = await bench();
    const both = await Promise.all([b.enable(), b.enable({ terms: terms({ daily: 1 }) })]);
    expect(both.map((answer) => answer.ok).sort()).toEqual([false, true]);
    expect(both.map(why).find((said) => said !== "ok")).toContain(
      "A rule already covers support. Turn that rule off first",
    );
    expect(rulesOf(b.root)).toHaveLength(1);
    // Another harness is another rule's; one that names both is refused.
    viewOf(await b.enable({ terms: terms({ harnesses: [OTHER] }) }));
    const pair = terms({ harnesses: [OTHER, HRN] });
    expect(why(await b.enable({ terms: pair }))).toContain("conflict");
    // Said before the page is read as well, by the names of those that are in the way.
    const of = harnessOf(b.h.harness.dir);
    expect(why(await b.rules.preview({ terms: pair, harnessOf: of }))).toBe(
      "conflict: A rule already covers billing, support. Turn that rule off first, or leave them out.",
    );
    const first = rulesOf(b.root).find(
      (row) => row.terms.scope?.["harnesses"]?.[0 as never] === HRN,
    );
    viewOf(await revoke(b, first?.id as string));
    viewOf(await b.enable());
  });
});

describe("what a rule reads as", () => {
  test("it ends by the clock, and nothing is written for it", async () => {
    const b = await bench();
    const { id } = viewOf(await b.enable({ terms: terms({}, 90) }));
    b.h.r.clock.now = NOW + 90 * DAY - 1;
    expect(await b.rules.activeFor(HRN)).toBeDefined();
    const before = treeBytes(b.root);
    b.h.r.clock.now = NOW + 90 * DAY;
    expect(await b.rules.activeFor(HRN)).toBeUndefined();
    expect((await b.rules.list(everything)).items.map((r) => [r.id, r.state])).toEqual([
      [id, "expired"],
    ]);
    expect(treeBytes(b.root)).toEqual(before);
    expect(why(await revoke(b, id))).toContain("already ended");
    // Its harness is free again.
    viewOf(await b.enable());
  });

  test("turned off, the very next read allows nothing", async () => {
    const b = await bench();
    const { id } = viewOf(await b.enable());
    expect(why(await revoke(b, id, { expect: 2 }))).toContain("has changed since");
    expect(why(await revoke(b, id, { by: "sys:executor" }))).toContain("forbidden");
    expect(await b.rules.activeFor(HRN)).toBeDefined();
    const cmd = mintId("cmd");
    expect(viewOf(await revoke(b, id, { expect: 1, cmd })).state).toBe("revoked");
    expect(await b.rules.activeFor(HRN)).toBeUndefined();
    expect(rulesOf(b.root)).toMatchObject([{ state: "revoked", by: b.h.owner, cmd }]);
    expect(why(await revoke(b, id))).toContain("already ended");
    expect(why(await revoke(b, mintId("rule")))).toContain("not-found");
  });

  test("an owner who no longer manages Home's settings suspends it, for as long as that lasts", async () => {
    const b = await bench();
    const second = await addMember(b.h, "Bo", "owner", "home");
    const { id } = viewOf(await b.enable({ owner: second.principal }));
    expect(await b.rules.activeFor(HRN)).toBeDefined();
    const before = rowCount(b.root);
    await removeMember(b.h, second.principal);
    expect(await b.rules.activeFor(HRN)).toBeUndefined();
    const { items } = await b.rules.list(everything);
    expect(items).toMatchObject([
      { id, state: "suspended", suspendedReason: "owner-authority-changed" },
    ]);
    expect(rowCount(b.root)).toBe(before);
    // A suspension can lift, so the harness stays this rule's until it is turned off.
    expect(why(await b.enable())).toContain("Turn that rule off first");
    viewOf(await revoke(b, id));
    viewOf(await b.enable());
  });

  test("where who holds what can't be told, it allows nothing, and is not called suspended", async () => {
    const b = await bench();
    const second = await addMember(b.h, "Bo", "owner", "home");
    viewOf(await b.enable({ owner: second.principal }));
    const blind = createAssistantRules({
      hangarRoot: b.root,
      identity: IDENTITY,
      now: () => NOW,
      authorizeActor: () => undefined,
      harnessDirOf: () => undefined,
    });
    expect(await blind.activeFor(HRN)).toBeUndefined();
    expect((await blind.list(everything)).items.map((r) => r.state)).toEqual(["active"]);
  });

  test("a rule turned on under another list of operations allows nothing", async () => {
    const b = await bench();
    const { id } = viewOf(await b.enable());
    editRule(b.root, (row) => ({ ...row, ceilingDigest: `sha256:${"1".repeat(64)}` }));
    expect(await b.rules.activeFor(HRN)).toBeUndefined();
    expect((await b.rules.list(everything)).items).toMatchObject([
      { id, state: "suspended", suspendedReason: "ceiling-changed" },
    ]);
  });

  test("a line that can't be read, or the file, allows nothing and turns nothing on", async () => {
    for (const spoil of ["torn", "folder"] as const) {
      const b = await bench();
      viewOf(await b.enable({ terms: terms({ harnesses: [OTHER] }) }));
      viewOf(await b.enable());
      const file = join(b.root, "control", "delegations.jsonl");
      if (spoil === "torn") writeFileSync(file, `${readFileSync(file, "utf8")}{"v":1,"id":\n`);
      else {
        renameSync(file, `${file}.kept`);
        mkdirSync(file);
      }
      expect(await b.rules.activeFor(HRN)).toBeUndefined();
      const { unreadable } = await b.rules.list(everything);
      expect([spoil, unreadable.length]).toEqual([spoil, 1]);
      expect(unreadable[0]).toContain("cannot be read");
      expect(why(await b.enable({ terms: terms({ harnesses: [HRN] }) }))).toContain("unavailable");
    }
  });

  test("a Home with no sign-in: this computer's own user holds it, and another one does not", async () => {
    const r = rig();
    const by = async (kind: string) => {
      const sent = await r.service.commands.submit(
        { kind, ledger: "workspace", via: "home" },
        async (receipt) => ({ settle: { state: "succeeded" }, value: receipt.actor }),
      );
      if (!sent.ok || sent.replayed) throw new Error("refused");
      return sent.value as string;
    };
    const owner = await by("home.delegations.enable");
    expect(owner).toStartWith("local:#");
    const of = harnessOf(r.harness);
    const page = await r.service.assistantRules.preview({ terms: terms(), harnessOf: of });
    if (!page.ok) throw new Error(page.reason);
    viewOf(
      await r.service.assistantRules.enable({
        terms: terms(),
        consequencesDigest: page.page.consequencesDigest as string,
        confirm: "Home",
        harnessOf: of,
        owner,
        cmd: mintId("cmd"),
      }),
    );
    expect(await r.service.assistantRules.activeFor(HRN)).toBeDefined();
    const another = createAssistantRules({
      hangarRoot: r.hangarRoot,
      identity: { ...currentLocalIdentity(), username: "somebody-else" },
      now: () => NOW,
      harnessDirOf: () => undefined,
    });
    expect(await another.activeFor(HRN)).toBeUndefined();
  });

  test("a reader sees the harnesses they may read, and the lines about those", async () => {
    const b = await bench();
    const { id } = viewOf(await b.enable({ terms: terms({ harnesses: [HRN, OTHER] }) }));
    for (const harness of [HRN, OTHER]) {
      await b.rules.settle({ ...use(id, b.h.owner, harness), cmd: mintId("cmd"), ended: "acted" });
    }
    const all = await b.rules.get(id, everything);
    if (!all.ok) throw new Error(all.reason);
    expect(all.detail).toMatchObject({
      partial: false,
      terms: { scope: { harnesses: [HRN, OTHER] } },
    });
    expect(all.detail.log).toHaveLength(2);
    expect(all.detail.rule.uses).toBe(2);
    const some = await b.rules.get(id, { mayRead: (h) => h === HRN });
    if (!some.ok) throw new Error(some.reason);
    expect(some.detail).toMatchObject({ partial: true, terms: { scope: { harnesses: [HRN] } } });
    expect(some.detail.log).toEqual(all.detail.log.slice(0, 1));
    expect(some.detail.rule.lastAction?.cmd).toBe(all.detail.log[0]?.cmd as string);
    expect(JSON.stringify(some.detail)).not.toContain(OTHER);
    expect(JSON.stringify(all.detail)).not.toContain(b.h.owner);
  });
});

const use = (rule: string, member: string, harness = HRN) => ({
  rule,
  revision: 1,
  member,
  subject: { ref: `home/harness/${harness}`, revision: PLAN },
});

describe("a member's uses in a day", () => {
  const claim = (
    b: Bench,
    rule: string,
    over: Partial<Parameters<AssistantRules["claim"]>[0]> = {},
  ) => b.rules.claim({ ...use(rule, b.h.owner), count: 1, daily: 3, cmd: mintId("cmd"), ...over });

  test("all of a plan or none of it, over every rule, whatever came of each", async () => {
    const b = await bench();
    const { id } = viewOf(await b.enable());
    expect(b.rules.usedToday(b.h.owner)).toBe(0);
    expect(await claim(b, id, { count: 2 })).toEqual({ ok: true });
    await b.rules.settle({ ...use(id, b.h.owner), ended: "effect-failed" });
    expect(b.rules.usedToday(b.h.owner)).toBe(2);
    expect(await claim(b, id, { count: 2 })).toEqual({ ok: false, why: "limit" });
    // Another rule's uses count the same day, and none was taken by the plan that was refused.
    expect(await claim(b, mintId("rule"))).toEqual({ ok: true });
    expect(await claim(b, id)).toEqual({ ok: false, why: "limit" });
    expect(b.rules.usedToday(b.h.owner)).toBe(3);
    // Another member's are theirs, and the next day (UTC) starts again.
    expect(await claim(b, id, { member: mintId("prn") })).toEqual({ ok: true });
    b.h.r.clock.now = Date.parse("2026-11-11T23:59:59.999Z");
    expect(await claim(b, id)).toEqual({ ok: false, why: "limit" });
    b.h.r.clock.now += 1;
    expect(b.rules.usedToday(b.h.owner)).toBe(0);
    expect(await claim(b, id, { count: 3 })).toEqual({ ok: true });
  });

  test("two plans at once under a limit of one: one runs", async () => {
    const b = await bench();
    const { id } = viewOf(await b.enable());
    const both = await Promise.all([claim(b, id, { daily: 1 }), claim(b, id, { daily: 1 })]);
    expect(both.map((one) => one.ok).sort()).toEqual([false, true]);
  });

  test("lines that can't be opened may hold uses: nothing is taken and nothing is offered", async () => {
    const b = await bench();
    const { id } = viewOf(await b.enable());
    expect(await claim(b, id)).toEqual({ ok: true });
    const segment = join(b.root, segmentRel(delegationLogLedger(b.root, "workspace").records, 1));
    renameSync(segment, `${segment}.kept`);
    mkdirSync(segment);
    expect(b.rules.usedToday(b.h.owner)).toBeUndefined();
    expect(await claim(b, id)).toEqual({ ok: false, why: "unavailable" });
    // A reader is told: no use that is counted says that there was none.
    const { items, unreadable } = await b.rules.list(everything);
    expect(items).toMatchObject([{ id, state: "active" }]);
    expect(unreadable).toEqual([
      "Part of what the assistant's rules did cannot be read, so it carries nothing out until it can.",
    ]);
    const one = await b.rules.get(id, everything);
    expect(one.ok && one.detail.unread).toBe(true);
  });

  test("one person is one member on every harness, whatever a harness's own file says", async () => {
    const b = await bench();
    const { id } = viewOf(await b.enable({ terms: terms({ harnesses: [HRN, OTHER], daily: 1 }) }));
    // The harness's own list names another Home; Home's own user is still its owner.
    plantProjection(b.h.harness.dir, b.h.owner, [], { accessRoot: "/another/home" });
    const self = b.rules.memberOf(undefined) as string;
    expect(self).toBe(b.h.owner);
    expect(await claim(b, id, { ...use(id, self), daily: 1 })).toEqual({ ok: true });
    expect(await claim(b, id, { ...use(id, self, OTHER), daily: 1 })).toEqual({
      ok: false,
      why: "limit",
    });
  });

  test("so does an older part of the log that can't be, beside a newer one that can", async () => {
    _setRollBytesForTest(400);
    try {
      const b = await bench();
      const { id } = viewOf(await b.enable());
      for (let i = 0; i < 4; i += 1) expect(await claim(b, id, { daily: 9 })).toEqual({ ok: true });
      const { records } = delegationLogLedger(b.root, "workspace");
      expect(existsSync(join(b.root, segmentRel(records, 2)))).toBe(true);
      const first = join(b.root, segmentRel(records, 1));
      renameSync(first, `${first}.kept`);
      mkdirSync(first);
      expect(b.rules.usedToday(b.h.owner)).toBeUndefined();
      expect(await claim(b, id, { daily: 9 })).toEqual({ ok: false, why: "unavailable" });
    } finally {
      _setRollBytesForTest(undefined);
    }
  });

  test("a rule's uses are what was carried out, each under its own receipt", async () => {
    const b = await bench();
    const { id } = viewOf(await b.enable());
    const cmd = mintId("cmd");
    await claim(b, id, { count: 2 });
    await b.rules.settle({ ...use(id, b.h.owner), cmd, ended: "acted" });
    await b.rules.settle({ ...use(id, b.h.owner), ended: "rule-revoked" });
    const read = readDelegationLog(b.root, { scope: "workspace" });
    expect(
      read.state === "present" ? read.lines.map((l) => [l.event, l.cmd === cmd, l.reason]) : [],
    ).toEqual([
      ["planned", false, undefined],
      ["planned", false, undefined],
      ["acted", true, undefined],
      ["refused", false, "rule-revoked"],
    ]);
    expect((await b.rules.list(everything)).items).toMatchObject([
      { uses: 1, lastAction: { cmd } },
    ]);
    // The harness's own application lines hold none of it.
    expect(existsSync(controlPaths(b.h.harness.dir).delegationLogDir)).toBe(false);
  });
});

describe("an interrupted change is settled from Home's records", () => {
  const plant = (root: string, kind: string, id: string) =>
    plantReceipt(workspaceCommandsLedger(root), {
      id,
      kind,
      target: `home/cmd/${id}`,
      retry: {
        retryable: true,
        safety: kind.endsWith("enable") ? "reconcile-first" : "idempotent",
      },
    });
  const stateOf = (root: string, id: string) =>
    rowsOf(workspaceCommandsLedger(root))
      .filter((row) => row["id"] === id)
      .at(-1)?.["state"];

  test("turning on and turning off: done where a rule names the receipt, unknown where none does", async () => {
    const b = await bench();
    const [on, off, neverOn, neverOff] = [1, 2, 3, 4].map(() => mintId("cmd")) as [
      string,
      string,
      string,
      string,
    ];
    const { id } = viewOf(await b.enable({ cmd: on }));
    viewOf(await revoke(b, id, { cmd: off }));
    plant(b.root, "home.delegations.enable", on);
    plant(b.root, "home.delegations.enable", neverOn);
    plant(b.root, "home.delegations.revoke", off);
    plant(b.root, "home.delegations.revoke", neverOff);
    const act = mintId("cmd");
    plant(b.root, "assistant.act", act);
    await b.h.r.service.commands.recover("all");
    expect([on, off, neverOn, neverOff, act].map((cmd) => stateOf(b.root, cmd))).toEqual([
      "succeeded",
      "succeeded",
      "unknown",
      "unknown",
      // A plan that was interrupted is never run again.
      "unknown",
    ]);
    // What is left unknown stays so until its rule is there to see.
    expect(await b.h.r.service.commands.reconcile("all")).toMatchObject({ succeeded: 0 });
    expect(rulesOf(b.root)).toHaveLength(1);
  });

  test("a stop that is claimed stands, also while its line can't be written", async () => {
    const b = await bench();
    const { id } = viewOf(await b.enable());
    const [current] = rulesOf(b.root);
    const claimed = publishClaim(delegationsLedger(b.root, "workspace"), `gen/${id}/2`, {
      ...current,
      at: new Date(NOW).toISOString(),
      state: "revoked",
      by: b.h.owner,
      cmd: mintId("cmd"),
      gen: 2,
    } as never);
    expect(claimed.ok).toBe(true);
    expect(await b.rules.activeFor(HRN)).toBeUndefined();
    expect((await b.rules.list(everything)).items).toMatchObject([{ id, state: "revoked" }]);
  });
});

/** A run of the checks, queued behind another job, under a rule or by hand. */
async function queued(b: Bench, authority?: { rule: string; revision: number }) {
  const { jobs, commands } = b.h.r.service;
  const started: string[] = [];
  const ends: (() => void)[] = [];
  const queue = createJobQueue({
    store: jobs.wrapStore(createMemoryJobStore()),
    run: jobs.wrapRun((job) => {
      started.push(job.jobId);
      return new Promise((resolve) => ends.push(() => resolve({ exitCode: 0 })));
    }),
    concurrency: 1,
  });
  const { dir } = b.h.harness;
  const first = queue.submit({ harnessDir: dir, kind: "eval", argv: ["eval"] });
  const sent = await commands.submit(
    {
      kind: "quality.evals.run",
      target: `home/harness/${HRN}`,
      ledger: { harness: dir },
      via: "home",
      actor: b.h.owner,
      ...(authority !== undefined
        ? { authority: { kind: "assistant-rule" as const, ...authority } }
        : {}),
    },
    async (receipt) => ({
      value: queue.submit({
        harnessDir: dir,
        kind: "quality-eval",
        argv: ["eval"],
        commandId: receipt.id,
        by: receipt.actor,
      }),
    }),
  );
  if (!sent.ok || sent.replayed || sent.value === undefined) throw new Error("not queued");
  const { receipt, value: job } = sent;
  return {
    /** Let the job in front end, and answer whether this one started. */
    async turn(): Promise<boolean> {
      ends.shift()?.();
      for (let step = 0; step < 6; step += 1) {
        await Bun.sleep(0);
        await jobs.idle();
      }
      expect(started[0]).toBe(first.jobId);
      const ran = started.includes(job.jobId);
      for (const end of ends.splice(0)) end();
      await queue.idle();
      await jobs.idle();
      return ran;
    },
    receipt: () => b.h.r.service.commands.get({ harness: dir }, receipt.id),
  };
}

describe("a command a member confirmed", () => {
  const receiptOf = (h: AccessHome, id: string) =>
    h.r.service.commands.get({ harness: h.harness.dir }, id);

  for (const off of [true, false]) {
    test(`interrupted, it is never run again, with its rule ${off ? "turned off" : "still on"}`, async () => {
      const b = await bench();
      const { id } = viewOf(
        await b.enable({
          terms: terms({ operations: ["controls.pause", "controls.resume", "controls.drain"] }),
        }),
      );
      const { dir } = b.h.harness;
      // Paused by hand the day before: what a command run again would change.
      b.h.r.clock.now = NOW - DAY;
      const paused = await b.h.r.service.commands.submit({
        kind: "controls.pause",
        target: `home/harness/${HRN}`,
        ledger: { harness: dir },
        via: "home",
        actor: b.h.owner,
      });
      expect(paused).toMatchObject({ ok: true, receipt: { state: "succeeded" } });
      b.h.r.clock.now = NOW;
      if (off) viewOf(await revoke(b, id));
      const operator = readFileSync(join(dir, controlPaths(dir).operatorFile), "utf8");
      const planted: string[] = [];
      for (const state of ["accepted", "running"] as const) {
        for (const kind of ["controls.pause", "controls.resume", "controls.drain"]) {
          const cmd = mintId("cmd");
          planted.push(cmd);
          plantReceipt(commandsLedgerOf(dir), {
            id: cmd,
            kind,
            state,
            actor: b.h.owner,
            authority: { kind: "assistant-rule", rule: id, revision: 1 },
          });
        }
      }
      const counts = await b.h.r.service.commands.recover("all");
      expect(counts).toMatchObject({ redispatched: 0, reconciled: 0, unknown: planted.length });
      for (const cmd of planted) {
        expect(receiptOf(b.h, cmd)).toMatchObject({
          state: "unknown",
          outcome: { message: expect.stringContaining("decision") },
        });
      }
      expect(readFileSync(join(dir, controlPaths(dir).operatorFile), "utf8")).toBe(operator);
      expect(b.h.r.supervisor.calls).toEqual([]);
    });
  }

  test("no caller of recovery's dispatch gets one run", async () => {
    const dir = tempDir();
    let ran = 0;
    const core = {
      now: () => NOW,
      warn: () => undefined,
      actorVerdict: () => "allowed",
      executors: new Map([["controls.pause", async () => ({ state: "succeeded", ran: ++ran })]]),
      unsupervised: new Set(["controls.pause"]),
      selfExecutor: () => ({ pid: 1, startedAt: new Date(NOW).toISOString() }),
      drainRequest: () => async () => undefined,
    };
    const { dispatch, get } = createCommands(core as unknown as ControlCore);
    const ledger = commandsLedgerOf(dir);
    for (const [authority, state] of [
      [{ kind: "assistant-rule", rule: mintId("rule"), revision: 1 }, "unknown"],
      [undefined, "succeeded"],
    ] as const) {
      const id = mintId("cmd");
      const kind = "controls.pause";
      plantReceipt(ledger, { id, kind, ...(authority !== undefined ? { authority } : {}) });
      const receipt = get(ledger, id) as CommandReceipt;
      expect((await dispatch(ledger, receipt, dir, { at: "recovery" })).state).toBe(state);
      expect(get(ledger, id)?.state).toBe(state);
    }
    expect(ran).toBe(1);
  });

  const checks = terms({ operations: ["quality.evals.run"] });

  test("queued as a job, it starts while its rule stands", async () => {
    const b = await bench();
    const { id } = viewOf(await b.enable({ terms: checks }));
    const job = await queued(b, { rule: id, revision: 1 });
    expect(await job.turn()).toBe(true);
    expect(job.receipt()?.state).toBe("succeeded");
  });

  test("a job whose rule ended meanwhile never starts, and no permission is said to be missing", async () => {
    const b = await bench();
    const { id } = viewOf(await b.enable({ terms: checks }));
    const job = await queued(b, { rule: id, revision: 1 });
    const byHand = await queued(b);
    viewOf(await revoke(b, id));
    // Another rule over the same harness is not the one it was confirmed under.
    viewOf(await b.enable({ terms: checks }));
    expect(await job.turn()).toBe(false);
    expect(job.receipt()).toMatchObject({ state: "rejected", outcome: { code: "forbidden" } });
    expect(job.receipt()?.outcome?.needs).toBeUndefined();
    expect(await byHand.turn()).toBe(true);
  });

  test("nor does one once the assistant may not act", async () => {
    let may = true;
    const b = await bench({ assistantMayAct: () => may });
    const { id } = viewOf(await b.enable({ terms: checks }));
    const job = await queued(b, { rule: id, revision: 1 });
    const byHand = await queued(b);
    may = false;
    expect(await job.turn()).toBe(false);
    expect(await byHand.turn()).toBe(true);
  });

  test("what a rule allows is its own operations, at its revision, on its harnesses", async () => {
    const b = await bench();
    const { id } = viewOf(await b.enable());
    const authority = { kind: "assistant-rule", rule: id, revision: 1 } as const;
    const asked = { authority, kind: "controls.pause", target: `home/harness/${HRN}` };
    const { allows } = b.rules;
    expect(allows(asked)).toBe(true);
    expect(allows({ ...asked, target: `${HRN}/run/run_x` })).toBe(true);
    expect(allows({ ...asked, kind: "assistant.act" })).toBe(true);
    for (const other of [
      { kind: "controls.resume" },
      { target: `home/harness/${OTHER}` },
      { target: "home/cmd/cmd_x" },
      { target: "" },
      { authority: { ...authority, revision: 2 } },
      { authority: { ...authority, rule: mintId("rule") } },
    ]) {
      expect([other, allows({ ...asked, ...other })]).toEqual([other, false]);
    }
    // One that names no rule for the assistant is not this one's to judge.
    expect(allows({ kind: "controls.stop", target: `home/harness/${HRN}` })).toBe(true);
  });
});

describe("a run that waits for a daemon, which asks nothing itself", () => {
  const retries = terms({ operations: ["runs.retry"] });
  const LOCAL = `local:#${"b".repeat(64)}`;

  /** A queued run and the receipt of the command that queued it, under a rule or by hand. */
  function waiting(b: Bench, rule?: string, by: string = b.h.owner, revision = 1): string {
    const [run, cmd] = [mintRunId(), mintId("cmd")];
    const { dir } = b.h.harness;
    plantReceipt(commandsLedgerOf(dir), {
      id: cmd,
      kind: "runs.retry",
      target: `${HRN}/run/${mintRunId()}`,
      actor: by,
      state: "succeeded",
      ...(rule !== undefined ? { authority: { kind: "assistant-rule", rule, revision } } : {}),
    });
    const at = new Date(NOW - 60_000).toISOString();
    const row = { id: run, state: "queued", at, trigger: { kind: "retry" }, by, cmd };
    expect(append(runsLedger(dir), row).ok).toBe(true);
    return run;
  }
  const why = new Map<string, unknown>();
  /** Home's pass, asking about the rules alone; `why` keeps what each run it ended says. */
  const pass = async (b: Bench): Promise<string[]> => {
    const { dir } = b.h.harness;
    const ended = await expireQueuedRuns(dir, b.h.r.clock.now, {
      ruledOut: (cmds) => b.rules.ruledOut({ id: HRN, dir }, cmds),
    });
    for (const run of ended) {
      const row = runRowOf(dir, run);
      expect(row).toMatchObject({ state: "cancelled", by: "sys:reconcile" });
      why.set(run, row?.["reason"]);
    }
    return ended.sort();
  };

  test("goes on while its rule stands, and ends once that is turned off, whoever asked for it", async () => {
    const b = await bench();
    const { id } = viewOf(await b.enable({ terms: retries }));
    // Home's own key stands for this computer's user, who is no principal.
    const under = [waiting(b, id), waiting(b, id, LOCAL)];
    const byHand = [waiting(b), waiting(b, undefined, LOCAL)];
    expect(await pass(b)).toEqual([]);
    viewOf(await revoke(b, id));
    // Another rule over the same harness is not the one it was confirmed under.
    viewOf(await b.enable({ terms: retries }));
    expect(await pass(b)).toEqual([...under].sort());
    for (const run of under) expect(why.get(run)).toBe("rule-ended");
    for (const run of byHand) expect(runRowOf(b.h.harness.dir, run)?.["state"]).toBe("queued");
    expect(await pass(b)).toEqual([]);
  });

  test("ends once the assistant may not act, and once the rule's owner may not either", async () => {
    let may = true;
    const b = await bench({ assistantMayAct: () => may });
    const second = await addMember(b.h, "Bo", "owner", "home");
    const { id } = viewOf(await b.enable({ terms: retries, owner: second.principal }));
    const first = waiting(b, id);
    expect(await pass(b)).toEqual([]);
    may = false;
    expect(await pass(b)).toEqual([first]);
    may = true;
    const next = waiting(b, id);
    expect(await pass(b)).toEqual([]);
    await removeMember(b.h, second.principal);
    expect(await pass(b)).toEqual([next]);
  });

  test("ends with the rule's own date, and another revision of the rule is not its rule", async () => {
    const b = await bench();
    const { id } = viewOf(await b.enable({ terms: terms({ operations: ["runs.retry"] }, 1) }));
    const run = waiting(b, id);
    const other = waiting(b, id, b.h.owner, 2);
    b.h.r.clock.now = NOW + DAY - 1;
    expect(await pass(b)).toEqual([other]);
    b.h.r.clock.now = NOW + DAY;
    expect(await pass(b)).toEqual([run]);
  });

  test("under a rule this Home never held it is another Home's to end", async () => {
    const b = await bench();
    const run = waiting(b, mintId("rule"));
    expect(await pass(b)).toEqual([]);
    const { id } = viewOf(await b.enable({ terms: retries }));
    expect(await pass(b)).toEqual([]);
    // Where a part of the rules can't be read, it can't be told that this one is not among them.
    const own = waiting(b, id);
    const file = join(b.root, "control", "delegations.jsonl");
    writeFileSync(file, `${readFileSync(file, "utf8")}{"torn\n`);
    expect(await pass(b)).toEqual([run, own].sort());
  });

  test("ends where its receipt can't be read, on a harness a rule covered and on no other", async () => {
    for (const covered of [HRN, OTHER]) {
      const b = await bench();
      const { id } = viewOf(
        await b.enable({ terms: terms({ operations: ["runs.retry"], harnesses: [covered] }) }),
      );
      viewOf(await revoke(b, id));
      const { dir } = b.h.harness;
      const { cmd: _none, ...row } = runRowOf(dir, waiting(b)) ?? { id: "" };
      const [lost, terminals] = [mintRunId(), mintRunId()];
      append(runsLedger(dir), { ...row, id: lost, cmd: mintId("cmd") });
      append(runsLedger(dir), { ...row, id: terminals });
      expect(await pass(b)).toEqual(covered === HRN ? [lost] : []);
      const file = join(dir, controlPaths(dir).controlDir, "commands", "000001.jsonl");
      renameSync(file, `${file}.away`);
      mkdirSync(file);
      // The one a readable receipt let wait; never one that no command queued.
      expect(await pass(b)).toEqual(covered === HRN ? [String(row.id)] : []);
      expect(runRowOf(dir, terminals)?.["state"]).toBe("queued");
      if (covered === HRN) expect(why.get(lost)).toBe("rule-unreadable");
    }
  });

  test("may wait until the rule's end or the access's, whichever comes first", async () => {
    const HOUR = 3_600_000;
    const b = await bench();
    const { id } = viewOf(await b.enable({ terms: terms({ operations: ["runs.retry"] }, 1) }));
    const token = async (ttlMs: number) => {
      const minted = await b.h.access.mintServiceToken(
        { principal: b.h.owner },
        { service: `portal-${ttlMs}`, permissions: ["h.run.submit"], harnesses: [HRN], ttlMs },
      );
      const { principal, token } = ok(minted);
      return { actor: principal, credentialRef: token.id };
    };
    const until = async (who: { actor: string; credentialRef?: string }, rule?: string) => {
      const sent = await b.h.r.service.commands.submit(
        {
          kind: "runs.retry",
          target: `${HRN}/run/${mintRunId()}`,
          ledger: { harness: b.h.harness.dir },
          via: "home",
          ...who,
          ...(rule !== undefined
            ? { authority: { kind: "assistant-rule" as const, rule, revision: 1 } }
            : {}),
        },
        async (_receipt, check) => ({
          settle: { state: "succeeded" },
          value: check.until?.("h.run.submit"),
        }),
      );
      if (!sent.ok || sent.replayed) throw new Error("refused");
      return sent.value;
    };
    const owner = { actor: b.h.owner };
    expect(await until(owner)).toBeUndefined();
    expect(await until(owner, id)).toBe(NOW + DAY);
    expect(await until(await token(HOUR), id)).toBe(NOW + HOUR);
    expect(await until(await token(2 * DAY), id)).toBe(NOW + DAY);
    // An end that can't be read has passed.
    expect(await until(owner, mintId("rule"))).toBe(NOW);
  });

  test("may wait until the rule's end on a Home with no sign-in too", async () => {
    const r = rig();
    const submit = async <T>(
      request: Omit<Parameters<typeof r.service.commands.submit>[0], "via">,
      value: (receipt: CommandReceipt, check: SubmitterCheck) => T,
    ): Promise<T> => {
      const sent = await r.service.commands.submit<T>(
        { via: "home", ...request },
        async (receipt, check) => ({
          settle: { state: "succeeded" },
          value: value(receipt, check),
        }),
      );
      if (!sent.ok || sent.replayed) throw new Error("refused");
      return sent.value as T;
    };
    const owner = await submit(
      { kind: "home.delegations.enable", ledger: "workspace" },
      (receipt) => receipt.actor,
    );
    const asked = {
      terms: terms({ operations: ["runs.retry"] }, 1),
      harnessOf: harnessOf(r.harness),
    };
    const page = await r.service.assistantRules.preview(asked);
    if (!page.ok) throw new Error(page.reason);
    const { id } = viewOf(
      await r.service.assistantRules.enable({
        ...asked,
        consequencesDigest: page.page.consequencesDigest as string,
        confirm: "Home",
        owner,
        cmd: mintId("cmd"),
      }),
    );
    const until = await submit(
      {
        kind: "runs.retry",
        target: `${HRN}/run/${mintRunId()}`,
        ledger: { harness: r.harness },
        authority: { kind: "assistant-rule", rule: id, revision: 1 },
      },
      (_receipt, check) => check.until?.("h.run.submit"),
    );
    expect(until).toBe(NOW + DAY);
  });
});

describe("whatever waits asks about its rule again before it starts", () => {
  const RETRY = "runs.retry";
  const all = terms({ operations: [RETRY, "quality.evals.run"] }, 1);

  /** A run queued under the rule: `turn` lets it start if it may, and answers whether it did. */
  async function retried(b: Bench, rule: string, target: "cli" | "managed") {
    const { dir } = b.h.harness;
    const runId = mintRunId();
    const [asking, held] = [deferred(), deferred()];
    if (target === "managed") {
      mkdirSync(join(dir, "dist"), { recursive: true });
      writeFileSync(join(dir, "dist", "daemon.ts"), "// bundle\n");
      const crewhaus = { specHash: "x", compiledWith: "0.9.0" };
      const manifest = { name: "crewhaus-compiled-bundle", crewhaus };
      writeFileSync(join(dir, "dist", "package.json"), JSON.stringify(manifest));
    }
    const plan = await runAdapterFor(target).createRun({
      harnessDir: dir,
      harness: HRN,
      target,
      runId,
      input: "Brief.",
      admission: "queue",
      home: {
        now: () => b.h.r.clock.now,
        // A start that waits for its turn, as behind another one on the harness.
        startRunJob: async (_dir, _run, mayStart) => {
          asking.open();
          await held.promise;
          return mayStart()
            ? { ok: true, runId: "run_0000000000000001", pid: 77 }
            : { ok: false, reason: "plan-failed", stage: "spawn", error: new Error("refused") };
        },
      },
    });
    if (!plan.ok) throw new Error(plan.refusal.message);
    const sent = b.h.r.service.commands.submit(
      {
        kind: RETRY,
        target: `${HRN}/run/${mintRunId()}`,
        ledger: { harness: dir },
        via: "home",
        actor: b.h.owner,
        authority: { kind: "assistant-rule", rule, revision: 1 },
      },
      plan.effect,
    );
    await (target === "cli" ? asking.promise : sent);
    expect(runRowOf(dir, runId)?.["state"]).toBe("queued");
    return async (): Promise<boolean> => {
      held.open();
      const answer = await sent;
      if (target === "cli") return answer.ok && answer.receipt.state === "succeeded";
      await expireQueuedRuns(dir, b.h.r.clock.now, {
        ruledOut: (cmds) => b.rules.ruledOut({ id: HRN, dir }, cmds),
      });
      return runRowOf(dir, runId)?.["state"] === "queued";
    };
  }
  const waits: Record<string, (b: Bench, rule: string) => Promise<() => Promise<boolean>>> = {
    "a managed run its daemon has not taken": (b, rule) => retried(b, rule, "managed"),
    "a start that waits for its turn": (b, rule) => retried(b, rule, "cli"),
    "a queued run of the checks": async (b, rule) => {
      const job = await queued(b, { rule, revision: 1 });
      return () => job.turn();
    },
  };
  for (const [what, wait] of Object.entries(waits)) {
    test(`${what}: only while the rule stands and the assistant may act`, async () => {
      for (const meanwhile of ["kept", "turned off", "ended by its date", "assistant off"]) {
        let may = true;
        const b = await bench({ assistantMayAct: () => may });
        const { id } = viewOf(await b.enable({ terms: all }));
        const turn = await wait(b, id);
        if (meanwhile === "turned off") viewOf(await revoke(b, id));
        if (meanwhile === "ended by its date") b.h.r.clock.now = NOW + DAY;
        if (meanwhile === "assistant off") may = false;
        expect([meanwhile, await turn()]).toEqual([meanwhile, meanwhile === "kept"]);
      }
    }, 20_000); // four Homes with their access records
  }
});

describe("the audit trail, where a harness keeps one", () => {
  test("a rule's start and end on each covered harness, and each action on its own", async () => {
    const root = tempDir();
    const audited = new Map<string, DelegationAuditRecord[]>();
    const dirs: Readonly<Record<string, string>> = { [HRN]: "/audit/a", [OTHER]: "/audit/b" };
    const rules = createAssistantRules({
      hangarRoot: root,
      identity: IDENTITY,
      now: () => NOW,
      authorizeActor: () => true,
      harnessDirOf: (id) => dirs[id],
      audit: (dir) =>
        dir === "/audit/none"
          ? undefined
          : { append: (record) => void audited.set(dir, [...(audited.get(dir) ?? []), record]) },
    });
    const owner = mintId("prn");
    const asked = {
      terms: terms({ harnesses: [HRN, OTHER] }),
      harnessOf: harnessOf("/audit/none"),
    };
    const send = (consequencesDigest: string) =>
      rules.enable({ ...asked, consequencesDigest, confirm: "Home", owner, cmd: mintId("cmd") });
    const stale = (await send(PLAN)) as DelegationRefusal;
    const { id } = viewOf(await send(stale.page?.consequencesDigest as string));
    const cmd = mintId("cmd");
    await rules.settle({ ...use(id, owner, OTHER), cmd, ended: "acted" });
    await rules.settle({ ...use(id, owner, HRN), ended: "effect-failed" });
    viewOf(await rules.revoke({ rule: id, by: owner, cmd: mintId("cmd") }));
    expect(audited.get("/audit/a")?.map((r) => r.event)).toEqual(["enable", "revoke"]);
    expect(audited.get("/audit/b")?.map((r) => r.event)).toEqual(["enable", "act", "revoke"]);
    expect(audited.get("/audit/b")?.[1]).toEqual({
      event: "act",
      rule: id,
      revision: 1,
      cmd,
      actor: owner,
      outcome: "acted",
    });
  });

  test("a harness without a log gets none", async () => {
    const b = await bench();
    const { id } = viewOf(await b.enable());
    await b.rules.settle({ ...use(id, b.h.owner), cmd: mintId("cmd"), ended: "acted" });
    expect(existsSync(join(b.h.harness.dir, ".crewhaus", "audit"))).toBe(false);
  });
});

const rowCount = (root: string): number =>
  readFileSync(join(root, "control", "delegations.jsonl"), "utf8").split("\n").length;

/** Rewrite each rule line, and the claim it was made under, as another release would have. */
function editRule(root: string, edit: (row: Record<string, unknown>) => Record<string, unknown>) {
  const file = join(root, "control", "delegations.jsonl");
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  writeFileSync(file, `${lines.map((l) => JSON.stringify(edit(JSON.parse(l)))).join("\n")}\n`);
}
