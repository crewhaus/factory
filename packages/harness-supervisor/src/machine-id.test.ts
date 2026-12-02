import { describe, expect, test } from "bun:test";
import {
  LINUX_MACHINE_FILES,
  MACHINE_ID_TIMEOUT_MS,
  MACOS_MACHINE_ARGV,
  WINDOWS_MACHINE_ARGV,
  machineDigest,
  machineId,
  readMachineId,
} from "./machine-id";

const UUID = "12345678-ABCD-4EF0-9876-0123456789AB";

describe("this machine's id", () => {
  test("macOS: IOPlatformUUID from ioreg, by its closed argv and a 2 s timeout, recorded as a digest", () => {
    const calls: Array<[readonly string[], number]> = [];
    const id = readMachineId({
      platform: "darwin",
      exec: (argv, timeoutMs) => {
        calls.push([argv, timeoutMs]);
        return `+-o J314sAP  <class IOPlatformExpertDevice>\n    {\n      "IOPlatformUUID" = "${UUID}"\n    }\n`;
      },
      readFile: () => {
        throw new Error("not read on macOS");
      },
    });
    expect(calls).toEqual([
      [["/usr/sbin/ioreg", "-rd1", "-c", "IOPlatformExpertDevice"], MACHINE_ID_TIMEOUT_MS],
    ]);
    expect(MACOS_MACHINE_ARGV).toEqual(calls[0]?.[0] as readonly string[]);
    expect(MACHINE_ID_TIMEOUT_MS).toBe(2_000);
    expect(id).toBe(machineDigest(UUID));
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(id).not.toContain(UUID);
  });

  test("Linux: /etc/machine-id, then the dbus copy; nothing is run", () => {
    const read: string[] = [];
    const id = readMachineId({
      platform: "linux",
      exec: () => {
        throw new Error("nothing runs on Linux");
      },
      readFile: (path) => {
        read.push(path);
        return path === "/var/lib/dbus/machine-id" ? "0123456789abcdef0123456789abcdef\n" : "";
      },
    });
    expect(read).toEqual([...LINUX_MACHINE_FILES]);
    expect(id).toBe(machineDigest("0123456789abcdef0123456789abcdef"));
  });

  test("Windows: MachineGuid from reg query", () => {
    const calls: Array<readonly string[]> = [];
    const id = readMachineId({
      platform: "win32",
      exec: (argv) => {
        calls.push(argv);
        return `\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    ${UUID}\r\n\r\n`;
      },
    });
    expect(calls).toEqual([WINDOWS_MACHINE_ARGV]);
    expect(id).toBe(machineDigest(UUID));
  });

  test("a probe that cannot answer is no id, never a guess", () => {
    expect(readMachineId({ platform: "darwin", exec: () => undefined })).toBeUndefined();
    expect(readMachineId({ platform: "darwin", exec: () => "no uuid here" })).toBeUndefined();
    expect(readMachineId({ platform: "win32", exec: () => undefined })).toBeUndefined();
    expect(readMachineId({ platform: "linux", readFile: () => undefined })).toBeUndefined();
    expect(readMachineId({ platform: "linux", readFile: () => "  \n" })).toBeUndefined();
  });

  test("read once per process", () => {
    expect(machineId()).toBe(machineId());
  });
});
