/**
 * `crewhaus project <verb>`: a harness's project record (#515, module brief 336) — what
 * discovery read from its bound repositories, and left out, with the reason — through the
 * same control service Home uses. Reads write nothing; each change writes its receipt first.
 *
 * | Verb | What |
 * |---|---|
 * | `discover [--issue <binding>#<n>]…` | syncs and reads every bound repository, and the issues picked |
 * | `sources [<src>]` | the sources, or one source's stored excerpts |
 * | `exclude <src> [--undo]` | leaves a source out of what any model sees, or takes that back |
 * | `outcomes` | delivered pull requests, by how they ended |
 * | `reports` · `report [--week <isoWeek>] [--preview]` | the weekly reports; `--preview` renders this week's without writing |
 *
 * Nothing in a repository runs. Every text a repository, an issue or a document supplies is
 * printed escaped.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import {
  EXIT_FOR_ERROR,
  type ErrorCode,
  ISO_WEEK_RE,
  type ProjectOutcome,
} from "@crewhaus/control-contract";
import { projectDirOf, readConnectionBindings } from "@crewhaus/control-records";
import {
  type ControlService,
  type ProjectPlan,
  type ProjectPorts,
  ensureHarnessIdentity,
  projectCommands,
} from "@crewhaus/control-service";
import { resolveHangarRoot } from "@crewhaus/harness-registry";
import { loadEnvChain } from "@crewhaus/harness-supervisor";
import { terminalSafe } from "@crewhaus/run-inspect";
import {
  discoverProject,
  isoWeekOf,
  projectStore,
  renderReport,
} from "@crewhaus/tool-project/repo-discovery";
import { readOutcomes } from "@crewhaus/tool-work/work-items";
import { AGENT_TOOL_ENV } from "./approvals-cmd";
import {
  type DaemonCommandOptions,
  directControl,
  harnessIdOf,
  resolveHarness,
} from "./daemon-cmd";
import { parseFamilyArgs as parseArgs } from "./family-args";
import { jsonOut } from "./printable";
import type { CliFamily } from "./verbs";

const COMMON = { harness: "value", json: "boolean" } as const;

export const CLI_FAMILY = {
  verb: "project",
  since: "0.9.0",
  sub: {
    discover: { flags: { ...COMMON, issue: "values" } },
    sources: { flags: COMMON },
    exclude: { flags: { ...COMMON, undo: "boolean" } },
    outcomes: { flags: COMMON },
    reports: { flags: COMMON },
    report: { flags: { ...COMMON, week: "value", preview: "boolean" } },
  },
} as const satisfies CliFamily;

type Sub = keyof typeof CLI_FAMILY.sub;

export type ProjectDeps = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly control?: () => ControlService;
  readonly now?: () => number;
  /** Discovery's ports, for a test. */
  readonly ports?: ProjectPorts;
};

export type ProjectOutput = { readonly lines: readonly string[]; readonly exitCode: number };

const USAGE = [
  "usage: crewhaus project discover [--issue <binding>#<n>]... [--harness <h>] [--json]",
  "       crewhaus project sources [<src>] [--harness <h>] [--json]",
  "       crewhaus project exclude <src> [--undo] [--harness <h>]",
  "       crewhaus project outcomes [--harness <h>] [--json]",
  "       crewhaus project reports [--harness <h>]",
  "       crewhaus project report [--week <isoWeek>] [--preview] [--harness <h>]",
  "  A harness's project record: what discovery read from the repositories bound to it, and",
  "  what it left out. <h> is a harness id or its directory; without it, the current directory.",
];

const WRITES: ReadonlySet<Sub> = new Set(["discover", "exclude"]);

class ProjectCmdError extends Error {
  constructor(
    message: string,
    readonly code: ErrorCode = "invalid",
  ) {
    super(message);
  }
}

const exitFor = (code: ErrorCode): number => EXIT_FOR_ERROR[code] ?? 1;

export async function runProjectCommand(
  argv: readonly string[],
  deps: ProjectDeps = {},
): Promise<ProjectOutput> {
  const out = await projectCommandLines(argv, deps);
  // Every line, a record's own text included, reaches the terminal through
  // terminalSafe: no control, bidirectional-text or invisible character.
  return { ...out, lines: out.lines.map(terminalSafe) };
}

async function projectCommandLines(
  argv: readonly string[],
  deps: ProjectDeps,
): Promise<ProjectOutput> {
  const sub = argv[0];
  if (sub === undefined || argv.includes("--help") || argv.includes("-h")) {
    return { lines: USAGE, exitCode: 0 };
  }
  if (!Object.hasOwn(CLI_FAMILY.sub, sub)) {
    throw new Error(
      `unknown project verb "${sub}" (expected: ${Object.keys(CLI_FAMILY.sub).join(" | ")})`,
    );
  }
  const verb = sub as Sub;
  const env = deps.env ?? process.env;
  const agentTool = env[AGENT_TOOL_ENV];
  if (WRITES.has(verb) && agentTool !== undefined && agentTool !== "") {
    return {
      lines: [`project ${verb}: this command was started by an agent's tool; a person does this`],
      exitCode: EXIT_FOR_ERROR.forbidden,
    };
  }
  try {
    return await runVerb(verb, argv.slice(1), deps);
  } catch (err) {
    if (err instanceof ProjectCmdError)
      return { lines: [err.message], exitCode: exitFor(err.code) };
    throw err;
  }
}

/**
 * The CLI's ports: discovery and exclusion over the harness's own records and environment.
 * Home's own root (`hangarRoot`) decides whether a binding's connection still stands.
 */
function cliPorts(dir: string, hangarRoot: string): ProjectPorts {
  return {
    discover: async (head, opts) => {
      const answer = await discoverProject(head.harnessDir, {
        env: loadEnvChain(dir).vars,
        hangarRoot,
        actor: { by: opts.by, cmd: opts.cmd },
        issues: opts.issues,
      });
      return answer.ok
        ? {
            ok: true,
            counts: { included: answer.included, omitted: answer.omitted, sources: answer.sources },
          }
        : { ok: false, code: answer.code, message: answer.message };
    },
    exclude: async (head, src, excluded, actor) => {
      const answer = await projectStore(head.harnessDir).exclude(src, excluded, actor);
      return answer.ok ? { ok: true } : { ok: false, code: answer.code, message: answer.reason };
    },
  };
}

function outcomeOf(state: string, changed: boolean): ProjectOutcome {
  if (state === "reverted") return "reverted";
  if (state === "merged") return changed ? "merged-with-changes" : "merged";
  return state === "closed" ? "declined" : "open";
}

async function runVerb(
  verb: Sub,
  rest: readonly string[],
  deps: ProjectDeps,
): Promise<ProjectOutput> {
  const label = `project ${verb}`;
  const args = parseArgs(label, rest, CLI_FAMILY.sub[verb].flags);
  const json = args.booleans.has("json");
  const opts: DaemonCommandOptions = {
    ...(deps.env !== undefined ? { env: deps.env } : {}),
    ...(deps.cwd !== undefined ? { cwd: deps.cwd } : {}),
  };
  const harness = resolveHarness(args.values.get("harness")?.[0], opts);
  const dir = harness.dir;
  const now = deps.now ?? Date.now;
  const store = projectStore(dir, { now });

  if (verb === "sources") {
    const src = args.positional[0];
    if (src === undefined) {
      const read = store.sources({ cap: 200 });
      if (json) return { lines: [jsonOut(read)], exitCode: 0 };
      if (read.total === 0) {
        const bound = readConnectionBindings(dir);
        return {
          lines: [
            bound.state === "present" && Object.keys(bound.file.bindings).length > 0
              ? "Not discovered yet. Read the bound repositories with: crewhaus project discover"
              : "No repository is connected to this harness. Bind one with: crewhaus repo bind <name> <con>",
          ],
          exitCode: 0,
        };
      }
      return {
        lines: [
          ...read.rows.map((r) =>
            [
              r.id,
              r.kind.padEnd(8),
              r.state.padEnd(8),
              ...(r.reason !== undefined ? [r.reason] : []),
              ...(r.binding !== undefined ? [terminalSafe(r.binding)] : []),
              terminalSafe(store.body(r.id)?.title ?? ""),
            ].join("  "),
          ),
          ...(read.truncated ? [`(${read.total - read.rows.length} more)`] : []),
        ],
        exitCode: 0,
      };
    }
    const line = store.source(src);
    if (line === undefined)
      throw new ProjectCmdError(`project sources: no source ${terminalSafe(src)}`, "not_found");
    const body = store.body(src);
    if (json) return { lines: [jsonOut({ source: line, body })], exitCode: 0 };
    return {
      lines: [
        `${line.id}  ${line.kind}  ${line.state}${line.reason !== undefined ? `  ${line.reason}` : ""}  ${terminalSafe(body?.title ?? "")}`,
        ...(body === undefined
          ? ["  No stored text: it was left out, or a person excluded it."]
          : body.chunks.flatMap((c, i) => [
              `  [chunk ${i}${c.verdict !== "clean" ? `, ${c.verdict}` : ""}]`,
              ...terminalSafe(c.text)
                .split("\n")
                .map((t) => `    ${t}`),
            ])),
      ],
      exitCode: 0,
    };
  }

  if (verb === "outcomes") {
    const rows = [...readOutcomes(dir)].sort(([a], [b]) => (a < b ? 1 : -1));
    const items = rows.map(([wi, o]) => ({
      work: wi,
      pr: o.pr,
      outcome: outcomeOf(o.state, o.changed === true),
      at: o.at,
    }));
    if (json) return { lines: [jsonOut({ items })], exitCode: 0 };
    if (items.length === 0) return { lines: ["No pull request delivered yet."], exitCode: 0 };
    return { lines: items.map((i) => `${i.work}  #${i.pr}  ${i.outcome}  ${i.at}`), exitCode: 0 };
  }

  if (verb === "reports") {
    let weeks: string[] = [];
    try {
      weeks = readdirSync(join(dir, projectDirOf(dir), "reports"))
        .filter((n) => n.endsWith(".md") && ISO_WEEK_RE.test(n.slice(0, -3)))
        .map((n) => n.slice(0, -3))
        .sort()
        .reverse();
    } catch {
      weeks = [];
    }
    if (json) return { lines: [jsonOut({ weeks })], exitCode: 0 };
    return {
      lines:
        weeks.length > 0
          ? weeks
          : ["No report written yet. See this week's with: crewhaus project report --preview"],
      exitCode: 0,
    };
  }

  if (verb === "report") {
    const week = args.values.get("week")?.[0] ?? isoWeekOf(now());
    if (!ISO_WEEK_RE.test(week))
      throw new ProjectCmdError("project report: --week is an ISO week, such as 2026-W48");
    if (args.booleans.has("preview")) {
      return {
        lines: terminalSafe(renderReport(dir, week, { now }))
          .trimEnd()
          .split("\n"),
        exitCode: 0,
      };
    }
    const text = store.report(week);
    if (text === undefined) {
      return {
        lines: [
          `No report for ${week}. See it rendered now, without writing it: crewhaus project report --week ${week} --preview`,
        ],
        exitCode: 0,
      };
    }
    return { lines: terminalSafe(text).trimEnd().split("\n"), exitCode: 0 };
  }

  // discover and exclude are receipted commands.
  const id = harnessIdOf(dir, opts) ?? ensureIdentity(dir);
  const head = { harnessDir: dir, harness: id, now };
  const commands = projectCommands(
    deps.ports ?? cliPorts(dir, resolveHangarRoot(deps.env ?? process.env)),
  );
  let plan: ProjectPlan;
  let body: Record<string, unknown> = {};
  if (verb === "discover") {
    if (args.positional.length > 0)
      throw new ProjectCmdError("project discover: unexpected argument");
    const issues = [...(args.values.get("issue") ?? [])];
    body = issues.length > 0 ? { issues } : {};
    plan = commands.discover(head, issues);
  } else {
    const src = args.positional[0];
    if (src === undefined || args.positional.length > 1)
      throw new ProjectCmdError("project exclude: name one source, src_…");
    body = { excluded: !args.booleans.has("undo") };
    plan = commands.exclude(head, src, !args.booleans.has("undo"));
  }
  if (!plan.ok) {
    const r = plan.refusal;
    return {
      lines: [
        `${label}: ${terminalSafe(r.message)}`,
        ...(r.verb !== undefined && r.verb !== null ? [`  try: ${r.verb}`] : []),
      ],
      exitCode: exitFor(r.code),
    };
  }
  const control = deps.control?.() ?? directControl(opts);
  const answer = await control.commands.submit<{
    problem?: string;
    counts?: { included: number; omitted: number; sources: number };
  }>(
    {
      kind: verb === "discover" ? "project.discover" : "project.sources.exclude",
      target: `home/harness/${id}`,
      ledger: { harness: dir },
      via: "cli",
      body,
    },
    plan.effect,
  );
  if (!answer.ok)
    return {
      lines: [`${label}: ${answer.refusal.message}`],
      exitCode: exitFor(answer.refusal.code),
    };
  const receipt = answer.receipt;
  const value = answer.replayed ? undefined : answer.value;
  if (json) {
    return {
      lines: [jsonOut({ receipt, ...(value ?? {}) })],
      exitCode: receipt.state === "succeeded" ? 0 : EXIT_FOR_ERROR.conflict,
    };
  }
  if (receipt.state !== "succeeded") {
    return {
      lines: [
        `${label}: not done${value?.problem !== undefined ? `: ${terminalSafe(value.problem)}` : ""}`,
        `  receipt ${receipt.id}`,
      ],
      exitCode: receipt.state === "rejected" ? EXIT_FOR_ERROR.conflict : EXIT_FOR_ERROR.unavailable,
    };
  }
  const counts = value?.counts;
  return {
    lines: [
      verb === "discover"
        ? `Discovered${counts !== undefined ? `: ${counts.included} read, ${counts.omitted} left out` : ""}. See them with: crewhaus project sources`
        : args.booleans.has("undo")
          ? "The source is back in what discovery reads."
          : "The source is left out of what any model sees.",
      `  receipt ${receipt.id}`,
    ],
    exitCode: 0,
  };
}

function ensureIdentity(harnessDir: string): string {
  const made = ensureHarnessIdentity(harnessDir);
  if (!made.ok) {
    throw new ProjectCmdError(
      `this harness has no id, and one could not be written: ${made.reason}`,
      "unavailable",
    );
  }
  return made.id;
}
