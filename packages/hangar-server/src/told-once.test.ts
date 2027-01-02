/**
 * A condition that holds is told once, however a file or folder it is read from fails to be
 * read for one tick: what Home could not read says nothing about it, and Home says once that
 * it could not. The same where the system calls such a file missing. And what Home will not
 * read later either, a harness's spec that is not there, keeps nothing from being told.
 */
import { describe, expect, test } from "bun:test";
import { renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { mintRunId } from "@crewhaus/control-contract";
import { append, runsLedger } from "@crewhaus/control-records";
import { CONDITIONS, type Row, toldOnce } from "./__test__/told-once";
import { makeFixtureHarness } from "./fixture";
import { bootTestServer } from "./testkit";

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

describe("a failed run is told, whatever spec its harness has", () => {
  const MIN = 60_000;
  const NOW = Date.parse("2026-11-10T12:00:00.000Z");
  /** Where a harness's spec is, and the minute its failed runs are told. */
  const SPECS: ReadonlyArray<readonly [string, number]> = [
    ["plain", 1],
    ["yml", 1],
    ["linked", 1],
    // One that is away may be back in a moment, so its failures wait for that first: from
    // minute 0, when the rules are set, which ticks once.
    ["none", 10],
  ];

  test("under its other name, linked from elsewhere, or none at all", async () => {
    let clock = NOW;
    const t = bootTestServer({ now: () => clock });
    try {
      const api = async (path: string, method: string, body?: unknown) => {
        const init = { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) };
        const answer = await t.api(path, init);
        if (answer.status >= 300) throw new Error(`${method} ${path}: ${answer.status}`);
        return answer.body;
      };
      for (const [name] of SPECS) {
        const dir = join(t.harnessesRoot, name);
        makeFixtureHarness(dir, { specName: name, noSpec: name === "none" });
        const spec = join(dir, "crewhaus.yaml");
        if (name === "yml") renameSync(spec, join(dir, "crewhaus.yml"));
        if (name === "linked") {
          renameSync(spec, join(t.workspace, "shared.yaml"));
          symlinkSync(join(t.workspace, "shared.yaml"), spec);
        }
        for (const failureClass of ["auth", "crewhaus_budget"]) {
          const row = { id: mintRunId({ now: NOW - MIN }), trigger: { kind: "api" } };
          const at = new Date(NOW - MIN).toISOString();
          for (const over of [{ state: "running" }, { state: "failed", failureClass }]) {
            if (!append(runsLedger(dir), { ...row, at, ...over }).ok) throw new Error("no row");
          }
        }
        await api("/api/harnesses", "POST", { dir });
      }
      const kinds = ["exit-30", "exit-31", "exit-33"];
      await api("/api/notifications", "PUT", {
        rules: kinds.map((kind) => ({ kind, enabled: true, sinks: ["in-app"] })),
      });
      const told = new Map<string, number>();
      let lines = 0;
      for (let n = 1; n <= 15; n++) {
        clock = NOW + n * MIN;
        await t.server.scheduler.tick();
        const { inApp } = (await api("/api/notifications", "GET")) as {
          inApp: Array<{ kind: string; specName: string }>;
        };
        for (const { kind, specName } of inApp) {
          const key = `${specName} ${kind}`;
          if (!told.has(key)) told.set(key, n);
        }
        lines = inApp.length;
      }
      const expected = SPECS.flatMap(([name, n]) => [
        [`${name} exit-30`, n],
        [`${name} exit-33`, n],
      ]);
      expect([...told].sort()).toEqual(expected.sort() as Array<[string, number]>);
      // Each of them once.
      expect(lines).toBe(expected.length);
    } finally {
      await t.stop();
    }
  }, 60_000); // a Home that ticks fifteen times over four harnesses
});
