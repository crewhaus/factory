/**
 * `crewhaus deploy activate`, `gates` and `list`: the deployment records of one harness. A
 * compile prepares a deployment; activating one makes it the build the harness runs, and
 * every automatic start (a crash restart, `manager.autoCompile`) runs only it. `gates` says
 * what an activation still needs, and changes nothing.
 *
 * Activation is a command: its receipt is written to the harness's own ledger before
 * anything is checked, through the same control service Home uses, and a refused
 * activation gate exits 55 like a refused start. The owner is asked for what only they may
 * accept, by name (`--ack`).
 */
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  type CommandReceipt,
  EXIT_FOR_ERROR,
  EXIT_FOR_REJECTED_RECEIPT,
  type ReceiptEffect,
} from "@crewhaus/control-contract";
import { type LedgerRecord, readDeployments } from "@crewhaus/control-records";
import {
  AREA_RUNTIMES,
  type GateLine,
  type Settlement,
  activateDeployment,
  activationGateLines,
  activationGates,
  currentLocalIdentity,
  ensureHarnessIdentity,
  gatesOf,
  isHarnessOwner,
  outcomeOf,
  wireControl,
  withOwnStartTime,
} from "@crewhaus/control-service";
import { ACKNOWLEDGEMENTS, type Acknowledgement } from "@crewhaus/control-service/gates";
import { openHangarRegistry, resolveHangarRoot } from "@crewhaus/harness-registry";
import {
  artifactOf,
  bundleDirOf,
  createProcessOps,
  needsInstall,
  readRunfile,
  runtimePackagesDiffer,
  verifyKept,
} from "@crewhaus/harness-supervisor";
import { cliAuthorizeActor } from "./control-authority";
import { agentToolRefusal } from "./create-job";
import { type FromHere, fromHere } from "./from-here";
import { homeAddress } from "./github-access";
import { shellQuote } from "./schedule-generate";
import { cliVersion } from "./version";

export type DeployActivateOptions = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly now?: () => number;
};

export type DeployActivateResult = { readonly lines: readonly string[]; readonly exitCode: number };

export const DEPLOY_ACTIVATE_USAGE: readonly string[] = [
  "usage:",
  "  crewhaus deploy activate [<dep>] [--harness <hrn|dir>] [--environment <name>]",
  "       [--host here|service] [--ack <name>]... [--no-autostart] [--json]",
  "                                      make a prepared build the one this harness runs",
  "                                      (default: the newest prepared). It is refused with",
  "                                      everything that is missing. A protected",
  "                                      --environment needs its approval quorum.",
  "       --host here     this computer: it stays stopped after a restart until you start it",
  "       --host service  this computer, as an installed service (crewhaus hangar install)",
  "       --host server   what running on a server needs; it changes nothing here",
  "       --ack           what its owner accepts without evidence:",
  "                       rehearsal-unsupported, unbounded-spend, cost-unknown",
  "  crewhaus deploy gates [<dep>] [--harness <hrn|dir>] [--json]",
  "                                      what an activation still needs",
  "  crewhaus deploy rollback --to previous|<dep> [--harness <hrn|dir>] [--json]",
  "                                      run an earlier build again",
  "  crewhaus deploy list [--harness <hrn|dir>] [--json]",
  "                                      this harness's deployments, newest first",
];

type Flags = {
  readonly positional: readonly string[];
  readonly flags: ReadonlyMap<string, string | true>;
  /** Every `--ack`, in order. */
  readonly acks: readonly string[];
};

/** Where a person may run it, and what each says when it is chosen. */
const HOSTS = ["here", "service"] as const;
const SERVER_HOST = [
  "Run continuously on a server: it needs an always-on Linux or macOS computer running Home.",
  "Set Home up there, move this harness to it, and activate the build there. Nothing was done here.",
];

const VALUE_FLAGS = new Set(["harness", "environment", "host", "ack"]);
const BOOLEAN_FLAGS = new Set(["no-autostart", "json", "help"]);

function parse(argv: readonly string[]): Flags {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  const acks: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] as string;
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const name = token.slice(2);
    if (BOOLEAN_FLAGS.has(name)) {
      flags.set(name, true);
    } else if (VALUE_FLAGS.has(name)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`deploy: --${name} needs a value`);
      }
      if (name === "ack") acks.push(value);
      flags.set(name, value);
      i++;
    } else {
      throw new Error(`deploy: unknown flag --${name}`);
    }
  }
  return { positional, flags, acks };
}

/** The harness a verb acts on: `--harness` (an `hrn_` id or a directory), else the cwd. */
export function resolveHarnessDir(
  flag: string | true | undefined,
  options: DeployActivateOptions,
): { readonly dir: string; readonly registryId?: string } {
  const env = options.env ?? process.env;
  let registry: ReturnType<typeof openHangarRegistry> | undefined;
  try {
    registry = openHangarRegistry({ env });
  } catch {
    registry = undefined;
  }
  if (typeof flag === "string" && /^hrn_[0-9a-f]{16}$/.test(flag)) {
    const entry = registry?.get(flag);
    if (entry === undefined) {
      throw new Error(`no registered harness matches "${flag}" — see \`crewhaus harness list\``);
    }
    return { dir: entry.dir, registryId: entry.id };
  }
  const dir = resolve(options.cwd ?? process.cwd(), typeof flag === "string" ? flag : ".");
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`deploy: no harness directory at ${dir}`);
  }
  const registryId = registry?.get(dir)?.id;
  return { dir, ...(registryId !== undefined ? { registryId } : {}) };
}

function newestPrepared(records: readonly LedgerRecord[]): string | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i] as LedgerRecord;
    if (record["state"] === "prepared") return String(record["id"]);
  }
  return undefined;
}

function rowLine(record: LedgerRecord): string {
  const artifact = (record["artifact"] ?? {}) as { digest?: unknown; entry?: unknown };
  const when = record["activatedAt"] ?? record["preparedAt"] ?? "";
  const environment =
    typeof record["environment"] === "string" ? ` [${record["environment"]}]` : "";
  const digest = typeof artifact.digest === "string" ? artifact.digest.slice(0, 19) : "";
  const gates = record["state"] === "prepared" ? undefined : gatesOf(record);
  const checks = gates === undefined ? "" : `  checks ${gates}`;
  const from = typeof record["restores"] === "string" ? `  restores ${record["restores"]}` : "";
  return `  ${String(record["id"])}  ${String(record["state"]).padEnd(10)}${environment}  ${digest}  ${String(when)}${checks}${from}`;
}

/** `crewhaus deploy list`. Reads only. */
export function deployList(
  argv: readonly string[],
  options: DeployActivateOptions = {},
): DeployActivateResult {
  const args = parse(argv);
  if (args.flags.has("help")) return { lines: DEPLOY_ACTIVATE_USAGE, exitCode: 0 };
  const { dir } = resolveHarnessDir(args.flags.get("harness"), options);
  const read = readDeployments(dir);
  if (read.state === "unreadable") {
    return { lines: [`the deployment records can't be read: ${read.reason}`], exitCode: 1 };
  }
  const records = read.state === "present" ? [...read.records].reverse() : [];
  if (args.flags.has("json")) {
    return {
      lines: [
        JSON.stringify(
          {
            harnessDir: dir,
            records,
            active: read.state === "present" ? (read.active?.["id"] ?? null) : null,
            anomalies: read.state === "present" ? read.anomalies : [],
          },
          null,
          2,
        ),
      ],
      exitCode: 0,
    };
  }
  if (records.length === 0) {
    return {
      lines: [
        "No deployments here yet. Compile the harness (crewhaus compile crewhaus.yaml -o dist) to prepare one.",
      ],
      exitCode: 0,
    };
  }
  const lines = [`deployments in ${dir} (newest first):`, ...records.map(rowLine)];
  if (read.state === "present") {
    for (const anomaly of read.anomalies) lines.push(`  ⚠ ${anomaly}`);
  }
  return { lines, exitCode: 0 };
}

const STANDS: Readonly<Record<GateLine["result"], string>> = {
  passed: "passed",
  acknowledged: "accepted by the owner",
  failed: "failed",
  "needs-owner": "needs the owner",
  "not-run": "not done yet",
};

/**
 * One line per gate, and under each that is not passed every problem with what fixes it. When
 * the owner may accept something, the last lines are the one command that accepts all of it,
 * with everything this call was given.
 */
function gateLines(gates: readonly GateLine[], dep: string, args: Flags, here: FromHere): string[] {
  const lines = gates.flatMap((line) => {
    const head = `  ${line.gate.padEnd(22)} ${STANDS[line.result]}`;
    if (line.result === "passed" || line.result === "acknowledged") return [head];
    const accept = (line.ack ?? []).map((name) => `--ack ${name}`).join(" ");
    const { say, verb } = line;
    const problems = line.findings ?? [
      { ...(say !== undefined ? { say } : {}), ...(verb !== undefined ? { verb } : {}) },
    ];
    return [
      head,
      ...problems.flatMap((problem) => [
        ...(problem.say !== undefined ? [`      ${problem.say}`] : []),
        ...(problem.verb !== undefined ? [`        ${here(problem.verb)}`] : []),
      ]),
      ...(accept !== "" ? [`      Its owner accepts it with ${accept}`] : []),
    ];
  });
  const asked = gates.flatMap((line) => (line.result === "needs-owner" ? (line.ack ?? []) : []));
  if (asked.length === 0) return lines;
  const rest = gates.some(
    (line) =>
      line.result !== "passed" && line.result !== "acknowledged" && (line.ack ?? []).length === 0,
  );
  const accepted = [...new Set([...args.acks, ...asked])].map((name) => ` --ack ${name}`).join("");
  const others = ["environment", "host"].flatMap((name) => {
    const value = args.flags.get(name);
    return typeof value === "string" ? [` --${name} ${shellQuote(value)}`] : [];
  });
  const still = args.flags.has("no-autostart") ? " --no-autostart" : "";
  return [
    ...lines,
    rest ? "  Once the rest is put right, its owner runs:" : "  Its owner runs:",
    `    ${here(`crewhaus deploy activate ${dep}${accepted}${others.join("")}${still}`)}`,
  ];
}

function acksOf(args: Flags): readonly Acknowledgement[] {
  const names = [...new Set(args.acks)];
  const unknown = names.find((name) => !(ACKNOWLEDGEMENTS as readonly string[]).includes(name));
  if (unknown !== undefined) {
    throw new Error(`deploy: --ack is one of ${ACKNOWLEDGEMENTS.join(", ")} (got "${unknown}")`);
  }
  return names as Acknowledgement[];
}

/** Whether the person at this terminal owns the harness. */
export function localOwner(dir: string, options: DeployActivateOptions): boolean {
  return isHarnessOwner(
    dir,
    { kind: "local", identity: currentLocalIdentity() },
    {
      hangarRoot: resolveHangarRoot(options.env ?? process.env),
      ...(options.now !== undefined ? { now: options.now } : {}),
    },
  );
}

/** `crewhaus deploy gates`: what activating a build still needs. Reads only. */
export async function deployGates(
  argv: readonly string[],
  options: DeployActivateOptions = {},
): Promise<DeployActivateResult> {
  const args = parse(argv);
  if (args.flags.has("help")) return { lines: DEPLOY_ACTIVATE_USAGE, exitCode: 0 };
  if (args.positional.length > 1) throw new Error("deploy gates: at most one <dep>");
  const { dir } = resolveHarnessDir(args.flags.get("harness"), options);
  const read = readDeployments(dir);
  const dep =
    args.positional[0] ??
    (read.state === "present"
      ? (newestPrepared(read.records) ?? (read.active?.["id"] as string | undefined))
      : undefined);
  if (dep === undefined && read.state !== "unreadable") {
    return { lines: ["No build here yet. Compile the harness first."], exitCode: 1 };
  }
  const environment = args.flags.get("environment");
  const version = cliVersion();
  const asked = await activationGateLines({
    harnessDir: dir,
    dep: dep ?? "",
    actor: "sys:reader",
    actorIsOwner: localOwner(dir, options),
    acknowledge: acksOf(args),
    gates: activationGates(AREA_RUNTIMES),
    hangarRoot: resolveHangarRoot(options.env ?? process.env),
    ...(typeof environment === "string" ? { environment } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  if (!asked.ok)
    return { lines: [asked.message], exitCode: EXIT_FOR_ERROR[asked.code as never] ?? 1 };
  const exitCode = asked.lines.every((line) => line.result === "passed") ? 0 : 1;
  if (args.flags.has("json")) {
    return { lines: [JSON.stringify({ deployment: dep, gates: asked.lines }, null, 2)], exitCode };
  }
  const here = fromHere(dir, args.flags.get("harness"), options.cwd);
  return { lines: [`${dep}:`, ...gateLines(asked.lines, String(dep), args, here)], exitCode };
}

/** What a deployment command says when it ends, and what `--json` prints. */
export type DeployOutcome = { readonly lines: readonly string[]; readonly json: object };

/**
 * Carry out one deployment command under a receipt in the harness's own ledger, recovery
 * first, and print how it ended.
 *
 * First consumers: `crewhaus deploy activate` and `crewhaus deploy rollback`.
 */
export async function runDeployCommand(
  options: DeployActivateOptions,
  command: {
    readonly dir: string;
    readonly kind: "deployments.activate" | "deployments.rollback";
    readonly target: string;
    readonly body: Readonly<Record<string, unknown>>;
    readonly json: boolean;
  },
  effect: (
    receipt: CommandReceipt,
  ) => Promise<{ readonly settle: Settlement; readonly value: DeployOutcome }>,
): Promise<DeployActivateResult> {
  const env = options.env ?? process.env;
  const { dir, kind, target, body } = command;
  const control = wireControl(
    {
      hangarRoot: resolveHangarRoot(env),
      ...homeAddress(resolveHangarRoot(env), options.cwd),
      supervisorFor: () => undefined,
      drainRequest: () => async () => undefined,
      identity: currentLocalIdentity(),
      ...(options.now !== undefined ? { now: options.now } : {}),
      probe: withOwnStartTime(createProcessOps()),
      authorizeActor: cliAuthorizeActor({
        hangarRoot: resolveHangarRoot(env),
        env,
        ...(options.now !== undefined ? { now: options.now } : {}),
      }),
    },
    { mode: "direct" },
  );
  try {
    await control.commands.recover({ harness: dir });
  } catch {
    // Recovery is the writer's courtesy to the last crash, never a gate on this verb.
  }
  const answer = await control.commands.submit<DeployOutcome>(
    { kind, target, ledger: { harness: dir }, via: "cli", body },
    effect,
  );
  if (!answer.ok) {
    return {
      lines: [`not done — ${answer.refusal.message}`],
      exitCode: EXIT_FOR_ERROR[answer.refusal.code],
    };
  }
  const value = answer.replayed ? undefined : answer.value;
  const { id, state } = answer.receipt;
  const exitCode = state === "succeeded" ? 0 : state === "rejected" ? EXIT_FOR_REJECTED_RECEIPT : 1;
  if (command.json) {
    return {
      lines: [JSON.stringify({ ...value?.json, receipt: id, state }, null, 2)],
      exitCode,
    };
  }
  const end = state === "succeeded" ? `Done (${id})` : `Not done (${id})`;
  return { lines: [...(value?.lines ?? []), end], exitCode };
}

/** How a refused command settles, by the refusal's code. */
export const refusedAs = (code: Parameters<typeof outcomeOf>[0] | "interrupted" | "cancelled") =>
  ({
    state: "rejected",
    outcome: outcomeOf(code === "interrupted" || code === "cancelled" ? "internal" : code),
  }) as const satisfies Settlement;

/** What a person does next for a build to run: start it again, or install what it needs. */
export function nextToRun(dir: string, record: LedgerRecord, here: FromHere): string[] {
  const artifact = artifactOf(record);
  const lines: string[] = [];
  const bundle = artifact === undefined ? "." : bundleDirOf(artifact.entry);
  if (artifact !== undefined && needsInstall(dir, artifact.digest, resolve(dir, bundle))) {
    const kept = verifyKept(dir, artifact.digest);
    const isLocked = kept.state === "kept" && kept.manifest.lockfile !== undefined;
    const frozen = isLocked ? " --frozen-lockfile" : "";
    const install = here(`bun install${frozen} --cwd ${bundle}`);
    lines.push(
      runtimePackagesDiffer(resolve(dir, bundle))
        ? `  its packages are not installed: ${install}`
        : `  the last install in ${bundle}/ did not finish, or was another build's. An automatic start runs it again; to do that now: ${install}`,
    );
  }
  if (readRunfile(dir) !== undefined) {
    lines.push(
      `  the running daemon keeps its build until it is restarted: ${here("crewhaus daemon restart")}`,
    );
  }
  return lines;
}

/** `crewhaus deploy activate`: a receipted command in the harness's own ledger. */
export async function deployActivate(
  argv: readonly string[],
  options: DeployActivateOptions = {},
): Promise<DeployActivateResult> {
  const args = parse(argv);
  if (args.flags.has("help")) return { lines: DEPLOY_ACTIVATE_USAGE, exitCode: 0 };
  if (args.positional.length > 1) throw new Error("deploy activate: at most one <dep>");
  const acknowledge = acksOf(args);
  const host = args.flags.get("host");
  if (host === "server") return { lines: SERVER_HOST, exitCode: EXIT_FOR_ERROR.unsupported };
  if (host !== undefined && !(HOSTS as readonly unknown[]).includes(host)) {
    throw new Error("deploy activate: --host is here, service or server");
  }
  const byTool = agentToolRefusal("activate", options.env ?? process.env, "deploy");
  if (byTool !== undefined) return byTool;
  const { dir, registryId } = resolveHarnessDir(args.flags.get("harness"), options);
  const here = fromHere(dir, args.flags.get("harness"), options.cwd);
  const read = readDeployments(dir);
  if (read.state === "unreadable") {
    return { lines: [`the deployment records can't be read: ${read.reason}`], exitCode: 1 };
  }
  const dep =
    args.positional[0] ?? (read.state === "present" ? newestPrepared(read.records) : undefined);
  if (dep === undefined) {
    return {
      lines: ["Nothing to activate: no prepared build here. Compile the harness first."],
      exitCode: 1,
    };
  }
  const environmentFlag = args.flags.get("environment");
  const environment = typeof environmentFlag === "string" ? environmentFlag : undefined;
  const autostart = args.flags.has("no-autostart") ? false : undefined;
  const version = cliVersion();

  const identity = ensureHarnessIdentity(dir, registryId);
  if (!identity.ok) {
    return { lines: [`harness.json can't be written: ${identity.reason}`], exitCode: 1 };
  }
  const target = `${identity.id}/deployment/${dep}`;
  const body = {
    dep,
    ...(environment !== undefined ? { environment } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(acknowledge.length > 0 ? { acknowledge } : {}),
    autostart: autostart ?? host !== "here",
  };
  const json = args.flags.has("json");
  return runDeployCommand(
    options,
    { dir, kind: "deployments.activate", target, body, json },
    async (receipt) => {
      const activated = await activateDeployment({
        harnessDir: dir,
        dep,
        actor: receipt.actor,
        actorIsOwner: localOwner(dir, options),
        acknowledge,
        cmd: receipt.id,
        gates: activationGates(AREA_RUNTIMES),
        hangarRoot: resolveHangarRoot(options.env ?? process.env),
        ...(version !== undefined ? { version } : {}),
        ...(environment !== undefined ? { environment } : {}),
        ...(host !== undefined ? { host: host as (typeof HOSTS)[number] } : {}),
        ...(autostart !== undefined ? { autostart } : {}),
        ...(registryId !== undefined ? { registryId } : {}),
        ...(options.now !== undefined ? { now: options.now } : {}),
      });
      if (!activated.ok) {
        const gates = activated.gates ?? [];
        return {
          settle: refusedAs(activated.code),
          value: {
            lines: [
              `not activated: ${activated.message}`,
              ...(gates.length > 0
                ? gateLines(gates, dep, args, here)
                : activated.verb !== undefined
                  ? [`  ${here(activated.verb)}`]
                  : []),
            ],
            json: {
              ok: false,
              code: activated.code,
              message: activated.message,
              current: activated.current ?? null,
              verb: activated.verb ?? null,
              gates,
            },
          },
        };
      }
      const effects: ReceiptEffect[] = [{ kind: "deployment", status: "done", ref: target }];
      const starts = activated.record["autostart"] !== false;
      return {
        settle: { state: "succeeded", effects },
        value: {
          lines: [
            `activated ${dep}${environment !== undefined ? ` in ${environment}` : ""} — ${
              starts
                ? "automatic starts run this build"
                : "it stays stopped after a restart until you start it"
            }`,
            ...activated.superseded.map((id) => `  superseded ${id}`),
            ...(host === "service"
              ? ["  this needs Home's service. If it is not installed yet: crewhaus hangar install"]
              : []),
            ...nextToRun(dir, activated.record, here),
          ],
          json: { ok: true, deployment: activated.record, superseded: activated.superseded },
        },
      };
    },
  );
}
