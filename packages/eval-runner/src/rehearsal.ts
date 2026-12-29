/**
 * `@crewhaus/eval-runner/rehearsal` — one job, run as the harness would run it, with no effect
 * outside a scratch copy of the harness.
 *
 * It is the eval runner's own invoker with one switch: every tool of the run, a sub-agent's
 * too, is wrapped where the tool recorder wraps it, below every permission, justification,
 * classification and egress check. The wrapper reads what a call is and where it lands
 * ({@link rehearsalDecision}), and either runs it, answers {@link RECORDED_NOT_DONE} and
 * records it, or refuses it. A call a rule would have asked about is recorded and never
 * causes an effect outside the copy, whoever would have approved it; a denied one stays
 * denied. Hooks and MCP servers that are commands start only when the person allowed code on
 * this computer.
 *
 * The process's own directory is the scratch copy. The run's rows go to the live harness, and
 * no person's profile reaches a rehearsal: its options have no seam for one.
 */
import { isAbsolute, join, relative } from "node:path";
import {
  REHEARSABLE_SHAPES,
  type RehearsableShape,
  type RehearsalCode,
  type RehearsalReason,
} from "@crewhaus/control-contract";
import { DEFAULT_PRICING, createCostTracker, mergeDeclaredPricing } from "@crewhaus/cost-tracker";
import { type FailureClass, ProviderAuthError, isRunFailedError } from "@crewhaus/errors";
import type { IrNode, IrV0 } from "@crewhaus/ir";
import { emptyRuleSet, evaluateWithReason } from "@crewhaus/permission-engine";
import { classify } from "@crewhaus/recovery-engine";
import { createRunContext, runWithScope } from "@crewhaus/run-context";
import { openPeriodSpendMeter } from "@crewhaus/runtime-core";
import {
  workspacePathCanonicalizer,
  workspaceRootSpellings,
} from "@crewhaus/runtime-core/path-canonical";
import type { PendingApproval } from "@crewhaus/session-store";
import type { spawnSubAgent } from "@crewhaus/sub-agent-spawner";
import { type RegisteredTool, stripJustificationField } from "@crewhaus/tool-catalog";
import type { ToolPackageImporter, ToolShape } from "@crewhaus/tool-categories";
import { operativeValuesFor } from "@crewhaus/tool-executor";
import { isCredentialName } from "@crewhaus/tool-safety/fs";
import { validateToolInput } from "@crewhaus/tool-validate";
import { defaultInvoker } from "./index";
import type { EvalChatLoopFn } from "./types";

export { REHEARSABLE_SHAPES, type RehearsableShape };

/** Whether a build of this shape can be rehearsed. */
export const isRehearsable = (shape: unknown): shape is RehearsableShape =>
  (REHEARSABLE_SHAPES as readonly unknown[]).includes(shape);

type RehearsableIr = Extract<IrNode, { readonly target: RehearsableShape }>;

/** What the model is told in place of a result. */
export const RECORDED_NOT_DONE = "Recorded, not done: this is a rehearsal.";
export const CODE_NOT_ALLOWED = "Not run: running code needs your OK.";
export const NOT_IN_A_REHEARSAL = "not available in a rehearsal";

/**
 * The tools that reach outside and run all the same: opening a workspace fetches the
 * repository and makes its worktree in the copy. There is no other.
 */
export const RUNS_IN_THE_COPY: readonly string[] = Object.freeze(["WorkspaceOpen"]);

/** Where a rehearsal is, every path real and absolute. */
export type RehearsalPlaces = {
  /** The scratch copy: the directory this process runs in. */
  readonly scratch: string;
  /** The harness itself. */
  readonly live: string;
  /** The harness's environment files, there or not. */
  readonly envFiles: readonly string[];
  /** Where it keeps records beside its `.crewhaus/`: conversations, its tenants', datasets. */
  readonly records: readonly string[];
};

/** Where a call lands, read by the permission engine's own places, links followed. */
export type Landing = {
  /** A path of it is, or may be, outside the scratch copy. */
  readonly outside: boolean;
  /** One reaches the live harness's own records or environment files. */
  readonly kept: boolean;
};

export type CaptureReason = "outside" | "asked" | "code" | "external" | "unplaced";

export type RehearsalDecision =
  | { readonly does: "run" }
  | { readonly does: "capture"; readonly why: CaptureReason }
  | { readonly does: "refuse" };

const RUN: RehearsalDecision = { does: "run" };
const capture = (why: CaptureReason): RehearsalDecision => ({ does: "capture", why });

/** What a decision reads of a tool. */
export type RehearsedTool = Pick<
  RegisteredTool,
  "name" | "readOnly" | "scope" | "ioCapability" | "requiresSandbox" | "operativeArgs"
>;

/** Whether a tool runs its program in the sandbox, never on this computer. */
const inTheSandbox = (tool: RehearsedTool): boolean =>
  tool.requiresSandbox || tool.name === "WorkspaceCheck";

/**
 * What a rehearsal does with a call every gate let through. The first that fits:
 *
 * | The call | In a rehearsal |
 * |---|---|
 * | changes something, at a path outside the copy | recorded |
 * | only reads, from the live harness's records or environment files | refused |
 * | would have asked | runs when it stays in the copy and starts nothing; else recorded |
 * | changes something and runs code | runs only as far as code is allowed; else recorded |
 * | opens a workspace | runs: it fetches into the copy |
 * | changes something out there, an MCP server's tools included | recorded |
 * | changes something and does not say where | recorded |
 * | any other | runs |
 *
 * Pure.
 */
export function rehearsalDecision(
  tool: RehearsedTool,
  landing: Landing,
  ctx: { readonly asked: boolean; readonly code: RehearsalCode },
): RehearsalDecision {
  const startsCode = tool.ioCapability === "process" || tool.requiresSandbox;
  const reachesOut = tool.scope === "external" || tool.ioCapability === "network";
  if (!tool.readOnly && landing.outside) return capture("outside");
  if (tool.readOnly && landing.kept) return { does: "refuse" };
  const isMcp = tool.name.startsWith("mcp__");
  const unplaced = !tool.readOnly && (isMcp || tool.operativeArgs === undefined);
  if (ctx.asked) {
    const stays = !landing.outside && !reachesOut && !startsCode && !unplaced;
    return stays ? RUN : capture("asked");
  }
  if (!tool.readOnly && startsCode) {
    const allowed = ctx.code === "host" || (ctx.code === "sandbox" && inTheSandbox(tool));
    return allowed ? RUN : capture("code");
  }
  if (RUNS_IN_THE_COPY.includes(tool.name)) return RUN;
  if (!tool.readOnly && (reachesOut || isMcp)) return capture("external");
  if (unplaced) return capture("unplaced");
  return RUN;
}

/** Whether a path in the harness is an environment file's by a name on the way, in any folder. */
function isEnvFileIn(live: string, path: string): boolean {
  const rel = relative(live, path);
  const names = rel.split(/[\\/]/);
  return names[0] !== ".." && !isAbsolute(rel) && names.some(isCredentialName);
}

/** Where a call lands: its declared paths, as the permission engine reads them. */
export function landingOf(tool: RegisteredTool, input: unknown, places: RehearsalPlaces): Landing {
  const values = operativeValuesFor(tool, input, {
    canonicalizePath: workspacePathCanonicalizer(places.scratch),
  });
  const outside = (values ?? []).filter((v) => v.kind === "path" && v.outsideWorkspace === true);
  if (outside.length === 0) return { outside: false, kept: false };
  // The engine's own answer to "does this path reach that root", patterns and walks included.
  const { decision } = evaluateWithReason(
    {
      toolName: tool.name,
      input,
      operativeValues: outside,
      floorValues: outside,
      readOnly: false,
      destructive: true,
    },
    "auto",
    { ...emptyRuleSet, yaml: [{ type: "alwaysAllow", pattern: "*", source: "yaml" }] },
    {
      protectedRoots: [join(places.live, ".crewhaus"), ...places.records],
      protectedFiles: places.envFiles,
      workspaceRoots: workspaceRootSpellings(places.scratch),
    },
  );
  const names = outside.flatMap((v) => [...v.canonical, ...(v.spellings ?? [])]);
  const envFile = names.some((name) => isEnvFileIn(places.live, name));
  return { outside: true, kept: decision === "deny" || envFile };
}

/** What a rehearsal showed, as it happens. The caller masks and keeps it. */
export type RehearsalRecord = {
  /** A call a person would have been asked about. A sub-agent's comes without its input. */
  readonly ask: (row: { readonly tool: string; readonly input?: unknown }) => void;
  /** A call that was recorded instead of done. */
  readonly effect: (row: {
    readonly tool: string;
    readonly input: unknown;
    readonly why: CaptureReason;
    /** A pull request's change, against the base its workspace was opened at. */
    readonly diff?: string;
  }) => void;
  /** A call that read something, or changed the copy. */
  readonly ran: (row: {
    readonly tool: string;
    readonly input: unknown;
    readonly readOnly: boolean;
  }) => void;
};

/** A workspace a run opened, as `WorkspaceOpen` answers it. */
export type OpenedWorkspace = {
  readonly work: string;
  readonly baseSha: string;
  /** Relative to the scratch copy. */
  readonly worktree: string;
};

/** A stable text for a value, so two readings of one input are equal. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, part: unknown) =>
    typeof part === "object" && part !== null && !Array.isArray(part)
      ? Object.fromEntries(
          Object.entries(part as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : part,
  ) as string;
}

/**
 * The calls that would have been asked about and have not run yet. The question comes with
 * the model's own input and the call with the parsed one, and neither says which it is: they
 * are matched on the tool and the input as the tool's own schema reads it. While a question
 * of a tool is open, a call of it that matches none is taken for an asked one.
 */
export function openQuestions(tools: () => ReadonlyArray<RegisteredTool>) {
  const open = new Map<string, (string | undefined)[]>();
  return {
    asked(name: string, input: unknown): void {
      const tool = tools().find((t) => t.name === name);
      const read = (raw: unknown): string | undefined => {
        const parsed = tool === undefined ? undefined : validateToolInput(tool, raw);
        return parsed?.ok === true ? canonical(parsed.value) : undefined;
      };
      const key = read(input) ?? read(stripJustificationField(input));
      open.set(name, [...(open.get(name) ?? []), key]);
    },
    /** Whether this call is one of them; the question it answers is closed. */
    take(name: string, input: unknown): boolean {
      const waiting = open.get(name) ?? [];
      if (waiting.length === 0) return false;
      const at = waiting.indexOf(canonical(input));
      if (at >= 0) open.set(name, [...waiting.slice(0, at), ...waiting.slice(at + 1)]);
      return true;
    },
  };
}

export type RehearseOptions = {
  readonly places: RehearsalPlaces;
  /** The job. */
  readonly input: string;
  readonly code: RehearsalCode;
  readonly record: RehearsalRecord;
  /** Where the conversation's log goes. */
  readonly sessionRootDir: string;
  /** The change in an opened workspace, for a pull request that is recorded. */
  readonly diffOf?: (workspace: OpenedWorkspace) => Promise<string | undefined>;
  /** What checks a call before it runs, as the build's `security:` block says. */
  readonly checks?: () => Promise<RehearsalChecks>;
  readonly importToolPackage?: ToolPackageImporter;
  /** The session runner, for tests. */
  readonly chatLoop?: EvalChatLoopFn;
};

export type RehearseAnswer = {
  readonly outcome: "completed" | "failed";
  readonly reason?: RehearsalReason;
  /** The run's last words, or what stopped it. */
  readonly answer: string;
  readonly effects: { readonly captured: number; readonly local: number };
  readonly asks: number;
  readonly cost: { readonly usdMicros: number | null; readonly unpriced: boolean };
  /** The parts of the build a rehearsal does not run, by their name in the spec. */
  readonly leftOut: readonly string[];
};

const REASONS: Readonly<Record<FailureClass, RehearsalReason>> = {
  billing: "model",
  auth: "credentials",
  rate_limit: "model",
  context_overflow: "model",
  crewhaus_budget: "budget",
  timeout: "timeout",
  evaluation: "blocked",
  provability: "blocked",
  approval_pending: "blocked",
  paused: "blocked",
  disabled: "blocked",
  input_blocked: "blocked",
  locality_refused: "blocked",
  mcp_boot: "error",
  spec: "error",
  config: "error",
  tool: "error",
  unknown: "error",
};

/** Why a rehearsal that threw failed, in one of the closed words. */
export function reasonOf(err: unknown): RehearsalReason {
  // No key at all is found before a request is made, wherever the run then wraps it.
  for (let at: unknown = err; at instanceof Error; at = at.cause) {
    if (at instanceof ProviderAuthError) return "credentials";
  }
  const found: string = isRunFailedError(err) ? err.report.class : classify(err);
  if (Object.hasOwn(REASONS, found)) return REASONS[found as FailureClass];
  // What only the recovery of a model call tells apart: an overloaded or unreachable provider.
  return "model";
}

/** The parts of a build each rehearsal runs. */
const CARRIED = [
  "version",
  "name",
  "target",
  "agent",
  "tools",
  "toolConfigs",
  "mcp_servers",
  "permissions",
  "subAgents",
  "memory",
  "continuity",
  "limits",
  "budget",
  "repositories",
  "failureTaxonomy",
  "security",
  // What it is for, and names other parts are read through: nothing of their own runs.
  "intent",
  "models",
  "compaction",
  "cli",
] as const;

/** A block's name in the spec, where the build calls it otherwise. */
const SPEC_NAMES: Readonly<Record<string, string>> = {
  scheduleLanes: "schedule",
  transactionPolicy: "transaction_policy",
  cfWorker: "cf_worker",
  branchingFactor: "goal",
  maxDurationMs: "goal",
  idempotencyWindowMs: "queue",
  concurrency: "queue",
};
/** What a routed model needs beside the one model a rehearsal asks. */
const ROUTED = ["modelFallbacks", "modelTiers", "modelPool"] as const;

/**
 * A build of a rehearsable shape as the one chat loop a rehearsal runs, and the blocks that
 * loop leaves out. The shape stays the build's own, so a run that answers other people keeps
 * its credential files from its tools here too. Pure.
 */
export function projectRehearsalIr(ir: RehearsableIr): {
  readonly ir: IrV0;
  readonly leftOut: readonly string[];
} {
  const all = ir as unknown as Readonly<Record<string, unknown>>;
  const carried = Object.fromEntries(
    CARRIED.flatMap((key) => (all[key] === undefined ? [] : [[key, all[key]]])),
  );
  const routed = ROUTED.some((key) => (ir.agent as Record<string, unknown>)[key] !== undefined);
  const leftOut = Object.keys(all)
    .filter((key) => all[key] !== undefined && !(CARRIED as readonly string[]).includes(key))
    .filter((key) => !(Array.isArray(all[key]) && (all[key] as unknown[]).length === 0))
    .map((key) => SPEC_NAMES[key] ?? key);
  return {
    ir: {
      tools: [],
      toolConfigs: {},
      mcp_servers: {},
      subAgents: [],
      ...carried,
    } as unknown as IrV0,
    leftOut: [...new Set([...leftOut, ...(routed ? ["model routing"] : [])])].sort(),
  };
}

/** The MCP servers of a build that are commands on this computer. */
export const commandServers = (ir: Pick<IrV0, "mcp_servers">): string[] =>
  Object.entries(ir.mcp_servers)
    .filter(([, server]) => server.transport === "stdio")
    .map(([name]) => name)
    .sort();

type SpawnSubAgent = typeof spawnSubAgent;

/** What the build's `security:` block puts on every call, made by the caller as a run makes it. */
export type RehearsalChecks = Pick<
  Parameters<EvalChatLoopFn>[0],
  "justificationJudge" | "egressMatcher"
>;

/**
 * A sub-agent's question reaches nobody here: it is recorded and denied, never run. The
 * child's loop gets a store that answers every question that way.
 */
function denyingApprovals(record: (tool: string) => void) {
  const denied = (toolName: string, inputHash: string, resumeScope: string): PendingApproval => ({
    id: "appr_0000000000000000",
    toolName,
    inputHash,
    runId: "",
    sessionId: "",
    surface: "rehearsal",
    createdAt: new Date().toISOString(),
    decision: "deny",
    binding: { resumeScope } as NonNullable<PendingApproval["binding"]>,
  });
  return {
    store: {
      persist: async () => {},
      resolve: async () => null,
      get: async (tool: string, hash: string, opts?: { readonly resumeScope?: string }) => {
        record(tool);
        return denied(tool, hash, opts?.resumeScope ?? "");
      },
    },
  };
}

/** What a rehearsal changes of the invoker's run. */
export type RehearsalSwitch = {
  readonly shape: ToolShape;
  /** Start hooks and MCP servers that are commands. */
  readonly commands: boolean;
  /** Where the run's memory is, in place of a sample's own directory. */
  readonly memoryRoot: string;
  readonly wrap: (tools: ReadonlyArray<RegisteredTool>) => RegisteredTool[];
  readonly spawn: (spawn: SpawnSubAgent) => SpawnSubAgent;
  readonly loop: Pick<
    Parameters<EvalChatLoopFn>[0],
    "permissionMode" | "askApproval" | "runLedgerDir" | "budget" | keyof RehearsalChecks
  >;
};

const openedOf = (result: unknown): OpenedWorkspace | undefined => {
  try {
    const body = JSON.parse(String(result)) as Partial<OpenedWorkspace>;
    return typeof body.work === "string" && typeof body.worktree === "string"
      ? { work: body.work, baseSha: String(body.baseSha), worktree: body.worktree }
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Run one job on a build, in the scratch copy this process runs in. It is `completed` only
 * when the loop ended by itself with an answer; anything else is `failed` with why.
 *
 * First consumer: `crewhaus rehearse`.
 */
export async function rehearse(ir: RehearsableIr, opts: RehearseOptions): Promise<RehearseAnswer> {
  const { places, record, code } = opts;
  const projected = projectRehearsalIr(ir);
  const effects = { captured: 0, local: 0 };
  let asks = 0;
  let known: ReadonlyArray<RegisteredTool> = [];
  const questions = openQuestions(() => known);
  const opened = new Map<string, OpenedWorkspace>();

  const ask = (tool: string, input?: unknown): void => {
    asks += 1;
    record.ask({ tool, ...(input !== undefined ? { input } : {}) });
  };
  const wrap = (tool: RegisteredTool): RegisteredTool => ({
    ...tool,
    execute: async (input: unknown, ctx?: Parameters<RegisteredTool["execute"]>[1]) => {
      const asked = questions.take(tool.name, input);
      const decision = rehearsalDecision(tool, landingOf(tool, input, places), { asked, code });
      if (decision.does === "refuse") throw new Error(`${tool.name}: ${NOT_IN_A_REHEARSAL}`);
      if (decision.does === "capture") {
        effects.captured += 1;
        const work = (input as { readonly work?: unknown } | null)?.work;
        const workspace = tool.name === "WorkspacePublish" ? opened.get(String(work)) : undefined;
        const diff =
          workspace === undefined
            ? undefined
            : await opts.diffOf?.(workspace).catch(() => undefined);
        const { why } = decision;
        record.effect({ tool: tool.name, input, why, ...(diff !== undefined ? { diff } : {}) });
        return why === "code" ? CODE_NOT_ALLOWED : RECORDED_NOT_DONE;
      }
      const result = await tool.execute(input, ctx);
      if (!tool.readOnly) effects.local += 1;
      record.ran({ tool: tool.name, input, readOnly: tool.readOnly });
      const workspace = tool.name === "WorkspaceOpen" ? openedOf(result) : undefined;
      if (workspace !== undefined) opened.set(workspace.work, workspace);
      return result;
    },
  });

  const { ir: loop, leftOut } = projected;
  const pricing = mergeDeclaredPricing(DEFAULT_PRICING, loop.agent.declaredPricing);
  const period = loop.budget?.period;
  const meter =
    period === undefined
      ? undefined
      : openPeriodSpendMeter({
          period,
          trigger: "rehearsal",
          root: places.live,
          ...(loop.agent.declaredPricing !== undefined
            ? { declaredPricing: loop.agent.declaredPricing }
            : {}),
        });
  const trigger = { kind: "rehearsal" } as const;
  const runContext = createRunContext({ trigger });
  const costs = createCostTracker(runContext.eventBus, { suppressEvents: true, pricing });
  let unpriced = false;
  const stopCosts = runContext.eventBus.subscribe((event) => {
    if (event.kind === "cost_accrual" && event.unpriced === true) unpriced = true;
  });
  const cost = (): RehearseAnswer["cost"] => {
    const spent = costs.getRunCost(runContext.runId);
    const missed = unpriced || costs.pricingMisses() > 0;
    return { usdMicros: missed ? null : Math.round(spent.totalUsdMicros), unpriced: missed };
  };
  const ended = (
    outcome: RehearseAnswer["outcome"],
    answer: string,
    reason?: RehearsalReason,
  ): RehearseAnswer => ({
    outcome,
    ...(reason !== undefined ? { reason } : {}),
    answer,
    effects,
    asks,
    cost: cost(),
    leftOut,
  });
  try {
    const checks = await opts.checks?.();
    const invoke = await defaultInvoker(
      loop,
      {
        cwd: places.scratch,
        specDir: places.live,
        concurrency: 1,
        ...(opts.importToolPackage !== undefined
          ? { importToolPackage: opts.importToolPackage }
          : {}),
        ...(opts.chatLoop !== undefined ? { chatLoop: opts.chatLoop } : {}),
      },
      undefined,
      undefined,
      meter,
      {
        shape: ir.target,
        commands: code === "host",
        memoryRoot: places.scratch,
        wrap: (tools) => {
          known = tools;
          return tools.map(wrap);
        },
        spawn: (spawn) => (parent, child) =>
          spawn(
            { ...parent, askMode: "pause", approvals: denyingApprovals((tool) => ask(tool)) },
            child,
          ),
        loop: {
          permissionMode: loop.permissions.mode ?? "default",
          runLedgerDir: places.live,
          ...(loop.budget !== undefined ? { budget: loop.budget } : {}),
          ...checks,
          askApproval: async (tool, input) => {
            ask(tool, input);
            questions.asked(tool, input);
            return true;
          },
        },
      },
    );
    const { agentOutput } = await runWithScope({ trigger }, () =>
      invoke({
        sample: { id: "rehearsal", input: opts.input },
        runContext,
        sessionRootDir: opts.sessionRootDir,
      }),
    );
    return agentOutput.trim() === ""
      ? ended("failed", "The run ended with no answer.", "model")
      : ended("completed", agentOutput);
  } catch (err) {
    const said = isRunFailedError(err)
      ? [err.report.title, err.report.detail].filter((part) => part !== "").join(": ")
      : err instanceof Error
        ? err.message
        : String(err);
    return ended("failed", said, reasonOf(err));
  } finally {
    stopCosts();
    costs.unsubscribe();
  }
}
