/**
 * The Thredz explorer proxy.
 *
 * NOTHING HERE TOUCHES THE NETWORK. Every test drives the real routes against
 * a tiny in-process stub of the Thredz REST API on loopback, pointed at by a
 * fixture harness's `thredz.base_url`. That is what makes the failure cases —
 * a 402 plan cap, a 409 stale version, a card-grammar 400, an unreachable
 * workspace — testable at all, and it is why the stub records every request:
 * the key-custody assertions are about what LEFT the process, not just what
 * came back.
 *
 * The stub's key value is assembled from parts. A realistic-shaped literal in
 * a fixture is blocked by the repo's push protection, and rightly.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { _setDescriptorPathSupportForTest, _setOpenHooksForTest } from "@crewhaus/tool-safety/fs";
import { makeFixtureHarness } from "./fixture";
import { M3_ROUTES } from "./m3-routes";
import { ROUTE_TABLE } from "./route-table";
import { type TestServer, bootTestServer } from "./testkit";
import {
  ANSWER_MAX_BYTES,
  THREDZ_DEFAULT_BASE,
  resolveHarnessSession,
  resolveThredzIdentity,
  scanThredzBlock,
  thredzIdentities,
} from "./thredz";

const NOW = Date.parse("2026-08-03T00:00:00.000Z");

/** Not a credential: three words joined, nowhere near a real key's shape. */
const TEST_KEY = ["thredz", "fixture", "key"].join("-");

// ---------------------------------------------------------------------------
// the stub workspace
// ---------------------------------------------------------------------------

type StubCall = {
  readonly method: string;
  readonly path: string;
  readonly search: string;
  readonly authorization: string | null;
  readonly apiKeyHeader: string | null;
  readonly idempotencyKey: string | null;
  readonly body: unknown;
};

type StubReply = {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
};
type StubRoute = (call: StubCall) => StubReply;

type StubWorkspace = {
  readonly base: string;
  readonly calls: StubCall[];
  /** Register/replace one route, keyed `"<METHOD> <path>"`. */
  route(key: string, reply: StubReply | StubRoute): void;
  stop(): Promise<void>;
};

/** A loopback stand-in for the Thredz REST API: it answers only what a test
 *  registers, and 404s anything else the way the real API does. */
function startStubThredz(initial: Record<string, StubReply | StubRoute> = {}): StubWorkspace {
  const routes = new Map<string, StubReply | StubRoute>(Object.entries(initial));
  const calls: StubCall[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    development: false,
    fetch: async (req) => {
      const url = new URL(req.url);
      const path = url.pathname.replace(/^\/api/, "");
      let body: unknown = null;
      if (req.method !== "GET" && req.method !== "DELETE") {
        body = await req.json().catch(() => null);
      }
      const call: StubCall = {
        method: req.method,
        path,
        search: url.search,
        authorization: req.headers.get("authorization"),
        apiKeyHeader: req.headers.get("x-api-key"),
        idempotencyKey: req.headers.get("idempotency-key"),
        body,
      };
      calls.push(call);
      const handler = routes.get(`${req.method} ${path}`);
      if (handler === undefined) {
        return new Response(JSON.stringify({ message: "Not found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      const reply = typeof handler === "function" ? handler(call) : handler;
      return new Response(JSON.stringify(reply.body), {
        status: reply.status,
        headers: { "content-type": "application/json", ...reply.headers },
      });
    },
  });
  return {
    base: `http://127.0.0.1:${server.port}/api`,
    calls,
    route: (key, reply) => {
      routes.set(key, reply);
    },
    stop: async () => {
      await server.stop(true);
    },
  };
}

// ---------------------------------------------------------------------------
// scaffolding
// ---------------------------------------------------------------------------

const servers: TestServer[] = [];
const stubs: StubWorkspace[] = [];
const roots: string[] = [];

afterEach(async () => {
  while (servers.length > 0) await (servers.pop() as TestServer).stop();
  while (stubs.length > 0) await (stubs.pop() as StubWorkspace).stop();
  while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true });
});

function stub(initial: Record<string, StubReply | StubRoute> = {}): StubWorkspace {
  const workspace = startStubThredz(initial);
  stubs.push(workspace);
  return workspace;
}

function boot(env: Record<string, string | undefined> = {}): TestServer {
  const t = bootTestServer({ now: () => NOW, env });
  servers.push(t);
  return t;
}

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "hangar-thredz-"));
  roots.push(root);
  return root;
}

/** A harness whose spec wires Thredz at `base` and reads the key from its own
 *  `.env` — the sanctioned custody path. */
function wiredHarness(
  base: string | null,
  opts: { key?: string; visibility?: string } = {},
): string {
  const dir = join(tempRoot(), "wired");
  return makeFixtureHarness(dir, {
    specName: "wired",
    specExtra: [
      "thredz:",
      "  api_key: $THREDZ_API_KEY",
      ...(base !== null ? [`  base_url: ${base}`] : []),
      ...(opts.visibility !== undefined ? [`  visibility: ${opts.visibility}`] : []),
      "  goals: true",
    ].join("\n"),
    envLines: opts.key === undefined ? [] : [`THREDZ_API_KEY=${opts.key}`],
  });
}

/** A harness with no `thredz:` block at all — the local-wiki default. */
function localHarness(): string {
  return makeFixtureHarness(join(tempRoot(), "local"), {
    specName: "local-only",
    specExtra: ["memory:", "  wiki: true"].join("\n"),
  });
}

async function register(t: TestServer, dir: string): Promise<string> {
  const { status, body } = await t.api("/api/harnesses", {
    method: "POST",
    body: JSON.stringify({ dir }),
  });
  expect(status).toBe(201);
  return (body["entry"] as { id: string }).id;
}

type Body = Record<string, unknown>;

async function get(t: TestServer, path: string): Promise<Body> {
  const { status, body } = await t.api(path);
  expect(status).toBe(200);
  return body;
}

async function send(t: TestServer, method: string, path: string, body: unknown): Promise<Body> {
  const res = await t.api(path, {
    method,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  expect(res.status).toBe(200);
  return res.body;
}

// ---------------------------------------------------------------------------
// the spec scan
// ---------------------------------------------------------------------------

describe("the `thredz:` block scan", () => {
  test("all three spellings resolve, and `false` is the explicit opt-out", () => {
    expect(scanThredzBlock("name: x\nthredz: true\n")).toMatchObject({
      declared: true,
      form: "boolean",
      envName: "THREDZ_API_KEY",
      defaultVisibility: "private",
    });
    expect(scanThredzBlock("thredz: $WORKSPACE_KEY\n")).toMatchObject({
      declared: true,
      form: "string",
      envName: "WORKSPACE_KEY",
      inlineKey: false,
    });
    expect(scanThredzBlock("thredz: false\n")).toMatchObject({ declared: false, form: "disabled" });
    expect(scanThredzBlock("name: x\n")).toMatchObject({ declared: false, form: "absent" });
  });

  test("the object form reads its fields, and a spec a version ahead still scans", () => {
    const config = scanThredzBlock(
      [
        "name: x",
        "thredz:",
        "  api_key: $THREDZ_API_KEY",
        "  base_url: https://thredz.example.invalid/api",
        "  visibility: shared",
        "  goals: true",
        "  agents: research-desk",
        "  messaging: true",
        "  someFutureKey: 3",
        "memory:",
        "  recall: true",
        "",
      ].join("\n"),
    );
    expect(config).toMatchObject({
      declared: true,
      form: "object",
      envName: "THREDZ_API_KEY",
      baseUrl: "https://thredz.example.invalid/api",
      defaultVisibility: "shared",
      goalsMirror: true,
      agentHandle: "research-desk",
      messaging: true,
    });
  });

  test("a role's fields are the role's, above the block's own or below them", () => {
    const roles = [
      "  roles:",
      "    writer:",
      "      api_key: $WRITER_VALUE",
      "      space: drafts",
      "      visibility: shared",
      "    # the one that reads",
      "    reader:",
      "      api_key: $READER_VALUE",
      "    one-line: { api_key: $OTHER_VALUE }",
    ];
    const own = ["  api_key: $CREW_VALUE", "  space: desk"];
    for (const lines of [
      [...roles, ...own],
      [...own, ...roles],
    ]) {
      const config = scanThredzBlock(["thredz:", ...lines, "memory:", "  recall: true"].join("\n"));
      expect(config).toMatchObject({
        envName: "CREW_VALUE",
        space: "desk",
        defaultVisibility: "private",
      });
      expect(config.roles).toEqual({
        writer: {
          envName: "WRITER_VALUE",
          inlineKey: false,
          baseUrl: null,
          space: "drafts",
          visibility: "shared",
        },
        reader: {
          envName: "READER_VALUE",
          inlineKey: false,
          baseUrl: null,
          space: null,
          visibility: null,
        },
      });
    }
    // With no key of its own, the block has none: a role's is never taken for it.
    expect(scanThredzBlock(["thredz:", ...roles].join("\n")).envName).toBeNull();
  });

  test("a LITERAL api_key is flagged rather than resolved", () => {
    const config = scanThredzBlock("thredz:\n  api_key: not-a-var-reference\n");
    expect(config.inlineKey).toBe(true);
    expect(config.envName).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// key custody
// ---------------------------------------------------------------------------

describe("key custody", () => {
  test("a harness with no `thredz:` block is an honest empty state, and nothing is proxied", async () => {
    const workspace = stub();
    const t = boot();
    const id = await register(t, localHarness());
    const status = await get(t, `/api/h/${id}/thredz`);
    expect(status["present"]).toBe(false);
    expect(status["keyPresent"]).toBe(false);
    expect(status["backend"]).toBe("local");
    expect(String(status["note"])).toContain("local store");
    const wiki = await get(t, `/api/h/${id}/thredz/wiki`);
    expect(wiki["articles"]).toEqual([]);
    expect(wiki["unconfigured"]).toBe(true);
    expect(workspace.calls).toEqual([]);
  });

  test("an ambient key in the MANAGER's environment never activates a local-wiki harness", async () => {
    // The spec is the gate. Were it not, a manager-level THREDZ_API_KEY would
    // silently point every local harness at someone's hosted workspace.
    const workspace = stub();
    const t = boot({ THREDZ_API_KEY: TEST_KEY, CREWHAUS_THREDZ_BASE: workspace.base });
    const id = await register(t, localHarness());
    const status = await get(t, `/api/h/${id}/thredz`);
    expect(status["keyPresent"]).toBe(false);
    expect(workspace.calls).toEqual([]);
  });

  test("a declared block with an unset variable names the VARIABLE, never a value", async () => {
    const t = boot();
    const id = await register(t, wiredHarness(null));
    const status = await get(t, `/api/h/${id}/thredz`);
    expect(status["keyPresent"]).toBe(false);
    expect(String(status["note"])).toContain("THREDZ_API_KEY");
    expect(status["backend"]).toBe("thredz");
  });

  test("a LITERAL key in a committed spec is refused, not used", async () => {
    const workspace = stub();
    const dir = makeFixtureHarness(join(tempRoot(), "literal"), {
      specName: "literal",
      specExtra: [
        "thredz:",
        "  api_key: literal-value-in-spec",
        `  base_url: ${workspace.base}`,
      ].join("\n"),
    });
    const t = boot();
    const id = await register(t, dir);
    const status = await get(t, `/api/h/${id}/thredz`);
    expect(status["keyPresent"]).toBe(false);
    expect(status["keySource"]).toBe("spec-literal");
    expect(String(status["note"])).toContain("`$VAR` reference");
    expect(workspace.calls).toEqual([]);
  });

  test("the key rides a header, never a URL — and never comes back", async () => {
    const workspace = stub({
      "GET /wiki/articles": { status: 200, body: { articles: [{ slug: "a", title: "A" }] } },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const wiki = await get(t, `/api/h/${id}/thredz/wiki`);
    expect(wiki["ok"]).toBe(true);
    const call = workspace.calls[0] as StubCall;
    expect(call.authorization).toBe(`Bearer ${TEST_KEY}`);
    expect(call.apiKeyHeader).toBe(TEST_KEY);
    expect(call.search).not.toContain(TEST_KEY);
    expect(JSON.stringify(wiki)).not.toContain(TEST_KEY);
    expect(wiki["keyPresent"]).toBe(true);
    expect(wiki["keySource"]).toBe("harness-env");
  });

  test("a base_url carrying userinfo is called as written but never echoed with it", async () => {
    // A self-hosted workspace behind basic auth is exactly the spec that
    // writes a credential into the URL, where key-name redaction cannot see
    // it. The displayed workspace drops the userinfo.
    const workspace = stub({ "GET /wiki/articles": { status: 200, body: { articles: [] } } });
    const secret = ["basic", "auth", "value"].join("-");
    const withUserinfo = workspace.base.replace("http://", `http://admin:${secret}@`);
    const t = boot();
    const id = await register(t, wiredHarness(withUserinfo, { key: TEST_KEY }));
    const wiki = await get(t, `/api/h/${id}/thredz/wiki`);
    expect(wiki["ok"]).toBe(true);
    expect(JSON.stringify(wiki)).not.toContain(secret);
    expect(String(wiki["workspace"])).not.toContain("admin");
  });

  test("browsing every read route repeatedly issues no upstream write", async () => {
    // Reads never mutate — here that means the proxy never turns a GET into
    // a POST/PUT/PATCH/DELETE, however the workspace answers.
    const workspace = stub();
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const reads = [
      "",
      "/wiki",
      "/wiki/how-to-deploy",
      "/wiki/how-to-deploy/versions",
      "/records",
      "/records/rec_1",
      "/schemas",
      "/goals",
      "/tasks",
      "/views",
      "/dashboards",
      "/dashboards/dash_1",
      "/listeners",
      "/webhooks",
      "/connectors",
      "/activity",
      "/keys",
    ];
    for (let pass = 0; pass < 2; pass += 1) {
      for (const path of reads) await get(t, `/api/h/${id}/thredz${path}`);
    }
    // Every route answered 200 with an honest refusal (the stub 404s), and
    // the only method that ever left the process was GET — except the
    // semantic-search POST, which this loop does not ask for.
    expect([...new Set(workspace.calls.map((c) => c.method))]).toEqual(["GET"]);
  });

  test("a client cannot smuggle its own credential into the upstream query", async () => {
    // The upstream API also accepts `?apiKey=`; forwarding query params
    // verbatim would let the browser choose the identity this proxy uses.
    const workspace = stub({ "GET /wiki/articles": { status: 200, body: { articles: [] } } });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    await get(t, `/api/h/${id}/thredz/wiki?apiKey=someone-elses&q=deploy`);
    const call = workspace.calls[0] as StubCall;
    expect(call.search).toContain("q=deploy");
    expect(call.search).not.toContain("apiKey");
    expect(call.authorization).toBe(`Bearer ${TEST_KEY}`);
  });
});

// ---------------------------------------------------------------------------
// whose key, and where it may go
// ---------------------------------------------------------------------------

/** Every Thredz route of one harness, from the route table: a route added there is covered here. */
const HARNESS_ROUTES = ROUTE_TABLE.filter(
  (row) => row.path.startsWith("/api/h/:id/") && /\/thredz(\/|$)/.test(row.path),
);

/** A body with what each write asks for, so that every route gets as far as Thredz. */
const FULL_BODY = {
  body: "text",
  version: 1,
  confirm: true,
  type: "note",
  title: "A title",
  status: "open",
  event: "record.created",
  startId: "rec_1",
  value: ["another", "made", "up", "value"].join("-"),
};

/** Ask one of those routes. */
function ask(t: TestServer, id: string, row: (typeof HARNESS_ROUTES)[number]): Promise<Body> {
  const at = row.path.replace(":id", id).replace(/:[A-Za-z]+/g, "item_1");
  return send(t, row.method, at, row.method === "GET" ? undefined : FULL_BODY);
}

/** A harness whose spec says exactly this under `thredz:`, with this `.env`. */
function harnessWith(block: readonly string[], envLines: readonly string[] = []): string {
  return makeFixtureHarness(join(tempRoot(), "own"), {
    specName: "own",
    specExtra: ["thredz:", ...block.map((line) => `  ${line}`)].join("\n"),
    envLines: [...envLines],
  });
}

const HOME_VALUE = ["home", "fixture", "value"].join("-");

/** What one of Home's calls answers in a process of its own, started with these proxy settings. */
async function askBehindProxy(
  dir: string,
  settings: Readonly<Record<string, string>>,
): Promise<{ page: string | null; items: string | null; answered: number | null }> {
  const code = `
    import { join } from "node:path";
    import { callThredz, resolveHarnessSession, thredzIdentities } from ${JSON.stringify(join(import.meta.dir, "thredz.ts"))};
    const ctx = { contain: (parts) => join(${JSON.stringify(dir)}, ...parts) };
    const page = resolveHarnessSession(ctx);
    const items = thredzIdentities(ctx).identities[0];
    const answers = [];
    for (const { session } of [page, items]) {
      if (session !== null) answers.push((await callThredz(session, "GET", "/tasks")).status);
    }
    console.log(JSON.stringify({ page: page.note, items: items.note, answered: answers[1] ?? null }));
  `;
  const own = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(https?|no|all)_proxy$/i.test(name)),
  );
  const child = Bun.spawn([process.execPath, "-e", code], {
    env: { ...own, ...settings },
    stdout: "pipe",
    stderr: "inherit",
  });
  return JSON.parse(await new Response(child.stdout).text());
}

describe("whose key, and where it may go", () => {
  test("the routes come from the table, and it has every one the module serves", () => {
    const served = M3_ROUTES.filter((r) => r.group === "thredz" && r.key !== "thredzGlobal");
    expect(HARNESS_ROUTES.length).toBeGreaterThan(0);
    expect(HARNESS_ROUTES.map((r) => r.key).sort()).toEqual(served.map((r) => r.key).sort());
  });

  test("with the key in the harness's own .env, every route asks Thredz with it", async () => {
    const workspace = stub();
    const t = boot({ THREDZ_API_KEY: HOME_VALUE });
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    for (const row of HARNESS_ROUTES) {
      const before = workspace.calls.length;
      await ask(t, id, row);
      expect([row.key, workspace.calls.length > before]).toEqual([row.key, true]);
    }
    expect([...new Set(workspace.calls.map((c) => c.authorization))]).toEqual([
      `Bearer ${TEST_KEY}`,
    ]);
    expect([...new Set(workspace.calls.map((c) => c.apiKeyHeader))]).toEqual([TEST_KEY]);
  }, 20_000); // every route once

  test("a name only Home's environment has a value for: no route sends a request, and each says what to do", async () => {
    const names = ["HOME_ONLY_VALUE", "THREDZ_API_KEY", "CREWHAUS_THREDZ_KEY"];
    const workspace = stub();
    const t = boot(Object.fromEntries(names.map((name) => [name, HOME_VALUE])));
    const specs = [
      ...names.map((name) => ({ name, block: [`api_key: $${name}`] })),
      // No `api_key` at all is the default name.
      { name: "THREDZ_API_KEY", block: [] },
    ];
    for (const { name, block } of specs) {
      const id = await register(t, harnessWith([...block, `base_url: ${workspace.base}`]));
      for (const row of HARNESS_ROUTES) {
        expect({ ...(await ask(t, id, row)), route: row.key }).toMatchObject({
          route: row.key,
          ok: false,
          unconfigured: true,
          keyPresent: false,
          keySource: null,
          note: `${name} is not set in this harness's own .env file, and Home uses a key from nowhere else. Add it there.`,
        });
      }
    }
    expect(workspace.calls).toEqual([]);
  }, 20_000); // every route, for four specs

  test("the harness's value is the one that is sent, and .env.local wins over .env", async () => {
    const workspace = stub({ "GET /tasks": { status: 200, body: { tasks: [] } } });
    const t = boot({ THREDZ_API_KEY: HOME_VALUE });
    const dir = wiredHarness(workspace.base, { key: TEST_KEY });
    const id = await register(t, dir);
    await get(t, `/api/h/${id}/thredz/tasks`);
    const local = ["local", "fixture", "value"].join("-");
    writeFileSync(join(dir, ".env.local"), `THREDZ_API_KEY=${local}\n`);
    await get(t, `/api/h/${id}/thredz/tasks`);
    expect(workspace.calls.map((c) => c.apiKeyHeader)).toEqual([TEST_KEY, local]);
  });

  test("a value that reads like a reference goes out as it is written", async () => {
    const workspace = stub({ "GET /tasks": { status: 200, body: { tasks: [] } } });
    const t = boot({ OTHER: HOME_VALUE });
    for (const written of ["$OTHER", "${OTHER}"]) {
      const id = await register(t, wiredHarness(workspace.base, { key: written }));
      await get(t, `/api/h/${id}/thredz/tasks`);
      expect(workspace.calls.at(-1)?.apiKeyHeader).toBe(written);
    }
    expect(workspace.calls).toHaveLength(2);
  });

  test("a value in a file the harness shares, or in one for a mode, is not used", async () => {
    const workspace = stub();
    const t = boot();
    const line = `THREDZ_API_KEY=${HOME_VALUE}\n`;
    const sharing = wiredHarness(workspace.base);
    writeFileSync(join(sharing, "..", ".env"), line);
    mkdirSync(join(sharing, ".crewhaus"), { recursive: true });
    writeFileSync(
      join(sharing, ".crewhaus", "settings.json"),
      JSON.stringify({ manager: { envFiles: ["../.env"] } }),
    );
    const moded = wiredHarness(workspace.base);
    for (const name of [".env.development", ".env.development.local", ".env.production"]) {
      writeFileSync(join(moded, name), line);
    }
    for (const dir of [sharing, moded]) {
      const id = await register(t, dir);
      const tasks = await get(t, `/api/h/${id}/thredz/tasks`);
      expect(tasks).toMatchObject({ ok: false, keyPresent: false, keySource: null });
      expect(String(tasks["note"])).toStartWith(
        "THREDZ_API_KEY is not set in this harness's own .env file",
      );
    }
    expect(workspace.calls).toEqual([]);
  });

  // The fixtures plant POSIX links.
  test.skipIf(process.platform === "win32")(
    "a key is read only from the harness's own env file, and a page says when that is a link",
    async () => {
      const workspace = stub();
      const t = boot();
      const outer = wiredHarness(workspace.base);
      const inner = makeFixtureHarness(join(outer, "inner"), {
        specName: "inner",
        envLines: [`THREDZ_API_KEY=${HOME_VALUE}`],
      });
      await register(t, inner);
      const id = await register(t, outer);
      writeFileSync(join(outer, "..", "outside"), `THREDZ_API_KEY=${HOME_VALUE}\n`);
      writeFileSync(join(outer, "shared"), `THREDZ_API_KEY=${HOME_VALUE}\n`);
      chmodSync(join(inner, ".env"), 0o600);
      const inInner = join("inner", ".env");
      const links = [
        ...[inInner, join("..", "outside"), "shared", "nothing"].map((to) => ({
          to,
          make: (at: string) => symlinkSync(to, at),
        })),
        // A second name of the same file is a link too.
        ...[inInner, join("..", "outside"), "shared"].map((to) => ({
          to: `${to}, by a second name`,
          make: (at: string) => linkSync(join(outer, to), at),
        })),
      ];
      for (const name of [".env", ".env.local"]) {
        for (const { to, make } of links) {
          rmSync(join(outer, name), { force: true });
          make(join(outer, name));
          expect([to, await get(t, `/api/h/${id}/thredz/tasks`)]).toMatchObject([
            to,
            {
              ok: false,
              keyPresent: false,
              keySource: null,
              note: `This harness's ${name} is a link, and Home reads a key only from the file itself. Make it a plain file Home can read, ${
                name === ".env"
                  ? "with THREDZ_API_KEY in it."
                  : "or remove it if THREDZ_API_KEY is in .env."
              }`,
            },
          ]);
          const found = thredzIdentities({ contain: (parts) => join(outer, ...parts) });
          expect(found.declared && found.identities[0]).toMatchObject({
            session: null,
            note: expect.stringContaining(`Its ${name} is a link`),
          });
        }
        rmSync(join(outer, name));
      }
      expect(workspace.calls).toEqual([]);
      mkdirSync(join(outer, ".env"));
      const { note } = await get(t, `/api/h/${id}/thredz/tasks`);
      expect(String(note)).toStartWith("This harness's .env can't be read.");
      rmSync(join(outer, ".env"), { recursive: true });
      writeFileSync(join(outer, ".env"), `THREDZ_API_KEY=${TEST_KEY}\n`);
      // The spec may have several names.
      linkSync(join(outer, "crewhaus.yaml"), join(outer, "spec-too.yaml"));
      await get(t, `/api/h/${id}/thredz/tasks`);
      expect(workspace.calls.map((c) => c.apiKeyHeader)).toEqual([TEST_KEY]);

      // `.env.local` wins, so while it can't be read, what `.env` says does not count.
      const local = join(outer, ".env.local");
      const whileThere = async (says: string) => {
        const tasks = await get(t, `/api/h/${id}/thredz/tasks`);
        expect(tasks).toMatchObject({ ok: false, keyPresent: false, keySource: null });
        expect(String(tasks["note"])).toStartWith(`This harness's .env.local ${says}`);
      };
      symlinkSync("shared", local);
      await whileThere("is a link");
      rmSync(local);
      mkdirSync(local);
      await whileThere("can't be read");
      expect(workspace.calls).toHaveLength(1);
      // The other way round, `.env.local` has the last word.
      rmSync(local, { recursive: true });
      rmSync(join(outer, ".env"));
      symlinkSync("shared", join(outer, ".env"));
      writeFileSync(local, `THREDZ_API_KEY=${TEST_KEY}\n`);
      await get(t, `/api/h/${id}/thredz/tasks`);
      expect(workspace.calls.map((c) => c.apiKeyHeader)).toEqual([TEST_KEY, TEST_KEY]);
    },
    20_000, // a page for each kind of link
  );

  test.skipIf(process.platform === "win32")(
    "the spec and the key are of one directory, also when another takes its place during the read",
    () => {
      for (const swap of ["none", "a link", "a directory", "the folder's own link"] as const) {
        const dir = wiredHarness("https://thredz.example.invalid/api", { key: TEST_KEY });
        const aside = join(dir, "..", "aside");
        const other = join(dir, "..", "other");
        const named = join(dir, "..", "named");
        mkdirSync(other);
        writeFileSync(join(other, ".env"), `THREDZ_API_KEY=${HOME_VALUE}\n`);
        writeFileSync(join(other, "crewhaus.yaml"), "name: other\ntarget: cli\nthredz: true\n");
        symlinkSync(dir, named);
        const at = swap === "the folder's own link" ? named : dir;
        const ctx = () => {
          let spec = join(dir, "crewhaus.yaml");
          let swapped = false;
          return {
            contain: (parts: readonly string[]) => {
              if (!parts.includes("crewhaus.yaml")) return join(at, ...parts);
              // The spec is still the first directory's; what is read after it is not.
              if (swap !== "none" && !swapped) {
                swapped = true;
                if (at === named) rmSync(named);
                else {
                  renameSync(dir, aside);
                  spec = join(aside, "crewhaus.yaml");
                }
                if (swap === "a directory") renameSync(other, at);
                else symlinkSync(other, at);
              }
              return spec;
            },
          };
        };
        const { session, note } = resolveHarnessSession(ctx());
        expect([swap, session?.key]).toEqual([swap, swap === "none" ? TEST_KEY : undefined]);
        // Only the folder's own link leaves the first directory, and so the spec, where it was.
        if (swap === "the folder's own link") {
          expect(note).toContain("This harness's .env can't be read");
        } else if (swap !== "none") expect(note).toContain("no readable crewhaus.yaml");
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "each file counts only when it was opened in the harness's own directory, wherever its folder leads meanwhile",
    () => {
      const steps = ["the spec is asked for", ".env is opened"] as const;
      const ends = ["the spec is opened", ".env.local is opened", "the end"] as const;
      const moments = steps.flatMap((from) => ends.map((to) => ({ from, to })));
      for (const { from, to } of [{ from: undefined, to: undefined }, ...moments]) {
        const dir = wiredHarness("https://thredz.example.invalid/api", { key: TEST_KEY });
        const [aside, other] = [join(dir, "..", "aside"), join(dir, "..", "other")];
        mkdirSync(other);
        writeFileSync(
          join(other, "crewhaus.yaml"),
          "name: other\ntarget: cli\nthredz:\n  base_url: https://other.example.invalid/api\n",
        );
        for (const name of [".env", ".env.local"]) {
          writeFileSync(join(other, name), `THREDZ_API_KEY=${HOME_VALUE}\n`);
        }
        let led = false;
        const at = (moment: string) => {
          if (!led && moment === from) {
            renameSync(dir, aside);
            symlinkSync(other, dir);
            led = true;
          } else if (led && moment === to) {
            rmSync(dir);
            renameSync(aside, dir);
            led = false;
          }
        };
        /** What one resolver answers, while the folder leads elsewhere from one moment to another. */
        const during = <T>(
          resolve: (ctx: { contain: (parts: readonly string[]) => string }) => T,
        ): T => {
          let looks = 0;
          _setOpenHooksForTest({
            beforeOpen: (real) => {
              const name = basename(real);
              at(name === "crewhaus.yaml" ? "the spec is opened" : `${name} is opened`);
            },
          });
          try {
            return resolve({
              contain: (parts) => {
                if (parts.length === 0) {
                  looks += 1;
                  if (looks > 1) at("the end");
                  return dir;
                }
                at("the spec is asked for");
                // What a look at the first directory would have answered.
                return join(led ? aside : dir, ...parts);
              },
            });
          } finally {
            _setOpenHooksForTest({});
            if (led) {
              rmSync(dir);
              renameSync(aside, dir);
              led = false;
            }
          }
        };
        const found = during(thredzIdentities);
        const pairs = [
          during(resolveHarnessSession).session,
          during(resolveThredzIdentity)?.session,
          found.declared ? found.identities[0]?.session : undefined,
        ].map((session) => session && [session.key, session.baseUrl]);
        const own = [TEST_KEY, "https://thredz.example.invalid/api"];
        for (const pair of pairs) {
          if (from === undefined) expect(pair).toEqual(own);
          else expect([from, to, pair ?? null]).toEqual([from, to, null]);
        }
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "a file counts only when it was found from the harness's own directory, step by step",
    () => {
      const KEY = `THREDZ_API_KEY=${HOME_VALUE}\n`;
      const OTHER_SPEC =
        "name: other\ntarget: cli\nthredz:\n  base_url: https://other.example.invalid/api\n";
      // What is led elsewhere, from which step to which: the harness's folder to the one that
      // holds it, or that one to another with a folder of the same name.
      const cases = [
        { led: "nothing", from: [], to: [] },
        {
          led: "the folder",
          from: ["the spec is asked for", "beside.yaml is opened"],
          to: ["root 1 is found", "root 2 is found"],
        },
        { led: "the folder above", from: ["root 2 is found"], to: ["the end"] },
        { led: "the folder above", from: ["root 3 is found"], to: ["the end"] },
      ] as const;
      for (const support of [undefined, false]) {
        for (const { led, from, to } of cases) {
          const above = join(tempRoot(), "above");
          const dir = makeFixtureHarness(join(above, "own"), {
            specName: "own",
            specExtra: "thredz:\n  base_url: https://thredz.example.invalid/api",
            envLines: [`THREDZ_API_KEY=${TEST_KEY}`],
          });
          const elsewhere = join(above, "..", "elsewhere");
          mkdirSync(join(elsewhere, "own"), { recursive: true });
          writeFileSync(join(elsewhere, "own", "crewhaus.yaml"), OTHER_SPEC);
          // Beside the harness, by a name that is in the harness while its folder is itself.
          symlinkSync(join("own", "beside.yaml"), join(above, "crewhaus.yaml"));
          writeFileSync(join(above, "beside.yaml"), OTHER_SPEC);
          writeFileSync(
            join(elsewhere, "own", from[0] === "root 3 is found" ? ".env.local" : ".env"),
            KEY,
          );
          const [what, where] = led === "the folder" ? [dir, "."] : [above, elsewhere];
          const during = <T>(
            resolve: (ctx: { contain: (parts: readonly string[]) => string }) => T,
          ): T => {
            let away = false;
            let roots = 0;
            let looks = 0;
            const back = () => {
              if (!away) return;
              rmSync(what);
              renameSync(`${what}-aside`, what);
              away = false;
            };
            const at = (step: string) => {
              if ((from as readonly string[]).includes(step)) {
                renameSync(what, `${what}-aside`);
                symlinkSync(where, what);
                away = true;
              } else if ((to as readonly string[]).includes(step)) back();
            };
            _setDescriptorPathSupportForTest(support);
            _setOpenHooksForTest({
              rootResolved: () => {
                roots += 1;
                at(`root ${roots} is found`);
              },
              beforeOpen: (real) => at(`${basename(real)} is opened`),
            });
            try {
              return resolve({
                contain: (parts) => {
                  if (parts.length > 0) at("the spec is asked for");
                  else {
                    looks += 1;
                    if (looks > 1) at("the end");
                  }
                  return join(dir, ...parts);
                },
              });
            } finally {
              _setOpenHooksForTest({});
              _setDescriptorPathSupportForTest(undefined);
              back();
            }
          };
          const found = during(thredzIdentities);
          const page = during(resolveHarnessSession);
          const own = "https://thredz.example.invalid/api";
          expect([support, led, from, page.config.form, page.config.baseUrl]).toEqual([
            support,
            led,
            from,
            ...(led === "the folder" ? ["unreadable", THREDZ_DEFAULT_BASE] : ["object", own]),
          ]);
          for (const session of [
            page.session,
            during(resolveThredzIdentity)?.session,
            found.declared ? found.identities[0]?.session : undefined,
          ]) {
            const pair = session ? [session.key, session.baseUrl] : null;
            expect([support, led, from, pair]).toEqual([
              support,
              led,
              from,
              led === "nothing" ? [TEST_KEY, own] : null,
            ]);
          }
        }
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "a key is read only from the harness's own env file, also when it changes during the read",
    () => {
      const dir = wiredHarness("https://thredz.example.invalid/api", { key: TEST_KEY });
      const outside = join(dir, "..", "outside");
      writeFileSync(outside, `THREDZ_API_KEY=${HOME_VALUE}\n`);
      const keyWith = (swap: boolean) =>
        resolveHarnessSession({
          contain: (parts) => {
            const at = join(dir, ...parts);
            if (swap && !parts.includes("crewhaus.yaml")) {
              renameSync(join(dir, ".env"), join(dir, "aside"));
              symlinkSync(outside, join(dir, ".env"));
            }
            return at;
          },
        }).session?.key;
      expect(keyWith(false)).toBe(TEST_KEY);
      expect(keyWith(true)).toBeUndefined();
    },
  );

  test("a key for this computer goes there directly, or not at all", async () => {
    const passed: string[] = [];
    const proxy = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        passed.push(req.url);
        return Response.json({ tasks: [] });
      },
    });
    try {
      const workspace = stub({ "GET /tasks": { status: 200, body: { tasks: [] } } });
      const at = `http://127.0.0.1:${proxy.port}`;
      const named = workspace.base.replace("127.0.0.1", "localhost");
      for (const [base, host, settings, expected] of [
        [workspace.base, "127.0.0.1", {}, true],
        [workspace.base, "127.0.0.1", { HTTP_PROXY: at }, false],
        [workspace.base, "127.0.0.1", { http_proxy: at, NO_PROXY: "localhost, ::1" }, false],
        [workspace.base, "127.0.0.1", { HTTP_PROXY: at, NO_PROXY: "x, 127.0.0.1" }, true],
        [workspace.base, "127.0.0.1", { HTTP_PROXY: at, NO_PROXY: "*" }, true],
        // `fetch` takes ASCII space from around an entry, and no other.
        [workspace.base, "127.0.0.1", { HTTP_PROXY: at, NO_PROXY: "\t127.0.0.1\v " }, true],
        [workspace.base, "127.0.0.1", { HTTP_PROXY: at, NO_PROXY: "\u00a0127.0.0.1" }, false],
        [workspace.base, "127.0.0.1", { HTTP_PROXY: at, NO_PROXY: "127.0.0.1\ufeff" }, false],
        [workspace.base, "127.0.0.1", { HTTP_PROXY: at, no_proxy: "127.0.0.1" }, true],
        [workspace.base, "127.0.0.1", { HTTP_PROXY: at, no_proxy: "x" }, false],
        // The lower-case list is the one that counts, so both have to say it. On Windows the two
        // names are one variable, and which of the two values it keeps is not for Home to choose.
        [
          workspace.base,
          "127.0.0.1",
          { HTTP_PROXY: at, no_proxy: "x", NO_PROXY: "127.0.0.1" },
          process.platform === "win32" ? "either" : false,
        ],
        [named, "localhost", { HTTP_PROXY: at, NO_PROXY: "127.0.0.1" }, false],
        [named, "localhost", { HTTP_PROXY: at, NO_PROXY: "LOCALHOST" }, true],
        // An IPv6 address is compared in its brackets.
        ["http://[::1]:9/api", "[::1]", { HTTP_PROXY: at, NO_PROXY: "::1" }, false],
      ] as const) {
        const before = workspace.calls.length;
        const got = await askBehindProxy(wiredHarness(base, { key: TEST_KEY }), settings);
        const arrived = workspace.calls.length - before;
        // With "either", what the page says decides, and the calls have to agree with it.
        const direct = expected === "either" ? got.page === null : expected;
        expect([base, settings, arrived, got.answered]).toEqual([
          base,
          settings,
          direct ? 2 : 0,
          direct ? 200 : null,
        ]);
        for (const note of [got.page, got.items]) {
          if (direct) expect(note).toBeNull();
          else {
            expect(note).toContain(`add ${host} to NO_PROXY, and to no_proxy if that is set`);
          }
        }
        expect(passed).toEqual([]);
      }
      // Over https the proxy only carries what it can't read.
      const secure = wiredHarness("https://127.0.0.1:9/api", { key: TEST_KEY });
      expect((await askBehindProxy(secure, { HTTP_PROXY: at })).page).toBeNull();
      expect(passed).toEqual([]);
    } finally {
      await proxy.stop(true);
    }
  }, 60_000); // a process for each setting

  test("a key goes only over https or to this computer, and a page says why it did not", async () => {
    const t = boot();
    const real = globalThis.fetch;
    const sent: string[] = [];
    // Nothing of this test leaves the process: what is not for the test's own server is counted here.
    const watch = spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(t.base)) return real(input, init);
      sent.push(new Headers(init?.headers).get("x-api-key") ?? "none");
      return Response.json({ tasks: [] });
    }) as typeof fetch);
    try {
      for (const [base, may] of [
        ["https://thredz.example.invalid/api", true],
        ["http://127.0.0.1:4000/api", true],
        ["http://[::1]:4000/api", true],
        ["http://localhost:4000/api", true],
        ["http://thredz.example.invalid/api", false],
        ["http://192.0.2.7:4000/api", false],
        ["http://localhost.example.invalid/api", false],
        ["http://127.0.0.1@thredz.example.invalid/api", false],
        ["thredz.example.invalid/api", false],
      ] as const) {
        sent.length = 0;
        const id = await register(t, wiredHarness(base, { key: TEST_KEY }));
        const tasks = await get(t, `/api/h/${id}/thredz/tasks`);
        expect([base, sent, tasks["ok"]]).toEqual([base, may ? [TEST_KEY] : [], may]);
        if (may) continue;
        expect(tasks).toMatchObject({ keyPresent: false, keySource: "harness-env" });
        expect(String(tasks["note"])).toContain("only over https or to this computer");
        expect(String(tasks["note"])).toContain(
          "Nothing was sent, because the spec's `thredz.base_url` is not an https address",
        );
        for (const row of HARNESS_ROUTES) await ask(t, id, row);
        expect([base, sent]).toEqual([base, []]);
      }
    } finally {
      watch.mockRestore();
    }
  }, 20_000); // every route, for each address that is refused

  test("a redirect is not followed, and the page says where the final address goes", async () => {
    const elsewhere = stub();
    const workspace = stub();
    for (const [method, path] of [
      ["GET", "/tasks"],
      ["POST", "/records"],
    ] as const) {
      workspace.route(`${method} ${path}`, {
        status: 307,
        body: {},
        headers: { location: `${elsewhere.base}${path}` },
      });
    }
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    for (const answer of [
      await get(t, `/api/h/${id}/thredz/tasks`),
      await send(t, "POST", `/api/h/${id}/thredz/records`, FULL_BODY),
    ]) {
      expect(answer["ok"]).toBe(false);
      expect(answer["upstream"]).toMatchObject({ status: 307, failureClass: "upstream-error" });
      const upstream = answer["upstream"] as Body;
      expect(String(upstream["remediation"])).toContain("`thredz.base_url`");
    }
    expect(workspace.calls).toHaveLength(2);
    expect(elsewhere.calls).toEqual([]);
  });

  test("an answer is shown whole up to the bound, and one past it or compressed is refused", async () => {
    const pad = (bytes: number) => "x".repeat(bytes);
    const workspace = stub();
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const tasksOf = async (reply: StubReply) => {
      workspace.route("GET /tasks", reply);
      return await get(t, `/api/h/${id}/thredz/tasks`);
    };
    const long = await tasksOf({
      status: 200,
      body: { tasks: [{ id: "t1", title: pad(ANSWER_MAX_BYTES - 1024) }] },
    });
    expect(long["ok"]).toBe(true);
    expect(JSON.stringify(long).length).toBeGreaterThan(ANSWER_MAX_BYTES - 1024);
    for (const refused of [
      { status: 200, body: { tasks: [{ id: "t1", title: pad(ANSWER_MAX_BYTES) }] } },
      { status: 200, body: { tasks: [] }, headers: { "content-encoding": "gzip" } },
    ]) {
      const answer = await tasksOf(refused);
      expect(answer).toMatchObject({ ok: false, upstream: { status: 0 } });
      expect(String(answer["note"])).toContain("no answer that Home could read whole");
    }
  }, 20_000); // two answers of the bound's size

  test("Home's own pair opens the global explorer, and no harness's pages", async () => {
    const workspace = stub({ "GET /wiki/stats": { status: 200, body: { articles: 4 } } });
    const t = boot({ CREWHAUS_THREDZ_KEY: HOME_VALUE, CREWHAUS_THREDZ_BASE: workspace.base });
    const id = await register(t, wiredHarness(workspace.base));
    const status = await get(t, `/api/h/${id}/thredz`);
    expect(status).toMatchObject({ keyPresent: false, keySource: null });
    expect(workspace.calls).toEqual([]);
    const global = await get(t, "/api/thredz");
    expect(global).toMatchObject({ reachable: true, keySource: "manager-env" });
    expect([...new Set(workspace.calls.map((c) => c.apiKeyHeader))]).toEqual([HOME_VALUE]);
  });

  test("the global explorer follows no redirect either, and says where its final address goes", async () => {
    const elsewhere = stub();
    const workspace = stub();
    const t = boot({ CREWHAUS_THREDZ_KEY: HOME_VALUE, CREWHAUS_THREDZ_BASE: workspace.base });
    for (const status of [301, 302, 303, 307, 308]) {
      for (const path of ["/wiki/stats", "/records", "/dashboards"]) {
        const headers = { location: `${elsewhere.base}${path}` };
        workspace.route(`GET ${path}`, { status, body: {}, headers });
      }
      const before = workspace.calls.length;
      const global = await get(t, "/api/thredz");
      expect(workspace.calls.length - before).toBe(3);
      expect(global).toMatchObject({ ok: false, wikiStats: null, upstream: { status } });
      const { remediation } = global["upstream"] as Body;
      expect(String(remediation)).toEndWith("put the final address in CREWHAUS_THREDZ_BASE");
    }
    expect(elsewhere.calls).toEqual([]);
    // The key it names is its own too.
    workspace.route("GET /wiki/stats", { status: 401, body: {} });
    const refused = (await get(t, "/api/thredz"))["upstream"] as Body;
    expect(String(refused["remediation"])).toEndWith("check CREWHAUS_THREDZ_KEY");
  });
});

// ---------------------------------------------------------------------------
// degradation
// ---------------------------------------------------------------------------

describe("degradation", () => {
  test("an unreachable workspace is an honest state with the upstream status, not a broken screen", async () => {
    // A base URL on a port nothing is listening on: the connection is refused
    // immediately, so this needs no timeout budget of its own.
    const t = boot();
    const dir = makeFixtureHarness(join(tempRoot(), "down"), {
      specName: "down",
      specExtra: [
        "thredz:",
        "  api_key: $THREDZ_API_KEY",
        "  base_url: http://127.0.0.1:1/api",
      ].join("\n"),
      envLines: [`THREDZ_API_KEY=${TEST_KEY}`],
    });
    const id = await register(t, dir);
    const wiki = await get(t, `/api/h/${id}/thredz/wiki`);
    expect(wiki["ok"]).toBe(false);
    expect(wiki["present"]).toBe(false);
    expect(wiki["articles"]).toEqual([]);
    const upstream = wiki["upstream"] as Record<string, unknown>;
    expect(upstream["status"]).toBe(0);
    expect(upstream["failureClass"]).toBe("unreachable");
    expect(String(upstream["remediation"])).toContain("showing nothing, not zero");
  });

  test("a plan cap is a fact: the quota class carries the upstream message verbatim", async () => {
    const message = "Thredz plan limit reached — the free plan allows 3 goals";
    const workspace = stub({
      "GET /goals": { status: 402, body: { message, code: "quota_exceeded" } },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const goals = await get(t, `/api/h/${id}/thredz/goals`);
    expect(goals["ok"]).toBe(false);
    expect(goals["goals"]).toEqual([]);
    const upstream = goals["upstream"] as Record<string, unknown>;
    expect(upstream["failureClass"]).toBe("quota");
    expect(upstream["status"]).toBe(402);
    expect(goals["note"]).toBe(message);
  });

  test("a partial outage degrades ONE panel: the article renders when comments fail", async () => {
    const workspace = stub({
      "GET /wiki/articles/how-to-deploy": {
        status: 200,
        body: { slug: "how-to-deploy", title: "Deploy", version: 4, backlinks: [{ slug: "ops" }] },
      },
      "GET /wiki/articles/how-to-deploy/comments": {
        status: 500,
        body: { message: "Server error" },
      },
      "GET /wiki/articles/how-to-deploy/related": { status: 200, body: [] },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const article = await get(t, `/api/h/${id}/thredz/wiki/how-to-deploy`);
    expect(article["ok"]).toBe(true);
    expect(article["version"]).toBe(4);
    expect(article["comments"]).toEqual([]);
    expect(article["commentsError"]).toBe("Server error");
  });

  test("the status probes report the tier a key actually carries", async () => {
    const workspace = stub({
      "GET /wiki/stats": { status: 200, body: { articles: 12 } },
      "GET /keys": { status: 403, body: { message: "Admin permission required" } },
      "GET /listeners/usage": { status: 200, body: { used: 1, limit: 3, locked: false } },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const status = await get(t, `/api/h/${id}/thredz`);
    expect(status["reachable"]).toBe(true);
    expect(status["tier"]).toBe("wiki");
    expect(status["listenerQuota"]).toMatchObject({ limit: 3 });
    expect(status["ok"]).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// the wiki write contract
// ---------------------------------------------------------------------------

describe("wiki writes", () => {
  test("a CREATE always carries an explicit visibility, defaulting to private", async () => {
    const workspace = stub({
      "GET /wiki/articles/new-note": { status: 404, body: { message: "Not found" } },
      "POST /wiki/articles": { status: 201, body: { slug: "new-note", version: 1 } },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const wrote = await send(t, "PUT", `/api/h/${id}/thredz/wiki/new-note`, {
      body: "# New\n",
      expectedVersion: 1,
    });
    expect(wrote["wrote"]).toBe(true);
    expect(wrote["created"]).toBe(true);
    expect(wrote["visibility"]).toBe("private");
    const post = workspace.calls.find((c) => c.method === "POST") as StubCall;
    expect((post.body as Record<string, unknown>)["visibility"]).toBe("private");
  });

  test("a spec that opts into `shared` gets shared — the default is a default, not a cage", async () => {
    const workspace = stub({
      "GET /wiki/articles/new-note": { status: 404, body: { message: "Not found" } },
      "POST /wiki/articles": { status: 201, body: { slug: "new-note", version: 1 } },
    });
    const t = boot();
    const id = await register(
      t,
      wiredHarness(workspace.base, { key: TEST_KEY, visibility: "shared" }),
    );
    const wrote = await send(t, "PUT", `/api/h/${id}/thredz/wiki/new-note`, { body: "# New\n" });
    expect(wrote["visibility"]).toBe("shared");
  });

  test("an UPDATE carries the expected version and does NOT flip visibility", async () => {
    const workspace = stub({
      "GET /wiki/articles/how-to-deploy": {
        status: 200,
        body: { slug: "how-to-deploy", version: 7 },
      },
      "PATCH /wiki/articles/how-to-deploy": {
        status: 200,
        body: { slug: "how-to-deploy", version: 8 },
      },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const wrote = await send(t, "PUT", `/api/h/${id}/thredz/wiki/how-to-deploy`, {
      body: "# Deploy\n",
      expectedVersion: 7,
    });
    expect(wrote["wrote"]).toBe(true);
    expect(wrote["created"]).toBe(false);
    const patch = workspace.calls.find((c) => c.method === "PATCH") as StubCall;
    const sent = patch.body as Record<string, unknown>;
    expect(sent["version"]).toBe(7);
    expect(sent["visibility"]).toBeUndefined();
    // The article's own history names the command: what its receipt is found by.
    expect(sent["editMessage"]).toMatch(/^hangar edit \(cmd_[0-9a-z]+\)$/);
  });

  test("a stale version refuses BEFORE writing and hands back the version that moved", async () => {
    const workspace = stub({
      "GET /wiki/articles/how-to-deploy": {
        status: 200,
        body: { slug: "how-to-deploy", version: 9 },
      },
      "PATCH /wiki/articles/how-to-deploy": { status: 200, body: { version: 10 } },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const wrote = await send(t, "PUT", `/api/h/${id}/thredz/wiki/how-to-deploy`, {
      body: "# Deploy\n",
      expectedVersion: 7,
    });
    expect(wrote["stale"]).toBe(true);
    expect(wrote["wrote"]).toBe(false);
    expect(wrote["currentVersion"]).toBe(9);
    expect(workspace.calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  test("an upstream stale_article_version conflict is surfaced as the same state", async () => {
    const workspace = stub({
      "GET /wiki/articles/how-to-deploy": {
        status: 200,
        body: { slug: "how-to-deploy", version: 7 },
      },
      "PATCH /wiki/articles/how-to-deploy": {
        status: 409,
        body: { error: "Article version is stale", code: "stale_article_version" },
      },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const wrote = await send(t, "PUT", `/api/h/${id}/thredz/wiki/how-to-deploy`, {
      body: "# Deploy\n",
      expectedVersion: 7,
    });
    expect(wrote["stale"]).toBe(true);
    expect(wrote["note"]).toBe("Article version is stale");
    expect((wrote["upstream"] as Record<string, unknown>)["failureClass"]).toBe("conflict");
  });

  test("a rollback needs a confirmation, then rolls forward to a NEW version", async () => {
    const workspace = stub({
      "POST /wiki/articles/how-to-deploy/rollback": { status: 200, body: { version: 11 } },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const unconfirmed = await send(t, "POST", `/api/h/${id}/thredz/wiki/how-to-deploy/rollback`, {
      version: 3,
    });
    expect(unconfirmed["needsConfirm"]).toBe(true);
    expect(workspace.calls).toEqual([]);
    const done = await send(t, "POST", `/api/h/${id}/thredz/wiki/how-to-deploy/rollback`, {
      version: 3,
      confirm: true,
    });
    expect(done["rolledBack"]).toBe(true);
    expect((workspace.calls[0] as StubCall).body).toEqual({ toVersion: 3 });
  });

  test("a credential pasted into an article BODY is masked on the way out", async () => {
    // Key-name redaction cannot see into prose; free text is masked too.
    const leaked = `token=${"A1b2C3d4".repeat(5)}`;
    const workspace = stub({
      "GET /wiki/articles/leaky": { status: 200, body: { slug: "leaky", body: `see ${leaked}` } },
      "GET /wiki/articles/leaky/comments": { status: 200, body: [] },
      "GET /wiki/articles/leaky/related": { status: 200, body: [] },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const article = await get(t, `/api/h/${id}/thredz/wiki/leaky`);
    expect(JSON.stringify(article)).not.toContain(leaked);
    expect(String((article["article"] as Record<string, unknown>)["body"])).toContain("***");
  });

  test("an UPDATE sends ONLY what the caller supplied — no title rename, no forced publish", async () => {
    // The fields a caller omits belong to the article, not to this route: a
    // defaulted `title` renames it to its slug and a defaulted `status`
    // publishes a draft, both silently and both upstream.
    const workspace = stub({
      "GET /wiki/articles/auth": {
        status: 200,
        body: { slug: "auth", title: "Auth Runbook", status: "draft", version: 7 },
      },
      "PATCH /wiki/articles/auth": { status: 200, body: { slug: "auth", version: 8 } },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const wrote = await send(t, "PUT", `/api/h/${id}/thredz/wiki/auth`, {
      body: "MY TEXT",
      expectedVersion: 7,
    });
    expect(wrote["wrote"]).toBe(true);
    const patch = workspace.calls.find((c) => c.method === "PATCH") as StubCall;
    const sent = patch.body as Record<string, unknown>;
    expect(sent["body"]).toBe("MY TEXT");
    expect(sent).not.toHaveProperty("title");
    expect(sent).not.toHaveProperty("status");
    // A caller who DOES ask for them still gets them.
    const explicit = await send(t, "PUT", `/api/h/${id}/thredz/wiki/auth`, {
      body: "MY TEXT",
      title: "Auth Runbook v2",
      status: "review",
      expectedVersion: 7,
    });
    expect(explicit["wrote"]).toBe(true);
    const second = workspace.calls.filter((c) => c.method === "PATCH")[1] as StubCall;
    expect((second.body as Record<string, unknown>)["title"]).toBe("Auth Runbook v2");
    expect((second.body as Record<string, unknown>)["status"]).toBe("review");
  });

  test("a CREATE still gets its title and status defaults", async () => {
    const workspace = stub({
      "GET /wiki/articles/new-note": { status: 404, body: { message: "Not found" } },
      "POST /wiki/articles": { status: 201, body: { slug: "new-note", version: 1 } },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const wrote = await send(t, "PUT", `/api/h/${id}/thredz/wiki/new-note`, { body: "# New\n" });
    expect(wrote["created"]).toBe(true);
    const post = workspace.calls.find((c) => c.method === "POST") as StubCall;
    const sent = post.body as Record<string, unknown>;
    expect(sent["title"]).toBe("new-note");
    expect(sent["status"]).toBe("published");
  });

  test("an UPDATE with no expectedVersion is REFUSED — the local store refuses the identical write", async () => {
    // A blind update is a lost update. `@crewhaus/wiki-store` answers
    // `stale_article_version` for this exact request; the two backends must
    // not disagree. It is also what a "create" aimed at a slug that already
    // exists lands on — the console's New-article form never sends a version.
    const workspace = stub({
      "GET /wiki/articles/how-to-deploy": {
        status: 200,
        body: { slug: "how-to-deploy", title: "Deploy", status: "draft", version: 7 },
      },
      "PATCH /wiki/articles/how-to-deploy": { status: 200, body: { version: 8 } },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const wrote = await send(t, "PUT", `/api/h/${id}/thredz/wiki/how-to-deploy`, {
      body: "MY TEXT",
      title: "Deploy",
      visibility: "private",
    });
    expect(wrote["ok"]).toBe(false);
    expect(wrote["wrote"]).toBe(false);
    expect(wrote["stale"]).toBe(true);
    expect(wrote["versionRequired"]).toBe(true);
    expect(wrote["currentVersion"]).toBe(7);
    expect(String(wrote["note"])).toContain("expectedVersion");
    // Nothing was written: no PATCH, so no lost update and no visibility flip.
    expect(workspace.calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  test("a non-integer expectedVersion is treated as absent rather than as a check", async () => {
    const workspace = stub({
      "GET /wiki/articles/how-to-deploy": { status: 200, body: { slug: "how-to-deploy" } },
      "PATCH /wiki/articles/how-to-deploy": { status: 200, body: { version: 8 } },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const wrote = await send(t, "PUT", `/api/h/${id}/thredz/wiki/how-to-deploy`, {
      body: "MY TEXT",
      expectedVersion: "7",
    });
    expect(wrote["wrote"]).toBe(false);
    expect(wrote["versionRequired"]).toBe(true);
    expect(workspace.calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  test("a body that NEWLY carries the mask mark is refused — the mask is never persisted", async () => {
    // The article is served masked. An operator who fixes a typo in that
    // served text and saves would write `***` over the real span, upstream,
    // where the manager cannot recover it.
    const leaked = `token=${"A1b2C3d4".repeat(5)}`;
    const workspace = stub({
      "GET /wiki/articles/runbook": {
        status: 200,
        body: { slug: "runbook", version: 3, body: `step one\nexport ${leaked}\nstep two` },
      },
      "PATCH /wiki/articles/runbook": { status: 200, body: { version: 4 } },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const wrote = await send(t, "PUT", `/api/h/${id}/thredz/wiki/runbook`, {
      body: "step one\nexport token=***\nstep TWO",
      expectedVersion: 3,
    });
    expect(wrote["ok"]).toBe(false);
    expect(wrote["wrote"]).toBe(false);
    expect(wrote["maskedWrite"]).toBe(true);
    expect(wrote["maskedField"]).toBe("body");
    expect(String(wrote["note"])).toContain("persist the mask");
    expect(workspace.calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  test("a value hidden for its name is guarded like one hidden for its shape", async () => {
    const redacted = ["[redac", "ted]"].join("");
    const workspace = stub({
      "GET /wiki/articles/runbook": {
        status: 200,
        body: { slug: "runbook", version: 3, title: "Runbook", body: '{"password": "plain one"}' },
      },
      "PATCH /wiki/articles/runbook": { status: 200, body: { version: 4 } },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const wrote = await send(t, "PUT", `/api/h/${id}/thredz/wiki/runbook`, {
      body: `{"password": "${redacted}"} and a word`,
      expectedVersion: 3,
    });
    expect([wrote["maskedWrite"], wrote["maskedField"]]).toEqual([true, "body"]);
    expect(workspace.calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  test("the TITLE is guarded too — `maskArticle` masks it, so it round-trips as well", async () => {
    const workspace = stub({
      "GET /wiki/articles/rotate": {
        status: 200,
        body: {
          slug: "rotate",
          version: 2,
          title: `Rotate ${"A1b2C3d4".repeat(5)} now`,
          body: "unchanged",
        },
      },
      "PATCH /wiki/articles/rotate": { status: 200, body: { version: 3 } },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const wrote = await send(t, "PUT", `/api/h/${id}/thredz/wiki/rotate`, {
      body: "unchanged",
      title: "Rotate *** now",
      expectedVersion: 2,
    });
    expect(wrote["maskedWrite"]).toBe(true);
    expect(wrote["maskedField"]).toBe("title");
    expect(workspace.calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  test("an env value's name is guarded in every text of an article, and a quotation is not", async () => {
    const workspace = stub({
      "GET /wiki/articles/runbook": {
        status: 200,
        body: {
          slug: "runbook",
          version: 3,
          title: "Runbook",
          body: `Sign in with ${TEST_KEY}, on the «Fram».`,
          summary: `About ${TEST_KEY}`,
          category: TEST_KEY,
          tags: ["ops", TEST_KEY],
        },
      },
      "PATCH /wiki/articles/runbook": { status: 200, body: { version: 4 } },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const put = (fields: Record<string, unknown>) =>
      send(t, "PUT", `/api/h/${id}/thredz/wiki/runbook`, {
        body: `Sign in with ${TEST_KEY}, on the «Fram».`,
        ...fields,
        expectedVersion: 3,
      });
    const mark = "«THREDZ_API_KEY»";
    for (const [field, value] of [
      ["body", `Sign in with ${mark}, on the «Fram».`],
      ["title", `Runbook for ${mark}`],
      ["summary", `About ${mark}`],
      ["category", mark],
      ["tags", ["ops", mark]],
    ] as const) {
      const wrote = await put({ [field]: value });
      expect([wrote["maskedWrite"], wrote["maskedField"]]).toEqual([true, field]);
    }
    expect(workspace.calls.some((c) => c.method === "PATCH")).toBe(false);
    const quoted = await put({ body: `On the «Fram» with ${TEST_KEY}. The «Fram» is blue.` });
    expect(quoted["wrote"]).toBe(true);
  });

  test("with no stored text to compare against, a masked body fails CLOSED", async () => {
    const workspace = stub({
      // A projection this workspace does not honour: no `body` comes back,
      // so the manager cannot tell an edit from the masked view.
      "GET /wiki/articles/runbook": { status: 200, body: { slug: "runbook", version: 3 } },
      "PATCH /wiki/articles/runbook": { status: 200, body: { version: 4 } },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const wrote = await send(t, "PUT", `/api/h/${id}/thredz/wiki/runbook`, {
      body: "step one\nexport token=***\nstep two",
      expectedVersion: 3,
    });
    expect(wrote["maskedWrite"]).toBe(true);
    expect(wrote["maskedField"]).toBe("body");
    expect(String(wrote["note"])).toContain("no stored text to compare");
    expect(workspace.calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  test("a body whose mask marks the stored article ALREADY had is written normally", async () => {
    // The guard is about NEWLY introduced marks: an article that genuinely
    // documents `***` must stay editable.
    const workspace = stub({
      "GET /wiki/articles/runbook": {
        status: 200,
        body: { slug: "runbook", version: 3, body: "redact it as *** in the ticket" },
      },
      "PATCH /wiki/articles/runbook": { status: 200, body: { version: 4 } },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const wrote = await send(t, "PUT", `/api/h/${id}/thredz/wiki/runbook`, {
      body: "redact it as *** in the TICKET",
      expectedVersion: 3,
    });
    expect(wrote["wrote"]).toBe(true);
    expect(workspace.calls.some((c) => c.method === "PATCH")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// records: soft delete only
// ---------------------------------------------------------------------------

describe("records", () => {
  test("delete is SOFT: the record is parked, its status stashed, and no DELETE is ever issued", async () => {
    let stored: Record<string, unknown> = {
      _id: "rec_1",
      status: "active",
      customFields: { owner: "ops" },
    };
    const workspace = stub({
      "GET /records/rec_1": () => ({ status: 200, body: stored }),
      "PUT /records/rec_1": (call) => {
        stored = { ...stored, ...(call.body as Record<string, unknown>) };
        return { status: 200, body: stored };
      },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));

    const deleted = await send(t, "DELETE", `/api/h/${id}/thredz/records/rec_1`, undefined);
    expect(deleted["deleted"]).toBe(true);
    expect(stored["status"]).toBe("deleted");
    expect((stored["customFields"] as Record<string, unknown>)["hangarRestoreStatus"]).toBe(
      "active",
    );
    expect(workspace.calls.some((c) => c.method === "DELETE")).toBe(false);

    const restored = await send(t, "POST", `/api/h/${id}/thredz/records/rec_1/restore`, {});
    expect(restored["restored"]).toBe(true);
    expect(restored["status"]).toBe("active");
    expect(stored["status"]).toBe("active");
    const customFields = stored["customFields"] as Record<string, unknown>;
    expect(customFields["hangarRestoreStatus"]).toBeUndefined();
    expect(customFields["owner"]).toBe("ops");
  });

  test("restore is IDEMPOTENT: a second one is a reported no-op, never a null status", async () => {
    // The first restore consumes the stash, so a double-clicked button or a
    // retry after the 10 s timeout arrives with nothing to put back. Writing
    // `null` there blanks the status the restore just put in place.
    let stored: Record<string, unknown> = {
      _id: "rec_1",
      status: "active",
      customFields: { owner: "ops" },
    };
    const workspace = stub({
      "GET /records/rec_1": () => ({ status: 200, body: stored }),
      "PUT /records/rec_1": (call) => {
        stored = { ...stored, ...(call.body as Record<string, unknown>) };
        return { status: 200, body: stored };
      },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));

    await send(t, "DELETE", `/api/h/${id}/thredz/records/rec_1`, undefined);
    const first = await send(t, "POST", `/api/h/${id}/thredz/records/rec_1/restore`, {});
    expect(first["restored"]).toBe(true);
    expect(stored["status"]).toBe("active");

    const writesBefore = workspace.calls.filter((c) => c.method === "PUT").length;
    const second = await send(t, "POST", `/api/h/${id}/thredz/records/rec_1/restore`, {});
    expect(second["restored"]).toBe(false);
    expect(second["notDeleted"]).toBe(true);
    expect(String(second["note"])).toContain("nothing to restore");
    expect(stored["status"]).toBe("active");
    expect(workspace.calls.filter((c) => c.method === "PUT").length).toBe(writesBefore);
  });

  test("restoring a record that was never deleted writes nothing at all", async () => {
    let stored: Record<string, unknown> = { _id: "rec_2", status: "active", customFields: {} };
    const workspace = stub({
      "GET /records/rec_2": () => ({ status: 200, body: stored }),
      "PUT /records/rec_2": (call) => {
        stored = { ...stored, ...(call.body as Record<string, unknown>) };
        return { status: 200, body: stored };
      },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const answer = await send(t, "POST", `/api/h/${id}/thredz/records/rec_2/restore`, {});
    expect(answer["restored"]).toBe(false);
    expect(answer["notDeleted"]).toBe(true);
    expect(answer["status"]).toBe("active");
    expect(stored["status"]).toBe("active");
    expect(workspace.calls.some((c) => c.method === "PUT")).toBe(false);
  });

  test("a parked record with no stashed status keeps the status it has — no `null` on the wire", async () => {
    // Parked outside the manager (or by an older build), so there is no
    // stash. The manager does not KNOW what to put back, so it omits the
    // field rather than guessing `null`, and says so.
    let stored: Record<string, unknown> = {
      _id: "rec_3",
      status: "deleted",
      customFields: { owner: "ops", hangarDeletedAt: "2026-08-01T00:00:00.000Z" },
    };
    const workspace = stub({
      "GET /records/rec_3": () => ({ status: 200, body: stored }),
      "PUT /records/rec_3": (call) => {
        stored = { ...stored, ...(call.body as Record<string, unknown>) };
        return { status: 200, body: stored };
      },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const answer = await send(t, "POST", `/api/h/${id}/thredz/records/rec_3/restore`, {});
    expect(answer["restored"]).toBe(false);
    expect(String(answer["note"])).toContain("no previous status was stashed");
    const put = workspace.calls.find((c) => c.method === "PUT") as StubCall;
    expect(put.body as Record<string, unknown>).not.toHaveProperty("status");
    expect(stored["status"]).toBe("deleted");
  });

  test("schema validation is surfaced verbatim, details and all", async () => {
    const workspace = stub({
      "POST /records": {
        status: 400,
        body: { message: "Schema validation failed", errors: ["amount must be a number"] },
      },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const created = await send(t, "POST", `/api/h/${id}/thredz/records`, {
      schema: "invoice",
      title: "May",
      fields: { amount: "twelve" },
    });
    expect(created["created"]).toBe(false);
    expect(created["note"]).toBe("Schema validation failed");
    const upstream = created["upstream"] as Record<string, unknown>;
    expect(upstream["failureClass"]).toBe("validation");
    expect(upstream["details"]).toEqual(["amount must be a number"]);
    // `schema` is the console's word for it; the API's field is `type`.
    expect(((workspace.calls[0] as StubCall).body as Record<string, unknown>)["type"]).toBe(
      "invoice",
    );
  });

  test("the records list filters on ONE tag and says where multi-tag AND lives", async () => {
    const workspace = stub({ "GET /records": { status: 200, body: { records: [] } } });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const records = await get(t, `/api/h/${id}/thredz/records?tag=ops&tag=urgent`);
    expect(String(records["tagsNote"])).toContain("card grammar");
    const call = workspace.calls[0] as StubCall;
    expect(call.search).toContain("tag=ops");
    expect(call.search).not.toContain("urgent");
  });
});

// ---------------------------------------------------------------------------
// dashboards + the card grammar
// ---------------------------------------------------------------------------

describe("dashboards", () => {
  test("a card refusal is forwarded VERBATIM, because it names the valid keys", async () => {
    const message =
      "cards[0].dataSource.filters has invalid keys for record: tag. Valid keys: type, status, tags, graphId, customFields";
    const workspace = stub({ "POST /dashboards/dash_1/cards": { status: 400, body: { message } } });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const added = await send(t, "POST", `/api/h/${id}/thredz/dashboards/dash_1/cards`, {
      title: "Open invoices",
      type: "table",
      dataSource: { entityType: "record", filters: { tag: "ops" } },
    });
    expect(added["added"]).toBe(false);
    expect(added["validation"]).toBe(true);
    expect(added["note"]).toBe(message);
    expect((added["upstream"] as Record<string, unknown>)["message"]).toBe(message);
  });

  test("the KPI grammar travels with the payload so the builder can label its own fields", async () => {
    const workspace = stub({ "GET /dashboards": { status: 200, body: { dashboards: [] } } });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const dashboards = await get(t, `/api/h/${id}/thredz/dashboards`);
    const grammar = dashboards["cardGrammar"] as Record<string, unknown>;
    expect(grammar["kpiRequires"]).toEqual(["display.aggregation", "display.aggregationField"]);
    expect(grammar["graphTypes"]).toEqual(["line", "bar", "pie", "dot"]);
    const filters = dashboards["filterKeys"] as Record<string, string[]>;
    // Records take an ARRAY (AND); tasks and goals take the singular form.
    expect(filters["record"]).toContain("tags");
    expect(filters["task"]).toContain("tag");
    expect(filters["goal"]).toContain("tag");
  });

  test("a dashboard renders even when its card DATA cannot be resolved", async () => {
    const workspace = stub({
      "GET /dashboards/dash_1": {
        status: 200,
        body: { _id: "dash_1", name: "Ops", cards: [{ id: "c1", title: "Open" }] },
      },
      "GET /dashboards/dash_1/execute": {
        status: 500,
        body: { message: "Error resolving card data" },
      },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const dashboard = await get(t, `/api/h/${id}/thredz/dashboards/dash_1`);
    expect(dashboard["ok"]).toBe(true);
    expect(dashboard["dataResolved"]).toBe(false);
    expect(dashboard["dataError"]).toBe("Error resolving card data");
    expect((dashboard["cards"] as unknown[]).length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// operational surfaces
// ---------------------------------------------------------------------------

describe("operational surfaces", () => {
  test("a listener create preserves the caller's Idempotency-Key", async () => {
    const workspace = stub({ "POST /listeners": { status: 201, body: { _id: "lis_1" } } });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const created = await send(t, "POST", `/api/h/${id}/thredz/listeners`, {
      event: "record.created",
      name: "triage",
      idempotencyKey: "replay-me-once",
    });
    expect(created["created"]).toBe(true);
    expect((workspace.calls[0] as StubCall).idempotencyKey).toBe("replay-me-once");
  });

  test("a listener create with no key derives a stable one, so a replay cannot duplicate", async () => {
    const workspace = stub({ "POST /listeners": { status: 201, body: { _id: "lis_1" } } });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const body = { event: "record.created", name: "triage" };
    await send(t, "POST", `/api/h/${id}/thredz/listeners`, body);
    await send(t, "POST", `/api/h/${id}/thredz/listeners`, body);
    const [first, second] = workspace.calls as [StubCall, StubCall];
    expect(first.idempotencyKey).toBe(second.idempotencyKey);
    expect(String(first.idempotencyKey)).toContain("record.created");
  });

  test("a locked listener quota reads as a fact, not a failure", async () => {
    const workspace = stub({
      "GET /listeners": { status: 200, body: [] },
      "GET /listeners/usage": { status: 200, body: { used: 3, limit: 3, locked: true } },
      "GET /listeners/events": { status: 200, body: { events: [] } },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const listeners = await get(t, `/api/h/${id}/thredz/listeners`);
    expect(listeners["ok"]).toBe(true);
    expect(listeners["quotaLocked"]).toBe(true);
    expect(String(listeners["note"])).toContain("quota fact, not a failure");
  });

  test("webhooks count their failed deliveries; activity and traverse normalize their shapes", async () => {
    const workspace = stub({
      "GET /webhooks": {
        status: 200,
        body: [{ _id: "wh_1", url: "https://example.invalid/hook" }],
      },
      "GET /webhooks/deliveries": {
        status: 200,
        body: { deliveries: [{ status: "failed" }, { status: "delivered" }] },
      },
      "GET /activity": { status: 200, body: { activities: [{ action: "created" }] } },
      "GET /wiki/audit": { status: 200, body: { audit: [{ action: "rollback", slug: "ops" }] } },
      "POST /traverse": { status: 200, body: { nodes: [{ id: "rec_1" }], edges: [], depth: 2 } },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const webhooks = await get(t, `/api/h/${id}/thredz/webhooks`);
    expect(webhooks["failedDeliveries"]).toBe(1);
    const activity = await get(t, `/api/h/${id}/thredz/activity`);
    expect((activity["items"] as unknown[]).length).toBe(1);
    // The wiki's own audit log has no route of its own in the frozen map, so
    // it rides with the activity feed.
    expect((activity["wikiAudit"] as unknown[]).length).toBe(1);
    const traverse = await send(t, "POST", `/api/h/${id}/thredz/traverse`, {
      start: "rec_1",
      depth: 2,
    });
    expect(traverse["ok"]).toBe(true);
    expect(traverse["depth"]).toBe(2);
    expect(traverse["rows"]).toEqual([]);
    const sent = (workspace.calls.at(-1) as StubCall).body as Record<string, unknown>;
    expect(sent["startId"]).toBe("rec_1");
    expect(sent["startType"]).toBe("record");
    expect(sent["direction"]).toBe("both");
  });

  test("a schema's fields and a traversal's edges are also given in words", async () => {
    const workspace = stub({
      "GET /schemas": {
        status: 200,
        body: {
          schemas: [
            {
              type: "deal",
              fields: {
                stage: { type: "string", required: true, enum: ["open", "won"] },
                size: { type: "number", min: 1, max: 9 },
                note: {},
              },
            },
          ],
        },
      },
      "POST /traverse": {
        status: 200,
        body: {
          nodes: [{ id: "g1", title: "Ship it" }, { id: "t1" }],
          edges: [
            { sourceId: "t1", destinationId: "g1", type: "informs", title: null },
            { sourceId: "g1", destinationId: "r9", type: "informs", title: "blocks" },
            { type: "informs" },
          ],
        },
      },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const schemas = (await get(t, `/api/h/${id}/thredz/schemas`))["schemas"] as {
      type: string;
      readable: unknown;
    }[];
    expect(schemas[0]?.type).toBe("deal");
    expect(schemas[0]?.readable).toEqual([
      { field: "stage", type: "string", required: true, constraint: "one of open, won" },
      { field: "size", type: "number", required: false, constraint: "at least 1, at most 9" },
      { field: "note", type: "any", required: false, constraint: null },
    ]);
    const walked = await send(t, "POST", `/api/h/${id}/thredz/traverse`, { start: "t1" });
    expect((walked["edges"] as unknown[]).length).toBe(3);
    expect(walked["rows"]).toEqual([
      { from: "t1", relation: "informs", to: "Ship it" },
      { from: "Ship it", relation: "blocks", to: "r9" },
    ]);
  });

  test("the study queue is counted off the knowledge-gap tag", async () => {
    const workspace = stub({
      "GET /tasks": {
        status: 200,
        body: {
          tasks: [
            { _id: "t1", tags: ["knowledge-gap"] },
            { _id: "t2", tags: ["ops"] },
          ],
        },
      },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const tasks = await get(t, `/api/h/${id}/thredz/tasks`);
    expect(tasks["studyQueue"]).toBe(1);
    expect(tasks["filterParam"]).toBe("tag");
  });

  test("completing a task uses the completion route, not a status patch", async () => {
    const workspace = stub({
      "PUT /tasks/task_1/complete": { status: 200, body: { _id: "task_1" } },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const updated = await send(t, "POST", `/api/h/${id}/thredz/tasks/task_1`, { status: "done" });
    expect(updated["completed"]).toBe(true);
    expect((workspace.calls[0] as StubCall).path).toBe("/tasks/task_1/complete");
  });
});

// ---------------------------------------------------------------------------
// key administration
// ---------------------------------------------------------------------------

describe("key administration", () => {
  test("listing keys returns METADATA only — the key material never leaves the process", async () => {
    const otherKey = ["another", "workspace", "key"].join("-");
    const workspace = stub({
      "GET /keys": {
        status: 200,
        body: [{ _id: "key_1", key: otherKey, owner: "ops", permissions: "read-write" }],
      },
      "GET /wiki/access": { status: 200, body: [{ keyId: "key_1", permission: "read-write" }] },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const keys = await get(t, `/api/h/${id}/thredz/keys`);
    expect(keys["tier"]).toBe("admin");
    expect(JSON.stringify(keys)).not.toContain(otherKey);
    const row = (keys["keys"] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    expect(row["id"]).toBe("key_1");
    expect(row["owner"]).toBe("ops");
    expect(Object.keys(row)).not.toContain("key");
    expect((keys["grants"] as unknown[]).length).toBe(1);
  });

  test("a non-admin key is a FACT about the key, not an error screen", async () => {
    const workspace = stub({
      "GET /keys": { status: 403, body: { message: "Admin permission required" } },
      "GET /wiki/access": { status: 200, body: [] },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    const keys = await get(t, `/api/h/${id}/thredz/keys`);
    expect(keys["tier"]).toBe("wiki");
    expect(keys["keys"]).toEqual([]);
    expect(String(keys["note"])).toContain("not admin-tier");
  });

  test("creating a key takes the value WRITE-ONLY: forwarded once, never echoed", async () => {
    const minted = ["minted", "by", "the", "operator"].join("-");
    const workspace = stub({
      "POST /keys": { status: 201, body: { _id: "key_2", key: minted, owner: "hangar" } },
      "POST /wiki/access": { status: 200, body: { keyId: "key_2", permission: "read-write" } },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));

    const without = await send(t, "POST", `/api/h/${id}/thredz/keys`, { label: "hangar" });
    expect(without["needsValue"]).toBe(true);
    expect(workspace.calls).toEqual([]);

    const created = await send(t, "POST", `/api/h/${id}/thredz/keys`, {
      label: "hangar",
      value: minted,
      wikiAccess: "read-write",
    });
    expect(created["created"]).toBe(true);
    expect(JSON.stringify(created)).not.toContain(minted);
    expect(((workspace.calls[0] as StubCall).body as Record<string, unknown>)["key"]).toBe(minted);
  });

  test("rotation is typed-confirm, mints a replacement, and never deletes the old key", async () => {
    const replacement = ["replacement", "value", "here"].join("-");
    const workspace = stub({
      "GET /keys/key_1": {
        status: 200,
        body: { _id: "key_1", owner: "ops", permissions: "admin" },
      },
      "POST /keys": { status: 201, body: { _id: "key_9", owner: "ops", permissions: "admin" } },
      "POST /wiki/access": { status: 200, body: {} },
    });
    const t = boot();
    const id = await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));

    const unconfirmed = await send(t, "POST", `/api/h/${id}/thredz/keys/key_1/rotate`, {
      value: replacement,
    });
    expect(unconfirmed["needsTypedConfirm"]).toBe(true);
    expect(unconfirmed["confirmExpects"]).toBe("ops");
    expect(workspace.calls.some((c) => c.method === "POST")).toBe(false);

    const rotated = await send(t, "POST", `/api/h/${id}/thredz/keys/key_1/rotate`, {
      value: replacement,
      confirmName: "ops",
    });
    expect(rotated["rotated"]).toBe(true);
    expect(rotated["retiredOldKey"]).toBe(false);
    expect(String(rotated["note"])).toContain("no hard-delete affordance");
    expect(JSON.stringify(rotated)).not.toContain(replacement);
    expect(workspace.calls.some((c) => c.method === "DELETE")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// the global explorer
// ---------------------------------------------------------------------------

describe("the global explorer", () => {
  test("with no manager key it still says which harnesses are wired", async () => {
    const workspace = stub();
    const t = boot();
    await register(t, wiredHarness(workspace.base, { key: TEST_KEY }));
    await register(t, localHarness());
    const global = await get(t, "/api/thredz");
    expect(global["keyPresent"]).toBe(false);
    expect(global["wired"]).toBe(1);
    expect((global["harnesses"] as unknown[]).length).toBe(2);
    expect(String(global["note"])).toContain("CREWHAUS_THREDZ_KEY");
    expect(workspace.calls).toEqual([]);
  });

  test("with CREWHAUS_THREDZ_KEY it explores the manager's own workspace", async () => {
    const workspace = stub({
      "GET /wiki/stats": { status: 200, body: { articles: 4 } },
      "GET /records": { status: 200, body: { records: [], pagination: { total: 12 } } },
      "GET /dashboards": { status: 200, body: { dashboards: [], pagination: { total: 2 } } },
    });
    const t = boot({ CREWHAUS_THREDZ_KEY: TEST_KEY, CREWHAUS_THREDZ_BASE: workspace.base });
    const global = await get(t, "/api/thredz");
    expect(global["keyPresent"]).toBe(true);
    expect(global["keySource"]).toBe("manager-env");
    expect(global["reachable"]).toBe(true);
    expect(global["counts"]).toEqual({ records: 12, dashboards: 2 });
    expect(JSON.stringify(global)).not.toContain(TEST_KEY);
  });
});
