/**
 * `crewhaus hangar expose`: a public address for Home's webhooks, through a tunnel in the
 * owner's own Cloudflare account, and `--off` for Home to stop listening there.
 *
 * - The names are checked, and the person is this Home's owner, before anything is asked of
 *   Cloudflare. What the account already has is kept: a host name, DNS record or tunnel that
 *   serves something else is refused before the first write (`home-ingress.ts`).
 * - The Cloudflare token comes from the shell's `CLOUDFLARE_API_TOKEN` or a prompt that shows
 *   nothing. No flag and no file in this folder gives it, and it is not kept.
 * - The command that runs the tunnel's connector carries a live credential, so it goes
 *   straight to the terminal, only when there is one: never into what this verb returns, its
 *   `--json`, its receipt or a warning. Nothing here installs or starts `cloudflared`.
 * - Every change is one receipted command, which names the address and never a token.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type IngressSettings,
  type LocalIdentity,
  SETTINGS_FILENAME,
  TUNNEL_NAME_RE,
  readIngressSettings,
  writeOwnerBlock,
} from "@crewhaus/access-control";
import {
  type CommandReceipt,
  EXIT_FOR_ERROR,
  type ErrorCode,
  type ReceiptEffect,
} from "@crewhaus/control-contract";
import {
  type ControlService,
  INGRESS_SETTINGS_REF,
  INGRESS_SET_KIND,
  ingressSetBody,
  outcomeOf,
} from "@crewhaus/control-service";
import { connectionsById, settingsPageOf, subjectOfCon } from "@crewhaus/github-app";
import { resolveHangarRoot } from "@crewhaus/harness-registry";
import { type PortProbe, defaultPortProbe } from "@crewhaus/harness-supervisor";
import { terminalSafe } from "@crewhaus/run-inspect";
import {
  type AppliedChange,
  type CloudflareAuth,
  type CloudflareDeps,
  type HomeIngressPlan,
  type HomeIngressResult,
  ServiceSetupError,
  applyHomeIngress,
  connectorInstallHint,
  getTunnelToken,
  planHomeIngress,
} from "@crewhaus/service-setup";
import { directControl } from "./daemon-cmd";
import { type FamilyArgs, parseFamilyArgs } from "./family-args";
import { CLOUDFLARE_TOKEN_ENV, cloudflareTokenDotenvRefusal } from "./hangar-env";
import { hideTypedInput, stdinReader } from "./hidden-input";
import { homeOwnerCheck } from "./owner-check";
import { jsonOut } from "./printable";

export const EXPOSE_FLAGS = {
  hostname: "value",
  zone: "value",
  tunnel: "value",
  off: "boolean",
  json: "boolean",
} as const;

export type ExposeDeps = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The folder whose `.env*` files may not give the token; `process.cwd()` by default. */
  readonly cwd?: string;
  readonly readFile?: (path: string) => string | undefined;
  readonly identity?: LocalIdentity;
  readonly control?: () => ControlService;
  /** How Cloudflare is reached; injected in tests, which point it at a fake. */
  readonly cloudflare?: CloudflareDeps;
  /** Where the connector's command goes: the terminal itself, never what is returned. */
  readonly terminal?: (line: string) => void;
  readonly stdinIsTTY?: boolean;
  readonly stdoutIsTTY?: boolean;
  readonly prompt?: (text: string) => void;
  /** Stops typed characters from showing; answers how to undo it, or `undefined`. */
  readonly hideInput?: () => (() => void) | undefined;
  /** One typed line. */
  readonly readLine?: () => Promise<string | undefined>;
  readonly probePort?: PortProbe;
};

export type ExposeOutput = { readonly lines: readonly string[]; readonly exitCode: number };

const LABEL = "hangar expose";
const FIRST_PORT = 4210;
const LAST_PORT = 4229;
const TOKEN_NEEDS =
  "It needs Account · Cloudflare Tunnel · Edit, Zone · DNS · Edit and Zone · Zone · Read.";

const exitFor = (code: ErrorCode): number =>
  (EXIT_FOR_ERROR as Readonly<Record<string, number>>)[code] ?? 1;

const refused = (code: ErrorCode, ...lines: readonly string[]): ExposeOutput => ({
  lines: lines.map((line, i) => (i === 0 ? `${LABEL}: ${line}` : `  ${line}`)),
  exitCode: exitFor(code),
});

export async function runHangarExpose(
  argv: readonly string[],
  deps: ExposeDeps = {},
): Promise<ExposeOutput> {
  const out = await expose(parseFamilyArgs(LABEL, argv, EXPOSE_FLAGS), deps);
  return { ...out, lines: out.lines.map(terminalSafe) };
}

// ---------------------------------------------------------------------------
// The names
// ---------------------------------------------------------------------------

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** A DNS name of two labels or more; its last one starts with a letter, so no IP address is one. */
function isDnsName(name: string): boolean {
  const labels = name.split(".");
  return (
    name.length <= 253 &&
    labels.length >= 2 &&
    labels.every((label) => LABEL_RE.test(label)) &&
    /^[a-z]/.test(labels.at(-1) ?? "")
  );
}

type Names = { readonly hostname: string; readonly zone: string; readonly tunnel: string };

/** The three names, checked; or what is wrong, in one line. */
function namesOf(args: FamilyArgs): Names | string {
  const given = (flag: string) => args.values.get(flag)?.[0];
  const [host, zoneName] = [given("hostname"), given("zone")];
  if (host === undefined || zoneName === undefined) {
    return "needs --hostname <h> and --zone <z> (or --off to close the address)";
  }
  const hostname = host.toLowerCase();
  const zone = zoneName.toLowerCase();
  if (!isDnsName(zone)) return "--zone is a domain in your Cloudflare account, like example.com";
  if (!isDnsName(hostname)) {
    return "--hostname is a host name alone, like hooks.example.com: no scheme, port, path, * or IP address";
  }
  if (!hostname.endsWith(`.${zone}`)) {
    return `--hostname must be a name under ${zone}, like hooks.${zone}`;
  }
  const tunnel = given("tunnel") ?? `crewhaus-${hostname.replaceAll(".", "-")}`.slice(0, 63);
  if (!TUNNEL_NAME_RE.test(tunnel)) {
    return "--tunnel takes letters, digits, '.', '_' and '-', at most 63";
  }
  return { hostname, zone, tunnel };
}

/** Why the owner's settings cannot be changed here: the file is there and is no JSON object. */
function settingsProblem(hangarRoot: string): string | undefined {
  const path = join(hangarRoot, SETTINGS_FILENAME);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return `${path} cannot be read as JSON; fix it by hand first`;
  }
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? undefined
    : `${path} is not a JSON object; fix it by hand first`;
}

async function expose(args: FamilyArgs, deps: ExposeDeps): Promise<ExposeOutput> {
  const off = args.booleans.has("off");
  if (args.positional.length > 0) {
    throw new Error(`${LABEL}: unexpected argument "${args.positional[0]}"`);
  }
  if (off && args.values.size > 0) {
    throw new Error(`${LABEL}: --off closes the address there is; it takes no name`);
  }
  const names = off ? undefined : namesOf(args);
  if (typeof names === "string") return refused("invalid", names);
  const env = deps.env ?? process.env;
  const owner = homeOwnerCheck(env, {
    ...(deps.identity !== undefined ? { identity: deps.identity } : {}),
  });
  if (!owner.ok) return refused("forbidden", owner.reason);
  const hangarRoot = resolveHangarRoot(env);
  const problem = settingsProblem(hangarRoot);
  if (problem !== undefined) return refused("invalid", problem);
  const json = args.booleans.has("json");
  const read = readIngressSettings(hangarRoot);
  if (names === undefined) return close(hangarRoot, read, env, deps, json);
  return open(names, hangarRoot, read.state === "set" ? read.ingress : undefined, env, deps, json);
}

/** The one command a change is made by, its receipt written first. */
function submit<T>(
  env: Readonly<Record<string, string | undefined>>,
  deps: ExposeDeps,
  ingress: IngressSettings | undefined,
  run: () => Promise<{
    readonly failed?: true;
    readonly effects: readonly ReceiptEffect[];
    readonly value: T;
  }>,
) {
  const control =
    deps.control?.() ??
    directControl({ env, ...(deps.identity !== undefined ? { identity: deps.identity } : {}) });
  return control.commands.submit<T>(
    {
      kind: INGRESS_SET_KIND,
      target: INGRESS_SETTINGS_REF,
      body: ingressSetBody(ingress),
      ledger: "workspace",
      via: "cli",
    },
    async () => {
      const { failed, effects, value } = await run();
      return {
        settle:
          failed === true
            ? { state: "failed", outcome: outcomeOf("unavailable"), effects }
            : { state: "succeeded", effects },
        value,
      };
    },
  );
}

// ---------------------------------------------------------------------------
// Opening
// ---------------------------------------------------------------------------

/** The Cloudflare token, from the shell or typed with nothing shown; or why there is none. */
async function cloudflareAuth(
  env: Readonly<Record<string, string | undefined>>,
  deps: ExposeDeps,
  json: boolean,
): Promise<CloudflareAuth | ExposeOutput> {
  const fromFile = cloudflareTokenDotenvRefusal({
    cwd: deps.cwd ?? process.cwd(),
    ...(deps.readFile !== undefined ? { readFile: deps.readFile } : {}),
  });
  if (fromFile !== undefined) return refused("invalid", fromFile);
  let token = env[CLOUDFLARE_TOKEN_ENV]?.trim() ?? "";
  if (token === "") {
    const how = [`run \`export ${CLOUDFLARE_TOKEN_ENV}=<token>\` first.`, TOKEN_NEEDS] as const;
    if (json || !(deps.stdinIsTTY ?? process.stdin.isTTY === true)) {
      return refused("invalid", `no Cloudflare API token: ${how[0]}`, how[1]);
    }
    const show = (deps.hideInput ?? hideTypedInput)();
    if (show === undefined) {
      return refused("invalid", `this terminal can't hide a typed token: ${how[0]}`, how[1]);
    }
    const reader = deps.readLine === undefined ? stdinReader() : undefined;
    const prompt = deps.prompt ?? ((text: string) => void process.stderr.write(text));
    try {
      prompt(`${TOKEN_NEEDS}\nCloudflare API token (not shown): `);
      token = (await (deps.readLine ?? reader?.read)?.())?.trim() ?? "";
      prompt("\n");
    } finally {
      reader?.close();
      show();
    }
    if (token === "") return refused("invalid", "no Cloudflare API token was given");
  }
  // Checked here, so that no request is made of a value that cannot be one, nor says it.
  if (!/^[\x21-\x7e]+$/.test(token)) {
    return refused("invalid", "that Cloudflare API token holds characters no token has");
  }
  return { apiToken: token };
}

/** The first port Home's own listener can take. Once chosen, the block keeps it. */
async function freePort(probe: PortProbe): Promise<number | undefined> {
  for (let port = FIRST_PORT; port <= LAST_PORT; port++) if (await probe(port)) return port;
  return undefined;
}

/** What Cloudflare said, and the way on it names. */
function cloudflareRefusal(err: unknown): { readonly code: ErrorCode; readonly lines: string[] } {
  const message = err instanceof Error ? err.message : String(err);
  const { fix, code } = err instanceof ServiceSetupError ? err.options : {};
  return {
    code: code === "in_use" || code === "config_src_local" ? "conflict" : "unavailable",
    lines: [message, ...(fix !== undefined ? [`Fix: ${fix}`] : [])],
  };
}

type Opened =
  | { readonly applied: HomeIngressResult }
  | { readonly problem: ReturnType<typeof cloudflareRefusal>; readonly done: AppliedChange[] };

async function open(
  names: Names,
  hangarRoot: string,
  before: IngressSettings | undefined,
  env: Readonly<Record<string, string | undefined>>,
  deps: ExposeDeps,
  json: boolean,
): Promise<ExposeOutput> {
  const auth = await cloudflareAuth(env, deps, json);
  if (!("apiToken" in auth)) return auth;
  const port = before?.port ?? (await freePort(deps.probePort ?? defaultPortProbe));
  if (port === undefined) {
    return refused(
      "unavailable",
      `every port from ${FIRST_PORT} to ${LAST_PORT} is in use, and Home's webhook listener needs one; free one, then run this again`,
    );
  }
  let plan: HomeIngressPlan;
  try {
    plan = await planHomeIngress(auth, { ...names, port }, deps.cloudflare);
  } catch (err) {
    const { code, lines } = cloudflareRefusal(err);
    return refused(code, ...lines, "Nothing was changed.");
  }
  const { hostname, zone, tunnel } = names;
  const ingress: IngressSettings = { publicUrl: `https://${hostname}`, port, tunnel };
  const answer = await submit<Opened>(env, deps, ingress, async () => {
    const done: AppliedChange[] = [];
    const effects = (): ReceiptEffect[] =>
      done
        .filter((change) => change.outcome !== "unchanged")
        .map(({ summary, outcome }) => ({
          kind: "cloudflare",
          status: "done",
          observed: `${summary} ${outcome}`,
        }));
    try {
      const applied = await applyHomeIngress(auth, plan, deps.cloudflare, (c) => done.push(c));
      writeOwnerBlock(hangarRoot, "ingress", ingress);
      const observed = `${hostname} in the zone ${zone}, through the tunnel ${tunnel} to port ${port}`;
      return {
        effects: [
          ...effects(),
          { kind: "settings", ref: INGRESS_SETTINGS_REF, status: "done", observed },
        ],
        value: { applied },
      };
    } catch (err) {
      return {
        failed: true,
        effects: effects(),
        value: { problem: cloudflareRefusal(err), done },
      };
    }
  });
  if (!answer.ok) return refused(answer.refusal.code, answer.refusal.message);
  const { receipt } = answer;
  const value = answer.replayed ? undefined : answer.value;
  if (value === undefined) {
    return refused("unavailable", "not done; run it again", `receipt ${receipt.id}`);
  }
  if ("problem" in value) {
    const { code, lines } = value.problem;
    const made = value.done.map(
      (change) => `Done before that: ${change.summary}, ${change.outcome}`,
    );
    return refused(
      code,
      ...lines,
      ...made,
      "Home has not opened the address. Run the same command again to finish.",
      `receipt ${receipt.id}`,
    );
  }
  const { applied } = value;
  const shown = await showConnector(auth, plan, applied, deps, json);
  const next = [...connectorLines(applied, shown), ...appLines(hangarRoot, ingress, before)];
  const old = before !== undefined && before.publicUrl !== ingress.publicUrl ? before : undefined;
  if (json) {
    const view = {
      receipt,
      address: ingress.publicUrl,
      tunnel,
      port,
      connector: applied.needsConnector ? "needed" : "attached",
      next,
      ...(old !== undefined ? leftView(old) : {}),
    };
    return { lines: [jsonOut(view)], exitCode: 0 };
  }
  return {
    lines: [
      `Home's public address for webhooks is ${ingress.publicUrl}. Only /hooks/ answers there.`,
      "Home listens for them within a few seconds when it is running, else when it starts.",
      ...next,
      ...(old !== undefined
        ? leftLines(
            old,
            "The address before this one is still set up at Cloudflare, for you to remove there:",
          )
        : []),
      "Home looks every ten minutes whether the address reaches it: crewhaus github status says so.",
      "For Home to stop listening there: crewhaus hangar expose --off",
      `  receipt ${receipt.id}`,
    ],
    exitCode: 0,
  };
}

type Shown = "attached" | "shown" | "not-a-terminal" | { readonly failed: string };

/** Write the connector's command to the terminal, when one is needed and there is one. */
async function showConnector(
  auth: CloudflareAuth,
  plan: HomeIngressPlan,
  applied: HomeIngressResult,
  deps: ExposeDeps,
  json: boolean,
): Promise<Shown> {
  if (!applied.needsConnector) return "attached";
  if (json || !(deps.stdoutIsTTY ?? process.stdout.isTTY === true)) return "not-a-terminal";
  let token: string;
  try {
    token = await getTunnelToken(auth, plan.accountId, applied.tunnelId, deps.cloudflare);
  } catch (err) {
    return { failed: cloudflareRefusal(err).lines.join(" ") };
  }
  // It becomes one word of a command a person runs, so it is held to a token's characters.
  if (!/^[A-Za-z0-9+/=._-]+$/.test(token)) return { failed: "Cloudflare's answer is no token." };
  const write = deps.terminal ?? ((line: string) => void process.stdout.write(`${line}\n`));
  for (const line of connectorInstallHint(token)) write(line);
  write("");
  return "shown";
}

function connectorLines(applied: HomeIngressResult, shown: Shown): readonly string[] {
  const tunnel = applied.tunnelName;
  if (shown === "attached") {
    return [
      `The tunnel ${tunnel} has a connector already. It has to run on this computer to reach Home.`,
    ];
  }
  const waits = `Nothing reaches Home until cloudflared runs on this computer for the tunnel ${tunnel}`;
  if (shown === "shown") return [`${waits}: the command for it is above.`];
  const again = "Run the same command in a terminal to see the command for it.";
  return shown === "not-a-terminal"
    ? [`${waits}. ${again}`]
    : [`${waits}. The command for it could not be made: ${shown.failed} ${again}`];
}

/** What the new address means for the GitHub Apps Home has. */
function appLines(
  hangarRoot: string,
  { publicUrl }: IngressSettings,
  before: IngressSettings | undefined,
): readonly string[] {
  const byId = connectionsById(hangarRoot);
  if (typeof byId === "string") return [`Home's GitHub Apps could not be read: ${byId}`];
  return [...byId.values()]
    .filter((c) => c.kind === "github-app" && c.state !== "removed")
    .flatMap((app) => {
      const subject = subjectOfCon(hangarRoot, app.id);
      const name = subject?.label ?? app.id;
      if (app.webhooks !== true) {
        return [
          `${name} stays on a check every fifteen minutes; an app connected from now on gets webhooks.`,
        ];
      }
      if (before?.publicUrl === publicUrl) return [];
      const page = settingsPageOf(app, subject) ?? "the app's settings on GitHub";
      return [
        `${name}: in ${page}, set the webhook URL to ${publicUrl}/hooks/github/${app.id}`,
        `  Until then, crewhaus github sync ${app.id} brings changes in: Home cannot see which address the app still sends to.`,
      ];
    });
}

// ---------------------------------------------------------------------------
// Stopping
// ---------------------------------------------------------------------------

type Left = { readonly kind: string; readonly name: string; readonly line: string };

/** What an address leaves in the owner's Cloudflare account, by name. */
function leftOf({ publicUrl, tunnel }: IngressSettings): readonly Left[] {
  const { hostname } = new URL(publicUrl);
  return [
    {
      kind: "rules",
      name: hostname,
      line: `the two rules for ${hostname} in ${tunnel !== undefined ? `the tunnel ${tunnel}` : "the tunnel that serves it"}`,
    },
    { kind: "dns-record", name: hostname, line: `the DNS record ${hostname}` },
    ...(tunnel !== undefined
      ? [
          {
            kind: "connector",
            name: tunnel,
            line: `the connector of the tunnel ${tunnel}, if that tunnel serves nothing else`,
          },
        ]
      : []),
  ];
}

/** The same as data: the names, and where the address leads until they are gone. */
const leftView = (ingress: IngressSettings) => ({
  left: leftOf(ingress).map(({ kind, name }) => ({ kind, name })),
  stillLeadsTo: { address: ingress.publicUrl, port: ingress.port },
});

/** What is left, after what the address does until it is gone. */
const leftLines = (ingress: IngressSettings, heading: string): readonly string[] => [
  `Until these are gone, ${ingress.publicUrl}/hooks/ still leads to port ${ingress.port} of this computer while cloudflared runs: whatever listens there next gets what is sent.`,
  heading,
  ...leftOf(ingress).map(({ line }) => `  ${line}`),
];

async function close(
  hangarRoot: string,
  read: ReturnType<typeof readIngressSettings>,
  env: Readonly<Record<string, string | undefined>>,
  deps: ExposeDeps,
  json: boolean,
): Promise<ExposeOutput> {
  if (read.state === "absent") {
    const line = "Home has no public address.";
    const view = { address: null, left: [], stillLeadsTo: null };
    return { lines: json ? [jsonOut(view)] : [line], exitCode: 0 };
  }
  const answer = await submit(env, deps, undefined, async () => {
    writeOwnerBlock(hangarRoot, "ingress", undefined);
    const effect: ReceiptEffect = {
      kind: "settings",
      ref: INGRESS_SETTINGS_REF,
      status: "done",
      observed: read.state === "set" ? `closed ${read.ingress.publicUrl}` : "closed",
    };
    return { effects: [effect], value: undefined };
  });
  if (!answer.ok) return refused(answer.refusal.code, answer.refusal.message);
  const receipt: CommandReceipt = answer.receipt;
  const was = read.state === "set" ? read.ingress : undefined;
  if (json) {
    const left = was !== undefined ? leftView(was) : { left: [], stillLeadsTo: null };
    const view = { receipt, address: null, ...left };
    return { lines: [jsonOut(view)], exitCode: 0 };
  }
  return {
    lines: [
      "Home stops listening for webhooks, within a few seconds when it is running, and checks GitHub every fifteen minutes instead.",
      ...(was !== undefined
        ? leftLines(was, "Left in your Cloudflare account, for you to remove there:")
        : [
            "Its settings named no address Home could use. Any tunnel rule or DNS record made for one is still at Cloudflare.",
          ]),
      `  receipt ${receipt.id}`,
    ],
    exitCode: 0,
  };
}
