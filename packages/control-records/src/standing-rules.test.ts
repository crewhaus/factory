import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { _setIoTapForTest } from "./io";
import { casAppend, casAppendEachLocked, casAppendLocked, withLedgerLock } from "./ledger";
import { controlPaths } from "./paths";
import {
  PROPOSAL_TTL_MS,
  createStandingRuleReader,
  decisionsLedger,
  proposalState,
  readProposals,
  readStandingRules,
  ruleIsLive,
  standingRuleOf,
  standingRulesLedger,
} from "./standing-rules";
import { plant, removeTempDirs, snapshotTree, tempDir } from "./test-helpers";

afterAll(removeTempDirs);

const T0 = Date.parse("2026-11-12T00:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const PRN = mintId("prn");
const APPR = "appr_0123456789abcdef";

function rule(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    kind: "allow",
    tool: "Write",
    pattern: "Write(notes/a.md)",
    derivedFrom: APPR,
    createdBy: PRN,
    reason: "approval",
    createdAt: iso(T0),
    expiresAt: iso(T0 + 30 * 86_400_000),
    state: "active",
    ...over,
  };
}

describe("the standing-rule ledger", () => {
  test("lives at .crewhaus/run/control/standing-rules.jsonl on the rule machine, beside the shared lock", () => {
    const root = tempDir();
    const ledger = standingRulesLedger(root);
    expect(ledger.records).toEqual({ file: controlPaths(root).standingRulesFile });
    expect(ledger.machine).toBe("rule");
    expect(ledger.lock).toBe(controlPaths(root).lockFile);
    expect(decisionsLedger(root).lock).toBe(ledger.lock);
    expect(decisionsLedger(root).machine).toBe("decision");
    expect(decisionsLedger(root).records).toEqual({ dir: controlPaths(root).decisionsDir });
  });

  test("absent with no file; a read creates nothing", () => {
    const root = tempDir();
    const before = snapshotTree(root);
    expect(readStandingRules(root)).toEqual({ state: "absent" });
    expect(readProposals(root)).toEqual({ state: "absent" });
    expect(snapshotTree(root)).toEqual(before);
  });

  test("unreadable when its place is a directory", () => {
    const root = tempDir();
    mkdirSync(join(root, controlPaths(root).standingRulesFile), { recursive: true });
    expect(readStandingRules(root).state).toBe("unreadable");
  });

  test("a revoked rule reads revoked, and the machine refuses a move back to active", async () => {
    const root = tempDir();
    const ledger = standingRulesLedger(root);
    const id = mintId("rule");
    expect((await casAppend(ledger, id, null, rule(id))).ok).toBe(true);
    const revoked = await casAppend(ledger, id, "active", {
      ...rule(id),
      state: "revoked",
      revokedAt: iso(T0 + 1),
      revokedBy: PRN,
    });
    expect(revoked.ok && revoked.applied).toBe(true);
    const back = await casAppend(ledger, id, "revoked", rule(id));
    expect(back.ok && !back.applied && back.illegal).toBe(true);
    const read = readStandingRules(root);
    if (read.state !== "present") throw new Error(read.state);
    expect(read.rows.map((r) => [r.id, r.state, r.revokedBy])).toEqual([[id, "revoked", PRN]]);
    // The ledger's bookkeeping never reaches a reader.
    expect(Object.keys(read.rows[0] ?? {})).not.toContain("gen");
    expect(Object.keys(read.rows[0] ?? {})).not.toContain("claim");
  });

  test("a row of another shape is left out and reported, never thrown on", () => {
    const root = tempDir();
    const file = join(root, controlPaths(root).standingRulesFile);
    const good = mintId("rule");
    const bad = mintId("rule");
    plant(
      file,
      `${JSON.stringify(rule(good))}\n${JSON.stringify(rule(bad, { createdBy: "local:sam@laptop" }))}\n{ torn\n`,
    );
    const read = readStandingRules(root);
    if (read.state !== "present") throw new Error(read.state);
    expect(read.rows.map((r) => r.id)).toEqual([good]);
    expect(read.anomalies).toEqual([
      `${bad}: the row is not a standing rule`,
      "1 line(s) cannot be read",
    ]);
    // A raw local actor is refused: only a prn_, a keyed digest or a system actor is stored.
    expect(standingRuleOf(rule(bad, { createdBy: "local:sam@laptop" }))).toBeUndefined();
    expect(standingRuleOf(rule(bad, { reason: "because" }))).toBeUndefined();
    expect(standingRuleOf(rule(bad, { createdBy: `local:#${"a".repeat(64)}` }))).toBeDefined();
  });

  test("a rule's times are read only in the form the writers write", () => {
    const id = mintId("rule");
    expect(standingRuleOf(rule(id))).toBeDefined();
    // A date that parses, with a comment holding control characters.
    const commented = "Tue Dec 01 2026 00:00:00 GMT+0000 (\r\u001b[2K x)";
    expect(Number.isFinite(Date.parse(commented))).toBe(true);
    for (const expiresAt of [commented, "2026-12-01T00:00:00Z", "2026-12-01"]) {
      expect({ expiresAt, row: standingRuleOf(rule(id, { expiresAt })) }).toEqual({
        expiresAt,
        row: undefined,
      });
    }
    expect(standingRuleOf(rule(id, { createdAt: commented }))).toBeUndefined();
  });

  test("live means active and before its end; an end that cannot be read has passed", () => {
    const row = standingRuleOf(rule(mintId("rule")));
    if (row === undefined) throw new Error("not a row");
    const ends = Date.parse(row.expiresAt);
    expect(ruleIsLive(row, ends - 1)).toBe(true);
    expect(ruleIsLive(row, ends)).toBe(false);
    expect(ruleIsLive({ ...row, state: "revoked" }, T0)).toBe(false);
    expect(ruleIsLive({ ...row, expiresAt: "soon" }, T0)).toBe(false);
  });

  test("the cached reader answers from its cache for one second, by the injected clock", async () => {
    const root = tempDir();
    let now = T0;
    const read = createStandingRuleReader({ now: () => now });
    expect(read(root).state).toBe("absent");
    const id = mintId("rule");
    await casAppend(standingRulesLedger(root), id, null, rule(id));
    now += 999;
    expect(read(root).state).toBe("absent");
    now += 2;
    expect(read(root).state).toBe("present");
  });
});

describe("casAppendLocked", () => {
  test("one lock covers a compare-and-set on two ledgers that share it", async () => {
    const root = tempDir();
    const dec = mintId("dec");
    const id = mintId("rule");
    const answer = await withLedgerLock(standingRulesLedger(root), async () => {
      const proposal = await casAppendLocked(decisionsLedger(root), dec, null, {
        kind: "standing-rule-proposal",
        createdAt: iso(T0),
        expiresAt: iso(T0 + PROPOSAL_TTL_MS),
        requiredClass: "owner",
        derivedFrom: APPR,
        proposedBy: PRN,
        terms: { ruleKind: "allow", tool: "Write", pattern: "Write(a)", expiresAt: iso(T0) },
        state: "pending",
      });
      const made = await casAppendLocked(standingRulesLedger(root), id, null, rule(id));
      return [proposal.ok && proposal.applied, made.ok && made.applied];
    });
    expect(answer).toEqual([true, true]);
    expect(readProposals(root).state).toBe("present");
    expect(readStandingRules(root).state).toBe("present");
    // Size segments: the requests' directory holds numbered files.
    expect(
      readdirSync(join(root, controlPaths(root).decisionsDir)).every((name) =>
        /^\d{6}\.jsonl$/.test(name),
      ),
    ).toBe(true);
  });

  test("a request may name the session folder its approval is in, as a text", async () => {
    const root = tempDir();
    const plant = (sessionRoot: unknown) =>
      casAppend(decisionsLedger(root), mintId("dec"), null, {
        kind: "standing-rule-proposal",
        createdAt: iso(T0),
        expiresAt: iso(T0 + PROPOSAL_TTL_MS),
        requiredClass: "owner",
        derivedFrom: APPR,
        sessionRoot,
        proposedBy: PRN,
        terms: { ruleKind: "allow", tool: "Write", pattern: "Write(a)", expiresAt: iso(T0) },
        state: "pending",
      });
    for (const value of ["tenants/t1/sessions", "", 7]) await plant(value);
    const read = readProposals(root);
    expect(read.state === "present" && read.rows.map((row) => row.sessionRoot)).toEqual([
      "tenants/t1/sessions",
    ]);
    expect(read.state === "present" && read.anomalies).toHaveLength(2);
  });

  test("the first decision on a request wins by its generation claim", async () => {
    const root = tempDir();
    const ledger = decisionsLedger(root);
    const dec = mintId("dec");
    const pending = {
      kind: "standing-rule-proposal",
      createdAt: iso(T0),
      expiresAt: iso(T0 + PROPOSAL_TTL_MS),
      requiredClass: "owner",
      derivedFrom: APPR,
      proposedBy: PRN,
      terms: { ruleKind: "allow", tool: "Write", pattern: "Write(a)", expiresAt: iso(T0) },
      state: "pending",
    };
    await casAppend(ledger, dec, null, pending);
    const [a, b] = await Promise.all([
      casAppend(ledger, dec, "pending", { ...pending, state: "granted", decision: "grant" }),
      casAppend(ledger, dec, "pending", { ...pending, state: "denied", decision: "deny" }),
    ]);
    const applied = [a, b].filter((x) => x.ok && x.applied);
    expect(applied).toHaveLength(1);
    const claims = join(root, controlPaths(root).claimsDir, "gen", dec);
    expect(readFileSync(join(claims, "2.json"), "utf8")).toContain('"state":"');
  });
});

describe("casAppendEachLocked", () => {
  const RULES = (n: number) => Array.from({ length: n }, () => mintId("rule"));
  /** A harness with a live rule under each id. */
  const withRules = (ids: readonly string[]): string => {
    const root = tempDir();
    const lines = ids.map((id) => `${JSON.stringify(rule(id))}\n`).join("");
    plant(join(root, controlPaths(root).standingRulesFile), lines);
    return root;
  };
  const expired = (id: string, expectState: string | null = "active") => ({
    id,
    expectState,
    next: rule(id, { state: "expired", expiredAt: iso(T0) }),
  });
  const move = (root: string, moves: Parameters<typeof casAppendEachLocked>[1]) =>
    withLedgerLock(standingRulesLedger(root), () =>
      casAppendEachLocked(standingRulesLedger(root), moves),
    );

  test("each object moves once, and the answers stand in the order asked", async () => {
    const [a, b, c, absent] = RULES(4) as [string, string, string, string];
    const root = withRules([a, b, c]);
    const answers = await move(root, [
      expired(c),
      expired(b, "revoked"),
      expired(c),
      expired(absent),
      expired(a),
      { id: b, expectState: "active", next: rule(b, { state: "pending" }) },
    ]);
    expect(
      answers.map((each) => {
        if (!each.ok) return each.code;
        return each.applied ? `moved:${each.record["id"]}` : (each.current?.["state"] ?? "absent");
      }),
    ).toEqual([`moved:${c}`, "active", "expired", "absent", `moved:${a}`, "active"]);
    const read = readStandingRules(root);
    expect(read.state === "present" && read.rows.map(({ id, state }) => [id, state])).toEqual([
      [a, "expired"],
      [b, "active"],
      [c, "expired"],
    ]);
    // Nothing is appended for a move that did not happen.
    const text = readFileSync(join(root, controlPaths(root).standingRulesFile), "utf8");
    expect(text.trimEnd().split("\n")).toHaveLength(5);
  });

  test("the ledger is read as often for many moves as for few", async () => {
    const reads: number[] = [];
    for (const n of [2, 40]) {
      const ids = RULES(n);
      const root = withRules(ids);
      let count = 0;
      _setIoTapForTest({
        read: (_at, length) => {
          if (length > 1) count += 1;
        },
      });
      try {
        await move(
          root,
          ids.map((id) => expired(id)),
        );
      } finally {
        _setIoTapForTest(undefined);
      }
      reads.push(count);
    }
    expect(reads[1]).toBe(reads[0] as number);
  });

  test("a ledger that cannot be read answers every move with that, and nothing is written", async () => {
    const root = tempDir();
    mkdirSync(join(root, controlPaths(root).standingRulesFile), { recursive: true });
    const before = snapshotTree(root);
    const [a, b] = RULES(2) as [string, string];
    const answers = await move(root, [expired(a), expired(b)]);
    expect(answers.map((each) => each.ok)).toEqual([false, false]);
    expect(snapshotTree(root)).toEqual(before);
    expect(await move(root, [])).toEqual([]);
  });

  test("other work of the process gets its turn between many moves", async () => {
    const ids = RULES(350);
    const root = withRules(ids);
    let turns = 0;
    let done = false;
    const turn = (): void => {
      if (done) return;
      turns += 1;
      setImmediate(turn);
    };
    const moved = withLedgerLock(standingRulesLedger(root), async () => {
      setImmediate(turn);
      const answers = await casAppendEachLocked(
        standingRulesLedger(root),
        ids.map((id) => expired(id)),
      );
      done = true;
      return answers;
    });
    expect((await moved).filter((each) => each.ok && each.applied)).toHaveLength(350);
    expect(turns).toBeGreaterThanOrEqual(3);
  }, 20_000);
});

describe("a request to the owner", () => {
  test("reads expired once it has waited past its end, and a read writes nothing", async () => {
    const root = tempDir();
    const dec = mintId("dec");
    await casAppend(decisionsLedger(root), dec, null, {
      kind: "standing-rule-proposal",
      createdAt: iso(T0),
      expiresAt: iso(T0 + PROPOSAL_TTL_MS),
      requiredClass: "owner",
      derivedFrom: APPR,
      proposedBy: PRN,
      terms: { ruleKind: "allow", tool: "Write", pattern: "Write(a)", expiresAt: iso(T0) },
      state: "pending",
    });
    const before = snapshotTree(root);
    const read = readProposals(root);
    if (read.state !== "present") throw new Error(read.state);
    const row = read.rows[0];
    if (row === undefined) throw new Error("no row");
    expect(proposalState(row, T0 + PROPOSAL_TTL_MS)).toBe("pending");
    expect(proposalState(row, T0 + PROPOSAL_TTL_MS + 1)).toBe("expired");
    expect(proposalState({ ...row, state: "granted" }, T0 + PROPOSAL_TTL_MS + 1)).toBe("granted");
    expect(snapshotTree(root)).toEqual(before);
  });
});
