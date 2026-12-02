import { describe, expect, test } from "bun:test";
import type { HostFactsView } from "@crewhaus/control-contract";
import { AVAILABILITY_COPY, type AvailabilityInput, availabilityOf } from "./availability";

const HOST = (over: Partial<HostFactsView> = {}): HostFactsView => ({
  platform: "linux",
  resumeGaps: 0,
  checkedAt: "2026-11-26T00:00:00.000Z",
  ...over,
});

const idsOf = (input: AvailabilityInput) => availabilityOf(input).map((s) => s.id);

describe("where a harness runs", () => {
  test("by run class, service state, platform, lingering and autostart", () => {
    const daemon = { runClass: "daemon", platform: "darwin" } as const;
    const cases: Array<[string, AvailabilityInput, string[]]> = [
      [
        "a one-shot",
        { runClass: "one-shot", resident: "absent", platform: "darwin" },
        ["runs-when-asked"],
      ],
      [
        "no service",
        { ...daemon, resident: "absent" },
        ["keeps-running", "no-restart-after-reboot"],
      ],
      [
        "installed on a mac",
        { ...daemon, resident: "installed", autostart: true },
        ["keeps-running", "restarts-after-sign-in"],
      ],
      [
        "running, not autostart",
        { ...daemon, resident: "running", autostart: false },
        ["keeps-running", "not-autostart"],
      ],
      [
        "stopped by a person",
        { ...daemon, resident: "running", desired: "stopped" },
        ["keeps-running", "stopped-by-you"],
      ],
      [
        "windows",
        { runClass: "daemon", resident: "absent", platform: "win32" },
        ["windows-unsupported"],
      ],
      [
        "linux, lingering off",
        {
          runClass: "worker",
          resident: "running",
          platform: "linux",
          autostart: true,
          host: HOST({ lingering: false }),
        },
        ["keeps-running", "restarts-after-sign-in"],
      ],
      [
        "linux, lingering not known",
        { runClass: "worker", resident: "running", platform: "linux", host: HOST() },
        ["keeps-running", "restarts-after-sign-in"],
      ],
      [
        "linux, lingering on",
        {
          runClass: "daemon",
          resident: "installed",
          platform: "linux",
          host: HOST({ lingering: true }),
        },
        ["keeps-running", "restarts-after-reboot"],
      ],
      [
        "linux, lingering off, no service",
        {
          runClass: "daemon",
          resident: "absent",
          platform: "linux",
          host: HOST({ lingering: false }),
        },
        ["keeps-running", "no-restart-after-reboot"],
      ],
      [
        "a mac that sleeps and slept",
        {
          ...daemon,
          resident: "running",
          host: HOST({ platform: "darwin", sleeps: true, resumeGaps: 2 }),
        },
        ["keeps-running", "restarts-after-sign-in", "sleeps", "slept-this-week"],
      ],
    ];
    for (const [name, input, ids] of cases) expect([name, idsOf(input)]).toEqual([name, ids]);
  });

  test("what a reboot does, in the words for each platform", () => {
    const textOf = (input: AvailabilityInput) => availabilityOf(input).map((s) => s.text);
    expect(textOf({ runClass: "daemon", resident: "running", platform: "darwin" })).toEqual([
      "Keeps running when you close Home.",
      "Restarts after a reboot once you sign in.",
    ]);
    expect(
      textOf({
        runClass: "daemon",
        resident: "running",
        platform: "linux",
        host: HOST({ lingering: true }),
      }),
    ).toEqual(["Keeps running when you close Home.", "Restarts after a reboot."]);
    for (const lingering of [false, undefined]) {
      expect(
        availabilityOf({
          runClass: "daemon",
          resident: "running",
          platform: "linux",
          user: "sam",
          host: HOST(lingering !== undefined ? { lingering } : {}),
        }),
      ).toEqual([
        {
          id: "keeps-running",
          text: "Keeps running when you close Home.",
          verb: null,
          tone: "ok",
        },
        {
          id: "restarts-after-sign-in",
          text: "Restarts after a reboot once you sign in. To start at boot, an administrator can run `loginctl enable-linger sam`.",
          verb: "loginctl enable-linger sam",
          tone: "warn",
        },
      ]);
    }
    expect(AVAILABILITY_COPY.sleptThisWeek(2)).toBe(
      "This computer slept 2 times this week; scheduled work ran late or was skipped.",
    );
  });

  test("each statement says its words and the command that changes it, shown and never run", () => {
    const install = availabilityOf({
      runClass: "daemon",
      resident: "absent",
      platform: "darwin",
    })[1];
    expect(install).toMatchObject({
      text: "Won't restart after a reboot.",
      verb: "crewhaus hangar install",
    });
    expect(
      availabilityOf({ runClass: "daemon", resident: "absent", platform: "darwin" })[0]?.text,
    ).toBe("Keeps running when you close Home.");
    expect(AVAILABILITY_COPY.sleptThisWeek(1)).toContain("once");
    // The start command names the harness; with none known, no command is shown.
    const stopped = { runClass: "daemon", resident: "running", platform: "darwin" } as const;
    expect(
      availabilityOf({ ...stopped, desired: "stopped", harness: "hrn_1" }).find(
        (s) => s.id === "stopped-by-you",
      )?.verb,
    ).toBe("crewhaus daemon start hrn_1");
    expect(
      availabilityOf({ ...stopped, desired: "stopped" }).find((s) => s.id === "stopped-by-you")
        ?.verb,
    ).toBeNull();
    // No command turns autostart on for the build already active: none is shown.
    expect(
      availabilityOf({ ...stopped, autostart: false, harness: "hrn_1" }).find(
        (s) => s.id === "not-autostart",
      ),
    ).toMatchObject({ verb: null, text: AVAILABILITY_COPY.notAutostart });
  });
});
