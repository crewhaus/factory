/**
 * The owner's approval of a creator's settings: only an owner decides it, a grant writes the
 * settings once, and a stale one writes nothing.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ensureAccessSetUp, loadAccessSnapshot } from "@crewhaus/access-control";
import { mintId } from "@crewhaus/control-contract";
import {
  type AgreementApprovalRow,
  type LedgerRecord,
  casAppend,
  decisionsLedger,
  readAgreementApprovals,
  readClaim,
  readProposals,
  segmentRel,
} from "@crewhaus/control-records";
import { _setLedgerSeamsForTest } from "../../control-records/src/ledger";
import {
  type AgreementApply,
  type AgreementApprovalPort,
  GRANT_KEPT,
  GRANT_NOT_READ,
  fileAgreementApproval,
  finishAgreementApprovals,
  mayApproveAgreement,
  withdrawAgreementApprovals,
} from "./agreement-approvals";
import type { DecisionActor } from "./decisions";
import { IDENTITY, NOW, plantProjection, removeTempDirs, rig } from "./test-helpers";

afterAll(removeTempDirs);

const DIGEST = `sha256:${"a".repeat(64)}`;
const as = (principal: string, extra: Partial<{ service: true }> = {}) =>
  ({ kind: "principal", principal, ...extra }) as DecisionActor;
const LOCAL: DecisionActor = { kind: "local", identity: IDENTITY };

/** A spec with a revision: the settings are written once, and only at the revision named. */
function fakeSpec() {
  const spec = {
    rev: DIGEST,
    applied: false,
    commits: 0,
    crashAfter: false,
    crashBefore: false,
    /** The folder cannot be read; it reads and cannot be written; the spec refuses the text. */
    blind: false,
    locked: false,
    refuses: false,
  };
  const read = (row: AgreementApprovalRow): AgreementApply =>
    spec.blind
      ? { state: "unwritable", reason: "EACCES" }
      : spec.applied
        ? { state: "applied" }
        : spec.rev === row.subject.specRev
          ? { state: "ready" }
          : { state: "stale", reason: "The settings changed." };
  const port: AgreementApprovalPort = {
    read: async (_dir, row) => read(row),
    commit: async (_dir, row) => {
      if (spec.crashBefore) throw new Error("crashed");
      const now = read(row);
      if (now.state !== "ready") return now;
      if (spec.locked) return { state: "unwritable", reason: "EACCES" };
      if (spec.refuses) return { state: "refused", reason: "holds a placeholder" };
      spec.applied = true;
      spec.commits += 1;
      if (spec.crashAfter) throw new Error("crashed");
      return { state: "applied" };
    },
  };
  return { spec, port };
}

const subject = {
  crs: mintId("crs"),
  specRev: DIGEST,
  rows: ["publish", "tools"],
  rowsDigest: DIGEST,
};
const CREATOR = mintId("prn");
const ask = (harness: string, bindingDigest = DIGEST, proposedBy = CREATOR, more = {}) =>
  fileAgreementApproval(harness, {
    subject,
    bindingDigest,
    proposedBy,
    now: NOW,
    applied: false,
    ...more,
  });

function setUp(options: { readonly governed?: boolean } = {}) {
  const { spec, port } = fakeSpec();
  const r = rig({ agreements: port });
  const owner = mintId("prn");
  const maintainer = mintId("prn");
  if (options.governed !== false) {
    plantProjection(r.harness, owner, [{ principal: maintainer, decide: "maintainer" }]);
  }
  const decide = (ref: string, actor: DecisionActor, choice: "grant" | "deny" = "grant") =>
    r.service.decisions.resolve({ harnessDir: r.harness, ref, choice, actor, via: "home" });
  return { ...r, spec, port, owner, maintainer, decide };
}

const rowOf = (harness: string, id: string): AgreementApprovalRow => {
  const read = readAgreementApprovals(harness);
  const row = read.state === "present" ? read.rows.find((r) => r.id === id) : undefined;
  if (row === undefined) throw new Error("no such decision");
  return row;
};

describe("an owner's approval of what a creator chose", () => {
  test("the owner's grant writes the settings once, and the decision is spent", async () => {
    const r = setUp();
    const id = await ask(r.harness);
    const answer = await r.decide(id, as(r.owner));
    expect([answer.outcome, answer.agreement?.state]).toEqual(["decided", "consumed"]);
    expect(r.spec.commits).toBe(1);
    expect(rowOf(r.harness, id)).toMatchObject({
      state: "consumed",
      decision: "grant",
      decidedByPrincipal: r.owner,
    });
    expect((await r.decide(id, as(r.owner))).outcome).toBe("already-decided");
    expect(r.spec.commits).toBe(1);
    // The other readers of the ledger pass over it.
    expect(readProposals(r.harness)).toMatchObject({ rows: [], anomalies: [] });
  });

  // Root writes a file whatever its mode says.
  test.skipIf(process.getuid?.() === 0)(
    "while the decisions can take no line, the owner's answer says so, and the next one decides",
    async () => {
      const r = setUp();
      const id = await ask(r.harness);
      const file = join(r.harness, segmentRel(decisionsLedger(r.harness).records, 1));
      chmodSync(file, 0o400);
      const answer = await r.decide(id, as(r.owner));
      // Nor is the request that waits taken back for one that can't be asked.
      const other = ask(r.harness, `sha256:${"b".repeat(64)}`);
      await expect(other).rejects.toThrow("the owner could not be asked");
      chmodSync(file, 0o600);
      expect(readClaim(decisionsLedger(r.harness), `gen/${id}/2`).ok).toBe(false);
      expect([answer.outcome, answer.agreement?.state]).toEqual(["unavailable", "pending"]);
      expect(answer.reason).toContain("nothing was changed");
      expect(r.spec.commits).toBe(0);
      expect((await r.decide(id, as(r.owner), "deny")).outcome).toBe("decided");
      expect(rowOf(r.harness, id).state).toBe("denied");
    },
  );

  // Root writes a file whatever its mode says.
  test.skipIf(process.getuid?.() === 0)(
    "a grant that is claimed stands while its line can't be written, and granting it once more finishes it",
    async () => {
      const r = setUp();
      const id = await ask(r.harness);
      const file = join(r.harness, segmentRel(decisionsLedger(r.harness).records, 1));
      _setLedgerSeamsForTest({ afterClaim: () => chmodSync(file, 0o400) });
      const first = await r
        .decide(id, as(r.owner))
        .finally(() => _setLedgerSeamsForTest(undefined));
      expect(first.outcome).toBe("unavailable");
      expect(first.reason).toContain("Your approval is kept");
      expect(rowOf(r.harness, id).state).toBe("granted");
      // The same again, and another's no, while it is still closed.
      const second = await r.decide(id, as(r.owner));
      const no = await r.decide(id, as(r.owner), "deny");
      expect([second.outcome, no.outcome]).toEqual(["unavailable", "already-decided"]);
      expect(no.agreement?.state).toBe("granted");
      for (const answer of [first, second, no]) {
        expect(answer.reason ?? "").not.toContain("nothing was changed");
      }
      expect(r.spec.commits).toBe(0);
      chmodSync(file, 0o600);
      expect((await r.decide(id, as(r.owner))).outcome).toBe("decided");
      expect([r.spec.commits, rowOf(r.harness, id).state]).toEqual([1, "consumed"]);
    },
  );

  // A folder's mode stops no one on Windows, and root writes whatever a mode says.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a grant whose settings wait writes nothing to the spec while its record can't be locked",
    async () => {
      const r = setUp();
      const id = await ask(r.harness);
      r.spec.crashBefore = true;
      await expect(r.decide(id, as(r.owner))).rejects.toThrow("crashed");
      r.spec.crashBefore = false;
      const control = join(r.harness, ".crewhaus", "run", "control");
      chmodSync(control, 0o500);
      const kept = await r.decide(id, as(r.owner));
      const finished = await finishAgreementApprovals(r.harness, r.port, () => r.clock.now);
      chmodSync(control, 0o700);
      expect([kept.outcome, finished, r.spec.commits]).toEqual(["unavailable", 0, 0]);
      expect(kept.reason).toContain("can't be locked");
      expect(kept.reason).not.toContain(r.harness);
      expect((await r.decide(id, as(r.owner))).outcome).toBe("decided");
      expect([r.spec.commits, rowOf(r.harness, id).state]).toEqual([1, "consumed"]);
    },
  );

  // Root writes a file whatever its mode says.
  test.skipIf(process.getuid?.() === 0)(
    "a grant whose settings wait is kept while it can't be recorded, and nothing is written to the spec",
    async () => {
      const r = setUp();
      const id = await ask(r.harness);
      r.spec.crashBefore = true;
      await expect(r.decide(id, as(r.owner))).rejects.toThrow("crashed");
      r.spec.crashBefore = false;
      const file = join(r.harness, segmentRel(decisionsLedger(r.harness).records, 1));
      chmodSync(file, 0o400);
      const kept = await r.decide(id, as(r.owner));
      chmodSync(file, 0o600);
      expect([kept.outcome, r.spec.commits]).toEqual(["unavailable", 0]);
      expect(kept.reason).toContain("Your approval is kept");
      expect(kept.reason).toContain("000001.jsonl");
      expect((await r.decide(id, as(r.owner))).outcome).toBe("decided");
      expect([r.spec.commits, rowOf(r.harness, id).state]).toEqual([1, "consumed"]);
    },
  );

  test("one setup has one request waiting: the latest, and never another setup's", async () => {
    const r = setUp();
    const [b, c] = ["b", "c"].map((x) => `sha256:${x.repeat(64)}`) as [string, string];
    const states = () => {
      const read = readAgreementApprovals(r.harness);
      return read.state === "present"
        ? read.rows.map((x) => [x.id, x.state, x.supersededReason])
        : [];
    };
    const other = await fileAgreementApproval(r.harness, {
      subject: { ...subject, crs: mintId("crs") },
      bindingDigest: c,
      proposedBy: CREATOR,
      now: NOW,
      applied: false,
    });
    const first = await ask(r.harness);
    expect(await ask(r.harness)).toBe(first);
    const second = await ask(r.harness, b);
    // Changed back: the first was taken back, so it is asked anew.
    const third = await ask(r.harness);
    expect(third).not.toBe(first);
    expect(states()).toEqual([
      [other, "pending", undefined],
      [first, "superseded", "re-asked"],
      [second, "superseded", "re-asked"],
      [third, "pending", undefined],
    ]);
    expect((await r.decide(second, as(r.owner))).outcome).toBe("already-decided");
    await withdrawAgreementApprovals(r.harness, { crs: subject.crs, now: NOW });
    expect(states().map(([, state]) => state)).toEqual([
      "pending",
      "superseded",
      "superseded",
      "superseded",
    ]);
    // What an owner decided is never taken back.
    const last = await ask(r.harness);
    await r.decide(last, as(r.owner), "deny");
    await ask(r.harness, b);
    expect(rowOf(r.harness, last).state).toBe("denied");
  });

  test("anyone who is not an owner is refused, and nothing is written", async () => {
    const r = setUp();
    const id = await ask(r.harness);
    for (const actor of [
      as(r.maintainer),
      as(r.owner, { service: true }),
      as(mintId("prn")),
      LOCAL,
      { kind: "anonymous" } as const,
    ]) {
      const answer = await r.decide(id, actor);
      expect([answer.outcome, answer.reason]).toEqual(["forbidden", "Needs the owner."]);
    }
    expect(r.spec.commits).toBe(0);
    expect(rowOf(r.harness, id).state).toBe("pending");
  });

  test("a refusal keeps the harness's settings as they are", async () => {
    const r = setUp();
    const id = await ask(r.harness);
    expect((await r.decide(id, as(r.owner), "deny")).agreement?.state).toBe("denied");
    expect(r.spec.commits).toBe(0);
  });

  test("a spec that moved answers stale, writes nothing and leaves the decision waiting", async () => {
    const r = setUp();
    const id = await ask(r.harness);
    r.spec.rev = "moved";
    const answer = await r.decide(id, as(r.owner));
    expect([answer.outcome, answer.reason]).toEqual(["stale", "The settings changed."]);
    expect(r.spec.commits).toBe(0);
    expect(rowOf(r.harness, id).state).toBe("pending");
  });

  test("a harness with no list of its own is decided by the Home's owner, not by whoever asks", () => {
    const home = rig();
    const owner = mintId("prn");
    const judge = {
      hangarRoot: home.hangarRoot,
      approvers: () => ({ state: "absent" }) as const,
      now: () => NOW,
    };
    // A Home with no access records has one person.
    expect(mayApproveAgreement(home.harness, {}, LOCAL, judge)).toBe(true);
    expect(mayApproveAgreement(home.harness, { service: true }, LOCAL, judge)).toBe(false);
    const unreadable = {
      ...judge,
      approvers: () => ({ state: "unreadable", reason: "x" }) as const,
    };
    expect(mayApproveAgreement(home.harness, { principal: owner }, as(owner), unreadable)).toBe(
      false,
    );
  });

  for (const records of ["none", "half made", "holding no grant"] as const) {
    test(`with no list and no owner on record (${records}), no named person decides and Home's own key does`, async () => {
      const unclaimed = async () => {
        const { spec, port } = fakeSpec();
        const r = rig({ agreements: port });
        const access = join(r.hangarRoot, "access");
        if (records === "half made") mkdirSync(access, { recursive: true, mode: 0o700 });
        if (records === "holding no grant") {
          await ensureAccessSetUp(r.hangarRoot, {
            localActor: `local:${IDENTITY.username}@${IDENTITY.hostname}`,
          });
          const grants = readdirSync(access).filter((name) => name.startsWith("grants"));
          expect(grants.length).toBeGreaterThan(0);
          for (const name of grants) rmSync(join(access, name), { recursive: true });
        }
        const read = loadAccessSnapshot(r.hangarRoot);
        expect(read.state === "present" ? read.snapshot.owner : undefined).toBeUndefined();
        return { ...r, spec };
      };
      for (const [actor, outcome, commits, state] of [
        [as(CREATOR), "forbidden", 0, "pending"],
        [as(mintId("prn")), "forbidden", 0, "pending"],
        // Home's own key is named by its label until an owner is on record.
        [as("sam@laptop"), "decided", 1, "consumed"],
        // A local user the records still name is a named person like any other.
        ...(records === "holding no grant"
          ? ([[LOCAL, "forbidden", 0, "pending"]] as const)
          : ([[LOCAL, "decided", 1, "consumed"]] as const)),
      ] as const) {
        const r = await unclaimed();
        const ref = await ask(r.harness);
        const answer = await r.service.decisions.resolve({
          harnessDir: r.harness,
          ref,
          choice: "grant",
          actor,
          via: "home",
        });
        expect([answer.outcome, r.spec.commits, rowOf(r.harness, ref).state]).toEqual([
          outcome,
          commits,
          state,
        ]);
      }
    });
  }

  test("the same choices for the same spec are asked once", async () => {
    const r = setUp();
    const first = await ask(r.harness);
    expect(await ask(r.harness)).toBe(first);
    expect(await ask(r.harness, `sha256:${"b".repeat(64)}`)).not.toBe(first);
    expect(rowOf(r.harness, first).subject.rows).toEqual(["publish", "tools"]);
  });

  test("a request answers again only while it stands for the same choices", async () => {
    const r = setUp();
    const spent = await ask(r.harness);
    await r.decide(spent, as(r.owner));
    expect(await ask(r.harness, DIGEST, CREATOR, { applied: true })).toBe(spent);
    // The spec no longer holds what was granted.
    const anew = await ask(r.harness);
    expect(anew).not.toBe(spent);
    await r.decide(anew, as(r.owner), "deny");
    expect(await ask(r.harness)).toBe(anew);
    // Nobody can decide one that expired.
    const late = setUp();
    const old = await ask(late.harness);
    const now = Date.parse(rowOf(late.harness, old).expiresAt) + 1;
    const next = await ask(late.harness, DIGEST, CREATOR, { now });
    expect(next).not.toBe(old);
    expect(rowOf(late.harness, old).state).toBe("superseded");
    expect(rowOf(late.harness, next).state).toBe("pending");
  });

  test("a crash between the grant and its record ends with one commit, finished by recovery", async () => {
    for (const when of ["crashBefore", "crashAfter"] as const) {
      const r = setUp();
      const id = await ask(r.harness);
      r.spec[when] = true;
      await expect(r.decide(id, as(r.owner))).rejects.toThrow("crashed");
      expect(rowOf(r.harness, id).state).toBe("granted");
      r.spec[when] = false;
      await r.service.commands.recover({ harness: r.harness });
      expect(rowOf(r.harness, id).state).toBe("consumed");
      await r.service.commands.recover({ harness: r.harness });
      expect(r.spec.commits).toBe(1);
    }
  });

  test("a folder that cannot be written keeps the grant, and the next grant or recovery writes it once", async () => {
    for (const how of ["grant", "recovery"] as const) {
      const r = setUp();
      const id = await ask(r.harness);
      r.spec.locked = true;
      for (const _ of [1, 2]) {
        const answer = await r.decide(id, as(r.owner));
        expect([answer.outcome, answer.reason]).toEqual(["unavailable", GRANT_KEPT]);
        expect(rowOf(r.harness, id)).toMatchObject({
          state: "granted",
          decidedByPrincipal: r.owner,
        });
      }
      // Recovery tries too, and does not call it settled.
      const port = { read: r.port.read, commit: r.port.commit };
      expect(await finishAgreementApprovals(r.harness, port, () => NOW)).toBe(0);
      expect(rowOf(r.harness, id).state).toBe("granted");
      r.spec.locked = false;
      if (how === "grant") {
        expect((await r.decide(id, as(r.owner))).outcome).toBe("decided");
      } else {
        expect(await finishAgreementApprovals(r.harness, port, () => NOW)).toBe(1);
      }
      expect([rowOf(r.harness, id).state, r.spec.commits]).toEqual(["consumed", 1]);
    }
  });

  test("a folder that cannot be read decides nothing", async () => {
    const r = setUp();
    const id = await ask(r.harness);
    r.spec.blind = true;
    const answer = await r.decide(id, as(r.owner));
    expect([answer.outcome, answer.reason]).toEqual(["unavailable", GRANT_NOT_READ]);
    expect(rowOf(r.harness, id)).toMatchObject({ state: "pending" });
    expect(rowOf(r.harness, id).decision).toBeUndefined();
  });

  test("settings the spec refuses end as not applied, and a spec that moved as changed", async () => {
    const r = setUp();
    const id = await ask(r.harness);
    r.spec.refuses = true;
    const refused = await r.decide(id, as(r.owner));
    expect([refused.outcome, refused.reason]).toEqual(["invalid", "holds a placeholder"]);
    expect(rowOf(r.harness, id)).toMatchObject({
      state: "superseded",
      supersededReason: "not-applied",
    });
    const moved = setUp();
    const other = await ask(moved.harness);
    moved.spec.locked = true;
    await moved.decide(other, as(moved.owner));
    moved.spec.rev = "moved";
    expect((await moved.decide(other, as(moved.owner))).outcome).toBe("stale");
    expect(rowOf(moved.harness, other)).toMatchObject({
      state: "superseded",
      supersededReason: "revision-changed",
    });
  });

  test("a head that cannot write the settings decides nothing", async () => {
    const r = rig();
    const owner = mintId("prn");
    plantProjection(r.harness, owner, []);
    const id = await ask(r.harness);
    const answer = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: id,
      choice: "grant",
      actor: as(owner),
      via: "cli",
    });
    expect([answer.outcome, rowOf(r.harness, id).state]).toEqual(["forbidden", "pending"]);
  });

  test("a row that carries anything but ids and digests is not one", async () => {
    const r = setUp();
    const id = await ask(r.harness);
    const row = rowOf(r.harness, id);
    await expect(ask(r.harness, `sha256:${"c".repeat(64)}`, "someone")).rejects.toThrow(
      "malformed",
    );
    const bad = mintId("dec", { now: NOW });
    await casAppend(decisionsLedger(r.harness), bad, null, {
      ...row,
      id: bad,
      subject: { ...subject, value: "github:acme/widgets" },
    } as unknown as LedgerRecord);
    const read = readAgreementApprovals(r.harness);
    expect(read.state === "present" && [read.rows.length, read.anomalies.length]).toEqual([1, 1]);
  });
});
