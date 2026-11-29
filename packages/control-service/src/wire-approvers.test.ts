/**
 * The service decides who may decide with the reader its head hands it: every decision, and
 * every delegation act a maintainer may do, asks that reader, whatever the harness's own file
 * says, and the service hands the same reader on to every surface that asks too.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mintId } from "@crewhaus/control-contract";
import { type ApproverRead, openActionDecision } from "@crewhaus/control-records";
import { needsClassReason } from "@crewhaus/session-store";
import { NOW, plantProjection, removeTempDirs, rig, setUpOwner, tempDir } from "./test-helpers";

afterAll(removeTempDirs);

describe("the head's approvers reader decides", () => {
  test("a maintainer-class merge is refused to the one the reader calls an operator, though the file calls them owner", async () => {
    const hangarRoot = tempDir("control-service-home-");
    const owner = await setUpOwner(hangarRoot);
    const member = mintId("prn");
    const asked: string[] = [];
    const answer = (harnessDir: string): ApproverRead => {
      asked.push(harnessDir);
      return {
        state: "present",
        projection: {
          v: 1,
          epoch: 2,
          generatedAt: new Date(NOW).toISOString(),
          harness: "hrn_00000000000000c1",
          owner,
          governedSince: new Date(NOW - 86_400_000).toISOString(),
          members: [{ principal: member, decide: "operator" }],
          links: [],
          accessRoot: realpathSync(hangarRoot),
        },
      };
    };
    const r = rig({ hangarRoot, approvers: answer, mode: "server" });
    // The harness's own file, naming this Home's root, says the member is an owner.
    plantProjection(r.harness, owner, [{ principal: member, decide: "owner" }]);
    expect(r.service.approvers).toBe(answer);
    const opened = await openActionDecision(r.harness, {
      kind: "merge",
      subject: { ref: `hrn_00000000000000c1/work/${mintId("wi")}`, revision: "rev-1" },
      requiredClass: "maintainer",
      proposedBy: "sys:scheduler",
      now: NOW - 1000,
    });
    if (!opened.ok) throw new Error(opened.reason);
    const resolved = await r.service.decisions.resolve({
      harnessDir: r.harness,
      rootDir: r.harness,
      ref: opened.row.id,
      choice: "grant",
      actor: { kind: "principal", principal: member },
      via: "home",
      ttlDays: Number.MAX_SAFE_INTEGER,
    });
    expect(resolved.outcome).toBe("forbidden");
    expect(resolved.reason).toBe(needsClassReason("maintainer"));
    expect(asked).toContain(r.harness);
    // A maintainer's delegation act is refused the same way, before the rule is looked up.
    const paused = await r.service.delegations.pause(
      { dir: r.harness, id: "hrn_00000000000000c1" },
      { rule: mintId("rule"), actor: { kind: "principal", principal: member }, cmd: mintId("cmd") },
    );
    expect(paused.ok).toBe(false);
    expect(paused.ok === false ? paused.reason : "").toBe("Needs a maintainer or the owner.");
  });

  test("without one, the service decides with the harness's own list", async () => {
    const r = rig();
    const owner = await setUpOwner(r.hangarRoot);
    const member = mintId("prn");
    plantProjection(r.harness, owner, [{ principal: member, decide: "maintainer" }]);
    const read = r.service.approvers(r.harness);
    if (read.state !== "present") throw new Error(read.state);
    expect(read.projection.members).toEqual([{ principal: member, decide: "maintainer" }]);
  });
});
