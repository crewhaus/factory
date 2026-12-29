import { CrewhausError } from "@crewhaus/errors";
import { escapeJsonString } from "@crewhaus/infra-utils";
import {
  type Bundle,
  type EmitReadmeOptions,
  type IrMcpServerConfig,
  type IrWorkflowStep,
  type IrWorkflowV0,
  renderBundleReadme,
} from "@crewhaus/ir";
import {
  HYBRID_WIRING_IMPORT,
  JUDGE_PANEL_IMPORT,
  poolNeedsHybridWiring,
  renderHybridWiringFields,
  renderJudgePanelFields,
  renderModelWiringFields,
  scopedModelWiringFragment,
} from "@crewhaus/model-service";
import { renderDecisionPolicyField } from "@crewhaus/permission-engine/authority";
import {
  BuiltinToolError,
  type ResolvedTools,
  SANDBOX_AVAILABLE_EXPR,
  type SpecChainBlocks,
  type SpecRepositoryBlocks,
  type ToolSite,
  readmeToolFacts,
  resolveBuiltinTools,
  stampedBlocks,
} from "@crewhaus/tool-categories";

/**
 * Emit a self-contained workflow agent bundle. The generated agent.ts
 * runs each step sequentially via runChatLoop in single-turn mode. Step
 * 1 reads its initial user message from process.stdin (read to EOF);
 * steps 2+ have no user input — they receive a synthetic user message
 * containing the prior step's terminal assistant text.
 *
 * Loop contract 0.4 (Batch A): the spec's `limits` ceilings thread into
 * every step's call — `deadline_ms` bounds the WHOLE run (the runner
 * stamps the deadline once, guards between steps, and arms each step's
 * runtime deadline timer with the remaining budget) while
 * `turn_timeout_ms` bounds one step. Each step carries its own
 * `max_tokens`/`thinking` tuning, `budget` and the spec-declared `hooks`
 * ride along, and `mcp_servers` are wired for real (G05): one shared
 * McpHost boots before the steps and its tools flow to every step that
 * declares tools.
 *
 * Loop contract 0.4 (Batch B, G02) — `kind: "judge"` steps are emitted as
 * JUDGE GATES over the previous non-judge step's output:
 *
 *   - The gate scores `priorOutput` in [0,1] against the judge criteria
 *     via `@crewhaus/eval-judge` (forced-tool scoring, single-criterion
 *     rubric, `(n − 1) / 4` mapping — the createJudgeGrader convention)
 *     on the judge step's resolved `model`.
 *   - Every scoring pass publishes a `judge_verdict` trace event on the
 *     bundle's shared RunContext bus and prints a `[judge <name>]` line.
 *   - `on_fail: retry_previous` re-runs the gated step with the judge's
 *     feedback as a user message after its input — the rationale screened
 *     at the consult boundary first, the score alone when the screen blocks
 *     it — at most `maxRetries` times; a still-failing gate then stops the run
 *     CLASSIFIED (fail-closed — the loop projection's outgoing edge only
 *     fires on "pass"). `halt` stops classified immediately; `continue`
 *     records the verdict and proceeds with the flagged output.
 *   - Gated steps are emitted as re-invocable closures with their input
 *     captured BEFORE the first run, so a retry replays the exact same
 *     user content (not the step's own output).
 *
 * 0.6.0 §7.12 / §6.2 — the `budget` meter now spans the RUN (one
 * `createCostTracker` on the shared `__runContext`, handed to every step as
 * `budgetMeter`), and judge calls publish on that same bus with
 * `role: "judge"`, so they are inside the cap. Remaining v0 honesty notes:
 * judge model calls still ride OUTSIDE the runtime deadline timers
 * (eval-judge drives the provider adapter directly), and in a judge CHAIN a
 * retry re-scores only the retrying judge — earlier judges' verdicts refer
 * to the previous attempt.
 *
 * Future expansion: parallel/conditional steps, fan-out — this v0 emits
 * strictly sequential execution.
 */
/**
 * Evals Wave 4, cluster S (D36 + NEW-shape-1) — `emitWorkflow` options.
 * `evalEntry: true` (set only by `crewhaus compile --with-eval-harness`)
 * additionally emits an exported `runForEval(input, opts)` entry: the SAME
 * step sequence main() drives, parameterized on the trigger input instead of
 * stdin, returning the final step's output, threading the caller's
 * RunContext (step traces + judge verdicts land on the caller's bus) plus
 * optional `sessionRootDir`/`_adapter` seams into every step call — and the
 * CLI main is guarded by `import.meta.main` so the eval bundle can import
 * the compiled runtime without running it. Absent (every existing caller),
 * the emission is byte-identical to before.
 */
export type EmitWorkflowOptions = EmitReadmeOptions & { readonly evalEntry?: boolean };

export function emitWorkflow(ir: IrWorkflowV0, opts: EmitWorkflowOptions = {}): Bundle {
  const files = [
    {
      path: "agent.ts",
      content: renderAgent(ir, opts.evalEntry === true, opts.specHash),
    },
  ];
  // Item 42 — generated bundle README; default ON (`crewhaus compile
  // --no-readme` opts out).
  if (opts.readme !== false) {
    files.push({
      path: "README.md",
      content: renderBundleReadme(ir, { toolFacts: readmeToolFacts(stepSites(ir.steps), ir) }),
    });
  }
  return { files };
}

export class TargetEmitError extends CrewhausError {
  override readonly name = "TargetEmitError";
  constructor(message: string, cause?: unknown) {
    super("compiler", message, cause);
  }
}

/** Each step's tool list and block, with the spec path a message names. */
function stepSites(steps: readonly IrWorkflowStep[]): ReadonlyArray<ToolSite> {
  return steps.map((step, i) => ({
    tools: step.tools,
    toolConfigs: step.toolConfigs,
    path: `steps[${i}].tool_config`,
  }));
}

/**
 * Resolve every step's `tools` through the one shared builtin table
 * (`@crewhaus/tool-categories`): ONE grouped import block for the file, the
 * `tool_config` registrations, and per step the identifiers its runChatLoop
 * receives. A name the workflow shape cannot run throws `TargetEmitError`
 * with the shared message.
 */
function resolveStepTools(
  steps: readonly IrWorkflowStep[],
  blocks?: SpecChainBlocks & SpecRepositoryBlocks,
): {
  readonly imports: ReadonlyArray<string>;
  readonly inits: ReadonlyArray<string>;
  /** Per step (same index as `steps`), the identifiers to pass as tools. */
  readonly byStep: ReadonlyArray<ReadonlyArray<string>>;
  readonly sandbox: boolean;
} {
  let resolved: ResolvedTools;
  try {
    resolved = resolveBuiltinTools("workflow", stepSites(steps), blocks);
  } catch (err) {
    if (err instanceof BuiltinToolError) throw new TargetEmitError(err.message, err);
    throw err;
  }
  return {
    imports: resolved.imports,
    inits: resolved.inits,
    byStep: resolved.sites,
    sandbox: resolved.sandbox,
  };
}

/**
 * Loop contract 0.4 (Batch B, G02) — is this step a judge gate? The IR
 * contract sets `judge` iff `kind === "judge"`; both are checked so a
 * malformed direct-IR step falls through to the regular renderer (and the
 * judge renderer's own guard) instead of emitting a half-gate.
 */
function isJudgeStep(step: IrWorkflowStep): boolean {
  return step.kind === "judge" && step.judge !== undefined;
}

/**
 * Loop contract 0.4 (Batch B, G02) — index of the step a judge at
 * `judgeIdx` gates: the NEAREST earlier non-judge step. Judge steps pass
 * `priorOutput` through untouched, so consecutive judges all gate the
 * same upstream output (two quality bars on one artifact). parseSpec
 * rejects `steps[0]` as a judge; this re-checks for direct emitWorkflow
 * callers (same convention as target-graph's validateGraph).
 */
function gatedStepIndex(steps: readonly IrWorkflowStep[], judgeIdx: number): number {
  for (let i = judgeIdx - 1; i >= 0; i -= 1) {
    const s = steps[i];
    if (s !== undefined && !isJudgeStep(s)) return i;
  }
  throw new TargetEmitError(
    `judge step "${steps[judgeIdx]?.name ?? judgeIdx}" has no earlier non-judge step to gate — a judge cannot be the first step`,
  );
}

/**
 * Fields shared verbatim by every step's runChatLoop call, precomputed
 * once in renderAgent. `hooksExpr` is `__allHooks` when the spec declares
 * `hooks:` (concat with the discovered settings.json hooks), else the
 * pre-existing `__hooks`. `deadlineMs` renders the per-step whole-run
 * deadline guard; `mcpWired` spreads `__mcpTools` into tool-declaring
 * steps (G05). `runContextLine` threads the shared `__runContext` into
 * every call when the workflow carries judge steps (G02) — one bus for
 * step traces and judge verdicts — and is empty otherwise so judge-free
 * bundles stay byte-identical.
 */
type StepShared = {
  /** Per step index, the resolved tool identifiers (see resolveStepTools). */
  readonly stepTools: ReadonlyArray<ReadonlyArray<string>>;
  /** `sandboxAvailable` when some step registers a code-execution tool; "" otherwise. */
  readonly sandboxField: string;
  readonly permFields: string;
  /** G11 — `askMode` + the module-scope `__approvals` store. Separate from
   *  `permFields` because it is UNCONDITIONAL: a spec with no `permissions:`
   *  block resolves every unmatched tool to `ask`, so that is precisely the
   *  bundle that needs somewhere to park. */
  readonly approvalFields: string;
  readonly failureTaxonomyField: string;
  readonly limitsFields: string;
  readonly budgetField: string;
  /** 0.6.0 §6.2 — a `budget:` is declared, so the run body carries the
   *  shared `__budgetMeter` and the `__judgeShareExhausted()` read the judge
   *  steps stamp `reason: "judge_share_exhausted"` from. */
  readonly hasBudget: boolean;
  readonly hooksExpr: string;
  readonly deadlineMs: number | undefined;
  readonly mcpWired: boolean;
  readonly runContextLine: string;
  /** Loop contract 0.4 (Batch F, G61) — when true, a plain step's runChatLoop
   *  call is wrapped in `__durableStep(name, …)` for crash-resume
   *  exactly-once. Only set for multi-step workflows with at least one plain
   *  step, so single-step bundles stay byte-identical. */
  readonly durable: boolean;
  /** Cluster S — eval-entry variant: steps read `__evalInput` instead of
   *  stdin, thread the per-invocation seams, and durable steps key on the
   *  per-invocation run id. False keeps every rendered string byte-identical. */
  readonly evalEntry: boolean;
  /** Cluster S — per-step spread of the eval-entry seams
   *  (`sessionRootDir` / `_adapter`); empty when `evalEntry` is off. */
  readonly evalFields: string;
  /** The spec name — the label the nested side calls (0.6.0 PR 9d) run under. */
  readonly specName: string;
};

function renderStep(step: IrWorkflowStep, idx: number, total: number, shared: StepShared): string {
  const isFirst = idx === 0;
  const stepNum = idx + 1;
  const toolsField = renderStepToolsField(shared.stepTools[idx] ?? [], shared.mcpWired);
  const stepTuningFields = renderStepTuningFields(step);
  // Loop contract 0.4 (Batch G, item 9 / G37) — the step's model-routing
  // quartet, rendered by `@crewhaus/model-service`'s `renderModelWiringFields`
  // (the one renderer every emitter shares): a PolicyRouter decision per step
  // rides the same `@crewhaus/routing-store` scoreboard the cli shape uses —
  // runtime-core owns the router, the emitter only forwards the lowered
  // config. Only the plain and gated step bodies render it: a judge step
  // scores through eval-judge on its own resolved model and never runs the
  // primary loop. 0.6.0 §7.9 — a pooled step's blob is rendered with `scope`
  // defaulted to the STEP name when the spec pinned none (the runtime twin of
  // the crew orchestrator's `scopeRolePool`), so `model_route.scope` names
  // the step and the routing store can key its arms per step from PR 10 on.
  const modelFailoverFields = renderModelWiringFields(
    scopedModelWiringFragment(step, step.name),
    "    ",
  );
  // 0.6.0 PR 9d/9e — a pooled step that declares a closure-shaped feature
  // (guide / shadow / committee, `strategy.model_directed`, `policy:
  // classifier`) constructs those closures at boot through `wireHybrid` (the
  // bundle imports it below); "" otherwise.
  const hybridFields = renderHybridWiringFields(
    scopedModelWiringFragment(step, step.name),
    "    ",
    shared.specName,
  );
  const deadlineGuard = renderDeadlineGuard(
    shared.deadlineMs,
    stepNum,
    total,
    step.name,
    shared.evalEntry,
  );

  // Anthropic rejects empty user content with a 400, so fall back to a
  // non-empty placeholder when stdin is empty (autonomous-style agent —
  // the step's instructions ARE the prompt).
  const userContent = isFirst
    ? shared.evalEntry
      ? '__evalInput || "begin"'
      : 'stdinInput || "begin"'
    : "`## Output of previous step:\\n${priorOutput}\\n\\n## Your task:\\n(continue based on the previous step's output)`";

  const stdinReadLine =
    isFirst && !shared.evalEntry ? "  const stdinInput = await readStdinToEnd();\n" : "";

  // G61 — durable exactly-once: a plain step runs at most once per run, so
  // wrapping its runChatLoop in `__durableStep(name, …)` lets a crash-restart
  // of the same run (CREWHAUS_RUN_ID + a durable store) skip it when it
  // already completed. `open`/`close` are empty when durable wrapping is off,
  // keeping the pre-Batch-F emission byte-identical. Cluster S — the
  // eval-entry variant keys on the PER-INVOCATION `__runId` local so two eval
  // samples never dedup against each other through the shared module store.
  const open = shared.durable
    ? shared.evalEntry
      ? `__durableStep(__runId, ${escapeJsonString(step.name)}, () => runChatLoop({`
      : `__durableStep(${escapeJsonString(step.name)}, () => runChatLoop({`
    : "runChatLoop({";
  const close = shared.durable ? "  }))" : "  })";

  return `
  // ── Step ${stepNum}/${total}: ${step.name} ──
${deadlineGuard}${stdinReadLine}  process.stdout.write("\\n[step ${stepNum}/${total}: ${step.name}]\\n");
  priorOutput = await ${open}
    model: ${escapeJsonString(step.model)},
    instructions: ${escapeJsonString(step.instructions)},
    singleTurn: true,
    seedMessages: [{ role: "user", content: ${userContent} }],${toolsField}${stepTuningFields}${modelFailoverFields}${hybridFields}${shared.limitsFields}${shared.budgetField}${shared.permFields}${shared.approvalFields}${shared.failureTaxonomyField}${shared.sandboxField}
    hooks: ${shared.hooksExpr},
    skills: __skills,
    slashCommands: __slashCommands,${shared.runContextLine}${shared.evalFields}
${close};
`;
}

/**
 * Loop contract 0.4 (Batch B, G02) — render a step that a downstream
 * judge gates. Identical to {@link renderStep} except the user input is
 * captured into a const BEFORE the first run (a retry must replay the
 * step's ORIGINAL input, not the output it just produced) and the
 * runChatLoop call is wrapped in a re-invocable closure taking the judge
 * nudge; the nudge is appended to the step's instructions (seed roles are
 * user/assistant only, so "system nudge" = instructions suffix).
 */
function renderGatedStep(
  step: IrWorkflowStep,
  idx: number,
  total: number,
  shared: StepShared,
  /** 0.6.0 §7.3 — set when a gating judge declares `escalate_to`: the closure
   *  gains a `__force` parameter the retry passes, forcing the re-run onto
   *  that roster arm (`policy: "forced"`, role `escalation`). */
  escalateTo?: string,
): string {
  const isFirst = idx === 0;
  const forceParam = escalateTo !== undefined ? ", __force?: string" : "";
  const forceField =
    escalateTo !== undefined
      ? "\n    ...(__force !== undefined ? { forcedCandidate: __force } : {}),"
      : "";
  const stepNum = idx + 1;
  const toolsField = renderStepToolsField(shared.stepTools[idx] ?? [], shared.mcpWired);
  const stepTuningFields = renderStepTuningFields(step);
  const modelFailoverFields = renderModelWiringFields(
    scopedModelWiringFragment(step, step.name),
    "    ",
  );
  const hybridFields = renderHybridWiringFields(
    scopedModelWiringFragment(step, step.name),
    "    ",
    shared.specName,
  );
  const deadlineGuard = renderDeadlineGuard(
    shared.deadlineMs,
    stepNum,
    total,
    step.name,
    shared.evalEntry,
  );
  const inputExpr = isFirst
    ? shared.evalEntry
      ? '__evalInput || "begin"'
      : 'stdinInput || "begin"'
    : "`## Output of previous step:\\n${priorOutput}\\n\\n## Your task:\\n(continue based on the previous step's output)`";
  const stdinReadLine =
    isFirst && !shared.evalEntry ? "  const stdinInput = await readStdinToEnd();\n" : "";

  return `
  // ── Step ${stepNum}/${total}: ${step.name} ──
${deadlineGuard}${stdinReadLine}  process.stdout.write(${escapeJsonString(`\n[step ${stepNum}/${total}: ${step.name}]\n`)});
  // Judge-gated (loop contract 0.4, G02): input captured up front, call
  // wrapped in a closure so the gate can re-run this step with its judge's
  // screened feedback in the user message, after the input (bounded by the
  // judge's max_retries). One message, so every provider takes it.
  const __step${stepNum}Input = ${inputExpr};
  const __runStep${stepNum} = async (__nudge: string${forceParam}): Promise<string> => runChatLoop({
    model: ${escapeJsonString(step.model)},
    instructions: ${escapeJsonString(step.instructions)},
    singleTurn: true,
    seedMessages: [
      {
        role: "user",
        content: __nudge === "" ? __step${stepNum}Input : __step${stepNum}Input + "\\n\\n" + __nudge,
      },
    ],
    ...(__nudge === "" ? {} : { seedSource: "workflow" as const }),${toolsField}${stepTuningFields}${modelFailoverFields}${hybridFields}${forceField}${shared.limitsFields}${shared.budgetField}${shared.permFields}${shared.approvalFields}${shared.failureTaxonomyField}${shared.sandboxField}
    hooks: ${shared.hooksExpr},
    skills: __skills,
    slashCommands: __slashCommands,${shared.runContextLine}${shared.evalFields}
  });
  priorOutput = await __runStep${stepNum}("");
`;
}

/**
 * Loop contract 0.4 (Batch B, G02) — render a judge step. The gate scores
 * `priorOutput` (the gated step's output — judges pass it through
 * untouched) with the generated `__judgeGate` helper, publishes ONE
 * `judge_verdict` trace event per scoring pass, prints a `[judge <name>]`
 * line, then applies the resolved `onFail`:
 *
 *   - `retry_previous`: re-invoke the gated step's closure with the judge's
 *     screened feedback, at most `maxRetries` times; retries exhausted with
 *     the gate still failing stops the run classified (fail-closed — the
 *     projection's outgoing edge fires only on "pass").
 *   - `halt`: publish `run_failed` (the graph-engine G69 convention) and
 *     throw the classified RunFailedError immediately.
 *   - `continue`: print the flagged-output note and proceed.
 *
 * Every emit-time string that reaches executable code threads through
 * escapeJsonString — judge/step names and criteria are user-controlled.
 */
function renderJudgeStep(
  step: IrWorkflowStep,
  idx: number,
  steps: readonly IrWorkflowStep[],
  total: number,
  shared: StepShared,
): string {
  const gate = step.judge;
  if (gate === undefined) {
    throw new TargetEmitError(
      `judge step "${step.name}" carries no judge config — kind: "judge" requires a judge block`,
    );
  }
  const stepNum = idx + 1;
  const gIdx = gatedStepIndex(steps, idx);
  const gated = steps[gIdx] as IrWorkflowStep;
  const gatedNum = gIdx + 1;
  const deadlineGuard = renderDeadlineGuard(
    shared.deadlineMs,
    stepNum,
    total,
    step.name,
    shared.evalEntry,
  );
  const header = `
  // ── Step ${stepNum}/${total}: ${step.name} (judge — gates step ${gatedNum}/${total}: ${gated.name}) ──
${deadlineGuard}  process.stdout.write(${escapeJsonString(`\n[step ${stepNum}/${total}: ${step.name} (judge)]\n`)});
`;
  const scoringPass = (i: string): string =>
    [
      `${i}const __result = await __judgeGate({`,
      `${i}  criteria: ${escapeJsonString(gate.criteria)},`,
      // 0.6.0 §6.2 — the gate's declared panel (`judges` / `repeats` /
      // `temperature` / `target`) plus the judge profile's pinned request
      // params; absent knobs render nothing, so a plain gate is unchanged.
      renderJudgePanelFields({ ...gate, model: step.model }, `${i}  `).slice(1),
      `${i}  gatedTask: ${escapeJsonString(gated.instructions)},`,
      `${i}  output: priorOutput,`,
      `${i}  bus: __runContext.eventBus,`,
      `${i}});`,
      `${i}const __pass = __result.score >= ${gate.threshold};`,
      `${i}const __bus = __runContext.eventBus;`,
      `${i}__bus.publish({`,
      `${i}  ...__bus.envelope(),`,
      `${i}  kind: "judge_verdict",`,
      `${i}  stepOrNode: ${escapeJsonString(step.name)},`,
      `${i}  verdict: __pass ? "pass" : "fail",`,
      `${i}  score: __result.score,`,
      `${i}  ...(__result.rationale.length > 0 ? { rationale: __result.rationale } : {}),`,
      `${i}  judgeModel: __result.judgeModel,`,
      `${i}  ...(__result.costUsdMicros !== undefined ? { costUsdMicros: __result.costUsdMicros } : {}),`,
      // 0.6.0 §6.2 — read AFTER the scoring pass so the judge call that just
      // ran is in the shared meter: the signal says "this verdict was
      // produced past budget.judge_share". Budget-free workflows have no
      // meter to read, so the line is absent there (byte-identical).
      ...(shared.hasBudget
        ? [
            `${i}  ...(__judgeShareExhausted() ? { reason: "judge_share_exhausted" as const } : {}),`,
          ]
        : []),
      `${i}});`,
      `${i}process.stdout.write(${escapeJsonString(`[judge ${step.name}] `)} + "verdict=" + (__pass ? "pass" : "fail") + " score=" + __result.score.toFixed(2) + ${escapeJsonString(` threshold=${gate.threshold}\n`)});`,
    ].join("\n");
  const throwBlock = (title: string, detailOpen: string, indent: string): string =>
    [
      `${indent}const __report = {`,
      `${indent}  class: "evaluation" as const,`,
      `${indent}  title: ${escapeJsonString(title)},`,
      `${indent}  detail: ${escapeJsonString(detailOpen)} + __result.score.toFixed(2) + ${escapeJsonString(` < threshold ${gate.threshold}`)} + (__result.rationale.length > 0 ? " — " + __result.rationale : ""),`,
      `${indent}  remediation: ${escapeJsonString(`raise step "${gated.name}"'s quality (instructions/model), lower the judge threshold, or set on_fail: continue`)},`,
      `${indent}  exitCode: __EVAL_EXIT,`,
      `${indent}};`,
      `${indent}__bus.publish({ ...__bus.envelope(), kind: "run_failed", class: __report.class, message: __report.title + ": " + __report.detail, remediation: __report.remediation, exitCode: __report.exitCode });`,
      `${indent}throw new RunFailedError(__report);`,
    ].join("\n");

  if (gate.onFail === "retry_previous") {
    // The re-run gets the judge's feedback as a user message: the header is
    // this emitter's own text, and the rationale (model output) joins it only
    // once it passes the consult screen; otherwise the score alone is sent.
    const headerExpr = `${escapeJsonString(`[judge feedback — the previous attempt failed the "${step.name}" gate (score `)} + __result.score.toFixed(2) + ${escapeJsonString(` < threshold ${gate.threshold})]`)}`;
    // 0.6.0 §7.3 — `escalate_to` forces the re-run onto the named roster arm
    // (the gated step's closure gained the `__force` parameter for it).
    const forceArg = gate.escalateTo !== undefined ? `, ${escapeJsonString(gate.escalateTo)}` : "";
    return `${header}  {
    let __retries = 0;
    for (;;) {
${scoringPass("      ")}
      if (__pass) break;
      if (__retries >= ${gate.maxRetries}) {
${throwBlock(
  "judge gate failed after retries",
  `judge step "${step.name}" still scored `,
  "        ",
)}
      }
      __retries += 1;
      process.stdout.write(${escapeJsonString(`[judge ${step.name}] retry `)} + __retries + ${escapeJsonString(`/${gate.maxRetries} of step ${gatedNum}/${total}: ${gated.name}\n`)});
      const __feedback = await admitJudgeFeedback(__runContext, __result.rationale, "rationale");
      const __header = ${headerExpr};
      priorOutput = await __runStep${gatedNum}(__feedback.kind === "admitted" ? __header + ":\\n" + __feedback.text : __header${forceArg});
    }
  }
`;
  }
  if (gate.onFail === "halt") {
    return `${header}  {
${scoringPass("    ")}
    if (!__pass) {
${throwBlock("judge gate failed", `judge step "${step.name}" scored `, "      ")}
    }
  }
`;
  }
  // on_fail: continue — record the verdict (event + line) and proceed.
  return `${header}  {
${scoringPass("    ")}
    if (!__pass) {
      process.stdout.write(${escapeJsonString(`[judge ${step.name}] on_fail=continue — proceeding with the flagged output\n`)});
    }
  }
`;
}

/**
 * Build the per-step `tools:` field. Section 11 weaves the discovered
 * Skill tool in alongside any spec-declared built-ins; G05 additionally
 * spreads the wire-once MCP tools (`__mcpTools`) into steps that declare
 * tools. Steps WITHOUT tools stay tool-free — they receive neither the
 * built-ins nor the MCP tools (only the Section 11 skill weave).
 */
function renderStepToolsField(exports: ReadonlyArray<string>, mcpWired: boolean): string {
  if (exports.length === 0) {
    return "\n    tools: __skillTool ? [__skillTool] : [],";
  }
  const base = mcpWired ? `${exports.join(", ")}, ...__mcpTools` : exports.join(", ");
  return `\n    tools: __skillTool ? [${base}, __skillTool] : [${base}],`;
}

/**
 * Loop contract 0.4 (Batch A) — per-step model-call tuning: `maxTokens`
 * (spec `steps[].max_tokens`) and the extended-thinking selector (spec
 * `steps[].thinking`; the spec's superRefine guarantees exactly one of
 * `{ budgetTokens }` / `{ effort }`). `JSON.stringify` is safe here:
 * numbers plus a closed `low|medium|high` literal union, no free-form
 * user strings. Empty when the step declares neither, keeping
 * pre-existing bundles byte-identical.
 */
function renderStepTuningFields(step: IrWorkflowStep): string {
  const pieces: string[] = [];
  if (step.maxTokens !== undefined) {
    pieces.push(`\n    maxTokens: ${step.maxTokens},`);
  }
  if (step.thinking !== undefined) {
    pieces.push(`\n    thinking: ${JSON.stringify(step.thinking)},`);
  }
  // 0.6.0 §4.1 — step-level sampling temperature (a validated number).
  if (step.temperature !== undefined) {
    pieces.push(`\n    temperature: ${step.temperature},`);
  }
  return pieces.join("");
}

/**
 * Loop contract 0.4 (Batch A) — render the spec-declared `limits` ceilings
 * shared by EVERY step's runChatLoop call. `deadline_ms` bounds the WHOLE
 * workflow run, so it is never passed verbatim (each call would get the
 * full ceiling — N steps would multiply the budget): the runner stamps
 * `__deadlineAt` once at boot and each step's call arms runtime-core's
 * run-deadline timer with the REMAINING budget
 * (`Math.max(1, __deadlineAt - Date.now())`), so the workflow ceiling
 * binds MID-step too — in singleTurn mode the turn is the run, so a fire
 * is the runtime's classified timeout failure. The already-elapsed
 * boundary is handled cleanly BEFORE the call by {@link
 * renderDeadlineGuard} (the `Math.max(1, …)` floor exists so a razor-edge
 * remainder of `<= 0` still arms the timer instead of disarming it).
 * `turn_timeout_ms` passes verbatim — it bounds one step (each step is
 * exactly one singleTurn call). `limits.crew` never appears on this shape
 * (the spec rejects it outside crew). All values are spec-validated
 * numbers / a closed literal union, so `JSON.stringify` is safe. Empty
 * when the spec omits `limits`, keeping pre-existing bundles
 * byte-identical.
 */
function renderLimitsFields(ir: IrWorkflowV0): string {
  const l = ir.limits;
  if (l === undefined) return "";
  const pieces: string[] = [];
  if (l.maxToolIterations !== undefined) {
    pieces.push(`\n    maxToolIterations: ${l.maxToolIterations},`);
  }
  if (l.maxConcurrentTools !== undefined) {
    pieces.push(`\n    maxConcurrentTools: ${l.maxConcurrentTools},`);
  }
  if (l.contextLimit !== undefined) {
    pieces.push(`\n    contextLimit: ${l.contextLimit},`);
  }
  if (l.deadlineMs !== undefined) {
    pieces.push("\n    deadlineMs: Math.max(1, __deadlineAt - Date.now()),");
  }
  if (l.turnTimeoutMs !== undefined) {
    pieces.push(`\n    turnTimeoutMs: ${l.turnTimeoutMs},`);
  }
  if (l.modelCallTimeoutMs !== undefined) {
    pieces.push(`\n    modelCallTimeoutMs: ${l.modelCallTimeoutMs},`);
  }
  if (l.loopDetection !== undefined) {
    pieces.push(`\n    loopDetection: ${JSON.stringify(l.loopDetection)},`);
  }
  return pieces.join("");
}

/**
 * Loop contract 0.4 (Batch A) — `limits.deadline_ms` bounds the WHOLE
 * workflow run (wall clock), not any single step. The generated runner
 * stamps `__deadlineAt` once at the top of main() and guards every step:
 * once the deadline has passed, the run stops with a `[limits]` notice and
 * a non-zero exit code BEFORE opening the next step's turn (mid-step
 * enforcement is the runtime's job — each call arms the run-deadline
 * timer with the remaining budget, see {@link renderLimitsFields}). The
 * guard uses `process.exitCode` + `return` (never `process.exit`) so the
 * MCP `finally` teardown still runs.
 */
function renderDeadlineGuard(
  deadlineMs: number | undefined,
  stepNum: number,
  total: number,
  stepName: string,
  evalEntry = false,
): string {
  if (deadlineMs === undefined) return "";
  const notice = `\n[limits] workflow deadline exceeded (deadline_ms = ${deadlineMs}) — stopping before step ${stepNum}/${total}: ${stepName}\n`;
  // Cluster S — inside runForEval a deadline stop must not poison the host
  // process's exitCode (the eval runner records the thrown error as the
  // sample's failure instead).
  if (evalEntry) {
    const message = `[limits] workflow deadline exceeded (deadline_ms = ${deadlineMs}) — stopped before step ${stepNum}/${total}: ${stepName}`;
    return [
      "  if (Date.now() >= __deadlineAt) {",
      `    throw new Error(${escapeJsonString(message)});`,
      "  }",
      "",
    ].join("\n");
  }
  return [
    "  if (Date.now() >= __deadlineAt) {",
    `    process.stderr.write(${escapeJsonString(notice)});`,
    "    process.exitCode = 1;",
    "    return;",
    "  }",
    "",
  ].join("\n");
}

/**
 * Section 55 / item 23 — render the `failureTaxonomy` runChatLoop field.
 * The taxonomy is spec-level, so every step's runChatLoop call gets the
 * same classes (mirror: target-cli + target-channel-bot render the same
 * field). Empty when the spec omits the block.
 */
function renderFailureTaxonomyField(ir: IrWorkflowV0): string {
  const taxonomy = ir.failureTaxonomy;
  if (taxonomy === undefined || taxonomy.length === 0) return "";
  return `\n    failureTaxonomy: ${JSON.stringify(taxonomy)},`;
}

/**
 * Item 27 (Batch A extends the block to this shape) — render the `budget`
 * runChatLoop field, threaded into EVERY step's call. 0.6.0 §7.12 — the cap
 * bounds the RUN, not each step: alongside the block every step receives
 * `budgetMeter: __budgetMeter`, the ONE `createCostTracker` the bundle opens
 * on the shared `__runContext` bus (see {@link renderAgent}); runtime-core
 * uses a supplied meter instead of minting a per-loop one, so the per-call
 * gate in step N reads the spend of steps 1..N. `JSON.stringify` safely
 * quotes the degrade `model` string. Empty when the spec omits it. Mirror:
 * target-cli + target-channel-bot + target-managed render the block alone
 * (one loop per run there).
 */
function renderBudgetField(ir: IrWorkflowV0): string {
  if (ir.budget === undefined) return "";
  return `\n    budget: ${JSON.stringify(ir.budget)},\n    budgetMeter: __budgetMeter,`;
}

/**
 * Loop contract 0.4 (Batch A) — spec-declared lifecycle hooks. The IR
 * entries are already HookDef-shaped (hooks-engine's type, camelCase
 * `timeoutMs`), so the bundle declares them as one typed const and layers
 * them BELOW the discovered settings.json hooks: spec entries first, then
 * loadHooks()' user → project entries — aggregateDecisions' later-wins
 * mutate merge keeps the settings layers authoritative, mirroring the
 * permission RuleSet's settings-over-yaml precedence (same ordering as
 * target-cli and the `crewhaus run` interpreter). All hooks still RUN
 * (any deny wins regardless of layer). `JSON.stringify` is safe —
 * `event` is a closed enum and matcher/command land inside JSON-quoted
 * literals. Empty when the spec omits `hooks`.
 */
function renderSpecHooksBoot(ir: IrWorkflowV0): string {
  const specHooks = ir.hooks ?? [];
  if (specHooks.length === 0) return "";
  return [
    "",
    "  // Loop contract 0.4 — spec-declared hooks layer BELOW the discovered",
    "  // settings.json layers (spec first; user → project later-wins).",
    `  const __specHooks: ReadonlyArray<HookDef> = ${JSON.stringify(specHooks)};`,
    "  const __allHooks = [...__specHooks, ...__hooks];",
  ].join("\n");
}

/**
 * G05 — wire-once MCP host for the workflow bundle, following
 * eval-runner's wire-once `McpHost` + `registerMcpServer` pattern: the
 * generated main() boots ONE McpHost, registers every server's tools into
 * ONE private `ToolCatalog` (`__mcpCatalog`), and each step that declares
 * tools spreads the resulting `__mcpTools` into its runChatLoop call.
 * Steps without tools stay tool-free. Teardown is a `finally` around the
 * step sequence so stdio servers are disconnected on success, failure, or
 * a deadline stop.
 *
 * 0.3.0 — env/header values are `IrSecretRef` objects; the UNRESOLVED
 * config is embedded verbatim (no secret value ever lands in the artifact)
 * and `resolveMcpServerConfig` materialises it from the running process's
 * environment at boot, failing fast with the variable's name when a
 * referenced env var is unset (mirror: target-cli renders the same call).
 *
 * When servers are declared but NO step declares tools there is nothing to
 * expose them to, so the bundle skips the boot entirely and surfaces a
 * generated note instead (0.2.3 convention: users notice rather than
 * wondering why their MCP tools never showed up).
 */
function renderMcpServers(ir: IrWorkflowV0): {
  imports: string[];
  bootBlock: string;
  note: string;
  wired: boolean;
} {
  const entries = Object.entries(ir.mcp_servers);
  if (entries.length === 0) {
    return { imports: [], bootBlock: "", note: "", wired: false };
  }
  const anyStepHasTools = ir.steps.some((s) => s.tools.length > 0);
  if (!anyStepHasTools) {
    return {
      imports: [],
      bootBlock: "",
      note: "// note: mcp_servers configured but no step declares tools — servers are not booted (declare tools on a step to expose MCP tools to it)\n",
      wired: false,
    };
  }
  // #406 — servers the spec marked `required: false` degrade at boot instead
  // of exiting. A workflow run reads `__mcpTools` once before its steps, so
  // the optional path is degrade-only (`retry: false`): tools absent for this
  // run, no background banner mid-step.
  const requiredEntries = entries.filter(([, cfg]) => cfg.required !== false);
  const optionalEntries = entries.filter(([, cfg]) => cfg.required === false);
  const imports = [
    `import { McpHost, resolveMcpServerConfig } from "@crewhaus/mcp-host";`,
    `import { ToolCatalog } from "@crewhaus/tool-catalog";`,
    `import { ${[
      ...(requiredEntries.length > 0 ? ["registerMcpServer"] : []),
      ...(optionalEntries.length > 0 ? ["registerOptionalMcpServer"] : []),
    ].join(", ")} } from "@crewhaus/tool-mcp";`,
  ];
  // Optional entries are NOT added here: their config resolution + addServer
  // run inside registerOptionalMcpServer's never-throw boundary (an unset env
  // var on an optional peer must degrade, not kill the run).
  const addLines = requiredEntries
    .map(
      ([name, cfg]) =>
        `  __mcpHost.addServer(${escapeJsonString(name)}, resolveMcpServerConfig(${JSON.stringify(cfg)}, { name: ${escapeJsonString(name)} }));`,
    )
    .join("\n");
  const registerLines = requiredEntries
    .map(
      ([name]) =>
        `    registerMcpServer(__mcpHost, ${escapeJsonString(name)}, __mcpCatalog, { onRegister: ({ fullName }) => process.stdout.write(\`[mcp] registered \${fullName}\\n\`) }),`,
    )
    .join("\n");
  const optionalLines = optionalEntries.map(([name, cfg]) => {
    // The wire config only — `required` is an EMIT-time decision (which
    // registration call), not something mcp-host's config knows.
    const { required: _requiredFlag, ...wireCfg } = cfg as IrMcpServerConfig & {
      required?: false;
    };
    return `  await registerOptionalMcpServer(__mcpHost, ${escapeJsonString(name)}, __mcpCatalog, { retry: false, config: () => resolveMcpServerConfig(${JSON.stringify(wireCfg)}, { name: ${escapeJsonString(name)} }), log: (line) => process.stdout.write(line), onRegister: ({ fullName }) => process.stdout.write(\`[mcp] registered \${fullName}\\n\`) }).firstAttempt;`;
  });
  const bootBlock = [
    "",
    "  // G05 — wire-once MCP host shared across steps (eval-runner pattern):",
    "  // servers boot once, their tools land in one catalog, and steps that",
    "  // declare tools receive them alongside their built-ins.",
    "  const __mcpHost = new McpHost();",
    addLines,
    "  const __mcpCatalog = new ToolCatalog();",
    ...(requiredEntries.length > 0 ? ["  await Promise.all([", registerLines, "  ]);"] : []),
    ...optionalLines,
    "  const __mcpTools = __mcpCatalog.list();",
  ].join("\n");
  return { imports, bootBlock, note: "", wired: true };
}

function renderPermissionsFields(ir: IrWorkflowV0): string {
  const { mode, rules } = ir.permissions;
  if (mode === undefined && rules.length === 0) return "";
  const lines: string[] = [];
  if (mode !== undefined) {
    lines.push(`    permissionMode: ${escapeJsonString(mode)},`);
  }
  if (rules.length > 0) {
    const ruleLits = rules
      .map(
        (r) =>
          `        { type: ${escapeJsonString(r.type)}, pattern: ${escapeJsonString(r.pattern)}, source: "yaml" },`,
      )
      .join("\n");
    lines.push(
      [
        "    permissionRules: {",
        "      flag: [],",
        "      settings: [],",
        "      yaml: [",
        ruleLits,
        "      ],",
        "      hooks: [],",
        "      builtin: BUILTIN_DEFAULT_RULES,",
        "    },",
      ].join("\n"),
    );
  }
  return `\n${lines.join("\n")}`;
}

/**
 * Loop contract 0.4 (Batch C, G11) — the `askMode` + `approvals` fields.
 * Unlike the CLI's approvalRunOptions, a bundle parses no `--ask-mode`, so
 * the spec value is FIXED here at emit time.
 *
 * Deliberately NOT folded into {@link renderPermissionsFields}: that renderer
 * early-returns "" when the spec declares no `permissions:` block — which is
 * exactly the case where parking matters MOST, because with no block every
 * unmatched tool resolves to `ask`. So this one is unconditional, including
 * under `"deny"` where it never parks: runtime-core branches its diagnostic on
 * `approvals === undefined`, and handing it the store lets it honestly report
 * `ask_mode: "deny"` instead of blaming absent plumbing.
 */
function renderApprovalFields(ir: IrWorkflowV0, indent: string): string {
  return (
    `\n${indent}askMode: ${escapeJsonString(ir.permissions.askMode ?? "pause")},` +
    `\n${indent}approvals: { store: __approvals, surface: "workflow-step"${renderDecisionPolicyField(ir)} },`
  );
}

/**
 * G11 — module-scope approval store, emitted unconditionally. A compiled
 * bundle is NON-INTERACTIVE, so an `ask` has nobody to prompt; without a store
 * it collapsed to a deny. Rooted where the run's session files land, so parks
 * live beside them (and inside a tenant's rebased root when one is active).
 * Constructing it does no I/O — the first write happens at a park.
 */
const APPROVAL_STORE_BOOT = `
// G11 — a compiled bundle is NON-INTERACTIVE: a tool that lands on \`ask\`
// has nobody to prompt, so without this it collapsed to a deny. Rooted
// where the run's session files land, so parks live beside them (and
// inside a tenant's rebased root when one is active). No I/O until a park.
const __approvalRoot = resolveSessionRootDir(undefined);
const __approvals = createPendingApprovalStore(
  __approvalRoot !== undefined ? { rootDir: __approvalRoot } : {},
);
`;

/** Indent every non-empty line by one extra level (the MCP try wrapper). */
function indentStepBodies(stepBodies: string): string {
  return stepBodies
    .split("\n")
    .map((line) => (line.length > 0 ? `  ${line}` : line))
    .join("\n");
}

/**
 * Loop contract 0.4 (Batch B, G02) — module-scope judge machinery, emitted
 * once when the workflow carries judge steps: the `__judgeGate` scorer
 * (eval-judge's forced-tool `judge()` over a synthesized single-criterion
 * rubric with generic 1–5 anchors, mapped to [0,1] via `(n − 1) / 4` — the
 * createJudgeGrader convention) and the classified exit code. The exit
 * code reads `EXIT_CODES.evaluation` with a literal 35 fallback (the next
 * slot in the 3x own-ceiling band after crewhaus_budget 33 / timeout 34)
 * so bundles emitted before @crewhaus/errors ships the member still exit
 * classified. Mirror: target-graph emits the same helper.
 */
const JUDGE_GATE_HELPER = `
/**
 * Loop contract 0.4 (G02) — score \`output\` in [0,1] against free-text
 * judge criteria: eval-judge's forced-tool scorer over a single-criterion
 * rubric (generic 1–5 anchors), mapped down via (n - 1) / 4. 0.6.0 §6.2 —
 * the call goes through \`createJudgeGrader\`, so the gate's declared
 * \`judges\` panel / \`repeats\` (median fold, strict-majority pass),
 * \`temperature\`, \`target\` and the judge profile's pinned request
 * \`params\` are all honoured; a gate that declares none of them makes the
 * same single call it always did.
 *
 * The judge model resolves through the model-router, so any provider can judge; its
 * calls publish on the run bus with role "judge", so judge spend is priced
 * and metered into the run budget, and the verdict carries the judge's
 * wire model + priced spend for the judge_verdict event.
 */
async function __judgeGate(opts: {
  criteria: string;
  model: string;
  judges?: string[];
  repeats?: number;
  temperature?: number;
  target?: "output" | "transcript";
  params?: { thinking?: { budgetTokens: number } | { effort: "low" | "medium" | "high" }; maxTokens?: number; temperature?: number };
  gatedTask: string;
  output: string;
  bus: TraceEventBus;
}): Promise<{ score: number; rationale: string; judgeModel: string; costUsdMicros?: number }> {
  const result = await gradeWithJudgePanel({
    rubric: {
      criteria: [
        {
          name: "criteria",
          description: opts.criteria,
          anchors: {
            "1": "clearly fails the criteria",
            "2": "mostly fails the criteria",
            "3": "partially meets the criteria",
            "4": "mostly meets the criteria",
            "5": "fully meets the criteria",
          },
        },
      ],
      passing_score: 3,
    },
    sample: { id: "judge-gate", input: opts.gatedTask },
    // A gate sees the gated step's OUTPUT, not a captured transcript: under
    // \`target: "transcript"\` the digest degrades to that output behind its
    // own "(no transcript recorded)" marker rather than inventing evidence.
    run: inLoopRunResult({ finalText: opts.output }),
    model: opts.model,
    ...(opts.judges !== undefined ? { judges: opts.judges } : {}),
    ...(opts.repeats !== undefined ? { repeats: opts.repeats } : {}),
    ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
    ...(opts.target !== undefined ? { target: opts.target } : {}),
    ...(opts.params !== undefined ? { params: opts.params } : {}),
    // Judge spend rides the run bus (role "judge") so it is priced and
    // counted toward budget.usd under budget.judge_share.
    bus: opts.bus,
  });
  return {
    score: result.score,
    rationale: result.rationale,
    judgeModel: result.judgeModel,
    ...(result.costUsdMicros !== undefined ? { costUsdMicros: result.costUsdMicros } : {}),
  };
}
`;

/**
 * G02 — companion const to {@link JUDGE_GATE_HELPER}, emitted only when a
 * gate can THROW (`on_fail: halt` / exhausted `retry_previous`) so
 * continue-only bundles carry no dead throw machinery.
 */
const EVAL_EXIT_CONST = `
// Classified exit for a failed judge gate (falls back to 35 until
// @crewhaus/errors ships EXIT_CODES.evaluation).
const __EVAL_EXIT: number = (EXIT_CODES as Record<string, number>)["evaluation"] ?? 35;
`;

function renderAgent(ir: IrWorkflowV0, evalEntry = false, specHash?: string): string {
  const tools = resolveStepTools(ir.steps, stampedBlocks(ir, specHash));
  const importBlock = tools.imports.length > 0 ? `${tools.imports.join("\n")}\n` : "";
  // `tool_config` registrations run once, at module load, before any step.
  const toolInitBlock = tools.inits.length > 0 ? `${tools.inits.join("\n")}\n` : "";
  const hasRules = ir.permissions.rules.length > 0;
  const permImport = hasRules
    ? `import { BUILTIN_DEFAULT_RULES } from "@crewhaus/permission-engine";\n`
    : "";
  const permFields = renderPermissionsFields(ir);
  const approvalFields = renderApprovalFields(ir, "    ");
  const failureTaxonomyField = renderFailureTaxonomyField(ir);
  const limitsFields = renderLimitsFields(ir);
  const budgetField = renderBudgetField(ir);
  // G05 — mcp_servers are WIRED now (wire-once host + per-step tool spread);
  // the pre-0.4 ignored-note remains only for the declared-but-unconsumable
  // corner (no step declares tools).
  const mcp = renderMcpServers(ir);
  const specHooksBoot = renderSpecHooksBoot(ir);
  const hasSpecHooks = specHooksBoot !== "";
  const deadlineMs = ir.limits?.deadlineMs;
  // G02 — judge gates: which steps are judges, and which steps a judge
  // gates (those render as re-invocable closures). `hasThrowingJudges`
  // gates the classified-throw machinery (halt / exhausted retries);
  // continue-only bundles skip it entirely.
  const hasJudges = ir.steps.some(isJudgeStep);
  const hasThrowingJudges = ir.steps.some(
    (s) => isJudgeStep(s) && s.judge !== undefined && s.judge.onFail !== "continue",
  );
  // 0.6.0 §7.12 — a `budget` needs the shared RunContext too: the
  // run-spanning meter subscribes to ITS bus, and every step must publish
  // there for the meter to see the whole run.
  const hasBudget = ir.budget !== undefined;
  const gatedIdx = new Set<number>();
  for (let i = 0; i < ir.steps.length; i += 1) {
    const s = ir.steps[i];
    if (s !== undefined && isJudgeStep(s)) gatedIdx.add(gatedStepIndex(ir.steps, i));
  }
  // Loop contract 0.4 (Batch F, G61) — durable exactly-once resume applies to
  // PLAIN steps only (judge steps are pure scoring; a judge-gated step's
  // closure re-runs by design on retry and must not be deduped). It is armed
  // only for multi-step workflows that actually contain a plain step, so a
  // single-step workflow bundle stays byte-identical (the byte-restore pin).
  const hasPlainStep = ir.steps.some((s, i) => !isJudgeStep(s) && !gatedIdx.has(i));
  const durable = ir.steps.length > 1 && hasPlainStep;
  const shared: StepShared = {
    stepTools: tools.byStep,
    // A code-execution tool on any step needs the sandbox floor wired, with
    // the same CREWHAUS_SANDBOX grammar the cli bundle and `crewhaus run` use.
    sandboxField: tools.sandbox ? `\n    sandboxAvailable: ${SANDBOX_AVAILABLE_EXPR},` : "",
    permFields,
    approvalFields,
    failureTaxonomyField,
    limitsFields,
    budgetField,
    hasBudget,
    hooksExpr: hasSpecHooks ? "__allHooks" : "__hooks",
    deadlineMs,
    mcpWired: mcp.wired,
    // Cluster S — the eval-entry variant threads the (caller-supplied or
    // fresh) RunContext into EVERY step call so step traces land on the eval
    // runner's per-sample bus; the plain emission keeps the judge-only line.
    runContextLine: hasJudges || evalEntry || hasBudget ? "\n    runContext: __runContext," : "",
    durable,
    evalEntry,
    evalFields: evalEntry
      ? "\n    ...(__evalOpts.sessionRootDir !== undefined ? { sessionRootDir: __evalOpts.sessionRootDir } : {}),\n    ...(__evalOpts._adapter !== undefined ? { _adapter: __evalOpts._adapter } : {}),"
      : "",
    specName: ir.name,
  };
  // 0.6.0 §7.3 — the escalation rung a gating judge forces a `retry_previous`
  // re-run onto (the first gating judge that declares `escalate_to`).
  const escalateToFor = (gated: number): string | undefined =>
    ir.steps.find(
      (j, jIdx) =>
        isJudgeStep(j) &&
        j.judge?.onFail === "retry_previous" &&
        j.judge.escalateTo !== undefined &&
        gatedStepIndex(ir.steps, jIdx) === gated,
    )?.judge?.escalateTo;
  const stepBodies = ir.steps
    .map((s, i) =>
      isJudgeStep(s)
        ? renderJudgeStep(s, i, ir.steps, ir.steps.length, shared)
        : gatedIdx.has(i)
          ? renderGatedStep(s, i, ir.steps.length, shared, escalateToFor(i))
          : renderStep(s, i, ir.steps.length, shared),
    )
    .join("");
  // v0.3.0 — continuity is spec-carried on this shape but not emit-wired in
  // 0.3.0 (only the five agent-loop shapes are). Surface it, 0.2.3-style.
  const continuityWarning =
    ir.continuity !== undefined
      ? "// note: continuity configured but ignored on workflow in 0.3.0\n"
      : "";

  // Section 11 — share hooks/skills/slash-commands across all steps. The
  // discovery happens once at the top of `main` and each step's
  // runChatLoop call reuses the same arrays/maps. Skill tool is appended
  // to a step's local tool list when skills are present. Loop contract 0.4
  // additionally imports hooks-engine's HookDef type when the spec
  // declares its own hooks (the typed `__specHooks` const).
  const extensionImports = `import { ${hasSpecHooks ? "type HookDef, " : ""}loadHooks } from "@crewhaus/hooks-engine";
import { discoverSkills, createSkillTool } from "@crewhaus/skills-registry";
import { loadCommands } from "@crewhaus/slash-commands";
`;
  const mcpImportBlock = mcp.imports.length > 0 ? `${mcp.imports.join("\n")}\n` : "";

  // G61 — durable exactly-once resume plumbing: a stable run id
  // (CREWHAUS_RUN_ID for a deliberate resume, else fresh), the env-selected
  // idempotency store, and the `__durableStep` wrapper each plain step routes
  // its runChatLoop through. Emitted only when `durable` is armed, so
  // non-durable bundles stay byte-identical.
  const durableImport = durable
    ? `import { randomUUID as __randomUUID } from "node:crypto";
import { createIdempotencyStore, runOnce } from "@crewhaus/durable-execution";
`
    : "";
  const durableBlock = durable
    ? evalEntry
      ? `
// Loop contract 0.4 (Batch F, temporal contract / G61) — durable exactly-once
// step resume. Set CREWHAUS_RUN_ID to a stable value and
// CREWHAUS_IDEMPOTENCY_STORE=file:<dir> to make a crashed run resume at the
// first not-yet-completed plain step instead of re-running finished steps
// (and their side effects). The default in-memory store is transparent.
// Eval-entry variant: the run id is minted FRESH per runForEval invocation —
// CREWHAUS_RUN_ID is deliberately IGNORED here (an exported run id in the
// harness environment would otherwise make every sample share one id, and
// samples 2..N would replay sample 1's step outputs out of the module-scope
// store instead of running).
const __idempotencyStore = createIdempotencyStore(${escapeJsonString(ir.name)});
const __durableStep = (runId: string, name: string, fn: () => Promise<string>): Promise<string> =>
  runOnce(__idempotencyStore, runId, name, fn);
`
      : `
// Loop contract 0.4 (Batch F, temporal contract / G61) — durable exactly-once
// step resume. Set CREWHAUS_RUN_ID to a stable value and
// CREWHAUS_IDEMPOTENCY_STORE=file:<dir> to make a crashed run resume at the
// first not-yet-completed plain step instead of re-running finished steps
// (and their side effects). The default in-memory store is transparent.
const __runId = process.env["CREWHAUS_RUN_ID"] ?? \`wf_\${__randomUUID()}\`;
const __idempotencyStore = createIdempotencyStore(${escapeJsonString(ir.name)});
const __durableStep = (name: string, fn: () => Promise<string>): Promise<string> =>
  runOnce(__idempotencyStore, __runId, name, fn);
`
    : "";

  // limits.deadline_ms — stamped at the very TOP of main(), before the
  // extension discovery and the MCP boot, so the ceiling covers the whole
  // run (boot time included); every step body opens with the guard (see
  // renderDeadlineGuard).
  const deadlineBoot =
    deadlineMs !== undefined
      ? [
          "",
          "  // limits.deadline_ms — wall-clock ceiling for the WHOLE workflow run",
          "  // (boot included), guarded before every step (turn_timeout_ms bounds",
          "  // one step's turn from inside runChatLoop).",
          `  const __deadlineAt = Date.now() + ${deadlineMs};`,
        ].join("\n")
      : "";

  // G05 — with MCP wired, the step sequence runs inside try/finally so the
  // stdio servers disconnect on success, failure, or a deadline stop.
  const stepsSection = mcp.wired
    ? `  try {${indentStepBodies(stepBodies)}  } finally {
    await __mcpHost.disconnectAll();
  }
`
    : stepBodies;

  // G02 — judge-step machinery, emitted only when a judge is present so
  // judge-free bundles stay byte-identical: the eval-judge/errors/
  // run-context imports, the module-scope __judgeGate helper, the shared
  // RunContext boot (one bus for step traces AND judge verdicts), and the
  // classified catch wrapper around main() (target-graph's convention) so
  // a judge halt exits with the report's code instead of a raw Bun stack.
  const errorsMembers = hasThrowingJudges
    ? "EXIT_CODES, RunFailedError, formatRunFailure, toFailureReport"
    : "formatRunFailure, toFailureReport";
  // A retry_previous gate screens its judge's feedback before the re-run.
  const hasRetryJudges = ir.steps.some(
    (s) => isJudgeStep(s) && s.judge !== undefined && s.judge.onFail === "retry_previous",
  );
  const judgeImports = hasJudges
    ? `import { ${errorsMembers} } from "@crewhaus/errors";
${JUDGE_PANEL_IMPORT}
import { createRunContext } from "@crewhaus/run-context";
import { attachRunEventSink } from "@crewhaus/runtime-core";
${hasRetryJudges ? 'import { admitJudgeFeedback } from "@crewhaus/runtime-core";\n' : ""}import type { TraceEventBus } from "@crewhaus/trace-event-bus";
`
    : "";
  // Cluster S — the eval-entry variant always mints/accepts a RunContext, so
  // the import must exist even on judge-free workflows (0.6.0: a budget
  // needs it too, for the run-spanning meter).
  const evalEntryImports =
    (evalEntry || hasBudget) && !hasJudges
      ? `import { createRunContext } from "@crewhaus/run-context";\n`
      : "";
  // 0.6.0 §7.12 — the run-spanning budget meter: one cost tracker on the
  // shared bus, silent (no `cost_accrual` of its own beside an env-attached
  // tracker — which also means a judge GATE's spend, published between steps
  // after step N's loop has torn its env-attached tracker down, is counted
  // by this meter but reaches no `cost_accrual` line and so no
  // `cost-summary`; closing that is follow-up work recorded in the 0.6.0
  // PR train), handed to every step through `budgetMeter`. §6.2 — with judge
  // steps present the boot also derives the `judge_share` sub-cap from the
  // same meter so each gate can stamp `reason: "judge_share_exhausted"`.
  // 0.6.0 PR 9d/9e — the composition root, imported only when a step's pool
  // declares a closure-shaped feature (guide / shadow / committee, the
  // model-directed pair, the route classifier); pre-0.6.0 bundles carry no
  // import at all and stay byte-identical.
  const hybridImport = ir.steps.some((s) => poolNeedsHybridWiring(s.modelPool))
    ? `${HYBRID_WIRING_IMPORT}\n`
    : "";
  // Declared model prices: the shared meter prices with them too (only when declared).
  const declaredPricing = ir.steps.find((s) => s.declaredPricing !== undefined)?.declaredPricing;
  const pricingImport =
    declaredPricing !== undefined ? ", DEFAULT_PRICING, mergeDeclaredPricing" : "";
  const meterPricing =
    declaredPricing !== undefined
      ? `, pricing: mergeDeclaredPricing(DEFAULT_PRICING, ${JSON.stringify(declaredPricing)})`
      : "";
  const budgetMeterImport = hasBudget
    ? hasJudges
      ? `import { createCostTracker${pricingImport}, sumRoleCost } from "@crewhaus/cost-tracker";\nimport { DEFAULT_JUDGE_SHARE } from "@crewhaus/runtime-core";\nimport { AUXILIARY_MODEL_ROLES } from "@crewhaus/trace-event-bus";\n`
      : `import { createCostTracker${pricingImport} } from "@crewhaus/cost-tracker";\n`
    : "";
  const budgetMeterBoot =
    ir.budget !== undefined
      ? [
          "",
          "  // 0.6.0 §7.12 — ONE budget meter for the whole run: every step's",
          "  // model calls (and its judge/compaction side-calls) publish on the",
          "  // shared bus, so budget.usd bounds the run, not each step.",
          `  const __budgetMeter = createCostTracker(__runContext.eventBus, { suppressEvents: true${meterPricing} });`,
          ...(hasJudges
            ? [
                "  // 0.6.0 §6.2 — budget.judge_share over that meter: once the run's",
                "  // auxiliary-role spend (judge, compaction, …) has reached the share,",
                '  // every judge_verdict below carries reason "judge_share_exhausted"',
                "  // (the runtime prints the one [budget] notice from its next per-call",
                "  // gate). The share never stops the run; budget.usd does.",
                `  const __judgeShareMicros = Math.round(${ir.budget.usdMicros} * ${ir.budget.judgeShare ?? "DEFAULT_JUDGE_SHARE"});`,
                "  const __judgeShareExhausted = (): boolean =>",
                "    sumRoleCost(__budgetMeter.getRunCost(__runContext.runId), AUXILIARY_MODEL_ROLES) >= __judgeShareMicros;",
              ]
            : []),
        ].join("\n")
      : "";
  const judgeHelperBlock = hasJudges
    ? `${JUDGE_GATE_HELPER}${hasThrowingJudges ? EVAL_EXIT_CONST : ""}`
    : "";
  const runContextBoot = evalEntry
    ? [
        "",
        "  // Eval bridge (cluster S) — one RunContext per invocation: the eval",
        "  // runner's per-sample context when supplied, else a fresh one. Step",
        "  // traces AND judge verdicts land on this bus.",
        "  const __runContext = __evalOpts.runContext ?? createRunContext();",
      ].join("\n")
    : hasJudges || hasBudget
      ? [
          "",
          "  // G02 — one shared RunContext: every step's trace events and the",
          "  // judge verdicts land on a single bus (single runId, like the graph",
          "  // bundle's shared context).",
          "  const __runContext = createRunContext();",
        ].join("\n")
      : "";
  const plainInvocation = hasJudges
    ? `try {
  await main();
} catch (__err) {
  // G02 — render the ONE structured failure report (a failed judge gate
  // throws a classified RunFailedError) and exit with its coded status
  // instead of an unhandled Bun stack (mirror: target-graph's wrapper).
  const __report = toFailureReport(__err);
  process.stderr.write(\`\${formatRunFailure(__report, { prefix: "[workflow]" })}\\n\`);
  process.exit(__report.exitCode);
}`
    : "await main();";
  // Cluster S — the eval-entry variant guards the CLI invocation so the eval
  // bundle can `import * as entry from "../agent.ts"` without running it.
  const mainInvocation = evalEntry
    ? `if (import.meta.main) {
${plainInvocation
  .split("\n")
  .map((l) => (l.length > 0 ? `  ${l}` : l))
  .join("\n")}
}`
    : plainInvocation;

  // Cluster S — the run body: identical statements either way, wrapped as
  // main() on a plain compile and as the exported runForEval entry (with a
  // thin stdin-reading main) on the eval-entry variant.
  // 0.6.0 §7.3 (PR 9c) — the judge gates publish `judge_verdict` on the shared
  // bus BETWEEN steps, when no step loop is live to mirror it into the session
  // JSONL; this sink appends those lines to the run's session log (every step
  // runs on `__runContext`, so they all share its session id) so `route
  // explain` / `sessions tail` / Hangar read them from disk. The `model_stage`
  // lines a forced re-run publishes land inside the step loop, which already
  // persists them into the same file.
  const runEventSinkBoot = hasJudges
    ? evalEntry
      ? [
          "",
          "  // 0.6.0 PR 9c — durable sink for the between-step judge_verdict lines.",
          "  const __runEventSink = await attachRunEventSink(__runContext, {",
          "    ...(__evalOpts.sessionRootDir !== undefined ? { sessionRootDir: __evalOpts.sessionRootDir } : {}),",
          "  });",
        ].join("\n")
      : [
          "",
          "  // 0.6.0 PR 9c — durable sink for the between-step judge_verdict lines.",
          "  const __runEventSink = await attachRunEventSink(__runContext, {});",
        ].join("\n")
    : "";
  const runEventSinkClose = hasJudges ? "  await __runEventSink.close();\n" : "";
  const runBody = `  let priorOutput = "";${deadlineBoot}${runContextBoot}${runEventSinkBoot}${budgetMeterBoot}
  const __cwd = process.cwd();
  const [__hooks, __skills, __slashCommands] = await Promise.all([
    loadHooks({ cwd: __cwd }),
    discoverSkills({ cwd: __cwd }),
    loadCommands({ cwd: __cwd }),
  ]);
  const __skillTool = __skills.length > 0 ? createSkillTool(__skills) : null;
  void __skillTool;${specHooksBoot}${mcp.bootBlock}
${stepsSection}${runEventSinkClose}`;
  const evalRunIdLine =
    durable && evalEntry
      ? "  // Always FRESH (no CREWHAUS_RUN_ID override): each eval sample must own\n" +
        "  // its idempotency namespace or samples 2..N replay sample 1's outputs.\n" +
        "  const __runId = `wf_${__randomUUID()}`;\n"
      : "";
  const mainSection = evalEntry
    ? `/**
 * Eval bridge (cluster S, D36/NEW-shape-1) — run the compiled workflow once:
 * \`input\` is the step-1 trigger input (what main() reads from stdin); the
 * return value is the FINAL step's output. The eval bundle in ./eval wraps
 * this per sample; \`runContext\` threads the caller's trace bus through
 * every step, \`sessionRootDir\` re-roots the step session logs, and
 * \`_adapter\` is the scripted-provider test seam.
 */
export async function runForEval(
  __evalInput: string,
  __evalOpts: {
    runContext?: Parameters<typeof runChatLoop>[0]["runContext"];
    sessionRootDir?: string;
    _adapter?: Parameters<typeof runChatLoop>[0]["_adapter"];
  } = {},
): Promise<string> {
${evalRunIdLine}${runBody}  return priorOutput;
}

async function main(): Promise<void> {
  const stdinInput = await readStdinToEnd();
  await runForEval(stdinInput);
}`
    : `async function main(): Promise<void> {
${runBody}}`;

  return `#!/usr/bin/env bun
// Generated by crewhaus. DO NOT EDIT.
// Source spec: ${escapeJsonString(ir.name)} (target: workflow, ir version: ${ir.version}, ${ir.steps.length} step(s))
${mcp.note}${continuityWarning}import { runChatLoop } from "@crewhaus/runtime-core";
import { createPendingApprovalStore, resolveSessionRootDir } from "@crewhaus/runtime-core";
${judgeImports}${evalEntryImports}${budgetMeterImport}${hybridImport}${permImport}${durableImport}${extensionImports}${importBlock}${mcpImportBlock}${toolInitBlock}${APPROVAL_STORE_BOOT}
async function readStdinToEnd(): Promise<string> {
  // No piped input — don't block waiting on an interactive TTY.
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf-8").trim();
}
${judgeHelperBlock}${durableBlock}
${mainSection}

${mainInvocation}
`;
}
