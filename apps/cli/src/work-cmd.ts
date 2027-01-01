/**
 * `crewhaus work <verb>`: a harness's work items (#516, module brief 333), read from its
 * work log and changed through the same control service Home uses, so every verb works with
 * Home stopped. Each change writes its receipt before it acts.
 *
 * | Verb | What |
 * |---|---|
 * | `list [--state proposed\|open\|closed\|all]` | the items with their status in words |
 * | `show <wi>` | one item: what's asked, done when, why, notes, runs, history |
 * | `add --title <t> [--goal-file <p>] [--kind <k>] [--parent <wi>] [--priority 1-4] [--start]` | an item, up next |
 * | `edit <wi> --expect <rev> [--title …] [--goal-file …] [--kind …] [--priority …] [--note <text>]` | an edit, guarded by the revision read |
 * | `accept <wi> --expect <rev>` | accepts a proposal at the revision read, and endorses that one |
 * | `reopen <wi> --expect <rev>` | reopens a closed item at the revision read, and endorses that one |
 * | `cancel` · `start <wi>` | the lifecycle; `cancel` also cancels its runs |
 * | `decline <wi> --reason <code> [--note <text>]` | declines a proposal |
 * | `decline-reason <wi> --reason <code> [--note <text>] \| --skip` | says why its pull request was declined, once |
 * | `rank <wi> --above <wi> --scope item\|similar\|all` | puts an item ahead of another |
 * | `adopt --from continuity-goal:<id> \| github-issue:<owner>/<repo>#<n>` | one item per source; a repeat names the item it opened |
 * | `publish <wi>` | publishes the change a run of the harness made and judged, as a pull request |
 *
 * The harness proposes through its own Work tools, and a person decides: every change is a
 * person's verb in `./verb-starters`, which the dispatch asks before the verb runs.
 */
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  CORRECTION_SCOPES,
  type CommandReceipt,
  DECLINE_REASONS,
  type DeclineReason,
  EXIT_FOR_ERROR,
  type ErrorCode,
  WORK_KINDS,
  type WorkDeclineReasonView,
  type WorkKind,
  isId,
  mintRunId,
} from "@crewhaus/control-contract";
import {
  type ActionDecisionRow,
  actionDecisionState,
  readActionDecisions,
} from "@crewhaus/control-records";
import {
  type ControlService,
  type RunHome,
  THREDZ_ADOPTION_NEEDS_HOME,
  type WorkCaller,
  type WorkCommandRefusal,
  type WorkHead,
  type WorkPlan,
  type WorkspaceHomeDeps,
  currentLocalIdentity,
  ensureHarnessIdentity,
  mergeItemOf,
  mergesUntilOf,
  workCommands,
  workRefOf,
  workspaceCommands,
} from "@crewhaus/control-service";
import { resolveHangarRoot } from "@crewhaus/harness-registry";
import { loadEnvChain } from "@crewhaus/harness-supervisor";
import { issueSource } from "@crewhaus/tool-project/repo-discovery";
import {
  DECLINE_REASON_SKIPPED,
  type WorkSpecFacts,
  historyOf,
  itemDetail,
  itemViews,
  openWorkStore,
  viewContext,
  workSpecFacts,
} from "@crewhaus/tool-work/work-items";
import {
  activeBindingsOrProblem,
  attemptView,
  noActiveBindings,
} from "@crewhaus/tool-work/workspace";
import { parse as parseYaml } from "yaml";
import {
  type DaemonCommandOptions,
  directControl,
  harnessIdOf,
  resolveHarness,
} from "./daemon-cmd";
import { parseFamilyArgs as parseArgs } from "./family-args";
import { homeAddress } from "./github-access";
import { escapeControls, exitLines, jsonOut } from "./printable";
import { cliRunHome } from "./runs-cmd";
import type { CliFamily } from "./verbs";

const COMMON = { harness: "value", json: "boolean" } as const;
const FIELDS = {
  title: "value",
  "goal-file": "value",
  kind: "value",
  parent: "value",
  priority: "value",
} as const;

export const CLI_FAMILY = {
  verb: "work",
  since: "0.9.0",
  sub: {
    list: { flags: { ...COMMON, state: "value" } },
    show: { flags: COMMON },
    add: { flags: { ...COMMON, ...FIELDS, start: "boolean" } },
    edit: { flags: { ...COMMON, ...FIELDS, expect: "value", note: "value" } },
    accept: { flags: { ...COMMON, expect: "value" } },
    decline: { flags: { ...COMMON, reason: "value", note: "value" } },
    cancel: { flags: COMMON },
    reopen: { flags: { ...COMMON, expect: "value" } },
    start: { flags: COMMON },
    adopt: { flags: { ...COMMON, from: "value" } },
    rank: { flags: { ...COMMON, above: "value", scope: "value" } },

    publish: { flags: COMMON },
    merge: { flags: COMMON },
    revert: { flags: COMMON },
    "decline-reason": { flags: { ...COMMON, reason: "value", note: "value", skip: "boolean" } },
  },
} as const satisfies CliFamily;

type Sub = keyof typeof CLI_FAMILY.sub;

export type WorkDeps = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  /** The control service; the CLI's direct one by default, opened only when needed. */
  readonly control?: () => ControlService;
  /** What `start` and `cancel` lend the run adapter; the CLI's own by default. */
  readonly home?: (harnessDir: string) => RunHome;
  /** Ports a test replaces for `publish`. */
  readonly workspace?: WorkspaceHomeDeps;
  readonly now?: () => number;
};

export type WorkOutput = { readonly lines: readonly string[]; readonly exitCode: number };

const USAGE = [
  "usage: crewhaus work list [--state proposed|open|closed|all] [--harness <h>] [--json]",
  "       crewhaus work show <wi> [--harness <h>] [--json]",
  "       crewhaus work add --title <title> [--goal-file <path>] [--kind <kind>] [--parent <wi>] [--priority 1-4] [--start]",
  "       crewhaus work edit <wi> --expect <rev> [--title <t>] [--goal-file <path>] [--kind <kind>] [--priority 1-4] [--note <text>]",
  "       crewhaus work accept|reopen <wi> --expect <rev> [--harness <h>]",
  "       crewhaus work cancel|start <wi> [--harness <h>]",
  `       crewhaus work decline <wi> --reason ${DECLINE_REASONS.join("|")} [--note <text>]`,
  "       crewhaus work decline-reason <wi> --reason <reason> [--note <text>] | --skip",
  "       crewhaus work rank <wi> --above <wi> --scope item|similar|all",
  "       crewhaus work adopt --from continuity-goal:<id> | github-issue:<owner>/<repo>#<n>",
  "       crewhaus work publish <wi> [--harness <h>] [--json]",
  "       crewhaus work merge|revert <wi> [--harness <h>] [--json]",
  "  A harness's work items. <h> is a harness id or its directory; without it, the current",
  `  directory. <kind> is one of ${WORK_KINDS.join(", ")}.`,
];

const KIND: Readonly<Record<Exclude<Sub, "list" | "show">, string>> = {
  add: "work.create",
  edit: "work.update",
  accept: "work.accept",
  decline: "work.decline",
  cancel: "work.cancel",
  reopen: "work.reopen",
  start: "work.start",
  adopt: "work.adopt",
  rank: "work.rank",
  publish: "work.publish",
  merge: "work.merge",
  revert: "work.revert",
  "decline-reason": "work.declineReason",
};

/** The most bytes `--goal-file` reads: a goal's own bound. */
export const WORK_GOAL_MAX_BYTES = 8192;

const NOFOLLOW: number = fsConstants.O_NOFOLLOW ?? 0;

/** A local user is a person: the CLI's caller for every work rule. */
const PERSON: WorkCaller = { role: "person" };

class WorkCmdError extends Error {
  constructor(
    message: string,
    readonly code: ErrorCode = "invalid",
  ) {
    super(message);
  }
}

const refusalExit = (code: ErrorCode): number => EXIT_FOR_ERROR[code] ?? 1;

function requireValue(verb: Sub, args: ReturnType<typeof parseArgs>, flag: string): string {
  const value = args.values.get(flag)?.[0];
  if (value === undefined || value === "")
    throw new WorkCmdError(`work ${verb}: --${flag} is required`);
  return value;
}

function itemIdOf(verb: Sub, args: ReturnType<typeof parseArgs>): string {
  const wi = args.positional[0];
  if (wi === undefined || !isId("wi", wi)) {
    throw new WorkCmdError(`work ${verb}: name a work item, wi_ and 26 characters`);
  }
  if (args.positional.length > 1) throw new WorkCmdError(`work ${verb}: unexpected argument`);
  return wi;
}

/** Read a goal file whole: a regular file, no link, at most a goal's bound. */
function readGoalFile(path: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | NOFOLLOW);
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw new WorkCmdError(`${path} is not a file`);
    if (stats.size > WORK_GOAL_MAX_BYTES) {
      throw new WorkCmdError(`${path} is larger than ${WORK_GOAL_MAX_BYTES} bytes`);
    }
    const text = readFileSync(fd, "utf8");
    if (text.trim() === "") throw new WorkCmdError(`${path} is empty`);
    return text;
  } catch (err) {
    if (err instanceof WorkCmdError) throw err;
    throw new WorkCmdError(`could not read ${path}: ${(err as Error).message}`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** What the harness's spec says about work items; nothing when it cannot be read. */
function specFactsOf(dir: string): WorkSpecFacts | undefined {
  for (const name of ["crewhaus.yaml", "crewhaus.yml"]) {
    try {
      return workSpecFacts(parseYaml(readFileSync(resolve(dir, name), "utf8")));
    } catch {
      // The next name, or nothing.
    }
  }
  return undefined;
}

function fieldsOf(
  verb: Sub,
  args: ReturnType<typeof parseArgs>,
  cwd: string,
): {
  title?: string;
  goal?: string;
  kind?: WorkKind;
  parent?: string;
  priority?: number;
} {
  const out: {
    title?: string;
    goal?: string;
    kind?: WorkKind;
    parent?: string;
    priority?: number;
  } = {};
  const title = args.values.get("title")?.[0];
  if (title !== undefined) out.title = title;
  const goalFile = args.values.get("goal-file")?.[0];
  if (goalFile !== undefined)
    out.goal = readGoalFile(isAbsolute(goalFile) ? goalFile : resolve(cwd, goalFile));
  const kind = args.values.get("kind")?.[0];
  if (kind !== undefined) {
    if (!(WORK_KINDS as readonly string[]).includes(kind)) {
      throw new WorkCmdError(`work ${verb}: --kind is one of ${WORK_KINDS.join(", ")}`);
    }
    out.kind = kind as WorkKind;
  }
  const parent = args.values.get("parent")?.[0];
  if (parent !== undefined) out.parent = parent;
  const priority = args.values.get("priority")?.[0];
  if (priority !== undefined) {
    if (!/^[1-4]$/.test(priority)) throw new WorkCmdError(`work ${verb}: --priority is 1 to 4`);
    out.priority = Number(priority);
  }
  return out;
}

export async function runWorkCommand(
  argv: readonly string[],
  deps: WorkDeps = {},
): Promise<WorkOutput> {
  const sub = argv[0];
  if (sub === undefined || sub === "--help" || sub === "-h") return { lines: USAGE, exitCode: 0 };
  if (!Object.hasOwn(CLI_FAMILY.sub, sub)) {
    throw new Error(
      `unknown work verb "${sub}" (expected: ${Object.keys(CLI_FAMILY.sub).join(" | ")})`,
    );
  }
  if (argv.includes("--help") || argv.includes("-h")) return { lines: USAGE, exitCode: 0 };
  const verb = sub as Sub;
  // Every line leaves through one pass: what a work item holds prints with its controls escaped.
  const json = argv.includes("--json");
  const done = (output: WorkOutput): WorkOutput => ({
    lines: exitLines(output.lines, json),
    exitCode: output.exitCode,
  });
  try {
    return done(await runVerb(verb, argv.slice(1), deps));
  } catch (err) {
    if (err instanceof WorkCmdError)
      return done({ lines: [err.message], exitCode: refusalExit(err.code) });
    throw err;
  }
}

function refusedOutput(verb: Sub, r: WorkCommandRefusal): WorkOutput {
  return {
    lines: [
      `work ${verb}: ${r.message}${r.current !== undefined ? ` (now: ${r.current})` : ""}`,
      ...(r.verb !== undefined && r.verb !== null ? [`  try: ${r.verb}`] : []),
    ],
    exitCode: refusalExit(r.code),
  };
}

/**
 * `work publish`: the change a run of the harness made and judged, as a pull request. It
 * acts on the code host, so its answer says what is known: opened, not published, or not
 * confirmed yet.
 */
async function publishVerb(
  wi: string,
  head: WorkHead,
  json: boolean,
  deps: WorkDeps,
  opts: DaemonCommandOptions,
): Promise<WorkOutput> {
  const hangarRoot = resolveHangarRoot(opts.env ?? process.env);
  const plan = workspaceCommands({
    hangarRoot,
    ...homeAddress(hangarRoot, opts.cwd),
    ...deps.workspace,
  }).publish(head, PERSON, wi);
  if (!plan.ok) return refusedOutput("publish", plan.refusal);
  const control = deps.control?.() ?? directControl(opts);
  const answer = await control.commands.submit(
    {
      kind: KIND.publish,
      target: workRefOf(head.harness, wi),
      ledger: { harness: head.harnessDir },
      via: "cli",
      body: {},
    },
    plan.effect,
  );
  if (!answer.ok) {
    return {
      lines: [`work publish: ${answer.refusal.message}`],
      exitCode: refusalExit(answer.refusal.code),
    };
  }
  const { receipt } = answer;
  const value = answer.replayed ? undefined : answer.value;
  const attempt = value?.attempt;
  const exitCode =
    receipt.state === "succeeded"
      ? 0
      : receipt.state === "unknown"
        ? EXIT_FOR_ERROR.unavailable
        : EXIT_FOR_ERROR.conflict;
  if (json) {
    return {
      lines: [
        jsonOut({
          receipt,
          ...(attempt !== undefined ? { attempt: attemptView(attempt) } : {}),
          ...(value?.problem !== undefined ? { problem: value.problem } : {}),
        }),
      ],
      exitCode,
    };
  }
  const first =
    receipt.state === "succeeded"
      ? `${wi} published${attempt?.pr !== undefined ? ` as pull request #${attempt.pr}` : ""}`
      : receipt.state === "unknown"
        ? "work publish: the code host did not confirm the pull request; it is looked up before anything is tried again"
        : `work publish: not published${value?.problem !== undefined ? `: ${value.problem}` : ""}`;
  return {
    lines: [first, `  see: crewhaus workspace show ${wi}`, `  receipt ${receipt.id}`],
    exitCode,
  };
}

/**
 * What an approved merge that the code host did not allow yet does from here: it goes by itself
 * until a time, and is a person's after that. The Work card says the same.
 *
 * First consumers: `work merge` and `workspace show`.
 */
export function approvedWords(mergesUntil: string, now: number): string {
  const until = new Date(mergesUntil);
  if (!(now < until.getTime())) {
    return "Approved, but not merged in time. Merge it again when its checks have passed.";
  }
  const at = until.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return `Approved. It merges by itself once the code host allows it, until ${at}, unless the harness is paused or disabled. To stop it, close the pull request or pause the harness.`;
}

/**
 * The first line `work merge|revert` prints for a receipt: what was merged or reverted, or
 * why not, in words. A revert pull request left open on the code host is named, so a
 * person can finish it. `mergesUntil` is there while the approval of a merge that waits for the
 * code host is kept.
 */
export function mergeOutcomeLine(
  verb: "merge" | "revert",
  wi: string,
  receipt: Pick<CommandReceipt, "state" | "effects" | "outcome">,
  more: {
    readonly mergesUntil?: string;
    readonly now?: number;
  } = {},
): string {
  const { mergesUntil, now = Date.now() } = more;
  const done = receipt.effects?.find((e) => e.kind === `work.${verb}` && e.status === "done");
  // A revert pull request left open on the code host is named, so a person can finish it.
  const opened = Number(
    receipt.effects?.find((e) => e.kind === "work.revert" && e.status === "failed")?.observed,
  );
  const code = receipt.outcome?.code;
  // What the effect that was not carried out says, else the outcome's own sentence.
  const note = receipt.effects?.find(
    (e) => e.kind === `work.${verb}` && e.status === "failed",
  )?.note;
  const why = note ?? receipt.outcome?.message;
  // A revert that was tried names itself among the effects; without one there was no merge to undo.
  const tried = receipt.effects?.some((e) => e.kind === "work.revert") === true;
  return receipt.state === "succeeded"
    ? verb === "merge"
      ? `${wi} merged${done?.observed !== undefined ? ` as ${done.observed.slice(0, 12)}` : ""}`
      : `${wi} reverted${done?.observed !== undefined ? ` (pull request #${done.observed})` : ""}`
    : receipt.state === "unknown" || receipt.state === "accepted" || receipt.state === "running"
      ? `work ${verb}: the code host has not confirmed it yet; it is looked up before anything is tried again`
      : verb === "revert" && Number.isSafeInteger(opened) && opened > 0
        ? `work revert: revert pull request #${opened} is open and not merged; once its checks pass, revert again or merge it on the code host`
        : code === "conflict"
          ? verb === "merge"
            ? "work merge: not merged: the pull request changed after this was asked; the new commit gets its own decision"
            : tried
              ? "work revert: not reverted: it can't be undone cleanly from here; a person finishes it on the code host"
              : "work revert: not reverted: the code host doesn't show this pull request merged into its base"
          : code === "precondition_failed" && verb === "merge"
            ? mergesUntil !== undefined
              ? `work merge: ${approvedWords(mergesUntil, now)}`
              : "work merge: not merged: the code host would not merge it; its branch rules or checks are not met. It needs a new decision"
            : code === "forbidden" && note === undefined
              ? `work ${verb}: not ${verb === "merge" ? "merged" : "reverted"}: you may not do this on this harness`
              : `work ${verb}: not ${verb === "merge" ? "merged" : "reverted"}${why !== undefined ? `: ${why}` : ""}`;
}

/** How `work merge` ends when the pull request's decision was not made. */
export const undecidedExit = (outcome: string): number =>
  EXIT_FOR_ERROR[outcome === "unavailable" ? "unavailable" : "forbidden"];

/**
 * `work merge`: a person's merge of a pull request the harness opened. It decides the
 * item's merge decision as this person, then merges at exactly the head that decision is
 * about: two receipts, and a rule that got there first wins. `work revert` opens and
 * merges the revert of a merged one. Both act on the code host and say what is known.
 */
async function mergeVerb(
  verb: "merge" | "revert",
  wi: string,
  head: WorkHead,
  json: boolean,
  deps: WorkDeps,
  opts: DaemonCommandOptions,
): Promise<WorkOutput> {
  const ref = workRefOf(head.harness, wi);
  if (mergeItemOf(head.harnessDir, ref) === undefined) {
    const why = noActiveBindings(head.harnessDir);
    if (why?.state === "not-active") {
      return { lines: [`work ${verb}: ${why.message}`], exitCode: refusalExit("unavailable") };
    }
    return {
      lines: [`work ${verb}: ${wi} has no pull request this harness opened`],
      exitCode: EXIT_FOR_ERROR.conflict,
    };
  }
  const control = deps.control?.() ?? directControl(opts);
  let target = ref;
  /** The decision a merge acts on. */
  let decided: ActionDecisionRow | undefined;
  if (verb === "merge") {
    const now = (deps.now ?? Date.now)();
    const read = readActionDecisions(head.harnessDir);
    const rows =
      read.state === "present"
        ? read.rows.filter((r) => r.kind === "merge" && r.subject.ref === ref)
        : [];
    const row =
      rows.filter((r) => actionDecisionState(r, now) === "pending").at(-1) ??
      rows.filter((r) => actionDecisionState(r, now) === "granted").at(-1);
    if (row === undefined) {
      return {
        lines: [
          "work merge: this pull request is not ready to merge from here yet: its merge decision is raised once its checks and acceptance pass",
        ],
        exitCode: EXIT_FOR_ERROR.conflict,
      };
    }
    if (actionDecisionState(row, now) === "pending") {
      const answered = await control.decisions.resolve({
        harnessDir: head.harnessDir,
        ref: row.id,
        choice: "grant",
        actor: { kind: "local", identity: currentLocalIdentity() },
        via: "cli",
      } as never);
      if (answered.outcome !== "decided" && answered.outcome !== "already-decided") {
        return {
          lines: [`work merge: ${answered.reason ?? `the merge decision is ${answered.outcome}`}`],
          exitCode: undecidedExit(answered.outcome),
        };
      }
    }
    target = `${head.harness}/decision/${row.id}`;
    decided = row;
  }
  const answer = await control.commands.submit({
    kind: KIND[verb],
    target,
    ledger: { harness: head.harnessDir },
    via: "cli",
    body: {},
  });
  if (!answer.ok) {
    return {
      lines: [`work ${verb}: ${answer.refusal.message}`],
      exitCode: refusalExit(answer.refusal.code),
    };
  }
  const { receipt } = answer;
  const exitCode =
    receipt.state === "succeeded"
      ? 0
      : receipt.state === "unknown"
        ? EXIT_FOR_ERROR.unavailable
        : EXIT_FOR_ERROR.conflict;
  if (json) return { lines: [JSON.stringify({ receipt }, null, 2)], exitCode };
  const now = (deps.now ?? Date.now)();
  const mergesUntil =
    decided !== undefined ? mergesUntilOf(head.harnessDir, decided.id, now) : undefined;
  const first = mergeOutcomeLine(verb, wi, receipt, {
    now,
    ...(mergesUntil !== undefined ? { mergesUntil } : {}),
  });
  return {
    lines: [
      escapeControls(first),
      `  see: crewhaus workspace show ${wi}`,
      `  receipt ${receipt.id}`,
    ],
    exitCode,
  };
}

async function runVerb(verb: Sub, rest: readonly string[], deps: WorkDeps): Promise<WorkOutput> {
  const label = `work ${verb}`;
  const args = parseArgs(label, rest, CLI_FAMILY.sub[verb].flags);
  const json = args.booleans.has("json");
  const opts: DaemonCommandOptions = {
    ...(deps.env !== undefined ? { env: deps.env } : {}),
    ...(deps.cwd !== undefined ? { cwd: deps.cwd } : {}),
  };
  const cwd = deps.cwd ?? process.cwd();
  const harness = resolveHarness(args.values.get("harness")?.[0], opts);
  const dir = harness.dir;
  const now = deps.now ?? Date.now;
  const spec = specFactsOf(dir);
  const weights = spec?.config?.ranking?.weights;

  if (verb === "list") {
    const state = args.values.get("state")?.[0];
    if (state !== undefined && !["proposed", "open", "closed", "all"].includes(state)) {
      throw new WorkCmdError("work list: --state is proposed, open, closed or all");
    }
    const store = openWorkStore(dir, { now });
    const fold = store.fold();
    if (!fold.ok) throw new WorkCmdError(`work list: ${fold.message}`, fold.code);
    const items = [...fold.items.values()].filter((item) =>
      state === undefined ? item.state !== "closed" : state === "all" || item.state === state,
    );
    const views = itemViews(store, items, viewContext(dir, fold, weights)).sort(
      (a, b) =>
        a.state.localeCompare(b.state) ||
        (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER),
    );
    if (json) {
      return {
        lines: [jsonOut({ items: views, anomalies: fold.anomalies })],
        exitCode: 0,
      };
    }
    if (views.length === 0) {
      return {
        lines: [
          spec?.tools === false
            ? "This harness doesn't keep a work list. Turn on the Work tools in its spec."
            : "Nothing to do yet. Add work with: crewhaus work add --title <title>",
        ],
        exitCode: 0,
      };
    }
    return {
      lines: [
        // Each field is escaped before it is padded, so the columns count what shows.
        ...views.map((v) =>
          [
            escapeControls(v.id),
            escapeControls(v.statusWord).padEnd(22),
            escapeControls(v.kind).padEnd(11),
            escapeControls(v.title),
          ].join("  "),
        ),
        ...(fold.anomalies > 0 ? [`(${fold.anomalies} log lines were not applied)`] : []),
      ],
      exitCode: 0,
    };
  }

  if (verb === "show") {
    const wi = itemIdOf(verb, args);
    const store = openWorkStore(dir, { now });
    const fold = store.fold();
    if (!fold.ok) throw new WorkCmdError(`work show: ${fold.message}`, fold.code);
    const item = fold.items.get(wi);
    if (item === undefined)
      throw new WorkCmdError(`work show: no work item ${wi} in ${dir}`, "not_found");
    const detail = itemDetail(store, item, fold, viewContext(dir, fold, weights), {
      content: true,
    });
    if (json) return { lines: [jsonOut(detail)], exitCode: 0 };
    const content = detail.content;
    return {
      lines: [
        `${escapeControls(item.id)}  ${escapeControls(detail.item.statusWord)}  ${escapeControls(detail.item.title)}`,
        `  kind ${escapeControls(item.kind)}${item.basis !== undefined ? ` · basis ${escapeControls(String(item.basis))}` : ""}${item.priority !== undefined ? ` · priority ${escapeControls(String(item.priority))}` : ""} · revision ${escapeControls(String(item.rev))}`,
        ...(content?.goal !== undefined
          ? ["  What's asked:", ...content.goal.split("\n").map((l) => `    ${l}`)]
          : []),
        ...(content?.acceptance !== undefined
          ? ["  Done when:", ...content.acceptance.map((c) => `    - ${escapeControls(c)}`)]
          : []),
        ...declineLines(wi, detail.declineReason),
        ...(item.runs.length > 0
          ? [`  Runs: ${item.runs.map((run) => escapeControls(run)).join(", ")}`]
          : []),
        "  History:",
        ...historyOf(item).map(
          (h) =>
            `    ${escapeControls(h.at)}  ${escapeControls(h.event)}  by ${escapeControls(h.by)}${h.via !== undefined ? ` (${escapeControls(h.via)})` : ""}`,
        ),
      ],
      exitCode: 0,
    };
  }

  // Every other verb is a receipted command.
  const id = harnessIdOf(dir, opts) ?? ensureIdentity(dir);
  const head: WorkHead = {
    harnessDir: dir,
    harness: id,
    target: harness.target,
    specName: harness.specName,
    ...(spec !== undefined ? { tools: spec.tools } : {}),
    now,
  };
  if (verb === "publish") return publishVerb(itemIdOf(verb, args), head, json, deps, opts);
  if (verb === "merge" || verb === "revert") {
    return mergeVerb(verb, itemIdOf(verb, args), head, json, deps, opts);
  }
  // An issue is read through the repository's binding, with the credential the harness's
  // own environment files name.
  const work = workCommands({
    githubIssue: (h, ref) =>
      issueSource(h.harnessDir, ref, {
        build: activeBindingsOrProblem(h.harnessDir),
        env: loadEnvChain(h.harnessDir).vars,
        hangarRoot: resolveHangarRoot(opts.env ?? process.env),
      }),
  });
  const home = (deps.home ?? cliRunHome(opts, deps.now))(dir);
  const control = (): ControlService => deps.control?.() ?? directControl(opts);
  let plan: WorkPlan;
  let target = `home/harness/${id}`;
  let body: Record<string, unknown> = {};
  switch (verb) {
    case "add": {
      const fields = fieldsOf(verb, args, cwd);
      const title = requireValue(verb, args, "title");
      body = { ...fields, title, kind: fields.kind ?? "request" };
      plan = work.create(head, PERSON, body as never);
      break;
    }
    case "edit": {
      const wi = itemIdOf(verb, args);
      target = workRefOf(id, wi);
      const expect = requireValue(verb, args, "expect");
      if (!/^[1-9][0-9]{0,8}$/.test(expect))
        throw new WorkCmdError("work edit: --expect is a revision number");
      const note = args.values.get("note")?.[0];
      body = {
        expect: Number(expect),
        ...fieldsOf(verb, args, cwd),
        ...(note !== undefined ? { note } : {}),
      };
      plan = work.update(head, PERSON, wi, body as never);
      break;
    }
    case "accept": {
      const wi = itemIdOf(verb, args);
      target = workRefOf(id, wi);
      const expect = requireValue(verb, args, "expect");
      if (!/^[1-9][0-9]{0,8}$/.test(expect))
        throw new WorkCmdError("work accept: --expect is a revision number");
      body = { expect: Number(expect) };
      plan = work.accept(head, PERSON, wi, body as never);
      break;
    }
    case "reopen": {
      const wi = itemIdOf(verb, args);
      target = workRefOf(id, wi);
      const expect = requireValue(verb, args, "expect");
      if (!/^[1-9][0-9]{0,8}$/.test(expect))
        throw new WorkCmdError("work reopen: --expect is a revision number");
      body = { expect: Number(expect) };
      plan = work.reopen(head, PERSON, wi, body as never);
      break;
    }
    case "decline": {
      const wi = itemIdOf(verb, args);
      target = workRefOf(id, wi);
      const reason = requireValue(verb, args, "reason");
      if (!(DECLINE_REASONS as readonly string[]).includes(reason)) {
        throw new WorkCmdError(`work decline: --reason is one of ${DECLINE_REASONS.join(", ")}`);
      }
      const note = args.values.get("note")?.[0];
      body = { reason: reason as DeclineReason, ...(note !== undefined ? { note } : {}) };
      plan = work.decline(head, PERSON, wi, body as never);
      break;
    }
    case "decline-reason": {
      const wi = itemIdOf(verb, args);
      target = workRefOf(id, wi);
      const skip = args.booleans.has("skip");
      if (skip && (args.values.has("reason") || args.values.has("note"))) {
        throw new WorkCmdError("work decline-reason: --skip takes no --reason and no --note");
      }
      const reason = skip ? DECLINE_REASON_SKIPPED : requireValue(verb, args, "reason");
      if (!skip && !(DECLINE_REASONS as readonly string[]).includes(reason)) {
        throw new WorkCmdError(
          `work decline-reason: --reason is one of ${DECLINE_REASONS.join(", ")}`,
        );
      }
      const note = args.values.get("note")?.[0];
      body = { reason, ...(note !== undefined ? { note } : {}) };
      plan = work.declineReason(head, PERSON, wi, body as never);
      break;
    }
    case "cancel": {
      const wi = itemIdOf(verb, args);
      target = workRefOf(id, wi);
      plan = await work.cancel(head, PERSON, wi, home);
      break;
    }
    case "start": {
      const wi = itemIdOf(verb, args);
      target = workRefOf(id, wi);
      plan = await work.start(head, PERSON, wi, home, mintRunId());
      break;
    }
    case "rank": {
      const wi = itemIdOf(verb, args);
      target = workRefOf(id, wi);
      const above = requireValue(verb, args, "above");
      const scope = requireValue(verb, args, "scope");
      if (!isId("wi", above)) throw new WorkCmdError("work rank: --above names a work item, wi_…");
      if (!(CORRECTION_SCOPES as readonly string[]).includes(scope)) {
        throw new WorkCmdError("work rank: --scope is item, similar or all");
      }
      body = { below: above, scope };
      plan = work.rank(head, PERSON, wi, body as never);
      break;
    }
    case "adopt": {
      if (args.positional.length > 0) throw new WorkCmdError("work adopt: unexpected argument");
      const from = requireValue(verb, args, "from");
      if (from.startsWith("thredz-task:")) {
        return {
          lines: [`work adopt: ${THREDZ_ADOPTION_NEEDS_HOME}`, "  try: crewhaus hangar serve"],
          exitCode: refusalExit("unsupported"),
        };
      }
      body = { source: from };
      plan = work.adopt(head, PERSON, from);
      break;
    }
  }
  if (!plan.ok) return refusedOutput(verb, plan.refusal);
  const answer = await control().commands.submit(
    { kind: KIND[verb], target, ledger: { harness: dir }, via: "cli", body },
    plan.effect,
  );
  if (!answer.ok) {
    return {
      lines: [`work ${verb}: ${answer.refusal.message}`],
      exitCode: refusalExit(answer.refusal.code),
    };
  }
  const value = answer.replayed ? undefined : answer.value;
  const receipt = answer.receipt;
  if (json) {
    return {
      lines: [
        jsonOut({
          receipt,
          ...(value?.item !== undefined
            ? { item: { id: value.item.id, state: value.item.state, rev: value.item.rev } }
            : {}),
          ...(value?.run !== undefined ? { run: value.run } : {}),
          ...(value !== undefined && value.warnings.length > 0 ? { warnings: value.warnings } : {}),
        }),
      ],
      exitCode: receipt.state === "succeeded" ? 0 : EXIT_FOR_ERROR.conflict,
    };
  }
  if (receipt.state !== "succeeded") {
    return {
      lines: [
        `work ${verb}: not done${value?.problem !== undefined ? `: ${value.problem}` : ""}`,
        `  receipt ${receipt.id}`,
      ],
      exitCode: receipt.state === "rejected" ? EXIT_FOR_ERROR.conflict : EXIT_FOR_ERROR.unavailable,
    };
  }
  const item = value?.item;
  const lines = [
    `${item !== undefined ? `${item.id} ${item.state}` : "Done"}${value?.run !== undefined ? `, run ${value.run} started` : ""}`,
    ...(value?.warnings ?? []).map((w) => `  note: ${w}`),
    `  receipt ${receipt.id}`,
  ];
  if (verb === "add" && args.booleans.has("start") && item !== undefined) {
    const started = await runVerb("start", [item.id, "--harness", dir], deps);
    return { lines: [...lines, ...started.lines], exitCode: started.exitCode };
  }
  return { lines, exitCode: 0 };
}

/** The one question a declined pull request asks, or the answer a person gave it. */
function declineLines(wi: string, asked: WorkDeclineReasonView | null): string[] {
  if (asked === null || asked.state === "skipped") return [];
  return asked.state === "ask"
    ? [`  Why was this declined? Optional: crewhaus work decline-reason ${wi} --reason <reason>`]
    : [`  Declined because: ${escapeControls(asked.reason ?? "")}`];
}

function ensureIdentity(harnessDir: string): string {
  const made = ensureHarnessIdentity(harnessDir);
  if (!made.ok) {
    throw new WorkCmdError(
      `this harness has no id, and one could not be written: ${made.reason}`,
      "unavailable",
    );
  }
  return made.id;
}
