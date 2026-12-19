import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeGitHub } from "service-fakes";
import {
  clearFlowCookie,
  flowCookie,
  flowCookieName,
  flowCookieOf,
  flowDigestOf,
  flowIsOpenFor,
  returnFlow,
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

  test("a flow's cookie is its own: HttpOnly, SameSite=Lax, sent only to the flow's pages, for the hour, Secure under https", () => {
    const { digest, browser } = startFlow(root(), flow, () => NOW);
    const name = flowCookieName(digest);
    expect(name).toBe(`crewhaus_github_flow_${digest.slice(0, 16)}`);
    expect(flowCookie({ digest, browser }, true)).toBe(
      `${name}=${browser}; HttpOnly; SameSite=Lax; Secure; Path=/oauth/github/; Max-Age=3600`,
    );
    expect(flowCookie({ digest, browser }, false)).not.toContain("Secure");
    expect(clearFlowCookie(digest, false)).toStartWith(`${name}=; `);
    expect(clearFlowCookie(digest, false)).toContain("Max-Age=0");
    expect(flowCookieOf(`other=1; ${name}=${browser}`, digest)).toBe(browser);
    expect(flowCookieOf(`${name}=short`, digest)).toBeUndefined();
    expect(flowCookieOf(null, digest)).toBeUndefined();
  });

  test("two flows started in one browser each keep their own cookie, and each is taken by its own", () => {
    const home = root();
    const flows = [startFlow(home, flow, () => NOW), startFlow(home, flow, () => NOW)];
    const jar = flows.map((f) => `${flowCookieName(f.digest)}=${f.browser}`).join("; ");
    for (const { state, digest } of flows) {
      expect(flowDigestOf(state)).toBe(digest);
      const taken = takeFlow(home, state, {
        purpose: "manifest",
        host: flow.host,
        browser: flowCookieOf(jar, digest),
        now: () => NOW,
      });
      expect(taken?.digest).toBe(digest);
    }
  });

  test("a flow is open only for the browser that started it, until it is taken or its hour is past", () => {
    const home = root();
    const mine = startFlow(home, flow, () => NOW);
    const other = startFlow(home, flow, () => NOW);
    const jar = (f: typeof mine) => `${flowCookieName(mine.digest)}=${f.browser}`;
    expect(flowIsOpenFor(home, mine.digest, null, NOW)).toBe(false);
    expect(flowIsOpenFor(home, mine.digest, jar(other), NOW)).toBe(false);
    expect(flowIsOpenFor(home, mine.digest, jar(mine), NOW + 61 * 60 * 1000)).toBe(false);
    expect(flowIsOpenFor(home, mine.digest, jar(mine), NOW)).toBe(true);
    const take = () =>
      takeFlow(home, mine.state, {
        purpose: "manifest",
        host: flow.host,
        browser: mine.browser,
        now: () => NOW,
      });
    expect(take()).toBeDefined();
    expect(flowIsOpenFor(home, mine.digest, jar(mine), NOW)).toBe(false);
    // Put back, it can be taken once more.
    expect(returnFlow(home, mine.digest)).toBe(true);
    expect(take()).toBeDefined();
    expect(take()).toBeUndefined();
  });
});
