/**
 * A command whose output never ends: the shell has exited, and a program it
 * left running still holds both pipes. The call waits `DRAIN_GRACE_MS` for
 * the rest, then returns what had arrived, with the shell's own exit code.
 *
 * `Bun.spawn` is a fake whose streams emit one chunk and never close, and the
 * short timers fire at once, so nothing here waits on the clock. Its pid is
 * one no process can have, and the test checks that no signal is sent to it.
 *
 * Everything (spawn + timers) is mocked and restored in `afterEach`, and this
 * lives in its own file so the stubs never leak into the real-subprocess
 * suites in `index.test.ts` / `integration.test.ts`.
 */
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { bash } from "./index";

/** A pid no process can have: a signal sent to it would reach nobody. */
const NO_PID = 2 ** 31 - 1;

/** A stream that emits one chunk and never closes: a program left running holds the pipe. */
function neverClosingStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      // Deliberately no controller.close(): the pipe stays open.
    },
  });
}

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore();
});

/** Runs `command` against a shell that has exited with `code` while its pipes stay open. */
async function runLeftOpen(command: string, code: number): Promise<{ out: string; kills: number }> {
  const killMock = mock((_sig?: unknown) => {});
  spies.push(
    spyOn(Bun, "spawn").mockImplementation(
      ((): ReturnType<typeof Bun.spawn> =>
        ({
          pid: NO_PID,
          stdout: neverClosingStream("printed so far\n"),
          stderr: neverClosingStream("warned so far\n"),
          exited: Promise.resolve(code),
          exitCode: code,
          signalCode: null,
          kill: killMock,
        }) as unknown as ReturnType<typeof Bun.spawn>) as unknown as typeof Bun.spawn,
    ),
  );
  const killSpy = spyOn(process, "kill").mockImplementation((() => true) as typeof process.kill);
  spies.push(killSpy);
  // Only the short drain timer (500 ms) fires. The command's own deadline (30 s
  // by default) stays inert, or the run would be marked as timed out.
  spies.push(
    spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: (...a: unknown[]) => void,
      ms?: number,
    ) => {
      // After the chunks that are already there, as a real timer would.
      if (ms !== undefined && ms <= 500) setImmediate(fn);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout),
  );
  spies.push(
    spyOn(globalThis, "clearTimeout").mockImplementation(
      (() => {}) as unknown as typeof clearTimeout,
    ),
  );
  const out = String(await bash.execute({ command }));
  return { out, kills: killMock.mock.calls.length + killSpy.mock.calls.length };
}

describe("Bash tool: output that is still open when the shell has exited", () => {
  test("the call returns what both streams had printed, and signals nothing", async () => {
    expect(await runLeftOpen("serve &", 0)).toEqual({
      out: "printed so far\n[stderr]\nwarned so far\n[exit] 0",
      kills: 0,
    });
  });

  test("the shell's own non-zero exit code is reported beside that text", async () => {
    expect(await runLeftOpen("serve & exit 42", 42)).toEqual({
      out: "printed so far\n[stderr]\nwarned so far\n[exit] 42",
      kills: 0,
    });
  });
});

describe("Bash tool: a shell that is never reaped", () => {
  test("a time limit that can't end it reads as -1, not as a success", async () => {
    const LIMIT_MS = 123_456;
    spies.push(
      spyOn(Bun, "spawn").mockImplementation(
        ((): ReturnType<typeof Bun.spawn> =>
          ({
            pid: NO_PID,
            stdout: neverClosingStream("printed so far\n"),
            stderr: neverClosingStream("warned so far\n"),
            exited: new Promise<number>(() => {}),
            exitCode: null,
            signalCode: null,
            kill: mock((_sig?: unknown) => {}),
          }) as unknown as ReturnType<typeof Bun.spawn>) as unknown as typeof Bun.spawn,
      ),
    );
    const killSpy = spyOn(process, "kill").mockImplementation((() => true) as typeof process.kill);
    spies.push(killSpy);
    // The limit, the grace before the kill and the one after it are over at once, in that order.
    spies.push(
      spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...a: unknown[]) => void) => {
        setImmediate(fn);
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }) as unknown as typeof setTimeout),
    );
    spies.push(
      spyOn(globalThis, "clearTimeout").mockImplementation(
        (() => {}) as unknown as typeof clearTimeout,
      ),
    );
    const out = String(await bash.execute({ command: "sleep 60", timeout: LIMIT_MS }));
    expect(out).toBe(
      `printed so far\n[stderr]\nwarned so far\n[exit] -1 (timed out after ${LIMIT_MS}ms)`,
    );
    // Each signal went to the shell alone, and the last one lets it go on.
    expect(killSpy.mock.calls).toEqual([
      [NO_PID, "SIGSTOP"],
      [NO_PID, "SIGTERM"],
      [NO_PID, "SIGCONT"],
      [NO_PID, "SIGSTOP"],
      [NO_PID, "SIGKILL"],
      [NO_PID, "SIGCONT"],
    ]);
  });
});
