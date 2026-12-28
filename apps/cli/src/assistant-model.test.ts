/**
 * The model port Home's assistant asks through: what environment an adapter is built from,
 * that Home's own is never written to, that nothing goes to a connection a call was not agreed
 * for, and that a changed key or address is used by the next one. The provider is a fake on loopback.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODEL_CONNECTION_PROVIDERS, type ModelConnection } from "@crewhaus/access-control";
import { clearAdapterCache, modelEndpointOf } from "@crewhaus/model-router";
import { type FakeModel, fakeModel } from "../../../packages/service-fakes/src";
import { type AssistantModel, adapterEnvOf, assistantModel } from "./assistant-model";

/** Words joined at run time: no value here is a credential. */
const FIRST = ["first", "fixture", "value"].join("-");
const SECOND = ["second", "fixture", "value"].join("-");

let root: string;
let one: FakeModel;
let two: FakeModel;
/** Stands before `one` and notes the key each request carries, which a fake never keeps. */
let door: ReturnType<typeof Bun.serve>;
const keys: (string | null)[] = [];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "assistant-model-"));
  const reply = {
    content: [
      { type: "text" as const, text: "Looking." },
      { type: "tool_use" as const, id: "tu_9", name: "runs_list", input: { limit: 2 } },
    ],
  };
  one = fakeModel({ defaultReply: reply });
  two = fakeModel({ defaultReply: "From the other address." });
  // An address left out would send these calls to the provider itself.
  for (const { url } of [one, two]) {
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error(`not on loopback: ${url}`);
  }
  door = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      keys.push(req.headers.get("x-api-key"));
      const { pathname } = new URL(req.url);
      return await fetch(`${one.url}${pathname}`, {
        method: req.method,
        headers: req.headers,
        body: await req.text(),
      });
    },
  });
});
afterEach(() => clearAdapterCache());
afterAll(async () => {
  rmSync(root, { recursive: true, force: true });
  await door.stop();
  await one.stop();
  await two.stop();
});

const connect = (model: unknown): void =>
  writeFileSync(join(root, "settings.json"), JSON.stringify({ version: 1, model }));

const asking = (more: Partial<Parameters<AssistantModel["complete"]>[0]> = {}) => ({
  connection: { provider: "anthropic", model: "claude-sonnet-5" },
  stillAgreed: () => true,
  system: "Be brief.",
  messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "Why?" }] }],
  tools: [],
  maxTokens: 100,
  signal: new AbortController().signal,
  ...more,
});

describe("ready", () => {
  test("no connection, one whose key is not set, and one that can be asked", () => {
    const env: Record<string, string | undefined> = {};
    const port = assistantModel(root, env);
    expect(port.ready()).toEqual({ state: "no-model" });
    connect({ provider: "groq", model: "llama-4", keyVariable: "TEAM_VALUE" });
    expect(port.ready()).toEqual({ state: "no-credential", provider: "groq", model: "llama-4" });
    env["TEAM_VALUE"] = FIRST;
    const ready = port.ready();
    expect(ready).toEqual({ state: "ready", provider: "groq", model: "llama-4" });
    // Where the key is, and the key, are nobody's to know.
    expect(JSON.stringify(ready)).not.toMatch(/TEAM_VALUE|fixture/);
  });
});

describe("the environment an adapter is built from", () => {
  test("the key under the provider's own name, its base URL when set, and nothing else", () => {
    const planted = {
      TEAM_VALUE: FIRST,
      ANTHROPIC_API_KEY: SECOND,
      ANTHROPIC_AUTH_TOKEN: SECOND,
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
      OPENAI_BASE_URL: "http://127.0.0.1:8",
      HOME_ONLY: "home",
      PATH: "/bin",
    };
    const keyVariable = "TEAM_VALUE";
    expect(adapterEnvOf({ provider: "anthropic", model: "m", keyVariable }, planted)).toEqual({
      ANTHROPIC_API_KEY: FIRST,
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
    });
    expect(adapterEnvOf({ provider: "openai", model: "m", keyVariable }, planted)).toEqual({
      OPENAI_API_KEY: FIRST,
      OPENAI_BASE_URL: "http://127.0.0.1:8",
    });
    expect(adapterEnvOf({ provider: "mistral", model: "m", keyVariable }, planted)).toEqual({
      MISTRAL_API_KEY: FIRST,
    });
    expect(
      adapterEnvOf(
        { provider: "anthropic", model: "m", keyVariable },
        { TEAM_VALUE: FIRST, ANTHROPIC_BASE_URL: "" },
      ),
    ).toEqual({ ANTHROPIC_API_KEY: FIRST });
  });
});

describe("the address a provider is asked at", () => {
  test("for each provider that can be connected, the one Home's own environment moves it to", () => {
    const moved = {
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
      OPENAI_BASE_URL: "http://127.0.0.1:8",
      GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:7",
    };
    const hosts: string[] = [];
    for (const provider of Object.keys(MODEL_CONNECTION_PROVIDERS)) {
      const connection = { provider, model: "m-1", keyVariable: "TEAM_VALUE" } as ModelConnection;
      const name = provider === "anthropic" ? "claude-sonnet-5" : `${provider}/m-1`;
      const keyName = MODEL_CONNECTION_PROVIDERS[connection.provider];
      const whole = { ...moved, [keyName]: FIRST };
      const own = adapterEnvOf(connection, { ...moved, TEAM_VALUE: FIRST });
      expect([provider, modelEndpointOf(name, own)]).toEqual([
        provider,
        modelEndpointOf(name, whole),
      ]);
      if (modelEndpointOf(name, whole).host === "127.0.0.1") hosts.push(provider);
    }
    // The router reads one for these, so a provider added to it is held to the same here.
    expect(hosts).toEqual(["anthropic", "openai", "gemini"]);
  });
});

describe("a call", () => {
  test("to a connection changed since it was agreed sends nothing", async () => {
    const env = { TEAM_VALUE: FIRST, ANTHROPIC_BASE_URL: one.url, OPENAI_BASE_URL: two.url };
    const port = assistantModel(root, env);
    const from = [one.count(), two.count()];
    for (const changed of [
      { provider: "openai", model: "gpt-5" },
      { provider: "anthropic", model: "claude-opus-5" },
    ]) {
      connect({ provider: "anthropic", model: "claude-sonnet-5", keyVariable: "TEAM_VALUE" });
      const { provider, model } = port.ready();
      const agreed = { provider: String(provider), model: String(model) };
      connect({ ...changed, keyVariable: "TEAM_VALUE" });
      await expect(port.complete(asking({ connection: agreed }))).rejects.toThrow("agreed for");
      // Changed once the adapter's environment is made, it is not sent either.
      connect({ ...agreed, keyVariable: "TEAM_VALUE" });
      const moving = {
        TEAM_VALUE: FIRST,
        get ANTHROPIC_BASE_URL() {
          connect({ ...changed, keyVariable: "TEAM_VALUE" });
          return one.url;
        },
      };
      const late = assistantModel(root, moving).complete(asking({ connection: agreed }));
      await expect(late).rejects.toThrow("agreed for");
    }
    // Turned off, or stopped, once the adapter is loaded.
    connect({ provider: "anthropic", model: "claude-sonnet-5", keyVariable: "TEAM_VALUE" });
    await expect(port.complete(asking({ stillAgreed: () => false }))).rejects.toThrow("no longer");
    expect([one.count(), two.count()]).toEqual(from);
  });

  test("goes to the address Home's environment names, and changes nothing in it", async () => {
    connect({ provider: "anthropic", model: "claude-sonnet-5", keyVariable: "TEAM_VALUE" });
    const env = { TEAM_VALUE: FIRST, ANTHROPIC_BASE_URL: one.url, HOME_ONLY: "home" };
    const before = [JSON.stringify(process.env), JSON.stringify(env)];
    const answer = await assistantModel(root, env).complete(
      asking({
        messages: [
          { role: "user", content: [{ type: "text", text: "Why?" }] },
          {
            role: "assistant",
            content: [
              { type: "text", text: "  " },
              { type: "tool_call", id: "tu_1", name: "runs_get", input: { run: "r" } },
            ],
          },
          { role: "user", content: [{ type: "tool_result", id: "tu_1", text: "It failed." }] },
        ],
        tools: [{ name: "runs_list", description: "Runs.", inputSchema: { type: "object" } }],
      }),
    );
    expect(answer).toEqual({
      blocks: [
        { type: "text", text: "Looking." },
        { type: "tool_call", id: "tu_9", name: "runs_list", input: { limit: 2 } },
      ],
      provider: "anthropic",
      model: "claude-sonnet-5",
      usage: { inputTokens: expect.any(Number), outputTokens: expect.any(Number) },
    });
    const sent = one.requests().at(-1)?.body as Record<string, unknown>;
    expect(sent["tools"]).toMatchObject([{ name: "runs_list", description: "Runs." }]);
    expect(JSON.stringify(sent["messages"])).toContain('"tool_use_id":"tu_1"');
    expect(JSON.stringify(sent["messages"])).not.toContain('"text":"  "');
    expect([JSON.stringify(process.env), JSON.stringify(env)]).toEqual(before as never);
  });

  test("uses a key and an address changed since the last one", async () => {
    connect({ provider: "anthropic", model: "claude-sonnet-5", keyVariable: "TEAM_VALUE" });
    const env: Record<string, string> = {
      TEAM_VALUE: FIRST,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${door.port}`,
    };
    const port = assistantModel(root, env);
    await port.complete(asking());
    env["TEAM_VALUE"] = SECOND;
    await port.complete(asking());
    expect(keys).toEqual([FIRST, SECOND]);
    const from = one.count();
    env["ANTHROPIC_BASE_URL"] = two.url;
    const answer = await port.complete(asking());
    expect(answer.blocks).toEqual([{ type: "text", text: "From the other address." }]);
    expect([one.count(), two.count()]).toEqual([from, 1]);
    // And a connection the owner removed is asked nothing.
    connect(undefined);
    await expect(port.complete(asking())).rejects.toThrow("names no key");
    expect([one.count(), two.count()]).toEqual([from, 1]);
  });
});
