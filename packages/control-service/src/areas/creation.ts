/**
 * The creation area's running code (#515, module briefs 324, 336 and 337): repository
 * connections and their bindings, the project record, Home's own model connection, and what
 * recovery makes of a creation session's command, for Home and the CLI alike.
 *
 * - **Connections** are Home's own records (`<hangarRoot>/connections/`): adding one makes no
 *   network call and starts it `pending`; removing one is refused while a harness binds it.
 * - **Bindings** are the harness's (`.crewhaus/run/control/connections.json`). A binding the
 *   build also declares in `repositories:` must name the same repository, and the same base
 *   when one is given, or it is refused `connection_mismatch`. A local folder is read only.
 * - **Syncing, discovery and exclusion** reach the code host or the project store through
 *   ports the head lends (`ProjectPorts`), so this package imports no collector: the head's
 *   own code calls `@crewhaus/tool-project`.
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
  CONNECTION_BINDING_RE,
  type CommandReceipt,
  type ConnectionAddRequest,
  type ConnectionBindRequest,
  type ErrorCode,
  REPO_SLUG_RE,
  type ReceiptEffect,
  isId,
  mintId,
} from "@crewhaus/control-contract";
import {
  type ConnectionBinding,
  type ConnectionRecord,
  appendConnection,
  connectionSubjectDigest,
  connectionsLedger,
  foldConnections,
  projectSourcesLedger,
  readConnectionBindings,
  readSubjects,
  writeConnectionBindings,
  writeSubjects,
} from "@crewhaus/control-records";
import {
  WorkspaceConfigError,
  ensureBindingDir,
  isBranch,
  readBindings,
} from "@crewhaus/tool-work/workspace";
import type { Commands, SubmitRequest } from "../commands";
import type { AreaRuntime, Executor, Reconciler, RetireRevoker, Settlement } from "../executor";
import { fingerprintOf } from "../idempotency";
import { readLedgerKey } from "../ledgers";
import { NEEDS_DECISION, outcomeOf } from "../refusal";
import { ledgerNames } from "./delegation";

/** Home, for the commands that act on its connection records. */
export type ConnectionHome = {
  readonly hangarRoot: string;
  /** The harness directories Home knows, to tell whether a connection is still bound. */
  readonly harnessDirs: () => readonly string[];
  readonly now?: () => number;
};

/** The harness a binding or project command acts on, as the head found it. */
export type ProjectHead = {
  readonly harnessDir: string;
  /** The harness id (`hrn_…`), for the refs a receipt names. */
  readonly harness: string;
  readonly now?: () => number;
};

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
};

/** Why a project command answers 501 when the head lends no port for it. */
export const PROJECT_NOT_SERVED = "This head does not read projects.";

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

/** The harnesses that bind `con`, by directory. */
function bindersOf(home: ConnectionHome, con: string): string[] {
  const out: string[] = [];
  for (const dir of home.harnessDirs()) {
    const read = readConnectionBindings(dir);
    if (read.state !== "present") continue;
    if (Object.values(read.file.bindings).some((b) => b.connection === con)) out.push(dir);
  }
  return out;
}

function failedSettle(code: ErrorCode, problem: string) {
  return {
    settle: { state: "failed" as const, outcome: outcomeOf(code) },
    value: { problem },
  };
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
      let subject: { label: string; repo?: string; path?: string };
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
        subject = { label: body.repo, repo: body.repo };
      } else if (body.provider === "local") {
        if (
          typeof body.path !== "string" ||
          !isAbsolute(body.path) ||
          body.repo !== undefined ||
          body.credentialRef !== undefined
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
        subject.repo ?? (subject.path as string),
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
          const named = await writeSubjects(home.hangarRoot, { con, subject }, rev);
          if (!named.ok) {
            return named.code === "conflict"
              ? {
                  settle: { state: "rejected", outcome: outcomeOf("conflict") },
                  value: { problem: named.reason },
                }
              : failedSettle("unavailable", named.reason);
          }
          const wrote = await appendConnection(home.hangarRoot, {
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
      if (bindersOf(home, con).length > 0) {
        return refused(
          "conflict",
          "connection_bound",
          "A harness still binds this connection. Unbind it first.",
          {
            verb: "crewhaus repo unbind",
          },
        );
      }
      return {
        ok: true,
        effect: async (receipt) => {
          const wrote = await appendConnection(home.hangarRoot, {
            v: 1,
            at: new Date((home.now ?? Date.now)()).toISOString(),
            id: con,
            event: "removed",
            state: "removed",
            kind: "repository",
            provider: found.provider,
            owner: found.owner,
            cmd: receipt.id,
            ...(found.credentialRef !== undefined ? { credentialRef: found.credentialRef } : {}),
            subjectDigest: found.subjectDigest,
          });
          if (!wrote.ok) {
            return wrote.code === "conflict"
              ? {
                  settle: { state: "rejected", outcome: outcomeOf("conflict") },
                  value: { problem: wrote.reason },
                }
              : failedSettle("unavailable", wrote.reason);
          }
          const subjects = readSubjects(home.hangarRoot);
          if (subjects.state === "present") {
            await writeSubjects(home.hangarRoot, { con, subject: null }, subjects.rev);
          }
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

    /**
     * `connections.bind`: the caller owns the connection or manages Home's registry. A name
     * the build declares in `repositories:` must name the same repository, and the same base
     * when one is given.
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
      if (found.owner !== caller.by && !caller.managesRegistry) {
        return refused(
          "forbidden",
          "not_allowed",
          "Binding a connection needs its owner, or permission to manage Home's registry.",
        );
      }
      if (found.provider === "local" && body.scope !== "read") {
        return refused("invalid", "invalid_field", "A local folder is bound to read only.", {
          field: "scope",
        });
      }
      const subjects = readSubjects(home.hangarRoot);
      const subject = subjects.state === "present" ? subjects.subjects[found.id] : undefined;
      if (subject === undefined) {
        return refused(
          "unavailable",
          "subject_unreadable",
          "What this connection names could not be read.",
        );
      }
      let declared: ReturnType<typeof readBindings>;
      try {
        declared = readBindings(head.harnessDir);
      } catch (err) {
        if (!(err instanceof WorkspaceConfigError)) throw err;
        return refused("unavailable", "bindings_unreadable", err.message);
      }
      const built = declared?.repositories.find((r) => r.name === body.name);
      if (built !== undefined) {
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
      if (read.state === "unreadable")
        return refused("unavailable", "bindings_unreadable", read.reason);
      const rev = read.state === "present" ? read.file.rev : 0;
      const existing = read.state === "present" ? read.file.bindings[body.name] : undefined;
      if (existing !== undefined && existing.connection !== found.id) {
        return refused(
          "conflict",
          "name_taken",
          `${body.name} already binds another connection. Unbind it first.`,
          {
            verb: `crewhaus repo unbind ${body.name}`,
          },
        );
      }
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
            ...((body.base ?? built?.base) !== undefined
              ? { base: (body.base ?? built?.base) as string }
              : {}),
            boundAt: at,
            boundBy: receipt.actor,
            cmd: receipt.id,
          };
          const wrote = await writeConnectionBindings(
            head.harnessDir,
            { set: body.name, binding },
            { expectedRev: rev },
          );
          if (!wrote.ok) {
            return wrote.code === "conflict"
              ? {
                  settle: { state: "rejected", outcome: outcomeOf("conflict") },
                  value: { problem: wrote.reason },
                }
              : failedSettle(wrote.code === "invalid" ? "invalid" : "unavailable", wrote.reason);
          }
          // The managed clone's directory, made now, so a run that starts later counts the
          // clone as the engine's. A folder read in place has none.
          if (found.provider !== "local") ensureBindingDir(head.harnessDir, body.name);
          return {
            settle: {
              state: "succeeded",
              effects: [{ kind: "binding", ref: connectionRef(found.id), status: "done" }],
            },
            value: { connection: found.id },
          };
        },
      };
    },

    /** `connections.unbind`: the binding goes; the managed clone stays. */
    unbind(head: ProjectHead, name: string): ProjectPlan {
      if (!CONNECTION_BINDING_RE.test(name)) {
        return refused("invalid", "invalid_field", "A binding's name is a-z, 0-9 and -.", {
          field: "name",
        });
      }
      const read = readConnectionBindings(head.harnessDir);
      if (read.state === "unreadable")
        return refused("unavailable", "bindings_unreadable", read.reason);
      const binding = read.state === "present" ? read.file.bindings[name] : undefined;
      if (read.state !== "present" || binding === undefined) {
        return refused("not_found", "binding_unknown", `No repository is bound as ${name}.`);
      }
      const rev = read.file.rev;
      return {
        ok: true,
        effect: async () => {
          const wrote = await writeConnectionBindings(
            head.harnessDir,
            { remove: name },
            { expectedRev: rev },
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
              effects: [
                { kind: "binding", ref: connectionRef(binding.connection), status: "done" },
              ],
            },
            value: { connection: binding.connection },
          };
        },
      };
    },

    /**
     * `connections.sync`: the binding's managed clone, fetched at its base; the connection
     * moves to `connected`, or `unreachable` when the host could not be read.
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
          if (home !== undefined)
            await moveConnection(
              home,
              binding.connection,
              answer.ok ? "connected" : "unreachable",
              receipt.id,
            );
          if (!answer.ok) return failedSettle(portCode(answer.code), answer.message);
          return {
            settle: {
              state: "succeeded",
              effects: [{ kind: "sync", ref: connectionRef(binding.connection), status: "done" }],
            },
            value: { connection: binding.connection },
          };
        },
      };
    },

    /** `project.discover`: collect every bound repository and the picked issues, and record them. */
    discover(head: ProjectHead, issues: readonly string[] | undefined): ProjectPlan {
      const read = readConnectionBindings(head.harnessDir);
      if (read.state === "unreadable")
        return refused("unavailable", "bindings_unreadable", read.reason);
      if (read.state === "absent" || Object.keys(read.file.bindings).length === 0) {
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
        const bound = m === null ? undefined : read.file.bindings[m[1] as string];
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
          return {
            settle: { state: "succeeded", effects: [{ kind: "project", status: "done" }] },
            value: answer.counts !== undefined ? { counts: answer.counts } : {},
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

/** Move a connection to `connected` or `unreachable` after a sync, when the log allows it. */
async function moveConnection(
  home: ConnectionHome,
  con: string,
  state: "connected" | "unreachable",
  cmd: string,
): Promise<void> {
  const fold = foldConnections(home.hangarRoot, { cap: Number.MAX_SAFE_INTEGER });
  const found = fold.ok ? fold.connections.find((c) => c.id === con) : undefined;
  if (found === undefined) return;
  await appendConnection(home.hangarRoot, {
    v: 1,
    at: new Date((home.now ?? Date.now)()).toISOString(),
    id: con,
    event: "state",
    state,
    kind: "repository",
    provider: found.provider,
    owner: found.owner,
    cmd,
    ...(found.credentialRef !== undefined ? { credentialRef: found.credentialRef } : {}),
    subjectDigest: found.subjectDigest,
  });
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

/** Ends a retired harness's repository bindings. The connections themselves stay Home's. */
export const REPOSITORY_BINDINGS_REVOKER: RetireRevoker = {
  name: "repository-bindings",
  connections: false,
  async plan({ harnessDir }) {
    const read = readConnectionBindings(harnessDir);
    if (read.state !== "present") return [];
    const names = Object.keys(read.file.bindings).sort();
    return names.map((name) => ({
      kind: "repository-binding",
      status: "planned" as const,
      note: name,
    }));
  },
  async revoke({ harnessDir }) {
    const read = readConnectionBindings(harnessDir);
    if (read.state !== "present") return [];
    const names = Object.keys(read.file.bindings).sort();
    if (names.length === 0) return [];
    const wrote = await writeConnectionBindings(
      harnessDir,
      { clear: true },
      { expectedRev: read.file.rev },
    );
    return names.map(
      (name): ReceiptEffect => ({
        kind: "retire.repository-binding",
        status: wrote.ok ? "done" : "failed",
        observed: name,
      }),
    );
  },
};

export const CREATION_RUNTIME: AreaRuntime = {
  area: "creation",
  executors: {
    "connections.bind": executorFor(onBind),
    "connections.sync": executorFor(onSync),
    "project.discover": executorFor(onSources),
    "project.sources.exclude": executorFor(onSources),
    ...forEachSession(onSession),
    [MODEL_SET_KIND]: onModelSet,
  },
  reconcilers: {
    "connections.repositories.add": onConnections,
    "connections.remove": onConnections,
    "connections.bind": reconcilerFor(onBind),
    "connections.sync": reconcilerFor(onSync),
    "project.discover": reconcilerFor(onSources),
    "project.sources.exclude": reconcilerFor(onSources),
    ...forEachSession(reconcileSession),
    [MODEL_SET_KIND]: reconcileModelSet,
  },
  unsupervised: [
    "connections.repositories.add",
    "connections.remove",
    "connections.bind",
    "connections.unbind",
    "connections.sync",
    "project.discover",
    "project.sources.exclude",
    ...SESSION_KINDS,
    MODEL_SET_KIND,
  ],
  workspace: [...SESSION_KINDS, MODEL_SET_KIND],
  retireRevokers: [REPOSITORY_BINDINGS_REVOKER],
};
