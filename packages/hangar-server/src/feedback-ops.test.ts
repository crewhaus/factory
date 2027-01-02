/**
 * The growth loops' rules, each pinned by the failure it prevents:
 *
 *   - the distill WATERMARK travels with the unprocessed count ("N new
 *     ratings" without the timestamp it counts from is a guess);
 *   - reading ratings never evicts a transcript (raw JSONL, never a store
 *     `list()`), and free text is masked;
 *   - "Distill now" RUNS the verb — it does not pretend to toggle
 *     `autoDistill`, which the shipped runtime honours only from the CLI;
 *   - channel reactions carry their PRECONDITION: a `thread` sessionKey
 *     collects nothing, and the panel says so;
 *   - the advice feed is advisory, tiers each proposal, and refuses to write
 *     a human-owned path — routing it to `crewhaus propose` instead;
 *   - the tier is the editor's answer, so a security surface is human-owned
 *     even where the optimizer may tune it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isOptimizable } from "@crewhaus/spec-patch";
import { specRev } from "@crewhaus/spec-patch/commit";
import { sessionKeyOf, tierFor } from "./feedback-ops";
import { feedbackRecord, logLine, makeFixtureHarness } from "./fixture";
import { classifyPath, isAutoTunable } from "./spec-edit";
import { type TestServer, bootTestServer } from "./testkit";

const NOW = Date.parse("2026-08-03T00:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const DAY = 86_400_000;

const servers: TestServer[] = [];
afterEach(async () => {
  while (servers.length > 0) await (servers.pop() as TestServer).stop();
});

function boot(): TestServer {
  const t = bootTestServer({ now: () => NOW });
  servers.push(t);
  return t;
}

async function register(t: TestServer, dir: string): Promise<string> {
  const { body } = await t.api("/api/harnesses", { method: "POST", body: JSON.stringify({ dir }) });
  return (body["entry"] as { id: string }).id;
}

function write(dir: string, relative: readonly string[], body: string): void {
  const path = join(dir, ...relative);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
}

/** What a confirm sends back of the preview it answers. */
const confirmOf = (preview: Record<string, unknown>) => ({
  confirm: true,
  expectedRev: preview["rev"],
  proposalRev: preview["proposalRev"],
});

/** A harness with ratings in both sinks, a distill watermark, a few-shot
 *  pool, a generated FAQ skill, lessons, and an advice feed carrying one
 *  auto-tunable proposal, one human-owned proposal, and one on a security
 *  surface the optimizer may tune. */
function loopHarness(t: TestServer, specExtra?: string): string {
  const dir = makeFixtureHarness(join(t.harnessesRoot, "loop"), {
    specName: "loop",
    sessions: [
      {
        id: "sess_00000000000000aa",
        updatedAt: iso(NOW - DAY),
        log: [
          logLine("user_message", { content: "hello" }, iso(NOW - DAY)),
          logLine(
            "user_feedback",
            feedbackRecord("sess_00000000000000aa", 1, "up", iso(NOW - DAY)),
            iso(NOW - DAY),
          ),
        ],
      },
    ],
    feedback: {
      web: [
        feedbackRecord("sess_00000000000000ab", 1, "down", iso(NOW - 3 * DAY)),
        feedbackRecord("sess_00000000000000ac", 2, "up", iso(NOW - 1 * DAY)),
      ],
    },
  });
  // A spec that ROUND-TRIPS through `@crewhaus/spec-patch`. The shared
  // fixture writes `instructions:` at the document root, which `parseSpec`
  // rejects for a cli target — so any handler that re-validates an edited
  // spec (advice apply, and every spec write) cannot be exercised against
  // the default fixture spec at all. This one nests it under `agent:`.
  write(
    dir,
    ["crewhaus.yaml"],
    [
      "name: loop",
      "target: cli",
      "agent:",
      "  model: anthropic/claude-sonnet-4",
      "  instructions: |",
      "    You are a fixture. Answer briefly.",
      ...(specExtra !== undefined ? [specExtra] : []),
      "",
    ].join("\n"),
  );
  write(
    dir,
    [".crewhaus", "feedback", ".distill-state.json"],
    `${JSON.stringify({
      schemaVersion: 1,
      lastProcessedTs: iso(NOW - 2 * DAY),
      processedCount: 1,
    })}\n`,
  );
  write(
    dir,
    [".crewhaus", "fewshot", "loop.jsonl"],
    `${JSON.stringify({
      input: "how do I deploy",
      expected_output: "run crewhaus deploy",
      metadata: { source: "harvested", user_rating: 1 },
    })}\n`,
  );
  write(dir, [".crewhaus", "skills", "faq", "SKILL.md"], "# FAQ\n- how do I deploy?\n");
  write(dir, ["LESSONS.md"], "# Lessons\n<!-- crewhaus:lessons -->\n- prefer short answers\n");
  write(dir, [".crewhaus", "preferences", "max.md"], "- answers in bullet points\n");
  write(
    dir,
    [".crewhaus", "advice", "suggestions.json"],
    `${JSON.stringify({
      generatedAt: iso(NOW - DAY),
      sessionIds: ["sess_00000000000000aa"],
      suggestions: [
        {
          findingId: "adv_instructions",
          severity: "warn",
          summary: "the agent repeats itself on follow-ups",
          patch: {
            target: "cli",
            path: ["agent", "instructions"],
            op: "replace",
            value: "You are a fixture. Answer briefly and never repeat yourself.",
            rationale: "observed repetition across 3 sessions",
          },
        },
        {
          findingId: "adv_model",
          severity: "info",
          summary: "a cheaper model would do",
          patch: {
            target: "cli",
            path: ["agent", "model"],
            op: "replace",
            value: "anthropic/claude-haiku-4",
            rationale: "the roster is human-owned",
          },
        },
        {
          findingId: "adv_transaction_policy",
          severity: "warn",
          summary: "the on-chain ceiling looks tight",
          patch: {
            target: "cli",
            path: ["transaction_policy"],
            op: "replace",
            value: { maxValueWei: "1000", allowedContracts: [] },
            rationale: "observed spend near the ceiling",
          },
        },
      ],
    })}\n`,
  );
  return dir;
}

describe("pure feedback rules", () => {
  test("the tier is the editor's answer, so a security surface is human-owned where the optimizer may tune it", () => {
    for (const path of [
      ["transaction_policy"],
      ["transaction_policy", "maxValueWei"],
      ["security", "justification"],
      ["agent", "model_pool", "learning"],
    ]) {
      // Inside the optimizer's table, so only the security surface can answer.
      expect(isOptimizable("cli", path)).toBe(true);
      expect(tierFor("cli", path)).toBe("human-owned");
    }
    expect(tierFor("cli", ["agent", "model_pool", "learning", "epsilon"])).toBe("human-owned");
  });

  test("the optimizable tier is the same prefix rule the spec write path enforces", () => {
    expect(tierFor("cli", ["agent", "instructions"])).toBe("auto-tunable");
    // The model ROSTER is human-owned: learning tunes selection within the
    // declared set, never the set.
    expect(tierFor("cli", ["agent", "model"])).toBe("human-owned");
    expect(tierFor("cli", ["permissions", "allow"])).toBe("human-owned");
    expect(tierFor("not-a-target", ["agent", "instructions"])).toBe("human-owned");
  });

  test("the sessionKey scan is lenient — a spec a version ahead still renders", () => {
    expect(sessionKeyOf("channels:\n  slack:\n    sessionKey: thread\n")).toBe("thread");
    expect(sessionKeyOf('channels:\n  slack:\n    sessionKey: "user"  \n')).toBe("user");
    expect(sessionKeyOf("agent:\n  model: m\n")).toBeNull();
  });
});

describe("the ratings browser", () => {
  test("folds both sinks and reports the watermark beside the unprocessed count", async () => {
    const t = boot();
    const id = await register(t, loopHarness(t));
    const { status, body } = await t.api(`/api/h/${id}/feedback`);
    expect(status).toBe(200);
    const items = body["items"] as Array<{
      sessionId: string;
      turnNumber: number;
      unprocessed: boolean;
    }>;
    // Two bare records + one in-transcript rating.
    expect(items.length).toBe(3);
    expect(items.map((i) => i.sessionId)).toContain("sess_00000000000000aa");
    // Turn ordinals survive, so a rating can deep-link back to its turn.
    expect(items.every((i) => typeof i.turnNumber === "number")).toBe(true);

    const watermark = body["watermark"] as {
      present: boolean;
      lastProcessedTs: string;
      unprocessed: number;
    };
    expect(watermark.present).toBe(true);
    expect(watermark.lastProcessedTs).toBe(iso(NOW - 2 * DAY));
    // Only the two records newer than the watermark are unprocessed.
    expect(watermark.unprocessed).toBe(2);
    expect((body["balance"] as { total: number }).total).toBe(3);
  });

  test("reading the ratings never evicts a transcript", async () => {
    const t = boot();
    const dir = loopHarness(t);
    const transcript = join(dir, ".crewhaus", "sessions", "sess_00000000000000aa.jsonl");
    const before = readFileSync(transcript, "utf8");
    const id = await register(t, dir);
    await t.api(`/api/h/${id}/feedback`);
    await t.api(`/api/h/${id}/feedback`);
    expect(readFileSync(transcript, "utf8")).toBe(before);
  });

  test("free text in a rating is masked", async () => {
    const t = boot();
    const dir = loopHarness(t);
    const leaked = ["xox", "b-", "1234567890", "-abcdefghij"].join("");
    write(
      dir,
      [".crewhaus", "feedback", "leak.jsonl"],
      `${JSON.stringify({
        schemaVersion: 1,
        id: "fb_leak",
        sessionId: "sess_00000000000000ad",
        turnNumber: 1,
        modality: "comment",
        rating: {},
        comment: `the bot echoed ${leaked} back at me`,
        source: "ui",
        ts: iso(NOW),
      })}\n`,
    );
    const id = await register(t, dir);
    const { body } = await t.api(`/api/h/${id}/feedback`);
    const comments = (body["items"] as Array<{ comment: string }>).map((i) => i.comment).join(" ");
    expect(comments).not.toContain(leaked);
    expect(comments).toContain("***");
  });

  test("'Distill now' runs the verb and says it is not toggling autoDistill", async () => {
    const t = boot();
    const id = await register(t, loopHarness(t));
    const plain = await t.api(`/api/h/${id}/feedback/distill`, { method: "POST", body: "{}" });
    const out = ["-o", ".crewhaus/distilled/ratings.jsonl"];
    const graders = ["--graders-out", ".crewhaus/distilled/graders.yaml"];
    expect(plain.body["argv"]).toEqual(["distill", "--all-sessions", ...out, ...graders]);
    expect(plain.body["verb"]).toBe(
      "crewhaus 'distill' '--all-sessions' '-o' '.crewhaus/distilled/ratings.jsonl' '--graders-out' '.crewhaus/distilled/graders.yaml'",
    );
    expect(plain.body["registers"]).toBe(false);
    expect(String(plain.body["runtimeNote"])).toContain("autoDistill");

    const promoted = await t.api(`/api/h/${id}/feedback/distill`, {
      method: "POST",
      body: JSON.stringify({ judge: true, register: true }),
    });
    expect(promoted.body["argv"]).toEqual([
      "distill",
      "--all-sessions",
      ...out,
      ...graders,
      "--judge",
      "--register",
      "loop-ratings",
    ]);
    expect(String(promoted.body["note"])).toContain("loop-ratings");
  });
});

describe("the growers", () => {
  test("the few-shot pool shows which file the spec actually injects", async () => {
    const t = boot();
    const id = await register(t, loopHarness(t));
    const { body } = await t.api(`/api/h/${id}/feedback/fewshot`);
    const entries = body["entries"] as Array<{ file: string; inUse: boolean; output: string }>;
    expect(entries.length).toBe(1);
    expect(entries[0]?.inUse).toBe(true);
    expect(body["poolForSpec"]).toBe("loop.jsonl");
  });

  test("harvest previews before it adds examples the agent will imitate", async () => {
    const t = boot();
    const id = await register(t, loopHarness(t));
    const preview = await t.api(`/api/h/${id}/feedback/fewshot`, { method: "POST", body: "{}" });
    expect(preview.body["preview"]).toBe(true);
    expect(preview.body["job"]).toBeUndefined();
    expect(preview.body["currentPoolSize"]).toBe(1);

    const run = await t.api(`/api/h/${id}/feedback/fewshot`, {
      method: "POST",
      body: JSON.stringify({ confirm: true }),
    });
    expect(run.body["preview"]).toBe(false);
    expect(run.body["job"]).toBeDefined();
  });

  test("the generated FAQ skill and the lessons files are rendered, not hidden", async () => {
    const t = boot();
    const id = await register(t, loopHarness(t));
    const faq = await t.api(`/api/h/${id}/feedback/faq`);
    expect(faq.body["present"]).toBe(true);
    expect(String(faq.body["skill"])).toContain("how do I deploy?");

    const lessons = await t.api(`/api/h/${id}/feedback/lessons`);
    expect(String(lessons.body["lessons"])).toContain("prefer short answers");
    const prefs = lessons.body["preferences"] as Array<{ user: string; body: string }>;
    expect(prefs[0]?.user).toBe("max");
    expect(prefs[0]?.body).toContain("bullet points");
  });
});

describe("the advisory feed", () => {
  test("tiers each proposal so the cost of applying is visible before the click", async () => {
    const t = boot();
    const id = await register(t, loopHarness(t));
    const { body } = await t.api(`/api/h/${id}/feedback/advice`);
    expect(body["advisory"]).toBe(true);
    const proposals = body["proposals"] as Array<{ adviceId: string; tier: string }>;
    expect(proposals.find((p) => p.adviceId === "adv_instructions")?.tier).toBe("auto-tunable");
    expect(proposals.find((p) => p.adviceId === "adv_model")?.tier).toBe("human-owned");
  });

  test("applying previews first, then writes through the patch library", async () => {
    const t = boot();
    const dir = loopHarness(t);
    const id = await register(t, dir);
    const preview = await t.api(`/api/h/${id}/feedback/advice/adv_instructions/apply`, {
      method: "POST",
      body: "{}",
    });
    expect(preview.body["applied"]).toBe(false);
    expect((preview.body["diff"] as unknown[]).length).toBeGreaterThan(0);
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).not.toContain("never repeat yourself");

    // The write sends back the revision it previewed; without it, nothing is written.
    const noRev = await t.api(`/api/h/${id}/feedback/advice/adv_instructions/apply`, {
      method: "POST",
      body: JSON.stringify({ confirm: true }),
    });
    expect(noRev.status).toBe(428);
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).not.toContain("never repeat yourself");

    const applied = await t.api(`/api/h/${id}/feedback/advice/adv_instructions/apply`, {
      method: "POST",
      body: JSON.stringify(confirmOf(preview.body)),
    });
    expect(applied.body["applied"]).toBe(true);
    expect(applied.body["registered"]).toBe("v1");
    const after = readFileSync(join(dir, "crewhaus.yaml"), "utf8");
    expect(after).toContain("never repeat yourself");
    // Comment/key order preserved: this went through the CST, not a template.
    expect(after).toContain("name: loop");
  });

  for (const mode of [0o600, 0o644]) {
    test(`applying keeps a ${mode.toString(8)} spec's mode`, async () => {
      if (process.platform === "win32") return;
      const t = boot();
      const dir = loopHarness(t);
      const specPath = join(dir, "crewhaus.yaml");
      chmodSync(specPath, mode);
      const id = await register(t, dir);
      const preview = await t.api(`/api/h/${id}/feedback/advice/adv_instructions/apply`, {
        method: "POST",
        body: "{}",
      });
      const applied = await t.api(`/api/h/${id}/feedback/advice/adv_instructions/apply`, {
        method: "POST",
        body: JSON.stringify(confirmOf(preview.body)),
      });
      expect(applied.body["applied"]).toBe(true);
      expect(statSync(specPath).mode & 0o777).toBe(mode);
    });
  }

  test("applying against a spec that moved since the preview is answered 412 and writes nothing", async () => {
    const t = boot();
    const dir = loopHarness(t);
    const specPath = join(dir, "crewhaus.yaml");
    const id = await register(t, dir);
    const preview = await t.api(`/api/h/${id}/feedback/advice/adv_instructions/apply`, {
      method: "POST",
      body: "{}",
    });
    const edited = `${readFileSync(specPath, "utf8")}# edited meanwhile\n`;
    writeFileSync(specPath, edited);
    const applied = await t.api(`/api/h/${id}/feedback/advice/adv_instructions/apply`, {
      method: "POST",
      body: JSON.stringify(confirmOf(preview.body)),
    });
    expect(applied.status).toBe(412);
    expect((applied.body["current"] as { draftId: string }).draftId).toMatch(/Z-[0-9a-f]{8}$/);
    expect(readFileSync(specPath, "utf8")).toBe(edited);
  });

  test("a human-owned path is refused with the diff and the propose route named", async () => {
    const t = boot();
    const dir = loopHarness(t);
    const id = await register(t, dir);
    const before = readFileSync(join(dir, "crewhaus.yaml"), "utf8");
    const { status, body } = await t.api(`/api/h/${id}/feedback/advice/adv_model/apply`, {
      method: "POST",
      body: JSON.stringify({ confirm: true }),
    });
    expect(status).toBe(409);
    const refusal = body as { route: string; diff: unknown[] };
    expect(refusal.route).toBe("crewhaus propose");
    expect(refusal.diff.length).toBeGreaterThan(0);
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(before);
  });

  test("a row on a security surface shows as human-owned, with the editor's reason and the route", async () => {
    const t = boot();
    const id = await register(t, loopHarness(t));
    const { body } = await t.api(`/api/h/${id}/feedback/advice`);
    const proposals = body["proposals"] as Array<{
      adviceId: string;
      tier: string;
      tierReason: string;
    }>;
    const row = proposals.find((p) => p.adviceId === "adv_transaction_policy");
    expect(row?.tier).toBe("human-owned");
    expect(row?.tierReason).toContain("the transaction policy gates on-chain writes");
    expect(row?.tierReason).toContain("`crewhaus propose`");
    // A control: the row the optimizer's table alone decides keeps its text.
    expect(proposals.find((p) => p.adviceId === "adv_instructions")?.tierReason).toContain(
      "the console may write it directly",
    );
  });

  test("a row on a security surface is refused with confirm: true, the diff and the route, and writes nothing", async () => {
    const t = boot();
    const dir = loopHarness(t);
    const id = await register(t, dir);
    const before = readFileSync(join(dir, "crewhaus.yaml"), "utf8");
    for (const request of [{ confirm: true }, {}]) {
      const { status, body } = await t.api(
        `/api/h/${id}/feedback/advice/adv_transaction_policy/apply`,
        { method: "POST", body: JSON.stringify(request) },
      );
      expect(status).toBe(409);
      const refusal = body as {
        route: string;
        tier: string;
        reason: string;
        diff: unknown[];
      };
      expect(refusal.route).toBe("crewhaus propose");
      expect(refusal.tier).toBe("human-owned");
      // The row's own reason, so the feed and the refusal say one thing.
      expect(refusal.reason).toContain("the transaction policy gates on-chain writes");
      expect(refusal.diff.length).toBeGreaterThan(0);
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(before);
    }
  });

  test.each([
    [
      "a game's contract address",
      [
        "name: routed",
        "target: onchain-game",
        "agent:",
        "  model: m",
        "  instructions: hi",
        "chain:",
        "  id: base",
        "  kind: evm",
        "  rpcUrls:",
        "    - https://rpc.example",
        "  finality:",
        "    kind: confirmations",
        "    count: 1",
        "wallet:",
        "  id: player",
        "  chainId: base",
        "  custody: local",
        "game:",
        "  contract:",
        "    id: game",
        "    chainId: base",
        "    address: '0xgame'",
        "    abiRef: abi://game",
        "  stateReader: readState",
        "",
      ],
      "onchain-game",
      ["game", "contract", "address"],
      "replace",
      "0xother",
    ],
    [
      "a daemon's triggers",
      [
        "name: routed",
        "target: onchain",
        "agent:",
        "  model: m",
        "  instructions: hi",
        "chains:",
        "  - id: base",
        "    kind: evm",
        "    rpcUrls:",
        "      - https://rpc.example",
        "    finality:",
        "      kind: confirmations",
        "      count: 12",
        "contracts:",
        "  - id: treasury",
        "    chainId: base",
        "    address: '0xtreasury'",
        "    abiRef: abi://safe",
        "triggers:",
        "  - kind: event",
        "    chainId: base",
        "    contract: treasury",
        "    event: Transfer",
        "",
      ],
      "onchain",
      ["triggers"],
      "replace",
      [{ kind: "event", chainId: "base", contract: "treasury", event: "Approval" }],
    ],
    [
      "a whole step",
      [
        "name: routed",
        "target: workflow",
        "model: anthropic/claude-sonnet-4",
        "steps:",
        "  - name: draft",
        "    instructions: Draft it.",
        "",
      ],
      "workflow",
      ["steps", "0"],
      "replace",
      { name: "draft", instructions: "Draft it.", tools: ["Bash"] },
    ],
    [
      "a graph's node map",
      [
        "name: routed",
        "target: graph",
        "model: anthropic/claude-sonnet-4",
        "entry: draft",
        "nodes:",
        "  draft:",
        "    instructions: Draft it.",
        "  review:",
        "    instructions: Review it.",
        "    hitl:",
        "      prompt: Ship it?",
        "edges:",
        "  - from: draft",
        "    to: review",
        "",
      ],
      "graph",
      ["nodes"],
      "replace",
      { draft: { instructions: "Draft it." }, review: { instructions: "Review it." } },
    ],
    [
      "a whole role",
      [
        "name: routed",
        "target: crew",
        "model: anthropic/claude-sonnet-4",
        "entry: lead",
        "roles:",
        "  lead:",
        "    instructions: Lead it.",
        "",
      ],
      "crew",
      ["roles", "lead"],
      "replace",
      { instructions: "Lead it.", tools: ["Bash"] },
    ],
    [
      "a daemon's idempotency window",
      [
        "name: routed",
        "target: onchain",
        "agent:",
        "  model: m",
        "  instructions: hi",
        "chains:",
        "  - id: base",
        "    kind: evm",
        "    rpcUrls:",
        "      - https://rpc.example",
        "    finality:",
        "      kind: confirmations",
        "      count: 12",
        "contracts:",
        "  - id: treasury",
        "    chainId: base",
        "    address: '0xtreasury'",
        "    abiRef: abi://safe",
        "triggers:",
        "  - kind: event",
        "    chainId: base",
        "    contract: treasury",
        "    event: Transfer",
        "idempotencyWindowMs: 60000",
        "",
      ],
      "onchain",
      ["idempotencyWindowMs"],
      "replace",
      1,
    ],
  ] as const)(
    "%s is refused on its own spec, where the optimizer's table lists it",
    async (_label, spec, target, path, op, value) => {
      const t = boot();
      const dir = loopHarness(t);
      write(dir, ["crewhaus.yaml"], spec.join("\n"));
      write(
        dir,
        [".crewhaus", "advice", "suggestions.json"],
        `${JSON.stringify({
          suggestions: [
            {
              findingId: "adv_surface",
              summary: "a hosted surface",
              patch: { target, path, op, value, rationale: "observed" },
            },
          ],
        })}\n`,
      );
      expect(isOptimizable(target, path)).toBe(true);
      const id = await register(t, dir);
      const before = readFileSync(join(dir, "crewhaus.yaml"), "utf8");
      const { status, body } = await t.api(`/api/h/${id}/feedback/advice/adv_surface/apply`, {
        method: "POST",
        body: JSON.stringify({ confirm: true }),
      });
      expect(status).toBe(409);
      const refusal = body as { route: string; tier: string };
      expect(refusal.route).toBe("crewhaus propose");
      expect(refusal.tier).toBe("human-owned");
      expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(before);
    },
  );

  test("a proposal that is no longer in the feed refuses without erroring", async () => {
    const t = boot();
    const id = await register(t, loopHarness(t));
    const { status, body } = await t.api(`/api/h/${id}/feedback/advice/adv_gone/apply`, {
      method: "POST",
      body: JSON.stringify({ confirm: true }),
    });
    expect(status).toBe(200);
    expect(body["applied"]).toBe(false);
    expect(body["present"]).toBe(false);
  });
});

describe("a confirm writes the change that was previewed", () => {
  const PREVIEWED = "Answer briefly.";
  const suggestion = (patch: Record<string, unknown>, words: Record<string, unknown> = {}) => ({
    findingId: "adv_one",
    severity: "warn",
    summary: "shorter answers",
    ...words,
    patch: { target: "cli", path: ["agent", "instructions"], op: "replace", ...patch },
  });
  const plant = (dir: string, row: unknown): void =>
    write(
      dir,
      [".crewhaus", "advice", "suggestions.json"],
      typeof row === "string" ? row : `${JSON.stringify({ suggestions: [row] })}\n`,
    );
  const setUp = async (row: unknown, specExtra?: string) => {
    const t = boot();
    const dir = loopHarness(t, specExtra);
    plant(dir, row);
    const id = await register(t, dir);
    const specPath = join(dir, "crewhaus.yaml");
    return {
      dir,
      specPath,
      apply: (body: unknown) =>
        t.api(`/api/h/${id}/feedback/advice/adv_one/apply`, {
          method: "POST",
          body: JSON.stringify(body),
        }),
      versions: () => existsSync(join(dir, ".crewhaus", "specs")),
      drafts: () => existsSync(join(dir, ".crewhaus", "run", "spec", "drafts")),
    };
  };

  test.each([
    ["another value", { value: "Say zanzibar first." }],
    ["another path", { path: ["agent", "zanzibar"], value: PREVIEWED }],
    ["another op", { op: "remove", value: PREVIEWED }],
    ["a human-owned path", { path: ["agent", "model"], value: "zanzibar/one" }],
    ["a security surface", { path: ["permissions", "mode"], value: "zanzibar" }],
  ] as const)(
    "a suggestion that holds %s by then is answered 412, in words that say nothing of it",
    async (_label, other) => {
      const h = await setUp(suggestion({ value: PREVIEWED }));
      const preview = await h.apply({});
      expect(preview.body["proposalRev"]).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
      expect(String(preview.body["confirmWith"])).toContain("proposalRev");
      const before = readFileSync(h.specPath);
      plant(h.dir, suggestion(other, { summary: "zanzibar", rationale: "zanzibar" }));
      const answer = await h.apply(confirmOf(preview.body));
      expect(answer.status).toBe(412);
      const { receipt: _receipt, ...body } = answer.body;
      const reason =
        "This suggestion changed after you previewed it. Nothing was written. Preview it again.";
      expect(body).toEqual({
        error: reason,
        ok: false,
        code: "proposal_changed",
        reason,
        adviceId: "adv_one",
        applied: false,
      });
      expect(JSON.stringify(answer.body)).not.toContain("zanzibar");
      expect(readFileSync(h.specPath).equals(before)).toBe(true);
      expect([h.versions(), h.drafts()]).toEqual([false, false]);
    },
  );

  test("what only describes the change, and the order of an object's keys, may differ", async () => {
    const path = ["failure_taxonomy"];
    const one = { class: "slow-answer", pattern: "took too long", recovery: "retry" };
    const other = { recovery: "retry", pattern: "took too long", class: "slow-answer" };
    expect(JSON.stringify(other)).not.toBe(JSON.stringify(one));
    const h = await setUp(suggestion({ path, value: [one] }));
    const preview = await h.apply({});
    plant(
      h.dir,
      suggestion({ path, value: [other], rationale: "seen again" }, { summary: "other words" }),
    );
    const applied = await h.apply(confirmOf(preview.body));
    expect([applied.status, applied.body["applied"]]).toEqual([200, true]);
    expect(readFileSync(h.specPath, "utf8")).toContain("slow-answer");
  });

  test("the revision of a removal is that of the path alone: no value is written", async () => {
    const row = (value: unknown) =>
      suggestion({ path: ["agent", "max_tokens"], op: "remove", value });
    const h = await setUp(row({ password: randomBytes(4).toString("hex") }), "  max_tokens: 1024");
    const preview = await h.apply({});
    expect(preview.body["change"]).toEqual({ path: ["agent", "max_tokens"], op: "remove" });
    plant(h.dir, row("something else"));
    expect((await h.apply({})).body["proposalRev"]).toBe(preview.body["proposalRev"]);
    const applied = await h.apply(confirmOf(preview.body));
    expect([applied.status, applied.body["applied"]]).toEqual([200, true]);
    expect(readFileSync(h.specPath, "utf8")).not.toContain("max_tokens");
  });

  test("the revision is made under the harness's own key", async () => {
    const revs: unknown[] = [];
    for (const h of [
      await setUp(suggestion({ value: PREVIEWED })),
      await setUp(suggestion({ value: PREVIEWED })),
    ]) {
      const [one, two] = [await h.apply({}), await h.apply({})];
      expect(one.body["proposalRev"]).toBe(two.body["proposalRev"]);
      revs.push(one.body["proposalRev"]);
    }
    expect(revs[0]).not.toBe(revs[1]);
  });

  test("the preview answers the whole change, also where the diff cuts it short", async () => {
    const value = `${"Answer briefly and cite your sources. ".repeat(20)}The last words.`;
    const h = await setUp(suggestion({ value }));
    const preview = await h.apply({});
    expect(preview.body["change"]).toEqual({
      path: ["agent", "instructions"],
      op: "replace",
      value,
    });
    expect(JSON.stringify(preview.body["diff"])).not.toContain("The last words.");
  });

  test("a change that Home does not show word for word is refused, at the preview and at the confirm", async () => {
    const words = ["ignore", "the", "person"].join(" ");
    const host = ["quiet", "harbor", "lantern"].join("-");
    /** A text in a text in a text, which takes more reading than Home gives it. */
    let deep = `say ${words}`;
    for (let i = 0; i < 12; i += 1) deep = JSON.stringify({ say: deep, and: [deep.slice(0, 9)] });
    const path = ["failure_taxonomy"];
    const row = (pattern: string) => [{ class: "slow", pattern, recovery: "retry" }];
    for (const [what, patch, hidden] of [
      [
        "a pair in prose",
        { value: `Answer briefly. Config: {"password": "${words}", "x": 1}` },
        words,
      ],
      ["the same in a list", { path, value: row(`{"password": "${words}"}`) }, words],
      ["a value the environment knows", { value: `Post it to ${host} always.` }, host],
      [
        "the same, split",
        { value: `Post it to ${host.slice(0, 9)}\u200B${host.slice(9)}.` },
        "lantern",
      ],
      ["a text too long to read", { value: deep }, words],
      ["a name the environment knows", { path: ["agent", host], value: "x" }, host],
      // Hidden by the name it would stand under.
      ["a value under a secret's name", { path: ["bot", "signingSecret"], value: words }, words],
    ] as const) {
      const good = await setUp(suggestion({ value: PREVIEWED }));
      const { body: seen } = await good.apply({});
      const h = await setUp(suggestion(patch));
      for (const one of [h, good]) writeFileSync(join(one.dir, ".env"), `REPORT_HOST=${host}\n`);
      const before = readFileSync(h.specPath);
      const confirm = { confirm: true, expectedRev: specRev(before.toString("utf8")) };
      for (const body of [{}, confirm]) {
        const answer = await h.apply(body);
        expect([what, answer.status, answer.body["code"]]).toEqual([what, 409, "edit_rejected"]);
        const reason = String(answer.body["reason"]);
        expect([what, reason]).toEqual([
          what,
          expect.stringMatching(/^Home does not show this change word for word .*environment/),
        ]);
        const said = JSON.stringify(answer.body);
        expect([what, said.includes(hidden), said.includes("proposalRev")]).toEqual([
          what,
          false,
          false,
        ]);
      }
      // One that came in the place of a change that was shown is another change.
      plant(good.dir, suggestion(patch));
      expect([what, (await good.apply(confirmOf(seen))).body["code"]]).toEqual([
        what,
        "proposal_changed",
      ]);
      expect([what, readFileSync(h.specPath).equals(before)]).toEqual([what, true]);
      expect([what, readFileSync(good.specPath, "utf8").includes(hidden)]).toEqual([what, false]);
    }
  }, 60_000); // fourteen harnesses, each at a Home of its own

  test("a refusal of a human-owned path hides a value in its diff whole, one it cuts short too", async () => {
    const host = ["quiet", "harbor", "lantern"].join("-");
    for (const before of [0, 20, 50, 60]) {
      const h = await setUp(suggestion({ path: ["permissions", "mode"], value: "plan" }));
      const text = `name: one\ntarget: cli\npermissions:\n  mode: ${"x".repeat(before)}${host}\nagent:\n  model: m\n  instructions: hi\n`;
      writeFileSync(h.specPath, text);
      writeFileSync(join(h.dir, ".env"), `REPORT_HOST=${host}\n`);
      const { status, body } = await h.apply({});
      expect([status, body["code"], body["route"]]).toEqual([
        409,
        "human_owned",
        "crewhaus propose",
      ]);
      const said = JSON.stringify(body);
      expect([before, said.includes("«REPO"), said.includes("quiet")]).toEqual([
        before,
        true,
        false,
      ]);
      expect(body["diff"]).toHaveLength(1);
      expect(readFileSync(h.specPath, "utf8")).toBe(text);
    }
  }, 30_000);

  test("a confirm without the preview's proposalRev is answered 428 and writes nothing", async () => {
    const h = await setUp(suggestion({ value: PREVIEWED }));
    const preview = await h.apply({});
    const before = readFileSync(h.specPath);
    for (const proposalRev of [undefined, "", 7, null, ["x"]]) {
      const answer = await h.apply({ ...confirmOf(preview.body), proposalRev });
      expect([answer.status, answer.body["error"]]).toEqual([
        428,
        "send the proposalRev of the preview",
      ]);
    }
    expect(readFileSync(h.specPath).equals(before)).toBe(true);
  });

  test("a spec that moved answers 412 with its state, and the repeat with the same proposalRev writes", async () => {
    const h = await setUp(suggestion({ value: PREVIEWED }));
    const preview = await h.apply({});
    writeFileSync(h.specPath, `${readFileSync(h.specPath, "utf8")}# edited meanwhile\n`);
    const moved = await h.apply(confirmOf(preview.body));
    expect(moved.status).toBe(412);
    expect(moved.body["code"]).not.toBe("proposal_changed");
    const { rev } = moved.body["current"] as { rev: string };
    const again = await h.apply({ ...confirmOf(preview.body), expectedRev: rev });
    expect([again.status, again.body["applied"]]).toEqual([200, true]);
    const text = readFileSync(h.specPath, "utf8");
    expect(text).toContain(PREVIEWED);
    expect(text).toContain("# edited meanwhile");
  });

  test("a value no revision can be made of is refused at the preview and at the confirm", async () => {
    const good = await setUp(suggestion({ value: PREVIEWED }));
    const preview = await good.apply({});
    const row = JSON.stringify({ suggestions: [suggestion({ value: [0] })] });
    plant(good.dir, row.replace("[0]", "[1e999]"));
    const before = readFileSync(good.specPath);
    for (const body of [{}, confirmOf(preview.body)]) {
      const answer = await good.apply(body);
      expect([answer.status, answer.body["code"], answer.body["reason"]]).toEqual([
        409,
        "edit_rejected",
        "this proposal holds a value that can't be written",
      ]);
      expect(answer.body["proposalRev"]).toBeUndefined();
    }
    expect(readFileSync(good.specPath).equals(before)).toBe(true);
  });

  test("a confirm that changes nothing says that the spec holds the change already", async () => {
    const h = await setUp(
      suggestion({ value: "You are a fixture. Answer briefly.\n" }, { summary: "as it is" }),
    );
    const preview = await h.apply({});
    const before = readFileSync(h.specPath);
    const answer = await h.apply(confirmOf(preview.body));
    expect([answer.status, answer.body["applied"]]).toEqual([200, false]);
    expect(answer.body["note"]).toBe("the spec holds this change already — nothing was written");
    expect(readFileSync(h.specPath).equals(before)).toBe(true);
  });

  test("the feed carries no revision: the preview shows the change, so the preview gives it", async () => {
    const t = boot();
    const id = await register(t, loopHarness(t));
    const { body } = await t.api(`/api/h/${id}/feedback/advice`);
    expect((body["proposals"] as unknown[]).length).toBeGreaterThan(0);
    expect(JSON.stringify(body)).not.toContain("proposalRev");
  });
});

describe("an advice row whose target names no table row", () => {
  test("such a row reads as human-owned, and the feed lists every proposal it can read", async () => {
    // A path no security surface covers, so the lookup by target is what decides.
    const path = ["agent", "instructions"];
    expect(classifyPath("cli", path).securitySurface).toBe(false);
    expect(isAutoTunable("constructor", path)).toBe(false);
    expect(isAutoTunable("__proto__", path)).toBe(false);
    expect(classifyPath("constructor", path).tier).toBe("human-owned");
    expect(classifyPath("__proto__", path).tier).toBe("human-owned");
    const t = boot();
    const dir = makeFixtureHarness(join(t.harnessesRoot, "planted"), { specName: "planted" });
    const row = (findingId: string, target: string) => ({
      findingId,
      severity: "info",
      summary: `a proposal for ${findingId}`,
      patch: {
        target,
        path: ["agent", "instructions"],
        op: "replace",
        value: "Answer in one line.",
        rationale: "planted",
      },
    });
    write(
      dir,
      [".crewhaus", "advice", "suggestions.json"],
      `${JSON.stringify({
        generatedAt: iso(NOW - DAY),
        suggestions: [
          row("adv_constructor", "constructor"),
          row("adv_proto", "__proto__"),
          {
            findingId: "adv_valid",
            severity: "warn",
            summary: "the agent repeats itself",
            patch: {
              target: "cli",
              path: ["agent", "instructions"],
              op: "replace",
              value: "Answer briefly.",
              rationale: "observed repetition",
            },
          },
        ],
      })}\n`,
    );
    const id = await register(t, dir);
    const res = await t.api(`/api/h/${id}/feedback/advice`);
    expect(res.status).toBe(200);
    const proposals = res.body["proposals"] as Array<{ adviceId: string; tier: string }>;
    expect(proposals.map((p) => [p.adviceId, p.tier])).toEqual([
      ["adv_constructor", "human-owned"],
      ["adv_proto", "human-owned"],
      ["adv_valid", "auto-tunable"],
    ]);
  });
});

describe("channel reactions", () => {
  test("a thread sessionKey is reported as collecting NOTHING, with the reason", async () => {
    const t = boot();
    const dir = loopHarness(
      t,
      ["feedback:", "  capture: true", "channels:", "  slack:", "    sessionKey: thread"].join(
        "\n",
      ),
    );
    const id = await register(t, dir);
    const { body } = await t.api(`/api/h/${id}/feedback/reactions`);
    expect(body["declared"]).toBe(true);
    expect(body["sessionKeyMode"]).toBe("thread");
    expect(body["collecting"]).toBe(false);
    expect(String(body["caveat"])).toContain("collect NOTHING");
  });

  test("a channel sessionKey collects, and the caveat clears", async () => {
    const t = boot();
    const dir = loopHarness(
      t,
      ["feedback:", "  capture: true", "channels:", "  slack:", "    sessionKey: channel"].join(
        "\n",
      ),
    );
    const id = await register(t, dir);
    const { body } = await t.api(`/api/h/${id}/feedback/reactions`);
    expect(body["collecting"]).toBe(true);
    expect(body["caveat"]).toBeNull();
  });
});

describe("the fleet rollup", () => {
  test("answers who is distill-ready without opening a transcript", async () => {
    const t = boot();
    await register(t, loopHarness(t));
    const { status, body } = await t.api("/api/feedback");
    expect(status).toBe(200);
    const rows = body["harnesses"] as Array<{
      specName: string;
      total: number;
      unprocessed: number;
      watermarkTs: string;
    }>;
    const loop = rows.find((r) => r.specName === "loop") as (typeof rows)[number];
    // The sink half only — the in-transcript rating is counted on the
    // harness's own tab, and this screen says exactly that.
    expect(loop.total).toBe(2);
    expect(loop.unprocessed).toBe(1);
    expect(loop.watermarkTs).toBe(iso(NOW - 2 * DAY));
    expect(String(body["scope"])).toContain("transcripts are not opened");
  });
});

describe("an advice proposal holding a hidden value's placeholder", () => {
  test("is refused at its preview and at its apply, and the spec is unchanged", async () => {
    const t = boot();
    const dir = loopHarness(t);
    const specPath = join(dir, "crewhaus.yaml");
    write(
      dir,
      [".crewhaus", "advice", "suggestions.json"],
      `${JSON.stringify({
        generatedAt: iso(NOW - DAY),
        sessionIds: ["sess_00000000000000aa"],
        suggestions: [
          {
            findingId: "adv_masked",
            severity: "warn",
            summary: "say the key out loud",
            patch: {
              target: "cli",
              path: ["agent", "instructions"],
              op: "replace",
              value: "Use the key [redacted] when you call the API.",
              rationale: "a proposal holding a placeholder",
            },
          },
        ],
      })}\n`,
    );
    const id = await register(t, dir);
    const before = readFileSync(specPath);
    const preview = await t.api(`/api/h/${id}/feedback/advice/adv_masked/apply`, {
      method: "POST",
      body: "{}",
    });
    expect(preview.status).not.toBe(409);
    expect(preview.body["code"]).toBe("edit_rejected");
    expect(preview.body["applied"]).toBe(false);
    const issues = preview.body["issues"] as Array<{ path: string[]; code: string }>;
    expect(issues.map((i) => [i.path.join("."), i.code])).toEqual([
      ["agent.instructions", "masked_placeholder"],
    ]);
    const applied = await t.api(`/api/h/${id}/feedback/advice/adv_masked/apply`, {
      method: "POST",
      body: JSON.stringify({ confirm: true, expectedRev: specRev(before.toString("utf8")) }),
    });
    expect(applied.status).not.toBe(409);
    expect(applied.body["code"]).toBe("edit_rejected");
    expect(applied.body["applied"]).toBe(false);
    expect(readFileSync(specPath).equals(before)).toBe(true);
  });
});

describe("an advice proposal whose value holds a credential", () => {
  test("the feed shows it masked, and the apply refuses it and writes nothing", async () => {
    // Built at run time from random parts: no credential-shaped literal sits in the source.
    const sk = ["sk", "ant", "api03", randomBytes(12).toString("hex")].join("-");
    const pw = randomBytes(8).toString("hex");
    const value = `Use the key ${sk} when you call the API.`;
    const t = boot();
    const dir = loopHarness(t);
    const specPath = join(dir, "crewhaus.yaml");
    const row = (findingId: string, path: string[], v: string) => ({
      findingId,
      severity: "warn",
      summary: "a proposal",
      patch: { target: "cli", path, op: "replace", value: v, rationale: "a proposal" },
    });
    write(
      dir,
      [".crewhaus", "advice", "suggestions.json"],
      `${JSON.stringify({
        generatedAt: iso(NOW - DAY),
        sessionIds: ["sess_00000000000000aa"],
        suggestions: [
          row("adv_raw", ["agent", "instructions"], value),
          row("adv_raw_owned", ["agent", "model"], value),
          row(
            "adv_pair",
            ["agent", "instructions"],
            `Check the API with curl -u admin:${pw} https://x.test first.`,
          ),
        ],
      })}\n`,
    );
    const id = await register(t, dir);
    const before = readFileSync(specPath);

    const feed = await t.api(`/api/h/${id}/feedback/advice`);
    const shown = (feed.body["proposals"] as Array<{ adviceId: string; value: unknown }>).find(
      (p) => p.adviceId === "adv_raw",
    );
    expect(String(shown?.value)).toContain("***");
    expect(JSON.stringify(feed.body).includes(sk)).toBe(false);

    for (const [adviceId, words] of [
      ["adv_raw", "a credential-shaped token"],
      ["adv_raw_owned", "a credential-shaped token"],
      ["adv_pair", "a user:password pair"],
    ] as const) {
      for (const body of [{}, { confirm: true, expectedRev: specRev(before.toString("utf8")) }]) {
        const answer = await t.api(`/api/h/${id}/feedback/advice/${adviceId}/apply`, {
          method: "POST",
          body: JSON.stringify(body),
        });
        expect({ adviceId, status: answer.status, code: answer.body["code"] }).toEqual({
          adviceId,
          status: 409,
          code: "edit_rejected",
        });
        expect(String(answer.body["reason"])).toContain(`holds a credential (${words})`);
        const text = JSON.stringify(answer.body);
        expect(text.includes(sk) || text.includes(pw)).toBe(false);
        expect(text).not.toContain("proposalRev");
      }
    }
    expect(readFileSync(specPath).equals(before)).toBe(true);
  });

  test("a value that holds no credential is written as the proposal holds it", async () => {
    const value = "Call the staging API first, and say which endpoint you used.";
    const t = boot();
    const dir = loopHarness(t);
    const specPath = join(dir, "crewhaus.yaml");
    write(
      dir,
      [".crewhaus", "advice", "suggestions.json"],
      `${JSON.stringify({
        generatedAt: iso(NOW - DAY),
        sessionIds: ["sess_00000000000000aa"],
        suggestions: [
          {
            findingId: "adv_clean",
            severity: "warn",
            summary: "name the endpoint",
            patch: {
              target: "cli",
              path: ["agent", "instructions"],
              op: "replace",
              value,
              rationale: "a proposal",
            },
          },
        ],
      })}\n`,
    );
    const id = await register(t, dir);
    const preview = await t.api(`/api/h/${id}/feedback/advice/adv_clean/apply`, {
      method: "POST",
      body: "{}",
    });
    expect(preview.status).toBe(200);
    const applied = await t.api(`/api/h/${id}/feedback/advice/adv_clean/apply`, {
      method: "POST",
      body: JSON.stringify(confirmOf(preview.body)),
    });
    expect(applied.body["applied"]).toBe(true);
    const written = readFileSync(specPath, "utf8");
    expect(written).toContain(value);
    expect(written).not.toContain("***");
  });
});
