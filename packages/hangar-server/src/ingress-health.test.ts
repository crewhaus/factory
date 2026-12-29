import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeOwnerBlock } from "@crewhaus/access-control";
import {
  INGRESS_HEALTH_EVERY_MS,
  type IngressFetch,
  MAX_ANSWER_BYTES,
  ingressHealthSweep,
  readIngressHealth,
} from "./ingress-health";
import { createSchedulerHost } from "./scheduler-host";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const URL_A = "https://hooks.example.test";
const URL_B = "https://other.example.test";
const NOW = Date.parse("2026-12-10T10:00:00.000Z");

function home(publicUrl: string | undefined = URL_A) {
  const root = mkdtempSync(join(tmpdir(), "ingress-health-"));
  roots.push(root);
  if (publicUrl !== "") writeOwnerBlock(root, "ingress", { publicUrl, port: 4210 });
  return { root, file: join(root, "connections", "ingress-health.json") };
}

type Asked = { readonly url: URL; readonly init: RequestInit };

/** One run of the sweep, with `answer` where the network would be. */
async function check(
  root: string,
  answer: (nonce: string, asked: Asked) => Response | Promise<Response>,
  signal?: AbortSignal,
) {
  const asked: Asked[] = [];
  const fetch: IngressFetch = async (url, init) => {
    const one = { url: new URL(url), init };
    asked.push(one);
    return answer(one.url.searchParams.get("n") ?? "", one);
  };
  const warnings: string[] = [];
  await ingressHealthSweep({
    hangarRoot: root,
    now: () => NOW,
    fetch,
    ...(signal !== undefined ? { deadline: () => signal } : {}),
  }).run({ now: NOW, home: undefined, warn: (m) => warnings.push(m) } as never);
  expect(warnings).toEqual([]);
  return asked;
}
const echo = (n: string) => Response.json({ health: "ok", n });

/** A body that hands out `chunk` for ever, or nothing, and knows when it was let go. */
function endless(chunk?: string) {
  const seen = { cancelled: false, pulled: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (chunk === undefined) return new Promise<void>(() => undefined);
      seen.pulled += 1;
      controller.enqueue(new TextEncoder().encode(chunk));
    },
    cancel() {
      seen.cancelled = true;
    },
  });
  return { seen, body };
}

describe("asking Home's own public address", () => {
  test("with none set, nothing is asked and nothing is written", async () => {
    const { root, file } = home("");
    expect(await check(root, echo)).toEqual([]);
    expect(existsSync(file)).toBe(false);
  });

  test("the nonce coming back is a yes; the question has no credential and follows no redirect", async () => {
    const { root, file } = home();
    const [first] = await check(root, echo);
    const [second] = await check(root, echo);
    if (first === undefined || second === undefined) throw new Error("not asked");
    expect(first.url.href).toMatch(
      /^https:\/\/hooks\.example\.test\/hooks\/health\?n=[0-9a-f]{32}$/,
    );
    expect(first.init.redirect).toBe("manual");
    expect(first.init.signal).toBeInstanceOf(AbortSignal);
    expect([...new Headers(first.init.headers).keys()]).toEqual([]);
    expect(second.url.href).not.toBe(first.url.href);
    const kept = { v: 1, checkedAt: "2026-12-10T10:00:00.000Z", ok: true, publicUrl: URL_A };
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(kept);
    expect(readIngressHealth(root, URL_A)).toEqual(kept as never);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("anything else is a no, never a throw", async () => {
    const padded = (n: string, size: number) =>
      new Response(JSON.stringify({ n }).padEnd(size, " "), { status: 200 });
    const cases: ReadonlyArray<readonly [string, (n: string) => Response | Promise<Response>]> = [
      [
        "a redirect, to a page that would answer",
        (n) => new Response(JSON.stringify({ n }), { status: 302, headers: { location: URL_B } }),
      ],
      ["an error that holds the nonce", (n) => Response.json({ n }, { status: 500 })],
      ["another nonce", () => echo("0".repeat(32))],
      ["no JSON", () => new Response("<html>")],
      ["null", () => new Response("null")],
      ["no body", () => new Response(null, { status: 204 })],
      ["a byte too many", (n) => padded(n, MAX_ANSWER_BYTES + 1)],
      ["no network", () => Promise.reject(new Error("unreachable"))],
    ];
    for (const [name, answer] of cases) {
      const { root } = home();
      await check(root, answer);
      expect([name, readIngressHealth(root, URL_A)?.ok]).toEqual([name, false]);
    }
    const { root } = home();
    await check(root, (n) => padded(n, MAX_ANSWER_BYTES));
    expect(readIngressHealth(root, URL_A)?.ok).toBe(true);
  });

  test("a body past the limit is let go, and not read on", async () => {
    const { root } = home();
    const { seen, body } = endless("x".repeat(600));
    await check(root, () => new Response(body));
    expect(seen.cancelled).toBe(true);
    expect(seen.pulled).toBeLessThan(5);
    expect(readIngressHealth(root, URL_A)?.ok).toBe(false);
  });

  test("the deadline covers the body: one that never ends is let go when it passes", async () => {
    const { root } = home();
    const { seen, body } = endless();
    const deadline = new AbortController();
    await check(
      root,
      () => {
        queueMicrotask(() => deadline.abort());
        return new Response(body);
      },
      deadline.signal,
    );
    expect(seen.cancelled).toBe(true);
    expect(readIngressHealth(root, URL_A)?.ok).toBe(false);
    // One that never answers at all, too.
    const silent = new AbortController();
    const other = home();
    await check(
      other.root,
      () => {
        queueMicrotask(() => silent.abort());
        return new Promise<Response>(() => undefined);
      },
      silent.signal,
    );
    expect(readIngressHealth(other.root, URL_A)?.ok).toBe(false);
  });

  test("a check in hand when Home stops ends at once, and leaves no result", async () => {
    const { root, file } = home();
    const stopping = new AbortController();
    await ingressHealthSweep({
      hangarRoot: root,
      now: () => NOW,
      stopping: stopping.signal,
      fetch: () => {
        queueMicrotask(() => stopping.abort());
        return new Promise<Response>(() => undefined);
      },
    }).run({ now: NOW, home: undefined, warn: () => undefined } as never);
    expect(existsSync(file)).toBe(false);
  });

  test("an address that changed or went while it was asked leaves no result", async () => {
    for (const after of [{ publicUrl: URL_B, port: 4210 }, undefined]) {
      const { root, file } = home();
      await check(root, (n) => {
        writeOwnerBlock(root, "ingress", after);
        return echo(n);
      });
      expect(existsSync(file)).toBe(false);
    }
  });

  test("a result is read for its own address only, and a damaged one is none", async () => {
    const { root, file } = home();
    await check(root, echo);
    expect(readIngressHealth(root, URL_A)?.ok).toBe(true);
    expect(readIngressHealth(root, URL_B)).toBeUndefined();
    const good = JSON.parse(readFileSync(file, "utf8"));
    for (const bad of [
      "{",
      "null",
      "[]",
      { ...good, v: 2 },
      { ...good, ok: "yes" },
      { ...good, checkedAt: "soon" },
    ]) {
      writeFileSync(file, typeof bad === "string" ? bad : JSON.stringify(bad));
      expect(readIngressHealth(root, URL_A)).toBeUndefined();
    }
  });

  test("Home's tick asks again after ten minutes, not before", async () => {
    const { root } = home();
    let now = NOW;
    let asked = 0;
    const host = createSchedulerHost({
      now: () => now,
      home: undefined,
      jobs: {} as never,
      onWarn: () => undefined,
      timers: { setTimeout: () => undefined, clearTimeout: () => undefined },
    });
    host.register(
      ingressHealthSweep({
        hangarRoot: root,
        now: () => now,
        fetch: async (url) => {
          asked += 1;
          return echo(new URL(url).searchParams.get("n") ?? "");
        },
      }),
    );
    await host.tick();
    now = NOW + INGRESS_HEALTH_EVERY_MS - 1;
    await host.tick();
    expect(asked).toBe(1);
    now = NOW + 10 * 60_000;
    await host.tick();
    expect(asked).toBe(2);
  });
});
