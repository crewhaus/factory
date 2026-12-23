/**
 * The start lock and the pump lease while Windows still holds the name of a file that is
 * being deleted: the refusal ends no start, leaves no lock behind and loses no event.
 *
 * The refusal is a directory that takes no change (EACCES, one of the codes Windows
 * answers), and it ends in the first pause. That directory does not refuse on Windows, nor
 * to root, so there these cases are skipped; what the real system answers is tested by
 * control-service's `file-lock-turns.test.ts`. A refused read, or a refused open for
 * writing, is a file whose mode does not allow it.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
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
import { dirname, join } from "node:path";
import { EXIT_CODES } from "@crewhaus/errors";
import { buildReport } from "@crewhaus/preflight";
import { lockCalls } from "../../infra-utils/src/file-lock";
import type { GateDecision } from "./gate";
import {
  START_LOCK_MAX_AGE_MS,
  acquireStartLock,
  claimStartLock,
  dropStartLock,
  ensureRunDir,
  readStartLock,
  releaseStartLock,
  runDir,
  startLockPath,
} from "./runfiles";
import { buildSpawnPlan } from "./spawn-contracts";
import { createHarnessSupervisor } from "./supervisor";
import { activateBuildForTest, createFakeClock, createFakeProcessOps } from "./testkit";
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

/** What each pause in turn does, after which nothing changes any more. */
function inPauses(...steps: Array<() => void>): void {
  lockCalls.sleep = async () => {
    pauses += 1;
    steps.shift()?.();
  };
}

const noRefusal = process.platform === "win32" || process.getuid?.() === 0;

describe.skipIf(noRefusal)("the start lock", () => {
  const MINE = { pid: 100, pidStartTimeMs: 5, at: 1_000 };

  const THEIRS = { pid: 200, at: 1_001 };
  /** As the supervisor judges: an unreadable or absent lock is nobody's. */
  const claim = (abandoned: { pid: number } = { pid: -1 }): Promise<boolean> =>
    claimStartLock(root, MINE, (found) => found === undefined || found.pid === abandoned.pid);

  test("is waited for on Windows, and only there", async () => {
    ensureRunDir(root);
    refuseIn(runDir(root));
    expect(await claim()).toBe(true);
    expect(pauses).toBe(1);
    expect(readStartLock(root)).toEqual(MINE);
    // One that somebody holds is not waited for.
    expect(await claimStartLock(root, THEIRS, () => false)).toBe(false);
    expect(pauses).toBe(1);

    releaseStartLock(root);
    lockCalls.platform = "linux";
    refuseIn(runDir(root));
    expect(await claim()).toBe(false);
    expect(pauses).toBe(1);
  });

  test("one claim waits two seconds at most, whatever is refused", async () => {
    let now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    lockCalls.sleep = async (ms) => {
      now += ms;
    };
    try {
      for (const found of [undefined, THEIRS]) {
        ensureRunDir(root);
        if (found !== undefined) acquireStartLock(root, found);
        refuseIn(runDir(root));
        const from = now;
        expect(await claim(THEIRS)).toBe(false);
        expect(now - from).toBe(2_000);
        allowAgain();
      }
    } finally {
      clock.mockRestore();
    }
  });

  test("a lock whose read is refused is still held on Windows, not abandoned", async () => {
    expect(acquireStartLock(root, THEIRS)).toBe(true);
    chmodSync(startLockPath(root), 0o000);
    inPauses(() => chmodSync(startLockPath(root), 0o600));
    expect(await claim()).toBe(false);
    expect(pauses).toBe(1);
    expect(readStartLock(root)).toEqual(THEIRS);
    // Elsewhere a lock that cannot be read is nobody's, at once.
    lockCalls.platform = "linux";
    chmodSync(startLockPath(root), 0o000);
    expect(await claim()).toBe(true);
    expect(pauses).toBe(1);
    expect(readStartLock(root)).toEqual(MINE);
  });

  test("an abandoned lock whose delete is refused is judged again before the next try", async () => {
    const live = { pid: 300, at: 1_002 };
    expect(acquireStartLock(root, THEIRS)).toBe(true);
    refuseIn(runDir(root));
    inPauses(() => {
      allowAgain();
      releaseStartLock(root);
      acquireStartLock(root, live);
    });
    expect(await claim(THEIRS)).toBe(false);
    expect(readStartLock(root)).toEqual(live);
  });

  test("is removed when the delete was refused at first, and only by whom it is named", async () => {
    expect(acquireStartLock(root, MINE)).toBe(true);
    refuseIn(runDir(root));
    expect(await dropStartLock(root, MINE)).toBe(true);
    expect(readStartLock(root)).toBeUndefined();
    expect(pauses).toBe(1);

    // Another time, another manager, and both.
    for (const lock of [{ ...THEIRS, at: MINE.at }, { ...MINE, at: THEIRS.at }, MINE]) {
      expect(acquireStartLock(root, THEIRS)).toBe(true);
      refuseIn(runDir(root));
      await dropStartLock(root, lock);
      expect(readStartLock(root)).toEqual(THEIRS);
      releaseStartLock(root);
    }
  });

  test("is removed although the read before the next try was refused too", async () => {
    expect(acquireStartLock(root, MINE)).toBe(true);
    refuseIn(runDir(root));
    inPauses(
      () => {
        allowAgain();
        chmodSync(startLockPath(root), 0o000);
      },
      () => chmodSync(startLockPath(root), 0o600),
    );
    expect(await dropStartLock(root, MINE)).toBe(true);
    expect({ pauses, there: existsSync(startLockPath(root)) }).toEqual({
      pauses: 2,
      there: false,
    });
  });

  function supervisor(gate: () => Promise<GateDecision>) {
    writeFileSync(join(root, "crewhaus.yaml"), "name: demo\ntarget: channel\n");
    mkdirSync(join(root, "dist"));
    writeFileSync(join(root, "dist", "daemon.ts"), "// bundle\n");
    ensureRunDir(root);
    const clock = createFakeClock();
    const ops = createFakeProcessOps({ now: clock.now });
    // This process holds the locks: it is alive for as long as the test runs.
    ops.register(process.pid, clock.now(), "bun hangar");
    const manager = createHarnessSupervisor({
      harnessDir: root,
      target: "channel",
      ops,
      clock,
      plan: () => buildSpawnPlan({ harnessDir: root, target: "channel", processEnv: {} }),
      gate,
    });
    return Object.assign(manager, { clock, ops });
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
    lockCalls.sleep = async () => {
      pauses += 1;
      await Bun.sleep(5);
      allowAgain();
    };
    expect((await manager.start()).ok).toBe(false);
    // The delete goes on after the start's answer, and a manager is not idle before its end.
    await manager.idle();
    expect(pauses).toBe(1);
    expect(readStartLock(root)).toBeUndefined();
    manager.close();
  });

  test("a start breaks an abandoned lock although its delete is refused at first", async () => {
    for (const age of [START_LOCK_MAX_AGE_MS + 1, 0]) {
      rmSync(join(root, "dist"), { recursive: true, force: true });
      const manager = supervisor(async () => verdict(true));
      // Too old to be a start, or held by a process that is gone.
      const pid = age > 0 ? process.pid : 4_040_404;
      expect(acquireStartLock(root, { pid, at: manager.clock.now() - age })).toBe(true);
      refuseIn(runDir(root));
      pauses = 0;
      expect((await manager.start()).ok).toBe(true);
      expect(pauses).toBe(1);
      manager.close();
      rmSync(join(root, ".crewhaus"), { recursive: true, force: true });
    }
  });

  test("a daemon that crashes while the lock's delete is still refused is started again", async () => {
    const manager = supervisor(async () => verdict(true));
    activateBuildForTest(root, join("dist", "daemon.ts"));
    let resume = (): void => undefined;
    const paused = new Promise<void>((reached) => {
      lockCalls.sleep = () => {
        pauses += 1;
        reached();
        return new Promise((resolve) => {
          resume = resolve;
        });
      };
    });
    const states: string[] = [];
    manager.subscribe((e) => {
      if (e.type !== "state") return;
      states.push(e.snapshot.state);
      if (e.snapshot.state === "running" && manager.ops.children.length === 1)
        refuseIn(runDir(root));
    });
    expect((await manager.start()).ok).toBe(true);
    await paused;
    allowAgain();
    manager.ops.last()?.exit(EXIT_CODES.tool);
    while (states.at(-1) !== "crashed") await Bun.sleep(1);
    manager.clock.advance(60_000);
    // The restart waits for the lock the first start left, and is not refused by it.
    await Bun.sleep(5);
    expect(manager.ops.children).toHaveLength(1);
    resume();
    while (states.at(-1) !== "running") await Bun.sleep(1);
    expect(manager.ops.children).toHaveLength(2);
    await manager.idle();
    expect(readStartLock(root)).toBeUndefined();
    manager.close();
  });

  test("a lock this manager could not remove does not refuse its next start", async () => {
    let now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    lockCalls.sleep = async (ms) => {
      now += ms;
    };
    try {
      let allowed = false;
      const manager = supervisor(async () => {
        if (!allowed) refuseIn(runDir(root));
        return verdict(allowed);
      });
      expect((await manager.start()).ok).toBe(false);
      await manager.idle();
      expect(readStartLock(root)?.pid).toBe(process.pid);
      allowAgain();
      allowed = true;
      expect((await manager.start()).ok).toBe(true);
      manager.close();
    } finally {
      clock.mockRestore();
    }
  });
});

describe.skipIf(noRefusal)("the pump lease", () => {
  const event = (turn: number): string =>
    `${JSON.stringify({ kind: "turn_started", turn, runId: "r" })}\n`;

  function files() {
    const leases = join(root, "leases");
    const events = join(root, "events");
    mkdirSync(leases);
    mkdirSync(events);
    return {
      leases,
      logFile: join(root, "run.log"),
      eventsFile: join(events, "run.events.jsonl"),
      cursorFile: join(root, "run.cursor"),
      lockFile: join(leases, "run.pump.lock"),
    };
  }
  const turns = (eventsFile: string): unknown[] =>
    replayRunEvents(eventsFile).map((e) => e["turn"]);

  /** The last manager wrote an event and died before its cursor said so. */
  function eventPastTheCursor() {
    const { leases, ...at } = files();
    writeFileSync(at.logFile, event(1));
    const first = createLogPump({ ...at, platform: "win32" });
    first.pumpOnce();
    first.close();
    appendFileSync(at.logFile, event(2));
    appendFileSync(at.eventsFile, event(2));
    return { leases, ...at };
  }

  test("a cut that could not be made for want of the lease is made when it is taken", () => {
    const { leases, ...at } = eventPastTheCursor();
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

  test("elsewhere a lease that could not be taken leaves no cut to make, as before", () => {
    const { leases, ...at } = eventPastTheCursor();
    const adopter = createLogPump({ ...at, platform: "linux" });
    refuseIn(leases);
    adopter.reconcile();
    allowAgain();
    appendFileSync(at.eventsFile, event(3));
    adopter.pumpOnce();
    expect(turns(at.eventsFile)).toEqual([1, 2, 3, 2]);
    adopter.close();
  });

  // The open for the cut is refused, or already the look at the file.
  for (const [what, refuse, allow] of [
    ["open", (f: string) => chmodSync(f, 0o400), (f: string) => chmodSync(f, 0o600)],
    [
      "look",
      (f: string) => chmodSync(dirname(f), 0o000),
      (f: string) => chmodSync(dirname(f), 0o700),
    ],
  ] as const) {
    for (const lease of ["refused", "taken"] as const) {
      test(`a cut whose ${what} is refused stays owed, the lease ${lease} at first`, () => {
        const { leases, ...at } = eventPastTheCursor();
        const adopter = createLogPump({ ...at, platform: "win32" });
        if (lease === "refused") refuseIn(leases);
        else refuse(at.eventsFile);
        adopter.reconcile();
        allowAgain();
        refuse(at.eventsFile);
        try {
          expect(() => adopter.pumpOnce()).toThrow(/EACCES/);
          // The run's last flush appends nothing either, and the run's end is not lost to it.
          expect(adopter.flush().events).toEqual([]);
        } finally {
          allow(at.eventsFile);
        }
        adopter.pumpOnce();
        adopter.pumpOnce();
        expect(turns(at.eventsFile)).toEqual([1, 2]);
        adopter.close();
      });
    }
  }

  test("a lease whose read is refused once is still this pump's", () => {
    const { leases, ...at } = files();
    writeFileSync(at.logFile, event(1));
    // A live manager's lease, which no pump may break: once given up, it is never taken back.
    const pump = createLogPump({ ...at, platform: "win32", argv: ["crewhaus", "hangar"] });
    pump.pumpOnce();
    appendFileSync(at.logFile, event(2));
    chmodSync(at.lockFile, 0o000);
    expect(pump.pumpOnce().held).toBe(false);
    expect(turns(at.eventsFile)).toEqual([1]);
    chmodSync(at.lockFile, 0o600);
    expect(pump.pumpOnce().held).toBe(true);
    expect(turns(at.eventsFile)).toEqual([1, 2]);
    pump.close();
    expect(existsSync(leases) && existsSync(at.lockFile)).toBe(false);
  });

  test("closing removes the lease although the read before it was refused at first", async () => {
    const { leases: _, ...at } = files();
    writeFileSync(at.logFile, event(1));
    const pump = createLogPump(at);
    pump.pumpOnce();
    chmodSync(at.lockFile, 0o000);
    inPauses(() => chmodSync(at.lockFile, 0o600));
    pump.close();
    while (pauses === 0 || existsSync(at.lockFile)) await Bun.sleep(1);
    expect(pauses).toBe(1);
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
