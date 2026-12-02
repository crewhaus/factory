import { randomBytes } from "node:crypto";
/**
 * Catalog R4 `tool-vision-grounding` — Section 25 BROW.
 *
 * `FindElement(description)` — natural-language → bounding-box. Takes
 * a description, takes a fresh screenshot via the configured driver,
 * sends both to a vision-capable Claude model, parses out the bbox the
 * model returns, and surfaces it back to the calling agent.
 *
 * The grounding model is configurable. Defaults to the agent's primary
 * model so the cost stays consistent with the rest of the agent loop.
 *
 * Output shape (returned as JSON in the tool result):
 *   {
 *     "bbox": { "x": 100, "y": 50, "width": 80, "height": 24 },
 *     "centerX": 140, "centerY": 62,
 *     "confidence": "high" | "medium" | "low"
 *   }
 *
 * The center coordinates are pre-computed so the agent can pipe them
 * straight into `Click(x, y)` without arithmetic.
 *
 * Determinism: low-temperature model call + a strict fenced-JSON
 * extractor matching the planner's pattern. One auto-retry on parse
 * failure. A reply without a usable confidence is reported as
 * `"unknown"`, with a note saying so, never as a made-up level.
 *
 * Safety (0.7.1):
 *  - The grounding model reads a screenshot of a page an attacker may
 *    control, so its reply is never quoted back: a failure is one of a few
 *    fixed sentences, and the output classifier stays on.
 *  - The call sends the screenshot and the model's `description` to the
 *    grounding model's provider, so the tool is `scope: "external"` with
 *    `ioCapability: "network"` (readOnly kept), like `ImageGenerate`.
 *  - When both attempts fail, the tool throws a `VisionGroundingError`
 *    (`[FindElement error] …`), so the call is recorded as failed. It used
 *    to return that sentence as an ordinary result. A provider adapter's
 *    own error (404 model, 429, rejected key) is shown, credentials in a
 *    URL redacted; any other error is named only.
 *  - Each grounding request is published on the run's trace bus (from
 *    `ctx.runContext`, else `ctx.bridge.runContext`, where the runtime puts
 *    it) as a `model_request` / `model_response` pair with role
 *    `"grounding"`, so cost-tracker prices it and `budget:` counts it; it
 *    used to be spent unseen.
 *  - In a budgeted run each grounding request reserves its worst case on the
 *    run's spend meter (`ctx.bridge.spend`, where the runtime puts it) before
 *    it is sent, so the run's cap and the harness's `budget.period` count it
 *    as they count the agent's own calls. It settles on the usage the stream
 *    reported, at its reserved worst case when a sent call failed without
 *    one, and is released when nothing was sent. A refusal sends nothing and
 *    fails the tool call without a second attempt.
 */
import {
  type ProviderAdapter,
  type ProviderRequest,
  type StreamEvent,
  consumeStream,
  extractFirstText,
} from "@crewhaus/adapter-anthropic";
import type { Driver } from "@crewhaus/computer-use-driver";
import {
  type SpendMeter,
  type StreamReport,
  estimateCallMicros,
  failedCallSpend,
  notingUsage,
} from "@crewhaus/cost-tracker/spend";
import { AdapterError, ConfigError, CrewhausError } from "@crewhaus/errors";
import { buildRequestParams } from "@crewhaus/model-plan";
import type { ModelThinking } from "@crewhaus/model-plan";
import { resolveModel } from "@crewhaus/model-router";
import { buildTool } from "@crewhaus/tool-builder";
import type { RegisteredTool, ToolExecuteContext } from "@crewhaus/tool-catalog";
import { redactUrlCredentialsInText } from "@crewhaus/tool-safety/env";
import { z } from "zod";
import { fencedBody } from "./fence";

export class VisionGroundingError extends CrewhausError {
  override readonly name = "VisionGroundingError";
  constructor(message: string, cause?: unknown) {
    super("tool", message, cause);
  }
}

const BUDGET_REFUSED = {
  run: "this run's budget is used up",
  share: "this agent's budget share is used up",
  period: "the budget for this period is used up",
} as const;

/**
 * The budget refused a grounding call: nothing was sent. `scope` names the cap
 * that refused (`run`, a sub-agent's `share`, or the harness's `period`).
 */
export class GroundingBudgetError extends VisionGroundingError {
  readonly scope: "run" | "share" | "period";
  constructor(scope: "run" | "share" | "period") {
    super(`[FindElement error] ${BUDGET_REFUSED[scope]}; the grounding call was not sent`);
    this.scope = scope;
  }
}

export type Bbox = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

export type GroundingConfidence = "high" | "medium" | "low" | "unknown";

export type GroundingResult = {
  readonly bbox: Bbox;
  readonly centerX: number;
  readonly centerY: number;
  /** `"unknown"` when the grounding model gave no valid confidence. */
  readonly confidence: GroundingConfidence;
  /** Why the confidence is `"unknown"`; absent otherwise. */
  readonly note?: string;
};

const findElementSchema = z
  .object({
    description: z
      .string()
      .min(1)
      .describe(
        "Natural-language description of the UI element you want coordinates for, e.g. 'the Submit button'.",
      ),
  })
  .strict();

export type CreateFindElementToolOptions = {
  readonly driver: Driver;
  /** Model the grounding call uses. Defaults to the agent's primary model. */
  readonly model: string;
  /** Test injection: bypass the model-router. */
  readonly _adapter?: ProviderAdapter;
  /**
   * 0.6.0 §4.2 — the request params a `models:` profile pins on the
   * GROUNDING slot (`groundingModel: $vision`), lowered as
   * `IrBrowserV0.groundingParams`. The grounding call's own 512-token
   * ceiling is the base; the profile overrides `max_tokens` / `thinking` /
   * `temperature` field-by-field through the shared `buildRequestParams`.
   * Absent → the pre-0.6.0 request, byte-identical.
   */
  readonly params?: {
    readonly thinking?: ModelThinking;
    readonly maxTokens?: number;
    readonly temperature?: number;
  };
};

const SYSTEM = `You are a vision-grounding assistant. Given a screenshot and a natural-language
description of a UI element, you return the element's bounding box in viewport pixel
coordinates.

Return ONLY a JSON object inside a single \`\`\`json fenced code block, no prose:

\`\`\`json
{
  "bbox": { "x": 100, "y": 50, "width": 80, "height": 24 },
  "confidence": "high"
}
\`\`\`

Rules:
- Coordinates are in viewport pixels (origin top-left).
- Confidence: "high" if you can pinpoint the element, "medium" if approximate,
  "low" if uncertain — but ALWAYS return a bbox.
- If the element is not visible, return your best guess of where it would be
  with confidence "low".
`;

// Every message below is a fixed sentence. The reply comes from a model that
// read an untrusted page, so no part of it is ever quoted into the result,
// and the parser's own error (which quotes tokens) is not kept either.

function extractJson(text: string): string {
  const fenced = fencedBody(text);
  if (fenced) return fenced.trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end > start) return text.slice(start, end + 1);
  throw new VisionGroundingError(
    `the grounding model's reply had no JSON block (${text.length} chars)`,
  );
}

function parseBbox(json: string): {
  bbox: Bbox;
  confidence: GroundingConfidence;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new VisionGroundingError(
      `the grounding model's JSON did not parse (${json.length} chars)`,
    );
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new VisionGroundingError("grounding output JSON is not an object");
  }
  const obj = parsed as { bbox?: unknown; confidence?: unknown };
  const b = obj.bbox as { x?: unknown; y?: unknown; width?: unknown; height?: unknown } | undefined;
  if (
    b === undefined ||
    typeof b.x !== "number" ||
    typeof b.y !== "number" ||
    typeof b.width !== "number" ||
    typeof b.height !== "number"
  ) {
    throw new VisionGroundingError("grounding output bbox is missing numeric x/y/width/height");
  }
  // A missing or unrecognised confidence is not evidence of any level.
  const confidence: GroundingConfidence =
    obj.confidence === "high" || obj.confidence === "medium" || obj.confidence === "low"
      ? obj.confidence
      : "unknown";
  return {
    bbox: {
      x: Math.round(b.x),
      y: Math.round(b.y),
      width: Math.round(b.width),
      height: Math.round(b.height),
    },
    confidence,
  };
}

/** The longest adapter error text a FindElement failure quotes. */
const ADAPTER_ERROR_MAX_CHARS = 500;

/** An adapter error's own sentence, credentials in any URL redacted, capped. */
function adapterErrorText(err: AdapterError): string {
  const text = redactUrlCredentialsInText(err.message);
  return text.length > ADAPTER_ERROR_MAX_CHARS
    ? `${text.slice(0, ADAPTER_ERROR_MAX_CHARS)}… (${text.length - ADAPTER_ERROR_MAX_CHARS} more chars)`
    : text;
}

/** The run's trace bus, as FindElement uses it. */
type GroundingBus = NonNullable<NonNullable<ToolExecuteContext["runContext"]>["eventBus"]>;

/**
 * The run context, wherever the caller put it. The runtime hands tools the
 * run context on `ctx.bridge` (tool-executor forwards `bridge` verbatim and
 * never sets `ctx.runContext`), so reading `ctx.runContext` alone metered
 * nothing in a real run.
 */
function runContextOf(
  ctx: ToolExecuteContext | undefined,
): ToolExecuteContext["runContext"] | undefined {
  if (ctx?.runContext !== undefined) return ctx.runContext;
  const bridge = ctx?.bridge as { runContext?: ToolExecuteContext["runContext"] } | undefined;
  return bridge?.runContext;
}

/** The run's spend meter, where the runtime puts it for a tool (`ctx.bridge.spend`). */
function spendOf(ctx: ToolExecuteContext | undefined): SpendMeter | undefined {
  const bridge = ctx?.bridge as { spend?: SpendMeter } | undefined;
  return bridge?.spend;
}

type GroundingCall = {
  readonly adapter: ProviderAdapter;
  /** Wire model id (what the provider is called with, and what pricing keys on). */
  readonly modelId: string;
  /** The model string as configured, when it differs from the wire id. */
  readonly specModel?: string;
  readonly bus?: GroundingBus;
  /** The run's spend meter: each request reserves on it before it is sent. */
  readonly spend?: SpendMeter;
  /** The tool call's stop: it ends a wait for room on `spend`. */
  readonly signal?: AbortSignal;
};

/** Whether `signal` has aborted, read afresh (never narrowed by an earlier read). */
function isStopped(signal: AbortSignal): boolean {
  return signal.aborted;
}

/** The error a stopped wait for room ends with. */
function stoppedError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error("the grounding call was stopped while it waited for budget room");
  err.name = "AbortError";
  return err;
}

/**
 * Reserve a grounding request's worst case on `spend`: what it sends at the
 * input rate, its `maxTokens` at the output rate. It waits while only other
 * calls' reservations stand in the way, until `signal` aborts (then it holds
 * nothing and throws); a refusal throws a {@link GroundingBudgetError}.
 */
async function reserveGrounding(
  spend: SpendMeter,
  id: string,
  call: GroundingCall,
  request: ProviderRequest,
): Promise<void> {
  const chars = JSON.stringify({ system: request.system, messages: request.messages }).length;
  const estimate = estimateCallMicros(
    chars,
    0,
    request.maxTokens,
    call.adapter.providerId,
    call.modelId,
    spend.pricing,
  );
  const meta = { role: "grounding", model: call.modelId };
  const signal = call.signal;
  for (;;) {
    if (signal !== undefined && isStopped(signal)) throw stoppedError(signal);
    const answer = await spend.reserve(id, estimate, meta);
    if (answer.admit) {
      // A stop that landed while the ledger answered: nothing is sent.
      if (signal !== undefined && isStopped(signal)) {
        await spend.release(id);
        throw stoppedError(signal);
      }
      return;
    }
    if (answer.on === "spent") throw new GroundingBudgetError(answer.scope ?? "run");
    await untilSettledOrStopped(answer.settled, signal);
  }
}

/** `settled`, or the stop's error as soon as `signal` aborts. */
function untilSettledOrStopped(
  settled: Promise<void>,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal === undefined) return settled;
  if (signal.aborted) return Promise.reject(stoppedError(signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => reject(stoppedError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    settled.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function callGrounding(
  call: GroundingCall,
  description: string,
  pngBytes: Uint8Array,
  params?: CreateFindElementToolOptions["params"],
): Promise<string> {
  const { adapter, modelId, bus, spend } = call;
  const b64 = Buffer.from(pngBytes).toString("base64");
  // 0.6.0 §4.2 — the grounding profile's pinned params over the call's own
  // 512-token ceiling; `effectiveMaxTokens` keeps a thinking budget from
  // crowding the bbox JSON out.
  const resolved = buildRequestParams(params ?? {}, { maxTokens: 512 });
  const request: ProviderRequest = {
    model: modelId,
    maxTokens: resolved.effectiveMaxTokens,
    ...(resolved.thinking !== undefined ? { thinking: resolved.thinking } : {}),
    ...(resolved.reasoningEffort !== undefined
      ? { reasoningEffort: resolved.reasoningEffort }
      : {}),
    ...(resolved.temperature !== undefined ? { temperature: resolved.temperature } : {}),
    system: [{ type: "text", text: SYSTEM }],
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: b64 },
          },
          {
            type: "text",
            text: `Find: ${description}\n\nReturn the bounding box JSON.`,
          },
        ],
      },
    ],
  };
  // Metered like compaction's side-call: a request/response pair on the run
  // bus, sharing one span, so cost-tracker prices it and `budget:` counts
  // it. The role is auxiliary (it serves the answer; it is not the answer).
  const specModelField =
    call.specModel !== undefined && call.specModel !== modelId ? { specModel: call.specModel } : {};
  const startEnvelope = bus?.envelope();
  // In a budgeted run, the request's worst case is reserved before it is sent.
  const spendId = `rsv_grounding_${startEnvelope?.spanId ?? randomBytes(8).toString("hex")}`;
  const spendMeta = { role: "grounding", model: modelId };
  if (spend !== undefined) await reserveGrounding(spend, spendId, call, request);
  const report: StreamReport = {};
  const stream: AsyncIterable<StreamEvent> =
    spend !== undefined ? notingUsage(adapter.stream(request), report) : adapter.stream(request);
  if (bus !== undefined && startEnvelope !== undefined) {
    bus.publish({
      ...startEnvelope,
      kind: "model_request",
      model: modelId,
      ...specModelField,
      provider: adapter.providerId,
      messageCount: 1,
      toolCount: 0,
      streaming: false,
      role: "grounding",
    });
  }
  const t0 = performance.now();
  let message: Awaited<ReturnType<typeof consumeStream>>;
  const zero = { provider: adapter.providerId, modelId, input: 0, output: 0 };
  try {
    message = await consumeStream(stream);
  } catch (err) {
    // A call that reached no provider spends nothing; one the provider refused
    // outright counts $0; any other is counted at the usage it reported, else at
    // its reserved worst case.
    if (spend !== undefined && report.usage !== undefined) {
      await spend.settle(spendId, { ...zero, ...report.usage }, spendMeta);
    } else if (spend !== undefined) {
      const counted = failedCallSpend(err, report.started === true);
      if (counted === "release") await spend.release(spendId);
      else if (counted === "zero") await spend.settle(spendId, zero, spendMeta);
      else await spend.settleUnreported(spendId, spendMeta);
    }
    throw err;
  }
  // A stream that ended without its final counts is counted at its worst case.
  if (spend !== undefined && report.usage === undefined) {
    await spend.settleUnreported(spendId, spendMeta);
  } else if (spend !== undefined) {
    await spend.settle(
      spendId,
      {
        ...zero,
        input: message.usage.input,
        output: message.usage.output,
        ...(message.usage.cacheRead !== undefined ? { cacheRead: message.usage.cacheRead } : {}),
        ...(message.usage.cacheCreate !== undefined
          ? { cacheCreate: message.usage.cacheCreate }
          : {}),
      },
      spendMeta,
    );
  }
  if (bus !== undefined && startEnvelope !== undefined) {
    bus.publish({
      ...bus.envelope(),
      spanId: startEnvelope.spanId,
      kind: "model_response",
      model: modelId,
      ...specModelField,
      provider: adapter.providerId,
      stopReason: message.stopReason,
      usage: message.usage,
      durationMs: performance.now() - t0,
      role: "grounding",
    });
  }
  const text = extractFirstText(message);
  if (text === undefined) {
    throw new VisionGroundingError("grounding model returned a non-text message");
  }
  return text;
}

export function createFindElementTool(opts: CreateFindElementToolOptions): RegisteredTool {
  return buildTool({
    name: "FindElement",
    description:
      "Find a UI element by natural-language description. Returns a bounding box and pre-computed center coordinates you can pass to Click(x, y).",
    inputSchema: findElementSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: false,
    // The screenshot and the description go to the grounding provider.
    scope: "external",
    ioCapability: "network",
    execute: async (input, ctx) => {
      const resolution = opts._adapter
        ? { adapter: opts._adapter, modelId: opts.model, providerId: opts._adapter.providerId }
        : await resolveModel(opts.model);
      // Section 17 — feature gate BEFORE taking/sending a screenshot: a
      // non-vision grounding model (e.g. a text-only Bedrock family) must
      // fail with a clear ConfigError, not an opaque provider 400 after
      // the image upload.
      if (resolution.adapter.features.vision === false) {
        throw new ConfigError(
          `grounding model "${opts.model}" (provider ${resolution.providerId}) does not support vision — FindElement needs a vision-capable model (set groundingModel to one)`,
        );
      }
      const png = await opts.driver.screenshot();
      const bus = runContextOf(ctx)?.eventBus;
      const spend = spendOf(ctx);
      const call: GroundingCall = {
        adapter: resolution.adapter,
        modelId: resolution.modelId,
        specModel: opts.model,
        ...(bus !== undefined ? { bus } : {}),
        ...(spend !== undefined ? { spend } : {}),
        ...(ctx?.signal !== undefined ? { signal: ctx.signal } : {}),
      };
      let lastErr: unknown;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const text = await callGrounding(call, input.description, png, opts.params);
          const json = extractJson(text);
          const { bbox, confidence } = parseBbox(json);
          const result: GroundingResult = {
            bbox,
            centerX: Math.round(bbox.x + bbox.width / 2),
            centerY: Math.round(bbox.y + bbox.height / 2),
            confidence,
            ...(confidence === "unknown"
              ? { note: "the grounding model gave no confidence for this box" }
              : {}),
          };
          return JSON.stringify(result);
        } catch (err) {
          // A budget refusal or a stop is final: a second attempt would only be refused or stopped.
          if (err instanceof GroundingBudgetError) throw err;
          if (call.signal?.aborted === true) throw err;
          lastErr = err;
        }
      }
      // Both attempts failed: the call failed, so it throws (is_error), as a
      // driver or config failure here already does. This package's own fixed
      // sentences are shown as they are. A provider adapter's error is
      // CrewHaus's own sentence about the request (a wrong model id, a rate
      // limit, a rejected key), never the grounding model's reply, and it is
      // the only thing that tells the model to retry or the operator what to
      // fix: it is shown, with URL credentials redacted and its length
      // capped. Any other error is named, not quoted; it stays as the cause,
      // which the executor never puts in the result.
      if (lastErr instanceof VisionGroundingError) {
        throw new VisionGroundingError(`[FindElement error] ${lastErr.message}`, lastErr);
      }
      if (lastErr instanceof AdapterError) {
        throw new VisionGroundingError(
          `[FindElement error] the grounding call failed: ${adapterErrorText(lastErr)}`,
          lastErr,
        );
      }
      const name =
        lastErr instanceof Error && /^[A-Za-z]{1,64}$/.test(lastErr.name) ? lastErr.name : "Error";
      throw new VisionGroundingError(
        `[FindElement error] the grounding call failed (${name})`,
        lastErr,
      );
    },
  });
}
