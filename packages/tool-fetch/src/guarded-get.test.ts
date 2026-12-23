/**
 * `guardedGet`: a link to a private address is never requested, a redirect to one is
 * refused after the one request that named it, a page past its cap is too large, and only
 * text pages are read.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { _setDnsLookup, _setRawFetch, guardedGet } from "./index";

const PUBLIC_DNS = async () => ({ address: "93.184.216.34", family: 4 });

function counting(answer: (req: Request) => Response): { readonly urls: string[] } {
  const urls: string[] = [];
  _setRawFetch(async (req) => {
    urls.push(req.url);
    return answer(req);
  });
  return { urls };
}

const page = (body: string, type = "text/html; charset=utf-8") =>
  new Response(body, { status: 200, headers: { "content-type": type } });

const opts = { maxBytes: 1_000, timeoutMs: 5_000 };

afterEach(() => {
  _setRawFetch(undefined);
  _setDnsLookup(undefined);
});

describe("guardedGet", () => {
  test("a link to a private address is never requested", async () => {
    _setDnsLookup(async () => ({ address: "192.168.1.2", family: 4 }));
    const raw = counting(() => page("never"));
    for (const url of [
      "http://127.0.0.1/",
      "http://10.0.0.5/notes",
      "https://intranet.example.test/",
    ]) {
      expect(await guardedGet(url, opts)).toEqual(
        expect.objectContaining({ ok: false, code: "private-address" }),
      );
    }
    expect(raw.urls).toEqual([]);
  });

  test("a redirect to a private address is refused after the one request that named it", async () => {
    _setDnsLookup(PUBLIC_DNS);
    const raw = counting(
      () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/admin" } }),
    );
    expect(await guardedGet("https://docs.example.com/a", opts)).toEqual(
      expect.objectContaining({ ok: false, code: "redirect-refused" }),
    );
    expect(raw.urls).toEqual(["https://docs.example.com/a"]);
  });

  test("reads a text page, and refuses one past its cap", async () => {
    _setDnsLookup(PUBLIC_DNS);
    counting(() => page("<p>hello</p>"));
    expect(await guardedGet("https://docs.example.com/a", opts)).toEqual({
      ok: true,
      status: 200,
      contentType: "text/html",
      text: "<p>hello</p>",
    });
    counting(() => page("x".repeat(1_001)));
    expect(await guardedGet("https://docs.example.com/a", opts)).toEqual(
      expect.objectContaining({ ok: false, code: "too-large" }),
    );
  });

  test("reads only text pages", async () => {
    _setDnsLookup(PUBLIC_DNS);
    counting(() => page("%PDF", "application/pdf"));
    expect(await guardedGet("https://docs.example.com/a.pdf", opts)).toEqual(
      expect.objectContaining({ ok: false, code: "unsupported" }),
    );
    expect(await guardedGet("file:///etc/hosts", opts)).toEqual(
      expect.objectContaining({ ok: false, code: "invalid-url" }),
    );
  });
});
