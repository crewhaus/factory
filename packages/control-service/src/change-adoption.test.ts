/**
 * Change-adoption decisions through the decision service: a member whose class reaches
 * the decision's class decides it, a service credential never does, the first decision
 * wins, and a standing-rule request keeps its owner-only path.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import {
  type ChangeAdoptionRow,
  type LedgerRecord,
  casAppend,
  decisionsLedger,
  openActionDecision,
  readChangeAdoptions,
  readProposals,
  segmentRel,
} from "@crewhaus/control-records";
import type { DecisionActor } from "./decisions";
import {
  IDENTITY,
  NOW,
  linkLocalMember,
  plantProjection,
  removeTempDirs,
  rig,
  setUpOwner,
} from "./test-helpers";

afterAll(removeTempDirs);

const as = (principal: string, extra: Partial<{ service: true }> = {}) =>
  ({ kind: "principal", principal, ...extra }) as DecisionActor;

function governed() {
  const r = rig();
  const owner = mintId("prn");
  const operator = mintId("prn");
  const maintainer = mintId("prn");
  plantProjection(r.harness, owner, [
    { principal: operator, decide: "operator" },
    { principal: maintainer, decide: "maintainer" },
  ]);
  return { ...r, owner, operator, maintainer };
}

const DIGEST = "a".repeat(64);

async function openAdoption(
  harness: string,
  requiredClass: "maintainer" | "owner",
): Promise<ChangeAdoptionRow> {
  const row: ChangeAdoptionRow = {
    id: mintId("dec", { now: NOW }),
    kind: "change-adoption",
    createdAt: new Date(NOW).toISOString(),
    expiresAt: new Date(NOW + 30 * 86_400_000).toISOString(),
    requiredClass,
    subject: {
      chg: mintId("chg", { now: NOW }),
      patchDigest: DIGEST,
      baseRevision: `sha256:${"b".repeat(64)}`,
      evidenceDigest: DIGEST,
    },
    bindingDigest: DIGEST,
    proposedBy: "sys:reconcile",
    state: "pending",
  };
  const cas = await casAppend(
    decisionsLedger(harness),
    row.id,
    null,
    row as unknown as LedgerRecord,
  );
  expect(cas.ok && cas.applied).toBe(true);
  return row;
}

describe("a change-adoption decision", () => {
  test("a maintainer grants a maintainer-class decision; a grant applies nothing else", async () => {
    const r = governed();
    const dec = await openAdoption(r.harness, "maintainer");
    const answer = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: dec.id,
      choice: "grant",
      actor: as(r.maintainer),
      via: "cli",
    });
    expect(answer.outcome).toBe("decided");
    expect(answer.adoption?.state).toBe("granted");
    expect(answer.adoption?.decidedByPrincipal).toBe(r.maintainer);
    const read = readChangeAdoptions(r.harness);
    expect(read.state === "present" && read.rows[0]?.state).toBe("granted");
  });

  // A folder's mode stops no one on Windows, and root writes whatever a mode says.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "while the decisions can take no line, or can't be locked, the answer says so, and the next one decides",
    async () => {
      for (const [closed, mode] of [
        ["decisions/000001.jsonl", 0o400],
        ["", 0o500],
      ] as const) {
        const r = governed();
        const dec = await openAdoption(r.harness, "maintainer");
        const decide = (choice: "grant" | "deny") =>
          r.service.decisions.resolve({
            harnessDir: r.harness,
            ref: dec.id,
            choice,
            actor: as(r.maintainer),
            via: "cli",
          });
        const path = join(r.harness, ".crewhaus", "run", "control", closed);
        const was = statSync(path).mode;
        chmodSync(path, mode);
        const refused = await decide("grant").finally(() => chmodSync(path, was));
        expect([refused.outcome, refused.adoption?.state]).toEqual(["unavailable", "pending"]);
        expect(refused.reason).toContain("nothing was changed");
        expect(refused.reason).not.toContain(r.harness);
        expect((await decide("deny")).adoption?.state).toBe("denied");
      }
    },
  );

  test("an operator is refused, with the class it needs", async () => {
    const r = governed();
    const dec = await openAdoption(r.harness, "maintainer");
    const answer = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: dec.id,
      choice: "grant",
      actor: as(r.operator),
      via: "cli",
    });
    expect(answer.outcome).toBe("forbidden");
    expect(answer.reason).toBe("Needs a maintainer.");
  });

  test("a maintainer is refused an owner-class decision, and the owner decides it", async () => {
    const r = governed();
    const dec = await openAdoption(r.harness, "owner");
    const refused = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: dec.id,
      choice: "grant",
      actor: as(r.maintainer),
      via: "cli",
    });
    expect(refused.outcome).toBe("forbidden");
    const decided = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: dec.id,
      choice: "deny",
      actor: as(r.owner),
      via: "home",
    });
    expect(decided.outcome).toBe("decided");
    expect(decided.adoption?.state).toBe("denied");
  });

  test("a service credential is refused even at the owner's class", async () => {
    const r = governed();
    const dec = await openAdoption(r.harness, "maintainer");
    const answer = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: dec.id,
      choice: "grant",
      actor: as(r.owner, { service: true }),
      via: "home",
    });
    expect(answer.outcome).toBe("forbidden");
    expect(answer.reason).toContain("a person does");
  });

  test("the second decision is already-decided, and the first stands", async () => {
    const r = governed();
    const dec = await openAdoption(r.harness, "maintainer");
    await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: dec.id,
      choice: "grant",
      actor: as(r.maintainer),
      via: "cli",
    });
    const again = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: dec.id,
      choice: "deny",
      actor: as(r.owner),
      via: "cli",
    });
    expect(again.outcome).toBe("already-decided");
    expect(again.adoption?.state).toBe("granted");
  });

  test("the requests reader passes over a change-adoption row with no anomaly", async () => {
    const r = governed();
    await openAdoption(r.harness, "maintainer");
    const proposals = readProposals(r.harness);
    expect(proposals.state).toBe("present");
    if (proposals.state === "present") {
      expect(proposals.rows).toEqual([]);
      expect(proposals.anomalies).toEqual([]);
    }
  });
});

describe("a decision on a harness with no list of who may approve", () => {
  const MEMBER = { username: "rae", hostname: "laptop" } as const;
  const local = (identity: { readonly username: string; readonly hostname: string }) =>
    ({ kind: "local", identity }) as DecisionActor;

  /** A Home with an owner and a linked member, and a harness it keeps no list for. */
  async function unlisted() {
    const r = rig();
    const owner = await setUpOwner(r.hangarRoot);
    const member = linkLocalMember(r.hangarRoot, MEMBER, owner);
    const grant = (ref: string, actor: DecisionActor) =>
      r.service.decisions.resolve({
        harnessDir: r.harness,
        ref,
        choice: "grant",
        actor,
        via: "cli",
      });
    const ledger = () =>
      readFileSync(join(r.harness, segmentRel(decisionsLedger(r.harness).records, 1)), "utf8");
    return { ...r, owner, member, grant, ledger };
  }

  test("an owner-class adoption is decided by Home's owner alone, and nobody else's try is written", async () => {
    const r = await unlisted();
    const dec = await openAdoption(r.harness, "owner");
    const before = r.ledger();
    for (const [who, actor] of [
      ["a linked member", local(MEMBER)],
      ["the member, by their principal", as(r.member)],
      ["a local user the records do not name", local({ username: "zed", hostname: "laptop" })],
      ["nobody", { kind: "anonymous" } as DecisionActor],
      ["a service credential", as(r.owner, { service: true })],
    ] as const) {
      const answer = await r.grant(dec.id, actor);
      expect([who, answer.outcome]).toEqual([who, "forbidden"]);
    }
    expect(r.ledger()).toBe(before);
    const decided = await r.grant(dec.id, local(IDENTITY));
    expect([decided.outcome, decided.adoption?.decidedByPrincipal]).toEqual(["decided", r.owner]);
  });

  test("records that cannot be read let nobody decide at the owner's class", async () => {
    const r = await unlisted();
    const dec = await openAdoption(r.harness, "owner");
    const before = r.ledger();
    writeFileSync(join(r.hangarRoot, "access", "grants.jsonl"), "{not json\n");
    for (const actor of [local(IDENTITY), local(MEMBER), as(r.owner)]) {
      expect((await r.grant(dec.id, actor)).outcome).toBe("forbidden");
    }
    expect(r.ledger()).toBe(before);
  });

  test("while no owner is on record, a named person never decides at the owner's class, and the local user does", async () => {
    const r = await unlisted();
    rmSync(join(r.hangarRoot, "access", "grants.jsonl"));
    const dec = await openAdoption(r.harness, "owner");
    for (const actor of [local(MEMBER), as(r.member)]) {
      expect((await r.grant(dec.id, actor)).outcome).toBe("forbidden");
    }
    const unnamed = local({ username: "zed", hostname: "laptop" });
    expect((await r.grant(dec.id, unnamed)).outcome).toBe("decided");
    // A Home nobody set up is its local user's.
    const fresh = rig();
    const first = await openAdoption(fresh.harness, "owner");
    const answer = await fresh.service.decisions.resolve({
      harnessDir: fresh.harness,
      ref: first.id,
      choice: "grant",
      actor: local(IDENTITY),
      via: "cli",
    });
    expect(answer.outcome).toBe("decided");
  });

  test("at a maintainer's class, a member and the owner each decide", async () => {
    const r = await unlisted();
    for (const actor of [local(MEMBER), local(IDENTITY)]) {
      const dec = await openAdoption(r.harness, "maintainer");
      expect((await r.grant(dec.id, actor)).outcome).toBe("decided");
    }
  });

  test("a merge the owner decides is Home's owner's too", async () => {
    const r = await unlisted();
    const opened = await openActionDecision(r.harness, {
      kind: "merge",
      subject: { ref: `hrn_00000000000000c1/work/${mintId("wi")}`, revision: "1" },
      requiredClass: "owner",
      proposedBy: "sys:scheduler",
      now: r.clock.now,
    } as never);
    if (!opened.ok) throw new Error(opened.reason);
    const before = r.ledger();
    expect((await r.grant(opened.row.id, local(MEMBER))).outcome).toBe("forbidden");
    expect(r.ledger()).toBe(before);
    expect((await r.grant(opened.row.id, local(IDENTITY))).outcome).toBe("decided");
  });
});
