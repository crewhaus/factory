/**
 * What Home remembers of a condition, claim by claim: whoever comes second uses the first
 * one's episode and level; a claim that cannot be read ends nothing; a claim with no episode
 * makes way for one that has; and levels nobody's episode owns are removed.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listClaims, publishClaim, readClaim } from "@crewhaus/control-records";
import { NOW, tempRoot } from "../__test__/fleet";
import { ALL_REACH, H, allOff, harnessesOf, home, ruleOn } from "../__test__/notify";
import { openMemory } from "./episodes";
import { type Plan, type Remembered, planNotices } from "./plan";
import { notificationsLedger, stateClaimOf } from "./records";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const KEY = `incident-opened:${H[0]}:open`;

function fixture() {
  const t = tempRoot();
  cleanups.push(t.cleanup);
  const ledger = notificationsLedger(t.root);
  const warnings: string[] = [];
  /** A plan over `incidents` open incidents, told to Home's webhook. */
  const planOf = (incidents: number, remembered?: Remembered): Plan =>
    planNotices({
      now: NOW,
      home: home({ rules: ruleOn("incident-opened", ["webhook"], allOff) }),
      recipients: [],
      records: new Map(),
      harnesses: harnessesOf(1),
      attention: [],
      signals: [
        {
          harnessId: H[0],
          specName: "harness-a",
          groups: [],
          procState: null,
          evalHealthy: null,
          openIncidents: incidents,
          overdueDreams: [],
          recentExits: [],
          budgetUsedRatio: null,
          credentialProbeFailed: false,
        },
      ],
      reach: ALL_REACH,
      ...(remembered !== undefined ? { remembered } : {}),
    });
  const open = () => openMemory(ledger, (m) => warnings.push(m));
  const claims = (): string[] =>
    ["state", "level"].flatMap((kind) => {
      const listed = listClaims(ledger, kind);
      return listed.ok ? listed.names : [listed.reason];
    });
  const fileOf = (claim: string) => join(t.root, "notifications", "claims", `${claim}.json`);
  return { ledger, warnings, planOf, open, claims, fileOf };
}
const always = () => true;
const never = () => false;

describe("two processes that see a condition at once", () => {
  test("use one episode, the first one's, and one level for each change of its count", async () => {
    const { planOf, open, claims, warnings } = fixture();
    const [a, b] = [open(), open()];
    expect(await a.advance(planOf(1), always)).toBe(true);
    expect(await b.advance(planOf(1), always)).toBe(true);
    const episode = a.remembered().episodes.get(KEY);
    expect(episode).toEqual({ id: expect.stringMatching(/^[0-9a-f]{16}$/), rise: 1 });
    expect(b.remembered()).toEqual(a.remembered());

    // Both read the count rise from what they each hold: the second uses the first's level.
    const [c, d] = [open(), open()];
    expect([await c.advance(planOf(2), always), await d.advance(planOf(2), always)]).toEqual([
      true,
      true,
    ]);
    expect(c.remembered().episodes.get(KEY)).toEqual({ id: episode?.id as string, rise: 2 });
    expect(d.remembered()).toEqual(c.remembered());
    expect(claims()).toEqual([stateClaimOf(KEY), `level/${episode?.id}-2`]);
    // The same count again changes nothing, and a plan made with it says so.
    expect(await open().advance(planOf(2), always)).toBe(false);
    expect(warnings).toEqual([]);
  });

  test("an episode another process began since is not ended with one's own", async () => {
    const { planOf, open, claims, ledger } = fixture();
    const slow = open();
    await slow.advance(planOf(1), always);
    // It cleared and came back while this process was still at its tick.
    await open().forget(planOf(0), never);
    expect(claims()).toEqual([]);
    const other = open();
    await other.advance(planOf(1), always);
    await slow.forget(planOf(0), never);
    const read = readClaim(ledger, stateClaimOf(KEY));
    expect(read.ok && read.content.record["id"]).toBe(other.remembered().episodes.get(KEY)?.id);
  });
});

describe("the claims themselves", () => {
  test("a fall is a level that keeps the rise; only the newest level stays", async () => {
    const { planOf, open, claims } = fixture();
    const first = open();
    await first.advance(planOf(2), always);
    await first.forget(planOf(2), never);
    const id = first.remembered().episodes.get(KEY)?.id;
    const seen: Array<[boolean, number | undefined, string[]]> = [];
    for (const incidents of [1, 3, 2, 3]) {
      const memory = open();
      const changed = await memory.advance(planOf(incidents), never);
      await memory.forget(planOf(incidents), never);
      seen.push([changed, memory.remembered().episodes.get(KEY)?.rise, claims().slice(1)]);
    }
    expect(seen).toEqual([
      [false, 1, [`level/${id}-2`]],
      [true, 3, [`level/${id}-3`]],
      [false, 3, [`level/${id}-4`]],
      [true, 5, [`level/${id}-5`]],
    ]);
  });

  test("one with no episode makes way for one that has, or for none once it cleared", async () => {
    for (const incidents of [1, 0]) {
      const { planOf, open, claims, ledger, warnings } = fixture();
      expect(publishClaim(ledger, stateClaimOf(KEY), { key: KEY }).ok).toBe(true);
      const memory = open();
      expect(memory.remembered().episodes.size).toBe(0);
      expect(await memory.advance(planOf(incidents), always)).toBe(incidents > 0);
      await memory.forget(planOf(incidents), never);
      expect(claims()).toEqual(incidents > 0 ? [stateClaimOf(KEY)] : []);
      expect(open().remembered().episodes.size).toBe(incidents);
      expect(warnings).toEqual([]);
    }
  });

  test("one that cannot be read is never taken for one that ended", async () => {
    const { planOf, open, claims, fileOf, warnings } = fixture();
    const memory = open();
    await memory.advance(planOf(1), always);
    await memory.advance(planOf(2), always);
    const kept = claims();
    expect(kept).toHaveLength(2);
    const text = readFileSync(fileOf(stateClaimOf(KEY)), "utf8");
    writeFileSync(fileOf(stateClaimOf(KEY)), "{ torn");
    const blind = open();
    // Its notice waits, and nothing of it is removed, whether it seems to hold or not.
    expect(await blind.advance(planOf(2), always)).toBe(false);
    expect(warnings).toEqual([expect.stringContaining("could not be remembered")]);
    await blind.forget(planOf(0), never);
    expect(claims()).toEqual(kept);
    writeFileSync(fileOf(stateClaimOf(KEY)), text);
    expect(open().remembered()).toEqual(memory.remembered());
  });

  test("levels of an episode that is over are removed; what the caller keeps stays", async () => {
    const { planOf, open, claims, ledger, fileOf } = fixture();
    const orphan = `level/${"0".repeat(16)}-7`;
    publishClaim(ledger, orphan, { id: "0".repeat(16), count: 3, rise: 2 });
    const memory = open();
    await memory.advance(planOf(1), always);
    await memory.advance(planOf(2), always);
    await memory.forget(planOf(0), always);
    expect(claims()).toHaveLength(2);
    expect(claims()).not.toContain(orphan);
    await open().forget(planOf(0), never);
    expect(claims()).toEqual([]);
    expect(readdirSync(join(fileOf("state/x"), ".."))).toEqual([]);
  });
});
