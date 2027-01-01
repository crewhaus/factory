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
  /** Turn a rule for the assistant on over these harnesses, and answer its id. */
  allow(
    harnesses: readonly string[],
    scope?: { operations?: readonly string[]; daily?: number; days?: number },
  ): Promise<string>;
  /** Turn a rule off. */
  forbid(rule: string): Promise<void>;
  /** Confirm a plan an answer holds. */
  confirm(
    answer: Asked,
    opts?: {
      secret?: string;
      key?: string;
      plan?: number;
      planDigest?: string;
      conversation?: string;
    },
  ): Promise<Asked>;
};

/** The plan an answer holds. */
export type PlanShown = {
  plan: number;
  planDigest: string;
  rule: string;
  revision: number;
  operations: { operation: string; title: string; details: { label: string; text: string }[] }[];
  cannot: { title: string; needs: string }[];
};
export const planIn = (answer: Asked): PlanShown | undefined =>
  answer.body["plan"] as PlanShown | undefined;

export async function assistantHome(
  opts: BootOptions & { readonly off?: true; readonly acts?: true } = {},
): Promise<AssistantHome> {
  const model = scriptedModel();
  const { off, acts, ...boot } = opts;
  const assistant = { released: true, model, ...(acts === true ? { actReleased: true } : {}) };
  const home = await v1Home({ assistant, ...boot });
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
    async allow(harnesses, { days, ...scope } = {}) {
      const terms = {
        ...(days !== undefined ? { days } : {}),
        scope: { operations: ["controls.pause"], harnesses, ...scope },
      };
      const at = "/api/v1/home/delegations";
      const page = await home.call("POST", `${at}/preview`, { body: { terms } });
      const { consequencesDigest } = page.body;
      const on = await home.call("POST", at, {
        body: { terms, consequencesDigest, confirm: "Home" },
      });
      if (on.status !== 200) throw new Error(`no rule: ${JSON.stringify(on.body)}`);
      return (on.body["rule"] as { id: string }).id;
    },
    async forbid(rule) {
      const off = await home.call("POST", `/api/v1/home/delegations/${rule}/revoke`, { body: {} });
      if (off.status !== 200) throw new Error(`still on: ${JSON.stringify(off.body)}`);
    },
    confirm(answer, o = {}) {
      const { plan, planDigest } = planIn(answer) ?? { plan: 1, planDigest: "0".repeat(64) };
      const conversation = o.conversation ?? String(answer.body["conversation"]);
      return home.call("POST", `/api/v1/assistant/turns/${conversation}/act`, {
        body: { plan: o.plan ?? plan, planDigest: o.planDigest ?? planDigest },
        ...(o.secret !== undefined ? { secret: o.secret } : {}),
        ...(o.key !== undefined ? { headers: { "idempotency-key": o.key } } : {}),
      });
    },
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
