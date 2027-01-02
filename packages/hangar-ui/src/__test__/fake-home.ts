/**
 * A Home that answers the console's calls from a table of operations, by the contract's own
 * paths: a call to one the contract does not have gets a 404, and the test that made it fails.
 * Test-only.
 */
import { OPERATIONS } from "../../../control-contract/src/index";

export type HomeCall = {
  readonly op: string;
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
  readonly body: unknown;
  /** The call's `Idempotency-Key`, when it has one. */
  readonly key: string | null;
};
type Answer = { readonly status?: number; readonly body: unknown };
type Answers = Record<string, (call: HomeCall) => Answer | Promise<Answer>>;

type Row = { readonly id: string; readonly method: string; readonly path: string };
const ROWS = OPERATIONS as readonly Row[];

function matched(method: string, path: string): [Row, Record<string, string>] | undefined {
  const parts = path.split("/");
  for (const row of ROWS) {
    const wanted = row.path.split("/");
    if (row.method !== method || wanted.length !== parts.length) continue;
    const params: Record<string, string> = {};
    const fits = wanted.every((piece, i) => {
      const name = /^\{(\w+)\}$/.exec(piece)?.[1];
      if (name === undefined) return piece === parts[i];
      params[name] = decodeURIComponent(parts[i] as string);
      return true;
    });
    if (fits) return [row, params];
  }
  return undefined;
}

/** An accepted change, as Home answers one. */
export const changed = (over: object = {}, receipt: object = {}): Answer => ({
  body: {
    receipt: {
      state: "succeeded",
      effects: [
        { kind: "knowledge", status: "done" },
        { kind: "index", status: "done" },
      ],
      ...receipt,
    },
    ...over,
  },
});
export const refused = (status: number, reason: string, message: string, current?: unknown) => ({
  status,
  body: {
    error: { code: "conflict", reason, message, ...(current === undefined ? {} : { current }) },
  },
});

/**
 * Stand in for `fetch`. `answers` is by operation id, and can be changed while a test runs;
 * `legacy` answers the older routes by path. Answers the calls made, and what puts `fetch` back.
 */
export function installFakeHome(answers: Answers, legacy: Readonly<Record<string, unknown>> = {}) {
  const real = globalThis.fetch;
  const calls: HomeCall[] = [];
  const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  globalThis.fetch = (async (
    given: string,
    init?: { method?: string; body?: string; headers?: Record<string, string> },
  ) => {
    const url = new URL(given, "http://home.test");
    const respond = ({ status = 200, body }: Answer) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (url.pathname === "/api/v1") return respond({ body: { operations: ROWS } });
    if (Object.hasOwn(legacy, url.pathname)) return respond({ body: legacy[url.pathname] });
    if (url.pathname.endsWith("/events")) {
      return new Response(new ReadableStream({ start: (stream) => void streams.add(stream) }));
    }
    const found = matched(init?.method ?? "GET", url.pathname);
    if (found === undefined) return respond({ status: 404, body: { error: "no such path" } });
    const [row, params] = found;
    const call: HomeCall = {
      op: row.id,
      params,
      query: Object.fromEntries(url.searchParams),
      body: init?.body === undefined ? undefined : JSON.parse(init.body),
      key: init?.headers?.["Idempotency-Key"] ?? null,
    };
    calls.push(call);
    const answer = answers[row.id];
    return respond(
      answer === undefined
        ? { status: 501, body: { error: `no answer planned for ${row.id}` } }
        : await answer(call),
    );
  }) as unknown as typeof fetch;
  return {
    calls,
    answers,
    /** Send one event to every page that listens. */
    event: (name: string) => {
      const frame = new TextEncoder().encode(`event: ${name}\ndata: {}\n\n`);
      for (const stream of streams) stream.enqueue(frame);
    },
    /** The calls of one operation, in order. */
    of: (op: string) => calls.filter((call) => call.op === op),
    restore: () => {
      globalThis.fetch = real;
    },
  };
}
