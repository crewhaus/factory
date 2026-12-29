import { describe, expect, test } from "bun:test";
import {
  ALWAYS_ALLOW_LINE,
  APPROVAL_BLOCK_ID_PREFIX,
  APPROVE_ACTION_ID,
  APPROVE_ALWAYS_ACTION_ID,
  DENY_ACTION_ID,
  buildApprovalAckMessage,
  buildApprovalMessage,
  createSlackAdapter,
  parseSlackInteraction,
  signSlackBody,
} from "./index";
import type { InboundEvent } from "./index";

const SECRET = "test-secret-1234567890";

// biome-ignore lint/suspicious/noExplicitAny: test drills into opaque Block Kit JSON.
type Any = any;

const EVENT: InboundEvent = {
  idempotencyKey: "E1",
  workspaceId: "T1",
  channelId: "C1",
  userId: "U1",
  threadTs: "110.0",
  ts: "111.0",
  text: "please run the deploy",
  subtype: "app_mention",
};

/** Craft the `payload=<urlencoded json>` body Slack POSTs when a user clicks a
 *  button on a message built by `buildApprovalMessage`. */
function slackButtonClickBody(
  approvalId: string,
  actionId: string,
  overrides: Record<string, unknown> = {},
): string {
  const built = buildApprovalMessage({
    approvalId,
    toolName: "bash",
    inputPreview: '{"command":"deploy"}',
    surface: "daemon",
    fitsCard: true,
  });
  const actionsBlock = (built.blocks as Any[]).find((b) => b.type === "actions");
  const button = actionsBlock.elements.find((e: Any) => e.action_id === actionId);
  const payload = {
    type: "block_actions",
    user: { id: "U9" },
    channel: { id: "C1" },
    message: { ts: "111.0", thread_ts: "110.0" },
    response_url: "https://hooks.slack.test/actions/xyz",
    container: { thread_ts: "110.0" },
    actions: [
      { action_id: button.action_id, block_id: actionsBlock.block_id, value: button.value },
    ],
    ...overrides,
  };
  return `payload=${encodeURIComponent(JSON.stringify(payload))}`;
}

describe("buildApprovalMessage (block-kit)", () => {
  test("renders a section, an actions block, the Always allow line and a context hint", () => {
    const msg = buildApprovalMessage({
      approvalId: "appr_abc",
      toolName: "bash",
      inputPreview: '{"command":"ls"}',
      surface: "daemon",
      fitsCard: true,
    });
    expect(msg.text).toContain("bash");
    const types = (msg.blocks as Any[]).map((b) => b.type);
    expect(types).toEqual(["section", "actions", "context", "context"]);
    expect((msg.blocks as Any[])[2].elements[0].text).toBe(ALWAYS_ALLOW_LINE);
  });

  test("0.7.1 — where the call lands is a section of its own, so a card asked again reads differently (critic8)", () => {
    const content = {
      approvalId: "appr_abc",
      toolName: "Write",
      inputPreview: '{"path":"pub/link/x.md"}',
      surface: "daemon",
      fitsCard: true,
    };
    const landsAt =
      "asked again: approval appr_old was granted for pub/link/x.md -> /ws/public/x.md, and a symlink on the path now leads elsewhere\nlands at: pub/link/x.md -> /ws/secrets/x.md ```";
    const plain = buildApprovalMessage(content);
    const placed = buildApprovalMessage({ ...content, landsAt });
    expect((plain.blocks as Any[]).map((b) => b.type)).toEqual([
      "section",
      "actions",
      "context",
      "context",
    ]);
    const types = (placed.blocks as Any[]).map((b) => b.type);
    expect(types).toEqual(["section", "section", "actions", "context", "context"]);
    const where = (placed.blocks as Any[])[1].text.text as string;
    expect(where).toContain("approval appr_old was granted for pub/link/x.md -> /ws/public/x.md");
    expect(where).toContain("lands at: pub/link/x.md -> /ws/secrets/x.md");
    // A backtick fence in a path cannot close the block early.
    expect(where.match(/```/g)?.length).toBe(2);
  });

  test("all three buttons carry the approvalId in value; block_id carries it too", () => {
    const id = "appr_deadbeef";
    const msg = buildApprovalMessage({
      approvalId: id,
      toolName: "t",
      inputPreview: "{}",
      surface: "s",
      fitsCard: true,
    });
    const actions = (msg.blocks as Any[]).find((b) => b.type === "actions");
    expect(actions.block_id).toBe(`${APPROVAL_BLOCK_ID_PREFIX}${id}`);
    const ids = actions.elements.map((e: Any) => e.action_id);
    expect(ids).toEqual([APPROVE_ACTION_ID, APPROVE_ALWAYS_ACTION_ID, DENY_ACTION_ID]);
    for (const el of actions.elements) expect(el.value).toBe(id);
    // Approve is primary/green, Always allow is neutral, Deny is danger/red.
    expect(actions.elements[0].style).toBe("primary");
    expect(actions.elements[1].style).toBeUndefined();
    expect(actions.elements[2].style).toBe("danger");
    // The Always button names the tool it will pre-approve.
    expect(actions.elements[1].text.text).toBe("Always allow t");
  });

  test("#383 — a long tool name is truncated on the Always button, not the block", () => {
    const longName = `mcp__thredz__${"x".repeat(80)}`;
    const msg = buildApprovalMessage({
      approvalId: "appr_x",
      toolName: longName,
      inputPreview: "{}",
      surface: "s",
      fitsCard: true,
    });
    const actions = (msg.blocks as Any[]).find((b) => b.type === "actions");
    const label: string = actions.elements[1].text.text;
    expect(label.startsWith("Always allow ")).toBe(true);
    // Slack rejects plain_text over 75 chars — stay under it.
    expect(label.length).toBeLessThanOrEqual(75);
  });

  test("a triple-backtick in the preview cannot break the code fence", () => {
    const msg = buildApprovalMessage({
      approvalId: "appr_x",
      toolName: "t",
      inputPreview: "before ``` after",
      surface: "s",
    });
    const section = (msg.blocks as Any[]).find((b) => b.type === "section");
    // The only ``` fences are the two we wrote; the injected ones are stripped.
    expect(section.text.text.match(/```/g)?.length).toBe(2);
  });
});

describe("the whole request on the card, or no grant on it", () => {
  const base = { approvalId: "appr_full", toolName: "Write", inputPreview: "{}", surface: "s" };
  const buttons = (msg: { blocks: readonly unknown[] }): string[] =>
    ((msg.blocks as Any[]).find((b) => b.type === "actions")?.elements ?? []).map(
      (e: Any) => e.action_id,
    );
  const texts = (msg: { blocks: readonly unknown[] }): string =>
    JSON.stringify(msg.blocks as Any[]);

  test("a request that fits offers all three buttons and says what Always allow does", () => {
    const msg = buildApprovalMessage({ ...base, fitsCard: true });
    expect(buttons(msg)).toEqual([APPROVE_ACTION_ID, APPROVE_ALWAYS_ACTION_ID, DENY_ACTION_ID]);
    expect(texts(msg)).toContain(ALWAYS_ALLOW_LINE);
    expect(texts(msg)).not.toContain("Review");
    // The id line says the same rule.
    expect(texts(msg)).toContain(
      "makes a 30-day rule for exactly this call when the owner runs it; anyone else's allows it once and asks the owner",
    );
  });

  test("a request that does not fit keeps Deny and links to Home", () => {
    const msg = buildApprovalMessage({
      ...base,
      fitsCard: false,
      review: { url: "https://home.example.test/#/home/needs-you?type=approvals" },
    });
    expect(buttons(msg)).toEqual([DENY_ACTION_ID]);
    expect(texts(msg)).toContain("*Review in Home*");
    expect(texts(msg)).toContain("https://home.example.test/#/home/needs-you?type=approvals");
    expect(texts(msg)).not.toContain(ALWAYS_ALLOW_LINE);
  });

  test("with no Home address the card names the host and the verb", () => {
    const msg = buildApprovalMessage({
      ...base,
      fitsCard: false,
      review: { host: "build-box", verb: "crewhaus approvals show appr_full" },
    });
    expect(buttons(msg)).toEqual([DENY_ACTION_ID]);
    expect(texts(msg)).toContain("*Review on build-box*");
    expect(texts(msg)).toContain("`crewhaus approvals show appr_full`");
  });

  test("one whose input is private says where to decide it, not that it is shown there, and offers no rule", () => {
    const home = "https://home.example.test/#/home/needs-you?type=approvals";
    const said = [
      { url: home },
      { host: "build-box", verb: "crewhaus approvals show appr_full" },
      undefined,
    ].map((review) => {
      const msg = buildApprovalMessage({
        ...base,
        fitsCard: false,
        inputHidden: true,
        ...(review !== undefined ? { review } : {}),
      });
      expect(buttons(msg)).toEqual([DENY_ACTION_ID]);
      for (const never of ["all of it", "--always", "approvals show", "Review"]) {
        expect(texts(msg)).not.toContain(never);
      }
      expect(texts(msg)).toContain("What it sent stays hidden.");
      return texts(msg);
    });
    expect(said[0]).toContain(`*Decide in Home*: <${home}|open the request>`);
    expect(said[1]).toContain("*Decide on build-box*: `crewhaus approvals grant appr_full`");
    expect(said[2]).toContain("*Decide*: `crewhaus approvals grant appr_full`");
  });

  test("an absent fitsCard counts as not fitting", () => {
    const msg = buildApprovalMessage(base);
    expect(buttons(msg)).toEqual([DENY_ACTION_ID]);
    expect(texts(msg)).toContain("crewhaus approvals show appr_full");
  });

  test("a class above operator gets one line; operator gets none", () => {
    const line = (requiredClass?: "operator" | "maintainer" | "owner") =>
      (
        buildApprovalMessage({
          ...base,
          fitsCard: true,
          ...(requiredClass ? { requiredClass } : {}),
        }).blocks as Any[]
      )
        .filter((b) => b.type === "context")
        .map((b) => b.elements[0].text)
        .filter((t: string) => t.startsWith("Needs "));
    expect(line("maintainer")).toEqual(["Needs a maintainer"]);
    expect(line("owner")).toEqual(["Needs the owner"]);
    expect(line("operator")).toEqual([]);
    expect(line()).toEqual([]);
  });
});

describe("parseSlackInteraction — button payload round-trip", () => {
  test("Approve click round-trips the approvalId + grant + context", () => {
    const parsed = parseSlackInteraction(slackButtonClickBody("appr_round1", APPROVE_ACTION_ID));
    expect(parsed).toEqual({
      kind: "approval_action",
      approvalId: "appr_round1",
      decision: "grant",
      userId: "U9",
      channelId: "C1",
      messageTs: "111.0",
      threadTs: "110.0",
      responseUrl: "https://hooks.slack.test/actions/xyz",
    });
  });

  test("Deny click maps to decision 'deny'", () => {
    const parsed = parseSlackInteraction(slackButtonClickBody("appr_round2", DENY_ACTION_ID));
    expect(parsed.kind).toBe("approval_action");
    if (parsed.kind === "approval_action") {
      expect(parsed.decision).toBe("deny");
      expect(parsed.approvalId).toBe("appr_round2");
    }
  });

  test("#383 — an Always allow click maps to grant + always: true", () => {
    const parsed = parseSlackInteraction(
      slackButtonClickBody("appr_round3", APPROVE_ALWAYS_ACTION_ID),
    );
    expect(parsed.kind).toBe("approval_action");
    if (parsed.kind === "approval_action") {
      expect(parsed.decision).toBe("grant");
      expect(parsed.always).toBe(true);
      expect(parsed.approvalId).toBe("appr_round3");
    }
    // A plain Approve carries NO always key (wire back-compat).
    const plain = parseSlackInteraction(slackButtonClickBody("appr_round4", APPROVE_ACTION_ID));
    expect(plain).not.toHaveProperty("always");
  });

  test("the clicker's workspace comes from team.id, else user.team_id, else none", () => {
    const fromTeam = parseSlackInteraction(
      slackButtonClickBody("appr_t1", APPROVE_ACTION_ID, { team: { id: "T7" } }),
    );
    expect(fromTeam.kind === "approval_action" && fromTeam.teamId).toBe("T7");
    const fromUser = parseSlackInteraction(
      slackButtonClickBody("appr_t2", APPROVE_ACTION_ID, { user: { id: "U9", team_id: "T8" } }),
    );
    expect(fromUser.kind === "approval_action" && fromUser.teamId).toBe("T8");
    const both = parseSlackInteraction(
      slackButtonClickBody("appr_t3", APPROVE_ACTION_ID, {
        team: { id: "T7" },
        user: { id: "U9", team_id: "T8" },
      }),
    );
    expect(both.kind === "approval_action" && both.teamId).toBe("T7");
    const none = parseSlackInteraction(slackButtonClickBody("appr_t4", APPROVE_ACTION_ID));
    expect(none).not.toHaveProperty("teamId");
  });

  test("recovers the approvalId from block_id when value is absent", () => {
    const payload = {
      type: "block_actions",
      user: { id: "U9" },
      actions: [
        { action_id: APPROVE_ACTION_ID, block_id: `${APPROVAL_BLOCK_ID_PREFIX}appr_fromblock` },
      ],
    };
    const parsed = parseSlackInteraction(`payload=${encodeURIComponent(JSON.stringify(payload))}`);
    expect(parsed.kind === "approval_action" && parsed.approvalId).toBe("appr_fromblock");
  });

  test("skips a non-approval interaction (unknown action_id)", () => {
    const payload = {
      type: "block_actions",
      user: { id: "U9" },
      actions: [{ action_id: "some_other_button", value: "x" }],
    };
    expect(
      parseSlackInteraction(`payload=${encodeURIComponent(JSON.stringify(payload))}`).kind,
    ).toBe("skip");
  });

  test("skips a non-block_actions payload, malformed JSON, and a missing payload", () => {
    const viewSubmit = `payload=${encodeURIComponent(JSON.stringify({ type: "view_submission" }))}`;
    expect(parseSlackInteraction(viewSubmit).kind).toBe("skip");
    expect(parseSlackInteraction("payload=%7Bnot-json").kind).toBe("skip");
    expect(parseSlackInteraction("token=abc&team_id=T1").kind).toBe("skip");
  });

  test("skips when the deciding user is missing (can't attribute the decision)", () => {
    const payload = {
      type: "block_actions",
      actions: [{ action_id: APPROVE_ACTION_ID, value: "appr_x" }],
    };
    expect(
      parseSlackInteraction(`payload=${encodeURIComponent(JSON.stringify(payload))}`).kind,
    ).toBe("skip");
  });
});

describe("actions webhook — signature verification (same signing machinery)", () => {
  test("adapter.verify accepts a correctly signed interactivity body", () => {
    const body = slackButtonClickBody("appr_sig", APPROVE_ACTION_ID);
    const ts = 1_700_000_000;
    const headers = new Headers();
    headers.set("x-slack-request-timestamp", String(ts));
    headers.set("x-slack-signature", signSlackBody({ body, timestamp: ts, signingSecret: SECRET }));
    const adapter = createSlackAdapter(
      { botToken: "xoxb", signingSecret: SECRET },
      { now: () => ts * 1000 + 1000 },
    );
    expect(adapter.verify({ headers, body })).toBe(true);
  });

  test("adapter.verify rejects a tampered interactivity body", () => {
    const body = slackButtonClickBody("appr_sig", APPROVE_ACTION_ID);
    const ts = 1_700_000_000;
    const headers = new Headers();
    headers.set("x-slack-request-timestamp", String(ts));
    headers.set("x-slack-signature", signSlackBody({ body, timestamp: ts, signingSecret: SECRET }));
    // Flip Approve → Deny after signing: the signature no longer matches.
    const tampered = body.replace(
      encodeURIComponent(APPROVE_ACTION_ID),
      encodeURIComponent(DENY_ACTION_ID),
    );
    const adapter = createSlackAdapter(
      { botToken: "xoxb", signingSecret: SECRET },
      { now: () => ts * 1000 + 1000 },
    );
    expect(adapter.verify({ headers, body: tampered })).toBe(false);
  });
});

describe("createSlackAdapter — approval methods", () => {
  test("postApproval POSTs blocks to the thread and returns the message ts", async () => {
    const captured: Array<{ url: string; body: Any }> = [];
    const fakeFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      captured.push({
        url: typeof input === "string" ? input : input.toString(),
        body: JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
      });
      return new Response(JSON.stringify({ ok: true, ts: "222.0" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const adapter = createSlackAdapter(
      { botToken: "xoxb-tok", signingSecret: SECRET },
      { apiBaseUrl: "https://slack.test/api", fetch: fakeFetch },
    );
    const res = await adapter.postApproval?.({
      event: EVENT,
      approval: {
        approvalId: "appr_post",
        toolName: "bash",
        inputPreview: "{}",
        surface: "daemon",
      },
    });
    expect(res?.messageTs).toBe("222.0");
    expect(captured[0]?.url).toBe("https://slack.test/api/chat.postMessage");
    expect(captured[0]?.body.channel).toBe("C1");
    expect(captured[0]?.body.thread_ts).toBe("110.0"); // threadTs wins over ts
    expect(Array.isArray(captured[0]?.body.blocks)).toBe(true);
  });

  test("ackApproval prefers response_url with replace_original", async () => {
    const captured: Array<{ url: string; body: Any }> = [];
    const fakeFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      captured.push({
        url: typeof input === "string" ? input : input.toString(),
        body: JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
      });
      return new Response("", { status: 200 });
    }) as unknown as typeof fetch;
    const adapter = createSlackAdapter(
      { botToken: "xoxb-tok", signingSecret: SECRET },
      { apiBaseUrl: "https://slack.test/api", fetch: fakeFetch },
    );
    await adapter.ackApproval?.({
      interaction: {
        kind: "approval_action",
        approvalId: "appr_ack",
        decision: "grant",
        userId: "U9",
        responseUrl: "https://hooks.slack.test/actions/xyz",
      },
      decision: "grant",
      by: "slack:U9",
      toolName: "bash",
    });
    expect(captured[0]?.url).toBe("https://hooks.slack.test/actions/xyz");
    expect(captured[0]?.body.replace_original).toBe(true);
    expect(captured[0]?.body.text).toContain("Approved");
  });

  test("ackApproval falls back to chat.update when there is no response_url", async () => {
    const captured: Array<{ url: string; body: Any }> = [];
    const fakeFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      captured.push({
        url: typeof input === "string" ? input : input.toString(),
        body: JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const adapter = createSlackAdapter(
      { botToken: "xoxb-tok", signingSecret: SECRET },
      { apiBaseUrl: "https://slack.test/api", fetch: fakeFetch },
    );
    await adapter.ackApproval?.({
      interaction: {
        kind: "approval_action",
        approvalId: "appr_ack",
        decision: "deny",
        userId: "U9",
        channelId: "C1",
        messageTs: "111.0",
      },
      decision: "deny",
      by: "slack:U9",
    });
    expect(captured[0]?.url).toBe("https://slack.test/api/chat.update");
    expect(captured[0]?.body.ts).toBe("111.0");
    expect(captured[0]?.body.text).toContain("Denied");
  });

  test("answerInteraction answers the clicker alone, leaving the card", async () => {
    const captured: Array<{ url: string; body: Any }> = [];
    const fakeFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      captured.push({
        url: typeof input === "string" ? input : input.toString(),
        body: JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
      });
      return new Response("", { status: 200 });
    }) as unknown as typeof fetch;
    const adapter = createSlackAdapter(
      { botToken: "xoxb-tok", signingSecret: SECRET },
      { apiBaseUrl: "https://slack.test/api", fetch: fakeFetch },
    );
    const interaction = {
      kind: "approval_action" as const,
      approvalId: "appr_eph",
      decision: "grant" as const,
      userId: "U9",
      responseUrl: "https://hooks.slack.test/actions/eph",
    };
    await adapter.answerInteraction?.({ interaction, text: "Link your CrewHaus account" });
    expect(captured).toEqual([
      {
        url: "https://hooks.slack.test/actions/eph",
        body: {
          response_type: "ephemeral",
          replace_original: false,
          text: "Link your CrewHaus account",
        },
      },
    ]);
    // With nowhere to answer, it says so rather than posting anywhere else.
    const { responseUrl: _gone, ...bare } = interaction;
    await expect(adapter.answerInteraction?.({ interaction: bare, text: "x" })).rejects.toThrow(
      /response_url/,
    );
    expect(captured).toHaveLength(1);
  });

  test("ackApproval renders the current state when it is given", async () => {
    const captured: Array<{ body: Any }> = [];
    const fakeFetch: typeof fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      captured.push({ body: JSON.parse(typeof init?.body === "string" ? init.body : "{}") });
      return new Response("", { status: 200 });
    }) as unknown as typeof fetch;
    const adapter = createSlackAdapter(
      { botToken: "xoxb-tok", signingSecret: SECRET },
      { apiBaseUrl: "https://slack.test/api", fetch: fakeFetch },
    );
    await adapter.ackApproval?.({
      interaction: {
        kind: "approval_action",
        approvalId: "appr_state",
        decision: "grant",
        always: true,
        userId: "U9",
        responseUrl: "https://hooks.slack.test/actions/state",
      },
      decision: "grant",
      by: "slack",
      toolName: "Write",
      state: "Approved, and allowed for 30 days",
    });
    expect(captured[0]?.body.text).toBe("✅ `Write`: Approved, and allowed for 30 days");
  });

  test("parseInteraction delegates to the parser", () => {
    const adapter = createSlackAdapter({ botToken: "xoxb", signingSecret: SECRET });
    const parsed = adapter.parseInteraction?.({
      headers: new Headers(),
      body: slackButtonClickBody("appr_deleg", APPROVE_ACTION_ID),
    });
    expect(parsed?.kind === "approval_action" && parsed.approvalId).toBe("appr_deleg");
  });
});

describe("#383 — always-allow ack rendering", () => {
  test("an always grant acks as 'Approved (always)' with the narrow rule's note", () => {
    const msg = buildApprovalAckMessage({
      decision: "grant",
      by: "slack:U9",
      toolName: "log_knowledge_gap",
      always: true,
    });
    expect(msg.text).toBe(
      "✅ Approved (always) `log_knowledge_gap` by slack:U9 — this exact call is allowed for 30 days",
    );
  });

  test("a state line is the ack, with the tool and no person", () => {
    const msg = buildApprovalAckMessage({
      decision: "grant",
      by: "slack",
      toolName: "Write",
      always: true,
      state: "Allowed once; the owner was asked to allow it from now on",
    });
    expect(msg.text).toBe("✅ `Write`: Allowed once; the owner was asked to allow it from now on");
    expect(buildApprovalAckMessage({ decision: "deny", by: "slack", state: "Denied" }).text).toBe(
      "🚫 Denied",
    );
  });

  test("a plain grant and a deny render unchanged", () => {
    expect(buildApprovalAckMessage({ decision: "grant", by: "x" }).text).toBe("✅ Approved by x");
    expect(buildApprovalAckMessage({ decision: "deny", by: "x", always: true }).text).toBe(
      "🚫 Denied by x",
    );
  });
});
