import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type CommandReceipt,
  type ReceiptEffect,
  mintId,
  mintRunId,
} from "@crewhaus/control-contract";
import {
  append,
  connectionBindingsFileOf,
  foldStates,
  publishClaim,
  readHomeInstallationBindings,
  readOperatorRecord,
  readStandingRules,
  runsLedger,
  writeHarnessIdentity,
  writeHomeInstallationBinding,
} from "@crewhaus/control-records";
import { refreshLeases } from "@crewhaus/github-app";
import { openHangarRegistry, unbindCommand } from "@crewhaus/harness-registry";
import { createPendingApprovalStore } from "@crewhaus/session-store";
import { leasePathOf, shellWord } from "@crewhaus/tool-codehost/credentials";
import {
  HARNESS_ID,
  REVOKE,
  interrupting,
  removeRoots,
  seedHome,
  timeOf,
} from "../../github-app/src/test-helpers";
import { fakeGitHub } from "../../service-fakes/src/index";
import { AREA_RUNTIMES, retireRevokers } from "./areas";
import { retireRefusal } from "./areas/integrations";
import type { RetireRevoker } from "./executor";
import {
  LIFECYCLE_FILE,
  type RetireSteps,
  reconcileRetire,
  retireItems,
  retireSteps,
} from "./retire";
import { createStandingRule } from "./rules";
import { NOW, fakeProbe, park, removeTempDirs, tempDir, treeBytes } from "./test-helpers";

afterAll(removeTempDirs);

const ACTOR = `local:#${"a".repeat(64)}`;

function retireReceipt(): CommandReceipt {
  const id = mintId("cmd", { now: NOW });
  return {
    id,
    v: 1,
    kind: "controls.retire",
    target: `home/cmd/${id}`,
    actor: ACTOR,
    via: "cli",
    fingerprint: "f".repeat(64),
    state: "accepted",
    acceptedAt: new Date(NOW).toISOString(),
    executor: { pid: 1, startedAt: new Date(NOW).toISOString(), host: "h", head: "cli" },
    effects: [],
    retry: { retryable: true, safety: "reconcile-first" },
  } as CommandReceipt;
}

function queue(harness: string): string {
  const id = mintRunId();
  const written = append(runsLedger(harness), {
    id,
    state: "queued",
    at: new Date(NOW).toISOString(),
    trigger: "api",
    tenant: "acme",
  });
  if (!written.ok) throw new Error(written.reason);
  return id;
}

function setUp(
  extra: {
    readonly revokers?: readonly RetireRevoker[];
    readonly sessionRoot?: string | null;
    readonly raw?: boolean;
    readonly onWarn?: (message: string) => void;
  } = {},
) {
  const hangarRoot = tempDir("control-service-home-");
  const harness = tempDir("control-service-harness-");
  const registry = openHangarRegistry({
    root: join(tempDir("control-service-registry-"), "registry"),
    env: {},
  });
  const row = registry.upsert({ dir: harness, specName: "concierge", target: "channel" });
  const receipt = retireReceipt();
  const steps = retireSteps({
    harnessDir: harness,
    harnessId: row.id,
    hangarRoot,
    receipt,
    stop: false,
    now: () => NOW,
    probe: fakeProbe(),
    registry,
    holder: { pid: 1, host: "h" },
    ...(extra.revokers !== undefined ? { revokers: extra.revokers } : {}),
    ...("sessionRoot" in extra ? { sessionRoot: extra.sessionRoot } : {}),
    ...(extra.raw !== undefined ? { raw: extra.raw } : {}),
    ...(extra.onWarn !== undefined ? { onWarn: extra.onWarn } : {}),
  });
  return { hangarRoot, harness, registry, row, receipt, steps };
}

describe("retire with the sessions folder outside the harness", () => {
  test("expires no approval there, says so, and leaves the folder as it was", async () => {
    const s = setUp();
    const parked = await park(s.harness, "Write", { path: "out.txt" });
    const sessions = join(s.harness, ".crewhaus", "sessions");
    const other = tempDir("control-service-harness-b-");
    mkdirSync(join(other, ".crewhaus"), { recursive: true });
    const moved = join(other, ".crewhaus", "sessions");
    renameSync(sessions, moved);
    try {
      symlinkSync(moved, sessions, "dir");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") return;
      throw err;
    }
    const before = [...treeBytes(moved)];
    expect(await s.steps.expireDecisions()).toMatchObject({ ok: true });
    expect(s.steps.effects()).toContainEqual({
      kind: "retire.approvals",
      status: "skipped",
      observed: "sessions folder outside the harness",
    });
    expect([...treeBytes(moved)]).toEqual(before);
    const store = createPendingApprovalStore({ rootDir: moved, now: () => new Date(NOW) });
    expect((await store.list()).map((r) => r.id)).toEqual([parked.id]);
  });

  test("a session root given as unreachable expires nothing", async () => {
    const s = setUp({ sessionRoot: null });
    await park(s.harness, "Write", { path: "out.txt" });
    const sessions = join(s.harness, ".crewhaus", "sessions");
    const before = [...treeBytes(sessions)];
    expect(await s.steps.expireDecisions()).toMatchObject({ ok: true });
    expect(s.steps.effects().map((e) => [e.kind, e.status])).toEqual([
      ["retire.approvals", "skipped"],
    ]);
    expect([...treeBytes(sessions)]).toEqual(before);
  });
});

describe("retire's own steps", () => {
  test("disable, queued runs, approvals, standing rules, the lifecycle line and the registry row", async () => {
    const s = setUp();
    const queued = queue(s.harness);
    const parked = await park(s.harness, "Write", { path: "out.txt" });
    const rule = await createStandingRule({
      harnessDir: s.harness,
      tool: "Write",
      pattern: "Write(out.txt)",
      createdBy: ACTOR,
      reason: "approval",
      expiresAt: new Date(NOW + 86_400_000).toISOString(),
      now: NOW,
    } as never);
    expect(rule.ok).toBe(true);

    expect(await s.steps.stopAndDisable()).toMatchObject({ ok: true });
    const operator = readOperatorRecord.refresh(s.harness);
    expect(operator).toMatchObject({
      state: "present",
      record: { deployment: { disabled: true, by: ACTOR, cmd: s.receipt.id } },
    });

    expect(await s.steps.cancelQueuedRuns()).toMatchObject({ ok: true });
    const runs = foldStates(runsLedger(s.harness));
    if (!runs.ok) throw new Error(runs.reason);
    expect(runs.objects.get(queued)?.state).toBe("cancelled");
    expect(existsSync(join(s.harness, ".crewhaus", "run", "control", "claims"))).toBe(true);

    expect(await s.steps.expireDecisions()).toMatchObject({ ok: true });
    const store = createPendingApprovalStore({ rootDir: join(s.harness, ".crewhaus", "sessions") });
    expect(
      (
        await store.decide(parked.id, { choice: "grant", actor: {} }, {
          authorize: () => ({ ok: true }),
        } as never)
      ).outcome,
    ).toBe("expired");
    const logDir = join(s.harness, ".crewhaus", "sessions", "approvals.d", "decisions");
    const decisionLog = readdirSync(logDir)
      .map((name) => readFileSync(join(logDir, name), "utf8"))
      .join("");
    expect(decisionLog).toContain('"reason":"retired"');

    expect(await s.steps.revokeStandingRules()).toMatchObject({ ok: true });
    const rules = readStandingRules(s.harness);
    expect(rules.state === "present" ? rules.rows.map((r) => r.state) : []).toEqual(["revoked"]);

    expect(await s.steps.revokeConnections()).toMatchObject({ ok: true });
    expect(await s.steps.recordLifecycle()).toMatchObject({ ok: true });
    const lines = readFileSync(join(s.hangarRoot, LIFECYCLE_FILE), "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l));
    expect(lines).toEqual([
      {
        type: "harness.retired",
        harness: s.row.id,
        at: new Date(NOW).toISOString(),
        by: ACTOR,
        cmd: s.receipt.id,
      },
    ]);
    expect(await s.steps.archiveRegistryRow()).toMatchObject({ ok: true });
    expect(s.registry.get(s.row.id)?.archived).toEqual({
      at: new Date(NOW).toISOString(),
      by: ACTOR,
      cmd: s.receipt.id,
    });

    expect(s.steps.effects().map((e) => [e.kind, e.status])).toEqual([
      ["retire.disable", "done"],
      ["retire.runs", "done"],
      ["retire.approvals", "done"],
      ["retire.rules", "done"],
      ["retire.connections", "skipped"],
      ["retire.lifecycle", "done"],
      ["retire.registry", "done"],
    ]);

    const ctx = { harnessDir: s.harness, probe: fakeProbe(), now: () => NOW };
    expect(await reconcileRetire(s.receipt, { ...ctx, hangarRoot: s.hangarRoot })).toBe("done");
    expect(await reconcileRetire(retireReceipt(), { ...ctx, hangarRoot: s.hangarRoot })).toBe(
      "unknown",
    );
    expect(await reconcileRetire(s.receipt, ctx)).toBe("unknown");
  });

  // A folder's mode stops no one on Windows, and root reads whatever a mode says.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a standing rule whose claims can't be read fails the step by name, and the others are revoked",
    async () => {
      const s = setUp();
      const ids: string[] = [];
      for (const pattern of ["Write(a.txt)", "Write(b.txt)"]) {
        const made = await createStandingRule({
          harnessDir: s.harness,
          tool: "Write",
          pattern,
          createdBy: ACTOR,
          reason: "approval",
          expiresAt: new Date(NOW + 86_400_000).toISOString(),
          now: NOW,
        } as never);
        if (!made.ok) throw new Error(made.reason);
        ids.push(made.rule.id);
      }
      const held = join(s.harness, ".crewhaus/run/control/claims/gen", ids[0] as string);
      chmodSync(held, 0);
      const step = await s.steps.revokeStandingRules().finally(() => chmodSync(held, 0o700));
      expect(step.ok).toBe(false);
      expect(JSON.stringify(step)).toContain(`${ids[0]}: this rule was not stopped`);
      expect(s.steps.effects()).toEqual([
        { kind: "retire.rules", status: "failed", observed: "1 revoked" },
      ]);
      const rules = readStandingRules(s.harness);
      expect(rules.state === "present" ? rules.rows.map((r) => r.state) : []).toEqual([
        "active",
        "revoked",
      ]);
    },
  );

  test("a queued run whose claim another process holds is left queued, and the step fails", async () => {
    const s = setUp();
    const queued = queue(s.harness);
    const held = publishClaim(runsLedger(s.harness), `run/${queued}`, { pid: 99, host: "h" });
    expect(held.ok).toBe(true);
    const outcome = await s.steps.cancelQueuedRuns();
    expect(outcome.ok).toBe(false);
    expect(outcome.detail).toContain("already running");
    const runs = foldStates(runsLedger(s.harness));
    if (!runs.ok) throw new Error(runs.reason);
    expect(runs.objects.get(queued)?.state).toBe("queued");
    expect(s.steps.effects()).toEqual([
      { kind: "retire.runs", status: "failed", observed: "0 cancelled", note: "already running" },
    ]);
  });

  test("with --stop the head's stop runs first; a stop that fails disables nothing", async () => {
    const s = setUp();
    const calls: string[] = [];
    const stopping = retireSteps({
      harnessDir: s.harness,
      hangarRoot: s.hangarRoot,
      receipt: s.receipt,
      stop: true,
      stopDaemon: async () => {
        calls.push(readOperatorRecord.refresh(s.harness).state);
        return { ok: false, detail: "not adopted" };
      },
      now: () => NOW,
    });
    expect(await stopping.stopAndDisable()).toEqual({
      step: "stopAndDisable",
      ok: false,
      detail: "not adopted",
    });
    expect(calls).toEqual(["absent"]);
    expect(readOperatorRecord.refresh(s.harness)).toEqual({ state: "absent" });
  });

  test("after the archive took its state, the harness is disabled where it lives again", async () => {
    const s = setUp();
    expect(await s.steps.stopAndDisable()).toMatchObject({ ok: true });
    // The archive moves `.crewhaus`, operator record and all.
    rmSync(join(s.harness, ".crewhaus"), { recursive: true, force: true });
    expect(readOperatorRecord.refresh(s.harness)).toEqual({ state: "absent" });
    expect(await s.steps.keepDisabled()).toMatchObject({ step: "keepDisabled", ok: true });
    expect(readOperatorRecord.refresh(s.harness)).toMatchObject({
      state: "present",
      record: {
        rev: 1,
        desired: "stopped",
        deployment: { disabled: true, by: ACTOR, cmd: s.receipt.id },
      },
    });
    expect(s.steps.effects().map((e) => [e.kind, e.status, e.observed])).toEqual([
      ["retire.disable", "done", "rev 1"],
      ["retire.keep-disabled", "done", "rev 1"],
    ]);
  });

  test("a live record that can't be read is left alone, and the step says so", async () => {
    const s = setUp();
    mkdirSync(join(s.harness, ".crewhaus", "run", "control", "operator.json"), {
      recursive: true,
    });
    const outcome = await s.steps.keepDisabled();
    expect(outcome.ok).toBe(false);
    expect(outcome.detail).toContain("crewhaus daemon disable");
    expect(s.steps.effects()).toEqual([{ kind: "retire.keep-disabled", status: "failed" }]);
  });

  test("with the shipped revokers, a harness that has nothing to end still says to revoke its connections", async () => {
    const s = setUp({ revokers: retireRevokers(AREA_RUNTIMES) });
    expect(retireRevokers(AREA_RUNTIMES).length).toBeGreaterThan(0);
    const outcome = await s.steps.revokeConnections();
    expect(outcome).toMatchObject({ ok: true });
    expect(outcome.detail).toBe(
      "none are registered here; revoke this harness's channel and service credentials where they were issued",
    );
    expect(s.steps.effects().map((e) => [e.kind, e.status])).toEqual([
      ["retire.connections", "skipped"],
    ]);
  });

  test("a revoker that ends something keeps the connections guidance unless it ends connections", async () => {
    const ending: RetireRevoker = {
      name: "rules",
      plan: async () => [],
      revoke: async () => [{ kind: "retire.rules-extra", status: "done", observed: "1 revoked" }],
    };
    const s = setUp({ revokers: [ending] });
    const outcome = await s.steps.revokeConnections();
    expect(outcome.detail).toContain(
      "revoke this harness's channel and service credentials where they were issued",
    );
    expect(s.steps.effects().map((e) => [e.kind, e.status])).toEqual([
      ["retire.rules-extra", "done"],
      ["retire.connections", "skipped"],
    ]);
    const t = setUp({ revokers: [{ ...ending, connections: true }] });
    expect((await t.steps.revokeConnections()).detail).toBe("1 revoker(s) ran");
  });

  test("a step that could not write says which record it was; its raw text goes to Home's log, or to the person at its computer", async () => {
    for (const raw of [false, true]) {
      const warned: string[] = [];
      const s = setUp({ raw, onWarn: (line) => warned.push(line) });
      const lock = join(s.hangarRoot, "control", "lock");
      mkdirSync(join(s.hangarRoot, "control"), { recursive: true });
      writeFileSync(lock, JSON.stringify({ pid: 424242 }));
      const held = await s.steps.recordLifecycle();
      rmSync(lock);
      // The control folder's place is taken by a file.
      const operator = join(s.harness, ".crewhaus", "run", "control");
      mkdirSync(join(s.harness, ".crewhaus", "run"), { recursive: true });
      writeFileSync(operator, "");
      const kept = await s.steps.keepDisabled();
      expect([held.ok, kept.ok]).toEqual([false, false]);
      if (raw) {
        expect(held.detail).toContain(`${lock} is held by pid 424242`);
        expect(warned).toEqual([]);
        continue;
      }
      expect(held.detail).toBe("Home's lifecycle record is in use. Try again.");
      expect(kept.detail).toEndWith("run `crewhaus daemon disable` in its directory");
      for (const detail of [held.detail, kept.detail]) {
        expect(detail).not.toContain(s.hangarRoot);
        expect(detail).not.toContain(s.harness);
        expect(detail).not.toContain("424242");
      }
      expect(warned[0]).toContain(`${lock} is held by pid 424242`);
    }
  }, 20_000); // It waits its whole two seconds for a held lock, twice.

  test("an unregistered harness's row is skipped", async () => {
    const s = setUp();
    const other = retireSteps({
      harnessDir: tempDir(),
      hangarRoot: s.hangarRoot,
      receipt: s.receipt,
      stop: false,
      now: () => NOW,
      registry: s.registry,
    });
    expect(await other.archiveRegistryRow()).toMatchObject({ ok: true });
    expect(other.effects()).toEqual([
      { kind: "retire.registry", status: "skipped", note: "not registered" },
    ]);
  });

  test("retire marks only the registry row of its own directory", async () => {
    const s = setUp();
    // A directory with no row of its own, given another harness's id: no row is archived.
    const elsewhere = retireSteps({
      harnessDir: tempDir("control-service-copy-"),
      harnessId: s.row.id,
      hangarRoot: s.hangarRoot,
      receipt: s.receipt,
      stop: false,
      now: () => NOW,
      registry: s.registry,
    });
    expect(await elsewhere.archiveRegistryRow()).toEqual({
      step: "archiveRegistryRow",
      ok: true,
      detail: "not registered in Home",
    });
    expect(elsewhere.effects()).toEqual([
      { kind: "retire.registry", status: "skipped", note: "not registered" },
    ]);
    expect(s.registry.get(s.row.id)?.archived).toBeUndefined();
    // Its own row, matched by its directory, is archived.
    expect(await s.steps.archiveRegistryRow()).toMatchObject({ ok: true });
    expect(s.registry.get(s.row.id)?.archived?.cmd).toBe(s.receipt.id);
  });

  test("a directory's row that carries another id than the harness's own is left as it is", async () => {
    const s = setUp();
    const other = s.registry.upsert({
      dir: tempDir("control-service-other-"),
      specName: "other",
      target: "channel",
    });
    const mismatched = retireSteps({
      harnessDir: s.harness,
      harnessId: other.id,
      hangarRoot: s.hangarRoot,
      receipt: s.receipt,
      stop: false,
      now: () => NOW,
      registry: s.registry,
    });
    expect(await mismatched.archiveRegistryRow()).toMatchObject({
      ok: true,
      detail: "not registered in Home",
    });
    expect(mismatched.effects()).toEqual([
      { kind: "retire.registry", status: "skipped", note: "not registered" },
    ]);
    expect(s.registry.get(s.row.id)?.archived).toBeUndefined();
    expect(s.registry.get(other.id)?.archived).toBeUndefined();
  });
});

describe("retiring a harness Home issued a GitHub token to", () => {
  for (const confirmed of [true, false]) {
    const end = confirmed
      ? "one revoke request, no lease file and no binding on Home's side"
      : "a token GitHub did not confirm over fails the step, naming it and its time";
    test(end, async () => {
      const fake = fakeGitHub();
      try {
        const seeded = await seedHome(fake);
        await refreshLeases({ ...seeded, harnesses: [{ id: HARNESS_ID, dir: seeded.harnessDir }] });
        const { home } = interrupting(seeded, {
          match: REVOKE,
          ...(confirmed ? {} : { answer: () => new Response(null, { status: 502 }) }),
        });
        const steps = retireSteps({
          harnessDir: home.harnessDir,
          harnessId: HARNESS_ID,
          hangarRoot: home.hangarRoot,
          receipt: retireReceipt(),
          stop: false,
          now: () => NOW,
          probe: fakeProbe(),
          holder: { pid: 1, host: "h" },
          revokers: retireRevokers(AREA_RUNTIMES),
          github: { secrets: home.secrets, ports: home.ports },
        });
        const lease = join(home.harnessDir, leasePathOf("app"));
        expect(existsSync(lease)).toBe(true);
        const answer = await steps.revokeConnections();
        const revokes = fake.requests().filter((r) => r === "DELETE /installation/token");
        expect(existsSync(lease)).toBe(false);
        const left = readHomeInstallationBindings(home.hangarRoot);
        if (left.state === "unreadable") throw new Error(left.reason);
        expect(left.state === "present" ? left.bindings[HARNESS_ID] : undefined).toBeUndefined();
        if (confirmed) {
          expect(answer).toMatchObject({ ok: true });
          expect(revokes).toHaveLength(1);
          expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
        } else {
          expect(answer).toMatchObject({ ok: false });
          expect(JSON.stringify(answer)).toContain(
            `It is valid until ${timeOf(fake.issuedTokens()[0])}.`,
          );
        }
      } finally {
        await fake.stop();
        removeRoots();
      }
    }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.
  }

  /** A Home with a token out for its harness, and the revoking step of a retire of its folder. */
  async function retiring(
    body: (at: {
      readonly home: Awaited<ReturnType<typeof seedHome>>;
      readonly fake: ReturnType<typeof fakeGitHub>;
      readonly run: (
        listed: readonly { readonly id: string; readonly dir: string }[],
        more?: {
          readonly homes?: readonly string[];
          readonly sees?: () => boolean;
          readonly paths?: boolean;
          /** The list's file, while Home cannot read it whole. */
          readonly unreadable?: string;
        },
      ) => Promise<{
        readonly answer: Awaited<ReturnType<RetireSteps["revokeConnections"]>>;
        readonly effects: readonly ReceiptEffect[];
        /** What its dry run lists as left standing. */
        readonly planned: readonly (string | undefined)[];
      }>;
    }) => Promise<void>,
  ): Promise<void> {
    const fake = fakeGitHub();
    try {
      const home = await seedHome(fake);
      await refreshLeases({ ...home, harnesses: [{ id: HARNESS_ID, dir: home.harnessDir }] });
      const run = async (
        listed: readonly { readonly id: string; readonly dir: string }[],
        more: {
          readonly homes?: readonly string[];
          readonly sees?: () => boolean;
          readonly paths?: boolean;
          readonly unreadable?: string;
        } = {},
      ) => {
        const asked = {
          harnessDir: home.harnessDir,
          harnessId: HARNESS_ID,
          hangarRoot: home.hangarRoot,
          now: Date.now,
          registry: {
            list: () => listed,
            archive: () => undefined,
            homes: () => more.homes ?? [],
            unreadable: () => more.unreadable,
          },
          ...(more.sees !== undefined ? { sees: more.sees } : {}),
          paths: more.paths ?? true,
          revokers: retireRevokers(AREA_RUNTIMES),
        };
        const { items } = await retireItems(asked);
        const planned = items.filter((i) => i.status === "skipped").map((i) => i.note);
        const steps = retireSteps({
          ...asked,
          receipt: retireReceipt(),
          stop: false,
          probe: fakeProbe(),
          holder: { pid: 1, host: "h" },
          github: { secrets: home.secrets, ports: home.ports },
        });
        const answer = await steps.revokeConnections();
        return { answer, effects: steps.effects(), planned };
      };
      await body({ home, fake, run });
    } finally {
      await fake.stop();
      removeRoots();
    }
  }
  const kindOf = (effects: readonly ReceiptEffect[], kind: string) =>
    effects.filter((e) => e.kind === kind);

  test(
    "where Home lists none at the folder, what the folder holds through an app is not done, by its own id or not",
    () =>
      retiring(async ({ home, fake, run }) => {
        const held = await run([]);
        expect(held.answer).toMatchObject({ ok: false });
        expect(kindOf(held.effects, "retire.github-bindings")).toEqual([
          {
            kind: "retire.github-bindings",
            status: "failed",
            observed: "app",
            note: "Home lists no harness at this folder, so retiring it does not end the access it has as app.",
          },
        ]);
        // The command has the folder in it, so only the answer says it.
        const own = `To take app out of the folder, then retire again: crewhaus repo unbind app --harness ${shellWord(home.harnessDir)}`;
        expect(held.answer.told).toEqual([own]);
        expect(held.planned).toEqual([held.effects.at(-1)?.note, own]);
        // With no binding in the folder, an access file alone is not done either.
        await refreshLeases({
          ...home,
          harnesses: [{ id: HARNESS_ID, dir: home.harnessDir }],
          force: true,
        });
        const replaced = fake.revokedTokens();
        rmSync(join(home.harnessDir, connectionBindingsFileOf(home.harnessDir)));
        const leased = await run([]);
        expect(leased.answer).toMatchObject({ ok: false });
        expect(kindOf(leased.effects, "retire.github-bindings")).toMatchObject([
          { status: "failed", observed: "app", note: expect.stringContaining("Retire again") },
        ]);
        const last = await run([]);
        expect(kindOf(last.effects, "retire.github-bindings")).toEqual([]);
        // None of it touched what Home records.
        expect(readHomeInstallationBindings(home.hangarRoot)).toMatchObject({
          bindings: { [HARNESS_ID]: { app: {} } },
        });
        expect(fake.revokedTokens()).toEqual(replaced);
      }),
    20_000,
  ); // A whole Home and its app are made, and a loopback GitHub is asked.

  test(
    "it ends the access of the one Home lists at the folder, and counts in its receipt and names in its answer what it leaves",
    () =>
      retiring(async ({ home, fake, run }) => {
        const listed = "hrn_00000000000000f1";
        const here = { id: listed, dir: home.harnessDir };
        const ends = `crewhaus repo unbind app --harness ${HARNESS_ID}`;
        const none = "Home had no GitHub access on record for this harness.";
        const one = "1 record of GitHub access that may be this harness's still stands.";
        const file = join(home.harnessDir, connectionBindingsFileOf(home.harnessDir));
        const bindings = readFileSync(file, "utf8");
        /** A run whose receipt counts what its answer and its dry run name. */
        const left = async (
          rows: Parameters<typeof run>[0],
          more: Parameters<typeof run>[1],
          kept: readonly string[],
        ): Promise<readonly string[]> => {
          writeFileSync(file, bindings);
          const done = await run(rows, more);
          expect(done.answer.ok).toBe(true);
          const standing = kindOf(done.effects, "retire.github-access");
          expect(standing.map((e) => [e.status, e.note])).toEqual(kept.map((k) => ["skipped", k]));
          expect(done.answer.detail).not.toMatch(/hrn_|crewhaus repo|\//);
          const told = done.answer.told ?? [];
          expect(done.planned).toEqual([...kept.filter((k) => k === none), ...told]);
          return told;
        };
        // Off the list, at a folder that is gone, or one with no harness in it.
        const gone = { id: HARNESS_ID, dir: join(home.harnessDir, "gone") };
        const empty = { id: HARNESS_ID, dir: tempDir("control-service-empty-") };
        for (const rows of [[here], [here, gone], [here, empty]]) {
          expect(await left(rows, {}, [none, one])).toEqual([
            expect.stringMatching(new RegExp(`${ends}$`)),
          ]);
        }
        // Whatever the folder's own file says, another harness that is there keeps its access:
        // it is mentioned under a name the folder has, and with no command.
        const there = { id: HARNESS_ID, dir: tempDir("control-service-there-") };
        writeFileSync(join(there.dir, "crewhaus.yaml"), "name: there\n");
        const mention = [`Also on record as app, and left alone: ${HARNESS_ID}.`];
        expect(await left([here, there], {}, [none])).toEqual(mention);
        expect(writeHarnessIdentity(home.harnessDir, { id: HARNESS_ID }).ok).toBe(true);
        expect(await left([here, there], {}, [none])).toEqual(mention);
        writeFileSync(file, bindings);
        const unseen = await run([here, there], { sees: () => false });
        expect(JSON.stringify(unseen)).not.toContain(HARNESS_ID);
        expect(unseen.answer.told).toEqual(["Also on record, and left alone: 1 other harness."]);
        // With its file of bindings unreadable, or gone, the other is mentioned all the same,
        // and to one who may not see it, by a count alone.
        writeFileSync(file, "{");
        expect((await run([here, there])).answer.told).toEqual(mention);
        const any = await run([here, there], { sees: () => false });
        expect([...any.planned, ...(any.answer.told ?? [])].join("\n")).not.toMatch(/app|hrn_|\//);
        rmSync(file);
        rmSync(join(home.harnessDir, ".crewhaus", "run", "control", "keys", "codehost"), {
          recursive: true,
          force: true,
        });
        const bare = await run([here, there]);
        expect(bare.answer.told).toEqual(mention);
        expect(bare.planned).toEqual([none, ...mention]);
        // A folder that holds only what Home's own controls left there is no harness.
        const paused = { id: HARNESS_ID, dir: tempDir("control-service-paused-") };
        mkdirSync(join(paused.dir, ".crewhaus", "run", "control"), { recursive: true });
        writeFileSync(join(paused.dir, ".crewhaus", "run", "control", "operator.json"), "{}");
        expect((await run([here, paused])).answer.told).toEqual([
          expect.stringMatching(new RegExp(`with no harness in it\\. To end it: ${ends}$`)),
        ]);
        writeFileSync(file, bindings);
        const hidden = await run([here, gone], { sees: () => false });
        expect(JSON.stringify(hidden)).not.toContain(HARNESS_ID);
        expect(JSON.stringify(hidden)).toContain("1 more harness you cannot see");
        expect(fake.revokedTokens()).toEqual([]);
        // What another Home that serves the list records for the same harness is named with it.
        const other = tempDir("control-service-home-");
        const kept = readHomeInstallationBindings(home.hangarRoot);
        if (kept.state !== "present") throw new Error("recorded");
        await writeHomeInstallationBinding(other, {
          harness: HARNESS_ID,
          name: "app",
          binding: kept.bindings[HARNESS_ID]?.["app"] ?? null,
        });
        const rows = [{ id: HARNESS_ID, dir: home.harnessDir }];
        expect(await left(rows, { homes: [other] }, [one])).toEqual([
          expect.stringContaining(`: ${unbindCommand("app", HARNESS_ID, other)}`),
        ]);
        // One who does not manage Home is told of it, and not where it is.
        expect(await left(rows, { homes: [other], paths: false }, [none, one])).toEqual([
          expect.stringContaining("Someone who manages that Home can end it."),
        ]);
        expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
      }),
    20_000,
  ); // A whole Home and its app are made, and a loopback GitHub is asked.

  test(
    "a retire is refused in a folder Home does not list while a token alone is on record",
    () =>
      retiring(async ({ home }) => {
        const at = (rows: readonly { readonly id: string; readonly dir: string }[]) =>
          retireRefusal(
            { hangarRoot: home.hangarRoot, registeredDirs: () => rows },
            tempDir("control-service-harness-"),
          );
        const ends = `crewhaus repo unbind app --harness ${HARNESS_ID}`;
        for (const record of ["installation-bindings.json", "github-tokens.json"]) {
          const file = join(home.hangarRoot, "connections", record);
          const text = readFileSync(file, "utf8");
          rmSync(file);
          expect(at([])).toMatchObject({ reason: "harness_unregistered", verb: ends });
          const gone = at([{ id: HARNESS_ID, dir: join(home.harnessDir, "gone") }]);
          expect(gone?.verb).toStartWith(`crewhaus harness relocate ${HARNESS_ID} `);
          expect(gone?.message).toContain(ends);
          // Another harness that is where Home lists it is no reason to suggest an end.
          const there = at([{ id: HARNESS_ID, dir: home.harnessDir }]);
          expect(there?.verb).toStartWith("crewhaus harness add ");
          expect(there?.message).toContain(`left alone: ${HARNESS_ID}`);
          expect(there?.message).not.toContain("repo unbind");
          // Nor is it while a healthy one's record stands beside one that is off the list.
          const beside = { id: "hrn_00000000000000f3", dir: tempDir("control-service-there-") };
          writeFileSync(join(beside.dir, "crewhaus.yaml"), "name: there\n");
          if (record === "github-tokens.json") {
            const kept = readHomeInstallationBindings(home.hangarRoot);
            if (kept.state !== "present") throw new Error("recorded");
            const binding = kept.bindings[HARNESS_ID]?.["app"] ?? null;
            const put = (to: typeof binding) =>
              writeHomeInstallationBinding(home.hangarRoot, {
                harness: beside.id,
                name: "app",
                binding: to,
              });
            await put(binding);
            const both = at([beside]);
            expect(both?.message).toContain(`left alone: ${beside.id}`);
            expect(both?.message).toContain(`app for ${HARNESS_ID}, which is not on its list`);
            expect(both?.verb).toStartWith("crewhaus harness add ");
            await put(null);
          }
          writeFileSync(file, "{");
          expect(at([])).toMatchObject({ code: "unavailable", reason: "bindings_unreadable" });
          writeFileSync(file, text);
        }
        expect(
          retireRefusal(
            {
              hangarRoot: home.hangarRoot,
              registeredDirs: () => [{ id: HARNESS_ID, dir: home.harnessDir }],
            },
            home.harnessDir,
          ),
        ).toBeUndefined();
      }),
    20_000,
  ); // A whole Home and its app are made, and a loopback GitHub is asked.

  test(
    "while Home cannot read its whole list, a refusal says so and names no command, and a retire names what may be listed without one",
    () =>
      retiring(async ({ home, fake, run }) => {
        const list = join(home.hangarRoot, "harnesses.json");
        const at = (paths: boolean) =>
          retireRefusal(
            {
              hangarRoot: home.hangarRoot,
              registeredDirs: () => [],
              listUnreadable: () => list,
              paths,
            },
            home.harnessDir,
          );
        const refusal = { code: "unavailable", reason: "registry_unreadable", verb: null };
        expect(at(true)).toEqual({
          ...refusal,
          message: `Home cannot read its list of harnesses (${list}). Repair it, or move it away to start a new list.`,
        } as never);
        expect(at(false)).toEqual({
          ...refusal,
          message:
            "Home cannot read its list of harnesses. Repair it, or move it away to start a new list.",
        } as never);
        // The harness of a row that was lost is on no list, and may be one that is there.
        const here = { id: "hrn_00000000000000f1", dir: home.harnessDir };
        const { answer, planned } = await run([here], { unreadable: list });
        const line = `Home still has GitHub access on record as app, to propose changes, for ${HARNESS_ID}. Home cannot read its whole list of harnesses, so it may be a harness that is there.`;
        expect(answer.told).toEqual([line]);
        expect(planned.at(-1)).toBe(line);
        expect(fake.revokedTokens()).toEqual([]);
      }),
    20_000,
  ); // A whole Home and its app are made, and a loopback GitHub is asked.

  test(
    "a retire of a harness with access of its own mentions no other harness under the same name",
    () =>
      retiring(async ({ home, run }) => {
        const other = { id: "hrn_00000000000000f2", dir: tempDir("control-service-there-") };
        writeFileSync(join(other.dir, "crewhaus.yaml"), "name: there\n");
        const kept = readHomeInstallationBindings(home.hangarRoot);
        if (kept.state !== "present") throw new Error("recorded");
        const binding = kept.bindings[HARNESS_ID]?.["app"] ?? null;
        await writeHomeInstallationBinding(home.hangarRoot, {
          harness: other.id,
          name: "app",
          binding,
        });
        const { answer, planned } = await run([{ id: HARNESS_ID, dir: home.harnessDir }, other]);
        expect(answer.ok).toBe(true);
        expect(JSON.stringify([answer, planned])).not.toContain(other.id);
      }),
    20_000,
  ); // A whole Home and its app are made, and a loopback GitHub is asked.
});
