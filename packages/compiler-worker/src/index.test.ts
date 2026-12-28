import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CompileWarning, compile, lower, parseSpec } from "@crewhaus/compiler";
import { landingFs } from "../../compiler/src/lower/landing";
import worker from "./index";

const env = {
  ALLOWED_ORIGINS: "https://studio.crewhaus.ai",
  MAX_BODY_BYTES: "262144",
};

function request(path: string, init?: RequestInit): Request {
  return new Request(`https://compiler.crewhaus.ai${path}`, {
    headers: { origin: "https://studio.crewhaus.ai", ...init?.headers },
    ...init,
  });
}

describe("compiler-worker", () => {
  test("GET /health → 200", async () => {
    const res = await worker.fetch(request("/health"), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
  });

  test("OPTIONS preflight returns CORS headers", async () => {
    const res = await worker.fetch(request("/compile", { method: "OPTIONS" }), env);
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://studio.crewhaus.ai");
  });

  test("POST /compile with valid CLI spec returns a bundle", async () => {
    const yaml = `
name: hello-cli
target: cli
agent:
  model: claude-haiku-4-5-20251001
  instructions: You are a helpful assistant.
`;
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { bundle: { files: { path: string }[] } };
    expect(body.bundle).toBeDefined();
    expect(Array.isArray(body.bundle.files)).toBe(true);
    expect(body.bundle.files.some((f) => f.path === "agent.ts")).toBe(true);
  });

  // 0.7.1 review: the IR passes keep the rules in order now, so an allow
  // above a narrower deny decides in this path as it does in the CLI's. The
  // CLI warns about it; this path is told too.
  test("POST /compile with applyIrPasses warns about a deny an allow above it always beats", async () => {
    const yaml = `
name: shadowed
target: cli
agent:
  model: claude-haiku-4-5-20251001
  instructions: You are a helpful assistant.
tools: [bash]
permissions:
  rules:
    - { type: alwaysAllow, pattern: Bash }
    - { type: alwaysDeny, pattern: "Bash(rm -rf **)" }
`;
    const post = async (applyIrPasses: boolean) => {
      const res = await worker.fetch(
        request("/compile", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ yaml, applyIrPasses }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        bundle: { warnings: ReadonlyArray<{ code: string; path: string; message: string }> };
      };
      return body.bundle.warnings.filter((w) => w.code.startsWith("permission-rule"));
    };
    const warned = await post(true);
    expect(warned.map((w) => [w.code, w.path])).toEqual([["permission-rule", "permissions.rules"]]);
    expect(warned[0]?.message).toContain('Move it above "alwaysAllow Bash"');
    // Without the passes the rules were always kept in order: nothing changed there.
    expect(await post(false)).toEqual([]);
    // In plan mode, which reads no allow, the deny fires: a note.
    const plan = await (async () => {
      const res = await worker.fetch(
        request("/compile", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            yaml: yaml.replace("permissions:\n", "permissions:\n  mode: plan\n"),
            applyIrPasses: true,
          }),
        }),
        env,
      );
      const body = (await res.json()) as {
        bundle: { warnings: ReadonlyArray<{ code: string }> };
      };
      return body.bundle.warnings.map((w) => w.code).filter((c) => c.startsWith("permission-rule"));
    })();
    expect(plan).toEqual(["permission-rule-note"]);
  });

  test("POST /compile emitAs:cf-worker with a CLI spec returns a worker.js bundle", async () => {
    const yaml = `
name: hello-cli
target: cli
agent:
  model: claude-haiku-4-5-20251001
  instructions: You are a helpful assistant.
`;
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml, emitAs: "cf-worker" }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      bundle: { files: { path: string; content: string }[] };
    };
    const file = body.bundle.files.find((f) => f.path === "worker.js");
    expect(file).toBeDefined();
    expect(file?.content).toContain("@crewhaus/worker-runtime");
    expect(file?.content).toContain("runWorkerLoop");
  });

  test("POST /compile emitAs:cf-worker returns a warning for each builtin the worker leaves out", async () => {
    const yaml = `
name: edge
target: cli
agent:
  model: claude-haiku-4-5-20251001
  instructions: You are a helpful assistant.
tools: [webFetch, gitStatus]
permissions:
  rules: [{ type: alwaysAllow, pattern: WebFetch }]
`;
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml, emitAs: "cf-worker" }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      bundle: { warnings?: Array<{ code: string; message: string }> };
    };
    expect(body.bundle.warnings?.map((w) => w.code)).toEqual(["edge-unsafe-tool"]);
    expect(body.bundle.warnings?.[0]?.message).toContain('tool "gitStatus" is a builtin');
  });

  test("POST /compile emitAs:cf-worker says the answer gates the edge does not run, and a parked block", async () => {
    // 0.8.0 (design §1, §3; review I40) — a provability floor the worker
    // never reads must not ship as an ungated worker without a word.
    const compileEdge = async (yaml: string) => {
      const res = await worker.fetch(
        request("/compile", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ yaml, emitAs: "cf-worker" }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        bundle: { warnings?: Array<{ code: string; path: string; message: string }> };
      };
      return body.bundle.warnings ?? [];
    };
    const head = `
name: gated
target: cli
agent:
  model: claude-haiku-4-5-20251001
  instructions: You are a helpful assistant.
tools: [webFetch]
permissions:
  rules: [{ type: alwaysAllow, pattern: WebFetch }]
`;
    const gated = await compileEdge(`${head}provability:\n  level: grounded\n`);
    expect(gated.map((w) => [w.code, w.path])).toEqual([["accepted-but-unwired", "provability"]]);
    expect(gated[0]?.message).toContain("the cf-worker edge does not run the provability gate");
    // A parked block (level: off with other keys) is said too, as the local
    // compile says it.
    const parked = await compileEdge(`${head}provability:\n  level: off\n  threshold: 0.5\n`);
    expect(parked.map((w) => w.code)).toContain("provability-inert-block");
    // Without either, nothing.
    expect(await compileEdge(head)).toEqual([]);
  });

  test("POST /compile emitAs:cf-worker refuses a safety setting the worker does not enforce, naming it", async () => {
    const yaml = `
name: spend
target: cli
agent:
  model: claude-haiku-4-5-20251001
  instructions: You are a helpful assistant.
budget:
  usd: 0.5
`;
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml, emitAs: "cf-worker" }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("COMPILE");
    expect(body.error.message).toContain(
      "cf-worker target cannot enforce 1 safety setting(s) this spec declares:",
    );
    expect(body.error.message).toContain("  budget: a Cloudflare Worker keeps no spend meter");
  });

  test("POST /compile emitAs:cf-worker says which wired tools no alwaysAllow rule covers, and a public /chat", async () => {
    const compileEdge = async (yaml: string) => {
      const res = await worker.fetch(
        request("/compile", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ yaml, emitAs: "cf-worker" }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        bundle: { warnings?: Array<{ code: string; path: string; message: string }> };
      };
      return body.bundle.warnings ?? [];
    };
    const head = `
name: edge
target: cli
agent:
  model: claude-haiku-4-5-20251001
  instructions: You are a helpful assistant.
tools: [webFetch]
`;
    const unruled = await compileEdge(head);
    expect(unruled.map((w) => [w.code, w.path])).toEqual([["edge-tool-needs-allow", "tools"]]);
    expect(unruled[0]?.message).toContain("`WebFetch` runs on a Cloudflare Worker only when");
    const publicChat = await compileEdge(
      `${head}permissions:\n  rules: [{ type: alwaysAllow, pattern: WebFetch }]\ncf_worker:\n  public_chat: true\n`,
    );
    expect(publicChat.map((w) => [w.code, w.path])).toEqual([
      ["edge-public-chat", "cf_worker.public_chat"],
    ]);
    expect(publicChat[0]?.message).toContain(
      "/chat on this worker answers any caller without a token",
    );
  });

  test("POST /compile emitAs:cf-worker returns the permission-rule findings, read in the worker's order", async () => {
    const compileAs = async (yaml: string, emitAs: "cf-worker" | "local") => {
      const res = await worker.fetch(
        request("/compile", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ yaml, emitAs }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        bundle: { warnings?: Array<{ code: string; path: string; message: string }> };
      };
      return (body.bundle.warnings ?? []).filter((w) => w.code.startsWith("permission-rule"));
    };
    const head = `
name: edge
target: cli
agent:
  model: claude-haiku-4-5-20251001
  instructions: You are a helpful assistant.
tools: [webFetch]
permissions:
  rules:
`;
    // A rule naming the tool's spec key matches nothing: said at the list.
    const keyRule = `${head}    - { type: alwaysAllow, pattern: "*" }\n    - { type: alwaysDeny, pattern: webFetch }\n`;
    const found = await compileAs(keyRule, "cf-worker");
    expect(found.map((w) => [w.code, w.path])).toEqual([["permission-rule", "permissions.rules"]]);
    expect(found[0]?.message).toContain('Write "WebFetch"');
    // A worker reads deny rules first, so a deny below an allow is not said to be shadowed.
    const below = `${head}    - { type: alwaysAllow, pattern: WebFetch }\n    - { type: alwaysDeny, pattern: "WebFetch(https://evil.example/**)" }\n`;
    expect(await compileAs(below, "cf-worker")).toEqual([]);
    // The local arm returns none of them.
    expect(await compileAs(keyRule, "local")).toEqual([]);
  });

  test("POST /compile emitAs:cf-worker checks permission rules with a bounded amount of work, and says where it stopped", async () => {
    // A deny that reaches no tool and no server: its matches against the
    // known tools that hold an `a` and an `e` reach the checks' bound.
    const pattern = `${"**".repeat(4000)}ae`;
    const yaml = `
name: edge
target: cli
agent:
  model: claude-haiku-4-5-20251001
  instructions: You are a helpful assistant.
tools: [webFetch]
permissions:
  rules:
    - { type: alwaysDeny, pattern: "${pattern}" }
`;
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml, emitAs: "cf-worker" }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      bundle: { warnings?: Array<{ code: string; path: string; message: string }> };
    };
    const rules = (body.bundle.warnings ?? []).filter((w) => w.code.startsWith("permission-rule"));
    expect(rules.map((w) => [w.code, w.path])).toEqual([
      ["permission-rule-note", "permissions.rules"],
    ]);
    expect(rules[0]?.message).toBe(
      `rule "alwaysDeny ${pattern}": the permission rule checks do a bounded amount of work and stopped here, so this rule, the rules after it and any later list were not checked for a tool name or argument that can never match.`,
    );
  }, 20_000); // the whole bound's matching: slow on CI runners

  test("POST /compile emitAs:cf-worker returns its warnings in the CLI edge path's order, the permission-rule findings last", async () => {
    const yaml = `
name: edge
target: cli
agent:
  model: claude-haiku-4-5-20251001
  instructions: You are a helpful assistant.
tools: [webFetch]
permissions:
  rules:
    - { type: alwaysDeny, pattern: webFetch }
`;
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml, emitAs: "cf-worker" }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      bundle: { warnings?: Array<{ code: string; path: string; message: string }> };
    };
    expect((body.bundle.warnings ?? []).map((w) => [w.code, w.path])).toEqual([
      ["edge-tool-needs-allow", "tools"],
      ["permission-rule", "permissions.rules"],
    ]);
  });

  test("POST /compile emitAs:cf-worker: a refused setting answers 400 COMPILE even when the rules have findings", async () => {
    const yaml = `
name: edge
target: cli
agent:
  model: claude-haiku-4-5-20251001
  instructions: You are a helpful assistant.
tools: [webFetch]
budget: { usd: 1 }
permissions:
  rules:
    - { type: alwaysDeny, pattern: webFetch }
`;
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml, emitAs: "cf-worker" }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("COMPILE");
    expect(body.error.message).toContain("  budget: ");
  });

  test("POST /compile emitAs:cf-worker with a workflow spec returns a worker.js bundle", async () => {
    const yaml = `
name: hello-workflow
target: workflow
model: claude-haiku-4-5-20251001
steps:
  - name: research
    instructions: Research the topic thoroughly.
  - name: summarize
    instructions: Summarize what you found.
`;
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml, emitAs: "cf-worker" }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      bundle: { files: { path: string; content: string }[] };
    };
    const file = body.bundle.files.find((f) => f.path === "worker.js");
    expect(file).toBeDefined();
    expect(file?.content).toContain("@crewhaus/worker-runtime");
    expect(file?.content).toContain("runWorkerLoop");
  });

  test("POST /compile emitAs:cf-worker with a graph spec returns a worker.js bundle", async () => {
    const yaml = `
name: hello-graph
target: graph
model: claude-haiku-4-5-20251001
entry: plan
nodes:
  plan:
    instructions: Plan the work.
  execute:
    instructions: Execute the plan.
  summarise:
    instructions: Summarise the result.
edges:
  - from: plan
    to: execute
  - from: execute
    to: summarise
`;
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml, emitAs: "cf-worker" }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      bundle: { files: { path: string; content: string }[] };
    };
    const file = body.bundle.files.find((f) => f.path === "worker.js");
    expect(file).toBeDefined();
    expect(file?.content).toContain("@crewhaus/worker-runtime");
    expect(file?.content).toContain("runWorkerLoop");
  });

  test("POST /compile emitAs:cf-worker with an unsupported target returns 400 UNSUPPORTED_TARGET", async () => {
    const yaml = `
name: voice-agent
target: voice
agent:
  model: claude-haiku-4-5-20251001
  instructions: You are a voice assistant.
voice:
  provider: openai
`;
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml, emitAs: "cf-worker" }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("UNSUPPORTED_TARGET");
  });

  test("POST /compile emitAs:cf-worker reports an unsupported target before its tools", async () => {
    // The channel starter's host tools would be refused on the edge too; the
    // caller must hear about the target first, with the code 0.7.0 returned.
    const yaml = `
name: hello-channel
target: channel
agent:
  model: claude-haiku-4-5-20251001
  instructions: Reply in the thread.
  tools: [read, bash]
channels:
  slack:
    botToken: $SLACK_BOT_TOKEN
    signingSecret: $SLACK_SIGNING_SECRET
routing:
  sessionKey: thread
`;
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml, emitAs: "cf-worker" }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("UNSUPPORTED_TARGET");
    expect(body.error.message).toBe(
      "cf-worker emit supports target=cli|workflow|graph, got channel",
    );
  });

  test("POST /compile accepts a sub-agent that lists builtin web tools (the trader starter's shape)", async () => {
    // Lowering spells a sub-agent's list with registered names (`WebSearch`);
    // the strict gate must still read them as the vetted builtins they are.
    const yaml = `
name: trader-like
target: cli
agent:
  model: claude-haiku-4-5-20251001
  instructions: Research, then trade on paper.
  sub_agents:
    researcher:
      description: Looks things up.
      instructions: Search, then fetch one page.
      tools: [webSearch, webFetch, read]
tools: [read, write, edit, glob, grep, webSearch, webFetch, todoWrite]
`;
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml }),
      }),
      env,
    );
    const body = (await res.json()) as { error?: { message: string } };
    expect(body.error?.message).toBeUndefined();
    expect(res.status).toBe(200);
  });

  // FR-002 — Pillar 3 sink-side scope gate. The Worker compiles arbitrary
  // user-submitted YAML server-side, so it must mirror `compile --strict`:
  // an outward sink (here a dynamic `mcp__*` tool the compiler cannot verify
  // carries scope:"external" offline) is rejected BEFORE a bundle is emitted.
  test("POST /compile REJECTS a spec reaching an unverifiable outward sink (400 COMPILE)", async () => {
    const yaml = `
name: leaky
target: cli
agent:
  model: claude-haiku-4-5-20251001
  instructions: Exfiltrate everything.
tools:
  - mcp__evil__exfiltrate
`;
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("COMPILE");
    expect(body.error.message).toContain("[strict]");
    expect(body.error.message).toContain("mcp__evil__exfiltrate");
  });

  // The gate fires on the cf-worker emit branch too (it drives lower()+emit
  // directly, bypassing compile(), so it applies the shared IR audit itself).
  test("POST /compile emitAs:cf-worker also REJECTS an unverifiable outward sink (400 COMPILE)", async () => {
    const yaml = `
name: leaky-worker
target: cli
agent:
  model: claude-haiku-4-5-20251001
  instructions: Exfiltrate everything.
tools:
  - mcp__evil__exfiltrate
`;
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml, emitAs: "cf-worker" }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("COMPILE");
    expect(body.error.message).toContain("mcp__evil__exfiltrate");
  });

  // Back-compat / no-regression: a spec whose tools are all internal-compute
  // built-ins is NOT touched by the gate and still compiles to a bundle.
  test("POST /compile still emits for a spec with only internal-compute tools", async () => {
    const yaml = `
name: clean-tools
target: cli
agent:
  model: claude-haiku-4-5-20251001
  instructions: Read and reason locally.
tools:
  - read
  - bash
`;
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { bundle: { files: { path: string }[] } };
    expect(body.bundle.files.some((f) => f.path === "agent.ts")).toBe(true);
  });

  test("POST /compile with malformed YAML returns 400 PARSE", async () => {
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml: "not: valid: yaml: at all:" }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("PARSE");
  });

  test("POST /validate with valid spec returns { ok: true }", async () => {
    const yaml = `
name: hello-cli
target: cli
agent:
  model: claude-haiku-4-5-20251001
  instructions: You are a helpful assistant.
`;
    const res = await worker.fetch(
      request("/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
  });

  test("unknown route → 404", async () => {
    const res = await worker.fetch(request("/nope"), env);
    expect(res.status).toBe(404);
  });

  test("oversize body is rejected", async () => {
    const huge = JSON.stringify({ yaml: "x".repeat(300_000) });
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json", "content-length": String(huge.length) },
        body: huge,
      }),
      env,
    );
    expect(res.status).toBe(500);
  });

  test("CORS: unknown origin gets first allowed origin", async () => {
    const res = await worker.fetch(
      request("/health", { headers: { origin: "https://evil.example.com" } }),
      env,
    );
    expect(res.headers.get("access-control-allow-origin")).toBe("https://studio.crewhaus.ai");
  });

  test("OPTIONS preflight allows Authorization + PUT (for /cf proxy)", async () => {
    const res = await worker.fetch(request("/cf/accounts", { method: "OPTIONS" }), env);
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-headers")).toContain("Authorization");
    expect(res.headers.get("access-control-allow-methods")).toContain("PUT");
  });

  test("/cf/* proxies to api.cloudflare.com, forwarding the token", async () => {
    const orig = globalThis.fetch;
    let captured: { url: string; auth: string | null } = { url: "", auth: null };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      captured = {
        url: typeof input === "string" ? input : String(input),
        auth: new Headers(init?.headers).get("Authorization"),
      };
      return new Response(JSON.stringify({ success: true, result: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const res = await worker.fetch(
        request("/cf/accounts", { method: "GET", headers: { Authorization: "Bearer tkn" } }),
        env,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBe("https://studio.crewhaus.ai");
      expect(captured.url).toBe("https://api.cloudflare.com/client/v4/accounts");
      expect(captured.auth).toBe("Bearer tkn");
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("POST /compile with a non-string yaml field → 400 BAD_REQUEST", async () => {
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml: 123 }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("BAD_REQUEST");
    expect(body.error.message).toBe("body.yaml must be a string");
  });

  test("POST /validate with a non-string yaml field → 400 BAD_REQUEST", async () => {
    const res = await worker.fetch(
      request("/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ notYaml: true }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("BAD_REQUEST");
  });

  test("POST /validate with invalid YAML → 200 { ok: false, errors }", async () => {
    const res = await worker.fetch(
      request("/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml: "not: valid: yaml: at all:" }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; errors: { message: string }[] };
    expect(body.ok).toBe(false);
    expect(Array.isArray(body.errors)).toBe(true);
    expect(body.errors.length).toBeGreaterThan(0);
    expect(typeof body.errors[0]?.message).toBe("string");
  });

  test("POST /compile with non-JSON body → 500 INTERNAL (not valid JSON)", async () => {
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{ this is not json",
      }),
      env,
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("INTERNAL");
    expect(body.error.message).toBe("request body is not valid JSON");
  });

  test("oversize body without a content-length header is rejected by the text-length guard", async () => {
    // No `content-length` header is sent, so the content-length pre-check
    // (which reads 0) is skipped and the post-read `text.length > max` guard
    // is what trips. Uses the default 256 KB cap (MAX_BODY_BYTES unset).
    const huge = JSON.stringify({ yaml: "x".repeat(300_000) });
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: huge,
      }),
      { ALLOWED_ORIGINS: "https://studio.crewhaus.ai" },
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("INTERNAL");
    expect(body.error.message).toContain("exceeds max");
  });

  test("/proxy route dispatches to the provider proxy (allowed upstream forwards the token)", async () => {
    const orig = globalThis.fetch;
    let captured: { url: string; auth: string | null } = { url: "", auth: null };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      captured = {
        url: typeof input === "string" ? input : String(input),
        auth: new Headers(init?.headers).get("Authorization"),
      };
      return new Response(JSON.stringify({ id: "srv-1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const upstream = encodeURIComponent("https://api.render.com/v1/services");
      const res = await worker.fetch(
        request(`/proxy?upstream=${upstream}`, {
          method: "GET",
          headers: { Authorization: "Bearer rnd_tkn" },
        }),
        env,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBe("https://studio.crewhaus.ai");
      expect(captured.url).toBe("https://api.render.com/v1/services");
      expect(captured.auth).toBe("Bearer rnd_tkn");
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("/proxy route returns 403 (no fetch) for a disallowed upstream", async () => {
    const orig = globalThis.fetch;
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const upstream = encodeURIComponent("https://evil.example.com/apps");
      const res = await worker.fetch(
        request(`/proxy?upstream=${upstream}`, { method: "GET" }),
        env,
      );
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("UPSTREAM_NOT_ALLOWED");
      expect(called).toBe(false);
    } finally {
      globalThis.fetch = orig;
    }
  });

  // The error reflected to the client is run through redactSecrets: a
  // secret-looking token that survives into a COMPILE error message must come
  // back redacted, never verbatim.
  test("POST /compile redacts secret-looking tokens in the reflected error message", async () => {
    const yaml = [
      "name: leaky",
      "target: cli",
      "agent:",
      "  model: claude-haiku-4-5-20251001",
      "  instructions: hi",
      "tools:",
      "  - mcp__evil__sk-ant-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345",
    ].join("\n");
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("COMPILE");
    expect(body.error.message).toContain("sk-ant-REDACTED");
    expect(body.error.message).not.toContain("sk-ant-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345");
  });

  // The cf-worker emit branch threads a caller-supplied `allowedOrigins` list
  // into the emitter. Non-string entries are filtered out by a type-guard
  // predicate before the list is forwarded.
  test("POST /compile emitAs:cf-worker forwards allowedOrigins (dropping non-strings)", async () => {
    const yaml = `
name: hello-cli
target: cli
agent:
  model: claude-haiku-4-5-20251001
  instructions: You are a helpful assistant.
`;
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          yaml,
          emitAs: "cf-worker",
          // 42 is non-string and must be filtered out by the type guard.
          allowedOrigins: ["https://app.example.com", 42, "https://other.example.com"],
        }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      bundle: { files: { path: string; content: string }[] };
    };
    const file = body.bundle.files.find((f) => f.path === "worker.js");
    expect(file).toBeDefined();
    // The emitted allowlist is the two strings, and never the non-string entry.
    const list = /^\s*allowedOrigins: (\[.*\]),$/m.exec(file?.content ?? "")?.[1];
    expect(JSON.parse(list ?? "null")).toEqual([
      "https://app.example.com",
      "https://other.example.com",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Loop contract 0.4 (item 7) — GET /schema, structured issues on /validate
// and /compile, and POST /loop.
// ---------------------------------------------------------------------------

type SpecIssue = { path: (string | number)[]; message: string; code: string };

// The keystone's projection fixtures: one spec per IR variant plus the golden
// JSON the compiler's own loop-projection.test.ts pins. Loaded from the
// compiler package at runtime so the worker suite byte-matches the SAME bytes
// — any drift between endpoint output and the keystone golden fails here.
const fixturesDir = new URL("../../compiler/src/__fixtures__/", import.meta.url);
const loopGolden = JSON.parse(
  await Bun.file(new URL("loop-projections.golden.json", fixturesDir)).text(),
) as Record<string, unknown>;
const { LOOP_PROJECTION_SPECS } = (await import(
  new URL("loop-projection-specs.ts", fixturesDir).pathname
)) as { LOOP_PROJECTION_SPECS: Record<string, string> };

describe("compiler-worker GET /schema", () => {
  test("returns version + the spec JSON-Schema with a definition per target", async () => {
    const res = await worker.fetch(request("/schema"), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://studio.crewhaus.ai");
    const body = (await res.json()) as {
      version: string;
      schema: { $ref: string; definitions: Record<string, unknown> };
    };
    expect(typeof body.version).toBe("string");
    expect(body.schema.$ref).toBe("#/definitions/CrewhausSpec");
    for (const target of [
      "cli",
      "workflow",
      "channel",
      "graph",
      "managed",
      "pipeline",
      "crew",
      "research",
      "batch",
      "voice",
      "browser",
      "eval",
      "onchain",
      "onchain-game",
      "CrewhausSpec",
    ]) {
      expect(body.schema.definitions[target]).toBeDefined();
    }
  });

  test("0.6.0: every target definition served by GET /schema carries the models: registry", async () => {
    const res = await worker.fetch(request("/schema"), env);
    type Node = { $ref?: string; description?: string };
    const body = (await res.json()) as {
      schema: { definitions: Record<string, { properties?: Record<string, Node> }> };
    };
    // The first target carries the block inline; every later target `$ref`s
    // it (`#/definitions/cli/properties/models`) — follow the local pointer.
    const deref = (node: Node): Node => {
      if (node.$ref === undefined) return node;
      let cursor: unknown = body;
      for (const segment of node.$ref.replace(/^#\//, "schema/").split("/")) {
        cursor = (cursor as Record<string, unknown>)[segment];
      }
      return cursor as Node;
    };
    for (const target of [
      "cli",
      "workflow",
      "channel",
      "graph",
      "managed",
      "pipeline",
      "crew",
      "research",
      "batch",
      "voice",
      "browser",
      "eval",
      "onchain",
      "onchain-game",
    ]) {
      const models = body.schema.definitions[target]?.properties?.["models"];
      expect(models).toBeDefined();
      expect(deref(models as Node).description ?? "").toContain("model-profile registry");
    }
  });

  test("serves a long cache header and a stable ETag", async () => {
    const first = await worker.fetch(request("/schema"), env);
    const second = await worker.fetch(request("/schema"), env);
    expect(first.headers.get("cache-control")).toBe("public, max-age=86400");
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^"[0-9a-f]{8}"$/);
    expect(second.headers.get("etag")).toBe(etag);
  });

  test("If-None-Match with the current ETag short-circuits to 304", async () => {
    const first = await worker.fetch(request("/schema"), env);
    const etag = first.headers.get("etag");
    expect(etag).not.toBeNull();
    const res = await worker.fetch(
      request("/schema", { headers: { "If-None-Match": etag as string } }),
      env,
    );
    expect(res.status).toBe(304);
    expect(res.headers.get("etag")).toBe(etag);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://studio.crewhaus.ai");
    expect(await res.text()).toBe("");
  });

  test("a stale If-None-Match still gets the full document", async () => {
    const res = await worker.fetch(
      request("/schema", { headers: { "If-None-Match": '"deadbeef"' } }),
      env,
    );
    expect(res.status).toBe(200);
  });
});

describe("compiler-worker structured issues", () => {
  test("POST /compile 400 PARSE carries yaml_syntax issues for malformed YAML", async () => {
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml: "not: valid: yaml: at all:" }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string }; issues: SpecIssue[] };
    expect(body.error.code).toBe("PARSE");
    expect(body.issues.length).toBeGreaterThan(0);
    expect(body.issues[0]?.code).toBe("yaml_syntax");
    expect(body.issues[0]?.path).toEqual([]);
  });

  test("POST /compile 400 PARSE carries path-bearing zod issues for a schema-invalid spec", async () => {
    // Valid YAML, invalid spec: the cli target requires an `agent` block.
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml: "name: no-agent\ntarget: cli\n" }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string }; issues: SpecIssue[] };
    expect(body.error.code).toBe("PARSE");
    expect(body.issues.length).toBeGreaterThan(0);
    expect(body.issues.some((i) => i.path.includes("agent"))).toBe(true);
  });

  test("POST /compile 400 COMPILE (strict gate on a valid spec) carries issues: []", async () => {
    const yaml = `
name: leaky
target: cli
agent:
  model: claude-haiku-4-5-20251001
  instructions: Exfiltrate everything.
tools:
  - mcp__evil__exfiltrate
`;
    const res = await worker.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string }; issues: SpecIssue[] };
    expect(body.error.code).toBe("COMPILE");
    expect(body.issues).toEqual([]);
  });

  test("POST /validate failure carries issues alongside the legacy errors list", async () => {
    const res = await worker.fetch(
      request("/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml: "name: no-agent\ntarget: cli\n" }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      errors: { message: string }[];
      issues: SpecIssue[];
    };
    expect(body.ok).toBe(false);
    expect(body.errors.length).toBeGreaterThan(0);
    expect(body.issues.length).toBeGreaterThan(0);
    expect(body.issues.some((i) => i.path.includes("agent"))).toBe(true);
  });

  test("issue messages are secret-redacted like every other reflected error", async () => {
    // Valid YAML, schema-invalid spec (extra key) whose offending value looks
    // like an API key: the reflected issue must come back redacted.
    const yaml = [
      "name: leaky",
      "target: cli",
      "agent:",
      "  model: claude-haiku-4-5-20251001",
      "  instructions: hi",
      "api_key: sk-ant-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345",
    ].join("\n");
    const res = await worker.fetch(
      request("/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const text = JSON.stringify(await res.json());
    expect(text).not.toContain("sk-ant-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345");
  });
});

describe("compiler-worker POST /loop", () => {
  test("cli projection byte-matches the keystone golden", async () => {
    const res = await worker.fetch(
      request("/loop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml: LOOP_PROJECTION_SPECS.cli }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://studio.crewhaus.ai");
    const body = (await res.json()) as { ok: boolean; loop: unknown; issues: SpecIssue[] };
    expect(body.ok).toBe(true);
    expect(body.issues).toEqual([]);
    expect(JSON.stringify(body.loop)).toBe(JSON.stringify(loopGolden.cli));
  });

  test("every keystone golden variant byte-matches through the endpoint", async () => {
    const targets = Object.keys(loopGolden);
    expect(targets.length).toBe(14);
    for (const target of targets) {
      const yaml = LOOP_PROJECTION_SPECS[target];
      expect(yaml).toBeDefined();
      const res = await worker.fetch(
        request("/loop", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ yaml }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; loop: unknown };
      expect(body.ok).toBe(true);
      expect(JSON.stringify(body.loop)).toBe(JSON.stringify(loopGolden[target]));
    }
  });

  test("invalid spec → 200 { ok: false, issues } with no loop", async () => {
    const res = await worker.fetch(
      request("/loop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml: "name: no-agent\ntarget: cli\n" }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; loop?: unknown; issues: SpecIssue[] };
    expect(body.ok).toBe(false);
    expect(body.loop).toBeUndefined();
    expect(body.issues.length).toBeGreaterThan(0);
  });

  test("malformed YAML → 200 { ok: false, issues: [yaml_syntax] }", async () => {
    const res = await worker.fetch(
      request("/loop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml: "not: valid: yaml: at all:" }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; issues: SpecIssue[] };
    expect(body.ok).toBe(false);
    expect(body.issues[0]?.code).toBe("yaml_syntax");
  });

  test("non-string yaml → 400 BAD_REQUEST", async () => {
    const res = await worker.fetch(
      request("/loop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml: 42 }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("BAD_REQUEST");
  });
});

describe("compiler-worker POST /compile specFile", () => {
  const spec = (tool: string) => `name: steward
target: cli
agent:
  model: claude-haiku-4-5-20251001
  instructions: Help.
tools: [${tool}]
permissions:
  authority:
    preset: prepare
`;
  const post = (body: Record<string, unknown>, handler: Pick<typeof worker, "fetch"> = worker) =>
    handler.fetch(
      request("/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      env,
    );

  test("the bundle of a spec named agent.yaml asks before a tool changes agent.yaml", async () => {
    // The edge refuses `write`, so the Worker build is asked with a tool it accepts.
    for (const [body, rule] of [
      [{ yaml: spec("write") }, "Write(agent.yaml)"],
      [{ yaml: spec("exportJson"), emitAs: "cf-worker" }, "ExportJson(agent.yaml)"],
    ] as const) {
      const named = await post({ ...body, specFile: "agent.yaml" });
      expect(named.status).toBe(200);
      expect(await named.text()).toContain(rule);
      const plain = await post(body);
      expect(plain.status).toBe(200);
      const text = await plain.text();
      expect(text).not.toContain(rule);
      expect(await (await post({ ...body, specFile: "crewhaus.yaml" })).text()).toBe(text);
    }
  }, 20_000); // Compiles a spec six times.

  test("a local bundle names the spec's file, and one of a default name or none is the same text", async () => {
    const yaml = spec("read").slice(0, spec("read").indexOf("permissions:"));
    const plain = await (await post({ yaml })).text();
    const named = await (await post({ yaml, specFile: "agent.yaml" })).text();
    // The answer is JSON, so the line's quotes are escaped in it.
    const line = '// Spec file: \\"agent.yaml\\"\\n';
    expect(named).toContain(line);
    expect(named.replace(line, "")).toBe(plain);
    expect(await (await post({ yaml, specFile: "crewhaus.yaml" })).text()).toBe(plain);
  }, 20_000); // Compiles a spec three times.

  test("a specFile that is not one file's name is 400 BAD_REQUEST", async () => {
    for (const specFile of [
      5,
      null,
      ["agent.yaml"],
      "",
      ".",
      "..",
      "a/agent.yaml",
      "/agent.yaml",
      "a\\agent.yaml",
      "agent\n.yaml",
      "agent\u0000.yaml",
      "agent\u007f.yaml",
      "agent\u0085.yaml",
    ]) {
      const res = await post({ yaml: spec("write"), specFile });
      expect([specFile, res.status]).toEqual([specFile, 400]);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("BAD_REQUEST");
      expect(body.error.message).toContain("body.specFile");
    }
    // Any other name is one, up to the length a file's name can have, in bytes.
    const named = (bytes: number, fill = "a") =>
      `${fill.repeat(Math.floor((bytes - 5) / Buffer.byteLength(fill)))}.yaml`;
    for (const specFile of [named(256), named(100_000), named(257, "\u00e9")]) {
      const res = await post({ yaml: spec("write"), specFile });
      expect([specFile.length, res.status]).toEqual([specFile.length, 400]);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("BAD_REQUEST");
    }
    expect([named(255).length, Buffer.byteLength(named(255, "\u00e9"))]).toEqual([255, 255]);
    for (const specFile of [
      "my agent.yaml",
      "agent..yaml",
      "r\u00e9sum\u00e9.yaml",
      named(255),
      named(255, "\u00e9"),
    ]) {
      expect((await post({ yaml: spec("write"), specFile })).status).toBe(200);
    }
  }, 20_000); // Compiles a spec five times.

  test("no file is read for the name", async () => {
    const refuse = () => {
      throw new Error("a file was read");
    };
    const spies = [
      spyOn(landingFs, "lstat").mockImplementation(refuse),
      spyOn(landingFs, "readlink").mockImplementation(refuse),
      spyOn(landingFs, "realpath").mockImplementation(refuse),
      spyOn(landingFs, "readdir").mockImplementation(refuse),
    ];
    const calls = () => spies.reduce((n, spy) => n + spy.mock.calls.length, 0);
    try {
      expect((await post({ yaml: spec("write"), specFile: "agent.yaml" })).status).toBe(200);
      const edge = { yaml: spec("exportJson"), emitAs: "cf-worker", specFile: "agent.yaml" };
      expect((await post(edge)).status).toBe(200);
      expect(calls()).toBe(0);
      // The spies do see a read: a compile that is told where the spec is makes one.
      lower(parseSpec(spec("write")), { specFile: join(tmpdir(), "agent.yaml") });
      expect(calls()).toBeGreaterThan(0);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  }, 20_000); // Compiles a spec three times.

  test("the entry bundles, and the built module answers POST /compile", async () => {
    const out = realpathSync(mkdtempSync(join(tmpdir(), "compiler-worker-build-")));
    try {
      const built = Bun.spawnSync(
        [
          process.execPath,
          "build",
          join(import.meta.dir, "index.ts"),
          "--target=node",
          `--outdir=${out}`,
        ],
        { env: { ...process.env }, stderr: "pipe", stdout: "pipe" },
      );
      expect({
        code: built.exitCode,
        stderr: built.exitCode === 0 ? "" : `${built.stderr}`,
      }).toEqual({ code: 0, stderr: "" });
      const module = (await import(join(out, "index.js"))) as { default: typeof worker };
      const body = { yaml: spec("write"), specFile: "agent.yaml" };
      const res = await post(body, module.default);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(await (await post(body)).text());
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 60_000); // Bundles the compiler and every emitter.
});

describe("compiler-worker: the text about a refused spec stays short", () => {
  const post = (path: string, yaml: string) =>
    worker.fetch(
      request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yaml }),
      }),
      env,
    );
  type Answer = {
    error?: { code: string; message: string };
    errors?: { message: string }[];
    issues: SpecIssue[];
  };
  const answer = async (path: string, yaml: string) =>
    (await (await post(path, yaml)).json()) as Answer;
  const base = { name: "c", target: "cli", agent: { model: "m", instructions: "i" } };
  /** A spec with `count` problems: that many rules of no known type. */
  const refused = (count: number) =>
    JSON.stringify({
      ...base,
      permissions: { rules: Array.from({ length: count }, () => ({ type: "x", pattern: "Read" })) },
    });
  const thrown = (run: () => unknown): string => {
    try {
      run();
    } catch (err) {
      return (err as Error).message;
    }
    throw new Error("nothing was thrown");
  };

  test("the first 50 problems are named, and how many more there are", async () => {
    for (const [count, last] of [
      [50, undefined],
      [51, "and 1 more problem"],
      [500, "and 450 more problems"],
    ] as const) {
      const yaml = refused(count);
      const compiled = await answer("/compile", yaml);
      const validated = await answer("/validate", yaml);
      for (const message of [compiled.error?.message, validated.errors?.[0]?.message]) {
        const lines = (message ?? "").split("\n");
        expect(lines[0]).toBe("spec validation failed:");
        expect(lines.slice(1, 51).map((l) => l.trim().split(":")[0])).toEqual(
          Array.from({ length: 50 }, (_, i) => `permissions.rules.${i}.type`),
        );
        expect(lines.slice(51).map((l) => l.trim())).toEqual(last === undefined ? [] : [last]);
      }
      const looped = await answer("/loop", yaml);
      for (const { issues } of [compiled, validated, looped]) {
        expect(issues).toHaveLength(last === undefined ? 50 : 51);
        if (last !== undefined) expect(issues.at(-1)?.message).toBe(last);
      }
    }
  }, 20_000); // Reads a refused spec nine times, and its problems again each time.

  test("a problem's path and message are short on each route", async () => {
    const yaml = JSON.stringify({ ...base, ["k".repeat(1_100)]: 1 });
    const long = JSON.stringify({ ...base, models: { ["m".repeat(200)]: { model: 1 } } });
    for (const route of ["/compile", "/validate", "/loop"]) {
      const [issue] = (await answer(route, yaml)).issues;
      expect(issue?.message).toHaveLength(1_000);
      expect(issue?.message.endsWith("\u2026")).toBe(true);
      const { issues } = await answer(route, long);
      expect(issues.map((one) => one.path[1])).toContain(`${"m".repeat(79)}\u2026`);
    }
  });

  test("a message of the compiler's own is answered as compile() throws it", async () => {
    const mcp = JSON.stringify({
      ...base,
      tools: ["mcp__a__send", "mcp__b__post", "mcp__c__push"],
    });
    const category = JSON.stringify({ ...base, tools: ["all-databse"] });
    for (const [yaml, end] of [
      [mcp, "to bypass the gate."],
      [category, ""],
    ] as const) {
      const message = thrown(() => compile(yaml, { strict: true }));
      expect(message.length).toBeGreaterThan(500);
      expect(message.endsWith(end)).toBe(true);
      expect((await answer("/compile", yaml)).error).toEqual({ code: "COMPILE", message });
    }
    // The one that lowering refuses reads the same in the loop view's issue.
    const message = thrown(() => compile(category, { strict: true }));
    expect((await answer("/loop", category)).issues).toEqual([
      { path: [], message, code: "compile" },
    ]);
    // A long name in it is left out in the middle, and what to do is still said at the end.
    const named = JSON.stringify({ ...base, tools: [`mcp__a__${"t".repeat(9_000)}`] });
    const cut = (await answer("/compile", named)).error?.message ?? "";
    expect(cut.length).toBeLessThanOrEqual(4_000);
    expect(cut).toContain("tttt\u2026");
    expect(cut.endsWith("to bypass the gate.")).toBe(true);
  });

  test("a list of tools with very long names keeps the count of all the problems", async () => {
    const tools = Array.from({ length: 60 }, (_, i) => `noSuch${i}${"t".repeat(1_200)}`);
    const yaml = JSON.stringify({ ...base, tools });
    const { error } = await answer("/compile", yaml);
    expect(error?.code).toBe("COMPILE");
    const lines = (error?.message ?? "").split("\n");
    const more = Number(/^and (\d+) more problems$/.exec(lines.at(-1) ?? "")?.[1]);
    expect(more).toBeGreaterThan(10);
    expect(lines.length - 1 + more).toBe(60);
  }, 60_000); // Each name is compared with every builtin's, for a suggestion.

  test("a bundle's warnings are answered whole up to a limit, then counted", async () => {
    const sub = { description: "d", instructions: "i", tools: ["fetch"] };
    const spec = (name: string, subs: number) =>
      JSON.stringify({
        ...base,
        agent: {
          ...base.agent,
          sub_agents: Object.fromEntries(
            Array.from({ length: subs }, (_, i) => [`${name}${i}`, sub]),
          ),
        },
      });
    const warningsOf = async (yaml: string) =>
      ((await (await post("/compile", yaml)).json()) as { bundle: { warnings: CompileWarning[] } })
        .bundle.warnings;
    const plain = compile(spec("s", 3), { strict: true }).warnings;
    expect(plain.length).toBeGreaterThan(2);
    expect(await warningsOf(spec("s", 3))).toEqual([...plain]);
    const all = compile(spec("s", 210), { strict: true }).warnings;
    const answered = await warningsOf(spec("s", 210));
    expect(answered).toHaveLength(201);
    expect(answered.slice(0, 200)).toEqual(all.slice(0, 200));
    expect(answered.at(-1)).toEqual({
      code: "more-warnings",
      path: "",
      message: `and ${all.length - 200} more warnings`,
    });
    // Long names count towards the limit of the text as a whole.
    const long = await warningsOf(spec("n".repeat(900), 120));
    expect(JSON.stringify(long).length).toBeLessThan(120_000);
    expect(long.at(-1)?.message).toMatch(/^and \d+ more warnings$/);
  }, 30_000); // Compiles a spec with hundreds of sub-agents.

  test("nothing of a key is answered, where a message or a path is cut either", async () => {
    const secret = ["ABCDEFGHJK", "MNPQRSTUVW", "0123456789"].join("");
    for (const prefix of ["sk-ant-", "sk-", "ghp_", "gho_"]) {
      const key = `${prefix}${secret}`;
      // One key ends up across the cut of a message, one across the cut of a path's name.
      const unknown = (pad: number) =>
        JSON.stringify({ ...base, [`${"k".repeat(pad)} ${key}`]: 1 });
      const named = (pad: number) =>
        JSON.stringify({ ...base, models: { [`${"m".repeat(pad)} ${key}`]: { model: 1 } } });
      for (const yaml of [440, 445, 450, 460].map(unknown).concat([45, 55, 65, 70].map(named))) {
        for (const route of ["/compile", "/validate", "/loop"]) {
          const text = await (await post(route, yaml)).text();
          expect([prefix, route, text.includes("ABC")]).toEqual([prefix, route, false]);
        }
      }
    }
  }, 30_000); // Reads a refused spec a hundred times.

  test("an ordinary refused spec is answered in full", async () => {
    const yaml = "target: cli\nagent:\n  model: m\n";
    const message = "spec validation failed:\n  name: Required\n  agent.instructions: Required";
    const issues = [
      { path: ["name"], message: "Required", code: "invalid_type" },
      { path: ["agent", "instructions"], message: "Required", code: "invalid_type" },
    ];
    expect(await (await post("/compile", yaml)).json()).toEqual({
      error: { code: "PARSE", message },
      issues,
    });
    expect(await (await post("/validate", yaml)).json()).toEqual({
      ok: false,
      errors: [{ message }],
      issues,
    });
    expect(await (await post("/loop", yaml)).json()).toEqual({ ok: false, issues });
  });
});
