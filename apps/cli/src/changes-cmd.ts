/**
 * `crewhaus changes`: change records for this harness's spec, graders and cases.
 *
 *   list      every change and what it waits on (a read: nothing is written)
 *   show      one change: what it touches, its check, its decision and the next command
 *   propose   file a change from a proposed file, or from an optimize run
 *   check     run its check (says how many model calls and held-out reads first)
 *   adopt     apply a change whose decision was granted
 *   decline   decline a checked change
 *   withdraw  withdraw a change nobody has decided on
 *   rollback  apply an adopted change's inverse
 *
 * Every writing sub-verb runs under a `quality.changes.*` command receipt in the
 * harness's own ledger and takes the harness's mutating lease; a refusal exits with the
 * core's exit band. Deciding is `crewhaus approvals grant|deny <dec_>`. Inside a command
 * Home runs as a job, a live check, an adoption and a rollback act only at the class Home
 * decided at the job's start for the person who asked, as the mutating lease Home holds for
 * that job records it, and only while Home holds it; never as the local user the command
 * runs as. In a terminal, an adoption and a rollback are refused before anything is written
 * when the local user may not decide at the class they need: for a rollback, the class of
 * what undoing the change writes. Factored out of the entry file `index.ts`; side-effect-free on import, each verb
 * returns lines and an exit code, and bad arguments throw plain `Error`s that `index.ts`
 * routes through `die()`.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  CHANGE_SOURCES,
  type ChangeReason,
  type ChangeSource,
  EXIT_FOR_ERROR,
  EXIT_FOR_REJECTED_RECEIPT,
  PERSON_CHANGE_REASONS,
  isId,
  memberMayDecide,
} from "@crewhaus/control-contract";
import {
  readApproverProjection,
  readChangeAdoptions,
  readDeployments,
} from "@crewhaus/control-records";
import {
  type ControlService,
  currentLocalIdentity,
  homeOwnership,
  outcomeOf,
  readHomeRecords,
} from "@crewhaus/control-service";
import { parseRegistryRef } from "@crewhaus/dataset-ops/datasets";
import { createFileBackedRegistry, latestVersion } from "@crewhaus/dataset-registry";
import { resolveHangarRoot } from "@crewhaus/harness-registry";
import {
  HOME_JOB_COMMAND_ENV,
  HOME_JOB_DECIDER_ENV,
  HOME_JOB_ENV,
  QUALITY_CHANGE_JOB_KIND,
} from "@crewhaus/harness-supervisor/job-kinds";
import {
  type CheckPlan,
  adoptChange,
  checkChange,
  createChange,
  declineChange,
  deploymentViewOf,
  effectiveChangeState,
  listLegacyProposals,
  mintChangeId,
  nextCommandsOf,
  observeChanges,
  observeInputs,
  planCheck,
  readChange,
  readChangeContent,
  readChanges,
  reconcileBaselineMoves,
  requiredClassFor,
  rollbackChange,
  rollbackClassOf,
  watchSignals,
  withdrawChange,
} from "@crewhaus/quality-service";
import { parseSpec } from "@crewhaus/spec";
import { AGENT_TOOL_ENV } from "./approvals-cmd";
import { holdCliMutatingLease, holdsCliMutatingLease, homeLeaseOf } from "./mutating-lease";
import { OPTIMIZE_RUN_ID, readOptimizeCandidate } from "./optimize-proposal";
import { exitLines, jsonOut } from "./printable";
import { localStoredActor, qualityControl, withQualityReceipt } from "./quality-receipts";
import { currentCheckInstrument, hasExternalWriteTools, qualityRunners } from "./quality-runners";
import type { CliFamily } from "./verbs";

export type ChangesCommandResult = { readonly lines: readonly string[]; readonly exitCode: number };

export type ChangesCommandOptions = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly now?: () => number;
  /** The control service; tests inject one. */
  readonly control?: ControlService;
  /** Register a spec-registry version of a written spec (the CLI's `autoRegisterSpec`). */
  readonly register?: (yamlText: string) => Promise<{ version: string } | undefined>;
};

/**
 * The `changes` family in the CLI's verb inventory (`verbs.ts`): each sub-verb and the
 * flags its parser takes.
 */
export const CLI_FAMILY = {
  verb: "changes",
  since: "0.9.0",
  sub: {
    list: { flags: { json: "boolean" } },
    show: { flags: { json: "boolean" } },
    propose: {
      flags: {
        from: "value",
        source: "value",
        kind: "value",
        dataset: "value",
        graders: "value",
        spec: "value",
        "dry-run": "boolean",
        json: "boolean",
      },
    },
    check: { flags: { live: "boolean", yes: "boolean", json: "boolean" } },
    adopt: {
      flags: {
        expect: "value",
        "without-holdout": "boolean",
        "watch-hours": "value",
        json: "boolean",
      },
    },
    decline: { flags: { reason: "value" } },
    withdraw: { flags: { reason: "value" } },
    rollback: { flags: { expect: "value", json: "boolean" } },
  },
} as const satisfies CliFamily;

const USAGE: readonly string[] = [
  "usage:",
  "  crewhaus changes list [--json]                 every change, and what it waits on",
  "  crewhaus changes show <chg> [--json]           one change: its check, decision and next step",
  "  crewhaus changes propose --from <proposed.yaml|opt_…> [--source <s>] [--kind spec|graders|dataset]",
  "       [--dataset <d>] [--graders <g>] [--spec <s>] [--dry-run]",
  "                                                 file a change; nothing is written to the spec",
  "  crewhaus changes check <chg> [--live] [--yes]  check it against the eval history (and the",
  "                                                 holdout); says what it spends, then stops without --yes",
  "  crewhaus changes adopt <chg> --expect <rev> [--without-holdout] [--watch-hours <n>]",
  "                                                 apply a change whose decision was granted",
  "  crewhaus changes decline <chg> --reason not-worth-it|wrong-direction|needs-owner|other",
  "  crewhaus changes withdraw <chg> [--reason <code>]",
  "  crewhaus changes rollback <chg> --expect <rev> apply an adopted change's inverse",
  "",
  "  Deciding is `crewhaus approvals grant|deny <dec_…>`. Adopting never activates:",
  "  `crewhaus deploy activate` does.",
];

// ---------------------------------------------------------------------------
// argument parsing
// ---------------------------------------------------------------------------

type FlagKind = "value" | "boolean";

type Args = {
  readonly positional: readonly string[];
  readonly values: ReadonlyMap<string, string>;
  readonly booleans: ReadonlySet<string>;
};

function parseArgs(
  verb: string,
  argv: readonly string[],
  spec: Readonly<Record<string, FlagKind>>,
): Args {
  const positional: string[] = [];
  const values = new Map<string, string>();
  const booleans = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const kind = spec[name];
    if (kind === undefined) {
      const known = Object.keys(spec).map((key) => `--${key}`);
      throw new Error(`changes ${verb}: unknown flag "${arg}" (expected: ${known.join(", ")})`);
    }
    if (kind === "boolean") {
      booleans.add(name);
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`changes ${verb}: ${arg} needs a value`);
    if (values.has(name)) throw new Error(`changes ${verb}: ${arg} can be given once`);
    values.set(name, value);
    i++;
  }
  return { positional, values, booleans };
}

/** The one `<chg>` a verb acts on. */
function changeId(verb: string, args: Args): string {
  if (args.positional.length !== 1) {
    throw new Error(`changes ${verb}: name one change (chg_…)`);
  }
  const chg = args.positional[0] as string;
  if (!isId("chg", chg)) throw new Error(`changes ${verb}: "${chg}" is not a change id (chg_…)`);
  return chg;
}

function requireValue(verb: string, args: Args, name: string): string {
  const value = args.values.get(name);
  if (value === undefined) throw new Error(`changes ${verb}: --${name} is required`);
  return value;
}

// ---------------------------------------------------------------------------
// session
// ---------------------------------------------------------------------------

type Session = {
  readonly harnessDir: string;
  readonly now: () => number;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly control: ControlService;
  readonly register?: (yamlText: string) => Promise<{ version: string } | undefined>;
};

function sessionOf(options: ChangesCommandOptions): Session {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => Date.now());
  return {
    harnessDir: resolve(options.cwd ?? process.cwd()),
    now,
    env,
    control: options.control ?? qualityControl({ env, now }),
    ...(options.register !== undefined ? { register: options.register } : {}),
  };
}

/**
 * Inside a command Home runs as a job, the class Home decided at the job's start for the
 * person who asked, `owner` or `maintainer`, read from the lease Home holds for that job now
 * ({@link homeLeaseOf}): one taken for a job on a change, for the receipt this command
 * carries out (`CREWHAUS_HOME_JOB_COMMAND`), that records the class this command is told
 * (`CREWHAUS_HOME_JOB_DECIDER`). For anything else it is `none`. `undefined` outside a Home
 * job. The lease is read at each call.
 *
 * A guardrail, not a boundary: code that can write the harness's control directory can
 * write a lease too.
 */
function homeJobClass(session: Session): "owner" | "maintainer" | "none" | undefined {
  const job = session.env[HOME_JOB_ENV];
  if (job === undefined || job === "") return undefined;
  const decided = session.env[HOME_JOB_DECIDER_ENV];
  if (decided !== "owner" && decided !== "maintainer") return "none";
  const lease = homeLeaseOf(session.harnessDir, session.env);
  const forThis =
    lease?.kind === QUALITY_CHANGE_JOB_KIND &&
    lease.cmd !== undefined &&
    lease.cmd === session.env[HOME_JOB_COMMAND_ENV];
  return forThis && lease.decider === decided ? decided : "none";
}

/**
 * Whether the local user may decide at `requiredClass` here, now. Inside a Home job, only
 * the class Home decided counts, under the lease Home holds for that job
 * ({@link homeJobClass}; `owner` holds both classes): no list and no local identity is read
 * there, also when the class does not count. In a terminal, the list of who may approve
 * decides. With no list, a maintainer's class is anyone's here, and the owner's is Home's
 * owner's, as Home's own records say.
 */
function localMayDecide(session: Session, requiredClass: "maintainer" | "owner"): boolean {
  const decided = homeJobClass(session);
  if (decided !== undefined) {
    return decided === "owner" || (decided === "maintainer" && requiredClass === "maintainer");
  }
  const read = readApproverProjection(session.harnessDir);
  if (read.state === "absent" && requiredClass !== "owner") return true;
  if (read.state === "unreadable") return false;
  const who = session.control.decisions.principalOf(
    { kind: "local", identity: currentLocalIdentity() },
    session.harnessDir,
  );
  if (who.service === true) return false;
  if (read.state === "absent") {
    const records = readHomeRecords(resolveHangarRoot(session.env));
    return homeOwnership(records, who.principal) === "owner";
  }
  if (who.principal === undefined) return false;
  return memberMayDecide(read.projection, who.principal, requiredClass, session.now());
}

/** What a person decides, refused when an agent's tool started the command. */
function agentToolRefusal(session: Session, what: string): ChangesCommandResult | undefined {
  const marker = session.env[AGENT_TOOL_ENV];
  if (marker === undefined || marker === "") return undefined;
  return {
    lines: [`This command was started by an agent's tool; a person ${what}.`],
    exitCode: EXIT_FOR_ERROR.forbidden,
  };
}

/**
 * Inside a Home job, an act at a class Home did not decide for the person who asked is
 * refused before the lease, the receipt or any write. Outside a Home job: nothing here.
 */
function homeJobRefusal(
  session: Session,
  requiredClass: "maintainer" | "owner",
  what: string,
): ChangesCommandResult | undefined {
  if (homeJobClass(session) === undefined) return undefined;
  if (localMayDecide(session, requiredClass)) return undefined;
  const who = requiredClass === "owner" ? "the owner" : "a maintainer or the owner";
  return {
    lines: [
      `This command was run by Home for someone it did not decide is ${who} of this harness; ${who} ${what}.`,
    ],
    exitCode: EXIT_FOR_ERROR.forbidden,
  };
}

/**
 * An adoption or a rollback at a class the person may not decide at, refused before the
 * lease, the receipt or any write: in a Home job as {@link homeJobRefusal} says it, in a
 * terminal with the sentence the act itself has for it.
 */
function classRefusal(
  session: Session,
  requiredClass: "maintainer" | "owner",
  words: { readonly inHome: string; readonly act: string },
): ChangesCommandResult | undefined {
  const inHome = homeJobRefusal(session, requiredClass, words.inHome);
  if (inHome !== undefined || localMayDecide(session, requiredClass)) return inHome;
  const who = requiredClass === "owner" ? "the harness's owner" : "a maintainer or the owner";
  return { lines: [`${words.act} needs ${who}`], exitCode: EXIT_FOR_ERROR.forbidden };
}

/** The class adopting this change needs: its own, or a maintainer's when it is unknown here. */
function classOfChange(session: Session, chg: string): "maintainer" | "owner" {
  const row = readChange(session.harnessDir, chg);
  return row !== undefined ? requiredClassFor(row.touches) : "maintainer";
}

/**
 * The SLO mitigation records the run path's SLO sink wrote since a time: quality-service's
 * own reader, which Home's writers read with too.
 */
export { sloAuditSince } from "@crewhaus/quality-service";

/**
 * A writer's courtesy pass: record what the other records already say. Its inputs are
 * quality-service's `observeInputs`, as Home's writers and its sweep read them: each
 * watched change's base run, its lineage's newest run and the SLO audit since the oldest
 * watched change was activated. A `checking` change is taken for an interrupted check
 * when this process holds the harness's mutating lease (a check holds it for as long as
 * it runs).
 */
async function observe(session: Session): Promise<void> {
  try {
    const inputs = await observeInputs(session.harnessDir);
    await observeChanges({
      harnessDir: session.harnessDir,
      now: session.now,
      baseOf: inputs.baseOf,
      undecided: inputs.undecided,
      runsOf: inputs.runsOf,
      audit: inputs.audit,
      interruptedCheck: () => holdsCliMutatingLease(session.harnessDir, session.env),
    });
    // The baseline moves an agent's tool recorded get their receipts.
    await reconcileBaselineMoves(
      session.harnessDir,
      (request, effect) => session.control.commands.submit(request, effect),
      { now: session.now },
    );
  } catch {
    // Observation never stops the verb a person asked for.
  }
}

const done = (lines: readonly string[]): ChangesCommandResult => ({ lines, exitCode: 0 });

// ---------------------------------------------------------------------------
// reads
// ---------------------------------------------------------------------------

async function effectiveRows(session: Session) {
  const read = readChanges(session.harnessDir);
  if (read.state !== "present") return { read, effective: [] };
  // What the watch says now, before a writer records it: read, never written.
  const inputs = await observeInputs(session.harnessDir, { audit: false });
  const deployments = readDeployments(session.harnessDir);
  const views =
    deployments.state === "present"
      ? deployments.records.flatMap((r) => {
          const v = deploymentViewOf(r);
          return v === undefined ? [] : [v];
        })
      : [];
  const decisions = readChangeAdoptions(session.harnessDir);
  const effective = effectiveChangeState(
    read.rows,
    views,
    decisions.state === "present" ? decisions.rows : [],
    session.now(),
    watchSignals(read.rows, inputs, session.now()),
  );
  return { read, effective };
}

async function listVerb(session: Session, argv: readonly string[]): Promise<ChangesCommandResult> {
  const args = parseArgs("list", argv, CLI_FAMILY.sub.list.flags);
  if (args.positional.length > 0) throw new Error("changes list: takes no arguments");
  const { read, effective } = await effectiveRows(session);
  const legacy = listLegacyProposals(session.harnessDir);
  if (read.state === "unreadable") {
    return { lines: [`the change records can't be read: ${read.reason}`], exitCode: 1 };
  }
  const rows = read.state === "present" ? read.rows : [];
  if (args.booleans.has("json")) {
    return done([
      jsonOut({
        changes: rows.map((row) => ({
          ...row,
          effective: effective.find((e) => e.chg === row.id),
        })),
        legacy,
        anomalies: read.state === "present" ? read.anomalies : [],
      }),
    ]);
  }
  if (rows.length === 0 && legacy.length === 0) {
    return done([
      "No changes yet. File one with `crewhaus changes propose --from <proposed.yaml>`, or run `crewhaus optimize --propose`.",
    ]);
  }
  const lines = [`changes in ${session.harnessDir} (newest first):`];
  for (const row of [...rows].reverse()) {
    const e = effective.find((x) => x.chg === row.id);
    lines.push(
      `  ${row.id}  ${(e?.display ?? row.state).padEnd(24)}  ${row.kind.padEnd(7)}  ${row.source}  ${row.at}`,
    );
  }
  for (const name of legacy) lines.push(`  ${name}  legacy proposal (no lifecycle)`);
  if (read.state === "present")
    for (const anomaly of read.anomalies) lines.push(`  note: ${anomaly}`);
  return done(lines);
}

async function showVerb(session: Session, argv: readonly string[]): Promise<ChangesCommandResult> {
  const args = parseArgs("show", argv, CLI_FAMILY.sub.show.flags);
  const chg = changeId("show", args);
  const { effective } = await effectiveRows(session);
  const row = readChange(session.harnessDir, chg);
  if (row === undefined) return { lines: [`no change ${chg} here`], exitCode: 1 };
  const e = effective.find((x) => x.chg === chg);
  let patch: { diff?: Array<{ kind: string; path: string }>; dataset?: string } = {};
  try {
    patch = JSON.parse(readChangeContent(session.harnessDir, chg, "patch.json") ?? "{}");
  } catch {
    patch = {};
  }
  const next = nextCommandsOf(row, e?.decision);
  if (args.booleans.has("json")) {
    return done([jsonOut({ change: row, effective: e, patch, next })]);
  }
  const lines = [
    `${row.id}  ${e?.display ?? row.state}`,
    `  kind ${row.kind} · source ${row.source} · proposed against ${row.base.revision}`,
    `  touches: ${row.touches.surfaces.join(", ") || "nothing named"}${row.touches.protected ? " · a protected bar" : ""}${row.touches.intent ? " · the intent" : ""}${row.touches.security ? " · a security surface" : ""}`,
  ];
  for (const d of patch.diff ?? []) lines.push(`    ${d.kind} ${d.path}`);
  if (row.verdict !== undefined) {
    lines.push(
      `  check: ${row.verdict.comparison} · holdout ${row.verdict.holdout} · ${row.verdict.regressions} regression(s), ${row.verdict.recoveries} recovery(ies)`,
    );
  }
  if (row.evidenceRef !== undefined) lines.push(`  evidence: ${row.evidenceRef}`);
  if (row.decision !== undefined) {
    lines.push(
      `  decision ${row.decision} (${e?.decision ?? "unknown"}), needs a ${row.requiredClass ?? "maintainer"}`,
    );
  }
  if (row.adoption !== undefined) lines.push(`  adopted: the spec is at ${row.adoption.revision}`);
  if (e?.regressedRun !== undefined) {
    lines.push(`  regressed: run ${e.regressedRun} is worse than the change's base`);
  }
  if (next.length > 0) {
    lines.push("  next:");
    for (const command of next) lines.push(`    ${command}`);
  }
  return done(lines);
}

// ---------------------------------------------------------------------------
// writes
// ---------------------------------------------------------------------------

/** The settle of a receipted change verb, from its answer. */
function settleOf(ok: boolean, code?: string) {
  return ok
    ? { state: "succeeded" as const }
    : {
        state: "rejected" as const,
        outcome: outcomeOf(
          code === "unavailable"
            ? "unavailable"
            : code === "not-authorized"
              ? "forbidden"
              : "invalid",
        ),
      };
}

/** How a receipted change verb ended; `exitCode` when it is not a rejected receipt's own. */
type ChangeDone = { ok: boolean; lines: string[]; exitCode?: number };

/** The exit of an act refused because its class no longer counted when it was asked again. */
const refusedExit = (code: string): { exitCode?: number } =>
  code === "not-authorized" ? { exitCode: EXIT_FOR_ERROR.forbidden } : {};

function receiptLines(
  answer: Awaited<ReturnType<typeof withQualityReceipt<ChangeDone>>>,
): ChangesCommandResult {
  if (!answer.ok) return { lines: [`not done — ${answer.reason}`], exitCode: answer.exitCode };
  const value = answer.value;
  if (value === undefined) {
    return { lines: [`${answer.receipt.id} already ran`], exitCode: 0 };
  }
  return value.ok
    ? { lines: [...value.lines, `Done (${answer.receipt.id})`], exitCode: 0 }
    : {
        lines: [...value.lines, `Not done (${answer.receipt.id})`],
        exitCode: value.exitCode ?? EXIT_FOR_REJECTED_RECEIPT,
      };
}

function readFrom(session: Session, from: string, specRel: string): string {
  // An optimize run: its patches applied to the spec as it is now.
  if (OPTIMIZE_RUN_ID.test(from)) return readOptimizeCandidate(session.harnessDir, from, specRel);
  const path = resolve(session.harnessDir, from);
  if (!existsSync(path)) throw new Error(`changes propose: no file at ${path}`);
  return readFileSync(path, "utf8");
}

async function proposeVerb(
  session: Session,
  argv: readonly string[],
): Promise<ChangesCommandResult> {
  const args = parseArgs("propose", argv, CLI_FAMILY.sub.propose.flags);
  if (args.positional.length > 0)
    throw new Error("changes propose: pass the file as --from <file>");
  const from = requireValue("propose", args, "from");
  const kind = args.values.get("kind") ?? "spec";
  if (kind !== "spec" && kind !== "graders" && kind !== "dataset") {
    throw new Error(`changes propose: --kind is spec, graders or dataset (got "${kind}")`);
  }
  if (OPTIMIZE_RUN_ID.test(from) && kind !== "spec")
    throw new Error("changes propose: an optimize run proposes a spec change (--kind spec)");
  const source = (args.values.get("source") ?? "manual") as ChangeSource;
  if (!(CHANGE_SOURCES as readonly string[]).includes(source)) {
    throw new Error(`changes propose: --source is one of ${CHANGE_SOURCES.join(", ")}`);
  }
  const spec = args.values.get("spec") ?? "crewhaus.yaml";
  const graders = args.values.get("graders") ?? join("eval", "graders.yaml");
  const dataset = args.values.get("dataset") ?? join("eval", "dataset.jsonl");
  const candidateText = readFrom(session, from, spec);
  let baseText: string;
  if (kind === "dataset") {
    const ref = parseRegistryRef(dataset);
    if (ref === undefined)
      throw new Error(
        "changes propose: a dataset change adds cases to a registry dataset (--dataset registry:<name>)",
      );
    const registry = createFileBackedRegistry({
      rootDir: join(session.harnessDir, ".crewhaus", "datasets"),
    });
    const version = await latestVersion(registry, ref.name);
    if (version === undefined)
      throw new Error(`changes propose: dataset ${ref.name} has no versions`);
    baseText = JSON.stringify({ dataset: `${ref.name}@${version}` });
  } else {
    const target = join(session.harnessDir, kind === "spec" ? spec : graders);
    if (!existsSync(target)) throw new Error(`changes propose: no ${kind} file at ${target}`);
    baseText = readFileSync(target, "utf8");
  }
  if (baseText === candidateText) {
    return {
      lines: [
        "changes propose: the proposed file is the same as the current one — nothing to propose",
      ],
      exitCode: 1,
    };
  }
  const chg = mintChangeId(session.now());
  if (args.booleans.has("dry-run")) {
    return done([`would file ${chg} (${kind}, source ${source}); nothing was written`]);
  }
  await holdCliMutatingLease(session.harnessDir, "changes propose", { env: session.env });
  await observe(session);
  const actor = await localStoredActor(session.harnessDir, session.control);
  const answer = await withQualityReceipt<ChangeDone>(
    {
      harnessDir: session.harnessDir,
      kind: "quality.changes.create",
      target: { kind: "change", id: chg },
      body: { kind, source },
      control: session.control,
      env: session.env,
    },
    async (receipt) => {
      const created = await createChange({
        harnessDir: session.harnessDir,
        chg,
        kind,
        source,
        spec,
        graders,
        dataset,
        baseText,
        candidateText,
        actor,
        cmd: receipt.id,
        via: "cli",
        now: session.now,
      });
      const value = created.ok
        ? { ok: true, lines: [`proposed ${chg} — check it with \`crewhaus changes check ${chg}\``] }
        : { ok: false, lines: [`not proposed: ${created.reason}`] };
      return { settle: settleOf(created.ok), value };
    },
  );
  return receiptLines(answer);
}

function planLines(chg: string, plan: CheckPlan): string[] {
  const lines = [`checking ${chg} (${plan.kind}) will:`];
  if (plan.agentRuns > 0) {
    lines.push(
      `  run ${plan.agentRuns} eval(s) over ${plan.cases} case(s) — about ${plan.agentRuns * plan.cases} model conversation(s), plus judge calls`,
    );
  } else {
    lines.push(
      `  regrade recorded answers to ${plan.cases} case(s) — no agent calls; judges may be called`,
    );
  }
  lines.push(
    plan.holdoutUses > 0
      ? `  read the holdout (${plan.holdoutCases} case(s)) ${plan.holdoutUses} time(s); each read is counted`
      : "  read no held-out case",
  );
  lines.push(`  isolation: ${plan.isolation}`);
  if (plan.holdoutIsolation !== undefined) {
    lines.push(`  holdout isolation: ${plan.holdoutIsolation}`);
  }
  return lines;
}

async function checkVerb(session: Session, argv: readonly string[]): Promise<ChangesCommandResult> {
  const args = parseArgs("check", argv, CLI_FAMILY.sub.check.flags);
  const chg = changeId("check", args);
  const live = args.booleans.has("live");
  if (live) {
    const refused =
      agentToolRefusal(session, "confirms a live check") ??
      homeJobRefusal(session, "maintainer", "confirms a live check");
    if (refused !== undefined) return refused;
  }
  const row = readChange(session.harnessDir, chg);
  if (row === undefined) return { lines: [`no change ${chg} here`], exitCode: 1 };
  if (live && !localMayDecide(session, "maintainer")) {
    return {
      lines: ["a live check needs a maintainer or the owner of this harness"],
      exitCode: EXIT_FOR_ERROR.forbidden,
    };
  }
  const patchTargets = (() => {
    try {
      return JSON.parse(readChangeContent(session.harnessDir, chg, "patch.json") ?? "{}") as {
        graders?: unknown;
        spec?: unknown;
      };
    } catch {
      return {};
    }
  })();
  const gradersRel =
    typeof patchTargets.graders === "string" ? patchTargets.graders : join("eval", "graders.yaml");
  const specRel = typeof patchTargets.spec === "string" ? patchTargets.spec : "crewhaus.yaml";
  const gradersYaml = (() => {
    try {
      return readFileSync(join(session.harnessDir, gradersRel), "utf8");
    } catch {
      return "graders: []\n";
    }
  })();
  const writes = new Map<string, boolean>();
  for (const name of ["base.yaml", "proposed.yaml"] as const) {
    const text = readChangeContent(session.harnessDir, chg, name);
    if (text === undefined || row.kind !== "spec") continue;
    try {
      writes.set(text, await hasExternalWriteTools(text));
    } catch {
      writes.set(text, true);
    }
  }
  let specName: string | undefined;
  try {
    const base = readChangeContent(session.harnessDir, chg, "base.yaml");
    const specText =
      row.kind === "spec" && base !== undefined
        ? base
        : readFileSync(join(session.harnessDir, "crewhaus.yaml"), "utf8");
    specName = parseSpec(specText).name;
  } catch {
    specName = undefined;
  }
  const runners = qualityRunners({
    harnessDir: session.harnessDir,
    spec: specRel,
    gradersYaml,
    externalWrites: writes,
    ...(specName !== undefined ? { specName } : {}),
  });
  const actor = await localStoredActor(session.harnessDir, session.control);
  const options = {
    harnessDir: session.harnessDir,
    chg,
    runners,
    actor,
    via: "cli",
    now: session.now,
    ...(live
      ? {
          live: { confirmedBy: actor },
          // Asked again right before the check starts: Home's lease may have ended since.
          mayDecide: (requiredClass: "maintainer" | "owner") =>
            localMayDecide(session, requiredClass),
        }
      : {}),
  };
  const plan = await planCheck(options);
  if (!("kind" in plan)) {
    return { lines: [plan.ok ? `${chg} cannot be checked` : plan.reason], exitCode: 1 };
  }
  if (plan.isolation === "needs-live") {
    return {
      lines: [
        plan.isolationReason ??
          "this harness has a tool that writes outside the process and no recorded tool results to replay",
        `  a maintainer can check it live: crewhaus changes check ${chg} --live --yes`,
      ],
      exitCode: 1,
    };
  }
  if (plan.holdoutIsolation === "needs-live") {
    return {
      lines: [
        ...planLines(chg, plan),
        "this harness has a tool that writes outside the process, and its recorded tool results hold nothing for the holdout's cases;",
        `  a maintainer can check it live: crewhaus changes check ${chg} --live --yes`,
      ],
      exitCode: 1,
    };
  }
  if (!args.booleans.has("yes")) {
    return {
      lines: [
        ...planLines(chg, plan),
        `run it with: crewhaus changes check ${chg}${live ? " --live" : ""} --yes`,
      ],
      exitCode: 0,
    };
  }
  await holdCliMutatingLease(session.harnessDir, "changes check", { env: session.env });
  await observe(session);
  const answer = await withQualityReceipt<ChangeDone>(
    {
      harnessDir: session.harnessDir,
      kind: "quality.changes.check",
      target: { kind: "change", id: chg },
      ...(live ? { body: { live: true } } : {}),
      control: session.control,
      env: session.env,
    },
    async (receipt) => {
      const checked = await checkChange({ ...options, cmd: receipt.id });
      if (!checked.ok) {
        return {
          settle: settleOf(false, checked.code),
          value: { ok: false, lines: [checked.reason], ...refusedExit(checked.code) },
        };
      }
      const v = checked.verdict;
      const lines = [
        `check: ${v.comparison} · holdout ${v.holdout} · ${v.regressions} regression(s), ${v.recoveries} recovery(ies)`,
        `evidence: ${checked.evidenceRef}`,
      ];
      if (checked.decision !== undefined) {
        lines.push(
          `ready to decide: crewhaus approvals grant ${checked.decision}   (or: crewhaus approvals deny ${checked.decision})`,
        );
      }
      return { settle: settleOf(true), value: { ok: true, lines } };
    },
  );
  return receiptLines(answer);
}

async function adoptVerb(session: Session, argv: readonly string[]): Promise<ChangesCommandResult> {
  const args = parseArgs("adopt", argv, CLI_FAMILY.sub.adopt.flags);
  const chg = changeId("adopt", args);
  const expect = requireValue("adopt", args, "expect");
  const refused =
    agentToolRefusal(session, "adopts a change") ??
    classRefusal(session, classOfChange(session, chg), {
      inHome: "adopts this change",
      act: "adopting this change",
    });
  if (refused !== undefined) return refused;
  const hoursFlag = args.values.get("watch-hours");
  const watchHours = hoursFlag === undefined ? undefined : Number(hoursFlag);
  if (
    watchHours !== undefined &&
    (!Number.isFinite(watchHours) || watchHours <= 0 || watchHours > 24 * 90)
  ) {
    throw new Error("changes adopt: --watch-hours is a number of hours above 0 and at most 2160");
  }
  await holdCliMutatingLease(session.harnessDir, "changes adopt", { env: session.env });
  await observe(session);
  const actor = await localStoredActor(session.harnessDir, session.control);
  const principal = session.control.decisions.principalOf(
    { kind: "local", identity: currentLocalIdentity() },
    session.harnessDir,
  ).principal;
  const answer = await withQualityReceipt<ChangeDone>(
    {
      harnessDir: session.harnessDir,
      kind: "quality.changes.adopt",
      target: { kind: "change", id: chg },
      body: { expect, ...(args.booleans.has("without-holdout") ? { withoutHoldout: true } : {}) },
      control: session.control,
      env: session.env,
    },
    async (receipt) => {
      const adopted = await adoptChange({
        harnessDir: session.harnessDir,
        chg,
        expect,
        ...(args.booleans.has("without-holdout") ? { withoutHoldout: true } : {}),
        ...(watchHours !== undefined ? { watchHours } : {}),
        actor,
        writerActor: { kind: "person", ...(principal !== undefined ? { by: principal } : {}) },
        mayDecide: (requiredClass) => localMayDecide(session, requiredClass),
        instrumentNow: (inputs) => currentCheckInstrument(session.harnessDir, inputs),
        ...(session.register !== undefined ? { register: session.register } : {}),
        cmd: receipt.id,
        via: "cli",
        now: session.now,
      });
      return adopted.ok
        ? { settle: settleOf(true), value: { ok: true, lines: [...adopted.lines] } }
        : { settle: settleOf(false, adopted.code), value: { ok: false, lines: [adopted.reason] } };
    },
  );
  return receiptLines(answer);
}

function reasonOf(verb: string, given: string | undefined, fallback: ChangeReason): ChangeReason {
  if (given === undefined) return fallback;
  if (!(PERSON_CHANGE_REASONS as readonly string[]).includes(given)) {
    throw new Error(`changes ${verb}: --reason is one of ${PERSON_CHANGE_REASONS.join(", ")}`);
  }
  return given as ChangeReason;
}

async function endVerb(
  session: Session,
  verb: "decline" | "withdraw",
  argv: readonly string[],
): Promise<ChangesCommandResult> {
  const args = parseArgs(verb, argv, CLI_FAMILY.sub[verb].flags);
  const chg = verb === "decline" ? changeId("decline", args) : changeId("withdraw", args);
  const reason =
    verb === "decline"
      ? reasonOf(verb, requireValue("decline", args, "reason"), "other")
      : reasonOf(verb, args.values.get("reason"), "other");
  if (verb === "decline") {
    await holdCliMutatingLease(session.harnessDir, "changes decline", { env: session.env });
  } else {
    await holdCliMutatingLease(session.harnessDir, "changes withdraw", { env: session.env });
  }
  await observe(session);
  const actor = await localStoredActor(session.harnessDir, session.control);
  const answer = await withQualityReceipt<ChangeDone>(
    {
      harnessDir: session.harnessDir,
      kind: verb === "decline" ? "quality.changes.decline" : "quality.changes.withdraw",
      target: { kind: "change", id: chg },
      body: { reason },
      control: session.control,
      env: session.env,
    },
    async (receipt) => {
      const run = verb === "decline" ? declineChange : withdrawChange;
      const ended = await run({
        harnessDir: session.harnessDir,
        chg,
        reason,
        actor,
        cmd: receipt.id,
        via: "cli",
        now: session.now,
      });
      return ended.ok
        ? { settle: settleOf(true), value: { ok: true, lines: [`${chg} ${ended.row.state}`] } }
        : { settle: settleOf(false, ended.code), value: { ok: false, lines: [ended.reason] } };
    },
  );
  return receiptLines(answer);
}

async function rollbackVerb(
  session: Session,
  argv: readonly string[],
): Promise<ChangesCommandResult> {
  const args = parseArgs("rollback", argv, CLI_FAMILY.sub.rollback.flags);
  const chg = changeId("rollback", args);
  const expect = requireValue("rollback", args, "expect");
  const agent = agentToolRefusal(session, "rolls back a change");
  if (agent !== undefined) return agent;
  const row = readChange(session.harnessDir, chg);
  const refused = classRefusal(
    session,
    row !== undefined ? await rollbackClassOf(session.harnessDir, row) : "maintainer",
    { inHome: "rolls this change back", act: "rolling this change back" },
  );
  if (refused !== undefined) return refused;
  await holdCliMutatingLease(session.harnessDir, "changes rollback", { env: session.env });
  await observe(session);
  const actor = await localStoredActor(session.harnessDir, session.control);
  const principal = session.control.decisions.principalOf(
    { kind: "local", identity: currentLocalIdentity() },
    session.harnessDir,
  ).principal;
  const answer = await withQualityReceipt<ChangeDone>(
    {
      harnessDir: session.harnessDir,
      kind: "quality.changes.rollback",
      target: { kind: "change", id: chg },
      body: { expect },
      control: session.control,
      env: session.env,
    },
    async (receipt) => {
      const rolled = await rollbackChange({
        harnessDir: session.harnessDir,
        chg,
        expect,
        actor,
        writerActor: { kind: "person", ...(principal !== undefined ? { by: principal } : {}) },
        // Asked again right before the write, by the content it restores: in a Home job the
        // lease may have ended since.
        mayDecide: (requiredClass) => localMayDecide(session, requiredClass),
        ...(session.register !== undefined ? { register: session.register } : {}),
        cmd: receipt.id,
        via: "cli",
        now: session.now,
      });
      if (rolled.ok)
        return { settle: settleOf(true), value: { ok: true, lines: [...rolled.lines] } };
      const lines = [rolled.reason, ...(rolled.diff ?? []).map((d) => `  ${d.kind} ${d.path}`)];
      return {
        settle: settleOf(false, rolled.code),
        value: { ok: false, lines, ...refusedExit(rolled.code) },
      };
    },
  );
  return receiptLines(answer);
}

/**
 * Run `crewhaus changes <verb> …`. Every line leaves through one pass ({@link exitLines}):
 * what a change record holds prints with its display controls escaped.
 */
export async function runChangesCommand(
  argv: readonly string[],
  options: ChangesCommandOptions = {},
): Promise<ChangesCommandResult> {
  const out = await changesCommand(argv, options);
  return { lines: exitLines(out.lines, argv.includes("--json")), exitCode: out.exitCode };
}

async function changesCommand(
  argv: readonly string[],
  options: ChangesCommandOptions,
): Promise<ChangesCommandResult> {
  const [verb, ...rest] = argv;
  if (verb === undefined || verb === "--help" || verb === "-h" || verb === "help") {
    return done(USAGE);
  }
  if (rest.includes("--help") || rest.includes("-h")) return done(USAGE);
  const session = sessionOf(options);
  switch (verb) {
    case "list":
      return listVerb(session, rest);
    case "show":
      return showVerb(session, rest);
    case "propose":
      return proposeVerb(session, rest);
    case "check":
      return checkVerb(session, rest);
    case "adopt":
      return adoptVerb(session, rest);
    case "decline":
      return endVerb(session, "decline", rest);
    case "withdraw":
      return endVerb(session, "withdraw", rest);
    case "rollback":
      return rollbackVerb(session, rest);
    default:
      throw new Error(
        `changes: unknown verb "${verb}" (expected: ${Object.keys(CLI_FAMILY.sub).join(" | ")})`,
      );
  }
}
