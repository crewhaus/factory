/**
 * `crewhaus repo <verb>`: repository connections and the harnesses they are bound to (#515,
 * module brief 324), through the same control service Home uses, so every verb works with
 * Home stopped. Each change writes its receipt before it acts.
 *
 * | Verb | What |
 * |---|---|
 * | `list` · `show <con>` | Home's connections, with their state |
 * | `add <owner/name \| path> [--credential-env NAME]` | a hosted repository, or a folder read in place; no network call |
 * | `remove <con>` | refused while a harness binds it |
 * | `bind <name> <con> [--scope read\|propose] [--base <branch>]` | binds it to a harness under a name |
 * | `unbind <name> [--harness <h>]` | ends a binding; an id may be any Home has access on record for, on its list or not |
 * | `sync <name>` | fetches a hosted one's base now |
 *
 * A credential is named by the variable that holds it in the harness's own environment
 * files, never by its value. Every name a code host or a folder supplies is printed escaped.
 */
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  CONNECTION_SCOPES,
  type ConnectionScope,
  EXIT_FOR_ERROR,
  type ErrorCode,
  HARNESS_ID_RE,
  REPO_SLUG_RE,
} from "@crewhaus/control-contract";
import { foldConnections, readSubjects } from "@crewhaus/control-records";
import {
  type ConnectionHome,
  type ControlService,
  type GithubAccessPorts,
  type ProjectPlan,
  ensureHarnessIdentity,
  openLines,
  projectCommands,
} from "@crewhaus/control-service";
import { openHangarRegistry, resolveHangarRoot } from "@crewhaus/harness-registry";
import { loadEnvChain } from "@crewhaus/harness-supervisor";
import { terminalSafe } from "@crewhaus/run-inspect";
import type { KeychainPort } from "@crewhaus/secrets-manager";
import { otherServerOf } from "@crewhaus/tool-codehost/credentials";
import { syncBinding } from "@crewhaus/tool-project/repo-discovery";
import { activeBindingsOrProblem } from "@crewhaus/tool-work/workspace";
import { AGENT_TOOL_ENV } from "./approvals-cmd";
import {
  type DaemonCommandOptions,
  directControl,
  harnessIdOf,
  listedHarness,
  resolveHarness,
} from "./daemon-cmd";
import { parseFamilyArgs as parseArgs } from "./family-args";
import { githubAccess, homeRefusal } from "./github-access";
import { jsonOut } from "./printable";
import type { CliFamily } from "./verbs";

const COMMON = { json: "boolean" } as const;
const ON_HARNESS = { ...COMMON, harness: "value" } as const;

export const CLI_FAMILY = {
  verb: "repo",
  since: "0.9.0",
  sub: {
    list: { flags: COMMON },
    show: { flags: COMMON },
    add: { flags: { ...COMMON, "credential-env": "value" } },
    remove: { flags: COMMON },
    bind: { flags: { ...ON_HARNESS, scope: "value", base: "value" } },
    unbind: { flags: ON_HARNESS },
    sync: { flags: ON_HARNESS },
    grant: { flags: COMMON },
    ungrant: { flags: COMMON },
  },
} as const satisfies CliFamily;

type Sub = keyof typeof CLI_FAMILY.sub;

export type RepoDeps = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly control?: () => ControlService;
  readonly now?: () => number;
  /** This computer's keychain; absent, Home's 0600 secret files are used. */
  readonly keychain?: KeychainPort;
  /** How GitHub is reached; injected in tests, which point it at a fake. */
  readonly github?: GithubAccessPorts["ports"];
};

export type RepoOutput = { readonly lines: readonly string[]; readonly exitCode: number };

const USAGE = [
  "usage: crewhaus repo list [--json]",
  "       crewhaus repo show <con> [--json]",
  "       crewhaus repo add <owner/name | path> [--credential-env NAME]",
  "       crewhaus repo remove <con>",
  "       crewhaus repo bind <name> <con> [--scope read|propose] [--base <branch>] [--harness <h>]",
  "       crewhaus repo unbind <name> [--harness <h>]",
  "       crewhaus repo sync <name> [--harness <h>]",
  "       crewhaus repo grant|ungrant <con> <prn>",
  "  Repositories Home is connected to, and the harnesses they are bound to. A hosted",
  "  repository is owner/name; a local folder is read in place. <h> is a harness id or its",
  "  directory; without it, the current directory. unbind takes any id Home has GitHub",
  "  access on record for, on its list or not.",
];

const WRITES: ReadonlySet<Sub> = new Set([
  "add",
  "remove",
  "bind",
  "unbind",
  "sync",
  "grant",
  "ungrant",
]);

const KIND: Readonly<Record<Exclude<Sub, "list" | "show">, string>> = {
  add: "connections.repositories.add",
  remove: "connections.remove",
  bind: "connections.bind",
  unbind: "connections.unbind",
  sync: "connections.sync",
  grant: "connections.grant",
  ungrant: "connections.ungrant",
};

class RepoCmdError extends Error {
  constructor(
    message: string,
    readonly code: ErrorCode = "invalid",
  ) {
    super(message);
  }
}

const exitFor = (code: ErrorCode): number => EXIT_FOR_ERROR[code] ?? 1;

export async function runRepoCommand(
  argv: readonly string[],
  deps: RepoDeps = {},
): Promise<RepoOutput> {
  const out = await repoCommandLines(argv, deps);
  // Every line, a record's own text included, reaches the terminal through
  // terminalSafe: no control, bidirectional-text or invisible character.
  return { ...out, lines: out.lines.map(terminalSafe) };
}

async function repoCommandLines(argv: readonly string[], deps: RepoDeps): Promise<RepoOutput> {
  const sub = argv[0];
  if (sub === undefined || argv.includes("--help") || argv.includes("-h")) {
    return { lines: USAGE, exitCode: 0 };
  }
  if (!Object.hasOwn(CLI_FAMILY.sub, sub)) {
    throw new Error(
      `unknown repo verb "${sub}" (expected: ${Object.keys(CLI_FAMILY.sub).join(" | ")})`,
    );
  }
  const verb = sub as Sub;
  const env = deps.env ?? process.env;
  const agentTool = env[AGENT_TOOL_ENV];
  if (WRITES.has(verb) && agentTool !== undefined && agentTool !== "") {
    return {
      lines: [`repo ${verb}: this command was started by an agent's tool; a person does this`],
      exitCode: EXIT_FOR_ERROR.forbidden,
    };
  }
  // Home's own records are changed in the Home the shell names, never in one a folder's file
  // does. A sync changes the harness's own copy alone.
  const refusal =
    WRITES.has(verb) && verb !== "sync"
      ? homeRefusal({ command: `repo ${verb}`, cwd: deps.cwd })
      : undefined;
  if (refusal !== undefined) return { lines: [refusal], exitCode: exitFor("invalid") };
  try {
    return await runVerb(verb, argv.slice(1), deps);
  } catch (err) {
    if (err instanceof RepoCmdError) return { lines: [err.message], exitCode: exitFor(err.code) };
    throw err;
  }
}

/**
 * Home's connection records, and the harnesses that may bind a connection: every registered
 * harness, and the one in the current directory.
 */
function homeOf(
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  now?: () => number,
): ConnectionHome {
  return {
    hangarRoot: resolveHangarRoot(env),
    harnessDirs: () => {
      let registered: string[] = [];
      try {
        registered = openHangarRegistry({ env })
          .list()
          .filter((e) => e.archived === undefined)
          .map((e) => e.dir);
      } catch {
        registered = [];
      }
      const here = existsSync(join(cwd, "crewhaus.yaml")) ? [resolve(cwd)] : [];
      return [...new Set([...registered, ...here])];
    },
    // Every registry entry, archived ones included, its folder there or not, and the harness
    // in this folder: removing a connection sees every binding of it, and refuses on a folder
    // it cannot read.
    registeredDirs: () => {
      let entries: { readonly id: string; readonly dir: string }[];
      try {
        entries = openHangarRegistry({ env })
          .list()
          .map((e) => ({ id: e.id, dir: e.dir }));
      } catch (err) {
        throw new RepoCmdError(
          `repo: Home's harness registry cannot be read: ${(err as Error).message}`,
          "unavailable",
        );
      }
      const here = resolve(cwd);
      const listed = entries.some((e) => resolve(e.dir) === here);
      return existsSync(join(cwd, "crewhaus.yaml")) && !listed
        ? [...entries, { id: here, dir: here }]
        : entries;
    },
    homes: () => {
      try {
        return openHangarRegistry({ env }).homes();
      } catch {
        return [];
      }
    },
    listUnreadable: () => openHangarRegistry({ env }).unreadable(),
    noteHome: () => {
      try {
        openHangarRegistry({ env }).noteHome(resolveHangarRoot(env));
      } catch {
        // The list says so itself when it cannot be read; a bind is refused before this.
      }
    },
    // Whoever runs this is at Home's own computer.
    paths: true,
    ...(now !== undefined ? { now } : {}),
  };
}

function connectionLines(home: ConnectionHome, json: boolean, only?: string): RepoOutput {
  const fold = foldConnections(home.hangarRoot);
  if (!fold.ok) throw new RepoCmdError(`repo: ${fold.reason}`, "unavailable");
  const subjects = readSubjects(home.hangarRoot);
  const named = subjects.state === "present" ? subjects.subjects : {};
  const rows = fold.connections
    .filter((c) => only === undefined || c.id === only)
    .map((c) => {
      const subject = named[c.id];
      const server = subject !== undefined ? otherServerOf(subject) : undefined;
      return {
        ...c,
        ...(server !== undefined ? { server } : {}),
        ...(subject !== undefined ? { subject } : {}),
      };
    });
  if (only !== undefined && rows.length === 0) {
    throw new RepoCmdError(`repo show: no connection ${terminalSafe(only)}`, "not_found");
  }
  if (json)
    return {
      lines: [jsonOut({ connections: rows, truncated: fold.truncated })],
      exitCode: 0,
    };
  if (rows.length === 0) {
    return {
      lines: ["No repository is connected yet. Connect one with: crewhaus repo add <owner/name>"],
      exitCode: 0,
    };
  }
  return {
    lines: rows.map((c) =>
      [
        c.id,
        c.provider.padEnd(6),
        c.state.padEnd(11),
        terminalSafe(c.subject?.label ?? "(unnamed)"),
        ...(c.server !== undefined ? [`on ${terminalSafe(c.server)}`] : []),
        ...(c.subject?.path !== undefined ? [terminalSafe(c.subject.path)] : []),
        ...(c.credentialRef?.kind === "env"
          ? [`credential from ${terminalSafe(c.credentialRef.name)}`]
          : c.credentialRef?.kind === "installation"
            ? ["credential from its GitHub App installation"]
            : []),
      ].join("  "),
    ),
    exitCode: 0,
  };
}

async function runVerb(verb: Sub, rest: readonly string[], deps: RepoDeps): Promise<RepoOutput> {
  const label = `repo ${verb}`;
  const args = parseArgs(label, rest, CLI_FAMILY.sub[verb].flags);
  const json = args.booleans.has("json");
  const env = deps.env ?? process.env;
  const opts: DaemonCommandOptions = {
    ...(deps.env !== undefined ? { env: deps.env } : {}),
    ...(deps.cwd !== undefined ? { cwd: deps.cwd } : {}),
  };
  const home = homeOf(env, deps.cwd ?? process.cwd(), deps.now);
  const control = (): ControlService => deps.control?.() ?? directControl(opts);
  const caller = { by: "", managesRegistry: true };
  // A change to a binding may end a token Home issued; its store is opened only then.
  const github = githubAccess(
    home.hangarRoot,
    { command: label, cwd: deps.cwd },
    deps.keychain,
    deps.github,
  );

  if (verb === "list") return connectionLines(home, json);
  if (verb === "show") {
    const con = args.positional[0];
    if (con === undefined) throw new RepoCmdError("repo show: name a connection, con_…");
    return connectionLines(home, json, con);
  }

  let plan: ProjectPlan;
  let ledger: "workspace" | { readonly harness: string } = "workspace";
  let onHarness: string | undefined;
  let target: string | undefined;
  let body: Record<string, unknown> = {};
  if (verb === "grant" || verb === "ungrant") {
    const [con, member] = args.positional;
    if (con === undefined || member === undefined || args.positional.length > 2) {
      throw new RepoCmdError(`repo ${verb}: name the connection, con_…, and the member, prn_…`);
    }
    target = `home/connection/${con}`;
    plan = projectCommands().grant(home, caller, con, member, verb === "grant");
  } else if (verb === "add" || verb === "remove") {
    const arg = args.positional[0];
    if (arg === undefined || args.positional.length > 1) {
      throw new RepoCmdError(
        verb === "add"
          ? "repo add: name one repository, owner/name or a folder"
          : "repo remove: name a connection, con_…",
      );
    }
    if (verb === "add") {
      const credential = args.values.get("credential-env")?.[0];
      const local = isAbsolute(arg) || arg.startsWith(".") || !REPO_SLUG_RE.test(arg);
      body = local
        ? { provider: "local", path: resolve(deps.cwd ?? process.cwd(), arg) }
        : {
            provider: "github",
            repo: arg,
            ...(credential !== undefined
              ? { credentialRef: { kind: "env", name: credential } }
              : {}),
          };
      if (local && credential !== undefined)
        throw new RepoCmdError("repo add: a local folder takes no credential");
      plan = await projectCommands().add(home, caller, body as never);
    } else {
      target = `home/connection/${arg}`;
      plan = projectCommands({ github }).remove(home, caller, arg);
    }
  } else {
    const named = args.values.get("harness")?.[0];
    // A binding is changed at the harness Home lists, whatever its folder holds, or whether
    // it is there: a harness must not be able to keep its access by what it deletes.
    const listed = verb === "sync" ? undefined : listedHarness(named, opts);
    // An id Home does not list may still have access on record, which is ended by that id.
    const recorded =
      verb === "unbind" && listed === undefined && HARNESS_ID_RE.test(named ?? "")
        ? named
        : undefined;
    const place = recorded === undefined ? (listed ?? resolveHarness(named, opts)) : undefined;
    // The id a folder's own file names is not Home's word for it: whose binding a change is,
    // the command says from Home's list and Home's records.
    const dir = place?.dir ?? "";
    const id = listed?.id ?? recorded ?? harnessIdOf(dir, opts) ?? ensureIdentity(dir);
    const head = {
      harnessDir: dir,
      harness: id,
      ...(deps.now !== undefined ? { now: deps.now } : {}),
    };
    // A listed harness's receipt is in Home's ledger: the harness can hold its own. What
    // changes in a folder Home does not list is that folder's alone, and so is its receipt.
    if (place !== undefined) {
      if (listed === undefined || verb === "sync") ledger = { harness: dir };
      else onHarness = dir;
    }
    target = `home/harness/${id}`;
    const name = args.positional[0];
    if (name === undefined) throw new RepoCmdError(`repo ${verb}: name the binding`);
    if (verb === "bind") {
      const con = args.positional[1];
      if (con === undefined || args.positional.length > 2)
        throw new RepoCmdError("repo bind: name the binding and the connection, con_…");
      const scope = args.values.get("scope")?.[0] ?? "read";
      if (!(CONNECTION_SCOPES as readonly string[]).includes(scope)) {
        throw new RepoCmdError(`repo bind: --scope is ${CONNECTION_SCOPES.join(" or ")}`);
      }
      const base = args.values.get("base")?.[0];
      body = {
        name,
        connection: con,
        scope: scope as ConnectionScope,
        ...(base !== undefined ? { base } : {}),
      };
      plan = projectCommands({ github }).bind(home, head, caller, body as never);
    } else if (verb === "unbind") {
      plan = projectCommands({ github }).unbind(
        home,
        place !== undefined ? head : { harness: id },
        name,
      );
    } else {
      const harnessEnv = loadEnvChain(dir).vars;
      plan = projectCommands({
        sync: async (h, n, cmd) => {
          const answer = await syncBinding(h.harnessDir, n, {
            build: activeBindingsOrProblem(h.harnessDir),
            env: harnessEnv,
            // Home's own root decides whether the connection still stands.
            hangarRoot: home.hangarRoot,
            actor: { by: "sys:cli", via: "cli", role: "system" },
            cmd,
          });
          return answer.ok
            ? { ok: true }
            : { ok: false, code: answer.code, message: answer.message };
        },
      }).sync(home, head, name);
    }
  }
  if (!plan.ok) {
    const r = plan.refusal;
    return {
      lines: [
        `${label}: ${terminalSafe(r.message)}${r.current !== undefined ? ` (now: ${terminalSafe(String(r.current))})` : ""}`,
        ...(r.verb !== undefined && r.verb !== null ? [`  try: ${r.verb}`] : []),
      ],
      exitCode: exitFor(r.code),
    };
  }
  const answer = await control().commands.submit<{
    connection?: string;
    problem?: string;
    did?: string;
    stands?: readonly string[];
  }>(
    {
      kind: KIND[verb],
      ...(target !== undefined ? { target } : {}),
      ledger,
      ...(onHarness !== undefined ? { onHarness } : {}),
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
  // A script and a person read the same exit code: a conflict is only what another change won.
  const exitCode =
    receipt.state === "succeeded"
      ? 0
      : exitFor(receipt.state === "rejected" ? "conflict" : "unavailable");
  if (json) {
    return { lines: [jsonOut({ receipt, ...(value !== undefined ? value : {}) })], exitCode };
  }
  // What the command could not do or confirm, and what stands on another record.
  const open = openLines(receipt.effects, value?.stands).map((line) => `  ${terminalSafe(line)}`);
  if (receipt.state !== "succeeded") {
    return {
      lines: [
        `${label}: not done${value?.problem !== undefined ? `: ${terminalSafe(value.problem)}` : ""}`,
        ...open,
        `  receipt ${receipt.id}`,
      ],
      exitCode,
    };
  }
  const done: Record<Exclude<Sub, "list" | "show">, string> = {
    add: `Connected ${value?.connection ?? ""}: pending until its first sync`,
    remove: `Removed ${value?.connection ?? ""}`,
    bind: `Bound ${terminalSafe(args.positional[0] ?? "")} to ${value?.connection ?? ""}`,
    unbind:
      value?.did !== undefined
        ? terminalSafe(value.did)
        : `Unbound ${terminalSafe(args.positional[0] ?? "")}`,
    sync: `Synced ${terminalSafe(args.positional[0] ?? "")}`,
    grant: `${terminalSafe(args.positional[1] ?? "")} may bind ${terminalSafe(args.positional[0] ?? "")}`,
    ungrant: `${terminalSafe(args.positional[1] ?? "")} lost its use-grant on ${terminalSafe(args.positional[0] ?? "")}`,
  };
  return {
    lines: [done[verb], ...open, `  receipt ${receipt.id}`],
    exitCode: 0,
  };
}

function ensureIdentity(harnessDir: string): string {
  const made = ensureHarnessIdentity(harnessDir);
  if (!made.ok) {
    throw new RepoCmdError(
      `this harness has no id, and one could not be written: ${made.reason}`,
      "unavailable",
    );
  }
  return made.id;
}
