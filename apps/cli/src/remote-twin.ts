/**
 * Every verb an operation names as its CLI twin runs against a remote Home with
 * `--server <url>`, or with `CREWHAUS_SERVER` set: `crewhaus daemon pause <h> --server
 * https://home.example` is that Home's `controls.pause`, sent with the personal token
 * `crewhaus login` kept for it, and Home's own checks decide it.
 *
 * - The command line is matched against the operation table's twins with `parseTwin`, and
 *   the request is built from the twin's params through one closed table: nothing from the
 *   command line reaches a request any other way. A twin that does not run against a Home
 *   elsewhere is listed in {@link REMOTE_UNSUPPORTED} and answered with why, and with what
 *   does it.
 * - Each command is exactly one request. A command that writes a receipt carries an
 *   `Idempotency-Key`, the one given with `--idempotency-key` or a fresh one, and goes
 *   through the control service's client head (`wireClientControl`), which carries nothing
 *   out on this computer. A read sends no key.
 * - What Home answers is printed at this module's one exit, with every display control
 *   escaped (`./printable`): its words and the twin it names on a refusal, `Done`,
 *   `Accepted` or `Not done` with the receipt's id, what went wrong, what was left undone
 *   (a token that stays valid, and until when) and what to do next, or the body of a read.
 * - `--dir` names a folder on this computer and is refused. A Home that cannot be reached
 *   is named, with the same command to run on Home's computer.
 *
 * With only `CREWHAUS_SERVER` set, a verb runs remotely when its noun and verb are a
 * twin's; any other sub-verb (starting Home, opening it, a verb with no twin) runs here,
 * and so does every command Home runs as a job (`CREWHAUS_HOME_JOB` set): a job acts on
 * the Home that started it. An explicit `--server` on a twinned noun always runs
 * remotely, or says why it cannot.
 *
 * A command that writes a receipt is refused before anything is sent when an agent's tool
 * started it (`CREWHAUS_AGENT_TOOL`), or when Home runs it as a job for someone it did not
 * decide is the owner: a person makes these changes, as the local verbs require.
 *
 * Side-effect free on import; every I/O comes through {@link RemoteTwinDeps}.
 */
import {
  CLI_VERBS,
  type CliTwin,
  type CommandReceipt,
  EXIT_FOR_ERROR,
  EXIT_FOR_REJECTED_RECEIPT,
  type ErrorCode,
  IDEMPOTENCY_VALUE_RE,
  IDEMPOTENT_REPLAYED_HEADER,
  OPERATIONS,
  type OperationRow,
  formatRef,
  mintUlid,
  parseTwin,
} from "@crewhaus/control-contract";
import { type CallAnswer, type HangarClient, createClient } from "@crewhaus/control-contract/http";
import {
  type RemoteSubmit,
  type SubmitRequest,
  openLines,
  wireClientControl,
} from "@crewhaus/control-service";
import { resolveHangarRoot } from "@crewhaus/harness-registry";
import { HOME_JOB_ENV } from "@crewhaus/harness-supervisor/job-kinds";
import { shellWord } from "@crewhaus/tool-codehost/credentials";
import { closestOperations } from "./api-cmd";
import { needsGithubPage } from "./github-page";
import { exitLines } from "./printable";
import {
  SERVER_ENV,
  type SecretsStore,
  keptTokenFor,
  remoteOriginOf,
  writeMarkerRefusal,
} from "./remote-homes";

export type RemoteTwinDeps = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
  readonly secrets?: SecretsStore;
  readonly hangarRoot?: string;
  /** A fresh idempotency key's unique part (default: a ULID). */
  readonly mintKey?: () => string;
};

/** What to print and the exit: `note` goes to stderr first, `lines` to stdout on 0 and stderr otherwise. */
export type RemoteTwinResult = {
  readonly note?: string;
  readonly lines: readonly string[];
  readonly exitCode: number;
};

/**
 * Why a personal token never carries a permission, whatever its member holds. This command
 * and `crewhaus api` send that token, so a row asking for one runs on Home's computer.
 */
export const ON_HOMES_COMPUTER: Readonly<Record<string, string>> = {
  "home.settings.manage": "it changes Home's settings, which is done on Home's computer",
  "home.access.manage": "it manages who can use Home, which is done on Home's computer",
};

const SETTINGS = ON_HOMES_COMPUTER["home.settings.manage"] as string;
const ACCESS = ON_HOMES_COMPUTER["home.access.manage"] as string;

/**
 * Rows a twin matches that do not run against a Home elsewhere, each with why: the twin's
 * params cannot fill the request, or the row is done on Home's computer
 * ({@link ON_HOMES_COMPUTER}). Each is answered `unsupported`; the first kind with the
 * `crewhaus api` call that does it.
 */
export const REMOTE_UNSUPPORTED: Readonly<Record<string, string>> = {
  "github.disconnect": SETTINGS,
  "plugins.revoke": SETTINGS,
  "people.vault.setup": SETTINGS,
  "people.vault.get": SETTINGS,
  "access.members.list": ACCESS,
  "access.members.remove": ACCESS,
  "access.tokens.list": ACCESS,
  "access.tokens.revoke": ACCESS,
  "access.invites.revoke": ACCESS,
  "access.grants.revoke": ACCESS,
  "access.links.revoke": ACCESS,
  "access.revocations.preview": ACCESS,
  "decisions.get": "its twin names a folder on Home's computer with --dir",
  "decisions.resolve": "its twin names a folder on Home's computer with --dir",
  "decisions.supersede": "its twin names a folder on Home's computer with --dir",
  "decisions.defer": "its twin names a folder on Home's computer with --dir",
  "rules.list": "its twin names a folder on Home's computer with --dir",
  "rules.revoke": "its twin names a folder on Home's computer with --dir",
  "attention.get": "its twin does not name the harness the item belongs to",
  "attention.resolve": "its twin does not name the harness the item belongs to",
  "attention.assign": "its twin does not name the harness the item belongs to",
  "attention.unassign": "its twin does not name the harness the item belongs to",
  "attention.defer": "its twin does not name the harness the item belongs to",
  "attention.undefer": "its twin does not name the harness the item belongs to",
  "attention.snooze": "its twin does not name the harness the item belongs to",
  "attention.dismiss": "its twin does not name the harness the item belongs to",
  "attention.reopen": "its twin does not name the harness the item belongs to",
  "attention.acknowledge": "its twin does not name the harness the item belongs to",
  "attention.messages.list": "its twin does not name the harness the item belongs to",
  "quality.criteria.list": "its twin does not name the harness",
  "quality.criteria.get": "its twin does not name the harness",
  "quality.evalruns.list": "its twin does not name the harness",
  "quality.trends.get": "its twin does not name the harness",
  "quality.baselines.pin": "its twin does not name the harness",
  "quality.cases.list": "its twin does not name the harness",
  "quality.holdouts.create": "its twin does not name the harness",
  "quality.holdouts.uses": "its twin does not name the harness",
  "quality.changes.list": "its twin does not name the harness",
  "quality.changes.get": "its twin does not name the harness",
  "quality.changes.check": "its twin does not name the harness",
  "quality.changes.adopt": "its twin does not name the harness",
  "quality.changes.decline": "its twin does not name the harness",
  "quality.changes.withdraw": "its twin does not name the harness",
  "quality.changes.rollback": "its twin does not name the harness",
  "knowledge.summary": "its twin does not name the harness",
  "knowledge.items.list": "its twin does not name the harness",
  "knowledge.items.get": "its twin does not name the harness",
  "knowledge.items.history": "its twin does not name the harness",
  "knowledge.items.why": "its twin does not name the harness",
  "knowledge.items.usage": "its twin does not name the harness",
  "knowledge.facts.forget": "its twin does not name the harness",
  "knowledge.working.restore": "its twin does not name the harness",
  "knowledge.lessons.retire": "its twin does not name the harness",
  "knowledge.reindex": "its twin does not name the harness",
  "people.persons.create": "it needs a label its twin does not carry",
  "people.claims.create": "it needs the note's text, which its twin does not carry",
  "people.claims.revise": "it needs the profile, the revision read and the new text",
  "people.claims.review": "its twin does not name the profile the note belongs to",
  "people.grants.create": "it needs a slot, purposes and where the notes may be processed",
  "people.grants.revoke": "its twin does not name the profile the grant belongs to",
  "people.erasure.run": "it needs a typed confirmation and a nonce",
  "work.create": "it needs a title and a kind its twin does not carry",
  "budget.extend": "it needs the period's revision, which its twin does not carry",
};

/**
 * Rows that share their twin with another row, and the row the twin runs. A twin names
 * one command, so it runs one operation.
 */
export const SHARED_TWINS: Readonly<Record<string, string>> = {
  "host.get": "home.status",
  "people.claims.list": "people.persons.get",
  "notifications.preferences.get": "notifications.status",
  "notifications.settings.get": "notifications.status",
};

/** Path placeholders filled from a twin param of another name. */
const PATH_ALIASES: Readonly<Record<string, string>> = { name: "binding" };

/** For a `{ref}` path, the twin param that holds the id of each ref kind. */
const REF_ID_PARAMS: Readonly<Record<string, string>> = { work: "wi" };

/** Where each twin param goes in a request body, when the path does not take it. */
const BODY_FIELDS: Readonly<Record<string, { readonly field: string; readonly number?: true }>> = {
  lane: { field: "lane" },
  wiRev: { field: "expect", number: true },
  rev: { field: "expect" },
  declineReason: { field: "reason" },
  supersedeReason: { field: "reason" },
  deferReason: { field: "reason" },
  changeReason: { field: "reason" },
  budgetReason: { field: "reasonCode" },
  dismissReason: { field: "reasonCode" },
  dep: { field: "deployment" },
  delegationAction: { field: "action" },
  revocationTarget: { field: "target" },
  workSource: { field: "source" },
  belowWi: { field: "below" },
  correctionScope: { field: "scope" },
  binding: { field: "name" },
  con: { field: "connection" },
  appName: { field: "confirmName" },
  scope: { field: "scope" },
  sink: { field: "sink" },
  repoSlug: { field: "repo" },
  until: { field: "until" },
  choice: { field: "choice" },
  attChoice: { field: "choice" },
  kind: { field: "kind" },
  area: { field: "area" },
  verdict: { field: "verdict" },
  evalRun: { field: "evalrun" },
  dataset: { field: "dataset" },
  fraction: { field: "fraction", number: true },
  usd: { field: "usd", number: true },
};

/** What a twin's command means beyond its params: the local verb's own fixed choices. */
const FIXED_BODY: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  // `project exclude <src>` without --undo excludes it.
  "project.sources.exclude": { excluded: true },
  // `repo add owner/name` adds a hosted repository.
  "connections.repositories.add": { provider: "github" },
};

/** The flags this module takes before a command line is matched. */
const REMOTE_VALUE_FLAGS = ["--server", "--idempotency-key"] as const;
const REMOTE_BOOLEAN_FLAGS = ["--allow-http", "--json"] as const;

export type RemoteRequest = {
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
  readonly body?: Readonly<Record<string, unknown>>;
};

/** The words a twin's placeholder is shown as in a usage line. */
function placeholderWord(token: string): string {
  const name = token.slice(1, -1);
  return name === "hrn" ? "<harness>" : `<${name}>`;
}

/** A twin as a usage line: `crewhaus daemon wake <harness> --lane <lane>`. */
export function twinUsage(twin: CliTwin): string {
  return [
    "crewhaus",
    ...twin.argv.map((token) => (/^\{\w+\}$/.test(token) ? placeholderWord(token) : token)),
  ].join(" ");
}

/** The rows whose twin this command line is, shared twins counted once. */
export function matchingRows(argv: readonly string[]): OperationRow[] {
  return OPERATIONS.filter(
    (row) =>
      row.cliTwin !== null &&
      !Object.hasOwn(SHARED_TWINS, row.id) &&
      parseTwin(row.cliTwin, argv) !== null,
  ) as OperationRow[];
}

/**
 * The request a row's twin params make, or why they make none. The harness goes in the
 * path's `{h}`, a `{ref}`'s scope, or else the query's `harness` on a path that names a
 * ref, a command or a run; a param a path names goes in the path; every other param goes
 * in the body by {@link BODY_FIELDS}. A param with no place makes no request.
 */
export function requestFor(
  row: OperationRow,
  params: Readonly<Record<string, string>>,
): RemoteRequest | { readonly problem: string } {
  const used = new Set<string>();
  const path: Record<string, string> = {};
  const want = (name: string): string | undefined => {
    const value = params[name];
    if (value !== undefined) used.add(name);
    return value;
  };
  for (const [, name] of row.path.matchAll(/\{(\w+)\}/g)) {
    if (name === undefined) continue;
    if (name === "h") {
      const hrn = want("hrn");
      if (hrn === undefined) return { problem: "its twin does not name the harness" };
      path["h"] = hrn;
    } else if (name === "ref") {
      const idParam = row.ref !== undefined ? REF_ID_PARAMS[row.ref.kind] : undefined;
      const hrn = want("hrn");
      const id = idParam !== undefined ? want(idParam) : undefined;
      if (row.ref === undefined || hrn === undefined || id === undefined) {
        return { problem: "its twin does not name what the path refers to" };
      }
      try {
        path["ref"] = formatRef({ scope: hrn, kind: row.ref.kind, id });
      } catch {
        return { problem: "its params do not make a ref" };
      }
    } else {
      const value = want(PATH_ALIASES[name] ?? name);
      if (value === undefined) return { problem: `its twin does not name {${name}}` };
      path[name] = value;
    }
  }
  const query: Record<string, string> = {};
  const hrn = params["hrn"];
  if (!used.has("hrn") && hrn !== undefined && /\{(?:ref|cmd|run)\}/.test(row.path)) {
    query["harness"] = hrn;
    used.add("hrn");
  }
  const rest = Object.keys(params).filter((name) => !used.has(name));
  if (row.method === "GET") {
    return rest.length > 0
      ? { problem: `${rest.join(", ")} has no place in a read` }
      : { params: path, query };
  }
  const body: Record<string, unknown> = { ...(FIXED_BODY[row.id] ?? {}) };
  for (const name of rest) {
    const place = BODY_FIELDS[name];
    const value = params[name] as string;
    if (place === undefined) return { problem: `${name} has no place in the request` };
    body[place.field] = place.number === true ? Number(value) : value;
  }
  return { params: path, query, body };
}

/**
 * The client head's way to Home: one `client.call` per command, with the request's own
 * idempotency key. Every answer is handed to `seen` whole, so the printer reads Home's own
 * words, its twin and its remedy, not only what a refusal keeps.
 */
export function remoteSubmit(
  client: HangarClient,
  seen: (answer: CallAnswer) => void,
): RemoteSubmit {
  return async (request) => {
    const row = OPERATIONS.find((op) => op.id === request.kind);
    if (row === undefined) {
      return {
        ok: false,
        refusal: { code: "invalid", message: `Home has no operation "${request.kind}".` },
      };
    }
    const answer = await client.call(row.id, {
      params: request.params ?? {},
      query: Object.fromEntries(request.query ?? []),
      ...(request.body !== undefined ? { body: request.body } : {}),
      ...(request.idempotency !== undefined ? { idempotencyKey: request.idempotency } : {}),
    });
    seen(answer);
    if (!answer.ok) {
      return { ok: false, refusal: { code: answer.error.code, message: answer.error.message } };
    }
    const body = (answer.body ?? {}) as Record<string, unknown>;
    const receipt = body["receipt"] as CommandReceipt;
    return answer.headers.get(IDEMPOTENT_REPLAYED_HEADER) === "true"
      ? { ok: true, replayed: true, receipt }
      : { ok: true, replayed: false, receipt, value: body };
  };
}

type Flags = {
  readonly rest: readonly string[];
  readonly server?: string;
  readonly idempotencyKey?: string;
  readonly allowHttp: boolean;
  readonly json: boolean;
  readonly dir: boolean;
};

/** The remote flags taken out of a command line; the rest is the twin to match. */
function takeFlags(argv: readonly string[]): Flags | { readonly problem: string } {
  const rest: string[] = [];
  const values = new Map<string, string>();
  const booleans = new Set<string>();
  let dir = false;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] as string;
    const eq = token.indexOf("=");
    const name = token.startsWith("--") && eq > 2 ? token.slice(0, eq) : token;
    if (name === "--dir") {
      dir = true;
      if (name === token) i++;
      continue;
    }
    if ((REMOTE_VALUE_FLAGS as readonly string[]).includes(name)) {
      if (values.has(name)) return { problem: `${name} is given twice` };
      const value = name === token ? argv[++i] : token.slice(eq + 1);
      if (value === undefined || value === "" || (name === token && value.startsWith("--"))) {
        return { problem: `${name} needs a value` };
      }
      values.set(name, value);
      continue;
    }
    if ((REMOTE_BOOLEAN_FLAGS as readonly string[]).includes(token)) {
      if (booleans.has(token)) return { problem: `${token} is given twice` };
      booleans.add(token);
      continue;
    }
    rest.push(token);
  }
  const server = values.get("--server");
  const idempotencyKey = values.get("--idempotency-key");
  return {
    rest,
    ...(server !== undefined ? { server } : {}),
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    allowHttp: booleans.has("--allow-http"),
    json: booleans.has("--json"),
    dir,
  };
}

/** Whether this command line is one the remote twin answers (see the module's docblock). */
export function remoteApplies(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const verbs = (CLI_VERBS as Readonly<Record<string, readonly string[]>>)[argv[0] ?? ""];
  if (verbs === undefined || !Object.hasOwn(CLI_VERBS, argv[0] ?? "")) return false;
  if (argv.some((token) => token === "--server" || token.startsWith("--server="))) return true;
  // A command Home runs as a job acts on that Home, whatever its environment names.
  if ((env[HOME_JOB_ENV] ?? "") !== "") return false;
  return (env[SERVER_ENV] ?? "") !== "" && verbs.includes(argv[1] ?? "");
}

const isReceiptState = (receipt: unknown): receipt is CommandReceipt =>
  typeof receipt === "object" &&
  receipt !== null &&
  typeof (receipt as Record<string, unknown>)["id"] === "string" &&
  typeof (receipt as Record<string, unknown>)["state"] === "string";

/** The lines a receipt-bearing answer prints, and its exit. */
function receiptLines(
  body: Readonly<Record<string, unknown>>,
  receipt: CommandReceipt,
  origin: string,
): { readonly lines: string[]; readonly exitCode: number } {
  const text = (field: string): string[] =>
    typeof body[field] === "string" && body[field] !== "" ? [`  ${body[field]}`] : [];
  const lines = typeof body["line"] === "string" ? [body["line"]] : [];
  // What it did, in Home's words, when that is not all it was asked.
  if (typeof body["did"] === "string" && body["did"] !== "") lines.push(body["did"]);
  const { id, state } = receipt;
  const outcome = receipt.outcome;
  /** What the command left undone or standing, where the lines before do not say it already. */
  const unfinished = (before: readonly string[]): string[] =>
    openLines(Array.isArray(receipt.effects) ? receipt.effects : [], body["stands"])
      .filter((note, i, all) => all.indexOf(note) === i && !before.some((l) => l.includes(note)))
      .map((note) => `  ${note}`);
  if (state === "succeeded") {
    const said = [...lines, `Done (${id})`, ...text("problem")];
    return { lines: [...said, ...unfinished(said), ...text("next")], exitCode: 0 };
  }
  if (state === "accepted" || state === "running") {
    return {
      lines: [
        ...lines,
        `Accepted (${id}): follow it with crewhaus commands show ${id} --server ${origin}`,
        ...text("next"),
      ],
      exitCode: 0,
    };
  }
  const why = [
    ...lines,
    `Not done (${id})`,
    ...(typeof outcome?.message === "string" ? [`  ${outcome.message}`] : []),
    ...(body["problem"] !== outcome?.message ? text("problem") : []),
  ];
  const notDone = [...why, ...unfinished(why), ...text("next")];
  if (state === "rejected") {
    return {
      lines: notDone,
      exitCode: outcome?.code === "disabled" ? EXIT_FOR_ERROR.disabled : EXIT_FOR_REJECTED_RECEIPT,
    };
  }
  const code = outcome?.code as ErrorCode | undefined;
  return {
    lines: notDone,
    exitCode: code !== undefined && Object.hasOwn(EXIT_FOR_ERROR, code) ? EXIT_FOR_ERROR[code] : 1,
  };
}

/**
 * Run a command line against the remote Home it names, or answer `undefined` when it is
 * not one the remote twin answers. Every line returned is already escaped for the
 * terminal: this is the command's one exit.
 */
export async function runRemoteTwin(
  argv: readonly string[],
  deps: RemoteTwinDeps = {},
): Promise<RemoteTwinResult | undefined> {
  const env = deps.env ?? process.env;
  if (!remoteApplies(argv, env)) return undefined;
  let json = false;
  // Set once the address is known: the line that names a Home taken from the environment.
  const said: { note?: string } = {};
  const done = (lines: readonly string[], exitCode: number): RemoteTwinResult => ({
    ...(said.note !== undefined ? { note: exitLines([said.note], false)[0] as string } : {}),
    lines: exitLines(lines, json),
    exitCode,
  });
  const flags = takeFlags(argv);
  if ("problem" in flags) return done([flags.problem], EXIT_FOR_ERROR.invalid);
  json = flags.json;
  // The same command for Home's computer, as it is pasted there.
  const local = `crewhaus ${flags.rest.map((word) => shellWord(word)).join(" ")}`;
  if (flags.dir) {
    return done(
      ["--dir names a folder on this computer; with --server name the harness by id"],
      EXIT_FOR_ERROR.invalid,
    );
  }
  const home = remoteOriginOf({ server: flags.server, allowHttp: flags.allowHttp, env });
  if ("line" in home) return done([home.line], home.exitCode);
  if (home.note !== undefined) said.note = home.note;
  const { origin } = home;
  if (flags.idempotencyKey !== undefined && !IDEMPOTENCY_VALUE_RE.test(flags.idempotencyKey)) {
    return done(
      ["--idempotency-key takes 1 to 128 letters, digits, dots, colons, dashes or underscores"],
      EXIT_FOR_ERROR.invalid,
    );
  }

  const needsPage = needsGithubPage(flags.rest);
  if (needsPage !== undefined) return done([needsPage], EXIT_FOR_ERROR.unsupported);
  const rows = matchingRows(flags.rest);
  if (rows.length !== 1) {
    const [noun, verb] = flags.rest;
    const near = OPERATIONS.filter(
      (row) => row.cliTwin !== null && row.cliTwin.argv[0] === noun && row.cliTwin.argv[1] === verb,
    );
    if (rows.length === 0 && near.length > 0) {
      return done(
        [
          `${local}: not a command this Home runs. Usage:`,
          ...new Set(
            near.map((row) => {
              const usage = twinUsage(row.cliTwin as CliTwin);
              return Object.hasOwn(REMOTE_UNSUPPORTED, row.id)
                ? `  On Home's computer: ${usage}`
                : `  ${usage} --server <url>`;
            }),
          ),
        ],
        EXIT_FOR_ERROR.invalid,
      );
    }
    return done(
      [
        `${local} has no remote form.`,
        ...closestOperations(`${noun ?? ""}.${verb ?? ""}`).map(
          (op) => `  try: crewhaus api ${op} --server ${origin}`,
        ),
        `  On Home's computer: ${local}`,
      ],
      EXIT_FOR_ERROR.unsupported,
    );
  }
  const row = rows[0] as OperationRow;
  const parsed = parseTwin(row.cliTwin as CliTwin, flags.rest);
  const request =
    parsed === null ? { problem: "it does not parse" } : requestFor(row, parsed.params);
  const unsupported =
    REMOTE_UNSUPPORTED[row.id] ?? ("problem" in request ? request.problem : undefined);
  if (unsupported !== undefined || "problem" in request) {
    return done(
      [
        `${local} has no remote form: ${unsupported ?? "its request cannot be built"}.`,
        ...(Object.hasOwn(ON_HOMES_COMPUTER, row.permission)
          ? []
          : [`  try: crewhaus api ${row.id} --server ${origin}`]),
        `  On Home's computer: ${local}`,
      ],
      EXIT_FOR_ERROR.unsupported,
    );
  }
  if (row.receipt !== "none") {
    const refused = writeMarkerRefusal(env);
    if (refused !== undefined) return done([`${local}: ${refused}`], EXIT_FOR_ERROR.forbidden);
  }

  const kept = await keptTokenFor(origin, deps.hangarRoot ?? resolveHangarRoot(env), deps.secrets);
  if ("line" in kept) return done([kept.line], kept.exitCode);
  const fetchImpl = deps.fetch ?? fetch;
  const client = createClient({
    baseUrl: origin,
    token: kept.token,
    fetch: (input, init) => fetchImpl(input, init),
    operations: OPERATIONS,
  });

  let answer: CallAnswer | undefined;
  if (row.receipt === "none") {
    answer = await client.call(row.id, {
      params: request.params,
      query: request.query,
      ...(request.body !== undefined ? { body: request.body } : {}),
    });
  } else {
    const control = wireClientControl(
      remoteSubmit(client, (seen) => {
        answer = seen;
      }),
    );
    const hrn = parsed?.params["hrn"];
    const submit: SubmitRequest = {
      kind: row.id,
      ledger: row.receipt === "harness" && hrn !== undefined ? { harness: hrn } : "workspace",
      via: "cli",
      body: request.body ?? {},
      params: request.params,
      query: Object.entries(request.query),
      idempotency: flags.idempotencyKey ?? `cli:${(deps.mintKey ?? mintUlid)()}`,
    };
    await control.commands.submit(submit);
  }
  if (answer === undefined) return done(["Home gave no answer."], 1);

  if (!answer.ok) {
    const error = answer.error;
    if (answer.status === 0 && error.code === "unavailable") {
      return done(
        json
          ? [JSON.stringify({ error }, null, 2)]
          : [`Home at ${origin} could not be reached.`, `  On Home's computer: ${local}`],
        EXIT_FOR_ERROR.unavailable,
      );
    }
    // Home's twin for it, or else what Home says to do instead.
    const said = (error as { readonly remedy?: unknown }).remedy;
    const remedy = error.verb ?? (typeof said === "string" ? said : undefined);
    return done(
      json
        ? [JSON.stringify({ error }, null, 2)]
        : [error.message, ...(remedy !== undefined ? [`  try: ${remedy}`] : [])],
      Object.hasOwn(EXIT_FOR_ERROR, error.code) ? EXIT_FOR_ERROR[error.code] : 1,
    );
  }
  const body = answer.body;
  const receipt =
    typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)["receipt"]
      : undefined;
  // The exit is the receipt's in either format: --json changes what is printed, not it.
  const printed =
    row.receipt !== "none" && isReceiptState(receipt)
      ? receiptLines(body as Record<string, unknown>, receipt, origin)
      : undefined;
  if (json) return done([JSON.stringify(body ?? null, null, 2)], printed?.exitCode ?? 0);
  if (printed !== undefined) return done(printed.lines, printed.exitCode);
  return done(JSON.stringify(body ?? null, null, 2).split("\n"), 0);
}

/**
 * The entry's guard: when the command line is one the remote twin answers, run it, print
 * what it answered and exit, so the local verb never runs. Otherwise return.
 */
export async function remoteGuard(
  argv: readonly string[],
  deps: RemoteTwinDeps & {
    readonly write?: (stream: "stdout" | "stderr", text: string) => void;
    readonly exit?: (code: number) => never;
  } = {},
): Promise<void> {
  const result = await runRemoteTwin(argv, deps);
  if (result === undefined) return;
  const write =
    deps.write ??
    ((stream: "stdout" | "stderr", text: string) =>
      (stream === "stdout" ? process.stdout : process.stderr).write(text));
  if (result.note !== undefined) write("stderr", `${result.note}\n`);
  for (const line of result.lines) write(result.exitCode === 0 ? "stdout" : "stderr", `${line}\n`);
  (deps.exit ?? ((code: number) => process.exit(code)))(result.exitCode);
}
