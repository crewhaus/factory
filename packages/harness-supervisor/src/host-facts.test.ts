import { describe, expect, test } from "bun:test";
import {
  HOST_PROBE_TIMEOUT_MS,
  type HostProbeAnswer,
  PMSET_ARGV,
  SUSPEND_ARGV,
  readHostFacts,
} from "./host-facts";

/** A fake exec that answers by argv and records each call. */
function fakeExec(answers: Record<string, HostProbeAnswer>) {
  const calls: Array<[readonly string[], number]> = [];
  return {
    calls,
    exec: (argv: readonly string[], timeoutMs: number) => {
      calls.push([argv, timeoutMs]);
      return answers[argv.join(" ")];
    },
  };
}

describe("this computer's facts", () => {
  test("macOS: pmset's sleep minutes, by its closed argv and a 2 s timeout", () => {
    const awake = fakeExec({
      [PMSET_ARGV.join(" ")]: { code: 0, stdout: " sleep 0\n displaysleep 10\n" },
    });
    expect(readHostFacts({ platform: "darwin", exec: awake.exec })).toEqual({
      platform: "darwin",
      sleeps: false,
    });
    expect(awake.calls).toEqual([[["/usr/bin/pmset", "-g"], HOST_PROBE_TIMEOUT_MS]]);
    expect(HOST_PROBE_TIMEOUT_MS).toBe(2_000);
    const sleepy = fakeExec({
      [PMSET_ARGV.join(" ")]: { code: 0, stdout: " sleep  1 (sleep prevented by x)\n" },
    });
    expect(readHostFacts({ platform: "darwin", exec: sleepy.exec }).sleeps).toBe(true);
  });

  test("Linux: suspend targets and lingering, each by its closed argv", () => {
    const probe = fakeExec({
      [SUSPEND_ARGV.join(" ")]: { code: 1, stdout: "masked\nmasked\n" },
      "loginctl show-user sam -p Linger": { code: 0, stdout: "Linger=yes\n" },
    });
    expect(readHostFacts({ platform: "linux", exec: probe.exec, user: "sam" })).toEqual({
      platform: "linux",
      suspendEnabled: false,
      sleeps: false,
      lingering: true,
    });
    expect(probe.calls.map(([argv]) => argv)).toEqual([
      ["systemctl", "is-enabled", "suspend.target", "sleep.target"],
      ["loginctl", "show-user", "sam", "-p", "Linger"],
    ]);
    expect(probe.calls.every(([, ms]) => ms === HOST_PROBE_TIMEOUT_MS)).toBe(true);
  });

  test("a probe that cannot answer is no fact, never a no; an odd user name is never asked about", () => {
    const silent = fakeExec({});
    expect(readHostFacts({ platform: "linux", exec: silent.exec, user: "sam;rm" })).toEqual({
      platform: "linux",
    });
    expect(silent.calls.map(([argv]) => argv[0])).toEqual(["systemctl"]);
    expect(readHostFacts({ platform: "darwin", exec: silent.exec })).toEqual({
      platform: "darwin",
    });
    expect(readHostFacts({ platform: "win32", exec: silent.exec })).toEqual({ platform: "win32" });
  });
});
