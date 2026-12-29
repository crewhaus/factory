/**
 * `crewhaus github` — Home's own GitHub App (#522): see it, keep it in step with GitHub,
 * mint a harness's one-hour repository tokens, and disconnect it. Creating the app and
 * picking its repositories need a browser sign-in to GitHub, which starts on Home's GitHub
 * page: `connect` and `install` print that page's address, and need Home to be running. The
 * other verbs run through the same control service Home uses, so they work with Home
 * stopped, and they are a person's: an agent's tool cannot run the writes.
 */
import { existsSync } from "node:fs";
import { readIngressSettings, readOwnerSettings } from "@crewhaus/access-control";
import { EXIT_FOR_ERROR, type ErrorCode, type GithubStatus } from "@crewhaus/control-contract";
import {
  type ControlService,
  type GithubCommandHome,
  type ProjectPlan,
  githubCommands,
  unfinishedLines,
} from "@crewhaus/control-service";
import { connectionsById, subjectOfCon } from "@crewhaus/github-app";
import { webhookAddressOf, webhookAddressProblem } from "@crewhaus/hangar-server/ingress-health";
import { openHangarRegistry, resolveHangarRoot } from "@crewhaus/harness-registry";
import { terminalSafe } from "@crewhaus/run-inspect";
import type { KeychainPort } from "@crewhaus/secrets-manager";
import { AGENT_TOOL_ENV } from "./approvals-cmd";
import {
  type DaemonCommandOptions,
  directControl,
  harnessIdOf,
  resolveHarness,
} from "./daemon-cmd";
import { parseFamilyArgs as parseArgs } from "./family-args";
import { githubAccess, homeRefusal } from "./github-access";
import {
  type GithubPageAsk,
  HOME_NOT_RUNNING,
  githubPageAsk,
  githubPageLines,
  githubPageUrl,
} from "./github-page";
import type { HangarLock } from "./hangar-cmd";
import { jsonOut } from "./printable";
import type { CliFamily } from "./verbs";

const COMMON = { json: "boolean" } as const;

export const CLI_FAMILY = {
  verb: "github",
  since: "0.9.0",
  sub: {
    status: { flags: COMMON },
    connect: { flags: COMMON },
    install: { flags: COMMON },
    sync: { flags: COMMON },
    refresh: { flags: { ...COMMON, harness: "value" } },
    disconnect: { flags: { ...COMMON, confirm: "value" } },
  },
} as const satisfies CliFamily;

type Sub = keyof typeof CLI_FAMILY.sub;

export type GithubCmdDeps = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly control?: () => ControlService;
  readonly now?: () => number;
  /** This computer's keychain; absent, Home's 0600 secret files are used. */
  readonly keychain?: KeychainPort;
  /** How GitHub is reached; injected in tests, which point it at a fake. */
  readonly github?: GithubCommandHome["ports"];
  /** The lock of the Home running here, when one is (`runningLock`); injected in tests. */
  readonly lock?: (hangarRoot: string) => Pick<HangarLock, "url" | "port"> | undefined;
};

export type GithubOutput = { readonly lines: readonly string[]; readonly exitCode: number };

const USAGE = [
  "usage: crewhaus github status [--json]",
  "       crewhaus github connect [--json]",
  "       crewhaus github install [<con>] [--json]",
  "       crewhaus github sync <con>",
  "       crewhaus github refresh [--harness <h>]",
  "       crewhaus github disconnect <con> --confirm <app name>",
  "  Home's own GitHub App. Creating it and picking its repositories need a browser",
  "  sign-in to GitHub, so connect and install print the address of Home's GitHub page,",
  "  where both start. <h> is a harness id or its directory; without it, the current",
  "  directory.",
];

const WRITES: ReadonlySet<Sub> = new Set(["sync", "refresh", "disconnect"]);

const KIND: Readonly<Record<"sync" | "refresh" | "disconnect", string>> = {
  sync: "github.installations.sync",
  refresh: "github.leases.refresh",
  disconnect: "github.disconnect",
};

const exitFor = (code: ErrorCode): number =>
  (EXIT_FOR_ERROR as Readonly<Record<string, number>>)[code] ?? 1;

export async function runGithubCommand(
  argv: readonly string[],
  deps: GithubCmdDeps = {},
): Promise<GithubOutput> {
  const out = await githubLines(argv, deps);
  return { ...out, lines: out.lines.map(terminalSafe) };
}

/** Home's public address for webhooks as `github.status` has it, and in a line for a person. */
function webhooksOf(
  hangarRoot: string,
  now: number,
): Pick<GithubStatus, "address" | "addressNote"> & { readonly lines: readonly string[] } {
  const problem = webhookAddressProblem(hangarRoot);
  if (problem !== undefined) return { address: null, addressNote: problem, lines: [problem] };
  const read = readIngressSettings(hangarRoot);
  if (read.state !== "set") return { address: null, lines: [] };
  const { publicUrl, port } = read.ingress;
  const address = webhookAddressOf(hangarRoot, publicUrl, now);
  return { address, lines: [addressLine(address, port)] };
}

function addressLine(
  { url, checkedAt, reached }: NonNullable<GithubStatus["address"]>,
  port: number,
): string {
  if (reached === true)
    return `Webhooks come to ${url}. Home was reached there (checked ${checkedAt}).`;
  if (reached === null) {
    return checkedAt === null
      ? `Webhooks come to ${url}. Home has not checked yet that it is reached there.`
      : `Webhooks come to ${url}. Home has not checked since ${checkedAt} that it is reached there; it does every ten minutes while it runs.`;
  }
  return checkedAt === null
    ? `Webhooks come to ${url}. Home's record of whether it is reached there cannot be read.`
    : `Home could not be reached at ${url} (checked ${checkedAt}). Check that cloudflared runs on this computer and on no other, and that no other program uses port ${port}.`;
}

function statusLines(hangarRoot: string, json: boolean, now: number): GithubOutput {
  const byId = connectionsById(hangarRoot);
  if (typeof byId === "string")
    return { lines: [`github status: ${byId}`], exitCode: exitFor("unavailable") };
  const all = [...byId.values()].filter((c) => c.state !== "removed");
  const apps = all.filter((c) => c.kind === "github-app");
  const rows = apps.map((app) => ({
    connection: app.id,
    state: app.state,
    name: subjectOfCon(hangarRoot, app.id)?.label ?? app.id,
    installations: all
      .filter((i) => i.kind === "github-installation" && i.app === app.id)
      .map((i) => ({
        connection: i.id,
        state: i.state,
        account: subjectOfCon(hangarRoot, i.id)?.login ?? "",
      })),
  }));
  const { lines: webhooks, ...address } = webhooksOf(hangarRoot, now);
  if (json) return { lines: [jsonOut({ apps: rows, ...address })], exitCode: 0 };
  if (rows.length === 0) {
    return {
      lines: [
        "GitHub is not connected yet. Connect it on Home's GitHub page (Connections, GitHub).",
        "  try: crewhaus github connect",
        ...webhooks,
      ],
      exitCode: 0,
    };
  }
  return {
    lines: [
      ...rows.flatMap((app) => [
        `${app.connection}  ${app.state.padEnd(10)}  ${app.name}`,
        ...app.installations.map((i) => `  ${i.connection}  ${i.state.padEnd(10)}  ${i.account}`),
      ]),
      ...webhooks,
    ],
    exitCode: 0,
  };
}

/**
 * The address of Home's GitHub page, for a browser on this computer: the owner's own address
 * for Home when they set one, else loopback at the port Home runs on. It holds no key and no
 * sign-in link.
 */
async function pageLines(
  label: string,
  ask: GithubPageAsk,
  hangarRoot: string,
  deps: GithubCmdDeps,
  json: boolean,
): Promise<GithubOutput> {
  if ("problem" in ask) return { lines: [ask.problem], exitCode: exitFor("invalid") };
  if (ask.app !== undefined) {
    const byId = connectionsById(hangarRoot);
    if (typeof byId === "string") {
      return { lines: [`${label}: ${byId}`], exitCode: exitFor("unavailable") };
    }
    const app = byId.get(ask.app);
    if (app?.kind !== "github-app" || app.state === "removed") {
      return { lines: [`${label}: No GitHub App has that id.`], exitCode: exitFor("not_found") };
    }
  }
  const { loopbackBase, runningLock } = await import("./hangar-cmd");
  const lock = (deps.lock ?? runningLock)(hangarRoot);
  if (lock === undefined) {
    return { lines: [`${label}: ${HOME_NOT_RUNNING}`], exitCode: exitFor("unavailable") };
  }
  const read = readOwnerSettings(hangarRoot);
  const own = read.ok ? read.settings.baseUrl : undefined;
  const url = githubPageUrl(own ?? loopbackBase(lock.url, lock.port), ask.app);
  return { lines: json ? [jsonOut({ url })] : githubPageLines(url, "here"), exitCode: 0 };
}

async function githubLines(argv: readonly string[], deps: GithubCmdDeps): Promise<GithubOutput> {
  const sub = argv[0];
  if (sub === undefined || argv.includes("--help") || argv.includes("-h")) {
    return { lines: USAGE, exitCode: 0 };
  }
  if (!Object.hasOwn(CLI_FAMILY.sub, sub)) {
    throw new Error(
      `unknown github verb "${sub}" (expected: ${Object.keys(CLI_FAMILY.sub).join(" | ")})`,
    );
  }
  const verb = sub as Sub;
  const label = `github ${verb}`;
  const env = deps.env ?? process.env;
  const agentTool = env[AGENT_TOOL_ENV];
  if (WRITES.has(verb) && agentTool !== undefined && agentTool !== "") {
    return {
      lines: [`${label}: this command was started by an agent's tool; a person does this`],
      exitCode: EXIT_FOR_ERROR.forbidden,
    };
  }
  const args = parseArgs(label, argv.slice(1), CLI_FAMILY.sub[verb].flags);
  // Every verb speaks for one Home, which its records, its keys and its page's address are of.
  const asked = { command: label, cwd: deps.cwd };
  const refusal = homeRefusal(asked);
  if (refusal !== undefined) return { lines: [refusal], exitCode: exitFor("invalid") };
  const json = args.booleans.has("json");
  const hangarRoot = resolveHangarRoot(env);
  if (verb === "status") return statusLines(hangarRoot, json, (deps.now ?? Date.now)());
  const ask = githubPageAsk(["github", verb, ...args.positional]);
  if (ask !== undefined) return pageLines(label, ask, hangarRoot, deps, json);
  const opts: DaemonCommandOptions = {
    ...(deps.env !== undefined ? { env: deps.env } : {}),
    ...(deps.cwd !== undefined ? { cwd: deps.cwd } : {}),
  };
  const entries = () => {
    try {
      return openHangarRegistry({ env }).list();
    } catch {
      return [];
    }
  };
  const registered = () => entries().map((e) => ({ id: e.id, dir: e.dir }));
  // Live: registered, not retired, and still on disk.
  const live = () =>
    entries()
      .filter((e) => e.archived === undefined && existsSync(e.dir))
      .map((e) => ({ id: e.id, dir: e.dir }));
  const home: GithubCommandHome = {
    hangarRoot,
    secrets: await githubAccess(hangarRoot, asked, deps.keychain).secrets(),
    ports: deps.github ?? {},
    ...(deps.now !== undefined ? { now: deps.now } : {}),
    harnesses: live,
    registered,
    listUnreadable: () => openHangarRegistry({ env }).unreadable(),
    // Whoever runs this is at Home's own computer.
    paths: true,
    homeOrigin: "http://127.0.0.1",
  };
  let plan: ProjectPlan;
  let target: string | undefined;
  let ledger: "workspace" | { readonly harness: string } = "workspace";
  if (verb === "refresh") {
    const harness = resolveHarness(args.values.get("harness")?.[0], opts);
    const id = harnessIdOf(harness.dir, opts) ?? harness.dir;
    target = `home/harness/${id}`;
    ledger = { harness: harness.dir };
    plan = githubCommands().refresh(home, { id, dir: harness.dir });
  } else {
    const con = args.positional[0];
    if (con === undefined || args.positional.length > 1) {
      throw new Error(`${label}: name the connection, con_… (see crewhaus github status)`);
    }
    target = `home/connection/${con}`;
    if (verb === "sync") plan = githubCommands().sync(home, con);
    else {
      const confirm = args.values.get("confirm")?.[0] ?? "";
      plan = githubCommands().disconnect(home, con, confirm);
    }
  }
  if (!plan.ok) {
    const r = plan.refusal;
    return {
      lines: [
        `${label}: ${r.message}`,
        ...(r.verb !== undefined && r.verb !== null ? [`  try: ${r.verb}`] : []),
      ],
      exitCode: exitFor(r.code),
    };
  }
  const control = deps.control?.() ?? directControl(opts);
  const answer = await control.commands.submit<Record<string, unknown>>(
    {
      kind: KIND[verb as "sync" | "refresh" | "disconnect"],
      ...(target !== undefined ? { target } : {}),
      ledger,
      via: "cli",
      ...(verb === "disconnect"
        ? { body: { confirmName: args.values.get("confirm")?.[0] ?? "" } }
        : {}),
    },
    plan.effect,
  );
  if (!answer.ok) {
    return {
      lines: [`${label}: ${answer.refusal.message}`],
      exitCode: exitFor(answer.refusal.code),
    };
  }
  const receipt = answer.receipt;
  const value = answer.replayed ? undefined : answer.value;
  if (json) {
    return {
      lines: [jsonOut({ receipt, ...(value ?? {}) })],
      exitCode: receipt.state === "succeeded" ? 0 : EXIT_FOR_ERROR.unavailable,
    };
  }
  // What GitHub or the secret store did not confirm is named before anything else.
  const open = unfinishedLines(receipt.effects).map((line) => `  ${line}`);
  if (receipt.state !== "succeeded") {
    const problem = typeof value?.["problem"] === "string" ? `: ${value["problem"]}` : "";
    return {
      lines: [`${label}: not done${problem}`, ...open, `  receipt ${receipt.id}`],
      exitCode: EXIT_FOR_ERROR.unavailable,
    };
  }
  const next = typeof value?.["next"] === "string" ? [value["next"] as string] : [];
  return {
    lines: [`${label}: done`, ...open, ...next, `  receipt ${receipt.id}`],
    exitCode: 0,
  };
}
