/**
 * A verb an operation names as its CLI twin runs against a remote Home with
 * `--server <url>`, or with `CREWHAUS_SERVER` set, when the twin carries what the operation
 * needs (see {@link REMOTE_UNSUPPORTED} for the ones that do not): `crewhaus daemon pause <h>
 * --server https://home.example` is that Home's `controls.pause`, sent with the personal
 * token `crewhaus login` kept for it, and Home's own checks decide it.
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
 * - A success counts only when it is one Home gives (`./home-answer`), for a read too: a
 *   command that writes a receipt exits 0 only when the answer holds one that says it is
 *   done or on its way.
 * - What Home answers is printed at this module's one exit, with every display control
 *   escaped (`./printable`): its words and the twin it names on a refusal, `Done`,
 *   `Accepted` or `Not done` with the receipt's id, what went wrong, a new run's id, Home's
 *   warnings, what was left undone (a token that stays valid, and until when) and what to do
 *   next, or the body of a read.
 * - `--dir` names a folder on this computer and is refused. A Home that cannot be reached
 *   is named, with the same command to run on Home's computer, and so is one that did not
 *   answer a read, or broke off its answer. After a change it is not known whether Home made
 *   it: that is said, with where to look and with this command under the key it was sent
 *   with, which Home carries out once however often it gets it. The command for Home's
 *   computer, which carries no key, is not named then.
 * - A command line no twin takes is answered with the usage of the ones that run there, or
 *   with the `crewhaus api` call when the verb's twins do not. One that runs on Home's
 *   computer only ({@link LOCAL_FORMS}) is answered with that command and the `crewhaus api`
 *   call that does the same.
 *
 * With only `CREWHAUS_SERVER` set, a verb runs remotely when its noun and verb are a
 * twin's; any other sub-verb (starting Home, opening it, a verb with no twin) runs here,
 * and so does every command Home runs as a job (`CREWHAUS_HOME_JOB` set): a job acts on
 * the Home that started it. In a folder whose `.env` files define either name, a twinned
 * verb is refused with what to change: nothing is sent and nothing runs here. An explicit
 * `--server` on a twinned noun always runs remotely, or says why it cannot; one reason is
 * that such a file names Home's directory, where the sign-in is kept, or a proxy for plain
 * http.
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
  type ErrorCode,
  HARNESS_ID_RE,
  IDEMPOTENCY_VALUE_RE,
  IDEMPOTENT_REPLAYED_HEADER,
  OPERATIONS,
  type OperationRow,
  formatRef,
  isId,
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
import { shellWord } from "@crewhaus/tool-codehost/credentials";
import { type FamilyArgs, parseFamilyArgs } from "./family-args";
import { githubPageAsk, githubPageLines, githubPageUrl } from "./github-page";
import {
  isReceiptState,
  mayBeDone,
  notHomesAnswer,
  pastedCommand,
  receiptExit,
  serverWords,
  unansweredWords,
} from "./home-answer";
import { exitLines } from "./printable";
import {
  type CommandFolder,
  type SecretsStore,
  envServerOf,
  homeJobRefusalOf,
  keptTokenFor,
  remoteFetch,
  remoteOriginOf,
  signInRootOf,
  writeMarkerRefusal,
} from "./remote-homes";

export type RemoteTwinDeps = CommandFolder & {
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
 * params cannot fill the request, they make one Home always refuses, or the row is done on
 * Home's computer ({@link ON_HOMES_COMPUTER}). Each is answered `unsupported`, all but the
 * last kind with the `crewhaus api` call that does it.
 */
export const REMOTE_UNSUPPORTED: Readonly<Record<string, string>> = {
  // `github connect` and `install` answer that Home's page, where these two start.
  "github.apps.start": SETTINGS,
  "github.installations.start": SETTINGS,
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
  "work.update": "it needs the fields to change, which its twin does not carry",
  "budget.extend": "it needs the period's revision, which its twin does not carry",
  "project.usage.connect": "its twin names a file on Home's computer",
  "creation.agreement.edit": "it needs the agreement's revision, which its twin does not carry",
  "deployments.prepare": "its twin does not name the harness",
};

/**
 * What a twin leaves out that the verb is refused without on Home's computer too, by row:
 * shown after the command there, for the person to fill in.
 */
const LOCAL_NEEDS: Readonly<Record<string, string>> = {
  "work.create": "--title <title>",
  "work.update": "--title <title>",
  "people.grants.create": "--slot <slot> --purpose <purpose> --processing <where>",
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
const PATH_ALIASES: Readonly<Record<string, string>> = { name: "binding", q: "question" };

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
  outcome: { field: "outcome" },
  answer: { field: "answer" },
  folderName: { field: "confirmName" },
};

/** Where a twin param goes instead, for a row whose request calls it something else. */
const ROW_FIELDS: Readonly<Record<string, typeof BODY_FIELDS>> = {
  "deployments.rollback": { dep: { field: "to" }, from: { field: "from" } },
};

/**
 * A shorter line a twin also answers to, whose missing words Home asks for when it needs
 * them: a cleanup names the harness's folder only when something in it is the harness's.
 */
const SHORT_TWINS: Readonly<Record<string, CliTwin>> = {
  "creation.cleanup": { argv: ["create", "cleanup", "{crs}", "--yes"] },
};

/** What a usage line does that its words do not say. */
const TWIN_NOTES: Readonly<Record<string, string>> = {
  "creation.cleanup":
    "--yes removes what the setup made; the list of it, and removing one part, have no remote form.",
};

type LocalForm = {
  /** The operations that do the same, called with `crewhaus api`. */
  readonly ops: readonly string[];
  /** Whether a command line is this form, and so one Home's computer runs. */
  readonly is: (args: FamilyArgs, create: typeof import("./create-cmd")) => boolean;
};

const ofSession = (args: FamilyArgs, words = 1): boolean =>
  args.positional.length === words && isId("crs", args.positional[0] ?? "");

/** The forms of `crewhaus create` that no twin carries, by verb. */
const LOCAL_FORMS: Readonly<Record<string, LocalForm>> = {
  start: {
    ops: ["creation.start"],
    is: ({ positional, values }) =>
      positional.length === 0 && values.has("template") && !values.has("outcome"),
  },
  add: {
    ops: ["creation.sources.add", "creation.uploads.add"],
    is: (args) => ofSession(args, 2),
  },
  agree: {
    ops: ["creation.agreement.edit"],
    is: (args) => ofSession(args),
  },
  cleanup: {
    ops: ["creation.cleanup"],
    is: (args) => ofSession(args) && (!args.booleans.has("yes") || args.values.has("only")),
  },
  // Which model Home asks is set on its own computer only.
  model: { ops: [], is: (args, create) => create.isModelLine(args) },
};

/** Whether the local verb takes this command line, by the flags the verb itself declares. */
async function isLocalForm(form: LocalForm, words: readonly string[]): Promise<boolean> {
  const create = await import("./create-cmd");
  const verb = words[1] as keyof typeof create.CLI_FAMILY.sub;
  const { flags } = create.CLI_FAMILY.sub[verb];
  try {
    return form.is(parseFamilyArgs(`create ${verb}`, words.slice(2), flags), create);
  } catch {
    return false;
  }
}

/** The local verb's own usage, for a line it does not take. */
async function localUsage(verb: string): Promise<readonly string[]> {
  const { createUsage } = await import("./create-cmd");
  return ["  Its usage on Home's computer:", ...createUsage(verb).map((line) => `    ${line}`)];
}

/**
 * The rows whose twin starts with these two words, one row per twin; a word a twin leaves
 * open (`approvals {choice}`) is any it takes there.
 */
function nearRows(words: readonly string[]): OperationRow[] {
  const typed = words.slice(0, 2);
  return OPERATIONS.filter(
    (row) =>
      row.cliTwin !== null &&
      !Object.hasOwn(SHARED_TWINS, row.id) &&
      parseTwin({ argv: row.cliTwin.argv.slice(0, 2) }, typed) !== null,
  ) as OperationRow[];
}

/** Whether these words are a verb whose own `--dir` is why it has no remote form. */
function dirIsItsOwn(words: readonly string[]): boolean {
  const near = nearRows(words);
  return (
    near.length > 0 &&
    near.every(
      (row) =>
        Object.hasOwn(REMOTE_UNSUPPORTED, row.id) && row.cliTwin?.argv.includes("--dir") === true,
    )
  );
}

/**
 * The same command for Home's computer, with what the verb `needs` there. One that cannot be
 * printed as it was typed is described instead ({@link pastedCommand}).
 */
function onHomesComputer(words: readonly string[], needs?: string): string {
  const line = pastedCommand(["crewhaus", ...words]);
  const command = line ?? "the same command, without the flags for a Home elsewhere";
  const more = needs === undefined ? "" : line !== undefined ? ` ${needs}` : `, and with ${needs}`;
  return `  On Home's computer: ${command}${more}`;
}

/** What to say of a command line that no twin takes. */
async function noTwin(
  words: readonly string[],
  local: string,
  origin: string,
): Promise<{ readonly lines: readonly string[]; readonly code: ErrorCode }> {
  const [noun, verb] = words;
  const form =
    noun === "create" && Object.hasOwn(LOCAL_FORMS, verb ?? "")
      ? LOCAL_FORMS[verb as string]
      : undefined;
  const api = (ops: readonly string[]) =>
    ops.map((op) => `  try: crewhaus api ${op} --server ${origin}`);
  const here = [onHomesComputer(words)];
  const near = nearRows(words);
  const elsewhere =
    form !== undefined && (await isLocalForm(form, words)) ? [...api(form.ops), ...here] : [];
  // A line the local verb does not take is answered with what it takes there.
  const mistyped =
    form !== undefined && elsewhere.length === 0
      ? [...api(form.ops), ...(await localUsage(verb as string))]
      : undefined;
  if (near.length === 0) {
    // `create` has the forms above and its twins, and no other verb.
    const lines = form !== undefined ? (mistyped ?? elsewhere) : noun === "create" ? [] : here;
    return { lines: [`${local} has no remote form.`, ...lines], code: "unsupported" };
  }
  // Only a row that runs there has a usage with --server to give.
  const runs = near.filter((row) => !Object.hasOwn(REMOTE_UNSUPPORTED, row.id));
  // A row no personal token may ask for has no `crewhaus api` call that works either.
  if (runs.length === 0 && !near.some((row) => Object.hasOwn(ON_HOMES_COMPUTER, row.permission))) {
    const why = [...new Set(near.map((row) => REMOTE_UNSUPPORTED[row.id]))].join("; ");
    const ways = elsewhere.length > 0 ? elsewhere : (mistyped ?? api(near.map((row) => row.id)));
    return { lines: [`${local} has no remote form: ${why}.`, ...ways], code: "unsupported" };
  }
  return {
    lines: [
      `${local}: not a command this Home runs. Usage:`,
      ...[...new Set(runs.map((row) => twinUsage(row.cliTwin as CliTwin)))].map(
        (usage) => `  ${usage} --server <url>`,
      ),
      ...(runs.some((row) => row.cliTwin?.argv.includes("{hrn}")) &&
      !words.some((word) => HARNESS_ID_RE.test(word))
        ? [`  A harness is named by its id (hrn_...): crewhaus harness list --server ${origin}`]
        : []),
      ...runs.flatMap((row) => TWIN_NOTES[row.id] ?? []).map((note) => `  ${note}`),
      ...new Set(
        near
          .filter((row) => Object.hasOwn(REMOTE_UNSUPPORTED, row.id))
          .map((row) => `  On Home's computer: ${twinUsage(row.cliTwin as CliTwin)}`),
      ),
      ...elsewhere,
    ],
    code: "invalid",
  };
}

/** What `--dir` is answered with: a folder here is no folder there. */
function dirRefusal([noun, verb]: readonly string[], origin: string): readonly string[] {
  if (noun !== "create") {
    return ["--dir names a folder on this computer; with --server name the harness by id"];
  }
  const here = "--dir names a folder on this computer.";
  if (verb !== "generate") return [here, "  Leave it out: only create generate makes a folder."];
  return [
    here,
    "  Leave it out and Home picks the folder, or name one there:",
    `  try: crewhaus api creation.generate --server ${origin}`,
  ];
}

/** What this command line fills in a row's twin, or in its shorter form; `null` for neither. */
function paramsOf(row: OperationRow, argv: readonly string[]): ReturnType<typeof parseTwin> {
  const short = SHORT_TWINS[row.id];
  return (
    parseTwin(row.cliTwin as CliTwin, argv) ?? (short !== undefined ? parseTwin(short, argv) : null)
  );
}

/** What a twin's command means beyond its params: the local verb's own fixed choices. */
const FIXED_BODY: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  // `project exclude <src>` without --undo excludes it.
  "project.sources.exclude": { excluded: true },
  // `repo add owner/name` adds a hosted repository.
  "connections.repositories.add": { provider: "github" },
  // `create cleanup <crs> --yes` deletes; without --yes it only lists, which is no twin.
  "creation.cleanup": { dryRun: false },
  // `create activate <crs> --deployment <dep>` activates it for this computer, and starts nothing.
  "creation.activate": { host: "here", start: false },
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
  return name === "hrn" ? "<harness id>" : `<${name}>`;
}

/** A twin as a usage line: `crewhaus daemon wake <harness id> --lane <lane>`. */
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
      paramsOf(row as OperationRow, argv) !== null,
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
    const place = ROW_FIELDS[row.id]?.[name] ?? BODY_FIELDS[name];
    const value = params[name] as string;
    if (place === undefined) return { problem: `${name} has no place in the request` };
    body[place.field] = place.number === true ? Number(value) : value;
  }
  return { params: path, query, body };
}

/**
 * The client head's way to Home: one `client.call` per command, with the request's own
 * idempotency key. Every answer is handed to `seen` whole, so the printer reads Home's own
 * words, its twin and its remedy, not only what a refusal keeps. A success that is not one
 * the Home at `origin` gives is a refusal here, so a receipt handed on is one Home sent.
 */
export function remoteSubmit(
  client: HangarClient,
  seen: (answer: CallAnswer) => void,
  origin: string,
): RemoteSubmit {
  return async (request) => {
    const row = OPERATIONS.find((op) => op.id === request.kind);
    if (row === undefined) {
      return {
        ok: false,
        refusal: { code: "invalid", message: `Home has no operation "${request.kind}".` },
      };
    }
    const asked = {
      params: request.params ?? {},
      query: Object.fromEntries(request.query ?? []),
    };
    const answer = await client.call(row.id, {
      ...asked,
      ...(request.body !== undefined ? { body: request.body } : {}),
      ...(request.idempotency !== undefined ? { idempotencyKey: request.idempotency } : {}),
    });
    seen(answer);
    if (!answer.ok) {
      return { ok: false, refusal: { code: answer.error.code, message: answer.error.message } };
    }
    const refusal = notHomesAnswer(row, answer, { origin, ...asked });
    if (refusal !== undefined) return { ok: false, refusal };
    const body = answer.body as Record<string, unknown>;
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

/**
 * An answer as one word, the way the local verb reads it: the words after the question joined
 * by spaces, and `--unknown` as the answer that says so. Any other command line is as given.
 */
function answerAsOne(argv: readonly string[]): readonly string[] {
  const [noun, verb, crs, question, ...words] = argv;
  if (noun !== "create" || verb !== "answer" || crs === undefined || question === undefined) {
    return argv;
  }
  if (words.length === 1 && words[0] === "--unknown") return [noun, verb, crs, question, "unknown"];
  if (words.length < 2 || words.some((word) => word.startsWith("--"))) return argv;
  return [noun, verb, crs, question, words.join(" ")];
}

/** The verbs of a twinned noun, or `undefined` for any other first word. */
function twinnedVerbs(argv: readonly string[]): readonly string[] | undefined {
  const noun = argv[0] ?? "";
  return Object.hasOwn(CLI_VERBS, noun)
    ? (CLI_VERBS as Readonly<Record<string, readonly string[]>>)[noun]
    : undefined;
}

/** Whether this command line is one the remote twin answers (see the module's docblock). */
export function remoteApplies(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const verbs = twinnedVerbs(argv);
  if (verbs === undefined) return false;
  if (argv.some((token) => token === "--server" || token.startsWith("--server="))) return true;
  return envServerOf(env) !== undefined && verbs.includes(argv[1] ?? "");
}

/** The run an answer names, by the id alone or as an object that holds it. */
function runIdOf(run: unknown): string | undefined {
  const id = typeof run === "object" && run !== null ? (run as Record<string, unknown>)["id"] : run;
  return typeof id === "string" && id !== "" ? id : undefined;
}

/** The lines a receipt-bearing answer to the command `words` prints. */
function receiptLines(
  body: Readonly<Record<string, unknown>>,
  receipt: CommandReceipt,
  origin: string,
  words: readonly string[],
): string[] {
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
  /** The run it made, and Home's warnings, each where the lines before do not say it already. */
  const withNotes = (before: readonly string[]): string[] => {
    const said = [...before];
    const run = runIdOf(body["run"]);
    if (run !== undefined && !words.includes(run)) said.push(`  run ${run}`);
    for (const note of Array.isArray(body["warnings"]) ? body["warnings"] : []) {
      if (typeof note === "string" && !said.some((l) => l.includes(note))) {
        said.push(`  note: ${note}`);
      }
    }
    return said;
  };
  if (state === "succeeded") {
    const said = withNotes([...lines, `Done (${id})`, ...text("problem")]);
    return [...said, ...unfinished(said), ...text("next")];
  }
  if (state === "accepted" || state === "running") {
    const follow = `Accepted (${id}): follow it with crewhaus commands show ${id} --server ${origin}`;
    return [...withNotes([...lines, follow]), ...text("next")];
  }
  const why = withNotes([
    ...lines,
    `Not done (${id})`,
    ...(typeof outcome?.message === "string" ? [`  ${outcome.message}`] : []),
    ...(body["problem"] !== outcome?.message ? text("problem") : []),
  ]);
  return [...why, ...unfinished(why), ...text("next")];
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
  const folder: CommandFolder = {
    ...(deps.cwd !== undefined ? { cwd: deps.cwd } : {}),
    ...(deps.readFile !== undefined ? { readFile: deps.readFile } : {}),
  };
  if (!remoteApplies(argv, env)) {
    if (!twinnedVerbs(argv)?.includes(argv[1] ?? "")) return undefined;
    const job = homeJobRefusalOf({ env, ...folder });
    return job !== undefined
      ? { lines: exitLines([job.line], false), exitCode: job.exitCode }
      : undefined;
  }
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
  // The same command for Home's computer, as it is pasted there: a word with a space in it is
  // one word still.
  const local = ["crewhaus", ...flags.rest].map((word) => shellWord(word)).join(" ");
  const home = remoteOriginOf({
    server: flags.server,
    allowHttp: flags.allowHttp,
    env,
    ...folder,
  });
  if ("line" in home) return done([home.line], home.exitCode);
  if (home.note !== undefined) said.note = home.note;
  const { origin } = home;
  if (flags.dir) {
    if (!dirIsItsOwn(flags.rest)) {
      return done(dirRefusal(flags.rest, origin), EXIT_FOR_ERROR.invalid);
    }
    const { lines, code } = await noTwin(flags.rest, local, origin);
    return done(lines, EXIT_FOR_ERROR[code]);
  }
  if (flags.idempotencyKey !== undefined && !IDEMPOTENCY_VALUE_RE.test(flags.idempotencyKey)) {
    return done(
      ["--idempotency-key takes 1 to 128 letters, digits, dots, colons, dashes or underscores"],
      EXIT_FOR_ERROR.invalid,
    );
  }

  // A page of that Home's, not an operation: nothing is sent, and no record says here
  // whether it has the app that is named.
  const ask = githubPageAsk(flags.rest);
  if (ask !== undefined) {
    if ("problem" in ask) return done([ask.problem], EXIT_FOR_ERROR.invalid);
    const url = githubPageUrl(origin, ask.app);
    return done(json ? [JSON.stringify({ url }, null, 2)] : githubPageLines(url, "elsewhere"), 0);
  }
  const words = answerAsOne(flags.rest);
  const rows = matchingRows(words);
  if (rows.length !== 1) {
    const { lines, code } = await noTwin(flags.rest, local, origin);
    return done(lines, EXIT_FOR_ERROR[code]);
  }
  const row = rows[0] as OperationRow;
  const parsed = paramsOf(row, words);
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
        onHomesComputer(flags.rest, LOCAL_NEEDS[row.id]),
      ],
      EXIT_FOR_ERROR.unsupported,
    );
  }
  if (row.receipt !== "none") {
    const refused = writeMarkerRefusal(env);
    if (refused !== undefined) return done([`${local}: ${refused}`], EXIT_FOR_ERROR.forbidden);
  }

  const root = signInRootOf({ env, command: `crewhaus ${flags.rest[0]}`, ...folder });
  if ("line" in root) return done([root.line], root.exitCode);
  const kept = await keptTokenFor(origin, deps.hangarRoot ?? root.hangarRoot, deps.secrets);
  if ("line" in kept) return done([kept.line], kept.exitCode);
  const client = createClient({
    baseUrl: origin,
    token: kept.token,
    fetch: remoteFetch(deps.fetch),
    operations: OPERATIONS,
  });

  let answer: CallAnswer | undefined;
  /** The key the command was sent with; a command that writes no receipt has none. */
  let key: string | undefined;
  if (row.receipt === "none") {
    answer = await client.call(row.id, {
      params: request.params,
      query: request.query,
      ...(request.body !== undefined ? { body: request.body } : {}),
    });
  } else {
    const control = wireClientControl(
      remoteSubmit(
        client,
        (seen) => {
          answer = seen;
        },
        origin,
      ),
    );
    const hrn = parsed?.params["hrn"];
    key = flags.idempotencyKey ?? `cli:${(deps.mintKey ?? mintUlid)()}`;
    const submit: SubmitRequest = {
      kind: row.id,
      ledger: row.receipt === "harness" && hrn !== undefined ? { harness: hrn } : "workspace",
      via: "cli",
      body: request.body ?? {},
      params: request.params,
      query: Object.entries(request.query),
      idempotency: key,
    };
    await control.commands.submit(submit);
  }
  if (answer === undefined) return done(["Home gave no answer."], 1);

  if (!answer.ok) {
    const error = answer.error;
    const { unanswered } = answer;
    if (unanswered !== undefined) {
      const unsure = mayBeDone(unanswered, row);
      const { allowHttp } = flags;
      const words = unansweredWords(unanswered, {
        op: row,
        origin,
        allowHttp,
        params: request.params,
        query: request.query,
        ...(key !== undefined
          ? {
              again: {
                words: ["crewhaus", ...flags.rest],
                add: [serverWords(origin, allowHttp), `--idempotency-key ${key}`],
                addToTyped: [
                  ...(flags.server === undefined ? [serverWords(origin, false)] : []),
                  `--idempotency-key ${key}`,
                ],
              },
            }
          : {}),
      });
      const sentWith = unsure && key !== undefined ? { idempotencyKey: key } : {};
      return done(
        json
          ? [JSON.stringify({ error: { ...error, message: words.message }, ...sentWith }, null, 2)]
          : [...words.lines, ...(unsure ? [] : [onHomesComputer(flags.rest)])],
        words.exitCode,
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
  const refusal = notHomesAnswer(row, answer, {
    origin,
    params: request.params,
    query: request.query,
  });
  if (refusal !== undefined) {
    return done(
      [json ? JSON.stringify({ error: refusal }, null, 2) : refusal.message],
      EXIT_FOR_ERROR[refusal.code],
    );
  }
  const body = answer.body as Record<string, unknown>;
  const printed = JSON.stringify(body, null, 2);
  const receipt = body["receipt"];
  if (row.receipt === "none" || !isReceiptState(receipt)) {
    return done(json ? [printed] : printed.split("\n"), 0);
  }
  // The exit is the receipt's in either format: --json changes what is printed, not it.
  return done(
    json ? [printed] : receiptLines(body, receipt, origin, flags.rest),
    receiptExit(receipt),
  );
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
