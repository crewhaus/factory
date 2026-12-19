/**
 * The creation area's running code (#515, module briefs 324 and 336): repository connections
 * and their bindings, and the project record, for Home and the CLI alike.
 *
 * - **Connections** are Home's own records (`<hangarRoot>/connections/`): adding one makes no
 *   network call and starts it `pending`; removing one is refused while a harness binds it.
 * - **Bindings** are the harness's (`.crewhaus/run/control/connections.json`). A binding the
 *   build also declares in `repositories:` must name the same repository, with both its API
 *   and its git on the server the connection's credential is for, and the same base when one
 *   is given, or it is refused `connection_mismatch`. A local folder is read only.
 * - **A GitHub App's bindings** are recorded by Home too, for a harness it lists at that
 *   folder. Both records are written under one lock, so a bind or an unbind that is turned
 *   down leaves both as they were, and any token the new records do not bear out is ended in
 *   the same command.
 * - **Syncing, discovery and exclusion** reach the code host or the project store through
 *   ports the head lends (`ProjectPorts`), so this package imports no collector: the head's
 *   own code calls `@crewhaus/tool-project`.
 *
 * Each command is planned first: every refusal the records can decide comes before the
 * receipt, so a refusal writes nothing. The effect runs once the receipt is written.
 * `connections.sync` and `project.discover` reach the code host, so each has a reconciler
 * that reads what its effect records (the binding's last sync, the sources log).
 */
import { realpathSync, statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import {
  CONNECTION_API_ORIGIN_RE,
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
  type HomeInstallationBinding,
  appendConnection,
  connectionLineFrom,
  connectionSubjectDigest,
  connectionsLedger,
  foldConnections,
  holdsConnectionGrant,
  projectSourcesLedger,
  readConnectionBindings,
  readConnectionGrants,
  readHomeInstallationBindings,
  readSubjects,
  writeConnectionBindings,
  writeConnectionGrants,
  writeHomeInstallationBinding,
  writeSubjects,
} from "@crewhaus/control-records";
import { deleteLease, endLeases, repositorySubject } from "@crewhaus/github-app";
import { GITHUB_SERVER, githubApiBaseOf, serverHolds } from "@crewhaus/tool-codehost/credentials";
import {
  WorkspaceConfigError,
  ensureBindingDir,
  isBranch,
  readBindings,
} from "@crewhaus/tool-work/workspace";
import type { AreaRuntime, Executor, Reconciler, RetireRevoker, Settlement } from "../executor";
import { NEEDS_DECISION, outcomeOf } from "../refusal";
import { ledgerNames } from "./delegation";
import { type GithubAccessPorts, NO_GITHUB, leaseEffects } from "./lease-effects";
import { sameFolder } from "./same-folder";

/** One registry entry, archived included: its id and its folder, when it has one. */
export type RegisteredHarness = { readonly id: string; readonly dir: string | undefined };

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
  /** Where a person continues to GitHub: the path of a page on Home that opens once. */
  readonly formUrl?: string;
  readonly url?: string;
  /** What a person does next, in words. */
  readonly next?: string;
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

/** The command that repairs or drops a registry entry Home cannot read. */
const HARNESS_REPAIR_VERB = "crewhaus harness relocate|remove";

/**
 * Who binds `con` among every registry entry, archived included, by the harness's own file
 * or by Home's record: the binders' ids, or the first entry that cannot be read.
 */
function registeredBinders(
  home: ConnectionHome,
  con: string,
): { readonly binders: readonly string[] } | { readonly unreadable: string } {
  const binders: string[] = [];
  const recorded = readHomeInstallationBindings(home.hangarRoot);
  for (const entry of home.registeredDirs()) {
    if (
      recorded.state === "present" &&
      Object.values(recorded.bindings[entry.id] ?? {}).some((b) => b.connection === con)
    ) {
      binders.push(entry.id);
      continue;
    }
    let isDir = false;
    try {
      isDir = entry.dir !== undefined && statSync(entry.dir).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir || entry.dir === undefined) return { unreadable: entry.id };
    const read = readConnectionBindings(entry.dir);
    if (read.state === "unreadable") return { unreadable: entry.id };
    if (
      read.state === "present" &&
      Object.values(read.file.bindings).some((b) => b.connection === con)
    ) {
      binders.push(entry.id);
    }
  }
  return { binders };
}

/**
 * Whether Home lists `head`'s harness under its id at this folder. Home's record of a
 * binding is that harness's alone: a copy of its folder carries the id, and changes nothing
 * there.
 */
function listedHere(home: ConnectionHome, head: ProjectHead): boolean {
  return home
    .registeredDirs()
    .some(
      (r) => r.id === head.harness && r.dir !== undefined && sameFolder(r.dir, head.harnessDir),
    );
}

/** Whether Home's record holds `name` for this harness; an unreadable record may. */
function recordedByHome(hangarRoot: string, head: ProjectHead, name: string): boolean {
  const read = readHomeInstallationBindings(hangarRoot);
  return (
    read.state === "unreadable" ||
    (read.state === "present" && read.bindings[head.harness]?.[name] !== undefined)
  );
}

/**
 * The API of the server a GitHub connection's own credential is for: an installation's app's
 * server, or the server an env credential was added for (GitHub's own unless it names
 * another). `undefined` when the connection carries no credential.
 */
function connectionApi(
  found: ConnectionRecord,
  subject: { readonly host?: string; readonly apiOrigin?: string },
): string | undefined {
  if (found.provider !== "github" || found.credentialRef === undefined) return undefined;
  if (found.credentialRef.kind === "installation") {
    return githubApiBaseOf(subject.host ?? "github.com");
  }
  return subject.apiOrigin ?? GITHUB_SERVER.api;
}

function failedSettle(code: ErrorCode, problem: string) {
  return {
    settle: { state: "failed" as const, outcome: outcomeOf(code) },
    value: { problem },
  };
}

/** What a write of the harness's own binding file answers. */
type HarnessWrite =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly reason: string };

/**
 * Change Home's record of one binding and the harness's own file as one step: `write` runs
 * while Home's record is held, and when it is turned down that record is put back first.
 */
async function withHomeRecord(
  hangarRoot: string,
  head: ProjectHead,
  name: string,
  binding: HomeInstallationBinding | null,
  write: () => Promise<HarnessWrite>,
): Promise<HarnessWrite> {
  let wrote: HarnessWrite | undefined;
  const recorded = await writeHomeInstallationBinding(
    hangarRoot,
    { harness: head.harness, name, binding },
    async () => {
      wrote = await write();
      return wrote;
    },
  );
  if (recorded.ok) return { ok: true };
  return recorded.code === "undone" && wrote !== undefined
    ? wrote
    : { ok: false, code: "unavailable", reason: recorded.reason };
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
        // GitHub's own server is the default, so only another one is recorded.
        const other =
          body.apiOrigin !== undefined && body.apiOrigin !== new URL(GITHUB_SERVER.api).origin
            ? { apiOrigin: body.apiOrigin }
            : {};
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
      const binders = registeredBinders(home, con);
      if ("unreadable" in binders) {
        return refused(
          "unavailable",
          "harness_unreadable",
          `Home cannot read harness ${binders.unreadable}'s folder or bindings, so it cannot tell whether it binds this connection. Repair or drop it first.`,
          { verb: HARNESS_REPAIR_VERB },
        );
      }
      if (binders.binders.length > 0) {
        return refused(
          "conflict",
          "connection_bound",
          `A harness still binds this connection (${binders.binders.join(", ")}). Unbind it first.`,
          {
            verb: "crewhaus repo unbind",
          },
        );
      }
      return {
        ok: true,
        effect: async (receipt) => {
          const wrote = await appendConnection(
            home.hangarRoot,
            connectionLineFrom(found, {
              event: "removed",
              state: "removed",
              at: new Date((home.now ?? Date.now)()).toISOString(),
              cmd: receipt.id,
            }),
          );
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
          const over = await endLeases(
            { hangarRoot: home.hangarRoot, ...(ports.github ?? NO_GITHUB) },
            { connections: new Set([con]) },
            home
              .registeredDirs()
              .flatMap((r) => (r.dir !== undefined ? [{ id: r.id, dir: r.dir }] : [])),
          );
          return {
            settle: {
              state: "succeeded",
              effects: [
                { kind: "connection", ref: connectionRef(con), status: "done" },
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
      const api = connectionApi(found, subject);
      if (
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
      const installed =
        found.credentialRef?.kind === "installation" && subject.repo !== undefined
          ? { repoId: found.credentialRef.repoId, repo: subject.repo }
          : undefined;
      if (found.credentialRef?.kind === "installation" && installed === undefined) {
        return refused(
          "unavailable",
          "subject_unreadable",
          "What this connection names could not be read.",
        );
      }
      // Home's record takes part when this binding is a GitHub App's, or replaces one that was.
      const listed =
        (installed !== undefined || recordedByHome(home.hangarRoot, head, body.name)) &&
        listedHere(home, head);
      if (installed !== undefined && !listed) {
        return refused(
          "precondition_failed",
          "harness_unregistered",
          "Home does not list this harness here, so no GitHub App repository is bound to it.",
          { verb: "crewhaus harness add" },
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
            ...(found.credentialRef?.kind === "env" && subject.apiOrigin !== undefined
              ? { apiOrigin: subject.apiOrigin }
              : {}),
            ...((body.base ?? built?.base) !== undefined
              ? { base: (body.base ?? built?.base) as string }
              : {}),
            boundAt: at,
            boundBy: receipt.actor,
            cmd: receipt.id,
          };
          const write = () =>
            writeConnectionBindings(
              head.harnessDir,
              { set: body.name, binding },
              { expectedRev: rev },
            );
          const wrote = listed
            ? await withHomeRecord(
                home.hangarRoot,
                head,
                body.name,
                installed !== undefined
                  ? { connection: found.id, ...installed, scope: body.scope }
                  : null,
                write,
              )
            : await write();
          if (!wrote.ok) return notWritten(wrote);
          const over = listed
            ? await endLeases(
                { hangarRoot: home.hangarRoot, ...(ports.github ?? NO_GITHUB) },
                { harness: head.harness, binding: body.name },
                [{ id: head.harness, dir: head.harnessDir }],
              )
            : { ended: [], left: [] };
          // The managed clone's directory, made now, so a run that starts later counts the
          // clone as the engine's. A folder read in place has none.
          if (found.provider !== "local") ensureBindingDir(head.harnessDir, body.name);
          return {
            settle: {
              state: "succeeded",
              effects: [
                { kind: "binding", ref: connectionRef(found.id), status: "done" },
                ...leaseEffects(over),
              ],
            },
            value: { connection: found.id },
          };
        },
      };
    },

    /**
     * `connections.unbind`: the binding goes, by Home's record or the harness's own file,
     * whichever names it; the managed clone stays. The token Home issued for it is ended. In
     * a folder Home does not list under this id, only that folder's own files change.
     */
    unbind(home: ConnectionHome, head: ProjectHead, name: string): ProjectPlan {
      if (!CONNECTION_BINDING_RE.test(name)) {
        return refused("invalid", "invalid_field", "A binding's name is a-z, 0-9 and -.", {
          field: "name",
        });
      }
      const listed = recordedByHome(home.hangarRoot, head, name) && listedHere(home, head);
      const read = readConnectionBindings(head.harnessDir);
      if (read.state === "unreadable" && !listed)
        return refused("unavailable", "bindings_unreadable", read.reason);
      const binding = read.state === "present" ? read.file.bindings[name] : undefined;
      if (binding === undefined && !listed) {
        return refused("not_found", "binding_unknown", `No repository is bound as ${name}.`);
      }
      const rev = read.state === "present" ? read.file.rev : 0;
      const homes = readHomeInstallationBindings(home.hangarRoot);
      const recorded =
        listed && homes.state === "present" ? homes.bindings[head.harness]?.[name] : undefined;
      const con = recorded?.connection ?? binding?.connection;
      return {
        ok: true,
        effect: async () => {
          const write = async (): Promise<HarnessWrite> =>
            binding === undefined
              ? { ok: true }
              : writeConnectionBindings(head.harnessDir, { remove: name }, { expectedRev: rev });
          const wrote = listed
            ? await withHomeRecord(home.hangarRoot, head, name, null, write)
            : await write();
          if (!wrote.ok) return notWritten(wrote);
          const over = listed
            ? await endLeases(
                { hangarRoot: home.hangarRoot, ...(ports.github ?? NO_GITHUB) },
                { harness: head.harness, binding: name },
                [{ id: head.harness, dir: head.harnessDir }],
              )
            : { ended: [], left: [] };
          deleteLease(head.harnessDir, name);
          return {
            settle: {
              state: "succeeded",
              effects: [
                {
                  kind: "binding",
                  ...(con !== undefined ? { ref: connectionRef(con) } : {}),
                  status: "done",
                },
                // Home's side is over; the harness keeps a file nobody here can change.
                ...(read.state === "unreadable"
                  ? [{ kind: "binding", status: "failed" as const, note: read.reason }]
                  : []),
                ...leaseEffects(over),
              ],
            },
            value: con !== undefined ? { connection: con } : {},
          };
        },
      };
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
          const wrote = await writeConnectionGrants(home.hangarRoot, { con, member, granted }, rev);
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
  await appendConnection(
    home.hangarRoot,
    connectionLineFrom(found, {
      event: "state",
      state,
      at: new Date((home.now ?? Date.now)()).toISOString(),
      cmd,
    }),
  );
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
  },
  reconcilers: {
    "connections.repositories.add": onConnections,
    "connections.remove": onConnections,
    "connections.bind": reconcilerFor(onBind),
    "connections.sync": reconcilerFor(onSync),
    "project.discover": reconcilerFor(onSources),
    "project.sources.exclude": reconcilerFor(onSources),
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
  ],
  retireRevokers: [REPOSITORY_BINDINGS_REVOKER],
};
