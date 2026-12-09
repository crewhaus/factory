import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeGitHub } from "service-fakes";
import {
  FLOW_COOKIE,
  clearFlowCookie,
  flowCookie,
  flowCookieOf,
  startFlow,
  takeFlow,
} from "./flows";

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
  test("a state works once, for its purpose and Host, within the hour; only digests are kept", async () => {
    const fake = fakeGitHub();
    try {
      const home = root();
      const { state, browser } = startFlow(home, flow, () => NOW);
      expect(scan(home, state)).toBe(false);
      expect(scan(home, browser)).toBe(false);
      const at = (b: string) => ({
        purpose: "manifest" as const,
        host: flow.host,
        browser: b,
        now: () => NOW,
      });
      expect(takeFlow(home, state, at(browser))?.flow.principal).toBe(flow.principal);
      expect(takeFlow(home, state, at(browser))).toBeUndefined();

      const late = startFlow(home, flow, () => NOW);
      expect(
        takeFlow(home, late.state, { ...at(late.browser), now: () => NOW + 61 * 60 * 1000 }),
      ).toBeUndefined();
      const foreign = startFlow(home, flow, () => NOW);
      expect(
        takeFlow(home, foreign.state, { ...at(foreign.browser), host: "evil.example" }),
      ).toBeUndefined();
      const wrong = startFlow(home, flow, () => NOW);
      expect(
        takeFlow(home, wrong.state, { ...at(wrong.browser), purpose: "user" }),
      ).toBeUndefined();
      // A refused state is spent: the right purpose cannot use it after.
      expect(takeFlow(home, wrong.state, at(wrong.browser))).toBeUndefined();
      expect(fake.requests().filter((r) => r.includes("/conversions"))).toEqual([]);
    } finally {
      await fake.stop();
    }
  });

  test("a state is taken only with the cookie of the browser that started it", () => {
    const home = root();
    const mine = startFlow(home, flow, () => NOW);
    const other = startFlow(home, flow, () => NOW);
    const at = (browser: string | undefined) => ({
      purpose: "manifest" as const,
      host: flow.host,
      browser,
      now: () => NOW,
    });
    expect(takeFlow(home, mine.state, at(undefined))).toBeUndefined();
    expect(takeFlow(home, mine.state, at(other.browser))).toBeUndefined();
    // Neither spent it: the browser that started it still can.
    expect(takeFlow(home, mine.state, at(mine.browser))?.flow.principal).toBe(flow.principal);
  });

  test("the cookie is HttpOnly, SameSite=Lax, sent only to the callbacks, for the hour, Secure under https", () => {
    const value = "a".repeat(43);
    expect(flowCookie(value, true)).toBe(
      `${FLOW_COOKIE}=${value}; HttpOnly; SameSite=Lax; Secure; Path=/oauth/github/; Max-Age=3600`,
    );
    expect(flowCookie(value, false)).not.toContain("Secure");
    expect(clearFlowCookie(false)).toContain("Max-Age=0");
    expect(flowCookieOf(`other=1; ${FLOW_COOKIE}=${value}`)).toBe(value);
    expect(flowCookieOf(`${FLOW_COOKIE}=short`)).toBeUndefined();
    expect(flowCookieOf(null)).toBeUndefined();
  });
});
