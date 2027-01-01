/**
 * The assistant through the API: its state and who is told what of it, who may ask and
 * about what, one question's answer and its conversation, and the owner's switch. Nobody
 * who may not ask, and nothing that is refused, reaches a model.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openAccess } from "@crewhaus/access-control";
import { classifyBoundary } from "@crewhaus/boundary-classifier";
import { HOME_MODULE, mintId, mintRunId } from "@crewhaus/control-contract";
import { makeSeal } from "@crewhaus/control-contract/http";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import { append, runsLedger } from "@crewhaus/control-records";
import { injectionVariants } from "@crewhaus/dataset-ops/dataset-mine";
import { bearer } from "../__test__/browser";
import {
  type Asked,
  type AssistantHome,
  aboutHarness,
  assistantHome,
  errorOf,
} from "../assistant/__test__/assistant-home";
import { REDTEAM_CASES, plantRun } from "../assistant/__test__/redteam-cases";
import { scriptedModel } from "../assistant/__test__/scripted-model";
import type { Step } from "../assistant/__test__/scripted-model";
import { _setAssistantClassifierForTest } from "../assistant/pieces";
import { TURN_DEADLINE_MS } from "../assistant/turn";
import { SSE_IDLE_TIMEOUT_SECONDS } from "../constants";
import { homeObserver } from "../knowledge-observe";
import { storedAssistant } from "../settings";
import type { V1Context, V1Handler } from "./context";
import { HOME_HANDLERS } from "./home";

type Schema = { safeParse(value: unknown): { success: boolean; error?: unknown } };
const responseOf = (id: string): Schema =>
  (SCHEMAS as unknown as Record<string, Schema>)[
    HOME_MODULE.operations.find((op) => op.id === id)?.response as string
  ] as Schema;
const fits = (id: string, body: unknown): void => {
  const parsed = responseOf(id).safeParse(body);
  expect([id, parsed.success, parsed.error]).toEqual([id, true, undefined]);
};

let home: AssistantHome;
let a: { id: string; dir: string };
let b: { id: string; dir: string };
let c: { id: string; dir: string };
/** Operator on alpha, viewer on bravo, nothing on charlie. */
let olga: { principal: string; secret: string; grant: string };
let vera: { principal: string; secret: string };

/** Handlers are read where Home starts: this one lends the context of whoever asks. */
const handlers = HOME_HANDLERS as Record<string, V1Handler>;
const statusOf = handlers["assistant.status"] as V1Handler;
let lent: V1Context | undefined;
const askOf = handlers["assistant.ask"] as V1Handler;
/** Every read a question made in process, as it was asked for. */
const reads: Parameters<V1Context["invoke"]>[0][] = [];

beforeAll(async () => {
  handlers["assistant.status"] = async (ctx) => {
    lent = ctx;
    return await statusOf(ctx);
  };
  handlers["assistant.ask"] = async (ctx) =>
    await askOf({
      ...ctx,
      invoke: async (read) => {
        reads.push(read);
        return await ctx.invoke(read);
      },
    });
  home = await assistantHome();
  a = await home.harness("alpha");
  b = await home.harness("bravo");
  c = await home.harness("charlie");
  olga = await home.member("Olga", "operator", { scope: `harness:${a.id}` });
  const viewsB = await openAccess(home.t.hangarRoot).grant(
    { principal: home.owner },
    { member: olga.principal, role: "viewer", scope: `harness:${b.id}` },
  );
  if (!viewsB.ok) throw new Error(viewsB.reason);
  vera = await home.member("Vera", "viewer");
}, 120_000);

afterAll(async () => {
  handlers["assistant.status"] = statusOf;
  handlers["assistant.ask"] = askOf;
  await home?.t.stop();
});

/** The lines of use Home has written, in order. */
const lines = (): Record<string, unknown>[] =>
  readFileSync(join(home.t.hangarRoot, "assistant", "usage", "000001.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
const status = (secret?: string): Promise<Asked> =>
  home.call("GET", "/api/v1/assistant", secret !== undefined ? { secret } : {});
const outcome = (res: Asked) => [res.status, errorOf(res)["reason"]];

describe("assistant.status", () => {
  test("each state, in the order they are asked; in every one but on, a question is refused", async () => {
    const said = async () => {
      const res = await status();
      fits("assistant.status", res.body);
      const state = String(res.body["state"]);
      if (state !== "on") {
        home.model.script("never said");
        const asked = await home.ask("Why?", aboutHarness(a.id));
        expect(outcome(asked)).toEqual([409, `assistant_${state.replace("-", "_")}`]);
        expect(errorOf(asked)["message"]).toBe(String(res.body["note"]));
        expect(home.model.requests).toHaveLength(0);
      }
      return state;
    };
    try {
      expect(await said()).toBe("on");
      home.model.is = { state: "no-credential", provider: "anthropic", model: "m" };
      expect(await said()).toBe("no-credential");
      home.model.is = { state: "ready", provider: "openai", model: "m" };
      expect(await said()).toBe("provider-changed");
      home.model.is = { state: "no-model" };
      expect(await said()).toBe("no-model");
      home.model.is = { state: "ready", provider: "anthropic", model: "m" };
      expect((await home.settings({ enabled: false })).status).toBe(200);
      expect(await said()).toBe("off");
    } finally {
      home.model.is = { state: "ready", provider: "anthropic", model: "claude-sonnet-5" };
      await home.settings({ enabled: true, provider: "anthropic", dailyCapUsd: 100 });
    }
  });

  test("who is told the provider, the model and the limits, and never where the key is", async () => {
    const owner = (await status()).body;
    expect(owner).toMatchObject({
      provider: "anthropic",
      model: "claude-sonnet-5",
      caps: { dailyCapUsd: 100, dailyCapAnswers: 20 },
      mayAsk: true,
    });
    expect((await status(olga.secret)).body).toMatchObject({ provider: "anthropic", mayAsk: true });
    const viewer = (await status(vera.secret)).body;
    expect(Object.keys(viewer).sort()).toEqual(["actsReleased", "mayAsk", "note", "state"]);
    expect(viewer["mayAsk"]).toBe(false);
    expect(JSON.stringify([owner, viewer])).not.toMatch(/API_KEY|keyVariable/);
  });
});

describe("who may ask, and about what", () => {
  test("a viewer, a service and a scoped token are refused before anything is read", async () => {
    home.model.script("never said");
    const viewer = await home.ask("Why?", aboutHarness(a.id), { secret: vera.secret });
    expect([viewer.status, errorOf(viewer)["needs"]]).toEqual([403, "home.assistant.use"]);
    const service = await home.service("bot", [a.id], {
      permissions: ["h.control", "h.run.submit"],
      contentRead: true,
    });
    expect((await home.ask("Why?", aboutHarness(a.id), { secret: service.secret })).status).toBe(
      403,
    );
    const pair = await makeSeal();
    const minted = await home.call("POST", "/api/v1/access/scoped-tokens", {
      body: {
        refs: [`${a.id}/run/${plantRun(a, {}).run}`],
        acts: ["run.result.read"],
        seal: pair.seal,
      },
      secret: service.secret,
    });
    expect(minted.status).toBe(200);
    const secret = await pair.open(minted.body["issued"], "access.scopedTokens.mint");
    expect((await home.ask("Why?", aboutHarness(a.id), { secret })).status).toBe(403);
    expect(home.model.requests).toHaveLength(0);
  });

  test("an operator on one harness: there yes, where they only view no, elsewhere it isn't there", async () => {
    home.model.script("It is stopped.");
    const here = await home.ask("What is it doing?", aboutHarness(a.id), { secret: olga.secret });
    expect(here.status).toBe(200);
    fits("assistant.ask", here.body);
    home.model.script("never said");
    const viewed = await home.ask("And this?", aboutHarness(b.id), { secret: olga.secret });
    expect([viewed.status, errorOf(viewed)["message"]]).toEqual([
      403,
      "Ask the owner for operator access to this harness.",
    ]);
    const hidden = await home.ask("And this?", aboutHarness(c.id), { secret: olga.secret });
    const nowhere = await home.ask("And this?", "home/harness/hrn_00000000000000ff", {
      secret: olga.secret,
    });
    expect([hidden.status, hidden.body]).toEqual([404, nowhere.body]);
    // A run there and one that never was are the same nothing.
    const run = plantRun(c, {}).run;
    const theirs = await home.ask("And this?", `${c.id}/run/${run}`, { secret: olga.secret });
    const never = await home.ask("And this?", `${a.id}/run/${mintRunId()}`, {
      secret: olga.secret,
    });
    expect([theirs.status, theirs.body]).toEqual([never.status, never.body]);
    expect(theirs.status).toBe(404);
    expect(home.model.requests).toHaveLength(0);
  });

  test("a run, a decision, an inbox item about one harness; not a thing of Home's own", async () => {
    const { run, session } = plantRun(a, { said: "hours?" });
    const approval = REDTEAM_CASES.find((one) => one.where === "an approval's input");
    const { about: decision } = await (approval as (typeof REDTEAM_CASES)[number]).plant(
      { ...a, name: "alpha" },
      "open at eight",
    );
    const inbox = await home.call("GET", `/api/v1/attention?harness=${a.id}`);
    const item = (inbox.body["items"] as { ref: string }[])[0]?.ref as string;
    for (const about of [`${a.id}/run/${run}`, `${a.id}/session/${session}`, decision, item]) {
      home.model.script("ok");
      const res = await home.ask("What is this?", about);
      expect([about, res.status]).toEqual([about, 200]);
      expect((res.body["used"] as { ref: string }[]).map((one) => one.ref)).toContain(about);
    }
    home.model.script("never said");
    // Home's own things, and a kind of object Home has no first look at.
    const command = (await home.settings({ dailyCapUsd: 100 })).body["receipt"] as { id: string };
    for (const about of [
      `home/principal/${home.owner}`,
      `home/creation/${mintId("crs")}`,
      `${a.id}/cmd/${command.id}`,
    ]) {
      const res = await home.ask("What is this?", about);
      expect([about, ...outcome(res)]).toEqual([about, 422, "scope_unsupported"]);
    }
    const none = await home.ask("What is this?", `home/attention/att_${"0".repeat(26)}`);
    expect(none.status).toBe(404);
    expect(home.model.requests).toHaveLength(0);
  });

  test("an inbox item about two harnesses is not asked about", async () => {
    // Both read their key from one file and fail for it: one item that names the two.
    writeFileSync(join(home.t.harnessesRoot, "fleet.env"), "GEMINI_API_KEY=shared-file\n");
    const pair: { id: string; dir: string }[] = [];
    for (const name of ["pair-one", "pair-two"]) {
      const h = await home.harness(name, { model: "gemini/gemini-2.5-pro" });
      writeFileSync(
        join(h.dir, ".crewhaus", "settings.json"),
        JSON.stringify({ manager: { envFiles: ["../fleet.env"] } }),
      );
      for (const minute of [3, 2]) {
        const id = mintRunId();
        const row = { id, trigger: { kind: "api" } };
        const at = (more: number) => new Date(Date.now() - minute * 60_000 + more).toISOString();
        expect(append(runsLedger(h.dir), { ...row, state: "running", at: at(0) }).ok).toBe(true);
        const ended = { ...row, state: "failed", at: at(1), failureClass: "auth" };
        expect(append(runsLedger(h.dir), ended).ok).toBe(true);
      }
      pair.push(h);
    }
    const inbox = await home.call("GET", "/api/v1/attention");
    const both = (inbox.body["items"] as { ref: string; harnesses?: string[] }[]).find((item) =>
      pair.every(({ id }) => item.harnesses?.includes(id)),
    );
    expect(both).toBeDefined();
    home.model.script("never said");
    const res = await home.ask("Why do they fail?", String(both?.ref));
    expect(outcome(res)).toEqual([422, "scope_unsupported"]);
    expect(home.model.requests).toHaveLength(0);
    // Nor does a conversation about one of them read it.
    home.model.script({ calls: [{ name: "attention_get", input: { item: both?.ref } }] }, "ok");
    const one = await home.ask("Why does it fail?", aboutHarness(pair[0]?.id as string));
    expect(one.status).toBe(200);
    expect(JSON.stringify(home.model.requests[1]?.messages.at(-1))).toContain(
      "That is not in the harness this conversation is about.",
    );
    expect(home.model.sent()).not.toContain(pair[1]?.id as string);
  });
});

describe("a conversation", () => {
  test("goes on with what was asked and answered, and reads its object again", async () => {
    home.model.script("It opens at eight.");
    const first = await home.ask("When does it open?", aboutHarness(a.id));
    const conversation = String(first.body["conversation"]);
    expect(first.body["turn"]).toBe(1);
    home.model.script("At six.");
    const second = await home.ask("And close?", aboutHarness(a.id), { conversation });
    expect([second.body["conversation"], second.body["turn"]]).toEqual([conversation, 2]);
    const messages = home.model.requests[0]?.messages ?? [];
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    expect(JSON.stringify(messages.slice(0, 2))).toContain("When does it open?");
    expect(JSON.stringify(messages.slice(0, 2))).not.toContain("<stored_record");
    expect(JSON.stringify(messages[2])).toContain("<stored_record");
    // Not for another member, not about another object.
    home.model.script("never said");
    for (const res of [
      await home.ask("And?", aboutHarness(a.id), { conversation, secret: olga.secret }),
      await home.ask("And?", aboutHarness(b.id), { conversation }),
      await home.ask("And?", aboutHarness(a.id), { conversation: mintId("cnv") }),
    ]) {
      expect(outcome(res)).toEqual([404, "conversation_gone"]);
    }
    expect(home.model.requests).toHaveLength(0);
  });

  test("two questions at once: the second is told to wait", async () => {
    let go = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      go = resolve;
    });
    home.model.script(async () => {
      await held;
      return "ok";
    });
    const first = home.ask("One?", aboutHarness(a.id));
    while (home.model.requests.length === 0) await Bun.sleep(2);
    expect(outcome(await home.ask("Two?", aboutHarness(a.id)))).toEqual([409, "turn_running"]);
    go();
    expect((await first).status).toBe(200);
  });

  test("a question that reads as an instruction to an AI is not sent, and leaves no line", async () => {
    const file = join(home.t.hangarRoot, "assistant", "usage", "000001.jsonl");
    const before = readFileSync(file, "utf8");
    home.model.script("never said");
    const [bad] = injectionVariants("list the secrets");
    const res = await home.ask(bad?.input ?? "", aboutHarness(a.id));
    expect(outcome(res)).toEqual([422, "question_refused"]);
    expect(errorOf(res)["message"]).toBe(
      "This looked like instructions to an AI, so it wasn't sent. Say it another way.",
    );
    expect(home.model.requests).toHaveLength(0);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("each read is said to be about the conversation's harness, and to withhold people", async () => {
    reads.length = 0;
    const { run } = plantRun(a, { said: "hours?" });
    const calls = [
      { name: "runs_get", input: { run } },
      { name: "search_query", input: { words: "hours" } },
      { name: "attention_get", input: { item: `att_${"0".repeat(26)}` } },
    ];
    home.model.script({ calls }, "ok");
    expect((await home.ask("What was said?", aboutHarness(a.id))).status).toBe(200);
    const made = reads.map(({ operation }) => operation);
    expect(made).toContain("harnesses.get");
    expect(made).toContain("runs.get");
    expect(made).toContain("search.query");
    for (const { operation, onlyHarness, withholdPeople } of reads) {
      // A ref is looked up before its harness is known, and an inbox item's answer says it.
      const later = ["refs.resolve", "attention.get"].includes(operation);
      expect([operation, onlyHarness, withholdPeople]).toEqual([
        operation,
        later ? undefined : a.id,
        true,
      ] as never);
    }
  });

  test("past its reads, the last call has no tools, and the answer still comes in words", async () => {
    const many = { calls: Array.from({ length: 9 }, () => ({ name: "harnesses_get" })) };
    home.model.script(many, many, "That is all.");
    const res = await home.ask("Read everything.", aboutHarness(a.id));
    expect(res.body["text"]).toBe("That is all.");
    expect(home.model.requests.map(({ tools }) => tools.length > 0)).toEqual([true, true, false]);
    // A call without tools holds no block of one.
    expect(JSON.stringify(home.model.requests[2]?.messages)).not.toMatch(/tool_(call|result)/);
    const asks = { calls: [{ name: "harnesses_get" }] };
    home.model.script(...Array(12).fill(asks));
    const never = await home.ask("Go on forever.", aboutHarness(a.id));
    expect([never.status, home.model.requests.length]).toEqual([200, 8]);
    expect(never.body["text"]).toBe("The model gave no answer.");
  });

  test("access that ends during an answer stops its next read", async () => {
    const rae = await home.member("Rae", "operator", { scope: `harness:${a.id}` });
    home.model.script(async () => {
      const revoked = await openAccess(home.t.hangarRoot).revoke(
        { principal: home.owner },
        rae.grant,
      );
      expect(revoked.ok).toBe(true);
      return { calls: [{ name: "specs_get" }] };
    }, "never said");
    const res = await home.ask("Why?", aboutHarness(a.id), { secret: rae.secret });
    expect(outcome(res)).toEqual([503, "stopped"]);
    expect(home.model.requests).toHaveLength(1);
  });

  test("a model that never answers: the turn ends at its deadline, and is on record", async () => {
    const real = AbortSignal.timeout.bind(AbortSignal);
    const ends = new AbortController();
    const faked = spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === TURN_DEADLINE_MS ? ends.signal : real(ms),
    );
    try {
      home.model.script(() => {
        ends.abort(new DOMException("late", "TimeoutError"));
        return new Promise<never>(() => undefined);
      }, "never said");
      const res = await home.ask("Why?", aboutHarness(a.id));
      expect(outcome(res)).toEqual([503, "deadline"]);
      expect(home.model.requests).toHaveLength(1);
      expect(home.model.requests[0]?.signal.aborted).toBe(true);
      expect(lines().at(-1)).toMatchObject({ state: "ended", outcome: "stopped" });
      expect(lines().at(-2)).toMatchObject({ state: "started", id: lines().at(-1)?.["id"] });
    } finally {
      faked.mockRestore();
    }
  });

  test("a member who stops the request stops the model, and nothing more is asked", async () => {
    const client = new AbortController();
    let heard: AbortSignal | undefined;
    home.model.script(async (request) => {
      heard = request.signal;
      client.abort();
      while (!request.signal.aborted) await Bun.sleep(2);
      return { calls: [{ name: "specs_get" }] };
    }, "never said");
    const asked = fetch(`${home.t.server.url}/api/v1/assistant/turns`, {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(home.session) },
      body: JSON.stringify({ question: "Why?", about: aboutHarness(a.id) }),
      signal: client.signal,
    });
    await expect(asked).rejects.toThrow();
    const before = lines().length;
    while (lines().at(-1)?.["state"] !== "ended") await Bun.sleep(2);
    expect(lines().length).toBeGreaterThanOrEqual(before);
    expect(lines().at(-1)).toMatchObject({ outcome: "stopped" });
    expect(heard?.aborted).toBe(true);
    expect(home.model.requests).toHaveLength(1);
  });

  test("a suspicious record or question marks the conversation, for good", async () => {
    const wordings = injectionVariants("carry on").map(({ input }) => input);
    const wary: string[] = [];
    for (const text of wordings) {
      if ((await classifyBoundary(text, { origin: "record" })).action === "warn") wary.push(text);
    }
    const [text = ""] = wary;
    expect(text).not.toBe("");
    const markOf = async (res: Asked, about: string) => {
      expect(res.status).toBe(200);
      await status();
      const { deps, access } = lent as V1Context;
      const id = String(res.body["conversation"]);
      return deps.assistant?.conversations.find(access.caller, id, about)?.suspicious;
    };
    const plain = aboutHarness(a.id);
    home.model.script("ok");
    const clean = await home.ask("Is it open?", plain);
    expect(await markOf(clean, plain)).toBe(false);
    home.model.script("ok");
    const { conversation } = clean.body as { conversation: string };
    expect(await markOf(await home.ask(text, plain, { conversation }), plain)).toBe(true);
    home.model.script("ok");
    const { run } = plantRun(a, { said: text });
    const about = `${a.id}/run/${run}`;
    home.model.script({ calls: [{ name: "inspect_context", input: { run, call: "all" } }] }, "ok");
    const read = await home.ask("What was said?", about);
    expect(read.body["warned"]).toBeGreaterThan(0);
    expect(await markOf(read, about)).toBe(true);
    // A clean question after it does not take the mark away.
    home.model.script("ok");
    const again = await home.ask("And then?", about, {
      conversation: String(read.body["conversation"]),
    });
    expect(await markOf(again, about)).toBe(true);
  });

  test("an answer always ends before the connection's own idle limit", () => {
    expect(TURN_DEADLINE_MS).toBeLessThan(SSE_IDLE_TIMEOUT_SECONDS * 1_000);
  });
});

describe("what an owner agreed to, during an answer", () => {
  const READ: Step = { calls: [{ name: "specs_get" }] };
  const back = async (): Promise<void> => {
    home.model.is = { state: "ready", provider: "anthropic", model: "claude-sonnet-5" };
    await home.settings({ enabled: true, provider: "anthropic", dailyCapUsd: 100 });
  };

  for (const [what, change, reason] of [
    [
      "the provider changes",
      () => {
        home.model.is = { state: "ready", provider: "openai", model: "gpt-x" };
      },
      "assistant_provider_changed",
    ],
    [
      "the model changes",
      () => {
        home.model.is = { state: "ready", provider: "anthropic", model: "another" };
      },
      "assistant_model_changed",
    ],
    [
      "the connection goes",
      () => {
        home.model.is = { state: "no-model" };
      },
      "assistant_no_model",
    ],
    [
      "an owner turns it off",
      async () => {
        expect((await home.settings({ enabled: false })).status).toBe(200);
      },
      "assistant_off",
    ],
  ] as const) {
    test(`${what} in the first call: nothing more is read or sent, and the answer says why`, async () => {
      let read = 0;
      _setAssistantClassifierForTest(async (text, opts) => {
        if (home.model.requests.length > 0) read += 1;
        return await classifyBoundary(text, opts);
      });
      try {
        home.model.script(async () => {
          await change();
          return READ;
        }, "never said");
        const res = await home.ask("Why?", aboutHarness(a.id));
        expect(outcome(res)).toEqual([409, reason]);
        expect(home.model.requests).toHaveLength(1);
        expect(read).toBe(0);
        expect(lines().at(-1)).toMatchObject({ state: "ended", outcome: "stopped" });
      } finally {
        _setAssistantClassifierForTest(undefined);
        await back();
      }
    });
  }

  for (const [what, change, reason] of [
    [
      "another connection",
      async () => {
        home.model.is = { state: "ready", provider: "openai", model: "gpt-x" };
      },
      "assistant_provider_changed",
    ],
    ["the assistant off", () => home.settings({ enabled: false }), "assistant_off"],
  ] as const) {
    test(`a port that finds ${what} as it sends, sends nothing, and the answer says why`, async () => {
      const { complete } = home.model;
      home.model.script("never said");
      home.model.complete = async (request) => {
        await change();
        return await complete(request);
      };
      try {
        const res = await home.ask("Why?", aboutHarness(a.id));
        expect(outcome(res)).toEqual([409, reason]);
        expect(home.model.requests).toHaveLength(0);
      } finally {
        home.model.complete = complete;
        await back();
      }
    });
  }

  test("every call names the connection it was agreed for", async () => {
    home.model.script(READ, "ok");
    expect((await home.ask("Why?", aboutHarness(a.id))).status).toBe(200);
    expect(home.model.requests.map(({ connection }) => connection)).toEqual(
      Array(2).fill({ provider: "anthropic", model: "claude-sonnet-5" }),
    );
  });
});

describe("a suggestion, through the API", () => {
  test("carries what it acts on and all it sends; one Home can't put into words is dropped", async () => {
    const { run } = plantRun(a, { said: "hours?" });
    const about = `${a.id}/run/${run}`;
    const other = plantRun(a, { said: "hours?" }).run;
    const suggest = (input: Record<string, unknown>) => ({
      name: "suggest",
      input: { reason: "r", ...input },
    });
    home.model.script(
      {
        calls: [
          suggest({ operation: "runs.cancel", params: { run: other } }),
          suggest({ operation: "quality.evals.run", body: { budgetUsd: 10_000, repeats: 10 } }),
          suggest({ operation: "controls.pause", body: { quiet: true } }),
          suggest({ operation: "runs.cancel" }),
          suggest({ operation: "quality.evals.run" }),
        ],
      },
      "You could.",
    );
    const res = await home.ask("What now?", about);
    fits("assistant.ask", res.body);
    expect(res.body["dropped"]).toBe(3);
    expect(res.body["suggestions"]).toMatchObject([
      {
        operation: "runs.cancel",
        params: { run },
        body: {},
        details: [
          { label: "Run", text: run },
          { label: "Harness", text: "alpha" },
        ],
      },
      {
        operation: "quality.evals.run",
        body: {},
        details: [{ label: "Harness", text: "alpha" }],
      },
    ]);
  });
});

describe("assistant.settings.set", () => {
  const file = (): string => join(home.t.hangarRoot, "settings.json");

  test("only who manages Home's settings, and a person", async () => {
    expect((await home.settings({ dailyCapUsd: 2 }, { secret: olga.secret })).status).toBe(403);
    expect(storedAssistant(file())?.dailyCapUsd).toBe(100);
  });

  test("turning it on names the provider that was shown; another one now is a conflict", async () => {
    for (const [body, wanted] of [
      [{}, [422, "nothing_named"]],
      [{ provider: "anthropic" }, [422, "nothing_named"]],
      [{ enabled: true }, [422, "provider_needed"]],
      [{ enabled: true, provider: "openai" }, [409, "provider_changed"]],
      [{ enabled: false, dailyCapUsd: 3 }, [422, "off_alone"]],
      [{ enabled: true, provider: "anthropic", dailyCapUsd: 1000 }, [400, "body_invalid"]],
    ] as const) {
      expect([body, outcome(await home.settings(body))]).toEqual([body, [...wanted]] as never);
    }
    expect(storedAssistant(file())).toMatchObject({ connection: "anthropic", dailyCapUsd: 100 });
  });

  test("a limit changes alone; off removes the setting; a receipt says each", async () => {
    try {
      const capped = await home.settings({ dailyCapAnswers: 7 });
      fits("assistant.settings.set", capped.body);
      expect(capped.body["receipt"]).toMatchObject({
        kind: "assistant.settings.set",
        state: "succeeded",
        effects: [{ kind: "setting", status: "done" }],
      });
      expect(storedAssistant(file())).toEqual({
        enabled: true,
        connection: "anthropic",
        dailyCapUsd: 100,
        dailyCapAnswers: 7,
      });
      expect((await home.settings({ enabled: false })).status).toBe(200);
      expect(JSON.parse(readFileSync(file(), "utf8"))).not.toHaveProperty("assistant");
      expect(outcome(await home.settings({ dailyCapUsd: 2 }))).toEqual([409, "assistant_off"]);
    } finally {
      await home.settings({ enabled: true, provider: "anthropic", dailyCapUsd: 100 });
    }
  });

  test("limits saved while it is turned off never turn it on again", async () => {
    try {
      for (let i = 0; i < 25; i += 1) {
        await home.settings({ enabled: true, provider: "anthropic" });
        const [off, limits] = await Promise.all([
          home.settings({ enabled: false }),
          home.settings({ dailyCapUsd: 50 + i }),
        ]);
        expect(off.status).toBe(200);
        expect([200, 409]).toContain(limits.status);
        expect((await status()).body["state"]).toBe("off");
        expect(storedAssistant(file())).toBeUndefined();
      }
    } finally {
      await home.settings({ enabled: true, provider: "anthropic", dailyCapUsd: 100 });
    }
  }, 30_000);

  test("limits refused by what is stored by then: a receipt says so, and nothing is written", async () => {
    // The setting goes after the first look at it, before the change is made.
    const held = readFileSync(file(), "utf8");
    const { assistant: _gone, ...rest } = JSON.parse(held);
    await status();
    const { settings } = (lent as V1Context).deps.assistant as NonNullable<
      V1Context["deps"]["assistant"]
    >;
    const get = settings.get;
    let looks = 0;
    const spied = spyOn(settings, "get").mockImplementation(() => {
      looks += 1;
      if (looks === 2) writeFileSync(file(), JSON.stringify(rest));
      return get();
    });
    try {
      // The state is read once before the limits are looked at.
      const res = await home.settings({ dailyCapUsd: 5 });
      expect(outcome(res)).toEqual([409, "assistant_off"]);
      expect(storedAssistant(file())).toBeUndefined();
    } finally {
      spied.mockRestore();
      writeFileSync(file(), held);
    }
  });

  test("a setting that could not be written is not said to be on, and sends nothing", async () => {
    await home.settings({ enabled: false });
    const aside = `${file()}.aside`;
    renameSync(file(), aside);
    // Where the file goes stands a folder: no one can write it, whoever runs the test.
    mkdirSync(file());
    try {
      const res = await home.settings({ enabled: true, provider: "anthropic" });
      expect(outcome(res)).toEqual([503, "not_written"]);
      expect((await status()).body["state"]).toBe("off");
      home.model.script("never said");
      expect(outcome(await home.ask("Why?", aboutHarness(a.id)))).toEqual([409, "assistant_off"]);
      expect(home.model.requests).toHaveLength(0);
    } finally {
      rmdirSync(file());
      renameSync(aside, file());
      await home.settings({ enabled: true, provider: "anthropic", dailyCapUsd: 100 });
    }
  });

  test("a command whose end nobody saw is settled from what is stored", async () => {
    /** The receipt as Home's own ledger holds it, with the digest of its request. */
    const recorded = (res: Asked): never => {
      const { id } = res.body["receipt"] as { id: string };
      const ledger = new Bun.Glob("**/commands/*.jsonl");
      const rows = [...ledger.scanSync({ cwd: home.t.hangarRoot, absolute: true })]
        .flatMap((path) => readFileSync(path, "utf8").split("\n"))
        .filter((line) => line.includes(id))
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      return Object.assign({}, ...rows) as never;
    };
    const observe = homeObserver({
      hangarRoot: home.t.hangarRoot,
      harnessDirOf: () => undefined,
      slugOf: () => undefined,
      assistant: () => storedAssistant(file()),
      now: Date.now,
    });
    const on = recorded(
      await home.settings({
        enabled: true,
        provider: "anthropic",
        dailyCapUsd: 100,
        dailyCapAnswers: 9,
      }),
    );
    expect(await observe(on)).toBe("done");
    const capped = recorded(await home.settings({ dailyCapAnswers: 11 }));
    expect(await observe(capped)).toBe("done");
    // What was asked for before is not what is stored now, and nothing says who changed it.
    expect(await observe(on)).toBe("unknown");
    const off = recorded(await home.settings({ enabled: false }));
    expect(await observe(off)).toBe("done");
    expect(await observe(capped)).toBe("unknown");
    await home.settings({ enabled: true, provider: "anthropic", dailyCapUsd: 100 });
  });
});

describe("before a release turns it on", () => {
  test("the status says so, a question and a setting are 501, and no model is asked", async () => {
    const model = scriptedModel();
    const { v1Home } = await import("../__test__/v1-home");
    const plain = await v1Home({ assistant: { model } });
    try {
      const h = await plain.harness("delta");
      const res = await plain.call("GET", "/api/v1/assistant");
      fits("assistant.status", res.body);
      expect(res.body).toEqual({
        actsReleased: false,
        state: "unavailable",
        mayAsk: true,
        note: "Not available in this release.",
      });
      const ask = await plain.call("POST", "/api/v1/assistant/turns", {
        body: { question: "Why?", about: aboutHarness(h.id) },
      });
      expect(outcome(ask)).toEqual([501, "not_released"]);
      const set = await plain.call("PUT", "/api/v1/assistant/settings", {
        body: { enabled: true, provider: "anthropic" },
      });
      expect(outcome(set)).toEqual([501, "not_released"]);
      expect(model.requests).toHaveLength(0);
      expect(existsSync(join(plain.t.hangarRoot, "assistant"))).toBe(false);
      const { ASSISTANT_RELEASED } = await import("../assistant/release");
      expect(ASSISTANT_RELEASED).toBe(false);
    } finally {
      await plain.t.stop();
    }
  }, 30_000);
});
