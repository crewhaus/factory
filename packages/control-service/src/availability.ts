/**
 * Where a harness runs, in a few sentences a person can act on: whether it keeps running
 * when Home closes, whether it comes back after a reboot, and what this computer does to it
 * (sleep, a service that starts only once its user signs in). Pure: every input is read by the
 * caller, and nothing here probes, spawns or writes.
 *
 * Each statement has a stable `id`, its words, the CLI command that changes it (shown, never
 * run) or `null`, and a tone (`ok`, `warn`, `unsupported`). The words are the guarantee as
 * it stands, never a promise the inputs do not support.
 */
import type { AvailabilityStatement, HostFactsView } from "@crewhaus/control-contract";

export type AvailabilityInput = {
  /** The harness's run class: `daemon` and `worker` run continuously, the rest run when asked. */
  readonly runClass: string;
  /** The harness's id (or folder), so a command shown for it names it. */
  readonly harness?: string;
  /** Whether Home's installed service is there, and running. */
  readonly resident: "absent" | "installed" | "running";
  /** The operator's last word on the daemon, when there is one. */
  readonly desired?: "running" | "stopped";
  /** Whether the active deployment is marked to start on its own. */
  readonly autostart?: boolean;
  readonly platform: NodeJS.Platform | string;
  /** What Home last learned about this computer; absent when it has not looked yet. */
  readonly host?: HostFactsView;
  /** The OS user, for the command that starts a Linux user's services at boot. */
  readonly user?: string;
};

export const AVAILABILITY_COPY = Object.freeze({
  runsWhenAsked: "Runs when it is asked to, then stops.",
  keepsRunning: "Keeps running when you close Home.",
  restartsAfterReboot: "Restarts after a reboot.",
  restartsAfterSignIn: "Restarts after a reboot once you sign in.",
  restartsAfterSignInLinux: (command: string) =>
    `Restarts after a reboot once you sign in. To start at boot, an administrator can run \`${command}\`.`,
  noRestartAfterReboot: "Won't restart after a reboot.",
  notAutostart:
    "Won't restart after a reboot: its current build was activated not to start on its own.",
  stoppedByYou: "Stays stopped: you stopped it.",
  sleeps: "Pauses while this computer sleeps.",
  sleptThisWeek: (n: number) =>
    `This computer slept ${n === 1 ? "once" : `${n} times`} this week; scheduled work ran late or was skipped.`,
  windows: "Running continuously isn't supported on Windows yet. Keep Home open in a window.",
});

const CONTINUOUS = new Set(["daemon", "worker"]);

/** The statements for one harness on this computer, in the order a person reads them. */
export function availabilityOf(input: AvailabilityInput): AvailabilityStatement[] {
  const out: AvailabilityStatement[] = [];
  const say = (
    id: string,
    text: string,
    tone: AvailabilityStatement["tone"],
    verb: string | null = null,
  ) => out.push({ id, text, verb, tone });
  if (!CONTINUOUS.has(input.runClass)) {
    say("runs-when-asked", AVAILABILITY_COPY.runsWhenAsked, "ok");
    return out;
  }
  if (input.platform === "win32") {
    say("windows-unsupported", AVAILABILITY_COPY.windows, "unsupported");
    return out;
  }
  const host = input.host;
  say("keeps-running", AVAILABILITY_COPY.keepsRunning, "ok");
  if (input.desired === "stopped") {
    say(
      "stopped-by-you",
      AVAILABILITY_COPY.stoppedByYou,
      "ok",
      input.harness !== undefined ? `crewhaus daemon start ${input.harness}` : null,
    );
  } else if (input.resident === "absent") {
    say(
      "no-restart-after-reboot",
      AVAILABILITY_COPY.noRestartAfterReboot,
      "warn",
      "crewhaus hangar install",
    );
  } else if (input.autostart === false) {
    // Only a new activation sets it; no command turns it on for the build already active.
    say("not-autostart", AVAILABILITY_COPY.notAutostart, "warn");
  } else if (input.platform === "linux" && host?.lingering === true) {
    say("restarts-after-reboot", AVAILABILITY_COPY.restartsAfterReboot, "ok");
  } else if (input.platform === "linux") {
    // A Linux user's services start at sign-in unless lingering is on (or not known to be).
    const command = `loginctl enable-linger ${input.user ?? "<user>"}`;
    say(
      "restarts-after-sign-in",
      AVAILABILITY_COPY.restartsAfterSignInLinux(command),
      "warn",
      command,
    );
  } else {
    // A macOS LaunchAgent starts when its user signs in.
    say("restarts-after-sign-in", AVAILABILITY_COPY.restartsAfterSignIn, "ok");
  }
  if (host?.sleeps === true) say("sleeps", AVAILABILITY_COPY.sleeps, "warn");
  if (host !== undefined && host.resumeGaps > 0) {
    say("slept-this-week", AVAILABILITY_COPY.sleptThisWeek(host.resumeGaps), "warn");
  }
  return out;
}
