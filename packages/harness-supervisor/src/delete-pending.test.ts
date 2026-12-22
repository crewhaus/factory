/**
 * The start lock and the pump lease while Windows still holds the name of a file that is
 * being deleted: the refusal ends no start, leaves no lock behind and loses no event.
 *
 * The refusal is a directory that takes no change (EACCES, one of the codes Windows
 * answers), and it ends in the first pause. That directory does not refuse on Windows, nor
 * to root, so there these cases are skipped; what the real system answers is tested by
 * control-service's `file-lock-turns.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReport } from "@crewhaus/preflight";
import { lockCalls } from "../../infra-utils/src/file-lock";
import type { GateDecision } from "./gate";
import {
  acquireStartLock,
  dropStartLock,
  ensureRunDir,
  readStartLock,
  releaseStartLock,
  runDir,
  takeStartLock,
} from "./runfiles";
import { buildSpawnPlan } from "./spawn-contracts";
import { createHarnessSupervisor } from "./supervisor";
import { createFakeClock, createFakeProcessOps } from "./testkit";
import { createLogPump, readPumpLease, replayRunEvents } from "./trace-pump";

const real = { ...lockCalls };
let root: string;
let refusing: string | undefined;
let pauses: number;

/** Refuse every create and delete in `dir`, until the first pause. */
function refuseIn(dir: string): void {
  refusing = dir;
  chmodSync(dir, 0o500);
}
function allowAgain(): void {
  if (refusing !== undefined) chmodSync(refusing, 0o700);
  refusing = undefined;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "chsup-pending-"));
  refusing = undefined;
  pauses = 0;
  lockCalls.platform = "win32";
  lockCalls.sleep = async () => {
    pauses += 1;
    allowAgain();
  };
});
afterEach(() => {
  allowAgain();
  Object.assign(lockCalls, real);
  rmSync(root, { recursive: true, force: true });
});

const noRefusal = process.platform === "win32" || process.getuid?.() === 0;

describe.skipIf(noRefusal)("the start lock", () => {
  const MINE = { pid: 100, pidStartTimeMs: 5, at: 1_000 };

  test("is waited for on Windows, and only there", async () => {
    ensureRunDir(root);
    refuseIn(runDir(root));
    expect(await takeStartLock(root, MINE)).toBe(true);
    expect(pauses).toBe(1);
    expect(readStartLock(root)).toEqual(MINE);
    // One that somebody holds is not waited for.
    expect(await takeStartLock(root, { pid: 200, at: 1_001 })).toBe(false);
    expect(pauses).toBe(1);

    releaseStartLock(root);
    lockCalls.platform = "linux";
    refuseIn(runDir(root));
    expect(await takeStartLock(root, MINE)).toBe(false);
    expect(pauses).toBe(1);
  });

  test("is removed when the delete was refused at first, and only by whom it is named", async () => {
    expect(acquireStartLock(root, MINE)).toBe(true);
    refuseIn(runDir(root));
    await dropStartLock(root, MINE);
    expect(readStartLock(root)).toBeUndefined();
    expect(pauses).toBe(1);

    const theirs = { pid: 200, at: 1_001 };
    for (const lock of [MINE, { ...theirs, at: 1_000 }, undefined]) {
      expect(acquireStartLock(root, theirs)).toBe(true);
      refuseIn(runDir(root));
      await dropStartLock(root, lock);
      expect(readStartLock(root)).toEqual(theirs);
      releaseStartLock(root);
    }
  });

  function supervisor(gate: () => Promise<GateDecision>) {
    writeFileSync(join(root, "crewhaus.yaml"), "name: demo\ntarget: channel\n");
    mkdirSync(join(root, "dist"));
    writeFileSync(join(root, "dist", "daemon.ts"), "// bundle\n");
    ensureRunDir(root);
    const clock = createFakeClock();
    return createHarnessSupervisor({
      harnessDir: root,
      target: "channel",
      ops: createFakeProcessOps({ now: clock.now }),
      clock,
      plan: () => buildSpawnPlan({ harnessDir: root, target: "channel", processEnv: {} }),
      gate,
    });
  }
  const verdict = (allowed: boolean): GateDecision => ({
    allowed,
    report: buildReport([]),
    refused: [],
    unforceable: [],
    acknowledged: [],
  });

  test("a start goes through while the last lock is still being deleted", async () => {
    const manager = supervisor(async () => verdict(true));
    refuseIn(runDir(root));
    expect((await manager.start()).ok).toBe(true);
    expect(pauses).toBe(1);
    expect(readStartLock(root)).toBeUndefined();
    manager.close();
  });

  test("a start leaves no lock behind when its delete was refused at first", async () => {
    const manager = supervisor(async () => {
      refuseIn(runDir(root));
      return verdict(false);
    });
    expect((await manager.start()).ok).toBe(false);
    expect(pauses).toBe(1);
    expect(readStartLock(root)).toBeUndefined();
    manager.close();
  });
});

describe.skipIf(noRefusal)("the pump lease", () => {
  const event = (turn: number): string =>
    `${JSON.stringify({ kind: "turn_started", turn, runId: "r" })}\n`;

  function files() {
    const leases = join(root, "leases");
    mkdirSync(leases);
    return {
      leases,
      logFile: join(root, "run.log"),
      eventsFile: join(root, "run.events.jsonl"),
      cursorFile: join(root, "run.cursor"),
      lockFile: join(leases, "run.pump.lock"),
    };
  }
  const turns = (eventsFile: string): unknown[] =>
    replayRunEvents(eventsFile).map((e) => e["turn"]);

  test("a cut that could not be made for want of the lease is made when it is taken", () => {
    const { leases, ...at } = files();
    writeFileSync(at.logFile, event(1));
    const first = createLogPump({ ...at, platform: "win32" });
    first.pumpOnce();
    first.close();
    // The last manager wrote an event and died before its cursor said so.
    appendFileSync(at.logFile, event(2));
    appendFileSync(at.eventsFile, event(2));

    const adopter = createLogPump({ ...at, platform: "win32" });
    refuseIn(leases);
    adopter.reconcile();
    expect(turns(at.eventsFile)).toEqual([1, 2]);
    expect(adopter.pumpOnce().held).toBe(false);
    allowAgain();
    expect(adopter.pumpOnce().held).toBe(true);
    expect(turns(at.eventsFile)).toEqual([1, 2]);
    // What follows is appended after it.
    appendFileSync(at.logFile, event(3));
    adopter.pumpOnce();
    expect(turns(at.eventsFile)).toEqual([1, 2, 3]);
    adopter.close();
  });

  test("closing removes the lease although the delete was refused at first", async () => {
    const { leases, ...at } = files();
    writeFileSync(at.logFile, event(1));
    const pump = createLogPump(at);
    expect(pump.pumpOnce().held).toBe(true);
    refuseIn(leases);
    pump.close();
    expect(readPumpLease(at.lockFile)).toBeDefined();
    while (pauses === 0 || existsSync(at.lockFile)) await Bun.sleep(1);
    expect(pauses).toBe(1);
  });

  test("a lease that names another pump by then is left alone", async () => {
    const { leases, ...at } = files();
    writeFileSync(at.logFile, event(1));
    const pump = createLogPump(at);
    pump.pumpOnce();
    const lease = readPumpLease(at.lockFile);
    let removed: (() => void) | undefined;
    const slept = new Promise<void>((resolve) => {
      removed = resolve;
    });
    lockCalls.sleep = async () => {
      allowAgain();
      writeFileSync(at.lockFile, JSON.stringify({ ...lease, pump: "another" }));
      removed?.();
    };
    refuseIn(leases);
    pump.close();
    await slept;
    await Bun.sleep(5);
    expect(readPumpLease(at.lockFile)?.pump).toBe("another");
  });
});
