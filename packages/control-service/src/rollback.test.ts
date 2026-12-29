import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CommandReceipt } from "@crewhaus/control-contract";
import {
  type LedgerRecord,
  append,
  deploymentsLedger,
  readDeployments,
} from "@crewhaus/control-records";
import { verifyActiveBuild } from "@crewhaus/harness-supervisor";
import { _setBeforeChangeForTest } from "../../harness-supervisor/src/artifacts";
import { AREA_RUNTIMES, activationGates } from "./areas";
import { activateDeployment, gatesOf, reconcilePrepared } from "./deployments";
import { type RollbackRequest, reconcileRollback, rollbackDeployment } from "./rollback";
import {
  READY_SPEC,
  type ReadyBuild,
  readyBuild,
  removeTempDirs,
  tempDir,
  treeBytes,
} from "./test-helpers";

afterAll(removeTempDirs);

const ACTOR = `local:#${"a".repeat(64)}`;
const cmd = (n: number) => `cmd_01${String(n).padStart(24, "a")}`;
const HRN = "hrn_0123456789abcdef";

function put(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}
const records = (dir: string): readonly LedgerRecord[] => {
  const read = readDeployments(dir);
  return read.state === "present" ? read.records : [];
};
const activeOf = (dir: string) => records(dir).filter((r) => r["state"] === "active");
const bundle = (dir: string) => readFileSync(join(dir, "dist/daemon.ts"), "utf8");

async function run(dir: string, build: ReadyBuild, over: object = {}): Promise<void> {
  const answer = await activateDeployment({
    harnessDir: dir,
    dep: build.dep,
    actor: ACTOR,
    actorIsOwner: true,
    cmd: cmd(1),
    gates: activationGates(AREA_RUNTIMES),
    hangarRoot: join(dir, "..", "no-home"),
    ...over,
  });
  if (!answer.ok) throw new Error(`${answer.message} ${JSON.stringify(answer.gates)}`);
}
const back = (dir: string, over: Partial<RollbackRequest> = {}) =>
  rollbackDeployment({
    harnessDir: dir,
    to: "previous",
    actor: ACTOR,
    actorIsOwner: true,
    cmd: cmd(2),
    ...over,
  });

/** Two builds that ran, the second one now. */
async function twoBuilds(second: Parameters<typeof readyBuild>[1] = {}) {
  const dir = tempDir();
  const carried = {
    policyRevision: `sha256:${"1".repeat(64)}`,
    intentDigest: `sha256:${"2".repeat(64)}`,
    delegation: { merge: { max_ttl: "7d" } },
    decisionPolicy: { ask: ["Write"], raises: {} },
    startCheck: "passed",
  };
  const a = await readyBuild(dir, { line: "a", over: carried });
  await run(dir, a);
  const b = await readyBuild(dir, { line: "b", ...second });
  await run(dir, b);
  return { dir, a, b, carried };
}

describe("going back to the build before", () => {
  test("runs its kept copy as a new deployment that says what it restores", async () => {
    const { dir, a, carried } = await twoBuilds();
    put(dir, "crewhaus.yaml", `${READY_SPEC}# being edited\n`);
    const answer = await back(dir, { cmd: cmd(2) });
    if (!answer.ok) throw new Error(answer.message);
    expect(bundle(dir)).toBe("// a\n");
    expect(verifyActiveBuild(dir).ok).toBe(true);
    const [active, ...others] = activeOf(dir);
    expect(others).toEqual([]);
    const first = records(dir).find((r) => r["id"] === a.dep) as LedgerRecord;
    expect(first["state"]).toBe("superseded");
    expect(active).toMatchObject({
      ...carried,
      restores: a.dep,
      artifact: first["artifact"],
      gates: "passed",
      gateResults: first["gateResults"],
      kept: true,
      cmd: cmd(2),
      preparedCmd: cmd(2),
      autostart: true,
    } as never);
    expect(active?.["id"]).not.toBe(a.dep);
    // The spec being edited is not touched, and the answer says it is another one.
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(`${READY_SPEC}# being edited\n`);
    expect([answer.restores, answer.savedSpecDiffers]).toEqual([a.dep, true]);
  });

  test("goes to the build named, and back again to the one before that", async () => {
    const { dir, a, b } = await twoBuilds();
    const c = await readyBuild(dir, { line: "c" });
    await run(dir, c, { autostart: false, host: "here" });
    expect((await back(dir, { to: a.dep })).ok).toBe(true);
    expect(bundle(dir)).toBe("// a\n");
    // Where it runs, and whether a reboot starts it, are those of the build it replaced.
    expect(activeOf(dir)[0]).toMatchObject({ autostart: false, host: "here" });
    expect((await back(dir)).ok).toBe(true);
    expect(bundle(dir)).toBe("// c\n");
    expect((await back(dir, { to: b.dep })).ok).toBe(true);
    expect([bundle(dir), activeOf(dir).length]).toEqual(["// b\n", 1]);
    // Also where nobody said where it runs, only that it does not start by itself.
    const quiet = await twoBuilds();
    await run(quiet.dir, await readyBuild(quiet.dir, { line: "q" }), { autostart: false });
    expect((await back(quiet.dir)).ok).toBe(true);
    expect(activeOf(quiet.dir)[0]).toMatchObject({ autostart: false });
  });

  test("asked for over a build that does not run any more, nothing is done", async () => {
    const { dir, a, b } = await twoBuilds();
    const before = records(dir);
    const stale = await back(dir, { from: a.dep, to: a.dep });
    expect(stale).toMatchObject({
      ok: false,
      code: "conflict",
      reason: "build_changed",
      current: { id: b.dep },
    });
    expect([records(dir), bundle(dir)]).toEqual([before, "// b\n"]);
    expect((await back(dir, { from: b.dep, to: a.dep })).ok).toBe(true);
    expect(bundle(dir)).toBe("// a\n");
  });

  test("changes nothing when there is nothing whole to go back to", async () => {
    const only = tempDir();
    const refused = async (dir: string, over: Partial<RollbackRequest>, why: string) => {
      const before = treeBytes(dir);
      const answer = await back(dir, over);
      expect([why, answer.ok, !answer.ok && answer.message]).toEqual([
        why,
        false,
        expect.stringContaining(why),
      ] as never);
      expect(treeBytes(dir)).toEqual(before);
      return answer.ok ? undefined : answer;
    };
    await refused(only, {}, "No build is active here");
    const first = await readyBuild(only, { line: "a" });
    await run(only, first);
    await refused(only, {}, "There is no earlier build");
    await refused(only, { to: first.dep }, "the one that runs now");
    const waiting = await readyBuild(only, { line: "never" });
    await refused(only, { to: waiting.dep }, "never ran");
    const unknown = await refused(only, { to: "dep_01m9d71tf97bs89yc8be9e9zsg" }, "no deployment");
    expect(unknown?.code).toBe("not_found");

    const { dir, a } = await twoBuilds();
    const place = join(dir, ".crewhaus/run/artifacts", a.digest.slice("sha256:".length));
    const file = join(place, "files/dist/daemon.ts");
    writeFileSync(file, "// changed\n");
    const damaged = await refused(dir, {}, "");
    expect(damaged).toMatchObject({ code: "conflict", reason: "rollback_unavailable" });
    rmSync(place, { recursive: true });
    const gone = await refused(dir, {}, "This build isn't kept any more.");
    expect(gone).toMatchObject({ code: "conflict", reason: "rollback_unavailable" });
  });

  test("a build whose owner-only settings differ is the owner's to go back to; a service never", async () => {
    // The owner lowered the budget since: going back raises it.
    const { dir } = await twoBuilds({ specText: READY_SPEC.replace("5", "2") });
    const before = treeBytes(dir);
    const refused = await back(dir, { actorIsOwner: false });
    expect(refused).toMatchObject({ ok: false, code: "forbidden", differs: ["budget.usd"] });
    expect(await back(dir, { actorIsService: true })).toMatchObject({
      ok: false,
      code: "forbidden",
    });
    expect(treeBytes(dir)).toEqual(before);
    expect((await back(dir)).ok).toBe(true);

    const same = await twoBuilds();
    expect((await back(same.dir, { actorIsOwner: false })).ok).toBe(true);
    // A build whose settings are not known differs, as far as anyone can tell.
    const unread = await twoBuilds();
    const digest = unread.a.digest.slice("sha256:".length);
    rmSync(join(unread.dir, ".crewhaus/run/artifacts", digest, "crewhaus.yaml"));
    const answer = await back(unread.dir, { actorIsOwner: false });
    expect(answer).toMatchObject({ ok: false });
    expect(activeOf(unread.dir)[0]?.["id"]).toBe(unread.b.dep);
  });

  test("an activation that lands after it looked is never undone by it", async () => {
    const { dir } = await twoBuilds();
    const tight = `${READY_SPEC}permissions:\n  rules:\n    - { type: alwaysDeny, pattern: "Bash" }\n`;
    const c = await readyBuild(dir, { line: "c", specText: tight });
    // The owner's activation lands once the maintainer's own check passed: that is when the
    // clock is read for the first time.
    const rowOf = (state: string) => {
      const row = records(dir).find((r) => r["state"] === state) as LedgerRecord;
      const { gen: _g, claim: _c, ...own } = row as Record<string, unknown>;
      return own;
    };
    let landed = false;
    const answer = await back(dir, {
      actorIsOwner: false,
      now: () => {
        if (!landed) {
          landed = true;
          const [before, next] = [rowOf("active"), rowOf("prepared")];
          for (const row of [
            { ...before, state: "superseded" },
            { ...next, state: "active", activatedAt: "2099-01-01T00:00:00.000Z", host: "here" },
          ]) {
            const written = append(deploymentsLedger(dir), row as never);
            if (!written.ok) throw new Error(written.reason);
          }
        }
        return Date.now();
      },
      cmd: cmd(3),
    });
    expect([landed, answer.ok, !answer.ok && answer.code]).toEqual([true, false, "conflict"]);
    expect(activeOf(dir).map((r) => [r["id"], r["host"]])).toEqual([[c.dep, "here"]]);
    // Asked again, it is told what differs.
    expect(await back(dir, { actorIsOwner: false, cmd: cmd(4) })).toMatchObject({
      ok: false,
      code: "forbidden",
    });
  });

  test("decided over one build, it activates nothing over another", async () => {
    const { dir, a } = await twoBuilds();
    const read = readDeployments(dir);
    const decidedOver = read.state === "present" ? read.activeGens : [];
    const c = await readyBuild(dir, { line: "c" });
    const late = await readyBuild(dir, { line: "late" });
    await run(dir, c);
    const answer = await activateDeployment({
      harnessDir: dir,
      dep: late.dep,
      actor: ACTOR,
      cmd: cmd(4),
      gates: [],
      decidedOver,
    });
    expect(answer).toMatchObject({
      ok: false,
      code: "conflict",
      message: "Another build was activated meanwhile. Look at it, then try again.",
    });
    expect([activeOf(dir)[0]?.["id"], bundle(dir)]).toEqual([c.dep, "// c\n"]);
    expect(a.dep).not.toBe(c.dep);
  });

  test("into a protected environment asks once, and goes on with the same row once it is approved", async () => {
    const { dir, a, b } = await twoBuilds();
    put(
      dir,
      ".crewhaus/environments.json",
      JSON.stringify({ environments: { prod: { requireApproval: true } } }),
    );
    const approve = (...hashes: string[]) =>
      put(
        dir,
        ".crewhaus/approvals/demo__prod.json",
        JSON.stringify(hashes.map((specHash) => ({ approver: "a", ts: "t", specHash }))),
      );
    const c = await readyBuild(dir, { line: "c", specText: READY_SPEC.replace("Answer.", "Go.") });
    const hashOf = (dep: string) => {
      const row = records(dir).find((r) => r["id"] === dep) as LedgerRecord;
      return (row["artifact"] as { specHash: string }).specHash;
    };
    approve(hashOf(c.dep));
    await run(dir, c, { environment: "prod" });
    approve(hashOf(c.dep));
    const asked = await back(dir, { to: a.dep, cmd: cmd(3) });
    expect(asked).toMatchObject({
      ok: false,
      code: "conflict",
      verb: `crewhaus deploy rollback --to ${a.dep}`,
    });
    const waiting = () => records(dir).filter((r) => r["restores"] === a.dep);
    expect(waiting().map((r) => [r["state"], r["cmd"]])).toEqual([["prepared", undefined]]);
    expect(activeOf(dir)[0]?.["id"]).toBe(c.dep);
    approve(hashOf(a.dep), hashOf(b.dep));
    const answer = await back(dir, { to: a.dep, cmd: cmd(4) });
    if (!answer.ok) throw new Error(answer.message);
    expect(waiting().map((r) => [r["id"], r["state"]])).toEqual([[answer.record["id"], "active"]]);
    expect(answer.record["environment"]).toBe("prod");
  });

  test("two at once leave one build active, and that one in place", async () => {
    const { dir, a, b } = await twoBuilds();
    await run(dir, await readyBuild(dir, { line: "c" }));
    const answers = await Promise.all([
      back(dir, { to: a.dep, cmd: cmd(3) }),
      back(dir, { to: b.dep, cmd: cmd(4) }),
    ]);
    expect(answers.filter((x) => x.ok).length).toBeGreaterThanOrEqual(1);
    const [active, ...others] = activeOf(dir);
    expect(others).toEqual([]);
    const line = active?.["restores"] === a.dep ? "a" : "b";
    expect(bundle(dir)).toBe(`// ${line}\n`);
    expect(verifyActiveBuild(dir).ok).toBe(true);
  });

  test("a build whose checks never ran is not one whose checks passed", async () => {
    const dir = tempDir();
    await run(dir, await readyBuild(dir, { line: "a" }), { gates: "not-run" });
    await run(dir, await readyBuild(dir, { line: "b" }));
    const answer = await back(dir);
    expect(answer.ok && gatesOf(answer.record)).toBe("not-run");
  });
});

describe("what recovery makes of one that was stopped", () => {
  const receipt = (n: number) =>
    ({ id: cmd(n), target: `home/harness/${HRN}` }) as unknown as CommandReceipt;

  test("a build prepared and never activated is a rollback that did not happen", async () => {
    const { dir, b } = await twoBuilds();
    // It stops as it puts the first file back: the row is there, the activation not.
    _setBeforeChangeForTest(() => {
      throw new Error("stopped");
    });
    try {
      expect((await back(dir, { cmd: cmd(7) })).ok).toBe(false);
    } finally {
      _setBeforeChangeForTest(undefined);
    }
    const left = records(dir).filter((r) => r["preparedCmd"] === cmd(7));
    expect(left.map((r) => [r["state"], r["cmd"]])).toEqual([["prepared", undefined]]);
    expect(activeOf(dir)[0]?.["id"]).toBe(b.dep);
    expect(reconcileRollback(receipt(7), { harnessDir: dir })).toBe("not-done");
    // The next try goes on with that row.
    expect((await back(dir, { cmd: cmd(8) })).ok).toBe(true);
    expect(records(dir).filter((r) => r["restores"] !== undefined)).toHaveLength(1);
    expect(reconcileRollback(receipt(8), { harnessDir: dir })).toBe("done");
    expect(reconcileRollback(receipt(8), { harnessDir: undefined })).toBe("unknown");
  });

  test("a build a command prepared is found by its receipt, whatever became of it", async () => {
    const dir = tempDir();
    expect(reconcilePrepared(receipt(5), { harnessDir: dir })).toBe("not-done");
    const build = await readyBuild(dir, { over: { preparedCmd: cmd(5) } });
    expect(reconcilePrepared(receipt(5), { harnessDir: dir })).toBe("done");
    await run(dir, build);
    expect(reconcilePrepared(receipt(5), { harnessDir: dir })).toBe("done");
    expect(reconcilePrepared(receipt(6), { harnessDir: dir })).toBe("not-done");
    put(dir, ".crewhaus/run/control/deployments.jsonl.d", "");
    rmSync(join(dir, ".crewhaus/run/control/deployments.jsonl"));
    mkdirSync(join(dir, ".crewhaus/run/control/deployments.jsonl"));
    expect(reconcilePrepared(receipt(5), { harnessDir: dir })).toBe("unknown");
  });
});
