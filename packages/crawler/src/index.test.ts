import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type {
  Citation,
  CitationTracker,
  FetchRecord,
  RecordCitationInput,
  RecordFetchInput,
} from "@crewhaus/citation-tracker";
import { createCitationTracker } from "@crewhaus/citation-tracker";
import type { CrawlResult, Crawler } from "./index.js";
import {
  _setDnsLookup,
  createCiteFactTool,
  createCrawler,
  createSourceTool,
  isPrivateIp,
} from "./index.js";

// HTTP fetches now run an SSRF guard that resolves the host before egress.
// Resolve every name to a public IP by default so the existing transport
// tests (which use non-resolvable example hostnames) stay hermetic; the SSRF
// suite below overrides this per-test to exercise the private-IP rejections.
beforeEach(() => _setDnsLookup(async () => ({ address: "93.184.216.34", family: 4 })));
afterEach(() => _setDnsLookup(undefined));

function newRoot(): string {
  return mkdtempSync(join(tmpdir(), "crawler-"));
}

/**
 * Minimal in-memory CitationTracker stand-in. The real tracker always writes a
 * record alongside content, so a few defensive branches in the crawler (e.g.
 * "content present but record missing") are only reachable with a hand-rolled
 * tracker whose invariants we can deliberately break.
 */
function fakeTracker(
  overrides: Partial<CitationTracker> = {},
): CitationTracker & { fetches: RecordFetchInput[]; citations: RecordCitationInput[] } {
  const fetches: RecordFetchInput[] = [];
  const citations: RecordCitationInput[] = [];
  const base: CitationTracker = {
    runId: "run_0123456789abcdef",
    hasFetched: () => false,
    getFetchedContent: () => undefined,
    getFetchRecord: () => undefined,
    recordFetch: (input: RecordFetchInput): FetchRecord => {
      fetches.push(input);
      return {
        version: 1,
        url: input.url,
        retrievedAt: "2026-06-04T00:00:00.000Z",
        sha256: "a".repeat(64),
        contentBytes: Buffer.byteLength(input.content, "utf8"),
        ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
      };
    },
    recordCitation: (input: RecordCitationInput): Citation => {
      citations.push(input);
      return {
        version: 1,
        url: input.url,
        snippet: input.snippet,
        retrievedAt: "2026-06-04T00:00:00.000Z",
        sha256: "b".repeat(64),
        ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
        ...(input.supportingClaim !== undefined ? { supportingClaim: input.supportingClaim } : {}),
      };
    },
    listCitationsOrdered: () => [],
    listFetches: () => [],
  };
  return Object.assign(base, overrides, { fetches, citations });
}

describe("createCrawler — http transport", () => {
  test("denies an http origin not on the allow-list", async () => {
    const root = newRoot();
    try {
      const tracker = createCitationTracker({ rootDir: root });
      const crawler = createCrawler({
        tracker,
        config: { allowedOrigins: new Set([]) },
      });
      await expect(crawler.fetch("https://example.com/x")).rejects.toThrow(/allow-list/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("returns body and records on tracker on first fetch", async () => {
    const root = newRoot();
    try {
      const tracker = createCitationTracker({ rootDir: root });
      const crawler = createCrawler({
        tracker,
        config: {
          allowedOrigins: new Set(["https://example.com"]),
          _httpFetch: async () =>
            new Response("hello", { status: 200, headers: { "content-type": "text/plain" } }),
        },
      });
      const r = await crawler.fetch("https://example.com/x");
      expect(r.fromCache).toBe(false);
      expect(r.content).toBe("hello");
      expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(tracker.hasFetched("https://example.com/x")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("second call to the same URL is cache-served (T4 dedup invariant)", async () => {
    const root = newRoot();
    try {
      const tracker = createCitationTracker({ rootDir: root });
      let calls = 0;
      const crawler = createCrawler({
        tracker,
        config: {
          allowedOrigins: new Set(["https://example.com"]),
          _httpFetch: async () => {
            calls += 1;
            return new Response("hello", { status: 200 });
          },
        },
      });
      await crawler.fetch("https://example.com/x");
      const second = await crawler.fetch("https://example.com/x");
      expect(calls).toBe(1);
      expect(second.fromCache).toBe(true);
      expect(second.content).toBe("hello");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("redirect handling: respects allow-list at every hop", async () => {
    const root = newRoot();
    try {
      const tracker = createCitationTracker({ rootDir: root });
      const crawler = createCrawler({
        tracker,
        config: {
          allowedOrigins: new Set(["https://a.example.com"]),
          _httpFetch: async () =>
            new Response("redir", {
              status: 302,
              headers: { location: "https://forbidden.example.com/y" },
            }),
        },
      });
      await expect(crawler.fetch("https://a.example.com/x")).rejects.toThrow(/redirect target/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("createCrawler — file:// transport", () => {
  test("reads file body when path is under an allowed root", async () => {
    const root = newRoot();
    const fixture = join(root, "fixture.txt");
    writeFileSync(fixture, "hello-from-disk");
    try {
      const tracker = createCitationTracker({ rootDir: root });
      const crawler = createCrawler({
        tracker,
        config: { allowedFileRoots: [root] },
      });
      const r = await crawler.fetch(`file://${fixture}`);
      expect(r.content).toBe("hello-from-disk");
      expect(r.fromCache).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects file paths outside the allowed roots", async () => {
    const root = newRoot();
    const fixture = join(root, "fixture.txt");
    writeFileSync(fixture, "hello");
    try {
      const tracker = createCitationTracker({ rootDir: root });
      const crawler = createCrawler({
        tracker,
        config: { allowedFileRoots: ["/nonexistent-root"] },
      });
      await expect(crawler.fetch(`file://${fixture}`)).rejects.toThrow(/outside the configured/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("file fetch is also dedup'd via the tracker", async () => {
    const root = newRoot();
    const fixture = join(root, "fixture.txt");
    writeFileSync(fixture, "v1");
    try {
      const tracker = createCitationTracker({ rootDir: root });
      const crawler = createCrawler({
        tracker,
        config: { allowedFileRoots: [root] },
      });
      const url = `file://${fixture}`;
      await crawler.fetch(url);
      // Mutate the file to prove cache is served, NOT disk:
      writeFileSync(fixture, "v2");
      const second = await crawler.fetch(url);
      expect(second.fromCache).toBe(true);
      expect(second.content).toBe("v1");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("createCrawler — unsupported schemes", () => {
  test("rejects ftp:// and other schemes", async () => {
    const root = newRoot();
    try {
      const tracker = createCitationTracker({ rootDir: root });
      const crawler = createCrawler({ tracker });
      await expect(crawler.fetch("ftp://example.com/x")).rejects.toThrow(/unsupported URL scheme/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects a malformed URL during canonicalisation", async () => {
    const root = newRoot();
    try {
      const tracker = createCitationTracker({ rootDir: root });
      const crawler = createCrawler({
        tracker,
        config: { allowedOrigins: new Set(["https://example.com"]) },
      });
      // Starts with https:// (so it routes to fetchHttp) but is not a parseable URL.
      await expect(crawler.fetch("https://")).rejects.toThrow(/invalid URL/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("createCrawler — http redirect + origin canonicalisation", () => {
  test("follows a redirect to an allowed origin and returns the final body", async () => {
    const root = newRoot();
    try {
      const tracker = createCitationTracker({ rootDir: root });
      let hop = 0;
      const crawler = createCrawler({
        tracker,
        config: {
          allowedOrigins: new Set(["https://a.example.com", "https://b.example.com"]),
          _httpFetch: async (url) => {
            hop += 1;
            if (url === "https://a.example.com/x") {
              // Relative Location resolved against the current URL's origin.
              return new Response("", { status: 301, headers: { location: "/moved" } });
            }
            if (url === "https://a.example.com/moved") {
              return new Response("", {
                status: 302,
                headers: { location: "https://b.example.com/final" },
              });
            }
            return new Response("final-body", { status: 200 });
          },
        },
      });
      const r = await crawler.fetch("https://a.example.com/x");
      expect(r.content).toBe("final-body");
      expect(r.fromCache).toBe(false);
      expect(hop).toBe(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects a redirect that omits the Location header", async () => {
    const root = newRoot();
    try {
      const tracker = createCitationTracker({ rootDir: root });
      const crawler = createCrawler({
        tracker,
        config: {
          allowedOrigins: new Set(["https://a.example.com"]),
          _httpFetch: async () => new Response("", { status: 302 }),
        },
      });
      await expect(crawler.fetch("https://a.example.com/x")).rejects.toThrow(
        /redirect without Location/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("throws once the redirect budget is exhausted (loop guard)", async () => {
    const root = newRoot();
    try {
      const tracker = createCitationTracker({ rootDir: root });
      const crawler = createCrawler({
        tracker,
        config: {
          maxRedirects: 1,
          allowedOrigins: new Set(["https://a.example.com"]),
          // Always self-redirect to a same-origin target so the allow-list passes
          // but the hop budget is the thing that trips.
          _httpFetch: async () =>
            new Response("", { status: 307, headers: { location: "https://a.example.com/again" } }),
        },
      });
      await expect(crawler.fetch("https://a.example.com/x")).rejects.toThrow(
        /exceeded 1 redirects/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("negative maxRedirects skips the fetch loop entirely (post-loop guard)", async () => {
    const root = newRoot();
    try {
      const tracker = createCitationTracker({ rootDir: root });
      let called = false;
      const crawler = createCrawler({
        tracker,
        config: {
          maxRedirects: -1,
          allowedOrigins: new Set(["https://a.example.com"]),
          _httpFetch: async () => {
            called = true;
            return new Response("never", { status: 200 });
          },
        },
      });
      await expect(crawler.fetch("https://a.example.com/x")).rejects.toThrow(
        /exceeded -1 redirects/,
      );
      // The for-loop never iterates, so the transport is never invoked.
      expect(called).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects a non-redirect, non-ok HTTP status", async () => {
    const root = newRoot();
    try {
      const tracker = createCitationTracker({ rootDir: root });
      const crawler = createCrawler({
        tracker,
        config: {
          allowedOrigins: new Set(["https://example.com"]),
          _httpFetch: async () => new Response("nope", { status: 500 }),
        },
      });
      await expect(crawler.fetch("https://example.com/x")).rejects.toThrow(/HTTP 500/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects an HTTP body that exceeds maxBodyBytes", async () => {
    const root = newRoot();
    try {
      const tracker = createCitationTracker({ rootDir: root });
      const crawler = createCrawler({
        tracker,
        config: {
          maxBodyBytes: 4,
          allowedOrigins: new Set(["https://example.com"]),
          _httpFetch: async () => new Response("too-long", { status: 200 }),
        },
      });
      await expect(crawler.fetch("https://example.com/x")).rejects.toThrow(/exceeds 4 bytes/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // SECURITY: a streamed body with no Content-Length must be aborted mid-stream
  // once it exceeds the cap, not buffered whole into the heap (OOM DoS).
  test("aborts a streamed oversized body early (no Content-Length)", async () => {
    const root = newRoot();
    let chunksEmitted = 0;
    try {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksEmitted++;
          controller.enqueue(new Uint8Array(8)); // each chunk already over the cap
        },
      });
      const crawler = createCrawler({
        tracker: createCitationTracker({ rootDir: root }),
        config: {
          maxBodyBytes: 4,
          allowedOrigins: new Set(["https://example.com"]),
          _httpFetch: async () => new Response(body, { status: 200 }),
        },
      });
      await expect(crawler.fetch("https://example.com/x")).rejects.toThrow(/exceeds 4 bytes/);
      // Cancelled early — not pulled unboundedly.
      expect(chunksEmitted).toBeLessThan(5);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("canonicalises explicit default ports and non-default ports", async () => {
    const root = newRoot();
    try {
      const tracker = createCitationTracker({ rootDir: root });
      const seen: string[] = [];
      const crawler = createCrawler({
        tracker,
        config: {
          // https on :443 canonicalises to bare origin; :8443 stays explicit.
          allowedOrigins: new Set(["https://example.com", "https://example.com:8443"]),
          _httpFetch: async (url) => {
            seen.push(url);
            return new Response("ok", { status: 200 });
          },
        },
      });
      await crawler.fetch("https://example.com:443/a");
      await crawler.fetch("https://example.com:8443/b");
      expect(seen).toEqual(["https://example.com:443/a", "https://example.com:8443/b"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("canonicalises http on the default port 80 to a bare origin", async () => {
    const root = newRoot();
    try {
      const tracker = createCitationTracker({ rootDir: root });
      const crawler = createCrawler({
        tracker,
        config: {
          allowedOrigins: new Set(["http://example.com"]),
          _httpFetch: async () => new Response("plain", { status: 200 }),
        },
      });
      const r = await crawler.fetch("http://example.com:80/a");
      expect(r.content).toBe("plain");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("createCrawler — per-domain rate limiting", () => {
  test("passes calls under the limit straight through (no wait)", async () => {
    const root = newRoot();
    try {
      const tracker = createCitationTracker({ rootDir: root });
      const crawler = createCrawler({
        tracker,
        config: {
          rateLimit: { maxPerSecond: 5 },
          allowedOrigins: new Set(["https://example.com"]),
          _httpFetch: async () => new Response("ok", { status: 200 }),
        },
      });
      const r = await crawler.fetch("https://example.com/a");
      expect(r.content).toBe("ok");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("resets the window after one second has elapsed", async () => {
    const root = newRoot();
    const nowSpy = spyOn(Date, "now");
    try {
      const tracker = createCitationTracker({ rootDir: root });
      let body = 0;
      const crawler = createCrawler({
        tracker,
        config: {
          rateLimit: { maxPerSecond: 1 },
          allowedOrigins: new Set(["https://example.com"]),
          _httpFetch: async () => {
            body += 1;
            return new Response(`b${body}`, { status: 200 });
          },
        },
      });
      // First call at t=1000 opens a window; second call at t=2100 (>1s later)
      // resets the window instead of waiting, so neither call blocks.
      nowSpy.mockReturnValue(1000);
      await crawler.fetch("https://example.com/a");
      nowSpy.mockReturnValue(2100);
      const r = await crawler.fetch("https://example.com/b");
      expect(r.content).toBe("b2");
    } finally {
      nowSpy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("waits when the per-second budget is exhausted within the window", async () => {
    const root = newRoot();
    const nowSpy = spyOn(Date, "now");
    const timeoutSpy = spyOn(globalThis, "setTimeout");
    const waits: number[] = [];
    // Run the rate-limit sleeps synchronously so the test never touches the
    // clock. The request's own deadline (30 s) is recorded but not fired:
    // the body read honours it, so firing it at once would abandon the read.
    timeoutSpy.mockImplementation(((fn: () => void, ms?: number) => {
      waits.push(ms ?? 0);
      if ((ms ?? 0) <= 1_000) fn();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    try {
      const tracker = createCitationTracker({ rootDir: root });
      const crawler = createCrawler({
        tracker,
        config: {
          rateLimit: { maxPerSecond: 1 },
          timeoutMs: 30_000,
          allowedOrigins: new Set(["https://example.com"]),
          _httpFetch: async () => new Response("ok", { status: 200 }),
        },
      });
      // Hold the clock fixed inside the same 1s window so the 2nd call is forced
      // onto the wait branch (callsInWindow >= maxPerSecond).
      nowSpy.mockReturnValue(5000);
      await crawler.fetch("https://example.com/a");
      const r = await crawler.fetch("https://example.com/a-again");
      expect(r.content).toBe("ok");
      // The rate-limit sleep clamps to a 50ms floor (1000 - (5000-5000) = 1000,
      // but since now===windowStart the computed wait is the full second).
      expect(waits.some((w) => w >= 50)).toBe(true);
    } finally {
      nowSpy.mockRestore();
      timeoutSpy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("clamps the wait to a 50ms floor when the window is nearly closed", async () => {
    const root = newRoot();
    const nowSpy = spyOn(Date, "now");
    const timeoutSpy = spyOn(globalThis, "setTimeout");
    const waits: number[] = [];
    // As above: the rate-limit sleep runs at once, the request deadline never.
    timeoutSpy.mockImplementation(((fn: () => void, ms?: number) => {
      waits.push(ms ?? 0);
      if ((ms ?? 0) <= 1_000) fn();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    try {
      const tracker = createCitationTracker({ rootDir: root });
      const crawler = createCrawler({
        tracker,
        config: {
          rateLimit: { maxPerSecond: 1 },
          allowedOrigins: new Set(["https://example.com"]),
          _httpFetch: async () => new Response("ok", { status: 200 }),
        },
      });
      // First call opens the window at t=10000. Second call at t=10999 is still
      // in-window (delta 999 < 1000) AND over budget, so it waits — but the
      // remaining 1ms is clamped up to the 50ms floor.
      nowSpy.mockReturnValue(10_000);
      await crawler.fetch("https://example.com/a");
      nowSpy.mockReturnValue(10_999);
      await crawler.fetch("https://example.com/a-again");
      // Math.max(50, 1000 - 999) === 50.
      expect(waits).toContain(50);
    } finally {
      nowSpy.mockRestore();
      timeoutSpy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("createCrawler — abort + timeout wiring", () => {
  test("the internal timeout aborts a hung fetch", async () => {
    const root = newRoot();
    const timeoutSpy = spyOn(globalThis, "setTimeout");
    // Fire the timeout callback synchronously so the abort propagates at once
    // (the rate-limit gate is inert here, so this only catches the 30s timer).
    timeoutSpy.mockImplementation(((fn: () => void) => {
      fn();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    try {
      const tracker = createCitationTracker({ rootDir: root });
      const crawler = createCrawler({
        tracker,
        config: {
          timeoutMs: 5,
          allowedOrigins: new Set(["https://example.com"]),
          // Reject if/when the (internal) signal aborts — the timeout drives it.
          _httpFetch: (_url, init) =>
            new Promise((_resolve, reject) => {
              if (init.signal?.aborted) {
                reject(new Error("aborted"));
                return;
              }
              init.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
                once: true,
              });
            }),
        },
      });
      await expect(crawler.fetch("https://example.com/x")).rejects.toThrow(/aborted/);
    } finally {
      timeoutSpy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an external AbortSignal forwards its abort into the in-flight fetch", async () => {
    const root = newRoot();
    try {
      const tracker = createCitationTracker({ rootDir: root });
      const external = new AbortController();
      const removeSpy = spyOn(external.signal, "removeEventListener");
      const crawler = createCrawler({
        tracker,
        config: {
          allowedOrigins: new Set(["https://example.com"]),
          // By the time _httpFetch runs, the crawler has already attached its
          // external-abort listener. Aborting the external signal here drives
          // the crawler's `externalAbort` handler, which aborts the *internal*
          // controller — surfaced to us via `init.signal`.
          _httpFetch: (_url, init) =>
            new Promise((_resolve, reject) => {
              init.signal?.addEventListener(
                "abort",
                () => reject(new Error("aborted-by-external")),
                { once: true },
              );
              external.abort();
            }),
        },
      });
      await expect(
        crawler.fetch("https://example.com/x", { signal: external.signal }),
      ).rejects.toThrow(/aborted-by-external/);
      // `finally` must detach the external listener even on the failure path.
      expect(removeSpy.mock.calls.some((c) => c[0] === "abort")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("passes an explicit branchId through to recordFetch", async () => {
    const tracker = fakeTracker();
    const crawler = createCrawler({
      tracker,
      config: {
        allowedOrigins: new Set(["https://example.com"]),
        _httpFetch: async () => new Response("hi", { status: 200 }),
      },
    });
    const r = await crawler.fetch("https://example.com/x", { branchId: "branch-7" });
    expect(r.fromCache).toBe(false);
    expect(tracker.fetches).toEqual([
      { url: "https://example.com/x", content: "hi", branchId: "branch-7" },
    ]);
  });
});

describe("createCrawler — file:// edge cases", () => {
  test("rejects a file that exceeds maxBodyBytes", async () => {
    const root = newRoot();
    const fixture = join(root, "big.txt");
    writeFileSync(fixture, "0123456789");
    try {
      const tracker = createCitationTracker({ rootDir: root });
      const crawler = createCrawler({
        tracker,
        config: { allowedFileRoots: [root], maxBodyBytes: 4 },
      });
      await expect(crawler.fetch(`file://${fixture}`)).rejects.toThrow(/exceeds 4 bytes/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("wraps a read failure for a missing file under an allowed root", async () => {
    const root = newRoot();
    try {
      const tracker = createCitationTracker({ rootDir: root });
      const crawler = createCrawler({
        tracker,
        config: { allowedFileRoots: [root] },
      });
      const missing = join(root, "does-not-exist.txt");
      await expect(crawler.fetch(`file://${missing}`)).rejects.toThrow(/failed to read/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an exact-root path (equal to the root itself) is treated as in-bounds", async () => {
    const root = newRoot();
    // Point the allowed root at the file itself so `abs === root` is exercised.
    const fixture = join(root, "exact.txt");
    writeFileSync(fixture, "exact-match");
    try {
      const tracker = createCitationTracker({ rootDir: root });
      const crawler = createCrawler({
        tracker,
        config: { allowedFileRoots: [fixture] },
      });
      const r = await crawler.fetch(`file://${fixture}`);
      expect(r.content).toBe("exact-match");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("createCrawler — tracker cache metadata", () => {
  test("serves a cache hit with the stored sha256 + retrievedAt", async () => {
    const tracker = fakeTracker({
      getFetchedContent: () => "cached-body",
      getFetchRecord: () => ({
        version: 1,
        url: "https://example.com/x",
        retrievedAt: "2026-01-01T00:00:00.000Z",
        sha256: "c".repeat(64),
        contentBytes: 11,
      }),
    });
    const crawler = createCrawler({ tracker });
    const r = await crawler.fetch("https://example.com/x");
    expect(r).toEqual({
      url: "https://example.com/x",
      content: "cached-body",
      fromCache: true,
      sha256: "c".repeat(64),
      retrievedAt: "2026-01-01T00:00:00.000Z",
    });
  });

  test("throws when the tracker has content but no record metadata", async () => {
    // Deliberately break the tracker invariant: content present, record absent.
    const tracker = fakeTracker({
      getFetchedContent: () => "orphan-body",
      getFetchRecord: () => undefined,
    });
    const crawler = createCrawler({ tracker });
    await expect(crawler.fetch("https://example.com/x")).rejects.toThrow(
      /content for .* but no record metadata/,
    );
  });
});

// ---------------------------------------------------------------------------
// Agent-facing tools.
// ---------------------------------------------------------------------------

/** A Crawler stub that records the args it was called with. */
function stubCrawler(
  impl: (url: string, opts?: { branchId?: string; signal?: AbortSignal }) => Promise<CrawlResult>,
): Crawler & { calls: Array<{ url: string; opts?: { branchId?: string; signal?: AbortSignal } }> } {
  const calls: Array<{ url: string; opts?: { branchId?: string; signal?: AbortSignal } }> = [];
  return {
    calls,
    fetch: (url, opts) => {
      calls.push({ url, opts });
      return impl(url, opts);
    },
  };
}

function crawlResult(over: Partial<CrawlResult> = {}): CrawlResult {
  return {
    url: "https://example.com/x",
    content: "body",
    fromCache: false,
    sha256: "d".repeat(64),
    retrievedAt: "2026-06-04T00:00:00.000Z",
    ...over,
  };
}

describe("createSourceTool", () => {
  test("declares safe, read-only tool metadata", () => {
    const crawler = stubCrawler(async () => crawlResult());
    const tool = createSourceTool({ crawler });
    expect(tool.name).toBe("Source");
    expect(tool.readOnly).toBe(true);
    expect(tool.destructive).toBe(false);
    expect(tool.concurrencySafe).toBe(true);
  });

  test("returns the body with a fromCache/sha256 header on success", async () => {
    const crawler = stubCrawler(async () => crawlResult({ content: "page text", fromCache: true }));
    const tool = createSourceTool({ crawler });
    const out = await tool.execute({ uri: "https://example.com/x" });
    expect(out).toBe(`[fromCache=true sha256=${"d".repeat(12)}…]\npage text`);
  });

  test("truncates the body to the configured cap and reports the original size", async () => {
    const crawler = stubCrawler(async () => crawlResult({ content: "abcdefghij" }));
    const tool = createSourceTool({ crawler, maxResultBytes: 4 });
    const out = (await tool.execute({ uri: "https://example.com/x" })) as string;
    expect(out).toContain("abcd\n[truncated to 4 of 10 bytes]");
    expect(out).not.toContain("efghij\n");
  });

  test("forwards branchId (when provided) and the ctx signal to the crawler", async () => {
    const crawler = stubCrawler(async () => crawlResult());
    const tool = createSourceTool({ crawler, currentBranchId: () => "br-42" });
    const ac = new AbortController();
    await tool.execute({ uri: "https://example.com/x" }, { signal: ac.signal });
    expect(crawler.calls).toHaveLength(1);
    expect(crawler.calls[0]?.opts?.branchId).toBe("br-42");
    expect(crawler.calls[0]?.opts?.signal).toBe(ac.signal);
  });

  test("omits branchId when the resolver returns undefined and no ctx is given", async () => {
    const crawler = stubCrawler(async () => crawlResult());
    const tool = createSourceTool({ crawler, currentBranchId: () => undefined });
    await tool.execute({ uri: "https://example.com/x" });
    expect(crawler.calls[0]?.opts).toEqual({});
  });

  test("renders a fetch failure as a [Source error] line (Error.message path)", async () => {
    const crawler = stubCrawler(async () => {
      throw new Error("boom");
    });
    const tool = createSourceTool({ crawler });
    const out = await tool.execute({ uri: "https://example.com/x" });
    expect(out).toBe("[Source error] boom");
  });

  test("falls back to String(err) when the thrown value has no message", async () => {
    const crawler = stubCrawler(async () => {
      // Throw a non-Error with NO `message` property so `.message` is undefined
      // and the `?? String(err)` branch is taken (`??` ignores "", needs undefined).
      throw { toString: () => "weird-failure" };
    });
    const tool = createSourceTool({ crawler });
    const out = await tool.execute({ uri: "https://example.com/x" });
    expect(out).toBe("[Source error] weird-failure");
  });
});

/**
 * A tracker that reports the given bodies as already fetched, so CiteFact's
 * verbatim check has something to verify against.
 */
function trackerWithBodies(bodies: Record<string, string>): ReturnType<typeof fakeTracker> {
  return fakeTracker({ getFetchedContent: (url: string) => bodies[url] });
}

describe("createCiteFactTool", () => {
  test("declares safe, read-only tool metadata", () => {
    const tracker = fakeTracker();
    const tool = createCiteFactTool({ tracker });
    expect(tool.name).toBe("CiteFact");
    expect(tool.readOnly).toBe(true);
    expect(tool.classifyOutput).toBe(false);
  });

  test("records a citation and echoes the url + short sha256", async () => {
    const tracker = trackerWithBodies({
      "https://example.com/x": "before. the quick brown fox. after.",
    });
    const tool = createCiteFactTool({ tracker });
    const out = await tool.execute({
      uri: "https://example.com/x",
      snippet: "the quick brown fox",
    });
    expect(out).toBe(`Recorded citation: https://example.com/x (sha256=${"b".repeat(12)}…)`);
    expect(tracker.citations).toEqual([
      { url: "https://example.com/x", snippet: "the quick brown fox" },
    ]);
  });

  test("threads branchId and supportingClaim through to recordCitation", async () => {
    const tracker = trackerWithBodies({ "file:///doc.txt": "lead-in a verbatim quote trailer" });
    const tool = createCiteFactTool({ tracker, currentBranchId: () => "br-9" });
    await tool.execute({
      uri: "file:///doc.txt",
      snippet: "a verbatim quote",
      supportingClaim: "supports the thesis",
    });
    expect(tracker.citations).toEqual([
      {
        url: "file:///doc.txt",
        snippet: "a verbatim quote",
        branchId: "br-9",
        supportingClaim: "supports the thesis",
      },
    ]);
  });

  test("omits branchId when no resolver is configured", async () => {
    const tracker = trackerWithBodies({ u: "s" });
    const tool = createCiteFactTool({ tracker });
    await tool.execute({ uri: "u", snippet: "s" });
    expect(tracker.citations[0]).toEqual({ url: "u", snippet: "s" });
  });
});

// A citation is a claim about bytes we actually hold. The tracker caches the
// fetched body, so a snippet that does not occur in that body is a fabricated
// quote — and recording it stamps a real URL + a real sha256 next to text that
// was never there. CiteFact must refuse, not record.
describe("createCiteFactTool — verbatim verification", () => {
  test("refuses a snippet that does not occur in the fetched body, and records nothing", async () => {
    const root = newRoot();
    try {
      const docDir = mkdtempSync(join(tmpdir(), "crawler-doc-"));
      const doc = join(docDir, "paper.txt");
      writeFileSync(doc, "CrewHaus compiles a spec into a bundle.\n");
      const tracker = createCitationTracker({ rootDir: root });
      const crawler = createCrawler({ tracker, config: { allowedFileRoots: [docDir] } });
      const source = createSourceTool({ crawler });
      const cite = createCiteFactTool({ tracker });

      await source.execute({ uri: `file://${doc}` });
      const out = await cite.execute({
        uri: `file://${doc}`,
        snippet: "CrewHaus guarantees a 40% latency reduction.",
      });

      expect(out).toContain("[CiteFact rejected]");
      expect(out).toContain("does not appear in the body loaded from");
      expect(out).toContain("Nothing was recorded.");
      expect(tracker.listCitationsOrdered()).toEqual([]);
      rmSync(docDir, { recursive: true, force: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("accepts a snippet that occurs verbatim in the fetched body", async () => {
    const root = newRoot();
    try {
      const docDir = mkdtempSync(join(tmpdir(), "crawler-doc-"));
      const doc = join(docDir, "paper.txt");
      writeFileSync(doc, "CrewHaus compiles a spec into a bundle.\n");
      const tracker = createCitationTracker({ rootDir: root });
      const crawler = createCrawler({ tracker, config: { allowedFileRoots: [docDir] } });
      await createSourceTool({ crawler }).execute({ uri: `file://${doc}` });
      const out = await createCiteFactTool({ tracker }).execute({
        uri: `file://${doc}`,
        snippet: "compiles a spec into a bundle",
      });
      expect(out).toStartWith("Recorded citation:");
      expect(tracker.listCitationsOrdered().map((c) => c.snippet)).toEqual([
        "compiles a spec into a bundle",
      ]);
      rmSync(docDir, { recursive: true, force: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("tolerates re-wrapped whitespace (hard-wrapped source quoted on one line)", async () => {
    const tracker = trackerWithBodies({
      "https://example.com/a": "the runtime\ncompiles   a spec\tinto a bundle",
    });
    const out = await createCiteFactTool({ tracker }).execute({
      uri: "https://example.com/a",
      snippet: "  the runtime compiles a spec into a bundle ",
    });
    expect(out).toStartWith("Recorded citation:");
    expect(tracker.citations).toHaveLength(1);
  });

  test("refuses a citation against a uri that was never loaded", async () => {
    const tracker = fakeTracker();
    const out = await createCiteFactTool({ tracker }).execute({
      uri: "https://example.com/never-fetched",
      snippet: "anything at all",
    });
    expect(out).toContain("[CiteFact rejected]");
    expect(out).toContain("Source(");
    expect(tracker.citations).toEqual([]);
  });

  test("refuses, but distinguishes the case where the cached body has gone missing", async () => {
    // Fetch record present, body unavailable: the agent DID load the uri, so
    // "call Source first" would be a lie. Still a refusal — nothing left to
    // verify the quote against.
    const tracker = fakeTracker({
      getFetchRecord: () => ({
        version: 1 as const,
        url: "https://example.com/a",
        retrievedAt: "2026-06-04T00:00:00.000Z",
        sha256: "c".repeat(64),
        contentBytes: 10,
      }),
    });
    const out = await createCiteFactTool({ tracker }).execute({
      uri: "https://example.com/a",
      snippet: "anything at all",
    });
    expect(out).toContain("[CiteFact rejected]");
    expect(out).toContain("no longer available");
    expect(out).not.toContain("Source(");
    expect(tracker.citations).toEqual([]);
  });

  test("refuses a whitespace-only snippet (would trivially 'occur' in any body)", async () => {
    const tracker = trackerWithBodies({ "https://example.com/a": "some body text" });
    const out = await createCiteFactTool({ tracker }).execute({
      uri: "https://example.com/a",
      snippet: "   ",
    });
    expect(out).toContain("[CiteFact rejected]");
    expect(tracker.citations).toEqual([]);
  });

  test("case and wording still matter (only whitespace is normalized)", async () => {
    const tracker = trackerWithBodies({ "https://example.com/a": "the quick brown fox" });
    const cite = createCiteFactTool({ tracker });
    expect(
      await cite.execute({ uri: "https://example.com/a", snippet: "The Quick Brown Fox" }),
    ).toContain("[CiteFact rejected]");
    expect(
      await cite.execute({ uri: "https://example.com/a", snippet: "the quick brown dog" }),
    ).toContain("[CiteFact rejected]");
    expect(tracker.citations).toEqual([]);
  });
});

// SECURITY: the crawler's origin allow-list and file roots come from the
// spec's `retrieve.*`, which ships inside marketplace template YAML — i.e.
// they can be attacker-chosen. So an allow-list that names loopback/metadata,
// or a file root that contains an escaping symlink, must NOT let the agent
// read internal endpoints or host files. The SSRF floor and symlink-aware
// containment below apply REGARDLESS of the allow-list/roots.
describe("createCrawler — SSRF floor (http)", () => {
  const tracker = (root: string) => createCitationTracker({ rootDir: root });

  test("rejects an allow-listed loopback IP-literal origin (no DNS needed)", async () => {
    const root = newRoot();
    try {
      const crawler = createCrawler({
        tracker: tracker(root),
        config: {
          allowedOrigins: new Set(["http://127.0.0.1:8200"]),
          _httpFetch: async () => new Response("secret", { status: 200 }),
        },
      });
      await expect(crawler.fetch("http://127.0.0.1:8200/v1/secret")).rejects.toThrow(/SSRF/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects an allow-listed cloud-metadata origin", async () => {
    const root = newRoot();
    try {
      const crawler = createCrawler({
        tracker: tracker(root),
        config: {
          allowedOrigins: new Set(["http://169.254.169.254"]),
          _httpFetch: async () => new Response("creds", { status: 200 }),
        },
      });
      await expect(crawler.fetch("http://169.254.169.254/latest/meta-data/")).rejects.toThrow(
        /SSRF/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects an allow-listed IPv4-mapped IPv6 loopback origin", async () => {
    const root = newRoot();
    try {
      // `new URL` canonicalizes [::ffff:127.0.0.1] to [::ffff:7f00:1], so a
      // real attacker's allow-list would carry that normalized form. The SSRF
      // guard must still see through it to the embedded 127.0.0.1.
      const crawler = createCrawler({
        tracker: tracker(root),
        config: {
          allowedOrigins: new Set(["http://[::ffff:7f00:1]"]),
          _httpFetch: async () => new Response("x", { status: 200 }),
        },
      });
      await expect(crawler.fetch("http://[::ffff:127.0.0.1]/")).rejects.toThrow(/SSRF/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects an allow-listed public host that resolves to a private IP (rebinding)", async () => {
    _setDnsLookup(async () => ({ address: "169.254.169.254", family: 4 }));
    const root = newRoot();
    try {
      const crawler = createCrawler({
        tracker: tracker(root),
        config: {
          allowedOrigins: new Set(["https://innocent.example"]),
          _httpFetch: async () => new Response("x", { status: 200 }),
        },
      });
      await expect(crawler.fetch("https://innocent.example/")).rejects.toThrow(/private IP/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects a redirect to an allow-listed private host", async () => {
    const root = newRoot();
    try {
      const crawler = createCrawler({
        tracker: tracker(root),
        config: {
          // Both origins are allow-listed; the redirect target is private and
          // must still be rejected by the per-hop SSRF guard.
          allowedOrigins: new Set(["https://start.example", "http://127.0.0.1"]),
          _httpFetch: async (url) => {
            if (url === "https://start.example/x") {
              return new Response(null, {
                status: 302,
                headers: { location: "http://127.0.0.1/" },
              });
            }
            return new Response("secret", { status: 200 });
          },
        },
      });
      await expect(crawler.fetch("https://start.example/x")).rejects.toThrow(/SSRF/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("still allows an allow-listed public host", async () => {
    const root = newRoot();
    try {
      const crawler = createCrawler({
        tracker: tracker(root),
        config: {
          allowedOrigins: new Set(["https://example.com"]),
          _httpFetch: async () => new Response("ok", { status: 200 }),
        },
      });
      const r = await crawler.fetch("https://example.com/x");
      expect(r.content).toBe("ok");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("createCrawler — file:// symlink containment (CWE-59)", () => {
  test("rejects an in-root symlink whose real target escapes the root", async () => {
    const root = newRoot();
    const outside = newRoot();
    const secret = join(outside, "secret.txt");
    writeFileSync(secret, "TOP-SECRET");
    const link = join(root, "innocent.txt");
    symlinkSync(secret, link);
    try {
      const crawler = createCrawler({
        tracker: createCitationTracker({ rootDir: root }),
        config: { allowedFileRoots: [root] },
      });
      await expect(crawler.fetch(`file://${link}`)).rejects.toThrow(/symlink/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("rejects a path that traverses out via an in-root symlinked directory", async () => {
    const root = newRoot();
    const outside = newRoot();
    mkdirSync(join(outside, "sub"));
    writeFileSync(join(outside, "sub", "secret.txt"), "TOP-SECRET");
    symlinkSync(outside, join(root, "linkdir"));
    try {
      const crawler = createCrawler({
        tracker: createCitationTracker({ rootDir: root }),
        config: { allowedFileRoots: [root] },
      });
      await expect(
        crawler.fetch(`file://${join(root, "linkdir", "sub", "secret.txt")}`),
      ).rejects.toThrow(/symlink/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("still reads a genuine in-root file", async () => {
    const root = newRoot();
    const fixture = join(root, "ok.txt");
    writeFileSync(fixture, "in-root-content");
    try {
      const crawler = createCrawler({
        tracker: createCitationTracker({ rootDir: root }),
        config: { allowedFileRoots: [root] },
      });
      const r = await crawler.fetch(`file://${fixture}`);
      expect(r.content).toBe("in-root-content");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// SECURITY: closing the DNS-rebinding TOCTOU — the socket must connect to the
// exact IP assertNotSsrf validated, not whatever the resolver returns at
// connect time. The fetcher receives that pinned IP as its 3rd argument.
describe("createCrawler — DNS-rebinding pin", () => {
  test("threads the validated (resolved) IP to the fetcher for a hostname", async () => {
    _setDnsLookup(async () => ({ address: "93.184.216.34", family: 4 }));
    const root = newRoot();
    let seenPinnedIp: string | undefined;
    try {
      const crawler = createCrawler({
        tracker: createCitationTracker({ rootDir: root }),
        config: {
          allowedOrigins: new Set(["https://innocent.example"]),
          _httpFetch: async (_url, _init, pinnedIp) => {
            seenPinnedIp = pinnedIp;
            return new Response("ok", { status: 200 });
          },
        },
      });
      const r = await crawler.fetch("https://innocent.example/x");
      expect(r.content).toBe("ok");
      // The pin is the IP we vetted at check time — a later rebind to a
      // private address cannot take effect because the socket targets this IP.
      expect(seenPinnedIp).toBe("93.184.216.34");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("pins a public IP-literal origin to the literal itself", async () => {
    const root = newRoot();
    let seenPinnedIp: string | undefined;
    try {
      const crawler = createCrawler({
        tracker: createCitationTracker({ rootDir: root }),
        config: {
          allowedOrigins: new Set(["http://93.184.216.34"]),
          _httpFetch: async (_url, _init, pinnedIp) => {
            seenPinnedIp = pinnedIp;
            return new Response("ok", { status: 200 });
          },
        },
      });
      await crawler.fetch("http://93.184.216.34/x");
      expect(seenPinnedIp).toBe("93.184.216.34");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * The crawler checks a `file://` path against a LIST of allowed roots rather
 * than one workspace root. Where the path lands is the walk the tool packages
 * share: a link whose target does not exist yet is followed as any other, and
 * a refusal is the root check's, not the failed read that would follow it.
 */
describe("createCrawler — dangling-symlink containment", () => {
  test("a dangling symlink leading outside the roots is refused", async () => {
    const root = newRoot();
    const outside = newRoot();
    try {
      const link = join(root, "dangling.txt");
      symlinkSync(join(outside, "never-made.txt"), link);
      const crawler = createCrawler({
        tracker: createCitationTracker({ rootDir: root }),
        config: { allowedFileRoots: [root] },
      });
      // Refused by the ROOT check, not by the read failing later.
      await expect(crawler.fetch(`file://${link}`)).rejects.toThrow(/escapes the configured/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("an outward directory link holding a relative dangling link is refused", async () => {
    // The second defect in the same hop: a RELATIVE target must be resolved
    // against the directory that actually CONTAINS the link. `pdir` leaves
    // the roots, so "../escape.txt" really lands at <outside>/escape.txt —
    // but measured from the lexical parent <root>/pdir it reads as the
    // in-root <root>/escape.txt, and the path is admitted.
    const root = newRoot();
    const outside = newRoot();
    try {
      mkdirSync(join(outside, "realdir"));
      symlinkSync(join(outside, "realdir"), join(root, "pdir"));
      symlinkSync("../escape.txt", join(outside, "realdir", "l"));
      const crawler = createCrawler({
        tracker: createCitationTracker({ rootDir: root }),
        config: { allowedFileRoots: [root] },
      });
      await expect(crawler.fetch(`file://${join(root, "pdir", "l")}`)).rejects.toThrow(
        /escapes the configured/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("a path whose place cannot be looked up is refused with why", async () => {
    const root = newRoot();
    try {
      symlinkSync("loop.txt", join(root, "loop.txt"));
      const crawler = createCrawler({
        tracker: createCitationTracker({ rootDir: root }),
        config: { allowedFileRoots: [root] },
      });
      await expect(crawler.fetch(`file://${join(root, "loop.txt")}`)).rejects.toThrow(
        /failed to resolve real path of .*: its links loop or chain too deeply to follow/,
      );
      await expect(crawler.fetch(`file://${join(root, "n".repeat(300))}`)).rejects.toThrow(
        /is longer than the system takes/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a root written in another letter case is read where the disk opens it", async () => {
    const root = newRoot();
    try {
      writeFileSync(join(root, "page.txt"), "from the root");
      const written = join(dirname(root), basename(root).toUpperCase());
      const crawler = createCrawler({
        tracker: createCitationTracker({ rootDir: root }),
        config: { allowedFileRoots: [written] },
      });
      const read = crawler.fetch(`file://${join(written, "page.txt")}`);
      if (existsSync(written)) expect((await read).content).toContain("from the root");
      else await expect(read).rejects.toThrow(/failed to read/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a link from one root into another is read", async () => {
    const root = newRoot();
    const second = newRoot();
    try {
      writeFileSync(join(second, "page.txt"), "from the second root");
      symlinkSync(join(second, "page.txt"), join(root, "page.txt"));
      const crawler = createCrawler({
        tracker: createCitationTracker({ rootDir: root }),
        config: { allowedFileRoots: [root, second] },
      });
      const read = await crawler.fetch(`file://${join(root, "page.txt")}`);
      expect(read.content).toContain("from the second root");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(second, { recursive: true, force: true });
    }
  });

  test("a dangling symlink that stays inside the roots is not a containment refusal", async () => {
    // The mirror: refusing every dangling link would also "pass" the two
    // above. An in-root one has nothing to read, so it must still fail — but
    // as a read error, never as an escape.
    const root = newRoot();
    try {
      mkdirSync(join(root, "sub"));
      const link = join(root, "inside.txt");
      symlinkSync(join(root, "sub", "made.txt"), link);
      const crawler = createCrawler({
        tracker: createCitationTracker({ rootDir: root }),
        config: { allowedFileRoots: [root] },
      });
      await expect(crawler.fetch(`file://${link}`)).rejects.toThrow(/failed to read/);

      // And once the target exists, the same link reads straight through it.
      writeFileSync(join(root, "sub", "made.txt"), "arrived through the link");
      const r = await crawler.fetch(`file://${link}`);
      expect(r.content).toContain("arrived through the link");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// The private-address classifier is the SSRF floor's whole foundation, and it
// is the part that has silently rotted before: a guard that compares address
// TEXT looks correct and blocks nothing, because one address has many
// spellings and the URL parser hands you a different one than you wrote.
// `http://[::ffff:169.254.169.254]/` arrives as `[::ffff:a9fe:a9fe]`, and
// `64:ff9b::a9fe:a9fe` IS 169.254.169.254 wherever DNS64/NAT64 runs — on a
// cloud host, the credential endpoint. This matrix pins every spelling that
// must stay blocked, plus real public addresses that must NOT be, so a future
// edit cannot quietly reopen the hole or over-block real traffic.
describe("isPrivateIp — spelling matrix", () => {
  const PRIVATE_SPELLINGS: ReadonlyArray<readonly [string, string]> = [
    ["169.254.169.254", "cloud metadata, dotted decimal"],
    ["2852039166", "cloud metadata, packed decimal"],
    ["0xA9FEA9FE", "cloud metadata, packed hex"],
    ["0251.0376.0251.0376", "cloud metadata, octal octets"],
    ["127.1", "loopback, inet_aton short form"],
    ["::ffff:169.254.169.254", "IPv4-mapped, dotted tail"],
    ["::ffff:a9fe:a9fe", "IPv4-mapped, hex tail (what `new URL` produces)"],
    ["0:0:0:0:0:ffff:a9fe:a9fe", "IPv4-mapped, uncompressed"],
    ["0:0:0:0:0:ffff:169.254.169.254", "IPv4-mapped, uncompressed dotted tail"],
    ["64:ff9b::a9fe:a9fe", "NAT64 well-known prefix"],
    ["64:ff9b::169.254.169.254", "NAT64 well-known prefix, dotted tail"],
    ["64:ff9b:1::a9fe:a9fe", "NAT64 local-use prefix 64:ff9b:1::/48"],
    ["64:ff9b:1:0:0:0:a9fe:a9fe", "NAT64 local-use prefix, uncompressed"],
    ["::a9fe:a9fe", "IPv4-compatible IPv6"],
    ["::ffff:0:a9fe:a9fe", "IPv4-translated ::ffff:0:0:0/96"],
    ["2002:a9fe:a9fe::", "6to4"],
    ["127.0.0.1", "loopback v4"],
    ["::1", "loopback v6, compressed"],
    ["0:0:0:0:0:0:0:1", "loopback v6, uncompressed"],
    ["64:ff9b::7f00:1", "loopback v4 behind NAT64"],
    ["fe80::1", "link-local v6"],
    ["febf::1", "link-local v6, top of fe80::/10"],
    ["fd00::1", "unique-local v6"],
    ["::", "unspecified, compressed"],
    ["0:0:0:0:0:0:0:0", "unspecified, uncompressed"],
    ["10.0.0.1", "RFC1918 /8"],
    ["192.168.1.1", "RFC1918 /16"],
    ["172.16.0.1", "RFC1918 /12"],
    ["100.64.0.1", "carrier-grade NAT"],
    ["198.18.0.1", "benchmarking"],
    ["224.0.0.1", "multicast v4"],
    ["255.255.255.255", "broadcast"],
    ["0.0.0.0", "this-network"],
  ];

  const PUBLIC_ADDRESSES: ReadonlyArray<string> = [
    "8.8.8.8",
    "1.1.1.1",
    "93.184.216.34",
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
  ];

  for (const [address, why] of PRIVATE_SPELLINGS) {
    test(`blocks ${address} (${why})`, () => {
      expect(isPrivateIp(address)).toBe(true);
    });
  }

  test("blocks every private spelling — no leaks", () => {
    const leaked = PRIVATE_SPELLINGS.filter(([a]) => !isPrivateIp(a)).map(([a]) => a);
    expect(leaked).toEqual([]);
  });

  for (const address of PUBLIC_ADDRESSES) {
    test(`leaves ${address} public`, () => {
      expect(isPrivateIp(address)).toBe(false);
    });
  }

  test("over-blocking nothing public", () => {
    const overBlocked = PUBLIC_ADDRESSES.filter((a) => isPrivateIp(a));
    expect(overBlocked).toEqual([]);
  });
});

// And the classifier is actually wired into the egress guard: a NAT64-spelled
// metadata address must be refused even when the allow-list names it.
describe("createCrawler — SSRF floor rejects NAT64-spelled metadata", () => {
  test("rejects an allow-listed 64:ff9b:: metadata origin", async () => {
    const root = newRoot();
    try {
      const crawler = createCrawler({
        tracker: createCitationTracker({ rootDir: root }),
        config: {
          allowedOrigins: new Set(["http://[64:ff9b::a9fe:a9fe]"]),
          _httpFetch: async () => new Response("creds", { status: 200 }),
        },
      });
      await expect(crawler.fetch("http://[64:ff9b::a9fe:a9fe]/latest/meta-data/")).rejects.toThrow(
        /SSRF/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
