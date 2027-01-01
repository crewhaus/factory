/** Home's assistant in a journey: released, asking a model on loopback, and turned on. */
import { hostname, userInfo } from "node:os";
import { ensureAccessSetUp, localActorOf } from "@crewhaus/access-control";
import type { HangarServerOptions } from "@crewhaus/hangar-server";
import type { Page } from "playwright";
import { type FakeModel, type FakeModelReply, fakeModel } from "service-fakes";
import type { Home } from "../boot";
import type { JourneyScope } from "./journey";

type Options = NonNullable<HangarServerOptions["assistant"]>;
type Port = NonNullable<Options["model"]>;
type Request = Parameters<Port["complete"]>[0];
type Answer = Awaited<ReturnType<Port["complete"]>>;

const MODEL = "claude-sonnet-5";

/** One of the port's messages, as the Messages API takes it. */
const messageOf = ({ role, content }: Request["messages"][number]) => ({
  role,
  content: content.map((block) =>
    block.type === "tool_call"
      ? { type: "tool_use", id: block.id, name: block.name, input: block.input }
      : block.type === "tool_result"
        ? { type: "tool_result", tool_use_id: block.id, content: block.text }
        : { type: "text", text: block.text },
  ),
});

/** Send one request to a fake over the wire, as the command line's own port does. */
async function send(fake: FakeModel, request: Request): Promise<Answer> {
  const answered = await fetch(`${fake.url}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": ["e2e", "model"].join("-") },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: request.maxTokens,
      system: request.system,
      messages: request.messages.map(messageOf),
      tools: request.tools.map(({ name, description, inputSchema }) => ({
        name,
        description,
        input_schema: inputSchema,
      })),
    }),
    signal: request.signal,
  });
  if (!answered.ok) throw new Error(`the fake model answered ${answered.status}`);
  const body = (await answered.json()) as {
    content: readonly {
      type: string;
      text?: string;
      id?: string;
      name?: string;
      input?: unknown;
    }[];
    usage: { input_tokens: number; output_tokens: number };
  };
  return {
    blocks: body.content.map((block) =>
      block.type === "tool_use"
        ? {
            type: "tool_call" as const,
            id: String(block.id),
            name: String(block.name),
            input: block.input,
          }
        : { type: "text" as const, text: block.text ?? "" },
    ),
    provider: "anthropic",
    model: MODEL,
    usage: { inputTokens: body.usage.input_tokens, outputTokens: body.usage.output_tokens },
  };
}

export type ModelOnLoopback = {
  readonly options: Options;
  /** What it says next, one reply a call; the last one stays. */
  script(...replies: FakeModelReply[]): void;
  /** Everything it was ever sent, as text. */
  sent(): string;
  count(): number;
};

/** A model on loopback that says one reply after another. */
export function modelOnLoopback(scope: JourneyScope): ModelOnLoopback {
  const all: FakeModel[] = [];
  let next: FakeModel[] = [];
  scope.defer(async () => {
    for (const fake of all) await fake.stop();
  });
  return {
    options: {
      released: true,
      model: {
        ready: () => ({ state: "ready", provider: "anthropic", model: MODEL }),
        complete: async (request) => {
          const fake = next.length > 1 ? next.shift() : next[0];
          if (fake === undefined) throw new Error("nothing was scripted for the model to say");
          return await send(fake, request);
        },
      },
    },
    script: (...replies) => {
      next = replies.map((defaultReply) => fakeModel({ defaultReply }));
      all.push(...next);
    },
    sent: () => JSON.stringify(all.flatMap((fake) => fake.requests().map(({ body }) => body))),
    count: () => all.reduce((n, fake) => n + fake.count(), 0),
  };
}

/** Turn it on as the owner does, through the API and with Home's own key. */
export async function turnAssistantOn(home: Home): Promise<void> {
  const answered = await fetch(new URL("/api/v1/assistant/settings", home.url), {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: `Bearer ${home.token}` },
    body: JSON.stringify({ enabled: true, provider: "anthropic", dailyCapUsd: 100 }),
  });
  if (!answered.ok) throw new Error(`the assistant was not turned on: ${await answered.text()}`);
}

/**
 * Let it carry out one operation on one harness, as the owner does, with Home's own key. A
 * rule is its owner's, so who owns this Home is on record first, as it is once someone has
 * signed in on this computer.
 */
export async function letAssistantAct(
  home: Home,
  harness: string,
  operation: string,
): Promise<void> {
  const localActor = localActorOf({ username: userInfo().username, hostname: hostname() });
  const setUp = await ensureAccessSetUp(home.hangarRoot, { localActor });
  if (!setUp.ok) throw new Error(`this Home has no owner on record: ${setUp.reason}`);
  const terms = { scope: { operations: [operation], harnesses: [harness], daily: 100 } };
  const post = async (path: string, body: object): Promise<Record<string, unknown>> => {
    const answered = await fetch(new URL(path, home.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${home.token}` },
      body: JSON.stringify(body),
    });
    if (!answered.ok) throw new Error(`no rule was turned on: ${await answered.text()}`);
    return (await answered.json()) as Record<string, unknown>;
  };
  const rules = "/api/v1/home/delegations";
  const { consequencesDigest } = await post(`${rules}/preview`, { terms });
  await post(rules, { terms, consequencesDigest, confirm: "Home" });
}

/** An answer longer than the panel is high. */
export const LONG_ANSWER = "The office opens at eight and closes at six. ".repeat(40).trim();

/**
 * Ask one question after another with the keyboard, the field in focus, and see each
 * answered. The reader has read to the conversation's end before each.
 */
export async function askInTurn(page: Page, questions: readonly string[]): Promise<void> {
  const replies = page.locator("[data-assistant] .assistant-reply");
  for (const question of questions) {
    const before = await replies.count();
    await page.locator("[data-assistant] .assistant-list").evaluate((list) => {
      list.scrollTop = list.scrollHeight;
    });
    await page.keyboard.type(question);
    await page.keyboard.press("Enter");
    await replies.nth(before).waitFor({ timeout: 20_000 });
  }
}

/** On a screen with room for it, the conversation scrolls and the panel around it does not. */
export async function onlyConversationScrolls(page: Page): Promise<void> {
  const size = page.viewportSize();
  const where = `the assistant at ${size?.width}x${size?.height}`;
  const [panel, list] = await page
    .locator("[data-assistant], [data-assistant] .assistant-list")
    .evaluateAll((nodes) => nodes.map((node) => node.scrollHeight - node.clientHeight));
  if (list === undefined || list <= 0) throw new Error(`${where}: the conversation is not long`);
  if (panel !== 0) throw new Error(`${where}: the panel itself scrolls by ${panel} px`);
}

/** Whether the start of the newest exchange is on the screen, inside the panel. */
export async function newestInView(page: Page): Promise<void> {
  const size = page.viewportSize();
  const seen = await page
    .locator("[data-assistant] .assistant-turn")
    .last()
    .evaluate((node) => {
      const panel = node.closest("[data-assistant]")?.getBoundingClientRect();
      const { top } = node.getBoundingClientRect();
      return panel !== undefined && top >= Math.max(panel.top, 0) - 1 && top < panel.bottom - 24;
    });
  if (!seen) {
    throw new Error(`the assistant at ${size?.width}x${size?.height}: a new answer is out of view`);
  }
}

/**
 * On a short screen: the question field, the button that asks, where the question goes and
 * the panel's own Close can each be scrolled to whole, and none of them lies over another or
 * over the conversation.
 */
export async function fitsShortScreen(page: Page, closeName: RegExp): Promise<void> {
  const panel = page.locator("[data-assistant]");
  const size = page.viewportSize();
  const where = `the assistant at ${size?.width}x${size?.height}`;
  const parts = [
    ["the question field", panel.getByLabel("Your question")],
    ["Ask", panel.getByRole("button", { name: "Ask", exact: true })],
    ["where the question goes", panel.getByText(/^Sent to /)],
    ["Close", panel.getByRole("button", { name: closeName })],
  ] as const;
  const heldAt = page.locator(":focus");
  for (const [what, part] of parts) {
    await part.scrollIntoViewIfNeeded();
    const seen = await part.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const top = document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2);
      return {
        whole: box.top >= -1 && box.bottom <= innerHeight + 1 && box.left >= 0,
        uncovered: top !== null && (node.contains(top) || top.contains(node)),
      };
    });
    if (!seen.whole) throw new Error(`${where}: ${what} can't be scrolled to whole`);
    if (!seen.uncovered) throw new Error(`${where}: something lies over ${what}`);
  }
  const boxes = await Promise.all(
    [...parts, ["the conversation", panel.locator(".assistant-list")] as const].map(
      async ([what, part]) => ({ what, box: await part.boundingBox() }),
    ),
  );
  for (const [i, one] of boxes.entries()) {
    for (const two of boxes.slice(i + 1)) {
      if (one.box === null || two.box === null) throw new Error(`${where}: a part is not drawn`);
      const across =
        Math.min(one.box.x + one.box.width, two.box.x + two.box.width) -
        Math.max(one.box.x, two.box.x);
      const down =
        Math.min(one.box.y + one.box.height, two.box.y + two.box.height) -
        Math.max(one.box.y, two.box.y);
      if (across > 1 && down > 1) throw new Error(`${where}: ${one.what} and ${two.what} overlap`);
    }
  }
  if ((await heldAt.count()) > 0) await heldAt.scrollIntoViewIfNeeded();
}
