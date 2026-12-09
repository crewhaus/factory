import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeGitHub } from "service-fakes";
import { startFlow, takeFlow } from "./flows";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function root(): string {
  const d = mkdtempSync(join(tmpdir(), "github-flows-"));
  dirs.push(d);
  return d;
}

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const flow = {
  purpose: "manifest" as const,
  principal: "prn_01hzx3k8m2v7q9w4r6t1y5z0ab",
  host: "localhost:7777",
  returnTo: "#/connections/github" as const,
};

function scan(dir: string, needle: string): boolean {
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    try {
      if (readFileSync(join(dir, name), "utf8").includes(needle)) return true;
    } catch {
      // A directory.
    }
  }
  return name(dir).includes(needle);
}
const name = (dir: string) => (readdirSync(dir, { recursive: true }) as string[]).join("\n");

describe("flow states", () => {
  test("a state works once, for its purpose and Host, within the hour; only its digest is kept", async () => {
    const fake = fakeGitHub();
    try {
      const home = root();
      const state = startFlow(home, flow, () => NOW);
      expect(scan(home, state)).toBe(false);
      const at = { purpose: "manifest" as const, host: flow.host, now: () => NOW };
      expect(takeFlow(home, state, at)?.flow.principal).toBe(flow.principal);
      expect(takeFlow(home, state, at)).toBeUndefined();

      const late = startFlow(home, flow, () => NOW);
      expect(takeFlow(home, late, { ...at, now: () => NOW + 61 * 60 * 1000 })).toBeUndefined();
      const foreign = startFlow(home, flow, () => NOW);
      expect(takeFlow(home, foreign, { ...at, host: "evil.example" })).toBeUndefined();
      const wrong = startFlow(home, flow, () => NOW);
      expect(takeFlow(home, wrong, { ...at, purpose: "user" })).toBeUndefined();
      // A refused state is spent: the right purpose cannot use it after.
      expect(takeFlow(home, wrong, at)).toBeUndefined();
      expect(fake.requests().filter((r) => r.includes("/conversions"))).toEqual([]);
    } finally {
      await fake.stop();
    }
  });

  test("a return outside the known pages is refused", () => {
    expect(() =>
      startFlow(root(), { ...flow, returnTo: "https://evil.example" as never }, () => NOW),
    ).toThrow();
  });
});
