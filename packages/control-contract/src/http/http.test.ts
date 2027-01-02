import { describe, expect, test } from "bun:test";
import { type AddressInfo, type Socket, createServer } from "node:net";
import { FILE_NAME_HEADER, OPERATIONS, PROTOCOL_HEADER, PROTOCOL_ID } from "../index.js";
import {
  type FetchLike,
  HangarCallError,
  buildPath,
  createClient,
  errorOf,
  makeSeal,
  readSse,
} from "./index.js";

type Seen = { url: string; init: RequestInit | undefined };

function recorder(answer: (url: string, init?: RequestInit) => Response) {
  const seen: Seen[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    seen.push({ url, init });
    return answer(url, init);
  };
  return { seen, fetch };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A discovery document that names paths no real table has, so a built path proves its source. */
const PLANTED = {
  protocol: "crewhaus.hangar.v1",
  signIn: { methods: ["browser", "device"] },
  operations: [
    {
      id: "things.get",
      method: "GET",
      path: "/api/v1/planted/{h}/things",
      permission: "h.read",
      receipt: "none",
      idempotency: "none",
    },
    {
      id: "decisions.resolve",
      method: "POST",
      path: "/api/v1/somewhere/{ref}/decide",
      permission: "h.decision.resolve",
      receipt: "harness",
      idempotency: "accepted",
    },
  ],
};

describe("paths come from the operation table", () => {
  test("a planted discovery table is the only source of a path", async () => {
    const { seen, fetch } = recorder((url) =>
      url.endsWith("/api/v1") ? json(PLANTED) : json({ items: [] }),
    );
    const client = createClient({ baseUrl: "http://home.test/", token: "t", fetch });
    const answer = await client.call("things.get", {
      params: { h: "support" },
      query: { limit: 2 },
    });
    expect(answer.ok).toBe(true);
    expect(seen.map((s) => s.url)).toEqual([
      "http://home.test/api/v1",
      "http://home.test/api/v1/planted/support/things?limit=2",
    ]);
    // Discovery is read once.
    await client.call("things.get", { params: { h: "other" } });
    expect(seen.filter((s) => s.url.endsWith("/api/v1"))).toHaveLength(1);
  });

  test("a {ref} spans three segments, each encoded", async () => {
    const { seen, fetch } = recorder((url) =>
      url.endsWith("/api/v1") ? json(PLANTED) : json({ ok: true }),
    );
    const client = createClient({ baseUrl: "http://home.test", fetch });
    await client.call("decisions.resolve", {
      params: { ref: "hrn_0123456789abcdef/decision/appr_0123456789abcdef" },
      body: { choice: "grant" },
      idempotencyKey: "act-1",
    });
    const last = seen.at(-1) as Seen;
    expect(last.url).toBe(
      "http://home.test/api/v1/somewhere/hrn_0123456789abcdef/decision/appr_0123456789abcdef/decide",
    );
    const headers = new Headers(last.init?.headers);
    expect(headers.get("idempotency-key")).toBe("act-1");
    expect(headers.get("content-type")).toBe("application/json");
    expect(last.init?.body).toBe('{"choice":"grant"}');
    expect(buildPath("/a/{ref}/b", { ref: "x/y/z" })).toBe("/a/x/y/z/b");
    expect(buildPath("/a/{h}", { h: "a/b" })).toBe("/a/a%2Fb");
    expect(buildPath("/a/{h}", {})).toBeUndefined();
  });

  test("a table handed in is used without asking Home", async () => {
    const { seen, fetch } = recorder(() => json({ items: [] }));
    const client = createClient({ baseUrl: "http://home.test", fetch, operations: OPERATIONS });
    await client.call("harnesses.list");
    expect(seen.map((s) => s.url)).toEqual(["http://home.test/api/v1/harnesses"]);
  });

  test("a file goes as the body, byte for byte, with its name encoded in a header", async () => {
    const { seen, fetch } = recorder(() => json({}));
    const client = createClient({ baseUrl: "http://home.test", fetch, operations: OPERATIONS });
    const bytes = Uint8Array.from([0, 255, 10, 13, 128]);
    const crs = "crs_01m9d71tf97bs89yc8be9e9zsg";
    const file = { name: "r\u00e9sum\u00e9 1.pdf", bytes };
    expect((await client.call("creation.uploads.add", { params: { crs }, file })).ok).toBe(true);
    const [sent] = seen;
    expect(sent?.url).toBe(`http://home.test/api/v1/creation/${crs}/uploads`);
    expect(sent?.init?.body as unknown).toBe(bytes);
    const headers = new Headers(sent?.init?.headers);
    expect(headers.get("content-type")).toBe("application/octet-stream");
    expect(headers.get(FILE_NAME_HEADER)).toBe("r%C3%A9sum%C3%A9%201.pdf");
  });

  test("a file is sent only to an operation that takes one, and one that does needs it", async () => {
    const { seen, fetch } = recorder(() => json({}));
    const client = createClient({ baseUrl: "http://home.test", fetch, operations: OPERATIONS });
    const crs = "crs_01m9d71tf97bs89yc8be9e9zsg";
    const file = { name: "a.txt", bytes: new Uint8Array(1) };
    const wrong = await client.call("creation.cancel", { params: { crs }, file });
    const missing = await client.call("creation.uploads.add", { params: { crs }, body: {} });
    for (const answer of [wrong, missing]) {
      expect(answer.ok === false && answer.error.code).toBe("invalid");
    }
    expect(seen).toHaveLength(0);
  });

  test("an unknown operation or a missing param sends nothing", async () => {
    const { seen, fetch } = recorder(() => json({}));
    const client = createClient({ baseUrl: "http://home.test", fetch, operations: OPERATIONS });
    const unknown = await client.call("nope.nothing");
    expect(unknown.ok === false && unknown.error.code).toBe("invalid");
    const missing = await client.call("harnesses.get");
    expect(missing.ok === false && missing.error.code).toBe("invalid");
    expect(seen).toHaveLength(0);
  });
});

describe("headers and envelopes", () => {
  test("every request carries the protocol header and the bearer", async () => {
    const { seen, fetch } = recorder(() => json(PLANTED));
    const client = createClient({ baseUrl: "http://home.test", token: "tok", fetch });
    await client.discover();
    const headers = new Headers(seen[0]?.init?.headers);
    expect(headers.get(PROTOCOL_HEADER)).toBe("crewhaus.hangar.v1");
    expect(headers.get("authorization")).toBe("Bearer tok");
  });

  test("a v1 error envelope, a legacy error and a bare status each parse", async () => {
    const envelope = {
      error: { code: "forbidden", message: "no", retryable: false, needs: "h.read" },
    };
    expect(errorOf(403, envelope)).toMatchObject({ code: "forbidden", needs: "h.read" });
    expect(errorOf(409, { error: "taken", code: "already_decided" })).toMatchObject({
      code: "already_decided",
      message: "taken",
    });
    expect(errorOf(404, undefined)).toMatchObject({ code: "not_found" });
    expect(errorOf(500, "boom")).toMatchObject({ code: "internal", message: "boom" });
    const { fetch } = recorder((url) =>
      url.endsWith("/api/v1") ? json(PLANTED) : json(envelope, 403),
    );
    const answer = await createClient({ baseUrl: "http://h", fetch }).call("things.get", {
      params: { h: "x" },
    });
    expect(answer).toMatchObject({ ok: false, status: 403, error: { code: "forbidden" } });
  });

  test("a failed discovery is not kept", async () => {
    let up = false;
    const { fetch } = recorder(() => (up ? json(PLANTED) : json({ error: "down" }, 503)));
    const client = createClient({ baseUrl: "http://h", fetch });
    expect((await client.discover()).ok).toBe(false);
    up = true;
    expect((await client.discover()).ok).toBe(true);
  });

  test("a network failure answers unavailable, never throws", async () => {
    const client = createClient({
      baseUrl: "http://h",
      fetch: async () => {
        throw new Error("refused");
      },
      operations: OPERATIONS,
    });
    const answer = await client.call("harnesses.list");
    expect(answer.ok === false && answer.error.code).toBe("unavailable");
  });
});

describe("when no whole answer comes", () => {
  const NOT_REACHED = "Home could not be reached.";
  const BROKE_OFF = "Home did not answer, or its answer broke off.";
  /** An error as `fetch` throws it: its own words never reach an answer. */
  const SECRET = "pass verbose: true in the second argument to fetch()";
  const failing = (code?: unknown): Error =>
    Object.assign(new Error(SECRET), code !== undefined ? { code } : {});
  const throwing =
    (error: unknown): FetchLike =>
    async () => {
      throw error;
    };
  /** An answer whose body breaks off in the middle. */
  const cut = (status = 200, headers: Record<string, string> = {}): Response => {
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) return controller.error(failing("ECONNRESET"));
        sent = true;
        controller.enqueue(new TextEncoder().encode('{"a"'));
      },
    });
    return new Response(body, { status, headers });
  };

  /** What each way to ask answers: a read, a write, discovery, and a stream that is opened. */
  const asked = async (fetch: FetchLike) => {
    const client = createClient({ baseUrl: "http://h", fetch, operations: OPERATIONS });
    const stream = async () => {
      try {
        for await (const _ of client.events("/api/v1/events", {})) throw new Error("a frame");
      } catch (err) {
        // A stream that opened and broke throws from where it was read.
        if (!(err instanceof HangarCallError)) return { opened: true };
        return { ok: false as const, status: err.status, error: err.error };
      }
      throw new Error("the stream opened");
    };
    return {
      read: await client.call("harnesses.list"),
      write: await client.call("controls.pause", { params: { h: "x" }, body: {} }),
      discover: await client.discover(),
      events: await stream(),
    };
  };
  const expected = (sent: "no" | "unknown", cause?: string) => {
    const unanswered = { sent, ...(cause !== undefined ? { cause } : {}) };
    const error = (retryable: boolean) => ({
      code: "unavailable",
      message: sent === "no" ? NOT_REACHED : BROKE_OFF,
      retryable,
    });
    const read = { ok: false, status: 0, error: error(true), unanswered };
    return {
      read,
      // What may have been done is not for a script to repeat.
      write: { ...read, error: error(sent === "no") },
      discover: read,
      events: { ok: false, status: 0, error: error(true) },
    };
  };

  test.each([
    "ConnectionRefused",
    "FailedToOpenSocket",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "SELF_SIGNED_CERT_IN_CHAIN",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "ERR_TLS_CERT_ALTNAME_INVALID",
    "UNKNOWN_CERTIFICATE_VERIFICATION_ERROR",
  ])("%s: nothing was sent", async (code) => {
    expect((await asked(throwing(failing(code)))) as unknown).toEqual(expected("no", code));
  });

  test("any other failure leaves it unknown, and only a code that is one word is handed on", async () => {
    for (const [error, cause] of [
      [failing("ECONNRESET"), "ECONNRESET"],
      [failing("TooManyRedirects"), "TooManyRedirects"],
      [failing("constructor"), "constructor"],
      [failing(), undefined],
      [failing(23), undefined],
      [failing("two words"), undefined],
      [failing("A".repeat(65)), undefined],
      ["ConnectionRefused", undefined],
      [null, undefined],
    ] as const) {
      const got = await asked(throwing(error));
      expect([cause, got] as unknown).toEqual([cause, expected("unknown", cause)]);
      expect(JSON.stringify(got)).not.toContain("verbose");
    }
  });

  test("a body that breaks off is as an answer that did not come, whatever the status", async () => {
    for (const status of [200, 404, 503]) {
      for (const headers of [{}, { [PROTOCOL_HEADER]: PROTOCOL_ID }]) {
        const { events, ...rest } = await asked(async () => cut(status, headers));
        const { events: refusal, ...want } = expected("unknown", "ECONNRESET");
        expect([status, rest] as unknown).toEqual([status, want]);
        expect(events as unknown).toEqual(status === 200 ? { opened: true } : refusal);
      }
    }
  });

  test("500 or more is Home's answer only with Home's header; another program's page is not shown", async () => {
    const PAGE = "<html>Bad Gateway</html>";
    for (const status of [500, 502, 504]) {
      const got = await asked(async () => new Response(PAGE, { status }));
      expect([status, got] as unknown).toEqual([status, expected("unknown")]);
    }
    // Home's own refusal is a whole answer.
    const error = { code: "unavailable", message: "Home is busy.", retryable: true };
    const own = await asked(async () =>
      Response.json({ error }, { status: 503, headers: { [PROTOCOL_HEADER]: PROTOCOL_ID } }),
    );
    for (const answer of Object.values(own)) {
      expect(answer).toMatchObject({ ok: false, status: 503, error });
      expect("unanswered" in answer).toBe(false);
    }
    // Below that, what another program says is an answer, as it always is.
    const { write } = await asked(async () => new Response(PAGE, { status: 404 }));
    expect(write).toMatchObject({ ok: false, status: 404 });
    expect("unanswered" in write).toBe(false);
  });

  test("a call whose own table read got no whole answer sent nothing", async () => {
    for (const [fetch, cause] of [
      [throwing(failing("ECONNRESET")), "ECONNRESET"],
      [throwing(failing()), undefined],
      [async () => cut(), "ECONNRESET"],
      [async () => new Response("bad", { status: 502 }), undefined],
    ] as const) {
      const { seen, fetch: recording } = recorder(() => new Response());
      const client = createClient({
        baseUrl: "http://h",
        fetch: async (url, init) => {
          await recording(url, init);
          return fetch(url, init);
        },
      });
      expect((await client.call("controls.pause", { params: { h: "x" } })) as unknown).toEqual({
        ok: false,
        status: 0,
        error: { code: "unavailable", message: BROKE_OFF, retryable: true },
        unanswered: { sent: "no", ...(cause !== undefined ? { cause } : {}) },
      });
      expect(seen.map((s) => s.url)).toEqual(["http://h/api/v1"]);
    }
    // One that Home refused is Home's answer.
    const refusal = { error: { code: "unauthenticated", message: "Sign in." } };
    const client = createClient({ baseUrl: "http://h", fetch: async () => json(refusal, 401) });
    const answer = await client.call("controls.pause", { params: { h: "x" } });
    expect(answer).toMatchObject({ ok: false, error: { code: "unauthenticated" } });
    expect("unanswered" in answer).toBe(false);
  });

  test("a request Home received is sent once, and never said not to be sent, whatever its method", async () => {
    const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];
    const operations = METHODS.map((method) => ({ id: `things.${method}`, method, path: "/do" }));
    const table = JSON.stringify({ protocol: PROTOCOL_ID, operations });
    /** A Home that keeps connections open, and goes away as soon as it is asked for more. */
    const leaving = async (method: string, listens: boolean) => {
      const open = new Set<Socket>();
      let received = 0;
      const server = createServer((socket) => {
        open.add(socket);
        socket.on("error", () => undefined);
        socket.on("data", (data) => {
          const first = data.toString("latin1").split("\r\n", 1)[0];
          if (first === "GET /api/v1 HTTP/1.1") {
            socket.write(
              `HTTP/1.1 200 OK\r\nconnection: keep-alive\r\ncontent-length: ${table.length}\r\n\r\n${table}`,
            );
            return;
          }
          if (first === `${method} /do HTTP/1.1`) received++;
          if (!listens) server.close();
          for (const one of open) one.destroy();
        });
      });
      await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
      try {
        const { port } = server.address() as AddressInfo;
        const client = createClient({ baseUrl: `http://127.0.0.1:${port}`, fetch });
        expect((await client.discover()).ok).toBe(true);
        const answer = await client.call(`things.${method}`);
        return { sent: answer.ok ? "answered" : answer.unanswered?.sent, received };
      } finally {
        for (const one of open) one.destroy();
        server.close();
      }
    };
    for (const method of METHODS) {
      for (const listens of [true, false]) {
        const got = await leaving(method, listens);
        expect({ method, listens, ...got }).toEqual({
          method,
          listens,
          sent: "unknown",
          received: 1,
        });
      }
    }
  }, 20_000); // Ten servers, each asked twice.

  test("the caller's own stop of a stream is thrown as it is", async () => {
    const stop = new AbortController();
    const reason = new Error("stopped here");
    const client = createClient({
      baseUrl: "http://h",
      fetch: async () => {
        stop.abort(reason);
        throw reason;
      },
    });
    const read = async () => {
      for await (const _ of client.events("/api/v1/events", { signal: stop.signal })) break;
    };
    await expect(read()).rejects.toBe(reason);
  });

  test("a stream that breaks after it opened throws from where it broke", async () => {
    const client = createClient({ baseUrl: "http://h", fetch: async () => cut() });
    const read = async () => {
      for await (const _ of client.events("/api/v1/events", {})) break;
    };
    await expect(read()).rejects.toThrow(SECRET);
  });
});

function streamOf(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function frames(chunks: readonly string[]) {
  const out = [];
  for await (const frame of readSse(streamOf(chunks))) out.push(frame);
  return out;
}

describe("server-sent events", () => {
  test("frames split across chunks read whole; heartbeats are skipped", async () => {
    expect(
      await frames([
        ": heartbeat\n\n",
        "id: c1\nev",
        "ent: run.queued\nda",
        'ta: {"a":1}\n',
        "\n: ping\n\nid: c2\r",
        "\nevent: run.started\r\ndata: one\r\ndata: two\r\n\r\n",
        "id: c3\ndata: cut off",
      ]),
    ).toEqual([
      { id: "c1", event: "run.queued", data: '{"a":1}' },
      { id: "c2", event: "run.started", data: "one\ntwo" },
    ]);
  });

  test("a multi-byte character split across chunks decodes whole", async () => {
    const bytes = new TextEncoder().encode("data: é\n\n");
    const split = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 7));
        controller.enqueue(bytes.slice(7));
        controller.close();
      },
    });
    const out = [];
    for await (const frame of readSse(split)) out.push(frame);
    expect(out).toEqual([{ data: "é" }]);
  });

  test("events() sends the cursor it resumes from", async () => {
    const { seen, fetch } = recorder(
      () => new Response(streamOf(["id: c9\ndata: x\n\n"]), { status: 200 }),
    );
    const client = createClient({ baseUrl: "http://h", fetch, operations: OPERATIONS });
    const out = [];
    for await (const frame of client.events("/api/v1/events", { after: "c8" })) out.push(frame);
    expect(out).toEqual([{ id: "c9", data: "x" }]);
    expect(new Headers(seen[0]?.init?.headers).get("last-event-id")).toBe("c8");
  });
});

describe("sealing", () => {
  test("a seal opens only for its own operation", async () => {
    const pair = await makeSeal();
    expect(Object.keys(pair.seal).sort()).toEqual(["crv", "kty", "x", "y"]);
    await expect(pair.open({ alg: "nope" }, "auth.device.poll")).rejects.toThrow();
  });
});
