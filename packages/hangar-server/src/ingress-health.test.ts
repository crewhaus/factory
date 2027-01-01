import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeOwnerBlock } from "@crewhaus/access-control";
import { hearsWebhooks } from "./github";
import {
  INGRESS_HEALTH_EVERY_MS,
  type IngressFetch,
  MAX_ANSWER_BYTES,
  createAddressCheck,
  webhookAddressOf,
  webhookAddressProblem,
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

/** What Home says of the address from its record alone, `NOW` unless told. */
const said = (root: string, url = URL_A, now = NOW) => webhookAddressOf(root, url, now);

/**
 * One run of the sweep, with `answer` where the network would be. The question arrives at
 * Home's own listener on its way unless `arrives` is false.
 */
async function check(
  root: string,
  answer: (nonce: string, asked: Asked) => Response | Promise<Response>,
  opts: {
    readonly signal?: AbortSignal;
    readonly arrives?: boolean;
    readonly listening?: boolean;
  } = {},
) {
  const { signal, arrives = true, listening = true } = opts;
  const asked: Asked[] = [];
  const warnings: string[] = [];
  const made = createAddressCheck({
    hangarRoot: root,
    now: () => NOW,
    listening: () => listening,
    fetch: async (url, init) => {
      const one = { url: new URL(url), init };
      asked.push(one);
      const nonce = one.url.searchParams.get("n") ?? "";
      if (arrives) made.heard(nonce);
      return answer(nonce, one);
    },
    ...(signal !== undefined ? { deadline: () => signal } : {}),
  });
  await made.sweep.run({ now: NOW, home: undefined, warn: (m) => warnings.push(m) } as never);
  return { asked, warnings, made };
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
    expect((await check(root, echo)).asked).toEqual([]);
    expect(existsSync(file)).toBe(false);
  });

  test("the nonce coming back is a yes; the question has no credential and follows no redirect", async () => {
    const { root, file } = home();
    const [first] = (await check(root, echo)).asked;
    const [second] = (await check(root, echo)).asked;
    if (first === undefined || second === undefined) throw new Error("not asked");
    expect(first.url.href).toMatch(
      /^https:\/\/hooks\.example\.test\/hooks\/health\?n=[0-9a-f]{32}$/,
    );
    expect(first.init.redirect).toBe("manual");
    expect(first.init.signal).toBeInstanceOf(AbortSignal);
    expect([...new Headers(first.init.headers)]).toEqual([["accept-encoding", "identity"]]);
    expect((first.init as { decompress?: boolean }).decompress).toBe(false);
    expect(second.url.href).not.toBe(first.url.href);
    const kept = { v: 1, checkedAt: "2026-12-10T10:00:00.000Z", ok: true, publicUrl: URL_A };
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(kept);
    expect(said(root)).toEqual({ url: URL_A, checkedAt: kept.checkedAt, reached: true });
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("an answer that did not come through Home's own listener is a no", async () => {
    const elsewhere = home();
    // Another Home answers the address, and echoes the nonce as this one would.
    const other = await check(elsewhere.root, echo, { arrives: false });
    expect(other.asked).toHaveLength(1);
    expect(said(elsewhere.root).reached).toBe(false);
    // Arrived, and answered by somebody else on the way back.
    const { root } = home();
    await check(root, () => echo("0".repeat(32)));
    expect(said(root).reached).toBe(false);
    // Another question's nonce is not this one's.
    const wrong = home();
    const made = createAddressCheck({
      hangarRoot: wrong.root,
      now: () => NOW,
      listening: () => true,
      fetch: async (url) => {
        made.heard("0".repeat(32));
        return echo(new URL(url).searchParams.get("n") ?? "");
      },
    });
    await made.sweep.run({ now: NOW, home: undefined, warn: () => undefined } as never);
    expect(said(wrong.root).reached).toBe(false);
  });

  test("while Home itself does not listen the answer is no, and nobody is asked", async () => {
    const { root } = home();
    const { asked } = await check(root, echo, { listening: false });
    expect(asked).toEqual([]);
    expect(said(root)).toMatchObject({ reached: false, checkedAt: "2026-12-10T10:00:00.000Z" });
  });

  test("a packed answer is read as it was sent, never unpacked", async () => {
    // A real server and the real `fetch`: unpacked, this answer would be a yes.
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        const n = new URL(req.url).searchParams.get("n");
        return new Response(Bun.gzipSync(JSON.stringify({ n })), {
          headers: { "content-encoding": "gzip" },
        });
      },
    });
    try {
      const { root } = home();
      const { asked } = await check(root, (_n, { url, init }) =>
        fetch(`http://127.0.0.1:${server.port}${url.pathname}${url.search}`, init),
      );
      expect(asked).toHaveLength(1);
      expect(said(root).reached).toBe(false);
    } finally {
      await server.stop(true);
    }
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
      expect([name, said(root).reached]).toEqual([name, false]);
    }
    const { root } = home();
    await check(root, (n) => padded(n, MAX_ANSWER_BYTES));
    expect(said(root).reached).toBe(true);
  });

  test("a body past the limit is let go, and not read on", async () => {
    const { root } = home();
    const { seen, body } = endless("x".repeat(600));
    await check(root, () => new Response(body));
    expect(seen.cancelled).toBe(true);
    expect(seen.pulled).toBeLessThan(5);
    expect(said(root).reached).toBe(false);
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
      { signal: deadline.signal },
    );
    expect(seen.cancelled).toBe(true);
    expect(said(root).reached).toBe(false);
    // One that never answers at all, too.
    const silent = new AbortController();
    const other = home();
    await check(
      other.root,
      () => {
        queueMicrotask(() => silent.abort());
        return new Promise<Response>(() => undefined);
      },
      { signal: silent.signal },
    );
    expect(said(other.root).reached).toBe(false);
  });

  test("a check in hand when Home stops ends at once, and leaves no result", async () => {
    const { root, file } = home();
    const stopping = new AbortController();
    await createAddressCheck({
      hangarRoot: root,
      now: () => NOW,
      listening: () => true,
      stopping: stopping.signal,
      fetch: () => {
        queueMicrotask(() => stopping.abort());
        return new Promise<Response>(() => undefined);
      },
    }).sweep.run({ now: NOW, home: undefined, warn: () => undefined } as never);
    expect(existsSync(file)).toBe(false);
  });

  test("an address that changed or went while it was asked leaves no result", async () => {
    for (const after of [
      { publicUrl: URL_B, port: 4210 },
      { publicUrl: URL_A, port: 4211 },
      undefined,
    ]) {
      const { root, file } = home();
      await check(root, (n) => {
        writeOwnerBlock(root, "ingress", after);
        return echo(n);
      });
      expect(existsSync(file)).toBe(false);
    }
  });

  test("a result is read for its own address only, and a damaged one is no yes", async () => {
    const { root, file } = home();
    const none = { url: URL_A, checkedAt: null, reached: null };
    expect(said(root)).toEqual(none);
    await check(root, echo);
    expect(said(root).reached).toBe(true);
    expect(said(root, URL_B)).toEqual({ ...none, url: URL_B });
    const good = JSON.parse(readFileSync(file, "utf8"));
    for (const bad of [
      "{",
      "null",
      "[]",
      { ...good, v: 2 },
      { ...good, ok: "yes" },
      { ...good, checkedAt: "soon" },
      { ...good, publicUrl: 7 },
    ]) {
      writeFileSync(file, typeof bad === "string" ? bad : JSON.stringify(bad));
      expect(said(root)).toEqual({ ...none, reached: false });
    }
  });

  test("a result says something for half an hour, also when the clock was set back", async () => {
    const { root } = home();
    await check(root, echo);
    const HALF_HOUR = 30 * 60_000;
    for (const [now, reached] of [
      [NOW + HALF_HOUR, true],
      [NOW + HALF_HOUR + 1, null],
      [NOW - HALF_HOUR - 1, null],
    ] as const) {
      expect(said(root, URL_A, now)).toEqual({
        url: URL_A,
        checkedAt: "2026-12-10T10:00:00.000Z",
        reached,
      });
    }
  });

  test("a result that cannot be kept is said once, and stands for the Home that made it", async () => {
    const { root, file } = home();
    await check(root, echo);
    // The record's place is taken by a folder: no write replaces it.
    rmSync(file);
    mkdirSync(file);
    const { warnings, made } = await check(root, () => Promise.reject(new Error("unreachable")));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("could not be kept");
    expect(webhookAddressOf(root, URL_A, NOW, made.last()).reached).toBe(false);
    expect(said(root).reached).toBe(false);
    // What it says of one address is nothing of another.
    expect(webhookAddressOf(root, URL_B, NOW, { ...made.last(), ok: true } as never).reached).toBe(
      false,
    );
  });

  test("an app is heard at an address that was reached or never checked, and at no other", () => {
    const at = "2026-12-10T10:00:00.000Z";
    for (const [checkedAt, reached, heard] of [
      [null, null, true],
      [at, true, true],
      [at, false, false],
      [at, null, false],
      [null, false, false],
    ] as const) {
      const address = { url: URL_A, checkedAt, reached };
      expect([address, hearsWebhooks({ webhooks: true }, address)]).toEqual([address, heard]);
      expect(hearsWebhooks({ webhooks: false }, address)).toBe(false);
    }
    expect(hearsWebhooks({ webhooks: true }, null)).toBe(false);
  });

  test("an address Home cannot use is said with the reason; none, or a good one, says nothing", () => {
    expect(webhookAddressProblem(home("").root)).toBeUndefined();
    expect(webhookAddressProblem(home().root)).toBeUndefined();
    const said = webhookAddressProblem(home("http://hooks.example.test").root);
    expect(said).toContain("must name an https publicUrl");
    expect(said).toContain("crewhaus hangar expose");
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
      createAddressCheck({
        hangarRoot: root,
        now: () => now,
        listening: () => true,
        fetch: async (url) => {
          asked += 1;
          return echo(new URL(url).searchParams.get("n") ?? "");
        },
      }).sweep,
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
