/**
 * Ending standing rules on Home's tick: a rule past its end is ended with its settings
 * entry, and a harness with nothing due is never touched. A rule made from a decision is
 * written only while that decision stands, asked under the rule lock, and the rules made
 * from a decision are read and ended under that same lock.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import {
  type StandingRuleRow,
  casAppendLocked,
  foldStates,
  readStandingRules,
  segmentRel,
  standingRulesLedger,
  withLedgerLock,
} from "@crewhaus/control-records";
import { readSpecText } from "@crewhaus/harness-supervisor";
import { specRevision } from "@crewhaus/ir/policy";
import { appendSettingsRule, loadSettingsRules } from "@crewhaus/permission-engine";
import { generateApprovalId } from "@crewhaus/session-store";
import {
  SPEC_MAX_BYTES,
  createStandingRule,
  endDerivedRules,
  endExpiredRules,
  revokeStandingRule,
} from "./rules";
import { NOW, removeTempDirs, settingsOf, tempDir, treeBytes } from "./test-helpers";

afterAll(removeTempDirs);

const ACTOR = `local:#${"a".repeat(64)}`;
const HOUR = 3_600_000;

async function ruleEnding(harnessDir: string, pattern: string, endsAt: number): Promise<void> {
  const made = await createStandingRule({
    harnessDir,
    tool: "Write",
    pattern,
    createdBy: ACTOR,
    reason: "approval",
    expiresAt: new Date(endsAt).toISOString(),
    now: NOW,
  });
  if (!made.ok) throw new Error(made.reason);
}

function allows(harnessDir: string): readonly string[] {
  const settings = settingsOf(harnessDir) as {
    permissions?: { rules?: ReadonlyArray<{ type: string; pattern: string }> };
  };
  return (settings?.permissions?.rules ?? [])
    .filter((rule) => rule.type === "alwaysAllow")
    .map((rule) => rule.pattern);
}

describe("the spec revision a rule records", () => {
  const SPEC = "name: demo\ntarget: cli\n";

  test("is read up to the size every other reader of a spec stops at", () => {
    const spec = join(tempDir(), "crewhaus.yaml");
    writeFileSync(spec, SPEC);
    truncateSync(spec, SPEC_MAX_BYTES);
    expect(readSpecText(spec)?.length).toBe(SPEC_MAX_BYTES);
    truncateSync(spec, SPEC_MAX_BYTES + 1);
    expect(readSpecText(spec)).toBeUndefined();
  }, 20_000); // reads a 16 MiB file

  const revisionOf = (harness: string): string | undefined => {
    const read = readStandingRules(harness);
    if (read.state !== "present") throw new Error(read.state);
    return read.rows.at(-1)?.policyRevision;
  };

  test("is the saved spec's, a spec that is a link included, and none past the size limit", async () => {
    const harness = tempDir();
    const spec = join(harness, "crewhaus.yaml");
    writeFileSync(spec, `\uFEFF${SPEC}`);
    await ruleEnding(harness, "Write(a.txt)", NOW + HOUR);
    expect(revisionOf(harness)).toBe(specRevision(`\uFEFF${SPEC}`));

    if (process.platform !== "win32") {
      const elsewhere = join(tempDir(), "spec.yaml");
      writeFileSync(elsewhere, SPEC);
      rmSync(spec);
      symlinkSync(elsewhere, spec);
      await ruleEnding(harness, "Write(b.txt)", NOW + HOUR);
      expect(revisionOf(harness)).toBe(specRevision(SPEC));
      rmSync(spec);
    }

    writeFileSync(spec, `${SPEC}#${"x".repeat(16 * 1024 * 1024)}\n`);
    await ruleEnding(harness, "Write(c.txt)", NOW + HOUR);
    expect(revisionOf(harness)).toBeUndefined();
  }, 20_000); // writes a 16 MiB file

  // The write runs in a child with a deadline: one that waited is killed and fails here.
  test.skipIf(process.platform === "win32")(
    "is none for a spec that is a named pipe, and the rule is made",
    () => {
      const harness = tempDir();
      const made = Bun.spawnSync({
        cmd: ["mkfifo", join(harness, "crewhaus.yaml")],
        env: { ...process.env },
      });
      expect(made.exitCode).toBe(0);
      const script = join(tempDir(), "probe.ts");
      writeFileSync(
        script,
        `import { createStandingRule } from ${JSON.stringify(join(import.meta.dir, "rules.ts"))};
const made = await createStandingRule({
  harnessDir: ${JSON.stringify(harness)},
  tool: "Write",
  pattern: "Write(a.txt)",
  createdBy: ${JSON.stringify(ACTOR)},
  reason: "approval",
  expiresAt: ${JSON.stringify(new Date(NOW + HOUR).toISOString())},
  now: ${NOW},
});
console.log(JSON.stringify(made.ok));
process.exit(0);
`,
      );
      const child = Bun.spawnSync({
        cmd: [process.execPath, script],
        env: { ...process.env },
        timeout: 10_000,
      });
      expect(child.exitCode).toBe(0);
      expect(child.stdout.toString().trim()).toBe("true");
      expect(revisionOf(harness)).toBeUndefined();
    },
    20_000, // a child process, bounded by its own deadline
  );
});

describe("endExpiredRules", () => {
  test("a rule past its end is ended and its settings entry removed; a live one stays", async () => {
    const harness = tempDir();
    await ruleEnding(harness, "Write(out.txt)", NOW + HOUR);
    await ruleEnding(harness, "Write(keep.txt)", NOW + 10 * HOUR);
    expect(allows(harness)).toEqual(["Write(out.txt)", "Write(keep.txt)"]);
    expect(await endExpiredRules(harness, NOW + 2 * HOUR)).toBe(1);
    const read = readStandingRules(harness);
    if (read.state !== "present") throw new Error(read.state);
    expect(read.rows.map((row) => [row.pattern, row.state])).toEqual([
      ["Write(out.txt)", "expired"],
      ["Write(keep.txt)", "active"],
    ]);
    expect(allows(harness)).toEqual(["Write(keep.txt)"]);
  });

  test("with nothing past its end, nothing is written: not even a lock file", async () => {
    const harness = tempDir();
    await ruleEnding(harness, "Write(out.txt)", NOW + HOUR);
    const before = treeBytes(harness);
    expect(await endExpiredRules(harness, NOW + HOUR - 1)).toBe(0);
    expect(treeBytes(harness)).toEqual(before);
  });

  test("a harness with no rules file is never touched", async () => {
    const harness = tempDir();
    expect(await endExpiredRules(harness, NOW)).toBe(0);
    expect(existsSync(join(harness, ".crewhaus"))).toBe(false);
  });
});

describe("a rule made from a decision", () => {
  const write = (harnessDir: string, extra: object) =>
    createStandingRule({
      harnessDir,
      tool: "Write",
      pattern: "Write(notes/a.md)",
      createdBy: ACTOR,
      reason: "approval",
      expiresAt: new Date(NOW + HOUR).toISOString(),
      now: NOW,
      ...extra,
    } as Parameters<typeof createStandingRule>[0]);

  test("asks whether the decision stands under the rule lock, and writes it when it does", async () => {
    const harness = tempDir();
    const lock = join(harness, standingRulesLedger(harness).lock);
    expect(existsSync(lock)).toBe(false);
    let sawLock: boolean | undefined;
    const from = generateApprovalId();
    const made = await write(harness, {
      derivedFrom: from,
      derivesFrom: () => {
        sawLock = existsSync(lock);
        return undefined;
      },
    });
    expect(sawLock).toBe(true);
    expect(made.ok && made.rule.derivedFrom).toBe(from);
    expect(allows(harness)).toEqual(["Write(notes/a.md)"]);
  });

  test("a decision that does not stand makes no row and no settings entry", async () => {
    const harness = tempDir();
    const made = await write(harness, {
      derivedFrom: generateApprovalId(),
      derivesFrom: () => "gone",
    });
    expect(made).toEqual({ ok: false, reason: "gone" });
    expect(readStandingRules(harness).state).toBe("absent");
    expect(allows(harness)).toEqual([]);
  });

  test("a check that throws makes no row and no settings entry", async () => {
    const harness = tempDir();
    const made = await write(harness, {
      derivedFrom: generateApprovalId(),
      derivesFrom: () => {
        throw new Error("the approvals cannot be read");
      },
    });
    expect(made).toEqual({ ok: false, reason: "the approvals cannot be read" });
    expect(readStandingRules(harness).state).toBe("absent");
    expect(allows(harness)).toEqual([]);
  });

  test("names the check it is asked under whenever it names its decision", () => {
    const harness = tempDir();
    // A rule named by a decision carries the check: this is a type error.
    // @ts-expect-error derivesFrom is required with derivedFrom
    const unchecked: Parameters<typeof createStandingRule>[0] = {
      harnessDir: harness,
      tool: "Write",
      pattern: "Write(notes/a.md)",
      createdBy: ACTOR,
      reason: "approval",
      expiresAt: new Date(NOW + HOUR).toISOString(),
      now: NOW,
      derivedFrom: generateApprovalId(),
    };
    expect(unchecked.derivedFrom).toBeDefined();
  });

  test("endDerivedRules reads the rules under the lock: a rule written while it waits is ended", async () => {
    const harness = tempDir();
    const ref = generateApprovalId();
    const ledger = standingRulesLedger(harness);
    let ending: ReturnType<typeof endDerivedRules> | undefined;
    const id = mintId("rule", { now: NOW });
    await withLedgerLock(ledger, async () => {
      ending = endDerivedRules({
        harnessDir: harness,
        ref,
        end: true,
        revokedBy: async () => ACTOR,
        now: () => NOW,
      });
      const row: StandingRuleRow = {
        id,
        kind: "allow",
        tool: "Write",
        pattern: "Write(notes/a.md)",
        derivedFrom: ref,
        createdBy: ACTOR,
        reason: "approval",
        createdAt: new Date(NOW).toISOString(),
        expiresAt: new Date(NOW + HOUR).toISOString(),
        state: "active",
      };
      const made = await casAppendLocked(ledger, id, null, row);
      expect(made.ok && made.applied).toBe(true);
      appendSettingsRule(harness, { type: "alwaysAllow", pattern: "Write(notes/a.md)" });
    });
    if (ending === undefined) throw new Error("not started");
    const answer = await ending;
    expect(
      answer.state === "read" && answer.rules.map((r) => [r.row.id, r.ended?.outcome]),
    ).toEqual([[id, "revoked"]]);
    const read = readStandingRules(harness);
    expect(read.state === "present" && read.rows.find((row) => row.id === id)?.state).toBe(
      "revoked",
    );
    expect(allows(harness)).toEqual([]);
  });

  test("endDerivedRules without end names the live rules and changes nothing", async () => {
    const harness = tempDir();
    const ref = generateApprovalId();
    const made = await write(harness, { derivedFrom: ref, derivesFrom: () => undefined });
    if (!made.ok) throw new Error(made.reason);
    let asked = 0;
    const answer = await endDerivedRules({
      harnessDir: harness,
      ref,
      end: false,
      revokedBy: async () => {
        asked += 1;
        return ACTOR;
      },
      now: () => NOW,
    });
    expect(answer.state === "read" && answer.rules.map((r) => [r.row.id, r.ended])).toEqual([
      [made.rule.id, undefined],
    ]);
    expect(asked).toBe(0);
    expect(allows(harness)).toEqual(["Write(notes/a.md)"]);
  });
});

// Root writes a file whatever its mode says.
describe.skipIf(process.getuid?.() === 0)("a rule that ends while its record is closed", () => {
  /** Three rules, one of them due to end first: their ids by pattern, and the record's file. */
  async function three() {
    const harness = tempDir();
    await ruleEnding(harness, "Write(revoked.txt)", NOW + 10 * HOUR);
    await ruleEnding(harness, "Write(ending.txt)", NOW + HOUR);
    await ruleEnding(harness, "Write(kept.txt)", NOW + 10 * HOUR);
    const read = readStandingRules(harness);
    if (read.state !== "present") throw new Error(read.state);
    const ids = new Map(read.rows.map((row) => [row.pattern, row.id]));
    const file = join(harness, segmentRel(standingRulesLedger(harness).records, 1));
    const revoke = (pattern: string) =>
      revokeStandingRule({
        harnessDir: harness,
        id: ids.get(pattern) as string,
        revokedBy: ACTOR,
        now: NOW + 2 * HOUR,
      });
    const loaded = () =>
      loadSettingsRules(harness, { now: () => NOW + 2 * HOUR }).map((rule) => rule.pattern);
    const states = () => {
      const now = readStandingRules(harness);
      return now.state === "present" ? now.rows.map((row) => row.state) : [now.state];
    };
    return { harness, ids, file, revoke, loaded, states };
  }

  test("one revoked and one past its end allow nothing from then on, and stay ended", async () => {
    const t = await three();
    let now = NOW;
    const running = loadSettingsRules(t.harness, { now: () => now });
    chmodSync(t.file, 0o400);
    const answer = await t.revoke("Write(revoked.txt)");
    expect(answer).toMatchObject({ outcome: "revoked", settingsRemoved: true });
    const during = [t.states(), t.loaded(), allows(t.harness)];
    // Asked again, each has ended already, and nothing is due.
    expect(await t.revoke("Write(revoked.txt)")).toMatchObject({ outcome: "ended" });
    expect(await t.revoke("Write(ending.txt)")).toMatchObject({ outcome: "ended" });
    expect(await endExpiredRules(t.harness, NOW + 2 * HOUR)).toBe(0);
    chmodSync(t.file, 0o600);
    const ended = [["revoked", "expired", "active"], ["Write(kept.txt)"], ["Write(kept.txt)"]];
    expect(during).toEqual(ended);
    expect([t.states(), t.loaded(), allows(t.harness)]).toEqual(ended);
    // An entry that comes back by hand is not loaded, and a run already going stopped using it.
    appendSettingsRule(t.harness, { type: "alwaysAllow", pattern: "Write(revoked.txt)" });
    expect(t.loaded()).toEqual(["Write(kept.txt)"]);
    now += 2_000;
    expect(running.map((rule) => [rule.pattern, rule.live?.()])).toEqual([
      ["Write(revoked.txt)", false],
      ["Write(ending.txt)", false],
      ["Write(kept.txt)", true],
    ]);
    const byLines = foldStates(standingRulesLedger(t.harness));
    expect(byLines.ok && [...byLines.objects.values()].map((o) => o.state)).toEqual([
      "active",
      "active",
      "active",
    ]);
  });

  // A folder's mode stops no one on Windows.
  test.skipIf(process.platform === "win32")(
    "one that may be due and whose claims can't be read is named, and the others end",
    async () => {
      const t = await three();
      const id = t.ids.get("Write(ending.txt)") as string;
      const claims = join(t.harness, standingRulesLedger(t.harness).claims);
      const own = join(claims, "gen", id);
      const end = () => endExpiredRules(t.harness, NOW + 11 * HOUR);
      chmodSync(claims, 0);
      const none = await end().then(String, String);
      chmodSync(claims, 0o700);
      expect(none).toContain(`${id}: this rule was not stopped`);
      expect(t.states()).toEqual(["active", "active", "active"]);
      chmodSync(own, 0);
      const some = await end().then(String, String);
      // What a decision made is asked for the same way: which rules can't be read is said.
      const derived = await endDerivedRules({
        harnessDir: t.harness,
        ref: generateApprovalId(),
        end: true,
        revokedBy: async () => ACTOR,
        now: () => NOW,
      });
      chmodSync(own, 0o700);
      expect(some).toContain(`${id}: this rule was not stopped`);
      expect(some).not.toContain(t.harness);
      expect(derived).toMatchObject({ state: "read", anomalies: true, unread: [id] });
      expect(t.states()).toEqual(["expired", "active", "expired"]);
      expect(await end()).toBe(1);
    },
  );

  // A folder's mode stops no one on Windows.
  test.skipIf(process.platform === "win32")(
    "one whose claims can't be read is not revoked, and the answer says so and why",
    async () => {
      const t = await three();
      const id = t.ids.get("Write(revoked.txt)") as string;
      const claims = join(t.harness, standingRulesLedger(t.harness).claims);
      for (const folder of [join(claims, "gen", id), claims]) {
        chmodSync(folder, 0);
        const answer = await t.revoke("Write(revoked.txt)").finally(() => chmodSync(folder, 0o700));
        expect(answer.outcome).toBe("unavailable");
        const { reason } = answer as { reason: string };
        expect(reason).toContain("this rule was not stopped");
        expect(reason).toContain(`gen/${id}/2`);
        expect(reason).not.toContain(t.harness);
      }
      expect(t.states()[0]).toBe("active");
      expect(await t.revoke("Write(revoked.txt)")).toMatchObject({ outcome: "revoked" });
    },
  );
});
