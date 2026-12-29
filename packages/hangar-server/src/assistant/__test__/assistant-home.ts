/** A Home whose assistant is released and turned on, asked through its own API. */
import { type V1Home, v1Home } from "../../__test__/v1-home";
import type { BootOptions } from "../../testkit";
import { type ScriptedModel, scriptedModel } from "./scripted-model";

export type Asked = { status: number; body: Record<string, unknown> };

export type AssistantHome = V1Home & {
  readonly model: ScriptedModel;
  ask(
    question: string,
    about: string,
    opts?: { secret?: string; conversation?: string },
  ): Promise<Asked>;
  settings(body: unknown, opts?: { secret?: string }): Promise<Asked>;
};

export async function assistantHome(
  opts: BootOptions & { readonly off?: true } = {},
): Promise<AssistantHome> {
  const model = scriptedModel();
  const { off, ...boot } = opts;
  const home = await v1Home({ assistant: { released: true, model }, ...boot });
  const settings: AssistantHome["settings"] = (body, o = {}) =>
    home.call("PUT", "/api/v1/assistant/settings", { body, ...o });
  if (off !== true) {
    const on = await settings({ enabled: true, provider: "anthropic", dailyCapUsd: 100 });
    if (on.status !== 200) throw new Error(`not turned on: ${JSON.stringify(on.body)}`);
  }
  return {
    ...home,
    model,
    settings,
    ask: (question, about, o = {}) =>
      home.call("POST", "/api/v1/assistant/turns", {
        body: {
          question,
          about,
          ...(o.conversation !== undefined ? { conversation: o.conversation } : {}),
        },
        ...(o.secret !== undefined ? { secret: o.secret } : {}),
      }),
  };
}

export const aboutHarness = (id: string): string => `home/harness/${id}`;

export const errorOf = (res: Asked): Record<string, unknown> =>
  (res.body["error"] ?? {}) as Record<string, unknown>;
