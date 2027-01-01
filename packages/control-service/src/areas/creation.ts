/**
 * The creation area's running code (#515, module briefs 324, 336 and 337): repository
 * connections and their bindings, the project record, Home's own model connection, and what
 * recovery makes of a creation session's command, for Home and the CLI alike.
 *
 * - **Connections** are Home's own records (`<hangarRoot>/connections/`): adding one makes no
 *   network call and starts it `pending`; removing one is refused while a harness binds it.
 * - **Bindings** are the harness's (`.crewhaus/run/control/connections.json`). A binding the
 *   build also declares in `repositories:` must name the same repository, with both its API
 *   and its git on the server the connection's credential is for, and the same base when one
 *   is given, or it is refused `connection_mismatch`. A local folder is read only.
 * - **A GitHub App's bindings** are recorded by Home too, for a harness it lists at that
 *   folder. A bind that gives access needs both records to agree: they are written under one
 *   lock, and one that is turned down leaves both as they were. Anything that takes access
 *   away (an unbind, a bind that narrows the scope or goes to another repository) changes
 *   Home's record and ends the token first, and nothing puts those back; the harness's own
 *   file follows, from a fresh read, as an effect that may fail. The receipts of both are in
 *   Home's ledger. For a harness on Home's list, an unbind and a narrowing bind do not depend
 *   on its folder: the harness is the one Home lists, by its id, whether or not its folder is
 *   there. A bind that moves a name needs it; when it is gone,
 *   `crewhaus repo unbind <name> --harness <id>` ends the access.
 * - **Whose access a name is**, only Home's list and Home's own records say; a folder's
 *   `harness.json` never does (`access-on-record.ts`). In a folder Home does not list, an
 *   unbind is refused while Home has the name on record for any harness. An unbind that ended
 *   nothing on Home's record says that only the folder's own entry went, and names each
 *   record that may be this folder's. After any change that took access away, the answer says
 *   what another Home that serves the list still gives this harness under the name. The
 *   receipt only counts what the answer names.
 * - **A bind planned before another change** to the same binding is a conflict, and changes
 *   nothing. An unbind always goes through: it ends what Home records when it runs.
 * - **Syncing, discovery and exclusion** reach the code host or the project store through
 *   ports the head lends (`ProjectPorts`), so this package imports no collector: the head's
 *   own code calls `@crewhaus/tool-project`.
 * - **The usage file** a person connects is recorded by its real path, outside the harness,
 *   and read at the next discovery.
 *
 * Binding, unbinding, syncing and discovering each append one content-free line to the
 * harness's project event log, which its event stream follows. A line that cannot be
 * written is named in the receipt and never undoes what was done.
 *
 * Each command is planned first: every refusal the records can decide comes before the
 * receipt, so a refusal writes nothing. The effect runs once the receipt is written.
 * `connections.sync` and `project.discover` reach the code host, so each has a reconciler
 * that reads what its effect records (the binding's last sync, the sources log).
 */
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { type ModelConnection, readModelConnection } from "@crewhaus/access-control";
import {
  CONNECTION_API_ORIGIN_RE,
  CONNECTION_BINDING_RE,
  type CommandReceipt,
  type ConnectionAddRequest,
  type ConnectionBindRequest,
  type ConnectionState,
  type ErrorCode,
  type ProjectUsageConnectRequest,
  REPO_SLUG_RE,
  type ReceiptEffect,
  isId,
  mintId,
} from "@crewhaus/control-contract";
import {
  type ConnectionBinding,
  type ConnectionRecord,
  type HomeInstallationBinding,
  type ProjectEvent,
  appendConnection,
  appendProjectEvents,
  changeConnections,
  connectProjectUsage,
  connectionLineFrom,
  connectionSubjectDigest,
  connectionsLedger,
  disconnectProjectUsage,
  foldConnections,
  holdsConnectionGrant,
  projectSourcesLedger,
  projectUsageFileAt,
  readConnectionBindings,
  readConnectionGrants,
  readHomeInstallationBindings,
  readProjectUsage,
  readRecordFile,
  readRehearsals,
  readSubjects,
  standingRehearsal,
  systemLeaseProbe,
  warnTrouble,
  writeConnectionBindings,
  writeConnectionGrants,
  writeHomeInstallationBinding,
  writeSubjects,
} from "@crewhaus/control-records";
import { deleteLease, endLeases, repositorySubject } from "@crewhaus/github-app";
import { activeDeployment, artifactOf, installCommand } from "@crewhaus/harness-supervisor";
import {
  GITHUB_SERVER,
  codehostServerOf,
  githubApiBaseOf,
  serverHolds,
  shellWord,
} from "@crewhaus/tool-codehost/credentials";
import {
  WorkspaceConfigError,
  ensureBindingDir,
  isBranch,
  readActiveBindings,
} from "@crewhaus/tool-work/workspace";
import type { Commands, SubmitRequest } from "../commands";
import { reconcileActivation, reconcilePrepared } from "../deployments";
import type { AreaRuntime, Executor, Reconciler, RetireRevoker, Settlement } from "../executor";
import { fingerprintOf } from "../idempotency";
import { readLedgerKey } from "../ledgers";
import { NEEDS_DECISION, outcomeOf } from "../refusal";
import {
  type AccessRecords,
  accessAround,
  accessElsewhere,
  appBindings,
  firstEnd,
  isFolder,
  listTrouble,
  refusedOffList,
  relocateVerb,
  repairWords,
  standsEffects,
  standsSaid,
} from "./access-on-record";
import { CREATION_ACTIVATION_GATES } from "./creation-gates";
import { ledgerNames } from "./delegation";
import { type GithubAccessPorts, NO_GITHUB, leaseEffects } from "./lease-effects";
import { sameFolder } from "./same-folder";

/**
 * One registry entry, archived included: its id, and its folder as Home lists it, whether or
 * not that folder is there now. What a harness did to its own folder is never read here.
 */
export type RegisteredHarness = { readonly id: string; readonly dir: string };

/** Home, for the commands that act on its connection records. */
export type ConnectionHome = {
  readonly hangarRoot: string;
  /** The live harness directories Home knows. */
  readonly harnessDirs: () => readonly string[];
  /**
   * Every registry entry, archived ones included, so removing a connection sees every
   * binding of it, and refuses when a folder cannot be read. Every head supplies it.
   */
  readonly registeredDirs: () => readonly RegisteredHarness[];
  /** Every Home root whose records count for that list (`HangarRegistry.homes`). */
  readonly homes?: () => readonly string[];
  /** Tell the list that this Home is about to record access (`HangarRegistry.noteHome`). */
  readonly noteHome?: () => void;
  /** What the caller may be told of: this harness, and folders of Home's computer. */
  readonly sees?: AccessRecords["sees"];
  readonly paths?: AccessRecords["paths"];
  /** The list's file while it cannot be read whole (`HangarRegistry.unreadable`). */
  readonly listUnreadable?: AccessRecords["listUnreadable"];
  readonly now?: () => number;
  /** Home's own log: the raw text of a write that was not made, which no answer holds. */
  readonly onWarn?: (message: string) => void;
};

/** The harness a binding or project command acts on, as the head found it. */
export type ProjectHead = {
  readonly harnessDir: string;
  /** The harness id (`hrn_…`), for the refs a receipt names. */
  readonly harness: string;
  readonly now?: () => number;
  /** Home's own log: the raw text of a write that was not made, which no answer holds. */
  readonly onWarn?: (message: string) => void;
};

/**
 * What an unbind acts on: a harness at its folder, or, with no folder, any harness Home's
 * record names, whether or not Home lists it.
 */
export type UnbindHead = Pick<ProjectHead, "harness"> & { readonly harnessDir?: string };

/** Who asks: their stored actor, and whether they may manage Home's registry. */
export type ConnectionCaller = { readonly by: string; readonly managesRegistry: boolean };

/** A project command refused before it was accepted. Nothing was written. */
export type ProjectCommandRefusal = {
  readonly code: ErrorCode;
  readonly reason: string;
  readonly message: string;
  readonly current?: string | number;
  readonly field?: string;
  /** The command that fills what is missing; `null` when there is none. */
  readonly verb?: string | null;
};

/** What a project command's effect answers. */
export type ProjectCommandValue = {
  readonly connection?: string;
  readonly problem?: string;
  /** Where a person continues to GitHub: the path of a page on Home that opens once. */
  readonly formUrl?: string;
  readonly url?: string;
  /** What a person does next, in words. */
  readonly next?: string;
  /** What an unbind did, in words, when that is not that the harness's access is over. */
  readonly did?: string;
  /**
   * GitHub access that still stands on another record, in words, for the person who ran the
   * command: filtered by what they may see. Never kept; the receipt counts it.
   */
  readonly stands?: readonly string[];
  readonly counts?: {
    readonly included: number;
    readonly omitted: number;
    readonly sources: number;
  };
};

export type ProjectPlan =
  | { readonly ok: false; readonly refusal: ProjectCommandRefusal }
  | {
      readonly ok: true;
      readonly effect: (
        receipt: CommandReceipt,
      ) => Promise<{ readonly settle: Settlement; readonly value: ProjectCommandValue }>;
    };

/** What a port answers: done, or why not, in words. */
export type PortAnswer =
  | { readonly ok: true; readonly counts?: ProjectCommandValue["counts"] }
  | { readonly ok: false; readonly code: string; readonly message: string };

/** The ports a head lends: its own code over `@crewhaus/tool-project`. */
export type ProjectPorts = {
  readonly sync?: (head: ProjectHead, name: string, cmd: string) => Promise<PortAnswer>;
  readonly discover?: (
    head: ProjectHead,
    opts: { readonly issues: readonly string[]; readonly by: string; readonly cmd: string },
  ) => Promise<PortAnswer>;
  readonly exclude?: (
    head: ProjectHead,
    src: string,
    excluded: boolean,
    actor: { readonly by: string; readonly cmd: string },
  ) => Promise<PortAnswer>;
  /** GitHub and Home's secret store, for the tokens a bind, an unbind or a removal ends. */
  readonly github?: GithubAccessPorts;
};

/** Why a project command answers 501 when the head lends no port for it. */
export const PROJECT_NOT_SERVED = "This head does not read projects.";

/**
 * What goes with every list of one harness's own history, on every head: which changes to it
 * are recorded in Home's.
 */
export const HOME_HISTORY_NOTE =
  "Binding or unbinding a repository for a harness on Home's list is recorded in Home's own history, not in this one. Each one printed its cmd_ id: crewhaus commands show <cmd_>";

/** Bind the repository first: the command a person runs. */
export const BIND_VERB = "crewhaus repo bind";

function refused(
  code: ErrorCode,
  reason: string,
  message: string,
  more: Omit<ProjectCommandRefusal, "code" | "reason" | "message"> = {},
): ProjectPlan {
  return { ok: false, refusal: { code, reason, message, ...more } };
}

function connectionRef(con: string): string {
  return `home/connection/${con}`;
}

/** The connection `con` names, from Home's log. */
function connectionOf(hangarRoot: string, con: string): ConnectionRecord | ProjectCommandRefusal {
  if (!isId("con", con)) {
    return {
      code: "invalid",
      reason: "invalid_field",
      message: "A connection is named con_….",
      field: "connection",
    };
  }
  const fold = foldConnections(hangarRoot, { cap: Number.MAX_SAFE_INTEGER, withRemoved: true });
  if (!fold.ok) return { code: "unavailable", reason: "log_unreadable", message: fold.reason };
  const found = fold.connections.find((c) => c.id === con);
  if (found === undefined || found.state === "removed") {
    return {
      code: "not_found",
      reason: "connection_unknown",
      message: "No connection has that id.",
    };
  }
  return found;
}

/** The command that ends what `harness`, an id or a folder, binds as `name`, wherever it is run. */
const unbindVerb = (name: string, harness: string): string =>
  `crewhaus repo unbind ${name} --harness ${shellWord(harness)}`;

type Binder = { readonly harness: string; readonly name: string };

/**
 * Who binds `con` among every registry entry, archived included, by Home's record or by the
 * harness's own file: each binder with the name it binds it under, or the first entry that
 * cannot be read, and the command that repairs or drops it.
 */
function registeredBinders(
  home: ConnectionHome,
  con: string,
):
  | { readonly binders: readonly Binder[] }
  | { readonly unreadable: string; readonly verb: string | null } {
  const binders: Binder[] = [];
  const recorded = readHomeInstallationBindings(home.hangarRoot);
  for (const entry of home.registeredDirs()) {
    const nameIn = (
      named: Readonly<Record<string, { readonly connection: string }>>,
    ): string | undefined => Object.entries(named).find(([, b]) => b.connection === con)?.[0];
    // What Home records is unbound whether or not the harness's folder is there.
    const homes =
      recorded.state === "present" ? nameIn(recorded.bindings[entry.id] ?? {}) : undefined;
    if (homes !== undefined) {
      binders.push({ harness: entry.id, name: homes });
      continue;
    }
    if (!isFolder(entry.dir)) return { unreadable: entry.id, verb: relocateVerb(entry.id) };
    const read = readConnectionBindings(entry.dir);
    if (read.state === "unreadable") {
      return {
        unreadable: entry.id,
        // A harness Home does not list is named by its folder; there is no entry to drop.
        verb: entry.id.startsWith("hrn_") ? `crewhaus harness remove ${entry.id}` : null,
      };
    }
    const own = read.state === "present" ? nameIn(read.file.bindings) : undefined;
    if (own !== undefined) binders.push({ harness: entry.id, name: own });
  }
  return { binders };
}

/**
 * Where Home lists the harness `head` names. Only `here` makes Home's record of a binding
 * this head's: in any other folder the id is what the folder says of itself, and the rest
 * only words what puts it on the list.
 *
 * - `here`: at this folder, whether or not it is there now.
 * - `elsewhere`: at another folder that is there, so this one may be a copy.
 * - `moved`: at a folder that is gone, so this may be where the harness went.
 * - `none`: nowhere; no entry holds the id.
 */
type Listing = "here" | "elsewhere" | "moved" | "none";

function listingOf(home: ConnectionHome, head: ProjectHead): Listing {
  const dirs = home
    .registeredDirs()
    .filter((r) => r.id === head.harness)
    .map((r) => r.dir);
  if (dirs.length === 0) return "none";
  if (dirs.some((dir) => sameFolder(dir, head.harnessDir))) return "here";
  return dirs.some(isFolder) ? "elsewhere" : "moved";
}

const FOLDER_GONE = "the harness's folder is missing, or cannot be read";

/** A change that needs the harness's folder, refused because it is not there. */
function folderGone(verb: string) {
  return refused(
    "conflict",
    "harness_missing",
    "This harness's folder is missing, or cannot be read.",
    { verb },
  );
}

/** The harness's own binding file, written to follow a change Home already made. */
async function ownFile(
  home: ConnectionHome,
  head: Pick<ProjectHead, "harnessDir">,
  change: Parameters<typeof writeConnectionBindings>[1],
): Promise<HarnessWrite> {
  // A folder that is gone stays gone: nothing is made there for the file to go in.
  if (!isFolder(head.harnessDir)) return { ok: false, code: "unavailable", reason: FOLDER_GONE };
  return noted(home, await writeConnectionBindings(head.harnessDir, change));
}

/** A write's answer, once its raw trouble is in Home's own log. */
function noted<W extends { readonly ok: boolean }>(home: ConnectionHome, wrote: W): W {
  if (!wrote.ok) warnTrouble(wrote, home.onWarn);
  return wrote;
}

/** A bind through a GitHub App, refused because Home does not list the harness here. */
function notListed(
  home: ConnectionHome,
  listing: Exclude<Listing, "here">,
  head: ProjectHead,
): ProjectPlan {
  const trouble = listTrouble(home);
  if (trouble !== undefined) return { ok: false, refusal: trouble };
  const [message, verb] = {
    elsewhere: [
      "This folder is a copy of a harness Home lists elsewhere, whose GitHub App repositories are not its own.",
      `crewhaus harness add ${shellWord(head.harnessDir)}`,
    ],
    moved: [
      "Home lists this harness at a folder that is gone. Tell Home where it is now, then run this again.",
      relocateVerb(head.harness, shellWord(head.harnessDir)),
    ],
    none: [
      "Home does not list this harness here, so no GitHub App repository is bound to it.",
      `crewhaus harness add ${shellWord(head.harnessDir)}`,
    ],
  }[listing] as [string, string];
  return refused("precondition_failed", "harness_unregistered", message, { verb });
}

/**
 * The API of the server a GitHub connection's own credential is for: an installation's app's
 * server, or the server an env credential was added for (GitHub's own unless it names
 * another). With no credential, the server it was added for when it names one, else
 * `undefined`: there is nothing that may go to only one server.
 */
function connectionApi(
  found: ConnectionRecord,
  subject: { readonly host?: string; readonly apiOrigin?: string },
): string | undefined {
  if (found.provider !== "github") return undefined;
  if (found.credentialRef === undefined) return subject.apiOrigin;
  if (found.credentialRef.kind === "installation") {
    return subject.host === undefined ? undefined : githubApiBaseOf(subject.host);
  }
  return subject.apiOrigin ?? GITHUB_SERVER.api;
}

/** A failed end, with whatever else the receipt has to name. */
function failedSettle(code: ErrorCode, problem: string, effects: readonly ReceiptEffect[] = []) {
  return {
    settle: {
      state: "failed" as const,
      outcome: outcomeOf(code),
      ...(effects.length > 0 ? { effects } : {}),
    },
    value: { problem },
  };
}

/**
 * Append what an effect did to the harness's project event log, once for its receipt. The
 * answer is for the receipt's effects: nothing when it was written, and one failed, advisory
 * effect when it was not, since the change itself stands.
 */
async function logEvents(
  harnessDir: string,
  events: readonly ProjectEvent[],
  of: { readonly cmd?: string | undefined; readonly now?: (() => number) | undefined },
): Promise<readonly ReceiptEffect[]> {
  // A folder that is gone has no log and no reader: nothing is made there to hold one.
  if (events.length === 0 || !isFolder(harnessDir)) return [];
  const wrote = await appendProjectEvents(harnessDir, events, {
    ...(of.cmd !== undefined ? { cmd: of.cmd } : {}),
    ...(of.now !== undefined ? { now: of.now } : {}),
  });
  return wrote.ok ? [] : [{ kind: "events", status: "failed", note: wrote.reason }];
}

/** What a write of the harness's own binding file answers. */
type HarnessWrite =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly reason: string };

/**
 * Give a harness access: Home's record of one binding and the harness's own file, as one
 * step. `write` runs while Home's record is held, and when it is turned down that record is
 * put back first. `expected` is what the bind was planned from: a record that changed since
 * is a conflict, and stays. What takes access away goes through {@link takeAccess}.
 */
async function withHomeRecord(
  home: ConnectionHome,
  head: ProjectHead,
  name: string,
  binding: HomeInstallationBinding,
  expected: HomeInstallationBinding | null,
  write: () => Promise<HarnessWrite>,
): Promise<HarnessWrite> {
  let wrote: HarnessWrite | undefined;
  const recorded = noted(
    home,
    await writeHomeInstallationBinding(
      home.hangarRoot,
      { harness: head.harness, name, binding, expected },
      async () => {
        wrote = await write();
        return wrote;
      },
    ),
  );
  if (recorded.ok) return { ok: true };
  if (recorded.code === "undone" && wrote !== undefined) return wrote;
  return {
    ok: false,
    code: recorded.code === "conflict" ? "conflict" : "unavailable",
    reason: recorded.reason,
  };
}

/**
 * What taking access away came to: the binding Home recorded until then, when there was one;
 * `stale` says why another change's record was left.
 */
type Taken = {
  readonly ok: boolean;
  readonly was?: HomeInstallationBinding;
  readonly stale?: string;
  /** Tokens that are over, and tokens GitHub did not confirm so. */
  readonly tokens: { readonly ended: number; readonly left: number };
  readonly effects: readonly ReceiptEffect[];
};

/** What another record still gives a harness, for a command's receipt and for its answer. */
function saying(home: ConnectionHome, around: ReturnType<typeof accessAround>, name: string) {
  const said = standsSaid(home, around, name);
  return {
    effects: standsEffects(said),
    value: said.named.length > 0 ? { stands: said.named } : {},
  };
}

/** A change whose record moved on since it was planned: it is turned down, with what it ended. */
function overtaken(stale: string, effects: readonly ReceiptEffect[]) {
  return {
    settle: { state: "rejected" as const, outcome: outcomeOf("conflict"), effects },
    value: { problem: stale },
  };
}

/**
 * Take away access a harness has through one binding: Home's record of it goes, or becomes
 * the narrower `next`, and every token issued for it ends. Nothing under the harness decides
 * whether this happens, and nothing puts it back. Tokens end even when Home's record cannot
 * be written: `ok` is false then.
 *
 * With `expected`, which a bind gives, the record must still be the one the change was
 * planned from. When it is not, another change decided this name: `stale`, the record stays
 * as that change left it, and only a token it does not bear out ends. An unbind gives none.
 */
async function takeAccess(
  home: ConnectionHome,
  github: GithubAccessPorts | undefined,
  head: UnbindHead,
  name: string,
  next: HomeInstallationBinding | null,
  expected?: HomeInstallationBinding,
): Promise<Taken> {
  const recorded = noted(
    home,
    await writeHomeInstallationBinding(home.hangarRoot, {
      harness: head.harness,
      name,
      binding: next,
      ...(expected !== undefined ? { expected } : {}),
    }),
  );
  const stale = !recorded.ok && recorded.code === "conflict" ? recorded.reason : undefined;
  const over = await endLeases(
    { hangarRoot: home.hangarRoot, ...(github ?? NO_GITHUB) },
    { harness: head.harness, binding: name, ...(stale === undefined ? { all: true } : {}) },
    head.harnessDir !== undefined ? [{ id: head.harness, dir: head.harnessDir }] : [],
  );
  // A lease file Home has no token on record for opens nothing; it goes too.
  if (stale === undefined && head.harnessDir !== undefined) deleteLease(head.harnessDir, name);
  return {
    ok: recorded.ok,
    ...(recorded.ok && recorded.was !== undefined ? { was: recorded.was } : {}),
    ...(stale !== undefined ? { stale } : {}),
    tokens: { ended: over.ended.length, left: over.left.length },
    effects: [
      ...(recorded.ok
        ? []
        : [{ kind: "binding", status: "failed" as const, note: recorded.reason }]),
      ...leaseEffects(over),
    ],
  };
}

/** What an unbind did when Home had no binding on record under the name for this harness. */
function unbound(
  name: string,
  tokens: Taken["tokens"],
  entry: ConnectionBinding | undefined,
  wrote: boolean,
): string {
  const out = entry !== undefined && wrote ? ` Took ${name} out of this folder.` : "";
  if (tokens.ended > 0) return `Ended the GitHub token Home had out for ${name}.${out}`;
  if (tokens.left > 0) {
    return `Home had a GitHub token out for ${name}, and it may not be over yet.${out}`;
  }
  return entry !== undefined
    ? `Took ${name} out of this folder only: Home had no GitHub binding on record as ${name} for this harness.`
    : `Nothing is bound as ${name} for this harness any more, in this folder or on Home's record.`;
}

/** What is left in the harness's folder once Home's side is done, when its file did not follow. */
function folderLeft(
  wrote: { readonly ok: boolean; readonly reason?: string },
  says: string,
): ReceiptEffect[] {
  return wrote.ok ? [] : [{ kind: "binding", status: "failed", note: `${says}: ${wrote.reason}` }];
}

/** A binding write that was turned down: `rejected` only when another change came first. */
function notWritten(wrote: { readonly code: string; readonly reason: string }) {
  return wrote.code === "conflict"
    ? {
        settle: { state: "rejected" as const, outcome: outcomeOf("conflict") },
        value: { problem: wrote.reason },
      }
    : failedSettle(wrote.code === "invalid" ? "invalid" : "unavailable", wrote.reason);
}

function portCode(code: string): ErrorCode {
  if (code === "unavailable" || code === "credential_unavailable" || code === "unsupported_host") {
    return "unavailable";
  }
  if (code === "not_found" || code === "invalid" || code === "unsupported") return code;
  return "precondition_failed";
}

/** The connection and project commands, planned: every refusal the records can decide comes first. */
export function projectCommands(ports: ProjectPorts = {}) {
  return {
    /** `connections.repositories.add`: a connection, `pending` until its first sync. */
    async add(
      home: ConnectionHome,
      caller: ConnectionCaller,
      body: ConnectionAddRequest,
    ): Promise<ProjectPlan> {
      if (!caller.managesRegistry) {
        return refused(
          "forbidden",
          "not_allowed",
          "Adding a connection needs permission to manage Home's registry.",
        );
      }
      let subject: { label: string; repo?: string; path?: string; apiOrigin?: string };
      if (body.provider === "github") {
        if (
          typeof body.repo !== "string" ||
          !REPO_SLUG_RE.test(body.repo) ||
          body.path !== undefined
        ) {
          return refused("invalid", "invalid_field", "A hosted repository is owner/name.", {
            field: "repo",
          });
        }
        if (body.apiOrigin !== undefined && !CONNECTION_API_ORIGIN_RE.test(body.apiOrigin)) {
          return refused(
            "invalid",
            "invalid_field",
            "A server is an https origin, such as https://ghe.example.com.",
            { field: "apiOrigin" },
          );
        }
        // Either of a server's origins names it, and its API's is kept. GitHub's own server
        // is the default, so only another one is recorded.
        const server =
          body.apiOrigin !== undefined ? codehostServerOf(body.apiOrigin) : GITHUB_SERVER;
        const other =
          server !== undefined && server.api !== GITHUB_SERVER.api ? { apiOrigin: server.api } : {};
        subject = { label: body.repo, repo: body.repo, ...other };
      } else if (body.provider === "local") {
        if (
          typeof body.path !== "string" ||
          !isAbsolute(body.path) ||
          body.repo !== undefined ||
          body.credentialRef !== undefined ||
          body.apiOrigin !== undefined
        ) {
          return refused(
            "invalid",
            "invalid_field",
            "A local folder is named by its full path, with no credential.",
            { field: "path" },
          );
        }
        let real: string;
        try {
          real = realpathSync(body.path);
          if (!statSync(real).isDirectory()) throw new Error("not a folder");
        } catch {
          return refused(
            "invalid",
            "folder_unreadable",
            "That folder is not there, or is not a folder.",
            { field: "path" },
          );
        }
        subject = { label: basename(real), path: real };
      } else {
        return refused("invalid", "invalid_field", "A repository is on github or a local folder.", {
          field: "provider",
        });
      }
      const digest = await connectionSubjectDigest(
        home.hangarRoot,
        body.provider,
        subject.repo !== undefined
          ? repositorySubject(subject.repo, subject.apiOrigin)
          : (subject.path as string),
      );
      const fold = foldConnections(home.hangarRoot, { cap: Number.MAX_SAFE_INTEGER });
      if (!fold.ok) return refused("unavailable", "log_unreadable", fold.reason);
      const same = fold.connections.find((c) => c.subjectDigest === digest);
      if (same !== undefined) {
        return refused("conflict", "already_connected", "That repository is already connected.", {
          current: same.id,
          verb: `crewhaus repo show ${same.id}`,
        });
      }
      const subjects = readSubjects(home.hangarRoot);
      if (subjects.state === "unreadable")
        return refused("unavailable", "subjects_unreadable", subjects.reason);
      const rev = subjects.state === "present" ? subjects.rev : 0;
      return {
        ok: true,
        effect: async (receipt) => {
          const con = mintId("con");
          const named = noted(home, await writeSubjects(home.hangarRoot, { con, subject }, rev));
          if (!named.ok) {
            return named.code === "conflict"
              ? {
                  settle: { state: "rejected", outcome: outcomeOf("conflict") },
                  value: { problem: named.reason },
                }
              : failedSettle("unavailable", named.reason);
          }
          const line = await appendConnection(home.hangarRoot, {
            v: 1,
            at: new Date((home.now ?? Date.now)()).toISOString(),
            id: con,
            event: "added",
            state: "pending",
            kind: "repository",
            provider: body.provider,
            owner: receipt.actor,
            cmd: receipt.id,
            ...(body.credentialRef !== undefined ? { credentialRef: body.credentialRef } : {}),
            subjectDigest: digest,
          });
          const wrote = noted(home, line);
          if (!wrote.ok)
            return failedSettle(wrote.code === "invalid" ? "invalid" : "unavailable", wrote.reason);
          return {
            settle: {
              state: "succeeded",
              effects: [{ kind: "connection", ref: connectionRef(con), status: "done" }],
            },
            value: { connection: con },
          };
        },
      };
    },

    /** `connections.remove`: refused while a harness binds it. */
    remove(home: ConnectionHome, caller: ConnectionCaller, con: string): ProjectPlan {
      if (!caller.managesRegistry) {
        return refused(
          "forbidden",
          "not_allowed",
          "Removing a connection needs permission to manage Home's registry.",
        );
      }
      const found = connectionOf(home.hangarRoot, con);
      if ("code" in found) return { ok: false, refusal: found };
      const binders = registeredBinders(home, con);
      if ("unreadable" in binders) {
        return refused(
          "unavailable",
          "harness_unreadable",
          `Home cannot read harness ${binders.unreadable}'s folder or bindings, so it cannot tell whether it binds this connection. Say where it is now, repair its bindings, or take it off Home's list.`,
          { verb: binders.verb },
        );
      }
      const [binder] = binders.binders;
      if (binder !== undefined) {
        return refused(
          "conflict",
          "connection_bound",
          `A harness still binds this connection (${binders.binders.map((b) => b.harness).join(", ")}). Unbind it first.`,
          { verb: unbindVerb(binder.name, binder.harness) },
        );
      }
      return {
        ok: true,
        effect: async (receipt) => {
          const wrote = noted(
            home,
            await appendConnection(
              home.hangarRoot,
              connectionLineFrom(found, {
                event: "removed",
                state: "removed",
                at: new Date((home.now ?? Date.now)()).toISOString(),
                cmd: receipt.id,
              }),
            ),
          );
          if (!wrote.ok) {
            return wrote.code === "conflict"
              ? {
                  settle: { state: "rejected", outcome: outcomeOf("conflict") },
                  value: { problem: wrote.reason },
                }
              : failedSettle("unavailable", wrote.reason);
          }
          const over = await endLeases(
            { hangarRoot: home.hangarRoot, ...(ports.github ?? NO_GITHUB) },
            { under: new Set([con]), all: true },
            home.registeredDirs(),
          );
          return {
            settle: {
              state: "succeeded",
              effects: [
                { kind: "connection", ref: connectionRef(con), status: "done" },
                ...(wrote.bindingsLeft !== undefined
                  ? [
                      {
                        kind: "binding",
                        status: "failed" as const,
                        note: `Home may still have bindings to it: ${wrote.bindingsLeft}`,
                      },
                    ]
                  : []),
                ...leaseEffects(over),
              ],
            },
            value: { connection: con },
          };
        },
      };
    },

    /**
     * `connections.bind`: the caller owns the connection or manages Home's registry. A name
     * the build declares in `repositories:` must name the same repository, and the same base
     * when one is given. A repository a GitHub App reaches is bound only to a harness Home
     * lists, at the folder it lists. Binding at another scope, or to another repository,
     * ends the token the old binding had.
     *
     * A bind that narrows what Home recorded is decided from Home's records alone: nothing
     * in the harness's folder refuses it, and neither does a folder that is gone. A bind that
     * narrows a name or moves it also says when another Home that serves the list still has
     * access on record for this harness under it.
     */
    bind(
      home: ConnectionHome,
      head: ProjectHead,
      caller: ConnectionCaller,
      body: ConnectionBindRequest,
    ): ProjectPlan {
      if (typeof body.name !== "string" || !CONNECTION_BINDING_RE.test(body.name)) {
        return refused(
          "invalid",
          "invalid_field",
          "A binding's name is a-z, 0-9 and -, from a letter.",
          { field: "name" },
        );
      }
      if (body.base !== undefined && !isBranch(body.base)) {
        return refused("invalid", "invalid_field", "The base is a branch name.", { field: "base" });
      }
      const found = connectionOf(home.hangarRoot, body.connection);
      if ("code" in found) return { ok: false, refusal: found };
      if (
        found.owner !== caller.by &&
        !caller.managesRegistry &&
        !holdsConnectionGrant(home.hangarRoot, found.id, caller.by)
      ) {
        return refused(
          "forbidden",
          "not_allowed",
          "Binding a connection needs its owner, permission to manage Home's registry, or a use-grant from its owner.",
        );
      }
      if (found.provider === "local" && body.scope !== "read") {
        return refused("invalid", "invalid_field", "A local folder is bound to read only.", {
          field: "scope",
        });
      }
      const listing = listingOf(home, head);
      // Home's record is this harness's only at the folder Home lists it at. Any other folder
      // holds a name for itself alone, whatever id it carries.
      const listed = listing === "here";
      const homes = readHomeInstallationBindings(home.hangarRoot);
      const recorded =
        listed && homes.state === "present" ? homes.bindings[head.harness]?.[body.name] : undefined;
      const viaApp = found.credentialRef?.kind === "installation" ? found.credentialRef : undefined;
      const narrows =
        recorded !== undefined &&
        recorded.connection === found.id &&
        recorded.repoId === viaApp?.repoId &&
        recorded.scope === "propose" &&
        body.scope === "read";
      const subjects = readSubjects(home.hangarRoot);
      const subject =
        (subjects.state === "present" ? subjects.subjects[found.id] : undefined) ??
        (narrows ? { label: recorded.repo, repo: recorded.repo } : undefined);
      if (
        subject === undefined ||
        // An app's repository names its server: nothing falls back to another one.
        (viaApp !== undefined &&
          !narrows &&
          (subject.repo === undefined || subject.host === undefined))
      ) {
        return refused(
          "unavailable",
          "subject_unreadable",
          "What this connection names could not be read.",
        );
      }
      if (viaApp !== undefined && listing !== "here") return notListed(home, listing, head);
      // What ends the access this name has, when the folder is what stands in the way: by the
      // harness's id where Home lists it, so it runs whether or not the folder is there.
      const endsIt = { verb: unbindVerb(body.name, listed ? head.harness : head.harnessDir) };
      if (homes.state === "unreadable" && listed)
        return refused("unavailable", "bindings_unreadable", homes.reason, endsIt);
      if (!narrows && !isFolder(head.harnessDir))
        return folderGone(recorded !== undefined ? endsIt.verb : relocateVerb(head.harness));
      let declared: ReturnType<typeof readActiveBindings>;
      try {
        declared = readActiveBindings(head.harnessDir);
      } catch (err) {
        if (!(err instanceof WorkspaceConfigError)) throw err;
        if (!narrows)
          return refused(
            "unavailable",
            "bindings_unreadable",
            err.message,
            recorded !== undefined ? endsIt : {},
          );
      }
      const built = declared?.repositories.find((r) => r.name === body.name);
      const api = connectionApi(found, subject);
      if (
        !narrows &&
        built !== undefined &&
        api !== undefined &&
        !serverHolds(api, [built.server.api, built.server.git])
      ) {
        return refused(
          "conflict",
          "connection_mismatch",
          `This connection was added for ${new URL(api).origin}, and the build declares ${body.name} on another server (${built.server.api}, git from ${built.server.git}). A connection's credential goes only to its own server: add the repository again for the build's server, bind this one under another name, or change the build's repositories block.`,
          { field: "name" },
        );
      }
      if (!narrows && built !== undefined) {
        if (found.provider !== "github" || built.repo !== subject.repo) {
          return refused(
            "conflict",
            "connection_mismatch",
            `The build declares ${body.name} as another repository. Bind it under another name, or change the build's repositories block.`,
            { field: "name" },
          );
        }
        if (body.base !== undefined && body.base !== built.base) {
          return refused(
            "conflict",
            "connection_mismatch",
            `The build declares ${body.name} on ${built.base}, not ${body.base}.`,
            { field: "base" },
          );
        }
      }
      const read = readConnectionBindings(head.harnessDir);
      if (read.state === "unreadable" && !narrows)
        return refused(
          "unavailable",
          "bindings_unreadable",
          read.reason,
          recorded !== undefined ? endsIt : {},
        );
      const rev = read.state === "present" ? read.file.rev : 0;
      const existing = read.state === "present" ? read.file.bindings[body.name] : undefined;
      if (!narrows && existing !== undefined && existing.connection !== found.id) {
        return refused(
          "conflict",
          "name_taken",
          `${body.name} already binds another connection. Unbind it first.`,
          endsIt,
        );
      }
      const homeBinding =
        viaApp !== undefined
          ? {
              connection: found.id,
              repoId: viaApp.repoId,
              repo: subject.repo ?? (recorded?.repo as string),
              scope: body.scope,
            }
          : undefined;
      // What Home recorded under this name for another repository ends with this bind.
      const moves =
        recorded !== undefined &&
        (recorded.connection !== found.id || recorded.repoId !== viaApp?.repoId);
      return {
        ok: true,
        effect: async (receipt) => {
          const at = new Date((head.now ?? Date.now)()).toISOString();
          const binding: ConnectionBinding = {
            connection: found.id,
            kind: "repository",
            provider: found.provider,
            scope: body.scope,
            ...(subject.repo !== undefined ? { repo: subject.repo } : {}),
            ...(subject.path !== undefined ? { path: subject.path } : {}),
            ...(found.credentialRef !== undefined ? { credentialRef: found.credentialRef } : {}),
            // Whatever its credential, the server the connection was added for stays with it.
            ...(subject.apiOrigin !== undefined ? { apiOrigin: subject.apiOrigin } : {}),
            ...((body.base ?? built?.base) !== undefined
              ? { base: (body.base ?? built?.base) as string }
              : {}),
            boundAt: at,
            boundBy: receipt.actor,
            cmd: receipt.id,
          };
          const ref = connectionRef(found.id);
          if (narrows && homeBinding !== undefined) {
            const taken = await takeAccess(
              home,
              ports.github,
              head,
              body.name,
              homeBinding,
              recorded,
            );
            if (taken.stale !== undefined) return overtaken(taken.stale, taken.effects);
            const wrote = await ownFile(home, head, { set: body.name, binding });
            const still = saying(home, accessElsewhere(home, head.harness, body.name), body.name);
            const effects: ReceiptEffect[] = [
              { kind: "binding", ref, status: taken.ok ? "done" : "failed" },
              ...taken.effects,
              ...folderLeft(
                wrote,
                `${body.name} is bound to read, and the harness's own file still says otherwise, so no access is issued for it`,
              ),
              ...still.effects,
              ...(wrote.ok
                ? await logEvents(
                    head.harnessDir,
                    [{ type: "connection.bound", connection: found.id }],
                    { cmd: receipt.id, now: head.now },
                  )
                : []),
            ];
            return taken.ok
              ? {
                  settle: { state: "succeeded", effects },
                  value: { connection: found.id, ...still.value },
                }
              : {
                  settle: { state: "failed", outcome: outcomeOf("unavailable"), effects },
                  value: {
                    problem: `Home's record of ${body.name} was not narrowed.`,
                    ...still.value,
                  },
                };
          }
          const taken: Taken = moves
            ? await takeAccess(home, ports.github, head, body.name, null, recorded)
            : { ok: true, tokens: { ended: 0, left: 0 }, effects: [] };
          if (taken.stale !== undefined) return overtaken(taken.stale, taken.effects);
          const still = moves
            ? saying(home, accessElsewhere(home, head.harness, body.name), body.name)
            : { effects: [], value: {} };
          const ended: readonly ProjectEvent[] =
            taken.was !== undefined && taken.was.connection !== found.id
              ? [{ type: "connection.unbound", connection: taken.was.connection }]
              : [];
          const write = async (): Promise<HarnessWrite> =>
            // Asked again while Home's record is held: access is recorded only for the harness
            // the list still names at this folder.
            homeBinding !== undefined && listingOf(home, head) !== "here"
              ? {
                  ok: false,
                  code: "conflict",
                  reason:
                    "Home's list of harnesses changed meanwhile, and this harness is not on it here. Look at it and decide again.",
                }
              : noted(
                  home,
                  await writeConnectionBindings(
                    head.harnessDir,
                    { set: body.name, binding },
                    { expectedRev: rev },
                  ),
                );
          if (homeBinding !== undefined) home.noteHome?.();
          const wrote: HarnessWrite = !taken.ok
            ? {
                ok: false,
                code: "unavailable",
                reason: `Home's record of ${body.name} could not be changed.`,
              }
            : homeBinding !== undefined
              ? await withHomeRecord(
                  home,
                  head,
                  body.name,
                  homeBinding,
                  moves ? null : (recorded ?? null),
                  write,
                )
              : await write();
          if (!wrote.ok) {
            if (!moves) return notWritten(wrote);
            // The access it had is over all the same.
            return {
              settle: {
                state: "failed",
                outcome: outcomeOf("unavailable"),
                effects: [
                  { kind: "binding", ref, status: "failed" },
                  ...taken.effects,
                  ...still.effects,
                  ...(await logEvents(head.harnessDir, ended, { cmd: receipt.id, now: head.now })),
                ],
              },
              value: { problem: wrote.reason, ...still.value },
            };
          }
          const over =
            homeBinding !== undefined
              ? await endLeases(
                  { hangarRoot: home.hangarRoot, ...(ports.github ?? NO_GITHUB) },
                  { harness: head.harness, binding: body.name },
                  [{ id: head.harness, dir: head.harnessDir }],
                )
              : { ended: [], left: [] };
          // The managed clone's directory, made now, so a run that starts later counts the
          // clone as the engine's. A folder read in place has none.
          if (found.provider !== "local") ensureBindingDir(head.harnessDir, body.name);
          const logged = await logEvents(
            head.harnessDir,
            [...ended, { type: "connection.bound", connection: found.id }],
            { cmd: receipt.id, now: head.now },
          );
          return {
            settle: {
              state: "succeeded",
              effects: [
                { kind: "binding", ref, status: "done" },
                ...taken.effects,
                ...leaseEffects(over),
                ...still.effects,
                ...logged,
              ],
            },
            value: { connection: found.id, ...still.value },
          };
        },
      };
    },

    /**
     * `connections.unbind`: the binding goes; the managed clone stays. The answer says that
     * access is over only when Home's own record of the name was ended.
     *
     * - **A harness at the folder Home lists it at**, or, with no folder, any harness Home's
     *   record names: what Home records under the name when the command runs goes first, with
     *   every token issued for it, and the harness's own entry follows. It always goes
     *   through, whether or not the folder is there. The receipt names the connection whose
     *   access ended. The answer says when another Home that serves the list still has access
     *   on record for this harness under this name. When Home recorded nothing under it, only
     *   the folder's own entry goes: the answer says so, and what else stands under the name.
     * - **A folder Home does not list**: refused while Home has the name on record for any
     *   harness, or its record cannot be read, whatever the folder's own files say of whose
     *   it is. Otherwise the folder's own entry goes, and the answer says that is all.
     *
     * What stands on another record is named only in the answer; the receipt counts it.
     */
    unbind(home: ConnectionHome, head: UnbindHead, name: string): ProjectPlan {
      if (!CONNECTION_BINDING_RE.test(name)) {
        return refused("invalid", "invalid_field", "A binding's name is a-z, 0-9 and -.", {
          field: "name",
        });
      }
      const { harnessDir } = head;
      const named = (n: string): boolean => n === name;
      const elsewhere = () => accessElsewhere(home, head.harness, name);
      if (harnessDir === undefined) return unbindRecorded();
      return listingOf(home, { ...head, harnessDir }) === "here"
        ? unbindListed(harnessDir)
        : unbindOffList(harnessDir);

      /** The unbind's one event, in the harness's own log; `con` is what the name bound. */
      async function logUnbound(dir: string, con: string | undefined, cmd: string) {
        if (con === undefined) return [];
        return logEvents(dir, [{ type: "connection.unbound", connection: con }], {
          cmd,
          now: home.now,
        });
      }

      function held(dir: string) {
        const read = readConnectionBindings(dir);
        return {
          read,
          binding: read.state === "present" ? read.file.bindings[name] : undefined,
        };
      }

      /** Why the folder has no entry to take out, or `undefined`; with the records that stand. */
      function nothingThere(dir: string): ProjectPlan | undefined {
        if (!isFolder(dir)) return folderGone(relocateVerb(head.harness));
        const { read, binding } = held(dir);
        if (read.state === "unreadable")
          return refused("unavailable", "bindings_unreadable", read.reason);
        if (binding !== undefined) return undefined;
        const around = accessAround(home, { harness: head.harness, dir }, named);
        const [broken] = around.unread;
        if (broken !== undefined)
          return refused("unavailable", "bindings_unreadable", repairWords(home, broken));
        const verb = firstEnd(home, around.mine);
        return refused(
          "not_found",
          "binding_unknown",
          [`No repository is bound as ${name}.`, ...standsSaid(home, around, name).named].join(" "),
          verb !== undefined ? { verb } : {},
        );
      }

      function unbindRecorded(): ProjectPlan {
        const around = accessAround(home, { harness: head.harness }, named);
        const [broken] = around.unread;
        // What this Home has on record is ended all the same: the answer names the other.
        if (broken !== undefined && around.own.length === 0) {
          return refused("unavailable", "bindings_unreadable", repairWords(home, broken));
        }
        if (around.own.length === 0) {
          return refused(
            "not_found",
            "binding_unknown",
            [
              `Home has no GitHub access on record as ${name} for ${head.harness}, and does not list it.`,
              ...standsSaid(home, around, name).named,
            ].join(" "),
            { verb: firstEnd(home, around.mine) ?? "crewhaus harness list" },
          );
        }
        return {
          ok: true,
          effect: async () => {
            const taken = await takeAccess(home, ports.github, head, name, null);
            const still = saying(home, elsewhere(), name);
            const con = taken.was?.connection;
            const did = `Ended ${name} for ${head.harness}. ${
              home.listUnreadable?.() === undefined
                ? "Home lists no folder for that harness"
                : "Home cannot read its list of harnesses"
            }, so a folder that lists ${name} still does.`;
            return {
              settle: {
                state: taken.ok ? "succeeded" : "failed",
                ...(taken.ok ? {} : { outcome: outcomeOf("unavailable") }),
                effects: [
                  {
                    kind: "binding",
                    ...(con !== undefined ? { ref: connectionRef(con) } : {}),
                    status: taken.ok ? "done" : "failed",
                  },
                  ...taken.effects,
                  ...still.effects,
                ],
              },
              value: {
                ...(con !== undefined ? { connection: con } : {}),
                ...(taken.ok ? { did } : { problem: `Home's record of ${name} was not changed.` }),
                ...still.value,
              },
            };
          },
        };
      }

      function unbindOffList(dir: string): ProjectPlan {
        const stands = () => refusedOffList(home, dir, name);
        const refusal = stands();
        if (refusal !== undefined) return { ok: false, refusal };
        const nothing = nothingThere(dir);
        if (nothing !== undefined) return nothing;
        return {
          ok: true,
          effect: async (receipt) => {
            const since = stands();
            if (since !== undefined) return overtaken(since.message, []);
            const con = held(dir).binding?.connection;
            const value = con !== undefined ? { connection: con } : {};
            const ref = con !== undefined ? { ref: connectionRef(con) } : {};
            const wrote = await ownFile(home, { harnessDir: dir }, { remove: name });
            if (!wrote.ok) {
              return {
                settle: {
                  state: "failed",
                  outcome: outcomeOf("unavailable"),
                  effects: [{ kind: "binding", ...ref, status: "failed" }],
                },
                value: { ...value, problem: wrote.reason },
              };
            }
            deleteLease(dir, name);
            const did = `Took ${name} out of this folder only: Home lists no harness here, so no access was ended.`;
            const logged = await logUnbound(dir, con, receipt.id);
            return {
              settle: {
                state: "succeeded",
                effects: [{ kind: "binding", ...ref, status: "done", note: did }, ...logged],
              },
              value: { ...value, did },
            };
          },
        };
      }

      function unbindListed(dir: string): ProjectPlan {
        // A record that cannot be read may hold it: the unbind runs, and says what it could not do.
        const recorded =
          readHomeInstallationBindings(home.hangarRoot).state === "unreadable" ||
          accessAround(home, { harness: head.harness }, named).own.length > 0;
        if (!recorded) {
          const nothing = nothingThere(dir);
          if (nothing !== undefined) return nothing;
        }
        return {
          ok: true,
          effect: async (receipt) => {
            const entry = held(dir).binding;
            const taken = await takeAccess(home, ports.github, head, name, null);
            const { ended, left } = taken.tokens;
            // Another harness's access, or one no row places, is this command's to mention only
            // when Home had nothing on record for this one.
            const had = !taken.ok || taken.was !== undefined || ended + left > 0;
            const still = saying(
              home,
              had ? elsewhere() : accessAround(home, { harness: head.harness, dir }, named),
              name,
            );
            const con = taken.was?.connection ?? entry?.connection;
            const value = {
              ...(con !== undefined ? { connection: con } : {}),
              ...still.value,
            };
            const binding: ReceiptEffect = {
              kind: "binding",
              ...(con !== undefined ? { ref: connectionRef(con) } : {}),
              status: "done",
            };
            const wrote = await ownFile(home, { harnessDir: dir }, { remove: name });
            const failed: ReceiptEffect = { ...binding, status: "failed" };
            // One event whether Home's record, the folder's entry or both went; none while the
            // folder still lists it, since what its pages show has not changed.
            const logged =
              wrote.ok && (taken.was !== undefined || entry !== undefined)
                ? await logUnbound(dir, con, receipt.id)
                : [];
            if (!taken.ok) {
              return {
                settle: {
                  state: "failed",
                  outcome: outcomeOf("unavailable"),
                  effects: [
                    failed,
                    ...taken.effects,
                    ...folderLeft(wrote, `The harness's own file still lists ${name}`),
                    ...still.effects,
                    ...logged,
                  ],
                },
                value: { ...value, problem: `Home's record of ${name} could not be changed.` },
              };
            }
            if (!had && !wrote.ok) {
              return {
                settle: {
                  state: "failed",
                  outcome: outcomeOf("unavailable"),
                  effects: [failed, ...still.effects],
                },
                value: { ...value, problem: wrote.reason },
              };
            }
            const did =
              taken.was !== undefined ? undefined : unbound(name, taken.tokens, entry, wrote.ok);
            return {
              settle: {
                state: "succeeded",
                effects: [
                  { ...binding, ...(did !== undefined ? { note: did } : {}) },
                  ...taken.effects,
                  ...folderLeft(
                    wrote,
                    `Home ended ${name}, and the harness's own file could not follow, so it may still list it`,
                  ),
                  ...still.effects,
                  ...logged,
                ],
              },
              value: { ...value, ...(did !== undefined ? { did } : {}) },
            };
          },
        };
      }
    },

    /**
     * `connections.grant` / `connections.ungrant`: let one member bind a connection, or take
     * that back. Only its owner, or someone who manages Home's registry, decides. Taking a
     * grant back stops new binds; a binding made with it stays until it is unbound.
     */
    grant(
      home: ConnectionHome,
      caller: ConnectionCaller,
      con: string,
      member: string,
      granted: boolean,
    ): ProjectPlan {
      if (!isId("prn", member)) {
        return refused("invalid", "invalid_field", "A member is named prn_….", { field: "prn" });
      }
      const found = connectionOf(home.hangarRoot, con);
      if ("code" in found) return { ok: false, refusal: found };
      if (found.owner !== caller.by && !caller.managesRegistry) {
        return refused(
          "forbidden",
          "not_allowed",
          "Sharing a connection needs its owner, or permission to manage Home's registry.",
        );
      }
      const read = readConnectionGrants(home.hangarRoot);
      if (read.state === "unreadable")
        return refused("unavailable", "grants_unreadable", read.reason);
      const rev = read.state === "present" ? read.rev : 0;
      return {
        ok: true,
        effect: async () => {
          const wrote = noted(
            home,
            await writeConnectionGrants(home.hangarRoot, { con, member, granted }, rev),
          );
          if (!wrote.ok) {
            return wrote.code === "conflict"
              ? {
                  settle: { state: "rejected", outcome: outcomeOf("conflict") },
                  value: { problem: wrote.reason },
                }
              : failedSettle("unavailable", wrote.reason);
          }
          return {
            settle: {
              state: "succeeded",
              effects: [{ kind: "grant", ref: connectionRef(con), status: "done" }],
            },
            value: { connection: con },
          };
        },
      };
    },

    /**
     * `connections.sync`: the binding's managed clone, fetched at its base; the connection
     * moves to `connected`, or `unreachable` when the host could not be read. What a GitHub
     * App reaches stays as the app's own sync left it ({@link moveConnection}).
     */
    sync(home: ConnectionHome | undefined, head: ProjectHead, name: string): ProjectPlan {
      const read = readConnectionBindings(head.harnessDir);
      if (read.state === "unreadable")
        return refused("unavailable", "bindings_unreadable", read.reason);
      const binding = read.state === "present" ? read.file.bindings[name] : undefined;
      if (binding === undefined) {
        return refused("not_found", "binding_unknown", `No repository is bound as ${name}.`, {
          verb: BIND_VERB,
        });
      }
      if (binding.provider !== "github") {
        return refused(
          "unsupported",
          "nothing_to_sync",
          "A local folder is read in place; it has nothing to sync.",
          { verb: null },
        );
      }
      const port = ports.sync;
      if (port === undefined)
        return refused("unsupported", "not_served", PROJECT_NOT_SERVED, { verb: null });
      return {
        ok: true,
        effect: async (receipt) => {
          const answer = await port(head, name, receipt.id);
          const state =
            home === undefined
              ? undefined
              : await moveConnection(
                  home,
                  binding.connection,
                  answer.ok ? "connected" : "unreachable",
                  receipt.id,
                );
          const logged = await logEvents(
            head.harnessDir,
            [
              {
                type: "connection.synced",
                connection: binding.connection,
                sync: answer.ok ? "ok" : "failed",
                ...(state !== undefined ? { state } : {}),
              },
            ],
            { cmd: receipt.id, now: head.now },
          );
          if (!answer.ok) return failedSettle(portCode(answer.code), answer.message, logged);
          return {
            settle: {
              state: "succeeded",
              effects: [
                { kind: "sync", ref: connectionRef(binding.connection), status: "done" },
                ...logged,
              ],
            },
            value: { connection: binding.connection },
          };
        },
      };
    },

    /**
     * `project.discover`: collect every bound repository, the picked issues and the usage
     * file, and record them.
     */
    discover(head: ProjectHead, issues: readonly string[] | undefined): ProjectPlan {
      const read = readConnectionBindings(head.harnessDir);
      if (read.state === "unreadable")
        return refused("unavailable", "bindings_unreadable", read.reason);
      const bindings = read.state === "present" ? read.file.bindings : {};
      // A usage file alone is enough: each repository and the file are read on their own.
      if (
        Object.keys(bindings).length === 0 &&
        readProjectUsage(head.harnessDir).state !== "present"
      ) {
        return refused(
          "unsupported",
          "needs_connection",
          "No repository is connected to this harness.",
          { verb: BIND_VERB },
        );
      }
      const picks = issues ?? [];
      if (picks.length > 20)
        return refused("invalid", "invalid_field", "Pick at most 20 issues at once.", {
          field: "issues",
        });
      for (const pick of picks) {
        const m = /^([a-z][a-z0-9-]{0,39})#([1-9][0-9]{0,9})$/.exec(pick);
        const bound = m === null ? undefined : bindings[m[1] as string];
        if (bound === undefined || bound.provider !== "github") {
          return refused(
            "invalid",
            "invalid_field",
            `${pick} names no bound hosted repository's issue.`,
            { field: "issues" },
          );
        }
      }
      const port = ports.discover;
      if (port === undefined)
        return refused("unsupported", "not_served", PROJECT_NOT_SERVED, { verb: null });
      return {
        ok: true,
        effect: async (receipt) => {
          const answer = await port(head, { issues: picks, by: receipt.actor, cmd: receipt.id });
          if (!answer.ok) return failedSettle(portCode(answer.code), answer.message);
          const logged = await logEvents(
            head.harnessDir,
            [
              {
                type: "project.discovered",
                counts: answer.counts ?? { included: 0, omitted: 0, sources: 0 },
              },
            ],
            { cmd: receipt.id, now: head.now },
          );
          return {
            settle: {
              state: "succeeded",
              effects: [{ kind: "project", status: "done" }, ...logged],
            },
            value: answer.counts !== undefined ? { counts: answer.counts } : {},
          };
        },
      };
    },

    /**
     * `project.usage.connect`: the one file of event counts this harness reads, by its real
     * path. The caller manages Home's registry, as for a local folder: both name a place on
     * Home's computer. Nothing is read from it here.
     */
    connectUsage(
      head: ProjectHead,
      caller: ConnectionCaller,
      body: ProjectUsageConnectRequest,
    ): ProjectPlan {
      if (!caller.managesRegistry) {
        return refused(
          "forbidden",
          "not_allowed",
          "Connecting a usage file needs permission to manage Home's registry.",
        );
      }
      if (typeof body.path !== "string") {
        return refused("invalid", "invalid_field", "Name the file by its whole path.", {
          field: "path",
        });
      }
      const at = projectUsageFileAt(head.harnessDir, body.path);
      if (!at.ok) return refused("invalid", "file_unusable", at.reason, { field: "path" });
      return {
        ok: true,
        effect: async (receipt) => {
          const wrote = await connectProjectUsage(head.harnessDir, {
            path: at.path,
            format: at.format,
            boundAt: new Date((head.now ?? Date.now)()).toISOString(),
            boundBy: receipt.actor,
            cmd: receipt.id,
          });
          if (!wrote.ok) {
            warnTrouble(wrote, head.onWarn);
            return failedSettle("unavailable", wrote.reason);
          }
          return {
            settle: {
              state: "succeeded",
              effects: [{ kind: "usage", status: wrote.changed ? "done" : "skipped" }],
            },
            value: {},
          };
        },
      };
    },

    /** `project.usage.disconnect`: the file is no longer read; it and what was read stay. */
    disconnectUsage(head: ProjectHead): ProjectPlan {
      if (readProjectUsage(head.harnessDir).state === "absent") {
        return refused("not_found", "usage_unknown", "No usage file is connected.");
      }
      return {
        ok: true,
        effect: async () => {
          const wrote = await disconnectProjectUsage(head.harnessDir);
          if (!wrote.ok) {
            warnTrouble(wrote, head.onWarn);
            return failedSettle("unavailable", wrote.reason);
          }
          return {
            settle: {
              state: "succeeded",
              effects: [{ kind: "usage", status: wrote.changed ? "done" : "skipped" }],
            },
            value: {},
          };
        },
      };
    },

    /** `project.sources.exclude`: leave a source out of what any model sees, or take that back. */
    exclude(head: ProjectHead, src: string, excluded: boolean): ProjectPlan {
      if (!isId("src", src))
        return refused("invalid", "invalid_field", "A source is named src_….", { field: "src" });
      const port = ports.exclude;
      if (port === undefined)
        return refused("unsupported", "not_served", PROJECT_NOT_SERVED, { verb: null });
      return {
        ok: true,
        effect: async (receipt) => {
          const answer = await port(head, src, excluded, { by: receipt.actor, cmd: receipt.id });
          if (!answer.ok) {
            return answer.code === "not_found"
              ? {
                  settle: { state: "rejected", outcome: outcomeOf("not_found") },
                  value: { problem: answer.message },
                }
              : failedSettle(portCode(answer.code), answer.message);
          }
          return {
            settle: { state: "succeeded", effects: [{ kind: "source", status: "done" }] },
            value: {},
          };
        },
      };
    },
  };
}

export type ProjectCommands = ReturnType<typeof projectCommands>;

/**
 * Move a repository to `connected` or `unreachable` after one harness's sync, when the log
 * allows it. Answers the state the connection then has, or `undefined` when it cannot be told.
 *
 * Whether a GitHub App's installation covers a repository is for the app's own sync to say:
 * one harness's sync fails before its access is issued, and succeeds on a public repository
 * the app no longer covers. So for such a repository it only ends `pending`. Home's own record
 * decides which one that is, never the harness's file.
 */
async function moveConnection(
  home: ConnectionHome,
  con: string,
  state: "connected" | "unreachable",
  cmd: string,
): Promise<ConnectionState | undefined> {
  const done = await changeConnections(home.hangarRoot, (held): ConnectionState | undefined => {
    const found = held.records.get(con);
    if (found === undefined) return undefined;
    const installed = found.credentialRef?.kind === "installation";
    const first = found.state === "pending" && state === "connected";
    if (found.kind !== "repository" || (installed && !first)) return found.state;
    const wrote = held.append(
      connectionLineFrom(found, {
        event: "state",
        state,
        at: new Date((home.now ?? Date.now)()).toISOString(),
        cmd,
      }),
    );
    return wrote.ok ? state : undefined;
  });
  return done.ok ? done.value : undefined;
}

// ---------------------------------------------------------------------------
// Executors, reconcilers and the retire revoker
// ---------------------------------------------------------------------------

/** Whether the harness's binding file records `cmd` as a binding's bind or last sync. */
function bindingNames(harnessDir: string, cmd: string, field: "cmd" | "syncCmd"): boolean {
  const read = readConnectionBindings(harnessDir);
  return (
    read.state === "present" && Object.values(read.file.bindings).some((b) => b[field] === cmd)
  );
}

type Observe = (receipt: CommandReceipt, harnessDir: string) => boolean;

const onBind: Observe = (receipt, dir) => bindingNames(dir, receipt.id, "cmd");
const onSync: Observe = (receipt, dir) => bindingNames(dir, receipt.id, "syncCmd");
const onSources: Observe = (receipt, dir) => ledgerNames(projectSourcesLedger(dir), receipt.id);
/** Connected by this receipt; connecting the same file again keeps the first one's. */
const onUsage: Observe = (receipt, dir) => {
  const read = readProjectUsage(dir);
  return read.state === "present" && read.file.cmd === receipt.id;
};

const executorFor =
  (observe: Observe): Executor =>
  async ({ receipt, harnessDir }) =>
    observe(receipt, harnessDir)
      ? { state: "succeeded" }
      : { state: "unknown", outcome: NEEDS_DECISION };

const reconcilerFor =
  (observe: Observe): Reconciler =>
  (receipt, { harnessDir }) =>
    harnessDir !== undefined && observe(receipt, harnessDir) ? "done" : "unknown";

const onConnections: Reconciler = (receipt, { hangarRoot }) =>
  hangarRoot !== undefined && ledgerNames(connectionsLedger(hangarRoot), receipt.id)
    ? "done"
    : "unknown";

// ---------------------------------------------------------------------------
// Creation sessions
// ---------------------------------------------------------------------------

/** Every command that changes a creation session. Its receipt is in Home's own ledger. */
const SESSION_KINDS = [
  "creation.start",
  "creation.sources.add",
  "creation.sources.exclude",
  "creation.uploads.add",
  "creation.discover",
  "creation.reflect",
  "creation.intent.edit",
  "creation.answer",
  "creation.agreement.edit",
  "creation.generate",
  "creation.resume",
  "creation.cancel",
  "creation.cleanup",
] as const;

const CREATION_REF = "home/creation/";

/** The session folders a receipt may be about: the one it names, or every one for a start. */
function sessionFoldersOf(receipt: CommandReceipt, hangarRoot: string): readonly string[] {
  const root = join(hangarRoot, "creation");
  const { target } = receipt;
  if (target?.startsWith(CREATION_REF) === true) {
    const crs = target.slice(CREATION_REF.length);
    return isId("crs", crs) ? [join(root, crs)] : [];
  }
  try {
    return readdirSync(root)
      .filter((name) => isId("crs", name))
      .map((name) => join(root, name));
  } catch {
    return [];
  }
}

/**
 * Whether a session says the command did what it was asked: the row each one writes last, once
 * its work is saved. A step row is no answer, because a step is marked before its work starts.
 */
function sessionNames(receipt: CommandReceipt, hangarRoot: string): boolean {
  const finished = (line: string): boolean => {
    try {
      const row = JSON.parse(line) as { readonly cmd?: unknown; readonly kind?: unknown } | null;
      return row?.cmd === receipt.id && row.kind === receipt.kind;
    } catch {
      return false;
    }
  };
  return sessionFoldersOf(receipt, hangarRoot).some((dir) => {
    try {
      return readFileSync(join(dir, "commands.jsonl"), "utf8").split("\n").some(finished);
    } catch {
      return false;
    }
  });
}

/** A session command is never run again from its receipt: a person picks the session up. */
const onSession: Executor = async ({ receipt, harnessDir }) =>
  sessionNames(receipt, harnessDir)
    ? { state: "succeeded" }
    : { state: "unknown", outcome: NEEDS_DECISION };

const reconcileSession: Reconciler = (receipt, { hangarRoot, harnessDir }) => {
  const root = hangarRoot ?? harnessDir;
  return root !== undefined && sessionNames(receipt, root) ? "done" : "unknown";
};

/**
 * What a rehearsal's own record says of the command that started it: `done` once it completed,
 * `not-done` when it ended any other way, its process is gone or it never began, `unknown`
 * while it runs.
 *
 * First consumers: the `creation.rehearse` and `rehearsals.create` reconcilers.
 */
export const reconcileRehearsal: Reconciler = (receipt, { harnessDir, probe }) => {
  if (harnessDir === undefined) return "unknown";
  const read = readRehearsals(harnessDir);
  if (read.state === "unreadable") return "unknown";
  const rows = read.state === "present" ? read.rows : [];
  const found = rows.find((r) => r.cmd === receipt.id);
  const row = found === undefined ? undefined : standingRehearsal(found, probe);
  if (row?.state === "completed") return "done";
  return row?.state === "running" ? "unknown" : "not-done";
};

/** An installation is done once the build that runs here has every package it names. */
const reconcileInstall = ({ harnessDir }: { readonly harnessDir: string | undefined }) => {
  const active = harnessDir === undefined ? undefined : activeDeployment(harnessDir);
  const artifact = active === undefined ? undefined : artifactOf(active.record);
  if (harnessDir === undefined || artifact === undefined) return "unknown";
  return installCommand(harnessDir, artifact) === undefined ? "done" : "not-done";
};

/** The largest file of examples a lost correction is looked up in. */
const EXAMPLES_MAX_BYTES = 16 * 1024 * 1024;

/** A correction is done once an example of the harness names the command that wrote it. */
const reconcileCorrection: Reconciler = (receipt, { harnessDir }) => {
  if (harnessDir === undefined) return "unknown";
  const read = readRecordFile(harnessDir, join("eval", "dataset.jsonl"), EXAMPLES_MAX_BYTES);
  if (!read.ok) return read.code === "not-found" ? "not-done" : "unknown";
  if (read.truncated) return "unknown";
  return read.text.includes(`"cmd":${JSON.stringify(receipt.id)}`) ? "done" : "not-done";
};

/**
 * The commands of a session that act on the harness it made, each looked up in that harness's
 * own records. None is ever run again from its receipt: a person picks the session up.
 */
const MADE_RECONCILERS = {
  "creation.build": (receipt, ctx) => reconcilePrepared(receipt, ctx),
  "creation.rehearse": reconcileRehearsal,
  "rehearsals.create": reconcileRehearsal,
  "creation.activate": (receipt, ctx) => reconcileActivation(receipt, ctx),
  "deployments.install": (_receipt, ctx) => reconcileInstall(ctx),
  "creation.corrections.add": reconcileCorrection,
} as const satisfies Readonly<Record<string, Reconciler>>;

const MADE_KINDS = Object.keys(MADE_RECONCILERS) as (keyof typeof MADE_RECONCILERS)[];

/** What was done stands; anything else waits for a person. */
const madeExecutors: Readonly<Record<string, Executor>> = Object.fromEntries(
  MADE_KINDS.map((kind): [string, Executor] => [
    kind,
    async ({ receipt, harnessDir, probe = systemLeaseProbe, now }) => {
      const reconcile: Reconciler = MADE_RECONCILERS[kind];
      const seen = await reconcile(receipt, { harnessDir, probe, now });
      return seen === "done"
        ? { state: "succeeded" }
        : { state: "unknown", outcome: NEEDS_DECISION };
    },
  ]),
);

/** The command that sets, or clears, the model Home itself may ask. */
export const MODEL_SET_KIND = "creation.model.set";
/** The owner's block it writes, as its receipt names it. */
export const MODEL_SETTINGS_REF = "home/settings/model";

/** What a change of Home's model connection asks for: three names and never a value. */
export function modelSetBody(
  connection: ModelConnection | undefined,
): Readonly<Record<string, unknown>> {
  if (connection === undefined) return { cleared: true };
  const { provider, model, keyVariable } = connection;
  return { provider, model, keyVariable };
}

/** Whether the owner's settings hold exactly what the command asked for. */
async function settingsHold(receipt: CommandReceipt, hangarRoot: string): Promise<boolean> {
  const read = readModelConnection(hangarRoot);
  if (read.state === "invalid") return false;
  const key = await readLedgerKey("workspace", hangarRoot);
  if (key.state !== "present") return false;
  // A receipt keeps a digest of what it asked for, so what is there now is digested the same way.
  const now = await fingerprintOf(key.hmac, {
    kind: MODEL_SET_KIND,
    target: MODEL_SETTINGS_REF,
    body: modelSetBody(read.state === "set" ? read.connection : undefined),
  });
  return now === receipt.fingerprint;
}

/** It is never written again from its receipt: the owner may have set another one since. */
const onModelSet: Executor = async ({ receipt, harnessDir }) =>
  (await settingsHold(receipt, harnessDir))
    ? { state: "succeeded" }
    : { state: "unknown", outcome: NEEDS_DECISION };

const reconcileModelSet: Reconciler = async (receipt, { hangarRoot, harnessDir }) => {
  const root = hangarRoot ?? harnessDir;
  return root !== undefined && (await settingsHold(receipt, root)) ? "done" : "unknown";
};

/**
 * The same generate in the new harness's own history, so what made it is found there too. The
 * harness is already made: a ledger that cannot be written warns and changes nothing.
 */
export async function recordGeneratedOnHarness(
  commands: Pick<Commands, "submit">,
  made: {
    readonly crs: string;
    readonly harness: { readonly id: string; readonly dir: string };
    /** The receipt in Home's ledger. */
    readonly receipt: CommandReceipt;
    readonly via: SubmitRequest["via"];
    /** Who asked, when the head names them; the control service's own caller otherwise. */
    readonly actor?: SubmitRequest["actor"];
  },
  warn: (reason: string) => void,
): Promise<void> {
  const { crs, harness, receipt, via, actor } = made;
  let why: string | undefined;
  try {
    const wrote = await commands.submit(
      {
        kind: "creation.generate",
        ...(actor !== undefined ? { actor } : {}),
        target: `home/harness/${harness.id}`,
        ledger: { harness: harness.dir },
        via,
        body: { from: receipt.id },
        params: { crs },
      },
      async () => ({ settle: { state: "succeeded" }, value: undefined }),
    );
    if (!wrote.ok) why = wrote.refusal.message;
  } catch (err) {
    why = err instanceof Error ? err.message : String(err);
  }
  if (why !== undefined) warn(`the new harness's history was not written: ${why}`);
}

const forEachSession = <T>(value: T): Readonly<Record<string, T>> =>
  Object.fromEntries(SESSION_KINDS.map((kind) => [kind, value]));

/**
 * Ends a retired harness's repository bindings and forgets its usage file. The connections
 * themselves stay Home's, and the file stays where it is.
 */
export const REPOSITORY_BINDINGS_REVOKER: RetireRevoker = {
  name: "repository-bindings",
  connections: false,
  async plan({ harnessDir }) {
    const read = readConnectionBindings(harnessDir);
    const names = read.state === "present" ? Object.keys(read.file.bindings).sort() : [];
    return [
      ...names.map((name) => ({
        kind: "repository-binding",
        status: "planned" as const,
        note: name,
      })),
      ...(readProjectUsage(harnessDir).state !== "absent"
        ? [{ kind: "usage-file", status: "planned" as const }]
        : []),
    ];
  },
  async revoke({ harnessDir, harnessId, cmd, now }) {
    // Where Home lists no harness, a binding through a GitHub App stays in the folder until it
    // is unbound there: the GitHub revoker says so, and the retire stops.
    if (harnessId === undefined && appBindings(harnessDir).length > 0) return [];
    const effects: ReceiptEffect[] = [];
    const read = readConnectionBindings(harnessDir);
    if (read.state === "unreadable") {
      // It opens nothing by itself: what a GitHub App reaches ended with Home's record.
      effects.push({
        kind: "retire.repository-binding",
        status: "skipped",
        note: `The harness's own list of repositories stays as it is: ${read.reason}`,
      });
    }
    const bound =
      read.state === "present"
        ? Object.entries(read.file.bindings).sort(([a], [b]) => (a < b ? -1 : 1))
        : [];
    if (bound.length > 0) {
      const wrote = await writeConnectionBindings(harnessDir, { clear: true });
      for (const [name] of bound) {
        effects.push({
          kind: "retire.repository-binding",
          status: wrote.ok ? "done" : "failed",
          observed: name,
          ...(wrote.ok
            ? {}
            : { note: `The harness's own file still lists ${name}: ${wrote.reason}` }),
        });
      }
      if (wrote.ok) {
        effects.push(
          ...(await logEvents(
            harnessDir,
            bound.map(([, b]) => ({ type: "connection.unbound", connection: b.connection })),
            { cmd, now: () => now },
          )),
        );
      }
    }
    if (readProjectUsage(harnessDir).state !== "absent") {
      const gone = await disconnectProjectUsage(harnessDir);
      effects.push({ kind: "retire.usage-file", status: gone.ok ? "done" : "failed" });
    }
    return effects;
  },
};

export const CREATION_RUNTIME: AreaRuntime = {
  area: "creation",
  activationGates: CREATION_ACTIVATION_GATES,
  executors: {
    "connections.bind": executorFor(onBind),
    "connections.sync": executorFor(onSync),
    "project.discover": executorFor(onSources),
    "project.sources.exclude": executorFor(onSources),
    "project.usage.connect": executorFor(onUsage),
    ...forEachSession(onSession),
    ...madeExecutors,
    [MODEL_SET_KIND]: onModelSet,
  },
  reconcilers: {
    "connections.repositories.add": onConnections,
    "connections.remove": onConnections,
    "connections.bind": reconcilerFor(onBind),
    "connections.sync": reconcilerFor(onSync),
    "project.discover": reconcilerFor(onSources),
    "project.sources.exclude": reconcilerFor(onSources),
    "project.usage.connect": reconcilerFor(onUsage),
    ...forEachSession(reconcileSession),
    ...MADE_RECONCILERS,
    [MODEL_SET_KIND]: reconcileModelSet,
  },
  unsupervised: [
    "connections.repositories.add",
    "connections.remove",
    "connections.bind",
    "connections.unbind",
    "connections.grant",
    "connections.ungrant",
    "connections.sync",
    "project.discover",
    "project.sources.exclude",
    "project.usage.connect",
    "project.usage.disconnect",
    ...SESSION_KINDS,
    ...MADE_KINDS,
    MODEL_SET_KIND,
  ],
  workspace: [...SESSION_KINDS, MODEL_SET_KIND],
  retireRevokers: [REPOSITORY_BINDINGS_REVOKER],
};
