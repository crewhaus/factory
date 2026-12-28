/**
 * Why a record was not written, in words a receipt may hold: which of the three it was, with
 * no path and no process in it. The raw text is beside it, for a head's own log.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changeConnections } from "./connections";
import { RecordsBusyError } from "./io";
import { connectionsTrouble, warnTrouble } from "./trouble";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "trouble-"));
  made.push(dir);
  return dir;
};

describe("why Home's connections were not changed", () => {
  test("a held lock, a folder that cannot be written, and anything else each have their own words", () => {
    const raw = "/srv/home/connections/lock is held by pid 4242";
    const thrown = (code?: string) =>
      Object.assign(new Error(raw), code !== undefined ? { code } : {});
    const other = "Home's connections could not be changed.";
    for (const [err, reason] of [
      [new RecordsBusyError(raw), "Home's connections are in use. Try again."],
      ...["EACCES", "EPERM", "EROFS", "ENOSPC"].map((code) => [
        thrown(code),
        `Home's connections folder cannot be written (${code}).`,
      ]),
      [
        { ok: false, code: "permission-denied", reason: raw, path: "connections" },
        "Home's connections folder cannot be written (permission denied).",
      ],
      [{ ok: false, code: "is-symlink", reason: raw, path: "connections" }, other],
      // Told by its type and code, never by what its text says.
      [thrown(), other],
      [thrown("EIO"), other],
      [raw, other],
    ] as const) {
      expect(connectionsTrouble(err)).toEqual({ reason: reason as string, detail: raw });
    }
  });

  test("the raw text goes to a head's log, and to nothing when it has none", () => {
    const heard: string[] = [];
    warnTrouble({ reason: "Not done.", detail: "/srv/lock" }, (line) => heard.push(line));
    warnTrouble({ reason: "Not done." }, (line) => heard.push(line));
    warnTrouble({ reason: "Not done.", detail: "/srv/lock" });
    expect(heard).toEqual(["Not done. /srv/lock"]);
  });

  test("a lock another process holds is answered so by the writer itself", async () => {
    const root = temp();
    mkdirSync(join(root, "connections"));
    writeFileSync(join(root, "connections", "lock"), JSON.stringify({ pid: 4242 }));
    const done = await changeConnections(root, () => true);
    expect(done).toEqual({
      ok: false,
      code: "unavailable",
      reason: "Home's connections are in use. Try again.",
      detail: expect.stringContaining("pid 4242"),
    });
  }, 20_000); // It waits its whole two seconds for the lock.
});
