import { CrewhausError } from "@crewhaus/errors";
import { escapeJsonString } from "@crewhaus/infra-utils";
import {
  type Bundle,
  type EmitReadmeOptions,
  type IrMcpServerConfig,
  type IrResearchV0,
  renderBundleReadme,
} from "@crewhaus/ir";
import { memoryFragmentFromIr } from "@crewhaus/memory-service";
import {
  HYBRID_FAMILIES_BY_SHAPE,
  HYBRID_WIRING_IMPORT,
  renderHybridWiringFields,
  renderModelWiringFields,
} from "@crewhaus/model-service";
/**
 * Catalog F2 `target-research-bundle` — Section 23 RES.
 *
 * Codegen for the research target. Emits a single self-contained
 * daemon (`agent.ts`) that:
 *
 *   1. Parses CLI args:
 *        --goal "<override>"      override the spec goal
 *        --resume <runId>          resume a partially-completed run
 *        --branching <n>           override branchingFactor
 *   2. Mints a runId (or reuses the resumed one) and opens a citation
 *      tracker under `.crewhaus/research/<runId>/`.
 *   3. If the run-state checkpoint doesn't exist (or `--resume` was
 *      omitted), calls planner.decompose to produce N sub-questions.
 *      Persists the plan + initial state to
 *      `.crewhaus/research/<runId>/state.json`.
 *   4. For each not-yet-completed sub-question:
 *        - emits `branch_start { branchId, question }` to stdout
 *        - runs `runChatLoop({ singleTurn: true, tools: [Source, CiteFact, ...spec.tools] })`
 *        - captures the assistant's terminal text as the branch answer
 *        - extends `state.completedBranches` and persists the checkpoint
 *        - emits `branch_end { branchId, citationCount }`
 *      The branch loop respects `maxDurationMs` — exceeding it stops at
 *      the next branch boundary and the daemon writes a partial report.
 *   5. After all branches (or budget exit), assembles the final markdown
 *      + JSON report via `report-writer.writeReport` and writes them to
 *      `report.md` / `report.json` under the run dir. Emits `run_done`.
 */
import { renderDecisionPolicyField } from "@crewhaus/permission-engine/authority";
import {
  BuiltinToolError,
  type ResolvedTools,
  SANDBOX_AVAILABLE_EXPR,
  type SpecChainBlocks,
  readmeToolFacts,
  resolveBuiltinTools,
} from "@crewhaus/tool-categories";

export class TargetEmitError extends CrewhausError {
  override readonly name = "TargetEmitError";
  constructor(message: string, cause?: unknown) {
    super("compiler", message, cause);
  }
}

/**
 * The spec's `tools` → imports, `tool_config` registrations and
 * `defaultCatalog.register(...)` lines, through the one shared builtin table
 * (`@crewhaus/tool-categories`), so every builtin and category the research
 * shape can run resolves here. A name it cannot run throws `TargetEmitError`
 * with the shared message.
 */
function resolveTools(
  toolNames: readonly string[],
  toolConfigs: Readonly<Record<string, unknown>>,
  chains?: SpecChainBlocks,
): {
  imports: ReadonlyArray<string>;
  inits: ReadonlyArray<string>;
  registrations: ReadonlyArray<string>;
  sandbox: boolean;
} {
  if (toolNames.length === 0) return { imports: [], inits: [], registrations: [], sandbox: false };
  let resolved: ResolvedTools;
  try {
    resolved = resolveBuiltinTools("research", [{ tools: toolNames, toolConfigs }], chains);
  } catch (err) {
    if (err instanceof BuiltinToolError) throw new TargetEmitError(err.message, err);
    throw err;
  }
  return {
    imports: resolved.imports,
    inits: resolved.inits,
    registrations: (resolved.sites[0] ?? []).map((id) => `defaultCatalog.register(${id});`),
    sandbox: resolved.sandbox,
  };
}

/**
 * `sandboxAvailable` for the runChatLoop options when a registered tool runs
 * model-written code — the CREWHAUS_SANDBOX grammar the cli bundle and
 * `crewhaus run` use. "" otherwise, so bundles without those tools keep
 * their bytes.
 */
function sandboxField(ir: IrResearchV0, indent: string): string {
  return resolveTools(ir.tools, ir.toolConfigs).sandbox
    ? `\n${indent}sandboxAvailable: ${SANDBOX_AVAILABLE_EXPR},`
    : "";
}

function renderPermissionsField(ir: IrResearchV0): string {
  // Source/CiteFact MUST be allowed for the daemon to function. We
  // always emit them at the flag layer regardless of what the spec
  // declared. Spec-supplied rules go under `yaml`; spec mode (if any)
  // sets `permissionMode`.
  const { mode, rules } = ir.permissions;
  const lines: string[] = [];
  if (mode !== undefined) {
    lines.push(`        permissionMode: ${escapeJsonString(mode)},`);
  }
  const yamlRuleLits =
    rules.length > 0
      ? rules
          .map(
            (r) =>
              `            { type: ${escapeJsonString(r.type)}, pattern: ${escapeJsonString(r.pattern)}, source: "yaml" },`,
          )
          .join("\n")
      : "";
  lines.push(
    [
      "        permissionRules: {",
      "          flag: [",
      '            { type: "alwaysAllow", pattern: "Source", source: "flag" },',
      '            { type: "alwaysAllow", pattern: "CiteFact", source: "flag" },',
      "          ],",
      "          settings: [],",
      yamlRuleLits.length > 0
        ? `          yaml: [\n${yamlRuleLits}\n          ],`
        : "          yaml: [],",
      "          hooks: [],",
      "          builtin: BUILTIN_DEFAULT_RULES,",
      "        },",
    ].join("\n"),
  );
  return `\n${lines.join("\n")}`;
}

/**
 * Loop contract 0.4 (G11) — the `askMode` + `approvals` fields. Unlike the
 * CLI's approvalRunOptions, a bundle parses no `--ask-mode`, so the spec
 * value is FIXED here. Deliberately NOT folded into renderPermissionsField:
 * a spec with no `permissions:` block is exactly where parking matters most
 * (every unmatched tool resolves to `ask`), so this must stay unconditional.
 * The store is built even under "deny", where it never parks, so
 * runtime-core's diagnostic can honestly say `ask_mode: "deny"` instead of
 * blaming absent plumbing (it branches on `approvals === undefined`).
 */
function renderApprovalFields(ir: IrResearchV0, indent: string): string {
  return (
    `\n${indent}askMode: ${escapeJsonString(ir.permissions.askMode ?? "pause")},` +
    `\n${indent}approvals: { store: __approvals, surface: "research"${renderDecisionPolicyField(ir)} },`
  );
}

/**
 * Section 55 / item 23 — render the `failureTaxonomy` runChatLoop field.
 * Empty when the spec omits the block (mirror: target-cli +
 * target-channel-bot render the same field; keep the pipeline/research/
 * batch/browser copies in sync).
 */
function taxonomyField(ir: IrResearchV0, indent: string): string {
  const taxonomy = ir.failureTaxonomy;
  if (taxonomy === undefined || taxonomy.length === 0) return "";
  return `\n${indent}failureTaxonomy: ${JSON.stringify(taxonomy)},`;
}

/**
 * Item 27 (Batch A extends it to this shape) — render the `budget`
 * runChatLoop field. Empty when the spec omits it. Mirror: target-cli +
 * target-channel-bot + target-managed render the same field. NOTE: the
 * runtime meters cost per `runChatLoop` call, so on this shape the cap is a
 * PER-BRANCH ceiling (each branch runs its own single-turn loop), not a
 * whole-run one — `maxDurationMs` remains the run-level budget.
 */
function budgetField(ir: IrResearchV0, indent: string): string {
  if (ir.budget === undefined) return "";
  return `\n${indent}budget: ${JSON.stringify(ir.budget)},`;
}

/**
 * Loop contract 0.4 (Batch A) — thread the top-level `limits:` ceilings into
 * each branch's `runChatLoop` call as the runtime's individual top-level
 * knobs, camelCase-mirroring the IR 1:1. Every knob is emitted only when
 * declared — the runtime owns every default — so existing bundles stay
 * byte-identical. Like `budget`, the time knobs (`deadlineMs` /
 * `turnTimeoutMs`) bound ONE branch's loop; the run-level wall clock stays
 * `maxDurationMs`. `limits.crew` never reaches this shape (crew-only; the
 * spec rejects it everywhere else). Mirror: target-cli + target-channel-bot
 * + target-managed render the same fields.
 */
function limitsFields(ir: IrResearchV0, indent: string): string {
  const limits = ir.limits;
  if (limits === undefined) return "";
  const pieces: string[] = [];
  if (limits.maxToolIterations !== undefined) {
    pieces.push(`\n${indent}maxToolIterations: ${limits.maxToolIterations},`);
  }
  if (limits.maxConcurrentTools !== undefined) {
    pieces.push(`\n${indent}maxConcurrentTools: ${limits.maxConcurrentTools},`);
  }
  if (limits.contextLimit !== undefined) {
    pieces.push(`\n${indent}contextLimit: ${limits.contextLimit},`);
  }
  if (limits.deadlineMs !== undefined) {
    pieces.push(`\n${indent}deadlineMs: ${limits.deadlineMs},`);
  }
  if (limits.turnTimeoutMs !== undefined) {
    pieces.push(`\n${indent}turnTimeoutMs: ${limits.turnTimeoutMs},`);
  }
  if (limits.modelCallTimeoutMs !== undefined) {
    pieces.push(`\n${indent}modelCallTimeoutMs: ${limits.modelCallTimeoutMs},`);
  }
  if (limits.loopDetection !== undefined) {
    pieces.push(`\n${indent}loopDetection: ${JSON.stringify(limits.loopDetection)},`);
  }
  return pieces.join("");
}

/**
 * Section 9 / G05 (Batch A) — emit the `McpHost` boot block when the IR
 * carries mcp_servers. Wire-once: the host boots at module load and
 * registers every server's namespaced tools onto the shared
 * `defaultCatalog`, so EVERY research branch carries them (each branch's
 * `defaultCatalog.list()` sees the same registrations — no per-branch
 * reconnect). Mirror of target-channel-bot's renderMcpServers (keep in
 * sync); no thredz special-case here — thredz stays carried-but-ignored on
 * this shape in 0.3.0/0.4 (the emitter prints the ignored-note comment).
 *
 * 0.3.0 — env/header values are `IrSecretRef` objects; the UNRESOLVED
 * config is embedded verbatim (so no secret value ever lands in the
 * artifact) and `resolveMcpServerConfig` materialises it from the running
 * process's environment at boot, failing fast with the variable's name
 * when a referenced env var is unset.
 *
 * Empty `mcp_servers` returns empty strings so spec files without MCP get
 * no MCP plumbing at all and prior bundles stay byte-identical.
 */
function renderMcpServers(ir: IrResearchV0): {
  imports: string[];
  bootBlock: string;
  cleanupBlock: string;
  hasAny: boolean;
} {
  const entries = Object.entries(ir.mcp_servers);
  if (entries.length === 0) {
    return { imports: [], bootBlock: "", cleanupBlock: "", hasAny: false };
  }
  // #406 — servers the spec marked `required: false` degrade at boot instead
  // of exiting. Each research branch re-reads `defaultCatalog.list()` when it
  // runs, so background retry pays off inside one long research run: a peer
  // that connects mid-run serves every branch after that.
  const requiredEntries = entries.filter(([, cfg]) => cfg.required !== false);
  const optionalEntries = entries.filter(([, cfg]) => cfg.required === false);
  const imports = [
    `import { McpHost, resolveMcpServerConfig } from "@crewhaus/mcp-host";`,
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
        `mcpHost.addServer(${escapeJsonString(name)}, resolveMcpServerConfig(${JSON.stringify(cfg)}, { name: ${escapeJsonString(name)} }));`,
    )
    .join("\n");
  const registerLines = requiredEntries
    .map(
      ([name]) =>
        `  registerMcpServer(mcpHost, ${escapeJsonString(name)}, defaultCatalog, { onRegister: ({ fullName }) => process.stdout.write(\`[mcp] registered \${fullName}\\n\`) }),`,
    )
    .join("\n");
  const optionalLines = optionalEntries.map(([name, cfg]) => {
    // The wire config only — `required` is an EMIT-time decision (which
    // registration call), not something mcp-host's config knows.
    const { required: _requiredFlag, ...wireCfg } = cfg as IrMcpServerConfig & {
      required?: false;
    };
    return `void registerOptionalMcpServer(mcpHost, ${escapeJsonString(name)}, defaultCatalog, { config: () => resolveMcpServerConfig(${JSON.stringify(wireCfg)}, { name: ${escapeJsonString(name)} }), log: (line) => process.stdout.write(line), onRegister: ({ fullName }) => process.stdout.write(\`[mcp] registered \${fullName}\\n\`) }).firstAttempt;`;
  });
  const bootBlock = [
    "const mcpHost = new McpHost();",
    addLines,
    ...(requiredEntries.length > 0 ? ["await Promise.all([", registerLines, "]);"] : []),
    ...optionalLines,
  ].join("\n");
  return {
    imports,
    bootBlock,
    cleanupBlock: "await mcpHost.disconnectAll();",
    hasAny: true,
  };
}

export function emitResearchBundle(ir: IrResearchV0, opts: EmitReadmeOptions = {}): Bundle {
  const files = [{ path: "agent.ts", content: renderAgent(ir) }];
  // Item 42 — generated bundle README; default ON (`crewhaus compile
  // --no-readme` opts out).
  if (opts.readme !== false) {
    files.push({
      path: "README.md",
      content: renderBundleReadme(ir, {
        toolFacts: readmeToolFacts([{ tools: ir.tools, toolConfigs: ir.toolConfigs }], ir),
      }),
    });
  }
  return { files };
}

/**
 * v0.3.0 PR 11 — the research shape's memory-fabric wiring state. `wired`
 * when the IR carries an enabled `memory` block and/or a `continuity` block
 * (DEFAULT-ON in 0.3.0 — only `continuity: false` removes it). Scope is
 * `spec`: every branch of every run shares the daemon's stores (§2.7).
 */
function memoryFabric(ir: IrResearchV0): { wired: boolean; fragmentJson: string } {
  const memoryOn = ir.memory !== undefined && ir.memory.enabled !== false;
  const continuityOn = ir.continuity !== undefined;
  const wired = memoryOn || continuityOn;
  const fragmentJson = wired
    ? JSON.stringify(
        memoryFragmentFromIr({
          name: ir.name,
          ...(memoryOn ? { memory: ir.memory } : {}),
          ...(continuityOn ? { continuity: ir.continuity } : {}),
          // v0.3.0 Goal 2 (PR 17) — learning rides the fragment: wireMemory
          // renders the learning-loop skill + gates in /study /reflect.
          ...(ir.learning !== undefined ? { learning: ir.learning } : {}),
        }),
      )
    : "";
  return { wired, fragmentJson };
}

/**
 * 0.8.0 (design/0.8.0-provability-release.md §5.4, §8) — the research shape's
 * provability report gate. Under `provability:` the daemon writes its report
 * through `writeProvableReport` (`@crewhaus/report-writer/provability`, a
 * subpath an ungated bundle never loads): the rendered
 * report is verified against THIS run's citation tracker (the sha256-pinned
 * cache of every body the crawler fetched — `evidenceFromTracker`), a
 * `## Provability` section follows `## Citations` whatever the verdict, the
 * bundle rides `report.json` as `proof` and lands beside it as `proof.json`,
 * and a `provability_graded` line goes to stdout with the other run events.
 * `on_fail` is `halt` or `note` on this shape (the compiler lowers retry /
 * escalate to note, §8): `halt` writes the report, then stops the run with the
 * classified `provability` failure (exit 37) instead of `run_done`; `note`
 * serves the report with its ✗ section. A verifier that throws leaves the
 * report `unverified` and never halts (§5.1).
 *
 * The branch agents are told how the report is checked and how to mark a
 * claim (`researchProvabilityGuidance`, appended to their instructions), and
 * `CiteFact` names the `[N]` a recorded fact will carry in the report
 * (`withCitationNumbers`) — without the number, no branch could cite a claim
 * the way the report's grammar reads it.
 *
 * The rest of the block is honoured as on the in-loop gate
 * (`@crewhaus/evaluation-service`): `sources.resolve: head` wires the same
 * guarded HEAD, each request it decides going out as an `egress_decision`
 * line on stdout (this daemon's event stream; it has no audit sink, §6.1,
 * §10); `provability.judge` wires the same paraphrase-waiver judge
 * (`createWaiverJudge`, `renderWaiverJudge`), metered as role `judge` on the
 * report gate's own run bus and, under `budget:`, skipped past
 * `budget.judge_share` (design §1 principle 1, §6.2); its model and priced
 * spend land on the bundle (`judgeModel`, `spentUsdMicros`) and on the
 * `provability_graded` line. File sources under
 * `retrieve.allowedFileRoots` outside the harness directory are admitted by
 * the gate exactly as the crawler admitted them (`fileRoots`). The evidence
 * index is built inside the gate's guard (an unreadable cache leaves the
 * report `unverified`, never unwritten). A `checked` / `proven` floor gets a
 * warning on stderr at start: the run's only evidence is what it fetched,
 * which reaches `grounded` at most, so no claim can meet it in 0.8.0.
 *
 * Without `provability:` every piece is the pre-0.8.0 text, byte for byte.
 */
/**
 * `provability.judge` on the research shape (design §1 principle 1, §6.2):
 * the waiver judge, metered and capped like the in-loop gate's. The report
 * is graded after every branch's loop has closed, so the gate has no loop's
 * bus to meter on: it gets its own run context, and its calls publish
 * `model_request` / `model_response` with `role: "judge"` there. Under
 * `budget:` a cost tracker on that bus is the share's meter — the workflow
 * shape's run-spanning meter, over one bus — and `budget.usd` is a
 * per-loop ceiling on this shape (`budgetField`), the report gate being one
 * more loop: once the judge has spent `judge_share` of it (default
 * `DEFAULT_JUDGE_SHARE`), every later waiver is skipped, not guessed — the
 * miss the deterministic check found stands, as with no judge — and the
 * operator is told once on stderr. Without `budget:` nothing caps it, as in
 * the loop (the runtime's share read is false with no budget).
 */
function renderWaiverJudge(
  judge: NonNullable<NonNullable<IrResearchV0["provability"]>["judge"]>,
  budget: IrResearchV0["budget"],
): { readonly imports: string; readonly constants: string } {
  const head = `
// provability.judge — the paraphrase-waiver judge, asked only for a grounded
// miss on wording alone, metered as role judge on the report gate's own run
// bus; its model and spend land on the bundle.
const __judgeRun = createRunContext();`;
  if (budget === undefined) {
    return {
      imports: "",
      constants: `${head}
const __waiverJudge = createWaiverJudge({ judge: ${JSON.stringify(judge)}, bus: __judgeRun.eventBus });`,
    };
  }
  const share = budget.judgeShare ?? "DEFAULT_JUDGE_SHARE";
  return {
    imports: `import { createCostTracker, sumRoleCost } from "@crewhaus/cost-tracker";
${budget.judgeShare === undefined ? 'import { DEFAULT_JUDGE_SHARE } from "@crewhaus/runtime-core";\n' : ""}import { AUXILIARY_MODEL_ROLES } from "@crewhaus/trace-event-bus";
`,
    constants: `${head}
// budget.judge_share of budget.usd (a per-loop ceiling here; the report gate
// is one more loop): past it each waiver is skipped, not guessed, and a
// paraphrase miss stays the miss the deterministic check found.
const __judgeMeter = createCostTracker(__judgeRun.eventBus, { suppressEvents: true });
const __judgeShareMicros = Math.round(${budget.usdMicros} * ${share});
let __judgeShareNoticed = false;
const __judgeShareExhausted = (): boolean => {
  const spent = sumRoleCost(__judgeMeter.getRunCost(__judgeRun.runId), AUXILIARY_MODEL_ROLES);
  if (spent < __judgeShareMicros) return false;
  if (!__judgeShareNoticed) {
    __judgeShareNoticed = true;
    process.stderr.write(
      \`[research] provability.judge: the waiver judge has spent $\${(spent / 1_000_000).toFixed(4)} of its $\${(__judgeShareMicros / 1_000_000).toFixed(4)} budget.judge_share — the rest of the report's paraphrase misses stay misses, unjudged.\\n\`,
    );
  }
  return true;
};
const __waiverJudge = createWaiverJudge({
  judge: ${JSON.stringify(judge)},
  bus: __judgeRun.eventBus,
  exhausted: __judgeShareExhausted,
});`,
  };
}

function renderResearchProvability(ir: IrResearchV0): {
  readonly errorsImport: string;
  readonly reportWriterImport: string;
  readonly constants: string;
  readonly citeFactTool: string;
  readonly instructionsExpr: string;
  readonly reportBlock: string;
  /** A line after a branch's run context is made: "" unless the report gate screens HEADs. */
  readonly branchContext: string;
  /** An import line after runtime-core's: "" unless the report gate screens HEADs. */
  readonly runtimeImport: string;
} {
  const citeFact = `  const citeFactTool = createCiteFactTool({
    tracker: args.tracker,
    currentBranchId: () => currentBranch,
  });`;
  const p = ir.provability;
  if (p === undefined) {
    return {
      errorsImport: 'import { formatRunFailure, toFailureReport } from "@crewhaus/errors";',
      reportWriterImport:
        'import { writeReport, type BranchAnswer } from "@crewhaus/report-writer";',
      constants: "",
      citeFactTool: citeFact,
      instructionsExpr: "SPEC_INSTRUCTIONS",
      branchContext: "",
      runtimeImport: "",
      reportBlock: `  const report = writeReport({
    goal,
    branches: state.completedBranches,
    citations: tracker.listCitationsOrdered(),
  });
  const reportDir = join(RESEARCH_ROOT, runId);
  writeFileSync(join(reportDir, "report.md"), report.markdown, { mode: 0o600 });
  writeFileSync(join(reportDir, "report.json"), JSON.stringify(report.json, null, 2), { mode: 0o600 });
  // A research run that cited nothing is not a success worth reporting
  // silently: the report still ships (with its "no citations" notice), but the
  // operator gets told on stderr, where a scripted caller will actually see it.
  if (report.json.citations.length === 0) {
    process.stderr.write(
      "[research] WARNING: no citations were recorded — the report is not anchored to any fetched source.\\n",
    );
  }
`,
    };
  }
  const head = p.sources.resolve === "head";
  const judge = p.judge;
  const waiver = judge !== undefined ? renderWaiverJudge(judge, ir.budget) : undefined;
  const evaluationImports = [
    ...(head ? ["createHeadResolver"] : []),
    ...(judge !== undefined ? ["createWaiverJudge"] : []),
  ];
  const unreachable = p.level === "checked" || p.level === "proven";
  return {
    errorsImport:
      'import { RunFailedError, formatRunFailure, toFailureReport } from "@crewhaus/errors";',
    reportWriterImport: `${waiver?.imports ?? ""}${
      head ? 'import { normalizeUrl } from "@crewhaus/provability";\n' : ""
    }${
      evaluationImports.length > 0
        ? `import { ${evaluationImports.join(", ")} } from "@crewhaus/evaluation-service";\n`
        : ""
    }import type { BranchAnswer } from "@crewhaus/report-writer";
import {
  evidenceFromTracker,
  provabilityFailureReport,
  researchProvabilityGuidance,
  withCitationNumbers,
  writeProvableReport,
  type ReportProvabilityConfig,
} from "@crewhaus/report-writer/provability";`,
    constants: `
// 0.8.0 (design §5.4, §8) — the provability report gate's lowered block. The
// branch agents are told how the report is checked and how to mark a claim.
const PROVABILITY: ReportProvabilityConfig = ${JSON.stringify(p)};
const BRANCH_INSTRUCTIONS = \`\${SPEC_INSTRUCTIONS}\\n\\n\${researchProvabilityGuidance(PROVABILITY)}\`;${
      head
        ? `
// sources.resolve: head — one guarded HEAD per distinct cited URL at report time.
const __resolveHead = createHeadResolver(PROVABILITY.sources);
// Pillar 3 — the HEAD is an egress to a URL the report names (a dynamic
// sink): screened against what every branch's tools handed this process, so
// a secret a tool read never rides a cited URL out. A URL this run's crawler
// already requested (its allowedOrigins admitted it) sends nothing new, and
// is let through: a page that lists another page's address on a line of its
// own must not fail the honest citation of that page. A resumed run screens
// against the branches it ran itself.
const __branchContexts: Array<ReturnType<typeof createRunContext>> = [];
let __fetchedUrls: ReadonlySet<string> = new Set();
const __screenHead = lineageEgressScreen({
  contexts: () => __branchContexts,
  sent: (url) => __fetchedUrls.has(url),
});`
        : ""
    }${waiver?.constants ?? ""}${
      unreachable
        ? `
// A ${p.level} floor: the report's only evidence is what the run fetched,
// which reaches grounded at most — say so before the run spends anything.
process.stderr.write(
  "[research] WARNING: provability.level is ${p.level}, and no claim of a research report can meet it in this release — the run's only evidence is the sources it fetched, which reach grounded at most. Every cited claim will fall short of the floor${p.onFail === "halt" ? ", and on_fail: halt will stop the run with exit 37" : ""}.\\n",
);`
        : ""
    }`,
    citeFactTool: `  // 0.8.0 §8 — CiteFact also names the [N] its fact carries in the report, so
  // the branch can mark the claims it supports the way the report gate reads.
  const citeFactTool = withCitationNumbers(
    createCiteFactTool({
      tracker: args.tracker,
      currentBranchId: () => currentBranch,
    }),
    args.tracker,
  );`,
    instructionsExpr: "BRANCH_INSTRUCTIONS",
    branchContext: head ? "\n  __branchContexts.push(runContext);" : "",
    runtimeImport: head ? '\nimport { lineageEgressScreen } from "@crewhaus/runtime-core";' : "",
    reportBlock: `  // 0.8.0 (design §5.4, §8) — the report gate: the rendered report verified
  // against this run's own fetch cache at the declared floor, the verdict
  // served beside it (## Provability, report.json's proof, proof.json, a
  // provability_graded line).
  const __gateRoots = { workspaceRoot: process.cwd(), fileRoots: allowedFileRootsAbs };${
    head
      ? `
  // As the report's definitions spell them: the writer names a fetched page
  // by its normalized URL, and the verifier asks about that.
  __fetchedUrls = new Set(
    tracker.listFetches().flatMap((f) => [f.url, normalizeUrl(f.url) ?? f.url]),
  );`
      : ""
  }
  const report = await writeProvableReport({
    goal,
    branches: state.completedBranches,
    citations: tracker.listCitationsOrdered(),
    provability: {
      config: PROVABILITY,
      // Built inside the gate's guard: a cache it cannot read leaves the
      // report unverified, not unwritten. The crawler's file roots are the
      // gate's too, so a source it was admitted to is one the gate admits.
      evidence: () => evidenceFromTracker(tracker, __gateRoots),
      ...__gateRoots,${
        head
          ? `
      resolveHead: (url) =>
        __resolveHead(url, {
          record: (decision) => emit({ kind: "egress_decision", ...decision }),
          screen: __screenHead,
        }),`
          : ""
      }${judge !== undefined ? "\n      judgeWaiver: __waiverJudge," : ""}
    },
  });
  const reportDir = join(RESEARCH_ROOT, runId);
  writeFileSync(join(reportDir, "report.md"), report.markdown, { mode: 0o600 });
  writeFileSync(join(reportDir, "report.json"), JSON.stringify(report.json, null, 2), { mode: 0o600 });
  const proofPath = join(reportDir, "proof.json");
  writeFileSync(proofPath, \`\${JSON.stringify(report.proof, null, 2)}\\n\`, { mode: 0o600 });
  emit({ kind: "provability_graded", ...report.summary, proofPath });
  // A verifier that threw is grading infrastructure failing, not a verdict:
  // the report stands, marked unverified, and the operator is told why.
  if (report.proof.verdict === "unverified") {
    process.stderr.write(
      \`[research] WARNING: the provability check could not run (\${report.proof.error ?? "the verifier failed"}) — the report is unverified.\\n\`,
    );
  }
  // A research run that cited nothing is not a success worth reporting
  // silently: the report still ships (with its "no citations" notice), but the
  // operator gets told on stderr, where a scripted caller will actually see it.
  if (report.json.citations.length === 0) {
    process.stderr.write(
      "[research] WARNING: no citations were recorded — the report is not anchored to any fetched source.\\n",
    );
  }
  // on_fail: halt — the report and its bundle are on disk; the run ends with
  // the classified provability failure (exit 37) instead of run_done.
  if (report.proof.verdict === "fail" && PROVABILITY.onFail === "halt") {
    throw new RunFailedError(provabilityFailureReport(report.proof, proofPath));
  }
`,
  };
}

function renderAgent(ir: IrResearchV0): string {
  // 0.8.0 §8 — the provability report gate's pieces ("" / the pre-0.8.0 text
  // when the spec declares no `provability:`).
  const prov = renderResearchProvability(ir);
  // 0.6.0 PR 9f (§11.3) — the closure half of the pool: Consult / Escalate,
  // the route classifier, the guide / shadow lanes. The research row is `E`
  // for every family the schema admits on this shape, so the emitter passes
  // its own row and lets the one gate decide. "" — and no import — when the
  // pool declares none of them, so pre-0.6.0 research bundles stay
  // byte-identical.
  const hybridFields = renderHybridWiringFields(
    ir.agent,
    "    ",
    ir.name,
    HYBRID_FAMILIES_BY_SHAPE.research,
  );
  const hybridImport = hybridFields.length > 0 ? `${HYBRID_WIRING_IMPORT}\n` : "";
  const {
    imports: builtinImports,
    inits,
    registrations,
  } = resolveTools(ir.tools, ir.toolConfigs, ir);
  const importBlock = builtinImports.length > 0 ? `${builtinImports.join("\n")}\n` : "";
  const initLines = inits.length > 0 ? `${inits.join("\n")}\n` : "";
  const registrationBlock =
    registrations.length > 0
      ? `\n// Spec-supplied tools registered at module load.\n${registrations.join("\n")}\n`
      : "";
  const permField = renderPermissionsField(ir);
  const mcp = renderMcpServers(ir);
  const mcpImportBlock = mcp.imports.length > 0 ? `${mcp.imports.join("\n")}\n` : "";
  const mcpBootBlock = mcp.hasAny
    ? `
// G05 — MCP servers, wired ONCE onto the shared defaultCatalog at module
// load so every research branch carries the namespaced tools.
${mcp.bootBlock}
`
    : "";
  const mcpMainCleanup = mcp.hasAny ? `\n  ${mcp.cleanupBlock}` : "";
  const mcpFatalCleanup = mcp.hasAny
    ? "\n  // MCP child transports must not outlive the failed run.\n  await mcpHost.disconnectAll().catch(() => {});"
    : "";
  // Loop contract 0.4 (Batch A) — spec-declared lifecycle hooks (`hooks:`).
  // IrHook is HookDef-shaped by contract (the spec ↔ hooks-engine
  // cross-check test pins the event vocabulary), so the literal threads
  // straight into each branch's runChatLoop. Declaration order from the
  // spec is preserved (hooks run in registration order). Absent/empty
  // emits nothing so existing bundles stay byte-identical.
  const specHooks = ir.hooks !== undefined && ir.hooks.length > 0 ? ir.hooks : undefined;
  const hooksImport =
    specHooks !== undefined ? `import type { HookDef } from "@crewhaus/hooks-engine";\n` : "";
  const hooksConst =
    specHooks !== undefined
      ? `\n// Loop contract 0.4 — spec-declared lifecycle hooks (registration order preserved).\nconst SPEC_HOOKS: ReadonlyArray<HookDef> = ${JSON.stringify(specHooks)};`
      : "";
  const hooksField = specHooks !== undefined ? "\n    hooks: SPEC_HOOKS," : "";
  const fabric = memoryFabric(ir);
  const memImportBlock = fabric.wired
    ? `import { wireMemory } from "@crewhaus/memory-service";
import { createSkillTool } from "@crewhaus/skills-registry";
`
    : "";
  const memBootBlock = fabric.wired
    ? `
// v0.3.0 — the memory fabric, wired ONCE through the stable composition-root
// call (design §1 principle 1). Tools land on the shared defaultCatalog so
// every research branch carries them; the seams/skills thread into each
// branch's runChatLoop below.
const __memWired = await wireMemory(${fabric.fragmentJson}, { catalog: defaultCatalog, cwd: process.cwd() });
const __skills = __memWired.options.skills ?? [];
if (__skills.length > 0) defaultCatalog.register(createSkillTool(__skills));
`
    : "";
  const memRunFields = fabric.wired
    ? `
    ...__memWired.options,`
    : "";
  // v0.3.0 Goal 3 — thredz is spec-carried on this shape but not emit-wired
  // in this release (the one-knob backend flip ships on cli). Surface it,
  // 0.2.3-style, so nobody wonders why their wiki stayed local.
  const thredzWarning =
    ir.thredz !== undefined
      ? "// note: thredz configured but ignored on research in 0.3.0 — the Thredz backend flip is wired on the cli shape (design §4)\n"
      : "";
  return `#!/usr/bin/env bun
// Generated by crewhaus. DO NOT EDIT.
// Source spec: ${escapeJsonString(ir.name)} (target: research, ir version: ${ir.version})
${thredzWarning}import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { createCitationTracker, newRunId } from "@crewhaus/citation-tracker";
import { createCrawler, createSourceTool, createCiteFactTool } from "@crewhaus/crawler";
${prov.errorsImport}
import { decompose, type Plan } from "@crewhaus/planner";
${prov.reportWriterImport}
import { runChatLoop } from "@crewhaus/runtime-core";
import { createPendingApprovalStore, resolveSessionRootDir } from "@crewhaus/runtime-core";${prov.runtimeImport}
import { createRunContext } from "@crewhaus/run-context";
import { BUILTIN_DEFAULT_RULES } from "@crewhaus/permission-engine";
${hybridImport}import { defaultCatalog } from "@crewhaus/tool-catalog";
${hooksImport}${memImportBlock}${mcpImportBlock}${importBlock}
${initLines}${registrationBlock}${memBootBlock}${mcpBootBlock}
// G11 — a compiled bundle is NON-INTERACTIVE: a tool that lands on \`ask\`
// has nobody to prompt, so without this it collapsed to a deny. Rooted
// where the run's session files land, so parks live beside them (and
// inside a tenant's rebased root when one is active). No I/O until a park.
const __approvalRoot = resolveSessionRootDir(undefined);
const __approvals = createPendingApprovalStore(
  __approvalRoot !== undefined ? { rootDir: __approvalRoot } : {},
);

type ResearchState = {
  readonly version: 1;
  readonly runId: string;
  readonly goal: string;
  readonly branchingFactor: number;
  plan: Plan;
  completedBranches: BranchAnswer[];
  status: "in_progress" | "done";
};

const SPEC_GOAL = ${escapeJsonString(ir.goal)};
const SPEC_BRANCHING = ${ir.branchingFactor};
const SPEC_MAX_DURATION_MS = ${ir.maxDurationMs};
const SPEC_MODEL = ${escapeJsonString(ir.agent.model)};
const SPEC_INSTRUCTIONS = ${escapeJsonString(ir.agent.instructions)};${hooksConst}${prov.constants}
const ALLOWED_ORIGINS = ${JSON.stringify(ir.retrieve.allowedOrigins)};
const ALLOWED_FILE_ROOTS = ${JSON.stringify(ir.retrieve.allowedFileRoots)};
const RESEARCH_ROOT = ".crewhaus/research";

function parseArgs(): { goal: string; resumeRunId: string | undefined; branchingFactor: number } {
  const args = process.argv.slice(2);
  let goal = SPEC_GOAL;
  let resumeRunId: string | undefined;
  let branchingFactor = SPEC_BRANCHING;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--goal" && i + 1 < args.length) {
      goal = String(args[++i]);
    } else if (a === "--resume" && i + 1 < args.length) {
      resumeRunId = String(args[++i]);
    } else if (a === "--branching" && i + 1 < args.length) {
      branchingFactor = Number(args[++i]);
    }
  }
  return { goal, resumeRunId, branchingFactor };
}

function statePath(runId: string): string {
  return join(RESEARCH_ROOT, runId, "state.json");
}

function loadState(runId: string): ResearchState | undefined {
  const p = statePath(runId);
  if (!existsSync(p)) return undefined;
  return JSON.parse(readFileSync(p, "utf8")) as ResearchState;
}

function saveState(state: ResearchState): void {
  const p = statePath(state.runId);
  mkdirSync(join(RESEARCH_ROOT, state.runId), { recursive: true });
  writeFileSync(p, JSON.stringify(state, null, 2), { mode: 0o600 });
}

function emit(event: Record<string, unknown>): void {
  process.stdout.write(\`\${JSON.stringify(event)}\\n\`);
}

function listFileSources(roots: ReadonlyArray<string>, maxFiles = 50): string[] {
  const out: string[] = [];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const stack: string[] = [root];
    while (stack.length > 0 && out.length < maxFiles) {
      const dir = stack.pop();
      if (dir === undefined) break;
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of entries.sort()) {
        const abs = join(dir, name);
        let st: ReturnType<typeof statSync>;
        try {
          st = statSync(abs);
        } catch {
          continue;
        }
        if (st.isDirectory()) stack.push(abs);
        else if (st.isFile()) out.push("file://" + abs);
        if (out.length >= maxFiles) break;
      }
    }
  }
  return out.sort();
}

async function runOneBranch(args: {
  branchId: string;
  question: string;
  goal: string;
  availableSources: ReadonlyArray<string>;
  tracker: ReturnType<typeof createCitationTracker>;
  crawler: ReturnType<typeof createCrawler>;
}): Promise<BranchAnswer> {
  let currentBranch: string | undefined = args.branchId;
  const sourceTool = createSourceTool({
    crawler: args.crawler,
    currentBranchId: () => currentBranch,
  });
${prov.citeFactTool}
  const tools = [sourceTool, citeFactTool, ...defaultCatalog.list()];

  const beforeUrls = new Set(args.tracker.listFetches().map((f) => f.url));
  const sourcesBlock =
    args.availableSources.length > 0
      ? "\\n\\nAvailable sources (load each via Source(uri); subsequent calls cache):\\n" +
        args.availableSources.map((u) => "  - " + u).join("\\n")
      : "";
  const seedContent =
    "Research goal: " +
    args.goal +
    "\\n\\nFocus on: " +
    args.question +
    sourcesBlock;

  const runContext = createRunContext();${prov.branchContext}
  const finalText = await runChatLoop({
    model: SPEC_MODEL,
    instructions: ${prov.instructionsExpr},${renderModelWiringFields(ir.agent, "    ")}${hybridFields}${taxonomyField(ir, "    ")}${sandboxField(ir, "    ")}
    runContext,
    sessionName: ${escapeJsonString(ir.name)},
    sessionTarget: "research",
    singleTurn: true,
    seedMessages: [{ role: "user", content: seedContent }],
    tools,
    installSigintHandler: false,
    maxTokens: ${ir.agent.maxTokens ?? 4096},${budgetField(ir, "    ")}${limitsFields(ir, "    ")}${hooksField}${permField}${renderApprovalFields(ir, "    ")}${memRunFields}
  });

  // Citations recorded for this branch are append-only, so:
  //   citationUrls = (urls present after - urls present before)
  // is the set the model fetched on this branch. Same-URL cited
  // multiple times within the branch is collapsed by the report-writer
  // when numbering.
  const afterUrls = args.tracker.listFetches().map((f) => f.url);
  const newUrls = afterUrls.filter((u) => !beforeUrls.has(u));
  currentBranch = undefined;
  return {
    question: args.question,
    answer: finalText.trim(),
    citationUrls: newUrls,
  };
}

async function main(): Promise<void> {
  const { goal, resumeRunId, branchingFactor } = parseArgs();

  let state: ResearchState | undefined;
  let runId: string;
  if (resumeRunId !== undefined) {
    state = loadState(resumeRunId);
    if (state === undefined) {
      process.stderr.write(\`[research] no state found for runId \${resumeRunId}\\n\`);
      process.exit(2);
    }
    runId = resumeRunId;
    emit({ kind: "resume", runId, completedBranches: state.completedBranches.length });
  } else {
    runId = newRunId();
    emit({ kind: "run_start", runId, goal });
  }

  const tracker = createCitationTracker({ runId, rootDir: RESEARCH_ROOT });

  const allowedFileRootsAbs = ALLOWED_FILE_ROOTS.map((p) => resolvePath(p));
  const crawler = createCrawler({
    tracker,
    config: {
      allowedOrigins: new Set(ALLOWED_ORIGINS),
      allowedFileRoots: allowedFileRootsAbs,
    },
  });

  // Plan ----------------------------------------------------------------
  let plan: Plan;
  if (state !== undefined) {
    plan = state.plan;
    emit({ kind: "plan_loaded", subQuestions: plan.subQuestions });
  } else {
    emit({ kind: "plan_start", branchingFactor });
    plan = await decompose(goal, { model: SPEC_MODEL, branchingFactor });
    state = {
      version: 1,
      runId,
      goal,
      branchingFactor,
      plan,
      completedBranches: [],
      status: "in_progress",
    };
    saveState(state);
    emit({ kind: "plan_done", subQuestions: plan.subQuestions });
  }

  // Resolve available file sources ONCE — passed into every branch.
  const availableSources = listFileSources(allowedFileRootsAbs);
  if (availableSources.length > 0) {
    emit({ kind: "sources_resolved", count: availableSources.length });
  }

  // Branches ------------------------------------------------------------
  const startMs = Date.now();
  for (let i = state.completedBranches.length; i < plan.subQuestions.length; i++) {
    if (Date.now() - startMs > SPEC_MAX_DURATION_MS) {
      emit({ kind: "budget_exceeded", elapsedMs: Date.now() - startMs });
      break;
    }
    const branchId = "b" + i;
    const question = plan.subQuestions[i];
    if (question === undefined) continue;
    emit({ kind: "branch_start", branchId, question });
    const answer = await runOneBranch({
      branchId,
      question,
      goal,
      availableSources,
      tracker,
      crawler,
    });
    state.completedBranches = [...state.completedBranches, answer];
    saveState(state);
    emit({
      kind: "branch_end",
      branchId,
      citationCount: answer.citationUrls.length,
    });
  }

  // Report --------------------------------------------------------------
  state.status = state.completedBranches.length === plan.subQuestions.length ? "done" : "in_progress";
  saveState(state);

${prov.reportBlock}  emit({ kind: "run_done", runId, reportPath: join(reportDir, "report.md"), citations: report.json.citations.length });${mcpMainCleanup}
}

main().catch(${mcp.hasAny ? "async " : ""}(err) => {
  // v0.3.0 Goal 6 — render the one structured failure report (classified
  // for a RunFailedError, generic otherwise) and exit with its coded
  // status instead of the bare "[research] fatal:" line + exit 1.
  const __report = toFailureReport(err);
  process.stderr.write(\`\${formatRunFailure(__report, { prefix: "[research]" })}\\n\`);${mcpFatalCleanup}
  process.exit(__report.exitCode);
});
`;
}
