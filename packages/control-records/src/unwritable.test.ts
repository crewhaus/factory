/** A claim stands whatever happens to its line: what ends something relies on it, and what allows something asks first. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import {
  appendClaim,
  casAppend,
  casAppendForLine,
  casAppendForLineLocked,
  decisionsLedger,
  delegationsLedger,
  deploymentsLedger,
  dropSegmentsBefore,
  foldStanding,
  foldStates,
  moveRefusal,
  movedSince,
  publishForLine,
  readClaim,
  readDelegations,
  readDeployments,
  readProposals,
  readStandingRules,
  segmentRel,
  standingRulesLedger,
  withLedgerLock,
  writeOwedMoves,
} from "./index";
import { _setLedgerSeamsForTest } from "./ledger";

const roots: string[] = [];
afterEach(() => _setLedgerSeamsForTest(undefined));
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

/** A ledger that holds one pending object, and its file. */
async function ledgerWith(id: string) {
  const dir = mkdtempSync(join(tmpdir(), "unwritable-"));
  roots.push(dir);
  const ledger = decisionsLedger(dir);
  expect(await casAppend(ledger, id, null, { state: "pending" })).toMatchObject({ applied: true });
  return { ledger, file: join(dir, segmentRel(ledger.records, 1)) };
}

// Root writes a file whatever its mode says.
describe.skipIf(process.getuid?.() === 0)("while a ledger can take no line", () => {
  test("a move and a claim that ask first are refused, and what is asked next is made", async () => {
    const id = mintId("dec");
    const { ledger, file } = await ledgerWith(id);
    const claim = "agreement/a1";
    const take = () => publishForLine(ledger, claim, { id });
    chmodSync(file, 0o400);
    const refused = await casAppendForLine(ledger, id, "pending", { state: "granted" });
    expect(refused).toMatchObject({ ok: false, code: "permission-denied" });
    expect("claimed" in refused).toBe(false);
    expect(take()).toMatchObject({ ok: false, code: "permission-denied" });
    chmodSync(file, 0o600);
    for (const name of [`gen/${id}/2`, claim]) {
      expect(readClaim(ledger, name)).toMatchObject({ ok: false, code: "not-found" });
    }
    expect(await casAppendForLine(ledger, id, "pending", { state: "denied" })).toMatchObject({
      applied: true,
      gen: 2,
    });
    expect(take()).toMatchObject({ ok: true });
    // A claim that is there is answered as such.
    chmodSync(file, 0o400);
    expect(take()).toMatchObject({ ok: false, code: "exists" });
    chmodSync(file, 0o600);
  });

  test("a move and a claim that don't ask stand, and the next writer adds their lines", async () => {
    const id = mintId("dec");
    const { ledger, file } = await ledgerWith(id);
    const claim = { claim: "agreement/a1", record: { id: mintId("dec"), state: "pending" } };
    chmodSync(file, 0o400);
    const ended = await casAppend(ledger, id, "pending", { state: "denied" });
    expect(ended).toMatchObject({ ok: false, claimed: true });
    expect(await appendClaim(ledger, claim)).toMatchObject({ ok: false });
    chmodSync(file, 0o600);
    expect(await casAppend(ledger, id, "pending", { state: "granted" })).toMatchObject({
      applied: false,
      current: { state: "denied" },
    });
    expect(await appendClaim(ledger, claim)).toMatchObject({ won: false, repaired: true });
  });

  test("a claimed move is what is read and what the next move starts from, before its line and after", async () => {
    const id = mintId("dec");
    const { ledger, file } = await ledgerWith(id);
    const stateIn = (fold: typeof foldStates) => {
      const read = fold(ledger);
      return read.ok ? read.objects.get(id)?.state : read.reason;
    };
    chmodSync(file, 0o400);
    expect(await casAppend(ledger, id, "pending", { state: "granted" })).toMatchObject({
      claimed: true,
    });
    expect([stateIn(foldStates), stateIn(foldStanding)]).toEqual(["pending", "granted"]);
    expect(foldStanding(ledger)).toMatchObject({ owed: [id] });
    // Whoever is second is told what stands, whatever they ask for.
    for (const state of ["granted", "denied"]) {
      expect(await casAppendForLine(ledger, id, "pending", { state })).toMatchObject({
        applied: false,
        current: { state: "granted" },
      });
    }
    // A spend waits for its line; an end does not, and follows the claimed grant.
    const spend = await casAppendForLine(ledger, id, "granted", { state: "consumed" });
    expect(spend).toMatchObject({ ok: false, code: "permission-denied" });
    expect("claimed" in spend).toBe(false);
    expect(await casAppend(ledger, id, "granted", { state: "superseded" })).toMatchObject({
      claimed: true,
    });
    expect(stateIn(foldStanding)).toBe("superseded");
    expect(await writeOwedMoves(ledger)).toBe(0);
    chmodSync(file, 0o600);
    expect(await writeOwedMoves(ledger)).toBe(1);
    expect(stateIn(foldStates)).toBe("superseded");
    expect(foldStanding(ledger)).toMatchObject({ owed: [], anomalies: [] });
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines.map((line) => JSON.parse(line).state)).toEqual([
      "pending",
      "granted",
      "superseded",
    ]);
    expect(await writeOwedMoves(ledger)).toBe(0);
  });

  test("a request to the owner that is answered by a claim alone reads as answered", async () => {
    const dir = mkdtempSync(join(tmpdir(), "unwritable-"));
    roots.push(dir);
    const ledger = decisionsLedger(dir);
    const id = mintId("dec");
    const actor = `local:#${"a".repeat(64)}`;
    const row = {
      id,
      kind: "standing-rule-proposal",
      createdAt: "2026-11-10T00:00:00.000Z",
      expiresAt: "2099-01-01T00:00:00.000Z",
      requiredClass: "owner",
      derivedFrom: `appr_${"b".repeat(16)}`,
      proposedBy: actor,
      terms: {
        ruleKind: "allow",
        tool: "Write",
        pattern: "Write(a.md)",
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
      state: "pending",
    };
    await casAppend(ledger, id, null, row);
    const since = (gen: number) =>
      [...movedSince(ledger, [[id, gen]]).values()].map((r) => r["state"]);
    expect([since(0), since(1)]).toEqual([["pending"], []]);
    const file = join(dir, segmentRel(ledger.records, 1));
    chmodSync(file, 0o400);
    await casAppend(ledger, id, "pending", { ...row, state: "denied", decision: "deny" });
    chmodSync(file, 0o600);
    const read = readProposals(dir);
    expect(read.state === "present" && read.rows.map((r) => r.state)).toEqual(["denied"]);
    expect([since(1), since(2)]).toEqual([["denied"], []]);
  });

  test("whether an object can be moved is asked without writing: the line, the lock and the claim", async () => {
    const id = mintId("dec");
    const { ledger, file } = await ledgerWith(id);
    expect(await moveRefusal(ledger, id)).toBeUndefined();
    expect(await moveRefusal(ledger, mintId("dec"))).toBeUndefined();
    const before = readFileSync(file, "utf8");
    chmodSync(file, 0o400);
    expect(await moveRefusal(ledger, id)).toMatchObject({ code: "permission-denied" });
    chmodSync(file, 0o600);
    if (process.platform === "win32") return;
    const claims = join(ledger.root, ledger.claims, "gen", id);
    for (const [folder, named] of [
      [claims, `gen/${id}/2.json`],
      [join(ledger.root, dirname(ledger.lock)), ledger.lock],
    ] as const) {
      chmodSync(folder, 0o500);
      const refused = await moveRefusal(ledger, id);
      chmodSync(folder, 0o700);
      expect(refused?.reason).toContain(named);
      expect(refused?.reason).not.toContain(ledger.root);
    }
    expect(existsSync(join(claims, "2.json"))).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("one that asks keeps to its precondition, and one under a lock already held asks too", async () => {
    const [id, other] = [mintId("dec"), mintId("dec")];
    const { ledger, file } = await ledgerWith(id);
    const alone = { inState: "granted", exactly: [] };
    const put = (precondition?: typeof alone) =>
      casAppendForLine(ledger, id, "pending", { state: "granted" }, precondition);
    const held = () =>
      withLedgerLock(ledger, () =>
        casAppendForLineLocked(ledger, other, "pending", { state: "granted" }),
      );
    await casAppend(ledger, other, null, { state: "pending" });
    chmodSync(file, 0o400);
    expect(await held()).toMatchObject({ ok: false, code: "permission-denied" });
    chmodSync(file, 0o600);
    expect(readClaim(ledger, `gen/${other}/2`).ok).toBe(false);
    expect(await held()).toMatchObject({ applied: true, gen: 2 });
    expect(await put(alone)).toMatchObject({ applied: false, precondition: "changed" });
    expect(readClaim(ledger, `gen/${id}/2`).ok).toBe(false);
    expect(await put()).toMatchObject({ applied: true, gen: 2 });
  });

  test("a move whose line fails once it is claimed says that it is claimed", async () => {
    const id = mintId("dec");
    const { ledger, file } = await ledgerWith(id);
    _setLedgerSeamsForTest({ afterClaim: () => chmodSync(file, 0o400) });
    const answer = await casAppend(ledger, id, "pending", { state: "granted" });
    chmodSync(file, 0o600);
    expect(answer).toMatchObject({ ok: false, claimed: true });
  });
});

test("an object whose lines went with their segment is answered as it was, and never moved again", async () => {
  const id = mintId("dec");
  const { ledger, file } = await ledgerWith(id);
  await casAppend(ledger, id, "pending", { state: "granted" });
  // The next segment holds another object only.
  const next = join(ledger.root, segmentRel(ledger.records, 2));
  writeFileSync(next, `${JSON.stringify({ id: mintId("dec"), state: "pending" })}\n`);
  expect(await dropSegmentsBefore(ledger, 2)).toMatchObject({ ok: true });
  expect(existsSync(file)).toBe(false);
  for (const put of [casAppend, casAppendForLine]) {
    expect(await put(ledger, id, "granted", { state: "consumed" })).toMatchObject({
      applied: false,
      current: { state: "granted" },
    });
  }
  expect(readClaim(ledger, `gen/${id}/3`).ok).toBe(false);
});

describe("an object whose newest claim can't be read", () => {
  /** Damage the claim after `id`'s newest line. */
  function damage(ledger: ReturnType<typeof decisionsLedger>, id: string, gen: number): void {
    const file = join(ledger.root, ledger.claims, "gen", id, `${gen}.json`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "{");
  }

  test("is not moved, and says why", async () => {
    const id = mintId("dec");
    const { ledger } = await ledgerWith(id);
    damage(ledger, id, 2);
    const fold = foldStanding(ledger);
    expect(fold.ok && [...fold.unread.keys()]).toEqual([id]);
    // A reader that kept its last line is told nothing new.
    expect(movedSince(ledger, [[id, 1]]).size).toBe(0);
    for (const put of [casAppend, casAppendForLine]) {
      expect(await put(ledger, id, "pending", { state: "denied" })).toMatchObject({
        ok: false,
        unread: true,
      });
    }
    expect(await moveRefusal(ledger, id)).toMatchObject({ ok: false });
    // A claim of another object, or of a move its machine refuses, is no move of this one.
    const [other, odd] = [mintId("dec"), mintId("dec")];
    for (const [of, record] of [
      [other, { id, gen: 2, state: "granted" }],
      [odd, { id: odd, gen: 2, state: "consumed" }],
    ] as const) {
      await casAppend(ledger, of, null, { state: "pending" });
      expect(publishForLine(ledger, `gen/${of}/2`, record)).toMatchObject({ ok: true });
      expect(await casAppend(ledger, of, "pending", { state: "denied" })).toMatchObject({
        unread: true,
      });
    }
  });

  test("allows nothing: a standing rule, a delegation rule, and what an active build allows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "unread-"));
    roots.push(dir);
    const at = "2026-11-10T00:00:00.000Z";
    const [rule, delegation, dep] = [mintId("rule"), mintId("rule"), mintId("dep")];
    const hex = "a".repeat(64);
    await casAppend(standingRulesLedger(dir), rule, null, {
      kind: "allow",
      tool: "Write",
      pattern: "Write(a.md)",
      createdBy: `local:#${hex}`,
      reason: "approval",
      createdAt: at,
      expiresAt: "2099-01-01T00:00:00.000Z",
      state: "active",
    });
    await casAppend(delegationsLedger(dir), delegation, null, {
      v: 1,
      at,
      state: "enabled",
      kind: "delegate",
      action: "merge",
      revision: 1,
      scope: { harness: "hrn_0123456789abcdef" },
      terms: { days: 7 },
      termsDigest: hex,
      ceilingDigest: `sha256:${hex}`,
      policyRevision: `sha256:${hex}`,
      consequencesDigest: hex,
      expiresAt: "2099-01-01T00:00:00.000Z",
      owner: `local:#${hex}`,
      cmd: mintId("cmd"),
    });
    await casAppend(deploymentsLedger(dir), dep, null, { state: "prepared" });
    await casAppend(deploymentsLedger(dir), dep, "prepared", { state: "active", activatedAt: at });
    const rows = () =>
      [readStandingRules(dir), readDelegations(dir)].map((read) =>
        read.state === "present" ? [read.rows.length, read.anomalies.length] : read,
      );
    const sound = rows();
    expect(sound[0]).toEqual([1, 0]);
    expect(readDeployments(dir)).toMatchObject({ state: "present", active: { id: dep } });
    damage(standingRulesLedger(dir), rule, 2);
    damage(delegationsLedger(dir), delegation, 2);
    damage(deploymentsLedger(dir), dep, 3);
    expect(rows()).toEqual([
      [0, 1],
      [0, 1],
    ]);
    // What ends rules is told which it can't end.
    for (const [read, id] of [
      [readStandingRules(dir), rule],
      [readDelegations(dir), delegation],
    ] as const) {
      expect(read.state === "present" && [...(read.unread?.keys() ?? [])]).toEqual([id]);
    }
    expect(sound[1]).toEqual([1, 0]);
    expect(readDeployments(dir).state).toBe("unreadable");
  });
});

// A folder's mode stops no one on Windows, and root writes whatever a mode says.
describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a lock", () => {
  test("that can't be taken is answered by its place, and what is asked next is made", async () => {
    const id = mintId("dec");
    const { ledger } = await ledgerWith(id);
    const folder = join(ledger.root, dirname(ledger.lock));
    const grant = () => casAppendForLine(ledger, id, "pending", { state: "granted" });
    chmodSync(folder, 0o500);
    const refused = await grant().finally(() => chmodSync(folder, 0o700));
    expect(refused).toMatchObject({ ok: false, path: ledger.lock });
    expect("claimed" in refused).toBe(false);
    const { reason } = refused as { reason: string };
    expect(reason).toContain(ledger.lock);
    expect(reason).not.toContain(ledger.root);
    expect(await grant()).toMatchObject({ applied: true, gen: 2 });
  });
});

test("what goes wrong once the lock is held is thrown on, and never called a lock", async () => {
  const id = mintId("dec");
  const { ledger } = await ledgerWith(id);
  _setLedgerSeamsForTest({
    afterFold: () => {
      throw new Error("stopped here");
    },
  });
  await expect(casAppendForLine(ledger, id, "pending", { state: "granted" })).rejects.toThrow(
    "stopped here",
  );
});
