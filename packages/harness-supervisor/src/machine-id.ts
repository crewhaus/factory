/**
 * This machine, by a stable id: the one a pump lease records so two managers on one
 * machine judge each other by the pid probe, whatever the machine's network name says.
 *
 * | Platform | Source |
 * |---|---|
 * | macOS | `IOPlatformUUID` from `/usr/sbin/ioreg -rd1 -c IOPlatformExpertDevice` |
 * | Linux | `/etc/machine-id`, then `/var/lib/dbus/machine-id` |
 * | Windows | `MachineGuid` from `reg query HKLM\SOFTWARE\Microsoft\Cryptography /v MachineGuid` |
 *
 * Every command line is a closed argv with a 2 s timeout. The id is recorded as a short
 * sha256 digest, never as read, and is `undefined` when no source answers. It is read once
 * per process ({@link machineId}); {@link readMachineId} takes its sources injected.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/** How long one probe may take. */
export const MACHINE_ID_TIMEOUT_MS = 2_000;

export type MachineIdSources = {
  readonly platform?: NodeJS.Platform;
  /** Run a closed argv; its stdout when it exits 0, else `undefined`. */
  readonly exec?: (argv: readonly string[], timeoutMs: number) => string | undefined;
  /** A small file's text, or `undefined` when it cannot be read. */
  readonly readFile?: (path: string) => string | undefined;
};

export const MACOS_MACHINE_ARGV: readonly string[] = [
  "/usr/sbin/ioreg",
  "-rd1",
  "-c",
  "IOPlatformExpertDevice",
];
export const WINDOWS_MACHINE_ARGV: readonly string[] = [
  "reg",
  "query",
  "HKLM\\SOFTWARE\\Microsoft\\Cryptography",
  "/v",
  "MachineGuid",
];
export const LINUX_MACHINE_FILES: readonly string[] = [
  "/etc/machine-id",
  "/var/lib/dbus/machine-id",
];

const defaultExec = (argv: readonly string[], timeoutMs: number): string | undefined => {
  const [program, ...rest] = argv;
  if (program === undefined) return undefined;
  try {
    const ran = spawnSync(program, rest, {
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return ran.status === 0 && typeof ran.stdout === "string" ? ran.stdout : undefined;
  } catch {
    return undefined;
  }
};

const defaultReadFile = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

/** The id as a lease records it: a short digest of what the platform answered. */
export function machineDigest(raw: string): string {
  return createHash("sha256").update(`crewhaus-machine\u0000${raw}`).digest("hex").slice(0, 16);
}

/** What the platform answers as its machine id, as it answers it, or `undefined`. */
function rawMachineId(sources: MachineIdSources): string | undefined {
  const platform = sources.platform ?? process.platform;
  const exec = sources.exec ?? defaultExec;
  const readFile = sources.readFile ?? defaultReadFile;
  if (platform === "darwin") {
    const out = exec(MACOS_MACHINE_ARGV, MACHINE_ID_TIMEOUT_MS);
    return out?.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/)?.[1];
  }
  if (platform === "win32") {
    const out = exec(WINDOWS_MACHINE_ARGV, MACHINE_ID_TIMEOUT_MS);
    return out?.match(/MachineGuid\s+REG_SZ\s+(\S+)/)?.[1];
  }
  for (const file of LINUX_MACHINE_FILES) {
    const text = readFile(file)?.trim();
    if (text !== undefined && text !== "") return text;
  }
  return undefined;
}

/** This machine's id as a digest, read from the given sources; `undefined` when none answers. */
export function readMachineId(sources: MachineIdSources = {}): string | undefined {
  const raw = rawMachineId(sources)?.trim();
  return raw !== undefined && raw !== "" ? machineDigest(raw) : undefined;
}

let cached: { readonly value: string | undefined } | undefined;

/** This machine's id ({@link readMachineId}), read once per process. */
export function machineId(): string | undefined {
  cached ??= { value: readMachineId() };
  return cached.value;
}
