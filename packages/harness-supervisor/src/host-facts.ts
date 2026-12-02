/**
 * What this computer does to a harness meant to run continuously: whether it sleeps on its
 * own, and on Linux whether it may suspend and whether a user's services keep running once
 * they sign out ("lingering"). Each fact comes from one probe with a closed argv and a 2 s
 * timeout; a probe that cannot answer leaves its fact `undefined` ("could not be told" is
 * never "no").
 *
 * | Platform | Probe | Fact |
 * |---|---|---|
 * | macOS | `/usr/bin/pmset -g` | `sleeps`: the `sleep` minutes are not 0 |
 * | Linux | `systemctl is-enabled suspend.target sleep.target` | `suspendEnabled`: either is enabled or static |
 * | Linux | `loginctl show-user <user> -p Linger` | `lingering`: `Linger=yes` |
 *
 * Windows has no probe here. Nothing is read from the computer's name.
 */
import { spawnSync } from "node:child_process";

export const HOST_PROBE_TIMEOUT_MS = 2_000;

/** One probe's answer: its exit code and what it printed, or `undefined` when it did not run. */
export type HostProbeAnswer = { readonly code: number; readonly stdout: string } | undefined;

export type HostProbeExec = (argv: readonly string[], timeoutMs: number) => HostProbeAnswer;

export type HostFacts = {
  readonly platform: NodeJS.Platform;
  readonly sleeps?: boolean;
  readonly suspendEnabled?: boolean;
  readonly lingering?: boolean;
};

export const PMSET_ARGV: readonly string[] = ["/usr/bin/pmset", "-g"];
export const SUSPEND_ARGV: readonly string[] = [
  "systemctl",
  "is-enabled",
  "suspend.target",
  "sleep.target",
];
/** `loginctl show-user <user> -p Linger`, for a user name of the usual characters only. */
export function lingerArgv(user: string): readonly string[] | undefined {
  return /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/.test(user)
    ? ["loginctl", "show-user", user, "-p", "Linger"]
    : undefined;
}

export const defaultHostProbeExec: HostProbeExec = (argv, timeoutMs) => {
  const [program, ...rest] = argv;
  if (program === undefined) return undefined;
  try {
    const ran = spawnSync(program, rest, {
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (ran.error !== undefined || ran.status === null) return undefined;
    return { code: ran.status, stdout: typeof ran.stdout === "string" ? ran.stdout : "" };
  } catch {
    return undefined;
  }
};

/** Read this computer's facts through `exec`. A probe that does not answer leaves its fact out. */
export function readHostFacts(
  input: {
    readonly platform?: NodeJS.Platform;
    readonly exec?: HostProbeExec;
    /** The user whose services Home runs as (Linux lingering). */
    readonly user?: string;
  } = {},
): HostFacts {
  const platform = input.platform ?? process.platform;
  const exec = input.exec ?? defaultHostProbeExec;
  if (platform === "darwin") {
    const out = exec(PMSET_ARGV, HOST_PROBE_TIMEOUT_MS);
    const minutes =
      out !== undefined && out.code === 0 ? out.stdout.match(/^\s*sleep\s+(\d+)/m)?.[1] : undefined;
    return { platform, ...(minutes !== undefined ? { sleeps: Number(minutes) !== 0 } : {}) };
  }
  if (platform === "linux") {
    const suspend = exec(SUSPEND_ARGV, HOST_PROBE_TIMEOUT_MS);
    const states =
      suspend === undefined
        ? []
        : suspend.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line !== "");
    const suspendEnabled =
      states.length === 0
        ? undefined
        : states.some((state) => state === "enabled" || state === "static");
    const argv = input.user !== undefined ? lingerArgv(input.user) : undefined;
    const linger = argv !== undefined ? exec(argv, HOST_PROBE_TIMEOUT_MS) : undefined;
    const lingerValue =
      linger !== undefined && linger.code === 0
        ? linger.stdout.match(/^Linger=(yes|no)\s*$/m)?.[1]
        : undefined;
    return {
      platform,
      ...(suspendEnabled !== undefined ? { suspendEnabled, sleeps: suspendEnabled } : {}),
      ...(lingerValue !== undefined ? { lingering: lingerValue === "yes" } : {}),
    };
  }
  return { platform };
}
