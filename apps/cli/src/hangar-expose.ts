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
import {
  type IngressSettings,
  type IngressSettingsRead,
  type LocalIdentity,
  TUNNEL_NAME_RE,
  ownerSettingsProblem,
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
import { jsonOut, printableLines } from "./printable";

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
    return "needs --hostname <h> and --zone <z> (or --off for Home to stop listening there)";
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

async function expose(args: FamilyArgs, deps: ExposeDeps): Promise<ExposeOutput> {
  const off = args.booleans.has("off");
  if (args.positional.length > 0) {
    throw new Error(`${LABEL}: unexpected argument "${args.positional[0]}"`);
  }
  if (off && args.values.size > 0) {
    throw new Error(`${LABEL}: --off takes no name: Home stops listening at the address it has`);
  }
  const names = off ? undefined : namesOf(args);
  if (typeof names === "string") return refused("invalid", names);
  const env = deps.env ?? process.env;
  const owner = homeOwnerCheck(env, {
    ...(deps.identity !== undefined ? { identity: deps.identity } : {}),
  });
  if (!owner.ok) return refused("forbidden", owner.reason);
  const hangarRoot = resolveHangarRoot(env);
  const problem = ownerSettingsProblem(hangarRoot);
  if (problem !== undefined) return refused("invalid", problem);
  const json = args.booleans.has("json");
  const read = readIngressSettings(hangarRoot);
  if (names === undefined) return close(hangarRoot, read, env, deps, json);
  return open(names, hangarRoot, read, env, deps, json);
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
    const prompt =
      deps.prompt ?? ((text: string) => void process.stderr.write(printableLines(text)));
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

/** Home's settings say something else of the address than when this command read them. */
const changedMeanwhile = (): ServiceSetupError =>
  new ServiceSetupError(
    "harness",
    "Home's public address was changed while this ran, so its settings stay as they are now.",
    { code: "in_use" },
  );

type Opened =
  | { readonly applied: HomeIngressResult }
  | {
      readonly problem: ReturnType<typeof cloudflareRefusal>;
      readonly done: AppliedChange[];
      /** Cloudflare said no to the step that failed, so that step changed nothing. */
      readonly answeredNo: boolean;
    };

async function open(
  names: Names,
  hangarRoot: string,
  read: IngressSettingsRead,
  env: Readonly<Record<string, string | undefined>>,
  deps: ExposeDeps,
  json: boolean,
): Promise<ExposeOutput> {
  const before = read.state === "set" ? read.ingress : undefined;
  const auth = await cloudflareAuth(env, deps, json);
  if (!("apiToken" in auth)) return auth;
  const port = before?.port ?? (await freePort(deps.probePort ?? defaultPortProbe));
  if (port === undefined) {
    return refused(
      "unavailable",
      `every port from ${FIRST_PORT} to ${LAST_PORT} is in use, and Home's webhook listener needs one; free one, then run this again`,
    );
  }
  const ours =
    before?.publicUrl === `https://${names.hostname}` &&
    (before.tunnel ?? names.tunnel) === names.tunnel;
  let plan: HomeIngressPlan;
  try {
    plan = await planHomeIngress(auth, { ...names, port, ours }, deps.cloudflare);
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
    // Somebody may have run this, or --off, since it read the settings: theirs stands.
    const asRead = (): void => {
      const now = readIngressSettings(hangarRoot);
      if (Bun.deepEquals(now, read) || Bun.deepEquals(now, { state: "set", ingress })) return;
      throw changedMeanwhile();
    };
    try {
      asRead();
      const applied = await applyHomeIngress(auth, plan, deps.cloudflare, (c) => done.push(c));
      asRead();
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
        value: { problem: cloudflareRefusal(err), done, answeredNo: saidNo(err) },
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
      ...unfinishedLines(hangarRoot, ingress, value),
      `receipt ${receipt.id}`,
    );
  }
  const { applied } = value;
  const shown = await showConnector(auth, plan, applied, deps, json);
  const next = [...connectorLines(applied, shown), ...appLines(hangarRoot, ingress, before)];
  const old = before !== undefined && leftOf(before, ingress).length > 0 ? before : undefined;
  if (json) {
    const view = {
      receipt,
      address: ingress.publicUrl,
      tunnel,
      port,
      connector: applied.needsConnector ? "needed" : "attached",
      next,
      ...(old !== undefined ? leftView(old, ingress) : {}),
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
            ingress,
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
      `The tunnel ${tunnel} has a connector already. It has to run on this computer, and on no other, to reach Home.`,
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

type Left = {
  readonly kind: "rules" | "dns-record" | "connector";
  readonly name: string;
  readonly line: string;
  /** What has to hold before it may go. */
  readonly onlyIf?: string;
};

/**
 * What an address leaves in the owner's Cloudflare account, by name. What `now`, the address
 * Home has instead, still needs is not among it.
 */
function leftOf(was: IngressSettings, now?: IngressSettings): readonly Left[] {
  const { hostname } = new URL(was.publicUrl);
  const { tunnel } = was;
  const sameHost = now?.publicUrl === was.publicUrl;
  const sameTunnel = now !== undefined && now.tunnel === tunnel;
  const onlyIf = "the tunnel serves nothing else";
  return [
    ...(sameHost && (sameTunnel || tunnel === undefined)
      ? []
      : [
          {
            kind: "rules" as const,
            name: hostname,
            line: `the two rules for ${hostname} in ${tunnel !== undefined ? `the tunnel ${tunnel}` : "the tunnel that serves it"}`,
          },
        ]),
    ...(sameHost
      ? []
      : [{ kind: "dns-record" as const, name: hostname, line: `the DNS record ${hostname}` }]),
    ...(sameTunnel || tunnel === undefined
      ? []
      : [
          {
            kind: "connector" as const,
            name: tunnel,
            onlyIf,
            line: `the connector of the tunnel ${tunnel}, if ${onlyIf}`,
          },
        ]),
  ];
}

/** The same as data: the names, and where the address leads until they are gone. */
const leftView = (was: IngressSettings, now?: IngressSettings) => ({
  left: leftOf(was, now).map(({ line: _line, ...left }) => left),
  stillLeadsTo:
    now?.publicUrl === was.publicUrl ? null : { address: was.publicUrl, port: was.port },
});

/** What is left, after what the address does until it is gone. */
const leftLines = (
  was: IngressSettings,
  heading: string,
  now?: IngressSettings,
  leads = "still leads",
): readonly string[] => [
  ...(now?.publicUrl === was.publicUrl
    ? []
    : [
        `Until these are gone, ${was.publicUrl}/hooks/ ${leads} to port ${was.port} of this computer while cloudflared runs: whatever listens there next gets what is sent.`,
      ]),
  heading,
  ...leftOf(was, now).map(({ line }) => `  ${line}`),
];

/** Cloudflare answered with a refusal; an error of its own, or none, says less. */
function saidNo(err: unknown): boolean {
  const status = err instanceof ServiceSetupError ? err.options.status : undefined;
  return status !== undefined && status >= 400 && status < 500;
}

/** Where a command that ended half way leaves Home, and what it left at Cloudflare. */
function unfinishedLines(
  hangarRoot: string,
  ingress: IngressSettings,
  { done, answeredNo }: Extract<Opened, { readonly done: AppliedChange[] }>,
): readonly string[] {
  const read = readIngressSettings(hangarRoot);
  const now = read.state === "set" ? read.ingress : undefined;
  const lines = [
    now?.publicUrl === ingress.publicUrl
      ? "Home keeps the address as it was. Run the same command again to finish."
      : "Home has not opened the address. Run the same command again to finish.",
  ];
  // The steps are the tunnel, its rules, then the DNS record: without rules nothing leads here.
  if (done.length === 0 || (done.length === 1 && answeredNo)) return lines;
  if (leftOf(ingress, now).length === 0) return lines;
  return [
    ...lines,
    ...leftLines(
      ingress,
      "If you do not finish, remove what there is of these at Cloudflare:",
      now,
      done.length > 2 ? "still leads" : "can lead",
    ),
  ];
}

async function close(
  hangarRoot: string,
  read: IngressSettingsRead,
  env: Readonly<Record<string, string | undefined>>,
  deps: ExposeDeps,
  json: boolean,
): Promise<ExposeOutput> {
  if (read.state === "absent") {
    // Nothing was asked of Cloudflare, so what is there is not known, and not said to be nothing.
    const note =
      "What an earlier crewhaus hangar expose set up at Cloudflare stays there until you remove it; its receipt names it.";
    const view = { address: null, left: null, stillLeadsTo: null, note };
    return {
      lines: json ? [jsonOut(view)] : ["Home has no public address.", note],
      exitCode: 0,
    };
  }
  const answer = await submit(env, deps, undefined, async () => {
    // Read again: what goes is the address that is there now.
    const held = readIngressSettings(hangarRoot);
    const was = held.state === "set" ? held.ingress : undefined;
    writeOwnerBlock(hangarRoot, "ingress", undefined);
    const effect: ReceiptEffect = {
      kind: "settings",
      ref: INGRESS_SETTINGS_REF,
      status: "done",
      observed:
        was !== undefined
          ? `Home stops listening at ${was.publicUrl}; it still leads to port ${was.port} until its rules and DNS record at Cloudflare are gone`
          : "Home stops listening",
    };
    return { effects: [effect], value: was };
  });
  if (!answer.ok) return refused(answer.refusal.code, answer.refusal.message);
  const receipt: CommandReceipt = answer.receipt;
  const was = answer.replayed ? undefined : answer.value;
  if (json) {
    const left = was !== undefined ? leftView(was) : { left: null, stillLeadsTo: null };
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
