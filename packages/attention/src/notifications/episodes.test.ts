/**
 * What Home remembers of a condition, claim by claim: whoever comes second uses the first
 * one's episode and level; a claim that cannot be read now ends nothing; one with no episode,
 * and a file that holds no claim, make way for one that has; and levels nobody's episode owns
 * are removed.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listClaims, publishClaim, readClaim } from "@crewhaus/control-records";
import { NOW, tempRoot } from "../__test__/fleet";
import { ALL_REACH, H, allOff, harnessesOf, home, ruleOn } from "../__test__/notify";
import { openMemory } from "./episodes";
import { type Plan, type PlannedNotice, type Remembered, planNotices } from "./plan";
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

describe("a harness that goes on failing for a cause", () => {
  test("starts again only when every failure that was told is over", async () => {
    const { planOf, open } = fixture();
    const key = `att_${"0".repeat(26)}`;
    /** A plan that finds the harness's open failures between these times. */
    const failing = (since: number, latest: number): Plan => ({
      ...planOf(0),
      notices: [{ stateKey: key } as PlannedNotice],
      conditions: [{ key }],
      causes: [
        { key, kind: "credential", harnesses: [{ harness: H[0], since, latest, newest: latest }] },
      ],
    });
    const rises: Array<number | undefined> = [];
    for (const [since, latest] of [
      [1, 1],
      [1, 5],
      // The oldest runs a harness's records keep go first: the others were told all the same.
      [3, 7],
      [8, 9],
      [8, 9],
    ] as const) {
      const memory = open();
      await memory.advance(failing(since, latest), always);
      rises.push(open().remembered().episodes.get(key)?.rise);
    }
    expect(rises).toEqual([1, 1, 1, 2, 2]);
  });
});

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
    await open().forget(planOf(0));
    expect(claims()).toEqual([]);
    const other = open();
    await other.advance(planOf(1), always);
    await slow.forget(planOf(0));
    const read = readClaim(ledger, stateClaimOf(KEY));
    expect(read.ok && read.content.record["id"]).toBe(other.remembered().episodes.get(KEY)?.id);
  });
});

describe("the claims themselves", () => {
  test("a fall is a level that keeps the rise; only the newest level stays", async () => {
    const { planOf, open, claims } = fixture();
    const first = open();
    await first.advance(planOf(2), always);
    await first.forget(planOf(2));
    const id = first.remembered().episodes.get(KEY)?.id;
    const seen: Array<[boolean, number | undefined, string[]]> = [];
    for (const incidents of [1, 3, 2, 3]) {
      const memory = open();
      const changed = await memory.advance(planOf(incidents), () => false);
      await memory.forget(planOf(incidents));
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
      await memory.forget(planOf(incidents));
      expect(claims()).toEqual(incidents > 0 ? [stateClaimOf(KEY)] : []);
      expect(open().remembered().episodes.size).toBe(incidents);
      expect(warnings).toEqual([]);
    }
  });

  test("one that cannot be read now is never taken for one that ended", async () => {
    const { planOf, open, claims, fileOf, warnings } = fixture();
    const memory = open();
    await memory.advance(planOf(1), always);
    await memory.advance(planOf(2), always);
    const kept = claims();
    expect(kept).toHaveLength(2);
    // A folder in its place cannot be read by anyone, whoever runs this.
    const file = fileOf(stateClaimOf(KEY));
    renameSync(file, `${file}.kept`);
    mkdirSync(file);
    const blind = open();
    // Its notice waits, and nothing of it is removed, whether it seems to hold or not. The
    // warning names the file.
    expect(await blind.advance(planOf(2), always)).toBe(false);
    expect(warnings).toEqual([expect.stringContaining("could not be remembered")]);
    expect(warnings[0]).toContain(`${stateClaimOf(KEY)}.json`);
    await blind.forget(planOf(0));
    expect(claims()).toEqual(kept);
    rmdirSync(file);
    renameSync(`${file}.kept`, file);
    expect(open().remembered()).toEqual(memory.remembered());
  });

  test("a file that holds no claim any more makes way, and the condition is told again", async () => {
    for (const text of ["", "{ torn", '{"v":1}', "[]"]) {
      const { planOf, open, claims, fileOf, warnings } = fixture();
      const memory = open();
      await memory.advance(planOf(1), always);
      const before = memory.remembered().episodes.get(KEY)?.id;
      writeFileSync(fileOf(stateClaimOf(KEY)), text);
      const next = open();
      expect(next.remembered().episodes.size).toBe(0);
      expect(await next.advance(planOf(1), always)).toBe(true);
      const id = next.remembered().episodes.get(KEY)?.id as string;
      expect(id).toMatch(/^[0-9a-f]{16}$/);
      expect(id).not.toBe(before as string);
      expect(open().remembered()).toEqual(next.remembered());
      // The same for one whose condition is over: nothing of it stays.
      writeFileSync(fileOf(stateClaimOf(KEY)), text);
      const last = open();
      await last.advance(planOf(0), always);
      await last.forget(planOf(0));
      expect(claims()).toEqual([]);
      expect(warnings).toEqual([]);
    }
  });

  test("levels of an episode that is over are removed; those of one that holds stay", async () => {
    const { planOf, open, claims, ledger, fileOf } = fixture();
    const orphan = `level/${"0".repeat(16)}-7`;
    publishClaim(ledger, orphan, { id: "0".repeat(16), count: 3, rise: 2 });
    const memory = open();
    await memory.advance(planOf(1), always);
    await memory.advance(planOf(2), always);
    await memory.forget(planOf(2));
    expect(claims()).toHaveLength(2);
    expect(claims()).not.toContain(orphan);
    await open().forget(planOf(0));
    expect(claims()).toEqual([]);
    expect(readdirSync(join(fileOf("state/x"), ".."))).toEqual([]);
  });
});
