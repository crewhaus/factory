/**
 * A condition that holds is told once, however a file or folder it is read from fails to be
 * read for one tick: what Home could not read says nothing about it, and Home says once that
 * it could not. The same where the system calls such a file missing.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { CONDITIONS, type Row, toldOnce } from "./__test__/told-once";

const asExpected = (rows: readonly Row[]) => {
  // Not a table that lost its rows.
  expect(rows.length).toBeGreaterThan(50);
  expect(rows).toEqual(
    rows.map(({ way }) => ({ way, told: [...CONDITIONS], said: way === "nothing" ? 0 : 1 })),
  );
};

describe("a condition is told once, whatever could not be read for a tick", () => {
  test("as this system answers", async () => {
    asExpected(await toldOnce());
  }, 120_000); // a Home that ticks over a hundred times

  test("as Windows answers", async () => {
    const child = Bun.spawn([process.execPath, "test", "./told-once-windows.ts"], {
      cwd: join(import.meta.dir, "__test__"),
      env: { ...process.env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect([await child.exited, err]).toEqual([0, expect.any(String)]);
    const [, rows] = /^TOLD_ONCE=(.*)$/m.exec(out) ?? [];
    asExpected(JSON.parse(rows ?? "[]") as Row[]);
  }, 180_000); // the same table, in a process of its own
});
